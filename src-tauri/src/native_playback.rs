//! Mobile entry points only. The resolver and handoff transaction are driver independent.
#![cfg_attr(test, allow(unused_imports, dead_code))]
use crate::infrastructure::database::Database;
pub(crate) use crate::playback_service::*;
use serde_json::Value;
use tauri::Manager;

#[cfg(any(target_os = "android", target_os = "ios"))]
pub(crate) fn begin_transition() -> impl Fn() -> bool + Sync {
    use std::sync::atomic::{AtomicU64, Ordering};
    static GENERATION: AtomicU64 = AtomicU64::new(0);
    let captured = GENERATION.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    cancel_handoff();
    move || GENERATION.load(Ordering::SeqCst) == captured
}
pub(crate) fn record_diagnostic(app: &tauri::AppHandle, payload: &Value) {
    use crate::infrastructure::{
        database::account_session,
        diagnostics::{Area, Diagnostics, Input},
    };
    let Some(expected) = payload["accountSession"].as_str() else {
        return;
    };
    let expected_profile = payload["profile"].as_str();
    let Ok(event) = serde_json::from_value::<Input>(payload["event"].clone()) else {
        return;
    };
    if event.area != Area::Playback {
        return;
    }
    let database = app.state::<Database>();
    let Ok(connection) = database.0.lock() else {
        return;
    };
    let Ok(owner) = current_profile(app) else {
        return;
    };
    if account_session(&connection).ok().as_deref() != Some(expected)
        || expected_profile.is_some_and(|profile| profile != owner)
    {
        return;
    }
    app.state::<Diagnostics>().record(Some(owner), event);
}
