mod codec;
mod logging;
mod standard;
use super::{
    Outcome, PluginFailure,
    protocol::{
        self, API_VERSION, CancelReason, FRAME_LIMIT, HostFrame, SOURCE_LIMIT, WorkerFrame,
    },
};
use rquickjs::context::MultiWith;
use rquickjs::{
    Context, Ctx, Error, Function, Module, Object, Promise, Runtime, Value as JsValue,
    function::Func,
    loader::{ImportAttributes, Loader, Resolver},
    module::Declared,
};
use serde_json::Value;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    io::{self, Read, Write},
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

const BOOT: &str = "bilimusic/runtime.mjs";
const ENTRY: &str = "plugin/entry.mjs";
const PREACT: &str = "bilimusic/preact.mjs";
const PREACT_SOURCE: &str = include_str!(concat!(env!("OUT_DIR"), "/preact.mjs"));
const STANDARD_MODULE: &str = "bilimusic/standard-ui.mjs";
const INTERNAL_RUNTIME: &str = "bilimusic/standard-view-runtime.mjs";
const INTERNAL_RUNTIME_SOURCE: &str = r#"import { getInternalRuntime } from "bilimusic/standard-ui.mjs";
const r = getInternalRuntime();
export function registerRoot(...a) { return r.registerRoot(...a) }
export function unregisterRoot(...a) { return r.unregisterRoot(...a) }
export function registerLifecycle(...a) { return r.registerLifecycle(...a) }
export function unregisterLifecycle(...a) { return r.unregisterLifecycle(...a) }
export function snapshotVersion(...a) { return r.snapshotVersion(...a) }
export function coverSnapshot(...a) { return r.coverSnapshot(...a) }
export function pendingDirty(...a) { return r.pendingDirty(...a) }
export function pendingFrame(...a) { return r.pendingFrame(...a) }
export function withPageContext(...a) { return r.withPageContext(...a) }
export function prepareNormalTask(...a) { return r.prepareNormalTask(...a) }
export function isActive(...a) { return r.isActive(...a) }
export function registerEntryBuild(...a) { return r.registerEntryBuild(...a) }
export function createCopyHandle(...a) { return r.createCopyHandle(...a) }
"#;
const SDK: &str = "@bilimusic/plugin-sdk/sdk.mjs";
const CONTRACT: &str = "@bilimusic/plugin-sdk/contract.mjs";
const WEBVIEW: &str = "@bilimusic/plugin-sdk/webview.mjs";
const SDK_SOURCE: &str = include_str!("../../../packages/plugin-sdk/sdk.mjs");
const CONTRACT_SOURCE: &str = include_str!("../../../packages/plugin-sdk/contract.mjs");
const WEBVIEW_SOURCE: &str = include_str!("../../../packages/plugin-sdk/webview.mjs");
const HEAP_LIMIT: usize = 48 * 1024 * 1024;
const STACK_LIMIT: usize = 512 * 1024;
const INTERPRETER_BUDGET: Duration = Duration::from_millis(1500);
const DEFAULT_EVAL_TIMEOUT_MS: u64 = 2000;
const DEFAULT_EVAL_MAX_DEPTH: u64 = 5;

struct BuiltinModules;

impl Resolver for BuiltinModules {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        match (base, name) {
            (BOOT | ENTRY, "@bilimusic/plugin-sdk") => Ok(SDK.to_owned()),
            (path, "preact") if path.starts_with("code/") => Ok(PREACT.to_owned()),
            (path, "@bilimusic/standard-view-runtime") if path.starts_with("code/") => {
                Ok(INTERNAL_RUNTIME.to_owned())
            }
            (INTERNAL_RUNTIME, "bilimusic/standard-ui.mjs") => Ok(STANDARD_MODULE.to_owned()),
            (SDK, "./contract.mjs") => Ok(CONTRACT.to_owned()),
            (CONTRACT, "./webview.mjs") => Ok(WEBVIEW.to_owned()),
            _ => Err(Error::new_resolving_message(
                base,
                name,
                "plug-in imports must be bundled",
            )),
        }
    }
}

impl Loader for BuiltinModules {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js, Declared>> {
        let code = match name {
            PREACT => PREACT_SOURCE,
            STANDARD_MODULE => include_str!("standard_ui.mjs"),
            INTERNAL_RUNTIME => INTERNAL_RUNTIME_SOURCE,
            SDK => SDK_SOURCE,
            CONTRACT => CONTRACT_SOURCE,
            WEBVIEW => WEBVIEW_SOURCE,
            _ => return Err(Error::new_loading(name)),
        };
        Module::declare(ctx.clone(), name, code)
    }
}

#[derive(Default)]
struct Outbox {
    frames: Vec<WorkerFrame>,
    bytes: usize,
    current_invocation: Option<u64>,
}

impl Outbox {
    fn set_invocation(&mut self, invocation: Option<u64>) {
        self.current_invocation = invocation;
    }

    fn push(&mut self, frame: String) -> rquickjs::Result<()> {
        if self.bytes.saturating_add(frame.len()) > FRAME_LIMIT || self.frames.len() >= 32 {
            return Err(Error::new_from_js_message(
                "string",
                "frame",
                "message limit exceeded",
            ));
        }
        let length = frame.len();
        let mut frame: WorkerFrame = serde_json::from_str(&frame)
            .map_err(|_| Error::new_from_js_message("string", "frame", "invalid message"))?;
        match &mut frame {
            WorkerFrame::Call { invocation, .. } | WorkerFrame::Cancel { invocation, .. } => {
                if invocation.is_none() {
                    *invocation = self.current_invocation;
                }
            }
            WorkerFrame::StandardEvent { .. } => {}
            _ => {
                return Err(Error::new_from_js_message(
                    "string",
                    "frame",
                    "unexpected message",
                ));
            }
        }
        self.bytes += length;
        self.frames.push(frame);
        Ok(())
    }

    fn flush(&mut self, output: &mut impl Write) -> io::Result<()> {
        for frame in self.frames.drain(..) {
            protocol::write(output, &frame)?;
        }
        self.bytes = 0;
        Ok(())
    }
}

struct InvocationState {
    cancelled: AtomicBool,
    reason: Mutex<Option<CancelReason>>,
    eval_timeout_ms: AtomicU64,
}

impl InvocationState {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            reason: Mutex::new(None),
            eval_timeout_ms: AtomicU64::new(0),
        }
    }

    fn set_eval_timeout(&self, timeout_ms: u64) {
        self.eval_timeout_ms.store(timeout_ms, Ordering::Release);
    }

    fn is_eval(&self) -> bool {
        self.eval_timeout_ms.load(Ordering::Acquire) > 0
    }

    fn eval_timeout(&self) -> Option<Duration> {
        let timeout_ms = self.eval_timeout_ms.load(Ordering::Acquire);
        (timeout_ms > 0).then(|| Duration::from_millis(timeout_ms))
    }

    fn cancel(&self, reason: CancelReason) {
        {
            let mut slot = self
                .reason
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if slot.is_none() {
                *slot = Some(reason);
            }
        }
        // Set the flag only after the reason is visible so interrupt handlers
        // and failure attribution always observe a matching reason.
        self.cancelled.store(true, Ordering::Release);
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    fn reason(&self) -> Option<CancelReason> {
        if !self.is_cancelled() {
            return None;
        }
        *self
            .reason
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

fn cancel_failure(reason: CancelReason) -> PluginFailure {
    match reason {
        CancelReason::Cancelled => PluginFailure::new("cancelled", "插件操作已取消"),
        CancelReason::Timeout => PluginFailure::new("timeout", "插件执行已超时"),
    }
}

const MAX_TRACKED_INVOCATIONS: usize = 128;

/// Single owner of the worker's host input stream after the startup frame.
///
/// The reader thread records `Cancel` flags/reasons before forwarding frames,
/// so cancellation is visible to interpreter interrupt checks even while the
/// main thread is busy in synchronous JavaScript. The frame queue is
/// unbounded, so a full queue can never drop a cancellation or completion.
struct HostInput {
    frames: mpsc::Receiver<Option<HostFrame>>,
    invocations: Arc<Mutex<HashMap<u64, Arc<InvocationState>>>>,
}

impl HostInput {
    fn spawn(mut input: impl Read + Send + 'static) -> Self {
        let (sender, frames) = mpsc::channel();
        let invocations = Arc::new(Mutex::new(HashMap::new()));
        let reader = Arc::clone(&invocations);
        let _ = thread::Builder::new()
            .name("bilimusic-plugin-input".into())
            .spawn(move || {
                while let Ok(Some(frame)) = protocol::read::<_, HostFrame>(&mut input) {
                    match &frame {
                        HostFrame::Invoke { id, .. } => {
                            if let Ok(mut tracked) = reader.lock()
                                && tracked.len() < MAX_TRACKED_INVOCATIONS
                            {
                                tracked
                                    .entry(*id)
                                    .or_insert_with(|| Arc::new(InvocationState::new()));
                            }
                        }
                        HostFrame::Cancel { id, reason } => {
                            let state = reader
                                .lock()
                                .ok()
                                .and_then(|tracked| tracked.get(id).cloned());
                            if let Some(state) = state {
                                state.cancel(*reason);
                            }
                        }
                        HostFrame::Start { .. } | HostFrame::Complete { .. } => {}
                    }
                    if sender.send(Some(frame)).is_err() {
                        break;
                    }
                }
                let _ = sender.send(None);
            });
        Self {
            frames,
            invocations,
        }
    }

    fn recv(&self) -> io::Result<Option<HostFrame>> {
        self.frames
            .recv()
            .map_err(|_| io::Error::new(io::ErrorKind::UnexpectedEof, "worker input closed"))
    }

    fn invocation(&self, id: u64) -> Arc<InvocationState> {
        self.invocations
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .entry(id)
            .or_insert_with(|| Arc::new(InvocationState::new()))
            .clone()
    }

    fn finish(&self, id: u64) {
        self.invocations
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(&id);
    }
}

struct Budget {
    deadline: Arc<Mutex<Option<Instant>>>,
    expired: Arc<AtomicBool>,
    forced: Arc<AtomicBool>,
    instance_cancelled: Arc<AtomicBool>,
    current: Arc<Mutex<Option<Arc<InvocationState>>>>,
    inspect: Arc<logging::InspectClock>,
    // Bench harness only; production always uses INTERPRETER_BUDGET.
    #[cfg(test)]
    interpreter_budget: Duration,
}

impl Budget {
    fn install(runtime: &Runtime, cancelled: Arc<AtomicBool>) -> Self {
        let deadline = Arc::new(Mutex::new(None::<Instant>));
        let expired = Arc::new(AtomicBool::new(false));
        let forced = Arc::new(AtomicBool::new(false));
        let current = Arc::new(Mutex::new(None::<Arc<InvocationState>>));
        let inspect = logging::InspectClock::new();
        let clock = deadline.clone();
        let flag = expired.clone();
        let forced_flag = forced.clone();
        let active = current.clone();
        let instance = cancelled.clone();
        let inspect_clock = Arc::clone(&inspect);
        runtime.set_interrupt_handler(Some(Box::new(move || {
            let call_cancelled = active
                .lock()
                .ok()
                .and_then(|slot| slot.clone())
                .is_some_and(|state| state.is_cancelled());
            let budget_interrupted = instance.load(Ordering::Acquire)
                || call_cancelled
                || clock
                    .lock()
                    .ok()
                    .and_then(|value| *value)
                    .is_some_and(|limit| Instant::now() >= limit);
            if budget_interrupted {
                flag.store(true, Ordering::Relaxed);
                forced_flag.store(true, Ordering::Relaxed);
                inspect_clock.mark_budget_interrupt();
                return true;
            }
            inspect_clock.expired()
        })));
        Self {
            deadline,
            expired,
            forced,
            instance_cancelled: cancelled,
            current,
            inspect,
            #[cfg(test)]
            interpreter_budget: INTERPRETER_BUDGET,
        }
    }

    fn inspect_clock(&self) -> Arc<logging::InspectClock> {
        Arc::clone(&self.inspect)
    }

    fn begin(&self, state: Arc<InvocationState>) {
        *self
            .current
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(state);
        self.expired.store(false, Ordering::Relaxed);
        self.forced.store(false, Ordering::Relaxed);
        self.inspect.reset();
    }

    fn end(&self) {
        *self
            .current
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = None;
        self.clear();
        self.expired.store(false, Ordering::Relaxed);
        self.forced.store(false, Ordering::Relaxed);
        self.inspect.reset();
    }

    #[cfg(test)]
    fn set_interpreter_budget(&mut self, budget: Duration) {
        self.interpreter_budget = budget;
    }

    fn set(&self) {
        self.expired.store(false, Ordering::Relaxed);
        self.inspect.reset();
        let active_budget = self
            .current
            .lock()
            .ok()
            .and_then(|slot| slot.as_ref().and_then(|state| state.eval_timeout()));
        let budget = match active_budget {
            Some(budget) => budget,
            None => {
                #[cfg(test)]
                {
                    self.interpreter_budget
                }
                #[cfg(not(test))]
                {
                    INTERPRETER_BUDGET
                }
            }
        };
        *self.deadline.lock().expect("worker clock") = Some(Instant::now() + budget);
    }

    fn clear(&self) {
        *self.deadline.lock().expect("worker clock") = None;
    }

    fn cancelled_reason(&self) -> Option<CancelReason> {
        if self.instance_cancelled.load(Ordering::Acquire) {
            return Some(CancelReason::Cancelled);
        }
        self.current
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
            .and_then(|state| state.reason())
    }

    fn cancel_failure(&self) -> Option<PluginFailure> {
        self.cancelled_reason().map(cancel_failure)
    }

    fn forced(&self) -> bool {
        self.forced.load(Ordering::Relaxed)
    }

    fn interrupted(&self) -> bool {
        if self.cancelled_reason().is_some() {
            return true;
        }
        if self.expired.load(Ordering::Relaxed) {
            return true;
        }
        let overdue = self
            .deadline
            .lock()
            .ok()
            .and_then(|value| *value)
            .is_some_and(|limit| Instant::now() >= limit);
        if overdue {
            self.expired.store(true, Ordering::Relaxed);
        }
        overdue
    }

    fn failure(&self, ctx: &Ctx<'_>) -> PluginFailure {
        if let Some(failure) = self.cancel_failure() {
            return failure;
        }
        if self.interrupted() {
            let eval = self
                .current
                .lock()
                .ok()
                .and_then(|slot| slot.clone())
                .is_some_and(|state| state.is_eval());
            return if eval {
                PluginFailure::new("eval_timeout", "插件求值执行超时")
            } else {
                PluginFailure::new("timeout", "插件 JavaScript 执行超时")
            };
        }
        failure_from_exception(ctx.catch())
    }
}

fn failure_from_exception(exception: JsValue<'_>) -> PluginFailure {
    logging::report_exception(&exception);
    let code = exception
        .as_object()
        .and_then(|object| object.get::<_, String>("code").ok());
    let known = code.filter(|value| super::error_codes::SDK_CODES.contains(&value.as_str()));
    PluginFailure::new(
        known.unwrap_or_else(|| "internal".into()),
        "插件无法完成操作",
    )
}

struct Bridge<'js> {
    set_invocation: Function<'js>,
    complete: Function<'js>,
    cancel_pending: Function<'js>,
    count: Function<'js>,
    invoke: Function<'js>,
    evaluate: Function<'js>,
    plugin: Object<'js>,
    serialize: Function<'js>,
    shutdown: Function<'js>,
    deactivate: Option<Function<'js>>,
}

struct FinishSession<'a, 'js, W> {
    ctx: &'a Ctx<'js>,
    bridge: &'a Bridge<'js>,
    outbox: &'a RefCell<Outbox>,
    budget: &'a Budget,
    input: &'a HostInput,
    output: &'a mut W,
}

fn finish<'js, W: Write>(
    session: FinishSession<'_, 'js, W>,
    result: Promise<'js>,
    current_id: Option<u64>,
) -> Result<Value, PluginFailure> {
    let FinishSession {
        ctx,
        bridge,
        outbox,
        budget,
        input,
        output,
    } = session;
    let mut job_failure: Option<PluginFailure> = None;
    loop {
        loop {
            match ctx.drain_jobs() {
                Ok(()) => break,
                Err(_) if budget.interrupted() => return Err(budget.failure(ctx)),
                // 失败任务的异常由 rquickjs 保留；被 await 的 Promise 仍会
                // 通过 result 上报，所以继续 drain。若当前结果没有结算，
                // 最终要报告第一个异步任务异常，而不是归成超时。
                Err(job) => {
                    if job_failure.is_none() {
                        job_failure = Some(match job.into_value(ctx) {
                            Ok(exception) => failure_from_exception(exception),
                            Err(_) => PluginFailure::new("internal", "插件无法完成操作"),
                        });
                    }
                }
            }
        }
        outbox
            .borrow_mut()
            .flush(&mut *output)
            .map_err(|_| PluginFailure::protocol())?;
        let pending = bridge
            .count
            .call::<_, usize>(())
            .map_err(|_| budget.failure(ctx))?;
        if pending == 0 {
            let Some(settled) = result.result::<JsValue>() else {
                return Err(job_failure
                    .unwrap_or_else(|| PluginFailure::new("internal", "插件没有完成当前操作")));
            };
            let value = settled.map_err(|_| budget.failure(ctx))?;
            let data = bridge
                .serialize
                .call::<_, String>((value,))
                .map_err(|_| budget.failure(ctx))?;
            if data.len() > FRAME_LIMIT / 2 {
                return Err(PluginFailure::new("limit_exceeded", "插件返回的数据过大"));
            }
            return serde_json::from_str(&data)
                .map_err(|_| PluginFailure::new("invalid_argument", "插件返回的数据无法传输"));
        }

        budget.clear();
        let frame = input.recv().map_err(|_| PluginFailure::protocol())?;
        budget.set();
        match frame {
            Some(HostFrame::Complete { id, outcome, .. }) => {
                let encoded = match &outcome {
                    Ok(value) => serde_json::to_string(value),
                    Err(failure) => serde_json::to_string(failure),
                }
                .map_err(|_| PluginFailure::protocol())?;
                bridge
                    .complete
                    .call::<_, ()>((id, outcome.is_ok(), encoded))
                    .map_err(|_| budget.failure(ctx))?;
            }
            Some(HostFrame::Cancel { id, reason }) if Some(id) == current_id => {
                // Reject the invocation's pending host capabilities so the
                // plugin can unwind normally; the matching Return is written
                // after the JS jobs settle.
                let failure = cancel_failure(reason);
                bridge
                    .cancel_pending
                    .call::<_, usize>((failure.code, failure.message))
                    .map_err(|_| budget.failure(ctx))?;
            }
            // Stale or duplicate cancellations for other invocations are
            // idempotent; keep waiting for the current capability replies.
            Some(HostFrame::Cancel { .. }) => {}
            _ => return Err(PluginFailure::protocol()),
        }
    }
}

fn flush_logs(log_state: &logging::LogState, log_sender: Option<&mpsc::SyncSender<WorkerFrame>>) {
    if let Some(sender) = log_sender {
        log_state.flush_into(sender);
    }
}

struct SessionSink<W> {
    output: W,
    log_sender: Option<mpsc::SyncSender<WorkerFrame>>,
}

struct ActiveInvocation<'js> {
    id: u64,
    method: String,
    mode: u8,
    state: Arc<InvocationState>,
    eval_max_length: Option<usize>,
    kind: ActiveInvocationKind<'js>,
    job_failure: Option<PluginFailure>,
    pending_failure: Option<PluginFailure>,
    cancel_processed: Option<CancelReason>,
}

enum ActiveInvocationKind<'js> {
    Logic {
        promise: Promise<'js>,
    },
    Standard {
        promise: Promise<'js>,
        opening: Option<standard::StandardOpen<'js>>,
        page: String,
        generation: Option<u64>,
        timer: bool,
        frame: bool,
        message: bool,
    },
}

