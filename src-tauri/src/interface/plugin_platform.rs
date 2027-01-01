use crate::{
    infrastructure::{
        bmmcp::{
            gateway::AuthorizedSession,
            registry::{RegisteredTool, ToolOwner, ToolRegistry},
        },
        database::{Database, account_session},
        diagnostics::Step,
        operation_timeline::{OperationTimeline, TimelineEvent, TimelineRecord},
        plugins::{
            ExecutablePlugin, Grant, PluginRegistry, blob::BlobIdentity,
            plugin_statistics_authorized, providers,
        },
    },
    plugin_runtime::{
        CallBudget, CallContext, CallOrigin, CallTerminal, CancelToken, HostCallback,
        InteractivePause, PageJobKind, PageStage, PluginCall, PluginFailure, PluginRuntime,
        RuntimeObserver, RuntimePhase,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::{Mutex as AsyncMutex, oneshot, watch};
use tokio_util::sync::CancellationToken;

#[path = "plugin_supervision.rs"]
mod supervision;
#[path = "plugin_themes.rs"]
mod theme_resources;
use super::mcp_host::McpGrants;
use supervision::{DiagnosticSamples, Faults, StopReason, diagnostic_event};

fn timeline_subject(method: &str) -> &'static str {
    if method.starts_with("blob.") || method.starts_with("storage.") {
        "storage"
    } else if method.starts_with("player.") {
        "player"
    } else if method.starts_with("music.") || method.starts_with("library.") {
        "content"
    } else {
        "plugin"
    }
}

pub(super) fn timeline_code(failure: &PluginFailure) -> &'static str {
    match failure.code.as_str() {
        "cancelled" | "user_cancelled" => "cancelled",
        "plugin_worker_exit" => "worker_exit",
        code => crate::plugin_runtime::error_codes::known(code).unwrap_or("failed"),
    }
}

pub(super) fn timeline_outcome(failure: Option<&PluginFailure>) -> &'static str {
    match failure.map(|error| error.code.as_str()) {
        None => "succeeded",
        Some("cancelled" | "user_cancelled") => "cancelled",
        Some("timeout") => "timeout",
        Some(_) => "failed",
    }
}

pub(super) fn timeline_enabled(app: &AppHandle) -> bool {
    app.try_state::<OperationTimeline>()
        .is_some_and(|timeline| timeline.enabled())
}

pub(super) fn record_timeline(app: &AppHandle, record: TimelineRecord<'_>) {
    let Some(timeline) = app.try_state::<OperationTimeline>() else {
        return;
    };
    if !timeline.enabled() {
        return;
    }
    let mut entry = TimelineEvent::native(
        String::new(),
        uuid::Uuid::new_v4().to_string(),
        record.event,
        timeline.now_ms(),
        record.duration,
    );
    entry.subject = Some(record.subject.into());
    entry.outcome = Some(record.outcome.into());
    entry.code = record.code.map(str::to_owned);
    entry.bytes = record.bytes;
    entry.round_trips = record.round_trips;
    entry.hit = record.hit.map(str::to_owned);
    entry.depth = record.depth;
    entry.plugin_id = record.plugin_id.map(str::to_owned);
    timeline.record_native(record.key, entry);
}

/// Reply size for R20 without reserializing large binary envelopes. A Blob
/// read returns exactly `{"$bytes":"<base64>"}`, whose serialized JSON size
/// is the ASCII payload length plus the fixed envelope.
fn timeline_reply_bytes(value: &Value) -> Option<u64> {
    if let Some(object) = value.as_object()
        && object.len() == 1
        && let Some(encoded) = object.get("$bytes").and_then(Value::as_str)
    {
        return Some(encoded.len() as u64 + 13);
    }
    serde_json::to_vec(value)
        .ok()
        .map(|bytes| bytes.len() as u64)
}

pub(super) fn link_timeline(app: &AppHandle, trace: Option<&str>, key: &str) {
    if let (Some(trace), Some(timeline)) = (trace, app.try_state::<OperationTimeline>()) {
        timeline.link(trace, key);
    }
}

const TIMELINE_ACTIVATION_KEY: &str = "$operationKey";

fn mark_activation_key(app: &AppHandle, activation: &mut Value, key: Option<&str>) {
    if !timeline_enabled(app) {
        return;
    }
    if let (Some(key), Some(object)) = (key, activation.as_object_mut()) {
        object.insert(
            TIMELINE_ACTIVATION_KEY.into(),
            Value::String(key.to_owned()),
        );
    }
}

fn take_activation_key(mut activation: Value) -> (Value, Option<String>) {
    let key = activation
        .as_object_mut()
        .and_then(|object| object.remove(TIMELINE_ACTIVATION_KEY))
        .and_then(|value| value.as_str().map(str::to_owned));
    (activation, key)
}

/// Caller-observed wait for `host.start` (cold worker activation or reuse of a
/// live instance), not a worker-side activation event.
fn activation_wait_record<'a>(
    key: &'a str,
    plugin_id: &'a str,
    started: Instant,
    failure: Option<&PluginFailure>,
) -> TimelineRecord<'a> {
    TimelineRecord {
        key,
        event: "activate",
        subject: "plugin",
        outcome: timeline_outcome(failure),
        code: failure.map(timeline_code),
        duration: Some(started.elapsed()),
        plugin_id: Some(plugin_id),
        ..Default::default()
    }
}

const RPC_EVENT: &str = "bilimusic-extension-request";
const RPC_CANCELLED_EVENT: &str = "bilimusic-extension-request-cancelled";
const STOPPED_EVENT: &str = "bilimusic-extension-stopped";
const HIBERNATED_EVENT: &str = "bilimusic-extension-hibernated";
const RECOVERED_EVENT: &str = "bilimusic-extension-recovered";
const MAX_PENDING: usize = 32;
const SDK_CALL_TIMEOUT: Duration = Duration::from_secs(90);
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(8);
const DISPATCH_MAX_TIMEOUT: Duration = Duration::from_secs(60);
const CLOCK_RECHECK_INTERVAL: Duration = Duration::from_secs(5);
const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const MIN_IDLE_TIMEOUT_SECS: u64 = 5;
const MAX_IDLE_TIMEOUT_SECS: u64 = 3600;
const IDLE_TIMEOUT_ENV: &str = "BILIMUSIC_PLUGIN_IDLE_TIMEOUT_SECS";

fn configured_idle_timeout() -> Duration {
    std::env::var(IDLE_TIMEOUT_ENV)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(|secs| Duration::from_secs(secs.clamp(MIN_IDLE_TIMEOUT_SECS, MAX_IDLE_TIMEOUT_SECS)))
        .unwrap_or(DEFAULT_IDLE_TIMEOUT)
}
/// Host capabilities that may show a user-facing confirmation, prompt, picker
/// or OS dialog while `userInitiated` is set. Membership only permits the
/// request to report a real user-wait window and focus the main window; the
/// call budget pauses only while the frontend holds such a window open.
const INTERACTIVE_WAIT_METHODS: &[&str] = &[
    "workspace.prompt",
    "workspace.open",
    "workspace.showActions",
    "library.choosePlaylist",
    "library.commit",
    "chapters.commit",
    "downloads.request",
    "downloads.manage",
    "files.pick",
    "clipboard.read",
    "clipboard.write",
    "audio.sample",
    "accounts.connect",
    "accounts.disconnect",
    "host.requestPermission",
];

type Reply = Result<Value, PluginFailure>;

#[derive(Clone, Debug, Default, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
pub struct DispatchCallContext {
    pub request_id: Option<String>,
    pub remaining_ms: Option<u64>,
    pub scope: Option<String>,
    pub trace_id: Option<String>,
    pub caller_instance: Option<String>,
    pub auth_version: Option<String>,
    pub expected_instance: Option<String>,
    pub registration_id: Option<String>,
}

fn arbitrate_budget(
    requested_ms: Option<u64>,
    max_budget: Duration,
) -> Result<Duration, PluginFailure> {
    match requested_ms {
        Some(0) => Err(PluginFailure::new("timeout", "扩展接口响应超时")),
        Some(ms) => Ok(Duration::from_millis(ms).min(max_budget)),
        None => Ok(max_budget),
    }
}

/// Whether a host capability invoked with `userInitiated` may display a
/// user-facing prompt and report a user-wait window to the host.
fn may_show_user_prompt(method: &str, user_initiated: bool) -> bool {
    user_initiated && INTERACTIVE_WAIT_METHODS.contains(&method)
}

fn is_queue_resolution(call: &PluginCall) -> bool {
    (call.invocation == "extension" && call.context["context"]["queueResolution"] == true)
        || (call.invocation == "activate" && call.context["queueResolution"] == true)
}

/// Whether a runtime host call comes from an ordinary logical plugin
/// invocation, rather than queue resolution, preparation or deactivation.
pub(super) fn normal_logical_context(call: &PluginCall) -> bool {
    matches!(
        call.invocation.as_str(),
        "command" | "view" | "event" | "extension" | "tool" | "activate"
    ) && !call.method.starts_with('$')
        && !is_queue_resolution(call)
}

/// Effective deadline for waiting on a frontend capability reply.
///
/// With a shared call budget, the local SDK safety limit is measured in the
/// budget's active (unpaused) time. While the frontend reports an active
/// user-wait window, both the shared deadline and the 90s SDK limit pause and
/// `MAX_INTERACTIVE_WAIT` bounds the pause through `budget.next_deadline()`;
/// outside that window all processing keeps counting. Without a shared budget
/// the local deadline is the absolute SDK limit clamped by the call deadline.
fn frontend_wait_deadline(
    budget: Option<&CallBudget>,
    started_active: Option<Duration>,
    local_limit: Duration,
    fallback: tokio::time::Instant,
) -> tokio::time::Instant {
    match (budget, started_active) {
        (Some(budget), Some(started)) => match budget.local_deadline(started, local_limit) {
            Some(local) => budget.next_deadline().min(local),
            None => budget.next_deadline(),
        },
        _ => fallback,
    }
}

fn validate_request_id(request_id: &str) -> Result<(), PluginFailure> {
    if request_id.is_empty() || request_id.len() > 128 {
        return Err(PluginFailure::new("invalid_argument", "请求标识无效"));
    }
    Ok(())
}

/// Installs the authoritative callback registration identity from the host call
/// context into the provider payload. Payload fields are untrusted input: a
/// forged or conflicting `$registration` is rejected, and without an
/// authoritative context any internal marker is stripped.
fn apply_provider_registration(
    payload: &mut Value,
    call_context: Option<&DispatchCallContext>,
) -> Result<(), PluginFailure> {
    let expected = call_context.and_then(|context| context.registration_id.as_deref());
    let object = payload
        .as_object_mut()
        .ok_or_else(|| PluginFailure::new("invalid_argument", "扩展接口参数无效"))?;
    match expected {
        Some(expected) => {
            if let Some(existing) = object.get("$registration")
                && existing.as_str() != Some(expected)
            {
                return Err(stale_context());
            }
            object.insert(
                "$registration".to_owned(),
                Value::String(expected.to_owned()),
            );
        }
        None => {
            object.remove("$registration");
        }
    }
    Ok(())
}

struct DispatchEntry {
    plugin: Option<String>,
    page: Option<String>,
    cancel: CancelToken,
    terminal: Arc<CallTerminal>,
}
const MAX_WAIT_EDGES: usize = 256;
const MAX_WAIT_TARGETS_PER_TASK: usize = 32;

/// Real in-flight invocation waiting on another serial plugin instance.
/// Both the caller task and target use host-owned instance generation IDs.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct WaitTask {
    instance: String,
    task: String,
}

#[derive(Default)]
struct WaitState {
    edges: HashMap<WaitTask, Vec<String>>,
    running: HashMap<String, WaitTask>,
}

/// Bounded wait-for registry used only by cross-plugin provider calls, never by
/// ordinary local calls. Edges live exactly while the forwarding call waits.
#[derive(Default)]
struct WaitRegistry {
    state: Mutex<WaitState>,
}

struct WaitGuard {
    registry: Arc<WaitRegistry>,
    task: WaitTask,
    target: String,
}

impl Drop for WaitGuard {
    fn drop(&mut self) {
        let Ok(mut state) = self.registry.state.lock() else {
            return;
        };
        let remove_task = if let Some(targets) = state.edges.get_mut(&self.task) {
            if let Some(index) = targets.iter().position(|target| target == &self.target) {
                targets.remove(index);
            }
            targets.is_empty()
        } else {
            false
        };
        if remove_task {
            state.edges.remove(&self.task);
        }
        if !state.edges.contains_key(&self.task)
            && state.running.get(&self.task.instance) == Some(&self.task)
        {
            state.running.remove(&self.task.instance);
        }
    }
}

impl WaitRegistry {
    fn wait(self: &Arc<Self>, task: WaitTask, target: &str) -> Result<WaitGuard, PluginFailure> {
        let target = target.to_owned();
        let mut state = self.state.lock().map_err(|_| internal())?;
        if task.instance == target {
            return Err(PluginFailure::new("conflict", "插件调用形成循环等待"));
        }
        let total_edges: usize = state.edges.values().map(Vec::len).sum();
        let task_edges = state.edges.get(&task).map_or(0, Vec::len);
        if task.instance.is_empty()
            || task.task.is_empty()
            || total_edges >= MAX_WAIT_EDGES
            || task_edges >= MAX_WAIT_TARGETS_PER_TASK
        {
            return Err(PluginFailure::new("busy", "插件等待关系已满"));
        }
        if let Some(running) = state.running.get(&task.instance)
            && running != &task
        {
            return Err(PluginFailure::new(
                "conflict",
                "插件实例同时存在其他在途调用",
            ));
        }
        // Follow the serial owner of each target instance back toward the
        // caller. Only active wait edges form a path; idle/queued instances stop
        // the walk. The bounded table itself bounds the traversal.
        let mut pending = std::collections::VecDeque::from([target.clone()]);
        let mut seen_instances = std::collections::HashSet::new();
        let mut seen_tasks = std::collections::HashSet::new();
        while let Some(instance) = pending.pop_front() {
            if instance == task.instance {
                return Err(PluginFailure::new("conflict", "插件调用形成循环等待"));
            }
            if !seen_instances.insert(instance.clone()) {
                continue;
            }
            let Some(running) = state.running.get(&instance).cloned() else {
                continue;
            };
            if running == task {
                return Err(PluginFailure::new("conflict", "插件调用形成循环等待"));
            }
            if seen_tasks.insert(running.clone())
                && let Some(targets) = state.edges.get(&running)
            {
                pending.extend(targets.iter().cloned());
            }
        }
        state
            .edges
            .entry(task.clone())
            .or_default()
            .push(target.clone());
        state.running.insert(task.instance.clone(), task.clone());
        Ok(WaitGuard {
            registry: Arc::clone(self),
            task,
            target,
        })
    }

    fn clear_instance(&self, instance: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.edges.retain(|task, targets| {
                if task.instance == instance {
                    return false;
                }
                targets.retain(|target| target != instance);
                !targets.is_empty()
            });
            let active: std::collections::HashSet<WaitTask> = state.edges.keys().cloned().collect();
            state.running.retain(|key, task| {
                key != instance
                    && task.instance != instance
                    && key == &task.instance
                    && active.contains(task)
            });
        }
    }

    fn clear_all(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.edges.clear();
            state.running.clear();
        }
    }

    #[cfg(test)]
    fn counts(&self) -> (usize, usize) {
        self.state
            .lock()
            .map(|state| {
                (
                    state.edges.values().map(Vec::len).sum(),
                    state.running.len(),
                )
            })
            .unwrap_or((0, 0))
    }
}

#[derive(Default)]
struct DispatchState {
    active: HashMap<String, DispatchEntry>,
    pre_cancelled: std::collections::VecDeque<String>,
}

#[derive(Default)]
struct DispatchCancellation {
    state: Mutex<DispatchState>,
}

struct DispatchGuard {
    registry: Arc<DispatchCancellation>,
    request_id: String,
    cancel: CancelToken,
    terminal: Arc<CallTerminal>,
    cancelled: watch::Receiver<bool>,
}

impl DispatchGuard {
    async fn cancelled(&mut self) {
        let _ = self.cancelled.wait_for(|value| *value).await;
    }

    fn cancel_token(&self) -> CancelToken {
        self.cancel.clone()
    }

    fn terminal(&self) -> Arc<CallTerminal> {
        Arc::clone(&self.terminal)
    }
}

impl Drop for DispatchGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.registry.state.lock() {
            state.active.remove(&self.request_id);
        }
    }
}

impl DispatchCancellation {
    #[cfg(test)]
    fn register(self: &Arc<Self>, request_id: String) -> Result<DispatchGuard, PluginFailure> {
        self.register_for(request_id, None)
    }

    fn register_for(
        self: &Arc<Self>,
        request_id: String,
        plugin: Option<&str>,
    ) -> Result<DispatchGuard, PluginFailure> {
        self.register_entry(request_id, plugin, None)
    }

    fn register_page_for(
        self: &Arc<Self>,
        request_id: String,
        plugin: &str,
        page: &str,
    ) -> Result<DispatchGuard, PluginFailure> {
        self.register_entry(request_id, Some(plugin), Some(page))
    }

    fn register_entry(
        self: &Arc<Self>,
        request_id: String,
        plugin: Option<&str>,
        page: Option<&str>,
    ) -> Result<DispatchGuard, PluginFailure> {
        let mut state = self.state.lock().map_err(|_| internal())?;
        if let Some(index) = state.pre_cancelled.iter().position(|id| id == &request_id) {
            state.pre_cancelled.remove(index);
            return Err(cancelled());
        }
        if state.active.contains_key(&request_id) {
            return Err(PluginFailure::new("invalid_argument", "重复的请求标识"));
        }
        let cancel = CancelToken::new();
        let terminal = Arc::new(CallTerminal::new());
        let receiver = cancel.subscribe();
        state.active.insert(
            request_id.clone(),
            DispatchEntry {
                plugin: plugin.map(str::to_owned),
                page: page.map(str::to_owned),
                cancel: cancel.clone(),
                terminal: Arc::clone(&terminal),
            },
        );
        Ok(DispatchGuard {
            registry: Arc::clone(self),
            request_id,
            cancel,
            terminal,
            cancelled: receiver,
        })
    }

    fn cancel(&self, request_id: &str) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if let Some(entry) = state.active.get(request_id) {
            entry
                .terminal
                .mark_cancel_requested(tokio::time::Instant::now());
            entry.cancel.cancel();
            return true;
        }
        if !state.pre_cancelled.iter().any(|id| id == request_id) {
            state.pre_cancelled.push_back(request_id.to_owned());
            while state.pre_cancelled.len() > 64 {
                state.pre_cancelled.pop_front();
            }
        }
        false
    }

    fn cancel_page(&self, plugin: &str, page: &str) {
        if let Ok(state) = self.state.lock() {
            let now = tokio::time::Instant::now();
            for entry in state.active.values() {
                if entry.plugin.as_deref() == Some(plugin) && entry.page.as_deref() == Some(page) {
                    entry.terminal.mark_cancel_requested(now);
                    entry.cancel.cancel();
                }
            }
        }
    }

    fn cancel_all(&self) {
        if let Ok(state) = self.state.lock() {
            let now = tokio::time::Instant::now();
            for entry in state.active.values() {
                entry.terminal.mark_cancel_requested(now);
                entry.cancel.cancel();
            }
        }
    }

    fn invalidate_plugin(&self, plugin: &str, failure: PluginFailure) {
        if let Ok(state) = self.state.lock() {
            for entry in state.active.values() {
                if entry.plugin.as_deref() == Some(plugin) {
                    let _ = entry.terminal.invalidate(failure.clone());
                    entry.cancel.cancel();
                }
            }
        }
    }

    fn active_for_plugin(&self, plugin: &str) -> usize {
        self.state
            .lock()
            .map(|state| {
                state
                    .active
                    .values()
                    .filter(|entry| entry.plugin.as_deref() == Some(plugin))
                    .count()
            })
            .unwrap_or(0)
    }

    #[cfg(test)]
    fn active_count(&self) -> usize {
        self.state
            .lock()
            .map(|state| state.active.len())
            .unwrap_or(0)
    }
}

fn request_context(
    request_id: Option<String>,
    origin: CallOrigin,
    budget: Arc<CallBudget>,
    guard: Option<&DispatchGuard>,
    account: &str,
    auth_version: Option<&str>,
) -> CallContext {
    let request_id = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let context = CallContext::new(request_id, origin, budget)
        .with_account(Some(account.to_owned()))
        .with_grant_fingerprint(auth_version.map(str::to_owned));
    match guard {
        Some(guard) => context
            .with_cancel(guard.cancel_token())
            .with_terminal(guard.terminal()),
        None => context,
    }
}

async fn wait_cancelled(guard: &mut Option<DispatchGuard>) {
    match guard {
        Some(guard) => guard.cancelled().await,
        None => std::future::pending::<()>().await,
    }
}

/// Runs one standard-page job on the shared plugin worker with a page/request
/// identity, cancellation token and host-owned single terminal outcome.
#[allow(clippy::too_many_arguments)]
pub(super) async fn invoke_page_job(
    host: &PluginHost,
    runtime: &crate::plugin_runtime::PluginRuntime,
    plugin_id: &str,
    account: &str,
    request_id: Option<String>,
    method: &str,
    args: Value,
    page: &str,
    kind: PageJobKind,
    view_id: &str,
) -> Reply {
    let request_id = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    validate_request_id(&request_id)?;
    let budget = Arc::new(CallBudget::new(DISPATCH_MAX_TIMEOUT));
    let mut cancel_guard = Some(host.dispatches.register_page_for(
        request_id.clone(),
        plugin_id,
        page,
    )?);
    let invocation = request_context(
        Some(request_id.clone()),
        CallOrigin::PageJob,
        Arc::clone(&budget),
        cancel_guard.as_ref(),
        account,
        None,
    )
    .with_page_job(page, kind)
    .with_page_view(view_id);
    let operation_id = Some(request_id.clone());
    let operation = {
        let invocation = invocation.clone();
        async move {
            let result = runtime
                .invoke_with_context(method, args, invocation.clone(), operation_id)
                .await?;
            invocation.validate_binding(account, None)?;
            Ok(result)
        }
    };
    tokio::select! {
        biased;
        _ = wait_cancelled(&mut cancel_guard) => invocation
            .terminal
            .cancel(tokio::time::Instant::now(), &invocation.budget),
        _ = invocation.budget.wait_expired() => invocation.terminal.deadline(&invocation.budget),
        outcome = operation => outcome,
    }
}

struct PendingCall {
    owner: Arc<Owner>,
    method: String,
    /// Runtime invocation operation identifier for this in-flight task.
    task: String,
    reply: oneshot::Sender<Reply>,
    /// One-time claim for legacy IPC commands that mutate storage. A claimed
    /// request cannot execute a second time, so a retried invoke never writes
    /// twice.
    claimed: bool,
    /// Real cancellation signal owned by the runtime invocation. Legacy IPC
    /// commands re-check it while waiting for storage locks and before commit.
    cancelled: watch::Receiver<bool>,
    may_show_prompt: bool,
    from_provider: bool,
    budget: Option<Arc<CallBudget>>,
    /// Held only while the frontend reports a visible confirmation dialog or
    /// prompt for this request. Dropping it (user decision, completion or
    /// cancellation) resumes the call budget immediately.
    user_wait: Option<InteractivePause>,
}

#[derive(Default)]
struct PendingState {
    calls: HashMap<String, PendingCall>,
    direct: HashMap<String, usize>,
}

impl PendingState {
    fn in_flight(&self, instance: &str) -> usize {
        self.calls
            .values()
            .filter(|call| call.owner.instance == instance)
            .count()
            + self.direct.get(instance).copied().unwrap_or(0)
    }

    fn check_capacity(&self, instance: &str) -> Result<(), PluginFailure> {
        if self.in_flight(instance) >= MAX_PENDING {
            return Err(PluginFailure::new("limit_exceeded", "插件请求过多"));
        }
        Ok(())
    }
}

/// RAII slot for one in-flight direct capability call. It shares the
/// per-instance limit with legacy pending calls and releases on completion,
/// error, cancellation, timeout or task drop. Direct calls never enter the
/// pending request map, so the legacy IPC command cannot claim them.
pub(super) struct DirectLease {
    pending: Arc<Mutex<PendingState>>,
    instance: String,
}

