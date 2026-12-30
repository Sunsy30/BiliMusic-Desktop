//! Only the consumer owns the ring read index. No UI or service calls in render.
use super::decode;
#[cfg(not(bm_portable))]
use cpal::traits::HostTrait;
use cpal::traits::{DeviceTrait, StreamTrait};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering::*},
    },
    time::{Duration, Instant},
};

pub const HZ: u32 = 48000;
pub type Frame = [f32; 2];
const CAPACITY: usize = HZ as usize / 2;
static ROUTE: AtomicU64 = AtomicU64::new(0);
#[cfg(not(bm_portable))]
use std::ffi::{CStr, CString, c_char};
#[cfg(not(bm_portable))]
unsafe extern "C" {
    fn bm_output_dispatch(request: *const c_char) -> *mut c_char;
}
fn advance_route(route: &AtomicU64, sleeping: bool) {
    let mut old = route.load(Acquire);
    loop {
        let next = (old | 1).wrapping_add(1) | sleeping as u64;
        match route.compare_exchange_weak(old, next, AcqRel, Acquire) {
            Ok(_) => break,
            Err(current) => old = current,
        }
    }
}
#[unsafe(no_mangle)]
pub(super) extern "C" fn bm_endpoint(sleeping: bool) {
    advance_route(&ROUTE, sleeping);
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ConfigCandidate {
    sample_format: cpal::SampleFormat,
    channels: u16,
    min_sample_rate: u32,
    max_sample_rate: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SelectedConfig {
    sample_format: cpal::SampleFormat,
    channels: u16,
    sample_rate: u32,
}

fn format_rank(format: cpal::SampleFormat) -> Option<u8> {
    match format {
        cpal::SampleFormat::F32 => Some(0),
        cpal::SampleFormat::I32 => Some(1),
        cpal::SampleFormat::I16 => Some(2),
        _ => None,
    }
}

fn channel_rank(channels: u16) -> Option<(u8, u16)> {
    match channels {
        0 => None,
        2 => Some((0, 0)),
        n if n > 2 => Some((1, n)),
        _ => Some((2, 1)),
    }
}

fn select_config(candidates: impl IntoIterator<Item = ConfigCandidate>) -> Option<SelectedConfig> {
    candidates
        .into_iter()
        .filter_map(|c| {
            let fmt_rank = format_rank(c.sample_format)?;
            let ch_rank = channel_rank(c.channels)?;
            if c.min_sample_rate == 0 || c.max_sample_rate < c.min_sample_rate {
                return None;
            }
            let sample_rate = HZ.clamp(c.min_sample_rate, c.max_sample_rate);
            if sample_rate < 8000 {
                return None;
            }
            let rate_rank = (
                u8::from(sample_rate != HZ),
                u8::from(sample_rate < 44100),
                sample_rate.abs_diff(HZ),
            );
            Some((
                (ch_rank, rate_rank, fmt_rank),
                SelectedConfig {
                    sample_format: c.sample_format,
                    channels: c.channels,
                    sample_rate,
                },
            ))
        })
        .min_by_key(|(score, _)| *score)
        .map(|(_, selected)| selected)
}

fn endpoint() -> Option<(cpal::Device, cpal::SupportedStreamConfig)> {
    #[cfg(not(bm_portable))]
    let device = cpal::default_host().default_output_device()?;
    #[cfg(bm_portable)]
    let device = super::endpoints::selected()?;
    let config = config(&device)?;
    Some((device, config))
}
pub(super) fn config(device: &cpal::Device) -> Option<cpal::SupportedStreamConfig> {
    if let Ok(ranges) = device.supported_output_configs() {
        let ranges: Vec<_> = ranges.collect();
        if let Some(selected) = select_config(ranges.iter().map(|r| ConfigCandidate {
            sample_format: r.sample_format(),
            channels: r.channels(),
            min_sample_rate: r.min_sample_rate(),
            max_sample_rate: r.max_sample_rate(),
        })) && let Some(matched) = ranges.into_iter().find(|r| {
            r.sample_format() == selected.sample_format
                && r.channels() == selected.channels
                && r.min_sample_rate() <= selected.sample_rate
                && r.max_sample_rate() >= selected.sample_rate
        }) {
            return Some(matched.with_sample_rate(selected.sample_rate));
        }
    }
    let default = device.default_output_config().ok()?;
    let candidate = ConfigCandidate {
        sample_format: default.sample_format(),
        channels: default.channels(),
        min_sample_rate: default.sample_rate(),
        max_sample_rate: default.sample_rate(),
    };
    select_config([candidate]).map(|_| default)
}
pub fn available() -> bool {
    endpoint().is_some()
}
#[cfg(not(bm_portable))]
fn dispatch(request: CString) -> Result<Value, String> {
    // SAFETY: Swift copies the request synchronously. The non-null response is
    // a NUL-terminated strdup allocation with a single owner on this thread.
    unsafe {
        let p = bm_output_dispatch(request.as_ptr());
        if p.is_null() {
            return Err("音频设备无响应".into());
        }
        let value = serde_json::from_slice(CStr::from_ptr(p).to_bytes());
        libc::free(p.cast());
        value.map_err(|e| e.to_string())
    }
}
#[cfg(bm_portable)]
pub(super) async fn call(_: &tauri::AppHandle, args: &Value) -> Result<Value, String> {
    crate::interface::queue_ranker::transport(args.clone()).await
}
#[cfg(not(bm_portable))]
pub(super) async fn call(app: &tauri::AppHandle, args: &Value) -> Result<Value, String> {
    let request = CString::new(args.to_string()).map_err(|e| e.to_string())?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(dispatch(request));
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}
pub(super) struct Clock {
    begin: Instant,
    pub request: AtomicU64,
    pub byte: AtomicU64,
    pub decoded: AtomicU64,
    pub duration: AtomicU64,
    pub written: AtomicU64,
    pub eof: AtomicBool,
    pub cancel: tokio_util::sync::CancellationToken,
    pub failed: AtomicBool,
    consumed: AtomicU64,
    first: AtomicU64,
    starved: AtomicU64,
    ended: AtomicBool,
    enabled: AtomicBool,
    device_error: AtomicBool,
    level: AtomicU64,
    analysis: AtomicBool,
    levels: [AtomicU64; 18],
}
impl Clock {
    fn new() -> Self {
        Self {
            begin: Instant::now(),
            request: 0.into(),
            byte: 0.into(),
            decoded: 0.into(),
            duration: 0.into(),
            written: 0.into(),
            eof: false.into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            failed: false.into(),
            consumed: 0.into(),
            first: 0.into(),
            starved: 0.into(),
            ended: false.into(),
            enabled: false.into(),
            device_error: false.into(),
            level: 0.into(),
            analysis: false.into(),
            levels: Default::default(),
        }
    }
    pub fn mark(&self, field: &AtomicU64) {
        if field.load(Relaxed) == 0 {
            field.store(self.begin.elapsed().as_micros() as u64 + 1, Release)
        }
    }
}
struct Render {
    rx: rtrb::Consumer<Frame>,
    c: Arc<Clock>,
    generation: u64,
    channels: usize,
    sample_rate: u32,
    phase: f64,
    prev: Frame,
    curr: Frame,
    primed: bool,
    tail: Option<cpal::StreamInstant>,
    gain: f32,
    target: f32,
    left: usize,
    coeff: [f32; 16],
}
impl Render {
    #[cfg(test)]
    fn new(rx: rtrb::Consumer<Frame>, c: Arc<Clock>, generation: u64) -> Self {
        Self::with_format(rx, c, generation, 2, HZ)
    }
    fn with_format(
        rx: rtrb::Consumer<Frame>,
        c: Arc<Clock>,
        generation: u64,
        channels: usize,
        sample_rate: u32,
    ) -> Self {
        let gain = f32::from_bits(c.level.load(Relaxed) as u32);
        Self {
            rx,
            c,
            generation,
            channels: channels.max(1),
            sample_rate: sample_rate.max(8000),
            phase: 0.,
            prev: [0.; 2],
            curr: [0.; 2],
            primed: false,
            tail: None,
            gain,
            target: gain,
            left: 0,
            coeff: std::array::from_fn(|k| {
                2. * (std::f32::consts::TAU * 80. * 1.38_f32.powi(k as i32) / HZ as f32).cos()
            }),
        }
    }
    fn write_frame<T: cpal::Sample + cpal::FromSample<f32>>(dest: &mut [T], l: f32, r: f32) {
        if dest.len() == 1 {
            dest[0] = T::from_sample(((l + r) * 0.5).clamp(-1., 1.));
        } else {
            dest[0] = T::from_sample(l);
            dest[1] = T::from_sample(r);
        }
    }
    fn fill<T: cpal::Sample + cpal::FromSample<f32>>(&mut self, out: &mut [T]) -> usize {
        out.fill(T::EQUILIBRIUM);
        let c = &self.c;
        if !c.enabled.load(Acquire)
            || c.device_error.load(Acquire)
            || ROUTE.load(Acquire) != self.generation
        {
            return 0;
        }
        let target = f32::from_bits(c.level.load(Relaxed) as u32);
        if target != self.target {
            self.target = target;
            self.left = (self.sample_rate as usize * 3 / 10).max(1);
        }
        let mut written = 0usize;
        let mut consumed = 0usize;
        let mut analyzed = 0usize;
        let analyze = c.analysis.load(Relaxed);
        let (mut a, mut b, mut sum, mut peak) = ([0f32; 16], [0f32; 16], 0f32, 0f32);
        let mut observe = |sample: f32| {
            if analyze && analyzed < 256 {
                sum += sample * sample;
                peak = peak.max(sample.abs());
                for k in 0..16 {
                    let v = sample + self.coeff[k] * a[k] - b[k];
                    b[k] = a[k];
                    a[k] = v;
                }
                analyzed += 1;
            }
        };
        if self.sample_rate == HZ {
            for dest in out.chunks_exact_mut(self.channels) {
                let Ok([l, r]) = self.rx.pop() else { break };
                if self.left > 0 {
                    self.gain += (self.target - self.gain) / self.left as f32;
                    self.left -= 1;
                }
                let gl = (l * self.gain).clamp(-1., 1.);
                let gr = (r * self.gain).clamp(-1., 1.);
                Self::write_frame(dest, gl, gr);
                observe(l);
                consumed += 1;
                written += 1;
            }
        } else {
            let step = HZ as f64 / self.sample_rate as f64;
            'outer: for dest in out.chunks_exact_mut(self.channels) {
                if !self.primed {
                    let Ok(frame) = self.rx.pop() else { break };
                    self.prev = frame;
                    self.curr = frame;
                    self.primed = true;
                    self.phase = 0.;
                    observe(frame[0]);
                    consumed += 1;
                }
                while self.phase >= 1. {
                    let Ok(frame) = self.rx.pop() else {
                        break 'outer;
                    };
                    self.prev = self.curr;
                    self.curr = frame;
                    self.phase -= 1.;
                    observe(frame[0]);
                    consumed += 1;
                }
                let frac = self.phase as f32;
                let l = self.prev[0] + (self.curr[0] - self.prev[0]) * frac;
                let r = self.prev[1] + (self.curr[1] - self.prev[1]) * frac;
                if self.left > 0 {
                    self.gain += (self.target - self.gain) / self.left as f32;
                    self.left -= 1;
                }
                let gl = (l * self.gain).clamp(-1., 1.);
                let gr = (r * self.gain).clamp(-1., 1.);
                Self::write_frame(dest, gl, gr);
                self.phase += step;
                written += 1;
            }
        }
        if written > 0 {
            c.mark(&c.first);
        }
        if consumed > 0 {
            c.consumed.fetch_add(consumed as u64, Release);
            if analyze && analyzed > 0 {
                let len = analyzed as f32;
                for k in 0..16 {
                    let v = (a[k] * a[k] + b[k] * b[k] - self.coeff[k] * a[k] * b[k])
                        .max(0.)
                        .sqrt()
                        * 2.
                        / len;
                    c.levels[k].store(v.to_bits() as u64, Relaxed)
                }
                c.levels[16].store((sum / len).sqrt().to_bits() as u64, Relaxed);
                c.levels[17].store(peak.to_bits() as u64, Relaxed);
            }
        }
        let capacity = out.len() / self.channels;
        if written < capacity && !c.eof.load(Acquire) && c.consumed.load(Relaxed) > 0 {
            c.starved.fetch_add((capacity - written) as u64, Relaxed);
        }
        written
    }
    fn render<T: cpal::Sample + cpal::FromSample<f32>>(
        &mut self,
        out: &mut [T],
        info: &cpal::OutputCallbackInfo,
    ) {
        let ts = info.timestamp();
        let n = self.fill(out);
        if n > 0 {
            self.tail = ts
                .playback
                .add(Duration::from_secs_f64(n as f64 / self.sample_rate as f64));
        }
        if self.c.eof.load(Acquire)
            && self.rx.is_empty()
            && self.tail.is_some_and(|end| ts.callback >= end)
        {
            self.c.ended.store(true, Release)
        }
    }
}
// A stream is an exclusive lease until the handle is dropped.
enum StreamLease {
    Native {
        _handle: cpal::Stream,
    },
    #[cfg(test)]
    Injected {
        _handle: std::sync::Arc<()>,
    },
}
struct Pipe {
    clock: Arc<Clock>,
    consumer: Option<rtrb::Consumer<Frame>>,
    stream: Option<StreamLease>,
    url: String,
    start: f64,
    rate: f64,
    generation: u64,
}
impl Drop for Pipe {
    fn drop(&mut self) {
        self.clock.enabled.store(false, Release);
        decode::cancel(&self.clock);
    }
}
impl Pipe {
    fn new(url: String, start: f64, rate: f64) -> Result<Self, String> {
        let (pipe, tx) = Self::allocate(url, start, rate);
        pipe.launch(tx)?;
        Ok(pipe)
    }
    fn launch(&self, tx: rtrb::Producer<Frame>) -> Result<(), String> {
        decode::spawn(
            self.url.clone(),
            self.start,
            self.rate,
            self.clock.clone(),
            tx,
        )
        .map_err(|e| e.to_string())
    }
    fn allocate(url: String, start: f64, rate: f64) -> (Self, rtrb::Producer<Frame>) {
        let (tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        let clock = Arc::new(Clock::new());
        (
            Self {
                clock,
                consumer: Some(rx),
                stream: None,
                url,
                start,
                rate,
                generation: ROUTE.load(Acquire),
            },
            tx,
        )
    }
    fn connect(&mut self) -> Result<(), String> {
        let (device, supported) = endpoint().ok_or("没有可用输出端点")?;
        let format = supported.sample_format();
        let config = supported.config();
        let mut render = Render::with_format(
            self.consumer.take().ok_or("设备已绑定")?,
            self.clock.clone(),
            self.generation,
            config.channels as usize,
            config.sample_rate,
        );
        let c = self.clock.clone();
        let err_fn = move |_| c.device_error.store(true, Release);
        let stream = match format {
            cpal::SampleFormat::F32 => device.build_output_stream(
                &config,
                move |out: &mut [f32], info| render.render(out, info),
                err_fn,
                None,
            ),
            cpal::SampleFormat::I32 => device.build_output_stream(
                &config,
                move |out: &mut [i32], info| render.render(out, info),
                err_fn,
                None,
            ),
            cpal::SampleFormat::I16 => device.build_output_stream(
                &config,
                move |out: &mut [i16], info| render.render(out, info),
                err_fn,
                None,
            ),
            _ => return Err("不支持的音频采样格式".into()),
        }
        .map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        self.stream = Some(StreamLease::Native { _handle: stream });
        Ok(())
    }
    fn position(&self) -> f64 {
        self.start + self.clock.consumed.load(Acquire) as f64 * self.rate / HZ as f64
    }
}
#[derive(Default)]
struct Retry {
    epoch: u64,
    failures: u32,
    next: Option<Instant>,
}
impl Retry {
    fn due(&self, now: Instant, epoch: u64) -> bool {
        self.epoch != epoch || self.next.is_none_or(|due| now >= due)
    }
    fn failed(&mut self, now: Instant, epoch: u64) {
        if self.epoch != epoch {
            self.epoch = epoch;
            self.failures = 0;
        }
        self.next = Some(now + Duration::from_millis(250 << self.failures));
        self.failures = (self.failures + 1).min(5);
    }
}
#[derive(Default)]
pub(super) struct Output {
    retry: Retry,
    current: Option<Pipe>,
    candidate: Option<(u64, Pipe, f64)>,
    gain: f64,
    volume: f64,
    loudness: bool,
    settings: f64,
    analysis_revision: u64,
    analysis: bool,
}
impl Output {
    pub fn stop(&mut self) {
        self.retry = Retry::default();
        self.current = None;
        self.candidate = None
    }
    pub fn cancel(&mut self) {
        self.candidate = None
    }
    #[cfg(bm_portable)]
    pub fn has_stream(&self) -> bool {
        self.current.as_ref().is_some_and(|p| p.stream.is_some())
    }
    #[cfg(bm_portable)]
    pub fn failed_stream(&self) -> bool {
        self.current.as_ref().is_some_and(|p| {
            p.generation == ROUTE.load(Acquire) && p.clock.device_error.load(Acquire)
        })
    }
    pub fn disconnected(&self) -> bool {
        self.current.as_ref().is_some_and(|p| {
            p.generation != ROUTE.load(Acquire)
                || p.clock.device_error.load(Acquire)
                || (p.stream.is_none() && p.consumer.is_none())
        })
    }
    fn reconnect(&self, epoch: u64, playing: bool, ready: impl FnOnce() -> bool) -> bool {
        playing && self.disconnected() && epoch & 1 == 0 && ready()
    }
    // Keep only the last consumed position while the endpoint is down.
    // Probe the stream before starting another HTTP request or decoder.
    fn recover(
        &mut self,
        now: Instant,
        epoch: u64,
        playing: bool,
        open: impl FnOnce(&mut Pipe) -> Result<(), String>,
    ) -> Result<(), String> {
        if !self.disconnected() {
            return Ok(());
        }
        let old = self.current.as_mut().unwrap();
        old.clock.enabled.store(false, Release);
        old.stream = None;
        if !old.clock.cancel.is_cancelled() {
            decode::cancel(&old.clock)
        }
        if !self.reconnect(epoch, playing, || self.retry.due(now, epoch)) {
            return Ok(());
        }
        let old = self.current.as_ref().unwrap();
        let (mut next, tx) = Pipe::allocate(old.url.clone(), old.position(), old.rate);
        next.clock.level.store(self.level(), Relaxed);
        next.clock.analysis.store(self.analysis, Relaxed);
        if open(&mut next).is_err()
            || ROUTE.load(Acquire) != epoch
            || next.clock.device_error.load(Acquire)
        {
            #[cfg(bm_portable)]
            if ROUTE.load(Acquire) == epoch && super::endpoints::pinned() {
                let old = self.current.as_mut().unwrap();
                old.clock.device_error.store(true, Release);
                old.generation = epoch;
            }
            self.retry.failed(now, epoch);
            return Ok(());
        }
        next.launch(tx)?;
        self.current = Some(next);
        self.retry = Retry::default();
        Ok(())
    }
    fn level(&self) -> u64 {
        ((self.volume
            * if self.loudness {
                10f64.powf(self.gain.clamp(-80., 6.) / 20.)
            } else {
                1.
            })
        .clamp(0., 1.) as f32)
            .to_bits() as u64
    }
    fn commit_candidate(
        &mut self,
        serial: u64,
        eligible: bool,
        epoch: u64,
        exclusive: bool,
        connect: impl FnOnce(&mut Pipe) -> Result<(), String>,
    ) -> Option<&'static str> {
        let mut exchange = None;

        if let Some((id, next, gain)) = &mut self.candidate {
            if *id != serial
                || !eligible
                || next.generation != epoch
                || next.clock.failed.load(Acquire)
            {
                exchange = Some("failed");
                self.cancel();
            } else if next.clock.written.load(Acquire) > 0 {
                // Catch up without rewinding an advancing source. No device callback
                // can switch sources. Only this call, under the service lock, commits.
                let current = self.current.as_mut().unwrap();
                let n =
                    ((current.position() - next.start).max(0.) * HZ as f64 / next.rate) as usize;
                let rx = next.consumer.as_mut().unwrap();
                let skip = n.min(rx.slots());
                for _ in 0..skip {
                    let _ = rx.pop();
                }
                next.start += skip as f64 * next.rate / HZ as f64;
                next.clock.written.fetch_sub(skip as u64, Relaxed);
                if rx.slots() > 0 && skip == n {
                    next.clock
                        .level
                        .store(current.clock.level.load(Relaxed), Relaxed);
                    // Close only once the replacement has decoded and caught up.
                    // The old pipe retains its consumed clock and URL. On failure
                    // its missing consumer forces recover, never a second bind.
                    if exclusive && current.stream.is_some() {
                        current.clock.enabled.store(false, Release);
                        current.stream = None;
                    }
                    if connect(next).is_ok()
                        && epoch == ROUTE.load(Acquire)
                        && !next.clock.device_error.load(Acquire)
                    {
                        self.gain = *gain;
                        self.current = self.candidate.take().map(|(_, p, _)| p);
                        exchange = Some("accepted");
                    } else {
                        self.cancel();
                        exchange = Some("failed")
                    }
                } else if next.clock.eof.load(Acquire) {
                    self.cancel();
                    exchange = Some("failed")
                }
            }
        }

        exchange
    }
    // Process-wide switches may arrive before the first playback plan.
    // Gain itself is only meaningful for the active source.
    pub(super) fn configure(&mut self, r: &Value, idle: bool) {
        let action = r["action"].as_str().unwrap_or_default();
        let value = r["value"].as_f64().unwrap_or_default();
        match action {
            "analysis" => {
                let revision = r["settingsRevision"]
                    .as_u64()
                    .unwrap_or(self.analysis_revision);
                if revision >= self.analysis_revision {
                    self.analysis_revision = revision;
                    self.analysis = value > 0.;
                }
            }
            "loudness-gain" if idle => {}
            "loudness" | "loudness-gain" => {
                let rev = r["settingsRevision"].as_f64().unwrap_or(self.settings);
                if rev >= self.settings {
                    self.settings = rev;
                    if action == "loudness" {
                        self.loudness = value > 0.
                    } else {
                        self.gain = value
                    }
                }
            }
            _ => {}
        }
    }
    fn begin_source(&mut self, r: &Value) {
        self.stop();
        self.volume = r["volume"].as_f64().unwrap_or(1.);
        self.gain = r["loudnessGainDb"].as_f64().unwrap_or(0.);
    }
    pub fn run(
        &mut self,
        r: &Value,
        playing: bool,
        serial: u64,
        eligible: bool,
    ) -> Result<Value, String> {
        let action = r["action"].as_str().unwrap_or("");
        let value = r["value"].as_f64().unwrap_or_default();
        let mut exchange = None;
        let epoch = ROUTE.load(Acquire);
        match action {
            "play" => {
                self.begin_source(r);
                self.current = Some(Pipe::new(
                    r["url"].as_str().ok_or("缺少音源")?.into(),
                    r["position"].as_f64().unwrap_or(0.),
                    r["rate"].as_f64().unwrap_or(1.).clamp(0.75, 2.),
                )?);
            }
            "volume" => self.volume = value,
            _ => self.configure(r, false),
        }
        let Some(p) = self.current.as_ref() else {
            return Ok(json!({"stopped":true}));
        };
        if action == "upgrade" {
            self.candidate = Some((
                serial,
                Pipe::new(
                    r["url"].as_str().ok_or("缺少候选")?.into(),
                    p.position(),
                    p.rate,
                )?,
                r["loudnessGainDb"].as_f64().unwrap_or(self.gain),
            ));
        }
        if matches!(action, "seek" | "rate") {
            let position = if action == "seek" {
                value.max(0.)
            } else {
                p.position()
            };
            let rate = if action == "rate" {
                value.clamp(0.75, 2.)
            } else {
                p.rate
            };
            let url = p.url.clone();
            self.current = None;
            self.current = Some(Pipe::new(url, position, rate)?);
            if self.candidate.is_some() {
                exchange = Some("failed");
                self.cancel();
            }
        }
        if self.disconnected() {
            if self.candidate.is_some() {
                exchange = Some("failed");
                self.cancel();
            }
            self.recover(Instant::now(), epoch, playing, Pipe::connect)?;
        }
        exchange = exchange.or_else(|| {
            self.commit_candidate(
                serial,
                eligible,
                epoch,
                cfg!(target_os = "linux"),
                Pipe::connect,
            )
        });
        let gain = self.level();
        let p = self.current.as_mut().unwrap();
        let c = &p.clock;
        c.level.store(gain, Relaxed);
        c.analysis.store(self.analysis, Relaxed);
        if p.stream.is_none()
            && p.consumer.is_some()
            && playing
            && epoch & 1 == 0
            && epoch == p.generation
            && !p.clock.device_error.load(Acquire)
            && p.connect().is_err()
        {
            p.clock.device_error.store(true, Release);
            decode::cancel(&p.clock);
            self.retry.failed(Instant::now(), epoch);
        }
        let c = &p.clock;
        let unavailable = epoch & 1 != 0
            || epoch != p.generation
            || c.device_error.load(Acquire)
            || (p.stream.is_none() && p.consumer.is_none());
        let frames = c.consumed.load(Acquire);
        let ended = !unavailable && c.ended.load(Acquire);
        let failed = !unavailable && c.failed.load(Acquire);
        let on = playing && !unavailable && !ended && !failed;
        c.enabled.store(on, Release);
        let buffered = c.written.load(Acquire).saturating_sub(frames);
        let running = on && frames > 0 && (buffered > 0 || c.eof.load(Acquire));
        let status = if failed {
            "error"
        } else if ended || !playing {
            "paused"
        } else if running {
            "playing"
        } else {
            "buffering"
        };
        let mut state = json!({"status":status,"position":p.position(),"duration":f64::from_bits(c.duration.load(Acquire)),"rate":p.rate,"ended":ended,"advancing":running,"ready":frames+buffered>0,"deviceUnavailable":unavailable,"stalls":c.starved.load(Acquire),"bufferSeconds":buffered as f64/HZ as f64,"timingUs":[c.request.load(Acquire),c.byte.load(Acquire),c.decoded.load(Acquire),c.first.load(Acquire)]});
        if let Some(exchange) = exchange {
            state["exchange"] = json!(exchange)
        }
        if self.analysis {
            state["meter"] = json!(
                c.levels
                    .iter()
                    .map(|v| f32::from_bits(v.load(Relaxed) as u32).min(1.))
                    .collect::<Vec<_>>()
            )
        }
        Ok(state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn mock(url: &str) -> Pipe {
        let (mut tx, rx) = rtrb::RingBuffer::new(2);
        tx.push([0.25; 2]).unwrap();
        let clock = Arc::new(Clock::new());
        clock.written.store(1, Release);
        Pipe {
            clock,
            consumer: Some(rx),
            stream: None,
            url: url.into(),
            start: 0.,
            rate: 1.,
            generation: ROUTE.load(Acquire),
        }
    }
    #[test]
    fn enumerated_endpoint_open_failure_backs_off_before_decode() {
        let mut output = Output {
            current: Some(mock("retained")),
            ..Default::default()
        };
        let clock = output.current.as_ref().unwrap().clock.clone();
        clock.device_error.store(true, Release);
        clock.consumed.store(48000, Release);
        let epoch = ROUTE.load(Acquire);
        let start = Instant::now();
        let mut times = Vec::new();
        for ms in (0..=18000).step_by(50) {
            output
                .recover(start + Duration::from_millis(ms), epoch, true, |next| {
                    assert_eq!(next.start, 1.);
                    assert_eq!(next.clock.request.load(Acquire), 0);
                    times.push(ms);
                    Err("open failed".into())
                })
                .unwrap();
        }
        assert_eq!(times, [0, 250, 750, 1750, 3750, 7750, 15750]);
        assert!(Arc::ptr_eq(&clock, &output.current.as_ref().unwrap().clock));
        assert!(clock.cancel.is_cancelled());
        let now = start + Duration::from_secs(19);
        output
            .recover(now, epoch + 2, true, |_| {
                times.push(19000);
                Err("new endpoint".into())
            })
            .unwrap();
        assert_eq!(times.len(), 8);
        println!("retry attempts ms={times:?}");
        output
            .recover(
                now + Duration::from_secs(10),
                epoch + 2,
                false,
                |_| panic!(),
            )
            .unwrap();
        let mut service = super::super::Service {
            output,
            ..Default::default()
        };
        service.timer.deadline = 5;
        assert!(service.pause_if_due(5, false));
        let play = service.may_output("sample");
        service
            .output
            .recover(now + Duration::from_secs(11), epoch + 2, play, |_| panic!())
            .unwrap();
        let next = mock("pending");
        let candidate = next.clock.clone();
        service.output.candidate = Some((1, next, 0.));
        service.revoke_output();
        assert!(candidate.cancel.is_cancelled());
        assert!(service.output.current.is_none() && service.output.candidate.is_none());
        assert_eq!(service.state["status"], "error");
        service
            .output
            .recover(now + Duration::from_secs(12), epoch + 2, true, |_| panic!())
            .unwrap();
    }
    #[test]
    fn reconnect_waits_for_a_live_endpoint_and_resume_intent() {
        let mut output = Output {
            current: Some(mock("retained")),
            ..Default::default()
        };
        let pipe = output.current.as_mut().unwrap();
        pipe.generation = pipe.generation.wrapping_add(2);
        let epoch = ROUTE.load(Acquire);
        assert!(!output.reconnect(epoch | 1, true, || panic!()));
        assert!(!output.reconnect(epoch, false, || panic!()));
        assert!(!output.reconnect(epoch, true, || false));
        assert_eq!(output.current.as_ref().unwrap().url, "retained");
        assert!(output.reconnect(epoch, true, || true));
    }
    #[test]
    fn analysis_is_optional_and_gain_ramps_once_over_300ms() {
        let (mut tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        let clock = Arc::new(Clock::new());
        clock.enabled.store(true, Release);
        let mut render = Render::new(rx, clock.clone(), ROUTE.load(Acquire));
        clock.level.store(0.5f32.to_bits() as u64, Release);
        let mut block = [0.; 480];
        for i in 0..60 {
            for _ in 0..240 {
                tx.push([0.5; 2]).unwrap();
            }
            clock.analysis.store(i > 0, Release);
            assert_eq!(render.fill(&mut block), 240);
            assert!((block[479] - 0.25 * (i + 1) as f32 / 60.).abs() < 0.0001);
            assert_eq!(clock.levels[17].load(Acquire) > 0, i > 0);
        }
        assert_eq!(render.left, 0);
        assert_eq!(clock.levels.len(), 18);
    }
    #[test]
    fn first_source_keeps_versioned_switches_but_not_previous_gain() {
        let mut service = super::super::Service::default();
        for (action, value, rev) in [
            ("loudness", 1, 9),
            ("analysis", 1, 1),
            ("loudness", 0, 8),
            ("loudness-gain", 6, 100),
        ] {
            assert!(service.consume_early_setting(
                &json!({"action":action,"value":value,"settingsRevision":rev})
            ));
        }
        service.track = json!({"id":"same"});
        service.engine = "device".into();
        service.session = "new".into();
        let mut gain = json!({"action":"loudness-gain","id":"same","session":"device:old","value":6,"settingsRevision":100});
        assert!(service.consume_early_setting(&gain));
        gain["session"] = json!("device:new");
        assert!(!service.consume_early_setting(&gain));
        let o = &mut service.output;
        o.begin_source(&json!({"volume":0.8,"loudnessGainDb":-6}));
        assert!(o.loudness && o.analysis);
        assert!((f32::from_bits(o.level() as u32) - 0.401).abs() < 0.001);
        o.configure(
            &json!({"action":"loudness","value":0,"settingsRevision":8}),
            false,
        );
        assert!(o.loudness);
        o.configure(
            &json!({"action":"analysis","value":0,"settingsRevision":2}),
            false,
        );
        o.configure(
            &json!({"action":"analysis","value":1,"settingsRevision":1}),
            false,
        );
        o.begin_source(&json!({"volume":0.8}));
        assert!(!o.analysis);
        assert_eq!(o.gain, 0.);
        assert_eq!(o.settings, 9.);
    }
    #[test]
    fn exclusive_stream_survives_pause_and_releases_before_swap_and_recovery() {
        let epoch = ROUTE.load(Acquire);
        let mut pipe = mock("old");
        let exclusive = Arc::new(());
        pipe.consumer.take();
        pipe.stream = Some(StreamLease::Injected {
            _handle: exclusive.clone(),
        });
        pipe.clock.consumed.store(HZ as u64, Release);
        let mut out = Output {
            current: Some(pipe),
            ..Default::default()
        };
        for play in [true, false, true] {
            let state = out.run(&json!({"action":"sample"}), play, 0, true).unwrap();
            assert_eq!(state["position"], 1.);
            assert_eq!(state["deviceUnavailable"], false);
            assert_eq!(Arc::strong_count(&exclusive), 2);
            assert_eq!(
                out.current.as_ref().unwrap().clock.enabled.load(Acquire),
                play
            );
        }
        let mut candidate = mock("new");
        candidate.start = 1.;
        out.candidate = Some((1, candidate, 0.));
        assert_eq!(
            out.commit_candidate(1, true, epoch, true, |_| {
                assert_eq!(Arc::strong_count(&exclusive), 1, "PCM still busy");
                Err("injected open failure".into())
            }),
            Some("failed")
        );
        assert!(out.candidate.is_none());
        assert!(out.disconnected());
        assert_eq!(out.current.as_ref().unwrap().url, "old");
        out.recover(Instant::now(), epoch, false, |_| panic!("paused"))
            .unwrap();
        let mut opened = false;
        out.recover(Instant::now(), epoch, true, |p| {
            opened = true;
            assert_eq!(Arc::strong_count(&exclusive), 1);
            assert_eq!(p.url, "old");
            assert_eq!(p.start, 1.);
            p.consumer.take();
            p.stream = Some(StreamLease::Injected {
                _handle: exclusive.clone(),
            });
            Ok(())
        })
        .unwrap();
        assert!(opened && !out.disconnected());
        assert_eq!(Arc::strong_count(&exclusive), 2);
        let restored = out.current.as_ref().unwrap();
        restored.clock.device_error.store(true, Release);
        assert!(out.disconnected());
        out.recover(Instant::now(), epoch, false, |_| {
            panic!("unplug must not fall back")
        })
        .unwrap();
        assert_eq!(Arc::strong_count(&exclusive), 1);
        assert_eq!(out.current.as_ref().unwrap().position(), 1.);
    }

    #[test]
    fn only_owner_can_commit_a_swap() {
        let mut o = Output {
            current: Some(mock("old")),
            ..Default::default()
        };
        let epoch = ROUTE.load(Acquire);
        for invalid in [(1, true), (2, false)] {
            o.candidate = Some((2, mock("new"), 0.));
            assert_eq!(
                o.commit_candidate(invalid.0, invalid.1, epoch, false, |_| panic!()),
                Some("failed")
            );
            assert_eq!(o.current.as_ref().unwrap().url, "old");
        }
        o.candidate = Some((3, mock("new"), 0.));
        o.cancel();
        assert_eq!(
            o.commit_candidate(3, true, epoch, false, |_| panic!()),
            None
        );
        assert_eq!(o.current.as_ref().unwrap().url, "old");
        o.candidate = Some((4, mock("new"), 0.));
        assert_eq!(
            o.commit_candidate(4, true, epoch, false, |_| Ok(())),
            Some("accepted")
        );
        o.cancel();
        assert_eq!(o.current.as_ref().unwrap().url, "new");
        assert_eq!(
            o.commit_candidate(4, true, epoch, false, |_| panic!()),
            None
        );
    }
    #[test]
    fn silence_is_not_consumption_and_eof_waits_for_hardware() {
        let (mut tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        assert_eq!(tx.slots(), 24000);
        let clock = Arc::new(Clock::new());
        clock.enabled.store(true, Release);
        clock.level.store(1f32.to_bits() as u64, Relaxed);
        let mut render = Render::new(rx, clock.clone(), ROUTE.load(Acquire));
        let mut out = [9.; 8];
        let info = |ms| {
            cpal::OutputCallbackInfo::new(cpal::OutputStreamTimestamp {
                callback: cpal::StreamInstant::new(0, ms * 1_000_000u32),
                playback: cpal::StreamInstant::new(0, (ms + 5) * 1_000_000u32),
            })
        };
        tx.push([0.5, 0.25]).unwrap();
        render.render(&mut out, &info(0));
        assert_eq!(out, [0.5, 0.25, 0., 0., 0., 0., 0., 0.]);
        assert_eq!(clock.starved.load(Acquire), 3);
        assert_eq!(clock.consumed.load(Acquire), 1);
        tx.push([0.25; 2]).unwrap();
        clock.eof.store(true, Release);
        render.render(&mut out, &info(1));
        render.render(&mut out, &info(6));
        assert!(!clock.ended.load(Acquire));
        render.render(&mut out, &info(7));
        assert!(clock.ended.load(Acquire));
        assert_eq!(clock.consumed.load(Acquire), 2);
        render.generation = render.generation.wrapping_add(2);
        tx.push([0.5; 2]).unwrap();
        assert_eq!(render.fill(&mut out), 0);
        assert_eq!(render.rx.slots(), 1);
    }

    #[test]
    fn negotiates_surround_mono_integer_and_non_48k_endpoints() {
        let cand = |sample_format, channels, min_sample_rate, max_sample_rate| ConfigCandidate {
            sample_format,
            channels,
            min_sample_rate,
            max_sample_rate,
        };
        // Standard device: prefers F32 stereo 48kHz when available alongside other formats.
        let picked = select_config([
            cand(cpal::SampleFormat::I16, 2, 44100, 48000),
            cand(cpal::SampleFormat::F32, 6, 48000, 48000),
            cand(cpal::SampleFormat::F32, 2, 44100, 96000),
        ])
        .unwrap();
        assert_eq!(
            picked,
            SelectedConfig {
                sample_format: cpal::SampleFormat::F32,
                channels: 2,
                sample_rate: 48000
            }
        );

        // Windows WASAPI 5.1 / 7.1 surround or spatial audio endpoint (F32 6ch/8ch only).
        let surround = select_config([
            cand(cpal::SampleFormat::F32, 8, 48000, 48000),
            cand(cpal::SampleFormat::F32, 6, 48000, 48000),
        ])
        .unwrap();
        assert_eq!(surround.channels, 6);
        assert_eq!(surround.sample_format, cpal::SampleFormat::F32);
        assert_eq!(surround.sample_rate, 48000);

        // Mono Bluetooth HFP endpoint (16kHz I16 only).
        let mono_bt = select_config([cand(cpal::SampleFormat::I16, 1, 16000, 16000)]).unwrap();
        assert_eq!(
            mono_bt,
            SelectedConfig {
                sample_format: cpal::SampleFormat::I16,
                channels: 1,
                sample_rate: 16000
            }
        );

        // Linux ALSA S16_LE / S32_LE hardware endpoint at 44.1kHz prefers I32 over I16.
        let alsa = select_config([
            cand(cpal::SampleFormat::I16, 2, 44100, 44100),
            cand(cpal::SampleFormat::I32, 2, 44100, 44100),
        ])
        .unwrap();
        assert_eq!(
            alsa,
            SelectedConfig {
                sample_format: cpal::SampleFormat::I32,
                channels: 2,
                sample_rate: 44100
            }
        );

        // Unsupported formats or invalid channel/rate bounds are rejected cleanly.
        assert!(
            select_config([
                cand(cpal::SampleFormat::U8, 2, 48000, 48000),
                cand(cpal::SampleFormat::F32, 0, 48000, 48000),
                cand(cpal::SampleFormat::F32, 2, 4000, 4000),
            ])
            .is_none()
        );
    }

    #[test]
    fn renders_mono_surround_integer_samples_and_resampled_rates_safely() {
        // 1) Mono downmix + I16 conversion
        let (mut tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        let clock = Arc::new(Clock::new());
        clock.enabled.store(true, Release);
        clock.level.store(1f32.to_bits() as u64, Relaxed);
        let mut mono = Render::with_format(rx, clock.clone(), ROUTE.load(Acquire), 1, HZ);
        tx.push([0.8, 0.2]).unwrap();
        let mut out_i16 = [99i16; 2];
        assert_eq!(mono.fill(&mut out_i16), 1);
        assert!((out_i16[0] as f32 / i16::MAX as f32 - 0.5).abs() < 0.01);
        assert_eq!(out_i16[1], 0);

        // 2) 5.1 surround (6ch) + I32 conversion places stereo on FL/FR and leaves other channels silent.
        let (mut tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        let clock = Arc::new(Clock::new());
        clock.enabled.store(true, Release);
        clock.level.store(1f32.to_bits() as u64, Relaxed);
        let mut surround = Render::with_format(rx, clock.clone(), ROUTE.load(Acquire), 6, HZ);
        tx.push([0.5, -0.25]).unwrap();
        let mut out_i32 = [123i32; 6];
        assert_eq!(surround.fill(&mut out_i32), 1);
        assert!((out_i32[0] as f64 / i32::MAX as f64 - 0.5).abs() < 0.001);
        assert!((out_i32[1] as f64 / i32::MAX as f64 + 0.25).abs() < 0.001);
        assert_eq!(&out_i32[2..], &[0, 0, 0, 0]);

        // 3) 44.1kHz downsampling consumes input frames at 48kHz and outputs proportional 44.1kHz frames.
        let (mut tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        let clock = Arc::new(Clock::new());
        clock.enabled.store(true, Release);
        clock.level.store(1f32.to_bits() as u64, Relaxed);
        let mut rate441 = Render::with_format(rx, clock.clone(), ROUTE.load(Acquire), 2, 44100);
        for _ in 0..480 {
            tx.push([0.5, -0.5]).unwrap();
        }
        clock.eof.store(true, Release);
        let mut out_441 = vec![0f32; 500 * 2];
        let written = rate441.fill(&mut out_441);
        assert!(
            (440..=442).contains(&written),
            "expected ~441 frames, got {written}"
        );
        assert_eq!(clock.consumed.load(Acquire), 480);
        assert!((out_441[0] - 0.5).abs() < 1e-5);
        assert!((out_441[1] + 0.5).abs() < 1e-5);

        // 4) 96kHz upsampling doubles output frame count and reaches EOF cleanly.
        let (mut tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        let clock = Arc::new(Clock::new());
        clock.enabled.store(true, Release);
        clock.level.store(1f32.to_bits() as u64, Relaxed);
        let mut rate96 = Render::with_format(rx, clock.clone(), ROUTE.load(Acquire), 2, 96000);
        for _ in 0..10 {
            tx.push([0.25, 0.75]).unwrap();
        }
        clock.eof.store(true, Release);
        let mut out_96 = vec![0f32; 30 * 2];
        let written = rate96.fill(&mut out_96);
        assert_eq!(written, 20);
        assert_eq!(clock.consumed.load(Acquire), 10);
    }

    #[cfg(not(bm_portable))]
    #[test]
    fn apple_dispatch_handles_unknown_duration_without_hardware_error() {
        let req = CString::new(
            json!({
                "action": "play",
                "position": 85.0,
                "automaticResume": {
                    "enabled": true,
                    "thresholdSeconds": 600.0,
                    "collection": false,
                    "durationSeconds": 0.0
                }
            })
            .to_string(),
        )
        .unwrap();
        let res = dispatch(req).expect("durationSeconds == 0 must not return NULL / device error");
        assert_eq!(res["position"], 0.0);

        let req_intro = CString::new(
            json!({
                "action": "play",
                "position": 85.0,
                "automaticResume": {
                    "enabled": true,
                    "thresholdSeconds": 600.0,
                    "collection": false,
                    "durationSeconds": 0.0,
                    "introSeconds": 5.0
                }
            })
            .to_string(),
        )
        .unwrap();
        let res_intro =
            dispatch(req_intro).expect("intro floor must be preserved when duration == 0");
        assert_eq!(res_intro["position"], 5.0);
    }
}

#[cfg(test)]
mod cancellation {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        time::{sleep, timeout},
    };

    async fn get(server: &TcpListener) -> (TcpStream, usize) {
        let (mut peer, _) = server.accept().await.unwrap();
        let mut headers = Vec::new();
        while !headers.ends_with(b"\r\n\r\n") {
            headers.push(peer.read_u8().await.unwrap());
            assert!(headers.len() < 4096);
        }
        let text = String::from_utf8(headers).unwrap().to_lowercase();
        let start = text
            .split_once("range: bytes=")
            .unwrap()
            .1
            .split_once('-')
            .unwrap()
            .0
            .parse()
            .unwrap();
        (peer, start)
    }
    async fn request(server: &TcpListener) -> TcpStream {
        let (peer, start) = get(server).await;
        assert_eq!(start, 0);
        peer
    }
    #[tokio::test]
    async fn retiring_decoders_interrupt_headers_body_and_keep_last_seek() {
        let scenario = async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/voice", listener.local_addr().unwrap());
            let mut retired = Vec::new();
            let mut output = Output::default();
            for i in 0..6 {
                output.current = Some(Pipe::new(url.clone(), 0., 1.).unwrap());
                let mut socket = request(&listener).await;
                let c = output.current.as_ref().unwrap().clock.clone();
                if i % 2 == 1 {
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4096\r\n\r\nRIFF")
                        .await
                        .unwrap();
                    while c.byte.load(Acquire) == 0 {
                        sleep(Duration::from_millis(1)).await
                    }
                }
                output.stop();
                retired.push((socket, c));
            }
            sleep(Duration::from_millis(200)).await;
            let alive = retired.iter().filter(|(_, c)| !c.eof.load(Acquire)).count();
            println!("retired={} live_at_200ms={alive}", retired.len());
            assert_eq!(alive, 0);
            for (mut socket, _) in retired {
                assert_eq!(socket.read(&mut [0]).await.unwrap(), 0);
            }
            // Keep both workers in HTTP. Superseded seeks in the mailbox
            // must not reach the network even before either worker retires.
            let active = Pipe::new(url.clone(), 0., 1.).unwrap();
            let mut header = request(&listener).await;
            let candidate = Pipe::new(url.clone(), 0., 1.).unwrap();
            let mut body = request(&listener).await;
            body.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4096\r\n\r\nRIFF")
                .await
                .unwrap();
            for i in (1..=32).rev() {
                output.stop();
                output.current = Some(Pipe::new(url.clone(), i as f64 / 20., 1.).unwrap());
                assert_eq!(decode::counts(), (2, 1));
            }
            drop(active);
            assert_eq!(header.read(&mut [0]).await.unwrap(), 0);
            println!("cancelled active header, serving final seek");
            // 250 ms mono PCM, 8 kHz. The final 50 ms seek must decode.
            let mut wav=b"RIFF\xc4\x0f\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\xa0\x0f\0\0".to_vec();
            wav.resize(4044, 4);
            let pipe = output.current.as_mut().unwrap();
            let serve = async {
                loop {
                    let (mut last, offset) = get(&listener).await;
                    println!("fixture requested offset={offset}");
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nConnection: close\r\nContent-Length: {}\r\nContent-Range: bytes {offset}-4043/4044\r\n\r\n",
                        wav.len() - offset
                    );
                    last.write_all(header.as_bytes()).await.unwrap();
                    last.write_all(&wav[offset..]).await.unwrap();
                }
            };
            tokio::select! {
                _=serve=>unreachable!(),
                _=async {while !pipe.clock.eof.load(Acquire){sleep(Duration::from_millis(2)).await}}=>{}
            }
            assert!(!pipe.clock.failed.load(Acquire));
            assert_eq!(pipe.position(), 0.05);
            let rx = pipe.consumer.as_mut().unwrap();
            println!(
                "workers=2 pending_after_completion={} seeks=32 last_frames={}",
                decode::counts().1,
                rx.slots()
            );
            assert!(rx.pop().unwrap()[0] > 0.);
            drop(candidate);
            output.stop();
            assert_eq!(body.read(&mut [0]).await.unwrap(), 0);
            assert_eq!(decode::counts(), (2, 0));
        };
        timeout(Duration::from_secs(5), scenario)
            .await
            .expect("decoder cancellation timed out");
    }
    #[test]
    fn route_epoch_advances_without_deprecated_fetch_update() {
        let route = AtomicU64::new(0);
        advance_route(&route, false);
        assert_eq!(route.load(Acquire), 2);
        advance_route(&route, true);
        assert_eq!(route.load(Acquire), 5);
        advance_route(&route, false);
        assert_eq!(route.load(Acquire), 6);
        route.store(u64::MAX, Release);
        advance_route(&route, false);
        assert_eq!(route.load(Acquire), 0);
        route.store(u64::MAX - 1, Release);
        advance_route(&route, true);
        assert_eq!(route.load(Acquire), 1);
    }
}
