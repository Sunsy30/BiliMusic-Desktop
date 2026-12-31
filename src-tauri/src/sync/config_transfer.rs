//! Versioned sync configuration transfer payload (v1).
//!
//! The payload intentionally carries the WebDAV username and password. Keep it
//! out of logs, diagnostics and error strings; [`TransferPayload`] and
//! [`Export`] therefore do not derive `Debug` or `Clone`.

use super::Config;
use super::transport::{Secret, validate_nutstore};
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const PAYLOAD_TYPE: &str = "bilimusic.sync.webdav";
pub const PROVIDER: &str = "webdav";
pub const PAYLOAD_VERSION: i64 = 1;
pub const DEFAULT_TTL: Duration = Duration::from_secs(600);
const MAX_PAYLOAD_BYTES: usize = 2048;
const MAX_TTL_SECONDS: i64 = 3600;
const MAX_CLOCK_SKEW_SECONDS: i64 = 300;

const ERR_TOO_LARGE: &str = "配置文本过大（超过 2 KiB）";
const ERR_INVALID: &str = "配置文本无效";
const ERR_VERSION: &str = "不支持的配置版本";
const ERR_TYPE: &str = "配置文本类型不受支持";
const ERR_PROVIDER: &str = "不支持的同步服务商";
const ERR_CREDENTIALS: &str = "请输入坚果云账号和应用密码";
const ERR_EXPIRED: &str = "配置已过期，请在源设备重新生成";
const ERR_TIME: &str = "配置有效期异常";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferPayload {
    pub v: i64,
    #[serde(rename = "type")]
    pub payload_type: String,
    pub provider: String,
    pub url: String,
    pub username: String,
    pub password: String,
    pub history: bool,
    pub statistics: bool,
    pub issued_at: String,
    pub expires_at: String,
}

/// Summary that is safe to show before importing. It never contains the password.
pub struct Summary {
    pub url: String,
    pub username: String,
    pub history: bool,
    pub statistics: bool,
    pub issued_at: String,
    pub expires_at: String,
}

/// Preview returned to the UI before confirmation. It never contains the password.
pub struct Preview {
    pub url: String,
    pub username: String,
    pub history: bool,
    pub statistics: bool,
    pub issued_at: String,
    pub expires_at: String,
    pub replaces_existing: bool,
}

/// Export result. `payload` contains the password; the other fields are display
/// data only and never include it.
pub struct Export {
    pub payload: String,
    pub url: String,
    pub username: String,
    pub history: bool,
    pub statistics: bool,
    pub issued_at: String,
    pub expires_at: String,
}

pub struct ParsedPayload {
    url: String,
    username: String,
    password: String,
    history: bool,
    statistics: bool,
    issued_at: String,
    expires_at: String,
    issued_at_secs: i64,
    expires_at_secs: i64,
}

impl ParsedPayload {
    pub fn summary(&self) -> Summary {
        Summary {
            url: self.url.clone(),
            username: self.username.clone(),
            history: self.history,
            statistics: self.statistics,
            issued_at: self.issued_at.clone(),
            expires_at: self.expires_at.clone(),
        }
    }

    pub(super) fn username(&self) -> &str {
        &self.username
    }

    pub(super) fn password(&self) -> &str {
        &self.password
    }
}