impl Drop for DirectLease {
    fn drop(&mut self) {
        if let Ok(mut state) = self.pending.lock() {
            let release = state
                .direct
                .get(&self.instance)
                .is_some_and(|count| *count <= 1);
            if release {
                state.direct.remove(&self.instance);
            } else if let Some(count) = state.direct.get_mut(&self.instance) {
                *count -= 1;
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct PendingOwnerState {
    pub(super) claimed_current: bool,
    pub(super) cancelled: bool,
    pub(super) budget_expired: bool,
}

pub(super) type DirectResponse =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, PluginFailure>> + Send>>;
type DirectHandler =
    Arc<dyn Fn(AppHandle, Arc<Owner>, PluginCall, DirectLease) -> DirectResponse + Send + Sync>;

/// A registered direct capability handler. The method list lives with the
/// owning module so the public bridge does not grow method-name branches.
pub(super) struct DirectAdapter {
    methods: &'static [&'static str],
    handler: DirectHandler,
}

impl DirectAdapter {
    pub(super) fn new(methods: &'static [&'static str], handler: DirectHandler) -> Self {
        Self { methods, handler }
    }

    pub(super) fn handles(&self, method: &str) -> bool {
        self.methods.contains(&method)
    }

    fn call(
        &self,
        app: AppHandle,
        owner: Arc<Owner>,
        call: PluginCall,
        lease: DirectLease,
    ) -> DirectResponse {
        (self.handler)(app, owner, call, lease)
    }
}

/// Host-only debug switch kept for diagnostics compatibility; headless
/// capabilities now route directly through [`HostCapabilityRouter`] by default.
const BLOB_DIRECT_DEBUG_ENV: &str = "BILIMUSIC_DEBUG_BLOB_DIRECT";

fn blob_direct_debug_from_env() -> bool {
    std::env::var_os(BLOB_DIRECT_DEBUG_ENV).is_some_and(|value| value == "1")
}

pub(super) struct FrontendBridge {
    pending: Arc<Mutex<PendingState>>,
    router: super::plugin_capability_router::HostCapabilityRouter,
    blob_direct_debug: AtomicBool,
}

impl Default for FrontendBridge {
    fn default() -> Self {
        Self {
            pending: Arc::new(Mutex::new(PendingState::default())),
            router: super::plugin_capability_router::HostCapabilityRouter::default(),
            blob_direct_debug: AtomicBool::new(blob_direct_debug_from_env()),
        }
    }
}

impl FrontendBridge {
    #[cfg(test)]
    pub(super) fn set_blob_direct_debug(&self, enabled: bool) {
        self.blob_direct_debug.store(enabled, Ordering::Release);
    }

    #[allow(dead_code)]
    pub(super) fn blob_direct_debug(&self) -> bool {
        self.blob_direct_debug.load(Ordering::Acquire)
    }

    fn direct_adapter(&self, call: &PluginCall) -> Option<&DirectAdapter> {
        self.router.find_adapter(call)
    }

    fn reserve_direct(&self, instance: &str) -> Result<DirectLease, PluginFailure> {
        let mut state = self.pending.lock().map_err(|_| internal())?;
        state.check_capacity(instance)?;
        *state.direct.entry(instance.to_owned()).or_insert(0) += 1;
        Ok(DirectLease {
            pending: Arc::clone(&self.pending),
            instance: instance.to_owned(),
        })
    }

    pub(super) fn in_flight(&self, instance: &str) -> usize {
        self.pending
            .lock()
            .map(|state| state.in_flight(instance))
            .unwrap_or(0)
    }

    pub(super) async fn call(
        &self,
        app: &AppHandle,
        owner: &Arc<Owner>,
        mut call: PluginCall,
    ) -> Reply {
        owner.touch_activity();
        if *call.cancelled.borrow() || !owner.is_current(app).await? {
            return Err(cancelled());
        }
        if is_queue_resolution(&call) {
            if call.invocation == "extension"
                && call.context["contract"] == "bilimusic.content.browse"
                && call.method == "http.request"
            {
                let scope = owner
                    .grants
                    .iter()
                    .find(|grant| grant.name == "http.request")
                    .and_then(|grant| grant.scope.as_ref())
                    .ok_or_else(|| PluginFailure::new("permission_denied", "插件未获得联网授权"))?;
                let input = call.args.first().ok_or_else(internal)?;
                let deadline = call.deadline;
                let result = tokio::select! {
                    biased;
                    _=call.cancelled.changed()=>return Err(cancelled()),
                    result=async {
                        match deadline {
                            Some(limit) => tokio::time::timeout_at(limit, super::plugin_io::queue_http(input,scope))
                                .await
                                .map_err(|_| PluginFailure::new("timeout", "插件请求超时"))?,
                            None => super::plugin_io::queue_http(input,scope).await,
                        }
                    }=>result
                };
                if *call.cancelled.borrow() || !owner.is_current(app).await? {
                    return Err(cancelled());
                }
                return result;
            }
            return super::plugin_storage::queue_read(app, owner, call).await;
        }
        // 1. Registered direct adapters (`blob.*`, `window.*`).
        if let Some(adapter) = self.direct_adapter(&call) {
            let lease = self.reserve_direct(&owner.instance)?;
            let started = timeline_enabled(app).then(Instant::now);
            let key = call.operation.clone();
            let subject = timeline_subject(&call.method);
            let plugin_id = owner.id.clone();
            if started.is_some() {
                record_timeline(
                    app,
                    TimelineRecord {
                        key: &key,
                        event: "host-call",
                        subject,
                        outcome: "started",
                        plugin_id: Some(&plugin_id),
                        ..Default::default()
                    },
                );
            }
            let result = adapter.call(app.clone(), owner.clone(), call, lease).await;
            owner.touch_activity();
            if let Some(started) = started {
                let bytes = result.as_ref().ok().and_then(timeline_reply_bytes);
                record_timeline(
                    app,
                    TimelineRecord {
                        key: &key,
                        event: "reply",
                        subject,
                        outcome: timeline_outcome(result.as_ref().err()),
                        code: result.as_ref().err().map(timeline_code),
                        duration: Some(started.elapsed()),
                        bytes,
                        round_trips: Some(1),
                        plugin_id: Some(&plugin_id),
                        ..Default::default()
                    },
                );
            }
            return result;
        }
        // 2. Headless Rust HostCapabilityRouter (`http.request`, `files.*`, `storage.*`,
        //    `mcp.*`, `statistics.query`, `settings.read`, `library.*`, `catalog.*`,
        //    `metadata.read`, `lyrics.read`, `downloads.list`, `player.*`).
        if self.router.classify(&call) == super::plugin_capability_router::RouteDecision::DirectRust
        {
            if call.method == "statistics.query" && !statistics_dispatch_valid(owner) {
                return Err(stale_context());
            }
            let lease = self.reserve_direct(&owner.instance)?;
            let started = timeline_enabled(app).then(Instant::now);
            let key = call.operation.clone();
            let subject = timeline_subject(&call.method);
            let plugin_id = owner.id.clone();
            if started.is_some() {
                record_timeline(
                    app,
                    TimelineRecord {
                        key: &key,
                        event: "host-call",
                        subject,
                        outcome: "started",
                        plugin_id: Some(&plugin_id),
                        ..Default::default()
                    },
                );
            }
            let executed = self.router.execute(app, owner, &mut call).await;
            drop(lease);
            owner.touch_activity();
            match executed {
                Ok(Some(value)) => {
                    if call.method == "statistics.query" && !statistics_dispatch_valid(owner) {
                        return Err(stale_context());
                    }
                    if let Some(started) = started {
                        let bytes = timeline_reply_bytes(&value);
                        record_timeline(
                            app,
                            TimelineRecord {
                                key: &key,
                                event: "reply",
                                subject,
                                outcome: "succeeded",
                                duration: Some(started.elapsed()),
                                bytes,
                                round_trips: Some(1),
                                plugin_id: Some(&plugin_id),
                                ..Default::default()
                            },
                        );
                    }
                    return Ok(value);
                }
                Err(error) => {
                    if let Some(started) = started {
                        record_timeline(
                            app,
                            TimelineRecord {
                                key: &key,
                                event: "reply",
                                subject,
                                outcome: timeline_outcome(Some(&error)),
                                code: Some(timeline_code(&error)),
                                duration: Some(started.elapsed()),
                                round_trips: Some(1),
                                plugin_id: Some(&plugin_id),
                                ..Default::default()
                            },
                        );
                    }
                    return Err(error);
                }
                Ok(None) => {
                    // Dynamic fallback to frontend bridge (e.g. linked remote playlist
                    // or inactive desktop output).
                }
            }
        }
        // 3. UI-interactive / view-mounting fallback to the `"main"` window.
        // Fail fast with a structured error if `"main"` window is not alive so
        // headless callers never hang waiting for SDK_CALL_TIMEOUT.
        if app.get_webview_window("main").is_none() {
            return Err(PluginFailure::new(
                "unavailable",
                "主窗口当前不可用，无法执行界面操作",
            ));
        }
        let resolved_handles =
            self.router
                .handles()
                .extract_for_args(&owner.instance, owner.account(), &call.args);
        let request = uuid::Uuid::new_v4().to_string();
        let (reply, mut receiver) = oneshot::channel();
        let mut context = call
            .context
            .get("context")
            .cloned()
            .unwrap_or_else(|| json!({}));
        // A paired developer can request the declared view, never confer
        // gesture privileges on the command's other SDK calls.
        if call.method == "views.open"
            && call.invocation == "command"
            && context.get("deviceOpen") == Some(&Value::Bool(true))
            && super::plugin_device::capture(app, &owner.id).is_some()
        {
            context["userInitiated"] = Value::Bool(true);
        }
        let may_show_prompt = may_show_user_prompt(
            &call.method,
            context.get("userInitiated").and_then(Value::as_bool) == Some(true),
        );
        let budget = call.budget.clone();
        {
            let mut pending = self.pending.lock().map_err(|_| internal())?;
            pending.check_capacity(&owner.instance)?;
            pending.calls.insert(
                request.clone(),
                PendingCall {
                    owner: owner.clone(),
                    method: call.method.clone(),
                    task: call.operation.clone(),
                    reply,
                    claimed: false,
                    cancelled: call.cancelled.clone(),
                    may_show_prompt,
                    from_provider: call.invocation == "extension",
                    budget: budget.clone(),
                    user_wait: None,
                },
            );
        }
        let timeline_started = timeline_enabled(app).then(Instant::now);
        let subject = timeline_started.map(|_| timeline_subject(&call.method));
        if let Some(subject) = subject {
            record_timeline(
                app,
                TimelineRecord {
                    key: &request,
                    event: "host-call",
                    subject,
                    outcome: "started",
                    plugin_id: Some(&owner.id),
                    ..Default::default()
                },
            );
        }
        struct RemovePending<'a> {
            bridge: &'a FrontendBridge,
            app: &'a AppHandle,
            request: &'a str,
            instance: &'a str,
        }
        impl Drop for RemovePending<'_> {
            fn drop(&mut self) {
                let removed = self
                    .bridge
                    .pending
                    .lock()
                    .is_ok_and(|mut pending| pending.calls.remove(self.request).is_some());
                if removed {
                    let _ = self.app.emit_to(
                        "main",
                        RPC_CANCELLED_EVENT,
                        json!({
                            "request": self.request,
                            "instance": self.instance,
                        }),
                    );
                }
            }
        }
        let _guard = RemovePending {
            bridge: self,
            app,
            request: &request,
            instance: &owner.instance,
        };
        let mut rpc_payload = json!({
            "request": request,
            "plugin": &owner.id,
            "version": &owner.version,
            "instance": &owner.instance,
            "method": call.method,
            "args": call.args,
            "context": context,
            "manifest": &owner.manifest,
            "grants": &owner.grants,
        });
        if !resolved_handles.is_empty()
            && let Some(map) = rpc_payload.as_object_mut()
        {
            map.insert("resolvedHandles".into(), Value::Object(resolved_handles));
        }
        app.emit_to("main", RPC_EVENT, rpc_payload)
            .map_err(|_| internal())?;
        // The budget starts unpaused. Only an explicit wait window from the
        // frontend (confirmation/prompt visible) pauses it; the rest of the
        // RPC and its local SDK limit keep counting normally.
        let timeout_deadline = match call.deadline {
            Some(limit) => limit.min(tokio::time::Instant::now() + SDK_CALL_TIMEOUT),
            None => tokio::time::Instant::now() + SDK_CALL_TIMEOUT,
        };
        let local_started = budget.as_ref().map(|budget| budget.active_started());
        let mut budget_changed = budget.as_ref().map(|budget| budget.subscribe());
        let result = loop {
            let deadline = frontend_wait_deadline(
                budget.as_deref(),
                local_started,
                SDK_CALL_TIMEOUT,
                timeout_deadline,
            );
            tokio::select! {
                biased;
                _ = call.cancelled.changed() => return Err(cancelled()),
                _ = async {
                    match budget_changed.as_mut() {
                        Some(changed) => {
                            let _ = changed.changed().await;
                        }
                        None => std::future::pending::<()>().await,
                    }
                } => continue,
                result = tokio::time::timeout_at(deadline, &mut receiver) => {
                    break result
                        .map_err(|_| PluginFailure::new("timeout", "插件请求超时"))?
                        .map_err(|_| cancelled())?;
                }
            }
        };
        let finished = if owner.is_current(app).await? {
            result
        } else {
            Err(cancelled())
        };
        owner.touch_activity();
        if finished.is_ok() {
            if call.method == "$subscribe"
                && let Some(event) = call.args.first().and_then(Value::as_str)
            {
                owner.record_subscription(event);
            } else if call.method == "$unsubscribe"
                && let Some(event) = call.args.first().and_then(Value::as_str)
            {
                owner.remove_subscription(event);
            } else if ((call.method == "$register"
                && call.args.first().and_then(Value::as_str) == Some("extension"))
                || call.method == "$registerExtension")
                && let Some(descriptor) = call.args.get(2).and_then(Value::as_object)
                && let Some(contract) = descriptor.get("contract").and_then(Value::as_str)
                && let Some(version) = descriptor.get("version").and_then(Value::as_u64)
            {
                let id = descriptor.get("id").and_then(Value::as_str);
                if !owner.is_declared_provider(contract, version, id) {
                    owner.record_dynamic_provider(&format!("{contract}@{version}"), id);
                }
            } else if (call.method == "$unregister"
                && call.args.first().and_then(Value::as_str) == Some("extension"))
                || call.method == "$unregisterExtension"
            {
                let raw = if call.args.first().and_then(Value::as_str) == Some("extension") {
                    call.args.get(1)
                } else {
                    call.args.first()
                };
                if let Some(target) = raw.and_then(Value::as_str) {
                    owner.remove_dynamic_provider(target);
                }
            }
        }
        if let (Some(started), Some(subject)) = (timeline_started, subject) {
            let bytes = finished.as_ref().ok().and_then(timeline_reply_bytes);
            record_timeline(
                app,
                TimelineRecord {
                    key: &request,
                    event: "reply",
                    subject,
                    outcome: timeline_outcome(finished.as_ref().err()),
                    code: finished.as_ref().err().map(timeline_code),
                    duration: Some(started.elapsed()),
                    bytes,
                    round_trips: Some(1),
                    plugin_id: Some(&owner.id),
                    ..Default::default()
                },
            );
        }
        finished
    }

    fn set_user_wait(&self, request: &str, waiting: bool) -> Result<(), PluginFailure> {
        let mut pending = self.pending.lock().map_err(|_| internal())?;
        let call = pending.calls.get_mut(request).ok_or_else(cancelled)?;
        if !call.may_show_prompt {
            return Err(PluginFailure::new(
                "permission_denied",
                "当前请求不能等待用户操作",
            ));
        }
        if waiting {
            if call.user_wait.is_some() {
                return Ok(());
            }
            if let Some(budget) = call.budget.as_ref() {
                if budget.is_expired(tokio::time::Instant::now()) {
                    return Err(PluginFailure::new("timeout", "插件请求超时"));
                }
                call.user_wait = Some(budget.pause_interactive());
            }
        } else if let Some(pause) = call.user_wait.take() {
            drop(pause);
        }
        Ok(())
    }

    fn cancel(&self, instance: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending
                .calls
                .retain(|_, call| call.owner.instance != instance);
        }
        self.router.handles().clear_instance(instance);
    }
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ManifestView {
    manifest: Value,
    digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_documents: Option<Value>,
    grants: Vec<Grant>,
}

pub(super) struct Owner {
    pub(super) id: String,
    pub(super) version: String,
    digest: String,
    pub(super) instance: String,
    /// Logical permission & registration generation preserved across idle
    /// cold-shrink -> cold-restart cycles while identity & grants stay unchanged.
    pub(super) instance_generation: u64,
    account: String,
    manifest: Value,
    grants: Vec<Grant>,
    blob_identity: Option<BlobIdentity>,
    pub(super) active: AtomicBool,
    authority_expires_at: AtomicU64,
    authority_epoch: u64,
    last_activity: Mutex<Instant>,
    active_subscriptions: Mutex<std::collections::HashSet<String>>,
    /// Dynamic-only (undeclared / legacy v1) extension providers bound to this
    /// live runtime instance. Declared v2 providers cold-wake transparently on
    /// demand and therefore do not pin the worker in memory.
    active_dynamic_providers: Mutex<HashMap<String, Option<String>>>,
}

pub(super) struct Instance {
    pub(super) owner: Arc<Owner>,
    pub(super) runtime: PluginRuntime,
    pub(super) opened_pages: Mutex<std::collections::HashSet<String>>,
}

impl Instance {
    pub(super) fn last_activity(&self) -> Instant {
        self.owner.last_activity().max(self.runtime.last_activity())
    }

