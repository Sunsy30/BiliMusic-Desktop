//! Host MCP service wiring (MCP-11).
//!
//! The registry, transport, access boundary, policy and lifecycle already live
//! in `infrastructure::bmmcp`; this module connects them to the running app:
//!
//! - plugin tools are dispatched into their owning [`PluginHost`] instance,
//!   re-checking the instance generation right before and after the call;
//! - `bm.*` tools either run in the host (`bm.tool_search`) or are forwarded
//!   to the main window through [`FrontendSession`];
//! - the policy layer reads a snapshot of running-instance grants, updated on
//!   start and stop, because `GrantLookup` is synchronous;
//! - the service stays `disabled` until the settings UI (MCP-09) starts it,
//!   only ever binds loopback and revokes its token when stopped.
//!
//! Calls the policy marks as confirmed ask the main window first. A closed
//! window, the policy timeout or a stopped service denies the call, so nothing
//! risky ever runs without an explicit answer.

use super::{
    mcp_builtin::{BuiltinCaller, FrontendReply, FrontendRequests, FrontendSession},
    mcp_executor::{HostExecutor, ToolCaller},
    plugin_capability_router,
    plugin_platform::{PluginHost, current_account, main_window},
};
use crate::{
    infrastructure::{
        bmmcp::{
            gateway::{
                AccountSessions, AuthorizedSession, DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW,
                EnsureToken, Gateway, TokenState, TokenStore,
            },
            lifecycle::{
                MAX_PORT, MIN_PORT, McpService, ServiceError, ServiceState, validate_port,
            },
            policy::{ConfirmRequest, Confirmer, GrantLookup, PolicyInvoker},
            registry::{RegisteredTool, ToolOwner, ToolRegistryError},
            search::{self, ToolSearch},
        },
        database::Database,
        repositories::auth::AuthRepository,
    },
    plugin_runtime::PluginFailure,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// Host → window request for a built-in `bm.*` tool call.
const REQUEST_EVENT: &str = "bilimusic-mcp-request";
/// Host → window cancellation for one request.
const CANCELLED_EVENT: &str = "bilimusic-mcp-request-cancelled";
/// Host → window confirmation prompt for one call.
const CONFIRM_EVENT: &str = "bilimusic-mcp-confirm";
/// Host → window notice that a pending prompt no longer waits for an answer.
const CONFIRM_CANCELLED_EVENT: &str = "bilimusic-mcp-confirm-cancelled";

/// Running-instance grants read by the synchronous policy layer.
///
/// The snapshot only ever contains plugins whose instance is alive; the tool
/// registry drops their tools on stop, so a stale entry cannot stay visible.
/// Permission changes stop and restart the instance, which replaces the entry.
#[derive(Default)]
pub(crate) struct McpGrants {
    plugins: Mutex<HashMap<String, Vec<String>>>,
}

impl McpGrants {
    /// Records the permissions of a just-started instance.
    pub(super) fn set(&self, plugin_id: &str, permissions: &[String]) {
        lock(&self.plugins).insert(plugin_id.to_owned(), permissions.to_vec());
    }

    /// Forgets a stopped instance.
    pub(super) fn remove(&self, plugin_id: &str) {
        lock(&self.plugins).remove(plugin_id);
    }
}

impl GrantLookup for McpGrants {
    fn enabled(&self, plugin_id: &str) -> bool {
        lock(&self.plugins).contains_key(plugin_id)
    }

    fn granted(&self, plugin_id: &str, permission: &str) -> bool {
        lock(&self.plugins)
            .get(plugin_id)
            .is_some_and(|names| names.iter().any(|name| name == permission))
    }
}

/// Prompts waiting for an answer from the main window.
///
/// A dropped sender (service stopped, app exiting) resolves the waiting call
/// as `false`, so nothing that needs an answer can run without one.
#[derive(Default)]
struct PendingPrompts {
    prompts: Mutex<HashMap<u64, oneshot::Sender<bool>>>,
    next_id: AtomicU64,
}

impl PendingPrompts {
    fn register(&self) -> (u64, oneshot::Receiver<bool>) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        lock(&self.prompts).insert(id, sender);
        (id, receiver)
    }

    /// Answers one prompt; `false` when it already timed out or was cancelled.
    fn answer(&self, id: u64, approved: bool) -> bool {
        lock(&self.prompts)
            .remove(&id)
            .is_some_and(|sender| sender.send(approved).is_ok())
    }

    /// Removes one prompt without answering it; `false` when it already settled.
    fn remove(&self, id: u64) -> bool {
        lock(&self.prompts).remove(&id).is_some()
    }

    /// Drops every pending prompt and returns the ids the window still shows.
    fn cancel_all(&self) -> Vec<u64> {
        let mut prompts = lock(&self.prompts);
        let ids = prompts.keys().copied().collect();
        prompts.clear();
        ids
    }
}