pub fn encode(
    cfg: &Config,
    secret: &Secret,
    now: SystemTime,
    ttl: Duration,
) -> Result<Export, String> {
    if !super::is_supported_provider(&cfg.provider) {
        return Err(ERR_PROVIDER.into());
    }
    validate_nutstore(cfg)?;
    let username = secret.username.trim().to_string();
    if username.is_empty() || secret.password.is_empty() {
        return Err(ERR_CREDENTIALS.into());
    }
    let ttl_secs = i64::try_from(ttl.as_secs()).map_err(|_| ERR_TIME.to_string())?;
    if ttl_secs <= 0 || ttl_secs > MAX_TTL_SECONDS || ttl.subsec_nanos() != 0 {
        return Err(ERR_TIME.into());
    }
    let issued_secs = unix_seconds(now);
    let expires_secs = issued_secs
        .checked_add(ttl_secs)
        .ok_or_else(|| ERR_TIME.to_string())?;
    let issued_at = format_timestamp(issued_secs);
    let expires_at = format_timestamp(expires_secs);
    let payload_value = TransferPayload {
        v: PAYLOAD_VERSION,
        payload_type: PAYLOAD_TYPE.into(),
        provider: PROVIDER.into(),
        url: cfg.url.clone(),
        username: username.clone(),
        password: secret.password.clone(),
        history: cfg.history,
        statistics: cfg.statistics,
        issued_at: issued_at.clone(),
        expires_at: expires_at.clone(),
    };
    let payload = serde_json::to_string(&payload_value).map_err(|_| ERR_INVALID.to_string())?;
    if payload.len() > MAX_PAYLOAD_BYTES {
        return Err(ERR_TOO_LARGE.into());
    }
    Ok(Export {
        payload,
        url: cfg.url.clone(),
        username,
        history: cfg.history,
        statistics: cfg.statistics,
        issued_at,
        expires_at,
    })
}

pub fn parse(text: &str, now: SystemTime) -> Result<ParsedPayload, String> {
    let trimmed = text.trim();
    if trimmed.len() > MAX_PAYLOAD_BYTES {
        return Err(ERR_TOO_LARGE.into());
    }
    let payload: TransferPayload =
        serde_json::from_str(trimmed).map_err(|_| ERR_INVALID.to_string())?;
    if payload.v != PAYLOAD_VERSION {
        return Err(ERR_VERSION.into());
    }
    if payload.payload_type != PAYLOAD_TYPE {
        return Err(ERR_TYPE.into());
    }
    if payload.provider != PROVIDER {
        return Err(ERR_PROVIDER.into());
    }
    let url_cfg = Config {
        url: payload.url.clone(),
        ..Config::default()
    };
    validate_nutstore(&url_cfg)?;
    let username = payload.username.trim().to_string();
    if username.is_empty() || payload.password.is_empty() {
        return Err(ERR_CREDENTIALS.into());
    }
    let issued_secs = parse_timestamp(&payload.issued_at)?;
    let expires_secs = parse_timestamp(&payload.expires_at)?;
    validate_time_window(issued_secs, expires_secs, unix_seconds(now))?;
    Ok(ParsedPayload {
        url: payload.url,
        username,
        password: payload.password,
        history: payload.history,
        statistics: payload.statistics,
        issued_at: payload.issued_at,
        expires_at: payload.expires_at,
        issued_at_secs: issued_secs,
        expires_at_secs: expires_secs,
    })
}

pub fn has_existing(cfg: &Config) -> bool {
    super::is_supported_provider(&cfg.provider)
        && !cfg.uid.is_empty()
        && (cfg.enabled || cfg.initialized)
}

/// Build the imported configuration. `_previous` is intentionally not copied:
/// the v1 contract resets all connection metadata to safe defaults for the new
/// target account and device, apart from the payload fields and caller identity.
pub fn apply_import(
    _previous: &Config,
    payload: &ParsedPayload,
    uid: &str,
    device_id: &str,
) -> Config {
    Config {
        enabled: true,
        provider: PROVIDER.into(),
        uid: uid.to_string(),
        url: payload.url.clone(),
        history: payload.history,
        statistics: payload.statistics,
        initialized: false,
        device_id: device_id.to_string(),
    }
}