fn drain_jobs_for(
    ctx: &Ctx<'_>,
    budget: &Budget,
    job_failure: &mut Option<PluginFailure>,
) -> Result<(), PluginFailure> {
    loop {
        match ctx.drain_jobs() {
            Ok(()) => return Ok(()),
            Err(_) if budget.interrupted() => return Err(budget.failure(ctx)),
            Err(job) => {
                if job_failure.is_none() {
                    *job_failure = Some(match job.into_value(ctx) {
                        Ok(exception) => failure_from_exception(exception),
                        Err(_) => PluginFailure::new("internal", "插件无法完成操作"),
                    });
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_invocation_env<'js>(
    active: &ActiveInvocation<'js>,
    codec_mode: &Rc<Cell<u8>>,
    outbox: &Rc<RefCell<Outbox>>,
    budget: &Budget,
    logic_ctx: &Ctx<'js>,
    ui_ctx: &Ctx<'js>,
    bridge: &Bridge<'js>,
    pages: &standard::Pages<'js>,
    text_hook: &Option<Function<'js>>,
    sdk_hook: &Option<Function<'js>>,
) -> Result<(), PluginFailure> {
    outbox.borrow_mut().set_invocation(Some(active.id));
    budget.begin(active.state.clone());
    budget.set();
    codec_mode.set(active.mode);
    codec::apply_mode(&[text_hook.clone(), sdk_hook.clone()], active.mode)
        .map_err(|_| budget.failure(logic_ctx))?;
    match &active.kind {
        ActiveInvocationKind::Logic { .. } => bridge
            .set_invocation
            .call::<_, ()>((active.id,))
            .map_err(|_| budget.failure(logic_ctx)),
        ActiveInvocationKind::Standard {
            page,
            generation,
            message,
            ..
        } => {
            let page = if page.is_empty() {
                None
            } else {
                Some(page.as_str())
            };
            pages.set_invocation(ui_ctx, budget, Some(active.id), page, *generation, *message)
        }
    }
}

fn drain_active<'js>(
    active: &mut ActiveInvocation<'js>,
    logic_ctx: &Ctx<'js>,
    ui_ctx: &Ctx<'js>,
    budget: &Budget,
) -> Result<(), PluginFailure> {
    let job_failure = &mut active.job_failure;
    match &active.kind {
        ActiveInvocationKind::Logic { .. } => drain_jobs_for(logic_ctx, budget, job_failure),
        ActiveInvocationKind::Standard { .. } => drain_jobs_for(ui_ctx, budget, job_failure),
    }
}

fn take_opening<'js>(active: &mut ActiveInvocation<'js>) -> Option<standard::StandardOpen<'js>> {
    match &mut active.kind {
        ActiveInvocationKind::Standard { opening, .. } => opening.take(),
        ActiveInvocationKind::Logic { .. } => None,
    }
}

fn poll_active<'js>(
    active: &mut ActiveInvocation<'js>,
    logic_ctx: &Ctx<'js>,
    ui_ctx: &Ctx<'js>,
    bridge: &Bridge<'js>,
    pages: &standard::Pages<'js>,
    budget: &Budget,
) -> Result<Option<(Outcome, Option<standard::StandardOpen<'js>>)>, PluginFailure> {
    if let Some(failure) = active.pending_failure.take() {
        if matches!(
            &active.kind,
            ActiveInvocationKind::Standard { frame: true, .. }
        ) {
            let _ = pages.end_frame(ui_ctx, budget);
        }
        let _ = pages.flush_notifications(ui_ctx, budget);
        let opening = take_opening(active);
        return Ok(Some((Err(failure), opening)));
    }
    loop {
        if let ActiveInvocationKind::Logic { promise } = &active.kind {
            // Keep the logic-entry cleanup contract: a settled command still
            // waits for every host call and timer started by its async work,
            // so cancellation and completion release the pending quotas before
            // Return. Standard pages only complete once their promise settles.
            let pending = bridge
                .count
                .call::<_, usize>(())
                .map_err(|_| budget.failure(logic_ctx))?;
            if pending > 0 {
                return Ok(None);
            }
            let outcome = match promise.result::<JsValue>() {
                Some(Ok(value)) => {
                    let cancelled = active.cancel_processed.or_else(|| active.state.reason());
                    if let Some(reason) = cancelled {
                        Err(cancel_failure(reason))
                    } else {
                        let data = bridge
                            .serialize
                            .call::<_, String>((value,))
                            .map_err(|_| budget.failure(logic_ctx))?;
                        if let Some(max_length) = active.eval_max_length {
                            eval_outcome(active.id, &data, max_length)
                        } else if data.len() > FRAME_LIMIT / 2 {
                            Err(PluginFailure::new("limit_exceeded", "插件返回的数据过大"))
                        } else {
                            serde_json::from_str(&data).map_err(|_| {
                                PluginFailure::new("invalid_argument", "插件返回的数据无法传输")
                            })
                        }
                    }
                }
                Some(Err(_)) => Err(budget.failure(logic_ctx)),
                None => {
                    let cancelled = active.cancel_processed.or_else(|| active.state.reason());
                    if let Some(reason) = cancelled {
                        Err(cancel_failure(reason))
                    } else {
                        Err(active.job_failure.take().unwrap_or_else(|| {
                            PluginFailure::new("internal", "插件没有完成当前操作")
                        }))
                    }
                }
            };
            let opening = take_opening(active);
            return Ok(Some((outcome, opening)));
        }
        let frame = matches!(
            active.kind,
            ActiveInvocationKind::Standard { frame: true, .. }
        );
        if let Some(failure) = pages.take_failure(ui_ctx, budget)? {
            if frame {
                let _ = pages.end_frame(ui_ctx, budget);
            }
            let _ = pages.flush_notifications(ui_ctx, budget);
            let opening = take_opening(active);
            return Ok(Some((Err(failure), opening)));
        }
        let result = match &active.kind {
            ActiveInvocationKind::Standard { promise, .. } => promise.result::<JsValue>(),
            ActiveInvocationKind::Logic { .. } => unreachable!(),
        };
        match result {
            Some(Ok(value)) => {
                if frame {
                    if pages.pending_count(ui_ctx, budget, true)? > 0 {
                        return Ok(None);
                    }
                    let ended = pages.end_frame(ui_ctx, budget);
                    let flushed = pages.flush_notifications(ui_ctx, budget);
                    if let Some(failure) = pages.take_failure(ui_ctx, budget)? {
                        let opening = take_opening(active);
                        return Ok(Some((Err(failure), opening)));
                    }
                    flushed?;
                    let outcome = match ended {
                        Err(failure) => Err(failure),
                        Ok(result) => {
                            if let Some(reason) =
                                active.cancel_processed.or_else(|| active.state.reason())
                            {
                                Err(cancel_failure(reason))
                            } else {
                                Ok(result)
                            }
                        }
                    };
                    let opening = take_opening(active);
                    return Ok(Some((outcome, opening)));
                }
                let cancelled = active.cancel_processed.or_else(|| active.state.reason());
                // Resolving a nested timeout may run its parent's continuation
                // in this microtask turn. Drain its capability replies before
                // releasing the child invocation that owns those requests.
                if cancelled.is_none()
                    && matches!(
                        active.kind,
                        ActiveInvocationKind::Standard { timer: true, .. }
                    )
                    && pages.pending_count(ui_ctx, budget, true)? > 0
                {
                    return Ok(None);
                }
                let convert_factory = cancelled.is_none()
                    && matches!(
                        &active.kind,
                        ActiveInvocationKind::Standard { opening: Some(open), .. } if open.is_factory()
                    );
                if convert_factory {
                    let advance = match &mut active.kind {
                        ActiveInvocationKind::Standard {
                            promise, opening, ..
                        } => {
                            let Some(open) = opening.as_mut() else {
                                unreachable!();
                            };
                            match open.take_data() {
                                None => Err(PluginFailure::new("internal", "标准页面工厂状态无效")),
                                Some(data) => match Function::from_value(value) {
                                    Err(_) => Err(PluginFailure::new(
                                        "internal",
                                        "标准页面工厂未返回页面处理函数",
                                    )),
                                    Ok(handler) => match handler.call::<_, Promise>((data,)) {
                                        Ok(next) => {
                                            *promise = next;
                                            open.set_handler(handler);
                                            Ok(())
                                        }
                                        Err(_) => Err(budget.failure(ui_ctx)),
                                    },
                                },
                            }
                        }
                        ActiveInvocationKind::Logic { .. } => unreachable!(),
                    };
                    if let Err(failure) = advance {
                        let opening = take_opening(active);
                        return Ok(Some((Err(failure), opening)));
                    }
                    let job_failure = &mut active.job_failure;
                    drain_jobs_for(ui_ctx, budget, job_failure)?;
                    continue;
                }
                let outcome = if let Some(reason) = cancelled {
                    Err(cancel_failure(reason))
                } else {
                    let json = ui_ctx
                        .json_stringify(value)
                        .map_err(|_| budget.failure(ui_ctx))?
                        .ok_or_else(PluginFailure::protocol)?
                        .to_string()
                        .map_err(|_| PluginFailure::protocol())?;
                    if json.len() > protocol::UI_LIMIT {
                        Err(PluginFailure::new("limit_exceeded", "标准页批次过大"))
                    } else {
                        serde_json::from_str(&json).map_err(|_| PluginFailure::protocol())
                    }
                };
                let flushed = pages.flush_notifications(ui_ctx, budget);
                let failure = pages.take_failure(ui_ctx, budget);
                flushed?;
                let outcome = match failure? {
                    Some(failure) => Err(failure),
                    None => outcome,
                };
                let opening = take_opening(active);
                return Ok(Some((outcome, opening)));
            }
            Some(Err(_)) => {
                if frame {
                    let _ = pages.end_frame(ui_ctx, budget);
                    let _ = pages.flush_notifications(ui_ctx, budget);
                } else {
                    let _ = pages.flush_notifications(ui_ctx, budget);
                }
                let failure = match pages.take_failure(ui_ctx, budget)? {
                    Some(failure) => failure,
                    None => budget.failure(ui_ctx),
                };
                let opening = take_opening(active);
                return Ok(Some((Err(failure), opening)));
            }
            None => {
                let pending = pages.pending_count(ui_ctx, budget, false)?;
                if let Some(reason) = active.cancel_processed.or_else(|| active.state.reason()) {
                    if active.cancel_processed.is_some() || pending == 0 {
                        if frame {
                            let _ = pages.end_frame(ui_ctx, budget);
                        }
                        let _ = pages.flush_notifications(ui_ctx, budget);
                        let opening = take_opening(active);
                        return Ok(Some((Err(cancel_failure(reason)), opening)));
                    }
                    if !frame {
                        pages.flush_notifications(ui_ctx, budget)?;
                    }
                    return Ok(None);
                }
                if pending == 0 {
                    if frame {
                        let _ = pages.end_frame(ui_ctx, budget);
                    }
                    let _ = pages.flush_notifications(ui_ctx, budget);
                    let failure = active
                        .job_failure
                        .take()
                        .unwrap_or_else(|| PluginFailure::new("internal", "插件没有完成当前操作"));
                    let opening = take_opening(active);
                    return Ok(Some((Err(failure), opening)));
                }
                if !frame {
                    pages.flush_notifications(ui_ctx, budget)?;
                }
                return Ok(None);
            }
        }
    }
}

fn eval_outcome(id: u64, data: &str, max_length: usize) -> Result<Value, PluginFailure> {
    let too_large = || PluginFailure::new("eval_result_too_large", "插件求值结果超过长度上限");
    if data.len() > max_length {
        return Err(too_large());
    }
    let value: Value = serde_json::from_str(data)
        .map_err(|_| PluginFailure::new("invalid_argument", "插件返回的数据无法传输"))?;
    let template = serde_json::to_string(&WorkerFrame::Return {
        id,
        outcome: Ok(Value::Null),
    })
    .map_err(|_| PluginFailure::protocol())?;
    let body = serde_json::to_string(&value).map_err(|_| PluginFailure::protocol())?;
    if template.len() - 4 + body.len() > FRAME_LIMIT {
        return Err(too_large());
    }
    Ok(value)
}

fn complete_payload(outcome: &Result<Value, PluginFailure>) -> Result<String, PluginFailure> {
    match outcome {
        Ok(value) => serde_json::to_string(value).map_err(|_| PluginFailure::protocol()),
        Err(failure) => serde_json::to_string(failure).map_err(|_| PluginFailure::protocol()),
    }
}

#[allow(clippy::too_many_arguments)]
fn settle_ready<'js, W: Write>(
    active: &mut Vec<ActiveInvocation<'js>>,
    codec_mode: &Rc<Cell<u8>>,
    outbox: &Rc<RefCell<Outbox>>,
    budget: &Budget,
    logic_ctx: &Ctx<'js>,
    ui_ctx: &Ctx<'js>,
    bridge: &Bridge<'js>,
    pages: &mut standard::Pages<'js>,
    text_hook: &Option<Function<'js>>,
    sdk_hook: &Option<Function<'js>>,
    input: &HostInput,
    output: &mut W,
) -> Result<(bool, bool), PluginFailure> {
    let mut forced = false;
    let mut deactivated = false;
    let mut index = 0;
    while index < active.len() {
        let env = apply_invocation_env(
            &active[index],
            codec_mode,
            outbox,
            budget,
            logic_ctx,
            ui_ctx,
            bridge,
            pages,
            text_hook,
            sdk_hook,
        );
        let polled = match env {
            Err(failure) => {
                active[index].pending_failure = Some(failure);
                poll_active(&mut active[index], logic_ctx, ui_ctx, bridge, pages, budget)
            }
            Ok(()) => poll_active(&mut active[index], logic_ctx, ui_ctx, bridge, pages, budget),
        };
        let forced_here = budget.forced();
        budget.end();
        if forced_here {
            forced = true;
        }
        match polled {
            Ok(Some((mut outcome, opening))) => {
                let invocation = active.remove(index);
                input.finish(invocation.id);
                if let Some(mut open) = opening {
                    let page = open.page().to_owned();
                    if outcome.is_ok() && open.is_handler() {
                        let handler = open.take_handler().expect("opening handler checked");
                        if !pages.finish_opening(open.page(), open.reservation(), handler) {
                            pages.close_page_best_effort(ui_ctx, &page);
                            outcome = Err(standard::stale());
                        }
                    } else {
                        pages.release_opening(open.page(), open.reservation());
                        pages.close_page_best_effort(ui_ctx, &page);
                    }
                }
                outbox
                    .borrow_mut()
                    .flush(&mut *output)
                    .map_err(|_| PluginFailure::protocol())?;
                protocol::write(
                    &mut *output,
                    &WorkerFrame::Return {
                        id: invocation.id,
                        outcome,
                    },
                )
                .map_err(|_| PluginFailure::protocol())?;
                if invocation.method == "deactivate" {
                    deactivated = true;
                }
                if forced {
                    break;
                }
            }
            Ok(None) => {
                index += 1;
            }
            Err(failure) => {
                if matches!(
                    &active[index].kind,
                    ActiveInvocationKind::Standard { frame: true, .. }
                ) {
                    let _ = pages.end_frame(ui_ctx, budget);
                    let _ = pages.flush_notifications(ui_ctx, budget);
                }
                if let Some(open) = take_opening(&mut active[index]) {
                    let page = open.page().to_owned();
                    pages.release_opening(open.page(), open.reservation());
                    pages.close_page_best_effort(ui_ctx, &page);
                }
                let invocation = active.remove(index);
                input.finish(invocation.id);
                outbox
                    .borrow_mut()
                    .flush(&mut *output)
                    .map_err(|_| PluginFailure::protocol())?;
                protocol::write(
                    &mut *output,
                    &WorkerFrame::Return {
                        id: invocation.id,
                        outcome: Err(failure),
                    },
                )
                .map_err(|_| PluginFailure::protocol())?;
                if invocation.method == "deactivate" {
                    deactivated = true;
                }
                if forced {
                    break;
                }
            }
        }
    }
    Ok((forced, deactivated))
}

fn session<'js>(
    contexts: (Ctx<'js>, Ctx<'js>),
    startup: Startup,
    budget: &Budget,
    input: HostInput,
    sink: SessionSink<impl Write>,
    stats: Arc<codec::NativeCodecStats>,
    startup_mode: u8,
) -> io::Result<()> {
    let SessionSink {
        mut output,
        log_sender,
    } = sink;
    let Startup {
        source,
        activation,
        preparing,
        logging,
        inspect_hooks,
        eval,
    } = startup;
    let (ctx, ui) = contexts;
    let codec_mode = Rc::new(Cell::new(startup_mode));
    let log_state = logging::LogState::new(logging, inspect_hooks, budget.inspect_clock());
    logging::observe_exceptions(&log_state);
    let outbox = Rc::new(RefCell::new(Outbox::default()));
    let mut pages = standard::Pages::new(
        Rc::clone(&codec_mode),
        Arc::clone(&stats),
        Rc::clone(&log_state),
        Rc::clone(&outbox),
    );
    budget.set();
    let control = codec::CodecControl::from_budget(budget);
    let next_call_id = Rc::new(Cell::new(0_u64));
    let setup = (|| {
        let pending = outbox.clone();
        ctx.globals().set(
            "__bilimusicRuntimeSend",
            Func::from(move |frame: String| pending.borrow_mut().push(frame)),
        )?;
        // Both JavaScript contexts share one host-call id sequence: the host
        // validates ids monotonically per worker connection, so a standard
        // page request must never reuse an id already issued by the logic
        // entry (or vice versa).
        let logic_next = Rc::clone(&next_call_id);
        ctx.globals().set(
            "__bilimusicNextCallId",
            Func::from(move || {
                let next = logic_next.get() + 1;
                logic_next.set(next);
                next as f64
            }),
        )?;
        let ui_next = Rc::clone(&next_call_id);
        ui.globals().set(
            "__bilimusicNextCallId",
            Func::from(move || {
                let next = ui_next.get() + 1;
                ui_next.set(next);
                next as f64
            }),
        )?;
        codec::install(&ctx, control.clone(), Arc::clone(&stats))?;
        logging::install_natives(&ctx, Rc::clone(&log_state))?;
        let text_hook = codec::install_text_hook(&ctx)?;
        codec::apply_mode(std::slice::from_ref(&text_hook), startup_mode)?;
        codec::install(&ctx, control.clone(), Arc::clone(&stats))?;
        let (boot, promise) =
            Module::declare(ctx.clone(), BOOT, include_str!("bootstrap.mjs"))?.eval()?;
        promise.finish::<()>()?;
        let sdk_hook = codec::capture_sdk_hook(&ctx)?;
        codec::apply_mode(std::slice::from_ref(&sdk_hook), startup_mode)?;
        let (entry, promise) = Module::declare(ctx.clone(), ENTRY, source)?.eval()?;
        promise.finish::<()>()?;
        let activate = entry.get::<_, Function>("activate")?;
        let bridge = Bridge {
            set_invocation: boot.get("setInvocation")?,
            complete: boot.get("complete")?,
            cancel_pending: boot.get("cancelPending")?,
            count: boot.get("count")?,
            invoke: boot.get("invoke")?,
            evaluate: boot.get("evaluate")?,
            plugin: entry.namespace()?,
            serialize: boot.get("serialize")?,
            shutdown: boot.get("shutdown")?,
            deactivate: entry.get("deactivate").ok(),
        };
        let startup = if preparing && activation.get("settingsMigration").is_some() {
            let prepare = boot.get::<_, Function>("prepareSettings")?;
            let migrate = entry.get::<_, Option<Function>>("migrateSettings")?;
            prepare.call::<_, Promise>((migrate, activation.to_string()))?
        } else if preparing {
            let prepare = boot.get::<_, Function>("prepare")?;
            let migrate = entry.get::<_, Option<Function>>("migrateStorage")?;
            let _: Option<Function> = entry.get("migrateSettings")?;
            prepare.call::<_, Promise>((migrate, activation.to_string()))?
        } else {
            let begin = boot.get::<_, Function>("begin")?;
            begin.call::<_, Promise>((activate, activation.to_string()))?
        };
        Ok::<_, Error>((bridge, startup, text_hook, sdk_hook))
    })();

    let (bridge, startup, text_hook, sdk_hook) = match setup {
        Ok(setup) => setup,
        Err(_) => {
            let failure = budget.failure(&ctx);
            flush_logs(&log_state, log_sender.as_ref());
            return protocol::write(
                &mut output,
                &WorkerFrame::Ready {
                    protocol: API_VERSION,
                    outcome: Err(failure),
                },
            );
        }
    };

    let ready = finish(
        FinishSession {
            ctx: &ctx,
            bridge: &bridge,
            outbox: &outbox,
            budget,
            input: &input,
            output: &mut output,
        },
        startup,
        None,
    );
    let started = ready.is_ok();
    flush_logs(&log_state, log_sender.as_ref());
    protocol::write(
        &mut output,
        &WorkerFrame::Ready {
            protocol: API_VERSION,
            outcome: ready,
        },
    )?;
    if !started || preparing {
        return Ok(());
    }

    let mut last_id = 0u64;
    let mut active: Vec<ActiveInvocation<'js>> = Vec::new();
    while let Some(frame) = input.recv()? {
        let mut forced = false;
        let mut deactivated = false;
        match frame {
            HostFrame::Invoke {
                id,
                method,
                args,
                native_codec,
            } if id > last_id => {
                last_id = id;
                let mode = super::native_codec::normalize_mode(native_codec);
                let state = input.invocation(id);
                budget.begin(state.clone());
                budget.set();
                codec_mode.set(mode);
                outbox.borrow_mut().set_invocation(Some(id));
                let mode_failure = codec::apply_mode(&[text_hook.clone(), sdk_hook.clone()], mode)
                    .err()
                    .map(|_| budget.failure(&ctx));
                let started = if let Some(failure) = mode_failure {
                    Err(failure)
                } else if method == "$eval" {
                    if !eval {
                        Err(PluginFailure::new(
                            "unsupported_capability",
                            "插件运行时未开启求值",
                        ))
                    } else {
                        parse_eval_request(&args).and_then(|params| {
                            state.set_eval_timeout(params.timeout_ms);
                            budget.set();
                            bridge
                                .set_invocation
                                .call::<_, ()>((id,))
                                .map_err(|_| budget.failure(&ctx))?;
                            let plugin = bridge.plugin.clone();
                            let promise = bridge
                                .evaluate
                                .call::<_, Promise>((
                                    params.expression,
                                    plugin,
                                    params.max_depth as f64,
                                    params.max_length as f64,
                                ))
                                .map_err(|_| budget.failure(&ctx))?;
                            Ok(ActiveInvocation {
                                id,
                                method: method.clone(),
                                mode,
                                state: Arc::clone(&state),
                                eval_max_length: Some(params.max_length),
                                kind: ActiveInvocationKind::Logic { promise },
                                job_failure: None,
                                pending_failure: None,
                                cancel_processed: None,
                            })
                        })
                    }
                } else if method == "$standard" || method == "$standardFrame" {
                    let frame = method == "$standardFrame";
                    let timer = !frame && args["message"]["kind"] == "timer";
                    let message = !frame
                        && matches!(
                            args["message"]["kind"].as_str(),
                            Some(
                                "open"
                                    | "state"
                                    | "event"
                                    | "ack"
                                    | "resync"
                                    | "render"
                                    | "cancel"
                                    | "resume"
                            )
                        );
                    let started = if frame {
                        pages.start_frame(&ui, args, Some(id), budget)
                    } else {
                        pages.start(&ui, args, Some(id), budget)
                    };
                    started.map(|job| ActiveInvocation {
                        id,
                        method: method.clone(),
                        mode,
                        state: Arc::clone(&state),
                        eval_max_length: None,
                        kind: ActiveInvocationKind::Standard {
                            promise: job.promise,
                            opening: job.opening,
                            page: job.page,
                            generation: job.generation,
                            timer,
                            frame,
                            message,
                        },
                        job_failure: None,
                        pending_failure: None,
                        cancel_processed: None,
                    })
                } else {
                    bridge
                        .set_invocation
                        .call::<_, ()>((id,))
                        .map_err(|_| budget.failure(&ctx))
                        .and_then(|()| {
                            let result = if method == "deactivate" {
                                bridge.shutdown.call::<_, Promise>((
                                    bridge.deactivate.clone(),
                                    args.to_string(),
                                ))
                            } else {
                                bridge
                                    .invoke
                                    .call::<_, Promise>((&method, args.to_string()))
                            };
                            result.map_err(|_| budget.failure(&ctx)).map(|promise| {
                                ActiveInvocation {
                                    id,
                                    method: method.clone(),
                                    mode,
                                    state: Arc::clone(&state),
                                    eval_max_length: None,
                                    kind: ActiveInvocationKind::Logic { promise },
                                    job_failure: None,
                                    pending_failure: None,
                                    cancel_processed: None,
                                }
                            })
                        })
                };
                match started {
                    Ok(invocation) => {
                        active.push(invocation);
                        let index = active.len() - 1;
                        match apply_invocation_env(
                            &active[index],
                            &codec_mode,
                            &outbox,
                            budget,
                            &ctx,
                            &ui,
                            &bridge,
                            &pages,
                            &text_hook,
                            &sdk_hook,
                        ) {
                            Err(failure) => {
                                if budget.forced() {
                                    forced = true;
                                }
                                budget.end();
                                active[index].pending_failure = Some(failure);
                            }
                            Ok(()) => {
                                match drain_active(&mut active[index], &ctx, &ui, budget) {
                                    Ok(()) => {}
                                    Err(failure) => active[index].pending_failure = Some(failure),
                                }
                                if budget.forced() {
                                    forced = true;
                                }
                                budget.end();
                            }
                        }
                    }
                    Err(failure) => {
                        let forced_here = budget.forced();
                        budget.end();
                        input.finish(id);
                        outbox.borrow_mut().flush(&mut output)?;
                        protocol::write(
                            &mut output,
                            &WorkerFrame::Return {
                                id,
                                outcome: Err(failure),
                            },
                        )?;
                        if forced_here {
                            break;
                        }
                        continue;
                    }
                }
            }
            HostFrame::Complete {
                id,
                outcome,
                invocation,
            } => {
                let target = invocation.or_else(|| {
                    if active.len() == 1 {
                        Some(active[0].id)
                    } else {
                        None
                    }
                });
                let Some(index) = target.and_then(|invocation| {
                    active.iter().position(|active| active.id == invocation)
                }) else {
                    continue;
                };
                let prepared = apply_invocation_env(
                    &active[index],
                    &codec_mode,
                    &outbox,
                    budget,
                    &ctx,
                    &ui,
                    &bridge,
                    &pages,
                    &text_hook,
                    &sdk_hook,
                );
                match prepared {
                    Err(failure) => {
                        active[index].pending_failure = Some(failure);
                        budget.end();
                    }
                    Ok(()) => match complete_payload(&outcome) {
                        Err(failure) => {
                            active[index].pending_failure = Some(failure);
                            budget.end();
                        }
                        Ok(payload) => {
                            let delivery = match &active[index].kind {
                                ActiveInvocationKind::Logic { .. } => bridge
                                    .complete
                                    .call::<_, bool>((id, outcome.is_ok(), payload))
                                    .map(|_| ())
                                    .map_err(|_| budget.failure(&ctx)),
                                ActiveInvocationKind::Standard { .. } => pages
                                    .complete(&ui, budget, id, outcome.is_ok(), &payload)
                                    .map(|_| ()),
                            };
                            match delivery {
                                Ok(_) => {
                                    match drain_active(&mut active[index], &ctx, &ui, budget) {
                                        Ok(()) => {}
                                        Err(failure) => {
                                            active[index].pending_failure = Some(failure)
                                        }
                                    }
                                    let forced_here = budget.forced();
                                    budget.end();
                                    if forced_here {
                                        forced = true;
                                    }
                                }
                                Err(failure) => {
                                    if budget.forced() {
                                        forced = true;
                                    }
                                    active[index].pending_failure = Some(failure);
                                    budget.end();
                                }
                            }
                        }
                    },
                }
            }
            HostFrame::Cancel { id, reason } => {
                let Some(index) = active.iter().position(|active| active.id == id) else {
                    continue;
                };
                let prepared = apply_invocation_env(
                    &active[index],
                    &codec_mode,
                    &outbox,
                    budget,
                    &ctx,
                    &ui,
                    &bridge,
                    &pages,
                    &text_hook,
                    &sdk_hook,
                );
                match prepared {
                    Err(failure) => {
                        active[index].pending_failure = Some(failure);
                        budget.end();
                    }
                    Ok(()) => {
                        let effective = active[index].state.reason().unwrap_or(reason);
                        active[index].cancel_processed = Some(effective);
                        let failure = cancel_failure(effective);
                        let cancellation = match &active[index].kind {
                            ActiveInvocationKind::Logic { .. } => bridge
                                .cancel_pending
                                .call::<_, usize>((failure.code, failure.message))
                                .map(|_| ())
                                .map_err(|_| budget.failure(&ctx)),
                            ActiveInvocationKind::Standard { .. } => {
                                pages.cancel_pending(&ui, budget, &failure.code, &failure.message)
                            }
                        };
                        match cancellation {
                            Ok(()) => {
                                match drain_active(&mut active[index], &ctx, &ui, budget) {
                                    Ok(()) => {}
                                    Err(failure) => active[index].pending_failure = Some(failure),
                                }
                                let forced_here = budget.forced();
                                budget.end();
                                if forced_here {
                                    forced = true;
                                }
                            }
                            Err(failure) => {
                                active[index].pending_failure = Some(failure);
                                budget.end();
                            }
                        }
                    }
                }
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "unexpected invocation",
                ));
            }
        }
        let (forced_settle, deactivated_now) = settle_ready(
            &mut active,
            &codec_mode,
            &outbox,
            budget,
            &ctx,
            &ui,
            &bridge,
            &mut pages,
            &text_hook,
            &sdk_hook,
            &input,
            &mut output,
        )
        .map_err(|_| io::Error::other("worker protocol failure"))?;
        if forced_settle {
            forced = true;
        }
        if deactivated_now {
            deactivated = true;
        }
        outbox
            .borrow_mut()
            .flush(&mut output)
            .map_err(|_| io::Error::other("worker output failure"))?;
        flush_logs(&log_state, log_sender.as_ref());
        if forced || deactivated {
            break;
        }
    }

    Ok(())
}