/// Window events for confirmation prompts; tests record them without Tauri.
trait ConfirmEvents: Send + Sync + 'static {
    /// Shows one prompt; `false` when the main window is unavailable.
    fn prompt(&self, payload: Value) -> bool;

    /// Tells the window a prompt no longer waits for an answer.
    fn cancelled(&self, id: u64, reason: &str);
}

struct WindowConfirmEvents {
    app: AppHandle,
}

impl ConfirmEvents for WindowConfirmEvents {
    fn prompt(&self, payload: Value) -> bool {
        self.app.emit_to("main", CONFIRM_EVENT, payload).is_ok()
    }

    fn cancelled(&self, id: u64, reason: &str) {
        let _ = self.app.emit_to(
            "main",
            CONFIRM_CANCELLED_EVENT,
            json!({"id": id, "reason": reason}),
        );
    }
}

/// Removes a prompt when the waiting call is dropped before it is answered
/// (policy timeout, client cancellation or a dropped response future).
struct PromptGuard {
    prompts: Arc<PendingPrompts>,
    events: Arc<dyn ConfirmEvents>,
    id: u64,
}

impl Drop for PromptGuard {
    fn drop(&mut self) {
        if self.prompts.remove(self.id) {
            self.events.cancelled(self.id, "expired");
        }
    }
}

/// Asks the main window before a call the policy marks as confirmed.
///
/// The prompt carries the tool, risk, the client's own arguments and the
/// resolved target summary (shown locally, never logged). The window answers
/// through `mcp_confirm`; a closed
/// window, the policy timeout or a stopped service denies the call and tells
/// the window to drop any prompt it still shows.
struct HostConfirmer {
    events: Arc<dyn ConfirmEvents>,
    prompts: Arc<PendingPrompts>,
}

impl HostConfirmer {
    fn new(app: AppHandle) -> Self {
        Self::with_events(Arc::new(WindowConfirmEvents { app }))
    }

    fn with_events(events: Arc<dyn ConfirmEvents>) -> Self {
        Self {
            events,
            prompts: Arc::new(PendingPrompts::default()),
        }
    }

    fn answer(&self, id: u64, approved: bool) -> bool {
        self.prompts.answer(id, approved)
    }

    fn cancel_all(&self) {
        for id in self.prompts.cancel_all() {
            self.events.cancelled(id, "cancelled");
        }
    }
}

impl Confirmer for HostConfirmer {
    fn confirm(&self, request: ConfirmRequest) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        let (id, receiver) = self.prompts.register();
        let payload = json!({
            "id": id,
            "tool": request.tool,
            "title": request.title,
            "description": request.description,
            "risk": request.risk,
            "owner": match &request.owner {
                ToolOwner::Builtin => "builtin",
                ToolOwner::Plugin { id: plugin_id, .. } => plugin_id,
            },
            "arguments": request.arguments,
            "resolved": request.resolved,
        });
        if !self.events.prompt(payload) {
            self.prompts.remove(id);
            return Box::pin(async { false });
        }
        // Arm cleanup before the first poll: dropping the future while the
        // policy timeout or cancellation wins must not leave a sender behind.
        let guard = PromptGuard {
            prompts: self.prompts.clone(),
            events: self.events.clone(),
            id,
        };
        Box::pin(async move {
            let _guard = guard;
            receiver.await.unwrap_or(false)
        })
    }
}

/// Routes a plugin tool call into its running instance.
struct HostToolCaller {
    app: AppHandle,
}

impl ToolCaller for HostToolCaller {
    fn call<'a>(
        &'a self,
        tool: RegisteredTool,
        input: Value,
        session: AuthorizedSession,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
        Box::pin(async move {
            let host = self.app.state::<PluginHost>();
            host.invoke_tool(&self.app, tool, input, session, cancellation)
                .await
        })
    }
}

/// Delivers built-in tool calls to the main window.
struct MainWindowRequests {
    app: AppHandle,
}

impl FrontendRequests for MainWindowRequests {
    fn account_session(&self) -> Result<String, PluginFailure> {
        current_account(&self.app)
    }

    fn request(
        &self,
        request: &str,
        tool: &str,
        arguments: &Value,
        expected_account_session: &str,
        prepare: bool,
    ) -> Result<(), PluginFailure> {
        if self.app.get_webview_window("main").is_none() {
            return Err(PluginFailure::new("disconnected", "主窗口不可用"));
        }
        self.app
            .emit_to(
                "main",
                REQUEST_EVENT,
                json!({
                    "request": request,
                    "tool": tool,
                    "arguments": arguments,
                    "expectedAccountSession": expected_account_session,
                    "prepare": prepare,
                }),
            )
            .map_err(|_| PluginFailure::new("disconnected", "主窗口不可用"))
    }

    fn cancel(&self, request: &str) -> Result<(), PluginFailure> {
        self.app
            .emit_to("main", CANCELLED_EVENT, json!({"request": request}))
            .map_err(|_| PluginFailure::new("disconnected", "主窗口不可用"))
    }
}

