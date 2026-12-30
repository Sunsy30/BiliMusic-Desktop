//! Optional WebView2 comparison. A hidden controller must never suspend the audio owner.
#[cfg(windows)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(windows)]
static REQUEST: AtomicU64 = AtomicU64::new(0);

fn policy(level: &str, visible: bool) -> Option<(bool, bool)> {
    match level {
        "visible" => Some((visible, false)),
        "low" => Some((visible, !visible)),
        _ => None,
    }
}

#[cfg(windows)]
fn apply(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    visible: bool,
    low: bool,
    manage_memory: bool,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use windows::core::Interface;
    // SAFETY: Tauri dispatches `with_webview` on the controller's owning STA thread,
    // and `controller` is a valid borrowed COM interface pointer for the closure lifetime.
    // All COM calls check returned HRESULTs without dereferencing unvalidated raw pointers.
    unsafe {
        if !visible && controller.SetIsVisible(false).is_err() {
            return;
        }
        if manage_memory
            && let Ok(view) = controller
                .CoreWebView2()
                .and_then(|c| c.cast::<ICoreWebView2_19>())
        {
            let _ = view.SetMemoryUsageTargetLevel(if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            });
        }
        if visible {
            let _ = controller.SetIsVisible(true);
        }
    }
}

#[cfg(windows)]
pub fn transition(main: &tauri::WebviewWindow, visible: bool) {
    let level = std::env::var("BILIMUSIC_WEBVIEW2").unwrap_or_default();
    let Some((visible, low)) = policy(&level, visible) else {
        return;
    };
    let ticket = REQUEST.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
    let _ = main.with_webview(move |view| {
        if REQUEST.load(Ordering::Acquire) == ticket {
            apply(&view.controller(), visible, low, level == "low")
        }
    });
}

#[test]
fn lazy_is_default_and_recall_always_normalizes() {
    assert_eq!(policy("", false), None);
    assert_eq!(policy("visible", false), Some((false, false)));
    assert_eq!(policy("low", false), Some((false, true)));
    assert_eq!(policy("low", true), Some((true, false)));
}
