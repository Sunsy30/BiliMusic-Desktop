use crate::infrastructure::diagnostics::{Area, Diagnostics, Source, Step};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
}

impl CommandError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
            retry_at: None,
            http_status: None,
            upstream_code: None,
            stage: None,
            operation: None,
        }
    }

    pub fn with_operation(mut self, operation: impl Into<String>) -> Self {
        self.operation = Some(operation.into());
        self
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn with_retry_at(mut self, retry_at: u64) -> Self {
        self.retry_at = Some(retry_at);
        self
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn with_http_status(mut self, http_status: u16) -> Self {
        self.http_status = Some(http_status);
        self
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn with_upstream_code(mut self, upstream_code: i64) -> Self {
        self.upstream_code = Some(upstream_code);
        self
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn with_stage(mut self, stage: &'static str) -> Self {
        self.stage = Some(stage);
        self
    }

    /// Returns true when the failure represents an unexpected protocol, upstream,
    /// storage, or internal condition that should carry a sanitized diagnostic
    /// operation snapshot for one-click feedback.
    pub fn is_unexpected(&self) -> bool {
        matches!(
            self.code,
            "bili_unexpected_response"
                | "bili_api_error"
                | "folder_incomplete"
                | "netease_protocol_error"
                | "database_error"
                | "storage_error"
                | "provider_error"
                | "upstream_unexpected"
                | "internal_error"
                | "update_verify_failed"
                | "update_install_failed"
                | "update_download_failed"
                | "update_check_failed"
        )
    }

    /// Records a sanitized diagnostic snapshot and attaches its `operation` ID
    /// when the error is unexpected (L3). Expected user-actionable or guided
    /// errors are returned unchanged without polluting diagnostic storage.
    pub fn attach_diagnostic(
        mut self,
        diagnostics: &Diagnostics,
        profile: Option<String>,
        area: Area,
        step: Step,
        source: Option<Source>,
        bvid: Option<&str>,
    ) -> Self {
        if self.is_unexpected() {
            let operation = diagnostics.record_unexpected_operation(
                profile,
                area,
                step,
                source,
                self.code,
                self.http_status,
                self.upstream_code,
                bvid,
                self.operation.as_deref(),
            );
            self.operation = Some(operation);
        }
        self
    }

    pub fn provider(error: impl std::fmt::Display) -> Self {
        Self::new("provider_error", error.to_string(), true)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn upstream_unexpected(message: impl Into<String>) -> Self {
        Self::new("upstream_unexpected", message, true)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn network_unavailable(message: impl Into<String>) -> Self {
        Self::new("network_unavailable", message, true)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn storage_error(error: impl std::fmt::Display) -> Self {
        Self::new("storage_error", error.to_string(), true)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new("unsupported", message, false)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn folder_incomplete(message: impl Into<String>) -> Self {
        Self::new("folder_incomplete", message, true)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn offline_only_blocked() -> Self {
        Self::new(
            "offline_only_blocked",
            "当前已开启「仅播放离线内容」，关闭后可恢复在线请求",
            false,
        )
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn download_dir_unavailable(message: impl Into<String>) -> Self {
        Self::new("download_dir_unavailable", message, false)
    }

    pub fn bilibili(error: crate::infrastructure::providers::bilibili::ProviderError) -> Self {
        use crate::infrastructure::providers::bilibili::ProviderError;
        let message = error.to_string();
        match error {
            ProviderError::RateLimited(restriction)
            | ProviderError::VerificationRequired(restriction) => {
                let rate_limited = restriction.retry_at.is_some();
                let code = if rate_limited {
                    "bili_rate_limited"
                } else {
                    "bili_verification_required"
                };
                let mut result = Self::new(code, message, rate_limited);
                result.retry_at = restriction.retry_at;
                result.http_status = restriction.http_status;
                result.upstream_code = restriction.upstream_code;
                result.stage = Some(restriction.stage().as_str());
                result
            }
            ProviderError::SourceExpired
            | ProviderError::Api {
                code: 62002 | 62004 | 62012,
                ..
            } => Self::new("source_expired", "B 站视频已失效", false),
            ProviderError::Api { code: -101, .. } | ProviderError::NotAuthenticated => {
                Self::new("bili_auth_required", "请先登录 B 站账号", false)
            }
            ProviderError::Api { code, .. } => {
                let mut result = Self::new("bili_api_error", message, true);
                result.upstream_code = Some(code);
                result
            }
            ProviderError::UnexpectedResponse | ProviderError::DanmakuDecode(_) => {
                Self::new("bili_unexpected_response", message, true)
            }
            ProviderError::AccessRestricted(_) => {
                Self::new("bili_access_restricted", message, false)
            }
            ProviderError::PreviewOnly => Self::new("bili_preview_only", message, false),
            ProviderError::InvalidVideoLink => Self::new("invalid_input", message, false),
            ProviderError::NoAudio | ProviderError::NoVideo => {
                Self::new("source_unavailable", message, false)
            }
            ProviderError::WriteUnconfirmed => Self::new("bili_write_unconfirmed", message, false),
            ProviderError::AccountChanged => Self::new("account_changed", message, false),
            ProviderError::Network(error) => {
                let status = error.status().map(|s| s.as_u16());
                let code = match status {
                    Some(502 | 503 | 504) => "upstream_unavailable",
                    _ => "network_unavailable",
                };
                let mut result = Self::new(
                    code,
                    format!("网络请求失败: {}", error.without_url()),
                    true,
                );
                result.http_status = status;
                result
            }
        }
    }

    pub fn audio_source(error: crate::infrastructure::providers::bilibili::ProviderError) -> Self {
        use crate::infrastructure::providers::bilibili::ProviderError;
        if let ProviderError::Network(cause) = &error {
            if cause.is_timeout() {
                return Self::new("source_timeout", "获取音源超时，请检查网络后重试", true);
            }
            if let Some(status) = cause.status() {
                let mut result = Self::new(
                    "provider_error",
                    format!("音源请求失败（HTTP {}）", status.as_u16()),
                    error.retryable_read(),
                );
                result.http_status = Some(status.as_u16());
                return result;
            }
        }
        // Preserve `provider_error` for ambiguous playurl/pagelist API failures
        // so callers and playback recovery distinguish confirmed expiration from
        // ambiguous upstream lookups while still preserving `upstream_code`.
        if let ProviderError::Api { code, .. } = &error
            && !matches!(code, -101 | 62002 | 62004 | 62012)
        {
            let mut result = Self::new("provider_error", error.to_string(), true);
            result.upstream_code = Some(*code);
            return result;
        }
        Self::bilibili(error)
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new("invalid_input", message, false)
    }

    pub fn database(error: impl std::fmt::Display) -> Self {
        Self::new("database_error", error.to_string(), true)
    }

    pub fn recommendation_unavailable() -> Self {
        Self::new(
            "recommendation_unavailable",
            "推荐数据库不可用，请重启应用后重试",
            true,
        )
    }

    pub fn recommendation_not_found() -> Self {
        Self::new("recommendation_not_found", "推荐源或歌曲不存在", false)
    }

    pub fn recommendation_source_changed() -> Self {
        Self::new(
            "recommendation_source_changed",
            "推荐源已变更，请重试",
            false,
        )
    }

    #[cfg(any(not(feature = "external-desktop-plugins"), test))]
    pub fn recommendation_refresh_busy() -> Self {
        Self::new("recommendation_refresh_busy", "推荐正在刷新，请稍候", true)
    }

    pub fn netease_unavailable() -> Self {
        Self::new(
            "netease_unavailable",
            "网易云客户端初始化失败，请重启应用后重试",
            true,
        )
    }

    pub fn netease_login_in_progress() -> Self {
        Self::new(
            "netease_login_in_progress",
            "网易云登录窗口已经打开，请先完成或取消当前登录",
            false,
        )
    }

    pub fn netease_login_cancelled() -> Self {
        Self::new("netease_login_cancelled", "已取消网易云登录", false)
    }

    pub fn netease_login_timeout() -> Self {
        Self::new(
            "netease_login_timeout",
            "网易云登录等待超时，请重新打开登录窗口",
            true,
        )
    }

    pub fn netease_login_window(error: impl std::fmt::Display) -> Self {
        Self::new(
            "netease_login_window_error",
            format!("无法打开网易云登录窗口: {error}"),
            true,
        )
    }

    pub fn netease(error: crate::infrastructure::providers::netease::NeteaseError) -> Self {
        use crate::infrastructure::providers::netease::NeteaseError;
        match error {
            NeteaseError::Network(error) => Self::new(
                "network_unavailable",
                format!("网易云连接失败: {}", error.without_url()),
                true,
            ),
            NeteaseError::Unavailable => Self::new(
                "netease_unavailable",
                "网易云服务暂时不可用，请稍后重试",
                true,
            ),
            NeteaseError::QrUnknown => Self::new(
                "netease_login_attempt_unknown",
                "网易云登录状态已失效，请重新生成二维码",
                false,
            ),
            NeteaseError::AuthRequired => Self::new(
                "netease_auth_required",
                "网易云登录已失效，请重新登录",
                false,
            ),
            NeteaseError::RateLimited { retry_at } => {
                let mut result = Self::new(
                    "netease_rate_limited",
                    "网易云请求过于频繁，请稍后重试",
                    true,
                );
                result.retry_at = retry_at;
                result
            }
            NeteaseError::RiskBlocked => Self::new(
                "netease_risk_blocked",
                "网易云触发了风控验证，请稍后再试",
                false,
            ),
            NeteaseError::VerificationRequired => Self::new(
                "netease_verification_required",
                "网易云要求安全验证，请在网易云登录页完成验证",
                false,
            ),
            NeteaseError::Protocol => Self::new(
                "netease_protocol_error",
                "网易云返回了无法识别的数据，请稍后重试",
                false,
            ),
            NeteaseError::AccountMismatch => Self::new(
                "netease_account_mismatch",
                "网易云账号信息不完整，请重新登录",
                false,
            ),
        }
    }

    pub fn recommendation(
        error: crate::infrastructure::recommendation_store::RecommendationStoreError,
    ) -> Self {
        use crate::infrastructure::recommendation_store::RecommendationStoreError;
        match error {
            RecommendationStoreError::Database(error) => {
                Self::new("database_error", error.to_string(), true)
            }
            RecommendationStoreError::Busy => Self::new("database_error", "推荐数据库正忙", true),
            RecommendationStoreError::NotFound => Self::recommendation_not_found(),
            RecommendationStoreError::DuplicateSource => {
                Self::new("netease_source_exists", "该网易云账号已经添加", false)
            }
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            RecommendationStoreError::SourceChanged => Self::recommendation_source_changed(),
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            RecommendationStoreError::BindingStale => Self::new(
                "recommendation_binding_stale",
                "推荐匹配已变更，请重试",
                false,
            ),
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            RecommendationStoreError::ManualBindingProtected => Self::new(
                "recommendation_binding_conflict",
                "自动匹配不会覆盖手动选择",
                false,
            ),
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            RecommendationStoreError::InvalidState => {
                Self::new("invalid_input", "推荐状态无效", false)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::providers::bilibili::ProviderError;

    #[test]
    fn a_confirmed_unavailable_video_is_distinct_from_an_ambiguous_lookup_failure() {
        let api = |code| ProviderError::Api {
            code,
            message: String::new(),
        };
        assert_eq!(
            CommandError::audio_source(api(62002)).code,
            "source_expired"
        );
        for code in [-404, -412, 6002105] {
            assert_eq!(CommandError::audio_source(api(code)).code, "provider_error");
        }
    }

    #[test]
    fn a_netease_safety_gate_is_terminal_for_the_client() {
        use crate::infrastructure::providers::netease::NeteaseError;
        // The QR dialog stops polling when the rejection carries
        // retryable=false, so this contract is part of the fix, not cosmetics.
        let gate = CommandError::netease(NeteaseError::VerificationRequired);
        assert_eq!(gate.code, "netease_verification_required");
        assert!(!gate.retryable);
        assert!(gate.message.contains("安全验证"));
        assert!(CommandError::netease(NeteaseError::Unavailable).retryable);
    }

    #[test]
    fn web_login_lifecycle_errors_have_stable_codes_and_retry_policy() {
        let cancelled = CommandError::netease_login_cancelled();
        assert_eq!(cancelled.code, "netease_login_cancelled");
        assert!(!cancelled.retryable);
        let busy = CommandError::netease_login_in_progress();
        assert_eq!(busy.code, "netease_login_in_progress");
        assert!(!busy.retryable);
        let timeout = CommandError::netease_login_timeout();
        assert_eq!(timeout.code, "netease_login_timeout");
        assert!(timeout.retryable);
    }

    #[test]
    fn command_error_serializes_stable_codes_retry_at_and_operation_id() {
        let unexpected = CommandError::bilibili(ProviderError::UnexpectedResponse)
            .with_http_status(200)
            .with_operation("550e8400-e29b-41d4-a716-446655440000");
        assert_eq!(unexpected.code, "bili_unexpected_response");
        assert!(unexpected.retryable);
        assert!(unexpected.is_unexpected());
        let json = serde_json::to_value(&unexpected).unwrap();
        assert_eq!(json["code"], "bili_unexpected_response");
        assert_eq!(json["retryable"], true);
        assert_eq!(json["httpStatus"], 200);
        assert_eq!(json["operation"], "550e8400-e29b-41d4-a716-446655440000");
        assert!(json.get("retryAt").is_none());

        let api = CommandError::bilibili(ProviderError::Api {
            code: -352,
            message: "risk".into(),
        });
        assert_eq!(api.code, "bili_api_error");
        assert_eq!(api.upstream_code, Some(-352));
        assert!(api.is_unexpected());

        let limited = CommandError::new("bili_rate_limited", "请求过于频繁", true)
            .with_retry_at(1_760_000_000_000)
            .with_stage("search");
        assert!(!limited.is_unexpected());
        let limited_json = serde_json::to_value(&limited).unwrap();
        assert_eq!(limited_json["retryAt"], 1_760_000_000_000u64);
        assert_eq!(limited_json["stage"], "search");
        assert!(limited_json.get("operation").is_none());

        assert_eq!(
            CommandError::bilibili(ProviderError::NotAuthenticated).code,
            "bili_auth_required"
        );
        assert_eq!(
            CommandError::bilibili(ProviderError::PreviewOnly).code,
            "bili_preview_only"
        );
        assert_eq!(CommandError::storage_error("disk full").code, "storage_error");
        assert_eq!(CommandError::unsupported("not supported").code, "unsupported");
        assert_eq!(
            CommandError::upstream_unexpected("bad json").code,
            "upstream_unexpected"
        );
        assert_eq!(
            CommandError::network_unavailable("offline").code,
            "network_unavailable"
        );
        assert_eq!(
            CommandError::folder_incomplete("truncated").code,
            "folder_incomplete"
        );
        assert_eq!(
            CommandError::offline_only_blocked().code,
            "offline_only_blocked"
        );
        assert_eq!(
            CommandError::download_dir_unavailable("unwritable").code,
            "download_dir_unavailable"
        );
        assert_eq!(
            CommandError::upstream_unexpected("bad")
                .with_upstream_code(-500)
                .upstream_code,
            Some(-500)
        );
    }

    #[tokio::test]
    async fn attach_diagnostic_records_only_unexpected_errors_and_correlates_operation_id() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-error-diag-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let diagnostics = Diagnostics::open(dir.clone());

        let expected_err = CommandError::validation("请输入搜索关键词").attach_diagnostic(
            &diagnostics,
            None,
            Area::Catalog,
            Step::CatalogSearch,
            Some(Source::Online),
            None,
        );
        assert!(expected_err.operation.is_none());

        let unexpected_err = CommandError::bilibili(ProviderError::Api {
            code: 99999,
            message: "SESSDATA=secret_cookie; email=user@example.com; password=hunter2".into(),
        })
        .attach_diagnostic(
            &diagnostics,
            None,
            Area::Import,
            Step::ImportRead,
            Some(Source::Imported),
            Some("BV1GJ411x7h7"),
        );
        let op = unexpected_err
            .operation
            .clone()
            .expect("unexpected error must receive diagnostic operation ID");
        let records = diagnostics
            .snapshot_filtered(String::new(), Some(op.clone()), Some(Area::Import))
            .await
            .unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].event.code.as_deref(), Some("bili_api_error"));
        assert_eq!(
            records[0].event.initial_code.as_deref(),
            Some("bili_api:99999")
        );
        let serialized = serde_json::to_string(&records).unwrap();
        assert!(!serialized.contains("SESSDATA"));
        assert!(!serialized.contains("secret_cookie"));
        assert!(!serialized.contains("user@example.com"));
        assert!(!serialized.contains("hunter2"));

        diagnostics.flush_on_exit();
        let _ = std::fs::remove_dir_all(dir);
    }
}