/// Routes headless built-in `bm.*` tools directly in Rust first, falling back
/// to the `"main"` window [`FrontendSession`] only when live renderer state is
/// genuinely required (for example HTML-audio playback state).
struct RouterBuiltinCaller {
    app: AppHandle,
    frontend: Arc<FrontendSession>,
}

impl BuiltinCaller for RouterBuiltinCaller {
    fn call<'a>(
        &'a self,
        name: &str,
        input: Value,
        session: AuthorizedSession,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
        let name = name.to_owned();
        Box::pin(async move {
            if let Some(value) = plugin_capability_router::execute_mcp_builtin(
                &self.app,
                &name,
                &input,
                session.as_str(),
                &cancellation,
            )
            .await?
            {
                return Ok(value);
            }
            self.frontend
                .call(&name, input, session, cancellation)
                .await
        })
    }

    fn prepare<'a>(
        &'a self,
        name: &str,
        input: Value,
        session: AuthorizedSession,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, PluginFailure>> + Send + 'a>> {
        let name = name.to_owned();
        Box::pin(async move {
            self.frontend
                .prepare(&name, input, session, cancellation)
                .await
        })
    }
}

/// Reads the live account session for token and call authorization.
struct AppAccountSessions {
    app: AppHandle,
}

impl AccountSessions for AppAccountSessions {
    fn current(&self) -> Option<String> {
        current_account(&self.app).ok()
    }
}

const MCP_TOKEN_PROVIDER: &str = "mcp_service_token";

/// Persists the account-bound MCP service token inside the active account's
/// `0o600` local SQLite database (`auth_session`, never cloud-synced).
struct AppTokenStore {
    app: AppHandle,
}

impl TokenStore for AppTokenStore {
    fn load(&self) -> Option<String> {
        let db = self.app.try_state::<Database>()?;
        let conn = db.0.lock().ok()?;
        AuthRepository::get_cookie(&conn, MCP_TOKEN_PROVIDER)
            .ok()
            .flatten()
    }

    fn save(&self, token: &str) -> Result<(), String> {
        let db = self
            .app
            .try_state::<Database>()
            .ok_or_else(|| "数据库不可用".to_owned())?;
        let conn = db.0.lock().map_err(|_| "数据库正忙".to_owned())?;
        AuthRepository::save_cookie(&conn, MCP_TOKEN_PROVIDER, token).map_err(|e| e.to_string())
    }

    fn clear(&self) {
        if let Some(db) = self.app.try_state::<Database>()
            && let Ok(conn) = db.0.lock()
        {
            let _ = AuthRepository::clear(&conn, MCP_TOKEN_PROVIDER);
        }
    }
}

/// The app-wide MCP service and the pieces the commands need.
pub struct McpHost {
    service: Arc<McpService>,
    gateway: Arc<Gateway>,
    frontend: Arc<FrontendSession>,
    confirmer: Arc<HostConfirmer>,
}

impl McpHost {
    /// Builds the service around the managed [`PluginHost`]. Registers the
    /// host's own tools once; a duplicate registration is a programming error
    /// and is reported to the caller instead of being swallowed.
    pub(crate) fn new(app: &AppHandle) -> Result<Self, ToolRegistryError> {
        let host = app.state::<PluginHost>();
        let tools = host.tools();
        super::mcp_builtin::register(&tools)?;
        search::register(&tools)?;
        let grants: Arc<dyn GrantLookup> = host.mcp_grants();
        // The session is shared with `mcp_complete`, so an answer always
        // resolves the call the executor is waiting on.
        let frontend = Arc::new(FrontendSession::new(Arc::new(MainWindowRequests {
            app: app.clone(),
        })));
        let builtins: Arc<dyn BuiltinCaller> = Arc::new(RouterBuiltinCaller {
            app: app.clone(),
            frontend: frontend.clone(),
        });
        let executor = Arc::new(HostExecutor::new(
            Arc::new(HostToolCaller { app: app.clone() }),
            builtins,
            Arc::new(ToolSearch::new(tools.clone(), grants.clone())),
        ));
        let confirmer = Arc::new(HostConfirmer::new(app.clone()));
        let invoker = Arc::new(PolicyInvoker::new(
            tools.clone(),
            grants.clone(),
            confirmer.clone(),
            executor,
        ));
        let gateway = Gateway::with_store(
            DEFAULT_RATE_LIMIT,
            DEFAULT_RATE_WINDOW,
            Arc::new(AppAccountSessions { app: app.clone() }),
            Arc::new(AppTokenStore { app: app.clone() }),
        );
        let service = Arc::new(McpService::new(tools, invoker, grants, gateway.clone()));
        Ok(Self {
            service,
            gateway,
            frontend,
            confirmer,
        })
    }

