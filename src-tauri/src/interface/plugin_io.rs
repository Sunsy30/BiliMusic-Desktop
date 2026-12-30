#[cfg(test)]
use crate::infrastructure::plugins::{application_service_route, parse_declarative_service_routes};
use crate::{
    infrastructure::{
        database::Database,
        plugins::{
            ApplicationRead, ApplicationRouteKind, ApplicationServiceRoute, Grant, RouteError,
        },
        providers::bilibili::BilibiliProvider,
    },
    plugin_runtime::PluginFailure,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, Method, Url, redirect::Policy};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::SeekFrom,
    net::{IpAddr, SocketAddr},
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};
#[cfg(not(target_env = "ohos"))]
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

#[cfg(any(desktop, target_os = "ios"))]
#[path = "plugin_clipboard.rs"]
pub mod clipboard;

pub(super) const FILE_CHUNK: usize = 512 * 1024;
pub(super) const FILE_WRITE_LIMIT: usize = 16 * 1024 * 1024;
pub(super) const FILE_LEASE_PREFIX: &str = "fl_";
const MAX_LEASES_PER_INSTANCE: usize = 128;
const MAX_TOTAL_LEASES: usize = 512;
const FILE_LEASE_TTL: Duration = Duration::from_secs(30 * 60);
const HTTP_BODY: usize = 256 * 1024;
const HTTP_RESPONSE: usize = 768 * 1024;
const SERVICE_PUBLIC_RESPONSE: usize = 2 * 1024 * 1024;
const SERVICE_PUBLIC_URL_LIMIT: usize = 8192;
pub(super) const ARTWORK_BODY_LIMIT: usize = 512 * 1024;

fn problem(code: &str, message: &str) -> PluginFailure {
    PluginFailure::new(code, message)
}
fn invalid() -> PluginFailure {
    problem("invalid_argument", "插件请求参数无效")
}
fn denied() -> PluginFailure {
    problem("permission_denied", "目标超出插件的授权范围")
}
fn io_error() -> PluginFailure {
    problem("internal", "无法访问所选文件")
}
fn upstream() -> PluginFailure {
    problem("upstream_error", "插件服务暂时不可用")
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_open_external(
    window: WebviewWindow,
    url: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let parsed = Url::parse(&url).map_err(|_| invalid())?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(denied());
    }
    open_authorized_url(&window, &parsed).await
}

pub(super) async fn open_authorized_url(
    window: &WebviewWindow,
    url: &Url,
) -> Result<(), PluginFailure> {
    #[cfg(all(desktop, feature = "plugin-testbed"))]
    if crate::testbed::is_active() {
        let _ = (window, url);
        return Err(problem("unavailable", "集成测试配置不打开外部链接"));
    }
    #[cfg(target_env = "ohos")]
    {
        use tauri::Manager;
        tauri_plugin_ohos_player::open_url(window.app_handle(), url.as_str())
            .await
            .map_err(|_| upstream())
    }
    #[cfg(not(target_env = "ohos"))]
    window
        .opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|_| upstream())
}
pub(super) fn main_window(window: &WebviewWindow) -> Result<(), PluginFailure> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(denied())
    }
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            (1..=223).contains(&a)
                && !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !ip.is_broadcast()
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 192 && b == 0 && c == 0)
                && !(a == 198 && matches!(b, 18 | 19))
        }
        IpAddr::V6(ip) => {
            let x = ip.segments();
            x[0] & 0xe000 == 0x2000
                && !(x[0] == 0x2001 && matches!(x[1], 0 | 0xdb8))
                && x[0] != 0x2002
        }
    }
}

fn covers(url: &Url, method: &Method, scope: &Value) -> bool {
    let path = url.path();
    let lower = path.to_ascii_lowercase();
    if url.scheme() != "https"
        || url.username() != ""
        || url.password().is_some()
        || url.fragment().is_some()
        || ["%25", "%2f", "%5c", "%2e"]
            .iter()
            .any(|segment| lower.contains(segment))
    {
        return false;
    }
    scope["allow"].as_array().into_iter().flatten().any(|row| {
        let Some(origin) = row["origin"]
            .as_str()
            .and_then(|value| Url::parse(value).ok())
        else {
            return false;
        };
        let Some(prefix) = row["pathPrefix"].as_str() else {
            return false;
        };
        let matches_path = if prefix.ends_with('/') {
            path.starts_with(prefix)
        } else {
            path == prefix
                || path
                    .strip_prefix(prefix)
                    .is_some_and(|tail| tail.starts_with('/'))
        };
        origin.origin() == url.origin()
            && matches_path
            && row["methods"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|verb| verb.as_str() == Some(method.as_str()))
    })
}

pub(super) fn transport_failure(error: reqwest::Error) -> PluginFailure {
    if error.is_timeout() {
        problem("timeout", "插件网络请求超时")
    } else if error.is_connect() {
        upstream().with_cause("connect_failed")
    } else {
        upstream().with_cause("transport_error")
    }
}

pub(super) async fn protected_client(url: &Url) -> Result<Client, PluginFailure> {
    let host = url.domain().ok_or_else(denied)?;
    let port = url.port_or_known_default().ok_or_else(invalid)?;
    let addresses: Vec<SocketAddr> = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| problem("timeout", "域名解析超时"))?
    .map_err(|_| upstream().with_cause("dns_failure"))?
    .collect();
    if addresses.is_empty() {
        return Err(upstream().with_cause("dns_failure"));
    }
    if addresses
        .iter()
        .any(|address| !public_address(address.ip()))
    {
        return Err(denied());
    }
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(18))
        .connect_timeout(Duration::from_secs(5))
        .resolve_to_addrs(host, &addresses)
        .build()
        .map_err(|_| upstream())
}

fn numbered_cdn(host: &str, prefix: char, suffix: &str) -> bool {
    host.strip_prefix(prefix)
        .and_then(|host| host.strip_suffix(suffix))
        .is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        })
}

fn image_path(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    [".jpg", ".jpeg", ".png", ".webp"]
        .iter()
        .any(|suffix| path.ends_with(suffix))
}

fn artwork_cdn_target(input: &str, allow_original: bool) -> Option<(Url, bool)> {
    if input.len() > 2048 {
        return None;
    }
    let url = Url::parse(input).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let host = url.domain()?;
    let path = url.path();
    let lower = path.to_ascii_lowercase();
    if ["%25", "%2f", "%5c", "%2e"]
        .iter()
        .any(|part| lower.contains(part))
    {
        return None;
    }
    let bilibili = numbered_cdn(host, 'i', ".hdslb.com")
        && url.query().is_none()
        && path.strip_prefix("/bfs/").is_some_and(|part| {
            let resource = part
                .strip_suffix("@160w.jpg")
                .or_else(|| part.strip_suffix("@320w.jpg"));
            resource
                .or(allow_original.then_some(part))
                .is_some_and(|image| !image.contains('@') && image_path(image))
        });
    let netease = numbered_cdn(host, 'p', ".music.126.net")
        && (matches!(url.query(), Some("param=160y160" | "param=320y320"))
            || (allow_original && url.query().is_none()))
        && image_path(path);
    let qq = host == "y.gtimg.cn"
        && url.query().is_none()
        && path
            .strip_prefix("/music/photo_new/T002R150x150M000")
            .or_else(|| path.strip_prefix("/music/photo_new/T002R300x300M000"))
            .and_then(|part| part.strip_suffix(".jpg"))
            .is_some_and(|key| {
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            });
    (bilibili || netease || qq).then_some((url, bilibili))
}

