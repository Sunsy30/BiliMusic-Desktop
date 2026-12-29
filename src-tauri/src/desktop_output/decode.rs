//! A single cancellable pull decoder per source. HTTP only ever addresses the
//! validated loopback proxy. Symphonia can seek without materialising the file.
use super::device::{Clock, Frame, HZ};
use reqwest::blocking::{Client, Response};
use std::{
    io::{self, Read, Seek, SeekFrom},
    sync::{Arc, atomic::Ordering::*},
    time::Duration,
};
use symphonia::core::{
    audio::SampleBuffer,
    errors::Error,
    formats::{SeekMode, SeekTo},
    io::{MediaSource, MediaSourceStream},
    probe::Hint,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
struct Input {
    url: String,
    client: Client,
    body: Option<Response>,
    at: u64,
    size: Option<u64>,
    clock: Arc<Clock>,
}
impl Input {
    fn open(&mut self) -> io::Result<()> {
        let response = self
            .client
            .get(&self.url)
            .header(
                "Range",
                format!(
                    "bytes={}-{}",
                    self.at,
                    self.at.saturating_add(512 * 1024 - 1)
                ),
            )
            .send()
            .map_err(io::Error::other)?;
        if response.status() == 206 {
            let (span, len) = response
                .headers()
                .get("content-range")
                .and_then(|h| h.to_str().ok())
                .and_then(|s| s.split_once('/'))
                .ok_or(io::ErrorKind::InvalidData)?;
            if !span.starts_with(&format!("bytes {}-", self.at)) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.size = len.parse().ok();
        } else if self.at == 0 && response.status() == 200 {
            self.size = response.content_length()
        } else {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.body = Some(response);
        Ok(())
    }
}
impl Read for Input {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        if self.clock.cancel.load(Acquire) {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        if self.size.is_some_and(|len| self.at >= len) {
            return Ok(0);
        }
        if self.body.is_none() {
            self.open()?
        }
        let mut n = self.body.as_mut().unwrap().read(b)?;
        if n == 0 && self.size.is_some_and(|len| self.at < len) && !b.is_empty() {
            self.open()?;
            n = self.body.as_mut().unwrap().read(b)?;
        }
        if n > 0 {
            self.clock.mark(&self.clock.byte);
        }
        if n == 0 && self.size.is_some_and(|len| self.at < len) {
            return Err(io::ErrorKind::ConnectionReset.into());
        }
        self.at += n as u64;
        Ok(n)
    }
}
impl Seek for Input {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let at = match to {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(n) => self.at.checked_add_signed(n),
            SeekFrom::End(n) => self.size.and_then(|len| len.checked_add_signed(n)),
        }
        .ok_or(io::ErrorKind::InvalidInput)?;
        if at != self.at {
            self.body = None;
            self.at = at;
        }
        Ok(at)
    }
}
impl MediaSource for Input {
    fn is_seekable(&self) -> bool {
        self.size.is_some()
    }
    fn byte_len(&self) -> Option<u64> {
        self.size
    }
}

struct Sink {
    tx: rtrb::Producer<Frame>,
    clock: Arc<Clock>,
    skip: usize,
}
impl Sink {
    fn send(&mut self, data: &[f32]) -> Result<()> {
        for pair in data.as_chunks::<2>().0 {
            if self.skip > 0 {
                self.skip -= 1;
                continue;
            }
            while self.tx.is_full() {
                if self.clock.cancel.load(Acquire) {
                    return Err("cancelled".into());
                }
                std::thread::sleep(Duration::from_millis(3))
            }
            self.tx.push([pair[0], pair[1]]).map_err(|_| "ring full")?;
            self.clock.written.fetch_add(1, Release);
        }
        Ok(())
    }
}
pub(super) fn spawn(
    url: String,
    position: f64,
    rate: f64,
    c: Arc<Clock>,
    tx: rtrb::Producer<Frame>,
) -> io::Result<()> {
    std::thread::Builder::new()
        .name("desktop-decode".into())
        .spawn(move || {
            let result = decode(url, position, rate, c.clone(), tx);
            if result.is_err() || c.written.load(Acquire) == 0 {
                c.failed.store(true, Release)
            }
            c.eof.store(true, Release);
        })?;
    Ok(())
}
fn decode(
    url: String,
    position: f64,
    rate: f64,
    c: Arc<Clock>,
    tx: rtrb::Producer<Frame>,
) -> Result<()> {
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()?;
    let mut input = Input {
        url: url
            .split('?')
            .next()
            .unwrap_or("")
            .trim_end_matches("/index.m3u8")
            .into(),
        client,
        at: 0,
        size: None,
        body: None,
        clock: c.clone(),
    };
    c.mark(&c.request);
    input.open()?;
    let stream = MediaSourceStream::new(Box::new(input), Default::default());
    let mut fmt = symphonia::default::get_probe()
        .format(
            &Hint::new(),
            stream,
            &Default::default(),
            &Default::default(),
        )?
        .format;
    let track = fmt.default_track().ok_or("missing audio")?;
    let id = track.id;
    let params = &track.codec_params;
    let mut decoder = symphonia::default::get_codecs().make(params, &Default::default())?;
    let sr = params.sample_rate.ok_or("missing sample rate")?;
    if !(8000..=384000).contains(&sr) {
        return Err("sample rate".into());
    }
    if let Some(n) = params.n_frames.filter(|n| *n > 0) {
        c.duration.store((n as f64 / sr as f64).to_bits(), Release)
    }
    let mut discard = (position * sr as f64) as u64;
    if discard > 0 {
        let seek = fmt.seek(
            SeekMode::Accurate,
            SeekTo::Time {
                time: position.into(),
                track_id: Some(id),
            },
        )?;
        discard = seek.required_ts.saturating_sub(seek.actual_ts);
    }
    let mut stretch = (rate != 1.).then(|| signalsmith_stretch::Stretch::preset_default(2, HZ));
    let latency = stretch.as_ref().map_or(0, |s| {
        s.output_latency() + (s.input_latency() as f64 / rate).round() as usize
    });
    let mut sink = Sink {
        tx,
        clock: c.clone(),
        skip: latency,
    };
    let mut phase = 0.;
    let mut fraction = 0.;
    let mut data = Vec::new();
    let mut res = Vec::new();
    let mut previous = None;
    loop {
        let packet = match fmt.next_packet() {
            Err(Error::IoError(e)) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            other => other?,
        };
        if packet.track_id() != id {
            continue;
        }
        let audio = decoder.decode(&packet)?;
        c.mark(&c.decoded);
        let spec = *audio.spec();
        let mut samples = SampleBuffer::<f32>::new(audio.capacity() as u64, spec);
        samples.copy_interleaved_ref(audio);
        data.clear();
        for frame in samples.samples().chunks_exact(spec.channels.count()) {
            if discard > 0 {
                discard -= 1;
                continue;
            }
            let curr = [frame[0], *frame.get(1).unwrap_or(&frame[0])];
            let last = previous.replace(curr).unwrap_or(curr);
            while phase < 1. {
                for i in 0..2 {
                    data.push(last[i] + (curr[i] - last[i]) * phase as f32)
                }
                phase += spec.rate as f64 / HZ as f64;
            }
            phase -= 1.;
        }
        if data.is_empty() {
            continue;
        }
        if let Some(s) = stretch.as_mut() {
            fraction += data.len() as f64 * 0.5 / rate;
            res.resize(fraction as usize * 2, 0.);
            fraction = fraction.fract();
            s.process(&data, &mut res);
            sink.send(&res)?;
        } else {
            sink.send(&data)?
        }
    }
    if let Some(mut s) = stretch {
        res.resize(2 * latency, 0.);
        s.flush(&mut res);
        sink.send(&res)?
    }
    Ok(())
}
