mod standard;
use super::{
    PluginFailure,
    protocol::{
        self, API_VERSION, CancelReason, FRAME_LIMIT, HostFrame, SOURCE_LIMIT, WorkerFrame,
    },
};
use rquickjs::context::MultiWith;
use rquickjs::{
    Context, Ctx, Error, Function, Module, Promise, Runtime, Value as JsValue,
    function::Func,
    loader::{ImportAttributes, Loader, Resolver},
    module::Declared,
};
use serde_json::Value;
use std::{
    cell::RefCell,
    collections::HashMap,
    io::{self, Read, Write},
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

const BOOT: &str = "bilimusic/runtime.mjs";
const ENTRY: &str = "plugin/entry.mjs";
const PREACT: &str = "bilimusic/preact.mjs";
const PREACT_SOURCE: &str = include_str!(concat!(env!("OUT_DIR"), "/preact.mjs"));
const SDK: &str = "@bilimusic/plugin-sdk/sdk.mjs";
const CONTRACT: &str = "@bilimusic/plugin-sdk/contract.mjs";
const WEBVIEW: &str = "@bilimusic/plugin-sdk/webview.mjs";
const SDK_SOURCE: &str = include_str!("../../../packages/plugin-sdk/sdk.mjs");
const CONTRACT_SOURCE: &str = include_str!("../../../packages/plugin-sdk/contract.mjs");
const WEBVIEW_SOURCE: &str = include_str!("../../../packages/plugin-sdk/webview.mjs");
const HEAP_LIMIT: usize = 48 * 1024 * 1024;
const STACK_LIMIT: usize = 512 * 1024;
const INTERPRETER_BUDGET: Duration = Duration::from_millis(1500);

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
}

impl Outbox {
    fn push(&mut self, frame: String) -> rquickjs::Result<()> {
        if self.bytes.saturating_add(frame.len()) > FRAME_LIMIT || self.frames.len() >= 32 {
            return Err(Error::new_from_js_message(
                "string",
                "frame",
                "message limit exceeded",
            ));
        }
        let length = frame.len();
        let frame = serde_json::from_str(&frame)
            .map_err(|_| Error::new_from_js_message("string", "frame", "invalid message"))?;
        if !matches!(frame, WorkerFrame::Call { .. } | WorkerFrame::Cancel { .. }) {
            return Err(Error::new_from_js_message(
                "string",
                "frame",
                "unexpected message",
            ));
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
}

impl InvocationState {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            reason: Mutex::new(None),
        }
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
}

impl Budget {
    fn install(runtime: &Runtime, cancelled: Arc<AtomicBool>) -> Self {
        let deadline = Arc::new(Mutex::new(None::<Instant>));
        let expired = Arc::new(AtomicBool::new(false));
        let forced = Arc::new(AtomicBool::new(false));
        let current = Arc::new(Mutex::new(None::<Arc<InvocationState>>));
        let clock = deadline.clone();
        let flag = expired.clone();
        let forced_flag = forced.clone();
        let active = current.clone();
        let instance = cancelled.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            let call_cancelled = active
                .lock()
                .ok()
                .and_then(|slot| slot.clone())
                .is_some_and(|state| state.is_cancelled());
            let interrupted = instance.load(Ordering::Acquire)
                || call_cancelled
                || clock
                    .lock()
                    .ok()
                    .and_then(|value| *value)
                    .is_some_and(|limit| Instant::now() >= limit);
            if interrupted {
                flag.store(true, Ordering::Relaxed);
                forced_flag.store(true, Ordering::Relaxed);
            }
            interrupted
        })));
        Self {
            deadline,
            expired,
            forced,
            instance_cancelled: cancelled,
            current,
        }
    }

    fn begin(&self, state: Arc<InvocationState>) {
        *self
            .current
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(state);
        self.expired.store(false, Ordering::Relaxed);
        self.forced.store(false, Ordering::Relaxed);
    }

    fn end(&self) {
        *self
            .current
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = None;
        self.clear();
        self.expired.store(false, Ordering::Relaxed);
        self.forced.store(false, Ordering::Relaxed);
    }

    fn set(&self) {
        self.expired.store(false, Ordering::Relaxed);
        *self.deadline.lock().expect("worker clock") = Some(Instant::now() + INTERPRETER_BUDGET);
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
            return PluginFailure::new("timeout", "插件 JavaScript 执行超时");
        }
        failure_from_exception(ctx.catch())
    }
}

