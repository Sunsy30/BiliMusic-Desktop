//! Host switch for the optional native codec bridge.
//!
//! The switch is disabled by default and only selects an implementation for
//! new plugin invocations. Desktop workers are separate processes: after
//! clearing inherited variables, the host explicitly passes the startup mask
//! through the worker environment, and every invocation carries the mask
//! sampled once by the host in its private frame field. Embedded workers run in
//! the host process and sample the same-process switch at startup. Per-invocation
//! masks are still delivered through the frame, so a running invocation keeps
//! the mask it captured and a failed native call never retries through JavaScript.
//!
//! `BILIMUSIC_PLUGIN_NATIVE_CODEC` sets the initial host mask (`all`/`1`, `text`,
//! `base64`, or comma-separated names; unset/`0`/`off` is the default).

use std::sync::{
    Once,
    atomic::{AtomicU8, Ordering},
};

pub(crate) const MODE_TEXT: u8 = 1;
pub(crate) const MODE_BASE64: u8 = 2;
pub(crate) const MODE_ALL: u8 = MODE_TEXT | MODE_BASE64;
pub(crate) const ENV_MODE: &str = "BILIMUSIC_PLUGIN_NATIVE_CODEC";

static HOST_MODE: AtomicU8 = AtomicU8::new(0);
static HOST_INIT: Once = Once::new();

fn parse_mode(value: &str) -> u8 {
    let normalized = value.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "" | "0" | "off" | "false" | "none" => return 0,
        "1" | "on" | "true" | "all" => return MODE_ALL,
        _ => {}
    }
    let mut mode = 0;
    for part in normalized.split(',') {
        match part.trim() {
            "text" | "utf8" | "utf-8" => mode |= MODE_TEXT,
            "base64" => mode |= MODE_BASE64,
            "all" => mode |= MODE_ALL,
            _ => {}
        }
    }
    mode & MODE_ALL
}

/// Canonical environment value for a capability mask.
pub(crate) const fn mode_env_value(mode: u8) -> &'static str {
    match mode & MODE_ALL {
        0 => "0",
        MODE_TEXT => "text",
        MODE_BASE64 => "base64",
        _ => "text,base64",
    }
}

/// Mask a per-invocation frame value to known capability bits.
pub(crate) const fn normalize_mode(mode: u8) -> u8 {
    mode & MODE_ALL
}

fn initial_mode() -> u8 {
    std::env::var(ENV_MODE)
        .map(|value| parse_mode(&value))
        .unwrap_or(0)
}

/// Startup mask for a desktop worker process, supplied by the host environment.
pub(crate) fn env_mode() -> u8 {
    initial_mode()
}

/// Current host-side capability mask.
pub(crate) fn host_mode() -> u8 {
    HOST_INIT.call_once(|| {
        HOST_MODE.store(initial_mode(), Ordering::Release);
    });
    HOST_MODE.load(Ordering::Acquire) & MODE_ALL
}

/// Update the host switch used to stamp subsequent invocations.
pub(crate) fn set_host_mode(mode: u8) {
    HOST_INIT.call_once(|| {
        HOST_MODE.store(initial_mode(), Ordering::Release);
    });
    HOST_MODE.store(mode & MODE_ALL, Ordering::Release);
}

/// Toggle both native codec capabilities through the host switch.
pub fn set_native_codec_enabled(enabled: bool) {
    set_host_mode(if enabled { MODE_ALL } else { 0 });
}

/// Toggle the native UTF-8 and Base64 capabilities independently.
pub fn set_native_codec_capabilities(text: bool, base64: bool) {
    set_host_mode((if text { MODE_TEXT } else { 0 }) | (if base64 { MODE_BASE64 } else { 0 }));
}

/// Whether any native codec capability is currently enabled on the host.
pub fn native_codec_enabled() -> bool {
    host_mode() != 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_capability_masks_without_enabling_unknown_names() {
        assert_eq!(parse_mode(""), 0);
        assert_eq!(parse_mode("off"), 0);
        assert_eq!(parse_mode("1"), MODE_ALL);
        assert_eq!(parse_mode("text"), MODE_TEXT);
        assert_eq!(parse_mode("base64"), MODE_BASE64);
        assert_eq!(parse_mode("text, base64"), MODE_ALL);
        assert_eq!(parse_mode("unknown"), 0);
        assert_eq!(parse_mode("255"), 0);
    }

    #[test]
    fn serializes_and_normalizes_masks_for_worker_startup() {
        for mode in [0, MODE_TEXT, MODE_BASE64, MODE_ALL] {
            assert_eq!(parse_mode(mode_env_value(mode)), mode);
            assert_eq!(normalize_mode(mode), mode);
        }
        assert_eq!(normalize_mode(0xff), MODE_ALL);
        assert_eq!(mode_env_value(0xf0), "0");
    }
}
