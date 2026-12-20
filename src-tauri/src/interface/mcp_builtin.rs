//! Host built-in tools (MCP-08b).
//!
//! Unlike plugin tools, `bm.*` tools never leave the process. A call is
//! forwarded to the main window over a dedicated request event and answered
//! through `mcp_complete`, so the frontend keeps using its existing player,
//! queue and library logic instead of the host re-implementing it in Rust.
//!
//! The first batch is read-only: player state, queue, catalog search and the
//! personal library. Playback control and edits follow once their
//! confirmation policy is settled (MCP-12).
//!
//! A cancelled or timed-out call removes its pending entry before notifying
//! the window, so a late answer cannot resolve the next call. The frontend
//! also drops late work on its side.

use crate::{
    infrastructure::bmmcp::{
        gateway::AuthorizedSession,
        registry::{ToolConfirm, ToolDescriptor, ToolRegistry, ToolRegistryError, ToolRisk},
    },
    plugin_runtime::PluginFailure,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

pub(crate) const PLAYER_STATE: &str = "bm.player_state";
pub(crate) const QUEUE_READ: &str = "bm.queue_read";
pub(crate) const CATALOG_SEARCH: &str = "bm.catalog_search";
pub(crate) const LIBRARY_READ: &str = "bm.library_read";

/// How long a call waits for the window before reporting a timeout.
pub(crate) const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);

/// Where the host sends built-in tool calls. The Tauri implementation emits
/// the request event; tests record the calls.
pub(crate) trait BuiltinCaller: Send + Sync + 'static {
    fn call<'a>(
        &'a self,
        name: &str,
        input: Value,
        session: AuthorizedSession,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>>;
}

/// Delivers requests to the main window and reads the current account session.
pub(crate) trait FrontendRequests: Send + Sync + 'static {
    fn account_session(&self) -> Result<String, PluginFailure>;
    fn request(
        &self,
        request: &str,
        tool: &str,
        arguments: &Value,
        expected_account_session: &str,
    ) -> Result<(), PluginFailure>;
    fn cancel(&self, request: &str) -> Result<(), PluginFailure>;
}

/// One answer from the frontend.
pub(crate) enum FrontendReply {
    Ok(Value),
    Err { code: String, message: String },
}

impl FrontendReply {
    fn into_result(self) -> Result<Value, PluginFailure> {
        match self {
            Self::Ok(value) => Ok(value),
            Self::Err { code, message } => Err(PluginFailure::new(code, message)),
        }
    }
}

struct PendingReply {
    reply: oneshot::Sender<FrontendReply>,
    account_session: String,
}

/// The dedicated host session for built-in tools: one pending entry per call,
/// answered by `complete`, dropped on cancel or timeout. Each call is bound to
/// the account session it was authorized under; a reply arriving after an
/// account switch or re-login is replaced with `stale_context`.
pub(crate) struct FrontendSession {
    requests: Arc<dyn FrontendRequests>,
    pending: Mutex<HashMap<String, PendingReply>>,
    timeout: Duration,
}

impl FrontendSession {
    pub(crate) fn new(requests: Arc<dyn FrontendRequests>) -> Self {
        Self::with_timeout(requests, DEFAULT_TIMEOUT)
    }

    pub(crate) fn with_timeout(requests: Arc<dyn FrontendRequests>, timeout: Duration) -> Self {
        Self {
            requests,
            pending: Mutex::new(HashMap::new()),
            timeout,
        }
    }

    /// Resolves a pending call. Returns `false` when the call was already
    /// cancelled, timed out or never existed. A reply from an earlier account
    /// session never reaches the caller.
    pub(crate) fn complete(&self, request: &str, reply: FrontendReply) -> bool {
        let Some(pending) = lock(&self.pending).remove(request) else {
            return false;
        };
        let reply = match self.requests.account_session() {
            Ok(current) if current == pending.account_session => reply,
            _ => FrontendReply::Err {
                code: "stale_context".to_owned(),
                message: "账号会话已切换，结果已丢弃".to_owned(),
            },
        };
        pending.reply.send(reply).is_ok()
    }

    fn forget(&self, request: &str) {
        lock(&self.pending).remove(request);
    }
}