    async fn status(&self, token: Option<String>) -> McpStatus {
        let state = self.service.state().await;
        let token_state = (state == ServiceState::Listening)
            .then(|| token_state_label(self.gateway.token_state()));
        McpStatus {
            state: state_label(state),
            endpoint: self
                .service
                .address()
                .await
                .map(|address| format!("http://{address}/mcp")),
            token,
            token_state,
        }
    }

    /// Cancels prompts waiting for the main window (for example on window close).
    pub(crate) fn cancel_prompts(&self) {
        self.confirmer.cancel_all();
    }

    /// Stops listening and invalidates the token with the session.
    pub(crate) async fn shutdown(&self) {
        self.confirmer.cancel_all();
        self.service.stop().await;
        self.gateway.revoke();
    }
}

/// One snapshot of the service for the settings UI.
#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    state: &'static str,
    endpoint: Option<String>,
    /// Only present when this call generated a brand-new token (first start or rotate).
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    /// Token validity relative to the current account session while listening
    /// (`active` | `account_changed` | `revoked`). Never exposes the token value.
    #[serde(skip_serializing_if = "Option::is_none")]
    token_state: Option<&'static str>,
}

fn token_state_label(state: TokenState) -> &'static str {
    match state {
        TokenState::Active => "active",
        TokenState::AccountChanged => "account_changed",
        TokenState::Revoked => "revoked",
    }
}

fn state_label(state: ServiceState) -> &'static str {
    match state {
        ServiceState::Disabled => "disabled",
        ServiceState::Enabling => "enabling",
        ServiceState::Listening => "listening",
        ServiceState::Draining => "draining",
        ServiceState::Stopped => "stopped",
    }
}

fn account_session_failure() -> PluginFailure {
    PluginFailure::new("internal", "无法读取当前账号会话")
}

fn service_failure(error: ServiceError) -> PluginFailure {
    match error {
        ServiceError::InvalidPort { .. } => PluginFailure::new(
            "invalid_argument",
            format!("端口需在 {MIN_PORT}–{MAX_PORT} 之间"),
        ),
        ServiceError::PortInUse { port } => {
            PluginFailure::new("port_in_use", format!("端口 {port} 已被占用"))
        }
        ServiceError::Bind(_) => PluginFailure::new("internal", "无法监听本地回环端口"),
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn mcp_status(
    window: WebviewWindow,
    host: State<'_, McpHost>,
) -> Result<McpStatus, PluginFailure> {
    main_window(&window)?;
    Ok(host.status(None).await)
}

async fn start_service_with_rollback(
    service: &McpService,
    gateway: &Gateway,
    port: Option<u16>,
) -> Result<Option<String>, PluginFailure> {
    // Restore the active account's persisted MCP token if present (so app
    // restarts keep external MCP clients working without 401), or mint and
    // persist a new token once for a fresh start.
    let ensured = gateway
        .ensure_persisted()
        .ok_or_else(account_session_failure)?;
    let (generated_token, newly_generated) = match ensured {
        EnsureToken::Restored => (None, false),
        EnsureToken::Generated(token) => (Some(token), true),
    };
    if let Err(err) = service.start(port).await {
        // Roll back the token if binding fails so a first-time start never
        // persists an unshown one-time token and a restored start does not
        // leave an active in-memory token while the service is stopped.
        if newly_generated {
            gateway.revoke_persisted();
        } else {
            gateway.revoke();
        }
        return Err(service_failure(err));
    }
    Ok(generated_token)
}

/// Starts listening and returns the new token once; starting an already
/// listening service is a no-op that does not repeat the token.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn mcp_start(
    window: WebviewWindow,
    host: State<'_, McpHost>,
    port: Option<u16>,
) -> Result<McpStatus, PluginFailure> {
    main_window(&window)?;
    #[cfg(all(desktop, feature = "plugin-testbed"))]
    if crate::testbed::is_active() {
        return Err(PluginFailure::new(
            "unavailable",
            "集成测试配置不启动控制面",
        ));
    }
    validate_port(port).map_err(service_failure)?;
    if host.service.state().await == ServiceState::Listening {
        return Ok(host.status(None).await);
    }
    let generated_token = start_service_with_rollback(&host.service, &host.gateway, port).await?;
    Ok(host.status(generated_token).await)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn mcp_stop(
    window: WebviewWindow,
    host: State<'_, McpHost>,
) -> Result<McpStatus, PluginFailure> {
    main_window(&window)?;
    host.confirmer.cancel_all();
    host.service.stop().await;
    host.gateway.revoke_persisted();
    Ok(host.status(None).await)
}

/// Replaces the token while listening; the old one stops working at once.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn mcp_rotate_token(
    window: WebviewWindow,
    host: State<'_, McpHost>,
) -> Result<String, PluginFailure> {
    main_window(&window)?;
    if host.service.state().await != ServiceState::Listening {
        return Err(PluginFailure::new("invalid_state", "MCP 服务未在监听"));
    }
    // Pending confirmations belong to the token that asked for them.
    host.confirmer.cancel_all();
    host.gateway.rotate().ok_or_else(account_session_failure)
}

/// One answer from the main window for a built-in tool call.
#[derive(serde::Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpAnswer {
    code: String,
    message: String,
}

