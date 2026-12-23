//! MCP Streamable HTTP transport (MCP-04).
//!
//! rmcp owns the protocol; this module adapts the host tool registry to
//! `tools/list` and `tools/call` and mounts the service on loopback. Listing
//! reads the live registry, so registrations and lifecycle removals are
//! visible immediately, and pagination uses the registry cursor. Tool
//! execution is delegated to a [`ToolInvoker`]; the host implements it with
//! the permission, confirmation and audit checks (MCP-06). The access
//! boundary (Bearer token, rate limit, origin validation) lives in
//! [`super::gateway`]; binding and the service state machine land with
//! MCP-11, so until then the transport is exercised by tests only.

use super::{
    gateway::AuthorizedSession,
    policy::GrantLookup,
    registry::{MAX_PAGE_SIZE, RegisteredTool, ToolRegistry},
};
use rmcp::{
    ErrorData as McpError, RoleServer, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, ListToolsResult, PaginatedRequestParams,
        ServerCapabilities, ServerConfig, ServerResult, Tool,
    },
    service::{NotificationContext, RequestContext},
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Map, Value, json};
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

/// Upper bound for one HTTP message body. Requests above it are rejected with
/// `413`; tool results above it become a structured error instead of being
/// streamed back to the client.
pub(crate) const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

/// Executes one tool call after the transport has resolved the name. The host
/// re-checks permissions, confirmations and platform at call time.
/// Cancellation drops this future. Any spawned work must be cancelled on drop.
pub(crate) trait ToolInvoker: Send + Sync + 'static {
    fn invoke<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        session: Option<AuthorizedSession>,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>>;
}

/// One worker per initialized session. A watch receiver retains only the
/// latest revision while the peer is busy, without queuing more send tasks.
async fn forward_changes<F, Fut>(
    mut changes: tokio::sync::watch::Receiver<u64>,
    shutdown: CancellationToken,
    timeout: Duration,
    mut notify: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            result = changes.changed() => if result.is_err() { break; },
        }
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            result = tokio::time::timeout(timeout, notify()) => {
                if matches!(result, Ok(false)) { break; }
            }
        }
    }
}

pub(crate) struct ToolServer {
    tools: Arc<ToolRegistry>,
    invoker: Arc<dyn ToolInvoker>,
    grants: Arc<dyn GrantLookup>,
    shutdown: CancellationToken,
    worker: OnceLock<CancellationToken>,
}

impl ToolServer {
    fn new(
        tools: Arc<ToolRegistry>,
        invoker: Arc<dyn ToolInvoker>,
        grants: Arc<dyn GrantLookup>,
        shutdown: CancellationToken,
    ) -> Self {
        Self {
            tools,
            invoker,
            grants,
            shutdown,
            worker: OnceLock::new(),
        }
    }
}

impl Drop for ToolServer {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.get() {
            worker.cancel();
        }
    }
}

impl ServerHandler for ToolServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_tool_list_changed()
                .build(),
        )
    }

    async fn on_initialized(&self, context: NotificationContext<RoleServer>) {
        self.worker.get_or_init(|| {
            let cancel = self.shutdown.child_token();
            let peer = context.peer;
            tokio::spawn(forward_changes(
                self.tools.changes(),
                cancel.clone(),
                Duration::from_secs(3),
                move || {
                    let peer = peer.clone();
                    async move { peer.notify_tool_list_changed().await.is_ok() }
                },
            ));
            cancel
        });
    }

    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let after = request.and_then(|params| params.cursor);
        // Listing and search share the same visibility rule: a plugin tool
        // disappears as soon as its instance stops or a grant is revoked.
        let page = self.tools.list(
            |tool| self.grants.visible(tool),
            after.as_deref(),
            MAX_PAGE_SIZE,
        );
        let mut result = ListToolsResult::with_all_items(page.tools.iter().map(mcp_tool).collect());
        result.next_cursor = page.next;
        Ok(result)
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let Some(tool) = self.tools.get(&request.name) else {
            return Err(McpError::invalid_params(
                format!("未知工具：{}", request.name),
                Some(json!({"code": "not_found"})),
            ));
        };
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("调用已取消", None));
        }
        // The gateway stores the account session it authorized in the HTTP
        // request extensions; rmcp forwards the HTTP parts to this context.
        let session = context
            .extensions
            .get::<axum::http::request::Parts>()
            .and_then(|parts| parts.extensions.get::<AuthorizedSession>())
            .cloned();
        // The invoker receives a token that follows both the request and the
        // service lifetime. Stopping the service must also release a call that
        // is still waiting for the user or running in an executor.
        let call_cancel = self.shutdown.child_token();
        // Tie child work to this future, including early errors and drops by rmcp.
        let _cancel_on_drop = call_cancel.clone().drop_guard();
        let response = tokio::select! {
            biased;
            _ = context.ct.cancelled() => {
                return Err(McpError::internal_error("调用已取消", None));
            }
            _ = self.shutdown.cancelled() => {
                return Err(McpError::internal_error("服务已停止", None));
            }
            result = self.invoker.invoke(tool, request.arguments, session, call_cancel) => result?,
        };
        let size = serde_json::to_vec(&ServerResult::from(response.clone()))
            .map_err(|error| McpError::internal_error(error.to_string(), None))?
            .len();
        if size > MAX_MESSAGE_BYTES {
            return Err(McpError::internal_error(
                format!("工具结果超过 {MAX_MESSAGE_BYTES} 字节上限"),
                None,
            ));
        }
        Ok(response)
    }
}

