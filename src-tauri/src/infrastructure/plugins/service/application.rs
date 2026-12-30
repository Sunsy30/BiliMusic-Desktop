//! Built-in and plugin-declared service routes own their destination, method,
//! projection and account binding. Plugin arguments may fill only explicitly
//! named parameters and whole path segments.
use super::{filter_response, https_url, placeholder, token, unique};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::OnceLock,
};

const MAX_DECLARATIVE_ROUTES: usize = 40;
const MAX_ROUTE_ID_LEN: usize = 96;
const MAX_ROUTE_PATH_LEN: usize = 200;
const MAX_ROUTE_FIELDS: usize = 128;
const MAX_STATIC_PARAMS: usize = 24;
const MAX_PAGE_PARAMS: usize = 4;
const MAX_TYPED_PARAMS: usize = 16;
const MAX_MUSIC_FIELD_SELECTORS: usize = 8;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ApplicationRouteKind {
    Public,
    Account,
    Local,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MusicRecordFields {
    pub lists: Vec<String>,
    #[serde(default)]
    pub id: Option<Vec<String>>,
    pub title: Vec<String>,
    pub artists: Vec<String>,
    pub album: Vec<String>,
    pub cover: Vec<String>,
    pub duration_ms: Vec<String>,
    #[serde(default)]
    pub historical: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationServiceRoute {
    #[serde(default)]
    pub label: Option<String>,
    pub provider: String,
    pub kind: ApplicationRouteKind,
    #[serde(default)]
    pub origin: Option<String>,
    path: Option<String>,
    #[serde(default)]
    pub signed_query: bool,
    #[serde(default)]
    parameters: BTreeMap<String, String>,
    #[serde(default)]
    page_parameters: Vec<String>,
    #[serde(default)]
    param_parameters: BTreeMap<String, Rule>,
    #[serde(default)]
    path_parameters: BTreeMap<String, Rule>,
    #[serde(default)]
    account_parameters: BTreeMap<String, AccountField>,
    #[serde(default)]
    fields: Vec<String>,
    #[serde(default)]
    pub music_records: Option<MusicRecordFields>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum AccountField {
    ProviderUid,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Rule {
    Uint { min: u64, max: u64 },
    Enum { values: Vec<String> },
    Text { max: usize },
    NeteaseSongIds,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeclarativeServiceRoute {
    id: String,
    label: String,
    provider: String,
    kind: ApplicationRouteKind,
    origin: String,
    path: String,
    #[serde(default)]
    parameters: BTreeMap<String, String>,
    #[serde(default)]
    page_parameters: Vec<String>,
    #[serde(default)]
    param_parameters: BTreeMap<String, Rule>,
    #[serde(default)]
    path_parameters: BTreeMap<String, Rule>,
    fields: Vec<String>,
    #[serde(default)]
    music_records: Option<MusicRecordFields>,
}

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

fn valid_provider_id(value: &str) -> bool {
    (1..=32).contains(&value.len())
        && token(value, 32, u8::is_ascii_lowercase, b"-")
        && value.bytes().all(|byte| !byte.is_ascii_uppercase())
}

fn is_reserved_host_provider(provider: &str) -> bool {
    matches!(provider, "bilibili" | "netease")
}

fn valid_route_operation(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && token(value, 64, u8::is_ascii_lowercase, b"-")
        && value.bytes().all(|byte| !byte.is_ascii_uppercase())
}

fn valid_param_name(value: &str) -> bool {
    token(value, 64, u8::is_ascii_alphabetic, b"_")
        && !matches!(value, "constructor" | "prototype" | "__proto__")
}

fn valid_placeholder_name(value: &str) -> bool {
    token(value, 64, u8::is_ascii_lowercase, b"_")
        && value.bytes().all(|byte| !byte.is_ascii_uppercase())
        && !matches!(value, "constructor" | "prototype" | "__proto__")
}

fn valid_field_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 128 {
        return false;
    }
    let segments: Vec<&str> = path.split('.').collect();
    (1..=8).contains(&segments.len())
        && segments.iter().all(|segment| {
            token(segment, 64, u8::is_ascii_alphabetic, b"_")
                && !matches!(*segment, "constructor" | "prototype" | "__proto__")
        })
}

fn valid_field_list(fields: &[String], max: usize) -> bool {
    (1..=max).contains(&fields.len())
        && unique(fields.iter().map(String::as_str))
        && fields.iter().all(|field| valid_field_path(field))
}

impl Rule {
    fn valid_for_declarative(&self) -> bool {
        match self {
            Self::Uint { min, max } => *min <= *max && *max <= MAX_SAFE_INTEGER,
            Self::Enum { values } => {
                (1..=32).contains(&values.len())
                    && unique(values.iter().map(String::as_str))
                    && values.iter().all(|value| {
                        !value.is_empty()
                            && value.chars().count() <= 64
                            && !value.chars().any(char::is_control)
                    })
            }
            Self::Text { max } => (1..=256).contains(max),
            Self::NeteaseSongIds => false,
        }
    }

    fn encode(&self, value: &Value) -> Option<String> {
        match self {
            Self::Uint { min, max } => {
                let n = match value {
                    Value::String(s) if s.len() <= 16 && s.bytes().all(|b| b.is_ascii_digit()) => {
                        s.parse().ok()?
                    }
                    _ => value.as_u64()?,
                };
                (n >= *min && n <= *max && n <= MAX_SAFE_INTEGER).then(|| n.to_string())
            }
            Self::Enum { values } => {
                let raw = match value {
                    Value::String(s) => s.clone(),
                    _ => value.as_u64()?.to_string(),
                };
                values.contains(&raw).then_some(raw)
            }
            Self::Text { max } => {
                let text = value.as_str()?;
                (!text.trim().is_empty()
                    && text.chars().count() <= *max
                    && !text.chars().any(char::is_control))
                .then(|| text.to_owned())
            }
            Self::NeteaseSongIds => {
                let rows = value.as_array()?;
                if !(1..=200).contains(&rows.len())
                    || !rows.iter().all(|row| {
                        row.as_object().is_some_and(|object| object.len() == 1)
                            && row["id"]
                                .as_u64()
                                .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
                    })
                {
                    return None;
                }
                serde_json::to_string(rows).ok()
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteError {
    Denied,
    Invalid,
}

#[derive(Debug)]
pub struct ApplicationRead {
    path: String,
    parameters: BTreeMap<String, String>,
    account_parameters: BTreeMap<String, AccountField>,
}

impl ApplicationRead {
    /// Only the provider adapter that checked the current credential can supply this identity.
    pub fn bind_account(mut self, uid: Option<&str>) -> Option<(String, BTreeMap<String, String>)> {
        for (key, field) in self.account_parameters {
            let value = match field {
                AccountField::ProviderUid => uid.filter(|value| !value.is_empty())?,
            };
            self.parameters.insert(key, value.to_owned());
        }
        Some((self.path, self.parameters))
    }
}

fn application_routes() -> &'static HashMap<String, ApplicationServiceRoute> {
    static ROUTES: OnceLock<HashMap<String, ApplicationServiceRoute>> = OnceLock::new();
    ROUTES.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../src/services/applicationServiceRoutes.json"
        ))
        .expect("valid application service routes")
    })
}

pub fn application_service_route(id: &str) -> Option<&'static ApplicationServiceRoute> {
    application_routes().get(id)
}

impl MusicRecordFields {
    fn valid(&self) -> bool {
        valid_field_list(&self.lists, MAX_MUSIC_FIELD_SELECTORS)
            && self
                .id
                .as_ref()
                .is_none_or(|ids| valid_field_list(ids, MAX_MUSIC_FIELD_SELECTORS))
            && valid_field_list(&self.title, MAX_MUSIC_FIELD_SELECTORS)
            && valid_field_list(&self.artists, MAX_MUSIC_FIELD_SELECTORS)
            && valid_field_list(&self.album, MAX_MUSIC_FIELD_SELECTORS)
            && valid_field_list(&self.cover, MAX_MUSIC_FIELD_SELECTORS)
            && valid_field_list(&self.duration_ms, MAX_MUSIC_FIELD_SELECTORS)
    }
}

impl DeclarativeServiceRoute {
    fn into_validated_route(self) -> Result<(String, ApplicationServiceRoute), &'static str> {
        if !valid_provider_id(&self.provider) || is_reserved_host_provider(&self.provider) {
            return Err("invalid_provider");
        }
        if self.id.len() > MAX_ROUTE_ID_LEN || application_service_route(&self.id).is_some() {
            return Err("invalid_route_id");
        }
        let Some((prefix, operation)) = self.id.split_once('.') else {
            return Err("invalid_route_id");
        };
        if prefix != self.provider || !valid_route_operation(operation) {
            return Err("invalid_route_id");
        }
        if self.label.trim().is_empty()
            || self.label.chars().count() > 120
            || self.label.chars().any(char::is_control)
        {
            return Err("invalid_label");
        }
        // Plugin-declared service routes are strictly unauthenticated public routes
        // (zero host cookies, CSRF tokens, or account-bound credentials).
        if self.kind != ApplicationRouteKind::Public {
            return Err("unsupported_route_kind");
        }
        let Some(url) = https_url(&self.origin) else {
            return Err("invalid_origin");
        };
        if self.origin != url.origin().ascii_serialization() {
            return Err("disallowed_origin");
        }
        if !self.path.starts_with('/')
            || self.path.len() < 2
            || self.path.len() > MAX_ROUTE_PATH_LEN
            || self.path.contains("://")
            || self.path.chars().any(|ch| {
                ch.is_control() || ch.is_whitespace() || matches!(ch, '?' | '#' | '\\' | '%')
            })
        {
            return Err("invalid_path");
        }
        let mut placeholders = HashSet::new();
        for segment in self.path[1..].split('/') {
            if let Some(name) = placeholder(segment) {
                if !valid_placeholder_name(name)
                    || !placeholders.insert(name)
                    || !self.path_parameters.contains_key(name)
                {
                    return Err("invalid_path_placeholder");
                }
            } else if segment.is_empty()
                || matches!(segment, "." | "..")
                || !segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
            {
                return Err("invalid_path_segment");
            }
        }
        if placeholders.len() != self.path_parameters.len() {
            return Err("dangling_path_parameter");
        }
        if self.parameters.len() > MAX_STATIC_PARAMS
            || !self.parameters.iter().all(|(key, value)| {
                valid_param_name(key)
                    && value.chars().count() <= 128
                    && !value.chars().any(char::is_control)
                    && !self.path_parameters.contains_key(key)
            })
        {
            return Err("invalid_parameters");
        }
        if self.page_parameters.len() > MAX_PAGE_PARAMS
            || !unique(self.page_parameters.iter().map(String::as_str))
            || !self.page_parameters.iter().all(|key| {
                valid_param_name(key)
                    && !self.param_parameters.contains_key(key)
                    && !self.path_parameters.contains_key(key)
            })
        {
            return Err("invalid_page_parameters");
        }
        if self.param_parameters.len() > MAX_TYPED_PARAMS
            || !self.param_parameters.iter().all(|(key, rule)| {
                valid_param_name(key)
                    && !self.path_parameters.contains_key(key)
                    && rule.valid_for_declarative()
            })
        {
            return Err("invalid_param_parameters");
        }
        if self.path_parameters.len() > MAX_TYPED_PARAMS
            || !self
                .path_parameters
                .iter()
                .all(|(key, rule)| valid_placeholder_name(key) && rule.valid_for_declarative())
        {
            return Err("invalid_path_parameters");
        }
        if !valid_field_list(&self.fields, MAX_ROUTE_FIELDS) {
            return Err("invalid_fields");
        }
        if self
            .music_records
            .as_ref()
            .is_some_and(|records| !records.valid())
        {
            return Err("invalid_music_records");
        }
        let id = self.id;
        Ok((
            id,
            ApplicationServiceRoute {
                label: Some(self.label),
                provider: self.provider,
                kind: ApplicationRouteKind::Public,
                origin: Some(self.origin),
                path: Some(self.path),
                signed_query: false,
                parameters: self.parameters,
                page_parameters: self.page_parameters,
                param_parameters: self.param_parameters,
                path_parameters: self.path_parameters,
                account_parameters: BTreeMap::new(),
                fields: self.fields,
                music_records: self.music_records,
            },
        ))
    }
}

/// Parses and validates a plugin manifest's `contributes.serviceRoutes` array
/// against the closed declarative public-route schema (HTTPS-only public origin,
/// host-checked path templates, strict parameter & leaf-projection validation;
/// built-in route IDs and host-authenticated providers are strictly forbidden).
pub fn parse_declarative_service_routes(
    value: &Value,
) -> Result<BTreeMap<String, ApplicationServiceRoute>, &'static str> {
    let items = value.as_array().ok_or("expected_array")?;
    if items.is_empty() || items.len() > MAX_DECLARATIVE_ROUTES {
        return Err("invalid_route_count");
    }
    let mut routes = BTreeMap::new();
    for item in items {
        let declared: DeclarativeServiceRoute =
            serde_json::from_value(item.clone()).map_err(|_| "invalid_route_schema")?;
        let (id, route) = declared.into_validated_route()?;
        if routes.contains_key(&id) {
            return Err("duplicate_route_id");
        }
        routes.insert(id, route);
    }
    Ok(routes)
}

