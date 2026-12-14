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
    mcp_builtin::{FrontendReply, FrontendRequests, FrontendSession},
    mcp_executor::{HostExecutor, ToolCaller},
    plugin_platform::{PluginHost, current_account, main_window},
};
use crate::{
    infrastructure::bmmcp::{
        gateway::{
            AccountSessions, AuthorizedSession, DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW, Gateway,
        },
        lifecycle::{McpService, ServiceError, ServiceState},
        policy::{ConfirmRequest, Confirmer, GrantLookup, PolicyInvoker},
        registry::{RegisteredTool, ToolOwner, ToolRegistryError},
        search::{self, ToolSearch},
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

    /// Drops every pending prompt so waiting calls fail closed.
    fn cancel_all(&self) {
        lock(&self.prompts).clear();
    }
}

/// Asks the main window before a call the policy marks as confirmed.
///
/// The prompt carries the tool, risk and the client's own arguments (shown
/// locally, never logged). The window answers through `mcp_confirm`; a closed
/// window, the policy timeout or a stopped service denies the call.
struct HostConfirmer {
    app: AppHandle,
    prompts: PendingPrompts,
}

impl HostConfirmer {
    fn new(app: AppHandle) -> Self {
        Self {
            app,
            prompts: PendingPrompts::default(),
        }
    }

    fn answer(&self, id: u64, approved: bool) -> bool {
        self.prompts.answer(id, approved)
    }

    fn cancel_all(&self) {
        self.prompts.cancel_all();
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
        });
        if self.app.emit_to("main", CONFIRM_EVENT, payload).is_err() {
            self.prompts.answer(id, false);
            return Box::pin(async { false });
        }
        Box::pin(async move { receiver.await.unwrap_or(false) })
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
    ) -> Result<(), PluginFailure> {
        self.app
            .emit_to(
                "main",
                REQUEST_EVENT,
                json!({
                    "request": request,
                    "tool": tool,
                    "arguments": arguments,
                    "expectedAccountSession": expected_account_session,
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

/// Reads the live account session for token and call authorization.
struct AppAccountSessions {
    app: AppHandle,
}

impl AccountSessions for AppAccountSessions {
    fn current(&self) -> Option<String> {
        current_account(&self.app).ok()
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
        let executor = Arc::new(HostExecutor::new(
            Arc::new(HostToolCaller { app: app.clone() }),
            frontend.clone(),
            Arc::new(ToolSearch::new(tools.clone(), grants.clone())),
        ));
        let confirmer = Arc::new(HostConfirmer::new(app.clone()));
        let invoker = Arc::new(PolicyInvoker::new(
            tools.clone(),
            grants.clone(),
            confirmer.clone(),
            executor,
        ));
        let gateway = Gateway::new(
            DEFAULT_RATE_LIMIT,
            DEFAULT_RATE_WINDOW,
            Arc::new(AppAccountSessions { app: app.clone() }),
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
        McpStatus {
            state: state_label(state),
            endpoint: self
                .service
                .address()
                .await
                .map(|address| format!("http://{address}/mcp")),
            token,
        }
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
    /// Only present when this call generated the token (start or rotate).
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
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
    if host.service.state().await == ServiceState::Listening {
        return Ok(host.status(None).await);
    }
    // A previous stop revoked the token, and an account switch or re-login
    // makes the old one stale; bind the token to the current account session.
    if !host.gateway.ensure_current() {
        return Err(account_session_failure());
    }
    let token = host.gateway.token().ok_or_else(account_session_failure)?;
    host.service.start(port).await.map_err(service_failure)?;
    Ok(host.status(Some(token)).await)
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
    host.gateway.revoke();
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
    use crate::infrastructure::bmmcp::policy::ToolExecutor;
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
}
