#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
mod call_context;
pub(crate) mod error_codes;
mod logging_gate;
mod logging_generated;
mod native_codec;
mod page;
mod preparation;
#[cfg(desktop)]
mod process_limits;
pub(crate) mod protocol;
mod schedule;
mod standard_state;
mod timers;
mod worker;
mod worker_transport;

pub use native_codec::{
    native_codec_enabled, set_native_codec_capabilities, set_native_codec_enabled,
};
#[cfg(all(target_os = "android", feature = "plugin-testbed"))]
pub(crate) use page::android::set_testbed_debug_enabled as set_android_testbed_debug_enabled;
#[cfg(target_os = "android")]
pub(crate) use page::android::{init as init_android_pages, supported as android_pages_supported};
#[cfg(target_env = "ohos")]
pub(crate) use page::ohos::init as init_ohos_pages;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub use page::{
    PageAssets, PageBounds, PageCallback, PageHooks, PageMotion, PageRequest, PageStage,
    PageStageCallback, PluginPage,
};
pub use preparation::prepare_candidate;
pub(crate) use preparation::prepare_debug_candidate;
use schedule::{ExecutionQueue, PagePermit, PageQueue, QueuePushError};
pub(crate) use standard_state::DIRTY_EVENT;
use standard_state::{DirtySink, StandardState};
use timers::TimerHub;

#[cfg(test)]
pub(crate) use call_context::MAX_INTERACTIVE_WAIT;
pub(crate) use call_context::{
    CallBudget, CallContext, CallOrigin, CallTerminal, CancelToken, InteractivePause, PageJobKind,
};
use logging_gate::HostLogGate;
use protocol::{API_VERSION, CancelReason, HostFrame, SOURCE_LIMIT, StandardEvent, WorkerFrame};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
};

use worker_transport::{WorkerTransport, WorkerWriter};
const MAX_PARALLEL_CALLS: usize = 16;
const EXECUTIONS_QUEUED: usize = 32;
const OPERATION_TIMEOUT: Duration = Duration::from_secs(60);
const PREPARATION_TIMEOUT: Duration = Duration::from_secs(10);
const PIPE_WRITE_TIMEOUT: Duration = Duration::from_secs(3);
const SHUTDOWN_BUDGET: Duration = Duration::from_millis(500);
pub(super) const PLATFORM_SOURCE: &str =
    include_str!("../../../packages/plugin-platform/platform.js");

#[derive(Clone, Debug, Deserialize, Serialize, thiserror::Error)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[error("{code}: {message}")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginFailure {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    // Native <-> application bridge only. Removed before replying to the worker.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) diagnostic_cause: Option<String>,
}

impl PluginFailure {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retry_at_ms: None,
            field: None,
            diagnostic_cause: None,
        }
    }

    pub(crate) fn with_cause(mut self, cause: impl Into<String>) -> Self {
        let cause = cause.into();
        if error_codes::safe_cause(&cause) {
            self.diagnostic_cause = Some(cause);
        }
        self
    }

    fn for_worker(mut self) -> Self {
        self.diagnostic_cause = None;
        self
    }

    fn disconnected() -> Self {
        Self::new("stale_context", "插件运行实例已结束")
    }

    fn stopped() -> Self {
        Self::new("cancelled", "插件操作已取消")
    }

    fn protocol() -> Self {
        Self::new("internal", "插件进程消息无效")
    }
}

#[derive(Clone, Debug)]
pub struct PluginCall {
    pub method: String,
    pub args: Vec<Value>,
    /// Set from the host's invocation, independently of any worker-sent fields.
    pub invocation: String,
    /// Host invocation key used only to link native timeline events. It is
    /// never serialized to the worker or exposed to plugin code.
    pub operation: String,
    pub context: Value,
    pub programmatic: bool,
    pub cancelled: watch::Receiver<bool>,
    pub deadline: Option<tokio::time::Instant>,
    /// Host-side budget shared with the owning invocation (interactive waits
    /// pause this budget without sending extra worker frames).
    pub(crate) budget: Option<Arc<CallBudget>>,
}

pub(crate) type DebugSink = Arc<dyn Fn(Value) + Send + Sync>;
pub type HostCallback = Arc<
    dyn Fn(PluginCall) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send>>
        + Send
        + Sync,
>;

pub(crate) type Outcome = Result<Value, PluginFailure>;

pub(crate) type RuntimeObserver =
    Arc<dyn Fn(&str, RuntimePhase, Duration, Option<&PluginFailure>) + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum RuntimePhase {
    Activate,
    Queue,
    Execute,
    Capability,
    Deactivate,
    Exit,
}

struct Execution {
    method: String,
    args: Value,
    completion: oneshot::Sender<Outcome>,
    queued_at: Instant,
    context: CallContext,
    operation_id: Option<String>,
}

/// Closes the runtime queues when the worker task exits for any reason,
/// including a panic that skips the normal shutdown path.
struct QueueCloseGuard {
    queue: Arc<ExecutionQueue>,
    pages: Arc<PageQueue>,
}

impl Drop for QueueCloseGuard {
    fn drop(&mut self) {
        self.queue.close();
        self.pages.close();
    }
}

struct RuntimeInFlightGuard {
    in_flight: Arc<AtomicUsize>,
    last_activity: Arc<Mutex<Instant>>,
}

impl RuntimeInFlightGuard {
    fn enter(in_flight: &Arc<AtomicUsize>, last_activity: &Arc<Mutex<Instant>>) -> Self {
        in_flight.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut ts) = last_activity.lock() {
            *ts = Instant::now();
        }
        Self {
            in_flight: Arc::clone(in_flight),
            last_activity: Arc::clone(last_activity),
        }
    }
}

impl Drop for RuntimeInFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut ts) = self.last_activity.lock() {
            *ts = Instant::now();
        }
        self.in_flight.fetch_sub(1, Ordering::AcqRel);
    }
}

pub struct PluginRuntime {
    queue: Arc<ExecutionQueue>,
    page_queue: Arc<PageQueue>,
    timers: Arc<TimerHub>,
    standard: Arc<StandardState>,
    control: mpsc::UnboundedSender<HostControl>,
    stop: watch::Sender<bool>,
    shutdown: watch::Sender<Option<Deactivation>>,
    observer: Option<RuntimeObserver>,
    in_flight: Arc<AtomicUsize>,
    last_activity: Arc<Mutex<Instant>>,
}

enum HostControl {
    CancelPage(String),
}

#[derive(Clone)]
struct Deactivation {
    context: Value,
    deadline: tokio::time::Instant,
    started_at: Instant,
}

impl PluginRuntime {
    pub async fn start(
        source: String,
        activation: Value,
        host: HostCallback,
    ) -> Result<Self, PluginFailure> {
        Self::launch(source, activation, host, false, None, false, None).await
    }

    #[cfg(desktop)]
    #[doc(hidden)]
    pub async fn start_with_executable(
        executable: &std::path::Path,
        source: String,
        activation: Value,
        host: HostCallback,
    ) -> Result<Self, PluginFailure> {
        Self::launch_with_transport(
            WorkerTransport::spawn_executable(executable)?,
            source,
            activation,
            host,
            false,
            None,
            false,
            None,
        )
        .await
    }

    pub(crate) async fn start_observed(
        source: String,
        activation: Value,
        host: HostCallback,
        observer: RuntimeObserver,
        inspect_hooks: bool,
        debug: Option<DebugSink>,
    ) -> Result<Self, PluginFailure> {
        Self::launch(
            source,
            activation,
            host,
            false,
            Some(observer),
            inspect_hooks,
            debug,
        )
        .await
    }

    async fn probe(
        source: String,
        context: Value,
        host: HostCallback,
        debug: Option<DebugSink>,
    ) -> Result<(), PluginFailure> {
        let runtime = tokio::time::timeout(
            PREPARATION_TIMEOUT,
            Self::launch(source, context, host, true, None, false, debug),
        )
        .await
        .map_err(|_| PluginFailure::new("timeout", "插件更新准备超时"))??;
        runtime.stop();
        Ok(())
    }

    async fn launch(
        source: String,
        activation: Value,
        host: HostCallback,
        preparing: bool,
        observer: Option<RuntimeObserver>,
        inspect_hooks: bool,
        debug: Option<DebugSink>,
    ) -> Result<Self, PluginFailure> {
        Self::launch_with_transport(
            WorkerTransport::spawn()?,
            source,
            activation,
            host,
            preparing,
            observer,
            inspect_hooks,
            debug,
        )
        .await
    }

