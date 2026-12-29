//! Only the consumer owns the ring read index. No UI or service calls in render.
use super::decode;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char},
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
unsafe extern "C" {
    fn bm_output_dispatch(request: *const c_char) -> *mut c_char;
}
#[unsafe(no_mangle)]
extern "C" fn bm_endpoint(sleeping: bool) {
    ROUTE
        .fetch_update(AcqRel, Acquire, |old| {
            Some((old | 1).wrapping_add(1) | sleeping as u64)
        })
        .ok();
}
fn endpoint() -> Option<(cpal::Device, cpal::StreamConfig)> {
    let device = cpal::default_host().default_output_device()?;
    let config = device
        .supported_output_configs()
        .ok()?
        .find(|r| {
            r.sample_format() == cpal::SampleFormat::F32
                && r.channels() == 2
                && r.min_sample_rate() <= HZ
                && r.max_sample_rate() >= HZ
        })?
        .with_sample_rate(HZ)
        .config();
    Some((device, config))
}
pub fn available() -> bool {
    endpoint().is_some()
}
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
    pub cancel: AtomicBool,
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
            cancel: false.into(),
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
    tail: Option<cpal::StreamInstant>,
    gain: f32,
    target: f32,
    left: usize,
    coeff: [f32; 16],
}
impl Render {
    fn new(rx: rtrb::Consumer<Frame>, c: Arc<Clock>, generation: u64) -> Self {
        let gain = f32::from_bits(c.level.load(Relaxed) as u32);
        Self {
            rx,
            c,
            generation,
            tail: None,
            gain,
            target: gain,
            left: 0,
            coeff: std::array::from_fn(|k| {
                2. * (std::f32::consts::TAU * 80. * 1.38_f32.powi(k as i32) / HZ as f32).cos()
            }),
        }
    }
    fn fill(&mut self, out: &mut [f32]) -> usize {
        out.fill(0.);
        let c = &self.c;
        if !c.enabled.load(Acquire) || ROUTE.load(Acquire) != self.generation {
            return 0;
        }
        let target = f32::from_bits(c.level.load(Relaxed) as u32);
        if target != self.target {
            self.target = target;
            self.left = HZ as usize * 3 / 10;
        }
        let mut n = 0;
        let analyze = c.analysis.load(Relaxed);
        let (mut a, mut b, mut sum, mut peak) = ([0f32; 16], [0f32; 16], 0f32, 0f32);
        for dest in out.as_chunks_mut::<2>().0 {
            let Ok([l, r]) = self.rx.pop() else { break };
            if self.left > 0 {
                self.gain += (self.target - self.gain) / self.left as f32;
                self.left -= 1
            }
            dest[0] = (l * self.gain).clamp(-1., 1.);
            dest[1] = (r * self.gain).clamp(-1., 1.);
            if analyze && n < 256 {
                sum += l * l;
                peak = peak.max(l.abs());
                for k in 0..16 {
                    let v = l + self.coeff[k] * a[k] - b[k];
                    b[k] = a[k];
                    a[k] = v
                }
            }
            n += 1;
        }
        if n > 0 {
            c.mark(&c.first);
            c.consumed.fetch_add(n as u64, Release);
            if analyze {
                let len = n.min(256) as f32;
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
        if n * 2 < out.len() && !c.eof.load(Acquire) && c.consumed.load(Relaxed) > 0 {
            c.starved.fetch_add((out.len() / 2 - n) as u64, Relaxed);
        }
        n
    }
    fn render(&mut self, out: &mut [f32], info: &cpal::OutputCallbackInfo) {
        let ts = info.timestamp();
        let n = self.fill(out);
        if n > 0 {
            self.tail = ts
                .playback
                .add(Duration::from_secs_f64(n as f64 / HZ as f64));
        }
        if self.c.eof.load(Acquire)
            && self.rx.is_empty()
            && self.tail.is_some_and(|end| ts.callback >= end)
        {
            self.c.ended.store(true, Release)
        }
    }
}
struct Pipe {
    clock: Arc<Clock>,
    consumer: Option<rtrb::Consumer<Frame>>,
    stream: Option<cpal::Stream>,
    url: String,
    start: f64,
    rate: f64,
    generation: u64,
}
impl Drop for Pipe {
    fn drop(&mut self) {
        self.clock.enabled.store(false, Release);
        self.clock.cancel.store(true, Release);
    }
}
impl Pipe {
    fn new(url: String, start: f64, rate: f64) -> Result<Self, String> {
        let (tx, rx) = rtrb::RingBuffer::new(CAPACITY);
        let clock = Arc::new(Clock::new());
        decode::spawn(url.clone(), start, rate, clock.clone(), tx).map_err(|e| e.to_string())?;
        Ok(Self {
            clock,
            consumer: Some(rx),
            stream: None,
            url,
            start,
            rate,
            generation: ROUTE.load(Acquire),
        })
    }
    fn connect(&mut self) -> Result<(), String> {
        let (device, config) = endpoint().ok_or("没有可用输出端点")?;
        let mut render = Render::new(
            self.consumer.take().ok_or("设备已绑定")?,
            self.clock.clone(),
            self.generation,
        );
        let c = self.clock.clone();
        let stream = device
            .build_output_stream(
                &config,
                move |out: &mut [f32], info| render.render(out, info),
                move |_| c.device_error.store(true, Release),
                None,
            )
            .map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        self.stream = Some(stream);
        Ok(())
    }
    fn position(&self) -> f64 {
        self.start + self.clock.consumed.load(Acquire) as f64 * self.rate / HZ as f64
    }
}
#[derive(Default)]
pub(super) struct Output {
    current: Option<Pipe>,
    candidate: Option<(u64, Pipe, f64)>,
    gain: f64,
    volume: f64,
    loudness: bool,
    settings: f64,
    analysis: bool,
}
impl Output {
    pub fn stop(&mut self) {
        self.current = None;
        self.candidate = None
    }
    pub fn cancel(&mut self) {
        self.candidate = None
    }
    pub fn disconnected(&self) -> bool {
        self.current.as_ref().is_some_and(|p| {
            p.generation != ROUTE.load(Acquire) || p.clock.device_error.load(Acquire)
        })
    }
    fn reconnect(&self, epoch: u64, playing: bool, ready: impl FnOnce() -> bool) -> bool {
        playing && self.disconnected() && epoch & 1 == 0 && ready()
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
                let current = self.current.as_ref().unwrap();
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
                    if connect(next).is_ok() && epoch == ROUTE.load(Acquire) {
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
                self.stop();
                self.volume = r["volume"].as_f64().unwrap_or(1.);
                self.gain = r["loudnessGainDb"].as_f64().unwrap_or(0.);
                self.current = Some(Pipe::new(
                    r["url"].as_str().ok_or("缺少音源")?.into(),
                    r["position"].as_f64().unwrap_or(0.),
                    r["rate"].as_f64().unwrap_or(1.).clamp(0.75, 2.),
                )?);
            }
            "volume" => self.volume = value,
            "analysis" => self.analysis = value > 0.,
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
        if matches!(action, "seek" | "rate") || self.reconnect(epoch, playing, available) {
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
            self.current = Some(Pipe::new(p.url.clone(), position, rate)?);
            if self.candidate.is_some() {
                exchange = Some("failed");
                self.cancel();
            }
        }
        exchange =
            exchange.or_else(|| self.commit_candidate(serial, eligible, epoch, Pipe::connect));
        let gain = self.level();
        let p = self.current.as_mut().unwrap();
        let c = &p.clock;
        c.level.store(gain, Relaxed);
        c.analysis.store(self.analysis, Relaxed);
        if p.stream.is_none() && epoch & 1 == 0 && epoch == p.generation && p.connect().is_err() {
            p.clock.device_error.store(true, Release)
        }
        let c = &p.clock;
        let unavailable = epoch & 1 != 0 || epoch != p.generation || c.device_error.load(Acquire);
        let frames = c.consumed.load(Acquire);
        let ended = c.ended.load(Acquire);
        let failed = c.failed.load(Acquire);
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
    fn only_owner_can_commit_a_swap() {
        let mut o = Output {
            current: Some(mock("old")),
            ..Default::default()
        };
        let epoch = ROUTE.load(Acquire);
        for invalid in [(1, true), (2, false)] {
            o.candidate = Some((2, mock("new"), 0.));
            assert_eq!(
                o.commit_candidate(invalid.0, invalid.1, epoch, |_| panic!()),
                Some("failed")
            );
            assert_eq!(o.current.as_ref().unwrap().url, "old");
        }
        o.candidate = Some((3, mock("new"), 0.));
        o.cancel();
        assert_eq!(o.commit_candidate(3, true, epoch, |_| panic!()), None);
        assert_eq!(o.current.as_ref().unwrap().url, "old");
        o.candidate = Some((4, mock("new"), 0.));
        assert_eq!(
            o.commit_candidate(4, true, epoch, |_| Ok(())),
            Some("accepted")
        );
        o.cancel();
        assert_eq!(o.current.as_ref().unwrap().url, "new");
        assert_eq!(o.commit_candidate(4, true, epoch, |_| panic!()), None);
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
}