/// Converts a registry descriptor to the MCP tool shape. Host policy fields
/// (`risk`, `confirm`, `requiredPermissions`) stay host-side.
pub(crate) fn mcp_tool(tool: &RegisteredTool) -> Tool {
    let descriptor = tool.descriptor();
    let schema = descriptor
        .input_schema
        .as_object()
        .cloned()
        .unwrap_or_default();
    let mut converted = Tool::new(
        descriptor.name.clone(),
        descriptor.description.clone(),
        schema,
    );
    converted.title = descriptor.title.clone();
    converted.output_schema = descriptor
        .output_schema
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .map(Arc::new);
    converted
}

/// Builds the Streamable HTTP service. The caller mounts it on a loopback
/// listener; nothing here listens on its own.
pub(crate) fn service(
    tools: Arc<ToolRegistry>,
    invoker: Arc<dyn ToolInvoker>,
    grants: Arc<dyn GrantLookup>,
    shutdown: CancellationToken,
) -> StreamableHttpService<ToolServer, LocalSessionManager> {
    StreamableHttpService::new(
        move || {
            Ok(ToolServer::new(
                tools.clone(),
                invoker.clone(),
                grants.clone(),
                shutdown.clone(),
            ))
        },
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default()
            .with_max_request_body_bytes(MAX_MESSAGE_BYTES)
            // The service is local-only: native clients send no Origin, so any
            // browser origin is a cross-site attempt (MCP-05).
            .enforce_origin_validation(),
    )
}

#[cfg(test)]
mod tests {
    use super::super::test_support::{Echo, Harness, descriptor};
    use super::*;
    use futures_util::StreamExt;
    use rmcp::model::{CallToolResult, ContentBlock};
    use serde_json::json;
    use std::{future::ready, sync::Mutex};

    #[derive(Default)]
    struct Waiting {
        received: Mutex<Option<CancellationToken>>,
        fail: bool,
        started: tokio::sync::Notify,
        dropped: tokio_util::sync::CancellationToken,
    }

