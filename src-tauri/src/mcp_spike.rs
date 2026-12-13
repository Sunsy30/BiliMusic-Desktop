//! MCP-00 spike: a dynamic tool registry served by rmcp's Streamable HTTP
//! transport and mounted on the host's existing axum stack.
//!
//! This file exists to answer two questions before any bmmcp implementation:
//! 1. can `ServerHandler` be implemented directly (no `ToolRouter`) so tools can
//!    be registered and removed at runtime, and
//! 2. does `StreamableHttpService` coexist with axum + reqwest on the targets
//!    the app already builds for?
//!
//! It is spike code, not production code.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use rmcp::{
    ErrorData as McpError, RoleServer, ServerHandler,
    model::{
        CallToolRequestMethod, CallToolRequestParams, CallToolResponse, CallToolResult,
        ContentBlock, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig,
        Tool,
    },
    service::RequestContext,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Registry {
    tools: Mutex<BTreeMap<String, Tool>>,
}

impl Registry {
    fn register(&self, tool: Tool) {
        self.tools
            .lock()
            .unwrap()
            .insert(tool.name.to_string(), tool);
    }

    fn remove(&self, name: &str) {
        self.tools.lock().unwrap().remove(name);
    }

    fn contains(&self, name: &str) -> bool {
        self.tools.lock().unwrap().contains_key(name)
    }

    fn list(&self) -> Vec<Tool> {
        self.tools.lock().unwrap().values().cloned().collect()
    }
}

#[derive(Clone)]
struct DynamicServer {
    registry: Arc<Registry>,
}

impl ServerHandler for DynamicServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult {
            tools: self.registry.list(),
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        if !self.registry.contains(&request.name) {
            return Err(McpError::method_not_found::<CallToolRequestMethod>());
        }
        Ok(
            CallToolResult::success(vec![ContentBlock::text(format!("ran {}", request.name))])
                .into(),
        )
    }
}

fn tool(name: &str) -> Tool {
    Tool::new(name.to_string(), "spike tool", Arc::new(Map::new()))
}

struct Harness {
    url: String,
    session: String,
    client: reqwest::Client,
    cancel: CancellationToken,
}

async fn start(registry: Arc<Registry>) -> Harness {
    let cancel = CancellationToken::new();
    let service = StreamableHttpService::new(
        move || {
            Ok(DynamicServer {
                registry: registry.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default()
            .with_json_response(true)
            .with_cancellation_token(cancel.child_token()),
    );
    let router = axum::Router::new().route_service("/mcp", service);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://127.0.0.1:{}/mcp",
        listener.local_addr().unwrap().port()
    );
    let stop = cancel.clone();
    tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async move { stop.cancelled().await })
            .await
            .unwrap();
    });
    let client = reqwest::Client::new();
    let initialize = client
        .post(&url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "mcp-spike", "version": "0.0.0"}
            }
        }))
        .send()
        .await
        .unwrap();
    assert!(initialize.status().is_success(), "{initialize:?}");
    let session = initialize
        .headers()
        .get("Mcp-Session-Id")
        .expect("session id")
        .to_str()
        .unwrap()
        .to_string();
    let harness = Harness {
        url,
        session,
        client,
        cancel,
    };
    harness
        .post(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        .await;
    harness
}

impl Harness {
    async fn post(&self, body: Value) -> reqwest::Response {
        self.client
            .post(&self.url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("Mcp-Session-Id", &self.session)
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    async fn rpc(&self, id: u64, method: &str, params: Value) -> Value {
        let response = self
            .post(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await;
        assert!(response.status().is_success(), "{method}: {response:?}");
        let content_type = response
            .headers()
            .get("Content-Type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        let text = response.text().await.unwrap();
        if content_type.contains("text/event-stream") {
            text.lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .filter_map(|data| serde_json::from_str::<Value>(data.trim()).ok())
                .find(|value| value["id"] == json!(id))
                .unwrap_or_else(|| panic!("no response for {method} in SSE: {text}"))
        } else {
            serde_json::from_str(&text).unwrap()
        }
    }

    async fn tool_names(&self) -> Vec<String> {
        let response = self.rpc(2, "tools/list", json!({})).await;
        response["result"]["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_string())
            .collect()
    }
}

#[tokio::test]
async fn dynamic_tools_are_visible_and_removable_over_streamable_http() {
    let registry = Arc::new(Registry::default());
    registry.register(tool("demo.read"));
    let harness = start(registry.clone()).await;

    assert_eq!(harness.tool_names().await, vec!["demo.read"]);

    let called = harness
        .rpc(
            3,
            "tools/call",
            json!({"name": "demo.read", "arguments": {}}),
        )
        .await;
    assert_eq!(called["result"]["content"][0]["text"], "ran demo.read");

    // Runtime registration is visible to the next tools/list without a restart.
    registry.register(tool("demo.write"));
    assert_eq!(harness.tool_names().await, vec!["demo.read", "demo.write"]);

    // Removing a tool makes it disappear and uncallable immediately.
    registry.remove("demo.read");
    assert_eq!(harness.tool_names().await, vec!["demo.write"]);
    let missing = harness
        .rpc(
            4,
            "tools/call",
            json!({"name": "demo.read", "arguments": {}}),
        )
        .await;
    assert_eq!(missing["error"]["code"], -32601);

    harness.cancel.cancel();
}

#[tokio::test]
async fn streamable_http_rejects_a_non_loopback_host_header() {
    let registry = Arc::new(Registry::default());
    registry.register(tool("demo.read"));
    let harness = start(registry).await;
    let response = harness
        .client
        .post(&harness.url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Host", "evil.example")
        .header("Mcp-Session-Id", &harness.session)
        .json(&json!({"jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {}}))
        .send()
        .await
        .unwrap();
    assert!(
        !response.status().is_success(),
        "non-loopback Host must be rejected, got {}",
        response.status()
    );
    harness.cancel.cancel();
}

#[tokio::test]
async fn an_unknown_session_is_rejected() {
    let registry = Arc::new(Registry::default());
    registry.register(tool("demo.read"));
    let harness = start(registry).await;
    let response = harness
        .client
        .post(&harness.url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Mcp-Session-Id", "00000000-0000-0000-0000-000000000000")
        .json(&json!({"jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {}}))
        .send()
        .await
        .unwrap();
    assert!(
        !response.status().is_success(),
        "unknown session must be rejected, got {}",
        response.status()
    );
    harness.cancel.cancel();
}