pub fn preview(
    payload: &ParsedPayload,
    previous: &Config,
    now: SystemTime,
) -> Result<Preview, String> {
    validate_time_window(
        payload.issued_at_secs,
        payload.expires_at_secs,
        unix_seconds(now),
    )?;
    let summary = payload.summary();
    Ok(Preview {
        url: summary.url,
        username: summary.username,
        history: summary.history,
        statistics: summary.statistics,
        issued_at: summary.issued_at,
        expires_at: summary.expires_at,
        replaces_existing: has_existing(previous),
    })
}

fn validate_time_window(issued: i64, expires: i64, now: i64) -> Result<(), String> {
    if expires <= issued {
        return Err(ERR_TIME.into());
    }
    if expires - issued > MAX_TTL_SECONDS {
        return Err(ERR_TIME.into());
    }
    if issued > now.saturating_add(MAX_CLOCK_SKEW_SECONDS) {
        return Err(ERR_TIME.into());
    }
    if now >= expires {
        return Err(ERR_EXPIRED.into());
    }
    Ok(())
}

fn unix_seconds(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs() as i64,
        Err(error) => {
            let duration = error.duration();
            let seconds = duration.as_secs() as i64;
            if duration.subsec_nanos() > 0 {
                -seconds - 1
            } else {
                -seconds
            }
        }
    }
}