    #[cfg(all(unix, test))]
    async fn start_embedded(
        source: String,
        activation: Value,
        host: HostCallback,
    ) -> Result<Self, PluginFailure> {
        Self::launch_with_transport(
            WorkerTransport::spawn_embedded()?,
            source,
            activation,
            host,
            false,
            None,
            false,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn launch_with_transport(
        (mut transport, stdin, mut stdout, mut log_stdout): (
            WorkerTransport,
            WorkerWriter,
            worker_transport::WorkerReader,
            worker_transport::WorkerReader,
        ),
        source: String,
        activation: Value,
        host: HostCallback,
        preparing: bool,
        observer: Option<RuntimeObserver>,
        inspect_hooks: bool,
        debug: Option<DebugSink>,
    ) -> Result<Self, PluginFailure> {
        let activated_at = Instant::now();
        if source.is_empty() {
            return Err(PluginFailure::new("limit_exceeded", "插件入口源码为空"));
        }
        if source.len() > SOURCE_LIMIT {
            return Err(PluginFailure::new(
                "limit_exceeded",
                format!(
                    "插件代码大小超出运行限额（{} 字节，上限 {} 字节）",
                    source.len(),
                    SOURCE_LIMIT
                ),
            ));
        }
        let queue = Arc::new(ExecutionQueue::new(EXECUTIONS_QUEUED));
        let page_queue = Arc::new(PageQueue::new());
        let inbound = Arc::clone(&queue);
        let inbound_pages = Arc::clone(&page_queue);
        let dispatch_pages = Arc::clone(&page_queue);
        let timers = Arc::new(TimerHub::new());
        let timer_hub = Arc::clone(&timers);
        let standard = Arc::new(StandardState::new());
        let standard_loop = Arc::clone(&standard);
        let in_flight = Arc::new(AtomicUsize::new(0));
        let last_activity = Arc::new(Mutex::new(activated_at));
        let loop_activity = Arc::clone(&last_activity);
        let (control, mut control_rx) = mpsc::unbounded_channel::<HostControl>();
        let (stop, mut stop_signal) = watch::channel(false);
        let (shutdown, shutdown_signal) = watch::channel(None::<Deactivation>);
        let (ready, ready_signal) = oneshot::channel();
        let (frames, incoming) = mpsc::channel::<WorkerFrame>(MAX_PARALLEL_CALLS);
        let reader = tokio::spawn(async move {
            while let Ok(Some(frame)) = protocol::read_async(&mut stdout).await {
                if frames.send(frame).await.is_err() {
                    break;
                }
            }
        });
        let (log_frames, log_incoming) = mpsc::channel::<Option<WorkerFrame>>(8);
        let log_reader = tokio::spawn(async move {
            loop {
                let next = protocol::read_async(&mut log_stdout).await.ok().flatten();
                let closed = next.is_none();
                if log_frames.send(next).await.is_err() || closed {
                    break;
                }
            }
        });

        let connection_observer = observer.clone();
        tokio::spawn(async move {
            let _queue_close_guard = QueueCloseGuard {
                queue: Arc::clone(&inbound),
                pages: Arc::clone(&inbound_pages),
            };
            #[cfg(test)]
            let r25_panic_worker = activation
                .get("r25PanicOnWorkerInvoke")
                .and_then(Value::as_bool)
                == Some(true);
            let activation_id = uuid::Uuid::new_v4().to_string();
            let logging = debug.is_some();
            let mut connection = Connection {
                stdin,
                incoming,
                log_incoming,
                log_open: true,
                host,
                last_call_id: 0,
                observer: connection_observer,
                log_gate: HostLogGate::new(logging).with_sink(debug),
            };
            let startup_budget = Arc::new(CallBudget::from_deadline(
                tokio::time::Instant::now() + OPERATION_TIMEOUT,
            ));
            let startup_context = CallContext::new(
                activation_id.clone(),
                CallOrigin::ForegroundContent,
                startup_budget,
            );
            let handshake = connection
                .exchange(
                    HostFrame::Start {
                        protocol: API_VERSION,
                        source,
                        activation: activation.clone(),
                        preparing,
                        logging,
                        inspect_hooks,
                    },
                    if preparing { "prepare" } else { "activate" },
                    activation,
                    Completion::Startup(&mut stop_signal),
                    &activation_id,
                    startup_context,
                )
                .await;
            let ready_result = handshake
                .map_err(|error| {
                    if error.code == "stale_context" {
                        PluginFailure::new("internal", "插件运行进程未完成启动")
                    } else {
                        error
                    }
                })
                .and_then(|outcome| outcome.map(|_| ()));
            let started = ready_result.is_ok();
            connection.observe(
                &activation_id,
                RuntimePhase::Activate,
                activated_at,
                ready_result.as_ref().err(),
            );
            if ready.send(ready_result).is_ok() && started && !preparing {
                let Connection {
                    mut stdin,
                    mut incoming,
                    mut log_incoming,
                    mut log_open,
                    mut log_gate,
                    host,
                    mut last_call_id,
                    observer,
                } = connection;
                let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<HostFrame>();
                let (done_tx, mut done_rx) = mpsc::unbounded_channel::<TaskDone>();
                let mut active = std::collections::HashMap::<u64, Route>::new();
                let mut call_owner = std::collections::HashMap::<u64, u64>::new();
                let mut call_page = std::collections::HashMap::<u64, (u64, String)>::new();
                let mut next_id: u64 = 0;
                let mut ordinary_active = false;
                let mut stop_rx = stop_signal.clone();
                let mut shutdown_rx = shutdown_signal.clone();
                let mut deactivation: Option<Deactivation> = None;
                let mut deactivation_deadline: Option<tokio::time::Instant> = None;
                let mut cleanup_started = false;
                let mut deactivate_observed = false;
                let mut fatal: Option<PluginFailure> = None;
                let mut stopped = false;
                let mut transport_gone = false;
                loop {
                    if let Some(deactivation) = deactivation.as_ref()
                        && !cleanup_started
                        && active.is_empty()
                    {
                        cleanup_started = true;
                        let Deactivation {
                            context,
                            deadline,
                            started_at,
                        } = deactivation;
                        let cleanup_started_at = *started_at;
                        let cleanup_now = tokio::time::Instant::now();
                        let cleanup = if *stop_signal.borrow() || *deadline <= cleanup_now {
                            let failure = PluginFailure::new("timeout", "插件停用已达到回收时限");
                            if let Some(observer) = &observer {
                                deactivate_observed = true;
                                observer(
                                    &activation_id,
                                    RuntimePhase::Deactivate,
                                    cleanup_started_at.elapsed(),
                                    Some(&failure),
                                );
                            }
                            fatal = Some(failure);
                            false
                        } else {
                            let id = next_id + 1;
                            next_id = id;
                            let cleanup_budget = Arc::new(CallBudget::new(
                                deadline.saturating_duration_since(cleanup_now),
                            ));
                            let cleanup_context = CallContext::new(
                                activation_id.clone(),
                                CallOrigin::ExtensionCall,
                                cleanup_budget,
                            );
                            let mut route = spawn_invocation(
                                id,
                                "deactivate".into(),
                                context.clone(),
                                cleanup_context,
                                RouteClass::Deactivate,
                                None,
                                None,
                                host.clone(),
                                observer.clone(),
                                outbound_tx.clone(),
                                done_tx.clone(),
                                stop_signal.clone(),
                                None,
                                activation_id.clone(),
                            );
                            route.started_at = cleanup_started_at;
                            active.insert(id, route);
                            true
                        };
                        if !cleanup {
                            break;
                        }
                    }
                    enum CentralEvent {
                        Stop,
                        Shutdown,
                        Deadline,
                        Transport,
                        Outbound(Option<HostFrame>),
                        Done(Option<TaskDone>),
                        Frame(Option<WorkerFrame>),
                        LogFrame(Option<WorkerFrame>),
                        Ordinary(Option<Execution>),
                        Page(Option<(Execution, PagePermit)>),
                        Timer,
                        StandardWake,
                        Control(Option<HostControl>),
                    }
                    let timer_deadline = timer_hub.next_deadline();
                    let standard_wait = standard_loop.next_wake_ms();
                    let event = tokio::select! {
                        biased;
                        _ = stop_rx.wait_for(|value| *value) => CentralEvent::Stop,
                        _ = shutdown_rx.wait_for(Option::is_some), if deactivation.is_none() => CentralEvent::Shutdown,
                        _ = tokio::time::sleep_until(
                            deactivation_deadline.unwrap_or_else(tokio::time::Instant::now)
                        ), if deactivation_deadline.is_some() && deactivation.is_some() => CentralEvent::Deadline,
                        _ = tokio::time::sleep_until(
                            timer_deadline.unwrap_or_else(tokio::time::Instant::now)
                        ), if timer_deadline.is_some() && deactivation.is_none() => CentralEvent::Timer,
                        _ = tokio::time::sleep(std::time::Duration::from_millis(standard_wait.unwrap_or(1_000).max(1))), if standard_wait.is_some() && deactivation.is_none() => CentralEvent::StandardWake,
                        _ = standard_loop.notified() => CentralEvent::StandardWake,
                        control = control_rx.recv() => CentralEvent::Control(control),
                        _ = transport.wait() => CentralEvent::Transport,
                        frame = outbound_rx.recv() => CentralEvent::Outbound(frame),
                        done = done_rx.recv() => CentralEvent::Done(done),
                        frame = incoming.recv() => CentralEvent::Frame(frame),
                        task = inbound.recv(), if !ordinary_active && deactivation.is_none() => CentralEvent::Ordinary(task),
                        item = inbound_pages.recv(), if deactivation.is_none() => CentralEvent::Page(item),
                        // Log traffic must not occupy a page slot or delay capability replies.
                        frame = log_incoming.recv(), if log_open => CentralEvent::LogFrame(frame.flatten()),
                    };
                    match event {
                        CentralEvent::Stop => {
                            stopped = true;
                            break;
                        }
                        CentralEvent::Shutdown => {
                            timer_hub.close_all();
                            deactivation = shutdown_rx.borrow().clone();
                            deactivation_deadline = deactivation.as_ref().map(|item| item.deadline);
                        }
                        CentralEvent::Timer | CentralEvent::StandardWake => {}
                        CentralEvent::Control(None) => {}
                        CentralEvent::Control(Some(HostControl::CancelPage(page))) => {
                            let calls: Vec<(u64, u64)> = call_page
                                .iter()
                                .filter(|(_, (_, call_page))| call_page == &page)
                                .map(|(call_id, (route, _))| (*call_id, *route))
                                .collect();
                            for (call_id, route_id) in calls {
                                call_page.remove(&call_id);
                                if let Some(route) = active.get(&route_id) {
                                    let _ = route.to_task.send(WorkerFrame::Cancel {
                                        id: call_id,
                                        invocation: Some(route_id),
                                    });
                                }
                            }
                        }
                        CentralEvent::Deadline => {
                            let failure = PluginFailure::new("timeout", "插件停用已达到回收时限");
                            if let Some(deactivation) = deactivation.as_ref()
                                && let Some(observer) = &observer
                            {
                                deactivate_observed = true;
                                observer(
                                    &activation_id,
                                    RuntimePhase::Deactivate,
                                    deactivation.started_at.elapsed(),
                                    Some(&failure),
                                );
                            }
                            fatal = Some(failure);
                            break;
                        }
                        CentralEvent::Transport => {
                            transport_gone = true;
                            break;
                        }
                        CentralEvent::Outbound(frame) => {
                            let Some(frame) = frame else {
                                break;
                            };
                            if let HostFrame::Cancel { id, .. } = &frame {
                                timer_hub.cancel_invocation(*id);
                                if let Some(route) = active.get_mut(id) {
                                    route.cancelled = true;
                                }
                            }
                            if let Err(failure) =
                                write_worker_frame(&mut stdin, &frame, &mut stop_rx).await
                            {
                                if failure.code != "cancelled" {
                                    fatal = Some(failure);
                                } else {
                                    stopped = true;
                                }
                                break;
                            }
                        }
                        CentralEvent::Done(done) => {
                            let Some(done) = done else {
                                break;
                            };
                            if let Ok(mut ts) = loop_activity.lock() {
                                *ts = Instant::now();
                            }
                            let mut cleanup_done = false;
                            if let Some(route) = active.remove(&done.id) {
                                call_owner.retain(|_, owner| *owner != done.id);
                                call_page.retain(|_, (owner, _)| *owner != done.id);
                                if route.frame {
                                    if done.failure.is_some() {
                                        standard_loop.fail_frame();
                                    } else if let Some(result) = done.result {
                                        let worked = result
                                            .get("worked")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        let pending = result
                                            .get("pending")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        let touched: Vec<(String, u64)> = result
                                            .get("touched")
                                            .and_then(Value::as_array)
                                            .map(|items| {
                                                items
                                                    .iter()
                                                    .filter_map(|item| {
                                                        Some((
                                                            item.get("page")?.as_str()?.to_owned(),
                                                            item.get("generation")?.as_u64()?,
                                                        ))
                                                    })
                                                    .collect()
                                            })
                                            .unwrap_or_default();
                                        if standard_loop
                                            .finish_frame(worked, &touched, pending)
                                            .is_err()
                                        {
                                            standard_loop.fail_frame();
                                        }
                                    } else {
                                        standard_loop.fail_frame();
                                    }
                                }
                                if route.opening
                                    && done.failure.is_some()
                                    && let Some(page) = &route.page
                                {
                                    timer_hub.close_page(page);
                                    standard_loop.close_by_page(page);
                                }
                                if let Some((page, timer_id)) = route.timer {
                                    timer_hub.finish(&page, timer_id);
                                }
                                match route.class {
                                    RouteClass::Ordinary => ordinary_active = false,
                                    RouteClass::Page | RouteClass::Frame => {}
                                    RouteClass::Deactivate => {
                                        cleanup_done = true;
                                        if let Some(observer) = &observer {
                                            deactivate_observed = true;
                                            observer(
                                                &activation_id,
                                                RuntimePhase::Deactivate,
                                                route.started_at.elapsed(),
                                                done.failure.as_ref(),
                                            );
                                        }
                                    }
                                }
                                if route.class != RouteClass::Deactivate
                                    && let Some(observer) = &observer
                                {
                                    observer(
                                        &route.operation,
                                        RuntimePhase::Execute,
                                        route.started_at.elapsed(),
                                        done.failure.as_ref(),
                                    );
                                }
                            }
                            if done.fatal {
                                fatal = Some(done.failure.unwrap_or_else(PluginFailure::protocol));
                                break;
                            }
                            if cleanup_done {
                                break;
                            }
                        }
                        CentralEvent::LogFrame(None) => log_open = false,
                        CentralEvent::LogFrame(Some(WorkerFrame::LogBatch {
                            entries,
                            dropped,
                        })) => {
                            if let Err(failure) = log_gate.accept(&entries, dropped, Instant::now())
                            {
                                fatal = Some(failure);
                                break;
                            }
                        }
                        CentralEvent::LogFrame(Some(_)) => {
                            fatal = Some(PluginFailure::protocol());
                            break;
                        }
                        CentralEvent::Frame(frame) => match frame {
                            Some(WorkerFrame::Call {
                                id: call_id,
                                method,
                                args,
                                programmatic,
                                invocation,
                                page: call_page_field,
                                page_generation,
                            }) => {
                                if call_id <= last_call_id
                                    || !valid_method(&method)
                                    || args.len() > 32
                                {
                                    fatal = Some(PluginFailure::protocol());
                                    break;
                                }
                                last_call_id = call_id;
                                let target = invocation.or_else(|| {
                                    if active.len() == 1 {
                                        active.keys().next().copied()
                                    } else {
                                        None
                                    }
                                });
                                let Some(target) = target else {
                                    fatal = Some(PluginFailure::protocol());
                                    break;
                                };
                                let valid_page = match &call_page_field {
                                    Some(page) => {
                                        standard_loop.validate_call(page, page_generation)
                                    }
                                    None => page_generation.is_none(),
                                };
                                let route_matches =
                                    active.get(&target).is_some_and(|route| {
                                        match (&route.page, &call_page_field) {
                                            (Some(route_page), Some(call_page)) => {
                                                route_page == call_page
                                            }
                                            _ => true,
                                        }
                                    });
                                if !valid_page || !route_matches {
                                    let _ = outbound_tx.send(HostFrame::Complete {
                                        id: call_id,
                                        outcome: Err(PluginFailure::new(
                                            "stale_context",
                                            "标准页面调用上下文无效",
                                        )),
                                        invocation: Some(target),
                                    });
                                    continue;
                                }
                                if let Some(route) = active.get_mut(&target) {
                                    let timer_method = matches!(
                                        method.as_str(),
                                        "$timerSet" | "$timerClear" | "$timerWait" | "$timerFinish"
                                    );
                                    let timer_page =
                                        call_page_field.clone().or_else(|| route.page.clone());
                                    if timer_method && timer_page.is_some() {
                                        let page = timer_page.unwrap_or_default();
                                        if route
                                            .handle_timer(&timer_hub, &page, target, &method, &args)
                                            .is_err()
                                        {
                                            fatal = Some(PluginFailure::protocol());
                                            break;
                                        }
                                    } else if timer_method {
                                        fatal = Some(PluginFailure::protocol());
                                        break;
                                    } else {
                                        let forwarded = route.to_task.send(WorkerFrame::Call {
                                            id: call_id,
                                            method: method.clone(),
                                            args: args.clone(),
                                            programmatic,
                                            invocation: Some(target),
                                            page: call_page_field.clone(),
                                            page_generation,
                                        });
                                        if forwarded.is_ok() {
                                            call_owner.insert(call_id, target);
                                            if let Some(page) = &call_page_field {
                                                call_page.insert(call_id, (target, page.clone()));
                                            }
                                        } else {
                                            let _ = outbound_tx.send(HostFrame::Complete {
                                                id: call_id,
                                                outcome: Err(PluginFailure::new(
                                                    "stale_context",
                                                    "插件调用已结束",
                                                )),
                                                invocation: Some(target),
                                            });
                                        }
                                    }
                                } else {
                                    let _ = outbound_tx.send(HostFrame::Complete {
                                        id: call_id,
                                        outcome: Err(PluginFailure::new(
                                            "stale_context",
                                            "插件调用已结束",
                                        )),
                                        invocation: Some(target),
                                    });
                                }
                            }
                            Some(WorkerFrame::Cancel {
                                id: call_id,
                                invocation,
                            }) => {
                                let target = invocation
                                    .or_else(|| call_owner.get(&call_id).copied())
                                    .or_else(|| {
                                        if active.len() == 1 {
                                            active.keys().next().copied()
                                        } else {
                                            None
                                        }
                                    });
                                if let Some(route) = target.and_then(|target| active.get(&target)) {
                                    let _ = route.to_task.send(WorkerFrame::Cancel {
                                        id: call_id,
                                        invocation,
                                    });
                                }
                            }
                            Some(WorkerFrame::Return { id, outcome }) => {
                                if let Some(route) = active.get(&id) {
                                    let _ = route.to_task.send(WorkerFrame::Return { id, outcome });
                                }
                            }
                            Some(WorkerFrame::LogBatch { entries, dropped }) => {
                                if let Err(failure) =
                                    log_gate.accept(&entries, dropped, Instant::now())
                                {
                                    fatal = Some(failure);
                                    break;
                                }
                            }
                            Some(WorkerFrame::StandardEvent { event }) => match event {
                                StandardEvent::Dirty { page, generation } => {
                                    standard_loop.report_dirty(&page, generation);
                                }
                                StandardEvent::FramePending { pages } => {
                                    let refs: Vec<(&str, u64)> = pages
                                        .iter()
                                        .map(|item| (item.page.as_str(), item.generation))
                                        .collect();
                                    let _ = standard_loop.report_frame_pending(&refs);
                                }
                            },
                            Some(WorkerFrame::Ready { .. }) => {
                                fatal = Some(PluginFailure::protocol());
                                break;
                            }
                            None => {
                                fatal = Some(PluginFailure::disconnected());
                                break;
                            }
                        },
                        CentralEvent::Ordinary(task) => {
                            let Some(task) = task else {
                                break;
                            };
                            if task.completion.is_closed() {
                                continue;
                            }
                            let now = tokio::time::Instant::now();
                            if task.context.cancel.is_cancelled() {
                                let outcome =
                                    task.context.terminal.cancel(now, &task.context.budget);
                                let _ = task.completion.send(outcome);
                                continue;
                            }
                            if task.context.budget.is_expired(now) {
                                let outcome = task.context.terminal.deadline(&task.context.budget);
                                let _ = task.completion.send(outcome);
                                continue;
                            }
                            #[cfg(test)]
                            if r25_panic_worker
                                && task.method == "command"
                                && task.args.get("id").and_then(Value::as_str)
                                    == Some("__r25_test_worker_panic__")
                            {
                                panic!("injected plugin worker task failure");
                            }
                            next_id += 1;
                            let id = next_id;
                            let operation = task
                                .operation_id
                                .unwrap_or_else(|| task.context.request_id.clone());
                            connection_queue_observe(&observer, &operation, task.queued_at);
                            ordinary_active = true;
                            let route = spawn_invocation(
                                id,
                                task.method,
                                task.args,
                                task.context,
                                RouteClass::Ordinary,
                                None,
                                Some(task.completion),
                                host.clone(),
                                observer.clone(),
                                outbound_tx.clone(),
                                done_tx.clone(),
                                stop_signal.clone(),
                                Some(shutdown_rx.clone()),
                                operation,
                            );
                            active.insert(id, route);
                        }
                        CentralEvent::Page(item) => {
                            let Some((mut task, permit)) = item else {
                                break;
                            };
                            let timer = standard_timer_key(&task.method, &task.args);
                            if task.completion.is_closed() {
                                if let Some((page, timer_id)) = &timer {
                                    timer_hub.finish(page, *timer_id);
                                }
                                drop(permit);
                                timer_hub.dispatch_due(&dispatch_pages);
                                continue;
                            }
                            let page = task.context.page_job.as_ref().map(|meta| meta.page.clone());
                            if timer.is_some() {
                                // A due timer can wait behind ordinary page capacity;
                                // its execution budget starts when it is actually spawned.
                                let page = page.clone().unwrap_or_default();
                                let context = CallContext::new(
                                    task.context.request_id.clone(),
                                    CallOrigin::PageJob,
                                    Arc::new(CallBudget::new(OPERATION_TIMEOUT)),
                                )
                                .with_page_job(page, PageJobKind::Ordinary)
                                .with_cancel(task.context.cancel.clone());
                                task.context = context;
                            }
                            let now = tokio::time::Instant::now();
                            if task.context.cancel.is_cancelled() {
                                let outcome =
                                    task.context.terminal.cancel(now, &task.context.budget);
                                if let Some((page, timer_id)) = &timer {
                                    timer_hub.finish(page, *timer_id);
                                }
                                let _ = task.completion.send(outcome);
                                drop(permit);
                                timer_hub.dispatch_due(&dispatch_pages);
                                continue;
                            }
                            if task.context.budget.is_expired(now) {
                                let outcome = task.context.terminal.deadline(&task.context.budget);
                                if let Some((page, timer_id)) = &timer {
                                    timer_hub.finish(page, *timer_id);
                                }
                                let _ = task.completion.send(outcome);
                                drop(permit);
                                timer_hub.dispatch_due(&dispatch_pages);
                                continue;
                            }
                            if task.method == "$standard" {
                                let Some(meta) = task.context.page_job.clone() else {
                                    let _ = task.completion.send(Err(PluginFailure::new(
                                        "invalid_argument",
                                        "页面任务缺少页面标识",
                                    )));
                                    drop(permit);
                                    timer_hub.dispatch_due(&dispatch_pages);
                                    continue;
                                };
                                let has_generation = task
                                    .args
                                    .get("generation")
                                    .and_then(Value::as_u64)
                                    .is_some();
                                let prepared = if has_generation {
                                    standard_loop.validate_prepared(
                                        &task.args,
                                        &meta.page,
                                        meta.view_id.as_deref(),
                                    )
                                } else {
                                    standard_loop.prepare_job(
                                        &mut task.args,
                                        &meta.page,
                                        meta.view_id.as_deref(),
                                    )
                                };
                                if let Err(failure) = prepared {
                                    if let Some((page, timer_id)) = &timer {
                                        timer_hub.finish(page, *timer_id);
                                    }
                                    let _ = task.completion.send(Err(failure));
                                    drop(permit);
                                    timer_hub.dispatch_due(&dispatch_pages);
                                    continue;
                                }
                            }
                            let mut opening = false;
                            if let (Some(page), Some(kind)) = (
                                page.as_deref(),
                                standard_lifecycle_kind(&task.method, &task.args),
                            ) {
                                match kind {
                                    "open" => opening = timer_hub.activate_page(page),
                                    "state" | "resume" => timer_hub.resume_page(page),
                                    "close" => timer_hub.close_page(page),
                                    "suspend" => timer_hub.suspend_page(page),
                                    _ => {}
                                }
                            }
                            next_id += 1;
                            let id = next_id;
                            let operation = task
                                .operation_id
                                .unwrap_or_else(|| task.context.request_id.clone());
                            connection_queue_observe(&observer, &operation, task.queued_at);
                            let mut route = spawn_invocation(
                                id,
                                task.method,
                                task.args,
                                task.context,
                                RouteClass::Page,
                                Some(permit),
                                Some(task.completion),
                                host.clone(),
                                observer.clone(),
                                outbound_tx.clone(),
                                done_tx.clone(),
                                stop_signal.clone(),
                                Some(shutdown_rx.clone()),
                                operation,
                            );
                            if let Some((page, id)) = &timer {
                                route.timer_receiver = timer_hub.take_receiver(page, *id);
                            }
                            route.opening = opening;
                            route.timer = timer;
                            active.insert(id, route);
                        }
                    }
                    if deactivation.is_none() && !stopped && fatal.is_none() && !transport_gone {
                        timer_hub.dispatch_due(&dispatch_pages);
                        standard_loop.retry_dispatch();
                        if let Some(frame) = standard_loop.try_start_frame() {
                            next_id += 1;
                            let id = next_id;
                            let context = CallContext::new(
                                activation_id.clone(),
                                CallOrigin::ExtensionCall,
                                Arc::new(CallBudget::new(OPERATION_TIMEOUT)),
                            );
                            let mut route = spawn_invocation(
                                id,
                                "$standardFrame".into(),
                                json!({"blockedPages": frame["blockedPages"]}),
                                context,
                                RouteClass::Frame,
                                None,
                                None,
                                host.clone(),
                                observer.clone(),
                                outbound_tx.clone(),
                                done_tx.clone(),
                                stop_signal.clone(),
                                Some(shutdown_rx.clone()),
                                "standard:frame".into(),
                            );
                            route.frame = true;
                            active.insert(id, route);
                        }
                    }
                }
                timer_hub.close_all();
                standard_loop.close_all();
                let active_failure = if stopped || *stop_signal.borrow() {
                    Some(PluginFailure::stopped())
                } else {
                    fatal
                        .clone()
                        .or_else(|| transport_gone.then(PluginFailure::disconnected))
                };
                for (_, route) in active.drain() {
                    if route.frame {
                        standard_loop.fail_frame();
                    }
                    if let (Some(observer), Some(failure)) = (&observer, &active_failure) {
                        if route.class == RouteClass::Deactivate && !deactivate_observed {
                            deactivate_observed = true;
                            observer(
                                &activation_id,
                                RuntimePhase::Deactivate,
                                route.started_at.elapsed(),
                                Some(failure),
                            );
                        } else if route.class != RouteClass::Deactivate {
                            observer(
                                &route.operation,
                                RuntimePhase::Execute,
                                route.started_at.elapsed(),
                                Some(failure),
                            );
                        }
                    }
                    route.handle.abort();
                }
                if !*stop_signal.borrow() && shutdown_signal.borrow().is_none() {
                    let failure = PluginFailure::new("plugin_worker_exit", "插件进程意外结束");
                    if let Some(observer) = &observer {
                        observer(
                            &activation_id,
                            RuntimePhase::Exit,
                            activated_at.elapsed(),
                            Some(&failure),
                        );
                    }
                }
            }
            inbound.close();
            inbound_pages.close();
            reader.abort();
            log_reader.abort();
            transport.stop().await;
        });

        let runtime = Self {
            queue,
            page_queue,
            timers,
            standard,
            control,
            stop,
            shutdown,
            observer,
            in_flight,
            last_activity,
        };
        ready_signal
            .await
            .map_err(|_| PluginFailure::disconnected())??;
        runtime.touch_activity();
        Ok(runtime)
    }

    pub async fn invoke(&self, method: &str, args: Value) -> Outcome {
        self.invoke_with_budget(method, args, None, None).await
    }

    pub async fn invoke_with_budget(
        &self,
        method: &str,
        args: Value,
        deadline: Option<tokio::time::Instant>,
        operation_id: Option<String>,
    ) -> Outcome {
        let now = tokio::time::Instant::now();
        let limit = deadline.map_or(now + OPERATION_TIMEOUT, |limit| {
            limit.min(now + OPERATION_TIMEOUT)
        });
        let budget = Arc::new(CallBudget::from_deadline(limit));
        let request_id = operation_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let context = CallContext::new(request_id, CallOrigin::ExtensionCall, budget);
        self.invoke_with_context(method, args, context, operation_id)
            .await
    }

    /// Test-only entry point for a standard page job; mirrors the page queue
    /// origin used by `extension_standard_view` without a Tauri window.
    #[cfg(desktop)]
    #[doc(hidden)]
    #[allow(clippy::too_many_arguments)]
    pub async fn invoke_page_with_budget(
        &self,
        method: &str,
        args: Value,
        deadline: Option<tokio::time::Instant>,
        operation_id: Option<String>,
        page: &str,
        control: bool,
    ) -> Outcome {
        let now = tokio::time::Instant::now();
        let limit = deadline.map_or(now + OPERATION_TIMEOUT, |limit| {
            limit.min(now + OPERATION_TIMEOUT)
        });
        let budget = Arc::new(CallBudget::from_deadline(limit));
        let request_id = operation_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let kind = if control {
            PageJobKind::Control
        } else {
            PageJobKind::Ordinary
        };
        let context =
            CallContext::new(request_id, CallOrigin::PageJob, budget).with_page_job(page, kind);
        self.invoke_with_context(method, args, context, operation_id)
            .await
    }

    pub(crate) async fn invoke_with_context(
        &self,
        method: &str,
        mut args: Value,
        context: CallContext,
        operation_id: Option<String>,
    ) -> Outcome {
        let _in_flight = RuntimeInFlightGuard::enter(&self.in_flight, &self.last_activity);
        let now = tokio::time::Instant::now();
        context.budget.cap_deadline(now + OPERATION_TIMEOUT);
        if context.budget.is_expired(now) {
            return context.terminal.deadline(&context.budget);
        }
        if context.cancel.is_cancelled() {
            return context.terminal.cancel(now, &context.budget);
        }
        if self.shutdown.borrow().is_some() {
            return Err(PluginFailure::stopped());
        }
        if !matches!(
            method,
            "command" | "view" | "event" | "extension" | "tool" | "$standard"
        ) {
            return Err(PluginFailure::new("invalid_argument", "插件调用类型无效"));
        }
        let (completion, result) = oneshot::channel();
        let queued_at = Instant::now();
        let diagnostic_id = operation_id.clone();
        let page_job = if context.origin == CallOrigin::PageJob {
            match context.page_job.clone() {
                Some(meta) if !meta.page.is_empty() => Some(meta),
                _ => {
                    return Err(PluginFailure::new(
                        "invalid_argument",
                        "页面任务缺少页面标识",
                    ));
                }
            }
        } else {
            None
        };
        if method == "$standard" {
            let Some(meta) = page_job.as_ref() else {
                return Err(PluginFailure::new(
                    "invalid_argument",
                    "标准页面任务缺少页面标识",
                ));
            };
            self.standard
                .prepare_job(&mut args, &meta.page, meta.view_id.as_deref())?;
        }
        let execution = Execution {
            method: method.to_owned(),
            args,
            completion,
            queued_at,
            context,
            operation_id,
        };
        let sent = match page_job {
            Some(meta) => self.page_queue.try_push(execution, meta.page, meta.kind),
            None => self.queue.try_push(execution),
        }
        .map_err(|failure| match failure {
            QueuePushError::Full => PluginFailure::new("busy", "插件执行队列已满"),
            QueuePushError::Closed => PluginFailure::disconnected(),
        });
        if let Err(error) = &sent
            && let Some(observer) = &self.observer
        {
            observer(
                &diagnostic_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                RuntimePhase::Queue,
                queued_at.elapsed(),
                Some(error),
            );
        }
        sent?;
        result.await.map_err(|_| PluginFailure::disconnected())?
    }

    pub fn stop(&self) {
        self.timers.close_all();
        let _ = self.stop.send(true);
    }

    pub(crate) fn page_suspended(&self, page: &str) {
        self.timers.suspend_page(page);
    }

    pub(crate) fn page_closed(&self, page: &str) {
        self.timers.close_page(page);
    }

    pub(crate) fn page_is_closed(&self, page: &str) -> bool {
        self.timers.page_is_closed(page)
    }

    pub(crate) fn configure_standard(&self, plugin: &str, instance: &str, sink: DirtySink) {
        self.standard.set_identity(plugin, instance);
        self.standard.set_sink(sink);
    }

    pub(crate) fn standard_open(&self, view: &str, page: &str) -> Result<u64, PluginFailure> {
        self.touch_activity();
        self.standard.open(view, page)
    }

    pub(crate) fn standard_suspend(&self, view: &str, page: &str) -> Result<u64, PluginFailure> {
        self.touch_activity();
        let generation = self.standard.suspend(Some(view), page)?;
        self.timers.suspend_page(page);
        self.cancel_page_capabilities(page);
        Ok(generation)
    }

    pub(crate) fn standard_resume(&self, view: &str, page: &str) -> Result<u64, PluginFailure> {
        self.touch_activity();
        let generation = self.standard.resume(Some(view), page)?;
        self.timers.resume_page(page);
        Ok(generation)
    }

    pub(crate) fn standard_close(&self, view: &str, page: &str) -> Result<u64, PluginFailure> {
        self.touch_activity();
        let generation = self.standard.close(Some(view), page)?;
        self.timers.close_page(page);
        self.cancel_page_capabilities(page);
        Ok(generation)
    }

    pub(crate) fn standard_require_active(
        &self,
        view: &str,
        page: &str,
    ) -> Result<u64, PluginFailure> {
        let inner_page = self
            .standard
            .current_generation(view, page)
            .ok_or_else(|| PluginFailure::new("stale_context", "标准页面已失效"))?;
        let _ = inner_page;
        self.standard
            .active_generation(view, page)
            .ok_or_else(|| PluginFailure::new("stale_context", "标准页面已失效"))
    }

    pub(crate) fn standard_generation(&self, view: &str, page: &str) -> Option<u64> {
        self.standard.current_generation(view, page)
    }

    pub(crate) fn cancel_page_capabilities(&self, page: &str) {
        let _ = self.control.send(HostControl::CancelPage(page.to_owned()));
    }

    pub(crate) fn begin_deactivation(&self, reason: &'static str) {
        self.timers.close_all();
        let started_at = Instant::now();
        let wall_deadline = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            + SHUTDOWN_BUDGET;
        let deadline = tokio::time::Instant::now() + SHUTDOWN_BUDGET;
        self.shutdown.send_if_modified(|pending| {
            if pending.is_some() {
                return false;
            }
            *pending = Some(Deactivation {
                context: json!({"reason": reason, "deadlineMs": wall_deadline.as_millis() as u64}),
                deadline,
                started_at,
            });
            true
        });
    }

    pub(crate) async fn finish_deactivation(&self) {
        let deadline = self.shutdown.borrow().as_ref().map(|stop| stop.deadline);
        if let Some(deadline) = deadline
            && tokio::time::timeout_at(deadline, self.closed())
                .await
                .is_err()
        {
            self.stop();
            self.closed().await;
        }
    }

    pub fn is_running(&self) -> bool {
        !*self.stop.borrow()
            && self.shutdown.borrow().is_none()
            && !self.queue.is_closed()
            && !self.page_queue.is_closed()
    }

    pub(crate) fn in_flight_rpcs(&self) -> usize {
        self.in_flight.load(Ordering::Acquire)
    }

    pub(crate) fn active_standard_views(&self) -> usize {
        self.standard.active_page_count()
    }

    pub(crate) fn active_timers(&self) -> usize {
        self.timers.active_timer_count()
    }

    pub(crate) fn touch_activity(&self) {
        if let Ok(mut ts) = self.last_activity.lock() {
            *ts = Instant::now();
        }
    }

    pub(crate) fn last_activity(&self) -> Instant {
        self.last_activity
            .lock()
            .map(|ts| *ts)
            .unwrap_or_else(|poison| *poison.into_inner())
    }

    #[cfg(test)]
    pub(crate) fn register_test_timer(&self, page: &str, id: u64, delay_ms: u64) -> Result<(), ()> {
        let _ = self.timers.activate_page(page);
        self.timers.register(page, id, delay_ms, 1)
    }

    #[cfg(test)]
    pub(crate) fn clear_test_timers(&self, page: &str) {
        self.timers.close_page(page);
    }

    #[cfg(test)]
    pub(crate) fn test_fixture_running() -> Self {
        Self {
            queue: Arc::new(ExecutionQueue::new(1)),
            page_queue: Arc::new(PageQueue::new()),
            timers: Arc::new(TimerHub::new()),
            standard: Arc::new(StandardState::new()),
            control: mpsc::unbounded_channel().0,
            stop: watch::channel(false).0,
            shutdown: watch::channel::<Option<Deactivation>>(None).0,
            observer: None,
            in_flight: Arc::new(AtomicUsize::new(0)),
            last_activity: Arc::new(Mutex::new(Instant::now())),
        }
    }

    pub async fn closed(&self) {
        tokio::select! {
            _ = self.queue.closed() => {}
            _ = self.page_queue.closed() => {}
        }
    }

    #[cfg(all(unix, test))]
    pub(crate) fn queued_len(&self) -> usize {
        self.queue.len()
    }
}

impl Drop for PluginRuntime {
    fn drop(&mut self) {
        self.standard.close_all();
        self.stop();
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RouteClass {
    Ordinary,
    Page,
    Frame,
    Deactivate,
}

struct Route {
    to_task: mpsc::UnboundedSender<WorkerFrame>,
    handle: tokio::task::JoinHandle<()>,
    permit: Option<PagePermit>,
    class: RouteClass,
    page: Option<String>,
    timer: Option<(String, u64)>,
    timer_receiver: Option<oneshot::Receiver<Outcome>>,
    opening: bool,
    frame: bool,
    cancelled: bool,
    operation: String,
    started_at: Instant,
}

impl Route {
    fn handle_timer(
        &mut self,
        hub: &TimerHub,
        page: &str,
        owner: u64,
        method: &str,
        args: &[Value],
    ) -> Result<(), ()> {
        let id = args.first().and_then(Value::as_u64).ok_or(())?;
        match (method, args.len()) {
            ("$timerSet", 2) if self.cancelled => Ok(()),
            ("$timerSet", 2) => hub.register(page, id, args[1].as_u64().ok_or(())?, owner),
            ("$timerClear", 1) => {
                hub.clear(page, id);
                Ok(())
            }
            ("$timerWait" | "$timerFinish", 1)
                if self
                    .timer
                    .as_ref()
                    .is_some_and(|(own_page, own)| own_page == page && *own == id) =>
            {
                if method == "$timerWait" {
                    // Leave room for nested timer jobs. The waiting parent still
                    // counts against its timer quota and invocation deadline.
                    self.permit.take();
                } else {
                    hub.finish(page, id);
                }
                Ok(())
            }
            _ => Err(()),
        }
    }
}

struct TaskDone {
    id: u64,
    failure: Option<PluginFailure>,
    fatal: bool,
    result: Option<Value>,
}

fn connection_queue_observe(
    observer: &Option<RuntimeObserver>,
    operation: &str,
    queued_at: Instant,
) {
    if let Some(observer) = observer {
        observer(operation, RuntimePhase::Queue, queued_at.elapsed(), None);
    }
}

async fn write_worker_frame(
    stdin: &mut WorkerWriter,
    frame: &HostFrame,
    stop: &mut watch::Receiver<bool>,
) -> Result<(), PluginFailure> {
    tokio::select! {
        biased;
        _ = stop.wait_for(|value| *value) => Err(PluginFailure::stopped()),
        result = tokio::time::timeout(PIPE_WRITE_TIMEOUT, protocol::write_async(stdin, frame)) => {
            result.map_err(|_| PluginFailure::new("timeout", "插件进程未接收消息"))?
                .map_err(|_| PluginFailure::protocol())
        }
    }
}

fn settle_invocation(caller: &mut Option<oneshot::Sender<Outcome>>, outcome: Outcome) {
    if let Some(sender) = caller.take() {
        let _ = sender.send(outcome);
    }
}

async fn wait_shutdown_signal(signal: &mut Option<watch::Receiver<Option<Deactivation>>>) {
    match signal {
        Some(signal) => {
            let _ = signal.wait_for(Option::is_some).await;
        }
        None => std::future::pending::<()>().await,
    }
}

async fn wait_caller_closed(caller: &mut Option<oneshot::Sender<Outcome>>) {
    match caller {
        Some(sender) => sender.closed().await,
        None => std::future::pending::<()>().await,
    }
}

fn standard_lifecycle_kind<'a>(method: &str, args: &'a Value) -> Option<&'a str> {
    if method != "$standard" {
        return None;
    }
    args.get("message")?.get("kind")?.as_str()
}

fn standard_timer_key(method: &str, args: &Value) -> Option<(String, u64)> {
    if method != "$standard" {
        return None;
    }
    let message = args.get("message")?;
    if message.get("kind")?.as_str()? != "timer" {
        return None;
    }
    let page = args.get("page")?.as_str()?;
    let id = message.get("id")?.as_u64()?;
    if page.is_empty() || id == 0 {
        return None;
    }
    Some((page.to_owned(), id))
}

#[allow(clippy::too_many_arguments)]
fn spawn_invocation(
    id: u64,
    method: String,
    args: Value,
    context: CallContext,
    class: RouteClass,
    permit: Option<PagePermit>,
    caller: Option<oneshot::Sender<Outcome>>,
    host: HostCallback,
    observer: Option<RuntimeObserver>,
    outbound: mpsc::UnboundedSender<HostFrame>,
    done: mpsc::UnboundedSender<TaskDone>,
    stop: watch::Receiver<bool>,
    shutdown: Option<watch::Receiver<Option<Deactivation>>>,
    operation: String,
) -> Route {
    let started_at = Instant::now();
    let invocation = method.clone();
    let data = args.clone();
    let page = context.page_job.as_ref().map(|meta| meta.page.clone());
    let _ = outbound.send(HostFrame::Invoke {
        id,
        method: method.clone(),
        args: args.clone(),
        native_codec: native_codec::host_mode(),
    });
    let (to_task, from_central) = mpsc::unbounded_channel();
    let task_operation = operation.clone();
    let handle = tokio::spawn(async move {
        let result = run_invocation(
            id,
            method,
            data,
            invocation,
            context,
            caller,
            host,
            observer,
            outbound,
            from_central,
            stop,
            shutdown,
            task_operation,
        )
        .await;
        let (failure, fatal, value) = match &result {
            Ok(outcome) => (
                outcome.as_ref().err().cloned(),
                false,
                outcome.as_ref().ok().cloned(),
            ),
            Err(failure) => (Some(failure.clone()), true, None),
        };
        let _ = done.send(TaskDone {
            id,
            failure,
            fatal,
            result: value,
        });
        let _ = result;
    });
    Route {
        to_task,
        handle,
        permit,
        class,
        page,
        timer: None,
        timer_receiver: None,
        opening: false,
        frame: false,
        cancelled: false,
        operation,
        started_at,
    }
}

enum InvocationEvent {
    Stop,
    Shutdown,
    CallerClosed,
    CancelSignal,
    TerminalChanged,
    BudgetChanged,
    Timeout,
    Drain,
    Frame(Option<WorkerFrame>),
    Work(Option<Result<(u64, Outcome), tokio::task::JoinError>>),
}

#[allow(clippy::too_many_arguments)]
async fn run_invocation(
    invocation_id: u64,
    method: String,
    data: Value,
    invocation: String,
    context: CallContext,
    mut caller: Option<oneshot::Sender<Outcome>>,
    host: HostCallback,
    observer: Option<RuntimeObserver>,
    outbound: mpsc::UnboundedSender<HostFrame>,
    mut inbound: mpsc::UnboundedReceiver<WorkerFrame>,
    mut stop: watch::Receiver<bool>,
    mut shutdown: Option<watch::Receiver<Option<Deactivation>>>,
    operation: String,
) -> Result<Outcome, PluginFailure> {
    let _ = method;
    let budget = context.budget.clone();
    let terminal = context.terminal.clone();
    let cancel = context.cancel.clone();
    let mut timeout = Box::pin(tokio::time::sleep_until(budget.next_deadline()));
    let mut drain = Box::pin(tokio::time::sleep_until(
        tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT,
    ));
    let mut budget_changed = budget.subscribe();
    let mut cancel_changed = cancel.subscribe();
    let mut terminal_changed = terminal.subscribe();
    let mut active_caps = std::collections::HashMap::<u64, watch::Sender<bool>>::new();
    let mut work = JoinSet::new();
    let mut abort: Option<CancelReason> = None;
    let result = loop {
        let event = tokio::select! {
            biased;
            _ = stop.wait_for(|value| *value) => InvocationEvent::Stop,
            _ = wait_shutdown_signal(&mut shutdown), if abort.is_none() => InvocationEvent::Shutdown,
            _ = wait_caller_closed(&mut caller), if abort.is_none() => InvocationEvent::CallerClosed,
            _ = cancel_changed.wait_for(|value| *value), if abort.is_none() => InvocationEvent::CancelSignal,
            _ = terminal_changed.changed(), if abort.is_none() => InvocationEvent::TerminalChanged,
            _ = budget_changed.changed(), if abort.is_none() => InvocationEvent::BudgetChanged,
            _ = &mut timeout, if abort.is_none() => InvocationEvent::Timeout,
            _ = &mut drain, if abort.is_some() => InvocationEvent::Drain,
            frame = inbound.recv() => InvocationEvent::Frame(frame),
            result = work.join_next(), if !work.is_empty() => InvocationEvent::Work(result),
        };
        match event {
            InvocationEvent::Stop => break Err(PluginFailure::stopped()),
            InvocationEvent::Shutdown
            | InvocationEvent::CallerClosed
            | InvocationEvent::CancelSignal
            | InvocationEvent::TerminalChanged => {
                if abort.is_some() {
                    continue;
                }
                let outcome = match terminal.result() {
                    Some(outcome) => outcome,
                    None => terminal.cancel(tokio::time::Instant::now(), &budget),
                };
                settle_invocation(&mut caller, outcome);
                let reason = terminal.cancel_reason().unwrap_or(CancelReason::Cancelled);
                abort = Some(reason);
                for cancel in active_caps.values() {
                    let _ = cancel.send(true);
                }
                let sent = outbound
                    .send(HostFrame::Cancel {
                        id: invocation_id,
                        reason,
                    })
                    .map_err(|_| PluginFailure::disconnected());
                if let Err(failure) = sent {
                    break Err(failure);
                }
                drain
                    .as_mut()
                    .reset(tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT);
            }
            InvocationEvent::BudgetChanged => {
                timeout.as_mut().reset(budget.next_deadline());
            }
            InvocationEvent::Timeout => {
                if abort.is_some() {
                    continue;
                }
                let outcome = terminal.deadline(&budget);
                settle_invocation(&mut caller, outcome);
                let reason = terminal.cancel_reason().unwrap_or(CancelReason::Timeout);
                abort = Some(reason);
                for cancel in active_caps.values() {
                    let _ = cancel.send(true);
                }
                let sent = outbound
                    .send(HostFrame::Cancel {
                        id: invocation_id,
                        reason,
                    })
                    .map_err(|_| PluginFailure::disconnected());
                if let Err(failure) = sent {
                    break Err(failure);
                }
                drain
                    .as_mut()
                    .reset(tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT);
            }
            InvocationEvent::Drain => {
                let reason = abort.unwrap_or(CancelReason::Timeout);
                break Err(cancel_failure(reason));
            }
            InvocationEvent::Frame(frame) => match frame {
                Some(WorkerFrame::Call {
                    id: call_id,
                    method,
                    mut args,
                    programmatic,
                    ..
                }) => {
                    if let Some(reason) = abort {
                        let outcome = Err(cancel_failure(reason));
                        if outbound
                            .send(HostFrame::Complete {
                                id: call_id,
                                outcome,
                                invocation: Some(invocation_id),
                            })
                            .is_err()
                        {
                            break Err(PluginFailure::disconnected());
                        }
                        continue;
                    }
                    let _ = &mut args;
                    if active_caps.len() >= MAX_PARALLEL_CALLS {
                        break Err(PluginFailure::new(
                            "limit_exceeded",
                            "插件运行中的调用数量过多",
                        ));
                    }
                    let (cap_cancel, mut cancelled) = watch::channel(false);
                    let host = host.clone();
                    let observer = observer.clone();
                    let cap_operation = operation.clone();
                    let mut trusted_context = data.clone();
                    if programmatic && let Some(context) = trusted_context.as_object_mut() {
                        context.insert("userInitiated".into(), Value::Bool(false));
                        if let Some(nested) =
                            context.get_mut("context").and_then(Value::as_object_mut)
                        {
                            nested.insert("userInitiated".into(), Value::Bool(false));
                        }
                    }
                    let call = PluginCall {
                        method,
                        args,
                        invocation: invocation.clone(),
                        operation: cap_operation.clone(),
                        context: trusted_context,
                        programmatic,
                        cancelled: cancelled.clone(),
                        deadline: Some(budget.next_deadline()),
                        budget: Some(budget.clone()),
                    };
                    active_caps.insert(call_id, cap_cancel);
                    work.spawn(async move {
                        let started_at = Instant::now();
                        let track =
                            !call.method.starts_with('$') && call.invocation != "deactivate";
                        let outcome = tokio::select! {
                            _ = cancelled.changed() => Err(PluginFailure::stopped()),
                            outcome = async {
                                if call.method == "$delay" {
                                    delay(&call.args).await
                                } else {
                                    host(call).await
                                }
                            } => outcome,
                        };
                        if track && let Some(observer) = observer {
                            observer(
                                &cap_operation,
                                RuntimePhase::Capability,
                                started_at.elapsed(),
                                outcome.as_ref().err(),
                            );
                        }
                        (call_id, outcome.map_err(PluginFailure::for_worker))
                    });
                }
                Some(WorkerFrame::Cancel { id: call_id, .. }) => {
                    if let Some(cancel) = active_caps.get(&call_id) {
                        let _ = cancel.send(true);
                    }
                }
                Some(WorkerFrame::Return {
                    id: returned,
                    outcome,
                }) if returned == invocation_id => {
                    if let Some(reason) = abort {
                        break Ok(Err(cancel_failure(reason)));
                    }
                    let final_outcome = terminal.commit(outcome);
                    settle_invocation(&mut caller, final_outcome.clone());
                    break Ok(final_outcome);
                }
                Some(_) => break Err(PluginFailure::protocol()),
                None => break Err(PluginFailure::disconnected()),
            },
            InvocationEvent::Work(result) => {
                let Some(Ok((call_id, mut outcome))) = result else {
                    break Err(PluginFailure::protocol());
                };
                active_caps.remove(&call_id);
                if let Some(reason) = abort {
                    outcome = Err(cancel_failure(reason));
                }
                if outbound
                    .send(HostFrame::Complete {
                        id: call_id,
                        outcome,
                        invocation: Some(invocation_id),
                    })
                    .is_err()
                {
                    break Err(PluginFailure::disconnected());
                }
            }
        }
    };
    for cancel in active_caps.values() {
        let _ = cancel.send(true);
    }
    work.abort_all();
    match &result {
        Ok(outcome) => settle_invocation(&mut caller, outcome.clone()),
        Err(failure) => settle_invocation(&mut caller, Err(failure.clone())),
    }
    result
}

struct Connection {
    stdin: WorkerWriter,
    incoming: mpsc::Receiver<WorkerFrame>,
    log_incoming: mpsc::Receiver<Option<WorkerFrame>>,
    log_open: bool,
    host: HostCallback,
    last_call_id: u64,
    observer: Option<RuntimeObserver>,
    log_gate: HostLogGate,
}

#[allow(dead_code)]
enum Completion<'a> {
    Startup(&'a mut watch::Receiver<bool>),
    Invocation {
        id: u64,
        caller: &'a mut Option<oneshot::Sender<Outcome>>,
        stop: &'a mut watch::Receiver<bool>,
        shutdown: Option<&'a mut watch::Receiver<Option<Deactivation>>>,
    },
}

#[derive(Clone, Copy)]
enum External {
    Stop,
    CallerClosed,
    Shutdown,
}

impl Completion<'_> {
    async fn external(&mut self) -> External {
        match self {
            Self::Startup(stop) => {
                let _ = stop.wait_for(|value| *value).await;
                External::Stop
            }
            Self::Invocation {
                caller,
                stop,
                shutdown,
                ..
            } => tokio::select! {
                biased;
                _ = stop.wait_for(|value| *value) => External::Stop,
                _ = async {
                    match caller.as_mut() {
                        Some(sender) => sender.closed().await,
                        None => std::future::pending::<()>().await,
                    }
                } => External::CallerClosed,
                _ = async {
                    match shutdown.as_mut() {
                        Some(signal) => {
                            let _ = signal.wait_for(Option::is_some).await;
                        }
                        None => std::future::pending::<()>().await,
                    }
                } => External::Shutdown,
            },
        }
    }

    fn settle(&mut self, outcome: Outcome) {
        if let Self::Invocation { caller, .. } = self
            && let Some(sender) = caller.take()
        {
            let _ = sender.send(outcome);
        }
    }
}

enum ExchangeEvent {
    External(External),
    CancelSignal,
    TerminalChanged,
    BudgetChanged,
    Timeout,
    Drain,
    Frame(Option<WorkerFrame>),
    LogFrame(Option<WorkerFrame>),
    Work(Option<Result<(u64, Outcome), tokio::task::JoinError>>),
}

const CANCEL_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

fn cancel_failure(reason: CancelReason) -> PluginFailure {
    let message = match reason {
        CancelReason::Cancelled => "插件操作已取消",
        CancelReason::Timeout => "插件执行已超时",
    };
    PluginFailure::new(reason.code(), message)
}

impl Connection {
    fn observe(
        &self,
        operation: &str,
        phase: RuntimePhase,
        start: Instant,
        failure: Option<&PluginFailure>,
    ) {
        if let Some(observer) = &self.observer {
            observer(operation, phase, start.elapsed(), failure);
        }
    }