fn failure_from_exception(exception: JsValue<'_>) -> PluginFailure {
    let code = exception
        .as_object()
        .and_then(|object| object.get::<_, String>("code").ok());
    let known = code.filter(|value| {
        matches!(
            value.as_str(),
            "invalid_argument"
                | "unsupported"
                | "not_found"
                | "permission_denied"
                | "user_cancelled"
                | "cancelled"
                | "stale_context"
                | "conflict"
                | "read_only"
                | "auth_required"
                | "verification_required"
                | "offline"
                | "upstream_error"
                | "rate_limited"
                | "busy"
                | "limit_exceeded"
                | "timeout"
                | "internal"
        )
    });
    PluginFailure::new(
        known.unwrap_or_else(|| "internal".into()),
        "插件无法完成操作",
    )
}

struct Bridge<'js> {
    complete: Function<'js>,
    cancel_pending: Function<'js>,
    count: Function<'js>,
    invoke: Function<'js>,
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
            Some(HostFrame::Complete { id, outcome }) => {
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
                    .call::<_, ()>((failure.code, failure.message))
                    .map_err(|_| budget.failure(ctx))?;
            }
            // Stale or duplicate cancellations for other invocations are
            // idempotent; keep waiting for the current capability replies.
            Some(HostFrame::Cancel { .. }) => {}
            _ => return Err(PluginFailure::protocol()),
        }
    }
}