impl BuiltinCaller for FrontendSession {
    fn call<'a>(
        &'a self,
        name: &str,
        input: Value,
        session: AuthorizedSession,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
        let name = name.to_owned();
        Box::pin(async move {
            if !is_builtin(&name) {
                return Err(PluginFailure::new(
                    "not_found",
                    format!("未知的内置工具：{name}"),
                ));
            }
            let expected_account_session = session.as_str().to_owned();
            if self.requests.account_session()? != expected_account_session {
                return Err(PluginFailure::new(
                    "stale_context",
                    "账号会话已切换，请重新发起 MCP 调用",
                ));
            }
            let request = uuid::Uuid::new_v4().simple().to_string();
            let (send, receive) = oneshot::channel();
            lock(&self.pending).insert(
                request.clone(),
                PendingReply {
                    reply: send,
                    account_session: expected_account_session.clone(),
                },
            );
            if let Err(failure) =
                self.requests
                    .request(&request, &name, &input, &expected_account_session)
            {
                self.forget(&request);
                return Err(failure);
            }
            tokio::select! {
                _ = cancellation.cancelled() => {
                    self.forget(&request);
                    let _ = self.requests.cancel(&request);
                    Err(PluginFailure::new("cancelled", "MCP 调用已取消"))
                }
                _ = tokio::time::sleep(self.timeout) => {
                    self.forget(&request);
                    let _ = self.requests.cancel(&request);
                    Err(PluginFailure::new("timeout", "窗口没有及时响应 MCP 调用"))
                }
                reply = receive => match reply {
                    Ok(reply) => reply.into_result(),
                    Err(_) => Err(PluginFailure::new("internal", "MCP 请求通道已关闭")),
                }
            }
        })
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn is_builtin(name: &str) -> bool {
    matches!(
        name,
        PLAYER_STATE | QUEUE_READ | CATALOG_SEARCH | LIBRARY_READ
    )
}

/// The descriptors of the first read-only batch.
pub(crate) fn descriptors() -> Vec<ToolDescriptor> {
    let empty = json!({"type": "object", "properties": {}, "additionalProperties": false});
    vec![
        ToolDescriptor {
            name: PLAYER_STATE.to_owned(),
            title: Some("当前播放状态".to_owned()),
            description: "读取当前曲目、播放状态、进度、音量与循环/随机模式。".to_owned(),
            input_schema: empty.clone(),
            output_schema: None,
            risk: ToolRisk::Read,
            confirm: ToolConfirm::Never,
            required_permissions: Vec::new(),
        },
        ToolDescriptor {
            name: QUEUE_READ.to_owned(),
            title: Some("读取播放队列".to_owned()),
            description: "分页读取当前播放队列，包含每项的曲目与是否为当前曲目。".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {"cursor": {"type": "string"}},
                "additionalProperties": false
            }),
            output_schema: None,
            risk: ToolRisk::Read,
            confirm: ToolConfirm::Never,
            required_permissions: Vec::new(),
        },
        ToolDescriptor {
            name: CATALOG_SEARCH.to_owned(),
            title: Some("搜索公开目录".to_owned()),
            description: "在公开目录中搜索视频、录音或歌词，返回分页候选。".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["video", "recording", "lyrics"]},
                    "query": {"type": "string", "description": "视频搜索关键词，kind=video 时必填"},
                    "title": {"type": "string", "description": "歌曲标题，kind=recording/lyrics 时必填"},
                    "artists": {"type": "array", "items": {"type": "string"}},
                    "cursor": {"type": "string"}
                },
                "additionalProperties": false
            }),
            output_schema: None,
            risk: ToolRisk::Read,
            confirm: ToolConfirm::Never,
            required_permissions: Vec::new(),
        },
        ToolDescriptor {
            name: LIBRARY_READ.to_owned(),
            title: Some("读取个人音乐库".to_owned()),
            description: "分页读取个人音乐库，可按收藏、已保存或最近播放筛选。".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["all", "favorites", "saved", "recent"]},
                    "cursor": {"type": "string"}
                },
                "additionalProperties": false
            }),
            output_schema: None,
            risk: ToolRisk::Read,
            confirm: ToolConfirm::Never,
            required_permissions: Vec::new(),
        },
    ]
}

