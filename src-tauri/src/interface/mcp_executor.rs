//! Host-side tool executor (MCP-08).
//!
//! The policy layer decides whether a call runs; this module carries it out.
//! Plugin tools are routed through a [`ToolCaller`] into the running instance
//! and the result is returned as structured content. Built-in `bm.*` tools go
//! to the host session ([`BuiltinCaller`]) instead of a plugin.
//!
//! Keep the registration approved by policy intact across the dispatch boundary.
//! A plugin can replace a tool even within the same instance.

use crate::{
    infrastructure::bmmcp::{
        gateway::AuthorizedSession,
        policy::ToolExecutor,
        registry::{RegisteredTool, ToolOwner},
        search::{TOOL_SEARCH_NAME, ToolSearch},
    },
    interface::mcp_builtin::BuiltinCaller,
    plugin_runtime::PluginFailure,
};
use rmcp::{
    ErrorData as McpError,
    model::{CallToolResponse, CallToolResult, ContentBlock},
};
use serde_json::{Map, Value};
use std::{future::Future, pin::Pin, sync::Arc};
use tokio_util::sync::CancellationToken;

/// Before dispatch, the caller must verify the running instance generation
/// and compare the live registration with `tool` using `same_registration`.
/// A matching plugin id and tool name alone cannot identify an approved call.
pub(crate) trait ToolCaller: Send + Sync + 'static {
    fn call<'a>(
        &'a self,
        tool: RegisteredTool,
        input: Value,
        session: AuthorizedSession,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>>;
}

pub(crate) struct HostExecutor {
    caller: Arc<dyn ToolCaller>,
    builtins: Arc<dyn BuiltinCaller>,
    search: Arc<ToolSearch>,
}

impl HostExecutor {
    pub(crate) fn new(
        caller: Arc<dyn ToolCaller>,
        builtins: Arc<dyn BuiltinCaller>,
        search: Arc<ToolSearch>,
    ) -> Self {
        Self {
            caller,
            builtins,
            search,
        }
    }
}

impl ToolExecutor for HostExecutor {
    fn prepare<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        session: Option<AuthorizedSession>,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, PluginFailure>> + Send + 'a>> {
        Box::pin(async move {
            if tool.owner() != &ToolOwner::Builtin || tool.name() == TOOL_SEARCH_NAME {
                return Ok(None);
            }
            let input = arguments.map_or(Value::Null, Value::Object);
            let Some(session) = session else {
                return Err(PluginFailure::new("stale_context", "缺少账号会话授权"));
            };
            self.builtins
                .prepare(tool.name(), input, session, cancellation)
                .await
        })
    }

    fn execute<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        session: Option<AuthorizedSession>,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
        Box::pin(async move {
            let owner = tool.owner().clone();
            let name = tool.name().to_owned();
            // `bm.tool_search` reads the live registry, so it runs in the host
            // instead of asking the window.
            if owner == ToolOwner::Builtin && name == TOOL_SEARCH_NAME {
                return self
                    .search
                    .execute(tool, arguments, session, cancellation)
                    .await;
            }
            let input = arguments.map_or(Value::Null, Value::Object);
            let Some(session) = session else {
                return Ok(failure_response(&PluginFailure::new(
                    "stale_context",
                    "缺少账号会话授权",
                )));
            };
            let result = match owner {
                ToolOwner::Plugin { .. } => {
                    self.caller.call(tool, input, session, cancellation).await
                }
                ToolOwner::Builtin => {
                    self.builtins
                        .call(&name, input, session, cancellation)
                        .await
                }
            };
            match result {
                Ok(value) => Ok(response(value)),
                // Tool failures are tool-level errors: the client's model
                // sees the reason and can retry or change approach.
                Err(failure) => Ok(failure_response(&failure)),
            }
        })
    }
}

/// Structured content must be an object, so only object results carry one;
/// every result also has a text block for clients that ignore structure.
fn response(value: Value) -> CallToolResponse {
    let text = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned());
    let mut result = CallToolResult::success(vec![ContentBlock::text(text)]);
    if value.is_object() {
        result.structured_content = Some(value);
    }
    result.into()
}