pub(super) struct ArtworkRequest {
    pub url: Url,
    pub public_image: bool,
    bilibili: bool,
}

pub(super) fn artwork_request(source: &str, scope: Option<&Value>) -> Option<ArtworkRequest> {
    // The unscoped API only accepts thumbnail variants. Scoped public originals can be
    // shared once the caller's grant has been checked.
    let public = artwork_cdn_target(source, scope.is_some());
    let bilibili = public.as_ref().is_some_and(|(_, bilibili)| *bilibili);
    let public_image = public.is_some();
    let url = if let Some(scope) = scope {
        let url = Url::parse(source).ok()?;
        if source.len() > 2048 || !covers(&url, &Method::GET, scope) {
            return None;
        }
        url
    } else {
        public?.0
    };
    Some(ArtworkRequest {
        url,
        public_image,
        bilibili,
    })
}

fn cacheable_artwork(headers: &reqwest::header::HeaderMap) -> bool {
    use reqwest::header::{AGE, CACHE_CONTROL, EXPIRES, SET_COOKIE};
    if [SET_COOKIE, EXPIRES, AGE]
        .iter()
        .any(|name| headers.contains_key(name))
    {
        return false;
    }
    headers.get_all(CACHE_CONTROL).iter().all(|value| {
        value.to_str().is_ok_and(|text| {
            text.split(',')
                .all(|token| match token.trim().to_ascii_lowercase().as_str() {
                    "public" | "immutable" => true,
                    other => other
                        .strip_prefix("max-age=")
                        .and_then(|s| s.parse::<u64>().ok())
                        .is_some_and(|age| age >= 600),
                })
        })
    })
}
pub(super) async fn fetch_artwork(target: ArtworkRequest) -> Option<(Vec<u8>, bool)> {
    let ArtworkRequest { url, bilibili, .. } = target;
    let client = protected_client(&url).await.ok()?;
    let mut request = client.get(url).timeout(Duration::from_secs(5));
    if bilibili {
        request = request.header(reqwest::header::REFERER, "https://www.bilibili.com/");
    }
    let mut response = request.send().await.ok()?;
    let cacheable = cacheable_artwork(response.headers());
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > ARTWORK_BODY_LIMIT as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > ARTWORK_BODY_LIMIT {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some((bytes, cacheable))
}

pub(super) fn grant_http_scope(grants: &[Grant]) -> Result<&Value, PluginFailure> {
    grants
        .iter()
        .find(|grant| grant.name == "http.request")
        .and_then(|grant| grant.scope.as_ref())
        .ok_or_else(denied)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_http(
    window: WebviewWindow,
    request: String,
    input: Value,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let host = window.state::<super::plugin_platform::PluginHost>();
    let owner = host.pending_owner(&request, "http.request")?;
    if !owner.is_current(window.app_handle()).await? {
        return Err(denied());
    }
    let scope = grant_http_scope(owner.grants())?.clone();
    let response = scoped_request(&input, &scope).await?;
    host.pending_owner(&request, "http.request")?;
    if !owner.is_current(window.app_handle()).await? {
        return Err(problem("stale_context", "插件运行上下文已变更"));
    }
    Ok(response)
}

fn queue_page(input: &Value, scope: &Value) -> Result<(), PluginFailure> {
    if input["method"] != "GET"
        || input["responseType"] != "json"
        || !input["body"].is_null()
        || !(input["headers"].is_null() || input["headers"] == json!({}))
    {
        return Err(denied());
    }
    let url = Url::parse(input["url"].as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
    if !covers(&url, &Method::GET, scope) {
        return Err(denied());
    }
    Ok(())
}
pub(super) async fn queue_http(input: &Value, scope: &Value) -> Result<Value, PluginFailure> {
    queue_page(input, scope)?;
    scoped_request(input, scope).await
}
pub(super) async fn scoped_request(input: &Value, scope: &Value) -> Result<Value, PluginFailure> {
    let url = Url::parse(input["url"].as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
    let method = Method::from_bytes(input["method"].as_str().ok_or_else(invalid)?.as_bytes())
        .map_err(|_| invalid())?;
    if !matches!(
        method,
        Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    ) || !covers(&url, &method, scope)
    {
        return Err(denied());
    }
    let client = protected_client(&url).await?;
    let mut request = client.request(method, url);
    if let Some(headers) = input["headers"].as_object() {
        for (name, value) in headers {
            match name.to_ascii_lowercase().as_str() {
                "accept" | "content-type" | "if-none-match" | "if-modified-since" => {
                    request = request.header(name.as_str(), value.as_str().ok_or_else(invalid)?);
                }
                _ => return Err(denied()),
            }
        }
    }
    if !input["body"].is_null() {
        let raw = &input["body"];
        if let Some(text) = raw.as_str() {
            if text.len() > HTTP_BODY {
                return Err(problem("limit_exceeded", "请求内容过大"));
            }
            request = request.body(text.to_owned());
        } else {
            let bytes = serde_json::to_vec(raw).map_err(|_| invalid())?;
            if bytes.len() > HTTP_BODY {
                return Err(problem("limit_exceeded", "请求内容过大"));
            }
            request = request.json(raw);
        }
    }
    let mut response = request.send().await.map_err(transport_failure)?;
    let status = response.status().as_u16();
    let invalid_body = || {
        if status >= 400 {
            upstream().with_cause(format!("http:{status}"))
        } else {
            upstream().with_cause("invalid_response")
        }
    };
    if (300..400).contains(&status) && status != 304 {
        return Err(problem("upstream_error", "服务要求跳转，插件请求已停止")
            .with_cause(format!("http:{status}")));
    }
    if status == 429 {
        return Err(problem("rate_limited", "服务请求过于频繁").with_cause("http:429"));
    }
    let headers = ["content-type", "etag", "last-modified", "retry-after"]
        .into_iter()
        .filter_map(|key| {
            response
                .headers()
                .get(key)
                .and_then(|value| value.to_str().ok())
                .map(|value| (key.into(), Value::String(value.into())))
        })
        .collect::<serde_json::Map<String, Value>>();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_failure)? {
        if body.len() + chunk.len() > HTTP_RESPONSE {
            return Err(problem("limit_exceeded", "服务响应过大"));
        }
        body.extend_from_slice(&chunk);
    }
    let data = if body.is_empty() {
        Value::Null
    } else {
        match input["responseType"].as_str() {
            Some("json") => serde_json::from_slice(&body).map_err(|_| invalid_body())?,
            Some("text") => Value::String(String::from_utf8(body).map_err(|_| invalid_body())?),
            Some("bytes") => json!({"$bytes": STANDARD.encode(body)}),
            _ => return Err(invalid()),
        }
    };
    Ok(json!({"status": status, "headers": headers, "data": data}))
}

fn mapped(error: super::error::CommandError) -> PluginFailure {
    let mut failure = match error.code {
        "bili_auth_required" | "netease_auth_required" => {
            problem("auth_required", "请重新连接账号")
        }
        "bili_rate_limited" | "netease_rate_limited" => {
            problem("rate_limited", "服务暂时限制了请求")
        }
        "bili_verification_required" | "netease_verification_required" | "netease_risk_blocked" => {
            problem("verification_required", "请到对应服务完成验证")
        }
        "account_changed" | "recommendation_source_changed" => {
            problem("stale_context", "账号会话已变化")
        }
        "netease_protocol_error" => upstream().with_cause("invalid_response"),
        "source_expired" => problem("not_found", "服务资源已失效"),
        "netease_login_timeout" => problem("timeout", "登录服务超时"),
        "netease_login_cancelled" => problem("user_cancelled", "已取消登录"),
        _ => upstream(),
    };
    if let Some(status) = error.http_status {
        failure = failure.with_cause(format!("http:{status}"));
    }
    failure.retry_at_ms = error.retry_at;
    failure
}

fn build_public_declarative_url(
    origin: &str,
    path: &str,
    query: &std::collections::BTreeMap<String, String>,
) -> Result<Url, PluginFailure> {
    let mut url = Url::parse(origin).map_err(|_| denied())?;
    if url.scheme() != "https"
        || url.domain().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || url.query().is_some()
    {
        return Err(denied());
    }
    let lower = path.to_ascii_lowercase();
    if !path.starts_with('/')
        || path.contains("..")
        || path.contains('\\')
        || path.contains('?')
        || path.contains('#')
        || ["%25", "%2f", "%5c", "%2e"]
            .iter()
            .any(|segment| lower.contains(segment))
    {
        return Err(denied());
    }
    url.set_path(path);
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(
            query
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        );
    }
    if url.as_str().len() > SERVICE_PUBLIC_URL_LIMIT {
        return Err(problem("limit_exceeded", "请求地址过长"));
    }
    Ok(url)
}

async fn execute_public_declarative_request(
    client: &Client,
    url: Url,
) -> Result<Value, PluginFailure> {
    let mut response = client
        .get(url)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(transport_failure)?;
    let status = response.status().as_u16();
    if (300..400).contains(&status) {
        return Err(problem("upstream_error", "服务要求跳转，插件请求已停止")
            .with_cause(format!("http:{status}")));
    }
    if status == 429 {
        return Err(problem("rate_limited", "服务请求过于频繁").with_cause("http:429"));
    }
    if status >= 400 {
        return Err(upstream().with_cause(format!("http:{status}")));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_failure)? {
        if body.len() + chunk.len() > SERVICE_PUBLIC_RESPONSE {
            return Err(problem("limit_exceeded", "服务响应过大"));
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| upstream().with_cause("invalid_response"))
}

async fn execute_public_declarative_route(
    operation: &ApplicationServiceRoute,
    read: ApplicationRead,
) -> Result<Value, PluginFailure> {
    if operation.kind != ApplicationRouteKind::Public
        || matches!(operation.provider.as_str(), "bilibili" | "netease")
    {
        return Err(denied());
    }
    let origin = operation.origin.as_deref().ok_or_else(denied)?;
    let (path, query) = read.bind_account(None).ok_or_else(denied)?;
    let url = build_public_declarative_url(origin, &path, &query)?;
    let client = protected_client(&url).await?;
    execute_public_declarative_request(&client, url).await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[allow(clippy::too_many_arguments)]
pub async fn extension_service(
    window: WebviewWindow,
    request: String,
    route: String,
    params: Option<serde_json::Map<String, Value>>,
    page: Option<u32>,
    session: Option<String>,
    source_id: Option<String>,
    credential: Option<String>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let provider = window.state::<BilibiliProvider>();
    let recommendation = window.state::<super::recommendation::RecommendationState>();
    let database = window.state::<Database>();
    let host = window.state::<super::plugin_platform::PluginHost>();
    let registry = window.state::<crate::infrastructure::plugins::PluginRegistry>();
    let owner = host.pending_owner(&request, "accounts.request")?;
    let operation = registry
        .resolve_application_service_route(&owner.id, &route)
        .await
        .ok_or_else(denied)?;
    let account =
        (operation.kind == ApplicationRouteKind::Account).then_some(operation.provider.as_str());
    if !owner.allows_service_read(&route, account) || !owner.is_current(window.app_handle()).await?
    {
        return Err(denied());
    }
    let read = operation
        .prepare(page, &params.unwrap_or_default())
        .map_err(|error| match error {
            RouteError::Denied => denied(),
            RouteError::Invalid => invalid(),
        })?;
    let check_account = || {
        let expected = session.as_deref().ok_or_else(denied)?;
        let connection = database.0.lock().map_err(|_| upstream())?;
        super::account::check_account_session(&connection, expected)
            .map_err(|_| problem("stale_context", "账号会话已变化"))
    };
    // Preserve the provider's failure before reducing it to the public SDK error.
    let debug = super::plugin_device::capture(window.app_handle(), &owner.id);
    let report = |error: super::error::CommandError| {
        if let Some(sink) = &debug {
            sink(
                json!({"kind":"network", "method":"accounts.request", "route":route,
                "stage":error.stage, "code":error.code, "status":error.http_status,
                "upstreamCode":error.upstream_code, "retryAt":error.retry_at, "message":error.message}),
            );
        }
        mapped(error)
    };
    let raw = match (operation.provider.as_str(), operation.kind) {
        ("bilibili", kind @ (ApplicationRouteKind::Public | ApplicationRouteKind::Account)) => {
            let authenticated = kind == ApplicationRouteKind::Account;
            if authenticated {
                check_account()?;
            }
            let (path, query) = read.bind_account(None).ok_or_else(denied)?;
            let value = provider
                .application_read(&path, query, authenticated, operation.signed_query)
                .await
                .map_err(super::error::CommandError::bilibili)
                .map_err(report)?;
            if authenticated {
                check_account()?;
            }
            value
        }
        ("netease", ApplicationRouteKind::Account) => super::recommendation::netease_account_read(
            &recommendation,
            source_id.as_deref().ok_or_else(denied)?,
            credential.as_deref().ok_or_else(denied)?,
            read,
        )
        .await
        .map_err(report)?,
        (provider, ApplicationRouteKind::Public)
            if !matches!(provider, "bilibili" | "netease") && operation.origin.is_some() =>
        {
            execute_public_declarative_route(&operation, read).await?
        }
        _ => return Err(denied()),
    };
    host.pending_owner(&request, "accounts.request")?;
    Ok(
        json!({"status": 200, "data": operation.filter_response(&raw).ok_or_else(|| upstream().with_cause("response_schema"))?}),
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FileLeaseMode {
    Read,
    Write,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct PickedFileLease {
    pub lease: String,
    pub name: String,
}

struct FileLease {
    instance: String,
    account: String,
    mode: FileLeaseMode,
    path: PathBuf,
    #[allow(dead_code)]
    name: String,
    expires_at: Instant,
    write_chunks: Vec<String>,
    write_size: usize,
    committing: bool,
}

/// Rust-owned bounded file leases minted exclusively when the native file dialog
/// resolves. Renderer-supplied raw paths are never trusted for plugin I/O.
#[derive(Default)]
pub struct FileLeases {
    entries: Mutex<HashMap<String, FileLease>>,
}

impl FileLeases {
    pub(super) fn is_rust_lease(handle: &str) -> bool {
        handle.starts_with(FILE_LEASE_PREFIX)
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, HashMap<String, FileLease>>, PluginFailure> {
        self.entries
            .lock()
            .map_err(|_| problem("internal", "文件租约状态不可用"))
    }

    fn prune(entries: &mut HashMap<String, FileLease>, now: Instant) {
        entries.retain(|_, lease| lease.expires_at > now);
    }

    pub(super) fn issue(
        &self,
        instance: &str,
        account: &str,
        mode: FileLeaseMode,
        raw_path: &Path,
        allowed_extensions: &[String],
    ) -> Result<PickedFileLease, PluginFailure> {
        let canonical = match mode {
            FileLeaseMode::Read => canonicalize_read_target(raw_path)?,
            FileLeaseMode::Write => canonicalize_write_target(raw_path)?,
        };
        let name = raw_path
            .file_name()
            .and_then(|value| value.to_str())
            .filter(|value| !value.is_empty())
            .or_else(|| canonical.file_name().and_then(|value| value.to_str()))
            .ok_or_else(invalid)?
            .to_owned();
        if !matches_extension(&name, allowed_extensions) {
            return Err(denied());
        }
        let now = Instant::now();
        let mut entries = self.lock()?;
        Self::prune(&mut entries, now);
        let owned = entries
            .values()
            .filter(|entry| entry.instance == instance)
            .count();
        if owned >= MAX_LEASES_PER_INSTANCE || entries.len() >= MAX_TOTAL_LEASES {
            return Err(problem("limit_exceeded", "插件持有的文件租约过多"));
        }
        let lease = format!("{FILE_LEASE_PREFIX}{}", uuid::Uuid::new_v4().simple());
        entries.insert(
            lease.clone(),
            FileLease {
                instance: instance.to_owned(),
                account: account.to_owned(),
                mode,
                path: canonical,
                name: name.clone(),
                expires_at: now + FILE_LEASE_TTL,
                write_chunks: Vec::new(),
                write_size: 0,
                committing: false,
            },
        );
        Ok(PickedFileLease { lease, name })
    }

    pub(super) fn revoke_instance(&self, instance: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.retain(|_, entry| entry.instance != instance);
        }
    }

    pub(super) fn release(
        &self,
        lease: &str,
        instance: &str,
        account: &str,
    ) -> Result<(), PluginFailure> {
        let mut entries = self.lock()?;
        Self::prune(&mut entries, Instant::now());
        let matches = entries
            .get(lease)
            .is_some_and(|entry| entry.instance == instance && entry.account == account);
        if !matches {
            return Err(problem("stale_context", "这个文件引用已失效"));
        }
        entries.remove(lease);
        Ok(())
    }

    pub(super) fn resolve_read(
        &self,
        lease: &str,
        instance: &str,
        account: &str,
    ) -> Result<PathBuf, PluginFailure> {
        let mut entries = self.lock()?;
        let now = Instant::now();
        Self::prune(&mut entries, now);
        let entry = entries.get(lease).ok_or_else(denied)?;
        if entry.mode != FileLeaseMode::Read
            || entry.instance != instance
            || entry.account != account
        {
            return Err(denied());
        }
        Ok(entry.path.clone())
    }

    fn begin_write_commit(
        &self,
        lease: &str,
        instance: &str,
        account: &str,
    ) -> Result<PathBuf, PluginFailure> {
        let mut entries = self.lock()?;
        let now = Instant::now();
        Self::prune(&mut entries, now);
        let entry = entries.get_mut(lease).ok_or_else(denied)?;
        if entry.mode != FileLeaseMode::Write
            || entry.instance != instance
            || entry.account != account
        {
            return Err(denied());
        }
        if entry.committing {
            return Err(problem("busy", "正在导出这个文件"));
        }
        entry.committing = true;
        Ok(entry.path.clone())
    }

    fn finish_write_commit(&self, lease: &str, succeeded: bool) {
        if let Ok(mut entries) = self.entries.lock() {
            if succeeded {
                entries.remove(lease);
            } else if let Some(entry) = entries.get_mut(lease) {
                entry.committing = false;
            }
        }
    }

    pub(super) async fn read_chunk(
        &self,
        lease: &str,
        instance: &str,
        account: &str,
        offset: u64,
        length: usize,
    ) -> Result<Value, PluginFailure> {
        if length > FILE_CHUNK {
            return Err(problem("limit_exceeded", "读取块过大"));
        }
        let path = self.resolve_read(lease, instance, account)?;
        read_canonical_file(&path, offset, length).await
    }

    pub(super) async fn write_all_chunks(
        &self,
        lease: &str,
        instance: &str,
        account: &str,
        chunks: Vec<String>,
    ) -> Result<(), PluginFailure> {
        let path = self.begin_write_commit(lease, instance, account)?;
        let result = write_canonical_file(&path, chunks).await;
        self.finish_write_commit(lease, result.is_ok());
        result
    }

    pub(super) async fn write_direct(
        &self,
        lease: &str,
        instance: &str,
        account: &str,
        encoded_chunk: String,
        offset: Option<u64>,
        commit: bool,
    ) -> Result<Value, PluginFailure> {
        if encoded_chunk.len() > FILE_CHUNK * 2 {
            return Err(problem("limit_exceeded", "写入块过大"));
        }
        let decoded_len = STANDARD
            .decode(&encoded_chunk)
            .map_err(|_| invalid())?
            .len();
        if decoded_len > FILE_CHUNK {
            return Err(problem("limit_exceeded", "导出内容超出大小限额"));
        }
        let commit_plan = {
            let mut entries = self.lock()?;
            Self::prune(&mut entries, Instant::now());
            let entry = entries.get_mut(lease).ok_or_else(denied)?;
            if entry.mode != FileLeaseMode::Write
                || entry.instance != instance
                || entry.account != account
            {
                return Err(denied());
            }
            if entry.committing {
                return Err(problem("busy", "正在导出这个文件"));
            }
            if let Some(expected_offset) = offset
                && expected_offset != entry.write_size as u64
            {
                return Err(problem("conflict", "请按顺序提交文件块"));
            }
            let next_size = entry
                .write_size
                .checked_add(decoded_len)
                .ok_or_else(|| problem("limit_exceeded", "导出内容超出大小限额"))?;
            if next_size > FILE_WRITE_LIMIT {
                return Err(problem("limit_exceeded", "导出内容超出大小限额"));
            }
            if commit {
                entry.committing = true;
                let mut chunks = entry.write_chunks.clone();
                chunks.push(encoded_chunk);
                Some((entry.path.clone(), chunks, next_size))
            } else {
                entry.write_chunks.push(encoded_chunk);
                entry.write_size = next_size;
                None
            }
        };
        if let Some((path, chunks, next_size)) = commit_plan {
            let result = write_canonical_file(&path, chunks).await;
            self.finish_write_commit(lease, result.is_ok());
            result?;
            return Ok(json!({"size": next_size, "committed": true}));
        }
        let size = {
            let entries = self.lock()?;
            entries.get(lease).map_or(0, |entry| entry.write_size)
        };
        Ok(json!({"size": size, "committed": false}))
    }
}

fn canonicalize_read_target(path: &Path) -> Result<PathBuf, PluginFailure> {
    if path.as_os_str().is_empty() {
        return Err(invalid());
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| io_error())?;
    let metadata = std::fs::metadata(&canonical).map_err(|_| io_error())?;
    if !metadata.is_file() {
        return Err(denied());
    }
    Ok(canonical)
}

fn canonicalize_write_target(path: &Path) -> Result<PathBuf, PluginFailure> {
    if path.as_os_str().is_empty() {
        return Err(invalid());
    }
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|name| {
            !name.is_empty()
                && *name != "."
                && *name != ".."
                && !name.contains('/')
                && !name.contains('\\')
                && !name.contains('\0')
        })
        .ok_or_else(invalid)?;
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(denied());
    }
    let parent = path.parent().ok_or_else(invalid)?;
    let canonical_parent = std::fs::canonicalize(parent).map_err(|_| io_error())?;
    if !std::fs::metadata(&canonical_parent)
        .map_err(|_| io_error())?
        .is_dir()
    {
        return Err(denied());
    }
    let target = canonical_parent.join(file_name);
    if let Ok(meta) = std::fs::metadata(&target)
        && meta.is_dir()
    {
        return Err(denied());
    }
    Ok(target)
}

fn mime_extensions(mime: &str) -> Option<&'static [&'static str]> {
    Some(match mime {
        "text/plain" => &["txt"],
        "text/tab-separated-values" => &["tsv"],
        "text/csv" => &["csv"],
        "text/markdown" => &["md", "markdown"],
        "application/json" => &["json"],
        "application/pdf" => &["pdf"],
        "application/zip" => &["zip"],
        "audio/aac" => &["aac"],
        "audio/flac" => &["flac"],
        "audio/mp4" => &["m4a"],
        "audio/mpeg" => &["mp3"],
        "audio/ogg" => &["ogg", "oga", "opus"],
        "audio/wav" => &["wav"],
        "audio/webm" => &["weba"],
        "audio/x-aiff" => &["aiff", "aif"],
        "image/avif" => &["avif"],
        "image/gif" => &["gif"],
        "image/jpeg" => &["jpg", "jpeg"],
        "image/png" => &["png"],
        "image/webp" => &["webp"],
        "video/mp4" => &["mp4", "m4v"],
        "video/webm" => &["webm"],
        _ => return None,
    })
}

const ALL_MIME_ENTRIES: &[(&str, &[&str])] = &[
    ("text/plain", &["txt"]),
    ("text/tab-separated-values", &["tsv"]),
    ("text/csv", &["csv"]),
    ("text/markdown", &["md", "markdown"]),
    ("application/json", &["json"]),
    ("application/pdf", &["pdf"]),
    ("application/zip", &["zip"]),
    ("audio/aac", &["aac"]),
    ("audio/flac", &["flac"]),
    ("audio/mp4", &["m4a"]),
    ("audio/mpeg", &["mp3"]),
    ("audio/ogg", &["ogg", "oga", "opus"]),
    ("audio/wav", &["wav"]),
    ("audio/webm", &["weba"]),
    ("audio/x-aiff", &["aiff", "aif"]),
    ("image/avif", &["avif"]),
    ("image/gif", &["gif"]),
    ("image/jpeg", &["jpg", "jpeg"]),
    ("image/png", &["png"]),
    ("image/webp", &["webp"]),
    ("video/mp4", &["mp4", "m4v"]),
    ("video/webm", &["webm"]),
];

fn expand_file_type(spec: &str) -> Vec<String> {
    let normalized = spec.trim().to_ascii_lowercase();
    let trimmed = normalized.strip_prefix('.').unwrap_or(&normalized);
    if !trimmed.is_empty()
        && trimmed.len() <= 12
        && trimmed.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return vec![trimmed.to_owned()];
    }
    if let Some(category) = normalized.strip_suffix("/*")
        && matches!(category, "audio" | "image" | "video" | "text")
    {
        let prefix = format!("{category}/");
        return ALL_MIME_ENTRIES
            .iter()
            .filter(|(mime, _)| mime.starts_with(&prefix))
            .flat_map(|(_, exts)| exts.iter().map(|ext| (*ext).to_owned()))
            .collect();
    }
    mime_extensions(&normalized)
        .map(|exts| exts.iter().map(|ext| (*ext).to_owned()).collect())
        .unwrap_or_default()
}

fn expand_types(types: &[String]) -> Result<Vec<String>, PluginFailure> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in types {
        if entry.is_empty() || entry.len() > 128 {
            return Err(invalid());
        }
        let expanded = expand_file_type(entry);
        if expanded.is_empty() {
            return Err(problem(
                "invalid_argument",
                "此文件类型未知，请使用文件后缀",
            ));
        }
        for ext in expanded {
            if seen.insert(ext.clone()) {
                out.push(ext);
            }
        }
    }
    Ok(out)
}

fn matches_extension(name: &str, extensions: &[String]) -> bool {
    if extensions.is_empty() {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    extensions
        .iter()
        .any(|ext| lower.ends_with(&format!(".{ext}")))
}

fn authorized_file_extensions(
    grants: &[Grant],
    mode: FileLeaseMode,
    requested: &[String],
) -> Result<Vec<String>, PluginFailure> {
    let perm_name = match mode {
        FileLeaseMode::Read => "files.read",
        FileLeaseMode::Write => "files.write",
    };
    let grant = grants
        .iter()
        .find(|grant| grant.name == perm_name)
        .ok_or_else(denied)?;
    let allowed = match grant
        .scope
        .as_ref()
        .and_then(|scope| scope.get("types"))
        .and_then(Value::as_array)
    {
        Some(rows) => {
            let specs: Vec<String> = rows
                .iter()
                .map(|row| row.as_str().ok_or_else(invalid).map(str::to_owned))
                .collect::<Result<_, _>>()?;
            Some(expand_types(&specs)?)
        }
        None => None,
    };
    let requested_exts = if requested.is_empty() {
        allowed.clone().unwrap_or_default()
    } else {
        expand_types(requested)?
    };
    if let Some(allowed) = &allowed
        && (allowed.is_empty() || requested_exts.iter().any(|ext| !allowed.contains(ext)))
    {
        return Err(problem("permission_denied", "文件类别超出授权范围"));
    }
    Ok(requested_exts)
}

async fn read_canonical_file(
    path: &Path,
    offset: u64,
    length: usize,
) -> Result<Value, PluginFailure> {
    let metadata = tokio::fs::metadata(path).await.map_err(|_| io_error())?;
    if !metadata.is_file() {
        return Err(denied());
    }
    let mut file = tokio::fs::File::open(path).await.map_err(|_| io_error())?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|_| io_error())?;
    let mut bytes = Vec::with_capacity(length.min(FILE_CHUNK));
    file.take(length as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| io_error())?;
    Ok(json!({"$bytes": STANDARD.encode(bytes)}))
}

async fn write_canonical_file(path: &Path, chunks: Vec<String>) -> Result<(), PluginFailure> {
    let directory = path.parent().ok_or_else(invalid)?;
    let candidate = directory.join(format!(".bilimusic-export-{}", uuid::Uuid::new_v4()));
    let result = async {
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
            .await
            .map_err(|_| io_error())?;
        let mut total = 0;
        for chunk in chunks {
            if chunk.len() > FILE_CHUNK * 2 {
                return Err(problem("limit_exceeded", "写入块过大"));
            }
            let bytes = STANDARD.decode(chunk).map_err(|_| invalid())?;
            total += bytes.len();
            if total > FILE_WRITE_LIMIT {
                return Err(problem("limit_exceeded", "导出文件过大"));
            }
            file.write_all(&bytes).await.map_err(|_| io_error())?;
        }
        file.sync_all().await.map_err(|_| io_error())?;
        drop(file);
        tokio::fs::rename(&candidate, path)
            .await
            .map_err(|_| io_error())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(candidate).await;
    }
    result
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[allow(clippy::too_many_arguments)]
pub async fn extension_pick_files(
    window: WebviewWindow,
    request: String,
    mode: String,
    multiple: bool,
    types: Vec<String>,
    suggested_name: Option<String>,
) -> Result<Vec<PickedFileLease>, PluginFailure> {
    main_window(&window)?;
    #[cfg(all(desktop, feature = "plugin-testbed"))]
    if crate::testbed::is_active() {
        let _ = (request, mode, multiple, types, suggested_name);
        return Err(problem("unavailable", "集成测试配置不打开文件选择"));
    }
    let lease_mode = match mode.as_str() {
        "read" => FileLeaseMode::Read,
        "write" => FileLeaseMode::Write,
        _ => return Err(invalid()),
    };
    let host = window.state::<super::plugin_platform::PluginHost>();
    let leases = window.state::<FileLeases>();
    let owner = host.prompted_owner(&request, &["files.pick"])?;
    if !owner.is_current(window.app_handle()).await? {
        return Err(problem("stale_context", "插件运行上下文已变更"));
    }
    let extensions = authorized_file_extensions(owner.grants(), lease_mode, &types)?;
    let title = format!(
        "为 {} {}",
        owner.id,
        if lease_mode == FileLeaseMode::Read {
            "选择文件"
        } else {
            "导出文件"
        }
    );
    let sanitized_name = suggested_name
        .as_deref()
        .and_then(|value| Path::new(value).file_name().and_then(|name| name.to_str()))
        .map(str::to_owned);
    #[cfg(desktop)]
    let selected_paths: Vec<PathBuf> = {
        use tauri_plugin_dialog::DialogExt;
        let picker = window.clone();
        let exts = extensions.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut dialog = picker.dialog().file().set_title(&title);
            if !exts.is_empty() {
                let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
                dialog = dialog.add_filter("插件支持的文件", &refs);
            }
            if lease_mode == FileLeaseMode::Read {
                if multiple {
                    dialog
                        .blocking_pick_files()
                        .unwrap_or_default()
                        .into_iter()
                        .filter_map(|fp| fp.into_path().ok())
                        .collect()
                } else {
                    dialog
                        .blocking_pick_file()
                        .and_then(|fp| fp.into_path().ok())
                        .into_iter()
                        .collect()
                }
            } else {
                if let Some(name) = sanitized_name {
                    dialog = dialog.set_file_name(&name);
                }
                dialog
                    .blocking_save_file()
                    .and_then(|fp| fp.into_path().ok())
                    .into_iter()
                    .collect()
            }
        })
        .await
        .map_err(|_| io_error())?
    };
    #[cfg(not(desktop))]
    let selected_paths: Vec<PathBuf> = {
        let _ = (title, sanitized_name, multiple);
        return Err(problem("unsupported", "当前平台不支持原生文件选择对话框"));
    };
    if selected_paths.is_empty() {
        return Err(problem("user_cancelled", "已取消文件操作"));
    }
    if host.prompted_owner(&request, &["files.pick"]).is_err()
        || !owner.is_current(window.app_handle()).await?
    {
        return Err(problem("cancelled", "插件操作已取消"));
    }
    let mut issued = Vec::with_capacity(selected_paths.len().min(100));
    for path in selected_paths.into_iter().take(100) {
        match leases.issue(
            &owner.instance,
            owner.account(),
            lease_mode,
            &path,
            &extensions,
        ) {
            Ok(picked) => issued.push(picked),
            Err(error) => {
                for minted in &issued {
                    let _ = leases.release(&minted.lease, &owner.instance, owner.account());
                }
                return Err(error);
            }
        }
    }
    Ok(issued)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_read_file(
    window: WebviewWindow,
    request: String,
    lease: String,
    offset: u64,
    length: usize,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let host = window.state::<super::plugin_platform::PluginHost>();
    let leases = window.state::<FileLeases>();
    let owner = host.pending_owner_any(&request, &["files.read", "audio.probe", "audio.sample"])?;
    if !owner
        .grants()
        .iter()
        .any(|grant| grant.name == "files.read")
        || !owner.is_current(window.app_handle()).await?
    {
        return Err(denied());
    }
    leases
        .read_chunk(&lease, &owner.instance, owner.account(), offset, length)
        .await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_write_file(
    window: WebviewWindow,
    request: String,
    lease: String,
    chunks: Vec<String>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let host = window.state::<super::plugin_platform::PluginHost>();
    let leases = window.state::<FileLeases>();
    let owner = host.claim_pending_owner(&request, "files.write")?;
    if !owner
        .grants()
        .iter()
        .any(|grant| grant.name == "files.write")
        || !owner.is_current(window.app_handle()).await?
    {
        return Err(denied());
    }
    leases
        .write_all_chunks(&lease, &owner.instance, owner.account(), chunks)
        .await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_release_file(
    window: WebviewWindow,
    request: String,
    lease: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let host = window.state::<super::plugin_platform::PluginHost>();
    let leases = window.state::<FileLeases>();
    let owner = host.pending_owner(&request, "files.release")?;
    leases.release(&lease, &owner.instance, owner.account())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_pages_require_current_json_read_scope() {
        let scope = json!({"allow":[{"origin":"https://example.com","pathPrefix":"/data/","methods":["GET","POST"]}]});
        let page =
            json!({"url":"https://example.com/data/41.json","method":"GET","responseType":"json"});
        assert!(queue_page(&page, &scope).is_ok());
        assert!(queue_page(&page, &Value::Null).is_err());
        for (key, val) in [
            ("url", json!("https://example.com/other/41")),
            ("method", json!("POST")),
            ("responseType", json!("bytes")),
            ("body", json!("x")),
            ("headers", json!({"accept":"text/plain"})),
        ] {
            let mut bad = page.clone();
            bad[key] = val;
            assert!(queue_page(&bad, &scope).is_err());
        }
    }
    #[test]
    fn network_policy_checks_origin_path_method_and_nonpublic_dns() {
        let scope = json!({"allow": [{"origin": "https://example.com", "pathPrefix": "/api", "methods": ["GET"]}]});
        let check = |url: &str| covers(&Url::parse(url).unwrap(), &Method::GET, &scope);
        assert!(check("https://example.com/api/music"));
        assert!(!check("https://example.com/api2"));
        assert!(!check("https://example.com.evil.invalid/api"));
        assert!(!check("https://example.com/api%2fprivate"));
        assert!(!check("https://user@example.com/api"));
        for address in [
            "127.0.0.1",
            "10.0.0.1",
            "192.168.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fe80::1",
            "fc00::1",
        ] {
            assert!(!public_address(address.parse().unwrap()));
        }
        assert!(public_address(std::net::Ipv4Addr::new(8, 8, 8, 8).into()));
    }

    #[test]
    fn artwork_cache_respects_response_directives() {
        use reqwest::header::{CACHE_CONTROL, HeaderMap};
        for (directive, allowed) in [
            ("no-store", false),
            ("private, max-age=900", false),
            ("max-age=20", false),
            ("public, max-age=600", true),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(CACHE_CONTROL, directive.parse().unwrap());
            assert_eq!(cacheable_artwork(&headers), allowed);
        }
    }

    #[test]
    fn artwork_targets_require_known_images_and_fixed_thumbnail_variants() {
        for (url, bilibili) in [
            ("https://i0.hdslb.com/bfs/archive/a.png@160w.jpg", true),
            ("https://p2.music.126.net/ab==/123.jpg?param=160y160", false),
            (
                "https://y.gtimg.cn/music/photo_new/T002R150x150M000id.jpg",
                false,
            ),
        ] {
            assert_eq!(artwork_cdn_target(url, false).unwrap().1, bilibili);
        }

        for url in [
            "http://i0.hdslb.com/bfs/archive/a.jpg@160w.jpg",
            "https://i0.hdslb.com.example.com/bfs/archive/a.jpg@160w.jpg",
            "https://i0.hdslb.com:8443/bfs/archive/a.jpg@160w.jpg",
            "https://user@i0.hdslb.com/bfs/archive/a.jpg@160w.jpg",
            "https://i0.hdslb.com/bfs/archive%2Fa.jpg@160w.jpg",
            "https://i0.hdslb.com/bfs/archive/a.jpg",
            "https://i0.hdslb.com/bfs/archive/a.jpg@4096w.jpg",
            "https://i0.hdslb.com/bfs/archive/a.jpg@160w.jpg#fragment",
            "https://p2.music.126.net/ab==/123.jpg?param=160y160&extra=1",
            "https://y.gtimg.cn/music/photo_new/T002R150x150M000id/extra.jpg",
            "https://127.0.0.1/bfs/archive/a.jpg@160w.jpg",
        ] {
            assert!(artwork_cdn_target(url, false).is_none(), "{url}");
        }
    }

    #[test]
    fn scoped_public_originals_still_require_a_matching_grant() {
        let public = "https://i0.hdslb.com/bfs/archive/a.jpg";
        let scope = json!({"allow": [{"origin": "https://i0.hdslb.com", "pathPrefix": "/bfs/archive/", "methods": ["GET"]}]});
        assert!(artwork_request(public, None).is_none());
        assert!(artwork_request(public, Some(&json!({}))).is_none());
        assert!(artwork_request(public, Some(&scope)).unwrap().public_image);
        assert!(
            !artwork_request(&format!("{public}?token=private"), Some(&scope))
                .unwrap()
                .public_image
        );
    }

    #[test]
    fn authenticated_projection_excludes_session_fields() {
        let raw = json!({"data": {"dailySongs": [{"id": 12, "name": "Test", "ar": [{"name": "Author", "secret": "token"}], "secret": "token"}]}, "cookie": "token"});
        let projected = application_service_route("netease.daily-songs")
            .unwrap()
            .filter_response(&raw)
            .unwrap();
        assert_eq!(
            projected["data"]["dailySongs"][0]["ar"][0]["name"],
            "Author"
        );
        assert!(!projected.to_string().contains("token"));
    }

    #[tokio::test]
    async fn file_leases_reject_raw_paths_and_cross_owner_access_and_allow_symlinked_files() {
        let root = std::env::temp_dir().join(format!(
            "bilimusic-file-lease-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let real_file = root.join("song.flac");
        std::fs::write(&real_file, b"FLAC-DATA-1234").unwrap();

        #[cfg(unix)]
        let symlink_file = {
            let link = root.join("alias.flac");
            std::os::unix::fs::symlink(&real_file, &link).unwrap();
            link
        };
        #[cfg(not(unix))]
        let symlink_file = real_file.clone();

        let leases = FileLeases::default();
        // Raw path passed directly (without Rust lease) is always rejected.
        let raw_err = leases
            .read_chunk(real_file.to_str().unwrap(), "inst-1", "acc-a", 0, 16)
            .await
            .unwrap_err();
        assert_eq!(raw_err.code, "permission_denied");

        // Extension outside allowed list is rejected at lease mint time.
        let ext_err = leases
            .issue(
                "inst-1",
                "acc-a",
                FileLeaseMode::Read,
                &symlink_file,
                &["mp3".to_owned()],
            )
            .unwrap_err();
        assert_eq!(ext_err.code, "permission_denied");

        // Valid Rust-issued lease on a symlinked regular file succeeds.
        let picked = leases
            .issue(
                "inst-1",
                "acc-a",
                FileLeaseMode::Read,
                &symlink_file,
                &["flac".to_owned()],
            )
            .unwrap();
        assert!(FileLeases::is_rust_lease(&picked.lease));
        let chunk = leases
            .read_chunk(&picked.lease, "inst-1", "acc-a", 5, 4)
            .await
            .unwrap();
        assert_eq!(
            STANDARD.decode(chunk["$bytes"].as_str().unwrap()).unwrap(),
            b"DATA"
        );

        // Cross-instance and cross-account reuse of the same lease is rejected.
        assert_eq!(
            leases
                .read_chunk(&picked.lease, "inst-2", "acc-a", 0, 4)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .read_chunk(&picked.lease, "inst-1", "acc-b", 0, 4)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );

        // Directories are never accepted as read targets.
        assert_eq!(
            leases
                .issue("inst-1", "acc-a", FileLeaseMode::Read, &root, &[])
                .unwrap_err()
                .code,
            "permission_denied"
        );

        // Revoking the instance invalidates all of its leases.
        leases.revoke_instance("inst-1");
        assert_eq!(
            leases
                .read_chunk(&picked.lease, "inst-1", "acc-a", 0, 4)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn write_leases_are_single_use_and_block_path_traversal() {
        let root = std::env::temp_dir().join(format!(
            "bilimusic-write-lease-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let leases = FileLeases::default();

        // Path traversal is rejected.
        let traversal = root.join("..").join("escape.json");
        assert_eq!(
            leases
                .issue(
                    "inst-1",
                    "acc-a",
                    FileLeaseMode::Write,
                    &traversal,
                    &["json".to_owned()],
                )
                .unwrap_err()
                .code,
            "permission_denied"
        );

        let target = root.join("export.json");
        let picked = leases
            .issue(
                "inst-1",
                "acc-a",
                FileLeaseMode::Write,
                &target,
                &["json".to_owned()],
            )
            .unwrap();

        // Out-of-order offset is rejected with conflict.
        assert_eq!(
            leases
                .write_direct(
                    &picked.lease,
                    "inst-1",
                    "acc-a",
                    STANDARD.encode(b"abc"),
                    Some(5),
                    false,
                )
                .await
                .unwrap_err()
                .code,
            "conflict"
        );

        // Chunked sequential write + single-use commit succeeds.
        let part1 = leases
            .write_direct(
                &picked.lease,
                "inst-1",
                "acc-a",
                STANDARD.encode(b"{\"ok\":"),
                Some(0),
                false,
            )
            .await
            .unwrap();
        assert_eq!(part1, json!({"size": 6, "committed": false}));
        let part2 = leases
            .write_direct(
                &picked.lease,
                "inst-1",
                "acc-a",
                STANDARD.encode(b"true}"),
                Some(6),
                true,
            )
            .await
            .unwrap();
        assert_eq!(part2, json!({"size": 11, "committed": true}));
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "{\"ok\":true}");

        // Lease is single-use: replaying it after commit is rejected.
        assert_eq!(
            leases
                .write_direct(
                    &picked.lease,
                    "inst-1",
                    "acc-a",
                    STANDARD.encode(b"replay"),
                    Some(0),
                    true,
                )
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn http_grant_scope_comes_exclusively_from_owner_grants() {
        let grants = vec![Grant {
            name: "http.request".into(),
            scope: Some(json!({
                "allow": [{"origin": "https://api.example.com", "pathPrefix": "/v1/", "methods": ["GET"]}]
            })),
        }];
        let scope = grant_http_scope(&grants).unwrap();
        assert!(covers(
            &Url::parse("https://api.example.com/v1/tracks").unwrap(),
            &Method::GET,
            scope
        ));
        assert!(!covers(
            &Url::parse("https://evil.example.com/v1/tracks").unwrap(),
            &Method::GET,
            scope
        ));
        assert_eq!(grant_http_scope(&[]).unwrap_err().code, "permission_denied");
    }

    #[tokio::test]
    async fn declarative_public_route_executes_unauthenticated_with_leaf_projection() {
        let routes = parse_declarative_service_routes(&json!([
            {
                "id": "openmusic.catalog-search",
                "provider": "openmusic",
                "label": "OpenMusic Public Catalog",
                "kind": "public",
                "origin": "https://api.openmusic.example",
                "path": "/v2/catalog/{genre}/tracks",
                "parameters": { "limit": "10" },
                "pageParameters": ["page"],
                "pathParameters": {
                    "genre": { "type": "enum", "values": ["jazz", "ambient"] }
                },
                "fields": ["items.id", "items.title", "items.artist.name"]
            }
        ]))
        .expect("valid declarative public route should parse");
        let operation = routes
            .get("openmusic.catalog-search")
            .expect("route should exist");
        let mut params = serde_json::Map::new();
        params.insert("genre".into(), json!("jazz"));
        let read = operation
            .prepare(Some(2), &params)
            .expect("valid parameters should prepare");
        let (path, query) = read
            .bind_account(None)
            .expect("public route binds without account");
        assert_eq!(path, "/v2/catalog/jazz/tracks");

        // URL builder enforces HTTPS, domain-only origin, and traversal guards.
        let prod_url =
            build_public_declarative_url(operation.origin.as_deref().unwrap(), &path, &query)
                .expect("valid https url should build");
        assert_eq!(prod_url.scheme(), "https");
        assert_eq!(prod_url.host_str(), Some("api.openmusic.example"));
        assert_eq!(prod_url.path(), "/v2/catalog/jazz/tracks");
        assert!(
            build_public_declarative_url("http://api.openmusic.example", &path, &query).is_err()
        );
        assert!(build_public_declarative_url("https://127.0.0.1", &path, &query).is_err());
        let empty_query = std::collections::BTreeMap::new();
        assert!(
            build_public_declarative_url(
                "https://api.openmusic.example",
                "/v2/../secret",
                &empty_query
            )
            .is_err()
        );
        assert!(
            build_public_declarative_url(
                "https://api.openmusic.example",
                "/v2/%2e%2e/secret",
                &empty_query
            )
            .is_err()
        );

        // Spin up a mock loopback HTTP server to exercise the unauthenticated GET + projection path.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("loopback listener should bind");
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept request");
            let mut buf = vec![0u8; 4096];
            let n = socket.read(&mut buf).await.expect("read request");
            let request_text = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = serde_json::to_string(&json!({
                "items": [
                    {
                        "id": "trk_1",
                        "title": "Blue in Green",
                        "artist": { "name": "Miles", "privateEmail": "secret@example.com" },
                        "internalToken": "must-not-leak"
                    }
                ],
                "debugSecret": "strip-me"
            }))
            .unwrap();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            request_text
        });

        let mut test_url = Url::parse(&format!("http://{addr}")).unwrap();
        test_url.set_path(&path);
        test_url
            .query_pairs_mut()
            .extend_pairs(query.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let raw = execute_public_declarative_request(&client, test_url)
            .await
            .expect("public route request should succeed");
        let captured_request = server.await.unwrap();
        let captured_lower = captured_request.to_ascii_lowercase();
        assert!(
            captured_request.starts_with("GET /v2/catalog/jazz/tracks?"),
            "unexpected request line: {captured_request}"
        );
        assert!(captured_request.contains("limit=10"));
        assert!(captured_request.contains("page=2"));
        assert!(!captured_lower.contains("cookie:"));
        assert!(!captured_lower.contains("authorization:"));
        assert!(!captured_lower.contains("csrf"));

        let projected = operation
            .filter_response(&raw)
            .expect("response should project");
        assert_eq!(
            projected,
            json!({
                "items": [
                    {
                        "id": "trk_1",
                        "title": "Blue in Green",
                        "artist": { "name": "Miles" }
                    }
                ]
            })
        );

        // Verify redirect and rate-limit responses fail closed.
        let status_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let status_addr = status_listener.local_addr().unwrap();
        let status_server = tokio::spawn(async move {
            for reply in [
                "HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            ] {
                let (mut socket, _) = status_listener.accept().await.unwrap();
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let status_url = Url::parse(&format!("http://{status_addr}/v2/test")).unwrap();
        assert_eq!(
            execute_public_declarative_request(&client, status_url.clone())
                .await
                .unwrap_err()
                .code,
            "upstream_error"
        );
        assert_eq!(
            execute_public_declarative_request(&client, status_url)
                .await
                .unwrap_err()
                .code,
            "rate_limited"
        );
        status_server.await.unwrap();
    }
}