    pub(super) fn touch_activity(&self) {
        self.owner.touch_activity();
        self.runtime.touch_activity();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct HibernatedInstance {
    pub(super) id: String,
    pub(super) version: String,
    pub(super) digest: String,
    pub(super) instance_generation: u64,
    pub(super) account: String,
    pub(super) grants: Vec<Grant>,
    pub(super) authority_epoch: u64,
    pub(super) hibernated_at: Instant,
}

impl HibernatedInstance {
    fn from_owner(owner: &Owner, hibernated_at: Instant) -> Self {
        Self {
            id: owner.id.clone(),
            version: owner.version.clone(),
            digest: owner.digest.clone(),
            instance_generation: owner.instance_generation,
            account: owner.account.clone(),
            grants: owner.grants.clone(),
            authority_epoch: owner.authority_epoch,
            hibernated_at,
        }
    }

    fn matches_activation(
        &self,
        id: &str,
        version: &str,
        digest: &str,
        grants: &[Grant],
        account: &str,
        authority_epoch: u64,
    ) -> bool {
        self.id == id
            && self.version == version
            && self.digest == digest
            && self.grants == grants
            && self.account == account
            && self.authority_epoch == authority_epoch
    }

    fn matches_plugin(&self, plugin: &ExecutablePlugin) -> bool {
        self.id == plugin.manifest.id
            && self.version == plugin.manifest.version.to_string()
            && self.digest == plugin.digest
            && self.grants == plugin.grants
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct ActivitySnapshot {
    pub(super) in_flight_rpcs: usize,
    pub(super) active_views: usize,
    pub(super) active_timers: usize,
    pub(super) active_subscriptions: usize,
    pub(super) active_dynamic_providers: usize,
    pub(super) has_registered_mcp_tools: bool,
}

impl ActivitySnapshot {
    pub(super) fn is_idle_candidate(&self) -> bool {
        self.in_flight_rpcs == 0
            && self.active_views == 0
            && self.active_timers == 0
            && self.active_subscriptions == 0
            && self.active_dynamic_providers == 0
            && !self.has_registered_mcp_tools
    }
}

#[cfg(test)]
#[derive(Default)]
struct ReuseMetrics {
    source_copies: AtomicUsize,
    reuse_hits: AtomicUsize,
    fast_reuses: AtomicUsize,
    reuse_rejections: AtomicUsize,
}

struct PreparedActivation {
    version: String,
    digest: String,
    manifest: Value,
    grants: Vec<Grant>,
    blob_identity: Option<BlobIdentity>,
    authority_epoch: u64,
    authority_expires_at: u64,
    source: String,
    inspect_hooks: bool,
}

enum ActivationPlan {
    Reuse(Arc<Instance>),
    Start(PreparedActivation),
}

struct ActivationTarget<'a> {
    plugin: &'a ExecutablePlugin,
    account: &'a str,
    generation: u64,
    registry: &'a PluginRegistry,
}

pub struct PluginHost {
    instances: AsyncMutex<HashMap<String, Arc<Instance>>>,
    hibernated: Mutex<HashMap<String, HibernatedInstance>>,
    next_instance_generation: AtomicU64,
    idle_timeout: Mutex<Duration>,
    reaper_running: AtomicBool,
    reaper_wake: Arc<tokio::sync::Notify>,
    publication_monitor: AtomicBool,
    starting: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    generation: watch::Sender<u64>,
    safe_mode: Mutex<Option<bool>>,
    exit_phase: AtomicU8,
    faults: Mutex<Faults>,
    samples: Mutex<DiagnosticSamples>,
    pub(super) bridge: Arc<FrontendBridge>,
    waits: Arc<WaitRegistry>,
    pub(super) pages: super::plugin_pages::PluginPages,
    tools: Arc<ToolRegistry>,
    dispatches: Arc<DispatchCancellation>,
    mcp_grants: Arc<McpGrants>,
    #[cfg(test)]
    reuse_metrics: ReuseMetrics,
}

impl Default for PluginHost {
    fn default() -> Self {
        Self {
            instances: AsyncMutex::default(),
            hibernated: Mutex::default(),
            next_instance_generation: AtomicU64::new(1),
            idle_timeout: Mutex::new(configured_idle_timeout()),
            reaper_running: AtomicBool::new(false),
            reaper_wake: Arc::new(tokio::sync::Notify::new()),
            publication_monitor: AtomicBool::new(false),
            starting: Mutex::default(),
            generation: watch::Sender::default(),
            safe_mode: Mutex::default(),
            exit_phase: AtomicU8::new(0),
            faults: Mutex::default(),
            samples: Mutex::default(),
            bridge: Arc::default(),
            waits: Arc::default(),
            pages: super::plugin_pages::PluginPages::default(),
            tools: Arc::default(),
            dispatches: Arc::default(),
            mcp_grants: Arc::default(),
            #[cfg(test)]
            reuse_metrics: ReuseMetrics::default(),
        }
    }
}

struct ProviderCaller {
    owner: Arc<Owner>,
    task: WaitTask,
}

impl PluginHost {
    /// The host tool registry. The MCP transport and the plugin runtime
    /// registration path (MCP-03/04) share this one instance, so `tools/list`
    /// and lifecycle removals always observe the same state.
    pub(crate) fn tools(&self) -> Arc<ToolRegistry> {
        self.tools.clone()
    }

    pub(super) fn cancel_page_jobs(&self, plugin: &str, page: &str) {
        self.dispatches.cancel_page(plugin, page);
    }

    /// Activation can register tools before an Instance exists. Both failed
    /// starts and normal stops must invalidate the owner before taking the
    /// registry lock so an in-flight registration cannot outlive cleanup.
    fn deactivate_owner(&self, owner: &Owner) {
        owner.active.store(false, Ordering::Release);
        self.tools.unregister_instance(&owner.id, &owner.instance);
        self.bridge.cancel(&owner.instance);
        self.waits.clear_instance(&owner.instance);
    }

    /// The running-instance grants snapshot the MCP policy layer reads.
    pub(crate) fn mcp_grants(&self) -> Arc<McpGrants> {
        self.mcp_grants.clone()
    }

    /// Drops every generation of a plugin before a fresh instance starts, so a
    /// crashed generation cannot leave callable tools behind.
    fn release_stale_tools(&self, id: &str) {
        self.tools.unregister_plugin(id);
    }

    fn idle_timeout(&self) -> Duration {
        self.idle_timeout
            .lock()
            .map(|timeout| *timeout)
            .unwrap_or(DEFAULT_IDLE_TIMEOUT)
    }

    #[cfg(test)]
    pub(super) fn set_idle_timeout(&self, timeout: Duration) {
        if let Ok(mut slot) = self.idle_timeout.lock() {
            *slot = timeout;
        }
        self.reaper_wake.notify_one();
    }

    #[cfg(test)]
    pub(super) fn reaper_running(&self) -> bool {
        self.reaper_running.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub(super) fn hibernated_entry(&self, id: &str) -> Option<HibernatedInstance> {
        self.hibernated
            .lock()
            .ok()
            .and_then(|map| map.get(id).cloned())
    }

    fn is_starting(&self, id: &str) -> bool {
        self.starting
            .lock()
            .ok()
            .is_some_and(|map| map.get(id).and_then(Weak::upgrade).is_some())
    }

    fn clear_hibernated(&self, id: &str) {
        if let Ok(mut hibernated) = self.hibernated.lock() {
            hibernated.remove(id);
        }
    }

    fn clear_all_hibernated(&self) {
        if let Ok(mut hibernated) = self.hibernated.lock() {
            hibernated.clear();
        }
    }

    fn allocate_instance_generation(
        &self,
        id: &str,
        version: &str,
        digest: &str,
        grants: &[Grant],
        account: &str,
        authority_epoch: u64,
    ) -> u64 {
        if let Ok(mut hibernated) = self.hibernated.lock()
            && let Some(entry) = hibernated.remove(id)
            && entry.matches_activation(id, version, digest, grants, account, authority_epoch)
        {
            return entry.instance_generation;
        }
        self.next_instance_generation.fetch_add(1, Ordering::AcqRel)
    }

    pub(super) fn activity_snapshot(
        &self,
        instance: &Instance,
        desktop_windows: usize,
    ) -> ActivitySnapshot {
        ActivitySnapshot {
            in_flight_rpcs: instance.runtime.in_flight_rpcs()
                + self.bridge.in_flight(&instance.owner.instance)
                + self.dispatches.active_for_plugin(&instance.owner.id),
            active_views: instance.runtime.active_standard_views()
                + self
                    .pages
                    .active_count_for_instance(&instance.owner.instance)
                + desktop_windows,
            active_timers: instance.runtime.active_timers(),
            active_subscriptions: instance.owner.active_subscription_count(),
            active_dynamic_providers: instance.owner.active_dynamic_provider_count(),
            has_registered_mcp_tools: self
                .tools
                .has_instance_tools(&instance.owner.id, &instance.owner.instance),
        }
    }

    /// Gracefully shuts down one idle worker while preserving its logical
    /// registration & permission generation in `self.hibernated`.
    /// Emits `HIBERNATED_EVENT` (not `STOPPED_EVENT`) so the frontend disposes
    /// only the dead runtime UUID's `PluginSession` while preserving published
    /// Explore slots and declared provider registrations.
    fn hibernate_instance(
        &self,
        app: &AppHandle,
        instance: &Arc<Instance>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        let owner = &instance.owner;
        self.deactivate_owner(owner);
        if let Some(leases) = app.try_state::<super::plugin_io::FileLeases>() {
            leases.revoke_instance(&owner.instance);
        }
        self.pages.close_instance(&owner.instance);
        instance
            .runtime
            .begin_deactivation(StopReason::Idle.as_str());
        let _ = app.emit_to("main", HIBERNATED_EVENT, &owner.instance);
        let instance = instance.clone();
        tauri::async_runtime::spawn(async move { instance.runtime.finish_deactivation().await })
    }

    async fn sweep_idle_with<R>(
        &self,
        now: Instant,
        desktop_windows: impl Fn(&str) -> usize,
        mut on_hibernate: impl FnMut(&Arc<Instance>) -> R,
    ) -> (Option<Duration>, Vec<R>) {
        let timeout = self.idle_timeout();
        let mut instances = self.instances.lock().await;
        if instances.is_empty() {
            return (None, Vec::new());
        }
        let mut next_wait = timeout;
        let mut to_hibernate = Vec::new();
        for (id, instance) in instances.iter() {
            if !instance.runtime.is_running() {
                continue;
            }
            if self.is_starting(id) {
                continue;
            }
            let snapshot =
                self.activity_snapshot(instance, desktop_windows(&instance.owner.instance));
            if !snapshot.is_idle_candidate() {
                continue;
            }
            let elapsed = now.saturating_duration_since(instance.last_activity());
            if elapsed >= timeout {
                to_hibernate.push(id.clone());
            } else {
                next_wait = next_wait.min(timeout - elapsed);
            }
        }
        let mut handles = Vec::with_capacity(to_hibernate.len());
        for id in to_hibernate {
            if let Some(instance) = instances.remove(&id) {
                if let Ok(mut hibernated) = self.hibernated.lock() {
                    hibernated.insert(id, HibernatedInstance::from_owner(&instance.owner, now));
                }
                handles.push(on_hibernate(&instance));
            }
        }
        let remaining = if instances.is_empty() {
            None
        } else {
            Some(next_wait)
        };
        (remaining, handles)
    }

    async fn sweep_idle_instances(
        &self,
        app: &AppHandle,
        now: Instant,
    ) -> (Option<Duration>, Vec<tauri::async_runtime::JoinHandle<()>>) {
        #[cfg(desktop)]
        let desktop_windows =
            |instance: &str| super::plugin_window::active_count_for_instance(app, instance);
        #[cfg(not(desktop))]
        let desktop_windows = |_instance: &str| 0usize;
        self.sweep_idle_with(now, desktop_windows, |instance| {
            self.hibernate_instance(app, instance)
        })
        .await
    }

    async fn run_idle_reaper_loop<F, Fut>(&self, mut sweep: F)
    where
        F: FnMut(Instant) -> Fut,
        Fut: std::future::Future<Output = Option<Duration>>,
    {
        loop {
            if self.exit_phase.load(Ordering::Acquire) != 0 {
                self.reaper_running.store(false, Ordering::Release);
                break;
            }
            let next_wait = sweep(Instant::now()).await;
            let Some(delay) = next_wait else {
                self.reaper_running.store(false, Ordering::Release);
                // Close lost-wakeup window if a worker inserted concurrently.
                let has_live = !self.instances.lock().await.is_empty();
                if has_live
                    && self
                        .reaper_running
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                {
                    continue;
                }
                break;
            };
            let sleep_for = delay.max(Duration::from_millis(10));
            tokio::select! {
                _ = tokio::time::sleep(sleep_for) => {}
                _ = self.reaper_wake.notified() => {}
            }
        }
    }

    /// Spawns the on-demand idle reaper ONLY while at least one live worker
    /// exists. When the last worker is hibernated or stopped, the task exits
    /// cleanly so 0 live workers incur 0 idle timer/polling overhead (#394).
    fn ensure_idle_reaper(&self, app: &AppHandle) {
        if self.exit_phase.load(Ordering::Acquire) != 0 {
            return;
        }
        if self
            .reaper_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            self.reaper_wake.notify_one();
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let host = app.state::<PluginHost>();
            host.run_idle_reaper_loop(|now| {
                let app = app.clone();
                async move {
                    let host = app.state::<PluginHost>();
                    let (next_wait, handles) = host.sweep_idle_instances(&app, now).await;
                    if !handles.is_empty() {
                        futures_util::future::join_all(handles).await;
                    }
                    next_wait
                }
            })
            .await;
        });
    }

    pub(super) fn monitor_publication(&self, app: &AppHandle) {
        if self.publication_monitor.swap(true, Ordering::AcqRel) {
            return;
        }
        let app = app.clone();
        let registry = app.state::<PluginRegistry>();
        let mut changes = registry.desktop_authority_changes();
        let mut prior_epoch = registry.executable_epoch_stamp();
        tauri::async_runtime::spawn(async move {
            let host = app.state::<PluginHost>();
            let registry = app.state::<PluginRegistry>();
            let mut prior_usable = true;
            while host.exit_phase.load(Ordering::Acquire) == 0 {
                let publication_changed = changes.has_changed().unwrap_or(false);
                if publication_changed {
                    changes.borrow_and_update();
                }
                let epoch = registry.executable_epoch_stamp();
                let expires_at = registry.executable_catalog_expires_at();
                if (expires_at.is_none() && prior_usable) || prior_epoch != epoch {
                    host.stop_instances(&app, StopReason::CatalogUnavailable)
                        .await;
                    if expires_at.is_none() {
                        registry.remember_desktop_expiry().await;
                    }
                }
                if let Some(due) = expires_at
                    && publication_changed
                {
                    let _ = host
                        .reconcile_publication_instances(&app, &registry, Some(due))
                        .await;
                    #[cfg(desktop)]
                    super::plugin_window::recheck_authorized(&app).await;
                }
                prior_epoch = epoch;
                prior_usable = expires_at.is_some();
                let delay = expires_at
                    .zip(registry.executable_authority_time())
                    .map(|(due, now)| Duration::from_secs(due).saturating_sub(now))
                    .unwrap_or(CLOCK_RECHECK_INTERVAL)
                    .min(CLOCK_RECHECK_INTERVAL);
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    change = changes.changed() => {
                        if change.is_err() {
                            break;
                        }
                        changes.mark_changed();
                    }
                }
            }
        });
    }

    pub(super) fn safe_mode(&self, app: &AppHandle) -> Result<bool, PluginFailure> {
        let mut cached = self.safe_mode.lock().map_err(|_| internal())?;
        if let Some(enabled) = *cached {
            return Ok(enabled);
        }
        let enabled = safe_mode_path(app)?.try_exists().map_err(|_| internal())?;
        *cached = Some(enabled);
        Ok(enabled)
    }

    fn invalidate(&self) {
        self.dispatches.cancel_all();
        self.waits.clear_all();
        self.generation
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    pub(super) fn generation(&self) -> watch::Receiver<u64> {
        self.generation.subscribe()
    }

    pub(super) async fn reload_device(&self, app: &AppHandle, id: &str) {
        self.clear_hibernated(id);
        let emptied = {
            let mut instances = self.instances.lock().await;
            if let Some(instance) = instances.remove(id) {
                self.stop_instance(app, &instance, StopReason::Updated);
            }
            instances.is_empty()
        };
        if emptied {
            self.reaper_wake.notify_one();
        }
        super::plugins::release_plugin_windows(app, id);
    }
    fn record_fault(&self, id: &str, digest: &str) {
        if let Ok(mut faults) = self.faults.lock() {
            faults.record(id, digest, Instant::now());
        }
    }

    fn cooling_down(&self, id: &str, digest: &str) -> Result<bool, PluginFailure> {
        let mut faults = self.faults.lock().map_err(|_| internal())?;
        Ok(faults.cooling_down(id, digest, Instant::now()))
    }

    pub(super) fn pending_owner(
        &self,
        request: &str,
        method: &str,
    ) -> Result<Arc<Owner>, PluginFailure> {
        self.pending_owner_any(request, &[method])
    }

    pub(super) fn pending_owner_any(
        &self,
        request: &str,
        methods: &[&str],
    ) -> Result<Arc<Owner>, PluginFailure> {
        self.bridge
            .pending
            .lock()
            .map_err(|_| internal())?
            .calls
            .get(request)
            .filter(|pending| {
                methods.contains(&pending.method.as_str())
                    && pending.owner.active.load(Ordering::Acquire)
            })
            .map(|pending| pending.owner.clone())
            .ok_or_else(cancelled)
    }

    /// Claims a pending request for a state-changing legacy IPC command. The
    /// same request and method can execute at most once even if the frontend
    /// retries the invoke before the completion arrives.
    pub(super) fn claim_pending_owner(
        &self,
        request: &str,
        method: &str,
    ) -> Result<Arc<Owner>, PluginFailure> {
        let mut pending = self.bridge.pending.lock().map_err(|_| internal())?;
        let call = pending.calls.get_mut(request).ok_or_else(cancelled)?;
        if call.method != method
            || !call.owner.active.load(Ordering::Acquire)
            || call.claimed
            || *call.cancelled.borrow()
        {
            return Err(cancelled());
        }
        if call
            .budget
            .as_ref()
            .is_some_and(|budget| budget.is_expired(tokio::time::Instant::now()))
        {
            return Err(PluginFailure::new("timeout", "插件请求超时"));
        }
        call.claimed = true;
        Ok(call.owner.clone())
    }

    /// Snapshots claim, real cancellation and budget state for a claimed
    /// legacy Blob command. The pending lock is released before the budget
    /// lock is taken so the lock order stays one-way.
    pub(super) fn pending_owner_state(
        &self,
        request: &str,
        method: &str,
        owner: &Arc<Owner>,
    ) -> PendingOwnerState {
        let snapshot = self
            .bridge
            .pending
            .lock()
            .map(|pending| {
                pending.calls.get(request).map(|call| {
                    let claimed_current = call.method == method
                        && call.claimed
                        && call.owner.active.load(Ordering::Acquire)
                        && Arc::ptr_eq(&call.owner, owner);
                    (
                        claimed_current,
                        *call.cancelled.borrow(),
                        call.budget.clone(),
                    )
                })
            })
            .ok()
            .flatten();
        let Some((claimed_current, cancelled, budget)) = snapshot else {
            return PendingOwnerState::default();
        };
        PendingOwnerState {
            claimed_current,
            cancelled,
            budget_expired: budget
                .is_some_and(|budget| budget.is_expired(tokio::time::Instant::now())),
        }
    }

    #[cfg(test)]
    pub(super) fn set_blob_direct_debug(&self, enabled: bool) {
        self.bridge.set_blob_direct_debug(enabled);
    }

    #[cfg(test)]
    pub(super) fn blob_direct_debug(&self) -> bool {
        self.bridge.blob_direct_debug()
    }

    fn provider_caller(
        &self,
        request: &str,
        provider: &str,
        contract: &str,
        account: &str,
    ) -> Result<ProviderCaller, PluginFailure> {
        let pending = self.bridge.pending.lock().map_err(|_| internal())?;
        let call = pending
            .calls
            .get(request)
            .filter(|call| {
                call.method == "extensions.call" && call.owner.active.load(Ordering::Acquire)
            })
            .ok_or_else(cancelled)?;
        if call.from_provider || call.owner.id == provider {
            return Err(PluginFailure::new("conflict", "插件不能递归调用扩展接口"));
        }
        if call.owner.account() != account
            || !providers::permits(
                &call.owner.grants,
                "extensions.call",
                contract,
                Some(provider),
            )
        {
            return Err(PluginFailure::new("permission_denied", "超出调用授权范围"));
        }
        Ok(ProviderCaller {
            owner: call.owner.clone(),
            task: WaitTask {
                instance: call.owner.instance.clone(),
                task: call.task.clone(),
            },
        })
    }

    pub(super) fn prompted_owner(
        &self,
        request: &str,
        methods: &[&str],
    ) -> Result<Arc<Owner>, PluginFailure> {
        self.bridge
            .pending
            .lock()
            .map_err(|_| internal())?
            .calls
            .get(request)
            .filter(|pending| {
                pending.may_show_prompt
                    && methods.contains(&pending.method.as_str())
                    && pending.owner.active.load(Ordering::Acquire)
            })
            .map(|pending| pending.owner.clone())
            .ok_or_else(cancelled)
    }

    pub(super) async fn page_owner(&self, instance: &str) -> Result<Arc<Instance>, PluginFailure> {
        let instances = self.instances.lock().await;
        let found = instances
            .values()
            .find(|current| {
                current.owner.instance == instance
                    && current.owner.active.load(Ordering::Acquire)
                    && current.runtime.is_running()
            })
            .cloned()
            .ok_or_else(cancelled)?;
        found.touch_activity();
        Ok(found)
    }

    /// Runs one MCP tool call in the plugin that owns it.
    ///
    /// The instance is resolved at call time and its generation is re-checked
    /// right before dispatch and after the result, so a call that started
    /// before a stop, update or account switch cannot reach or return from the
    /// next generation. Cancellation returns immediately and the late plugin
    /// result is dropped by the runtime.
    pub(super) async fn invoke_tool(
        &self,
        app: &AppHandle,
        tool: RegisteredTool,
        input: Value,
        session: AuthorizedSession,
        cancellation: CancellationToken,
    ) -> Result<Value, PluginFailure> {
        let (plugin_id, registered_instance) = match tool.owner() {
            ToolOwner::Plugin { id, instance } => (id.clone(), instance.clone()),
            ToolOwner::Builtin => {
                return Err(PluginFailure::new("invalid_argument", "MCP 工具不属于插件"));
            }
        };
        let name = tool.name().to_owned();
        let registered = || {
            self.tools()
                .get(&name)
                .is_some_and(|current| current.same_registration(&tool))
        };
        let instance = {
            let instances = self.instances.lock().await;
            instances
                .get(&plugin_id)
                .filter(|instance| {
                    instance.owner.active.load(Ordering::Acquire)
                        && instance.runtime.is_running()
                        && instance.owner.instance == registered_instance
                })
                .cloned()
        }
        .ok_or_else(|| PluginFailure::new("not_found", "插件实例未运行"))?;
        // The instance can be current for a different login than the one
        // authorized before the request waited in the transport queue.
        require_tool_session(&session, &instance.owner.account)?;
        if !instance.owner.is_current(app).await? {
            return Err(PluginFailure::new("stale_context", "插件实例已失效"));
        }
        if !registered() {
            return Err(PluginFailure::new("stale_context", "插件工具注册已失效"));
        }
        let owner = instance.owner.clone();
        let result = tokio::select! {
            biased;
            _ = cancellation.cancelled() => {
                return Err(PluginFailure::new("cancelled", "MCP 调用已取消"));
            }
            result = instance.runtime.invoke("tool", json!({"name": name, "input": input})) => result,
        };
        let current = owner.is_current(app).await?;
        if !current || !registered() {
            return Err(PluginFailure::new("stale_context", "插件实例已失效"));
        }
        result
    }

    async fn reconcile(
        &self,
        app: &AppHandle,
        plugins: &[ExecutablePlugin],
    ) -> Result<bool, PluginFailure> {
        let verified: HashMap<_, _> = plugins
            .iter()
            .map(|plugin| (plugin.manifest.id.as_str(), plugin))
            .collect();
        let mut instances = self.instances.lock().await;
        if self.safe_mode(app)? {
            return Ok(false);
        }
        let registry = app.state::<PluginRegistry>();
        instances.retain(|id, instance| {
            let owner = &instance.owner;
            let keep = instance.runtime.is_running()
                && verified
                    .get(id.as_str())
                    .is_some_and(|plugin| owner.matches_plugin(plugin));
            if !keep {
                let reason = match verified.get(id.as_str()) {
                    Some(plugin) if owner.digest != plugin.digest => StopReason::Updated,
                    Some(_) => StopReason::PermissionChanged,
                    None if registry.executable_revoked(id, &owner.version) => StopReason::Revoked,
                    None => StopReason::Disabled,
                };
                self.stop_instance(app, instance, reason);
            }
            keep
        });
        let emptied = instances.is_empty();
        drop(instances);
        let mut pruned_hibernated = Vec::new();
        if let Ok(mut hibernated) = self.hibernated.lock() {
            hibernated.retain(|id, entry| {
                let keep = verified
                    .get(id.as_str())
                    .is_some_and(|plugin| entry.matches_plugin(plugin));
                if !keep {
                    pruned_hibernated.push(id.clone());
                }
                keep
            });
        }
        for id in pruned_hibernated {
            self.mcp_grants.remove(&id);
        }
        if emptied {
            self.reaper_wake.notify_one();
        }
        Ok(true)
    }

    fn stop_instance(
        &self,
        app: &AppHandle,
        instance: &Arc<Instance>,
        reason: StopReason,
    ) -> tauri::async_runtime::JoinHandle<()> {
        let owner = &instance.owner;
        let failure = match reason {
            StopReason::Disabled | StopReason::Revoked | StopReason::SafeMode => {
                PluginFailure::new("permission_denied", "插件已停用")
            }
            StopReason::Shutdown | StopReason::Idle => {
                PluginFailure::new("cancelled", "插件实例已停止")
            }
            StopReason::Updated
            | StopReason::PermissionChanged
            | StopReason::AccountChanged
            | StopReason::CatalogUnavailable => {
                PluginFailure::new("stale_context", "插件运行上下文已变更")
            }
        };
        self.dispatches.invalidate_plugin(&owner.id, failure);
        // Invalidate `owner.active` before releasing windows so a concurrent
        // `window.create` acquiring the windows lock afterwards cannot register.
        self.deactivate_owner(owner);
        if let Some(leases) = app.try_state::<super::plugin_io::FileLeases>() {
            leases.revoke_instance(&owner.instance);
        }
        #[cfg(desktop)]
        {
            super::plugin_window::release_instance(app, &owner.instance);
            super::plugin_window::release_plugin_effect(app, &owner.id);
        }
        self.mcp_grants.remove(&owner.id);
        self.pages.close_instance(&owner.instance);
        app.state::<PluginRegistry>().clear_verified_packages();
        instance.runtime.begin_deactivation(reason.as_str());
        let _ = app.emit_to("main", STOPPED_EVENT, &owner.instance);
        let instance = instance.clone();
        tauri::async_runtime::spawn(async move { instance.runtime.finish_deactivation().await })
    }

    async fn reconcile_publication_instances_with<R>(
        &self,
        registry: &PluginRegistry,
        due: Option<u64>,
        mut stop: impl FnMut(&Arc<Instance>, StopReason) -> R,
    ) -> Vec<R> {
        let candidates: Vec<(String, Arc<Owner>)> = {
            let instances = self.instances.lock().await;
            instances
                .iter()
                .map(|(id, instance)| (id.clone(), instance.owner.clone()))
                .collect()
        };
        let mut status = HashMap::with_capacity(candidates.len());
        for (id, owner) in candidates {
            let release_ok =
                registry.executable_release_authorized(&id, &owner.version, &owner.digest);
            let active_ok = release_ok
                && registry
                    .is_active_executable(&id, &owner.digest, &owner.grants)
                    .await;
            status.insert(owner.instance.clone(), (release_ok, active_ok));
        }
        let mut stops = Vec::new();
        let mut instances = self.instances.lock().await;
        instances.retain(|id, instance| {
            let owner = &instance.owner;
            let (release_ok, active_ok) =
                status.get(&owner.instance).copied().unwrap_or_else(|| {
                    let ok =
                        registry.executable_release_authorized(id, &owner.version, &owner.digest);
                    (ok, ok)
                });
            if !active_ok {
                let reason = if !release_ok || registry.executable_revoked(id, &owner.version) {
                    StopReason::Revoked
                } else {
                    StopReason::Disabled
                };
                stops.push(stop(instance, reason));
            } else if let Some(due) = due {
                owner.authority_expires_at.store(due, Ordering::Release);
            }
            active_ok
        });
        let emptied = instances.is_empty();
        drop(instances);
        if emptied {
            self.reaper_wake.notify_one();
        }
        let hibernated_ids: Vec<(String, String, String, Vec<Grant>)> = self
            .hibernated
            .lock()
            .map(|map| {
                map.values()
                    .map(|entry| {
                        (
                            entry.id.clone(),
                            entry.version.clone(),
                            entry.digest.clone(),
                            entry.grants.clone(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mut invalid_hibernated = Vec::new();
        for (id, version, digest, grants) in hibernated_ids {
            let release_ok = registry.executable_release_authorized(&id, &version, &digest);
            let active_ok =
                release_ok && registry.is_active_executable(&id, &digest, &grants).await;
            if !active_ok {
                invalid_hibernated.push(id);
            }
        }
        if !invalid_hibernated.is_empty() {
            if let Ok(mut hibernated) = self.hibernated.lock() {
                for id in &invalid_hibernated {
                    hibernated.remove(id);
                }
            }
            for id in invalid_hibernated {
                self.mcp_grants.remove(&id);
            }
        }
        stops
    }

    async fn reconcile_publication_instances(
        &self,
        app: &AppHandle,
        registry: &PluginRegistry,
        due: Option<u64>,
    ) -> Vec<tauri::async_runtime::JoinHandle<()>> {
        self.reconcile_publication_instances_with(registry, due, |instance, reason| {
            self.stop_instance(app, instance, reason)
        })
        .await
    }

    async fn stop_instances(&self, app: &AppHandle, reason: StopReason) {
        app.state::<PluginRegistry>().clear_verified_packages();
        self.clear_all_hibernated();
        self.invalidate();
        let stops = self
            .instances
            .lock()
            .await
            .drain()
            .map(|(_, instance)| self.stop_instance(app, &instance, reason))
            .collect::<Vec<_>>();
        self.reaper_wake.notify_one();
        futures_util::future::join_all(stops).await;
        #[cfg(desktop)]
        super::plugin_window::release_all(app);
    }

    #[cfg(all(
        feature = "plugin-testbed",
        any(target_os = "windows", target_os = "android")
    ))]
    pub(crate) async fn stop_plugin_for_testbed(&self, app: &AppHandle, id: &str, revoked: bool) {
        self.clear_hibernated(id);
        let removed = self.instances.lock().await.remove(id);
        if let Some(instance) = removed {
            let reason = if revoked {
                StopReason::Revoked
            } else {
                StopReason::Disabled
            };
            let _ = self.stop_instance(app, &instance, reason).await;
        }
    }

    #[cfg(all(
        feature = "plugin-testbed",
        any(target_os = "windows", target_os = "android")
    ))]
    pub(crate) async fn reconcile_authority_for_testbed(&self, app: &AppHandle) {
        let registry = app.state::<PluginRegistry>();
        let due = registry.executable_catalog_expires_at();
        if due.is_none() {
            self.stop_instances(app, StopReason::CatalogUnavailable)
                .await;
            return;
        }
        let stops = self
            .reconcile_publication_instances(app, &registry, due)
            .await;
        futures_util::future::join_all(stops).await;
    }

    #[cfg(all(
        feature = "plugin-testbed",
        any(target_os = "windows", target_os = "android")
    ))]
    pub(crate) async fn stop_all_for_testbed(&self, app: &AppHandle) {
        self.stop_instances(app, StopReason::CatalogUnavailable)
            .await;
    }

    #[cfg(desktop)]
    pub(crate) fn defer_exit(
        &self,
        app: &AppHandle,
        code: Option<i32>,
        api: &tauri::ExitRequestApi,
    ) {
        if code == Some(tauri::RESTART_EXIT_CODE) || self.exit_phase.load(Ordering::Acquire) == 2 {
            return;
        }
        api.prevent_exit();
        if self
            .exit_phase
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let _ = crate::desktop_media::emit_action(app, "pause", 0.);
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let host = app.state::<PluginHost>();
                host.stop_instances(&app, StopReason::Shutdown).await;
                host.exit_phase.store(2, Ordering::Release);
                app.exit(code.unwrap_or_default());
            });
        }
    }

    async fn start(
        &self,
        app: &AppHandle,
        plugin: &ExecutablePlugin,
        account: String,
        activation: Value,
    ) -> Result<Arc<Instance>, PluginFailure> {
        let (activation, timeline_key) = take_activation_key(activation);
        let started = timeline_key
            .as_deref()
            .filter(|_| timeline_enabled(app))
            .map(|_| Instant::now());
        let result = self.start_inner(app, plugin, account, activation).await;
        if let (Some(key), Some(started)) = (timeline_key.as_deref(), started) {
            record_timeline(
                app,
                activation_wait_record(key, &plugin.manifest.id, started, result.as_ref().err()),
            );
        }
        result
    }

    async fn start_inner(
        &self,
        app: &AppHandle,
        plugin: &ExecutablePlugin,
        account: String,
        activation: Value,
    ) -> Result<Arc<Instance>, PluginFailure> {
        let id = &plugin.manifest.id;
        if self.exit_phase.load(Ordering::Acquire) != 0 {
            return Err(cancelled());
        }
        if self.safe_mode(app)? {
            return Err(PluginFailure::new("plugin_safe_mode", "插件安全模式已开启"));
        }
        let generation = *self.generation.borrow();
        let starting = {
            let mut starting = self.starting.lock().map_err(|_| internal())?;
            starting.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = starting.get(id).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(AsyncMutex::new(()));
                starting.insert(id.clone(), Arc::downgrade(&lock));
                lock
            }
        };
        let _start = starting.lock().await;
        let still_current = || {
            generation == *self.generation.borrow()
                && current_account(app).is_ok_and(|current| current == account)
        };
        if !still_current() {
            return Err(cancelled());
        }
        let registry = app.state::<PluginRegistry>();
        let installed = if registry
            .is_active_executable(id, &plugin.digest, &plugin.grants)
            .await
        {
            None
        } else {
            Some(registry.active_executable(id).await.ok_or_else(cancelled)?)
        };
        let plugin = installed.as_ref().unwrap_or(plugin);
        self.monitor_publication(app);
        if plugin.manifest.entry.is_none() {
            return Err(PluginFailure::new("unsupported", "主题包没有程序入口"));
        }
        let error = match self
            .start_active(app, plugin, &account, activation.clone(), generation)
            .await
        {
            Ok(instance) => return Ok(instance),
            Err(error) => error,
        };
        if !still_current() || !startup_failure_is_recoverable(&error) {
            return Err(error);
        }
        let database = app.state::<Database>();
        let Some(previous) = registry
            .recover_executable(id, &plugin.digest, &plugin.grants, || {
                if generation != *self.generation.borrow() {
                    return None;
                }
                super::plugin_storage::lock_storage_account(&database, &account).ok()
            })
            .await
        else {
            return Err(error);
        };
        let _ = app.emit_to(
            "main",
            RECOVERED_EVENT,
            json!({"plugin": id, "version": previous.manifest.version.to_string()}),
        );
        self.start_active(app, &previous, &account, activation, generation)
            .await
    }

    fn check_activation_identity(
        &self,
        plugin: &ExecutablePlugin,
        account: &str,
        generation: u64,
        registry: &PluginRegistry,
        read_account: impl Fn() -> Result<String, PluginFailure>,
        read_safe_mode: impl Fn() -> Result<bool, PluginFailure>,
    ) -> Result<(), PluginFailure> {
        if generation != *self.generation.borrow()
            || read_account()? != account
            || read_safe_mode()?
            || !registry.executable_release_authorized(
                &plugin.manifest.id,
                &plugin.manifest.version.to_string(),
                &plugin.digest,
            )
        {
            return Err(cancelled());
        }
        if self.cooling_down(&plugin.manifest.id, &plugin.digest)? {
            return Err(PluginFailure::new(
                "plugin_cooldown",
                "此插件多次异常退出，请稍后重试或恢复上一版本",
            ));
        }
        Ok(())
    }

    fn reusable_instance(
        &self,
        instances: &HashMap<String, Arc<Instance>>,
        plugin: &ExecutablePlugin,
        account: &str,
        registry: &PluginRegistry,
    ) -> Option<Arc<Instance>> {
        let current = instances.get(&plugin.manifest.id)?;
        if current.runtime.is_running()
            && current.owner.matches_plugin(plugin)
            && current.owner.authority_active_in(registry)
            && current.owner.account() == account
        {
            current.touch_activity();
            #[cfg(test)]
            self.reuse_metrics.reuse_hits.fetch_add(1, Ordering::AcqRel);
            Some(current.clone())
        } else {
            #[cfg(test)]
            self.reuse_metrics
                .reuse_rejections
                .fetch_add(1, Ordering::AcqRel);
            None
        }
    }

    fn prepare_activation(
        &self,
        plugin: &ExecutablePlugin,
        registry: &PluginRegistry,
    ) -> Result<PreparedActivation, PluginFailure> {
        let version = plugin.manifest.version.to_string();
        let digest = plugin.digest.clone();
        let inspect_hooks = plugin.manifest.console_inspect_hooks();
        let manifest = serde_json::to_value(&plugin.manifest).map_err(|_| internal())?;
        let grants = plugin.grants.clone();
        let blob_identity = registry.blob_identity(&plugin.manifest.id);
        let authority_epoch = registry.executable_epoch_stamp();
        let authority_expires_at = registry
            .executable_catalog_expires_at()
            .ok_or_else(cancelled)?;
        let entry = manifest
            .get("entry")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("unsupported", "主题包没有程序入口"))?;
        let source = plugin
            .asset(entry)
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .ok_or_else(|| PluginFailure::new("invalid_argument", "插件入口无效"))?
            .to_owned();
        #[cfg(test)]
        self.reuse_metrics
            .source_copies
            .fetch_add(1, Ordering::AcqRel);
        Ok(PreparedActivation {
            version,
            digest,
            manifest,
            grants,
            blob_identity,
            authority_epoch,
            authority_expires_at,
            source,
            inspect_hooks,
        })
    }

    async fn plan_activation(
        &self,
        target: ActivationTarget<'_>,
        read_account: impl Fn() -> Result<String, PluginFailure>,
        read_safe_mode: impl Fn() -> Result<bool, PluginFailure>,
        stop_stale: impl Fn(&Arc<Instance>, StopReason),
    ) -> Result<ActivationPlan, PluginFailure> {
        let ActivationTarget {
            plugin,
            account,
            generation,
            registry,
        } = target;
        self.check_activation_identity(
            plugin,
            account,
            generation,
            registry,
            &read_account,
            &read_safe_mode,
        )?;
        let accelerate = matches!(registry.page_acceleration(None), Ok(true));
        if accelerate {
            let hit = {
                let instances = self.instances.lock().await;
                // Identity, authority and cooldown may change while waiting for
                // the instance map; never reuse on checks made before the lock.
                self.check_activation_identity(
                    plugin,
                    account,
                    generation,
                    registry,
                    &read_account,
                    &read_safe_mode,
                )?;
                self.reusable_instance(&instances, plugin, account, registry)
            };
            if let Some(instance) = hit {
                #[cfg(test)]
                self.reuse_metrics
                    .fast_reuses
                    .fetch_add(1, Ordering::AcqRel);
                return Ok(ActivationPlan::Reuse(instance));
            }
        }
        let id = plugin.manifest.id.clone();
        let prepared = self.prepare_activation(plugin, registry)?;
        {
            let mut instances = self.instances.lock().await;
            // Re-check identity after every wait for the instance map, including
            // the copy-before-reuse path, so account, generation, safe mode or
            // authority changes cannot reuse a stale instance.
            self.check_activation_identity(
                plugin,
                account,
                generation,
                registry,
                &read_account,
                &read_safe_mode,
            )?;
            if let Some(current) = instances.get(&id) {
                if let Some(instance) =
                    self.reusable_instance(&instances, plugin, account, registry)
                {
                    return Ok(ActivationPlan::Reuse(instance));
                }
                let reason = if current.owner.account() != account {
                    StopReason::AccountChanged
                } else if current.owner.digest != plugin.digest {
                    StopReason::Updated
                } else {
                    StopReason::PermissionChanged
                };
                stop_stale(current, reason);
                instances.remove(&id);
            }
        }
        self.release_stale_tools(&id);
        Ok(ActivationPlan::Start(prepared))
    }

    async fn start_active(
        &self,
        app: &AppHandle,
        plugin: &ExecutablePlugin,
        account: &str,
        activation: Value,
        generation: u64,
    ) -> Result<Arc<Instance>, PluginFailure> {
        let registry = app.state::<PluginRegistry>();
        let plan = self
            .plan_activation(
                ActivationTarget {
                    plugin,
                    account,
                    generation,
                    registry: &registry,
                },
                || current_account(app),
                || self.safe_mode(app),
                |current, reason| {
                    self.stop_instance(app, current, reason);
                },
            )
            .await?;
        let PreparedActivation {
            version,
            digest,
            manifest,
            grants,
            blob_identity,
            authority_epoch,
            authority_expires_at,
            source,
            inspect_hooks,
        } = match plan {
            ActivationPlan::Reuse(instance) => return Ok(instance),
            ActivationPlan::Start(prepared) => prepared,
        };
        let id = plugin.manifest.id.clone();
        let granted: Vec<String> = grants.iter().map(|grant| grant.name.clone()).collect();
        let instance_generation = self.allocate_instance_generation(
            &id,
            &version,
            &digest,
            &grants,
            account,
            authority_epoch,
        );
        let owner = Arc::new(Owner {
            id: id.clone(),
            version: version.clone(),
            digest,
            instance: uuid::Uuid::new_v4().to_string(),
            instance_generation,
            account: account.to_owned(),
            manifest,
            grants,
            blob_identity,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(authority_expires_at),
            authority_epoch,
            last_activity: Mutex::new(Instant::now()),
            active_subscriptions: Mutex::default(),
            active_dynamic_providers: Mutex::default(),
        });
        let callback_owner = owner.clone();
        let bridge = self.bridge.clone();
        let handle = app.clone();
        let callback: HostCallback = Arc::new(move |call| {
            let owner = callback_owner.clone();
            let bridge = bridge.clone();
            let app = handle.clone();
            Box::pin(async move {
                let host = app.state::<PluginHost>();
                if generation != *host.generation.borrow() {
                    return Err(cancelled());
                }
                let capture = super::plugin_device::capture(&app, &owner.id);
                let started = capture.as_ref().map(|_| Instant::now());
                let request=capture.as_ref().map(|_|json!({"method":call.method,"args":call.args,"operation":call.operation,"digest":owner.digest}));
                let result = bridge.call(&app, &owner, call).await;
                if let (Some(sink), Some(mut event)) = (capture, request) {
                    event["kind"] = json!("sdk");
                    event["durationMs"] = json!(started.map(|t| t.elapsed().as_millis()));
                    event["result"] = json!(result);
                    sink(event);
                }
                result
            })
        });
        let diagnostics_app = app.clone();
        let plugin_id = id.clone();
        let plugin_digest = owner.digest.clone();
        let observer: RuntimeObserver = Arc::new(move |operation, phase, duration, failure| {
            if matches!(phase, RuntimePhase::Exit)
                || matches!(phase, RuntimePhase::Activate)
                    && failure.is_some_and(startup_failure_is_recoverable)
            {
                diagnostics_app
                    .state::<PluginHost>()
                    .record_fault(&plugin_id, &plugin_digest);
            }
            let step = match phase {
                RuntimePhase::Activate => Step::PluginActivate,
                RuntimePhase::Queue => Step::PluginQueue,
                RuntimePhase::Execute => Step::PluginExecute,
                RuntimePhase::Capability => Step::PluginCapability,
                RuntimePhase::Deactivate => Step::PluginDeactivate,
                RuntimePhase::Exit => Step::PluginExit,
            };
            diagnostic_event(
                &diagnostics_app,
                operation,
                &plugin_id,
                &version,
                step,
                duration,
                failure,
            );
        });
        let mut changes = self.generation();
        let runtime = if *changes.borrow() != generation {
            Err(cancelled())
        } else {
            tokio::select! {
                biased;
                _ = changes.changed() => Err(cancelled()),
                runtime = PluginRuntime::start_observed(source, activation, callback, observer, inspect_hooks,super::plugin_device::capture(app,&owner.id)) => runtime,
            }
        };
        let verified = if runtime.is_ok() {
            app.state::<PluginRegistry>().active_executable(&id).await
        } else {
            None
        };
        let mut instances = self.instances.lock().await;
        let ready = runtime.and_then(|runtime| {
            if generation == *self.generation.borrow()
                && current_account(app)? == owner.account
                && owner.authority_active(app)
                && app.state::<PluginRegistry>().executable_release_authorized(
                    &id,
                    &owner.version,
                    &owner.digest,
                )
                && verified
                    .as_ref()
                    .is_some_and(|current| owner.matches_plugin(current))
            {
                Ok(runtime)
            } else {
                Err(cancelled())
            }
        });
        match ready {
            Ok(runtime) => {
                let sink_app = app.clone();
                runtime.configure_standard(
                    &id,
                    &owner.instance,
                    Arc::new(move |payload| {
                        let _ =
                            sink_app.emit_to("main", crate::plugin_runtime::DIRTY_EVENT, payload);
                    }),
                );
                let instance = Arc::new(Instance {
                    owner,
                    runtime,
                    opened_pages: Mutex::default(),
                });
                instances.insert(id.clone(), instance.clone());
                drop(instances);
                self.ensure_idle_reaper(app);
                self.mcp_grants.set(&id, &granted);
                let observed = instance.clone();
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    observed.runtime.closed().await;
                    let host = app.state::<PluginHost>();
                    let mut instances = host.instances.lock().await;
                    if instances
                        .get(&id)
                        .is_some_and(|current| Arc::ptr_eq(current, &observed))
                    {
                        instances.remove(&id);
                        host.stop_instance(&app, &observed, StopReason::Shutdown);
                        if instances.is_empty() {
                            host.reaper_wake.notify_one();
                        }
                    }
                });
                Ok(instance)
            }
            Err(error) => {
                self.deactivate_owner(&owner);
                let _ = app.emit_to("main", STOPPED_EVENT, &owner.instance);
                Err(error)
            }
        }
    }
}