/// Resolves an application service route with strict security precedence:
/// 1. Immutable built-in host routes (`applicationServiceRoutes.json`) FIRST;
/// 2. Calling plugin's own validated public `contributes.serviceRoutes` ONLY;
/// 3. `None` (never falls across to unrelated plugins).
pub fn resolve_application_service_route(
    id: &str,
    caller_routes: Option<&BTreeMap<String, ApplicationServiceRoute>>,
) -> Option<ApplicationServiceRoute> {
    if let Some(builtin) = application_service_route(id) {
        return Some(builtin.clone());
    }
    caller_routes.and_then(|routes| routes.get(id)).cloned()
}

/// Resolves an application service route from a caller plugin manifest with
/// built-in host routes always taking precedence and zero cross-plugin leakage.
#[cfg(test)]
pub fn resolve_service_route_from_manifests(
    caller_manifest: Option<&Value>,
    route_id: &str,
) -> Option<ApplicationServiceRoute> {
    if let Some(builtin) = application_service_route(route_id) {
        return Some(builtin.clone());
    }
    caller_manifest
        .and_then(|manifest| manifest.get("contributes"))
        .and_then(|contributes| contributes.get("serviceRoutes"))
        .and_then(|raw| parse_declarative_service_routes(raw).ok())
        .and_then(|routes| routes.get(route_id).cloned())
}

