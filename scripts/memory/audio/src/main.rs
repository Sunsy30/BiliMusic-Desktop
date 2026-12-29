//! Offline selection probe, not linked to the desktop app.
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::{
    fs::File,
    io::{Cursor, Read, Seek, SeekFrom},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::*},
    },
    time::{Duration, Instant},
};
use symphonia::core::{audio::SampleBuffer, io::MediaSourceStream, probe::Hint};

#[allow(dead_code)]
#[path = "../../../../src-tauri/src/infrastructure/fragmented_mp4.rs"]
mod dash;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const RATE: usize = 48000;

fn offset(index: &dash::Index, target: u64) -> Option<(&dash::Segment, usize)> {
    let mut ticks = target.checked_mul(index.timescale as u64)?;
    for segment in &index.segments {
        if ticks < segment.ticks as u64 {
            return Some((
                segment,
                (ticks * RATE as u64 / index.timescale as u64) as usize,
            ));
        }
        ticks -= segment.ticks as u64;
    }
    None
}

fn decode(path: &str, target: u64) -> Result<Vec<f32>> {
    let begin = Instant::now();
    let mut f = File::open(path)?;
    let total = f.metadata()?.len();
    let mut header = vec![0; 65536];
    f.read_exact(&mut header)?;
    let dash::Probe::Ready(index) = dash::probe(&header, total) else {
        return Err("not indexed".into());
    };
    let (frag, skip) = offset(&index, target).ok_or("outside presentation")?;
    if frag.bytes > 1024 * 1024 {
        return Err("oversized".into());
    }
    header.truncate(index.init_bytes as usize);
    f.seek(SeekFrom::Start(frag.start))?;
    f.take(frag.bytes).read_to_end(&mut header)?;
    let stream = MediaSourceStream::new(Box::new(Cursor::new(header)), Default::default());
    let mut hint = Hint::new();
    hint.with_extension("mp4");
    let mut format = symphonia::default::get_probe()
        .format(&hint, stream, &Default::default(), &Default::default())?
        .format;
    let track = format.default_track().ok_or("no track")?;
    let mut dec =
        symphonia::default::get_codecs().make(&track.codec_params, &Default::default())?;
    let mut mono = Vec::new();
    let mut first = None;
    while mono.len() < skip + RATE {
        let packet = format.next_packet()?;
        let decoded = dec.decode(&packet)?;
        let spec = *decoded.spec();
        assert_eq!(spec.rate, RATE as u32);
        let mut samples = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        samples.copy_interleaved_ref(decoded);
        mono.extend(
            samples
                .samples()
                .iter()
                .step_by(spec.channels.count())
                .copied(),
        );
        if mono.len() > skip {
            first.get_or_insert(begin.elapsed().as_micros());
        }
    }
    println!(
        "target={target} ranges=2 bytes={} offset={} skip={skip} first_us={}",
        65536 + frag.bytes,
        frag.start,
        first.unwrap()
    );
    Ok(mono[skip..skip + RATE].to_vec())
}

fn pitch(x: &[f32]) -> f64 {
    let mid = &x[x.len() / 4..x.len() * 3 / 4];
    let mut crossings = mid
        .windows(2)
        .enumerate()
        .filter_map(|(i, w)| (w[0] < 0. && w[1] >= 0.).then_some(i));
    let first = crossings.next().expect("silence");
    let rest: Vec<_> = crossings.collect();
    RATE as f64 * rest.len() as f64 / (rest.last().unwrap() - first) as f64
}

fn output(mono: Vec<f32>) -> Result<()> {
    let host = cpal::default_host();
    let device = host.default_output_device().ok_or("no device")?;
    let id = device.id()?;
    assert_eq!(host.device_by_id(&id).ok_or("unresolved id")?.id()?, id);
    let default = device.default_output_config()?;
    println!(
        "outputs={} uid_round_trip=true default={default:?}",
        host.output_devices()?.count()
    );
    let config = device
        .supported_output_configs()?
        .find(|r| {
            r.sample_format() == cpal::SampleFormat::F32
                && r.channels() == 2
                && r.min_sample_rate() <= RATE as u32
                && r.max_sample_rate() >= RATE as u32
        })
        .ok_or("requires stereo 48k f32")?
        .with_sample_rate(RATE as u32)
        .config();
    let frames = Arc::new(AtomicUsize::new(0));
    let failed = Arc::new(AtomicBool::new(false));
    let drift = Arc::new(AtomicU64::new(0));
    let latency = Arc::new(AtomicU64::new(0));
    let (count, error, delta, delay) = (
        frames.clone(),
        failed.clone(),
        drift.clone(),
        latency.clone(),
    );
    let mut initial = None;
    let mut pos = 0;
    let start = Instant::now();
    let size = mono.len();
    let errors = failed.clone();
    let stream = device.build_output_stream(
        &config,
        move |buf: &mut [f32], info| {
            let ts = info.timestamp();
            let first = initial.get_or_insert(ts.playback);
            if let Some(d) = ts.playback.duration_since(first) {
                delta.fetch_max(
                    (d.as_micros() as u64).abs_diff(pos * 1_000_000 / RATE as u64),
                    Relaxed,
                );
            } else {
                error.store(true, Relaxed)
            }
            if let Some(d) = ts.playback.duration_since(&ts.callback) {
                delay.fetch_max(d.as_micros() as u64, Relaxed);
            }
            for frame in buf.chunks_exact_mut(2) {
                frame.fill(
                    mono.get(pos as usize)
                        .copied()
                        .unwrap_or(0.)
                        .clamp(-0.01, 0.01),
                );
                pos += 1;
            }
            count.store(pos as usize, Release);
        },
        move |_| errors.store(true, Release),
        None,
    )?;
    stream.play()?;
    while frames.load(Acquire) < size {
        if start.elapsed() > Duration::from_secs(4) || failed.load(Acquire) {
            return Err("output failed".into());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::sleep(Duration::from_micros(latency.load(Relaxed) + 50000));
    drop(stream);
    println!(
        "frames={} elapsed_ms={} callback_to_device_max_us={} drift_max_us={} error={}",
        size,
        start.elapsed().as_millis(),
        latency.load(Relaxed),
        drift.load(Relaxed),
        failed.load(Acquire)
    );
    assert!(!failed.load(Acquire) && drift.load(Relaxed) < 20000);
    Ok(())
}

fn main() -> Result<()> {
    let path = std::env::args().nth(1).ok_or("pass long.mp4")?;
    let seek = decode(&path, 6480)?;
    let input = decode(&path, 0)?;
    for speed in [0.75, 1., 1.5, 2.] {
        let mut stretch = signalsmith_stretch::Stretch::preset_default(1, RATE as u32);
        let mut out = vec![0.; (RATE as f64 / speed) as usize];
        assert!(stretch.exact(&input, &mut out));
        let hz = pitch(&out);
        println!(
            "speed={speed} hz={hz:.2} latency_frames={}",
            stretch.output_latency()
        );
        assert!((hz - 440.).abs() < 6.);
    }
    if std::env::args().any(|a| a == "--output") {
        output(seek)?
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_boundary_and_eof() {
        let i = dash::Index {
            init_bytes: 1,
            timescale: 5,
            segments: vec![
                dash::Segment {
                    start: 1,
                    bytes: 4,
                    ticks: 5,
                },
                dash::Segment {
                    start: 5,
                    bytes: 6,
                    ticks: 10,
                },
            ],
        };
        assert_eq!(offset(&i, 1), Some((&i.segments[1], 0)));
        assert_eq!(offset(&i, 2).unwrap().1, RATE);
        assert!(offset(&i, 3).is_none());
    }
}
