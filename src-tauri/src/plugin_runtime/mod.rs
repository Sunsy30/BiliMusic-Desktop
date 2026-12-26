#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
mod call_context;
mod logging_gate;
mod logging_generated;
mod native_codec;
mod page;
mod preparation;
#[cfg(desktop)]
mod process_limits;
mod protocol;
mod schedule;
mod worker;
mod worker_transport;

pub use native_codec::{
    native_codec_enabled, set_native_codec_capabilities, set_native_codec_enabled,
};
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
use schedule::{ExecutionQueue, QueuePushError};

#[cfg(test)]
pub(crate) use call_context::MAX_INTERACTIVE_WAIT;
pub(crate) use call_context::{
    CallBudget, CallContext, CallOrigin, CallTerminal, CancelToken, InteractivePause,
};
use logging_gate::HostLogGate;
use protocol::{API_VERSION, CancelReason, HostFrame, SOURCE_LIMIT, WorkerFrame};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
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
}

impl PluginFailure {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retry_at_ms: None,
            field: None,
        }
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

/// Closes the runtime queue when the worker task exits for any reason,
/// including a panic that skips the normal shutdown path.
struct QueueCloseGuard(Arc<ExecutionQueue>);

impl Drop for QueueCloseGuard {
    fn drop(&mut self) {
        self.0.close();
    }
}