fn failure_response(failure: &PluginFailure) -> CallToolResponse {
    CallToolResult::error(vec![ContentBlock::text(format!(
        "{}: {}",
        failure.code, failure.message
    ))])
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::{registry::ToolRegistry, test_support::descriptor};
    use serde_json::json;
    use std::{future::ready, sync::Mutex};

    struct Fake {
        calls: Mutex<Vec<(RegisteredTool, Value, CancellationToken)>>,
        result: Result<Value, PluginFailure>,
    }

    impl Fake {
        fn new(result: Result<Value, PluginFailure>) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                result,
            })
        }
    }

    impl ToolCaller for Fake {
        fn call<'a>(
            &'a self,
            tool: RegisteredTool,
            input: Value,
            session: AuthorizedSession,
            cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
            assert_eq!(session.as_str(), "account-a");
            self.calls.lock().unwrap().push((tool, input, cancellation));
            Box::pin(ready(self.result.clone()))
        }
    }

    struct FakeBuiltins {
        calls: Mutex<Vec<(String, Value)>>,
        prepared: Mutex<Vec<(String, Value)>>,
        result: Result<Value, PluginFailure>,
    }

    impl FakeBuiltins {
        fn new(result: Result<Value, PluginFailure>) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                prepared: Mutex::new(Vec::new()),
                result,
            })
        }

        fn unused() -> Arc<Self> {
            Self::new(Err(PluginFailure::new("unexpected", "不应调用内置工具")))
        }
    }

    impl BuiltinCaller for FakeBuiltins {
        fn call<'a>(
            &'a self,
            name: &str,
            input: Value,
            _session: AuthorizedSession,
            _cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
            self.calls.lock().unwrap().push((name.to_owned(), input));
            Box::pin(ready(self.result.clone()))
        }

        fn prepare<'a>(
            &'a self,
            name: &str,
            input: Value,
            _session: AuthorizedSession,
            _cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, PluginFailure>> + Send + 'a>> {
            self.prepared
                .lock()
                .unwrap()
                .push((name.to_owned(), input));
            let result = self.result.clone().map(Some);
            Box::pin(ready(result))
        }
    }

    fn plugin_tool() -> RegisteredTool {
        register_tool(&ToolRegistry::new(), "one")
    }

    fn register_tool(tools: &ToolRegistry, instance: &str) -> RegisteredTool {
        tools
            .register_plugin(
                "sunsy30.know",
                instance,
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        tools.get("sunsy30.know.search").unwrap()
    }

    fn builtin_tool() -> RegisteredTool {
        let tools = ToolRegistry::new();
        tools
            .register_builtin(descriptor("bm.player_state"))
            .unwrap();
        tools.get("bm.player_state").unwrap()
    }

    fn complete(response: CallToolResponse) -> rmcp::model::CallToolResult {
        let CallToolResponse::Complete(result) = response else {
            panic!("expected a complete tool result");
        };
        result
    }

    struct NoGrants;

    impl crate::infrastructure::bmmcp::policy::GrantLookup for NoGrants {
        fn enabled(&self, _plugin_id: &str) -> bool {
            false
        }

        fn granted(&self, _plugin_id: &str, _permission: &str) -> bool {
            false
        }
    }

    fn executor(caller: Arc<Fake>, builtins: Arc<FakeBuiltins>) -> HostExecutor {
        HostExecutor::new(
            caller,
            builtins,
            Arc::new(ToolSearch::new(
                Arc::new(ToolRegistry::new()),
                Arc::new(NoGrants),
            )),
        )
    }

    fn session() -> Option<AuthorizedSession> {
        Some(AuthorizedSession::new("account-a"))
    }

    #[tokio::test]
    async fn routes_plugin_tools_to_their_owner() {
        let fake = Fake::new(Ok(json!({"items": [1, 2]})));
        let executor = executor(fake.clone(), FakeBuiltins::unused());
        let response = executor
            .execute(
                plugin_tool(),
                Some(Map::from_iter([("query".to_owned(), json!("x"))])),
                session(),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            complete(response).structured_content,
            Some(json!({"items": [1, 2]}))
        );
        let calls = fake.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].0.owner(),
            &ToolOwner::plugin("sunsy30.know", "one")
        );
        assert_eq!(calls[0].0.name(), "sunsy30.know.search");
        assert_eq!(calls[0].1, json!({"query": "x"}));
    }

    #[tokio::test]
    async fn queued_call_preserves_the_approved_registration_after_replacement() {
        for instance in ["one", "two"] {
            let tools = ToolRegistry::new();
            let approved = register_tool(&tools, "one");
            let fake = Fake::new(Ok(Value::Null));
            let executor = executor(fake.clone(), FakeBuiltins::unused());
            let token = CancellationToken::new();
            let queued = executor.execute(approved.clone(), None, session(), token.clone());

            assert!(tools.unregister(approved.owner(), approved.name()));
            let replacement = register_tool(&tools, instance);
            queued.await.unwrap();

            let calls = fake.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            let (received, _, cancellation) = &calls[0];
            assert!(received.same_registration(&approved));
            assert!(!received.same_registration(&replacement));
            token.cancel();
            assert!(cancellation.is_cancelled());
        }
    }

    #[tokio::test]
    async fn scalar_results_stay_text_only() {
        let executor = executor(Fake::new(Ok(json!("done"))), FakeBuiltins::unused());
        let response = executor
            .execute(plugin_tool(), None, session(), CancellationToken::new())
            .await
            .unwrap();
        let result = complete(response);
        assert!(result.structured_content.is_none());
        assert_eq!(result.content.len(), 1);
    }

    #[tokio::test]
    async fn plugin_failures_are_tool_level_errors() {
        let executor = executor(
            Fake::new(Err(PluginFailure::new("busy", "插件执行队列已满"))),
            FakeBuiltins::unused(),
        );
        let response = executor
            .execute(plugin_tool(), None, session(), CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(complete(response).is_error, Some(true));
    }

    #[tokio::test]
    async fn builtin_tools_go_to_the_host_session() {
        let fake = Fake::new(Ok(Value::Null));
        let builtins = FakeBuiltins::new(Ok(json!({"status": "playing"})));
        let executor = executor(fake.clone(), builtins.clone());
        let response = executor
            .execute(builtin_tool(), None, session(), CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            complete(response).structured_content,
            Some(json!({"status": "playing"}))
        );
        assert!(fake.calls.lock().unwrap().is_empty());
        let calls = builtins.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "bm.player_state");
        assert_eq!(calls[0].1, Value::Null);
    }

    #[tokio::test]
    async fn builtin_failures_are_tool_level_errors() {
        let builtins = FakeBuiltins::new(Err(PluginFailure::new("timeout", "窗口没有响应")));
        let executor = executor(Fake::new(Ok(Value::Null)), builtins);
        let response = executor
            .execute(builtin_tool(), None, session(), CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(complete(response).is_error, Some(true));
    }

    #[tokio::test]
    async fn plugin_calls_require_the_gateway_session() {
        let fake = Fake::new(Ok(Value::Null));
        let executor = executor(fake.clone(), FakeBuiltins::unused());
        let response = executor
            .execute(plugin_tool(), None, None, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(complete(response).is_error, Some(true));
        assert!(fake.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn builtins_refuse_calls_without_an_authorized_session() {
        let builtins = FakeBuiltins::unused();
        let executor = executor(Fake::new(Ok(Value::Null)), builtins.clone());
        let response = executor
            .execute(builtin_tool(), None, None, CancellationToken::new())
            .await
            .unwrap();
        let result = complete(response);
        assert_eq!(result.is_error, Some(true));
        assert!(builtins.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn prepare_only_resolves_builtin_write_targets() {
        let builtins = FakeBuiltins::new(Ok(json!({"title": "目标"})));
        let host = executor(Fake::new(Ok(json!({}))), builtins.clone());
        let tools = ToolRegistry::new();
        tools
            .register_builtin(crate::infrastructure::bmmcp::test_support::descriptor(
                "bm.playback_control",
            ))
            .unwrap();
        let tool = tools.get("bm.playback_control").unwrap();
        let arguments = Some(
            json!({"action": "pause"})
                .as_object()
                .unwrap()
                .clone(),
        );
        let preview = host
            .prepare(
                tool,
                arguments,
                Some(AuthorizedSession::new("account-a")),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(preview, Some(json!({"title": "目标"})));
        assert_eq!(builtins.prepared.lock().unwrap().len(), 1);
        assert!(builtins.calls.lock().unwrap().is_empty());

        let plugin = FakeBuiltins::new(Ok(json!({"should": "not run"})));
        let host = executor(Fake::new(Ok(json!({}))), plugin.clone());
        let preview = host
            .prepare(
                plugin_tool(),
                None,
                Some(AuthorizedSession::new("account-a")),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(preview.is_none());
        assert!(plugin.prepared.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn prepare_requires_an_account_session_for_builtins() {
        let builtins = FakeBuiltins::new(Ok(json!({"should": "not run"})));
        let host = executor(Fake::new(Ok(json!({}))), builtins.clone());
        let tools = ToolRegistry::new();
        tools
            .register_builtin(crate::infrastructure::bmmcp::test_support::descriptor(
                "bm.playback_control",
            ))
            .unwrap();
        let failure = host
            .prepare(
                tools.get("bm.playback_control").unwrap(),
                None,
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(failure.code, "stale_context");
        assert!(builtins.prepared.lock().unwrap().is_empty());
    }
}
