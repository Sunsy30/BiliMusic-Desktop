//! MCP 本地服务边界（MCP-05）：Bearer 令牌、限流与来源校验。
//!
//! 每个服务一份访问令牌，客户端在 `Authorization: Bearer` 中携带；令牌可
//! 轮换或撤销，缺失或无效时返回 `401` 与 `WWW-Authenticate`。请求按固定
//! 窗口限流（默认 60 次/分），超限返回 `429` 与 `Retry-After`。Host 与
//! Origin 校验由传输层完成：只接受回环 Host，带 Origin 的浏览器请求一律
//! 拒绝。服务只应绑定回环地址，绑定与状态机归 MCP-11。

use axum::{
    extract::{Request, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{AUTHORIZATION, RETRY_AFTER, WWW_AUTHENTICATE},
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

pub(crate) const DEFAULT_RATE_LIMIT: u32 = 60;
pub(crate) const DEFAULT_RATE_WINDOW: Duration = Duration::from_secs(60);

/// 主窗口当前的账号会话来源。`account_session` 随数据库连接（切号、退出或
/// 同账号重新登录都会换成新值），服务令牌与内置工具授权都以它为边界。
pub(crate) trait AccountSessions: Send + Sync + 'static {
    fn current(&self) -> Option<String>;
}

/// 已通过令牌校验的请求所绑定的账号会话。网关把它写入请求扩展，传输层再交给
/// 执行器，避免授权后切号时旧请求读到新账号的数据。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AuthorizedSession(String);

impl AuthorizedSession {
    pub(crate) fn new(account_session: impl Into<String>) -> Self {
        Self(account_session.into())
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

/// 已签发的服务令牌及其绑定的账号会话。`rotate` 换发并立即作废旧令牌，
/// `revoke` 使服务在换发前不可用；账号会话变化后旧令牌不再匹配。
struct IssuedToken {
    value: String,
    account_session: String,
}

struct ServiceToken {
    current: Mutex<Option<IssuedToken>>,
}

impl ServiceToken {
    fn new(account_session: Option<String>) -> Self {
        Self {
            current: Mutex::new(account_session.map(|account_session| IssuedToken {
                value: new_token(),
                account_session,
            })),
        }
    }

    fn rotate(&self, account_session: &str) -> String {
        let token = new_token();
        *lock(&self.current) = Some(IssuedToken {
            value: token.clone(),
            account_session: account_session.to_owned(),
        });
        token
    }

    fn ensure(&self, account_session: &str) {
        let mut current = lock(&self.current);
        if let Some(issued) = current.as_ref()
            && issued.account_session == account_session
        {
            return;
        }
        *current = Some(IssuedToken {
            value: new_token(),
            account_session: account_session.to_owned(),
        });
    }

    fn revoke(&self) {
        *lock(&self.current) = None;
    }

    fn current(&self, account_session: Option<&str>) -> Option<String> {
        let account_session = account_session?;
        lock(&self.current)
            .as_ref()
            .filter(|issued| issued.account_session == account_session)
            .map(|issued| issued.value.clone())
    }

    fn accepts(&self, presented: Option<&str>, account_session: Option<&str>) -> bool {
        let (Some(account_session), Some(presented)) = (account_session, presented) else {
            return false;
        };
        match lock(&self.current).as_ref() {
            Some(expected) => {
                constant_time_eq(expected.value.as_bytes(), presented.as_bytes())
                    && constant_time_eq(
                        expected.account_session.as_bytes(),
                        account_session.as_bytes(),
                    )
            }
            None => false,
        }
    }
}

fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn constant_time_eq(expected: &[u8], actual: &[u8]) -> bool {
    expected.len() == actual.len()
        && expected
            .iter()
            .zip(actual)
            .fold(0u8, |diff, (left, right)| diff | (left ^ right))
            == 0
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 固定窗口限流。
struct RateLimiter {
    limit: u32,
    window: Duration,
    state: Mutex<Window>,
}

struct Window {
    started: Instant,
    count: u32,
}

impl RateLimiter {
    fn new(limit: u32, window: Duration) -> Self {
        Self {
            limit,
            window,
            state: Mutex::new(Window {
                started: Instant::now(),
                count: 0,
            }),
        }
    }

    /// 允许时返回 `Ok(())`，否则返回建议的重试等待时间。
    fn check(&self) -> Result<(), Duration> {
        let mut state = lock(&self.state);
        let now = Instant::now();
        let elapsed = now.duration_since(state.started);
        if elapsed >= self.window {
            *state = Window {
                started: now,
                count: 0,
            };
        }
        if state.count >= self.limit {
            return Err(self.window.saturating_sub(elapsed));
        }
        state.count += 1;
        Ok(())
    }
}

/// 单个 MCP 服务的访问边界。
pub(crate) struct Gateway {
    token: ServiceToken,
    limiter: RateLimiter,
    accounts: Arc<dyn AccountSessions>,
}

impl Gateway {
    pub(crate) fn new(
        limit: u32,
        window: Duration,
        accounts: Arc<dyn AccountSessions>,
    ) -> Arc<Self> {
        let token = ServiceToken::new(accounts.current());
        Arc::new(Self {
            token,
            limiter: RateLimiter::new(limit, window),
            accounts,
        })
    }

    /// 当前有效的服务令牌；撤销或账号会话切换后为 `None`，需要重新换发。
    pub(crate) fn token(&self) -> Option<String> {
        self.token.current(self.accounts.current().as_deref())
    }

    /// 换发绑定当前账号会话的令牌并返回新值，旧令牌立即失效。
    /// 读不到当前账号会话时返回 `None`。
    pub(crate) fn rotate(&self) -> Option<String> {
        let account_session = self.accounts.current()?;
        Some(self.token.rotate(&account_session))
    }

    /// 若现有令牌尚未绑定当前账号会话则换发；读不到当前账号会话时返回
    /// `false`。
    pub(crate) fn ensure_current(&self) -> bool {
        let Some(account_session) = self.accounts.current() else {
            return false;
        };
        self.token.ensure(&account_session);
        true
    }

    /// 撤销令牌，服务在再次换发前拒绝所有请求。
    pub(crate) fn revoke(&self) {
        self.token.revoke();
    }
}

/// 给已挂载的路由加上令牌与限流检查。
pub(crate) fn protect(router: axum::Router, gateway: Arc<Gateway>) -> axum::Router {
    router.layer(axum::middleware::from_fn_with_state(gateway, guard))
}

async fn guard(State(gateway): State<Arc<Gateway>>, mut request: Request, next: Next) -> Response {
    // A service token only authorizes the account session it was issued for.
    // Switching accounts, logging out or logging back into the same account
    // replaces the database connection's session, so the old token stops
    // matching and cannot read the new session's private data.
    let account_session = gateway.accounts.current();
    if !gateway
        .token
        .accepts(bearer(request.headers()), account_session.as_deref())
    {
        return unauthorized();
    }
    let Some(account_session) = account_session else {
        return unauthorized();
    };
    request
        .extensions_mut()
        .insert(AuthorizedSession::new(account_session));
    match gateway.limiter.check() {
        Ok(()) => next.run(request).await,
        Err(retry_after) => too_many_requests(retry_after),
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = headers.get(AUTHORIZATION)?.to_str().ok()?.split_once(' ')?;
    let token = token.trim();
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then_some(token)
}

fn unauthorized() -> Response {
    let mut response = (StatusCode::UNAUTHORIZED, "缺少或无效的访问令牌").into_response();
    response.headers_mut().insert(
        WWW_AUTHENTICATE,
        HeaderValue::from_static("Bearer realm=\"bilimusic\""),
    );
    response
}

fn too_many_requests(retry_after: Duration) -> Response {
    let seconds = retry_after.as_millis().div_ceil(1000).max(1).to_string();
    let mut response = (StatusCode::TOO_MANY_REQUESTS, "请求过于频繁").into_response();
    if let Ok(value) = HeaderValue::from_str(&seconds) {
        response.headers_mut().insert(RETRY_AFTER, value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::{
        registry::ToolRegistry,
        test_support::{Echo, Harness, TestAccounts, descriptor},
        transport::ToolInvoker,
    };
    use rmcp::model::{CallToolResponse, CallToolResult, ContentBlock};
    use serde_json::json;
    use std::{
        future::{Future, ready},
        pin::Pin,
    };

    fn gateway(accounts: Arc<TestAccounts>) -> Arc<Gateway> {
        Gateway::new(DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW, accounts)
    }

    fn listing() -> serde_json::Value {
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
    }

    #[tokio::test]
    async fn tokens_are_required_and_rotatable() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let gateway = gateway(TestAccounts::new("session-a"));
        let harness = Harness::start_behind(tools, Arc::new(Echo), gateway.clone()).await;

        let response = harness.request(listing(), None, None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response
                .headers()
                .get(WWW_AUTHENTICATE)
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer realm=\"bilimusic\""
        );
        assert_eq!(
            harness.status(listing(), Some("wrong"), None).await,
            StatusCode::UNAUTHORIZED
        );

        let old = gateway.token().expect("token");
        let rotated = gateway.rotate().expect("token");
        assert_eq!(
            harness.status(listing(), Some(&old), None).await,
            StatusCode::UNAUTHORIZED
        );
        let listed = harness.call(2, "tools/list", json!({})).await;
        assert_eq!(listed["result"]["tools"][0]["name"], "bm.tool_search");
        assert_eq!(
            harness.status(listing(), Some(&rotated), None).await,
            StatusCode::OK
        );

        gateway.revoke();
        assert_eq!(
            harness.status(listing(), Some(&rotated), None).await,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn browser_origins_are_rejected() {
        let tools = Arc::new(ToolRegistry::new());
        let gateway = gateway(TestAccounts::new("session-a"));
        let harness = Harness::start_behind(tools, Arc::new(Echo), gateway).await;
        let token = harness.token();

        let response = harness
            .request(listing(), token.as_deref(), Some("http://evil.example"))
            .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            harness
                .status(listing(), token.as_deref(), Some("http://evil.example"))
                .await,
            StatusCode::FORBIDDEN
        );
        // 无 Origin 的原生客户端不受影响。
        assert_eq!(
            harness.status(listing(), token.as_deref(), None).await,
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn requests_are_rate_limited_with_retry_after() {
        let tools = Arc::new(ToolRegistry::new());
        // 握手用掉两次请求（initialize 与 initialized 通知）。
        let gateway = Gateway::new(3, DEFAULT_RATE_WINDOW, TestAccounts::new("session-a"));
        let harness = Harness::start_behind(tools, Arc::new(Echo), gateway).await;

        assert_eq!(
            harness
                .status(listing(), harness.token().as_deref(), None)
                .await,
            StatusCode::OK
        );
        let response = harness
            .request(listing(), harness.token().as_deref(), None)
            .await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            response
                .headers()
                .get(RETRY_AFTER)
                .unwrap()
                .to_str()
                .unwrap(),
            "60"
        );
    }

    #[derive(Default)]
    struct SeenSessions(std::sync::Mutex<Vec<String>>);

    impl ToolInvoker for SeenSessions {
        fn invoke<'a>(
            &'a self,
            _tool: crate::infrastructure::bmmcp::registry::RegisteredTool,
            _arguments: Option<serde_json::Map<String, serde_json::Value>>,
            session: Option<AuthorizedSession>,
            _cancellation: tokio_util::sync::CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, rmcp::ErrorData>> + Send + 'a>>
        {
            if let Some(session) = session {
                self.0.lock().unwrap().push(session.as_str().to_owned());
            }
            Box::pin(ready(Ok(CallToolResponse::Complete(
                CallToolResult::success(vec![ContentBlock::text("ok")]),
            ))))
        }
    }

    #[tokio::test]
    async fn tokens_are_scoped_to_the_issuing_account_session() {
        let accounts = TestAccounts::new("account-a:login-1");
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let seen = Arc::new(SeenSessions::default());
        let gateway = Gateway::new(DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW, accounts.clone());
        let harness = Harness::start_behind(tools, seen.clone(), gateway.clone()).await;
        let allowed = harness
            .call(
                2,
                "tools/call",
                json!({"name": "bm.tool_search", "arguments": {}}),
            )
            .await;
        assert_eq!(allowed["result"]["content"][0]["text"], "ok");
        assert_eq!(
            seen.0.lock().unwrap().as_slice(),
            ["account-a:login-1"],
            "gateway must pass the authorized session to the tool invoker"
        );
        let old = harness.token().expect("token bound to account A");

        // Switching accounts replaces the database session; the token issued
        // for A must not authorize a request that would read B's data.
        accounts.switch("account-b:login-1");
        assert!(gateway.token().is_none());
        let rejected = harness.request(listing(), Some(&old), None).await;
        assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            rejected
                .headers()
                .get(WWW_AUTHENTICATE)
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer realm=\"bilimusic\""
        );
        // The rejected request never reached the tool executor.
        assert_eq!(seen.0.lock().unwrap().len(), 1);

        let rotated = gateway.rotate().expect("token bound to account B");
        assert_ne!(rotated, old);
        assert_eq!(
            harness.status(listing(), Some(&old), None).await,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            harness.status(listing(), Some(&rotated), None).await,
            StatusCode::OK
        );

        // Logging back into the same account opens a new database connection
        // and account session, so the previous login's token is stale too.
        accounts.switch("account-a:login-2");
        assert!(gateway.token().is_none());
        assert_eq!(
            harness.status(listing(), Some(&rotated), None).await,
            StatusCode::UNAUTHORIZED
        );
        assert!(gateway.ensure_current());
        let relogin = gateway.token().expect("token bound to new login");
        assert!(gateway.ensure_current());
        assert_eq!(gateway.token().as_deref(), Some(relogin.as_str()));
        assert_ne!(relogin, rotated);
        assert_eq!(
            harness.status(listing(), Some(&rotated), None).await,
            StatusCode::UNAUTHORIZED
        );
        let call = harness
            .call(
                3,
                "tools/call",
                json!({"name": "bm.tool_search", "arguments": {}}),
            )
            .await;
        assert_eq!(call["result"]["content"][0]["text"], "ok");
        assert_eq!(
            seen.0.lock().unwrap().as_slice(),
            ["account-a:login-1", "account-a:login-2"]
        );
    }
}