pub struct PluginRuntime {
    queue: Arc<ExecutionQueue>,
    stop: watch::Sender<bool>,
    shutdown: watch::Sender<Option<Deactivation>>,
    observer: Option<RuntimeObserver>,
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
        Self::launch(source, activation, host, false, None, false).await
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
        )
        .await
    }

    pub(crate) async fn start_observed(
        source: String,
        activation: Value,
        host: HostCallback,
        observer: RuntimeObserver,
        inspect_hooks: bool,
    ) -> Result<Self, PluginFailure> {
        Self::launch(
            source,
            activation,
            host,
            false,
            Some(observer),
            inspect_hooks,
        )
        .await
    }

    async fn probe(
        source: String,
        context: Value,
        host: HostCallback,
    ) -> Result<(), PluginFailure> {
        let runtime = tokio::time::timeout(
            PREPARATION_TIMEOUT,
            Self::launch(source, context, host, true, None, false),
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
    ) -> Result<Self, PluginFailure> {
        Self::launch_with_transport(
            WorkerTransport::spawn()?,
            source,
            activation,
            host,
            preparing,
            observer,
            inspect_hooks,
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
        )
        .await
    }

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
        let inbound = Arc::clone(&queue);
        let (stop, mut stop_signal) = watch::channel(false);
        let (shutdown, mut shutdown_signal) = watch::channel(None::<Deactivation>);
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
            let _queue_close_guard = QueueCloseGuard(Arc::clone(&inbound));
            #[cfg(test)]
            let r25_panic_worker = activation
                .get("r25PanicOnWorkerInvoke")
                .and_then(Value::as_bool)
                == Some(true);
            let activation_id = uuid::Uuid::new_v4().to_string();
            // Enhanced logging stays off until the diagnostics session wires its opt-in sink.
            let logging = false;
            let mut connection = Connection {
                stdin,
                incoming,
                log_incoming,
                log_open: true,
                host,
                last_call_id: 0,
                observer: connection_observer,
                log_gate: HostLogGate::new(logging),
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
                let mut next_id: u64 = 0;
                while shutdown_signal.borrow().is_none() {
                    let Some(task) = (tokio::select! {
                        biased;
                        _ = stop_signal.changed() => None,
                        _ = shutdown_signal.changed() => None,
                        _ = transport.wait() => None,
                        next = inbound.recv() => next,
                    }) else {
                        break;
                    };
                    #[cfg(test)]
                    if r25_panic_worker
                        && task.method == "command"
                        && task.args.get("id").and_then(Value::as_str)
                            == Some("__r25_test_worker_panic__")
                    {
                        panic!("injected plugin worker task failure");
                    }
                    if task.completion.is_closed() {
                        continue;
                    }
                    let now = tokio::time::Instant::now();
                    if task.context.cancel.is_cancelled() {
                        let outcome = task.context.terminal.cancel(now, &task.context.budget);
                        let _ = task.completion.send(outcome);
                        continue;
                    }
                    if task.context.budget.is_expired(now) {
                        let outcome = task.context.terminal.deadline(&task.context.budget);
                        let _ = task.completion.send(outcome);
                        continue;
                    }
                    next_id += 1;
                    let operation = task
                        .operation_id
                        .unwrap_or_else(|| task.context.request_id.clone());
                    connection.observe(&operation, RuntimePhase::Queue, task.queued_at, None);
                    let started_at = Instant::now();
                    let frame = HostFrame::Invoke {
                        id: next_id,
                        method: task.method.clone(),
                        args: task.args.clone(),
                        native_codec: native_codec::host_mode(),
                    };
                    let mut caller = Some(task.completion);
                    let result = connection
                        .exchange(
                            frame,
                            &task.method,
                            task.args,
                            Completion::Invocation {
                                id: next_id,
                                caller: &mut caller,
                                stop: &mut stop_signal,
                                shutdown: Some(&mut shutdown_signal),
                            },
                            &operation,
                            task.context,
                        )
                        .await;
                    let failure = match &result {
                        Ok(outcome) => outcome.as_ref().err(),
                        Err(error) => Some(error),
                    };
                    connection.observe(&operation, RuntimePhase::Execute, started_at, failure);
                    match result {
                        Ok(outcome) => {
                            if let Some(caller) = caller {
                                let _ = caller.send(outcome);
                            }
                        }
                        Err(failure) => {
                            if let Some(caller) = caller {
                                let _ = caller.send(Err(failure));
                            }
                            break;
                        }
                    }
                }
                let cleanup = shutdown_signal.borrow_and_update().clone();
                if let Some(Deactivation {
                    context,
                    deadline,
                    started_at,
                }) = cleanup
                {
                    let (caller, result) = oneshot::channel();
                    let mut caller = Some(caller);
                    let id = next_id + 1;
                    let cleanup_now = tokio::time::Instant::now();
                    let cleanup_budget = Arc::new(CallBudget::new(
                        deadline.saturating_duration_since(cleanup_now),
                    ));
                    let cleanup_context = CallContext::new(
                        activation_id.clone(),
                        CallOrigin::ExtensionCall,
                        cleanup_budget,
                    );
                    let cleanup = if *stop_signal.borrow() || deadline <= cleanup_now {
                        Err(PluginFailure::new("timeout", "插件停用已达到回收时限"))
                    } else {
                        tokio::time::timeout_at(
                            deadline,
                            connection.exchange(
                                HostFrame::Invoke {
                                    id,
                                    method: "deactivate".into(),
                                    args: context.clone(),
                                    native_codec: native_codec::host_mode(),
                                },
                                "deactivate",
                                context,
                                Completion::Invocation {
                                    id,
                                    caller: &mut caller,
                                    stop: &mut stop_signal,
                                    shutdown: None,
                                },
                                &activation_id,
                                cleanup_context,
                            ),
                        )
                        .await
                        .map_err(|_| PluginFailure::new("timeout", "插件停用已达到回收时限"))
                        .and_then(|outcome| outcome)
                        .and_then(|outcome| outcome)
                    };
                    connection.observe(
                        &activation_id,
                        RuntimePhase::Deactivate,
                        started_at,
                        cleanup.as_ref().err(),
                    );
                    drop(result);
                }
                if !*stop_signal.borrow() && shutdown_signal.borrow().is_none() {
                    let failure = PluginFailure::new("plugin_worker_exit", "插件进程意外结束");
                    connection.observe(
                        &activation_id,
                        RuntimePhase::Exit,
                        activated_at,
                        Some(&failure),
                    );
                }
            }
            inbound.close();
            reader.abort();
            log_reader.abort();
            transport.stop().await;
        });

        let runtime = Self {
            queue,
            stop,
            shutdown,
            observer,
        };
        ready_signal
            .await
            .map_err(|_| PluginFailure::disconnected())??;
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

    pub(crate) async fn invoke_with_context(
        &self,
        method: &str,
        args: Value,
        context: CallContext,
        operation_id: Option<String>,
    ) -> Outcome {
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
        let sent = self
            .queue
            .try_push(Execution {
                method: method.to_owned(),
                args,
                completion,
                queued_at,
                context,
                operation_id,
            })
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
        let _ = self.stop.send(true);
    }

    pub(crate) fn begin_deactivation(&self, reason: &'static str) {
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
        !*self.stop.borrow() && self.shutdown.borrow().is_none() && !self.queue.is_closed()
    }

    #[cfg(test)]
    pub(crate) fn test_fixture_running() -> Self {
        Self {
            queue: Arc::new(ExecutionQueue::new(1)),
            stop: watch::channel(false).0,
            shutdown: watch::channel::<Option<Deactivation>>(None).0,
            observer: None,
        }
    }

    pub async fn closed(&self) {
        self.queue.closed().await;
    }

    #[cfg(all(unix, test))]
    pub(crate) fn queued_len(&self) -> usize {
        self.queue.len()
    }
}

impl Drop for PluginRuntime {
    fn drop(&mut self) {
        self.stop();
    }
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
                    }) => {
                        if id <= self.last_call_id || !valid_method(&method) || args.len() > 32 {
                            break Err(PluginFailure::protocol());
                        }
                        self.last_call_id = id;
                        if let Some(reason) = abort {
                            let outcome = Err(cancel_failure(reason));
                            if let Err(error) = self
                                .write(&HostFrame::Complete { id, outcome }, &mut stop)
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
                            (id, outcome)
                        });
                    }
                    Some(WorkerFrame::Cancel { id }) => {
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
                        .write(&HostFrame::Complete { id, outcome }, &mut stop)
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
