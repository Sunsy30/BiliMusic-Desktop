//! A single cancellable pull decoder per source. HTTP only ever addresses the
//! validated loopback proxy. Symphonia can seek without materialising the file.
use super::device::{Clock, Frame, HZ};
use reqwest::{Client, Response};
use std::collections::VecDeque;
use std::sync::{Condvar, Mutex};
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
use tokio::runtime::Runtime;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
struct Input {
    url: String,
    client: Client,
    runtime: Runtime,
    chunk: bytes::Bytes,
    body: Option<Response>,
    at: u64,
    size: Option<u64>,
    clock: Arc<Clock>,
}
// Only a decoder worker enters this runtime. Dropping it before admitting
// the next job also drops the HTTP connection tasks, including a hung peer.
fn interruptible<T>(
    runtime: &Runtime,
    clock: &Clock,
    op: impl Future<Output = reqwest::Result<T>>,
) -> io::Result<T> {
    runtime.block_on(async {
        tokio::select! {
            biased;
            _ = clock.cancel.cancelled()=>Err(io::ErrorKind::ConnectionAborted.into()),
            result=op=> result.map_err(io::Error::other)
        }
    })
}
impl Input {
    fn open(&mut self) -> io::Result<()> {
        self.body = None;
        self.chunk = bytes::Bytes::new();
        // reqwest creates its timeout when send() constructs the future.
        let _context = self.runtime.enter();
        let response = interruptible(
            &self.runtime,
            &self.clock,
            self.client
                .get(&self.url)
                .header(
                    "Range",
                    format!(
                        "bytes={}-{}",
                        self.at,
                        self.at.saturating_add(512 * 1024 - 1)
                    ),
                )
                .send(),
        )?;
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
        if self.clock.cancel.is_cancelled() {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        if self.size.is_some_and(|len| self.at >= len) {
            return Ok(0);
        }
        if self.body.is_none() {
            self.open()?
        }
        if b.is_empty() {
            return Ok(0);
        }
        let mut restarted = false;
        while self.chunk.is_empty() {
            match interruptible(
                &self.runtime,
                &self.clock,
                self.body.as_mut().unwrap().chunk(),
            )? {
                Some(chunk) => self.chunk = chunk,
                None if self.size.is_some_and(|len| self.at < len) => {
                    if restarted {
                        return Err(io::ErrorKind::ConnectionReset.into());
                    }
                    self.open()?;
                    restarted = true;
                }
                None => return Ok(0),
            }
        }
        self.clock.mark(&self.clock.byte);
        let n = b.len().min(self.chunk.len());
        b[..n].copy_from_slice(&self.chunk.split_to(n));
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
            self.chunk = bytes::Bytes::new();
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
                if self.clock.cancel.is_cancelled() {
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
// Two consumers cover the playing source and the sole candidate. A retiring
// decoder keeps its slot until all network and codec state has been dropped.
// The mailbox holds at most their two successors. No I/O runs under this lock.
const LIMIT: usize = 2;
struct Job {
    url: String,
    position: f64,
    rate: f64,
    clock: Arc<Clock>,
    tx: rtrb::Producer<Frame>,
}
struct Pool {
    workers: usize,
    waiting: VecDeque<Job>,
}
static POOL: Mutex<Pool> = Mutex::new(Pool {
    workers: 0,
    waiting: VecDeque::new(),
});
static READY: Condvar = Condvar::new();

pub(super) fn cancel(c: &Arc<Clock>) {
    c.cancel.cancel();
    let mut pool = POOL.lock().unwrap();
    if let Some(index) = pool
        .waiting
        .iter()
        .position(|job| Arc::ptr_eq(&job.clock, c))
    {
        pool.waiting.remove(index);
        c.eof.store(true, Release);
    }
}

fn worker() {
    loop {
        let job = {
            let pool = POOL.lock().unwrap();
            READY
                .wait_while(pool, |p| p.waiting.is_empty())
                .unwrap()
                .waiting
                .pop_front()
                .unwrap()
        };
        let Job {
            url,
            position,
            rate,
            clock,
            tx,
        } = job;
        if !clock.cancel.is_cancelled() {
            // A malformed stream must not permanently remove a worker.
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                decode(url, position, rate, clock.clone(), tx).is_ok()
            }));
            if !matches!(result, Ok(true)) || clock.written.load(Acquire) == 0 {
                clock.failed.store(true, Release)
            }
        }
        clock.eof.store(true, Release);
    }
}
pub(super) fn spawn(
    url: String,
    position: f64,
    rate: f64,
    clock: Arc<Clock>,
    tx: rtrb::Producer<Frame>,
) -> io::Result<()> {
    let mut pool = POOL.lock().unwrap();
    if pool.waiting.len() >= LIMIT {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    if pool.workers < LIMIT {
        std::thread::Builder::new()
            .name("desktop-decode".into())
            .spawn(worker)?;
        pool.workers += 1;
    }
    pool.waiting.push_back(Job {
        url,
        position,
        rate,
        clock,
        tx,
    });
    READY.notify_one();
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
        runtime: tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?,
        chunk: bytes::Bytes::new(),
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
        if c.cancel.is_cancelled() {
            return Err("cancelled".into());
        }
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

#[cfg(test)]
pub(super) fn counts() -> (usize, usize) {
    let p = POOL.lock().unwrap();
    (p.workers, p.waiting.len())
}