#[cfg(any(desktop, test))]
pub(super) fn run(
    input: impl Read + Send + 'static,
    output: impl Write,
    log_output: impl Write + Send + 'static,
) -> io::Result<()> {
    run_with(
        input,
        output,
        log_output,
        Arc::new(AtomicBool::new(false)),
        super::native_codec::env_mode(),
        Arc::new(codec::NativeCodecStats::default()),
    )
}

#[cfg(all(unix, any(mobile, test)))]
pub(super) fn run_cancellable(
    input: impl Read + Send + 'static,
    output: impl Write,
    log_output: impl Write + Send + 'static,
    cancelled: Arc<AtomicBool>,
) -> io::Result<()> {
    run_with(
        input,
        output,
        log_output,
        cancelled,
        super::native_codec::host_mode(),
        Arc::new(codec::NativeCodecStats::default()),
    )
}

struct Startup {
    source: String,
    activation: Value,
    preparing: bool,
    logging: bool,
    inspect_hooks: bool,
    eval: bool,
}

fn read_startup(input: &mut impl Read) -> io::Result<Startup> {
    let Some(HostFrame::Start {
        protocol: API_VERSION,
        source,
        activation,
        preparing,
        logging,
        inspect_hooks,
        eval,
    }) = protocol::read(input)?
    else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid worker startup",
        ));
    };
    if source.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "empty entry source",
        ));
    }
    if source.len() > SOURCE_LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "entry source is {} bytes, over the {SOURCE_LIMIT}-byte limit",
                source.len()
            ),
        ));
    }
    Ok(Startup {
        source,
        activation,
        preparing,
        logging,
        inspect_hooks,
        eval,
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EvalRequest {
    op: String,
    expression: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    max_depth: Option<u64>,
    #[serde(default)]
    max_length: Option<u64>,
}

struct EvalParams {
    expression: String,
    timeout_ms: u64,
    max_depth: u64,
    max_length: usize,
}

fn parse_eval_request(args: &Value) -> Result<EvalParams, PluginFailure> {
    let invalid = || PluginFailure::new("invalid_request", "求值参数无效");
    let request: EvalRequest = serde_json::from_value(args.clone()).map_err(|_| invalid())?;
    if request.op != "eval" {
        return Err(invalid());
    }
    let timeout_ms = request.timeout_ms.unwrap_or(DEFAULT_EVAL_TIMEOUT_MS);
    let max_depth = request.max_depth.unwrap_or(DEFAULT_EVAL_MAX_DEPTH);
    let max_length = request.max_length.unwrap_or(FRAME_LIMIT as u64);
    if !(1..=10_000).contains(&timeout_ms)
        || max_depth < 2
        || !(1..=FRAME_LIMIT as u64).contains(&max_length)
    {
        return Err(invalid());
    }
    Ok(EvalParams {
        expression: request.expression,
        timeout_ms,
        max_depth,
        max_length: max_length as usize,
    })
}

fn create_runtime(cancelled: Arc<AtomicBool>) -> io::Result<(Runtime, Budget)> {
    let to_io = |_| io::Error::other("cannot initialize plug-in runtime");
    let runtime = Runtime::new().map_err(to_io)?;
    runtime.set_memory_limit(HEAP_LIMIT);
    runtime.set_max_stack_size(STACK_LIMIT);
    runtime.set_loader(BuiltinModules, BuiltinModules);
    let budget = Budget::install(&runtime, cancelled);
    Ok((runtime, budget))
}

fn run_with(
    mut input: impl Read + Send + 'static,
    output: impl Write,
    log_output: impl Write + Send + 'static,
    cancelled: Arc<AtomicBool>,
    startup_mode: u8,
    stats: Arc<codec::NativeCodecStats>,
) -> io::Result<()> {
    let startup = read_startup(&mut input)?;
    let startup_mode = super::native_codec::normalize_mode(startup_mode);
    let log_channel = if startup.logging {
        Some(logging::LogChannel::spawn(log_output)?)
    } else {
        None
    };
    let (runtime, budget) = create_runtime(cancelled)?;
    let input = HostInput::spawn(input);
    let to_io = |_| io::Error::other("cannot initialize plug-in runtime");
    let context = Context::full(&runtime).map_err(to_io)?;
    let ui = Context::full(&runtime).map_err(to_io)?;
    let log_sender = log_channel.as_ref().map(logging::LogChannel::sender);
    let result = (&context, &ui).with(|contexts| {
        session(
            contexts,
            startup,
            &budget,
            input,
            SessionSink { output, log_sender },
            stats,
            startup_mode,
        )
    });
    if let Some(channel) = log_channel {
        channel.close();
    }
    result
}

#[cfg(test)]
#[derive(Default)]
struct WorkerMemoryUsage {
    malloc_size: i64,
    memory_used_size: i64,
    malloc_count: i64,
    str_size: i64,
    obj_size: i64,
}

#[cfg(test)]
fn run_measured(
    mut input: impl Read + Send + 'static,
    output: impl Write,
    log_output: impl Write + Send + 'static,
    cancelled: Arc<AtomicBool>,
    startup_mode: u8,
    stats: Arc<codec::NativeCodecStats>,
    interpreter_budget: Duration,
) -> io::Result<(WorkerMemoryUsage, Option<String>)> {
    let startup = read_startup(&mut input)?;
    let startup_mode = super::native_codec::normalize_mode(startup_mode);
    let log_channel = if startup.logging {
        Some(logging::LogChannel::spawn(log_output)?)
    } else {
        None
    };
    let (runtime, mut budget) = create_runtime(cancelled)?;
    budget.set_interpreter_budget(interpreter_budget);
    let input = HostInput::spawn(input);
    let to_io = |_| io::Error::other("cannot initialize plug-in runtime");
    let context = Context::full(&runtime).map_err(to_io)?;
    let ui = Context::full(&runtime).map_err(to_io)?;
    let log_sender = log_channel.as_ref().map(logging::LogChannel::sender);
    let result = (&context, &ui).with(|contexts| {
        session(
            contexts,
            startup,
            &budget,
            input,
            SessionSink { output, log_sender },
            stats,
            startup_mode,
        )
    });
    if let Some(channel) = log_channel {
        channel.close();
    }
    let usage = runtime.memory_usage();
    let memory = WorkerMemoryUsage {
        malloc_size: usage.malloc_size,
        memory_used_size: usage.memory_used_size,
        malloc_count: usage.malloc_count,
        str_size: usage.str_size,
        obj_size: usage.obj_size,
    };
    Ok((
        memory,
        result
            .err()
            .map(|error| format!("worker session failed: {error}")),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn execute_mode(source: &str, preparing: bool, extras: &[HostFrame]) -> Vec<WorkerFrame> {
        let activation = if preparing {
            json!({"previousVersion":"1.0.0","version":"1.1.0"})
        } else {
            json!({"reason":"command"})
        };
        execute_with_context(source, preparing, activation, extras)
    }

    fn execute_with_context(
        source: &str,
        preparing: bool,
        activation: Value,
        extras: &[HostFrame],
    ) -> Vec<WorkerFrame> {
        execute_with_logging(source, preparing, activation, extras, false).0
    }

    #[derive(Clone, Default)]
    struct SharedOutput(Arc<Mutex<Vec<u8>>>);

    impl SharedOutput {
        fn take(&self) -> Vec<u8> {
            std::mem::take(&mut self.0.lock().unwrap())
        }
    }

    impl Write for SharedOutput {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn parse_frames(bytes: &[u8]) -> Vec<WorkerFrame> {
        let mut slice = bytes;
        std::iter::from_fn(|| protocol::read(&mut slice).unwrap()).collect()
    }

    fn execute_logged(source: &str, extras: &[HostFrame]) -> (Vec<WorkerFrame>, Vec<WorkerFrame>) {
        execute_with_flags(
            source,
            false,
            json!({"reason":"command"}),
            extras,
            true,
            false,
            false,
        )
    }

    fn execute_logged_with_inspect(
        source: &str,
        extras: &[HostFrame],
    ) -> (Vec<WorkerFrame>, Vec<WorkerFrame>) {
        execute_with_flags(
            source,
            false,
            json!({"reason":"command"}),
            extras,
            true,
            true,
            false,
        )
    }

    fn execute_with_logging(
        source: &str,
        preparing: bool,
        activation: Value,
        extras: &[HostFrame],
        logging: bool,
    ) -> (Vec<WorkerFrame>, Vec<WorkerFrame>) {
        execute_with_flags(source, preparing, activation, extras, logging, false, false)
    }

    fn execute_with_flags(
        source: &str,
        preparing: bool,
        activation: Value,
        extras: &[HostFrame],
        logging: bool,
        inspect_hooks: bool,
        eval: bool,
    ) -> (Vec<WorkerFrame>, Vec<WorkerFrame>) {
        let mut requests = Vec::new();
        protocol::write(
            &mut requests,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: source.into(),
                activation,
                preparing,
                logging,
                inspect_hooks,
                eval,
            },
        )
        .unwrap();
        for frame in extras {
            protocol::write(&mut requests, frame).unwrap();
        }
        let mut responses = Vec::new();
        let log_output = SharedOutput::default();
        run(
            io::Cursor::new(requests),
            &mut responses,
            log_output.clone(),
        )
        .unwrap();
        let logs = log_output.take();
        (parse_frames(&responses), parse_frames(&logs))
    }

    fn execute_eval(source: &str, activation: Value, extras: &[HostFrame]) -> Vec<WorkerFrame> {
        execute_with_flags(source, false, activation, extras, false, false, true).0
    }

    fn eval_frame(id: u64, args: Value) -> HostFrame {
        HostFrame::Invoke {
            id,
            method: "$eval".into(),
            args,
            native_codec: 0,
        }
    }

    fn log_batches(frames: &[WorkerFrame]) -> Vec<(&[protocol::LogEntry], u64)> {
        frames
            .iter()
            .filter_map(|frame| match frame {
                WorkerFrame::LogBatch { entries, dropped } => Some((entries.as_slice(), *dropped)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn standard_pages_use_a_separate_context_and_drop_old_actions() {
        let source = r#"export default async function(page,initial){
            if(typeof __bilimusicRuntimeSend !== 'undefined' || typeof document!=='undefined')throw Error()
            globalThis.document={title:initial}
            return async msg=>msg.kind==='close'?null:document.title
        }"#;
        let call = |id, args| HostFrame::Invoke {
            id,
            method: "$standard".to_owned(),
            args,
            native_codec: 0,
        };
        let frames = execute(
            "export function activate(){return [typeof window,typeof document]} export function deactivate(){return typeof document}",
            &[
                call(
                    1,
                    json!({"page":"a","entry":"code/view.js","source":source,"message":{"kind":"open","value":"mounted"}}),
                ),
                call(2, json!({"page":"a","message":{"kind":"close"}})),
                call(
                    3,
                    json!({"page":"a","message":{"kind":"event","action":"old"}}),
                ),
                HostFrame::Invoke {
                    id: 4,
                    method: "deactivate".into(),
                    args: Value::Null,
                    native_codec: 0,
                },
            ],
        );
        assert!(
            matches!(&frames[..],[
          WorkerFrame::Ready{outcome:Ok(a),..},
          WorkerFrame::Return{outcome:Ok(b),..},
          WorkerFrame::Return{outcome:Ok(c),..},
          WorkerFrame::Return{outcome:Err(d),..},
          WorkerFrame::Return{outcome:Ok(e),..},
        ]if a==&json!(["undefined","undefined"]) && b=="mounted" && c.is_null() && d.code=="stale_context" && e=="undefined"),
            "{frames:?}"
        );
    }

    #[test]
    fn standard_and_logic_imports_are_disjoint() {
        let runtime = Runtime::new().unwrap();
        Context::full(&runtime).unwrap().with(|ctx| {
            let mut modules = BuiltinModules;
            assert!(modules.resolve(&ctx, ENTRY, "preact", None).is_err());
            assert!(modules.resolve(&ctx, "code/ui.js", SDK, None).is_err());
            assert!(
                modules
                    .resolve(&ctx, "code/ui.js", "@bilimusic/plugin-sdk", None)
                    .is_err()
            );
            assert!(
                modules
                    .resolve(&ctx, "code/ui.js", "preact/hooks", None)
                    .is_err()
            );
            assert!(
                modules
                    .resolve(&ctx, "code/ui.js", "bilimusic/standard-ui.mjs", None)
                    .is_err()
            );
            assert_eq!(
                modules.resolve(&ctx, "code/ui.js", "preact", None).unwrap(),
                PREACT
            );
        });
    }

    fn standard_fixture_source() -> String {
        let bundle = std::process::Command::new("node")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
            .arg("scripts/plugins/build-ui-fixture.mjs")
            .output()
            .expect("Node is required for the standard UI integration test");
        assert!(
            bundle.status.success(),
            "{}",
            String::from_utf8_lossy(&bundle.stderr)
        );
        String::from_utf8(bundle.stdout).unwrap()
    }

    #[test]
    fn standard_view_round_trip() {
        let source = standard_fixture_source();
        let mut input = json!({"page":"fixture","entry":"code/test.js","source":source});
        let calls = [
            json!({"kind":"open","value":"hello"}),
            json!({"kind":"ack","sequence":1,"revision":"1"}),
            json!({"kind":"event","action":"2-press","revision":"1"}),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, message)| {
            input["message"] = message;
            let args = std::mem::replace(&mut input, json!({"page":"fixture"}));
            HostFrame::Invoke {
                id: index as u64 + 1,
                method: "$standard".to_owned(),
                args,
                native_codec: 0,
            }
        })
        .collect::<Vec<_>>();
        let frames = execute("export function activate(){}", &calls);
        assert!(
            matches!(&frames[..],[_,WorkerFrame::Return{outcome:Ok(first),..},WorkerFrame::Return{outcome:Ok(_),..},WorkerFrame::Return{outcome:Ok(last),..}] if first["batch"]["changes"].as_array().unwrap().iter().any(|c|c["value"]["props"]["label"]=="hello") && last["result"]=="hello"),
            "{frames:?}"
        );
    }

    #[test]
    fn standard_view_resume_reports_remount_requirement() {
        let source = standard_fixture_source();
        let mut input = json!({"page":"fixture","entry":"code/test.js","source":source});
        let calls = [
            json!({"kind":"open","value":"hello"}),
            json!({"kind":"ack","sequence":1,"revision":"1"}),
            json!({"kind":"suspend"}),
            json!({"kind":"resume"}),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, message)| {
            input["message"] = message;
            let args = std::mem::replace(&mut input, json!({"page":"fixture"}));
            HostFrame::Invoke {
                id: index as u64 + 1,
                method: "$standard".to_owned(),
                args,
                native_codec: 0,
            }
        })
        .collect::<Vec<_>>();
        let frames = execute("export function activate(){}", &calls);
        let resume = frames.iter().find_map(|frame| match frame {
            WorkerFrame::Return {
                id: 4,
                outcome: Ok(value),
                ..
            } => Some(value),
            _ => None,
        });
        assert!(
            matches!(resume, Some(value) if value["remountRequired"] == false),
            "{frames:?}"
        );
    }

    const STANDARD_CAPABILITY_SOURCE: &str = r#"
        export default async function(page, initial) {
            if (typeof __bilimusicRuntimeSend !== 'undefined') throw Error('logic bridge leaked')
            return async msg => {
                if (msg.kind === 'open') return initial
                if (msg.kind === 'event' && initial === 'quick') return 'quick-' + msg.action
                if (msg.kind === 'event') {
                    const runtime = globalThis.__bilimusicStandardRuntime
                    if (!runtime) throw Error('standard runtime missing')
                    const value = await runtime.request('host.getInfo', [])
                    return value.platform
                }
                return null
            }
        }
    "#;

    #[test]
    fn standard_ui_capabilities_cancel_cooperatively_and_discard_late_complete() {
        let worker = ObservedWorker::start("export function activate(){}", 0);
        worker.invoke_raw(
            1,
            "$standard",
            json!({
                "page": "a",
                "entry": "code/view.js",
                "source": STANDARD_CAPABILITY_SOURCE,
                "message": {"kind": "open", "value": "ready"}
            }),
            0,
        );
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 1,
                outcome: Ok(Value::String(value)),
            } if value == "ready" => {}
            other => panic!("open failed: {other:?}"),
        }
        worker.invoke_raw(
            2,
            "$standard",
            json!({"page": "a", "message": {"kind": "event", "action": "play"}}),
            0,
        );
        let call_a = match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                method,
                args,
                invocation,
                ..
            } if method == "host.getInfo" && invocation == Some(2) && args.is_empty() => id,
            other => panic!("unexpected frame: {other:?}"),
        };
        worker.invoke_raw(
            3,
            "$standard",
            json!({
                "page": "b",
                "entry": "code/view.js",
                "source": STANDARD_CAPABILITY_SOURCE,
                "message": {"kind": "open", "value": "ready"}
            }),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 3, outcome: Ok(Value::String(value)) } if value == "ready"
        ));
        worker.invoke_raw(
            4,
            "$standard",
            json!({"page": "b", "message": {"kind": "event", "action": "play"}}),
            0,
        );
        let call_b = match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                method,
                invocation,
                ..
            } if method == "host.getInfo" && invocation == Some(4) => id,
            other => panic!("unexpected frame: {other:?}"),
        };
        send_host_frame(
            &worker.input,
            &HostFrame::Cancel {
                id: 2,
                reason: CancelReason::Cancelled,
            },
        );
        let mut saw_cap_cancel = false;
        let returned = loop {
            match next_worker_frame(&worker.output) {
                WorkerFrame::Cancel { id, invocation } if id == call_a && invocation == Some(2) => {
                    saw_cap_cancel = true;
                }
                WorkerFrame::Return { id: 2, outcome } => break outcome,
                other => panic!("unexpected frame while cancelling: {other:?}"),
            }
        };
        assert!(saw_cap_cancel, "pending capability cancel frame missing");
        assert_eq!(returned.unwrap_err().code, "cancelled");
        // A late receipt for the retired invocation is ignored and must not
        // complete the other page's capability or end the worker session.
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: call_a,
                outcome: Ok(json!({"platform": "late"})),
                invocation: Some(2),
            },
        );
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: call_b,
                outcome: Ok(json!({"platform": "alive"})),
                invocation: Some(4),
            },
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 4, outcome: Ok(Value::String(value)) } if value == "alive"
        ));
        worker.finish();
    }

    #[test]
    fn standard_ui_pages_progress_concurrently_while_one_awaits_host_capability() {
        let worker = ObservedWorker::start("export function activate(){}", 0);
        worker.invoke_raw(
            10,
            "$standard",
            json!({
                "page": "slow",
                "entry": "code/view.js",
                "source": STANDARD_CAPABILITY_SOURCE,
                "message": {"kind": "open", "value": "ready"}
            }),
            0,
        );
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 10,
                outcome: Ok(_),
            } => {}
            other => panic!("open 10 failed: {other:?}"),
        }
        worker.invoke_raw(
            11,
            "$standard",
            json!({
                "page": "quick",
                "entry": "code/view.js",
                "source": STANDARD_CAPABILITY_SOURCE,
                "message": {"kind": "open", "value": "quick"}
            }),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return {
                id: 11,
                outcome: Ok(_)
            }
        ));
        worker.invoke_raw(
            12,
            "$standard",
            json!({"page": "slow", "message": {"kind": "event", "action": "wait"}}),
            0,
        );
        let pending = match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                invocation,
                method,
                ..
            } if method == "host.getInfo" && invocation == Some(12) => id,
            other => panic!("unexpected frame: {other:?}"),
        };
        worker.invoke_raw(
            13,
            "$standard",
            json!({"page": "quick", "message": {"kind": "event", "action": "go"}}),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 13, outcome: Ok(Value::String(value)) } if value == "quick-go"
        ));
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: pending,
                outcome: Ok(json!({"platform": "slow-done"})),
                invocation: Some(12),
            },
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 12, outcome: Ok(Value::String(value)) } if value == "slow-done"
        ));
        worker.finish();
    }

    const UNIFIED_CALL_ID_SOURCE: &str = r#"
        export function activate(sdk) {
            if (typeof globalThis.__bilimusicNextCallId !== 'undefined') throw Error('allocator leaked')
            sdk.commands.bind('info', async () => {
                const info = await sdk.host.getInfo();
                return info.platform;
            });
        }
    "#;

    fn expect_host_capability(worker: &ObservedWorker, invocation: u64, after: u64) -> u64 {
        match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                method,
                invocation: owner,
                args,
                ..
            } if method == "host.getInfo" && owner == Some(invocation) && args.is_empty() => {
                assert!(
                    id > after,
                    "call id {id} must advance past previous host call id {after}"
                );
                id
            }
            other => panic!("unexpected frame: {other:?}"),
        }
    }

    fn complete_host_capability(worker: &ObservedWorker, id: u64, invocation: u64, platform: &str) {
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id,
                outcome: Ok(json!({"platform": platform})),
                invocation: Some(invocation),
            },
        );
    }

    #[test]
    fn logic_and_standard_contexts_share_monotonic_host_call_ids() {
        let worker = ObservedWorker::start(UNIFIED_CALL_ID_SOURCE, 0);
        let open = |id: u64, page: &str| {
            worker.invoke_raw(
                id,
                "$standard",
                json!({
                    "page": page,
                    "entry": "code/view.js",
                    "source": STANDARD_CAPABILITY_SOURCE,
                    "message": {"kind": "open", "value": "ready"}
                }),
                0,
            );
            assert!(matches!(
                next_worker_frame(&worker.output),
                WorkerFrame::Return { id: got, outcome: Ok(Value::String(value)) }
                    if got == id && value == "ready"
            ));
        };
        let event = |id: u64, page: &str| {
            worker.invoke_raw(
                id,
                "$standard",
                json!({"page": page, "message": {"kind": "event", "action": "play"}}),
                0,
            );
        };

        worker.invoke(1, "info", 0);
        let logic_call = expect_host_capability(&worker, 1, 0);
        complete_host_capability(&worker, logic_call, 1, "logic-one");
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 1, outcome: Ok(Value::String(value)) } if value == "logic-one"
        ));

        open(2, "shared");
        event(3, "shared");
        let page_call = expect_host_capability(&worker, 3, logic_call);
        complete_host_capability(&worker, page_call, 3, "page-one");
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 3, outcome: Ok(Value::String(value)) } if value == "page-one"
        ));

        worker.invoke(4, "info", 0);
        let logic_again = expect_host_capability(&worker, 4, page_call);
        complete_host_capability(&worker, logic_again, 4, "logic-two");
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 4, outcome: Ok(Value::String(value)) } if value == "logic-two"
        ));

        event(5, "shared");
        let page_again = expect_host_capability(&worker, 5, logic_again);
        complete_host_capability(&worker, page_again, 5, "page-two");
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 5, outcome: Ok(Value::String(value)) } if value == "page-two"
        ));
        worker.finish();
    }

    const LOGIC_ASYNC_CLEANUP_SOURCE: &str = r#"
        export function activate(sdk) {
            let ticks = 0
            sdk.commands.bind('start', async () => {
                setTimeout(() => { ticks += 1 }, 10)
                return 'started'
            })
            sdk.commands.bind('tick', async () => ticks)
            sdk.commands.bind('delayed', async () => {
                setTimeout(() => { ticks += 1 }, 10)
                const info = await sdk.host.getInfo()
                return info.platform
            })
            sdk.commands.bind('timer', async () => {
                setTimeout(() => { ticks += 1 }, 10000)
                const info = await sdk.host.getInfo()
                return info.platform
            })
            sdk.commands.bind('burst', async () => {
                for (let i = 0; i < 16; i++) setTimeout(() => { ticks += 1 }, 10000)
                return 'scheduled'
            })
        }
    "#;

    #[test]
    fn logic_command_waits_for_pending_timers_and_host_calls_before_returning() {
        let worker = ObservedWorker::start(LOGIC_ASYNC_CLEANUP_SOURCE, 0);
        worker.invoke(1, "start", 0);
        let delay = match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                method,
                invocation,
                ..
            } if method == "$delay" && invocation == Some(1) => id,
            other => panic!("unexpected frame: {other:?}"),
        };
        assert!(
            try_next_worker_frame(&worker.output, Duration::from_millis(80)).is_err(),
            "command returned before its timer settled"
        );
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: delay,
                outcome: Ok(Value::Null),
                invocation: Some(1),
            },
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 1, outcome: Ok(Value::String(value)) } if value == "started"
        ));
        worker.invoke(2, "tick", 0);
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 2, outcome: Ok(value) } if value == json!(1)
        ));

        // A host call resolving before the timer must not let the command return
        // and drop the timer; the timer callback still runs before Return.
        worker.invoke(3, "delayed", 0);
        let mut delay = None;
        let mut info = None;
        for _ in 0..2 {
            match next_worker_frame(&worker.output) {
                WorkerFrame::Call {
                    id,
                    method,
                    invocation,
                    ..
                } if invocation == Some(3) && method == "$delay" => delay = Some(id),
                WorkerFrame::Call {
                    id,
                    method,
                    invocation,
                    ..
                } if invocation == Some(3) && method == "host.getInfo" => info = Some(id),
                other => panic!("unexpected frame: {other:?}"),
            }
        }
        let delay = delay.expect("timer call missing");
        let info = info.expect("host call missing");
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: info,
                outcome: Ok(json!({"platform": "host-done"})),
                invocation: Some(3),
            },
        );
        assert!(
            try_next_worker_frame(&worker.output, Duration::from_millis(80)).is_err(),
            "command returned with its timer still pending"
        );
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: delay,
                outcome: Ok(Value::Null),
                invocation: Some(3),
            },
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 3, outcome: Ok(Value::String(value)) } if value == "host-done"
        ));
        worker.invoke(4, "tick", 0);
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 4, outcome: Ok(value) } if value == json!(2)
        ));

        // Seventeen sequential commands each scheduling a timer and awaiting a
        // host call must never hit the bridge's 16-pending-call quota.
        for offset in 0..17_u64 {
            let next_id = 10 + offset;
            worker.invoke(next_id, "timer", 0);
            let mut delay = None;
            let mut info = None;
            for _ in 0..2 {
                match next_worker_frame(&worker.output) {
                    WorkerFrame::Call {
                        id,
                        method,
                        invocation,
                        ..
                    } if invocation == Some(next_id) && method == "$delay" => delay = Some(id),
                    WorkerFrame::Call {
                        id,
                        method,
                        invocation,
                        ..
                    } if invocation == Some(next_id) && method == "host.getInfo" => info = Some(id),
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
            let delay = delay.expect("timer call missing");
            let info = info.expect("host call missing");
            let platform = format!("platform-{offset}");
            send_host_frame(
                &worker.input,
                &HostFrame::Complete {
                    id: delay,
                    outcome: Ok(Value::Null),
                    invocation: Some(next_id),
                },
            );
            send_host_frame(
                &worker.input,
                &HostFrame::Complete {
                    id: info,
                    outcome: Ok(json!({"platform": platform})),
                    invocation: Some(next_id),
                },
            );
            match next_worker_frame(&worker.output) {
                WorkerFrame::Return {
                    id,
                    outcome: Ok(Value::String(value)),
                } if id == next_id && value == platform => {}
                other => panic!("unexpected command result: {other:?}"),
            }
        }
        worker.finish();
    }

    #[test]
    fn logic_async_cleanup_releases_timer_quota_after_cancel_and_timeout() {
        for (reason, expected) in [
            (CancelReason::Cancelled, "cancelled"),
            (CancelReason::Timeout, "timeout"),
        ] {
            let worker = ObservedWorker::start(LOGIC_ASYNC_CLEANUP_SOURCE, 0);
            worker.invoke(1, "timer", 0);
            let mut calls = Vec::new();
            for _ in 0..2 {
                match next_worker_frame(&worker.output) {
                    WorkerFrame::Call {
                        id,
                        method,
                        invocation,
                        ..
                    } if invocation == Some(1)
                        && (method == "$delay" || method == "host.getInfo") =>
                    {
                        calls.push(id)
                    }
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
            calls.sort();
            send_host_frame(&worker.input, &HostFrame::Cancel { id: 1, reason });
            let mut cancelled = Vec::new();
            let returned = loop {
                match next_worker_frame(&worker.output) {
                    WorkerFrame::Cancel {
                        id,
                        invocation: Some(1),
                    } => cancelled.push(id),
                    WorkerFrame::Return { id: 1, outcome } => break outcome,
                    other => panic!("unexpected frame while cancelling: {other:?}"),
                }
            };
            cancelled.sort();
            assert_eq!(returned.unwrap_err().code, expected);
            assert_eq!(
                cancelled, calls,
                "pending timer and host call must be released"
            );

            // All 16 slots are free again; filling every one of them succeeds
            // and the next cancel releases them in turn.
            worker.invoke(2, "burst", 0);
            let mut timers = Vec::new();
            for _ in 0..16 {
                match next_worker_frame(&worker.output) {
                    WorkerFrame::Call {
                        id,
                        method,
                        invocation,
                        ..
                    } if invocation == Some(2) && method == "$delay" => timers.push(id),
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
            timers.sort();
            assert!(
                try_next_worker_frame(&worker.output, Duration::from_millis(80)).is_err(),
                "burst command returned with timers pending"
            );
            send_host_frame(&worker.input, &HostFrame::Cancel { id: 2, reason });
            let mut cancelled = Vec::new();
            let returned = loop {
                match next_worker_frame(&worker.output) {
                    WorkerFrame::Cancel {
                        id,
                        invocation: Some(2),
                    } => cancelled.push(id),
                    WorkerFrame::Return { id: 2, outcome } => break outcome,
                    other => panic!("unexpected frame while cancelling burst: {other:?}"),
                }
            };
            cancelled.sort();
            assert_eq!(returned.unwrap_err().code, expected);
            assert_eq!(cancelled, timers);
            worker.finish();
        }
    }

    const STANDARD_ASYNC_OPEN_SOURCE: &str = r#"
        export default async function(page, initial) {
            const runtime = globalThis.__bilimusicStandardRuntime
            const info = await runtime.request('host.getInfo', [])
            return async msg => msg.kind === 'open'
                ? initial + ':' + info.platform
                : 'event-ok'
        }
    "#;

    #[test]
    fn standard_ui_async_factory_open_waits_for_host_capability_before_registering() {
        let worker = ObservedWorker::start("export function activate(){}", 0);
        worker.invoke_raw(
            1,
            "$standard",
            json!({
                "page": "async-open",
                "entry": "code/view.js",
                "source": STANDARD_ASYNC_OPEN_SOURCE,
                "message": {"kind": "open", "value": "ready"}
            }),
            0,
        );
        let call = match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                method,
                invocation,
                ..
            } if method == "host.getInfo" && invocation == Some(1) => id,
            other => panic!("unexpected frame: {other:?}"),
        };
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: call,
                outcome: Ok(json!({"platform": "host-open"})),
                invocation: Some(1),
            },
        );
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 1,
                outcome: Ok(Value::String(value)),
            } if value == "ready:host-open" => {}
            other => panic!("unexpected frame: {other:?}"),
        }
        worker.invoke_raw(
            2,
            "$standard",
            json!({"page": "async-open", "message": {"kind": "event", "action": "ping"}}),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 2, outcome: Ok(Value::String(value)) } if value == "event-ok"
        ));
        worker.finish();
    }

    const STANDARD_PRIVATE_METHOD_SOURCE: &str = r#"
        export default async function(page, initial) {
            return async msg => {
                if (msg.kind === 'open') return 'ready'
                const runtime = globalThis.__bilimusicStandardRuntime
                if (!runtime) return 'missing'
                try {
                    await runtime.request('$subscribe', [])
                    return 'unexpected'
                } catch (failure) {
                    return failure.code
                }
            }
        }
    "#;

    const STANDARD_PUBLIC_SURFACE_SOURCE: &str = r#"
        export default async function(page, initial) {
            return async msg => {
                if (msg.kind === 'open') return 'ready'
                const runtime = globalThis.__bilimusicStandardRuntime
                return [
                    typeof runtime.request,
                    typeof runtime.complete,
                    typeof runtime.cancelPending,
                    typeof runtime.setInvocation,
                    typeof runtime.count,
                    typeof runtime.resolved,
                    typeof globalThis.__bilimusicStandardSend,
                    typeof globalThis.__bilimusicRuntimeSend,
                    typeof globalThis.__bilimusicNextCallId,
                ].join(',')
            }
        }
    "#;

    #[test]
    fn standard_ui_public_runtime_exposes_only_request() {
        let worker = ObservedWorker::start("export function activate(){}", 0);
        worker.invoke_raw(
            1,
            "$standard",
            json!({
                "page": "surface",
                "entry": "code/view.js",
                "source": STANDARD_PUBLIC_SURFACE_SOURCE,
                "message": {"kind": "open", "value": "ready"}
            }),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 1, outcome: Ok(Value::String(value)) } if value == "ready"
        ));
        worker.invoke_raw(
            2,
            "$standard",
            json!({"page": "surface", "message": {"kind": "event", "action": "probe"}}),
            0,
        );
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 2,
                outcome: Ok(Value::String(value)),
            } => assert_eq!(
                value,
                "function,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined"
            ),
            other => panic!("unexpected public surface result: {other:?}"),
        }
        worker.finish();
    }

    #[test]
    fn standard_ui_host_capabilities_reject_internal_methods_before_dispatch() {
        let worker = ObservedWorker::start("export function activate(){}", 0);
        worker.invoke_raw(
            1,
            "$standard",
            json!({
                "page": "guard",
                "entry": "code/view.js",
                "source": STANDARD_PRIVATE_METHOD_SOURCE,
                "message": {"kind": "open", "value": "ready"}
            }),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 1, outcome: Ok(Value::String(value)) } if value == "ready"
        ));
        worker.invoke_raw(
            2,
            "$standard",
            json!({"page": "guard", "message": {"kind": "event", "action": "probe"}}),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 2, outcome: Ok(Value::String(value)) } if value == "permission_denied"
        ));
        worker.finish();
    }

    #[test]
    fn standard_ui_concurrent_same_page_open_is_rejected() {
        let worker = ObservedWorker::start("export function activate(){}", 0);
        worker.invoke_raw(
            1,
            "$standard",
            json!({
                "page": "same",
                "entry": "code/view.js",
                "source": STANDARD_ASYNC_OPEN_SOURCE,
                "message": {"kind": "open", "value": "ready"}
            }),
            0,
        );
        let call = match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                method,
                invocation,
                ..
            } if method == "host.getInfo" && invocation == Some(1) => id,
            other => panic!("unexpected frame: {other:?}"),
        };
        worker.invoke_raw(
            2,
            "$standard",
            json!({
                "page": "same",
                "entry": "code/view.js",
                "source": STANDARD_ASYNC_OPEN_SOURCE,
                "message": {"kind": "open", "value": "other"}
            }),
            0,
        );
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 2,
                outcome: Err(failure),
            } => assert_eq!(failure.code, "busy"),
            other => panic!("concurrent open should be busy: {other:?}"),
        }
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: call,
                outcome: Ok(json!({"platform": "host-open"})),
                invocation: Some(1),
            },
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 1, outcome: Ok(Value::String(value)) } if value == "ready:host-open"
        ));
        worker.invoke_raw(
            3,
            "$standard",
            json!({"page": "same", "message": {"kind": "event", "action": "ping"}}),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 3, outcome: Ok(Value::String(value)) } if value == "event-ok"
        ));
        worker.finish();
    }

    #[test]
    fn standard_ui_inflight_opens_reserve_capacity_until_released() {
        let worker = ObservedWorker::start("export function activate(){}", 0);
        let open = |id: u64, page: &str| {
            worker.invoke_raw(
                id,
                "$standard",
                json!({
                    "page": page,
                    "entry": "code/view.js",
                    "source": STANDARD_ASYNC_OPEN_SOURCE,
                    "message": {"kind": "open", "value": "ready"}
                }),
                0,
            );
        };
        let next_call = |invocation: u64| match next_worker_frame(&worker.output) {
            WorkerFrame::Call {
                id,
                method,
                invocation: Some(found),
                ..
            } if method == "host.getInfo" && found == invocation => id,
            other => panic!("unexpected frame for {invocation}: {other:?}"),
        };
        let complete = |call: u64, invocation: u64, outcome: Result<Value, PluginFailure>| {
            send_host_frame(
                &worker.input,
                &HostFrame::Complete {
                    id: call,
                    outcome,
                    invocation: Some(invocation),
                },
            );
        };
        let mut calls = Vec::new();
        for (index, page) in ["p0", "p1", "p2", "p3"].into_iter().enumerate() {
            let id = index as u64 + 1;
            open(id, page);
            calls.push(next_call(id));
        }
        // A fifth in-flight open exceeds the four-page limit.
        open(5, "p4");
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 5,
                outcome: Err(failure),
            } => assert_eq!(failure.code, "busy"),
            other => panic!("fifth in-flight open should be busy: {other:?}"),
        }
        // Factory failure releases p0's reservation.
        complete(
            calls[0],
            1,
            Err(PluginFailure::new("internal", "factory failed")),
        );
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 1,
                outcome: Err(failure),
            } => assert_eq!(failure.code, "internal"),
            other => panic!("failed open should return failure: {other:?}"),
        }
        open(6, "p4");
        calls.push(next_call(6));
        complete(calls[4], 6, Ok(json!({"platform": "p4"})));
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 6, outcome: Ok(Value::String(value)) } if value == "ready:p4"
        ));
        // Cancellation releases p1's reservation.
        send_host_frame(
            &worker.input,
            &HostFrame::Cancel {
                id: 2,
                reason: CancelReason::Cancelled,
            },
        );
        let mut saw_cancel = false;
        let cancelled = loop {
            match next_worker_frame(&worker.output) {
                WorkerFrame::Cancel {
                    invocation: Some(2),
                    ..
                } => {
                    saw_cancel = true;
                }
                WorkerFrame::Return { id: 2, outcome } => break outcome,
                other => panic!("unexpected frame while cancelling open: {other:?}"),
            }
        };
        assert!(
            saw_cancel,
            "cancelled open should cancel its host capability"
        );
        assert_eq!(cancelled.unwrap_err().code, "cancelled");
        open(7, "p5");
        calls.push(next_call(7));
        complete(calls[5], 7, Ok(json!({"platform": "p5"})));
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 7, outcome: Ok(Value::String(value)) } if value == "ready:p5"
        ));
        // Closing an in-flight open releases p2 and rejects its late handler.
        worker.invoke_raw(
            8,
            "$standard",
            json!({"page": "p2", "message": {"kind": "close"}}),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return {
                id: 8,
                outcome: Ok(Value::Null)
            }
        ));
        open(9, "p2");
        let fresh = next_call(9);
        complete(calls[2], 3, Ok(json!({"platform": "stale"})));
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 3,
                outcome: Err(failure),
            } => assert_eq!(failure.code, "stale_context"),
            other => panic!("closed open should be stale: {other:?}"),
        }
        // The late completion must not register the old handler on the new open.
        worker.invoke_raw(
            10,
            "$standard",
            json!({"page": "p2", "message": {"kind": "event", "action": "ping"}}),
            0,
        );
        match next_worker_frame(&worker.output) {
            WorkerFrame::Return {
                id: 10,
                outcome: Err(failure),
            } => assert_eq!(failure.code, "stale_context"),
            other => panic!("new open should still be pending: {other:?}"),
        }
        complete(fresh, 9, Ok(json!({"platform": "fresh"})));
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 9, outcome: Ok(Value::String(value)) } if value == "ready:fresh"
        ));
        worker.invoke_raw(
            11,
            "$standard",
            json!({"page": "p2", "message": {"kind": "event", "action": "ping"}}),
            0,
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return { id: 11, outcome: Ok(Value::String(value)) } if value == "event-ok"
        ));
        worker.finish();
    }

    fn execute(source: &str, extras: &[HostFrame]) -> Vec<WorkerFrame> {
        execute_mode(source, false, extras)
    }

    #[test]
    fn no_ambient_authority_and_no_module_loader_outside_signed_bundle() {
        let safe = execute(
            "export async function activate() { return [typeof fetch, typeof process, typeof require, typeof __bilimusicRuntimeSend] }",
            &[],
        );
        assert!(
            matches!(&safe[..], [WorkerFrame::Ready { outcome: Ok(value), .. }] if value == &json!(["undefined", "undefined", "undefined", "undefined"]))
        );
        let unsupported = execute("import 'node:fs'; export function activate() {}", &[]);
        assert!(matches!(
            &unsupported[..],
            [WorkerFrame::Ready {
                outcome: Err(_),
                ..
            }]
        ));
    }

    #[test]
    fn host_calls_resolve_through_async_bridge() {
        let requests = [HostFrame::Complete {
            id: 1,
            outcome: Ok(json!({"platform":"macos"})),
            invocation: None,
        }];
        let frames = execute(
            "export async function activate(sdk) { return (await sdk.host.getInfo()).platform }",
            &requests,
        );
        assert!(
            matches!(&frames[..], [WorkerFrame::Call { id: 1, method, args, .. }, WorkerFrame::Ready { outcome: Ok(value), .. }] if method == "host.getInfo" && args.is_empty() && value == "macos")
        );
    }

    #[test]
    fn stops_infinite_javascript_without_terminating_host() {
        let frames = execute("export function activate() { while (true) {} }", &[]);
        assert!(
            matches!(&frames[..], [WorkerFrame::Ready { outcome: Err(error), .. }] if error.code == "timeout")
        );
    }

    #[test]
    fn deactivation_receives_the_host_reason_and_deadline() {
        let args = json!({"reason":"accountChanged", "deadlineMs":1234});
        let frames = execute(
            "export function activate() {} export function deactivate(context) { return context }",
            &[HostFrame::Invoke {
                id: 1,
                method: "deactivate".into(),
                args: args.clone(),
                native_codec: 0,
            }],
        );
        assert!(matches!(
            &frames[..],
            [WorkerFrame::Ready { outcome: Ok(_), .. }, WorkerFrame::Return { id: 1, outcome: Ok(value) }] if value == &args
        ));
    }

    #[test]
    fn preparation_uses_migration_entry_and_never_calls_live_activation() {
        let requests = [HostFrame::Complete {
            id: 1,
            outcome: Ok(json!([{"key":"previous","value":7,"revision":"r1"}])),
            invocation: None,
        }];
        let frames = execute_mode(
            r#"
                export function activate() { throw new Error('live activation executes separately') }
                export async function migrateStorage(sdk) {
                    if (Object.keys(sdk).join() !== "storage") throw new Error('unexpected capability')
                    const [row] = await sdk.storage.get(["previous"])
                    return row.value
                }
            "#,
            true,
            &requests,
        );
        assert!(matches!(&frames[..],
            [WorkerFrame::Call { id: 1, method, args, .. }, WorkerFrame::Ready { outcome: Ok(value), .. }]
            if method == "storage.get" && args == &vec![json!(["previous"])] && value == &json!(7)
        ));
    }

    #[test]
    fn settings_migration_sees_only_one_frozen_snapshot_and_no_sdk() {
        let frames = execute_with_context(
            r#"
                export function activate() { throw new Error('live') }
                export function migrateStorage() { throw new Error('storage') }
                export function migrateSettings(input) {
                    if (arguments.length !== 1 || !Object.isFrozen(input) ||
                        !Object.isFrozen(input.values) || Object.keys(input).sort().join() !== 'from,to,values')
                        throw new Error('unexpected migration scope')
                    return {renamed: input.values.old + 1}
                }
            "#,
            true,
            json!({"settingsMigration":{"from":1,"to":2,"values":{"old":7}}}),
            &[HostFrame::Complete {
                id: 1,
                outcome: Ok(Value::Null),
                invocation: None,
            }],
        );
        assert!(matches!(&frames[..],
            [WorkerFrame::Call { id: 1, method, args, .. }, WorkerFrame::Ready { outcome: Ok(_), .. }]
            if method == "settings.migration.write" && args == &[json!({"renamed":8})]
        ));
    }

    #[test]
    fn preparation_rejects_invalid_module_and_migration_failure() {
        for entry in [
            "export function notActivate() {}",
            "export function activate() {} export const migrateStorage = 5",
            "export function activate() {} export function migrateStorage() { throw new Error('migration failed') }",
        ] {
            let frames = execute_mode(entry, true, &[]);
            assert!(matches!(
                &frames[..],
                [WorkerFrame::Ready {
                    outcome: Err(_),
                    ..
                }]
            ));
        }
        let no_migration = execute_mode("export function activate() {}", true, &[]);
        assert!(matches!(
            &no_migration[..],
            [WorkerFrame::Ready { outcome: Ok(value), .. }] if value.is_null()
        ));
    }

    #[test]
    fn unsettled_activation_is_reported_as_unfinished_not_timeout() {
        let frames = execute(
            "export function activate() { return new Promise(() => {}) }",
            &[],
        );
        assert!(
            matches!(
                &frames[..],
                [WorkerFrame::Ready { outcome: Err(error), .. }]
                    if error.code == "internal" && error.message == "插件没有完成当前操作"
            ),
            "{frames:?}"
        );
    }

    #[test]
    fn asynchronous_task_exceptions_keep_known_error_codes() {
        let runtime = Runtime::new().unwrap();
        let context = Context::full(&runtime).unwrap();
        context.with(|ctx| {
            let thrown = ctx
                .eval::<(), _>("(() => { const error = new Error('async failure'); error.code = 'invalid_argument'; throw error })()")
                .unwrap_err();
            assert!(matches!(thrown, Error::Exception));
            assert_eq!(failure_from_exception(ctx.catch()).code, "invalid_argument");
            for code in crate::plugin_runtime::error_codes::SDK_CODES {
                ctx.eval::<(), _>(format!("throw {{ code: '{code}' }}")).unwrap_err();
                assert_eq!(failure_from_exception(ctx.catch()).code, *code);
            }
            let unknown = ctx
                .eval::<(), _>("(() => { throw new Error('plain failure') })()")
                .unwrap_err();
            assert!(matches!(unknown, Error::Exception));
            assert_eq!(failure_from_exception(ctx.catch()).code, "internal");
        });
    }

    #[test]
    fn rejected_activation_preserves_its_error_code() {
        let frames = execute(
            r#"
                export async function activate() {
                    await Promise.resolve();
                    const error = new Error('activation failed');
                    error.code = 'permission_denied';
                    throw error;
                }
            "#,
            &[],
        );
        assert!(
            matches!(
                &frames[..],
                [WorkerFrame::Ready { outcome: Err(error), .. }]
                    if error.code == "permission_denied"
            ),
            "{frames:?}"
        );
    }

    #[test]
    fn rejected_activation_surfaces_as_failure_after_draining_jobs() {
        // 0.15 的 drain_jobs 会把失败任务暂存为 JobError；被 await 的 Promise
        // 仍要把异常上报为 Ready::Err，不能被 drain 循环吞掉。
        let frames = execute(
            "export async function activate() { await Promise.resolve(); throw new Error('activation failed') }",
            &[],
        );
        assert!(matches!(
            &frames[..],
            [WorkerFrame::Ready {
                outcome: Err(_),
                ..
            }]
        ));
    }

    #[test]
    fn handled_rejections_do_not_fail_the_run() {
        // 先拒绝、后 catch 的 Promise 是正常流程，升级后也不应中断激活。
        let frames = execute(
            "export async function activate() { const pending = Promise.reject(new Error('handled')); pending.catch(() => {}); return 'ok' }",
            &[],
        );
        assert!(
            matches!(&frames[..], [WorkerFrame::Ready { outcome: Ok(value), .. }] if value == &json!("ok"))
        );
    }
    struct ChannelInput {
        rx: mpsc::Receiver<Vec<u8>>,
        pending: Vec<u8>,
        offset: usize,
    }

    impl Read for ChannelInput {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            while self.offset >= self.pending.len() {
                match self.rx.recv() {
                    Ok(bytes) => {
                        self.pending = bytes;
                        self.offset = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let count = out.len().min(self.pending.len() - self.offset);
            out[..count].copy_from_slice(&self.pending[self.offset..self.offset + count]);
            self.offset += count;
            Ok(count)
        }
    }

    struct ChannelOutput {
        tx: mpsc::Sender<WorkerFrame>,
        buffer: Vec<u8>,
    }

    impl Write for ChannelOutput {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            self.buffer.extend_from_slice(data);
            loop {
                if self.buffer.len() < 4 {
                    return Ok(data.len());
                }
                let length = u32::from_be_bytes(self.buffer[..4].try_into().unwrap()) as usize;
                if self.buffer.len() < 4 + length {
                    return Ok(data.len());
                }
                let frame = serde_json::from_slice(&self.buffer[4..4 + length])
                    .map_err(io::Error::other)?;
                self.buffer.drain(..4 + length);
                let _ = self.tx.send(frame);
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn send_host_frame(tx: &mpsc::Sender<Vec<u8>>, frame: &HostFrame) {
        let mut bytes = Vec::new();
        protocol::write(&mut bytes, frame).unwrap();
        tx.send(bytes).unwrap();
    }

    fn next_worker_frame(rx: &mpsc::Receiver<WorkerFrame>) -> WorkerFrame {
        rx.recv_timeout(Duration::from_secs(3))
            .expect("worker did not emit an expected frame")
    }

    fn try_next_worker_frame(
        rx: &mpsc::Receiver<WorkerFrame>,
        timeout: Duration,
    ) -> Result<WorkerFrame, String> {
        match rx.recv_timeout(timeout) {
            Ok(frame) => Ok(frame),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(format!(
                "worker frame timed out after {} ms",
                timeout.as_millis()
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("worker session ended before emitting a frame".into())
            }
        }
    }

    fn try_send_host_frame(tx: &mpsc::Sender<Vec<u8>>, frame: &HostFrame) -> Result<(), String> {
        let mut bytes = Vec::new();
        protocol::write(&mut bytes, frame)
            .map_err(|error| format!("could not encode worker frame: {error}"))?;
        tx.send(bytes)
            .map_err(|_| "worker session ended before accepting a request".to_string())
    }

    #[test]
    fn handshake_rejects_protocol_mismatch() {
        let mut requests = Vec::new();
        protocol::write(
            &mut requests,
            &HostFrame::Start {
                protocol: API_VERSION - 1,
                source: "export function activate() {}".into(),
                activation: json!({"reason": "command"}),
                preparing: false,
                logging: false,
                inspect_hooks: false,
                eval: false,
            },
        )
        .unwrap();
        let mut responses = Vec::new();
        let error = run(io::Cursor::new(requests), &mut responses, io::sink()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(responses.is_empty());
    }

    #[test]
    fn reader_records_first_cancel_reason_before_delivery() {
        let mut requests = Vec::new();
        protocol::write(
            &mut requests,
            &HostFrame::Invoke {
                id: 7,
                method: "command".into(),
                args: json!({}),
                native_codec: 0,
            },
        )
        .unwrap();
        protocol::write(
            &mut requests,
            &HostFrame::Cancel {
                id: 7,
                reason: CancelReason::Cancelled,
            },
        )
        .unwrap();
        protocol::write(
            &mut requests,
            &HostFrame::Cancel {
                id: 7,
                reason: CancelReason::Timeout,
            },
        )
        .unwrap();
        protocol::write(
            &mut requests,
            &HostFrame::Cancel {
                id: 99,
                reason: CancelReason::Timeout,
            },
        )
        .unwrap();
        let input = HostInput::spawn(io::Cursor::new(requests));
        assert!(matches!(
            input.recv().unwrap(),
            Some(HostFrame::Invoke { id: 7, .. })
        ));
        let state = input.invocation(7);
        // The reader thread marks the invocation before forwarding Cancel.
        assert_eq!(
            input.recv().unwrap().map(|frame| matches!(
                frame,
                HostFrame::Cancel {
                    id: 7,
                    reason: CancelReason::Cancelled
                }
            )),
            Some(true)
        );
        assert!(state.is_cancelled());
        assert_eq!(state.reason(), Some(CancelReason::Cancelled));
        assert!(matches!(
            input.recv().unwrap(),
            Some(HostFrame::Cancel {
                id: 7,
                reason: CancelReason::Timeout
            })
        ));
        assert!(matches!(
            input.recv().unwrap(),
            Some(HostFrame::Cancel {
                id: 99,
                reason: CancelReason::Timeout
            })
        ));
        assert!(input.recv().unwrap().is_none());
        input.finish(7);
    }

    const CANCELLABLE_SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('wait', async () => {
                try {
                    await sdk.host.getInfo();
                    return 'completed';
                } catch (error) {
                    return `caught:${error.code}`;
                }
            });
            sdk.commands.bind('after', async () => 'still-alive');
        }
    "#;

    fn start_interactive_session(
        source: &'static str,
    ) -> (
        mpsc::Sender<Vec<u8>>,
        mpsc::Receiver<WorkerFrame>,
        thread::JoinHandle<io::Result<()>>,
    ) {
        let (input_tx, input_rx) = mpsc::channel();
        let (output_tx, output_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            run(
                ChannelInput {
                    rx: input_rx,
                    pending: Vec::new(),
                    offset: 0,
                },
                ChannelOutput {
                    tx: output_tx,
                    buffer: Vec::new(),
                },
                io::sink(),
            )
        });
        send_host_frame(
            &input_tx,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: source.into(),
                activation: json!({"reason": "command"}),
                preparing: false,
                logging: false,
                inspect_hooks: false,
                eval: false,
            },
        );
        assert!(matches!(
            next_worker_frame(&output_rx),
            WorkerFrame::Ready { protocol, outcome: Ok(_) } if protocol == API_VERSION
        ));
        (input_tx, output_rx, worker)
    }

    #[test]
    fn async_cancel_rejects_pending_calls_and_keeps_instance_usable() {
        for (reason, expected) in [
            (CancelReason::Cancelled, "cancelled"),
            (CancelReason::Timeout, "timeout"),
        ] {
            let (input_tx, output_rx, worker) = start_interactive_session(CANCELLABLE_SOURCE);
            send_host_frame(
                &input_tx,
                &HostFrame::Invoke {
                    id: 1,
                    method: "command".into(),
                    args: json!({"id":"wait","args":null,"context":{}}),
                    native_codec: 0,
                },
            );
            let host_call = next_worker_frame(&output_rx);
            let call_id = match host_call {
                WorkerFrame::Call { id, ref method, .. } if method == "host.getInfo" => id,
                other => panic!("unexpected frame: {other:?}"),
            };
            send_host_frame(&input_tx, &HostFrame::Cancel { id: 1, reason });
            assert!(matches!(
                next_worker_frame(&output_rx),
                WorkerFrame::Cancel { id, .. } if id == call_id
            ));
            let late_reason = match reason {
                CancelReason::Cancelled => CancelReason::Timeout,
                CancelReason::Timeout => CancelReason::Cancelled,
            };
            // Duplicate cancellations for the same or unknown ids are idempotent.
            send_host_frame(
                &input_tx,
                &HostFrame::Cancel {
                    id: 1,
                    reason: late_reason,
                },
            );
            send_host_frame(
                &input_tx,
                &HostFrame::Cancel {
                    id: 99,
                    reason: late_reason,
                },
            );
            assert!(matches!(
                next_worker_frame(&output_rx),
                WorkerFrame::Return { id: 1, outcome: Err(failure) } if failure.code == expected
            ));
            send_host_frame(
                &input_tx,
                &HostFrame::Invoke {
                    id: 2,
                    method: "command".into(),
                    args: json!({"id":"after","args":null,"context":{}}),
                    native_codec: 0,
                },
            );
            assert!(matches!(
                next_worker_frame(&output_rx),
                WorkerFrame::Return { id: 2, outcome: Ok(value) } if value == json!("still-alive")
            ));
            drop(input_tx);
            worker
                .join()
                .expect("worker thread panicked")
                .expect("worker session failed");
        }
    }

    const CODEC_FIXTURE: &str =
        include_str!("../../../packages/plugin-platform/fixtures/codec-conformance.json");

    fn codec_source() -> &'static str {
        r#"
            import {encodeSdkValue, decodeSdkValue} from '@bilimusic/plugin-sdk'
            if (typeof __bilimusicPrivateNativeCodec !== 'undefined') throw new Error('entry bridge visible')
            if (typeof __bilimusicPrivateSdkCodecMode !== 'undefined') throw new Error('entry sdk hook visible')
            if (typeof __bilimusicPrivateTextCodecMode !== 'undefined') throw new Error('entry text hook visible')
            const fromUtf16 = units => units.map(unit => String.fromCharCode(unit)).join('')
            const utf16 = text => Array.from({length: text.length}, (_, index) => text.charCodeAt(index))
            const sdkCompatBase64 = {'AAB=': [0, 0], 'AB==': [0]}
            export function activate(sdk, context) {
                const failures = []
                if (typeof __bilimusicPrivateNativeCodec !== 'undefined') failures.push(['host-bridge-visible'])
                if (typeof __bilimusicPrivateSdkCodecMode !== 'undefined') failures.push(['sdk-hook-visible'])
                if (typeof __bilimusicPrivateTextCodecMode !== 'undefined') failures.push(['text-hook-visible'])
                const results = []
                for (const [index, entry] of context.fixture.cases.entries()) {
                    let result
                    if (entry.api === 'TextEncoder.encode') {
                        const bytes = new TextEncoder().encode(fromUtf16(entry.input.utf16))
                        result = {ok: true, bytes: Array.from(bytes)}
                        if (JSON.stringify(result.bytes) !== JSON.stringify(entry.expected.bytes)) failures.push([index, entry.id, 'bytes'])
                    } else if (entry.api === 'TextEncoder.encodeInto') {
                        const destination = Uint8Array.from(entry.input.destination)
                        const output = new TextEncoder().encodeInto(fromUtf16(entry.input.utf16), destination)
                        result = {ok: true, read: output.read, written: output.written, destination: Array.from(destination)}
                        if (result.read !== entry.expected.read || result.written !== entry.expected.written || JSON.stringify(result.destination) !== JSON.stringify(entry.expected.destination)) failures.push([index, entry.id, 'encodeInto'])
                    } else if (entry.api === 'TextDecoder.decode') {
                        const {label = 'utf-8', fatal = false, ignoreBOM = false, stream = false, viewOffset, viewLength, bytes} = entry.input
                        const raw = Uint8Array.from(bytes)
                        const input = viewOffset === undefined ? raw : new Uint8Array(raw.buffer, viewOffset, viewLength)
                        try {
                            const decoder = new TextDecoder(label, {fatal, ignoreBOM})
                            const output = stream ? decoder.decode(input, {stream: true}) : decoder.decode(input)
                            result = {ok: true, utf16: utf16(output)}
                            if (JSON.stringify(result.utf16) !== JSON.stringify(entry.expected.utf16)) failures.push([index, entry.id, 'utf16'])
                        } catch (error) {
                            result = {ok: false, error: error.name, message: String(error.message)}
                            if (result.error !== entry.expected.error) failures.push([index, entry.id, 'error'])
                        }
                    } else if (entry.api === 'base64.encode') {
                        const wire = encodeSdkValue(Uint8Array.from(entry.input.bytes))
                        result = {ok: true, text: wire.$bytes}
                        if (result.text !== entry.expected.text) failures.push([index, entry.id, 'text'])
                    } else if (entry.api === 'base64.decode') {
                        const nonCanonical = entry.expected.errorKind === 'base64_non_canonical_padding'
                        const compat = Object.prototype.hasOwnProperty.call(sdkCompatBase64, entry.input.text) ? sdkCompatBase64[entry.input.text] : undefined
                        if (nonCanonical && compat === undefined) failures.push([index, entry.id, 'missing-compat-sample'])
                        try {
                            const bytes = decodeSdkValue({$bytes: entry.input.text})
                            if (!(bytes instanceof Uint8Array)) throw new Error('not Uint8Array')
                            result = {ok: true, bytes: Array.from(bytes)}
                            const expectedBytes = nonCanonical ? compat : entry.expected.bytes
                            if (JSON.stringify(result.bytes) !== JSON.stringify(expectedBytes)) failures.push([index, entry.id, 'decode'])
                        } catch (error) {
                            result = {ok: false, code: error.code, message: String(error.message)}
                            if (nonCanonical || entry.expected.error !== 'invalid_argument' || result.code !== 'invalid_argument') failures.push([index, entry.id, 'decode-error'])
                        }
                    } else {
                        failures.push([index, entry.id, 'unknown-api'])
                    }
                    results.push(result)
                }
                return {results, failures}
            }
        "#
    }

    fn codec_activation() -> Value {
        let fixture: Value = serde_json::from_str(CODEC_FIXTURE).unwrap();
        json!({"fixture": fixture})
    }

    fn run_codec_with_mode(
        source: &str,
        activation: Value,
        mode: u8,
    ) -> (Value, codec::NativeCodecSnapshot) {
        let stats = Arc::new(codec::NativeCodecStats::default());
        let mut requests = Vec::new();
        protocol::write(
            &mut requests,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: source.into(),
                activation,
                preparing: false,
                logging: false,
                inspect_hooks: false,
                eval: false,
            },
        )
        .unwrap();
        let mut responses = Vec::new();
        run_with(
            io::Cursor::new(requests),
            &mut responses,
            io::sink(),
            Arc::new(AtomicBool::new(false)),
            mode,
            Arc::clone(&stats),
        )
        .unwrap();
        let mut responses = responses.as_slice();
        let frames: Vec<WorkerFrame> =
            std::iter::from_fn(|| protocol::read(&mut responses).unwrap()).collect();
        match frames.as_slice() {
            [
                WorkerFrame::Ready {
                    outcome: Ok(value), ..
                },
            ] => (value.clone(), stats.snapshot()),
            other => panic!("unexpected worker frames: {other:?}"),
        }
    }

    #[test]
    fn native_codec_matches_js_and_shared_fixture_in_logic_context() {
        for input in ["AAB=", "AB=="] {
            assert_eq!(
                plugin_platform_codec::base64::decode(input)
                    .unwrap_err()
                    .kind(),
                "base64_non_canonical_padding",
                "strict library must keep rejecting {input:?}"
            );
        }
        let activation = codec_activation();
        let (js, js_stats) = run_codec_with_mode(codec_source(), activation.clone(), 0);
        let (native, native_stats) = run_codec_with_mode(codec_source(), activation, 3);
        assert_eq!(js_stats.calls, 0);
        assert_eq!(native_stats.text_calls, 48);
        assert_eq!(native_stats.base64_calls, 23);
        assert!(native_stats.peak_bytes > 0);
        assert_eq!(js["failures"], json!([]), "{js}");
        assert_eq!(native["failures"], json!([]), "{native}");
        assert_eq!(native["results"], js["results"]);
        assert_eq!(native["results"].as_array().unwrap().len(), 75);
    }

    #[test]
    fn native_text_codec_matches_js_and_shared_fixture_in_standard_context() {
        let source = r#"
            if (typeof __bilimusicPrivateNativeCodec !== 'undefined') throw new Error('entry bridge visible')
            if (typeof __bilimusicPrivateTextCodecMode !== 'undefined') throw new Error('entry hook visible')
            if (typeof __bilimusicPrivateSdkCodecMode !== 'undefined') throw new Error('entry sdk hook visible')
            const fromUtf16 = units => units.map(unit => String.fromCharCode(unit)).join('')
            const utf16 = text => Array.from({length: text.length}, (_, index) => text.charCodeAt(index))
            export default async function(page, state) {
                if (typeof __bilimusicPrivateNativeCodec !== 'undefined') throw new Error('bridge visible')
                if (typeof __bilimusicPrivateTextCodecMode !== 'undefined') throw new Error('hook visible')
                if (typeof __bilimusicPrivateSdkCodecMode !== 'undefined') throw new Error('sdk hook visible')
                const encoder = new TextEncoder()
                const decoder = new TextDecoder()
                const destination = Uint8Array.from(state.destination)
                const into = encoder.encodeInto(fromUtf16(state.units), destination)
                return async msg => ({
                    bytes: Array.from(encoder.encode(fromUtf16(state.units))),
                    into: {read: into.read, written: into.written, destination: Array.from(destination)},
                    decoded: utf16(decoder.decode(Uint8Array.from(state.bytes))),
                    decodeTarget: utf16(decoder.decode(Uint8Array.from(state.decodeBytes)))
                })
            }
        "#;
        let args = json!({
            "page": "codec-page",
            "entry": "code/codec.js",
            "source": source,
            "message": {
                "kind": "open",
                "value": {
                    "units": [97, 128, 2048, 0xd800, 0xdc00, 0xdc00],
                    "destination": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                    "bytes": [0xef, 0xbb, 0xbf, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x90, 0x88],
                    "decodeBytes": [0x61, 0xc3, 0xa9, 0xed, 0xa0, 0x80]
                }
            }
        });
        let run = |mode| {
            let worker = ObservedWorker::start("export function activate(){}", 0);
            worker.invoke_raw(1, "$standard", args.clone(), mode);
            let value = match next_worker_frame(&worker.output) {
                WorkerFrame::Return {
                    outcome: Ok(value), ..
                } => value,
                other => panic!("unexpected standard frames: {other:?}"),
            };
            let stats = worker.stats.snapshot();
            worker.finish();
            (value, stats)
        };
        let (js, js_stats) = run(0);
        let (native, native_stats) = run(1);
        assert_eq!(js_stats.calls, 0);
        assert_eq!(native_stats.text_calls, 4);
        assert!(native_stats.peak_bytes > 0);
        assert_eq!(native, js);
        assert_eq!(native["decoded"], json!([0x20ac, 0xd83d, 0xdc08]));
        assert_eq!(
            native["decodeTarget"],
            json!([97, 0xe9, 0xfffd, 0xfffd, 0xfffd])
        );
    }

    #[test]
    fn native_codec_round_trips_views_and_keeps_legacy_sdk_base64_padding() {
        let source = r#"
            import {encodeSdkValue, decodeSdkValue} from '@bilimusic/plugin-sdk'
            export function activate() {
                const size = 64 * 1024
                const backing = new Uint8Array(size + 4)
                for (let index = 0; index < backing.length; index++) backing[index] = (index * 31 + 7) & 255
                const view = backing.subarray(2, size + 2)
                const wire = encodeSdkValue(view)
                const decoded = decodeSdkValue(wire)
                let mismatch = 0
                for (let index = 0; index < decoded.length; index++) {
                    if (decoded[index] !== view[index]) mismatch++
                }
                const decodeCompat = text => {
                    try {
                        return {ok: true, bytes: Array.from(decodeSdkValue({$bytes: text}))}
                    } catch (error) {
                        return {ok: false, code: error.code}
                    }
                }
                return {
                    length: decoded.length,
                    mismatch,
                    twoPad: decodeCompat('AB=='),
                    onePad: decodeCompat('AAB='),
                    embedded: decodeCompat('TQ=A'),
                    interior: decodeCompat('AA==AAAA'),
                    leading: decodeCompat('=AAA'),
                    prefix: wire.$bytes.slice(0, 8),
                    suffix: wire.$bytes.slice(-4)
                }
            }
        "#;
        let activation = json!({"reason": "command"});
        let (js, js_stats) = run_codec_with_mode(source, activation.clone(), 0);
        let (native, native_stats) = run_codec_with_mode(source, activation, 3);
        assert_eq!(js_stats.calls, 0);
        assert_eq!(native_stats.base64_calls, 7);
        assert!(native_stats.peak_bytes >= 64 * 1024);
        assert_eq!(native, js);
        assert_eq!(native["length"], 64 * 1024);
        assert_eq!(native["mismatch"], 0);
        assert_eq!(native["twoPad"], json!({"ok": true, "bytes": [0]}));
        assert_eq!(native["onePad"], json!({"ok": true, "bytes": [0, 0]}));
        assert_eq!(
            native["embedded"],
            json!({"ok": false, "code": "invalid_argument"})
        );
        assert_eq!(
            native["interior"],
            json!({"ok": false, "code": "invalid_argument"})
        );
        assert_eq!(
            native["leading"],
            json!({"ok": false, "code": "invalid_argument"})
        );
    }

    struct ObservedWorker {
        stats: Arc<codec::NativeCodecStats>,
        input: mpsc::Sender<Vec<u8>>,
        output: mpsc::Receiver<WorkerFrame>,
        thread: thread::JoinHandle<io::Result<()>>,
    }

    impl ObservedWorker {
        fn start(source: &str, initial_mode: u8) -> Self {
            Self::start_with_budget(source, initial_mode, INTERPRETER_BUDGET)
        }

        fn start_eval(source: &str) -> Self {
            Self::start_inner(source, 0, INTERPRETER_BUDGET, true)
        }

        fn start_with_budget(source: &str, initial_mode: u8, interpreter_budget: Duration) -> Self {
            Self::start_inner(source, initial_mode, interpreter_budget, false)
        }

        fn start_inner(
            source: &str,
            initial_mode: u8,
            interpreter_budget: Duration,
            eval: bool,
        ) -> Self {
            let stats = Arc::new(codec::NativeCodecStats::default());
            let (input_tx, input_rx) = mpsc::channel();
            let (output_tx, output_rx) = mpsc::channel();
            let worker_stats = Arc::clone(&stats);
            let worker = thread::spawn(move || {
                let (_usage, error) = run_measured(
                    ChannelInput {
                        rx: input_rx,
                        pending: Vec::new(),
                        offset: 0,
                    },
                    ChannelOutput {
                        tx: output_tx,
                        buffer: Vec::new(),
                    },
                    io::sink(),
                    Arc::new(AtomicBool::new(false)),
                    initial_mode,
                    worker_stats,
                    interpreter_budget,
                )?;
                if let Some(error) = error {
                    return Err(io::Error::other(error));
                }
                Ok(())
            });
            send_host_frame(
                &input_tx,
                &HostFrame::Start {
                    protocol: API_VERSION,
                    source: source.into(),
                    activation: json!({"reason": "command"}),
                    preparing: false,
                    logging: false,
                    inspect_hooks: false,
                    eval,
                },
            );
            let ready = next_worker_frame(&output_rx);
            assert!(
                matches!(&ready, WorkerFrame::Ready { protocol, outcome: Ok(_) } if *protocol == API_VERSION),
                "worker start failed: {ready:?}"
            );
            Self {
                stats,
                input: input_tx,
                output: output_rx,
                thread: worker,
            }
        }

        fn invoke(&self, id: u64, command: &str, native_codec: u8) {
            self.invoke_raw(
                id,
                "command",
                json!({"id": command, "args": null, "context": {}}),
                native_codec,
            );
        }

        fn invoke_raw(&self, id: u64, method: &str, args: Value, native_codec: u8) {
            send_host_frame(
                &self.input,
                &HostFrame::Invoke {
                    id,
                    method: method.into(),
                    args,
                    native_codec,
                },
            );
        }

        fn finish(self) {
            drop(self.input);
            self.thread.join().unwrap().unwrap();
        }
    }

    #[test]
    fn native_codec_switch_is_fixed_per_request_and_capabilities_are_independent() {
        let source = r#"
            import {encodeSdkValue, decodeSdkValue} from '@bilimusic/plugin-sdk'
            export function activate(sdk) {
                sdk.commands.bind('text', () => Array.from(new TextEncoder().encode('多端 🐈\ud800')))
                sdk.commands.bind('base64', () => {
                    const wire = encodeSdkValue(Uint8Array.of(1, 2, 3))
                    return [wire.$bytes, Array.from(decodeSdkValue(wire))]
                })
                sdk.commands.bind('delayed', async () => {
                    await sdk.host.getInfo()
                    return Array.from(new TextEncoder().encode('old-request-🐈'))
                })
            }
        "#;
        let worker = ObservedWorker::start(source, 0);
        worker.invoke(1, "text", 0);
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return {
                id: 1,
                outcome: Ok(_)
            }
        ));
        assert_eq!(worker.stats.snapshot().text_calls, 0);
        assert_eq!(worker.stats.snapshot().base64_calls, 0);

        worker.invoke(2, "text", 1);
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return {
                id: 2,
                outcome: Ok(_)
            }
        ));
        let after_text = worker.stats.snapshot();
        assert_eq!(after_text.text_calls, 1);
        assert_eq!(after_text.base64_calls, 0);

        worker.invoke(3, "base64", 2);
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return {
                id: 3,
                outcome: Ok(_)
            }
        ));
        let after_base64 = worker.stats.snapshot();
        assert_eq!(after_base64.text_calls, 1);
        assert_eq!(after_base64.base64_calls, 2);

        // An in-flight request keeps the implementation captured when it began.
        worker.invoke(4, "delayed", 1);
        let call = match next_worker_frame(&worker.output) {
            WorkerFrame::Call { id, method, .. } if method == "host.getInfo" => id,
            other => panic!("unexpected frame: {other:?}"),
        };
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: call,
                outcome: Ok(json!({"hostApiVersion": 2})),
                invocation: None,
            },
        );
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return {
                id: 4,
                outcome: Ok(_)
            }
        ));
        let after_inflight = worker.stats.snapshot();
        assert_eq!(after_inflight.text_calls, 2);
        assert_eq!(after_inflight.base64_calls, 2);
        assert!(after_inflight.peak_bytes > 0);

        worker.invoke(5, "text", 0);
        assert!(matches!(
            next_worker_frame(&worker.output),
            WorkerFrame::Return {
                id: 5,
                outcome: Ok(_)
            }
        ));
        assert_eq!(worker.stats.snapshot().text_calls, 2);
        worker.finish();
    }

    #[test]
    fn js_text_codec_chunks_stay_within_heap_budget_across_modes() {
        let source = r#"
            const DECODE_SIZE = 1024 * 1024
            const ENCODE_SIZE = 1024 * 1024
            const CSV_SIZE = 1301424
            export function activate(sdk) {
                sdk.commands.bind('decode', () => {
                    const bytes = new Uint8Array(DECODE_SIZE)
                    for (let index = 0; index < bytes.length; index++) bytes[index] = 97 + (index % 26)
                    const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
                    let mismatched = 0
                    for (let index = 0; index < text.length; index++) {
                        if (text.charCodeAt(index) !== bytes[index]) mismatched++
                    }
                    return {length: text.length, mismatched, first: text.charCodeAt(0), last: text.charCodeAt(text.length - 1)}
                })
                const encodeAscii = size => {
                    const text = 'a'.repeat(size)
                    const bytes = new TextEncoder().encode(text)
                    let mismatched = 0
                    for (let index = 0; index < bytes.length; index += 4093) {
                        if (bytes[index] !== 0x61) mismatched++
                    }
                    return {length: bytes.length, mismatched, first: bytes[0], last: bytes[bytes.length - 1]}
                }
                sdk.commands.bind('encode', () => encodeAscii(ENCODE_SIZE))
                sdk.commands.bind('encode-csv', () => encodeAscii(CSV_SIZE))
            }
        "#;
        let expected = [
            (
                "decode",
                json!({
                    "length": 1024 * 1024,
                    "mismatched": 0,
                    "first": 97,
                    "last": 97 + ((1024 * 1024 - 1) % 26)
                }),
            ),
            (
                "encode",
                json!({"length": 1024 * 1024, "mismatched": 0, "first": 97, "last": 97}),
            ),
            (
                "encode-csv",
                json!({"length": 1301424, "mismatched": 0, "first": 97, "last": 97}),
            ),
        ];
        // The 1 MiB JS fallback calls can exceed the 1.5 s production deadline
        // when the full Rust test suite runs in parallel on a slow host.
        let worker = ObservedWorker::start_with_budget(source, 0, Duration::from_secs(15));
        let mut id = 1;
        let mut text_calls = 0;
        for mode in [0_u8, 1, 3] {
            for (command, expected_value) in &expected {
                worker.invoke(id, command, mode);
                let value = match next_worker_frame(&worker.output) {
                    WorkerFrame::Return {
                        id: returned,
                        outcome: Ok(value),
                    } if returned == id => value,
                    other => panic!("mode {mode} command {command} failed: {other:?}"),
                };
                assert_eq!(&value, expected_value, "mode {mode} command {command}");
                if mode & 1 != 0 {
                    text_calls += 1;
                }
                let stats = worker.stats.snapshot();
                assert_eq!(
                    stats.text_calls, text_calls,
                    "mode {mode} command {command}"
                );
                assert_eq!(stats.base64_calls, 0);
                id += 1;
            }
        }
        worker.finish();
    }

    struct BenchWorker {
        stats: Arc<codec::NativeCodecStats>,
        mode: u8,
        wait_timeout: Duration,
        startup_error: Option<String>,
        input: mpsc::Sender<Vec<u8>>,
        output: mpsc::Receiver<WorkerFrame>,
        thread: thread::JoinHandle<io::Result<(WorkerMemoryUsage, Option<String>)>>,
    }

    impl BenchWorker {
        fn start(source: &str, activation: Value, mode: u8, interpreter_budget: Duration) -> Self {
            let stats = Arc::new(codec::NativeCodecStats::default());
            let (input_tx, input_rx) = mpsc::channel();
            let (output_tx, output_rx) = mpsc::channel();
            let worker_stats = Arc::clone(&stats);
            let wait_timeout = interpreter_budget + Duration::from_secs(5);
            let thread = thread::spawn(move || {
                run_measured(
                    ChannelInput {
                        rx: input_rx,
                        pending: Vec::new(),
                        offset: 0,
                    },
                    ChannelOutput {
                        tx: output_tx,
                        buffer: Vec::new(),
                    },
                    io::sink(),
                    Arc::new(AtomicBool::new(false)),
                    mode,
                    worker_stats,
                    interpreter_budget,
                )
            });
            let startup_error = match try_send_host_frame(
                &input_tx,
                &HostFrame::Start {
                    protocol: API_VERSION,
                    source: source.into(),
                    activation,
                    preparing: false,
                    logging: false,
                    inspect_hooks: false,
                    eval: false,
                },
            ) {
                Err(error) => Some(error),
                Ok(()) => match try_next_worker_frame(&output_rx, wait_timeout) {
                    Ok(WorkerFrame::Ready {
                        protocol,
                        outcome: Ok(_),
                    }) if protocol == API_VERSION => None,
                    Ok(WorkerFrame::Ready {
                        protocol,
                        outcome: Err(failure),
                    }) => Some(format!(
                        "worker startup failed (protocol {protocol}): {}: {}",
                        failure.code, failure.message
                    )),
                    Ok(frame) => Some(format!("unexpected startup frame: {frame:?}")),
                    Err(error) => Some(error),
                },
            };
            Self {
                stats,
                mode,
                wait_timeout,
                startup_error,
                input: input_tx,
                output: output_rx,
                thread,
            }
        }

        fn call(&self, id: u64, method: &str, args: Value) -> (Value, Option<String>) {
            if let Some(error) = &self.startup_error {
                return (Value::Null, Some(error.clone()));
            }
            if let Err(error) = try_send_host_frame(
                &self.input,
                &HostFrame::Invoke {
                    id,
                    method: method.into(),
                    args,
                    native_codec: self.mode,
                },
            ) {
                return (Value::Null, Some(error));
            }
            loop {
                match try_next_worker_frame(&self.output, self.wait_timeout) {
                    Ok(WorkerFrame::Call { id: call_id, .. }) => {
                        if let Err(error) = try_send_host_frame(
                            &self.input,
                            &HostFrame::Complete {
                                id: call_id,
                                outcome: Ok(Value::Null),
                                invocation: None,
                            },
                        ) {
                            return (Value::Null, Some(error));
                        }
                    }
                    Ok(WorkerFrame::Return {
                        id: return_id,
                        outcome,
                    }) if return_id == id => {
                        return match outcome {
                            Ok(value) => (value, None),
                            Err(failure) => (
                                Value::Null,
                                Some(format!("{}: {}", failure.code, failure.message)),
                            ),
                        };
                    }
                    Ok(other) => {
                        return (Value::Null, Some(format!("unexpected frame: {other:?}")));
                    }
                    Err(error) => return (Value::Null, Some(error)),
                }
            }
        }

        fn finish(self) -> (WorkerMemoryUsage, Option<String>) {
            drop(self.input);
            match self.thread.join() {
                Ok(Ok((memory, session_error))) => (memory, session_error),
                Ok(Err(error)) => (
                    WorkerMemoryUsage::default(),
                    Some(format!("worker measurement failed: {error}")),
                ),
                Err(_) => (
                    WorkerMemoryUsage::default(),
                    Some("worker thread panicked".into()),
                ),
            }
        }
    }

    const LOGIC_BENCH_SOURCE: &str = r#"
        import {encodeSdkValue, decodeSdkValue} from '@bilimusic/plugin-sdk'
        const SIZE = 1024 * 1024
        const pattern = new Uint8Array(1024)
        for (let index = 0; index < pattern.length; index++) pattern[index] = (index * 31 + 7) & 255
        const backing = new Uint8Array(SIZE + 4)
        for (let offset = 0; offset < backing.length; offset += 1024) {
            const length = Math.min(1024, backing.length - offset)
            backing.set(pattern.subarray(0, length), offset)
        }
        const view = backing.subarray(2, SIZE + 2)
        let kept = null
        export function activate(sdk) {
            sdk.commands.bind('timed', () => {
                const wire = encodeSdkValue(view).$bytes
                const decoded = decodeSdkValue({$bytes: wire})
                kept = {wire, decoded}
                return {
                    encodedLength: wire.length,
                    decodedLength: decoded.length,
                    first: decoded[0],
                    last: decoded[decoded.length - 1],
                    wirePrefix: wire.slice(0, 8),
                    wireSuffix: wire.slice(-4)
                }
            })
            sdk.commands.bind('verify', () => {
                if (!kept || kept.decoded.length !== view.length) return {failed: true}
                let mismatched = 0
                for (let index = 0; index < view.length; index++) {
                    if (kept.decoded[index] !== view[index]) mismatched++
                }
                return {failed: mismatched !== 0, mismatched}
            })
        }
    "#;

    const STANDARD_BENCH_SIZE: usize = 256 * 1024;

    const STANDARD_BENCH_SOURCE: &str = r#"
        const SIZE = 256 * 1024
        const text = 'a'.repeat(SIZE)
        const bytes = new Uint8Array(SIZE)
        bytes.fill(0x61)
        let kept = null
        export default async function(page, initial) {
            return async msg => {
                if (msg.kind === 'open') return {ready: true}
                if (msg.kind === 'state' && msg.action === 'timed') {
                    const encoded = new TextEncoder().encode(text)
                    const decoded = new TextDecoder().decode(bytes)
                    kept = {encoded, decoded}
                    return {
                        encodedLength: encoded.length,
                        decodedLength: decoded.length,
                        equal: decoded === text,
                        first: encoded[0],
                        last: encoded[encoded.length - 1]
                    }
                }
                if (msg.kind === 'state' && msg.action === 'verify') {
                    if (!kept || kept.encoded.length !== SIZE || kept.decoded !== text) {
                        return {failed: true}
                    }
                    let sample = true
                    for (let index = 0; index < kept.encoded.length; index += 65537) {
                        if (kept.encoded[index] !== 0x61) sample = false
                    }
                    return {failed: !sample}
                }
                return null
            }
        }
    "#;

    fn logic_run(
        mode: u8,
        interpreter_budget: Duration,
    ) -> (
        Option<f64>,
        Option<String>,
        WorkerMemoryUsage,
        codec::NativeCodecSnapshot,
        Value,
    ) {
        let worker = BenchWorker::start(
            LOGIC_BENCH_SOURCE,
            json!({"reason": "command"}),
            mode,
            interpreter_budget,
        );
        let started = std::time::Instant::now();
        let (value, timed_error) = worker.call(
            1,
            "command",
            json!({"id": "timed", "args": null, "context": {}}),
        );
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        // A timed-out invocation can end the worker session by design; only
        // verify while the session is still alive.
        let (verified, verify_error) = if timed_error.is_none() {
            worker.call(
                2,
                "command",
                json!({"id": "verify", "args": null, "context": {}}),
            )
        } else {
            (Value::Null, None)
        };
        let stats = worker.stats.snapshot();
        let (memory, finish_error) = worker.finish();
        let error = timed_error.or(verify_error).or(finish_error).or_else(|| {
            (verified["failed"] == json!(true)).then(|| format!("verify failed: {verified}"))
        });
        (Some(elapsed), error, memory, stats, value)
    }

    fn standard_run(
        mode: u8,
        interpreter_budget: Duration,
    ) -> (
        Option<f64>,
        Option<String>,
        WorkerMemoryUsage,
        codec::NativeCodecSnapshot,
        Value,
    ) {
        let worker = BenchWorker::start(
            "export function activate(){}",
            json!({"reason": "standard"}),
            mode,
            interpreter_budget,
        );
        let open_args = json!({
            "page": "bench",
            "entry": "code/bench.js",
            "source": STANDARD_BENCH_SOURCE,
            "message": {"kind": "open", "value": null}
        });
        let (_, open_error) = worker.call(1, "$standard", open_args);
        let (elapsed, value, timed_error, verified, verify_error) = if open_error.is_some() {
            (None, Value::Null, None, Value::Null, None)
        } else {
            let started = std::time::Instant::now();
            let (value, timed_error) = worker.call(
                2,
                "$standard",
                json!({"page": "bench", "message": {"kind": "state", "action": "timed"}}),
            );
            let elapsed = started.elapsed().as_secs_f64() * 1000.0;
            let (verified, verify_error) = if timed_error.is_none() {
                worker.call(
                    3,
                    "$standard",
                    json!({"page": "bench", "message": {"kind": "state", "action": "verify"}}),
                )
            } else {
                (Value::Null, None)
            };
            (Some(elapsed), value, timed_error, verified, verify_error)
        };
        let stats = worker.stats.snapshot();
        let (memory, finish_error) = worker.finish();
        let error = open_error
            .or(timed_error)
            .or(verify_error)
            .or(finish_error)
            .or_else(|| {
                (verified["failed"] == json!(true)).then(|| format!("verify failed: {verified}"))
            });
        (elapsed, error, memory, stats, value)
    }

    fn bench_baseline(
        context: &str,
        interpreter_budget: Duration,
    ) -> (WorkerMemoryUsage, Option<String>) {
        match context {
            "logic" => {
                let worker = BenchWorker::start(
                    LOGIC_BENCH_SOURCE,
                    json!({"reason": "command"}),
                    0,
                    interpreter_budget,
                );
                worker.finish()
            }
            "standard" => {
                let worker = BenchWorker::start(
                    "export function activate(){}",
                    json!({"reason": "standard"}),
                    0,
                    interpreter_budget,
                );
                let (_, open_error) = worker.call(
                    1,
                    "$standard",
                    json!({
                        "page": "bench",
                        "entry": "code/bench.js",
                        "source": STANDARD_BENCH_SOURCE,
                        "message": {"kind": "open", "value": null}
                    }),
                );
                let (memory, finish_error) = worker.finish();
                (memory, open_error.or(finish_error))
            }
            _ => unreachable!(),
        }
    }

    const BENCH_BUDGET_ENV: &str = "BILIMUSIC_CODEC_BENCH_BUDGET_MS";

    fn bench_interpreter_budget() -> Duration {
        match std::env::var(BENCH_BUDGET_ENV) {
            Err(std::env::VarError::NotPresent) => INTERPRETER_BUDGET,
            Err(error) => panic!("invalid {BENCH_BUDGET_ENV}: {error}"),
            Ok(value) => {
                let millis = value
                    .trim()
                    .parse::<u64>()
                    .expect("BILIMUSIC_CODEC_BENCH_BUDGET_MS must be a positive integer");
                assert!(
                    millis > 0,
                    "BILIMUSIC_CODEC_BENCH_BUDGET_MS must be positive"
                );
                Duration::from_millis(millis)
            }
        }
    }

    fn bench_summary(runs: &[Value], mode: &str) -> Value {
        let mut timings = Vec::new();
        let mut failures = 0;
        for run in runs.iter().filter(|run| run["mode"] == mode) {
            if run["failed"] == false
                && let Some(ms) = run["elapsed_ms"].as_f64()
            {
                timings.push(ms);
            } else {
                failures += 1;
            }
        }
        timings.sort_by(f64::total_cmp);
        let percentile = |percent: usize| {
            let rank = (percent * timings.len()).div_ceil(100);
            timings.get(rank.checked_sub(1)?).copied()
        };
        json!({
            "count": timings.len(),
            "failures": failures,
            "p50_ms": percentile(50),
            "p95_ms": percentile(95),
            "min_ms": timings.first(),
            "max_ms": timings.last(),
        })
    }

    #[test]
    fn bench_summary_excludes_failures_and_handles_no_samples() {
        let runs = [
            json!({"mode":"js","failed":true,"elapsed_ms":null}),
            json!({"mode":"native","failed":true,"elapsed_ms":999.0}),
            json!({"mode":"native","failed":false,"elapsed_ms":5.0}),
            json!({"mode":"native","failed":false,"elapsed_ms":1.0}),
        ];
        assert_eq!(
            bench_summary(&runs, "js"),
            json!({
                "count":0,"failures":1,"p50_ms":null,"p95_ms":null,"min_ms":null,"max_ms":null
            })
        );
        assert_eq!(
            bench_summary(&runs, "native"),
            json!({
                "count":2,"failures":1,"p50_ms":1.0,"p95_ms":5.0,"min_ms":1.0,"max_ms":5.0
            })
        );
    }

    #[test]
    #[ignore = "manual QuickJS codec benchmark; set BILIMUSIC_CODEC_BENCH_OUT to write JSON and optional BILIMUSIC_CODEC_BENCH_BUDGET_MS to override the interpreter budget"]
    fn measure_native_codec_against_js_in_quickjs_contexts() {
        let interpreter_budget = bench_interpreter_budget();
        let phases = [
            ("A0", 0u8),
            ("B", 3),
            ("A1", 0),
            ("B0", 3),
            ("A", 0),
            ("B1", 3),
        ];
        let mut report = serde_json::Map::new();
        report.insert("schema".into(), json!("m7-r24-codec-bench/1"));
        report.insert(
            "environment".into(),
            json!({
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
                "package_version": env!("CARGO_PKG_VERSION"),
                "logic_input_bytes": 1024 * 1024,
                "standard_input_bytes": STANDARD_BENCH_SIZE,
                "quickjs_heap_limit_bytes": HEAP_LIMIT,
                "native_buffer_limit_bytes": 48 * 1024 * 1024,
                "interpreter_budget_ms": interpreter_budget.as_millis() as u64,
                "budget_override_env": BENCH_BUDGET_ENV,
                "rss_note": "use external /usr/bin/time -l around this ignored test for process peak RSS",
            }),
        );
        let expected_encoded = plugin_platform_codec::base64::encoded_len(1024 * 1024).unwrap();
        let mut contexts = serde_json::Map::new();
        for context in ["logic", "standard"] {
            let (baseline, baseline_error) = bench_baseline(context, interpreter_budget);
            let mut runs = Vec::new();
            for (phase, mode) in phases {
                for iteration in 1..=30 {
                    let (elapsed, mut error, memory, stats, value) = if context == "logic" {
                        logic_run(mode, interpreter_budget)
                    } else {
                        standard_run(mode, interpreter_budget)
                    };
                    let failed = if context == "logic" {
                        value["encodedLength"].as_u64() != Some(expected_encoded as u64)
                            || value["decodedLength"].as_u64() != Some((1024 * 1024) as u64)
                            || value["first"].as_u64() != Some(69)
                            || value["last"].as_u64()
                                != Some(((1024 * 1024 + 1) * 31 + 7) as u64 & 255)
                    } else {
                        value["encodedLength"].as_u64() != Some(STANDARD_BENCH_SIZE as u64)
                            || value["decodedLength"].as_u64() != Some(STANDARD_BENCH_SIZE as u64)
                            || value["equal"] != json!(true)
                            || value["first"].as_u64() != Some(97)
                            || value["last"].as_u64() != Some(97)
                    };
                    if failed && error.is_none() {
                        error = Some(format!("unexpected result: {value}"));
                    }
                    runs.push(json!({
                        "context": context,
                        "phase": phase,
                        "mode": if mode == 0 { "js" } else { "native" },
                        "iteration": iteration,
                        "elapsed_ms": elapsed,
                        "failed": error.is_some(),
                        "error": error,
                        "js_heap_used_bytes": memory.memory_used_size,
                        "js_heap_malloc_bytes": memory.malloc_size,
                        "js_heap_string_bytes": memory.str_size,
                        "js_heap_object_bytes": memory.obj_size,
                        "js_malloc_count": memory.malloc_count,
                        "js_heap_delta_bytes": memory.memory_used_size - baseline.memory_used_size,
                        "native_buffer_peak_bytes": stats.peak_bytes,
                        "native_buffer_active_bytes": stats.active_bytes,
                        "native_buffer_total_bytes": stats.total_bytes,
                        "native_buffer_allocations": stats.calls,
                        "native_text_calls": stats.text_calls,
                        "native_base64_calls": stats.base64_calls,
                    }));
                }
            }
            let summaries = json!({
                "js": bench_summary(&runs, "js"),
                "native": bench_summary(&runs, "native"),
            });
            contexts.insert(
                context.into(),
                json!({
                    "input_bytes": if context == "logic" { 1024 * 1024 } else { STANDARD_BENCH_SIZE },
                    "baseline_js_heap_used_bytes": baseline.memory_used_size,
                    "baseline_js_heap_malloc_bytes": baseline.malloc_size,
                    "baseline_error": baseline_error,
                    "runs": runs,
                    "summary": summaries,
                }),
            );
        }
        report.insert("contexts".into(), Value::Object(contexts));
        let text = serde_json::to_string_pretty(&Value::Object(report)).unwrap();
        if let Some(path) = std::env::var_os("BILIMUSIC_CODEC_BENCH_OUT") {
            std::fs::write(path, &text).unwrap();
        } else {
            println!("{text}");
        }
    }

    #[test]
    fn bench_worker_reports_timeout_without_panicking() {
        let worker = BenchWorker::start(
            r#"
                export function activate(sdk) {
                    sdk.commands.bind('spin', () => { while (true) {} });
                }
            "#,
            json!({"reason": "command"}),
            0,
            Duration::from_millis(50),
        );
        let (value, error) = worker.call(
            1,
            "command",
            json!({"id": "spin", "args": null, "context": {}}),
        );
        let stats = worker.stats.snapshot();
        let (memory, finish_error) = worker.finish();
        assert_eq!(value, Value::Null);
        let error = error.expect("timed out benchmark run should record an error");
        assert!(error.contains("timeout"), "{error}");
        assert_eq!(finish_error, None);
        assert!(memory.memory_used_size > 0);
        assert_eq!(stats.calls, 0);
    }

    #[test]
    fn forced_sync_interrupt_exits_session_and_stops_instance() {
        let mut requests = Vec::new();
        protocol::write(
            &mut requests,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: r#"
                    export function activate(sdk) {
                        sdk.commands.bind('spin', () => { while (true) {} });
                        sdk.commands.bind('after', async () => 'should-not-run');
                    }
                "#
                .into(),
                activation: json!({"reason": "command"}),
                preparing: false,
                logging: false,
                inspect_hooks: false,
                eval: false,
            },
        )
        .unwrap();
        protocol::write(
            &mut requests,
            &HostFrame::Invoke {
                id: 1,
                method: "command".into(),
                args: json!({"id":"spin","args":null,"context":{}}),
                native_codec: 0,
            },
        )
        .unwrap();
        protocol::write(
            &mut requests,
            &HostFrame::Cancel {
                id: 1,
                reason: CancelReason::Cancelled,
            },
        )
        .unwrap();
        protocol::write(
            &mut requests,
            &HostFrame::Invoke {
                id: 2,
                method: "command".into(),
                args: json!({"id":"after","args":null,"context":{}}),
                native_codec: 0,
            },
        )
        .unwrap();
        let mut responses = Vec::new();
        run(io::Cursor::new(requests), &mut responses, io::sink()).unwrap();
        let mut stream = responses.as_slice();
        let frames: Vec<WorkerFrame> =
            std::iter::from_fn(|| protocol::read(&mut stream).unwrap()).collect();
        assert!(
            frames.iter().any(|frame| matches!(
                frame,
                WorkerFrame::Return { id: 1, outcome: Err(failure) } if failure.code == "cancelled"
            )),
            "{frames:?}"
        );
        assert!(
            !frames
                .iter()
                .any(|frame| matches!(frame, WorkerFrame::Return { id: 2, .. })),
            "{frames:?}"
        );
    }
    #[test]
    fn disabled_console_does_not_read_arguments_or_emit_batches() {
        let source = r#"
            export function activate() {
                let reads = 0
                const value = { get probe() { reads += 1; throw new Error('read') } }
                for (const level of ['debug', 'log', 'info', 'warn', 'error']) console[level](value)
                return [reads, typeof console.log, typeof __bilimusicLogInfo]
            }
        "#;
        let frames = execute(source, &[]);
        assert!(
            matches!(&frames[..], [WorkerFrame::Ready { outcome: Ok(value), .. }] if value == &json!([0, "function", "undefined"])),
            "{frames:?}"
        );
    }

    #[test]
    fn enabled_console_maps_levels_and_flushes_before_ready() {
        let source = r#"
            export function activate() {
                console.debug('d')
                console.log('l')
                console.info('i')
                console.warn('w')
                console.error('e')
                return [typeof console.debug, typeof __bilimusicLogInfo, typeof __bilimusicLogDebug]
            }
        "#;
        let (business, logs) = execute_logged(source, &[]);
        let batches = log_batches(&logs);
        assert_eq!(batches.len(), 1, "{logs:?}");
        let (entries, dropped) = batches[0];
        assert_eq!(dropped, 0);
        assert_eq!(
            entries.iter().map(|entry| entry.level).collect::<Vec<_>>(),
            vec![
                protocol::LogLevel::Debug,
                protocol::LogLevel::Info,
                protocol::LogLevel::Info,
                protocol::LogLevel::Warn,
                protocol::LogLevel::Error,
            ]
        );
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry.args.clone())
                .collect::<Vec<_>>(),
            vec![
                vec!["d".to_string()],
                vec!["l".to_string()],
                vec!["i".to_string()],
                vec!["w".to_string()],
                vec!["e".to_string()],
            ]
        );
        assert!(entries.iter().all(|entry| entry.at > 0));
        assert!(
            matches!(&business[..], [WorkerFrame::Ready { outcome: Ok(value), .. }] if value == &json!(["function", "undefined", "undefined"])),
            "{business:?}"
        );
    }

    #[test]
    fn console_serializer_is_bounded_and_never_runs_plugin_code() {
        let source = r#"
            export function activate() {
                const hits = {
                    getter: 0, inherited: 0, arrayProto: 0, map: 0, set: 0,
                    proxy: 0, symbol: 0, convert: 0
                }
                const circular = {}
                circular.self = circular
                console.log('circular', circular)

                let deep = {}
                const root = deep
                for (let index = 0; index < 10000; index++) {
                    deep.next = {}
                    deep = deep.next
                }
                console.log('depth', root)
                console.log('huge-array', new Array(1e9))

                const getter = { get bad() { hits.getter += 1; throw new Error('boom') } }
                const setterOnly = { set value(next) { hits.getter += 1 } }
                let bothStored = 1
                const both = {
                    get value() { hits.getter += 1; return bothStored },
                    set value(next) { hits.getter += 1; bothStored = next }
                }
                console.log('getter', getter, setterOnly, both)
                console.log('after-getter', 'ok')

                const inherited = Object.create({
                    get inherited() { hits.inherited += 1; return 'parent' }
                })
                inherited.own = 1
                console.log('inherited', inherited)

                Object.defineProperty(Array.prototype, '0', {
                    configurable: true,
                    get() { hits.arrayProto += 1; return 'proto' }
                })
                const sparse = [1]
                delete sparse[0]
                sparse.length = 2
                console.log('array-proto', sparse)
                delete Array.prototype[0]

                const map = new Map([['a', 1], ['b', {x: 2}]])
                map.entries = function() {
                    hits.map += 1
                    return { next() { hits.map += 1; return { done: true } } }
                }
                Object.defineProperty(map, 'size', {
                    configurable: true,
                    get() { hits.map += 1; return 99 }
                })
                const set = new Set([1, 'two'])
                set.values = function() {
                    hits.set += 1
                    return { next() { hits.set += 1; return { done: true } } }
                }
                Object.defineProperty(set, 'size', {
                    configurable: true,
                    get() { hits.set += 1; return 99 }
                })
                console.log('collections', map, set)

                const proxy = new Proxy({a: 1}, {
                    get() { hits.proxy += 1; return 1 },
                    getOwnPropertyDescriptor() { hits.proxy += 1; return undefined },
                    ownKeys() { hits.proxy += 1; return [] }
                })
                console.log('proxy', proxy)

                const symbol = Symbol('s')
                Object.defineProperty(Symbol.prototype, 'description', {
                    configurable: true,
                    get() { hits.symbol += 1; return 'read' }
                })
                console.log('symbol', symbol)

                const convert = {
                    valueOf() { hits.convert += 1; return 1 },
                    toString() { hits.convert += 1; return 'x' },
                    [Symbol.toPrimitive]() { hits.convert += 1; return 'x' },
                    get nested() { hits.getter += 1; return 42 }
                }
                console.log('convert', convert)

                const error = new Error('boom')
                Object.defineProperty(error, 'name', {
                    configurable: true,
                    get() { hits.getter += 1; return 'Read' }
                })
                console.log('error', error)

                console.log('bigint', 12345678901234567890n, 42n, 1n << 200n)
                const rejected = Promise.reject(2)
                rejected.catch(() => {})
                console.log('promises', Promise.resolve(1), rejected, new Promise(() => {}))
                console.log('long', 'x'.repeat(2_000_000))
                console.log('scalars', -0, NaN, Infinity)
                console.log('args', 1, 2, 3, 4, 5, 6, 7, 8, 9, 10)
                console.log(undefined, 'undefined-skipped')
                return { hits, parsed: JSON.parse('{"ok":true}') }
            }
        "#;
        let (business, logs) = execute_logged(source, &[]);
        let batches = log_batches(&logs);
        let entries: Vec<&protocol::LogEntry> = batches
            .iter()
            .flat_map(|(entries, _)| entries.iter())
            .collect();
        assert!(batches.iter().all(|(_, dropped)| *dropped == 0));
        let entry = |name: &str| {
            entries
                .iter()
                .find(|entry| entry.args.first().map(String::as_str) == Some(name))
                .unwrap_or_else(|| panic!("missing {name} in {entries:?}"))
        };

        assert_eq!(
            entry("circular").args,
            vec!["circular".to_string(), "{\"self\": [Circular]}".to_string()]
        );
        let depth = &entry("depth").args[1];
        assert!(depth.contains("[MaxDepth]"), "{depth}");
        assert!(!depth.contains("next: {next: {next: {next: {next: {next: {next: {next:"));
        let huge = &entry("huge-array").args[1];
        assert!(huge.contains("+999999968 more"), "{huge}");
        assert!(huge.len() <= 512, "{huge}");
        assert_eq!(
            entry("getter").args,
            vec![
                "getter".to_string(),
                "{\"bad\": [Getter]}".to_string(),
                "{\"value\": [Setter]}".to_string(),
                "{\"value\": [Getter/Setter]}".to_string(),
            ]
        );
        assert_eq!(
            entry("after-getter").args,
            vec!["after-getter".to_string(), "ok".to_string()]
        );
        assert_eq!(
            entry("inherited").args,
            vec!["inherited".to_string(), "{\"own\": 1}".to_string()]
        );
        assert_eq!(
            entry("array-proto").args,
            vec![
                "array-proto".to_string(),
                "[undefined, undefined]".to_string()
            ]
        );
        assert_eq!(
            entry("collections").args,
            vec![
                "collections".to_string(),
                "[Map]".to_string(),
                "[Set]".to_string()
            ]
        );
        assert_eq!(
            entry("proxy").args,
            vec!["proxy".to_string(), "[Proxy]".to_string()]
        );
        assert_eq!(
            entry("symbol").args,
            vec!["symbol".to_string(), "[Symbol]".to_string()]
        );
        assert_eq!(
            entry("convert").args,
            vec![
                "convert".to_string(),
                "{\"valueOf\": [Function], \"toString\": [Function], \"nested\": [Getter]}"
                    .to_string(),
            ]
        );
        assert_eq!(
            entry("error").args,
            vec!["error".to_string(), "[Error: boom]".to_string()]
        );
        assert_eq!(
            entry("bigint").args,
            vec![
                "bigint".to_string(),
                "12345678901234567890".to_string(),
                "42".to_string(),
                "[BigInt]".to_string(),
            ]
        );
        let promises = &entry("promises").args;
        assert!(promises[1].starts_with("[Promise("), "{promises:?}");
        assert!(promises[2].starts_with("[Promise("), "{promises:?}");
        assert!(promises[3].starts_with("[Promise("), "{promises:?}");
        let long = &entry("long").args[1];
        assert!(long.len() <= 2048, "{} bytes", long.len());
        assert!(long.contains("…(+1997984 chars)"), "{long}");
        assert!(!entries.iter().any(|entry| entry.args == ["[Nested]"]));
        assert_eq!(
            entry("scalars").args,
            vec![
                "scalars".to_string(),
                "-0".to_string(),
                "NaN".to_string(),
                "Infinity".to_string(),
            ]
        );
        let args = &entry("args").args;
        assert_eq!(args.len(), 8);
        assert_eq!(args[7], "7");
        assert_eq!(
            entry("undefined-skipped").args,
            vec!["undefined-skipped".to_string()]
        );
        let expected = json!({
            "hits": {
                "getter": 0, "inherited": 0, "arrayProto": 0, "map": 0,
                "set": 0, "proxy": 0, "symbol": 0, "convert": 0
            },
            "parsed": {"ok": true}
        });
        assert!(
            matches!(business.last(), Some(WorkerFrame::Ready { outcome: Ok(value), .. }) if value == &expected),
            "{business:?}"
        );
    }

    fn log_entries(frames: &[WorkerFrame]) -> Vec<protocol::LogEntry> {
        log_batches(frames)
            .into_iter()
            .flat_map(|(entries, _)| entries.iter().cloned())
            .collect()
    }

    #[test]
    fn console_inspect_hooks_are_opt_in_bounded_and_isolated() {
        let source = r#"
            export function activate() {
                const inspect = Symbol.for('bilimusic.log.inspect')
                const hits = {hook: 0, getter: 0, proxy: 0, throwing: 0, self: 0, looped: 0, child: 0}
                class Token { constructor(label) { this.label = label } }
                Token.prototype[inspect] = function() {
                    hits.hook += 1
                    console.log('inside hook')
                    return `Token(${this.label})`
                }
                class Child { constructor() { this.own = 1 } }
                Child.prototype[inspect] = function() { hits.child += 1; return 'child-hook' }
                class Wrapper {}
                Wrapper.prototype[inspect] = function() { hits.hook += 1; return new Child() }
                console.log('token', new Token('a'))

                const plain = {}
                Object.defineProperty(plain, inspect, {
                    get() { hits.getter += 1; return () => 'bad' }
                })
                console.log('accessor', plain)

                const proxied = new Proxy(new Token('p'), {
                    get(target, key, receiver) {
                        if (key === inspect) hits.proxy += 1
                        return Reflect.get(target, key, receiver)
                    },
                    getPrototypeOf(target) {
                        hits.proxy += 1
                        return Reflect.getPrototypeOf(target)
                    }
                })
                console.log('proxy', proxied)

                class Thrower {}
                Thrower.prototype[inspect] = function() { hits.throwing += 1; throw new Error('boom') }
                console.log('thrower', new Thrower(), 'after-throw')

                class Self {}
                Self.prototype[inspect] = function() { hits.self += 1; return this }
                console.log('self', new Self())
                console.log('wrapper', new Wrapper())

                class Spinner {}
                Spinner.prototype[inspect] = function() { hits.looped += 1; while (true) {} }
                console.log('timeout', new Spinner(), 'after-timeout')
                console.log('after-timeout-hook', new Token('b'))
                console.log('business', 'still-runs')
                return {hits, label: new Token('c').label}
            }
        "#;
        let value = |frames: &[WorkerFrame]| match frames.last() {
            Some(WorkerFrame::Ready {
                outcome: Ok(value), ..
            }) => value.clone(),
            other => panic!("unexpected ready frame: {other:?}"),
        };
        let zero_hits = json!({
            "hook": 0, "getter": 0, "proxy": 0, "throwing": 0, "self": 0, "looped": 0, "child": 0
        });

        // Both the default flag and disabled logging skip hook lookup completely.
        let default_logged = execute_logged(source, &[]);
        assert_eq!(
            value(&default_logged.0),
            json!({"hits": zero_hits, "label": "c"})
        );
        assert!(log_entries(&default_logged.1).iter().all(|entry| {
            !entry
                .args
                .iter()
                .any(|arg| arg == super::logging::INSPECT_WARNING)
        }));
        let disabled_logging = execute_with_flags(
            source,
            false,
            json!({"reason": "command"}),
            &[],
            false,
            true,
            false,
        );
        assert!(log_batches(&disabled_logging.1).is_empty());
        assert_eq!(
            value(&disabled_logging.0),
            json!({"hits": zero_hits, "label": "c"})
        );

        let (business, logs) = execute_logged_with_inspect(source, &[]);
        assert_eq!(
            value(&business),
            json!({
                "hits": {
                    "hook": 3, "getter": 0, "proxy": 0, "throwing": 1,
                    "self": 1, "looped": 1, "child": 0
                },
                "label": "c"
            })
        );
        let entries = log_entries(&logs);
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.level == protocol::LogLevel::Warn
                    && entry.args == [super::logging::INSPECT_WARNING])
                .count(),
            1
        );
        let find = |first: &str| {
            entries
                .iter()
                .find(|entry| entry.args.first().is_some_and(|arg| arg == first))
                .unwrap_or_else(|| panic!("missing log entry {first}: {entries:?}"))
        };
        assert_eq!(find("token").args, ["token", "Token(a)"]);
        assert_eq!(find("accessor").args, ["accessor", "{}"]);
        assert_eq!(find("proxy").args, ["proxy", "[Proxy]"]);
        assert_eq!(
            find("thrower").args,
            ["thrower", "[InspectError]", "after-throw"]
        );
        assert_eq!(find("self").args, ["self", "[Circular]"]);
        assert_eq!(find("wrapper").args, ["wrapper", "{\"own\": 1}"]);
        assert_eq!(
            find("timeout").args,
            ["timeout", "[InspectTimeout]", "after-timeout"]
        );
        assert_eq!(
            find("after-timeout-hook").args,
            ["after-timeout-hook", "Token(b)"]
        );
        assert_eq!(find("business").args, ["business", "still-runs"]);
        assert!(entries.iter().any(|entry| entry.args == ["[Nested]"]));
    }

    #[test]
    fn console_inspect_hook_budget_falls_back_to_safe_serialization() {
        let source = r#"
            export function activate() {
                const inspect = Symbol.for('bilimusic.log.inspect')
                let calls = 0
                class Box { constructor(n) { this.n = n } }
                Box.prototype[inspect] = function() { calls += 1; return `#${this.n}` }
                const boxes = []
                for (let index = 0; index < 40; index++) boxes.push(new Box(index))
                console.log('boxes', boxes)
                return calls
            }
        "#;
        let (business, logs) = execute_logged_with_inspect(source, &[]);
        assert!(
            matches!(business.last(), Some(WorkerFrame::Ready { outcome: Ok(value), .. }) if value == &json!(16)),
            "{business:?}"
        );
        let entries = log_entries(&logs);
        let boxes = entries
            .iter()
            .find(|entry| entry.args.first().is_some_and(|arg| arg == "boxes"))
            .expect("boxes log entry");
        assert_eq!(boxes.args.len(), 2);
        assert!(boxes.args[1].contains("#15"), "{:?}", boxes.args);
        assert!(boxes.args[1].len() <= super::super::logging_generated::MAX_ENTRY_BYTES);
    }

    #[test]
    fn device_worker_logs_keep_exception_chain_out_of_normal_failures() {
        let source = r#"export function activate() {
          const cause=new Error("server exploded")
          const top=new Error("load failed")
          top.cause=cause
          throw top
        }"#;
        let (business, logs) = execute_logged(source, &[]);
        let entries = log_entries(&logs);
        let text = entries
            .iter()
            .flat_map(|e| e.args.clone())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            text.contains("server exploded") && text.contains("load failed"),
            "{text}"
        );
        assert!(
            !serde_json::to_string(&business)
                .unwrap()
                .contains("server exploded")
        );
    }
    #[test]
    fn logging_does_not_change_business_results_or_side_effects() {
        let source = r#"
            export function activate() {
                const hits = { getter: 0, proxy: 0, convert: 0 }
                const getter = { get value() { hits.getter += 1; return 1 } }
                const proxy = new Proxy({x: 1}, {
                    get() { hits.proxy += 1; return 1 },
                    ownKeys() { hits.proxy += 1; return [] },
                    getOwnPropertyDescriptor() { hits.proxy += 1; return undefined }
                })
                const converting = {
                    valueOf() { hits.convert += 1; return 1 },
                    toString() { hits.convert += 1; return 'x' }
                }
                for (let index = 0; index < 300; index++) {
                    console.log('item', index, getter, proxy, converting, [1, 2, 3], {a: index})
                }
                const values = [1, 2, 3].map(value => value * 2)
                return {hits, values, text: `v${values.join('-')}`}
            }
        "#;
        let disabled = execute(source, &[]);
        let (business, logs) = execute_logged(source, &[]);
        assert!(
            log_batches(&logs)
                .iter()
                .any(|(entries, dropped)| { !entries.is_empty() || *dropped > 0 })
        );
        let value = |frames: &[WorkerFrame]| match frames.last() {
            Some(WorkerFrame::Ready {
                outcome: Ok(value), ..
            }) => value.clone(),
            other => panic!("unexpected ready frame: {other:?}"),
        };
        let disabled = value(&disabled);
        let enabled = value(&business);
        assert_eq!(disabled, enabled);
        assert_eq!(
            disabled,
            json!({
                "hits": {"getter": 0, "proxy": 0, "convert": 0},
                "values": [2, 4, 6],
                "text": "v2-4-6"
            })
        );
    }

    #[test]
    fn console_rate_limit_splits_batches_and_reports_dropped_entries() {
        let source = r#"
            export function activate() {
                for (let index = 0; index < 200; index++) console.log('entry', index)
                let reads = 0
                const guarded = { get value() { reads += 1; return 1 } }
                for (let index = 0; index < 10; index++) console.log('guarded', guarded)
                return reads
            }
        "#;
        let (business, logs) = execute_logged(source, &[]);
        let batches = log_batches(&logs);
        assert_eq!(batches.len(), 4, "{logs:?}");
        assert_eq!(
            batches
                .iter()
                .map(|(entries, _)| entries.len())
                .collect::<Vec<_>>(),
            vec![64, 64, 64, 8]
        );
        assert_eq!(batches.iter().map(|(_, dropped)| *dropped).sum::<u64>(), 10);
        assert_eq!(batches[0].1, 10);
        assert!(batches[1..].iter().all(|(_, dropped)| *dropped == 0));
        for (entries, _) in &batches {
            let bytes: usize = entries
                .iter()
                .flat_map(|entry| entry.args.iter())
                .map(String::len)
                .sum();
            assert!(bytes <= super::super::logging_generated::MAX_BATCH_BYTES);
            assert!(entries.len() <= super::super::logging_generated::MAX_BATCH_ENTRIES);
        }
        assert!(
            matches!(business.last(), Some(WorkerFrame::Ready { outcome: Ok(value), .. }) if value == &json!(0)),
            "{business:?}"
        );
    }

    #[test]
    fn standard_page_console_uses_the_shared_log_channel() {
        let call = HostFrame::Invoke {
            id: 1,
            method: "$standard".to_owned(),
            args: json!({
                "page": "a",
                "entry": "code/view.js",
                "source": "export default async function(page, initial) { console.warn('ui', initial); return async message => 'ok' }",
                "message": {"kind": "open", "value": "mounted"},
            }),
            native_codec: 0,
        };
        let (business, logs) = execute_logged("export function activate() {}", &[call]);
        let batches = log_batches(&logs);
        assert_eq!(batches.len(), 1, "{logs:?}");
        let (entries, dropped) = batches[0];
        assert_eq!(dropped, 0);
        assert_eq!(entries.len(), 1, "{logs:?}");
        assert_eq!(entries[0].level, protocol::LogLevel::Warn);
        assert_eq!(
            entries[0].args,
            vec!["ui".to_string(), "mounted".to_string()]
        );
        assert!(
            matches!(&business[..], [
                WorkerFrame::Ready { outcome: Ok(_), .. },
                WorkerFrame::Return { id: 1, outcome: Ok(value) },
            ] if value == &json!("ok")),
            "{business:?}"
        );
    }

    struct BlockingLogOutput {
        started: mpsc::Sender<()>,
        release: Arc<(Mutex<bool>, std::sync::Condvar)>,
        bytes: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for BlockingLogOutput {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            let (lock, condvar) = &*self.release;
            let mut released = lock.lock().unwrap();
            let _ = self.started.send(());
            while !*released {
                released = condvar.wait(released).unwrap();
            }
            drop(released);
            self.bytes.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn slow_log_consumer_does_not_block_business_frames_or_cancellation() {
        let source = r#"
            export function activate(sdk) {
                sdk.commands.bind('value', async () => 'ok')
                sdk.commands.bind('spin', async () => {
                    while (true) {}
                })
                for (let index = 0; index < 400; index++) {
                    console.log('flood', index, 'x'.repeat(64))
                }
                return 'started'
            }
        "#;
        let (input_tx, input_rx) = mpsc::channel();
        let (output_tx, output_rx) = mpsc::channel();
        let (started_tx, started_rx) = mpsc::channel();
        let release = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let bytes = Arc::new(Mutex::new(Vec::new()));
        let log_output = BlockingLogOutput {
            started: started_tx,
            release: Arc::clone(&release),
            bytes: Arc::clone(&bytes),
        };
        let worker = thread::spawn(move || {
            run(
                ChannelInput {
                    rx: input_rx,
                    pending: Vec::new(),
                    offset: 0,
                },
                ChannelOutput {
                    tx: output_tx,
                    buffer: Vec::new(),
                },
                log_output,
            )
        });
        send_host_frame(
            &input_tx,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: source.into(),
                activation: json!({"reason": "command"}),
                preparing: false,
                logging: true,
                inspect_hooks: false,
                eval: false,
            },
        );
        started_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("log writer did not reach the slow sink");
        let ready = try_next_worker_frame(&output_rx, Duration::from_secs(2))
            .expect("Ready was blocked by the slow log consumer");
        assert!(
            matches!(ready, WorkerFrame::Ready { protocol, outcome: Ok(_) } if protocol == API_VERSION),
            "{ready:?}"
        );

        send_host_frame(
            &input_tx,
            &HostFrame::Invoke {
                id: 1,
                method: "command".into(),
                args: json!({"id": "value", "args": null, "context": {}}),
                native_codec: 0,
            },
        );
        let returned = try_next_worker_frame(&output_rx, Duration::from_secs(2))
            .expect("Return was blocked by the slow log consumer");
        assert!(
            matches!(returned, WorkerFrame::Return { id: 1, outcome: Ok(ref value) } if value == &json!("ok")),
            "{returned:?}"
        );

        send_host_frame(
            &input_tx,
            &HostFrame::Invoke {
                id: 2,
                method: "command".into(),
                args: json!({"id": "spin", "args": null, "context": {}}),
                native_codec: 0,
            },
        );
        send_host_frame(
            &input_tx,
            &HostFrame::Cancel {
                id: 2,
                reason: CancelReason::Cancelled,
            },
        );
        let cancelled = try_next_worker_frame(&output_rx, Duration::from_secs(2))
            .expect("cancellation was blocked by the slow log consumer");
        assert!(
            matches!(
                cancelled,
                WorkerFrame::Return { id: 2, outcome: Err(ref failure) } if failure.code == "cancelled"
            ),
            "{cancelled:?}"
        );

        {
            let (lock, condvar) = &*release;
            *lock.lock().unwrap() = true;
            condvar.notify_all();
        }
        drop(input_tx);
        worker
            .join()
            .expect("worker thread panicked")
            .expect("worker session failed");
        let log_bytes = bytes.lock().unwrap().clone();
        let frames = parse_frames(&log_bytes);
        assert!(!frames.is_empty(), "no log frames were written");
        assert!(
            frames
                .iter()
                .all(|frame| matches!(frame, WorkerFrame::LogBatch { .. })),
            "{frames:?}"
        );
        let batches = log_batches(&frames);
        assert!(
            batches
                .iter()
                .any(|(entries, dropped)| !entries.is_empty() || *dropped > 0),
            "{batches:?}"
        );
        assert!(
            batches.iter().any(|(_, dropped)| *dropped > 0),
            "slow consumer should drop log batches instead of blocking"
        );
    }

    #[test]
    fn eval_requires_start_opt_in_and_plugin_commands_cannot_reach_it() {
        let source =
            r#"export function activate(sdk) { sdk.commands.bind('probe', () => 'plugin') }"#;
        let disabled = execute(
            source,
            &[eval_frame(1, json!({"op": "eval", "expression": "1 + 1"}))],
        );
        assert!(
            matches!(&disabled[..], [
                WorkerFrame::Ready { outcome: Ok(_), .. },
                WorkerFrame::Return { id: 1, outcome: Err(failure) },
            ] if failure.code == "unsupported_capability"),
            "{disabled:?}"
        );
        let frames = execute(
            source,
            &[
                HostFrame::Invoke {
                    id: 2,
                    method: "command".into(),
                    args: json!({"id": "probe", "args": null, "context": {}}),
                    native_codec: 0,
                },
                eval_frame(3, json!({"op": "eval", "expression": "'from-eval'"})),
            ],
        );
        assert!(
            matches!(&frames[..], [
                WorkerFrame::Ready { outcome: Ok(_), .. },
                WorkerFrame::Return { id: 2, outcome: Ok(command) },
                WorkerFrame::Return { id: 3, outcome: Err(failure) },
            ] if command == "plugin" && failure.code == "unsupported_capability"),
            "{frames:?}"
        );
    }

    #[test]
    fn eval_runs_expression_with_sdk_plugin_and_activation_context() {
        let frames = execute_eval(
            "export const marker = 41; export function activate() {}",
            json!({"reason": "command"}),
            &[eval_frame(
                1,
                json!({
                    "op": "eval",
                    "expression": "({marker: plugin.marker, reason: activation.reason, sdk: typeof sdk.host.getInfo, awaited: await Promise.resolve(1) + 1, leaked: [typeof globalThis.sdk, typeof globalThis.plugin, typeof globalThis.activation]})"
                }),
            )],
        );
        assert!(
            matches!(&frames[..], [
                WorkerFrame::Ready { outcome: Ok(_), .. },
                WorkerFrame::Return { id: 1, outcome: Ok(value) },
            ] if value == &json!({
                "value": {
                    "marker": 41,
                    "reason": "command",
                    "sdk": "function",
                    "awaited": 2,
                    "leaked": ["undefined", "undefined", "undefined"]
                },
                "hideDeep": []
            })),
            "{frames:?}"
        );
    }

    #[test]
    fn eval_normalizes_raw_values() {
        let expressions = [
            ("'text'", json!("text")),
            ("1.5", json!(1.5)),
            ("Number.NaN", json!("NaN")),
            ("Number.POSITIVE_INFINITY", json!("Infinity")),
            ("true", json!(true)),
            ("null", json!(null)),
            ("undefined", json!("undefined")),
            (
                "[1, 'two', Number.NaN, undefined]",
                json!([1, "two", "NaN", "undefined"]),
            ),
            (
                "({plain: {a: 1, b: false}, nested: [{x: 2}], big: 3n, sym: Symbol('s'), map: new Map()})",
                json!({"plain": {"a": 1, "b": false}, "nested": [{"x": 2}], "big": "3", "sym": "Symbol(s)", "map": "[object Map]"}),
            ),
            (
                "(() => { const loop = {}; loop.self = loop; return {loop} })()",
                json!({"loop": {"self": "[object Object]"}}),
            ),
        ];
        let extras = expressions
            .iter()
            .enumerate()
            .map(|(index, (expression, _))| {
                eval_frame(
                    index as u64 + 1,
                    json!({"op": "eval", "expression": expression}),
                )
            })
            .collect::<Vec<_>>();
        let frames = execute_eval(
            "export function activate() {}",
            json!({"reason": "command"}),
            &extras,
        );
        for (index, (_, expected)) in expressions.iter().enumerate() {
            let id = index as u64 + 1;
            assert!(
                frames.iter().any(|frame| matches!(
                    frame,
                    WorkerFrame::Return { id: returned, outcome: Ok(value) }
                        if *returned == id && value == &json!({"value": expected, "hideDeep": []})
                )),
                "expression {index}: {frames:?}"
            );
        }
    }

    #[test]
    fn eval_maps_compile_runtime_and_request_failures() {
        let requests = [
            (
                json!({"op": "eval", "expression": "1 +"}),
                "invalid_expression",
            ),
            (
                json!({"op": "eval", "expression": "missing.value"}),
                "eval_error",
            ),
            (
                json!({"op": "eval", "expression": "(() => { throw new Error('boom') })()"}),
                "eval_error",
            ),
            (
                json!({"op": "eval", "expression": "await Promise.reject(new Error('late'))"}),
                "eval_error",
            ),
            (json!("not-an-object"), "invalid_request"),
            (json!({"op": "other", "expression": "1"}), "invalid_request"),
            (json!({"op": "eval"}), "invalid_request"),
            (json!({"op": "eval", "expression": 1}), "invalid_request"),
            (
                json!({"op": "eval", "expression": "1", "extra": true}),
                "invalid_request",
            ),
            (
                json!({"op": "eval", "expression": "1", "timeoutMs": 0}),
                "invalid_request",
            ),
            (
                json!({"op": "eval", "expression": "1", "maxDepth": 1}),
                "invalid_request",
            ),
            (
                json!({"op": "eval", "expression": "1", "maxLength": FRAME_LIMIT + 1}),
                "invalid_request",
            ),
        ];
        let extras = requests
            .iter()
            .enumerate()
            .map(|(index, (args, _))| eval_frame(index as u64 + 1, args.clone()))
            .collect::<Vec<_>>();
        let frames = execute_eval(
            "export function activate() {}",
            json!({"reason": "command"}),
            &extras,
        );
        for (index, (_, code)) in requests.iter().enumerate() {
            let id = index as u64 + 1;
            assert!(
                frames.iter().any(|frame| matches!(
                    frame,
                    WorkerFrame::Return { id: returned, outcome: Err(failure) }
                        if *returned == id && failure.code == *code
                )),
                "request {index} expected {code}: {frames:?}"
            );
        }
    }

    #[test]
    fn eval_host_calls_are_programmatic() {
        let worker = ObservedWorker::start_eval("export function activate() {}");
        worker.invoke_raw(
            1,
            "$eval",
            json!({"op": "eval", "expression": "await sdk.host.getInfo()"}),
            0,
        );
        let call = next_worker_frame(&worker.output);
        let call_id = match &call {
            WorkerFrame::Call {
                id,
                method,
                programmatic,
                ..
            } if method == "host.getInfo" => {
                assert!(*programmatic, "{call:?}");
                *id
            }
            other => panic!("unexpected frame: {other:?}"),
        };
        send_host_frame(
            &worker.input,
            &HostFrame::Complete {
                id: call_id,
                outcome: Ok(json!({"hostApiVersion": 2})),
                invocation: None,
            },
        );
        let returned = next_worker_frame(&worker.output);
        assert!(
            matches!(&returned, WorkerFrame::Return { id: 1, outcome: Ok(value) }
                if value == &json!({"value": {"hostApiVersion": 2}, "hideDeep": []})),
            "{returned:?}"
        );
        worker.finish();
    }

    #[test]
    fn eval_truncates_depth_with_json_pointer_escaping() {
        let frames = execute_eval(
            "export function activate() {}",
            json!({"reason": "command"}),
            &[
                eval_frame(
                    1,
                    json!({"op": "eval", "expression": "({a:{b:1}})", "maxDepth": 2}),
                ),
                eval_frame(
                    2,
                    json!({
                        "op": "eval",
                        "expression": "({a:{b:{c:1}}, 'x/y~z':{inner:{d:2}}, arr:[[1],2], keep:{k:1}})",
                        "maxDepth": 2
                    }),
                ),
                eval_frame(
                    3,
                    json!({
                        "op": "eval",
                        "expression": "({a:{b:{c:{d:{e:{f:1}}}}}})"
                    }),
                ),
            ],
        );
        assert!(
            matches!(&frames[0], WorkerFrame::Ready { outcome: Ok(_), .. }),
            "{frames:?}"
        );
        let expected = [
            (1, json!({"value": {"a": {"b": 1}}, "hideDeep": []})),
            (
                2,
                json!({
                    "value": {
                        "a": {"b": null},
                        "x/y~z": {"inner": null},
                        "arr": [null, 2],
                        "keep": {"k": 1}
                    },
                    "hideDeep": ["/a/b", "/x~1y~0z/inner", "/arr/0"]
                }),
            ),
            (
                3,
                json!({
                    "value": {"a": {"b": {"c": {"d": {"e": null}}}}},
                    "hideDeep": ["/a/b/c/d/e"]
                }),
            ),
        ];
        for (id, value) in expected {
            assert!(
                frames.iter().any(|frame| matches!(
                    frame,
                    WorkerFrame::Return { id: returned, outcome: Ok(result) }
                        if *returned == id && result == &value
                )),
                "id {id}: {frames:?}"
            );
        }
    }

    #[test]
    fn eval_raw_rules_skip_holes_and_unserializable_strings() {
        let expressions = [
            (
                "(() => { const a = []; a.length = 3; a[1] = 'x'; return a })()",
                json!([null, "x", null]),
            ),
            (
                "(() => { const o = Object.create(null); o.own = 2; Object.defineProperty(o, 'hidden', {value: 3, enumerable: false}); o[Symbol('s')] = 4; return o })()",
                json!({"own": 2}),
            ),
            ("({get x() { return 7 }})", json!({"x": 7})),
            (
                "(() => { const o = Object.create(Object.create(null)); return o })()",
                json!("[unserializable]"),
            ),
            (
                "(() => { class Thing { toString() { return 'Thing!' } } return new Thing() })()",
                json!("Thing!"),
            ),
            ("undefined", json!("undefined")),
        ];
        let extras = expressions
            .iter()
            .enumerate()
            .map(|(index, (expression, _))| {
                eval_frame(
                    index as u64 + 1,
                    json!({"op": "eval", "expression": expression}),
                )
            })
            .collect::<Vec<_>>();
        let frames = execute_eval(
            "export function activate() {}",
            json!({"reason": "command"}),
            &extras,
        );
        for (index, (_, expected)) in expressions.iter().enumerate() {
            let id = index as u64 + 1;
            assert!(
                frames.iter().any(|frame| matches!(
                    frame,
                    WorkerFrame::Return { id: returned, outcome: Ok(value) }
                        if *returned == id
                            && value == &json!({"value": expected, "hideDeep": []})
                )),
                "expression {index}: {frames:?}"
            );
        }
    }

    #[test]
    fn eval_enforces_max_length_and_counts_hide_deep_pointers() {
        let exact = serde_json::to_string(&json!({
            "value": "0123456789",
            "hideDeep": []
        }))
        .unwrap()
        .len();
        assert_eq!(exact, 36);
        let truncated = json!({
            "value": {"a": {"b": null}},
            "hideDeep": ["/a/b"]
        });
        let truncated_exact = serde_json::to_string(&truncated).unwrap().len();
        assert_eq!(truncated_exact, 46);
        let frames = execute_eval(
            "export function activate() {}",
            json!({"reason": "command"}),
            &[
                eval_frame(
                    1,
                    json!({"op": "eval", "expression": "'0123456789'", "maxLength": exact}),
                ),
                eval_frame(
                    2,
                    json!({"op": "eval", "expression": "'0123456789'", "maxLength": exact - 1}),
                ),
                eval_frame(
                    3,
                    json!({
                        "op": "eval",
                        "expression": "({a:{b:{c:1}}})",
                        "maxDepth": 2,
                        "maxLength": truncated_exact
                    }),
                ),
                eval_frame(
                    4,
                    json!({
                        "op": "eval",
                        "expression": "({a:{b:{c:1}}})",
                        "maxDepth": 2,
                        "maxLength": truncated_exact - 1
                    }),
                ),
            ],
        );
        assert!(
            frames.iter().any(|frame| matches!(
                frame,
                WorkerFrame::Return { id: 1, outcome: Ok(value) }
                    if value == &json!({"value": "0123456789", "hideDeep": []})
            )),
            "{frames:?}"
        );
        for id in [2, 4] {
            assert!(
                frames.iter().any(|frame| matches!(
                    frame,
                    WorkerFrame::Return { id: returned, outcome: Err(failure) }
                        if *returned == id && failure.code == "eval_result_too_large"
                )),
                "id {id}: {frames:?}"
            );
        }
        assert!(
            frames.iter().any(|frame| matches!(
                frame,
                WorkerFrame::Return { id: 3, outcome: Ok(value) } if value == &truncated
            )),
            "{frames:?}"
        );
        let text = "多端 🐈\n\"\\";
        let escaped = json!({"value": text, "hideDeep": []});
        let escaped_exact = serde_json::to_string(&escaped).unwrap().len();
        let frames = execute_eval(
            "export function activate() {}",
            json!({"reason": "command"}),
            &[
                eval_frame(
                    1,
                    json!({
                        "op": "eval",
                        "expression": "'多端 🐈\\n\\\"\\\\'",
                        "maxLength": escaped_exact
                    }),
                ),
                eval_frame(
                    2,
                    json!({
                        "op": "eval",
                        "expression": "'多端 🐈\\n\\\"\\\\'",
                        "maxLength": escaped_exact - 1
                    }),
                ),
            ],
        );
        assert!(
            frames
                .iter()
                .any(|frame| matches!(frame, WorkerFrame::Return { id: 1, outcome: Ok(value) } if value == &escaped)),
            "{frames:?}"
        );
        assert!(
            frames.iter().any(|frame| matches!(
                frame,
                WorkerFrame::Return { id: 2, outcome: Err(failure) }
                    if failure.code == "eval_result_too_large"
            )),
            "{frames:?}"
        );
    }

    #[test]
    fn eval_frame_size_estimate_matches_return_frame() {
        let id = 7;
        let value = json!({"value": {"text": "多端 🐈\n"}, "hideDeep": ["/a/b"]});
        let template = serde_json::to_string(&WorkerFrame::Return {
            id,
            outcome: Ok(Value::Null),
        })
        .unwrap();
        let body = serde_json::to_string(&value).unwrap();
        let actual = serde_json::to_string(&WorkerFrame::Return {
            id,
            outcome: Ok(value),
        })
        .unwrap();
        assert_eq!(template.len() - 4 + body.len(), actual.len());
    }

    #[test]
    fn eval_timeout_interrupts_expression_and_ends_session() {
        let expressions = [
            "(() => { while (true) {} })()",
            "(async () => { await Promise.resolve(); while (true) {} })()",
        ];
        for expression in expressions {
            let started = std::time::Instant::now();
            let frames = execute_eval(
                "export function activate() {}",
                json!({"reason": "command"}),
                &[
                    eval_frame(
                        1,
                        json!({"op": "eval", "expression": expression, "timeoutMs": 50}),
                    ),
                    eval_frame(2, json!({"op": "eval", "expression": "'after'"})),
                ],
            );
            assert!(started.elapsed() < Duration::from_secs(3));
            assert!(
                matches!(&frames[..], [
                    WorkerFrame::Ready { outcome: Ok(_), .. },
                    WorkerFrame::Return { id: 1, outcome: Err(failure) },
                ] if failure.code == "eval_timeout"),
                "{expression}: {frames:?}"
            );
        }
    }
}