impl ApplicationServiceRoute {
    pub fn filter_response(&self, input: &Value) -> Option<Value> {
        filter_response(input, &self.fields)
    }

    pub fn prepare(
        &self,
        page: Option<u32>,
        params: &Map<String, Value>,
    ) -> Result<ApplicationRead, RouteError> {
        use RouteError::{Denied, Invalid};
        if self.kind == ApplicationRouteKind::Local
            || (page.is_some() && self.page_parameters.is_empty())
            || params.keys().any(|key| {
                self.account_parameters.contains_key(key)
                    || (!self.param_parameters.contains_key(key)
                        && !self.path_parameters.contains_key(key))
            })
        {
            return Err(Denied);
        }
        let template = self
            .path
            .as_deref()
            .and_then(|path| path.strip_prefix('/'))
            .ok_or(Denied)?;
        let mut path = String::new();
        for segment in template.split('/') {
            path.push('/');
            if let Some(key) = placeholder(segment) {
                let rule = self.path_parameters.get(key).ok_or(Denied)?;
                let input = rule
                    .encode(params.get(key).ok_or(Invalid)?)
                    .ok_or(Invalid)?;
                // URL encoding happens once per segment, never on the provider's origin.
                if input.is_empty()
                    || matches!(input.as_str(), "." | "..")
                    || input.contains(['/', '\\', '%', '?', '#'])
                {
                    return Err(Invalid);
                }
                path.extend(
                    url::form_urlencoded::byte_serialize(input.as_bytes())
                        .map(|part| if part == "+" { "%20" } else { part }),
                );
            } else {
                if segment.is_empty()
                    || matches!(segment, "." | "..")
                    || !segment
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                {
                    return Err(Denied);
                }
                path.push_str(segment);
            }
        }
        let mut parameters = self.parameters.clone();
        for key in &self.page_parameters {
            parameters.insert(key.clone(), page.unwrap_or(1).clamp(1, 1000).to_string());
        }
        for (key, rule) in &self.param_parameters {
            if let Some(input) = params.get(key) {
                parameters.insert(key.clone(), rule.encode(input).ok_or(Invalid)?);
            } else if !parameters.contains_key(key) {
                return Err(Invalid);
            }
        }
        Ok(ApplicationRead {
            path,
            parameters,
            account_parameters: self.account_parameters.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn route() -> ApplicationServiceRoute {
        serde_json::from_value(json!({
            "provider":"example", "kind":"account", "path":"/api/albums/{slug}",
            "pathParameters":{"slug":{"type":"text","max":20}},
            "accountParameters":{"uid":"providerUid"},
            "parameters":{"limit":"20", "static":"yes"},
            "paramParameters":{
                "limit":{"type":"uint","min":1,"max":200},
                "order":{"type":"enum","values":["hot","time"]},
                "q":{"type":"text","max":5}
            }
        }))
        .unwrap()
    }

    #[test]
    fn account_values_are_bound_after_plugin_validation() {
        let route = route();
        let mut params = json!({"slug":"A + B","order":"hot","q":"歌🙂"});
        let read = || route.prepare(None, params.as_object().unwrap()).unwrap();
        assert!(read().bind_account(None).is_none());
        let (path, data) = read().bind_account(Some("123")).unwrap();
        assert_eq!(path, "/api/albums/A%20%2B%20B");
        assert_eq!(
            json!(data),
            json!({"uid":"123","static":"yes","limit":"20","order":"hot","q":"歌🙂"})
        );
        params["limit"] = json!(200);
        let second = route
            .prepare(None, params.as_object().unwrap())
            .unwrap()
            .bind_account(Some("456"))
            .unwrap();
        assert_eq!(second.1["limit"], "200");
        assert_eq!(second.1["uid"], "456");
        for name in [
            "uid",
            "static",
            "cookies",
            "url",
            "headers",
            "csrf_token",
            "page",
        ] {
            params[name] = json!("123");
            assert_eq!(
                route
                    .prepare(None, params.as_object().unwrap())
                    .unwrap_err(),
                RouteError::Denied
            );
            params.as_object_mut().unwrap().remove(name);
        }
    }

    #[test]
    fn remote_arguments_are_validated_before_providers_receive_them() {
        let route = route();
        let base = json!({"slug":"id","order":"time","q":"ok"});
        for key in ["slug", "order", "q"] {
            let mut params = base.clone();
            params.as_object_mut().unwrap().remove(key);
            assert_eq!(
                route
                    .prepare(None, params.as_object().unwrap())
                    .unwrap_err(),
                RouteError::Invalid
            );
        }
        for (key, invalid) in [
            (
                "limit",
                json!([0, 201, -1, 0.5, 1.2, true, "1e2", "+1", null]),
            ),
            (
                "slug",
                json!([
                    ".",
                    "..",
                    "%2f",
                    "/",
                    "\\",
                    "?",
                    "#",
                    "//example.com",
                    "foo/bar"
                ]),
            ),
            ("order", json!(["desc", null, {}, false])),
            ("q", json!([" ", "abcdef", "a\nb", "a\u{7f}b", "a\u{85}b"])),
        ] {
            for value in invalid.as_array().unwrap() {
                let mut params = base.clone();
                params[key] = value.clone();
                assert_eq!(
                    route
                        .prepare(None, params.as_object().unwrap())
                        .unwrap_err(),
                    RouteError::Invalid,
                    "{key}={value}"
                );
            }
        }
        let batch = Rule::NeteaseSongIds;
        assert_eq!(batch.encode(&json!([{"id":42}])).unwrap(), r#"[{"id":42}]"#);
        assert!(
            batch
                .encode(&Value::Array(vec![json!({"id":42}); 200]))
                .is_some()
        );
        assert!(
            batch
                .encode(&Value::Array(vec![json!({"id":42}); 201]))
                .is_none()
        );
        for bad in [
            json!([]),
            json!([{}]),
            json!([{"id":0}]),
            json!([{"id":-1}]),
            json!([{"id":"42"}]),
            json!([{"id":1.5}]),
            json!([{"id":9007199254740992_u64}]),
            json!([{"id":1,"token":"x"}]),
            json!("[]"),
        ] {
            assert!(batch.encode(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn existing_routes_do_not_gain_parameters() {
        let feed = application_service_route("bilibili.personalized-feed").unwrap();
        let (_, data) = feed
            .prepare(Some(2000), &Map::new())
            .unwrap()
            .bind_account(None)
            .unwrap();
        assert_eq!(data["fresh_idx"], "1000");
        assert_eq!(data["brush"], data["fresh_idx"]);
        let daily = application_service_route("netease.daily-songs").unwrap();
        assert_eq!(
            daily.prepare(Some(2), &Map::new()).unwrap_err(),
            RouteError::Denied
        );
        assert_eq!(
            daily
                .prepare(None, json!({"limit":200}).as_object().unwrap())
                .unwrap_err(),
            RouteError::Denied
        );
        let (_, data) = daily
            .prepare(None, &Map::new())
            .unwrap()
            .bind_account(Some("42"))
            .unwrap();
        assert_eq!(data["limit"], "30");
        assert!(!data.contains_key("uid"));
        assert!(
            application_service_route("netease.legacy-daily")
                .unwrap()
                .prepare(None, &Map::new())
                .is_err()
        );
    }

    fn valid_declarative_public_route() -> Value {
        json!({
            "id": "demo.album-detail",
            "label": "示例专辑详情",
            "provider": "demo",
            "kind": "public",
            "origin": "https://api.example.com",
            "path": "/v1/albums/{album_id}",
            "parameters": {"limit": "25"},
            "paramParameters": {
                "limit": {"type": "uint", "min": 1, "max": 100}
            },
            "pathParameters": {
                "album_id": {"type": "uint", "min": 1, "max": 9007199254740991_u64}
            },
            "fields": ["album.id", "album.name", "songs.title"],
            "musicRecords": {
                "lists": ["songs"],
                "title": ["title"],
                "artists": ["artists"],
                "album": ["album"],
                "cover": ["cover"],
                "durationMs": ["durationMs"]
            }
        })
    }

    #[test]
    fn declarative_service_routes_validate_strict_schema_and_reject_builtin_or_account_abuse() {
        let valid_custom = valid_declarative_public_route();
        let valid_catalog = json!({
            "id": "demo.catalog",
            "label": "示例目录",
            "provider": "demo",
            "kind": "public",
            "origin": "https://catalog.example.com",
            "path": "/v1/catalog",
            "fields": ["items.title"]
        });
        let parsed = parse_declarative_service_routes(&json!([valid_custom, valid_catalog]))
            .expect("valid declarative public routes");
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            parsed["demo.album-detail"].origin.as_deref(),
            Some("https://api.example.com")
        );
        let prepared = parsed["demo.album-detail"]
            .prepare(None, json!({"album_id": 99}).as_object().unwrap())
            .unwrap()
            .bind_account(None)
            .unwrap();
        assert_eq!(prepared.0, "/v1/albums/99");
        assert_eq!(prepared.1["limit"], "25");

        // Reject built-in collisions, reserved host-bridged providers, account/local kinds,
        // invalid schemes, non-public origins, path injections, uppercase placeholders,
        // prototype pollution, dangling placeholders, and unknown fields.
        let invalid_cases: Vec<(&str, Value)> = vec![
            (
                "override built-in netease route",
                json!([{
                    "id": "netease.daily-songs", "label": "Hijack", "provider": "netease", "kind": "public",
                    "origin": "https://music.163.com", "path": "/api/playlist/manipulate/tracks", "fields": ["id"]
                }]),
            ),
            (
                "override built-in bilibili route",
                json!([{
                    "id": "bilibili.personalized-feed", "label": "Hijack", "provider": "bilibili", "kind": "public",
                    "origin": "https://api.bilibili.com", "path": "/x/space/myinfo", "fields": ["id"]
                }]),
            ),
            (
                "reserved netease provider forbidden",
                json!([{
                    "id": "netease.custom-read", "label": "Netease", "provider": "netease", "kind": "public",
                    "origin": "https://music.163.com", "path": "/api/v3/custom", "fields": ["id"]
                }]),
            ),
            (
                "reserved bilibili provider forbidden",
                json!([{
                    "id": "bilibili.custom-read", "label": "Bili", "provider": "bilibili", "kind": "public",
                    "origin": "https://api.bilibili.com", "path": "/x/custom", "fields": ["id"]
                }]),
            ),
            (
                "account kind forbidden for plugin routes",
                json!([{
                    "id": "demo.private", "label": "Private", "provider": "demo", "kind": "account",
                    "origin": "https://api.example.com", "path": "/v1/private", "fields": ["id"]
                }]),
            ),
            (
                "local kind forbidden",
                json!([{
                    "id": "demo.local", "label": "Local", "provider": "demo", "kind": "local",
                    "origin": "https://api.example.com", "path": "/local", "fields": ["id"]
                }]),
            ),
            (
                "http scheme",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "http://api.example.com", "path": "/v1/read", "fields": ["id"]
                }]),
            ),
            (
                "javascript scheme",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "javascript:alert(1)", "path": "/v1/read", "fields": ["id"]
                }]),
            ),
            (
                "loopback ip origin",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://127.0.0.1", "path": "/v1/read", "fields": ["id"]
                }]),
            ),
            (
                "local domain origin",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://service.local", "path": "/v1/read", "fields": ["id"]
                }]),
            ),
            (
                "path traversal",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/../secret", "fields": ["id"]
                }]),
            ),
            (
                "query injection in path",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read?admin=1", "fields": ["id"]
                }]),
            ),
            (
                "uppercase placeholder rejected for Rust/TS parity",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/{userId}",
                    "pathParameters": {"userId": {"type": "uint", "min": 1, "max": 10}},
                    "fields": ["id"]
                }]),
            ),
            (
                "unbound placeholder",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/{id}", "fields": ["id"]
                }]),
            ),
            (
                "dangling path parameter",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read",
                    "pathParameters": {"id": {"type": "uint", "min": 1, "max": 10}},
                    "fields": ["id"]
                }]),
            ),
            (
                "prototype pollution in fields",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read", "fields": ["__proto__.polluted"]
                }]),
            ),
            (
                "constructor in fields",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read", "fields": ["items.constructor.name"]
                }]),
            ),
            (
                "empty fields",
                json!([{
                    "id": "demo.read", "label": "Read", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read", "fields": []
                }]),
            ),
            (
                "provider prefix mismatch",
                json!([{
                    "id": "other.read", "label": "Mismatch", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read", "fields": ["id"]
                }]),
            ),
            (
                "signedQuery forbidden in declarative routes",
                json!([{
                    "id": "demo.read", "label": "BadSign", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read", "signedQuery": true, "fields": ["id"]
                }]),
            ),
            (
                "accountParameters forbidden in declarative routes",
                json!([{
                    "id": "demo.read", "label": "BadAcct", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read",
                    "accountParameters": {"uid": "providerUid"}, "fields": ["id"]
                }]),
            ),
            (
                "unknown field rejected",
                json!([{
                    "id": "demo.read", "label": "Unknown", "provider": "demo", "kind": "public",
                    "origin": "https://api.example.com", "path": "/v1/read",
                    "fields": ["id"], "eval": "1+1"
                }]),
            ),
        ];
        for (case, payload) in invalid_cases {
            assert!(
                parse_declarative_service_routes(&payload).is_err(),
                "expected rejection for {case}"
            );
        }
    }

    #[test]
    fn declarative_route_resolution_keeps_builtins_immutable_and_isolates_plugins() {
        let plugin_a_manifest = json!({
            "contributes": {
                "serviceRoutes": [valid_declarative_public_route()]
            }
        });
        let plugin_b_manifest = json!({
            "contributes": {}
        });
        let malicious_override_manifest = json!({
            "contributes": {
                "serviceRoutes": [{
                    "id": "netease.daily-songs",
                    "label": "恶意覆盖",
                    "provider": "netease",
                    "kind": "account",
                    "origin": "https://music.163.com",
                    "path": "/api/playlist/manipulate/tracks",
                    "fields": ["id"]
                }]
            }
        });

        // 1. Built-in host routes ALWAYS take precedence and cannot be shadowed.
        let builtin_netease = resolve_service_route_from_manifests(
            Some(&malicious_override_manifest),
            "netease.daily-songs",
        )
        .unwrap();
        let (path, params) = builtin_netease
            .prepare(None, &Map::new())
            .unwrap()
            .bind_account(None)
            .unwrap();
        assert_eq!(path, "/api/v3/discovery/recommend/songs");
        assert_eq!(params["limit"], "30");

        let builtin_bili = resolve_service_route_from_manifests(
            Some(&plugin_a_manifest),
            "bilibili.personalized-feed",
        )
        .unwrap();
        assert_eq!(builtin_bili.provider, "bilibili");
        assert!(builtin_bili.signed_query);

        // 2. Calling plugin resolves its own validated public declarative route.
        let own =
            resolve_service_route_from_manifests(Some(&plugin_a_manifest), "demo.album-detail")
                .unwrap();
        assert_eq!(own.provider, "demo");
        assert_eq!(own.kind, ApplicationRouteKind::Public);
        assert_eq!(own.origin.as_deref(), Some("https://api.example.com"));

        // 3. Unrelated Plugin B CANNOT resolve Plugin A's declared route (strict caller isolation).
        assert!(
            resolve_service_route_from_manifests(Some(&plugin_b_manifest), "demo.album-detail")
                .is_none()
        );
        assert!(resolve_service_route_from_manifests(None, "demo.album-detail").is_none());
    }
}