/// Registers the batch in the host registry.
pub(crate) fn register(registry: &ToolRegistry) -> Result<(), ToolRegistryError> {
    for descriptor in descriptors() {
        registry.register_builtin(descriptor)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        sync::{
            Mutex as StdMutex,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    struct FakeRequests {
        requests: StdMutex<Vec<(String, String, Value)>>,
        expected_accounts: StdMutex<Vec<String>>,
        cancelled: StdMutex<Vec<String>>,
        account: StdMutex<String>,
        fail: bool,
        delivered: Arc<AtomicUsize>,
    }

    impl Default for FakeRequests {
        fn default() -> Self {
            Self {
                requests: StdMutex::new(Vec::new()),
                expected_accounts: StdMutex::new(Vec::new()),
                cancelled: StdMutex::new(Vec::new()),
                account: StdMutex::new("account-a".to_owned()),
                fail: false,
                delivered: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    impl FakeRequests {
        fn recording() -> Arc<Self> {
            Arc::new(Self::default())
        }

        fn set_account(&self, account_session: &str) {
            *self.account.lock().unwrap() = account_session.to_owned();
        }
    }

    impl FrontendRequests for FakeRequests {
        fn account_session(&self) -> Result<String, PluginFailure> {
            Ok(self.account.lock().unwrap().clone())
        }

        fn request(
            &self,
            request: &str,
            tool: &str,
            arguments: &Value,
            expected_account_session: &str,
        ) -> Result<(), PluginFailure> {
            if self.fail {
                return Err(PluginFailure::new("disconnected", "窗口已关闭"));
            }
            self.expected_accounts
                .lock()
                .unwrap()
                .push(expected_account_session.to_owned());
            self.requests.lock().unwrap().push((
                request.to_owned(),
                tool.to_owned(),
                arguments.clone(),
            ));
            self.delivered.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn cancel(&self, request: &str) -> Result<(), PluginFailure> {
            self.cancelled.lock().unwrap().push(request.to_owned());
            Ok(())
        }
    }

    fn authorized(account_session: &str) -> AuthorizedSession {
        AuthorizedSession::new(account_session)
    }

    fn descriptor_names() -> Vec<String> {
        descriptors().into_iter().map(|tool| tool.name).collect()
    }

    #[test]
    fn descriptors_register_as_read_only_builtins() {
        let registry = ToolRegistry::new();
        register(&registry).unwrap();
        assert_eq!(
            descriptor_names(),
            [PLAYER_STATE, QUEUE_READ, CATALOG_SEARCH, LIBRARY_READ]
        );
        for name in descriptor_names() {
            let tool = registry.get(&name).unwrap();
            assert_eq!(tool.descriptor().risk, ToolRisk::Read);
            assert_eq!(tool.descriptor().confirm, ToolConfirm::Never);
            assert!(tool.descriptor().required_permissions.is_empty());
        }
    }

    #[tokio::test]
    async fn forwards_the_call_and_resolves_the_frontend_answer() {
        let requests = FakeRequests::recording();
        let session = Arc::new(FrontendSession::new(requests.clone()));
        let call = {
            let session = session.clone();
            tokio::spawn(async move {
                session
                    .call(
                        QUEUE_READ,
                        json!({"cursor": "2"}),
                        authorized("account-a"),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        while requests.delivered.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        let (request, tool, arguments) = requests.requests.lock().unwrap()[0].clone();
        assert_eq!(tool, QUEUE_READ);
        assert_eq!(arguments, json!({"cursor": "2"}));
        assert_eq!(
            requests.expected_accounts.lock().unwrap().as_slice(),
            ["account-a"]
        );
        assert!(session.complete(&request, FrontendReply::Ok(json!({"items": []}))));
        assert_eq!(call.await.unwrap().unwrap(), json!({"items": []}));
    }

    #[tokio::test]
    async fn frontend_errors_keep_their_code() {
        let requests = FakeRequests::recording();
        let session = Arc::new(FrontendSession::new(requests.clone()));
        let call = {
            let session = session.clone();
            tokio::spawn(async move {
                session
                    .call(
                        PLAYER_STATE,
                        Value::Null,
                        authorized("account-a"),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        while requests.delivered.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        let request = requests.requests.lock().unwrap()[0].0.clone();
        session.complete(
            &request,
            FrontendReply::Err {
                code: "permission_denied".to_owned(),
                message: "未授权读取个人音乐库".to_owned(),
            },
        );
        let failure = call.await.unwrap().unwrap_err();
        assert_eq!(failure.code, "permission_denied");
        assert_eq!(failure.message, "未授权读取个人音乐库");
    }

    #[tokio::test]
    async fn account_switch_discards_the_inflight_library_reply() {
        let requests = FakeRequests::recording();
        let session = Arc::new(FrontendSession::new(requests.clone()));
        let call = {
            let session = session.clone();
            tokio::spawn(async move {
                session
                    .call(
                        LIBRARY_READ,
                        json!({"kind": "recent"}),
                        authorized("account-a"),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        while requests.delivered.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        let request = requests.requests.lock().unwrap()[0].0.clone();
        // Switching accounts replaces the database session. The old request
        // may finish, but its personal data must not reach the caller.
        requests.set_account("account-b");
        assert!(session.complete(
            &request,
            FrontendReply::Ok(json!({"items": [{"title": "账号 A 的最近播放"}]})),
        ));
        let failure = call.await.unwrap().unwrap_err();
        assert_eq!(failure.code, "stale_context");
        assert!(!failure.message.contains("账号 A"));
    }

    #[tokio::test]
    async fn same_account_relogin_also_discards_the_inflight_reply() {
        let requests = Arc::new(FakeRequests {
            account: StdMutex::new("account-a:login-1".to_owned()),
            ..Default::default()
        });
        let session = Arc::new(FrontendSession::new(requests.clone()));
        let call = {
            let session = session.clone();
            tokio::spawn(async move {
                session
                    .call(
                        LIBRARY_READ,
                        json!({"kind": "recent"}),
                        authorized("account-a:login-1"),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        while requests.delivered.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        let request = requests.requests.lock().unwrap()[0].0.clone();
        // Logging back into the same account opens a new connection with a
        // new session token, so the earlier login's reply is stale too.
        requests.set_account("account-a:login-2");
        assert!(session.complete(
            &request,
            FrontendReply::Ok(json!({"items": [{"title": "上次登录的最近播放"}]})),
        ));
        let failure = call.await.unwrap().unwrap_err();
        assert_eq!(failure.code, "stale_context");
    }

    #[tokio::test]
    async fn stale_authorization_never_reaches_the_frontend() {
        let requests = FakeRequests::recording();
        requests.set_account("account-b");
        let session = FrontendSession::new(requests.clone());
        let failure = session
            .call(
                LIBRARY_READ,
                Value::Null,
                authorized("account-a"),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(failure.code, "stale_context");
        assert!(requests.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn unknown_tools_never_reach_the_frontend() {
        let requests = FakeRequests::recording();
        let session = FrontendSession::new(requests.clone());
        let failure = session
            .call(
                "bm.player_pause",
                Value::Null,
                authorized("account-a"),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(failure.code, "not_found");
        assert!(requests.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn cancellation_clears_the_pending_entry_and_tells_the_frontend() {
        let requests = FakeRequests::recording();
        let session = Arc::new(FrontendSession::new(requests.clone()));
        let cancellation = CancellationToken::new();
        let call = {
            let session = session.clone();
            let cancellation = cancellation.clone();
            tokio::spawn(async move {
                session
                    .call(
                        LIBRARY_READ,
                        Value::Null,
                        authorized("account-a"),
                        cancellation,
                    )
                    .await
            })
        };
        while requests.delivered.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        let request = requests.requests.lock().unwrap()[0].0.clone();
        cancellation.cancel();
        let failure = call.await.unwrap().unwrap_err();
        assert_eq!(failure.code, "cancelled");
        assert_eq!(
            requests
                .cancelled
                .lock()
                .unwrap()
                .first()
                .map(String::as_str),
            Some(request.as_str())
        );
        assert!(!session.complete(&request, FrontendReply::Ok(Value::Null)));
    }

    #[tokio::test]
    async fn timeouts_clear_the_pending_entry_and_tell_the_frontend() {
        let requests = FakeRequests::recording();
        let session = FrontendSession::with_timeout(requests.clone(), Duration::from_millis(10));
        let failure = session
            .call(
                CATALOG_SEARCH,
                json!({"query": "x"}),
                authorized("account-a"),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(failure.code, "timeout");
        assert_eq!(requests.cancelled.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_closed_window_fails_the_call() {
        let requests = FakeRequests {
            fail: true,
            ..Default::default()
        };
        let session = FrontendSession::new(Arc::new(requests));
        let failure = session
            .call(
                PLAYER_STATE,
                Value::Null,
                authorized("account-a"),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(failure.code, "disconnected");
    }
}