fn session<'js>(
    contexts: (Ctx<'js>, Ctx<'js>),
    source: String,
    activation: Value,
    preparing: bool,
    budget: &Budget,
    input: HostInput,
    mut output: impl Write,
) -> io::Result<()> {
    let (ctx, ui) = contexts;
    let mut pages = standard::Pages::default();
    let outbox = Rc::new(RefCell::new(Outbox::default()));
    budget.set();
    let setup = (|| {
        let pending = outbox.clone();
        ctx.globals().set(
            "__bilimusicRuntimeSend",
            Func::from(move |frame: String| pending.borrow_mut().push(frame)),
        )?;
        ctx.eval::<(), _>(super::PLATFORM_SOURCE)?;
        let (boot, promise) =
            Module::declare(ctx.clone(), BOOT, include_str!("bootstrap.mjs"))?.eval()?;
        promise.finish::<()>()?;
        let (entry, promise) = Module::declare(ctx.clone(), ENTRY, source)?.eval()?;
        promise.finish::<()>()?;
        let activate = entry.get::<_, Function>("activate")?;
        let bridge = Bridge {
            complete: boot.get("complete")?,
            cancel_pending: boot.get("cancelPending")?,
            count: boot.get("count")?,
            invoke: boot.get("invoke")?,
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
        Ok::<_, Error>((bridge, startup))
    })();

    let (bridge, startup) = match setup {
        Ok(setup) => setup,
        Err(_) => {
            return protocol::write(
                &mut output,
                &WorkerFrame::Ready {
                    protocol: API_VERSION,
                    outcome: Err(budget.failure(&ctx)),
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

    let mut last_id = 0;
    while let Some(frame) = input.recv()? {
        let (id, method, args) = match frame {
            HostFrame::Invoke { id, method, args } if id > last_id => (id, method, args),
            // Stale capability completions and duplicate/unknown cancellations
            // are ignored while the worker is idle.
            HostFrame::Complete { .. } | HostFrame::Cancel { .. } => continue,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "unexpected invocation",
                ));
            }
        };
        last_id = id;
        budget.begin(input.invocation(id));
        budget.set();
        let (outcome, forced) = if method == "$standard" {
            let outcome = pages.invoke(&ui, args, budget);
            let outcome = match budget.cancel_failure() {
                Some(failure) => Err(failure),
                None => outcome,
            };
            (outcome, budget.forced())
        } else {
            let result = if method == "deactivate" {
                bridge
                    .shutdown
                    .call::<_, Promise>((bridge.deactivate.clone(), args.to_string()))
            } else {
                bridge
                    .invoke
                    .call::<_, Promise>((&method, args.to_string()))
            };
            let outcome = match result {
                Ok(promise) => finish(
                    FinishSession {
                        ctx: &ctx,
                        bridge: &bridge,
                        outbox: &outbox,
                        budget,
                        input: &input,
                        output: &mut output,
                    },
                    promise,
                    Some(id),
                ),
                Err(_) => Err(budget.failure(&ctx)),
            };
            let outcome = match budget.cancel_failure() {
                Some(failure) => Err(failure),
                None => outcome,
            };
            (outcome, budget.forced())
        };
        budget.end();
        input.finish(id);
        protocol::write(&mut output, &WorkerFrame::Return { id, outcome })?;
        if forced || method == "deactivate" {
            break;
        }
    }

    Ok(())
}

#[cfg(any(desktop, test))]
pub(super) fn run(input: impl Read + Send + 'static, output: impl Write) -> io::Result<()> {
    run_cancellable(input, output, Arc::new(AtomicBool::new(false)))
}

pub(super) fn run_cancellable(
    mut input: impl Read + Send + 'static,
    output: impl Write,
    cancelled: Arc<AtomicBool>,
) -> io::Result<()> {
    let Some(HostFrame::Start {
        protocol: API_VERSION,
        source,
        activation,
        preparing,
    }) = protocol::read(&mut input)?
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
    let to_io = |_| io::Error::other("cannot initialize plug-in runtime");
    let runtime = Runtime::new().map_err(to_io)?;
    runtime.set_memory_limit(HEAP_LIMIT);
    runtime.set_max_stack_size(STACK_LIMIT);
    runtime.set_loader(BuiltinModules, BuiltinModules);
    let budget = Budget::install(&runtime, cancelled);
    let input = HostInput::spawn(input);
    let context = Context::full(&runtime).map_err(to_io)?;
    let ui = Context::full(&runtime).map_err(to_io)?;
    (&context, &ui).with(|contexts| {
        session(
            contexts, source, activation, preparing, &budget, input, output,
        )
    })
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
        let mut requests = Vec::new();
        protocol::write(
            &mut requests,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: source.into(),
                activation,
                preparing,
            },
        )
        .unwrap();
        for frame in extras {
            protocol::write(&mut requests, frame).unwrap();
        }
        let mut responses = Vec::new();
        run(io::Cursor::new(requests), &mut responses).unwrap();
        let mut responses = responses.as_slice();
        std::iter::from_fn(|| protocol::read(&mut responses).unwrap()).collect()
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
            assert_eq!(
                modules.resolve(&ctx, "code/ui.js", "preact", None).unwrap(),
                PREACT
            );
        });
    }

    #[test]
    fn standard_view_round_trip() {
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
        let source = String::from_utf8(bundle.stdout).unwrap();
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
            }
        })
        .collect::<Vec<_>>();
        let frames = execute("export function activate(){}", &calls);
        assert!(
            matches!(&frames[..],[_,WorkerFrame::Return{outcome:Ok(first),..},WorkerFrame::Return{outcome:Ok(_),..},WorkerFrame::Return{outcome:Ok(last),..}] if first["batch"]["changes"].as_array().unwrap().iter().any(|c|c["value"]["props"]["label"]=="hello") && last["result"]=="hello"),
            "{frames:?}"
        );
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
            },
        )
        .unwrap();
        let mut responses = Vec::new();
        let error = run(io::Cursor::new(requests), &mut responses).unwrap_err();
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
            )
        });
        send_host_frame(
            &input_tx,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: source.into(),
                activation: json!({"reason": "command"}),
                preparing: false,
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
                WorkerFrame::Cancel { id } if id == call_id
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
            },
        )
        .unwrap();
        protocol::write(
            &mut requests,
            &HostFrame::Invoke {
                id: 1,
                method: "command".into(),
                args: json!({"id":"spin","args":null,"context":{}}),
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
            },
        )
        .unwrap();
        let mut responses = Vec::new();
        run(io::Cursor::new(requests), &mut responses).unwrap();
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
}