fn startup_failure_is_recoverable(failure: &PluginFailure) -> bool {
    matches!(
        failure.code.as_str(),
        "internal" | "timeout" | "unsupported" | "invalid_argument" | "limit_exceeded"
    )
}

impl Owner {
    /// Whether this instance generation may still change host state. Cleared
    /// before its tools are released, so a registration that checks it under
    /// the registry lock cannot outlive the instance.
    pub(super) fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    pub(super) fn touch_activity(&self) {
        if let Ok(mut ts) = self.last_activity.lock() {
            *ts = Instant::now();
        }
    }

    pub(super) fn last_activity(&self) -> Instant {
        self.last_activity
            .lock()
            .map(|ts| *ts)
            .unwrap_or_else(|poison| *poison.into_inner())
    }

    pub(super) fn record_subscription(&self, event: &str) {
        if let Ok(mut subs) = self.active_subscriptions.lock() {
            subs.insert(event.to_owned());
        }
        self.touch_activity();
    }

    pub(super) fn remove_subscription(&self, event: &str) {
        if let Ok(mut subs) = self.active_subscriptions.lock() {
            subs.remove(event);
        }
        self.touch_activity();
    }

    pub(super) fn active_subscription_count(&self) -> usize {
        self.active_subscriptions
            .lock()
            .map(|subs| subs.len())
            .unwrap_or(0)
    }

    pub(super) fn is_declared_provider(
        &self,
        contract: &str,
        version: u64,
        id: Option<&str>,
    ) -> bool {
        if self.manifest.get("hostApiVersion").and_then(Value::as_u64) != Some(2) {
            return false;
        }
        self.manifest
            .pointer("/contributes/providers")
            .and_then(Value::as_array)
            .is_some_and(|providers| {
                providers.iter().any(|item| {
                    item.get("contract").and_then(Value::as_str) == Some(contract)
                        && item.get("version").and_then(Value::as_u64) == Some(version)
                        && (id.is_none() || item.get("id").and_then(Value::as_str) == id)
                })
            })
    }

    pub(super) fn record_dynamic_provider(&self, key: &str, id: Option<&str>) {
        if let Ok(mut providers) = self.active_dynamic_providers.lock() {
            providers.insert(key.to_owned(), id.map(str::to_owned));
        }
        self.touch_activity();
    }

    pub(super) fn remove_dynamic_provider(&self, target: &str) {
        if let Ok(mut providers) = self.active_dynamic_providers.lock()
            && providers.remove(target).is_none()
        {
            providers.retain(|_, id| id.as_deref() != Some(target));
        }
        self.touch_activity();
    }

    pub(super) fn active_dynamic_provider_count(&self) -> usize {
        self.active_dynamic_providers
            .lock()
            .map(|providers| providers.len())
            .unwrap_or(0)
    }

    pub(super) fn authority_active_in(&self, registry: &PluginRegistry) -> bool {
        self.active.load(Ordering::Acquire)
            && self.authority_epoch == registry.executable_epoch_stamp()
            && registry.executable_authority_time().is_some_and(|now| {
                now < Duration::from_secs(self.authority_expires_at.load(Ordering::Acquire))
            })
    }

    pub(super) fn authority_active(&self, app: &AppHandle) -> bool {
        self.authority_active_in(&app.state::<PluginRegistry>())
    }

    pub(super) fn report_page(
        &self,
        app: &AppHandle,
        operation: &str,
        started: Instant,
        failure: Option<&PluginFailure>,
    ) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginRender,
            started.elapsed(),
            failure,
        );
    }

    pub(super) fn report_package_check(&self, app: &AppHandle, operation: &str, elapsed: Duration) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginPackageCheck,
            elapsed,
            None,
        );
    }

    pub(super) fn report_page_skeleton(&self, app: &AppHandle, operation: &str, elapsed: Duration) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginPageSkeleton,
            elapsed,
            None,
        );
    }

    pub(super) fn report_page_stage(
        &self,
        app: &AppHandle,
        operation: &str,
        stage: PageStage,
        elapsed: Duration,
    ) {
        let step = match stage {
            PageStage::Created => Step::PluginPageCreated,
            PageStage::Loaded => Step::PluginPageLoaded,
            PageStage::Painted => Step::PluginPagePainted,
            PageStage::Visible => Step::PluginPageVisible,
            PageStage::Reopened => Step::PluginPageReopened,
            PageStage::Presented(_, _, true) => Step::PluginPageRestored,
            PageStage::Presented(_, _, false) => Step::PluginPagePresented,
        };
        diagnostic_event(app, operation, &self.id, &self.version, step, elapsed, None);
    }

    pub(super) fn allows_service_read(&self, route: &str, provider: Option<&str>) -> bool {
        let permits = |name: &str, field: &str, value: &str| {
            self.grants
                .iter()
                .find(|grant| grant.name == name)
                .and_then(|grant| grant.scope.as_ref())
                .and_then(|scope| scope[field].as_array())
                .is_some_and(|entries| entries.iter().any(|entry| entry.as_str() == Some(value)))
        };
        permits("accounts.request", "routes", route)
            && provider.is_none_or(|id| permits("accounts.connect", "providers", id))
    }

    pub(super) fn storage_identity(&self) -> (&str, &[Grant]) {
        (&self.digest, &self.grants)
    }

    /// The permissions this instance was granted. The MCP registration bridge
    /// re-checks them so a tool cannot borrow a permission the plugin lacks.
    pub(super) fn grants(&self) -> &[Grant] {
        &self.grants
    }

    /// Publisher identity captured when this instance started. Blob data
    /// recorded under a different publisher is not mounted.
    pub(super) fn blob_identity(&self) -> Option<&BlobIdentity> {
        self.blob_identity.as_ref()
    }

    pub(super) fn account(&self) -> &str {
        &self.account
    }

    pub(super) fn matches_plugin(&self, plugin: &ExecutablePlugin) -> bool {
        self.active.load(Ordering::Acquire)
            && self.id == plugin.manifest.id
            && self.version == plugin.manifest.version.to_string()
            && self.digest == plugin.digest
            && self.grants == plugin.grants
    }

    pub(super) async fn is_current(&self, app: &AppHandle) -> Result<bool, PluginFailure> {
        if !self.authority_active(app) || current_account(app)? != self.account {
            return Ok(false);
        }
        let registry = app.state::<PluginRegistry>();
        Ok(registry
            .is_active_executable(&self.id, &self.digest, &self.grants)
            .await
            && self.authority_active(app)
            && current_account(app)? == self.account)
    }
}

#[cfg(test)]
impl Owner {
    pub(super) fn test_fixture(
        id: &str,
        version: &str,
        digest: &str,
        account: &str,
        grants: Vec<Grant>,
        authority_epoch: u64,
        authority_expires_at: u64,
    ) -> Self {
        Self {
            id: id.into(),
            version: version.into(),
            digest: digest.into(),
            instance: uuid::Uuid::new_v4().to_string(),
            instance_generation: 1,
            account: account.into(),
            manifest: json!({}),
            grants,
            blob_identity: None,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(authority_expires_at),
            authority_epoch,
            last_activity: Mutex::new(Instant::now()),
            active_subscriptions: Mutex::default(),
            active_dynamic_providers: Mutex::default(),
        }
    }
}

pub(super) fn main_window(window: &WebviewWindow) -> Result<(), PluginFailure> {
    if window.label() != "main" {
        return Err(PluginFailure::new(
            "permission_denied",
            "此操作需要 BiliMusic 主窗口",
        ));
    }
    Ok(())
}

fn cancelled() -> PluginFailure {
    PluginFailure::new("cancelled", "插件操作已取消")
}
fn internal() -> PluginFailure {
    PluginFailure::new("internal", "插件宿主暂时不可用")
}
fn stale_context() -> PluginFailure {
    PluginFailure::new("stale_context", "插件、权限或实例已切换")
}

fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_json).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut ordered = serde_json::Map::new();
            for key in keys {
                if let Some(entry) = map.get(key) {
                    ordered.insert(key.clone(), canonicalize_json(entry));
                }
            }
            Value::Object(ordered)
        }
        _ => value.clone(),
    }
}

fn hash_utf8(value: &str) -> String {
    let mut h1: u32 = 0x811c_9dc5;
    let mut h2: u32 = 0x050c_5d1f;
    for &byte in value.as_bytes() {
        h1 = (h1 ^ u32::from(byte)).wrapping_mul(0x0100_0193);
        h2 = (h2 ^ u32::from(byte ^ 0x5a)).wrapping_mul(0x0100_0193);
    }
    format!("{h1:08x}{h2:08x}")
}

fn grants_fingerprint(grants: &[Grant]) -> String {
    let mut entries: Vec<(String, String)> = grants
        .iter()
        .map(|grant| {
            let scope = match grant.scope.as_ref() {
                None | Some(Value::Null) => String::new(),
                Some(value) => serde_json::to_string(&canonicalize_json(value)).unwrap_or_default(),
            };
            (grant.name.clone(), scope)
        })
        .collect();
    entries.sort();
    hash_utf8(&serde_json::to_string(&entries).unwrap_or_default())
}

fn auth_version_matches(expected: Option<&str>, digest: &str, grants: &[Grant]) -> bool {
    let Some(expected) = expected else {
        return true;
    };
    let mut parts = expected.split(':');
    if parts.next() != Some(digest) {
        return false;
    }
    match parts.next() {
        None => true,
        Some(expected_grants) => expected_grants == grants_fingerprint(grants),
    }
}

fn verify_executable_auth(
    auth_version: Option<&str>,
    plugin: &ExecutablePlugin,
) -> Result<(), PluginFailure> {
    if auth_version_matches(auth_version, &plugin.digest, &plugin.grants) {
        Ok(())
    } else {
        Err(stale_context())
    }
}

fn verify_owner_dispatch(
    owner: &Owner,
    plugin_id: &str,
    account: &str,
    expected_instance: Option<&str>,
    auth_version: Option<&str>,
) -> Result<(), PluginFailure> {
    let valid = owner.is_active()
        && owner.id == plugin_id
        && owner.account() == account
        && expected_instance.is_none_or(|expected| owner.instance == expected)
        && auth_version_matches(auth_version, &owner.digest, &owner.grants);
    if valid { Ok(()) } else { Err(stale_context()) }
}

async fn invoke_authorized_instance<F, Fut>(
    owner: &Owner,
    plugin_id: &str,
    account: &str,
    expected_instance: Option<&str>,
    auth_version: Option<&str>,
    invoke: F,
) -> Result<Value, PluginFailure>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Reply>,
{
    verify_owner_dispatch(owner, plugin_id, account, expected_instance, auth_version)?;
    invoke().await
}

fn statistics_dispatch_valid(owner: &Owner) -> bool {
    owner.is_active() && plugin_statistics_authorized(&owner.grants)
}

fn safe_mode_path(app: &AppHandle) -> Result<std::path::PathBuf, PluginFailure> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| internal())?
        .join("plugin-safe-mode"))
}