    async fn write(
        &mut self,
        frame: &HostFrame,
        stop: &mut watch::Receiver<bool>,
    ) -> Result<(), PluginFailure> {
        tokio::select! {
            biased;
            _ = stop.wait_for(|value| *value) => Err(PluginFailure::stopped()),
            result = tokio::time::timeout(PIPE_WRITE_TIMEOUT, protocol::write_async(&mut self.stdin, frame)) => {
                result.map_err(|_| PluginFailure::new("timeout", "插件进程未接收消息"))?
                    .map_err(|_| PluginFailure::protocol())
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn exchange(
        &mut self,
        frame: HostFrame,
        invocation: &str,
        data: Value,
        mut completion: Completion<'_>,
        operation: &str,
        context: CallContext,
    ) -> Result<Outcome, PluginFailure> {
        let is_invocation = matches!(completion, Completion::Invocation { .. });
        let invocation_id = match &completion {
            Completion::Invocation { id, .. } => Some(*id),
            Completion::Startup(_) => None,
        };
        let mut stop = match &completion {
            Completion::Startup(stop) => (*stop).clone(),
            Completion::Invocation { stop, .. } => (*stop).clone(),
        };
        let budget = context.budget.clone();
        let terminal = context.terminal.clone();
        let cancel = context.cancel.clone();
        self.write(&frame, &mut stop).await?;

        let mut timeout = Box::pin(tokio::time::sleep_until(budget.next_deadline()));
        let mut drain = Box::pin(tokio::time::sleep_until(
            tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT,
        ));
        let mut budget_changed = budget.subscribe();
        let mut cancel_changed = cancel.subscribe();
        let mut terminal_changed = terminal.subscribe();
        let mut active = std::collections::HashMap::<u64, watch::Sender<bool>>::new();
        let mut work = JoinSet::new();
        let mut abort: Option<CancelReason> = None;

        let result = loop {
            let event = tokio::select! {
                biased;
                event = completion.external() => ExchangeEvent::External(event),
                _ = cancel_changed.wait_for(|value| *value), if is_invocation && abort.is_none() => ExchangeEvent::CancelSignal,
                _ = terminal_changed.changed(), if is_invocation && abort.is_none() => ExchangeEvent::TerminalChanged,
                _ = budget_changed.changed(), if abort.is_none() => ExchangeEvent::BudgetChanged,
                _ = &mut timeout, if abort.is_none() => ExchangeEvent::Timeout,
                _ = &mut drain, if abort.is_some() => ExchangeEvent::Drain,
                frame = self.incoming.recv() => ExchangeEvent::Frame(frame),
                log_frame = self.log_incoming.recv(), if self.log_open => {
                    ExchangeEvent::LogFrame(log_frame.flatten())
                }
                result = work.join_next(), if !work.is_empty() => ExchangeEvent::Work(result),
            };
            match event {
                ExchangeEvent::External(External::Stop) => {
                    break Err(PluginFailure::stopped());
                }
                ExchangeEvent::External(External::CallerClosed | External::Shutdown)
                | ExchangeEvent::CancelSignal
                | ExchangeEvent::TerminalChanged => {
                    if abort.is_some() {
                        continue;
                    }
                    if !is_invocation {
                        break Err(PluginFailure::stopped());
                    }
                    let outcome = match terminal.result() {
                        Some(outcome) => outcome,
                        None => terminal.cancel(tokio::time::Instant::now(), &budget),
                    };
                    completion.settle(outcome);
                    let reason = terminal.cancel_reason().unwrap_or(CancelReason::Cancelled);
                    abort = Some(reason);
                    for cancel in active.values() {
                        let _ = cancel.send(true);
                    }
                    if let Some(id) = invocation_id
                        && let Err(error) = self
                            .write(&HostFrame::Cancel { id, reason }, &mut stop)
                            .await
                    {
                        break Err(error);
                    }
                    drain
                        .as_mut()
                        .reset(tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT);
                }
                ExchangeEvent::BudgetChanged => {
                    timeout.as_mut().reset(budget.next_deadline());
                }
                ExchangeEvent::Timeout => {
                    if !is_invocation {
                        break Err(PluginFailure::new("timeout", "插件执行已超时"));
                    }
                    let outcome = terminal.deadline(&budget);
                    completion.settle(outcome);
                    let reason = terminal.cancel_reason().unwrap_or(CancelReason::Timeout);
                    abort = Some(reason);
                    for cancel in active.values() {
                        let _ = cancel.send(true);
                    }
                    if let Some(id) = invocation_id
                        && let Err(error) = self
                            .write(&HostFrame::Cancel { id, reason }, &mut stop)
                            .await
                    {
                        break Err(error);
                    }
                    drain
                        .as_mut()
                        .reset(tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT);
                }
                ExchangeEvent::Drain => {
                    let reason = abort.unwrap_or(CancelReason::Timeout);
                    break Err(cancel_failure(reason));
                }
                ExchangeEvent::Frame(frame) => match frame {
                    Some(WorkerFrame::Call {
                        id,
                        method,
                        args,
                        programmatic,
                        ..
                    }) => {
                        if id <= self.last_call_id || !valid_method(&method) || args.len() > 32 {
                            break Err(PluginFailure::protocol());
                        }
                        self.last_call_id = id;
                        if let Some(reason) = abort {
                            let outcome = Err(cancel_failure(reason));
                            if let Err(error) = self
                                .write(
                                    &HostFrame::Complete {
                                        id,
                                        outcome,
                                        invocation: None,
                                    },
                                    &mut stop,
                                )
                                .await
                            {
                                break Err(error);
                            }
                            continue;
                        }
                        if active.len() >= MAX_PARALLEL_CALLS {
                            break Err(PluginFailure::new(
                                "limit_exceeded",
                                "插件运行中的调用数量过多",
                            ));
                        }
                        let (cancel, mut cancelled) = watch::channel(false);
                        let host = self.host.clone();
                        let observer = self.observer.clone();
                        let operation = operation.to_owned();
                        let mut trusted_context = data.clone();
                        if programmatic && let Some(context) = trusted_context.as_object_mut() {
                            context.insert("userInitiated".into(), Value::Bool(false));
                            if let Some(nested) =
                                context.get_mut("context").and_then(Value::as_object_mut)
                            {
                                nested.insert("userInitiated".into(), Value::Bool(false));
                            }
                        }
                        let call = PluginCall {
                            method,
                            args,
                            invocation: invocation.to_owned(),
                            operation: operation.clone(),
                            context: trusted_context,
                            programmatic,
                            cancelled: cancelled.clone(),
                            deadline: Some(budget.next_deadline()),
                            budget: Some(budget.clone()),
                        };
                        active.insert(id, cancel);
                        work.spawn(async move {
                            let started_at = Instant::now();
                            let track =
                                !call.method.starts_with('$') && call.invocation != "deactivate";
                            let outcome = tokio::select! {
                                _ = cancelled.changed() => Err(PluginFailure::stopped()),
                                outcome = async {
                                    if call.method == "$delay" {
                                        delay(&call.args).await
                                    } else {
                                        host(call).await
                                    }
                                } => outcome,
                            };
                            if track && let Some(observer) = observer {
                                observer(
                                    &operation,
                                    RuntimePhase::Capability,
                                    started_at.elapsed(),
                                    outcome.as_ref().err(),
                                );
                            }
                            (id, outcome.map_err(PluginFailure::for_worker))
                        });
                    }
                    Some(WorkerFrame::Cancel { id, .. }) => {
                        if let Some(cancel) = active.get(&id) {
                            let _ = cancel.send(true);
                        }
                    }
                    Some(WorkerFrame::LogBatch { entries, dropped }) => {
                        let _ = self.log_gate.accept(&entries, dropped, Instant::now())?;
                    }
                    Some(WorkerFrame::Ready {
                        protocol: API_VERSION,
                        outcome,
                    }) if !is_invocation => break Ok(outcome),
                    Some(WorkerFrame::Return { id, outcome }) if invocation_id == Some(id) => {
                        if let Some(reason) = abort {
                            // A late worker result is discarded once the host has
                            // settled the caller.
                            break Ok(Err(cancel_failure(reason)));
                        }
                        let final_outcome = terminal.commit(outcome);
                        completion.settle(final_outcome.clone());
                        break Ok(final_outcome);
                    }
                    Some(_) => break Err(PluginFailure::protocol()),
                    None => break Err(PluginFailure::disconnected()),
                },
                ExchangeEvent::LogFrame(frame) => match frame {
                    Some(WorkerFrame::LogBatch { entries, dropped }) => {
                        let _ = self.log_gate.accept(&entries, dropped, Instant::now())?;
                    }
                    Some(_) => break Err(PluginFailure::protocol()),
                    None => self.log_open = false,
                },
                ExchangeEvent::Work(result) => {
                    let Some(Ok((id, mut outcome))) = result else {
                        break Err(PluginFailure::protocol());
                    };
                    active.remove(&id);
                    if let Some(reason) = abort {
                        outcome = Err(cancel_failure(reason));
                    }
                    if let Err(error) = self
                        .write(
                            &HostFrame::Complete {
                                id,
                                outcome,
                                invocation: None,
                            },
                            &mut stop,
                        )
                        .await
                    {
                        break Err(error);
                    }
                }
            }
        };
        for cancel in active.values() {
            let _ = cancel.send(true);
        }
        work.abort_all();
        match &result {
            Ok(outcome) => completion.settle(outcome.clone()),
            Err(failure) => completion.settle(Err(failure.clone())),
        }
        result
    }
}

async fn delay(args: &[Value]) -> Outcome {
    let millis = match args {
        [value] => value.as_u64().filter(|millis| *millis <= 15_000),
        _ => None,
    }
    .ok_or_else(|| PluginFailure::new("invalid_argument", "插件定时器时长无效"))?;
    tokio::time::sleep(Duration::from_millis(millis)).await;
    Ok(Value::Null)
}

fn valid_method(method: &str) -> bool {
    (1..=120).contains(&method.len())
        && method
            .bytes()
            .all(|character| character.is_ascii_alphanumeric() || b"_.$".contains(&character))
}

/// Runs before creating a Tauri builder, loading app storage or opening windows.
#[cfg(desktop)]
pub fn run_worker_if_requested() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new(worker_transport::WORKER_ARG))
        && args.next().is_none()
    {
        Some(
            if process_limits::apply()
                .and_then(|()| {
                    worker::run(
                        std::io::stdin(),
                        std::io::stdout().lock(),
                        std::io::stderr(),
                    )
                })
                .is_ok()
            {
                0
            } else {
                1
            },
        )
    } else {
        None
    }
}

#[cfg(all(unix, test))]
pub(crate) async fn start_embedded_for_test(
    source: String,
    activation: Value,
    host: HostCallback,
) -> Result<PluginRuntime, PluginFailure> {
    PluginRuntime::start_embedded(source, activation, host).await
}

#[cfg(all(unix, test))]
mod tests {
    use super::*;
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    };
    use tokio::sync::Notify;

