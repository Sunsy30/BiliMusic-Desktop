// Only explicit tokens may cross the diagnostics boundary. Worker errors are
// untrusted even when their message looks like an HTTP or SDK failure.
pub(crate) const SDK_CODES: &[&str] = &[
    "invalid_argument",
    "invalid_expression",
    "eval_error",
    "eval_timeout",
    "eval_result_too_large",
    "unsupported",
    "not_found",
    "permission_denied",
    "user_cancelled",
    "cancelled",
    "stale_context",
    "conflict",
    "read_only",
    "auth_required",
    "verification_required",
    "offline",
    "upstream_error",
    "rate_limited",
    "busy",
    "limit_exceeded",
    "storage_full",
    "storage_too_large",
    "blob_revision_conflict",
    "storage_migrating",
    "storage_insufficient_space",
    "timeout",
    "internal",
];

const HOST_CODES: &[&str] = &[
    "standard_runtime_hooks_owner",
    "standard_runtime_options",
    "standard_runtime_hooks_mixed",
    "standard_runtime_sentinel",
    "standard_runtime_contaminated",
    "entry_marker_invalid",
    "entry_marker_outside",
    "plugin_worker_exit",
    "plugin_safe_mode",
    "plugin_cooldown",
    "disconnected",
    "invalid_state",
    "port_in_use",
    "storage_unavailable",
    "storage_unsupported",
    "unavailable",
];

pub(crate) fn known(code: &str) -> Option<&'static str> {
    SDK_CODES
        .iter()
        .chain(HOST_CODES)
        .copied()
        .find(|&value| value == code)
}

pub(crate) fn diagnostic(code: &str) -> &'static str {
    match code {
        "timeout" => "plugin_timeout",
        "limit_exceeded" => "plugin_limit_exceeded",
        "busy" => "plugin_busy",
        _ => known(code).unwrap_or("plugin_failed"),
    }
}

pub(crate) fn safe_cause(code: &str) -> bool {
    matches!(
        code,
        "dns_failure"
            | "connect_failed"
            | "transport_error"
            | "invalid_response"
            | "response_schema"
            | "credential_store"
    ) || code
        .strip_prefix("http:")
        .is_some_and(|n| n.len() == 3 && n.parse::<u16>().is_ok_and(|v| (100..=599).contains(&v)))
}

#[cfg(test)]
mod tests {
    use super::super::PluginFailure;

    #[test]
    fn diagnostic_cause_stays_on_the_host() {
        let mut failure = PluginFailure::new("rate_limited", "busy").with_cause("http:429");
        failure.retry_at_ms = Some(123);
        let wire = serde_json::to_value(failure).unwrap();
        assert_eq!(wire["diagnosticCause"], "http:429");
        let error: PluginFailure = serde_json::from_value(wire).unwrap();
        let worker = serde_json::to_value(error.for_worker()).unwrap();
        assert!(worker.get("diagnosticCause").is_none());
        assert_eq!(worker["retryAtMs"], 123);
    }
}