pub(crate) fn purge_page_cache(app: &AppHandle) {
    if let Some(registry) = app.try_state::<PluginRegistry>() {
        registry.clear_verified_packages();
    }
    if let Some(host) = app.try_state::<PluginHost>() {
        host.pages.purge_positions();
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_page_acceleration(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    enabled: Option<bool>,
    purge: Option<bool>,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;

    let active = registry
        .page_acceleration(enabled)
        .map_err(|_| internal())?;
    if !active || purge == Some(true) {
        purge_page_cache(window.app_handle());
    }
    Ok(active)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_safe_mode(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;
    host.safe_mode(window.app_handle())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_set_safe_mode(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    enabled: bool,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    {
        let mut cached = host.safe_mode.lock().map_err(|_| internal())?;
        let path = safe_mode_path(window.app_handle())?;
        if enabled {
            std::fs::create_dir_all(path.parent().ok_or_else(internal)?).map_err(|_| internal())?;
            std::fs::File::create(&path).map_err(|_| internal())?;
            host.invalidate();
        } else if let Err(error) = std::fs::remove_file(&path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(internal());
        }
        *cached = Some(enabled);
    }
    if enabled {
        window.state::<super::plugin_device::Device>().close();
        host.stop_instances(window.app_handle(), StopReason::SafeMode)
            .await;
    }
    Ok(())
}

fn require_tool_session(
    session: &AuthorizedSession,
    owner_account: &str,
) -> Result<(), PluginFailure> {
    if session.as_str() != owner_account {
        return Err(PluginFailure::new(
            "stale_context",
            "MCP 授权与插件账号会话不一致",
        ));
    }
    Ok(())
}

pub(super) fn current_account(app: &AppHandle) -> Result<String, PluginFailure> {
    let database = app.state::<Database>();
    let connection = database.0.lock().map_err(|_| internal())?;
    account_session(&connection).map_err(|_| internal())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_active(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
) -> Result<Vec<ManifestView>, PluginFailure> {
    main_window(&window)?;
    if host.safe_mode(window.app_handle())? {
        return Ok(Vec::new());
    }
    super::plugins::detect_plugin_web_view(window.app_handle(), &registry).await;
    let plugins = registry.active_executables().await;
    if !host.reconcile(window.app_handle(), &plugins).await? {
        return Ok(Vec::new());
    }
    plugins
        .iter()
        .map(|plugin| {
            Ok(ManifestView {
                digest: plugin.digest.clone(),
                icon_documents: plugin.contribution_icons(),
                manifest: serde_json::to_value(&plugin.manifest).map_err(|_| internal())?,
                grants: plugin.grants.clone(),
            })
        })
        .collect()
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    running: bool,
    cooling_down: bool,
    safe_mode: bool,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_runtime_status(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
) -> Result<RuntimeStatus, PluginFailure> {
    main_window(&window)?;
    let safe_mode = host.safe_mode(window.app_handle())?;
    let active = registry.active_executable(&plugin_id).await;
    let cooling_down = match &active {
        Some(plugin) => host.cooling_down(&plugin_id, &plugin.digest)?,
        None => false,
    };
    let running = !safe_mode
        && host
            .instances
            .lock()
            .await
            .get(&plugin_id)
            .is_some_and(|instance| {
                instance.runtime.is_running()
                    && active
                        .as_ref()
                        .is_some_and(|plugin| instance.owner.matches_plugin(plugin))
            });
    Ok(RuntimeStatus {
        running,
        cooling_down,
        safe_mode,
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_retry_runtime(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .ok_or_else(cancelled)?;
    if host.safe_mode(window.app_handle())? {
        return Err(cancelled());
    }
    host.faults
        .lock()
        .map_err(|_| internal())?
        .retry(&plugin_id, &plugin.digest);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_style_preview(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
    plugin_id: String,
    version: semver::Version,
) -> Result<Value, PluginFailure> {
    let package = load_style_preview(&window, &registry, &host, &plugin_id, &version, None).await?;
    Ok(theme_resources::preview(package))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_style_preview_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
    plugin_id: String,
    version: semver::Version,
    theme_id: String,
) -> Result<theme_resources::ThemeView, PluginFailure> {
    let package = load_style_preview(
        &window,
        &registry,
        &host,
        &plugin_id,
        &version,
        Some(&theme_id),
    )
    .await?;
    theme_resources::theme(&package, &theme_id)
        .ok_or_else(|| PluginFailure::new("not_found", "此主题暂时无法预览"))
}

async fn load_style_preview(
    window: &WebviewWindow,
    registry: &PluginRegistry,
    host: &PluginHost,
    plugin_id: &str,
    version: &semver::Version,
    theme_id: Option<&str>,
) -> Result<ExecutablePlugin, PluginFailure> {
    main_window(window)?;
    let unavailable = || PluginFailure::new("not_found", "暂时无法预览此外观");
    if host.safe_mode(window.app_handle())? {
        return Err(unavailable());
    }
    let package = registry
        .style_preview_package(plugin_id, version, theme_id)
        .await
        .map_err(|_| unavailable())?;
    if host.safe_mode(window.app_handle())? {
        return Err(unavailable());
    }
    Ok(package)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
    version: semver::Version,
    theme_id: String,
) -> Result<theme_resources::ThemeView, PluginFailure> {
    main_window(&window)?;
    let missing = || PluginFailure::new("not_found", "插件主题未启用或已不可用");
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .filter(|plugin| plugin.manifest.version == version)
        .ok_or_else(missing)?;
    theme_resources::theme(&plugin, &theme_id).ok_or_else(missing)
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct VisualDocumentView {
    digest: String,
    category: String,
    id: String,
    document: Value,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[allow(clippy::too_many_arguments)]
pub async fn extension_visual_document(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
    plugin_id: String,
    digest: String,
    category: String,
    id: String,
    expected_account_session: String,
) -> Result<VisualDocumentView, PluginFailure> {
    main_window(&window)?;
    if !matches!(
        category.as_str(),
        "layouts" | "widgets" | "effects" | "presets"
    ) {
        return Err(PluginFailure::new("invalid_argument", "无效的视觉贡献类型"));
    }
    if expected_account_session.is_empty() || digest.is_empty() || id.is_empty() {
        return Err(PluginFailure::new(
            "invalid_argument",
            "视觉文档请求缺少必要参数",
        ));
    }
    let account = current_account(window.app_handle())?;
    if account != expected_account_session {
        return Err(PluginFailure::new("stale_context", "账号会话已切换"));
    }
    let missing = || PluginFailure::new("not_found", "插件视觉贡献未启用或已不可用");
    if host.safe_mode(window.app_handle())? {
        return Err(missing());
    }
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .ok_or_else(missing)?;
    if plugin.digest != digest {
        return Err(PluginFailure::new("stale_context", "插件已更新或已不可用"));
    }
    if host.safe_mode(window.app_handle())? || current_account(window.app_handle())? != account {
        return Err(PluginFailure::new("stale_context", "插件会话已变化"));
    }
    let document = plugin.visual_document(&category, &id).ok_or_else(missing)?;
    Ok(VisualDocumentView {
        digest: plugin.digest,
        category,
        id,
        document,
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_icon_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
    plugin_id: String,
    version: semver::Version,
    theme_id: String,
    preview: Option<bool>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let missing = || PluginFailure::new("not_found", "图标主题未启用或已不可用");
    if host.safe_mode(window.app_handle())? {
        return Err(missing());
    }
    let document = if preview.unwrap_or(false) {
        registry
            .preview_icon_theme(&plugin_id, &version, &theme_id)
            .await
    } else {
        registry
            .active_executable(&plugin_id)
            .await
            .filter(|plugin| plugin.manifest.version == version)
            .and_then(|plugin| theme_resources::icon_theme(&plugin, &theme_id))
    };
    if host.safe_mode(window.app_handle())? {
        return Err(missing());
    }
    document.ok_or_else(missing)
}

#[cfg(desktop)]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_current_icon_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
) -> Result<Option<Value>, PluginFailure> {
    if !matches!(
        window.label(),
        "tray-player" | "floating-lyrics" | "floating-lyrics-unlock"
    ) {
        return Err(PluginFailure::new(
            "permission_denied",
            "此操作需要 BiliMusic 附属窗口",
        ));
    }
    if host.safe_mode(window.app_handle())? {
        return Ok(None);
    }
    let document = registry.current_icon_theme().await;
    Ok(if host.safe_mode(window.app_handle())? {
        None
    } else {
        document
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_task_scope(
    window: WebviewWindow,
    database: State<'_, Database>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let connection = database.0.lock().map_err(|_| internal())?;
    Ok(json!({
        "partition": super::playlist_import::scope(&connection),
        "session": account_session(&connection).map_err(|_| internal())?,
    }))
}

fn scheduled_command_allowed(commands: Option<&Value>, grants: &[Grant], command: &str) -> bool {
    let declared = commands.and_then(Value::as_array).is_some_and(|items| {
        items
            .iter()
            .any(|item| item["id"].as_str() == Some(command))
    });
    declared
        && grants.iter().any(|grant| {
            grant.name == "tasks.background"
                && grant
                    .scope
                    .as_ref()
                    .and_then(|scope| scope["commands"].as_array())
                    .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(command)))
        })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn call_provider(
    app: &AppHandle,
    host: &PluginHost,
    plugin: &ExecutablePlugin,
    caller_request: Option<&str>,
    queue_resolution: bool,
    account: String,
    mut payload: Value,
    expected_instance: Option<String>,
    call_context: Option<DispatchCallContext>,
) -> Reply {
    const MAX_INPUT: usize = 64 * 1024;
    const MAX_OUTPUT: usize = 256 * 1024;
    let expected_instance = expected_instance.or_else(|| {
        call_context
            .as_ref()
            .and_then(|context| context.expected_instance.clone())
    });
    let auth_version = call_context
        .as_ref()
        .and_then(|context| context.auth_version.clone());
    let request_id = call_context
        .as_ref()
        .and_then(|context| context.request_id.clone());
    if let Some(request_id) = &request_id {
        validate_request_id(request_id)?;
    }
    if !queue_resolution
        && call_context
            .as_ref()
            .and_then(|context| context.scope.as_deref())
            == Some("queueResolution")
    {
        return Err(PluginFailure::new(
            "permission_denied",
            "前台调用不能使用后台队列解析权限",
        ));
    }
    let budget = Arc::new(CallBudget::new(arbitrate_budget(
        call_context
            .as_ref()
            .and_then(|context| context.remaining_ms),
        PROVIDER_TIMEOUT,
    )?));
    apply_provider_registration(&mut payload, call_context.as_ref())?;
    if serde_json::to_vec(&payload).map_or(true, |bytes| bytes.len() > MAX_INPUT) {
        return Err(PluginFailure::new("limit_exceeded", "扩展接口参数过大"));
    }
    let invalid = || PluginFailure::new("invalid_argument", "扩展接口参数无效");
    let contract = payload
        .get("contract")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    let version = payload
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(invalid)?;
    if !providers::host_route(
        &contract,
        version,
        &payload,
        caller_request.is_some(),
        &plugin.digest,
    ) {
        return Err(PluginFailure::new(
            "permission_denied",
            "内容来源未授权或已变更",
        ));
    }
    payload
        .as_object_mut()
        .ok_or_else(invalid)?
        .remove("digest");
    let provider = &plugin.manifest.id;
    let caller = caller_request
        .map(|request| host.provider_caller(request, provider, &contract, &account))
        .transpose()?;
    if !providers::permits(&plugin.grants, "extensions.provide", &contract, None) {
        return Err(PluginFailure::new(
            "permission_denied",
            "提供方没有此扩展接口的授权",
        ));
    }
    if plugin.manifest.host_api_version >= 2 {
        let registered = plugin
            .manifest
            .contributes
            .get("providers")
            .and_then(Value::as_array);
        let id = payload.get("id").and_then(Value::as_str);
        if !registered.is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry["contract"] == contract
                    && entry["version"] == version
                    && id.is_none_or(|id| entry["id"] == id)
            })
        }) {
            return Err(PluginFailure::new("not_found", "插件未声明可用的扩展接口"));
        }
    }
    verify_executable_auth(auth_version.as_deref(), plugin)?;
    let mut cancel_guard = match request_id.clone() {
        Some(request_id) => Some(
            host.dispatches
                .register_for(request_id, Some(provider.as_str()))?,
        ),
        None => None,
    };
    let origin = if queue_resolution {
        CallOrigin::QueueResolution
    } else if caller.is_some() {
        CallOrigin::ExtensionCall
    } else {
        CallOrigin::ForegroundContent
    };
    let invocation = request_context(
        request_id.clone(),
        origin,
        Arc::clone(&budget),
        cancel_guard.as_ref(),
        &account,
        auth_version.as_deref(),
    );
    // A provider invocation never carries a user gesture or the caller's permissions.
    payload["context"] = match &caller {
        Some(caller) => json!({"fromExtension": caller.owner.id}),
        None if queue_resolution => json!({"queueResolution":true}),
        None => json!({}),
    };
    let mut activation = json!({"reason":"provider"});
    mark_activation_key(
        app,
        &mut activation,
        request_id.as_deref().filter(|_| !queue_resolution),
    );
    if queue_resolution {
        activation["queueResolution"] = json!(true);
    }
    let operation = {
        let invocation = invocation.clone();
        let request_id = request_id.clone();
        let account = account.clone();
        async move {
            verify_executable_auth(auth_version.as_deref(), plugin)?;
            if let Some(expected) = expected_instance.as_deref() {
                let instances = host.instances.lock().await;
                let live = instances.get(&plugin.manifest.id).is_some_and(|instance| {
                    instance.owner.instance == expected
                        && instance.owner.id == plugin.manifest.id
                        && instance.owner.account() == account.as_str()
                        && instance.owner.is_active()
                        && instance.runtime.is_running()
                });
                if !live {
                    return Err(stale_context());
                }
            }
            let instance = host.start(app, plugin, account.clone(), activation).await?;
            invoke_authorized_instance(
                &instance.owner,
                &plugin.manifest.id,
                &account,
                expected_instance.as_deref(),
                auth_version.as_deref(),
                || async {
                    if !instance.owner.is_current(app).await? {
                        return Err(stale_context());
                    }
                    if let Some(expected) = expected_instance.as_deref() {
                        let instances = host.instances.lock().await;
                        let live = instances.get(&plugin.manifest.id).is_some_and(|current| {
                            Arc::ptr_eq(current, &instance)
                                && current.owner.instance == expected
                                && current.runtime.is_running()
                        });
                        if !live {
                            return Err(stale_context());
                        }
                    }
                    let _wait = match &caller {
                        Some(caller) => Some(
                            host.waits
                                .wait(caller.task.clone(), &instance.owner.instance)?,
                        ),
                        None => None,
                    };
                    let result = instance
                        .runtime
                        .invoke_with_context(
                            "extension",
                            payload,
                            invocation.clone(),
                            request_id.clone(),
                        )
                        .await?;
                    if !instance.owner.is_current(app).await? {
                        return Err(stale_context());
                    }
                    invocation.validate_binding(&account, auth_version.as_deref())?;
                    if let Some(expected) = expected_instance.as_deref() {
                        let instances = host.instances.lock().await;
                        let live = instances.get(&plugin.manifest.id).is_some_and(|current| {
                            Arc::ptr_eq(current, &instance) && current.owner.instance == expected
                        });
                        if !live {
                            return Err(stale_context());
                        }
                    }
                    verify_owner_dispatch(
                        &instance.owner,
                        &plugin.manifest.id,
                        &account,
                        None,
                        auth_version.as_deref(),
                    )?;
                    if serde_json::to_vec(&result).map_or(true, |bytes| bytes.len() > MAX_OUTPUT) {
                        return Err(PluginFailure::new("limit_exceeded", "扩展接口返回内容过大"));
                    }
                    Ok(result)
                },
            )
            .await
        }
    };
    let caller_stopped = async {
        let Some(request) = caller_request else {
            return std::future::pending::<()>().await;
        };
        loop {
            if host
                .provider_caller(request, provider, &contract, &account)
                .is_err()
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    let result = tokio::select! {
        biased;
        _ = wait_cancelled(&mut cancel_guard) => invocation
            .terminal
            .cancel(tokio::time::Instant::now(), &invocation.budget),
        _ = caller_stopped => invocation
            .terminal
            .cancel(tokio::time::Instant::now(), &invocation.budget),
        _ = invocation.budget.wait_expired() => invocation.terminal.deadline(&invocation.budget),
        outcome = operation => outcome,
    };
    if result.is_ok()
        && let Some(request) = caller_request
    {
        host.provider_caller(request, provider, &contract, &account)?;
    }
    result
}

fn instance_event_allowed(event: &Value, grants: &[Grant]) -> bool {
    match event.as_str() {
        Some("settings.changed") => true,
        Some("storage.changed") => grants.iter().any(|grant| grant.name == "storage.blob"),
        _ => false,
    }
}

#[test]
fn netease_account_routes_require_both_provider_and_exact_operation_grants() {
    let routes: Value = serde_json::from_str(include_str!(
        "../../../src/services/applicationServiceRoutes.json"
    ))
    .unwrap();
    let mut owner = Owner {
        id: "example.reader".into(),
        blob_identity: None,
        version: "1.0.0".into(),
        digest: String::new(),
        instance: "run".into(),
        instance_generation: 1,
        account: "current".into(),
        manifest: json!({}),
        grants: vec![],
        active: AtomicBool::new(true),
        authority_expires_at: AtomicU64::new(u64::MAX),
        authority_epoch: 1,
        last_activity: Mutex::new(Instant::now()),
        active_subscriptions: Mutex::default(),
        active_dynamic_providers: Mutex::default(),
    };
    let mut checked = 0;
    for (name, route) in routes.as_object().unwrap() {
        if route["provider"] != "netease" || route["kind"] != "account" {
            continue;
        }
        let grant = |key: &str, scope| Grant {
            name: key.into(),
            scope: Some(scope),
        };
        let connect = grant("accounts.connect", json!({"providers":["netease"]}));
        let request = grant("accounts.request", json!({"routes":[name]}));
        let denied = [
            vec![],
            vec![connect.clone()],
            vec![request.clone()],
            vec![
                connect.clone(),
                grant(
                    "accounts.request",
                    json!({"routes":["netease.legacy-daily"]}),
                ),
            ],
            vec![
                request.clone(),
                grant("accounts.connect", json!({"providers":["bilibili"]})),
            ],
        ];
        for grants in denied {
            owner.grants = grants;
            assert!(!owner.allows_service_read(name, Some("netease")), "{name}");
        }
        owner.grants = vec![connect, request];
        assert!(owner.allows_service_read(name, Some("netease")), "{name}");
        checked += 1;
    }
    assert!(checked >= 17);
}

#[cfg(test)]
#[test]
fn blob_instance_events_require_storage_grant() {
    let grants = [Grant {
        name: "storage.blob".into(),
        scope: None,
    }];
    assert!(instance_event_allowed(&json!("settings.changed"), &[]));
    assert!(!instance_event_allowed(&json!("storage.changed"), &[]));
    assert!(instance_event_allowed(&json!("storage.changed"), &grants));
    assert!(!instance_event_allowed(&json!("tasks.changed"), &grants));
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[allow(clippy::too_many_arguments)]
pub async fn extension_dispatch(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    plugin_id: String,
    kind: String,
    mut payload: Value,
    expected_instance: Option<String>,
    caller_request: Option<String>,
    call_context: Option<DispatchCallContext>,
) -> Reply {
    main_window(&window)?;
    if call_context
        .as_ref()
        .and_then(|context| context.scope.as_deref())
        == Some("queueResolution")
    {
        return Err(PluginFailure::new(
            "permission_denied",
            "前台调用不能使用后台队列解析权限",
        ));
    }
    if let Some(request_id) = call_context
        .as_ref()
        .and_then(|context| context.request_id.as_deref())
    {
        validate_request_id(request_id)?;
        if let Some(trace) = call_context
            .as_ref()
            .and_then(|context| context.trace_id.as_deref())
        {
            link_timeline(window.app_handle(), Some(trace), request_id);
        }
    }
    let registry = window.state::<PluginRegistry>();
    if !matches!(kind.as_str(), "command" | "event" | "extension") {
        return Err(PluginFailure::new("invalid_argument", "插件触发类型无效"));
    }
    let account = current_account(window.app_handle())?;
    // A usage snapshot belongs to a live subscriber. Never start a new plugin for it.
    if (expected_instance.is_some() && kind != "extension")
        || (kind == "event" && payload["event"] == "storage.changed")
    {
        let expected = expected_instance.ok_or_else(cancelled)?;
        let request_id = call_context
            .as_ref()
            .and_then(|context| context.request_id.clone());
        let auth_version = call_context
            .as_ref()
            .and_then(|context| context.auth_version.clone());
        let budget = Arc::new(CallBudget::new(arbitrate_budget(
            call_context
                .as_ref()
                .and_then(|context| context.remaining_ms),
            DISPATCH_MAX_TIMEOUT,
        )?));
        let mut cancel_guard = match request_id.clone() {
            Some(request_id) => Some(
                host.dispatches
                    .register_for(request_id, Some(plugin_id.as_str()))?,
            ),
            None => None,
        };
        let invocation = request_context(
            request_id.clone(),
            CallOrigin::ForegroundContent,
            Arc::clone(&budget),
            cancel_guard.as_ref(),
            &account,
            auth_version.as_deref(),
        );
        let operation = {
            let invocation = invocation.clone();
            let request_id = request_id.clone();
            let account = account.clone();
            let kind = kind.clone();
            let plugin_id = plugin_id.clone();
            let payload = payload.clone();
            async move {
                let instance = host.page_owner(&expected).await?;
                if instance.owner.id != plugin_id
                    || instance.owner.account() != account
                    || kind != "event"
                    || !instance_event_allowed(&payload["event"], &instance.owner.grants)
                    || !instance.owner.is_current(window.app_handle()).await?
                {
                    return Err(cancelled());
                }
                let result = instance
                    .runtime
                    .invoke_with_context(&kind, payload, invocation.clone(), request_id)
                    .await?;
                invocation.validate_binding(&account, auth_version.as_deref())?;
                Ok(result)
            }
        };
        return tokio::select! {
            biased;
            _ = wait_cancelled(&mut cancel_guard) => invocation
                .terminal
                .cancel(tokio::time::Instant::now(), &invocation.budget),
            _ = invocation.budget.wait_expired() => invocation.terminal.deadline(&invocation.budget),
            outcome = operation => outcome,
        };
    }
    let task_account = payload
        .as_object_mut()
        .and_then(|data| data.remove("taskAccount"));
    let scheduled = kind == "command" && payload["context"]["trigger"].as_str() == Some("schedule");
    let event = payload.get("event").and_then(Value::as_str);
    let task_event = kind == "event" && event == Some("tasks.changed");
    let task_invocation = scheduled || task_event;
    if task_invocation && task_account.as_ref().and_then(Value::as_str) != Some(account.as_str()) {
        return Err(PluginFailure::new("stale_context", "插件任务账号已切换"));
    }
    let checked = Instant::now();
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .ok_or_else(|| PluginFailure::new("not_found", "插件未启用或已不可用"))?;
    let version = plugin.manifest.version.to_string();
    diagnostic_event(
        window.app_handle(),
        &uuid::Uuid::new_v4().to_string(),
        &plugin_id,
        &version,
        Step::PluginPackageCheck,
        checked.elapsed(),
        None,
    );
    if kind == "extension" {
        let expected = expected_instance.or_else(|| {
            call_context
                .as_ref()
                .and_then(|context| context.expected_instance.clone())
        });
        return call_provider(
            window.app_handle(),
            &host,
            &plugin,
            caller_request.as_deref(),
            false,
            account,
            payload,
            expected,
            call_context,
        )
        .await;
    }
    let command = if task_event {
        payload["payload"]["value"]["command"].as_str()
    } else {
        payload["id"].as_str()
    }
    .unwrap_or_default()
    .to_owned();
    let scope_error = || PluginFailure::new("permission_denied", "未授权执行这个后台命令");
    if task_invocation
        && !scheduled_command_allowed(
            plugin.manifest.contributes.get("commands"),
            &plugin.grants,
            &command,
        )
    {
        return Err(scope_error());
    }
    let reason = match kind.as_str() {
        "event" if event == Some("views.slotVisibilityChanged") => "slot",
        "event" => "event",
        "extension" => "provider",
        "command" if scheduled => "task",
        _ => "command",
    };
    let mut activation = json!({"reason": reason});
    mark_activation_key(
        window.app_handle(),
        &mut activation,
        call_context
            .as_ref()
            .and_then(|context| context.request_id.as_deref()),
    );
    if let Some(event) = event.filter(|_| kind == "event") {
        activation["event"] = Value::String(event.to_owned());
    }
    let request_id = call_context
        .as_ref()
        .and_then(|context| context.request_id.clone());
    let auth_version = call_context
        .as_ref()
        .and_then(|context| context.auth_version.clone());
    let budget = Arc::new(CallBudget::new(arbitrate_budget(
        call_context
            .as_ref()
            .and_then(|context| context.remaining_ms),
        DISPATCH_MAX_TIMEOUT,
    )?));
    let mut cancel_guard = match request_id.clone() {
        Some(request_id) => Some(
            host.dispatches
                .register_for(request_id, Some(plugin_id.as_str()))?,
        ),
        None => None,
    };
    let invocation = request_context(
        request_id.clone(),
        CallOrigin::ForegroundContent,
        Arc::clone(&budget),
        cancel_guard.as_ref(),
        &account,
        auth_version.as_deref(),
    );
    let operation = {
        let invocation = invocation.clone();
        let request_id = request_id.clone();
        let account = account.clone();
        let kind = kind.clone();
        async move {
            let instance = host
                .start(window.app_handle(), &plugin, account.clone(), activation)
                .await?;
            if task_invocation {
                let owner = &instance.owner;
                if !scheduled_command_allowed(
                    owner.manifest["contributes"].get("commands"),
                    &owner.grants,
                    &command,
                ) {
                    return Err(scope_error());
                }
                if !owner.is_current(window.app_handle()).await? {
                    return Err(cancelled());
                }
            }
            let result = instance
                .runtime
                .invoke_with_context(&kind, payload, invocation.clone(), request_id)
                .await?;
            invocation.validate_binding(&account, auth_version.as_deref())?;
            Ok(result)
        }
    };
    tokio::select! {
        biased;
        _ = wait_cancelled(&mut cancel_guard) => invocation
            .terminal
            .cancel(tokio::time::Instant::now(), &invocation.budget),
        _ = invocation.budget.wait_expired() => invocation.terminal.deadline(&invocation.budget),
        outcome = operation => outcome,
    }
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_cancel(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request_id: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    validate_request_id(&request_id)?;
    host.dispatches.cancel(&request_id);
    record_timeline(
        window.app_handle(),
        TimelineRecord {
            key: &request_id,
            event: "cancel",
            subject: "plugin",
            outcome: "cancelled",
            code: Some("cancelled"),
            ..Default::default()
        },
    );
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_complete(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request: String,
    result: Option<Value>,
    error: Option<PluginFailure>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let pending = host
        .bridge
        .pending
        .lock()
        .map_err(|_| internal())?
        .calls
        .remove(&request)
        .ok_or_else(cancelled)?;
    let reply = match error {
        Some(error) => Err(error),
        None => Ok(result.unwrap_or(Value::Null)),
    };
    let _ = pending.reply.send(reply);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_user_wait(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request: String,
    waiting: bool,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    host.bridge.set_user_wait(&request, waiting)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_focus_main(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let show = host
        .bridge
        .pending
        .lock()
        .map_err(|_| internal())?
        .calls
        .get(&request)
        .is_some_and(|pending| pending.may_show_prompt);
    if !show {
        return Err(PluginFailure::new(
            "permission_denied",
            "当前请求不能调出主窗口",
        ));
    }
    #[cfg(desktop)]
    {
        window.show().map_err(|_| internal())?;
        if window.is_minimized().unwrap_or(false) {
            window.unminimize().map_err(|_| internal())?;
        }
        window.set_focus().map_err(|_| internal())?;
    }
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_stop_all(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    reason: Option<String>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let reason = if reason.as_deref() == Some("accountChanged") {
        StopReason::AccountChanged
    } else {
        StopReason::Shutdown
    };
    host.stop_instances(window.app_handle(), reason).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::registry::{ToolConfirm, ToolDescriptor, ToolRisk};

    #[test]
    fn queued_mcp_request_cannot_follow_a_switch_or_relogin() {
        let issued = AuthorizedSession::new("a-login-1");
        assert!(require_tool_session(&issued, "a-login-1").is_ok());
        for owner in ["b-login-1", "a-login-2"] {
            assert_eq!(
                require_tool_session(&issued, owner).unwrap_err().code,
                "stale_context"
            );
        }
    }

    fn descriptor(name: &str) -> ToolDescriptor {
        ToolDescriptor {
            name: name.to_owned(),
            title: None,
            description: "测试工具".to_owned(),
            input_schema: json!({"type": "object"}),
            output_schema: None,
            risk: ToolRisk::Read,
            confirm: ToolConfirm::Never,
            required_permissions: Vec::new(),
        }
    }

    fn owner(instance: &str) -> Owner {
        Owner {
            id: "sunsy30.know".into(),
            version: "1.0.0".into(),
            digest: String::new(),
            instance: instance.into(),
            instance_generation: 1,
            account: "current".into(),
            manifest: json!({}),
            grants: vec![],
            blob_identity: None,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(u64::MAX),
            authority_epoch: 1,
            last_activity: Mutex::new(Instant::now()),
            active_subscriptions: Mutex::default(),
            active_dynamic_providers: Mutex::default(),
        }
    }

    #[test]
    fn failed_activation_releases_tools_before_the_next_start() {
        let host = PluginHost::default();
        let tools = host.tools();
        let failed = owner("failed");
        let name = "sunsy30.know.search";
        let register = |owner: &Owner| {
            tools.register_plugin(&owner.id, &owner.instance, &[], descriptor(name), || {
                owner.is_active()
            })
        };
        register(&failed).unwrap();
        // Activation fails after registration, before insertion into instances.
        host.deactivate_owner(&failed);
        assert!(tools.get(name).is_none());
        assert!(!failed.is_active());
        assert!(register(&failed).is_err());
        register(&owner("replacement")).unwrap();
        host.deactivate_owner(&failed);
        assert!(tools.get(name).is_some());
    }

    #[test]
    fn stopping_a_plugin_releases_only_its_tools() {
        let host = PluginHost::default();
        let tools = host.tools();
        tools.register_builtin(descriptor("bm.status")).unwrap();
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        tools
            .register_plugin(
                "sunsy30.other",
                "one",
                &[],
                descriptor("sunsy30.other.ping"),
                || true,
            )
            .unwrap();

        host.deactivate_owner(&owner("one"));

        assert!(tools.get("sunsy30.know.search").is_none());
        assert!(tools.get("sunsy30.other.ping").is_some());
        assert!(tools.get("bm.status").is_some());
    }

    #[test]
    fn a_stopped_generation_does_not_release_the_replacement_tools() {
        let host = PluginHost::default();
        let tools = host.tools();
        tools
            .register_plugin(
                "sunsy30.know",
                "two",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();

        host.deactivate_owner(&owner("one"));

        assert!(tools.get("sunsy30.know.search").is_some());
        host.release_stale_tools("sunsy30.know");
        assert!(tools.get("sunsy30.know.search").is_none());
    }

    #[test]
    fn arbitrate_budget_handles_zero_tight_clamped_and_default() {
        assert_eq!(
            arbitrate_budget(Some(0), PROVIDER_TIMEOUT)
                .err()
                .unwrap()
                .code,
            "timeout"
        );
        assert_eq!(
            arbitrate_budget(Some(80), PROVIDER_TIMEOUT).unwrap(),
            Duration::from_millis(80)
        );
        assert_eq!(
            arbitrate_budget(Some(u64::MAX), PROVIDER_TIMEOUT).unwrap(),
            PROVIDER_TIMEOUT
        );
        assert_eq!(
            arbitrate_budget(None, PROVIDER_TIMEOUT).unwrap(),
            PROVIDER_TIMEOUT
        );
    }

    #[test]
    fn activation_wait_records_caller_wait_for_cold_hot_and_failure() {
        let started = Instant::now();
        let key = uuid::Uuid::new_v4().to_string();
        for _ in 0..2 {
            let record = activation_wait_record(&key, "sunsy30.know", started, None);
            assert_eq!(record.key, key);
            assert_eq!(record.event, "activate");
            assert_eq!(record.subject, "plugin");
            assert_eq!(record.outcome, "succeeded");
            assert!(record.code.is_none());
            assert!(record.duration.is_some());
            assert_eq!(record.plugin_id, Some("sunsy30.know"));
            assert!(record.hit.is_none());
            assert!(record.round_trips.is_none());
        }
        let failure = PluginFailure::new("busy", "插件忙");
        let failed = activation_wait_record(&key, "sunsy30.know", started, Some(&failure));
        assert_eq!(failed.outcome, "failed");
        assert_eq!(failed.code, Some("busy"));
        assert!(failed.duration.is_some());
        let cancelled = PluginFailure::new("cancelled", "已取消");
        let stopped = activation_wait_record(&key, "sunsy30.know", started, Some(&cancelled));
        assert_eq!(stopped.outcome, "cancelled");
        assert_eq!(stopped.code, Some("cancelled"));
    }

    #[test]
    fn activation_key_is_removed_before_reaching_worker() {
        let key = uuid::Uuid::new_v4().to_string();
        let activation = json!({"reason": "command", "$operationKey": key});
        let (activation, extracted) = take_activation_key(activation);
        assert_eq!(extracted.as_deref(), Some(key.as_str()));
        assert_eq!(activation, json!({"reason": "command"}));
        let (activation, missing) = take_activation_key(activation);
        assert!(missing.is_none());
        assert_eq!(activation, json!({"reason": "command"}));
    }

    #[test]
    fn validate_request_id_rejects_empty_and_oversized_values() {
        assert_eq!(
            validate_request_id("").err().unwrap().code,
            "invalid_argument"
        );
        assert_eq!(
            validate_request_id(&"x".repeat(129)).err().unwrap().code,
            "invalid_argument"
        );
        assert!(validate_request_id(&"x".repeat(128)).is_ok());
        assert!(validate_request_id(&uuid::Uuid::new_v4().to_string()).is_ok());
    }

    #[tokio::test]
    async fn dispatch_cancellation_cancels_active_guard_and_cleans_up() {
        let registry = Arc::new(DispatchCancellation::default());
        let mut guard = registry.register("req-active".into()).unwrap();
        assert_eq!(registry.active_count(), 1);
        assert!(registry.cancel("req-active"));
        tokio::time::timeout(Duration::from_millis(200), guard.cancelled())
            .await
            .unwrap();
        assert_eq!(registry.active_count(), 1);
        drop(guard);
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancellation_rejects_pre_cancelled_and_duplicate_requests() {
        let registry = Arc::new(DispatchCancellation::default());
        assert!(!registry.cancel("req-pre"));
        let error = registry.register("req-pre".into()).err().unwrap();
        assert_eq!(error.code, "cancelled");
        let guard = registry.register("req-pre".into()).unwrap();
        let error = registry.register("req-pre".into()).err().unwrap();
        assert_eq!(error.code, "invalid_argument");
        drop(guard);
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancellation_cancel_page_isolates_plugin_and_page() {
        let registry = Arc::new(DispatchCancellation::default());
        let mut target = registry
            .register_page_for("target".into(), "plugin.one", "page-a")
            .unwrap();
        let mut sibling = registry
            .register_page_for("sibling".into(), "plugin.one", "page-a")
            .unwrap();
        let other_page = registry
            .register_page_for("other-page".into(), "plugin.one", "page-b")
            .unwrap();
        let other_plugin = registry
            .register_page_for("other-plugin".into(), "plugin.two", "page-a")
            .unwrap();
        registry.cancel_page("plugin.one", "page-a");
        tokio::time::timeout(Duration::from_millis(200), target.cancelled())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_millis(200), sibling.cancelled())
            .await
            .unwrap();
        assert!(!*other_page.cancelled.borrow());
        assert!(!*other_plugin.cancelled.borrow());
        let cancelled = target.terminal().cancel(
            tokio::time::Instant::now(),
            &CallBudget::new(Duration::from_secs(1)),
        );
        assert_eq!(cancelled.unwrap_err().code, "cancelled");
        registry.invalidate_plugin(
            "plugin.one",
            PluginFailure::new("stale_context", "插件运行上下文已变更"),
        );
        let outcome = other_page.terminal().result().unwrap();
        assert_eq!(outcome.unwrap_err().code, "stale_context");
        registry.invalidate_plugin(
            "plugin.one",
            PluginFailure::new("stale_context", "插件运行上下文已变更"),
        );
        assert!(other_plugin.terminal().result().is_none());
        drop(target);
        drop(sibling);
        drop(other_page);
        drop(other_plugin);
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancellation_cancel_all_wakes_every_active_guard() {
        let registry = Arc::new(DispatchCancellation::default());
        let mut first = registry.register("req-one".into()).unwrap();
        let mut second = registry.register("req-two".into()).unwrap();
        assert_eq!(registry.active_count(), 2);
        registry.cancel_all();
        tokio::time::timeout(Duration::from_millis(200), first.cancelled())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_millis(200), second.cancelled())
            .await
            .unwrap();
        drop(first);
        drop(second);
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancellation_bounds_pre_cancel_buffer() {
        let registry = Arc::new(DispatchCancellation::default());
        for index in 0..80 {
            assert!(!registry.cancel(&format!("req-{index}")));
        }
        let guard = registry.register("req-0".into()).unwrap();
        drop(guard);
        let error = registry.register("req-79".into()).err().unwrap();
        assert_eq!(error.code, "cancelled");
    }

    fn statistics_owner(instance: &str, grants: Vec<Grant>) -> Owner {
        Owner {
            id: "author.stats".into(),
            version: "1.0.0".into(),
            digest: "digest-stats-1".into(),
            instance: instance.into(),
            instance_generation: 1,
            account: "acct".into(),
            manifest: json!({}),
            grants,
            blob_identity: None,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(u64::MAX),
            authority_epoch: 1,
            last_activity: Mutex::new(Instant::now()),
            active_subscriptions: Mutex::default(),
            active_dynamic_providers: Mutex::default(),
        }
    }

    #[tokio::test]
    async fn queued_dispatch_rejects_replaced_or_revoked_instance_before_invoking_it() {
        let grants = vec![Grant {
            name: "extensions.provide".into(),
            scope: Some(json!({"contracts": ["demo.format"]})),
        }];
        let mut old = statistics_owner("instance-old", grants.clone());
        old.id = "author.provider".into();
        let auth = format!("{}:{}:1", old.digest, grants_fingerprint(&old.grants));
        assert!(auth_version_matches(Some(&auth), &old.digest, &old.grants));

        let mut replacement = statistics_owner("instance-new", grants);
        replacement.id = "author.provider".into();

        let received = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = received.clone();
        let error = invoke_authorized_instance(
            &replacement,
            "author.provider",
            "acct",
            Some("instance-old"),
            Some(&auth),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({}))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_context");
        assert_eq!(received.load(Ordering::SeqCst), 0);

        let mut replacement_same_digest =
            statistics_owner("instance-new", replacement.grants.clone());
        replacement_same_digest.id = "author.provider".into();
        let counter = received.clone();
        let error = invoke_authorized_instance(
            &replacement_same_digest,
            "author.provider",
            "acct",
            None,
            Some(&format!(
                "digest-other:{}:1",
                grants_fingerprint(&replacement_same_digest.grants)
            )),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({}))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_context");
        assert_eq!(received.load(Ordering::SeqCst), 0);

        // Revocation while the request is queued: active flag is cleared before
        // entering the instance, so the invocation closure never runs.
        let mut revoked = statistics_owner("instance-old", replacement.grants.clone());
        revoked.id = "author.provider".into();
        revoked.active.store(false, Ordering::Release);
        let counter = received.clone();
        let error = invoke_authorized_instance(
            &revoked,
            "author.provider",
            "acct",
            Some("instance-old"),
            Some(&auth),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({}))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_context");
        assert_eq!(received.load(Ordering::SeqCst), 0);

        // Sanity: the exact matching generation is allowed to enter.
        let confirmed = statistics_owner("instance-old", replacement.grants.clone());
        let mut confirmed = confirmed;
        confirmed.id = "author.provider".into();
        let counter = received.clone();
        let value = invoke_authorized_instance(
            &confirmed,
            "author.provider",
            "acct",
            Some("instance-old"),
            Some(&auth),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({"ok": true}))
            },
        )
        .await
        .unwrap();
        assert_eq!(value, json!({"ok": true}));
        assert_eq!(received.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn statistics_query_requires_explicit_grant_and_never_inherits_permissions() {
        use crate::infrastructure::plugins::Platform;
        assert!(crate::infrastructure::plugins::plugin_statistics_available(
            Platform::Macos
        ));
        let inherited = vec![
            Grant {
                name: "library.read".into(),
                scope: None,
            },
            Grant {
                name: "extensions.provide".into(),
                scope: Some(json!({"contracts": ["catalog.lyrics-search"]})),
            },
        ];
        assert_eq!(
            super::super::plugin_statistics::authorize(&[], false)
                .unwrap_err()
                .code,
            "unsupported"
        );
        assert_eq!(
            super::super::plugin_statistics::authorize(&inherited, true)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let own = vec![Grant {
            name: "statistics.read".into(),
            scope: None,
        }];
        assert!(super::super::plugin_statistics::authorize(&own, true).is_ok());

        let mut owner = statistics_owner("stats-instance", own.clone());
        assert!(statistics_dispatch_valid(&owner));
        owner.grants.clear();
        assert!(!statistics_dispatch_valid(&owner));
        owner.grants = own;
        owner.active.store(false, Ordering::Release);
        assert!(!statistics_dispatch_valid(&owner));
    }

    #[test]
    fn statistics_query_connection_executes_authorized_query_and_checks_account() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE listening_buckets (source TEXT, month TEXT, json TEXT);
                 CREATE TABLE listening_meta (key TEXT, value TEXT);
                 INSERT INTO listening_meta VALUES ('migrated','1');
                 CREATE TABLE tracks (id TEXT PRIMARY KEY, title TEXT, artist TEXT);
                 CREATE TABLE metadata_overrides (track_id TEXT PRIMARY KEY, title TEXT, artist TEXT);",
            )
            .unwrap();
        let session = crate::infrastructure::database::account_session(&connection).unwrap();
        let input = json!({
            "startMs": 1_738_339_200_000i64,
            "endMs": 1_738_598_400_000i64,
            "dimension": "summary"
        });
        let report = super::super::plugin_statistics::query_connection(
            &connection,
            "current",
            &session,
            vec![input.clone()],
        )
        .unwrap();
        assert_eq!(report["items"][0]["id"], "summary");
        assert_eq!(report["coverage"]["timezone"], "Asia/Shanghai");
        let stale = super::super::plugin_statistics::query_connection(
            &connection,
            "current",
            "other-account",
            vec![input],
        )
        .unwrap_err();
        assert_eq!(stale.code, "stale_context");
        let invalid = super::super::plugin_statistics::query_connection(
            &connection,
            "current",
            &session,
            vec![json!({})],
        )
        .unwrap_err();
        assert_eq!(invalid.code, "invalid_argument");
    }

    #[test]
    fn provider_registration_identity_is_forwarded_from_authoritative_call_context() {
        let context = DispatchCallContext {
            registration_id: Some("cb:worker-1:2".into()),
            ..Default::default()
        };
        let mut payload = json!({
            "contract": "demo.format",
            "version": 1,
            "method": "run",
            "input": {}
        });
        apply_provider_registration(&mut payload, Some(&context)).unwrap();
        assert_eq!(payload["$registration"], json!("cb:worker-1:2"));

        // Re-dispatching a payload that already carries the same identity keeps it.
        let mut existing = json!({"$registration": "cb:worker-1:2", "method": "run"});
        apply_provider_registration(&mut existing, Some(&context)).unwrap();
        assert_eq!(existing["$registration"], json!("cb:worker-1:2"));

        let initial = DispatchCallContext {
            registration_id: Some("$initial".into()),
            ..Default::default()
        };
        let mut cold_start = json!({"contract": "demo.format", "version": 1});
        apply_provider_registration(&mut cold_start, Some(&initial)).unwrap();
        assert_eq!(cold_start["$registration"], json!("$initial"));
    }

    #[test]
    fn provider_registration_rejects_forged_payload_identity_and_strips_without_authority() {
        let context = DispatchCallContext {
            registration_id: Some("cb:worker-1:2".into()),
            ..Default::default()
        };
        for forged in [
            json!("cb:worker-1:1"),
            json!("$initial"),
            json!(null),
            json!(1),
        ] {
            let mut payload = json!({"method": "run", "$registration": forged});
            let error = apply_provider_registration(&mut payload, Some(&context)).unwrap_err();
            assert_eq!(error.code, "stale_context");
        }

        // Without an authoritative host context, an external payload cannot inject
        // the internal marker for the SDK's registration check.
        let mut anonymous = json!({"method": "run", "$registration": "cb:worker-1:2"});
        apply_provider_registration(&mut anonymous, None).unwrap();
        assert!(anonymous.get("$registration").is_none());
        assert_eq!(anonymous["method"], json!("run"));

        let bare = DispatchCallContext::default();
        let mut anonymous_marker = json!({"$registration": "$initial"});
        apply_provider_registration(&mut anonymous_marker, Some(&bare)).unwrap();
        assert!(anonymous_marker.get("$registration").is_none());
    }

    #[test]
    fn auth_version_matches_typescript_provider_generations_golden_vector() {
        let grants = vec![
            Grant {
                name: "statistics.read".into(),
                scope: None,
            },
            Grant {
                name: "extensions.provide".into(),
                scope: Some(json!({"b": 1, "contracts": ["catalog.lyrics-search"], "a": true})),
            },
        ];
        assert_eq!(grants_fingerprint(&grants), "3cd3caecc4dceaa2");
        assert!(auth_version_matches(
            Some("digest-abc:3cd3caecc4dceaa2:7"),
            "digest-abc",
            &grants
        ));
        assert!(!auth_version_matches(
            Some("digest-abc:3cd3caecc4dceaa2:7"),
            "digest-abc",
            &grants[..1]
        ));
        assert!(!auth_version_matches(
            Some("digest-abc:0000000000000000:7"),
            "digest-abc",
            &grants
        ));
    }
    fn pending_call(
        instance: &str,
        method: &str,
        may_show_prompt: bool,
        budget: Option<Arc<CallBudget>>,
    ) -> (PendingCall, oneshot::Receiver<Reply>) {
        let (reply, receiver) = oneshot::channel();
        let (_cancel, cancelled) = watch::channel(false);
        (
            PendingCall {
                owner: Arc::new(owner(instance)),
                method: method.to_owned(),
                task: format!("task-{instance}-{method}"),
                reply,
                claimed: false,
                cancelled,
                may_show_prompt,
                from_provider: false,
                budget,
                user_wait: None,
            },
            receiver,
        )
    }

    fn plugin_call(invocation: &str, method: &str, context: Value) -> PluginCall {
        let (_cancel, cancelled) = watch::channel(false);
        PluginCall {
            method: method.into(),
            args: vec![json!({})],
            invocation: invocation.into(),
            operation: uuid::Uuid::new_v4().to_string(),
            context,
            programmatic: false,
            cancelled,
            deadline: None,
            budget: None,
        }
    }

    #[test]
    fn blob_direct_selection_routes_normal_contexts_directly_and_excludes_non_normal_contexts() {
        let host = PluginHost::default();
        let bridge = &host.bridge;
        let read = plugin_call(
            "command",
            "blob.read",
            json!({"context": {"trigger": "menu"}}),
        );
        let write = plugin_call("view", "blob.write", json!({}));
        // ARCH-01: headless blob capabilities route directly through HostCapabilityRouter by default.
        assert!(bridge.direct_adapter(&read).is_some());
        assert!(bridge.direct_adapter(&write).is_some());
        for (invocation, method, context) in [
            ("event", "blob.read", json!({})),
            (
                "extension",
                "blob.write",
                json!({"context": {"fromExtension": "author.caller"}}),
            ),
            ("tool", "blob.read", json!({})),
            ("activate", "blob.write", json!({"reason": "command"})),
            ("command", "blob.finish", json!({})),
            ("command", "blob.put", json!({})),
            ("command", "blob.createUpload", json!({})),
            ("command", "blob.delete", json!({})),
            ("command", "blob.openRead", json!({})),
            ("command", "blob.usage", json!({})),
        ] {
            assert!(
                bridge
                    .direct_adapter(&plugin_call(invocation, method, context))
                    .is_some(),
                "{invocation} {method}"
            );
        }
        for (invocation, method, context) in [
            (
                "extension",
                "blob.read",
                json!({"context": {"queueResolution": true}}),
            ),
            ("activate", "blob.read", json!({"queueResolution": true})),
            ("prepare", "blob.read", json!({})),
            ("deactivate", "blob.read", json!({})),
            (
                "$standard",
                "blob.read",
                json!({"page": "page", "message": {"kind": "event"}}),
            ),
            ("command", "$artwork", json!({})),
        ] {
            assert!(
                bridge
                    .direct_adapter(&plugin_call(invocation, method, context))
                    .is_none(),
                "{invocation} {method}"
            );
        }
        host.set_blob_direct_debug(true);
        assert!(host.blob_direct_debug());
        host.set_blob_direct_debug(false);
    }

    #[test]
    fn standard_page_capability_calls_use_frontend_validation_instead_of_direct_adapters() {
        let host = PluginHost::default();
        host.set_blob_direct_debug(true);
        let call = plugin_call(
            "$standard",
            "blob.read",
            json!({"page": "page", "message": {"kind": "event"}}),
        );
        assert!(!normal_logical_context(&call));
        assert!(host.bridge.direct_adapter(&call).is_none());
        let logical = plugin_call("view", "blob.read", json!({}));
        assert!(normal_logical_context(&logical));
        assert!(host.bridge.direct_adapter(&logical).is_some());
        host.set_blob_direct_debug(false);
    }

    #[test]
    fn legacy_pending_blob_claim_is_one_time_and_rechecks_owner_and_budget() {
        let host = PluginHost::default();
        let pending_owner = Arc::new(owner("one"));
        let (reply, _receiver) = oneshot::channel();
        let (_cancel, cancelled) = watch::channel(false);
        host.bridge.pending.lock().unwrap().calls.insert(
            "req".into(),
            PendingCall {
                owner: pending_owner.clone(),
                method: "blob.write".into(),
                task: "task".into(),
                reply,
                claimed: false,
                cancelled,
                may_show_prompt: false,
                from_provider: false,
                budget: Some(Arc::new(CallBudget::new(Duration::from_secs(5)))),
                user_wait: None,
            },
        );
        assert_eq!(
            host.claim_pending_owner("req", "blob.read")
                .err()
                .unwrap()
                .code,
            "cancelled"
        );
        let claimed = host.claim_pending_owner("req", "blob.write").unwrap();
        assert!(Arc::ptr_eq(&claimed, &pending_owner));
        assert!(
            host.bridge
                .pending
                .lock()
                .unwrap()
                .calls
                .contains_key("req")
        );
        assert_eq!(
            host.claim_pending_owner("req", "blob.write")
                .err()
                .unwrap()
                .code,
            "cancelled"
        );
        let status = host.pending_owner_state("req", "blob.write", &pending_owner);
        assert!(status.claimed_current);
        assert!(!status.cancelled);
        assert!(!status.budget_expired);
        let replacement = Arc::new(owner("one"));
        assert!(
            !host
                .pending_owner_state("req", "blob.write", &replacement)
                .claimed_current
        );

        let (reply, _receiver) = oneshot::channel();
        let (_cancel, cancelled) = watch::channel(false);
        host.bridge.pending.lock().unwrap().calls.insert(
            "late".into(),
            PendingCall {
                owner: pending_owner.clone(),
                method: "blob.write".into(),
                task: "task".into(),
                reply,
                claimed: false,
                cancelled,
                may_show_prompt: false,
                from_provider: false,
                budget: Some(Arc::new(CallBudget::new(Duration::ZERO))),
                user_wait: None,
            },
        );
        assert_eq!(
            host.claim_pending_owner("late", "blob.write")
                .err()
                .unwrap()
                .code,
            "timeout"
        );
        host.bridge.pending.lock().unwrap().calls.remove("req");
        assert!(
            !host
                .pending_owner_state("req", "blob.write", &pending_owner)
                .claimed_current
        );
        assert_eq!(
            host.claim_pending_owner("req", "blob.write")
                .err()
                .unwrap()
                .code,
            "cancelled"
        );
    }

    #[test]
    fn legacy_pending_blob_claim_observes_real_cancellation_signal() {
        let host = PluginHost::default();
        let pending_owner = Arc::new(owner("cancel"));
        let (reply, _receiver) = oneshot::channel();
        let (cancel, cancelled) = watch::channel(false);
        host.bridge.pending.lock().unwrap().calls.insert(
            "req".into(),
            PendingCall {
                owner: pending_owner.clone(),
                method: "blob.write".into(),
                task: "task".into(),
                reply,
                claimed: false,
                cancelled,
                may_show_prompt: false,
                from_provider: false,
                budget: Some(Arc::new(CallBudget::new(Duration::from_secs(5)))),
                user_wait: None,
            },
        );
        let claimed = host.claim_pending_owner("req", "blob.write").unwrap();
        assert!(
            !host
                .pending_owner_state("req", "blob.write", &claimed)
                .cancelled
        );
        cancel.send(true).unwrap();
        let status = host.pending_owner_state("req", "blob.write", &claimed);
        assert!(status.claimed_current);
        assert!(status.cancelled);

        let (reply, _receiver) = oneshot::channel();
        let (_cancel, cancelled) = watch::channel(true);
        host.bridge.pending.lock().unwrap().calls.insert(
            "cancelled-before-claim".into(),
            PendingCall {
                owner: pending_owner,
                method: "blob.write".into(),
                task: "task".into(),
                reply,
                claimed: false,
                cancelled,
                may_show_prompt: false,
                from_provider: false,
                budget: None,
                user_wait: None,
            },
        );
        assert_eq!(
            host.claim_pending_owner("cancelled-before-claim", "blob.write")
                .err()
                .unwrap()
                .code,
            "cancelled"
        );
        assert!(
            !host
                .bridge
                .pending
                .lock()
                .unwrap()
                .calls
                .get("cancelled-before-claim")
                .unwrap()
                .claimed
        );
    }

    #[test]
    fn direct_slots_share_the_instance_limit_and_release_on_drop() {
        let host = PluginHost::default();
        let bridge = &host.bridge;
        let mut leases = Vec::new();
        for _ in 0..MAX_PENDING {
            leases.push(bridge.reserve_direct("shared").unwrap());
        }
        assert_eq!(
            bridge.reserve_direct("shared").err().unwrap().code,
            "limit_exceeded"
        );
        assert_eq!(
            bridge
                .pending
                .lock()
                .unwrap()
                .check_capacity("shared")
                .unwrap_err()
                .code,
            "limit_exceeded"
        );
        let other = bridge.reserve_direct("other").unwrap();
        bridge.pending.lock().unwrap().calls.insert(
            "legacy".into(),
            pending_call("shared", "blob.read", false, None).0,
        );
        assert_eq!(
            bridge.reserve_direct("shared").err().unwrap().code,
            "limit_exceeded"
        );
        leases.pop();
        assert!(bridge.reserve_direct("shared").is_err());
        bridge.pending.lock().unwrap().calls.remove("legacy");
        leases.push(bridge.reserve_direct("shared").unwrap());
        assert_eq!(
            host.claim_pending_owner("not-a-direct-request", "blob.write")
                .err()
                .unwrap()
                .code,
            "cancelled"
        );
        drop(leases);
        drop(other);
        assert_eq!(
            bridge.pending.lock().unwrap().direct.get("shared").copied(),
            None
        );
        assert!(bridge.reserve_direct("shared").is_ok());
    }

    #[test]
    fn user_wait_whitelist_covers_each_prompt_method() {
        for method in [
            "workspace.prompt",
            "workspace.open",
            "workspace.showActions",
            "library.choosePlaylist",
            "library.commit",
            "chapters.commit",
            "downloads.request",
            "downloads.manage",
            "files.pick",
            "clipboard.read",
            "clipboard.write",
            "audio.sample",
            "accounts.connect",
            "accounts.disconnect",
            "host.requestPermission",
        ] {
            assert!(may_show_user_prompt(method, true), "{method}");
            assert!(!may_show_user_prompt(method, false), "{method}");
        }
        for method in [
            "",
            "host.getInfo",
            "storage.get",
            "http.request",
            "player.playList",
            "workspace.getAppearance",
        ] {
            assert!(!may_show_user_prompt(method, true), "{method}");
        }
        assert_eq!(
            crate::plugin_runtime::MAX_INTERACTIVE_WAIT,
            Duration::from_secs(300)
        );
    }

    #[tokio::test]
    async fn pending_call_without_a_visible_prompt_is_not_exempt_from_the_budget() {
        let budget = Arc::new(CallBudget::with_interactive_limit(
            Duration::from_millis(60),
            Duration::from_secs(1),
        ));
        let bridge = FrontendBridge::default();
        let (call, _receiver) = pending_call("a", "audio.sample", true, Some(budget.clone()));
        bridge
            .pending
            .lock()
            .unwrap()
            .calls
            .insert("req".into(), call);
        // `userInitiated` + a whitelisted method alone must not pause anything:
        // until the frontend reports an actual wait window, the budget runs.
        assert_eq!(budget.pause_depth(), 0);
        assert_eq!(budget.interactive_waited(), Duration::ZERO);
        tokio::time::timeout(Duration::from_millis(240), budget.wait_expired())
            .await
            .expect("budget should expire without a user-wait window");

        // A request that never qualified for prompts cannot start a wait.
        let (silent, _silent_receiver) =
            pending_call("b", "host.getInfo", false, Some(budget.clone()));
        bridge
            .pending
            .lock()
            .unwrap()
            .calls
            .insert("silent".into(), silent);
        assert_eq!(
            bridge.set_user_wait("silent", true).unwrap_err().code,
            "permission_denied"
        );
        assert_eq!(budget.pause_depth(), 0);
    }

    #[tokio::test]
    async fn user_wait_pauses_only_while_the_prompt_is_visible_and_processing_counts_after() {
        let budget = Arc::new(CallBudget::with_interactive_limit(
            Duration::from_millis(80),
            Duration::from_secs(2),
        ));
        let bridge = FrontendBridge::default();
        let (call, _receiver) = pending_call("a", "audio.sample", true, Some(budget.clone()));
        bridge
            .pending
            .lock()
            .unwrap()
            .calls
            .insert("req".into(), call);

        bridge.set_user_wait("req", true).unwrap();
        bridge.set_user_wait("req", true).unwrap();
        assert_eq!(budget.pause_depth(), 1);
        tokio::time::timeout(Duration::from_millis(130), budget.wait_expired())
            .await
            .expect_err("visible confirmation should pause the budget");

        bridge.set_user_wait("req", false).unwrap();
        assert_eq!(budget.pause_depth(), 0);
        let resumed = tokio::time::Instant::now();
        tokio::time::timeout(Duration::from_millis(240), budget.wait_expired())
            .await
            .expect("post-confirm processing must consume the remaining budget");
        assert!(
            resumed.elapsed() >= Duration::from_millis(40),
            "post-confirm processing time was not counted"
        );
        assert!(budget.interactive_waited() >= Duration::from_millis(100));
    }

    #[tokio::test]
    async fn user_wait_is_bounded_by_the_cap_and_released_when_the_pending_call_ends() {
        let capped = Arc::new(CallBudget::with_interactive_limit(
            Duration::from_millis(500),
            Duration::from_millis(40),
        ));
        let bridge = FrontendBridge::default();
        let (call, _receiver) = pending_call("a", "workspace.prompt", true, Some(capped.clone()));
        bridge
            .pending
            .lock()
            .unwrap()
            .calls
            .insert("capped".into(), call);
        bridge.set_user_wait("capped", true).unwrap();
        tokio::time::timeout(Duration::from_millis(220), capped.wait_expired())
            .await
            .expect("user wait must still expire at MAX_INTERACTIVE_WAIT");

        let released = Arc::new(CallBudget::with_interactive_limit(
            Duration::from_millis(80),
            Duration::from_secs(2),
        ));
        let (call, _receiver) = pending_call("b", "audio.sample", true, Some(released.clone()));
        bridge
            .pending
            .lock()
            .unwrap()
            .calls
            .insert("released".into(), call);
        bridge.set_user_wait("released", true).unwrap();
        assert_eq!(released.pause_depth(), 1);
        let pending = bridge
            .pending
            .lock()
            .unwrap()
            .calls
            .remove("released")
            .unwrap();
        drop(pending);
        assert_eq!(released.pause_depth(), 0);

        // A budget that already expired cannot be revived by a late wait.
        let expired = Arc::new(CallBudget::with_interactive_limit(
            Duration::ZERO,
            Duration::from_secs(1),
        ));
        let (call, _receiver) = pending_call("c", "audio.sample", true, Some(expired.clone()));
        bridge
            .pending
            .lock()
            .unwrap()
            .calls
            .insert("expired".into(), call);
        assert_eq!(
            bridge.set_user_wait("expired", true).unwrap_err().code,
            "timeout"
        );
        assert_eq!(expired.pause_depth(), 0);
    }

    #[tokio::test]
    async fn frontend_wait_deadline_preserves_sdk_limit_and_pauses_with_budget() {
        let slack = Duration::from_secs(1);
        let budget = Arc::new(CallBudget::new(Duration::from_secs(600)));
        let before = tokio::time::Instant::now();
        let started = budget.active_started();
        let deadline = frontend_wait_deadline(
            Some(&budget),
            Some(started),
            SDK_CALL_TIMEOUT,
            tokio::time::Instant::now(),
        );
        let after = tokio::time::Instant::now();
        assert!(deadline + slack >= before + SDK_CALL_TIMEOUT);
        assert!(deadline <= after + SDK_CALL_TIMEOUT + slack);
        assert!(deadline < budget.next_deadline());

        let pause = budget.pause_interactive();
        let started_paused = budget.active_started();
        let paused = frontend_wait_deadline(
            Some(&budget),
            Some(started_paused),
            SDK_CALL_TIMEOUT,
            tokio::time::Instant::now(),
        );
        assert_eq!(paused, budget.next_deadline());
        assert!(paused > tokio::time::Instant::now() + SDK_CALL_TIMEOUT);
        drop(pause);
        let resumed_before = tokio::time::Instant::now();
        let resumed = frontend_wait_deadline(
            Some(&budget),
            Some(started_paused),
            SDK_CALL_TIMEOUT,
            resumed_before,
        );
        let resumed_after = tokio::time::Instant::now();
        assert!(resumed + slack >= resumed_before + SDK_CALL_TIMEOUT);
        assert!(resumed <= resumed_after + SDK_CALL_TIMEOUT + slack);
        assert!(resumed < budget.next_deadline());

        let short = Arc::new(CallBudget::new(Duration::from_secs(5)));
        let short_started = short.active_started();
        let short_deadline = frontend_wait_deadline(
            Some(&short),
            Some(short_started),
            SDK_CALL_TIMEOUT,
            short.next_deadline(),
        );
        assert_eq!(short_deadline, short.next_deadline());
    }

    #[tokio::test]
    async fn dispatch_invalidation_targets_owning_plugin_and_marks_terminal() {
        let registry = Arc::new(DispatchCancellation::default());
        let mut first = registry
            .register_for("req-a".into(), Some("author.a"))
            .unwrap();
        let second = registry
            .register_for("req-b".into(), Some("author.b"))
            .unwrap();
        let anonymous = registry.register("req-none".into()).unwrap();
        registry.invalidate_plugin(
            "author.a",
            PluginFailure::new("stale_context", "插件授权已变更"),
        );
        tokio::time::timeout(Duration::from_millis(200), first.cancelled())
            .await
            .unwrap();
        assert_eq!(
            first
                .terminal()
                .result()
                .unwrap()
                .unwrap_err()
                .code
                .as_str(),
            "stale_context"
        );
        assert!(!second.cancel_token().is_cancelled());
        assert!(second.terminal().result().is_none());
        assert!(!anonymous.cancel_token().is_cancelled());
        assert!(anonymous.terminal().result().is_none());
        drop((first, second, anonymous));
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancel_timestamp_classifies_against_effective_deadline() {
        let registry = Arc::new(DispatchCancellation::default());
        let guard = registry
            .register_for("req-timestamp".into(), Some("author.a"))
            .unwrap();
        let budget = CallBudget::new(Duration::from_secs(5));
        assert!(registry.cancel("req-timestamp"));
        // Even if the terminal is classified later, the recorded cancel
        // timestamp precedes the deadline.
        let outcome = guard.terminal().cancel(
            tokio::time::Instant::now() + Duration::from_secs(30),
            &budget,
        );
        assert_eq!(outcome.unwrap_err().code, "cancelled");
        assert!(!registry.cancel("req-unknown"));
        drop(guard);
    }

    #[test]
    fn scheduled_commands_require_declared_scoped_task_grant() {
        let manifest = json!({
            "contributes": {
                "commands": [
                    {"id": "sync"},
                    {"id": "other"}
                ]
            }
        });
        let commands = manifest["contributes"].get("commands");
        let grants = [Grant {
            name: "tasks.background".into(),
            scope: Some(json!({"commands": ["sync"]})),
        }];
        assert!(scheduled_command_allowed(commands, &grants, "sync"));
        assert!(!scheduled_command_allowed(commands, &grants, "other"));
        assert!(!scheduled_command_allowed(commands, &grants, "undeclared"));
        assert!(!scheduled_command_allowed(commands, &[], "sync"));
        let no_task_grant = [Grant {
            name: "library.read".into(),
            scope: None,
        }];
        assert!(!scheduled_command_allowed(commands, &no_task_grant, "sync"));
        let mut outside_scope = grants.clone();
        outside_scope[0].scope = Some(json!({"commands": ["other"]}));
        assert!(!scheduled_command_allowed(commands, &outside_scope, "sync"));
    }

    #[test]
    fn wait_registry_clear_instance_releases_orphaned_running_entries() {
        let registry = Arc::new(WaitRegistry::default());
        let caller = WaitTask {
            instance: "instance-a".into(),
            task: "task-a".into(),
        };
        let target = WaitTask {
            instance: "instance-b".into(),
            task: "task-b".into(),
        };
        let caller_guard = registry.wait(caller, "instance-b").unwrap();
        let target_guard = registry.wait(target, "instance-c").unwrap();
        assert_eq!(registry.counts(), (2, 2));
        registry.clear_instance("instance-b");
        assert_eq!(registry.counts(), (0, 0));
        drop(target_guard);
        drop(caller_guard);
        assert_eq!(registry.counts(), (0, 0));
    }

    #[cfg(unix)]
    struct R25WaitHostConfig {
        owner: Arc<Owner>,
        waits: Arc<WaitRegistry>,
        target_runtime: Arc<std::sync::OnceLock<Arc<crate::plugin_runtime::PluginRuntime>>>,
        target_instance: Arc<std::sync::OnceLock<String>>,
        target_grants: Vec<Grant>,
        target_provider: &'static str,
        barrier: Arc<tokio::sync::Barrier>,
        barrier_enabled: Arc<AtomicBool>,
        enforce_cycle: Arc<AtomicBool>,
    }

    #[cfg(unix)]
    fn r25_wait_host(config: R25WaitHostConfig) -> HostCallback {
        let R25WaitHostConfig {
            owner,
            waits,
            target_runtime,
            target_instance,
            target_grants,
            target_provider,
            barrier,
            barrier_enabled,
            enforce_cycle,
        } = config;
        const CONTRACT: &str = "r25.echo";
        Arc::new(move |call: PluginCall| {
            let owner = owner.clone();
            let waits = waits.clone();
            let target_runtime = target_runtime.clone();
            let target_instance = target_instance.clone();
            let target_grants = target_grants.clone();
            let barrier = barrier.clone();
            let barrier_enabled = barrier_enabled.clone();
            let enforce_cycle = enforce_cycle.clone();
            Box::pin(async move {
                if call.method.starts_with('$') {
                    return Ok(Value::Null);
                }
                if call.method != "extensions.call" {
                    return Err(PluginFailure::new("unsupported", "unexpected host call"));
                }
                // Mirrors production provider_caller: nested provider calls and
                // self calls are rejected before any wait relation is recorded.
                if call.invocation == "extension" {
                    return Err(PluginFailure::new("conflict", "插件不能递归调用扩展接口"));
                }
                let request = call
                    .args
                    .first()
                    .and_then(Value::as_object)
                    .ok_or_else(|| PluginFailure::new("invalid_argument", "invalid call"))?;
                let provider = request
                    .get("provider")
                    .and_then(Value::as_str)
                    .ok_or_else(|| PluginFailure::new("invalid_argument", "missing provider"))?;
                let contract = request
                    .get("contract")
                    .and_then(Value::as_str)
                    .ok_or_else(|| PluginFailure::new("invalid_argument", "missing contract"))?;
                if provider == owner.id || provider != target_provider {
                    return Err(PluginFailure::new("conflict", "插件不能递归调用扩展接口"));
                }
                if contract != CONTRACT
                    || !providers::permits(
                        &owner.grants,
                        "extensions.call",
                        contract,
                        Some(provider),
                    )
                    || !providers::permits(&target_grants, "extensions.provide", contract, None)
                {
                    return Err(PluginFailure::new("permission_denied", "超出调用授权范围"));
                }
                if barrier_enabled.load(Ordering::Acquire) {
                    barrier.wait().await;
                }
                let runtime = target_runtime
                    .get()
                    .cloned()
                    .ok_or_else(|| PluginFailure::new("internal", "target runtime missing"))?;
                let target = target_instance
                    .get()
                    .cloned()
                    .ok_or_else(|| PluginFailure::new("internal", "target instance missing"))?;
                let _wait = if enforce_cycle.load(Ordering::Acquire) {
                    Some(waits.wait(
                        WaitTask {
                            instance: owner.instance.clone(),
                            task: call.operation.clone(),
                        },
                        &target,
                    )?)
                } else {
                    None
                };
                let payload = json!({
                    "contract": contract,
                    "version": request.get("version").cloned().unwrap_or(json!(1)),
                    "id": request.get("id").cloned().unwrap_or(Value::Null),
                    "method": request.get("method").cloned().unwrap_or(Value::Null),
                    "input": request.get("input").cloned().unwrap_or(Value::Null),
                    "context": {"fromExtension": owner.id},
                });
                let context = CallContext::new(
                    format!("r25-target-{}", call.operation),
                    CallOrigin::ExtensionCall,
                    Arc::new(CallBudget::new(Duration::from_secs(3))),
                );
                runtime
                    .invoke_with_context(
                        "extension",
                        payload,
                        context,
                        Some(format!("r25-target-op-{}", call.operation)),
                    )
                    .await
            })
        })
    }

    #[cfg(unix)]
    async fn r25_run_command(
        runtime: Arc<crate::plugin_runtime::PluginRuntime>,
        provider: &str,
        id: &str,
        budget_ms: u64,
    ) -> Result<Value, PluginFailure> {
        runtime
            .invoke_with_context(
                "command",
                json!({"id": "start", "args": {"provider": provider}, "context": {}}),
                CallContext::new(
                    id.to_owned(),
                    CallOrigin::ExtensionCall,
                    Arc::new(CallBudget::new(Duration::from_millis(budget_ms))),
                ),
                Some(id.to_owned()),
            )
            .await
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn r25_two_independent_commands_waiting_on_each_other_conflict_and_recover() {
        const SOURCE: &str = r#"
            export function activate(sdk) {
                sdk.extensions.provide({id: 'echo', contract: 'r25.echo', version: 1}, async () => 42);
                sdk.commands.bind('start', async args => {
                    return await sdk.extensions.call({
                        provider: args.provider,
                        contract: 'r25.echo',
                        version: 1,
                        id: 'echo',
                        method: 'echo',
                        input: {}
                    });
                });
            }
        "#;
        let grants_for = |provider: &str| {
            vec![
                Grant {
                    name: "extensions.call".into(),
                    scope: Some(json!({"contracts": ["r25.echo"], "providers": [provider]})),
                },
                Grant {
                    name: "extensions.provide".into(),
                    scope: Some(json!({"contracts": ["r25.echo"]})),
                },
            ]
        };
        let manifest = json!({"contributes": {"providers": [{"id": "echo", "title": "Echo", "contract": "r25.echo", "version": 1}]}});
        let mut owner_a = Owner::test_fixture(
            "demo.a",
            "1.0.0",
            &"a".repeat(64),
            "current",
            grants_for("demo.b"),
            1,
            u64::MAX,
        );
        owner_a.manifest = manifest.clone();
        let mut owner_b = Owner::test_fixture(
            "demo.b",
            "1.0.0",
            &"b".repeat(64),
            "current",
            grants_for("demo.a"),
            1,
            u64::MAX,
        );
        owner_b.manifest = manifest;
        let owner_a = Arc::new(owner_a);
        let owner_b = Arc::new(owner_b);
        let instance_a = owner_a.instance.clone();
        let instance_b = owner_b.instance.clone();
        let waits = Arc::new(WaitRegistry::default());
        let slot_a: Arc<std::sync::OnceLock<Arc<crate::plugin_runtime::PluginRuntime>>> =
            Arc::new(std::sync::OnceLock::new());
        let slot_b: Arc<std::sync::OnceLock<Arc<crate::plugin_runtime::PluginRuntime>>> =
            Arc::new(std::sync::OnceLock::new());
        let target_a: Arc<std::sync::OnceLock<String>> = Arc::new(std::sync::OnceLock::new());
        let target_b: Arc<std::sync::OnceLock<String>> = Arc::new(std::sync::OnceLock::new());
        target_a.set(instance_a.clone()).ok();
        target_b.set(instance_b.clone()).ok();
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let barrier_enabled = Arc::new(AtomicBool::new(true));
        let enforce_cycle = Arc::new(AtomicBool::new(false));
        let host_a = r25_wait_host(R25WaitHostConfig {
            owner: owner_a.clone(),
            waits: waits.clone(),
            target_runtime: slot_b.clone(),
            target_instance: target_b.clone(),
            target_grants: owner_b.grants.clone(),
            target_provider: "demo.b",
            barrier: barrier.clone(),
            barrier_enabled: barrier_enabled.clone(),
            enforce_cycle: enforce_cycle.clone(),
        });
        let host_b = r25_wait_host(R25WaitHostConfig {
            owner: owner_b.clone(),
            waits: waits.clone(),
            target_runtime: slot_a.clone(),
            target_instance: target_a.clone(),
            target_grants: owner_a.grants.clone(),
            target_provider: "demo.a",
            barrier: barrier.clone(),
            barrier_enabled: barrier_enabled.clone(),
            enforce_cycle: enforce_cycle.clone(),
        });
        let runtime_a = Arc::new(
            crate::plugin_runtime::start_embedded_for_test(
                SOURCE.into(),
                json!({"reason": "command"}),
                host_a,
            )
            .await
            .unwrap(),
        );
        let runtime_b = Arc::new(
            crate::plugin_runtime::start_embedded_for_test(
                SOURCE.into(),
                json!({"reason": "command"}),
                host_b,
            )
            .await
            .unwrap(),
        );
        slot_a.set(runtime_a.clone()).ok();
        slot_b.set(runtime_b.clone()).ok();
        // Unrepaired baseline: the same two independent commands reach the
        // forwarding barrier, wait behind each other's serial command, and both
        // hit their call budget without any cycle detection.
        let (base_a, base_b) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(
                r25_run_command(runtime_a.clone(), "demo.b", "r25-base-a", 150),
                r25_run_command(runtime_b.clone(), "demo.a", "r25-base-b", 150),
            )
        })
        .await
        .expect("unrepaired cycle must rely on caller budgets");
        assert_eq!(base_a.unwrap_err().code, "timeout");
        assert_eq!(base_b.unwrap_err().code, "timeout");
        assert_eq!(waits.counts(), (0, 0));
        tokio::time::sleep(Duration::from_millis(20)).await;
        enforce_cycle.store(true, Ordering::Release);
        let (a, b) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(
                r25_run_command(runtime_a.clone(), "demo.b", "r25-command-a", 3000),
                r25_run_command(runtime_b.clone(), "demo.a", "r25-command-b", 3000),
            )
        })
        .await
        .expect("independent wait cycle must be rejected before the outer timeout");
        let (a, b) = (a, b);
        let (value, conflict) = match (a, b) {
            (Ok(value), Err(error)) | (Err(error), Ok(value)) => (value, error),
            (Ok(left), Ok(right)) => panic!("expected one conflict, got {left} and {right}"),
            (Err(left), Err(right)) => {
                panic!("expected one success, got {} and {}", left.code, right.code)
            }
        };
        assert_eq!(value, json!(42));
        assert_eq!(conflict.code, "conflict");
        assert_eq!(
            waits.counts(),
            (0, 0),
            "wait edges and running tasks must be released on success and conflict"
        );
        // After the cycle is broken, a normal one-way provider call still works.
        barrier_enabled.store(false, Ordering::Release);
        let single = runtime_a
            .invoke_with_context(
                "command",
                json!({"id": "start", "args": {"provider": "demo.b"}, "context": {}}),
                CallContext::new(
                    "r25-single".to_owned(),
                    CallOrigin::ExtensionCall,
                    Arc::new(CallBudget::new(Duration::from_secs(3))),
                ),
                Some("r25-single".to_owned()),
            )
            .await
            .unwrap();
        assert_eq!(single, json!(42));
        assert_eq!(waits.counts(), (0, 0));
        runtime_a.stop();
        runtime_b.stop();
    }

    struct R22Registry {
        path: std::path::PathBuf,
        registry: PluginRegistry,
    }

    impl R22Registry {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("bilimusic-r22-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            let registry =
                PluginRegistry::new(path.clone(), semver::Version::new(0, 6, 2), "app.resonance");
            Self { path, registry }
        }
    }

    impl Drop for R22Registry {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn r22_expiry() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 3600
    }

    fn r22_plugin(digest: &str, grants: Vec<Grant>, source: &str) -> ExecutablePlugin {
        ExecutablePlugin::test_fixture(
            "demo.r22",
            semver::Version::new(1, 0, 0),
            digest,
            grants,
            source,
        )
    }

    fn r22_owner(plugin: &ExecutablePlugin, account: &str, epoch: u64, expires_at: u64) -> Owner {
        Owner::test_fixture(
            &plugin.manifest.id,
            &plugin.manifest.version.to_string(),
            &plugin.digest,
            account,
            plugin.grants.clone(),
            epoch,
            expires_at,
        )
    }

    #[cfg(unix)]
    fn r22_host_callback() -> HostCallback {
        Arc::new(|_call| Box::pin(async { Ok(Value::Null) }))
    }

    #[cfg(unix)]
    async fn r22_running_instance(owner: Owner, source: &str) -> Arc<Instance> {
        let runtime = crate::plugin_runtime::start_embedded_for_test(
            source.to_owned(),
            json!({"reason": "test"}),
            r22_host_callback(),
        )
        .await
        .expect("embedded plugin runtime");
        Arc::new(Instance {
            owner: Arc::new(owner),
            runtime,
            opened_pages: Mutex::default(),
        })
    }

    #[cfg(unix)]
    async fn r22_ready(source: &str) -> (PluginHost, R22Registry, ExecutablePlugin, Arc<Instance>) {
        let registry = R22Registry::new();
        let plugin = r22_plugin(&"a".repeat(64), Vec::new(), source);
        let expires = r22_expiry();
        registry.registry.test_set_desktop_catalog(&plugin, expires);
        let epoch = registry.registry.executable_epoch_stamp();
        let owner = r22_owner(&plugin, "current", epoch, expires);
        let instance = r22_running_instance(owner, source).await;
        let host = PluginHost::default();
        host.instances
            .lock()
            .await
            .insert(plugin.manifest.id.clone(), instance.clone());
        (host, registry, plugin, instance)
    }

    #[cfg(unix)]
    async fn r22_stop(instance: &Arc<Instance>) {
        instance.runtime.stop();
        let _ = tokio::time::timeout(Duration::from_millis(500), instance.runtime.closed()).await;
    }

    #[test]
    fn owner_matches_plugin_and_authority_checks_cover_version_grants_epoch_and_expiry() {
        let registry = R22Registry::new();
        let plugin = r22_plugin(
            &"a".repeat(64),
            vec![Grant {
                name: "views.open".into(),
                scope: None,
            }],
            "export function activate() {}",
        );
        let expires = r22_expiry();
        registry.registry.test_set_desktop_catalog(&plugin, expires);
        let epoch = registry.registry.executable_epoch_stamp();
        let owner = r22_owner(&plugin, "current", epoch, expires);
        assert!(owner.matches_plugin(&plugin));
        assert!(owner.authority_active_in(&registry.registry));

        let mut changed = plugin.clone();
        changed.manifest.version = semver::Version::new(2, 0, 0);
        assert!(!owner.matches_plugin(&changed));
        let mut changed = plugin.clone();
        changed.digest = "b".repeat(64);
        assert!(!owner.matches_plugin(&changed));
        let mut changed = plugin.clone();
        changed.grants = Vec::new();
        assert!(!owner.matches_plugin(&changed));

        registry.registry.test_bump_authority_epoch();
        assert!(!owner.authority_active_in(&registry.registry));
        let new_epoch = registry.registry.executable_epoch_stamp();
        let expired = r22_owner(&plugin, "current", new_epoch, 1);
        assert!(!expired.authority_active_in(&registry.registry));
        let live = r22_owner(&plugin, "current", new_epoch, expires);
        assert!(live.authority_active_in(&registry.registry));
        let inactive = r22_owner(&plugin, "current", new_epoch, expires);
        inactive.active.store(false, Ordering::Release);
        assert!(!inactive.matches_plugin(&plugin));
        assert!(!inactive.authority_active_in(&registry.registry));
    }

    #[tokio::test]
    async fn activation_identity_checks_reject_stale_generation_account_safe_mode_authority_and_cooldown()
     {
        let registry = R22Registry::new();
        let plugin = r22_plugin(&"a".repeat(64), Vec::new(), "export function activate() {}");
        let expires = r22_expiry();
        registry.registry.test_set_desktop_catalog(&plugin, expires);
        let host = PluginHost::default();
        let generation = *host.generation.borrow();
        let no_stop = |_: &Arc<Instance>, _: StopReason| panic!("must not stop");
        let cancelled = |result: Result<ActivationPlan, PluginFailure>| match result {
            Err(error) => error.code,
            Ok(_) => panic!("expected rejection"),
        };
        assert_eq!(
            cancelled(
                host.plan_activation(
                    ActivationTarget {
                        plugin: &plugin,
                        account: "current",
                        generation: generation + 1,
                        registry: &registry.registry,
                    },
                    || Ok("current".into()),
                    || Ok(false),
                    no_stop,
                )
                .await,
            ),
            "cancelled"
        );
        assert_eq!(
            cancelled(
                host.plan_activation(
                    ActivationTarget {
                        plugin: &plugin,
                        account: "current",
                        generation,
                        registry: &registry.registry,
                    },
                    || Ok("other".into()),
                    || Ok(false),
                    no_stop,
                )
                .await,
            ),
            "cancelled"
        );
        assert_eq!(
            cancelled(
                host.plan_activation(
                    ActivationTarget {
                        plugin: &plugin,
                        account: "current",
                        generation,
                        registry: &registry.registry,
                    },
                    || Ok("current".into()),
                    || Ok(true),
                    no_stop,
                )
                .await,
            ),
            "cancelled"
        );
        registry.registry.test_clear_desktop_catalog();
        assert_eq!(
            cancelled(
                host.plan_activation(
                    ActivationTarget {
                        plugin: &plugin,
                        account: "current",
                        generation,
                        registry: &registry.registry,
                    },
                    || Ok("current".into()),
                    || Ok(false),
                    no_stop,
                )
                .await,
            ),
            "cancelled"
        );
        registry.registry.test_set_desktop_catalog(&plugin, expires);
        for _ in 0..3 {
            host.record_fault(&plugin.manifest.id, &plugin.digest);
        }
        assert_eq!(
            cancelled(
                host.plan_activation(
                    ActivationTarget {
                        plugin: &plugin,
                        account: "current",
                        generation,
                        registry: &registry.registry,
                    },
                    || Ok("current".into()),
                    || Ok(false),
                    no_stop,
                )
                .await,
            ),
            "plugin_cooldown"
        );
        assert_eq!(host.reuse_metrics.source_copies.load(Ordering::Acquire), 0);
        assert_eq!(host.reuse_metrics.reuse_hits.load(Ordering::Acquire), 0);
        assert_eq!(host.reuse_metrics.fast_reuses.load(Ordering::Acquire), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn active_instance_hit_skips_source_copy_and_manifest_work() {
        const SOURCE: &str = "export function activate() {}";
        let (host, registry, plugin, instance) = r22_ready(SOURCE).await;
        let generation = *host.generation.borrow();
        let plan = host
            .plan_activation(
                ActivationTarget {
                    plugin: &plugin,
                    account: "current",
                    generation,
                    registry: &registry.registry,
                },
                || Ok("current".into()),
                || Ok(false),
                |_, _| panic!("a valid hit must not stop the instance"),
            )
            .await
            .unwrap();
        match plan {
            ActivationPlan::Reuse(reused) => {
                assert!(Arc::ptr_eq(&reused, &instance));
                assert_eq!(reused.owner.instance, instance.owner.instance);
            }
            ActivationPlan::Start(_) => panic!("expected active instance reuse"),
        }
        assert_eq!(host.reuse_metrics.source_copies.load(Ordering::Acquire), 0);
        assert_eq!(host.reuse_metrics.reuse_hits.load(Ordering::Acquire), 1);
        assert_eq!(host.reuse_metrics.fast_reuses.load(Ordering::Acquire), 1);
        assert_eq!(
            host.reuse_metrics.reuse_rejections.load(Ordering::Acquire),
            0
        );
        assert!(instance.runtime.is_running());
        assert!(Arc::ptr_eq(
            host.instances
                .lock()
                .await
                .get(&plugin.manifest.id)
                .unwrap(),
            &instance
        ));
        r22_stop(&instance).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn disabling_acceleration_restores_copy_before_reuse_order() {
        const SOURCE: &str = "export function activate() {}";
        let (host, registry, plugin, instance) = r22_ready(SOURCE).await;
        let generation = *host.generation.borrow();
        assert!(!registry.registry.page_acceleration(Some(false)).unwrap());
        let plan = host
            .plan_activation(
                ActivationTarget {
                    plugin: &plugin,
                    account: "current",
                    generation,
                    registry: &registry.registry,
                },
                || Ok("current".into()),
                || Ok(false),
                |_, _| panic!("a valid slow-path hit must not stop the instance"),
            )
            .await
            .unwrap();
        match plan {
            ActivationPlan::Reuse(reused) => assert!(Arc::ptr_eq(&reused, &instance)),
            ActivationPlan::Start(_) => panic!("expected original slow-path reuse"),
        }
        assert_eq!(host.reuse_metrics.source_copies.load(Ordering::Acquire), 1);
        assert_eq!(host.reuse_metrics.fast_reuses.load(Ordering::Acquire), 0);
        assert_eq!(host.reuse_metrics.reuse_hits.load(Ordering::Acquire), 1);

        assert!(registry.registry.page_acceleration(Some(true)).unwrap());
        let plan = host
            .plan_activation(
                ActivationTarget {
                    plugin: &plugin,
                    account: "current",
                    generation,
                    registry: &registry.registry,
                },
                || Ok("current".into()),
                || Ok(false),
                |_, _| panic!("a valid hit must not stop the instance"),
            )
            .await
            .unwrap();
        match plan {
            ActivationPlan::Reuse(reused) => assert!(Arc::ptr_eq(&reused, &instance)),
            ActivationPlan::Start(_) => panic!("expected fast-path reuse after re-enable"),
        }
        assert_eq!(host.reuse_metrics.source_copies.load(Ordering::Acquire), 1);
        assert_eq!(host.reuse_metrics.fast_reuses.load(Ordering::Acquire), 1);
        assert_eq!(host.reuse_metrics.reuse_hits.load(Ordering::Acquire), 2);
        r22_stop(&instance).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stale_or_cross_identity_instances_are_never_reused() {
        const SOURCE: &str = "export function activate() {}";
        enum Stale {
            Account,
            Digest,
            Version,
            Grants,
            Inactive,
            Epoch,
            Expired,
            Stopped,
        }
        for case in [
            Stale::Account,
            Stale::Digest,
            Stale::Version,
            Stale::Grants,
            Stale::Inactive,
            Stale::Epoch,
            Stale::Expired,
            Stale::Stopped,
        ] {
            let name = match case {
                Stale::Account => "account",
                Stale::Digest => "digest",
                Stale::Version => "version",
                Stale::Grants => "grants",
                Stale::Inactive => "inactive",
                Stale::Epoch => "epoch",
                Stale::Expired => "expired",
                Stale::Stopped => "stopped",
            };
            let registry = R22Registry::new();
            let digest = "a".repeat(64);
            let grants = vec![Grant {
                name: "views.open".into(),
                scope: None,
            }];
            let plugin = r22_plugin(&digest, grants.clone(), SOURCE);
            let expires = r22_expiry();
            registry.registry.test_set_desktop_catalog(&plugin, expires);
            let epoch = registry.registry.executable_epoch_stamp();
            let owner = match case {
                Stale::Account => r22_owner(&plugin, "other", epoch, expires),
                Stale::Digest => Owner::test_fixture(
                    &plugin.manifest.id,
                    &plugin.manifest.version.to_string(),
                    &"b".repeat(64),
                    "current",
                    grants.clone(),
                    epoch,
                    expires,
                ),
                Stale::Version => Owner::test_fixture(
                    &plugin.manifest.id,
                    "0.9.0",
                    &plugin.digest,
                    "current",
                    grants.clone(),
                    epoch,
                    expires,
                ),
                Stale::Grants => Owner::test_fixture(
                    &plugin.manifest.id,
                    &plugin.manifest.version.to_string(),
                    &plugin.digest,
                    "current",
                    Vec::new(),
                    epoch,
                    expires,
                ),
                Stale::Inactive => {
                    let owner = r22_owner(&plugin, "current", epoch, expires);
                    owner.active.store(false, Ordering::Release);
                    owner
                }
                Stale::Epoch => r22_owner(&plugin, "current", epoch + 1, expires),
                Stale::Expired => r22_owner(&plugin, "current", epoch, 1),
                Stale::Stopped => r22_owner(&plugin, "current", epoch, expires),
            };
            let instance = r22_running_instance(owner, SOURCE).await;
            let host = PluginHost::default();
            host.instances
                .lock()
                .await
                .insert(plugin.manifest.id.clone(), instance.clone());
            if matches!(case, Stale::Stopped) {
                r22_stop(&instance).await;
            }
            let generation = *host.generation.borrow();
            let stopped = Mutex::new(None);
            let plan = host
                .plan_activation(
                    ActivationTarget {
                        plugin: &plugin,
                        account: "current",
                        generation,
                        registry: &registry.registry,
                    },
                    || Ok("current".into()),
                    || Ok(false),
                    |current, reason| {
                        *stopped.lock().unwrap() = Some(reason.as_str());
                        host.deactivate_owner(&current.owner);
                        host.pages.close_instance(&current.owner.instance);
                        current.runtime.begin_deactivation(reason.as_str());
                    },
                )
                .await
                .unwrap();
            match plan {
                ActivationPlan::Start(prepared) => {
                    assert_eq!(prepared.digest, plugin.digest, "{name}");
                    assert_eq!(prepared.source, SOURCE, "{name}");
                }
                ActivationPlan::Reuse(_) => panic!("cross-identity case {name} reused"),
            }
            assert_eq!(
                host.reuse_metrics.reuse_hits.load(Ordering::Acquire),
                0,
                "{name}"
            );
            assert_eq!(
                host.reuse_metrics.fast_reuses.load(Ordering::Acquire),
                0,
                "{name}"
            );
            assert!(
                host.reuse_metrics.reuse_rejections.load(Ordering::Acquire) >= 1,
                "{name}"
            );
            assert_eq!(
                host.reuse_metrics.source_copies.load(Ordering::Acquire),
                1,
                "{name}"
            );
            assert!(
                host.instances
                    .lock()
                    .await
                    .get(&plugin.manifest.id)
                    .is_none()
            );
            assert!(!instance.owner.is_active(), "{name}");
            assert!(stopped.lock().unwrap().is_some(), "{name}");
            r22_stop(&instance).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fast_reuse_rechecks_identity_after_waiting_for_instance_lock() {
        const SOURCE: &str = "export function activate() {}";
        let (host, registry, plugin, instance) = r22_ready(SOURCE).await;
        let generation = *host.generation.borrow();

        let reads = AtomicUsize::new(0);
        let read_account = || {
            if reads.fetch_add(1, Ordering::AcqRel) == 0 {
                Ok("current".to_string())
            } else {
                Ok("other".to_string())
            }
        };
        let guard = host.instances.lock().await;
        let mut future = Box::pin(host.plan_activation(
            ActivationTarget {
                plugin: &plugin,
                account: "current",
                generation,
                registry: &registry.registry,
            },
            &read_account,
            || Ok(false),
            |_, _| panic!("must not stop on stale identity"),
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut future)
                .await
                .is_err()
        );
        assert_eq!(reads.load(Ordering::Acquire), 1);
        drop(guard);
        match future.await {
            Err(error) => assert_eq!(error.code, "cancelled"),
            Ok(_) => panic!("stale account after lock wait must not reuse"),
        }
        assert_eq!(reads.load(Ordering::Acquire), 2);
        assert_eq!(host.reuse_metrics.fast_reuses.load(Ordering::Acquire), 0);
        assert_eq!(host.reuse_metrics.reuse_hits.load(Ordering::Acquire), 0);

        let reads = AtomicUsize::new(0);
        let read_account = || {
            reads.fetch_add(1, Ordering::AcqRel);
            Ok("current".to_string())
        };
        let guard = host.instances.lock().await;
        let mut future = Box::pin(host.plan_activation(
            ActivationTarget {
                plugin: &plugin,
                account: "current",
                generation,
                registry: &registry.registry,
            },
            &read_account,
            || Ok(false),
            |_, _| panic!("must not stop on stale generation"),
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut future)
                .await
                .is_err()
        );
        host.invalidate();
        drop(guard);
        match future.await {
            Err(error) => assert_eq!(error.code, "cancelled"),
            Ok(_) => panic!("stale generation after lock wait must not reuse"),
        }
        assert_eq!(reads.load(Ordering::Acquire), 1);
        assert_eq!(host.reuse_metrics.fast_reuses.load(Ordering::Acquire), 0);
        assert_eq!(host.reuse_metrics.reuse_hits.load(Ordering::Acquire), 0);
        r22_stop(&instance).await;
    }

    #[tokio::test]
    async fn slow_reuse_rechecks_identity_after_waiting_for_instance_lock() {
        const SOURCE: &str = "export function activate() {}";
        let registry = R22Registry::new();
        let plugin = r22_plugin(&"a".repeat(64), Vec::new(), SOURCE);
        let expires = r22_expiry();
        registry.registry.test_set_desktop_catalog(&plugin, expires);
        let epoch = registry.registry.executable_epoch_stamp();
        let owner = r22_owner(&plugin, "current", epoch, expires);
        let instance = Arc::new(Instance {
            owner: Arc::new(owner),
            runtime: PluginRuntime::test_fixture_running(),
            opened_pages: Mutex::default(),
        });
        let host = PluginHost::default();
        host.instances
            .lock()
            .await
            .insert(plugin.manifest.id.clone(), instance.clone());
        let generation = *host.generation.borrow();
        assert!(!registry.registry.page_acceleration(Some(false)).unwrap());

        let account_reads = AtomicUsize::new(0);
        let read_account = || {
            if account_reads.fetch_add(1, Ordering::AcqRel) == 0 {
                Ok("current".to_string())
            } else {
                Ok("other".to_string())
            }
        };
        let guard = host.instances.lock().await;
        let mut future = Box::pin(host.plan_activation(
            ActivationTarget {
                plugin: &plugin,
                account: "current",
                generation,
                registry: &registry.registry,
            },
            &read_account,
            || Ok(false),
            |_, _| panic!("must not stop on stale account"),
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut future)
                .await
                .is_err()
        );
        assert_eq!(account_reads.load(Ordering::Acquire), 1);
        drop(guard);
        match future.await {
            Err(error) => assert_eq!(error.code, "cancelled"),
            Ok(_) => panic!("stale account after lock wait must not reuse"),
        }
        assert_eq!(account_reads.load(Ordering::Acquire), 2);

        let safe_mode_reads = AtomicUsize::new(0);
        let read_safe_mode = || {
            if safe_mode_reads.fetch_add(1, Ordering::AcqRel) == 0 {
                Ok(false)
            } else {
                Ok(true)
            }
        };
        let guard = host.instances.lock().await;
        let mut future = Box::pin(host.plan_activation(
            ActivationTarget {
                plugin: &plugin,
                account: "current",
                generation,
                registry: &registry.registry,
            },
            || Ok("current".to_string()),
            &read_safe_mode,
            |_, _| panic!("must not stop when safe mode changes"),
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut future)
                .await
                .is_err()
        );
        assert_eq!(safe_mode_reads.load(Ordering::Acquire), 1);
        drop(guard);
        match future.await {
            Err(error) => assert_eq!(error.code, "cancelled"),
            Ok(_) => panic!("safe mode change after lock wait must not reuse"),
        }
        assert_eq!(safe_mode_reads.load(Ordering::Acquire), 2);

        let guard = host.instances.lock().await;
        let mut future = Box::pin(host.plan_activation(
            ActivationTarget {
                plugin: &plugin,
                account: "current",
                generation,
                registry: &registry.registry,
            },
            || Ok("current".to_string()),
            || Ok(false),
            |_, _| panic!("must not stop on stale generation"),
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut future)
                .await
                .is_err()
        );
        host.invalidate();
        drop(guard);
        match future.await {
            Err(error) => assert_eq!(error.code, "cancelled"),
            Ok(_) => panic!("stale generation after lock wait must not reuse"),
        }

        assert_eq!(host.reuse_metrics.source_copies.load(Ordering::Acquire), 3);
        assert_eq!(host.reuse_metrics.fast_reuses.load(Ordering::Acquire), 0);
        assert_eq!(host.reuse_metrics.reuse_hits.load(Ordering::Acquire), 0);
        assert!(instance.runtime.is_running());
        instance.runtime.stop();
    }

    #[cfg(unix)]
    #[derive(Clone, serde::Serialize)]
    struct R22Sample {
        direction: String,
        iteration: usize,
        order: usize,
        arm: String,
        duration_ns: u64,
        ok: bool,
        error: Option<String>,
        source_copies: usize,
        reuse_hit: bool,
        peak_rss_bytes: u64,
    }

    #[cfg(unix)]
    use crate::infrastructure::storage_governance::test_peak_rss_bytes as r22_peak_rss_bytes;

    #[cfg(unix)]
    fn r22_rustc_version() -> String {
        std::process::Command::new("rustc")
            .arg("--version")
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .unwrap_or_else(|| "unknown".into())
    }

    #[cfg(unix)]
    struct R22Fixture<'a> {
        host: &'a PluginHost,
        registry: &'a PluginRegistry,
        plugin: &'a ExecutablePlugin,
        instance: &'a Arc<Instance>,
        generation: u64,
    }

    #[cfg(unix)]
    struct R22Case<'a> {
        direction: &'a str,
        iteration: usize,
        order: usize,
        arm: &'a str,
    }

    #[cfg(unix)]
    async fn r22_measure(fixture: &R22Fixture<'_>, case: &R22Case<'_>) -> R22Sample {
        let R22Fixture {
            host,
            registry,
            plugin,
            instance,
            generation,
        } = *fixture;
        let R22Case {
            direction,
            iteration,
            order,
            arm,
        } = *case;
        let enabled = arm == "B";
        assert_eq!(
            registry.page_acceleration(Some(enabled)).unwrap(),
            enabled,
            "switch acceleration outside the timed region"
        );
        let copies_before = host.reuse_metrics.source_copies.load(Ordering::Acquire);
        let hits_before = host.reuse_metrics.reuse_hits.load(Ordering::Acquire);
        let started = Instant::now();
        let result = host
            .plan_activation(
                ActivationTarget {
                    plugin,
                    account: "current",
                    generation,
                    registry,
                },
                || Ok("current".into()),
                || Ok(false),
                |_, _| {},
            )
            .await;
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        let copies_after = host.reuse_metrics.source_copies.load(Ordering::Acquire);
        let hits_after = host.reuse_metrics.reuse_hits.load(Ordering::Acquire);
        let reuse_hit = hits_after > hits_before;
        let (ok, error) = match result {
            Ok(ActivationPlan::Reuse(reused)) if Arc::ptr_eq(&reused, instance) => (true, None),
            Ok(ActivationPlan::Reuse(_)) => (false, Some("reused different instance".into())),
            Ok(ActivationPlan::Start(_)) => (false, Some("unexpected start".into())),
            Err(error) => (false, Some(error.code)),
        };
        R22Sample {
            direction: direction.into(),
            iteration,
            order,
            arm: arm.into(),
            duration_ns,
            ok,
            error,
            source_copies: copies_after - copies_before,
            reuse_hit,
            peak_rss_bytes: r22_peak_rss_bytes(),
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "R22 benchmark; run with --ignored --nocapture"]
    async fn r22_fast_reuse_benchmark() {
        const ROUNDS: usize = 30;
        let source = {
            let mut source = String::with_capacity(256 * 1024 + 64);
            source.push_str("/*");
            source.push_str(&"r22-source-padding;".repeat(256 * 1024 / 19));
            source.push_str("*/\nexport function activate() {}\n");
            source
        };
        let registry_holder = R22Registry::new();
        let plugin = r22_plugin(&"a".repeat(64), Vec::new(), &source);
        let expires = r22_expiry();
        registry_holder
            .registry
            .test_set_desktop_catalog(&plugin, expires);
        let epoch = registry_holder.registry.executable_epoch_stamp();
        let owner = r22_owner(&plugin, "current", epoch, expires);
        let instance = r22_running_instance(owner, &source).await;
        let host = PluginHost::default();
        host.instances
            .lock()
            .await
            .insert(plugin.manifest.id.clone(), instance.clone());
        let generation = *host.generation.borrow();

        let fixture = R22Fixture {
            host: &host,
            registry: &registry_holder.registry,
            plugin: &plugin,
            instance: &instance,
            generation,
        };
        let mut samples = Vec::new();
        for direction in ["forward", "reverse"] {
            for iteration in 0..ROUNDS {
                let arms = if direction == "forward" {
                    ["A0", "B", "A1"]
                } else {
                    ["A1", "B", "A0"]
                };
                for (order, arm) in arms.into_iter().enumerate() {
                    let case = R22Case {
                        direction,
                        iteration,
                        order,
                        arm,
                    };
                    samples.push(r22_measure(&fixture, &case).await);
                }
            }
        }

        let mut summary = serde_json::Map::new();
        let mut failures = 0usize;
        for arm in ["A0", "B", "A1"] {
            let arm_samples: Vec<&R22Sample> =
                samples.iter().filter(|sample| sample.arm == arm).collect();
            let mut durations: Vec<u64> = arm_samples
                .iter()
                .filter(|sample| sample.ok)
                .map(|sample| sample.duration_ns)
                .collect();
            durations.sort_unstable();
            let arm_failures = arm_samples.iter().filter(|sample| !sample.ok).count();
            failures += arm_failures;
            let percentile = |quantile: f64| -> Option<f64> {
                if durations.is_empty() {
                    return None;
                }
                let index = ((durations.len() as f64 - 1.0) * quantile).round() as usize;
                Some(durations[index] as f64 / 1_000_000.0)
            };
            summary.insert(
                arm.to_owned(),
                json!({
                    "samples": arm_samples.len(),
                    "failures": arm_failures,
                    "source_copies_total": arm_samples.iter().map(|sample| sample.source_copies).sum::<usize>(),
                    "reuse_hits": arm_samples.iter().filter(|sample| sample.reuse_hit).count(),
                    "duration_ms": {
                        "min": durations.first().map(|value| *value as f64 / 1_000_000.0),
                        "p50": percentile(0.5),
                        "p95": percentile(0.95),
                        "max": durations.last().map(|value| *value as f64 / 1_000_000.0),
                    },
                    "peak_rss_bytes": arm_samples.iter().map(|sample| sample.peak_rss_bytes).max().unwrap_or(0),
                }),
            );
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let environment = json!({
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
            "rustc": r22_rustc_version(),
            "source_bytes": source.len(),
            "manifest_bytes": serde_json::to_vec(&plugin.manifest).map(|bytes| bytes.len()).unwrap_or(0),
            "iterations_per_arm_per_direction": ROUNDS,
            "directions": ["A0/B/A1", "A1/B/A0"],
            "arms": {
                "A0": "page_acceleration disabled (original order: prepare source before instance hit)",
                "B": "page_acceleration enabled (fast reuse before manifest serialization and source copy)",
                "A1": "page_acceleration disabled (same baseline as A0, interleaved after B)",
            },
            "process_peak_rss_bytes": r22_peak_rss_bytes(),
            "note": "Measures production PluginHost::plan_activation with real PluginRegistry, Owner, ExecutablePlugin and embedded QuickJS PluginRuntime; excludes Tauri AppHandle account/safe-mode state access, worker startup and full desktop/device UI path.",
        });
        let report = json!({
            "benchmark": "r22-fast-reuse",
            "generated_at_unix": now,
            "environment": environment,
            "summary": &summary,
            "samples": &samples,
        });
        let output_dir = std::env::var_os("BILIMUSIC_R22_BENCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("bilimusic-r22-bench"));
        std::fs::create_dir_all(&output_dir).unwrap();
        std::fs::write(
            output_dir.join("R22-bench.json"),
            serde_json::to_vec_pretty(&report).unwrap(),
        )
        .unwrap();
        let mut csv = String::from(
            "direction,iteration,order,arm,duration_ns,ok,error,source_copies,reuse_hit,peak_rss_bytes\n",
        );
        for sample in &samples {
            csv.push_str(&format!(
                "{},{},{},{},{},{},{},{},{},{}\n",
                sample.direction,
                sample.iteration,
                sample.order,
                sample.arm,
                sample.duration_ns,
                sample.ok,
                sample.error.as_deref().unwrap_or(""),
                sample.source_copies,
                sample.reuse_hit,
                sample.peak_rss_bytes
            ));
        }
        std::fs::write(output_dir.join("R22-bench.csv"), csv).unwrap();
        println!("R22 benchmark output: {}", output_dir.display());
        println!("{}", serde_json::to_string_pretty(&summary).unwrap());
        r22_stop(&instance).await;
        assert_eq!(failures, 0, "R22 benchmark recorded failures");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reconcile_publication_instances_stops_deactivated_and_revoked_workers() {
        use crate::infrastructure::plugins::PlanConsent;
        use std::collections::{BTreeMap, BTreeSet};
        use std::io::{Cursor, Write};

        fn build_package(id: &str, version: &str) -> Vec<u8> {
            let manifest = json!({
                "format": "bmplugin/1",
                "id": id,
                "version": version,
                "hostApiVersion": 1,
                "minAppVersion": "0.4.7",
                "platforms": ["windows", "macos", "linux"],
                "permissions": [],
                "entry": "code/main.js",
            });
            let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("manifest.json", options).unwrap();
            zip.write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            zip.start_file("code/main.js", options).unwrap();
            zip.write_all(b"export function activate() {}").unwrap();
            zip.finish().unwrap().into_inner()
        }

        let temp = tempfile::tempdir().unwrap();
        let registry = PluginRegistry::new(
            temp.path().to_path_buf(),
            semver::Version::new(0, 6, 5),
            "app.bilimusic",
        )
        .with_testbed_overlay();
        let id_disable = "demo.disable";
        let id_revoke = "demo.revoke";
        let version = semver::Version::new(1, 0, 0);
        for id in [id_disable, id_revoke] {
            registry
                .testbed_add_local_package(&build_package(id, "1.0.0"), Some(id))
                .unwrap();
            let plan = registry
                .preview_install_plan(id, &version, &BTreeSet::new(), "first", || Ok(()))
                .await
                .unwrap();
            registry
                .apply_install_plan(
                    PlanConsent {
                        id: plan.id,
                        target: id.into(),
                        version: version.clone(),
                        omitted: BTreeSet::new(),
                        grants: BTreeMap::new(),
                    },
                    "first",
                    |_, _, storage| async move { Ok(storage) },
                    || Ok(()),
                )
                .await
                .unwrap();
        }
        let plugin_disable = registry.active_executable(id_disable).await.unwrap();
        let plugin_revoke = registry.active_executable(id_revoke).await.unwrap();
        let epoch = registry.executable_epoch_stamp();
        let due = registry.executable_catalog_expires_at().unwrap();
        let inst_disable = r22_running_instance(
            r22_owner(&plugin_disable, "first", epoch, due),
            "export function activate() {}",
        )
        .await;
        let inst_revoke = r22_running_instance(
            r22_owner(&plugin_revoke, "first", epoch, due),
            "export function activate() {}",
        )
        .await;

        let host = PluginHost::default();
        {
            let mut instances = host.instances.lock().await;
            instances.insert(id_disable.into(), inst_disable.clone());
            instances.insert(id_revoke.into(), inst_revoke.clone());
        }

        // Deactivate first plugin and revoke second plugin.
        registry
            .testbed_set_active(id_disable, false)
            .await
            .unwrap();
        registry
            .testbed_revoke_local_package(id_revoke, &version)
            .unwrap();

        let stopped = host
            .reconcile_publication_instances_with(&registry, Some(due), |instance, reason| {
                (instance.owner.id.clone(), reason)
            })
            .await;
        assert!(host.instances.lock().await.is_empty());
        assert_eq!(stopped.len(), 2);
        assert!(
            stopped
                .iter()
                .any(|(id, r)| id == id_disable && matches!(r, StopReason::Disabled))
        );
        assert!(
            stopped
                .iter()
                .any(|(id, r)| id == id_revoke && matches!(r, StopReason::Revoked))
        );

        r22_stop(&inst_disable).await;
        r22_stop(&inst_revoke).await;
    }

    #[tokio::test]
    async fn arch03_idle_policy_and_generation_preservation_work_across_all_platforms() {
        let host = PluginHost::default();
        host.set_idle_timeout(Duration::from_secs(30));
        assert!(!host.reaper_running());

        let plugin = r22_plugin("digest-xplat", vec![], "export function activate() {}");
        let generation_id = host.allocate_instance_generation(
            &plugin.manifest.id,
            &plugin.manifest.version.to_string(),
            &plugin.digest,
            &plugin.grants,
            "acct-xplat",
            1,
        );
        let mut owner = r22_owner(&plugin, "acct-xplat", 1, r22_expiry());
        owner.instance_generation = generation_id;
        let instance = Arc::new(Instance {
            owner: Arc::new(owner),
            runtime: PluginRuntime::test_fixture_running(),
            opened_pages: Mutex::default(),
        });
        host.instances
            .lock()
            .await
            .insert(plugin.manifest.id.clone(), instance.clone());

        let future = Instant::now() + Duration::from_secs(60);
        instance.runtime.register_test_timer("p", 1, 5_000).unwrap();
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        instance.runtime.clear_test_timers("p");

        let (wait, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert_eq!(evicted, vec![plugin.manifest.id.clone()]);
        assert!(wait.is_none());
        let hibernated = host.hibernated_entry(&plugin.manifest.id).unwrap();
        assert_eq!(hibernated.instance_generation, generation_id);

        let restored = host.allocate_instance_generation(
            &plugin.manifest.id,
            &plugin.manifest.version.to_string(),
            &plugin.digest,
            &plugin.grants,
            "acct-xplat",
            1,
        );
        assert_eq!(restored, generation_id);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn arch03_idle_worker_hibernates_after_threshold_cleaning_leases_and_handles_only_for_evicted()
     {
        let host = PluginHost::default();
        host.set_idle_timeout(Duration::from_secs(60));
        let leases = super::super::plugin_io::FileLeases::default();
        let temp_file = std::env::temp_dir().join(format!(
            "bilimusic-arch03-lease-{}.txt",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&temp_file, b"hello").unwrap();

        let grants = vec![Grant {
            name: "files.read".into(),
            scope: Some(json!({"extensions": [".txt"]})),
        }];
        let plugin_idle = ExecutablePlugin::test_fixture(
            "demo.idle",
            semver::Version::new(1, 0, 0),
            "digest-idle",
            grants.clone(),
            "export function activate() {} export function deactivate() {}",
        );
        let plugin_busy = ExecutablePlugin::test_fixture(
            "demo.busy",
            semver::Version::new(1, 0, 0),
            "digest-busy",
            grants,
            "export function activate() {} export function deactivate() {}",
        );
        let epoch = 1;
        let due = r22_expiry();
        let mut idle_owner = r22_owner(&plugin_idle, "acct-1", epoch, due);
        idle_owner.instance_generation = 7;
        let mut busy_owner = r22_owner(&plugin_busy, "acct-1", epoch, due);
        busy_owner.instance_generation = 9;

        let idle_inst = r22_running_instance(
            idle_owner,
            "export function activate() {} export function deactivate() {}",
        )
        .await;
        let busy_inst = r22_running_instance(
            busy_owner,
            "export function activate() {} export function deactivate() {}",
        )
        .await;
        // Keep busy_inst busy with an open standard view.
        busy_inst.runtime.standard_open("main", "page-1").unwrap();

        // Mint ARCH-01 FileLeases and HandleStore entries for both instances.
        let idle_lease = leases
            .issue(
                &idle_inst.owner.instance,
                "acct-1",
                super::super::plugin_io::FileLeaseMode::Read,
                &temp_file,
                &["txt".into()],
            )
            .unwrap();
        let busy_lease = leases
            .issue(
                &busy_inst.owner.instance,
                "acct-1",
                super::super::plugin_io::FileLeaseMode::Read,
                &temp_file,
                &["txt".into()],
            )
            .unwrap();
        let idle_handle = host
            .bridge
            .router
            .handles()
            .insert(
                &idle_inst.owner.instance,
                "acct-1",
                "track",
                json!({"id": "t1"}),
                Some("t1"),
            )
            .unwrap();
        let busy_handle = host
            .bridge
            .router
            .handles()
            .insert(
                &busy_inst.owner.instance,
                "acct-1",
                "track",
                json!({"id": "t2"}),
                Some("t2"),
            )
            .unwrap();

        {
            let mut instances = host.instances.lock().await;
            instances.insert("demo.idle".into(), idle_inst.clone());
            instances.insert("demo.busy".into(), busy_inst.clone());
        }

        // Before idle threshold: neither worker is evicted.
        let before = Instant::now() + Duration::from_secs(30);
        let (wait, evicted) = host
            .sweep_idle_with(before, |_| 0, |inst| inst.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        assert!(wait.is_some());
        assert_eq!(host.instances.lock().await.len(), 2);

        // After idle threshold: idle worker hibernates; busy worker stays alive.
        let after = Instant::now() + Duration::from_secs(65);
        let (wait, evicted) = host
            .sweep_idle_with(
                after,
                |_| 0,
                |inst| {
                    host.deactivate_owner(&inst.owner);
                    leases.revoke_instance(&inst.owner.instance);
                    host.pages.close_instance(&inst.owner.instance);
                    inst.runtime.begin_deactivation(StopReason::Idle.as_str());
                    inst.clone()
                },
            )
            .await;
        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].owner.id, "demo.idle");
        assert!(wait.is_some());
        evicted[0].runtime.finish_deactivation().await;
        assert!(!evicted[0].runtime.is_running());
        assert!(!evicted[0].owner.is_active());

        // Logical registration & permission generation preserved in hibernated metadata.
        let hibernated = host.hibernated_entry("demo.idle").unwrap();
        assert_eq!(hibernated.instance_generation, 7);
        assert_eq!(hibernated.digest, "digest-idle");
        assert_eq!(hibernated.grants, plugin_idle.grants);
        assert_eq!(hibernated.account, "acct-1");

        // ARCH-01 FileLeases & HandleStore cleaned for hibernated worker, untouched for busy worker.
        assert!(
            leases
                .read_chunk(
                    &idle_lease.lease,
                    &idle_inst.owner.instance,
                    "acct-1",
                    0,
                    16
                )
                .await
                .is_err()
        );
        assert!(
            leases
                .read_chunk(
                    &busy_lease.lease,
                    &busy_inst.owner.instance,
                    "acct-1",
                    0,
                    16
                )
                .await
                .is_ok()
        );
        assert!(
            host.bridge
                .router
                .handles()
                .read(&idle_inst.owner.instance, "acct-1", "track", &idle_handle)
                .is_err()
        );
        assert!(
            host.bridge
                .router
                .handles()
                .read(&busy_inst.owner.instance, "acct-1", "track", &busy_handle)
                .is_ok()
        );

        let _ = std::fs::remove_file(&temp_file);
        r22_stop(&busy_inst).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn arch03_active_view_timer_subscription_mcp_tool_and_inflight_rpc_prevent_eviction() {
        let host = PluginHost::default();
        host.set_idle_timeout(Duration::from_secs(60));
        let plugin = r22_plugin("digest-guard", vec![], "export function activate() {}");
        let epoch = 1;
        let due = r22_expiry();
        let inst = r22_running_instance(
            r22_owner(&plugin, "acct", epoch, due),
            "export function activate() {}",
        )
        .await;
        host.instances
            .lock()
            .await
            .insert(plugin.manifest.id.clone(), inst.clone());
        let future = Instant::now() + Duration::from_secs(120);

        // 1. Active standard view blocks eviction.
        inst.runtime.standard_open("view-1", "page-a").unwrap();
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        inst.runtime.standard_close("view-1", "page-a").unwrap();

        // 2. Active desktop window blocks eviction.
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 1, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());

        // 3. Active timer blocks eviction.
        inst.runtime
            .register_test_timer("page-t", 1, 10_000)
            .unwrap();
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        inst.runtime.clear_test_timers("page-t");

        // 4. Active subscription blocks eviction.
        inst.owner.record_subscription("player.stateChanged");
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        inst.owner.remove_subscription("player.stateChanged");

        // 5. Registered MCP tool blocks eviction.
        host.tools
            .register_plugin(
                &inst.owner.id,
                &inst.owner.instance,
                &[],
                descriptor("demo.r22.lookup"),
                || inst.owner.is_active(),
            )
            .unwrap();
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        host.tools
            .unregister_instance(&inst.owner.id, &inst.owner.instance);

        // 6. Active in-flight RPC (simulated via direct lease / dispatch guard) blocks eviction.
        let direct_lease = host.bridge.reserve_direct(&inst.owner.instance).unwrap();
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        drop(direct_lease);

        let dispatch_guard = host
            .dispatches
            .register_for("arch03-inflight".into(), Some(&inst.owner.id))
            .unwrap();
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        drop(dispatch_guard);

        // Dynamic-only (undeclared / legacy) extension provider prevents eviction.
        assert!(
            !inst
                .owner
                .is_declared_provider("demo.format", 1, Some("fmt"))
        );
        inst.owner
            .record_dynamic_provider("demo.format@1", Some("fmt"));
        let (_, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert!(evicted.is_empty());
        inst.owner.remove_dynamic_provider("fmt");

        // Now all guards are released: worker is cleanly eligible for eviction.
        let (wait, evicted) = host
            .sweep_idle_with(future, |_| 0, |i| i.owner.id.clone())
            .await;
        assert_eq!(evicted, vec![plugin.manifest.id.clone()]);
        assert!(wait.is_none());
        r22_stop(&inst).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn arch03_concurrent_calls_to_hibernated_worker_coalesce_with_consistent_generation() {
        let host = Arc::new(PluginHost::default());
        host.set_idle_timeout(Duration::from_secs(60));
        let source = r#"
            export function activate(sdk) {
                sdk.commands.bind('ping', () => ({ ok: true }));
            }
            export function deactivate() {}
        "#;
        let grants = vec![Grant {
            name: "storage.read".into(),
            scope: None,
        }];
        let plugin = Arc::new(r22_plugin("digest-wake", grants.clone(), source));
        let env = Arc::new(R22Registry::new());
        let due = r22_expiry();
        env.registry.test_set_desktop_catalog(&plugin, due);
        let epoch = env.registry.executable_epoch_stamp();

        // Start initial generation and hibernate it.
        let gen1 = host.allocate_instance_generation(
            &plugin.manifest.id,
            &plugin.manifest.version.to_string(),
            &plugin.digest,
            &plugin.grants,
            "acct-wake",
            epoch,
        );
        let mut initial_owner = r22_owner(&plugin, "acct-wake", epoch, due);
        initial_owner.instance_generation = gen1;
        let initial_instance_id = initial_owner.instance.clone();
        let initial = r22_running_instance(initial_owner, source).await;
        host.instances
            .lock()
            .await
            .insert(plugin.manifest.id.clone(), initial.clone());

        let (_, evicted) = host
            .sweep_idle_with(
                Instant::now() + Duration::from_secs(120),
                |_| 0,
                |inst| {
                    host.deactivate_owner(&inst.owner);
                    inst.runtime.begin_deactivation(StopReason::Idle.as_str());
                    inst.clone()
                },
            )
            .await;
        assert_eq!(evicted.len(), 1);
        evicted[0].runtime.finish_deactivation().await;
        assert!(host.instances.lock().await.is_empty());
        assert_eq!(
            host.hibernated_entry(&plugin.manifest.id)
                .unwrap()
                .instance_generation,
            gen1
        );

        // Fire 8 concurrent requests targeting the hibernated plugin.
        let cold_starts = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let host = Arc::clone(&host);
            let plugin = Arc::clone(&plugin);
            let env = Arc::clone(&env);
            let cold_starts = Arc::clone(&cold_starts);
            tasks.push(tokio::spawn(async move {
                // Mirror PluginHost::start_inner's per-plugin `starting` lock serialization.
                let lock = {
                    let mut map = host.starting.lock().unwrap();
                    map.retain(|_, weak| weak.strong_count() > 0);
                    if let Some(existing) = map.get(&plugin.manifest.id).and_then(Weak::upgrade) {
                        existing
                    } else {
                        let created = Arc::new(AsyncMutex::new(()));
                        map.insert(plugin.manifest.id.clone(), Arc::downgrade(&created));
                        created
                    }
                };
                let _guard = lock.lock().await;
                let generation = *host.generation.borrow();
                let plan = host
                    .plan_activation(
                        ActivationTarget {
                            plugin: &plugin,
                            account: "acct-wake",
                            generation,
                            registry: &env.registry,
                        },
                        || Ok("acct-wake".into()),
                        || Ok(false),
                        |_, _| {},
                    )
                    .await
                    .unwrap();
                let instance = match plan {
                    ActivationPlan::Reuse(instance) => instance,
                    ActivationPlan::Start(prepared) => {
                        cold_starts.fetch_add(1, Ordering::AcqRel);
                        let restored_gen = host.allocate_instance_generation(
                            &plugin.manifest.id,
                            &prepared.version,
                            &prepared.digest,
                            &prepared.grants,
                            "acct-wake",
                            prepared.authority_epoch,
                        );
                        let mut owner = r22_owner(
                            &plugin,
                            "acct-wake",
                            prepared.authority_epoch,
                            prepared.authority_expires_at,
                        );
                        owner.instance_generation = restored_gen;
                        let started = r22_running_instance(owner, &prepared.source).await;
                        host.instances
                            .lock()
                            .await
                            .insert(plugin.manifest.id.clone(), started.clone());
                        started
                    }
                };
                let reply = instance
                    .runtime
                    .invoke("command", json!({"id": "ping", "context": {}}))
                    .await
                    .unwrap();
                (
                    instance.owner.instance.clone(),
                    instance.owner.instance_generation,
                    reply,
                )
            }));
        }

        let mut results = Vec::new();
        for task in tasks {
            results.push(task.await.unwrap());
        }
        // Single coalesced cold-restart across all 8 concurrent callers.
        assert_eq!(cold_starts.load(Ordering::Acquire), 1);
        let first_runtime_id = results[0].0.clone();
        assert_ne!(first_runtime_id, initial_instance_id);
        for (runtime_id, restored_gen, reply) in &results {
            assert_eq!(runtime_id, &first_runtime_id);
            assert_eq!(*restored_gen, gen1);
            assert_eq!(reply, &json!({"ok": true}));
        }

        // If grants change while hibernated, a fresh generation is allocated.
        let (_, evicted) = host
            .sweep_idle_with(
                Instant::now() + Duration::from_secs(120),
                |_| 0,
                |inst| {
                    host.deactivate_owner(&inst.owner);
                    inst.runtime.begin_deactivation(StopReason::Idle.as_str());
                    inst.clone()
                },
            )
            .await;
        evicted[0].runtime.finish_deactivation().await;
        let gen_after_perm_change = host.allocate_instance_generation(
            &plugin.manifest.id,
            &plugin.manifest.version.to_string(),
            &plugin.digest,
            &[],
            "acct-wake",
            epoch,
        );
        assert_ne!(gen_after_perm_change, gen1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn arch03_idle_reaper_runs_only_while_workers_exist_and_exits_at_zero_workers() {
        let host = Arc::new(PluginHost::default());
        host.set_idle_timeout(Duration::from_millis(40));
        // Zero workers -> zero reaper task overhead.
        assert!(!host.reaper_running());

        let plugin = r22_plugin("digest-reaper", vec![], "export function activate() {}");
        let inst = r22_running_instance(
            r22_owner(&plugin, "acct", 1, r22_expiry()),
            "export function activate() {}",
        )
        .await;
        host.instances
            .lock()
            .await
            .insert(plugin.manifest.id.clone(), inst.clone());

        assert!(
            host.reaper_running
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        );
        assert!(host.reaper_running());

        let reaper_host = Arc::clone(&host);
        let reaper = tokio::spawn(async move {
            reaper_host
                .run_idle_reaper_loop(|now| {
                    let host = Arc::clone(&reaper_host);
                    async move {
                        let (next_wait, evicted) = host
                            .sweep_idle_with(
                                now,
                                |_| 0,
                                |instance| {
                                    host.deactivate_owner(&instance.owner);
                                    instance
                                        .runtime
                                        .begin_deactivation(StopReason::Idle.as_str());
                                    instance.clone()
                                },
                            )
                            .await;
                        for instance in evicted {
                            instance.runtime.finish_deactivation().await;
                        }
                        next_wait
                    }
                })
                .await;
        });

        tokio::time::timeout(Duration::from_secs(3), reaper)
            .await
            .expect("idle reaper should exit once 0 workers remain")
            .unwrap();
        assert!(!host.reaper_running());
        assert!(host.instances.lock().await.is_empty());
        assert!(!inst.runtime.is_running());
        assert!(host.hibernated_entry(&plugin.manifest.id).is_some());
    }
}