    const SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('first', async () => {
                await sdk.host.getInfo();
                return 'first-done';
            });
            sdk.commands.bind('second', async () => {
                await sdk.workspace.getAppearance();
                return 'second-done';
            });
            sdk.commands.bind('probe', async () => {
                await sdk.host.getInfo();
                return 'probe-done';
            });
        }
    "#;

    fn command(id: &str) -> Value {
        json!({"id": id, "args": null, "context": {}})
    }

    #[tokio::test]
    async fn queued_invocation_skipped_when_caller_cancels_before_dequeue() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let release = Arc::new(Notify::new());
        let second_ran = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let release = release.clone();
            let second_ran = second_ran.clone();
            Arc::new(move |call: PluginCall| {
                let started = started_tx.clone();
                let release = release.clone();
                let second_ran = second_ran.clone();
                Box::pin(async move {
                    match call.method.as_str() {
                        "host.getInfo" => {
                            let _ = started.send(());
                            release.notified().await;
                            Ok(json!({"platform": "test"}))
                        }
                        "workspace.getAppearance" => {
                            second_ran.store(true, Ordering::SeqCst);
                            Ok(json!({}))
                        }
                        _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                    }
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let mut first = Box::pin(runtime.invoke("command", command("first")));
        tokio::select! {
            result = &mut first => panic!("first finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        let mut second = Box::pin(runtime.invoke("command", command("second")));
        tokio::select! {
            result = &mut second => panic!("second finished early: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        drop(second);
        release.notify_one();
        let first_result = tokio::time::timeout(Duration::from_secs(2), &mut first)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_result, json!("first-done"));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!second_ran.load(Ordering::SeqCst));
        runtime.stop();
    }

    #[tokio::test]
    async fn active_invocation_cancels_downstream_host_call_when_dropped() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let cancelled_slot = Arc::new(Mutex::new(None::<watch::Receiver<bool>>));
        let host: HostCallback = {
            let cancelled_slot = cancelled_slot.clone();
            Arc::new(move |call: PluginCall| {
                let started = started_tx.clone();
                let cancelled_slot = cancelled_slot.clone();
                Box::pin(async move {
                    *cancelled_slot.lock().unwrap() = Some(call.cancelled.clone());
                    let _ = started.send(());
                    std::future::pending::<Result<Value, PluginFailure>>().await
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let mut probe = Box::pin(runtime.invoke("command", command("probe")));
        tokio::select! {
            result = &mut probe => panic!("probe finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        drop(probe);
        let mut cancelled = cancelled_slot.lock().unwrap().take().unwrap();
        tokio::time::timeout(Duration::from_secs(1), cancelled.wait_for(|value| *value))
            .await
            .unwrap()
            .unwrap();
        assert!(*cancelled.borrow());
        runtime.stop();
    }

    #[tokio::test]
    async fn invoke_with_budget_enforces_shared_deadline_across_queue_and_execution() {
        // (a) A pre-expired deadline is rejected before queueing.
        let ran = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let ran = ran.clone();
            Arc::new(move |_call: PluginCall| {
                let ran = ran.clone();
                Box::pin(async move {
                    ran.store(true, Ordering::SeqCst);
                    Ok(json!({"platform": "test"}))
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let error = runtime
            .invoke_with_budget(
                "command",
                command("probe"),
                Some(tokio::time::Instant::now()),
                Some("expired-operation".into()),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert!(!ran.load(Ordering::SeqCst));
        runtime.stop();

        // (b) A tight budget times out an invocation blocked in a host call and
        // propagates the effective deadline into PluginCall.
        let captured_deadline = Arc::new(Mutex::new(None::<tokio::time::Instant>));
        let host: HostCallback = {
            let captured_deadline = captured_deadline.clone();
            Arc::new(move |call: PluginCall| {
                let captured_deadline = captured_deadline.clone();
                Box::pin(async move {
                    *captured_deadline.lock().unwrap() = call.deadline;
                    std::future::pending::<Result<Value, PluginFailure>>().await
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(200);
        let error = tokio::time::timeout(
            Duration::from_secs(2),
            runtime.invoke_with_budget(
                "command",
                command("probe"),
                Some(deadline),
                Some("budget-operation".into()),
            ),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert_eq!(*captured_deadline.lock().unwrap(), Some(deadline));
        runtime.stop();

        // (c) A queued invocation whose deadline expires behind an earlier
        // invocation returns timeout without running inside the worker.
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let release = Arc::new(Notify::new());
        let second_ran = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let release = release.clone();
            let second_ran = second_ran.clone();
            Arc::new(move |call: PluginCall| {
                let started = started_tx.clone();
                let release = release.clone();
                let second_ran = second_ran.clone();
                Box::pin(async move {
                    match call.method.as_str() {
                        "host.getInfo" => {
                            let _ = started.send(());
                            release.notified().await;
                            Ok(json!({"platform": "test"}))
                        }
                        "workspace.getAppearance" => {
                            second_ran.store(true, Ordering::SeqCst);
                            Ok(json!({}))
                        }
                        _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                    }
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let mut first = Box::pin(runtime.invoke("command", command("first")));
        tokio::select! {
            result = &mut first => panic!("first finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(60);
        let mut second = Box::pin(runtime.invoke_with_budget(
            "command",
            command("second"),
            Some(deadline),
            Some("queued-operation".into()),
        ));
        tokio::select! {
            result = &mut second => panic!("second finished early: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(120)) => {}
        }
        release.notify_one();
        let first_result = tokio::time::timeout(Duration::from_secs(2), &mut first)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_result, json!("first-done"));
        let error = tokio::time::timeout(Duration::from_secs(2), &mut second)
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert!(!second_ran.load(Ordering::SeqCst));
        runtime.stop();
    }

    #[tokio::test]
    async fn embedded_single_invocation_timeout_cancels_downstream_and_keeps_runtime_alive() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let cancelled = Arc::new(AtomicBool::new(false));
        let completed = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let cancelled = cancelled.clone();
            let completed = completed.clone();
            Arc::new(move |mut call: PluginCall| {
                let started = started_tx.clone();
                let cancelled = cancelled.clone();
                let completed = completed.clone();
                Box::pin(async move {
                    match call.method.as_str() {
                        "host.getInfo" => {
                            struct CancelDrop {
                                signal: watch::Receiver<bool>,
                                flag: Arc<AtomicBool>,
                            }
                            impl Drop for CancelDrop {
                                fn drop(&mut self) {
                                    if *self.signal.borrow() {
                                        self.flag.store(true, Ordering::SeqCst);
                                    }
                                }
                            }
                            let _guard = CancelDrop {
                                signal: call.cancelled.clone(),
                                flag: cancelled,
                            };
                            let _ = started.send(());
                            tokio::select! {
                                _ = call.cancelled.changed() => Err(PluginFailure::stopped()),
                                _ = tokio::time::sleep(Duration::from_millis(600)) => {
                                    completed.store(true, Ordering::SeqCst);
                                    Ok(json!({"platform": "test"}))
                                }
                            }
                        }
                        "workspace.getAppearance" => Ok(json!({"theme": "light"})),
                        _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                    }
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(160);
        let mut first = Box::pin(runtime.invoke_with_budget(
            "command",
            command("first"),
            Some(deadline),
            Some("embedded-timeout-a".into()),
        ));
        tokio::select! {
            result = &mut first => panic!("first finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        let second = runtime.invoke("command", command("second"));
        let (first_res, second_res) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(first, second)
        })
        .await
        .unwrap();
        assert_eq!(first_res.unwrap_err().code, "timeout");
        assert!(cancelled.load(Ordering::SeqCst));
        assert!(!completed.load(Ordering::SeqCst));
        assert_eq!(second_res.unwrap(), json!("second-done"));
        assert!(runtime.is_running());
        let third_res = tokio::time::timeout(
            Duration::from_secs(2),
            runtime.invoke("command", command("second")),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(third_res, json!("second-done"));
        runtime.stop();
    }

    const SCHEDULER_SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('slow', async () => {
                await sdk.host.getInfo();
                return 'slow-done';
            });
            sdk.commands.bind('interactive', async () => {
                await sdk.host.getInfo();
                return 'interactive-done';
            });
            sdk.commands.bind('schedule', async () => {
                await sdk.tasks.schedule({
                    id: 'task-1',
                    command: 'background',
                    atMs: 1000
                });
                return 'scheduled';
            });
            sdk.commands.bind('cancel', async () => {
                await sdk.tasks.cancel('task-1');
                return 'cancelled';
            });
            sdk.commands.bind('background', async () => {
                await sdk.host.getInfo();
                return 'background-done';
            });
        }
    "#;

    fn test_context(id: &str) -> CallContext {
        CallContext::new(
            id.to_owned(),
            CallOrigin::ExtensionCall,
            Arc::new(CallBudget::new(Duration::from_secs(10))),
        )
    }

    fn test_command_payload(id: &str, trigger: &str, user_initiated: bool) -> Value {
        json!({
            "id": id,
            "args": null,
            "context": {"trigger": trigger, "userInitiated": user_initiated}
        })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_schedule_then_cancel_commands_keep_fifo_state_order() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let release = Arc::new(Notify::new());
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let tasks = Arc::new(Mutex::new(Vec::<Value>::new()));
        let host: HostCallback = {
            let release = release.clone();
            let calls = calls.clone();
            let tasks = tasks.clone();
            Arc::new(move |call: PluginCall| {
                let started = started_tx.clone();
                let release = release.clone();
                let calls = calls.clone();
                let tasks = tasks.clone();
                Box::pin(async move {
                    calls.lock().unwrap().push(call.method.clone());
                    match call.method.as_str() {
                        "host.getInfo" => {
                            let _ = started.send(());
                            release.notified().await;
                            Ok(json!({"platform": "test"}))
                        }
                        "tasks.schedule" => {
                            let task = call.args.first().cloned().unwrap_or(Value::Null);
                            let id = task["id"].as_str().unwrap_or_default().to_owned();
                            tasks.lock().unwrap().push(task);
                            Ok(json!(id))
                        }
                        "tasks.cancel" => {
                            let id = call
                                .args
                                .first()
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            tasks
                                .lock()
                                .unwrap()
                                .retain(|task| task["id"].as_str() != Some(id));
                            Ok(Value::Null)
                        }
                        _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                    }
                })
            })
        };
        let runtime = Arc::new(
            start_embedded_for_test(SCHEDULER_SOURCE.into(), json!({"reason": "command"}), host)
                .await
                .unwrap(),
        );
        let slow_runtime = runtime.clone();
        let slow = tokio::spawn(async move {
            slow_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("slow", "menu", true),
                    test_context("slow"),
                    Some("slow-op".into()),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), started_rx.recv())
            .await
            .unwrap()
            .expect("slow invocation started");
        // A scheduled command that writes task state queues first; an interactive command
        // that cancels its task queues second. Strict FIFO must keep
        // schedule -> cancel so the final task state is cancelled/empty. The
        // former priority queue let the interactive cancel overtake schedule.
        let schedule_runtime = runtime.clone();
        let schedule = tokio::spawn(async move {
            schedule_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("schedule", "schedule", false),
                    test_context("schedule"),
                    Some("schedule-op".into()),
                )
                .await
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while runtime.queued_len() < 1 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "schedule command was not queued"
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let cancel_runtime = runtime.clone();
        let cancel = tokio::spawn(async move {
            cancel_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("cancel", "menu", true),
                    test_context("cancel"),
                    Some("cancel-op".into()),
                )
                .await
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while runtime.queued_len() < 2 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "cancel command was not queued"
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        // Neither queued command may re-enter the serial QuickJS instance while
        // the first invocation is still active.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(*calls.lock().unwrap(), ["host.getInfo"]);
        release.notify_one();
        assert_eq!(slow.await.unwrap().unwrap(), json!("slow-done"));
        assert_eq!(schedule.await.unwrap().unwrap(), json!("scheduled"));
        assert_eq!(cancel.await.unwrap().unwrap(), json!("cancelled"));
        assert_eq!(
            *calls.lock().unwrap(),
            ["host.getInfo", "tasks.schedule", "tasks.cancel"]
        );
        assert!(tasks.lock().unwrap().is_empty());
        assert_eq!(runtime.queued_len(), 0);
        runtime.stop();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn overload_returns_busy_prunes_cancelled_waiters_and_recovers() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let release = Arc::new(Notify::new());
        let first = Arc::new(AtomicBool::new(true));
        let host: HostCallback = {
            let first = first.clone();
            let release_for_host = release.clone();
            Arc::new(move |call: PluginCall| {
                let started_tx = started_tx.clone();
                let release = release_for_host.clone();
                let first = first.clone();
                Box::pin(async move {
                    if call.method != "host.getInfo" {
                        return Err(PluginFailure::new("unsupported", "unexpected host call"));
                    }
                    if first.swap(false, Ordering::SeqCst) {
                        let _ = started_tx.send(());
                        release.notified().await;
                    }
                    Ok(json!({"platform": "test"}))
                })
            })
        };
        let runtime = Arc::new(
            start_embedded_for_test(SCHEDULER_SOURCE.into(), json!({"reason": "command"}), host)
                .await
                .unwrap(),
        );
        let slow_runtime = runtime.clone();
        let slow = tokio::spawn(async move {
            slow_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("slow", "menu", true),
                    test_context("slow"),
                    Some("slow-op".into()),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), started_rx.recv())
            .await
            .unwrap()
            .expect("slow invocation started");
        let mut queued = Vec::new();
        for index in 0..EXECUTIONS_QUEUED {
            let runtime = runtime.clone();
            queued.push(tokio::spawn(async move {
                runtime
                    .invoke_with_context(
                        "command",
                        test_command_payload("interactive", "menu", true),
                        test_context(&format!("queued-{index}")),
                        Some(format!("queued-op-{index}")),
                    )
                    .await
            }));
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while runtime.queued_len() < EXECUTIONS_QUEUED {
            assert!(
                tokio::time::Instant::now() < deadline,
                "queue did not fill to its bound"
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let busy = runtime
            .invoke_with_context(
                "command",
                test_command_payload("interactive", "menu", true),
                test_context("overflow"),
                Some("overflow-op".into()),
            )
            .await
            .unwrap_err();
        assert_eq!(busy.code, "busy");
        // Dropping a waiting caller must reclaim its slot before dequeue so
        // overload recovery does not depend on the running invocation finishing.
        queued.pop().unwrap().abort();
        tokio::time::sleep(Duration::from_millis(10)).await;
        let reclaimed_runtime = runtime.clone();
        let reclaimed = tokio::spawn(async move {
            reclaimed_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("interactive", "menu", true),
                    test_context("reclaimed"),
                    Some("reclaimed-op".into()),
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        release.notify_one();
        assert_eq!(slow.await.unwrap().unwrap(), json!("slow-done"));
        assert_eq!(reclaimed.await.unwrap().unwrap(), json!("interactive-done"));
        for handle in queued {
            assert_eq!(handle.await.unwrap().unwrap(), json!("interactive-done"));
        }
        let recovered = runtime
            .invoke_with_context(
                "command",
                test_command_payload("interactive", "menu", true),
                test_context("recovered"),
                Some("recovered-op".into()),
            )
            .await
            .unwrap();
        assert_eq!(recovered, json!("interactive-done"));
        assert_eq!(runtime.queued_len(), 0);
        runtime.stop();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn worker_task_panic_closes_queue_and_releases_waiters() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let release = Arc::new(Notify::new());
        let first = Arc::new(AtomicBool::new(true));
        let host: HostCallback = {
            let first = first.clone();
            let release = release.clone();
            Arc::new(move |call: PluginCall| {
                let started_tx = started_tx.clone();
                let release = release.clone();
                let first = first.clone();
                Box::pin(async move {
                    if call.method != "host.getInfo" {
                        return Err(PluginFailure::new("unsupported", "unexpected host call"));
                    }
                    if first.swap(false, Ordering::SeqCst) {
                        let _ = started_tx.send(());
                        release.notified().await;
                    }
                    Ok(json!({"platform": "test"}))
                })
            })
        };
        let runtime = Arc::new(
            start_embedded_for_test(
                SCHEDULER_SOURCE.into(),
                json!({"reason": "command", "r25PanicOnWorkerInvoke": true}),
                host,
            )
            .await
            .unwrap(),
        );
        let slow_runtime = runtime.clone();
        let slow = tokio::spawn(async move {
            slow_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("slow", "menu", true),
                    test_context("slow"),
                    Some("slow-op".into()),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), started_rx.recv())
            .await
            .unwrap()
            .expect("slow invocation started");
        // The worker is blocked on `slow`, so each invocation stays queued in
        // strict FIFO order. Wait for the panic command before spawning the
        // interactive command so the panic always closes the queue first.
        let panic_runtime = runtime.clone();
        let panic = tokio::spawn(async move {
            panic_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("__r25_test_worker_panic__", "menu", true),
                    test_context("queued-1"),
                    Some("queued-1".into()),
                )
                .await
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while runtime.queued_len() < 1 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "panic invocation was not queued"
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let interactive_runtime = runtime.clone();
        let interactive = tokio::spawn(async move {
            interactive_runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("interactive", "menu", true),
                    test_context("queued-2"),
                    Some("queued-2".into()),
                )
                .await
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while runtime.queued_len() < 2 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "interactive invocation was not queued"
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        release.notify_one();
        assert_eq!(slow.await.unwrap().unwrap(), json!("slow-done"));
        for handle in [panic, interactive] {
            let error = handle.await.unwrap().unwrap_err();
            assert_eq!(error.code, "stale_context");
        }
        tokio::time::timeout(Duration::from_millis(500), runtime.closed())
            .await
            .expect("worker panic must close the queue");
        assert!(!runtime.is_running());
        assert_eq!(
            runtime
                .invoke_with_context(
                    "command",
                    test_command_payload("interactive", "menu", true),
                    test_context("after-panic"),
                    Some("after-panic-op".into()),
                )
                .await
                .unwrap_err()
                .code,
            "stale_context"
        );
    }
}