/// Resolves a pending built-in call. Returns `false` when the call had
/// already timed out or been cancelled, so the window can stop tracking it.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn mcp_complete(
    window: WebviewWindow,
    host: State<'_, McpHost>,
    request: String,
    result: Option<Value>,
    error: Option<McpAnswer>,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;
    let reply = match error {
        Some(error) => FrontendReply::Err {
            code: error.code,
            message: error.message,
        },
        None => FrontendReply::Ok(result.unwrap_or(Value::Null)),
    };
    Ok(host.frontend.complete(&request, reply))
}

/// One answer from the main window to a confirmation prompt. Returns `false`
/// when the prompt had already timed out or been cancelled.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn mcp_confirm(
    window: WebviewWindow,
    host: State<'_, McpHost>,
    id: u64,
    approved: bool,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;
    Ok(host.confirmer.answer(id, approved))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::{
        policy::{PolicyInvoker, ToolExecutor},
        transport::ToolInvoker,
    };
    use crate::infrastructure::bmmcp::{
        registry::{ToolConfirm, ToolDescriptor, ToolRegistry, ToolRisk},
        test_support::descriptor,
    };
    use crate::interface::mcp_builtin::BuiltinCaller;
    use rmcp::model::CallToolResponse;
    use serde_json::Map;
    use std::sync::atomic::AtomicUsize;

    fn builtin(name: &str) -> ToolDescriptor {
        ToolDescriptor {
            name: name.to_owned(),
            title: None,
            description: "测试内置工具".to_owned(),
            input_schema: json!({"type": "object"}),
            output_schema: None,
            risk: ToolRisk::Read,
            confirm: ToolConfirm::Never,
            required_permissions: Vec::new(),
        }
    }

    #[derive(Default)]
    struct RecordingCaller {
        calls: Mutex<Vec<(RegisteredTool, Value)>>,
    }

    impl ToolCaller for RecordingCaller {
        fn call<'a>(
            &'a self,
            tool: RegisteredTool,
            input: Value,
            _session: AuthorizedSession,
            _cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
            lock(&self.calls).push((tool, input.clone()));
            Box::pin(std::future::ready(Ok(json!({"echo": input}))))
        }
    }

    #[derive(Default)]
    struct CountingBuiltins {
        calls: AtomicUsize,
    }

    impl BuiltinCaller for CountingBuiltins {
        fn call<'a>(
            &'a self,
            _name: &str,
            _input: Value,
            _session: AuthorizedSession,
            _cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(std::future::ready(Ok(json!({"window": true}))))
        }
    }

    fn executor(
        grants: Arc<McpGrants>,
        caller: Arc<RecordingCaller>,
        builtins: Arc<CountingBuiltins>,
        tools: Arc<ToolRegistry>,
    ) -> HostExecutor {
        HostExecutor::new(caller, builtins, Arc::new(ToolSearch::new(tools, grants)))
    }

    fn session() -> Option<AuthorizedSession> {
        Some(AuthorizedSession::new("account-a"))
    }

    #[test]
    fn grants_snapshot_tracks_start_and_stop() {
        let grants = McpGrants::default();
        assert!(!grants.enabled("sunsy30.know"));
        grants.set(
            "sunsy30.know",
            &["mcp.serve".to_owned(), "library.read".to_owned()],
        );
        assert!(grants.enabled("sunsy30.know"));
        assert!(grants.granted("sunsy30.know", "library.read"));
        assert!(!grants.granted("sunsy30.know", "playback.write"));
        grants.remove("sunsy30.know");
        assert!(!grants.enabled("sunsy30.know"));
        assert!(!grants.granted("sunsy30.know", "library.read"));
    }

    #[test]
    fn hidden_plugin_tools_are_not_visible() {
        let grants = Arc::new(McpGrants::default());
        let tools = ToolRegistry::new();
        let mut know = descriptor("sunsy30.know.search");
        know.required_permissions = vec!["library.read".to_owned()];
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &["library.read".to_owned()],
                know,
                || true,
            )
            .unwrap();
        let tool = tools.get("sunsy30.know.search").unwrap();
        assert!(!grants.visible(&tool));
        grants.set("sunsy30.know", &["library.read".to_owned()]);
        assert!(grants.visible(&tool));
        grants.remove("sunsy30.know");
        assert!(!grants.visible(&tool));
    }

    #[test]
    fn tool_search_runs_in_the_host() {
        let grants = Arc::new(McpGrants::default());
        let tools = Arc::new(ToolRegistry::new());
        tools.register_builtin(builtin("bm.player_state")).unwrap();
        tools
            .register_builtin(builtin(search::TOOL_SEARCH_NAME))
            .unwrap();
        let caller = Arc::new(RecordingCaller::default());
        let builtins = Arc::new(CountingBuiltins::default());
        let executor = executor(grants, caller.clone(), builtins.clone(), tools.clone());
        let tool = tools.get(search::TOOL_SEARCH_NAME).unwrap();
        let response = tauri::async_runtime::block_on(executor.execute(
            tool,
            Some(Map::new()),
            session(),
            CancellationToken::new(),
        ))
        .unwrap();
        assert_eq!(builtins.calls.load(Ordering::SeqCst), 0);
        assert!(lock(&caller.calls).is_empty());
        let CallToolResponse::Complete(result) = response else {
            panic!("expected a result");
        };
        let payload = result.structured_content.unwrap();
        let names: Vec<_> = payload["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"bm.player_state"));
        assert!(names.contains(&search::TOOL_SEARCH_NAME));
    }

    #[test]
    fn plugin_tools_reach_their_owner() {
        let grants = Arc::new(McpGrants::default());
        grants.set("sunsy30.know", &["mcp.serve".to_owned()]);
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &["mcp.serve".to_owned()],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        let caller = Arc::new(RecordingCaller::default());
        let builtins = Arc::new(CountingBuiltins::default());
        let executor = executor(grants, caller.clone(), builtins.clone(), tools.clone());
        let tool = tools.get("sunsy30.know.search").unwrap();
        let mut arguments = Map::new();
        arguments.insert("query".into(), json!("晴天"));
        let response = tauri::async_runtime::block_on(executor.execute(
            tool,
            Some(arguments),
            session(),
            CancellationToken::new(),
        ))
        .unwrap();
        assert!(matches!(response, CallToolResponse::Complete(_)));
        assert_eq!(builtins.calls.load(Ordering::SeqCst), 0);
        let calls = lock(&caller.calls);
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].0.owner(),
            &ToolOwner::plugin("sunsy30.know", "one")
        );
        assert_eq!(calls[0].0.name(), "sunsy30.know.search");
        assert_eq!(calls[0].1, json!({"query": "晴天"}));
    }

    #[test]
    fn unknown_builtin_tools_go_to_the_window() {
        let grants = Arc::new(McpGrants::default());
        let tools = Arc::new(ToolRegistry::new());
        tools.register_builtin(builtin("bm.player_state")).unwrap();
        let caller = Arc::new(RecordingCaller::default());
        let builtins = Arc::new(CountingBuiltins::default());
        let executor = executor(grants, caller, builtins.clone(), tools.clone());
        let tool = tools.get("bm.player_state").unwrap();
        let response = tauri::async_runtime::block_on(executor.execute(
            tool,
            None,
            session(),
            CancellationToken::new(),
        ))
        .unwrap();
        assert_eq!(builtins.calls.load(Ordering::SeqCst), 1);
        let CallToolResponse::Complete(result) = response else {
            panic!("expected a result");
        };
        assert!(result.structured_content.is_some());
    }

    #[test]
    fn a_cancelled_prompt_refuses_the_call() {
        let prompts = PendingPrompts::default();
        let (id, mut receiver) = prompts.register();
        prompts.cancel_all();
        assert!(!prompts.answer(id, true));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn service_errors_map_to_contract_codes() {
        let invalid = service_failure(ServiceError::InvalidPort { port: 0 });
        assert_eq!(invalid.code, "invalid_argument");
        assert_eq!(invalid.message, "端口需在 1024–65535 之间");
        assert_eq!(
            service_failure(ServiceError::PortInUse { port: 7788 }).code,
            "port_in_use"
        );
        assert_eq!(
            service_failure(ServiceError::Bind(std::io::Error::other("denied"))).code,
            "internal"
        );
    }

    #[test]
    fn every_state_has_a_stable_label() {
        for (state, label) in [
            (ServiceState::Disabled, "disabled"),
            (ServiceState::Enabling, "enabling"),
            (ServiceState::Listening, "listening"),
            (ServiceState::Draining, "draining"),
            (ServiceState::Stopped, "stopped"),
        ] {
            assert_eq!(state_label(state), label);
        }
    }

    #[test]
    fn a_prompt_is_answered_once() {
        let prompts = PendingPrompts::default();
        let (id, mut receiver) = prompts.register();
        assert!(prompts.answer(id, true));
        assert_eq!(receiver.try_recv(), Ok(true));
        assert!(!prompts.answer(id, true));
    }

    #[derive(Default)]
    struct RecordingEvents {
        prompts: Mutex<Vec<Value>>,
        cancelled: Mutex<Vec<(u64, String)>>,
    }

    impl ConfirmEvents for RecordingEvents {
        fn prompt(&self, payload: Value) -> bool {
            lock(&self.prompts).push(payload);
            true
        }

        fn cancelled(&self, id: u64, reason: &str) {
            lock(&self.cancelled).push((id, reason.to_owned()));
        }
    }

    #[derive(Default)]
    struct ClosedWindowEvents {
        cancelled: Mutex<Vec<(u64, String)>>,
    }

    impl ConfirmEvents for ClosedWindowEvents {
        fn prompt(&self, _payload: Value) -> bool {
            false
        }

        fn cancelled(&self, id: u64, reason: &str) {
            lock(&self.cancelled).push((id, reason.to_owned()));
        }
    }

    fn confirmation_request() -> ConfirmRequest {
        ConfirmRequest {
            tool: "sunsy30.know.write".to_owned(),
            title: Some("写入歌单".to_owned()),
            description: "需要用户确认的写入工具".to_owned(),
            risk: ToolRisk::Write,
            owner: ToolOwner::Builtin,
            arguments: Some(Map::new()),
            resolved: Some(json!({
                "title": "添加曲目到歌单：稍后听",
                "details": [{"label": "歌单", "value": "稍后听"}]
            })),
        }
    }

    fn recording_confirmer() -> (HostConfirmer, Arc<RecordingEvents>) {
        let events = Arc::new(RecordingEvents::default());
        (HostConfirmer::with_events(events.clone()), events)
    }

    fn prompt_id(events: &RecordingEvents, index: usize) -> u64 {
        lock(&events.prompts)[index]["id"].as_u64().unwrap()
    }

    #[test]
    fn confirmation_emits_a_prompt_and_accepts_one_answer() {
        let (confirmer, events) = recording_confirmer();
        let pending = confirmer.confirm(confirmation_request());
        {
            let prompts = lock(&events.prompts);
            assert_eq!(prompts.len(), 1);
            assert_eq!(prompts[0]["tool"], "sunsy30.know.write");
            assert_eq!(prompts[0]["owner"], "builtin");
            assert_eq!(prompts[0]["risk"], "write");
            assert_eq!(prompts[0]["resolved"]["title"], "添加曲目到歌单：稍后听");
            assert_eq!(prompts[0]["resolved"]["details"][0]["label"], "歌单");
        }
        let id = prompt_id(&events, 0);
        assert!(confirmer.answer(id, true));
        assert!(!confirmer.answer(id, true));
        assert!(tauri::async_runtime::block_on(pending));
        assert!(lock(&events.cancelled).is_empty());
    }

    #[test]
    fn dropping_confirmation_future_cleans_up_and_notifies_the_window() {
        let (confirmer, events) = recording_confirmer();
        let pending = confirmer.confirm(confirmation_request());
        let id = prompt_id(&events, 0);
        drop(pending);
        assert_eq!(
            lock(&events.cancelled).as_slice(),
            &[(id, "expired".to_owned())]
        );
        assert!(!confirmer.answer(id, true));
        confirmer.cancel_all();
        assert_eq!(lock(&events.cancelled).len(), 1);
    }

    #[test]
    fn cancelling_all_prompts_reports_each_id_and_refuses_the_calls() {
        let (confirmer, events) = recording_confirmer();
        let first = confirmer.confirm(confirmation_request());
        let second = confirmer.confirm(confirmation_request());
        let ids = [prompt_id(&events, 0), prompt_id(&events, 1)];
        confirmer.cancel_all();
        let mut cancelled = lock(&events.cancelled).clone();
        cancelled.sort();
        let mut expected = vec![
            (ids[0], "cancelled".to_owned()),
            (ids[1], "cancelled".to_owned()),
        ];
        expected.sort();
        assert_eq!(cancelled, expected);
        assert!(!tauri::async_runtime::block_on(first));
        assert!(!tauri::async_runtime::block_on(second));
        assert!(!confirmer.answer(ids[0], true));
        confirmer.cancel_all();
        assert_eq!(lock(&events.cancelled).len(), 2);
    }

    #[test]
    fn an_unavailable_window_denies_without_leaking_a_prompt() {
        let events = Arc::new(ClosedWindowEvents::default());
        let confirmer = HostConfirmer::with_events(events.clone());
        let pending = confirmer.confirm(confirmation_request());
        assert!(!tauri::async_runtime::block_on(pending));
        assert!(!confirmer.answer(0, true));
        assert!(lock(&events.cancelled).is_empty());
    }

    struct OkExecutor;

    impl ToolExecutor for OkExecutor {
        fn execute<'a>(
            &'a self,
            _tool: RegisteredTool,
            _arguments: Option<Map<String, Value>>,
            _session: Option<AuthorizedSession>,
            _cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, rmcp::ErrorData>> + Send + 'a>>
        {
            Box::pin(async {
                Ok(
                    rmcp::model::CallToolResult::success(vec![rmcp::model::ContentBlock::text(
                        "ok",
                    )])
                    .into(),
                )
            })
        }
    }

    #[test]
    fn policy_timeout_drops_the_host_prompt_and_reports_expired() {
        let tools = Arc::new(ToolRegistry::new());
        let mut write = builtin("bm.test_write");
        write.risk = ToolRisk::Write;
        write.confirm = ToolConfirm::Always;
        tools.register_builtin(write).unwrap();
        let (confirmer, events) = recording_confirmer();
        let invoker = PolicyInvoker::new(
            tools.clone(),
            Arc::new(McpGrants::default()),
            Arc::new(confirmer),
            Arc::new(OkExecutor),
        )
        .with_confirm_timeout(std::time::Duration::from_millis(10));
        let response = tauri::async_runtime::block_on(invoker.invoke(
            tools.get("bm.test_write").unwrap(),
            None,
            None,
            CancellationToken::new(),
        ))
        .unwrap();
        let CallToolResponse::Complete(result) = response else {
            panic!("expected a completed refusal");
        };
        assert_eq!(result.is_error, Some(true));
        let prompts = lock(&events.prompts);
        assert_eq!(prompts.len(), 1);
        let id = prompts[0]["id"].as_u64().unwrap();
        assert_eq!(
            lock(&events.cancelled).as_slice(),
            &[(id, "expired".to_owned())]
        );
    }

    struct FixedAccountSession(String);

    impl AccountSessions for FixedAccountSession {
        fn current(&self) -> Option<String> {
            Some(self.0.clone())
        }
    }

    #[derive(Default)]
    struct MemoryTokenStore(Mutex<Option<String>>);

    impl TokenStore for MemoryTokenStore {
        fn load(&self) -> Option<String> {
            lock(&self.0).clone()
        }

        fn save(&self, value: &str) -> Result<(), String> {
            *lock(&self.0) = Some(value.to_owned());
            Ok(())
        }

        fn clear(&self) {
            *lock(&self.0) = None;
        }
    }

    #[test]
    fn start_service_rolls_back_fresh_and_restored_tokens_on_port_conflict() {
        // Hold a real loopback port to force ServiceError::PortInUse.
        let occupied = std::net::TcpListener::bind("127.0.0.1:0").expect("bind test port");
        let busy_port = occupied.local_addr().unwrap().port();
        assert!(busy_port >= MIN_PORT);

        let store = Arc::new(MemoryTokenStore::default());
        let make_pair = |store: Arc<MemoryTokenStore>| {
            let tools = Arc::new(ToolRegistry::new());
            let grants = Arc::new(McpGrants::default());
            let (confirmer, _) = recording_confirmer();
            let invoker = Arc::new(PolicyInvoker::new(
                tools.clone(),
                grants.clone(),
                Arc::new(confirmer),
                Arc::new(OkExecutor),
            ));
            let gateway = Gateway::with_store(
                DEFAULT_RATE_LIMIT,
                DEFAULT_RATE_WINDOW,
                Arc::new(FixedAccountSession("account-A".into())),
                store,
            );
            let service = McpService::new(tools, invoker, grants, gateway.clone());
            (service, gateway)
        };

        // 1. Fresh start fails on busy_port: must NOT persist the unshown one-time token.
        let (service, gateway) = make_pair(store.clone());
        let err = tauri::async_runtime::block_on(start_service_with_rollback(
            &service,
            &gateway,
            Some(busy_port),
        ))
        .unwrap_err();
        assert_eq!(err.code, "port_in_use");
        assert!(
            store.load().is_none(),
            "failed first-time bind must roll back persisted token"
        );
        assert_eq!(gateway.token_state(), TokenState::Revoked);

        // 2. Retry with an auto-assigned port succeeds and returns the one-time token.
        let first_token =
            tauri::async_runtime::block_on(start_service_with_rollback(&service, &gateway, None))
                .expect("start on free port")
                .expect("first-time start should return the newly generated token");
        assert!(store.load().is_some());
        tauri::async_runtime::block_on(service.stop());

        // 3. Simulated app restart: bind failure on busy_port must preserve the persisted
        //    token for later retry while clearing the active in-memory token.
        let (service2, gateway2) = make_pair(store.clone());
        let err2 = tauri::async_runtime::block_on(start_service_with_rollback(
            &service2,
            &gateway2,
            Some(busy_port),
        ))
        .unwrap_err();
        assert_eq!(err2.code, "port_in_use");
        assert!(
            store.load().is_some(),
            "failed bind after restore must keep persisted token intact"
        );
        assert_eq!(gateway2.token_state(), TokenState::Revoked);

        // 4. Subsequent start on a free port restores the same persisted token (None returned).
        let restored =
            tauri::async_runtime::block_on(start_service_with_rollback(&service2, &gateway2, None))
                .expect("retry on free port");
        assert!(restored.is_none());
        assert_eq!(gateway2.token_state(), TokenState::Active);
        assert_eq!(gateway2.token().as_deref(), Some(first_token.as_str()));
        tauri::async_runtime::block_on(service2.stop());
        drop(occupied);
    }
}