fn format_timestamp(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let day_seconds = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = day_seconds / 3600;
    let minute = (day_seconds % 3600) / 60;
    let second = day_seconds % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn parse_timestamp(value: &str) -> Result<i64, String> {
    let bytes = value.as_bytes();
    if bytes.len() != 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'Z'
    {
        return Err(ERR_TIME.into());
    }
    let year = digits(&bytes[0..4])?;
    let month = digits(&bytes[5..7])?;
    let day = digits(&bytes[8..10])?;
    let hour = digits(&bytes[11..13])?;
    let minute = digits(&bytes[14..16])?;
    let second = digits(&bytes[17..19])?;
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return Err(ERR_TIME.into());
    }
    Ok(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

fn digits(bytes: &[u8]) -> Result<i64, String> {
    let mut value = 0i64;
    for &byte in bytes {
        if !byte.is_ascii_digit() {
            return Err(ERR_TIME.into());
        }
        value = value * 10 + i64::from(byte - b'0');
    }
    Ok(value)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const URL: &str = "https://dav.jianguoyun.com/dav/";
    const ISSUED: &str = "2026-12-31T11:30:00Z";
    const EXPIRES: &str = "2026-12-31T11:40:00Z";

    fn at(timestamp: &str) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(parse_timestamp(timestamp).unwrap() as u64)
    }

    fn valid_config() -> Config {
        Config {
            enabled: true,
            provider: "webdav".into(),
            uid: "10001".into(),
            url: URL.into(),
            history: true,
            statistics: false,
            initialized: true,
            device_id: "device-old".into(),
        }
    }

    fn payload_with_password(password: &str) -> String {
        format!(
            r#"{{"v":1,"type":"bilimusic.sync.webdav","provider":"webdav","url":"https://dav.jianguoyun.com/dav/","username":"user@example.com","password":"{password}","history":false,"statistics":false,"issuedAt":"{ISSUED}","expiresAt":"{EXPIRES}"}}"#
        )
    }

    fn valid_payload() -> String {
        payload_with_password("app-password")
    }

    fn mutated(mutate: impl FnOnce(&mut serde_json::Map<String, Value>)) -> String {
        let mut value: Value = serde_json::from_str(&valid_payload()).unwrap();
        mutate(value.as_object_mut().unwrap());
        serde_json::to_string(&value).unwrap()
    }

    fn assert_fixed_error(error: &str, expected: &str) {
        assert_eq!(error, expected);
        for forbidden in [
            "hunter2",
            "app-password",
            "payload",
            "unknown field",
            "missing field",
            "expected",
            "line ",
            "column",
            "password\":",
        ] {
            assert!(
                !error.contains(forbidden),
                "error leaked {forbidden}: {error}"
            );
        }
    }

    #[test]
    fn encode_and_parse_round_trip() {
        let now = at("2026-12-31T11:30:00Z");
        let exported = encode(
            &valid_config(),
            &Secret {
                username: "  user@example.com  ".into(),
                password: " app password ".into(),
            },
            now,
            DEFAULT_TTL,
        )
        .unwrap();
        assert_eq!(exported.url, URL);
        assert_eq!(exported.username, "user@example.com");
        assert!(exported.history);
        assert!(!exported.statistics);
        assert_eq!(exported.issued_at, "2026-12-31T11:30:00Z");
        assert_eq!(exported.expires_at, "2026-12-31T11:40:00Z");
        assert!(
            exported
                .payload
                .starts_with(r#"{"v":1,"type":"bilimusic.sync.webdav","provider":"webdav""#)
        );
        assert_eq!(exported.payload.lines().count(), 1);

        let parsed = parse(
            &format!("  {}  ", exported.payload),
            at("2026-12-31T11:31:00Z"),
        )
        .unwrap();
        assert_eq!(parsed.summary().url, URL);
        assert_eq!(parsed.username(), "user@example.com");
        assert_eq!(parsed.password(), " app password ");
        let summary = parsed.summary();
        assert_eq!(summary.url, URL);
        assert_eq!(summary.username, "user@example.com");
        assert!(summary.history);
        assert!(!summary.statistics);
        assert_eq!(summary.issued_at, "2026-12-31T11:30:00Z");
        assert_eq!(summary.expires_at, "2026-12-31T11:40:00Z");
    }

    #[test]
    fn payload_size_boundary_is_utf8_bytes_after_trim() {
        let base = payload_with_password("").len();
        assert!(base < MAX_PAYLOAD_BYTES);
        let fill = MAX_PAYLOAD_BYTES - base;
        let at_limit = payload_with_password(&"a".repeat(fill));
        assert_eq!(at_limit.len(), MAX_PAYLOAD_BYTES);
        assert!(parse(&format!("  {at_limit}  "), at("2026-12-31T11:31:00Z")).is_ok());

        let too_large = payload_with_password(&"a".repeat(fill + 1));
        assert_eq!(too_large.len(), MAX_PAYLOAD_BYTES + 1);
        let error = parse(&too_large, at("2026-12-31T11:31:00Z")).err().unwrap();
        assert_eq!(error, "配置文本过大（超过 2 KiB）");

        let multibyte = payload_with_password(&"密".repeat(700));
        assert!(multibyte.chars().count() < MAX_PAYLOAD_BYTES);
        assert!(multibyte.len() > MAX_PAYLOAD_BYTES);
        assert_eq!(
            parse(&multibyte, at("2026-12-31T11:31:00Z")).err().unwrap(),
            "配置文本过大（超过 2 KiB）"
        );
    }

    #[test]
    fn rejects_unknown_version_type_provider_and_fields() {
        let now = at("2026-12-31T11:31:00Z");
        let error = parse(
            &mutated(|value| {
                value.insert("v".into(), json!(2));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_fixed_error(&error, "不支持的配置版本");

        let error = parse(
            &mutated(|value| {
                value.insert("type".into(), json!("bilimusic.sync.other"));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_fixed_error(&error, "配置文本类型不受支持");

        let error = parse(
            &mutated(|value| {
                value.insert("provider".into(), json!("cloud"));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_fixed_error(&error, "不支持的同步服务商");

        let error = parse(
            &mutated(|value| {
                value.insert("extra".into(), json!("hunter2"));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_fixed_error(&error, "配置文本无效");
    }

    #[test]
    fn rejects_missing_required_fields() {
        let now = at("2026-12-31T11:31:00Z");
        for field in [
            "v",
            "type",
            "provider",
            "url",
            "username",
            "password",
            "history",
            "statistics",
            "issuedAt",
            "expiresAt",
        ] {
            let payload = mutated(|value| {
                value.remove(field);
            });
            let error = parse(&payload, now).err().unwrap();
            assert_eq!(error, "配置文本无效", "missing {field}");
        }
    }

    #[test]
    fn rejects_non_nutstore_urls() {
        let now = at("2026-12-31T11:31:00Z");
        let userinfo = ["https://", "user", ":", "pass", "@dav.jianguoyun.com/dav/"].concat();
        for url in [
            "http://dav.jianguoyun.com/dav/",
            "https://dav.example.com/dav/",
            userinfo.as_str(),
            "https://dav.jianguoyun.com/dav/?x=1",
            "https://dav.jianguoyun.com/dav/#fragment",
        ] {
            let payload = mutated(|value| {
                value.insert("url".into(), json!(url));
            });
            let error = parse(&payload, now).err().unwrap();
            assert_eq!(error, "请使用坚果云 HTTPS WebDAV 地址", "{url}");
        }
        let error = parse(
            &mutated(|value| {
                value.insert("url".into(), json!("not a url hunter2"));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_eq!(error, "WebDAV地址无效");
        assert!(!error.contains("hunter2"));
    }

    #[test]
    fn rejects_empty_credentials_but_preserves_password_whitespace() {
        let now = at("2026-12-31T11:31:00Z");
        for username in ["", "   "] {
            let payload = mutated(|value| {
                value.insert("username".into(), json!(username));
            });
            let error = parse(&payload, now).err().unwrap();
            assert_fixed_error(&error, "请输入坚果云账号和应用密码");
        }
        let error = parse(
            &mutated(|value| {
                value.insert("password".into(), json!(""));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_fixed_error(&error, "请输入坚果云账号和应用密码");

        let payload = mutated(|value| {
            value.insert("username".into(), json!("  user  "));
            value.insert("password".into(), json!("   "));
        });
        let parsed = parse(&payload, now).unwrap();
        assert_eq!(parsed.username(), "user");
        assert_eq!(parsed.password(), "   ");
    }

    #[test]
    fn enforces_time_window_and_expiry() {
        let now = at("2026-12-31T11:31:00Z");
        assert!(parse(&valid_payload(), now).is_ok());
        assert!(parse(&valid_payload(), at("2026-12-31T11:39:59Z")).is_ok());

        let error = parse(&valid_payload(), at("2026-12-31T11:40:00Z"))
            .err()
            .unwrap();
        assert_eq!(error, "配置已过期，请在源设备重新生成");
        let error = parse(&valid_payload(), at("2026-12-31T11:45:00Z"))
            .err()
            .unwrap();
        assert_eq!(error, "配置已过期，请在源设备重新生成");

        let error = parse(
            &mutated(|value| {
                value.insert("expiresAt".into(), json!(ISSUED));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_eq!(error, "配置有效期异常");

        let error = parse(
            &mutated(|value| {
                value.insert("expiresAt".into(), json!("2026-12-31T11:29:00Z"));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_eq!(error, "配置有效期异常");

        let error = parse(
            &mutated(|value| {
                value.insert("expiresAt".into(), json!("2026-12-31T12:30:01Z"));
            }),
            now,
        )
        .err()
        .unwrap();
        assert_eq!(error, "配置有效期异常");

        let max_ttl = mutated(|value| {
            value.insert("expiresAt".into(), json!("2026-12-31T12:30:00Z"));
        });
        assert!(parse(&max_ttl, now).is_ok());

        // 5 minutes of clock skew is allowed, one more second is not.
        let allowed_future = mutated(|value| {
            value.insert("issuedAt".into(), json!("2026-12-31T11:36:00Z"));
            value.insert("expiresAt".into(), json!("2026-12-31T11:46:00Z"));
        });
        assert!(parse(&allowed_future, now).is_ok());
        let too_far_future = mutated(|value| {
            value.insert("issuedAt".into(), json!("2026-12-31T11:36:01Z"));
            value.insert("expiresAt".into(), json!("2026-12-31T11:46:00Z"));
        });
        let error = parse(&too_far_future, now).err().unwrap();
        assert_eq!(error, "配置有效期异常");
    }

    #[test]
    fn rejects_malformed_timestamps() {
        let now = at("2026-12-31T11:31:00Z");
        for timestamp in [
            "2026-12-31T11:30:00.000Z",
            "2026-12-31T11:30:00+00:00",
            "2026-12-31t11:30:00z",
            "2026-02-30T11:30:00Z",
            "2026-12-31T24:00:00Z",
            "2026-12-31 11:30:00Z",
            "hunter2",
        ] {
            let error = parse(
                &mutated(|value| {
                    value.insert("issuedAt".into(), json!(timestamp));
                }),
                now,
            )
            .err()
            .unwrap();
            assert_eq!(error, "配置有效期异常", "{timestamp}");
            assert!(!error.contains("hunter2"));
        }
        let leap = mutated(|value| {
            value.insert("issuedAt".into(), json!("2028-02-29T11:30:00Z"));
            value.insert("expiresAt".into(), json!("2028-02-29T11:40:00Z"));
        });
        assert!(parse(&leap, at("2028-02-29T11:31:00Z")).is_ok());
    }

    #[test]
    fn errors_never_echo_password_or_payload() {
        let now = at("2026-12-31T11:31:00Z");
        let cases = [
            (
                r#"{"v":1,"password":"hunter2","broken"#.to_string(),
                "配置文本无效",
            ),
            (
                mutated(|value| {
                    value.insert("password".into(), json!(""));
                    value.insert("extra".into(), json!("hunter2"));
                }),
                "配置文本无效",
            ),
            (
                payload_with_password(&format!("hunter2{}", "a".repeat(2048))),
                "配置文本过大（超过 2 KiB）",
            ),
        ];
        for (payload, expected) in cases {
            let error = parse(&payload, now).err().unwrap();
            assert_eq!(error, expected);
            assert!(!error.contains("hunter2"));
            assert!(!error.contains("app-password"));
        }
        let expired = mutated(|value| {
            value.insert("password".into(), json!("hunter2"));
        });
        let error = parse(&expired, at("2026-12-31T11:40:00Z")).err().unwrap();
        assert_eq!(error, "配置已过期，请在源设备重新生成");
        assert!(!error.contains("hunter2"));
    }

    #[test]
    fn encode_validates_inputs_and_size() {
        let now = at("2026-12-31T11:30:00Z");
        let mut cfg = valid_config();
        cfg.provider = "cloud".into();
        assert_eq!(
            encode(
                &cfg,
                &Secret {
                    username: "user".into(),
                    password: "pass".into(),
                },
                now,
                DEFAULT_TTL,
            )
            .err()
            .unwrap(),
            "不支持的同步服务商"
        );

        let mut cfg = valid_config();
        cfg.url = "http://dav.jianguoyun.com/dav/".into();
        assert_eq!(
            encode(
                &cfg,
                &Secret {
                    username: "user".into(),
                    password: "pass".into(),
                },
                now,
                DEFAULT_TTL,
            )
            .err()
            .unwrap(),
            "请使用坚果云 HTTPS WebDAV 地址"
        );

        let cfg = valid_config();
        for (username, password) in [("   ", "pass"), ("user", "")] {
            assert_eq!(
                encode(
                    &cfg,
                    &Secret {
                        username: username.into(),
                        password: password.into(),
                    },
                    now,
                    DEFAULT_TTL,
                )
                .err()
                .unwrap(),
                "请输入坚果云账号和应用密码"
            );
        }
        for ttl in [Duration::ZERO, Duration::from_secs(3601)] {
            assert_eq!(
                encode(
                    &cfg,
                    &Secret {
                        username: "user".into(),
                        password: "pass".into(),
                    },
                    now,
                    ttl,
                )
                .err()
                .unwrap(),
                "配置有效期异常"
            );
        }
        assert!(
            encode(
                &cfg,
                &Secret {
                    username: "user".into(),
                    password: "pass".into(),
                },
                now,
                Duration::from_secs(3600),
            )
            .is_ok()
        );
        let error = encode(
            &cfg,
            &Secret {
                username: "user".into(),
                password: format!("hunter2{}", "a".repeat(2048)),
            },
            now,
            DEFAULT_TTL,
        )
        .err()
        .unwrap();
        assert_eq!(error, "配置文本过大（超过 2 KiB）");
        assert!(!error.contains("hunter2"));
    }

    #[test]
    fn has_existing_matches_connection_state() {
        assert!(!has_existing(&Config::default()));
        assert!(!has_existing(&Config {
            provider: "cloud".into(),
            uid: "1".into(),
            enabled: true,
            initialized: true,
            ..Config::default()
        }));
        assert!(!has_existing(&Config {
            provider: "webdav".into(),
            uid: String::new(),
            enabled: true,
            initialized: true,
            ..Config::default()
        }));
        assert!(!has_existing(&Config {
            provider: "webdav".into(),
            uid: "1".into(),
            enabled: false,
            initialized: false,
            ..Config::default()
        }));
        assert!(has_existing(&Config {
            provider: "webdav".into(),
            uid: "1".into(),
            enabled: true,
            initialized: false,
            ..Config::default()
        }));
        assert!(has_existing(&Config {
            provider: "webdav".into(),
            uid: "1".into(),
            enabled: false,
            initialized: true,
            ..Config::default()
        }));
    }

    #[test]
    fn apply_import_uses_payload_and_new_identity() {
        let previous = valid_config();
        let parsed = parse(&valid_payload(), at("2026-12-31T11:31:00Z")).unwrap();
        let applied = apply_import(&previous, &parsed, "20002", "device-new");
        assert!(applied.enabled);
        assert_eq!(applied.provider, "webdav");
        assert_eq!(applied.uid, "20002");
        assert_eq!(applied.url, URL);
        assert!(!applied.history);
        assert!(!applied.statistics);
        assert!(!applied.initialized);
        assert_eq!(applied.device_id, "device-new");
        assert_eq!(previous.uid, "10001");
        assert_eq!(previous.device_id, "device-old");
        assert!(previous.initialized);
        assert!(previous.history);
    }

    #[test]
    fn preview_reports_summary_and_existing_state_without_password() {
        let now = at("2026-12-31T11:31:00Z");
        let parsed = parse(&valid_payload(), now).unwrap();
        let result = preview(&parsed, &Config::default(), now).unwrap();
        assert_eq!(result.url, URL);
        assert_eq!(result.username, "user@example.com");
        assert!(!result.history);
        assert!(!result.statistics);
        assert_eq!(result.issued_at, ISSUED);
        assert_eq!(result.expires_at, EXPIRES);
        assert!(!result.replaces_existing);

        assert!(
            preview(&parsed, &valid_config(), now)
                .unwrap()
                .replaces_existing
        );
        let error = preview(&parsed, &valid_config(), at("2026-12-31T11:40:00Z"))
            .err()
            .unwrap();
        assert_eq!(error, "配置已过期，请在源设备重新生成");
    }

    #[test]
    fn timestamp_round_trips_rfc3339_utc_seconds() {
        for (timestamp, expected) in [
            ("1970-01-01T00:00:00Z", 0),
            ("2024-02-29T00:00:00Z", 1_709_164_800),
            ("2026-12-31T11:30:00Z", 1_798_716_600),
            ("2000-02-29T23:59:59Z", 951_868_799),
            ("2100-03-01T00:00:00Z", 4_107_542_400),
        ] {
            assert_eq!(parse_timestamp(timestamp).unwrap(), expected, "{timestamp}");
            assert_eq!(format_timestamp(expected), timestamp);
        }
    }
}