    impl ToolInvoker for Waiting {
        fn invoke<'a>(
            &'a self,
            _tool: RegisteredTool,
            _arguments: Option<Map<String, Value>>,
            _session: Option<AuthorizedSession>,
            cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
            Box::pin(async move {
                *self.received.lock().unwrap() = Some(cancellation);
                if self.fail {
                    return Err(McpError::internal_error("test failure", None));
                }
                let _guard = self.dropped.clone().drop_guard();
                self.started.notify_one();
                std::future::pending().await
            })
        }
    }

    #[tokio::test]
    async fn cancelling_an_inflight_call_drops_the_invocation() {
        let tools = Arc::new(ToolRegistry::new());
        tools.register_builtin(descriptor("bm.wait")).unwrap();
        let waiting = Arc::new(Waiting::default());
        let harness = Harness::start_with(tools, waiting.clone()).await;
        // 取消后的响应可能只有保活帧；这里只关心调用被丢弃，不解析响应体。
        let call =
            harness.call_without_reply(2, "tools/call", json!({"name":"bm.wait","arguments":{}}));
        let cancel = async {
            waiting.started.notified().await;
            let notification = json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": {"requestId": 2}
            });
            harness.notify(notification).await;
            waiting.dropped.cancelled().await;
        };
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::select! {
                () = cancel => (),
                _ = call => waiting.dropped.cancelled().await,
            }
        })
        .await
        .expect("in-flight tool was not dropped on cancellation");
        let token = waiting.received.lock().unwrap().take().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), token.cancelled())
            .await
            .expect("child work outlived the cancelled call");
    }

    #[tokio::test]
    async fn invocation_error_also_cancels_child_work() {
        let tools = Arc::new(ToolRegistry::new());
        tools.register_builtin(descriptor("bm.wait")).unwrap();
        let waiting = Arc::new(Waiting {
            fail: true,
            ..Waiting::default()
        });
        let harness = Harness::start_with(tools, waiting.clone()).await;
        let response = harness
            .call(2, "tools/call", json!({"name":"bm.wait"}))
            .await;
        assert_eq!(response["error"]["code"], -32603);
        assert!(
            waiting
                .received
                .lock()
                .unwrap()
                .take()
                .unwrap()
                .is_cancelled()
        );
    }

    struct Huge;

    impl ToolInvoker for Huge {
        fn invoke<'a>(
            &'a self,
            _tool: RegisteredTool,
            _arguments: Option<Map<String, Value>>,
            _session: Option<AuthorizedSession>,
            _cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
            let text = "x".repeat(MAX_MESSAGE_BYTES + 1);
            let result = CallToolResult::success(vec![ContentBlock::text(text)]);
            Box::pin(ready(Ok(result.into())))
        }
    }

    #[tokio::test]
    async fn streamable_http_lists_pages_and_calls_tools() {
        let tools = Arc::new(ToolRegistry::new());
        for index in 0..(MAX_PAGE_SIZE + 1) {
            tools
                .register_builtin(descriptor(&format!("bm.tool_{index:03}")))
                .unwrap();
        }
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        let harness = Harness::start(tools.clone()).await;

        let first = harness.call(2, "tools/list", json!({})).await;
        let page = &first["result"];
        assert_eq!(page["tools"].as_array().unwrap().len(), MAX_PAGE_SIZE);
        let cursor = page["nextCursor"].as_str().unwrap().to_owned();
        let second = harness
            .call(3, "tools/list", json!({"cursor": cursor}))
            .await;
        let rest = second["result"]["tools"].as_array().unwrap();
        assert_eq!(rest.len(), 2);
        assert!(second["result"]["nextCursor"].is_null());
        let names: Vec<&str> = rest
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"sunsy30.know.search"));
        assert_eq!(rest[0]["inputSchema"]["type"], "object");

        let call = harness
            .call(
                4,
                "tools/call",
                json!({"name": "sunsy30.know.search", "arguments": {"echo": "hi"}}),
            )
            .await;
        assert_eq!(
            call["result"]["content"][0]["text"],
            "sunsy30.know.search:\"hi\""
        );

        // A tool removed from the registry (instance stopped) is no longer
        // callable even if the client remembers its name.
        tools.unregister_instance("sunsy30.know", "one");
        let missing = harness
            .call(
                5,
                "tools/call",
                json!({"name": "sunsy30.know.search", "arguments": {}}),
            )
            .await;
        assert_eq!(missing["error"]["code"], -32602);
        assert_eq!(missing["error"]["data"]["code"], "not_found");
        let unknown = harness
            .call(
                6,
                "tools/call",
                json!({"name": "sunsy30.know.nope", "arguments": {}}),
            )
            .await;
        assert_eq!(unknown["error"]["code"], -32602);
        assert_eq!(unknown["error"]["data"]["code"], "not_found");
    }

    #[tokio::test]
    async fn oversized_requests_and_results_are_capped() {
        let tools = Arc::new(ToolRegistry::new());
        tools.register_builtin(descriptor("bm.tool_big")).unwrap();
        let harness = Harness::start_with(tools, Arc::new(Huge)).await;

        let oversized = format!(
            r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"bm.tool_big","arguments":{{"blob":"{}"}}}}}}"#,
            "y".repeat(MAX_MESSAGE_BYTES)
        );
        assert_eq!(
            harness.post_raw(oversized).await,
            reqwest::StatusCode::PAYLOAD_TOO_LARGE
        );

        let call = harness
            .call(2, "tools/call", json!({"name": "bm.tool_big"}))
            .await;
        assert_eq!(call["error"]["code"], -32603);
        assert!(call["error"]["message"].as_str().unwrap().contains("上限"));
    }

    #[tokio::test]
    async fn capabilities_advertise_tool_list_changed() {
        let tools = Arc::new(ToolRegistry::new());
        let harness = Harness::start(tools).await;
        assert_eq!(harness.server_capabilities()["tools"]["listChanged"], true);
    }

    #[tokio::test]
    async fn slow_peer_coalesces_changes_and_stops_during_send() {
        let (tx, rx) = tokio::sync::watch::channel(0u64);
        let cancel = CancellationToken::new();
        let (started, mut events) = tokio::sync::mpsc::unbounded_channel();
        let worker = tokio::spawn(forward_changes(
            rx,
            cancel.clone(),
            Duration::from_millis(100),
            move || {
                started.send(()).unwrap();
                std::future::pending()
            },
        ));
        tx.send(1).unwrap();
        assert_eq!(events.recv().await, Some(()));
        for n in 2..100 {
            tx.send(n).unwrap();
        }
        tokio::task::yield_now().await;
        assert!(events.try_recv().is_err());
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .unwrap(),
            Some(())
        );
        cancel.cancel();
        tokio::time::timeout(Duration::from_secs(1), worker)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(events.recv().await, None);
    }

    #[tokio::test]
    async fn registry_changes_notify_initialized_sessions() {
        let tools = Arc::new(ToolRegistry::new());
        let harness = Harness::start(tools.clone()).await;
        // A request after initialization makes sure the initialized
        // notification has reached the handler before the registry changes.
        let _ = harness.call(2, "tools/list", json!({})).await;
        let stream = harness.standalone_stream().await;
        let mut body = stream.bytes_stream();
        let mut buffer = String::new();

        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        wait_for_notification(&mut body, &mut buffer, "notifications/tools/list_changed").await;

        tools.unregister_instance("sunsy30.know", "one");
        wait_for_notification(&mut body, &mut buffer, "notifications/tools/list_changed").await;
    }

    async fn wait_for_notification<S, B>(stream: &mut S, buffer: &mut String, method: &str) -> Value
    where
        S: futures_util::Stream<Item = reqwest::Result<B>> + Unpin,
        B: AsRef<[u8]>,
    {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let chunk = stream
                    .next()
                    .await
                    .expect("standalone stream ended")
                    .expect("read standalone stream");
                buffer.push_str(&String::from_utf8_lossy(chunk.as_ref()));
                while let Some(newline) = buffer.find('\n') {
                    let line: String = buffer.drain(..=newline).collect();
                    let Some(data) = line.trim().strip_prefix("data:") else {
                        continue;
                    };
                    let Ok(message) = serde_json::from_str::<Value>(data.trim()) else {
                        continue;
                    };
                    if message["method"] == method {
                        return message;
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for tools/list_changed")
    }

    #[tokio::test]
    async fn registry_changes_are_visible_to_the_next_listing() {
        let tools = Arc::new(ToolRegistry::new());
        let harness = Harness::start(tools.clone()).await;
        let empty = harness.call(2, "tools/list", json!({})).await;
        assert!(empty["result"]["tools"].as_array().unwrap().is_empty());

        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let listed = harness.call(3, "tools/list", json!({})).await;
        assert_eq!(listed["result"]["tools"][0]["name"], "bm.tool_search");
    }

    struct Visibility {
        enabled: Mutex<bool>,
        granted: Mutex<bool>,
    }

    impl GrantLookup for Visibility {
        fn enabled(&self, _plugin_id: &str) -> bool {
            *self.enabled.lock().unwrap()
        }

        fn granted(&self, _plugin_id: &str, _permission: &str) -> bool {
            *self.granted.lock().unwrap()
        }
    }

    fn listed_names(value: &serde_json::Value) -> Vec<String> {
        value["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    }

    #[tokio::test]
    async fn tools_list_hides_tools_the_search_cannot_see() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let mut plugin = descriptor("sunsy30.know.search");
        plugin.required_permissions = vec!["library.read".to_owned()];
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &["library.read".to_owned()],
                plugin,
                || true,
            )
            .unwrap();
        let visibility = Arc::new(Visibility {
            enabled: Mutex::new(false),
            granted: Mutex::new(true),
        });
        let harness =
            Harness::start_with_grants(tools.clone(), Arc::new(Echo), visibility.clone()).await;

        let hidden = harness.call(2, "tools/list", json!({})).await;
        assert_eq!(listed_names(&hidden), ["bm.tool_search"]);

        *visibility.enabled.lock().unwrap() = true;
        *visibility.granted.lock().unwrap() = false;
        let revoked = harness.call(3, "tools/list", json!({})).await;
        assert_eq!(listed_names(&revoked), ["bm.tool_search"]);

        *visibility.granted.lock().unwrap() = true;
        let visible = harness.call(4, "tools/list", json!({})).await;
        assert_eq!(
            listed_names(&visible),
            ["bm.tool_search", "sunsy30.know.search"]
        );
    }
}
