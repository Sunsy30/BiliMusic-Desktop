//! Host-managed independent lyrics window for desktop plugins.
//!
//! Plugins never receive a window handle, a URL or permission to inject
//! markup. They receive one opaque host handle bound to their running
//! instance, account, verified digest and grant revision. Every frame is
//! parsed into a closed presentation schema before the window receives it.

use super::plugin_platform::{
    DirectAdapter, DirectLease, Owner, current_account, main_window, normal_logical_context,
};
use crate::{
    floating_lyrics::{
        PLUGIN_WINDOW_LABEL_PREFIX, PluginWindowGeometry, apply_plugin_window_geometry,
        apply_plugin_window_transparency, create_plugin_lyrics_window,
    },
    infrastructure::plugins::{
        Grant, Platform, PluginRegistry, valid_stage_presentation, valid_stage_style,
    },
    plugin_runtime::PluginCall,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const PERMISSION: &str = "window.floating";
const WINDOW_TTL_MS: u64 = 10 * 60 * 1000;
const MAX_FRAME_BYTES: usize = 512 * 1024;
const MAX_WINDOWS_PER_INSTANCE: usize = 1;
const MAX_WINDOWS: usize = 8;
const SETTLE_WIDTH: u32 = 720;
const SETTLE_HEIGHT: u32 = 176;
const MIN_UPDATE_INTERVAL_MS: u64 = 200;
const MAX_STAGE_BYTES: usize = 512 * 1024;
const MAX_STAGE_ENTRIES: usize = 16;
const MAX_STAGE_EXTENSIONS: usize = 16;
const MAX_LAYOUT_WIDGETS: usize = 8;
const MAX_LAYOUT_NODES: usize = 256;
const MAX_LAYOUT_DEPTH: usize = 12;
const MAX_LAYOUT_BREAKPOINTS: usize = 6;
const MAX_CLOCK_TEXT: usize = 256;
const FRAME_EVENT: &str = "plugin-window-frame";
const STAGE_EVENT: &str = "plugin-window-stage";
const CLOCK_EVENT: &str = "plugin-window-clock";
const ACTIVITY_EVENT: &str = "plugin-window-activity";

const DIRECT_METHODS: &[&str] = &[
    "window.create",
    "window.update",
    "window.setAlwaysOnTop",
    "window.setClickThrough",
    "window.setPosition",
    "window.setTransparent",
    "window.close",
];

#[cfg(test)]
const WINDOW_FEATURES: &[&str] = &[
    "window.floating",
    "window.floating.alwaysOnTop",
    "window.floating.clickThrough",
    "window.floating.position",
    "window.floating.transparent",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowCapabilities {
    pub always_on_top: bool,
    pub click_through: bool,
    pub position: bool,
    pub transparent: bool,
}

pub(crate) fn window_capabilities(platform: Platform) -> Option<WindowCapabilities> {
    match platform {
        Platform::Macos | Platform::Windows | Platform::Linux => Some(WindowCapabilities {
            always_on_top: true,
            click_through: true,
            position: true,
            transparent: true,
        }),
        _ => None,
    }
}

#[cfg(test)]
pub(crate) fn registered_methods(platform: Platform) -> &'static [&'static str] {
    if window_capabilities(platform).is_some() {
        DIRECT_METHODS
    } else {
        &[]
    }
}

#[cfg(test)]
pub(crate) fn window_features(platform: Platform) -> &'static [&'static str] {
    if window_capabilities(platform).is_some() {
        WINDOW_FEATURES
    } else {
        &[]
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn cancelled() -> crate::plugin_runtime::PluginFailure {
    crate::plugin_runtime::PluginFailure::new("cancelled", "插件操作已取消")
}

fn internal() -> crate::plugin_runtime::PluginFailure {
    crate::plugin_runtime::PluginFailure::new("internal", "插件宿主暂时不可用")
}

fn stale_window() -> crate::plugin_runtime::PluginFailure {
    crate::plugin_runtime::PluginFailure::new("stale_context", "歌词窗口句柄已失效")
}

fn permission_denied() -> crate::plugin_runtime::PluginFailure {
    crate::plugin_runtime::PluginFailure::new("permission_denied", "此插件尚未获得窗口授权")
}

fn invalid(message: &'static str) -> crate::plugin_runtime::PluginFailure {
    crate::plugin_runtime::PluginFailure::new("invalid_argument", message)
}

fn unsupported() -> crate::plugin_runtime::PluginFailure {
    crate::plugin_runtime::PluginFailure::new("unsupported", "当前平台不支持此窗口能力")
}

fn deadline_expired(call: &PluginCall) -> bool {
    let now = tokio::time::Instant::now();
    match &call.budget {
        Some(budget) => budget.is_expired(now),
        None => call.deadline.is_some_and(|deadline| now >= deadline),
    }
}

#[derive(Clone)]
struct WindowRecord {
    handle: String,
    label: String,
    instance: String,
    plugin_id: String,
    version: String,
    digest: String,
    account: String,
    grants: Vec<Grant>,
    expires_at_ms: u64,
    frame: Value,
    light: bool,
    #[allow(dead_code)]
    always_on_top: bool,
    #[allow(dead_code)]
    click_through: bool,
    #[allow(dead_code)]
    transparent: bool,
    geometry: PluginWindowGeometry,
    last_update_ms: Option<u64>,
}

impl WindowRecord {
    fn matches_owner(&self, owner: &Owner, digest: &str, grants: &[Grant]) -> bool {
        self.instance == owner.instance
            && self.plugin_id == owner.id
            && self.version == owner.version
            && self.digest == digest
            && self.account == owner.account()
            && self.grants.as_slice() == grants
    }

    fn valid_at(&self, now: u64) -> bool {
        now < self.expires_at_ms
    }

    fn refresh(&mut self, now: u64) {
        self.expires_at_ms = now.saturating_add(WINDOW_TTL_MS);
    }
}

#[derive(Default)]
struct WindowsState {
    records: HashMap<String, WindowRecord>,
    labels: HashMap<String, String>,
    expiry_running: bool,
}

impl WindowsState {
    fn insert(&mut self, record: WindowRecord) {
        self.labels
            .insert(record.label.clone(), record.handle.clone());
        self.records.insert(record.handle.clone(), record);
    }

    fn remove_handle_with(
        &mut self,
        handle: &str,
        mut release: impl FnMut(&str),
    ) -> Option<WindowRecord> {
        let record = self.records.remove(handle)?;
        if self.labels.get(&record.label) == Some(&record.handle) {
            self.labels.remove(&record.label);
        }
        // Keep budget release ordered under the records lock: a late lease
        // validation cannot observe the record after its budget was reclaimed.
        release(&record.label);
        Some(record)
    }

    fn remove_handle(&mut self, handle: &str) -> Option<WindowRecord> {
        self.remove_handle_with(handle, super::drawing_budget::release_window)
    }

    fn remove_matching_with(
        &mut self,
        mut matches: impl FnMut(&WindowRecord) -> bool,
        mut release: impl FnMut(&str),
    ) -> Vec<WindowRecord> {
        let handles: Vec<String> = self
            .records
            .values()
            .filter(|record| matches(record))
            .map(|record| record.handle.clone())
            .collect();
        handles
            .into_iter()
            .filter_map(|handle| self.remove_handle_with(&handle, &mut release))
            .collect()
    }

    fn remove_matching(&mut self, matches: impl FnMut(&WindowRecord) -> bool) -> Vec<WindowRecord> {
        self.remove_matching_with(matches, super::drawing_budget::release_window)
    }

    fn remove_label(&mut self, label: &str) -> Option<WindowRecord> {
        let handle = self.labels.get(label)?.clone();
        self.remove_handle(&handle)
    }
}

#[derive(Clone)]
struct StoredStage {
    payload: Value,
    plugins: Vec<(String, String, Vec<Grant>)>,
}

#[derive(Default)]
struct HostPresentation {
    stage: Option<StoredStage>,
    clock: Option<Value>,
    clock_sequence: u64,
    stage_generation: u64,
}

impl HostPresentation {
    fn next_stage_generation(&mut self) -> u64 {
        self.stage_generation = self.stage_generation.wrapping_add(1);
        self.stage_generation
    }

    fn commit_stage(&mut self, generation: u64, stage: Option<StoredStage>) -> bool {
        if self.stage_generation != generation {
            return false;
        }
        self.stage = stage;
        true
    }

    fn clear_stage(&mut self) {
        self.stage = None;
        self.next_stage_generation();
    }

    fn clear(&mut self) {
        self.stage = None;
        self.clock = None;
        self.clock_sequence = 0;
        self.next_stage_generation();
    }

    fn accept_clock(&mut self, clock: Value) -> bool {
        let sequence = clock.get("sequence").and_then(Value::as_u64).unwrap_or(0);
        if sequence <= self.clock_sequence {
            return false;
        }
        self.clock_sequence = sequence;
        self.clock = Some(clock);
        true
    }
}

pub struct PluginWindows {
    state: Mutex<WindowsState>,
    host: Mutex<HostPresentation>,
    wake: tokio::sync::Notify,
}

impl Default for PluginWindows {
    fn default() -> Self {
        Self {
            state: Mutex::new(WindowsState::default()),
            host: Mutex::new(HostPresentation::default()),
            wake: tokio::sync::Notify::new(),
        }
    }
}

impl PluginWindows {
    fn now(&self) -> u64 {
        now_ms()
    }

    fn count_instance(&self, instance: &str) -> usize {
        self.state
            .lock()
            .map(|state| {
                state
                    .records
                    .values()
                    .filter(|record| record.instance == instance)
                    .count()
            })
            .unwrap_or(0)
    }

    fn snapshot_label(&self, label: &str) -> Option<WindowRecord> {
        let state = self.state.lock().ok()?;
        let handle = state.labels.get(label)?;
        state.records.get(handle).cloned()
    }

    fn remove_label(&self, label: &str) -> Option<WindowRecord> {
        self.state.lock().ok()?.remove_label(label)
    }

    fn has_records(&self) -> bool {
        self.state
            .lock()
            .map(|state| !state.records.is_empty())
            .unwrap_or(false)
    }

    fn clear_host(&self) {
        if let Ok(mut host) = self.host.lock() {
            host.clear();
        }
    }

    fn clear_host_if_empty(&self) {
        if !self.has_records() {
            self.clear_host();
        }
    }

    fn release_instance(&self, app: &AppHandle, instance: &str) {
        let removed: Vec<WindowRecord> = self
            .state
            .lock()
            .map(|mut state| state.remove_matching(|record| record.instance == instance))
            .unwrap_or_default();
        if removed.is_empty() {
            return;
        }
        for record in removed {
            close_label(app, &record.label);
        }
        self.wake.notify_one();
        self.clear_host_if_empty();
        notify_activity(app, self.has_records());
    }

    fn clear_stage_for_plugin(&self, app: &AppHandle, plugin_id: &str) -> bool {
        let changed =
            self.host
                .lock()
                .map(|mut host| {
                    let matches = host.stage.as_ref().is_some_and(|stage| {
                        stage.plugins.iter().any(|(id, _, _)| id == plugin_id)
                    });
                    if matches {
                        host.stage = None;
                    }
                    // Invalidate an in-flight stage resolution too, so a stage
                    // prepared before revocation cannot land afterwards.
                    host.next_stage_generation();
                    matches
                })
                .unwrap_or(false);
        if changed {
            emit_stage(app, self, Value::Null);
        }
        changed
    }

    fn release_plugin(&self, app: &AppHandle, plugin_id: &str) {
        let removed: Vec<WindowRecord> = self
            .state
            .lock()
            .map(|mut state| state.remove_matching(|record| record.plugin_id == plugin_id))
            .unwrap_or_default();
        for record in removed {
            close_label(app, &record.label);
        }
        self.clear_stage_for_plugin(app, plugin_id);
        self.wake.notify_one();
        self.clear_host_if_empty();
        notify_activity(app, self.has_records());
    }

    fn register_pending_record(
        &self,
        record: WindowRecord,
        owner_active: impl FnOnce() -> bool,
        is_cancelled: bool,
    ) -> Result<bool, crate::plugin_runtime::PluginFailure> {
        let mut inner = self.state.lock().map_err(|_| internal())?;
        if is_cancelled {
            return Err(cancelled());
        }
        if !owner_active() {
            return Err(stale_window());
        }
        if inner
            .records
            .values()
            .filter(|existing| existing.instance == record.instance)
            .count()
            >= MAX_WINDOWS_PER_INSTANCE
        {
            return Err(crate::plugin_runtime::PluginFailure::new(
                "conflict",
                "此插件已有打开的歌词窗口",
            ));
        }
        if inner.records.len() >= MAX_WINDOWS {
            return Err(crate::plugin_runtime::PluginFailure::new(
                "limit_exceeded",
                "同时打开的插件歌词窗口过多",
            ));
        }
        let became_active = inner.records.is_empty();
        inner.insert(record);
        Ok(became_active)
    }

    fn confirm_pending_record(
        &self,
        handle: &str,
        owner_active: impl FnOnce() -> bool,
        is_cancelled: bool,
    ) -> Result<(), crate::plugin_runtime::PluginFailure> {
        let inner = self.state.lock().map_err(|_| internal())?;
        if is_cancelled {
            return Err(cancelled());
        }
        if !owner_active() || !inner.records.contains_key(handle) {
            return Err(stale_window());
        }
        Ok(())
    }

    fn abort_pending_with(
        &self,
        handle: &str,
        label: &str,
        mut release_budget: impl FnMut(&str),
        mut close_window: impl FnMut(&str),
        mut on_activity: impl FnMut(bool),
    ) {
        let (removed, remaining) = match self.state.lock() {
            Ok(mut inner) => {
                let removed = inner.remove_handle_with(handle, &mut release_budget);
                if removed.is_none() {
                    release_budget(label);
                }
                (removed.is_some(), !inner.records.is_empty())
            }
            Err(_) => {
                release_budget(label);
                (false, false)
            }
        };
        close_window(label);
        if removed {
            self.wake.notify_one();
            self.clear_host_if_empty();
            on_activity(remaining);
        }
    }

    fn abort_pending(&self, app: &AppHandle, handle: &str, label: &str) {
        self.abort_pending_with(
            handle,
            label,
            super::drawing_budget::release_window,
            |label| close_label(app, label),
            |active| notify_activity(app, active),
        );
    }

    fn release_all_with(
        &self,
        mut release_budget: impl FnMut(&str),
        mut close_window: impl FnMut(&str),
        mut on_activity: impl FnMut(bool),
    ) {
        let removed: Vec<WindowRecord> = self
            .state
            .lock()
            .map(|mut state| state.remove_matching_with(|_| true, &mut release_budget))
            .unwrap_or_default();
        for record in &removed {
            close_window(&record.label);
        }
        self.clear_host();
        if !removed.is_empty() {
            self.wake.notify_one();
            on_activity(false);
        }
    }

    fn release_all(&self, app: &AppHandle) {
        self.release_all_with(
            super::drawing_budget::release_window,
            |label| close_label(app, label),
            |active| notify_activity(app, active),
        );
    }

    async fn recheck_authorized_with<F, Fut>(
        &self,
        is_active: F,
        mut release_budget: impl FnMut(&str),
        mut close_window: impl FnMut(&str),
        mut on_stage_cleared: impl FnMut(&[String]),
        mut on_activity: impl FnMut(bool),
    ) where
        F: Fn(String, String, Vec<Grant>) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let candidates: Vec<(String, String, String, Vec<Grant>)> = self
            .state
            .lock()
            .map(|inner| {
                inner
                    .records
                    .values()
                    .map(|record| {
                        (
                            record.handle.clone(),
                            record.plugin_id.clone(),
                            record.digest.clone(),
                            record.grants.clone(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mut stale_records = Vec::new();
        for (handle, plugin_id, digest, grants) in candidates {
            if !is_active(plugin_id.clone(), digest.clone(), grants.clone()).await {
                stale_records.push((handle, plugin_id, digest, grants));
            }
        }
        if !stale_records.is_empty() {
            let (removed_labels, remaining) = match self.state.lock() {
                Ok(mut inner) => {
                    let mut labels = Vec::new();
                    for (handle, plugin_id, digest, grants) in stale_records {
                        let matches = inner.records.get(&handle).is_some_and(|record| {
                            record.plugin_id == plugin_id
                                && record.digest == digest
                                && record.grants == grants
                        });
                        if matches
                            && let Some(record) =
                                inner.remove_handle_with(&handle, &mut release_budget)
                        {
                            labels.push(record.label);
                        }
                    }
                    (labels, !inner.records.is_empty())
                }
                Err(_) => (Vec::new(), false),
            };
            if !removed_labels.is_empty() {
                for label in removed_labels {
                    close_window(&label);
                }
                self.wake.notify_one();
                self.clear_host_if_empty();
                on_activity(remaining);
            }
        }
        let stage_snapshot = self.host.lock().ok().and_then(|mut host| {
            // Invalidate any in-flight stage resolution started before this recheck
            // so a pre-revocation stage cannot land afterwards.
            let generation = host.next_stage_generation();
            host.stage.clone().map(|stage| (generation, stage))
        });
        if let Some((generation, stored)) = stage_snapshot {
            let mut authorized = true;
            for (id, digest, grants) in stored.plugins {
                if !is_active(id, digest, grants).await {
                    authorized = false;
                    break;
                }
            }
            if !authorized {
                let cleared = self
                    .host
                    .lock()
                    .map(|mut host| {
                        if host.stage_generation == generation {
                            host.clear_stage();
                            true
                        } else {
                            false
                        }
                    })
                    .unwrap_or(false);
                if cleared {
                    let labels: Vec<String> = self
                        .state
                        .lock()
                        .map(|inner| {
                            inner
                                .records
                                .values()
                                .map(|record| record.label.clone())
                                .collect()
                        })
                        .unwrap_or_default();
                    if !labels.is_empty() {
                        on_stage_cleared(&labels);
                    }
                }
            }
        }
    }

    async fn recheck_authorized(&self, app: &AppHandle) {
        let Some(registry) = app.try_state::<PluginRegistry>() else {
            return;
        };
        let registry = registry.inner();
        self.recheck_authorized_with(
            |id, digest, grants| async move {
                registry.is_active_executable(&id, &digest, &grants).await
            },
            super::drawing_budget::release_window,
            |label| close_label(app, label),
            |labels| {
                for label in labels {
                    let _ = app.emit_to(label, STAGE_EVENT, Value::Null);
                }
            },
            |active| notify_activity(app, active),
        )
        .await;
    }

    fn with_registered_window<R>(&self, label: &str, action: impl FnOnce() -> R) -> Option<R> {
        let inner = self.state.lock().ok()?;
        let handle = inner.labels.get(label)?;
        if !inner
            .records
            .get(handle)
            .is_some_and(|record| record.label == label)
        {
            return None;
        }
        // The records lock stays held while the short synchronous callback
        // acquires the drawing budget lock, fixing lock order as
        // records -> budget without calling Tauri inside either lock.
        Some(action())
    }
}

fn notify_activity(app: &AppHandle, active: bool) {
    let _ = app.emit_to("main", ACTIVITY_EVENT, active);
}

fn emit_stage(app: &AppHandle, state: &PluginWindows, payload: Value) {
    let labels: Vec<String> = state
        .state
        .lock()
        .map(|inner| {
            inner
                .records
                .values()
                .map(|record| record.label.clone())
                .collect()
        })
        .unwrap_or_default();
    for label in labels {
        let _ = app.emit_to(&label, STAGE_EVENT, payload.clone());
    }
}

fn emit_clock(app: &AppHandle, state: &PluginWindows, payload: Value) {
    let labels: Vec<String> = state
        .state
        .lock()
        .map(|inner| {
            inner
                .records
                .values()
                .map(|record| record.label.clone())
                .collect()
        })
        .unwrap_or_default();
    for label in labels {
        let _ = app.emit_to(&label, CLOCK_EVENT, payload.clone());
    }
}

fn close_label(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.close();
    }
}

pub(crate) fn with_registered_window<R>(
    app: &AppHandle,
    label: &str,
    action: impl FnOnce() -> R,
) -> Option<R> {
    app.try_state::<PluginWindows>()?
        .with_registered_window(label, action)
}

pub(crate) fn active_count_for_instance(app: &AppHandle, instance: &str) -> usize {
    app.try_state::<PluginWindows>()
        .and_then(|state| {
            state.state.lock().ok().map(|inner| {
                inner
                    .records
                    .values()
                    .filter(|record| record.instance == instance)
                    .count()
            })
        })
        .unwrap_or(0)
}

pub(crate) fn release_instance(app: &AppHandle, instance: &str) {
    if let Some(state) = app.try_state::<PluginWindows>() {
        state.release_instance(app, instance);
    }
}

pub(crate) fn release_plugin(app: &AppHandle, plugin_id: &str) {
    if let Some(state) = app.try_state::<PluginWindows>() {
        state.release_plugin(app, plugin_id);
    }
}

pub(crate) fn release_plugin_effect(app: &AppHandle, plugin_id: &str) {
    if let Some(state) = app.try_state::<PluginWindows>() {
        state.clear_stage_for_plugin(app, plugin_id);
        state.clear_host_if_empty();
    }
}

pub(crate) fn release_all(app: &AppHandle) {
    if let Some(state) = app.try_state::<PluginWindows>() {
        state.release_all(app);
    }
}

pub(crate) async fn recheck_authorized(app: &AppHandle) {
    if let Some(state) = app.try_state::<PluginWindows>() {
        state.recheck_authorized(app).await;
    }
}

struct PendingWindowGuard<F: FnOnce()> {
    cleanup: Option<F>,
}

impl<F: FnOnce()> PendingWindowGuard<F> {
    fn new(cleanup: F) -> Self {
        Self {
            cleanup: Some(cleanup),
        }
    }

    fn disarm(&mut self) {
        self.cleanup = None;
    }
}

impl<F: FnOnce()> Drop for PendingWindowGuard<F> {
    fn drop(&mut self) {
        if let Some(cleanup) = self.cleanup.take() {
            cleanup();
        }
    }
}

fn ensure_expiry_watcher(app: &AppHandle, state: &PluginWindows) {
    let spawn = match state.state.lock() {
        Ok(mut inner) => {
            if inner.expiry_running {
                false
            } else {
                inner.expiry_running = true;
                true
            }
        }
        Err(_) => false,
    };
    if !spawn {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let outcome = {
                let Some(state) = app.try_state::<PluginWindows>() else {
                    return;
                };
                let Ok(mut inner) = state.state.lock() else {
                    return;
                };
                if inner.records.is_empty() {
                    inner.expiry_running = false;
                    return;
                }
                let now = now_ms();
                let mut expired_handles = Vec::new();
                let mut earliest = u64::MAX;
                for record in inner.records.values() {
                    if now >= record.expires_at_ms {
                        expired_handles.push(record.handle.clone());
                    } else {
                        earliest = earliest.min(record.expires_at_ms);
                    }
                }
                if !expired_handles.is_empty() {
                    let labels = expired_handles
                        .into_iter()
                        .filter_map(|handle| {
                            inner.remove_handle(&handle).map(|record| record.label)
                        })
                        .collect::<Vec<_>>();
                    let remaining = !inner.records.is_empty();
                    (labels, remaining, 0)
                } else {
                    (Vec::new(), true, earliest.saturating_sub(now).max(1))
                }
            };
            let (labels, remaining, wait) = outcome;
            if !labels.is_empty() {
                for label in labels {
                    close_label(&app, &label);
                }
                if let Some(state) = app.try_state::<PluginWindows>() {
                    state.wake.notify_one();
                    state.clear_host_if_empty();
                    notify_activity(&app, state.has_records());
                }
                if !remaining {
                    return;
                }
                continue;
            }
            let Some(state) = app.try_state::<PluginWindows>() else {
                return;
            };
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                _ = state.wake.notified() => {}
            }
        }
    });
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RectInput {
    x: i32,
    y: i32,
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenInput {
    area: String,
    position: Option<RectInput>,
    always_on_top: Option<bool>,
    click_through: Option<bool>,
    transparent: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FrameInput {
    lines: Vec<LineInput>,
    position: f64,
    id: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    rate: Option<f64>,
    playing: Option<bool>,
    bias_ms: Option<f64>,
    theme: Option<String>,
    font_size: Option<u32>,
    active_color: Option<String>,
    inactive_color: Option<String>,
    alignment: Option<String>,
    language: Option<String>,
    background: Option<bool>,
    background_tone: Option<String>,
    background_opacity: Option<u32>,
    subtitles: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LineInput {
    time_ms: u64,
    text: String,
    end_time_ms: Option<u64>,
    translation: Option<String>,
    words: Option<Vec<WordInput>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WordInput {
    text: String,
    start_time_ms: u64,
    end_time_ms: u64,
}

fn parse_handle(args: &[Value]) -> Result<String, crate::plugin_runtime::PluginFailure> {
    if args.len() != 1 {
        return Err(invalid("窗口参数数量无效"));
    }
    let Some(value) = args.first().and_then(Value::as_str) else {
        return Err(invalid("窗口句柄无效"));
    };
    if value.is_empty() || value.len() > 512 || value.contains('\0') {
        return Err(invalid("窗口句柄无效"));
    }
    Ok(value.to_owned())
}

fn parse_bool(args: &[Value]) -> Result<bool, crate::plugin_runtime::PluginFailure> {
    if args.len() != 2 {
        return Err(invalid("窗口参数数量无效"));
    }
    args.get(1)
        .and_then(Value::as_bool)
        .ok_or_else(|| invalid("窗口参数无效"))
}

fn validate_rect(
    rect: &RectInput,
) -> Result<(i32, i32, u32, u32), crate::plugin_runtime::PluginFailure> {
    if !(-100_000..=100_000).contains(&rect.x) || !(-100_000..=100_000).contains(&rect.y) {
        return Err(invalid("窗口位置超出范围"));
    }
    let width = rect.width.unwrap_or(SETTLE_WIDTH);
    let height = rect.height.unwrap_or(SETTLE_HEIGHT);
    if !(240..=1600).contains(&width) || !(120..=900).contains(&height) {
        return Err(invalid("窗口尺寸超出范围"));
    }
    Ok((rect.x, rect.y, width, height))
}

fn parse_position(
    args: &[Value],
) -> Result<(i32, i32, Option<u32>, Option<u32>), crate::plugin_runtime::PluginFailure> {
    if args.len() != 2 {
        return Err(invalid("窗口参数数量无效"));
    }
    let rect: RectInput = args
        .get(1)
        .cloned()
        .ok_or_else(|| invalid("窗口位置无效"))
        .and_then(|value| serde_json::from_value(value).map_err(|_| invalid("窗口位置无效")))?;
    validate_rect(&rect)?;
    Ok((rect.x, rect.y, rect.width, rect.height))
}

struct OpenOptions {
    geometry: Option<PluginWindowGeometry>,
    always_on_top: bool,
    click_through: bool,
    transparent: bool,
}

fn parse_open(args: &[Value]) -> Result<OpenOptions, crate::plugin_runtime::PluginFailure> {
    if args.len() != 1 {
        return Err(invalid("窗口参数数量无效"));
    }
    let Some(raw) = args.first().cloned() else {
        return Err(invalid("窗口参数无效"));
    };
    let input: OpenInput = serde_json::from_value(raw).map_err(|_| invalid("窗口参数无效"))?;
    if input.area != "floating-lyrics" {
        return Err(invalid("未授权的歌词展示区域"));
    }
    let geometry = match input.position.as_ref() {
        Some(position) => {
            let (x, y, width, height) = validate_rect(position)?;
            Some(PluginWindowGeometry {
                x,
                y,
                width,
                height,
            })
        }
        None => None,
    };
    Ok(OpenOptions {
        geometry,
        always_on_top: input.always_on_top.unwrap_or(true),
        click_through: input.click_through.unwrap_or(false),
        transparent: input.transparent.unwrap_or(true),
    })
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn bounded_text(
    value: Option<String>,
    max: usize,
    field: &'static str,
) -> Result<String, crate::plugin_runtime::PluginFailure> {
    let Some(value) = value else {
        return Ok(String::new());
    };
    if value.contains('\0') || utf16_len(&value) > max {
        return Err(invalid(field));
    }
    Ok(value)
}

fn valid_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|byte| byte.is_ascii_hexdigit())
}

fn normalized_frame(
    input: FrameInput,
    captured_at: u64,
) -> Result<(Value, bool), crate::plugin_runtime::PluginFailure> {
    if input.lines.len() > 400 {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "limit_exceeded",
            "窗口歌词行数超出上限",
        ));
    }
    if !input.position.is_finite() || !(0.0..=86_400.0).contains(&input.position) {
        return Err(invalid("窗口播放位置无效"));
    }
    let rate = input.rate.unwrap_or(1.0);
    if !rate.is_finite() || !(0.25..=4.0).contains(&rate) {
        return Err(invalid("窗口播放速率无效"));
    }
    let bias_ms = input.bias_ms.unwrap_or(0.0);
    if !bias_ms.is_finite() || !(-60_000.0..=60_000.0).contains(&bias_ms) {
        return Err(invalid("窗口偏移无效"));
    }
    let theme = match input.theme.as_deref() {
        None => "dark",
        Some("light") => "light",
        Some("dark") => "dark",
        Some(_) => return Err(invalid("窗口主题无效")),
    };
    let font_size = input.font_size.unwrap_or(28);
    if !(18..=48).contains(&font_size) {
        return Err(invalid("窗口字号无效"));
    }
    for color in [
        input.active_color.as_deref(),
        input.inactive_color.as_deref(),
    ] {
        if color.is_some_and(|value| !valid_color(value)) {
            return Err(invalid("窗口颜色无效"));
        }
    }
    let alignment = match input.alignment.as_deref() {
        None => "edges",
        Some("edges") => "edges",
        Some("center") => "center",
        Some(_) => return Err(invalid("窗口对齐方式无效")),
    };
    let language = match input.language.as_deref() {
        None => "original",
        Some("original") => "original",
        Some("translation") => "translation",
        Some("bilingual") => "bilingual",
        Some(_) => return Err(invalid("窗口语言无效")),
    };
    let background_tone = match input.background_tone.as_deref() {
        None => "auto",
        Some("auto") => "auto",
        Some("dark") => "dark",
        Some("light") => "light",
        Some(_) => return Err(invalid("窗口歌词背景明暗无效")),
    };
    let background_opacity = input.background_opacity.unwrap_or(60);
    if !(20..=85).contains(&background_opacity) {
        return Err(invalid("窗口歌词背景不透明度无效"));
    }
    let id = bounded_text(input.id, 128, "窗口标识无效")?;
    let title = bounded_text(input.title, 200, "窗口标题无效")?;
    let artist = bounded_text(input.artist, 200, "窗口歌手无效")?;
    let mut lines = Vec::with_capacity(input.lines.len());
    for line in input.lines {
        if line.time_ms > 86_400_000
            || line
                .end_time_ms
                .is_some_and(|end| end > 86_400_000 || end < line.time_ms)
        {
            return Err(invalid("窗口歌词时间无效"));
        }
        if line.text.contains('\0') || utf16_len(&line.text) > 2048 {
            return Err(invalid("窗口歌词文字无效"));
        }
        let has_translation = line.translation.is_some();
        let translation = bounded_text(line.translation, 2048, "窗口翻译文字无效")?;
        let words = match line.words {
            None => None,
            Some(words) => {
                if words.len() > 256 {
                    return Err(crate::plugin_runtime::PluginFailure::new(
                        "limit_exceeded",
                        "窗口歌词单词数量超出上限",
                    ));
                }
                let mut normalized = Vec::with_capacity(words.len());
                for word in words {
                    if word.text.contains('\0')
                        || utf16_len(&word.text) > 64
                        || word.start_time_ms > 86_400_000
                        || word.end_time_ms > 86_400_000
                        || word.end_time_ms < word.start_time_ms
                    {
                        return Err(invalid("窗口逐字歌词无效"));
                    }
                    normalized.push(json!({
                        "text": word.text,
                        "startTimeMs": word.start_time_ms,
                        "endTimeMs": word.end_time_ms,
                    }));
                }
                Some(normalized)
            }
        };
        let mut value = json!({
            "timeMs": line.time_ms,
            "text": line.text,
        });
        if let Some(end) = line.end_time_ms {
            value["endTimeMs"] = json!(end);
        }
        if has_translation {
            value["translation"] = json!(translation);
        }
        if let Some(words) = words {
            value["words"] = Value::Array(words);
        }
        lines.push(value);
    }
    lines.sort_by_key(|line| line["timeMs"].as_u64().unwrap_or(0));
    let mut frame = json!({
        "id": id,
        "title": title,
        "artist": artist,
        "lines": lines,
        "position": input.position,
        "rate": rate,
        "playing": input.playing.unwrap_or(false),
        "biasMs": bias_ms,
        "theme": theme,
        "fontSize": font_size,
        "alignment": alignment,
        "language": language,
        "background": input.background.unwrap_or(false),
        "backgroundTone": background_tone,
        "backgroundOpacity": background_opacity,
        "subtitles": input.subtitles.unwrap_or(false),
        "capturedAt": captured_at,
    });
    if let Some(color) = input.active_color {
        frame["activeColor"] = json!(color);
    }
    if let Some(color) = input.inactive_color {
        frame["inactiveColor"] = json!(color);
    }
    Ok((frame, theme == "light"))
}

fn parse_frame(
    args: &[Value],
    captured_at: u64,
) -> Result<(Value, bool), crate::plugin_runtime::PluginFailure> {
    if args.len() != 2 {
        return Err(invalid("窗口展示数据无效"));
    }
    let Some(raw) = args.get(1) else {
        return Err(invalid("窗口展示数据无效"));
    };
    let size = serde_json::to_vec(raw)
        .map_err(|_| invalid("窗口展示数据无效"))?
        .len();
    if size > MAX_FRAME_BYTES {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "limit_exceeded",
            "窗口展示数据超出大小限制",
        ));
    }
    let input: FrameInput =
        serde_json::from_value(raw.clone()).map_err(|_| invalid("窗口展示数据无效"))?;
    normalized_frame(input, captured_at)
}

fn update_allowed(last_update_ms: Option<u64>, now: u64) -> bool {
    last_update_ms.is_none_or(|last| now.saturating_sub(last) >= MIN_UPDATE_INTERVAL_MS)
}

fn deserialize_present_optional<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    match Option::<T>::deserialize(deserializer)? {
        Some(value) => Ok(Some(value)),
        None => Err(serde::de::Error::custom("optional field cannot be null")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageRequestInput {
    revision: u64,
    platform: String,
    device: String,
    reduced_motion: bool,
    entries: Vec<StageEntryInput>,
    params: Option<Map<String, Value>>,
    #[serde(default, deserialize_with = "deserialize_present_optional")]
    resolved_params: Option<Map<String, Value>>,
    layout: Option<StageLayoutInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageEntryInput {
    target: String,
    source: String,
    reference: String,
    plugin: String,
    category: String,
    id: String,
    digest: String,
    title: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageLayoutInput {
    target: String,
    source: String,
    reference: String,
    plugin: String,
    id: String,
    digest: String,
    title: Option<String>,
    #[serde(rename = "override")]
    override_root: Option<Value>,
    #[serde(rename = "overrideBreakpoints")]
    override_breakpoints: Option<Value>,
    #[serde(default)]
    widgets: Vec<StageWidgetInput>,
    #[serde(default, deserialize_with = "deserialize_present_optional")]
    presentation: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_present_optional")]
    styles: Option<Vec<StageStyleInput>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageStyleInput {
    node: String,
    part: String,
    property: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageWidgetInput {
    target: String,
    source: String,
    reference: String,
    plugin: String,
    id: String,
    digest: String,
    title: Option<String>,
}

#[derive(Default)]
struct LayoutSanitizeState {
    count: usize,
    ids: HashSet<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClockInput {
    id: String,
    session: String,
    sequence: u64,
    position: f64,
    playing: bool,
    rate: f64,
    captured_at: u64,
    duration_seconds: f64,
}

fn platform_label(value: Platform) -> &'static str {
    match value {
        Platform::Macos => "macos",
        Platform::Windows => "windows",
        Platform::Linux => "linux",
        Platform::Ios => "ios",
        Platform::Android => "android",
        Platform::Car => "car",
        Platform::Harmony => "harmony",
    }
}

fn local_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    value.len() <= 64
        && first.is_ascii_lowercase()
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

fn plugin_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    value.len() <= 128
        && first.is_ascii_lowercase()
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
}

fn valid_device(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    value.len() <= 32
        && first.is_ascii_lowercase()
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

fn stage_target(value: &str) -> bool {
    if value == "region:player.lyrics" {
        return true;
    }
    let Some(region) = value.strip_prefix("region:lyrics.") else {
        return false;
    };
    !region.is_empty() && region.len() <= 64 && local_id(&format!("a{region}"))
}

fn valid_stage_source(value: &str) -> bool {
    matches!(value, "region" | "device" | "global" | "preset" | "builtin")
}

fn valid_param_text(value: &str) -> bool {
    value.encode_utf16().count() <= 160
        && !value.contains('\0')
        && !value.contains("://")
        && !value.contains("..")
        && !value.chars().any(|character| {
            character.is_control() || matches!(character, '\\' | '/' | ':' | '<' | '>' | '{' | '}')
        })
}

fn valid_params(params: &Map<String, Value>) -> bool {
    params.len() <= 64
        && params.iter().all(|(key, value)| {
            local_id(key)
                && match value {
                    Value::Number(number) => number.as_f64().is_some_and(f64::is_finite),
                    Value::Bool(_) => true,
                    Value::String(text) => valid_param_text(text),
                    _ => false,
                }
        })
}

fn valid_region_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.split('.').count() <= 3
        && value.split('.').all(local_id)
}

fn stage_widget_target(value: &str) -> bool {
    value.strip_prefix("region:").is_some_and(valid_region_id)
}

fn layout_region_role(accept: &Value) -> Option<&'static str> {
    let roles: Vec<&str> = match accept {
        Value::String(role) => vec![role.as_str()],
        Value::Array(list) if (1..=8).contains(&list.len()) => {
            let mut roles = Vec::with_capacity(list.len());
            let mut seen = HashSet::new();
            for entry in list {
                let role = entry.as_str()?;
                if !seen.insert(role) {
                    return None;
                }
                roles.push(role);
            }
            roles
        }
        _ => return None,
    };
    let mut category: Option<&'static str> = None;
    for role in roles {
        let next = match role {
            "title" => "title",
            "text.line" | "text.word" => "lyrics",
            "text.translation" => "translation",
            "background" | "scene" | "visualizer" => "decoration",
            "widget" => "widget",
            _ => return None,
        };
        if category.is_some_and(|existing| existing != next) {
            return None;
        }
        category = Some(next);
    }
    category
}

fn normalize_layout_accept(accept: &Value) -> Option<Value> {
    layout_region_role(accept)?;
    match accept {
        Value::String(role) => Some(Value::String(role.clone())),
        Value::Array(list) => {
            let roles = list
                .iter()
                .map(|entry| entry.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()?;
            Some(Value::Array(roles.into_iter().map(Value::String).collect()))
        }
        _ => None,
    }
}

fn layout_allowed_key(node_type: &str, key: &str) -> bool {
    if matches!(
        key,
        "type"
            | "id"
            | "grow"
            | "width"
            | "height"
            | "minWidth"
            | "maxWidth"
            | "minHeight"
            | "maxHeight"
            | "safeArea"
            | "clip"
    ) {
        return true;
    }
    match node_type {
        "row" | "column" | "stack" | "grid" => matches!(
            key,
            "gap"
                | "padding"
                | "align"
                | "justify"
                | "wrap"
                | "columns"
                | "minColumnWidth"
                | "children"
        ),
        "absolute" => matches!(key, "anchor" | "children"),
        "canvas" => key == "children",
        "region" => matches!(key, "accept" | "optional" | "hidden"),
        _ => false,
    }
}

fn layout_integer(value: &Value, min: i64, max: i64) -> Option<i64> {
    let number = value.as_f64()?;
    if !number.is_finite() || number.fract() != 0.0 || number < min as f64 || number > max as f64 {
        return None;
    }
    Some(number as i64)
}

fn layout_spacing(value: &Value) -> bool {
    match value {
        Value::String(name) => matches!(name.as_str(), "none" | "small" | "medium" | "large"),
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|value| value.is_finite() && (0.0..=256.0).contains(&value)),
        _ => false,
    }
}

fn sanitize_layout_node(
    value: &Value,
    allow_widget_region: bool,
    state: &mut LayoutSanitizeState,
    depth: usize,
) -> Option<Value> {
    if depth > MAX_LAYOUT_DEPTH {
        return None;
    }
    let raw = value.as_object()?;
    state.count += 1;
    if state.count > MAX_LAYOUT_NODES {
        return None;
    }
    if raw
        .keys()
        .any(|key| matches!(key.as_str(), "__proto__" | "constructor" | "prototype"))
    {
        return None;
    }
    let node_type = raw.get("type")?.as_str()?;
    if !matches!(
        node_type,
        "row" | "column" | "stack" | "grid" | "absolute" | "canvas" | "space" | "region"
    ) {
        return None;
    }
    if raw
        .keys()
        .any(|key| !layout_allowed_key(node_type, key.as_str()))
    {
        return None;
    }
    let mut output = Map::new();
    output.insert("type".into(), Value::String(node_type.to_owned()));
    if let Some(id) = raw.get("id") {
        let id = id.as_str()?;
        if !valid_region_id(id) || !state.ids.insert(id.to_owned()) {
            return None;
        }
        output.insert("id".into(), Value::String(id.to_owned()));
    }
    if let Some(grow) = raw.get("grow") {
        let value = grow.as_f64()?;
        if !value.is_finite() || !(0.0..=12.0).contains(&value) {
            return None;
        }
        output.insert("grow".into(), grow.clone());
    }
    for key in [
        "width",
        "height",
        "minWidth",
        "maxWidth",
        "minHeight",
        "maxHeight",
    ] {
        if let Some(value) = raw.get(key) {
            layout_integer(value, 0, 10_000)?;
            output.insert(key.into(), value.clone());
        }
    }
    let min_width = output.get("minWidth").and_then(Value::as_f64);
    let max_width = output.get("maxWidth").and_then(Value::as_f64);
    if min_width.zip(max_width).is_some_and(|(min, max)| min > max) {
        return None;
    }
    let min_height = output.get("minHeight").and_then(Value::as_f64);
    let max_height = output.get("maxHeight").and_then(Value::as_f64);
    if min_height
        .zip(max_height)
        .is_some_and(|(min, max)| min > max)
    {
        return None;
    }
    for key in ["safeArea", "clip"] {
        if let Some(value) = raw.get(key) {
            if !value.is_boolean() {
                return None;
            }
            output.insert(key.into(), value.clone());
        }
    }
    if node_type == "region" {
        let role = layout_region_role(raw.get("accept")?)?;
        if role == "widget" && !allow_widget_region {
            return None;
        }
        raw.get("id").and_then(Value::as_str)?;
        output.insert(
            "accept".into(),
            normalize_layout_accept(raw.get("accept")?)?,
        );
        if let Some(optional) = raw.get("optional") {
            if !optional.is_boolean() {
                return None;
            }
            output.insert("optional".into(), optional.clone());
        }
        if let Some(hidden) = raw.get("hidden") {
            let hidden = hidden.as_bool()?;
            if hidden {
                output.insert("hidden".into(), Value::Bool(true));
            }
        }
        return Some(Value::Object(output));
    }
    if node_type == "space" {
        return Some(Value::Object(output));
    }
    if node_type == "absolute" {
        if let Some(anchor) = raw.get("anchor") {
            let anchor = anchor.as_str()?;
            if !matches!(
                anchor,
                "top-left"
                    | "top"
                    | "top-right"
                    | "left"
                    | "center"
                    | "right"
                    | "bottom-left"
                    | "bottom"
                    | "bottom-right"
            ) {
                return None;
            }
            output.insert("anchor".into(), Value::String(anchor.to_owned()));
        }
    } else if node_type != "canvas" {
        for key in ["gap", "padding"] {
            if let Some(value) = raw.get(key) {
                if !layout_spacing(value) {
                    return None;
                }
                output.insert(key.into(), value.clone());
            }
        }
        if let Some(align) = raw.get("align") {
            let align = align.as_str()?;
            if !matches!(align, "start" | "center" | "end" | "stretch") {
                return None;
            }
            output.insert("align".into(), Value::String(align.to_owned()));
        }
        if let Some(justify) = raw.get("justify") {
            let justify = justify.as_str()?;
            if !matches!(justify, "start" | "center" | "end" | "between") {
                return None;
            }
            output.insert("justify".into(), Value::String(justify.to_owned()));
        }
        if let Some(wrap) = raw.get("wrap") {
            if !wrap.is_boolean() {
                return None;
            }
            output.insert("wrap".into(), wrap.clone());
        }
        if let Some(columns) = raw.get("columns") {
            layout_integer(columns, 1, 12)?;
            output.insert("columns".into(), columns.clone());
        }
        if let Some(width) = raw.get("minColumnWidth") {
            layout_integer(width, 80, 600)?;
            output.insert("minColumnWidth".into(), width.clone());
        }
    }
    let mut children = Vec::new();
    if let Some(raw_children) = raw.get("children") {
        let list = raw_children.as_array()?;
        if list.len() > MAX_LAYOUT_NODES {
            return None;
        }
        for child in list {
            children.push(sanitize_layout_node(
                child,
                allow_widget_region,
                state,
                depth + 1,
            )?);
        }
    }
    output.insert("children".into(), Value::Array(children));
    Some(Value::Object(output))
}

fn sanitize_layout_breakpoints(
    value: Option<&Value>,
    allow_widget_region: bool,
    state: &mut LayoutSanitizeState,
) -> Result<Option<Value>, crate::plugin_runtime::PluginFailure> {
    let Some(value) = value else {
        return Ok(None);
    };
    let list = value
        .as_array()
        .ok_or_else(|| invalid("窗口布局断点无效"))?;
    if list.is_empty() || list.len() > MAX_LAYOUT_BREAKPOINTS {
        return Err(invalid("窗口布局断点无效"));
    }
    let mut widths = HashSet::new();
    let mut output = Vec::with_capacity(list.len());
    for entry in list {
        let raw = entry
            .as_object()
            .ok_or_else(|| invalid("窗口布局断点无效"))?;
        if raw
            .keys()
            .any(|key| !matches!(key.as_str(), "minWidth" | "maxWidth" | "root"))
        {
            return Err(invalid("窗口布局断点无效"));
        }
        let min_width = raw
            .get("minWidth")
            .and_then(|value| layout_integer(value, 0, 10_000))
            .ok_or_else(|| invalid("窗口布局断点无效"))?;
        if !widths.insert(min_width) {
            return Err(invalid("窗口布局断点无效"));
        }
        let mut point = Map::new();
        point.insert("minWidth".into(), json!(min_width));
        if let Some(max_width) = raw.get("maxWidth") {
            let max_width = layout_integer(max_width, min_width, 10_000)
                .ok_or_else(|| invalid("窗口布局断点无效"))?;
            point.insert("maxWidth".into(), json!(max_width));
        }
        let root = raw
            .get("root")
            .and_then(|root| sanitize_layout_node(root, allow_widget_region, state, 1))
            .ok_or_else(|| invalid("窗口布局断点无效"))?;
        point.insert("root".into(), root);
        output.push(Value::Object(point));
    }
    Ok(Some(Value::Array(output)))
}

fn breakpoint_bounds(point: &Value) -> Option<(i64, Option<i64>)> {
    let raw = point.as_object()?;
    let min_width = raw
        .get("minWidth")
        .and_then(|value| layout_integer(value, 0, 10_000))?;
    let max_width = match raw.get("maxWidth") {
        Some(value) => Some(layout_integer(value, min_width, 10_000)?),
        None => None,
    };
    Some((min_width, max_width))
}

fn collect_layout_region_roles(
    value: &Value,
    regions: &mut HashMap<String, &'static str>,
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    let raw = value.as_object().ok_or_else(|| invalid("窗口布局无效"))?;
    if raw.get("type").and_then(Value::as_str) == Some("region") {
        let id = raw
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("窗口布局区域无效"))?;
        let role = raw
            .get("accept")
            .and_then(layout_region_role)
            .ok_or_else(|| invalid("窗口布局区域无效"))?;
        if regions.insert(id.to_owned(), role).is_some() {
            return Err(invalid("窗口布局区域重复"));
        }
    }
    if let Some(children) = raw.get("children").and_then(Value::as_array) {
        for child in children {
            collect_layout_region_roles(child, regions)?;
        }
    }
    Ok(())
}

fn validate_layout_override_regions(
    value: &Value,
    allowed: &HashMap<String, &'static str>,
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    let raw = value.as_object().ok_or_else(|| invalid("窗口布局无效"))?;
    if raw.get("type").and_then(Value::as_str) == Some("region") {
        let id = raw
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("窗口布局区域无效"))?;
        let role = raw
            .get("accept")
            .and_then(layout_region_role)
            .ok_or_else(|| invalid("窗口布局区域无效"))?;
        if allowed.get(id).copied() != Some(role) {
            return Err(invalid("窗口布局区域无效"));
        }
    }
    if let Some(children) = raw.get("children").and_then(Value::as_array) {
        for child in children {
            validate_layout_override_regions(child, allowed)?;
        }
    }
    Ok(())
}

/// Resolve the authorized layout document first, then validate every override
/// against it. A root-only override keeps the legacy complete-tree semantics
/// (single tree, no breakpoints); a per-breakpoint override preserves the
/// authorized breakpoints and replaces only matching widths.
fn resolve_authorized_layout(
    document_root: &Value,
    document_breakpoints: Option<&Value>,
    override_root: Option<&Value>,
    override_breakpoints: Option<&Value>,
) -> Result<(Value, Option<Value>), crate::plugin_runtime::PluginFailure> {
    let mut original_state = LayoutSanitizeState::default();
    let original_root = sanitize_layout_node(document_root, true, &mut original_state, 1)
        .ok_or_else(|| invalid("窗口布局无效"))?;
    let original_breakpoints =
        sanitize_layout_breakpoints(document_breakpoints, true, &mut original_state)?;
    if override_root.is_none() && override_breakpoints.is_none() {
        return Ok((original_root, original_breakpoints));
    }
    let mut override_state = LayoutSanitizeState::default();
    let override_root = match override_root {
        Some(root) => Some(
            sanitize_layout_node(root, true, &mut override_state, 1)
                .ok_or_else(|| invalid("窗口布局无效"))?,
        ),
        None => None,
    };
    let override_breakpoints =
        sanitize_layout_breakpoints(override_breakpoints, true, &mut override_state)?;
    let Some(replacement_points) = override_breakpoints.as_ref().and_then(Value::as_array) else {
        let Some(root) = override_root else {
            return Ok((original_root, original_breakpoints));
        };
        let mut authorized = HashMap::new();
        collect_layout_region_roles(&original_root, &mut authorized)?;
        if let Some(list) = original_breakpoints.as_ref().and_then(Value::as_array) {
            for point in list {
                let point_root = point
                    .get("root")
                    .ok_or_else(|| invalid("窗口布局断点无效"))?;
                collect_layout_region_roles(point_root, &mut authorized)?;
            }
        }
        validate_layout_override_regions(&root, &authorized)?;
        return Ok((root, None));
    };
    let original_points = original_breakpoints
        .as_ref()
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("窗口布局断点无效"))?;
    if replacement_points.len() > original_points.len() {
        return Err(invalid("窗口布局断点无效"));
    }
    let root = match override_root {
        Some(root) => {
            let mut root_regions = HashMap::new();
            collect_layout_region_roles(&original_root, &mut root_regions)?;
            validate_layout_override_regions(&root, &root_regions)?;
            root
        }
        None => original_root,
    };
    let mut bounds = Vec::with_capacity(original_points.len());
    let mut point_regions = Vec::with_capacity(original_points.len());
    for point in original_points {
        let bound = breakpoint_bounds(point).ok_or_else(|| invalid("窗口布局断点无效"))?;
        let point_root = point
            .get("root")
            .ok_or_else(|| invalid("窗口布局断点无效"))?;
        let mut regions = HashMap::new();
        collect_layout_region_roles(point_root, &mut regions)?;
        bounds.push(bound);
        point_regions.push(regions);
    }
    let mut used = HashSet::new();
    let mut replacements = HashMap::new();
    for point in replacement_points {
        let bound = breakpoint_bounds(point).ok_or_else(|| invalid("窗口布局断点无效"))?;
        let index = bounds
            .iter()
            .position(|candidate| *candidate == bound)
            .ok_or_else(|| invalid("窗口布局断点无效"))?;
        if !used.insert(index) {
            return Err(invalid("窗口布局断点无效"));
        }
        let point_root = point
            .get("root")
            .ok_or_else(|| invalid("窗口布局断点无效"))?;
        validate_layout_override_regions(point_root, &point_regions[index])?;
        replacements.insert(index, point_root.clone());
    }
    let final_points: Vec<Value> = original_points
        .iter()
        .enumerate()
        .map(|(index, point)| {
            let mut point = point.clone();
            if let Some(root) = replacements.get(&index) {
                point["root"] = root.clone();
            }
            point
        })
        .collect();
    let mut final_state = LayoutSanitizeState::default();
    let final_root = sanitize_layout_node(&root, true, &mut final_state, 1)
        .ok_or_else(|| invalid("窗口布局无效"))?;
    let final_points = Value::Array(final_points);
    let final_breakpoints =
        sanitize_layout_breakpoints(Some(&final_points), true, &mut final_state)?;
    Ok((final_root, final_breakpoints))
}

fn collect_layout_regions(
    value: &Value,
    regions: &mut HashMap<String, &'static str>,
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    let raw = value.as_object().ok_or_else(|| invalid("窗口布局无效"))?;
    if raw.get("hidden").and_then(Value::as_bool) == Some(true) {
        return Ok(());
    }
    if raw.get("type").and_then(Value::as_str) == Some("region") {
        let id = raw
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("窗口布局区域无效"))?;
        let role = raw
            .get("accept")
            .and_then(layout_region_role)
            .ok_or_else(|| invalid("窗口布局区域无效"))?;
        if regions.insert(id.to_owned(), role).is_some() {
            return Err(invalid("窗口布局区域重复"));
        }
    }
    if let Some(children) = raw.get("children").and_then(Value::as_array) {
        for child in children {
            collect_layout_regions(child, regions)?;
        }
    }
    Ok(())
}

fn validate_stage_layout_input(
    layout: &StageLayoutInput,
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    if layout.target != "layout:floating-lyrics"
        || !valid_stage_source(&layout.source)
        || !plugin_id(&layout.plugin)
        || !local_id(&layout.id)
        || !(1..=128).contains(&layout.digest.len())
        || layout.digest.contains('\0')
        || layout.reference != format!("{}/layouts/{}", layout.plugin, layout.id)
        || layout
            .title
            .as_deref()
            .is_some_and(|title| title.contains('\0') || utf16_len(title) > 200)
        || layout.widgets.len() > MAX_LAYOUT_WIDGETS
    {
        return Err(invalid("窗口布局无效"));
    }
    let mut targets = HashSet::new();
    for widget in &layout.widgets {
        if !stage_widget_target(&widget.target)
            || !valid_stage_source(&widget.source)
            || !plugin_id(&widget.plugin)
            || !local_id(&widget.id)
            || !(1..=128).contains(&widget.digest.len())
            || widget.digest.contains('\0')
            || widget.reference != format!("{}/widgets/{}", widget.plugin, widget.id)
            || widget
                .title
                .as_deref()
                .is_some_and(|title| title.contains('\0') || utf16_len(title) > 200)
            || !targets.insert(widget.target.as_str())
        {
            return Err(invalid("窗口小组件无效"));
        }
    }
    let mut state = LayoutSanitizeState::default();
    if let Some(root) = &layout.override_root {
        sanitize_layout_node(root, true, &mut state, 1).ok_or_else(|| invalid("窗口布局无效"))?;
    }
    if let Some(breakpoints) = &layout.override_breakpoints {
        sanitize_layout_breakpoints(Some(breakpoints), true, &mut state)?;
    }
    if let Some(styles) = &layout.styles {
        if styles.len() > 128 {
            return Err(invalid("窗口布局样式无效"));
        }
        for style in styles {
            if !valid_stage_style(&style.node, &style.part, &style.property, &style.value) {
                return Err(invalid("窗口布局样式无效"));
            }
        }
    }
    if let Some(presentation) = &layout.presentation
        && !valid_stage_presentation(presentation)
    {
        return Err(invalid("窗口布局样式无效"));
    }
    Ok(())
}

fn document_surface_allows(document: &Value, surface: &str) -> bool {
    document
        .get("surface")
        .and_then(Value::as_str)
        .is_some_and(|value| value == surface)
        || document
            .get("surfaces")
            .and_then(Value::as_array)
            .is_some_and(|list| list.iter().any(|value| value.as_str() == Some(surface)))
}

fn add_stage_plugin(
    plugins: &mut Vec<(String, String, Vec<Grant>)>,
    id: &str,
    digest: &str,
    grants: &[Grant],
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    if let Some((_, existing_digest, existing_grants)) =
        plugins.iter().find(|(plugin_id, _, _)| plugin_id == id)
    {
        if existing_digest != digest || existing_grants.as_slice() != grants {
            return Err(stale_window());
        }
        return Ok(());
    }
    plugins.push((id.to_owned(), digest.to_owned(), grants.to_vec()));
    Ok(())
}

fn parse_stage_request(
    value: &Value,
) -> Result<StageRequestInput, crate::plugin_runtime::PluginFailure> {
    let size = serde_json::to_vec(value)
        .map_err(|_| invalid("窗口舞台数据无效"))?
        .len();
    if size > MAX_STAGE_BYTES {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "limit_exceeded",
            "窗口舞台数据超出大小限制",
        ));
    }
    let input: StageRequestInput =
        serde_json::from_value(value.clone()).map_err(|_| invalid("窗口舞台数据无效"))?;
    if input.platform != platform_label(platform()) || !valid_device(&input.device) {
        return Err(invalid("窗口舞台平台无效"));
    }
    if input.entries.len() > MAX_STAGE_ENTRIES {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "limit_exceeded",
            "窗口舞台效果数量超出上限",
        ));
    }
    if let Some(params) = &input.params
        && !valid_params(params)
    {
        return Err(invalid("窗口舞台参数无效"));
    }
    let mut targets = HashSet::new();
    for entry in &input.entries {
        if !stage_target(&entry.target)
            || !valid_stage_source(&entry.source)
            || entry.category != "effects"
            || !plugin_id(&entry.plugin)
            || !local_id(&entry.id)
            || !(1..=128).contains(&entry.digest.len())
            || entry.digest.contains('\0')
            || entry.reference != format!("{}/effects/{}", entry.plugin, entry.id)
            || entry
                .title
                .as_deref()
                .is_some_and(|title| title.contains('\0') || utf16_len(title) > 200)
            || !targets.insert(entry.target.as_str())
        {
            return Err(invalid("窗口舞台效果无效"));
        }
    }
    if let Some(resolved) = &input.resolved_params {
        if resolved.len() > MAX_STAGE_ENTRIES {
            return Err(crate::plugin_runtime::PluginFailure::new(
                "limit_exceeded",
                "窗口舞台参数数量超出上限",
            ));
        }
        for (target, params) in resolved {
            let Some(params) = params.as_object() else {
                return Err(invalid("窗口舞台参数无效"));
            };
            if !stage_target(target) || !targets.contains(target.as_str()) || !valid_params(params)
            {
                return Err(invalid("窗口舞台参数无效"));
            }
        }
    }
    if let Some(layout) = &input.layout {
        validate_stage_layout_input(layout)?;
    }
    Ok(input)
}

fn stage_resolved_params(
    reduced_motion: bool,
    resolved: Option<Map<String, Value>>,
) -> Option<Map<String, Value>> {
    if reduced_motion {
        return None;
    }
    resolved.filter(|params| !params.is_empty())
}

fn parse_clock_input(value: &Value) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let input: ClockInput =
        serde_json::from_value(value.clone()).map_err(|_| invalid("窗口播放时钟无效"))?;
    if input.id.contains('\0')
        || input.session.contains('\0')
        || utf16_len(&input.id) > MAX_CLOCK_TEXT
        || utf16_len(&input.session) > MAX_CLOCK_TEXT
        || input.sequence == 0
        || !input.position.is_finite()
        || !(0.0..=86_400.0).contains(&input.position)
        || !input.rate.is_finite()
        || !(0.25..=4.0).contains(&input.rate)
        || !input.duration_seconds.is_finite()
        || !(0.0..=86_400.0).contains(&input.duration_seconds)
        || input.captured_at > 9_007_199_254_740_000
    {
        return Err(invalid("窗口播放时钟无效"));
    }
    Ok(json!({
        "id": input.id,
        "session": input.session,
        "sequence": input.sequence,
        "position": input.position,
        "playing": input.playing,
        "rate": input.rate,
        "capturedAt": input.captured_at,
        "durationSeconds": input.duration_seconds,
    }))
}

fn document_platform_allows(document: &Value, platform: &str) -> bool {
    match document.get("platforms") {
        None => true,
        Some(Value::Array(platforms)) => platforms
            .iter()
            .any(|value| value.as_str() == Some(platform)),
        Some(_) => false,
    }
}

async fn resolve_layout_request(
    registry: &PluginRegistry,
    input: &StageLayoutInput,
    platform: Platform,
    platform_name: &str,
    plugins: &mut Vec<(String, String, Vec<Grant>)>,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let plugin = registry
        .active_executable(&input.plugin)
        .await
        .ok_or_else(stale_window)?;
    if plugin.digest != input.digest || !plugin.manifest.platforms.contains(&platform) {
        return Err(stale_window());
    }
    let document = plugin
        .resolved_visual_document("layouts", &input.id)
        .ok_or_else(stale_window)?;
    if document.get("schema").and_then(Value::as_u64) != Some(1)
        || document.get("surface").and_then(Value::as_str) != Some("floating-lyrics")
        || !document_platform_allows(&document, platform_name)
    {
        return Err(stale_window());
    }
    add_stage_plugin(plugins, &plugin.manifest.id, &plugin.digest, &plugin.grants)?;
    let document_root = document
        .get("root")
        .ok_or_else(|| invalid("窗口布局无效"))?;
    let (root, breakpoints) = resolve_authorized_layout(
        document_root,
        document.get("breakpoints"),
        input.override_root.as_ref(),
        input.override_breakpoints.as_ref(),
    )?;
    let mut regions = HashMap::new();
    collect_layout_regions(&root, &mut regions)?;
    if let Some(list) = breakpoints.as_ref().and_then(Value::as_array) {
        for point in list {
            if let Some(point_root) = point.get("root") {
                collect_layout_regions(point_root, &mut regions)?;
            }
        }
    }
    if regions.is_empty() {
        return Err(invalid("窗口布局没有只读展示区域"));
    }
    let mut widgets = Vec::new();
    for widget in &input.widgets {
        let Some(region_id) = widget.target.strip_prefix("region:") else {
            return Err(invalid("窗口小组件区域无效"));
        };
        if regions.get(region_id).copied() != Some("widget") {
            return Err(invalid("窗口小组件区域无效"));
        }
        let Some(widget_plugin) = registry.active_executable(&widget.plugin).await else {
            continue;
        };
        if widget_plugin.digest != widget.digest
            || !widget_plugin.manifest.platforms.contains(&platform)
        {
            continue;
        }
        let Some(document) = widget_plugin.visual_document("widgets", &widget.id) else {
            continue;
        };
        if document.get("schema").and_then(Value::as_u64) != Some(1)
            || !document_surface_allows(&document, "floating-lyrics")
            || !document_platform_allows(&document, platform_name)
        {
            continue;
        }
        let Some(accessible_name) = document.get("accessibleName").and_then(Value::as_str) else {
            continue;
        };
        if accessible_name.is_empty()
            || accessible_name.contains('\0')
            || utf16_len(accessible_name) > 160
        {
            continue;
        }
        let Some(widget_root) = document.get("root") else {
            continue;
        };
        let mut widget_state = LayoutSanitizeState::default();
        let Some(widget_root) = sanitize_layout_node(widget_root, false, &mut widget_state, 1)
        else {
            continue;
        };
        add_stage_plugin(
            plugins,
            &widget_plugin.manifest.id,
            &widget_plugin.digest,
            &widget_plugin.grants,
        )?;
        widgets.push(json!({
            "target": widget.target,
            "source": widget.source,
            "reference": widget.reference,
            "plugin": widget_plugin.manifest.id,
            "id": widget.id,
            "digest": widget_plugin.digest,
            "accessibleName": accessible_name,
            "root": widget_root,
        }));
    }
    let mut layout = json!({
        "target": "layout:floating-lyrics",
        "source": input.source,
        "reference": input.reference,
        "plugin": plugin.manifest.id,
        "id": input.id,
        "digest": plugin.digest,
        "root": root,
        "widgets": widgets,
    });
    if let Some(breakpoints) = breakpoints {
        layout["breakpoints"] = breakpoints;
    }
    if let Some(presentation) = &input.presentation {
        layout["presentation"] = presentation.clone();
    }
    if let Some(styles) = &input.styles
        && !styles.is_empty()
    {
        layout["styles"] = json!(styles);
    }
    Ok(layout)
}

async fn resolve_stage_request(
    registry: &PluginRegistry,
    input: StageRequestInput,
) -> Result<StoredStage, crate::plugin_runtime::PluginFailure> {
    let platform = platform();
    let platform_name = platform_label(platform);
    let mut entries = Vec::with_capacity(input.entries.len());
    let mut extensions = Vec::new();
    let mut plugins: Vec<(String, String, Vec<Grant>)> = Vec::new();
    let mut extension_plugins = HashSet::new();
    if !input.reduced_motion {
        for entry in &input.entries {
            let plugin = registry
                .active_executable(&entry.plugin)
                .await
                .ok_or_else(stale_window)?;
            if plugin.digest != entry.digest || !plugin.manifest.platforms.contains(&platform) {
                return Err(stale_window());
            }
            let document = plugin
                .visual_document("effects", &entry.id)
                .ok_or_else(stale_window)?;
            if !document_platform_allows(&document, platform_name) {
                return Err(stale_window());
            }
            let title = plugin
                .manifest
                .contributes
                .get("effects")
                .and_then(Value::as_array)
                .and_then(|items| {
                    items
                        .iter()
                        .find(|item| item.get("id").and_then(Value::as_str) == Some(&entry.id))
                })
                .and_then(|item| item.get("title").and_then(Value::as_str))
                .map(str::to_owned)
                .or_else(|| entry.title.clone());
            if extension_plugins.insert(plugin.manifest.id.clone()) {
                let manifest = serde_json::to_value(&plugin.manifest).map_err(|_| internal())?;
                let grants = plugin.grants.clone();
                plugins.push((
                    plugin.manifest.id.clone(),
                    plugin.digest.clone(),
                    grants.clone(),
                ));
                extensions.push(json!({
                    "manifest": manifest,
                    "grants": grants,
                    "digest": plugin.digest,
                }));
            } else if !plugins
                .iter()
                .any(|(id, digest, _)| *id == plugin.manifest.id && *digest == plugin.digest)
            {
                return Err(stale_window());
            }
            let mut value = json!({
                "target": entry.target,
                "kind": "plugin",
                "source": entry.source,
                "reference": entry.reference,
                "plugin": plugin.manifest.id,
                "category": "effects",
                "id": entry.id,
                "digest": plugin.digest,
                "document": document,
            });
            if let Some(title) = title {
                value["title"] = json!(title);
            }
            entries.push(value);
        }
    }
    let layout_payload = if let Some(layout) = input.layout.as_ref() {
        Some(resolve_layout_request(registry, layout, platform, platform_name, &mut plugins).await?)
    } else {
        None
    };
    if extensions.len() > MAX_STAGE_EXTENSIONS {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "limit_exceeded",
            "窗口舞台扩展数量超出上限",
        ));
    }
    let mut payload = json!({
        "revision": input.revision,
        "platform": input.platform,
        "device": input.device,
        "reducedMotion": input.reduced_motion,
        "entries": entries,
        "extensions": extensions,
    });
    if let Some(layout) = layout_payload {
        payload["layout"] = layout;
    }
    if let Some(params) = input.params
        && !params.is_empty()
    {
        payload["params"] = Value::Object(params);
    }
    if let Some(resolved) = stage_resolved_params(input.reduced_motion, input.resolved_params) {
        payload["resolvedParams"] = Value::Object(resolved);
    }
    let size = serde_json::to_vec(&payload).map_err(|_| internal())?.len();
    if size > MAX_STAGE_BYTES {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "limit_exceeded",
            "窗口舞台数据超出大小限制",
        ));
    }
    Ok(StoredStage { payload, plugins })
}

async fn stage_authorized(app: &AppHandle, stage: &StoredStage) -> bool {
    let registry = app.state::<PluginRegistry>();
    for (id, digest, grants) in &stage.plugins {
        if !registry.is_active_executable(id, digest, grants).await {
            return false;
        }
    }
    true
}

async fn verify_owner(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    if !normal_logical_context(call) || !owner.is_active() {
        return Err(stale_window());
    }
    if !owner.grants().iter().any(|grant| grant.name == PERMISSION) {
        return Err(permission_denied());
    }
    if *call.cancelled.borrow() {
        return Err(cancelled());
    }
    if deadline_expired(call) {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "timeout",
            "插件请求超时",
        ));
    }
    let (digest, _) = owner.storage_identity();
    let registry = app.state::<PluginRegistry>();
    let authorized = owner.authority_active(app)
        && registry.executable_release_authorized(&owner.id, &owner.version, digest)
        && !registry.executable_revoked(&owner.id, &owner.version);
    if !authorized || current_account(app)? != owner.account() {
        return Err(stale_window());
    }
    if !owner.is_current(app).await? {
        return Err(stale_window());
    }
    Ok(())
}

fn authorize_record(
    app: &AppHandle,
    state: &PluginWindows,
    owner: &Owner,
    handle: &str,
    now: u64,
) -> Result<WindowRecord, crate::plugin_runtime::PluginFailure> {
    let (digest, grants) = owner.storage_identity();
    let mut inner = state.state.lock().map_err(|_| internal())?;
    let Some(record) = inner.records.get(handle).cloned() else {
        return Err(stale_window());
    };
    if !record.matches_owner(owner, digest, grants) {
        return Err(stale_window());
    }
    if !record.valid_at(now) {
        let expired = inner.remove_handle(handle);
        drop(inner);
        if let Some(expired) = expired {
            close_label(app, &expired.label);
            state.wake.notify_one();
            state.clear_host_if_empty();
            notify_activity(app, state.has_records());
        }
        return Err(stale_window());
    }
    Ok(record)
}

async fn authorize_current(
    app: &AppHandle,
    state: &PluginWindows,
    owner: &Owner,
    handle: &str,
) -> Result<(WindowRecord, u64), crate::plugin_runtime::PluginFailure> {
    let now = state.now();
    let _ = authorize_record(app, state, owner, handle, now)?;
    if !owner.is_current(app).await? {
        return Err(stale_window());
    }
    let now = state.now();
    let record = authorize_record(app, state, owner, handle, now)?;
    Ok((record, now))
}

fn refresh_record(
    state: &PluginWindows,
    handle: &str,
    mutate: impl FnOnce(&mut WindowRecord),
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    let mut inner = state.state.lock().map_err(|_| internal())?;
    let Some(record) = inner.records.get_mut(handle) else {
        return Err(stale_window());
    };
    mutate(record);
    Ok(())
}

async fn create_window(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let input = parse_open(&call.args)?;
    let state = app.state::<PluginWindows>();
    let now = state.now();
    if state.count_instance(&owner.instance) >= MAX_WINDOWS_PER_INSTANCE {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "conflict",
            "此插件已有打开的歌词窗口",
        ));
    }
    let total = state.state.lock().map_err(|_| internal())?.records.len();
    if total >= MAX_WINDOWS {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "limit_exceeded",
            "同时打开的插件歌词窗口过多",
        ));
    }
    let (digest, _) = owner.storage_identity();
    let id = uuid::Uuid::new_v4();
    let handle = id.to_string();
    let label = format!("{PLUGIN_WINDOW_LABEL_PREFIX}{}", id.simple());
    let requested = input.geometry;
    let width = requested.map_or(SETTLE_WIDTH, |geometry| geometry.width);
    let height = requested.map_or(SETTLE_HEIGHT, |geometry| geometry.height);
    let position = requested.map(|geometry| (geometry.x, geometry.y));
    let (window, applied_geometry) = match create_plugin_lyrics_window(
        app,
        &label,
        width,
        height,
        position,
        input.always_on_top,
        input.click_through,
        input.transparent,
    ) {
        Ok(window) => window,
        Err(_) => {
            super::drawing_budget::release_window(&label);
            return Err(internal());
        }
    };
    let guard_app = app.clone();
    let guard_handle = handle.clone();
    let guard_label = label.clone();
    let mut pending_guard = PendingWindowGuard::new(move || {
        if let Some(windows) = guard_app.try_state::<PluginWindows>() {
            windows.abort_pending(&guard_app, &guard_handle, &guard_label);
        } else {
            super::drawing_budget::release_window(&guard_label);
            close_label(&guard_app, &guard_label);
        }
    });
    let light = false;
    let frame = json!({
        "id": "",
        "title": "",
        "artist": "",
        "lines": [],
        "position": 0.0,
        "rate": 1.0,
        "playing": false,
        "biasMs": 0.0,
        "theme": "dark",
        "fontSize": 28,
        "alignment": "edges",
        "language": "original",
        "subtitles": false,
        "capturedAt": now,
    });
    let record = WindowRecord {
        handle: handle.clone(),
        label: label.clone(),
        instance: owner.instance.clone(),
        plugin_id: owner.id.clone(),
        version: owner.version.clone(),
        digest: digest.to_owned(),
        account: owner.account().to_owned(),
        grants: owner.grants().to_vec(),
        expires_at_ms: now.saturating_add(WINDOW_TTL_MS),
        frame,
        light,
        always_on_top: input.always_on_top,
        click_through: input.click_through,
        transparent: input.transparent,
        geometry: applied_geometry,
        last_update_ms: None,
    };
    let became_active =
        state.register_pending_record(record, || owner.is_active(), *call.cancelled.borrow())?;
    ensure_expiry_watcher(app, &state);
    let event_app = app.clone();
    let event_label = label.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed)
            && let Some(state) = event_app.try_state::<PluginWindows>()
        {
            let removed = state.remove_label(&event_label);
            if removed.is_some() {
                state.wake.notify_one();
                state.clear_host_if_empty();
                notify_activity(&event_app, state.has_records());
            }
        }
    });
    if !owner.is_current(app).await? {
        state.release_instance(app, &owner.instance);
        return Err(stale_window());
    }
    state.confirm_pending_record(&handle, || owner.is_active(), *call.cancelled.borrow())?;
    if window.show().is_err() {
        return Err(internal());
    }
    state.confirm_pending_record(&handle, || owner.is_active(), *call.cancelled.borrow())?;
    if became_active {
        notify_activity(app, true);
    }
    pending_guard.disarm();
    Ok(Value::String(handle))
}

async fn update_window(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let handle = parse_handle(&call.args)?;
    let state = app.state::<PluginWindows>();
    let (record, now) = authorize_current(app, &state, owner, &handle).await?;
    if !update_allowed(record.last_update_ms, now) {
        return Err(crate::plugin_runtime::PluginFailure::new(
            "rate_limited",
            "窗口更新过于频繁",
        ));
    }
    let (frame, light) = parse_frame(&call.args, now)?;
    if !owner.is_current(app).await? {
        return Err(stale_window());
    }
    let (digest, grants) = owner.storage_identity();
    let expired_label = {
        let mut inner = state.state.lock().map_err(|_| internal())?;
        let Some(record) = inner.records.get(&handle) else {
            return Err(stale_window());
        };
        if !record.matches_owner(owner, digest, grants) {
            return Err(stale_window());
        }
        let now = state.now();
        if !record.valid_at(now) {
            if let Some(record) = inner.remove_handle(&handle) {
                Some(record.label)
            } else {
                None
            }
        } else {
            None
        }
    };
    if expired_label.is_some() {
        if let Some(label) = expired_label {
            close_label(app, &label);
        }
        state.wake.notify_one();
        state.clear_host_if_empty();
        notify_activity(app, state.has_records());
        return Err(stale_window());
    }
    let (label, transparent) = {
        let mut inner = state.state.lock().map_err(|_| internal())?;
        let Some(record) = inner.records.get_mut(&handle) else {
            return Err(stale_window());
        };
        let now = state.now();
        if !update_allowed(record.last_update_ms, now) {
            return Err(crate::plugin_runtime::PluginFailure::new(
                "rate_limited",
                "窗口更新过于频繁",
            ));
        }
        let packet = crate::floating_lyrics::lyric_packet(&mut record.frame, frame)
            .map_err(|_| internal())?;
        record.light = light;
        record.last_update_ms = Some(now);
        record.refresh(now);
        app.emit_to(&record.label, FRAME_EVENT, packet)
            .map_err(|_| internal())?;
        (record.label.clone(), record.transparent)
    };
    if !transparent && let Some(window) = app.get_webview_window(&label) {
        let _ = apply_plugin_window_transparency(&window, false, light);
    }
    Ok(Value::Null)
}

async fn set_always_on_top(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let handle = parse_handle(&call.args)?;
    let enabled = parse_bool(&call.args)?;
    let state = app.state::<PluginWindows>();
    let (record, now) = authorize_current(app, &state, owner, &handle).await?;
    if window_capabilities(platform()).is_none() {
        return Err(unsupported());
    }
    let window = app
        .get_webview_window(&record.label)
        .ok_or_else(stale_window)?;
    window.set_always_on_top(enabled).map_err(|_| internal())?;
    refresh_record(&state, &handle, |record| {
        record.always_on_top = enabled;
        record.refresh(now);
    })?;
    Ok(Value::Null)
}

async fn set_click_through(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let handle = parse_handle(&call.args)?;
    let enabled = parse_bool(&call.args)?;
    let state = app.state::<PluginWindows>();
    let (record, now) = authorize_current(app, &state, owner, &handle).await?;
    if window_capabilities(platform()).is_none() {
        return Err(unsupported());
    }
    let window = app
        .get_webview_window(&record.label)
        .ok_or_else(stale_window)?;
    window
        .set_ignore_cursor_events(enabled)
        .and_then(|_| window.set_resizable(!enabled))
        .map_err(|_| internal())?;
    refresh_record(&state, &handle, |record| {
        record.click_through = enabled;
        record.refresh(now);
    })?;
    Ok(Value::Null)
}

async fn set_position(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let handle = parse_handle(&call.args)?;
    let (x, y, width, height) = parse_position(&call.args)?;
    let state = app.state::<PluginWindows>();
    let (record, now) = authorize_current(app, &state, owner, &handle).await?;
    if window_capabilities(platform()).is_none() {
        return Err(unsupported());
    }
    let window = app
        .get_webview_window(&record.label)
        .ok_or_else(stale_window)?;
    let geometry = apply_plugin_window_geometry(
        &window,
        PluginWindowGeometry {
            x,
            y,
            width: width.unwrap_or(record.geometry.width),
            height: height.unwrap_or(record.geometry.height),
        },
    )
    .map_err(|_| internal())?;
    refresh_record(&state, &handle, |record| {
        record.geometry = geometry;
        record.refresh(now);
    })?;
    Ok(Value::Null)
}

async fn set_transparent(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let handle = parse_handle(&call.args)?;
    let enabled = parse_bool(&call.args)?;
    let state = app.state::<PluginWindows>();
    let (record, now) = authorize_current(app, &state, owner, &handle).await?;
    if window_capabilities(platform()).is_none() {
        return Err(unsupported());
    }
    let window = app
        .get_webview_window(&record.label)
        .ok_or_else(stale_window)?;
    apply_plugin_window_transparency(&window, enabled, record.light).map_err(|_| internal())?;
    refresh_record(&state, &handle, |record| {
        record.transparent = enabled;
        record.refresh(now);
    })?;
    Ok(Value::Null)
}

async fn close_window(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let handle = parse_handle(&call.args)?;
    let state = app.state::<PluginWindows>();
    let (record, _) = authorize_current(app, &state, owner, &handle).await?;
    let removed = state
        .state
        .lock()
        .map_err(|_| internal())?
        .remove_handle(&handle);
    if removed.is_none() {
        return Err(stale_window());
    }
    state.wake.notify_one();
    state.clear_host_if_empty();
    notify_activity(app, state.has_records());
    close_label(app, &record.label);
    Ok(Value::Null)
}

fn platform() -> Platform {
    #[cfg(target_os = "macos")]
    {
        Platform::Macos
    }
    #[cfg(target_os = "windows")]
    {
        Platform::Windows
    }
    #[cfg(target_os = "linux")]
    {
        Platform::Linux
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Platform::Ios
    }
}

async fn handle(
    app: AppHandle,
    owner: Arc<Owner>,
    call: PluginCall,
    lease: DirectLease,
) -> Result<Value, crate::plugin_runtime::PluginFailure> {
    let _lease = lease;
    verify_owner(&app, &owner, &call).await?;
    let is_create = call.method == "window.create";
    let result = match call.method.as_str() {
        "window.create" => create_window(&app, &owner, &call).await,
        "window.update" => update_window(&app, &owner, &call).await,
        "window.setAlwaysOnTop" => set_always_on_top(&app, &owner, &call).await,
        "window.setClickThrough" => set_click_through(&app, &owner, &call).await,
        "window.setPosition" => set_position(&app, &owner, &call).await,
        "window.setTransparent" => set_transparent(&app, &owner, &call).await,
        "window.close" => close_window(&app, &owner, &call).await,
        _ => Err(unsupported()),
    }?;
    // `window.create` already confirms `owner.is_current` under its RAII drop
    // guard before showing the window and disarming, so no post-disarm `.await`
    // can cancel and leak the window.
    if !is_create && !owner.is_current(&app).await? {
        app.state::<PluginWindows>()
            .release_instance(&app, &owner.instance);
        return Err(stale_window());
    }
    Ok(result)
}

pub(super) fn direct_adapter() -> DirectAdapter {
    DirectAdapter::new(
        DIRECT_METHODS,
        Arc::new(|app, owner, call, lease| {
            Box::pin(async move { handle(app, owner, call, lease).await })
        }),
    )
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_window_host_stage(
    window: WebviewWindow,
    state: tauri::State<'_, PluginWindows>,
    registry: tauri::State<'_, PluginRegistry>,
    stage: Value,
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    main_window(&window)?;
    let app = window.app_handle();
    if stage.is_null() {
        {
            let _records = state.state.lock().map_err(|_| internal())?;
            state.host.lock().map_err(|_| internal())?.clear_stage();
        }
        emit_stage(app, &state, Value::Null);
        return Ok(());
    }
    let input = parse_stage_request(&stage)?;
    let generation = {
        let records = state.state.lock().map_err(|_| internal())?;
        if records.records.is_empty() {
            return Ok(());
        }
        state
            .host
            .lock()
            .map_err(|_| internal())?
            .next_stage_generation()
    };
    match resolve_stage_request(&registry, input).await {
        Ok(stored) => {
            let payload = stored.payload.clone();
            let committed = {
                let records = state.state.lock().map_err(|_| internal())?;
                !records.records.is_empty()
                    && state
                        .host
                        .lock()
                        .map_err(|_| internal())?
                        .commit_stage(generation, Some(stored))
            };
            if committed {
                emit_stage(app, &state, payload);
            }
            Ok(())
        }
        Err(error) => {
            let committed = {
                let records = state.state.lock().map_err(|_| internal())?;
                !records.records.is_empty()
                    && state
                        .host
                        .lock()
                        .map_err(|_| internal())?
                        .commit_stage(generation, None)
            };
            if committed {
                emit_stage(app, &state, Value::Null);
            }
            Err(error)
        }
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn plugin_window_host_clock(
    window: WebviewWindow,
    state: tauri::State<'_, PluginWindows>,
    clock: Value,
) -> Result<(), crate::plugin_runtime::PluginFailure> {
    main_window(&window)?;
    let parsed = parse_clock_input(&clock)?;
    let accepted = {
        let records = state.state.lock().map_err(|_| internal())?;
        !records.records.is_empty()
            && state
                .host
                .lock()
                .map_err(|_| internal())?
                .accept_clock(parsed.clone())
    };
    if accepted {
        emit_clock(window.app_handle(), &state, parsed);
    }
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn plugin_window_activity(
    window: WebviewWindow,
    state: tauri::State<'_, PluginWindows>,
) -> Result<bool, crate::plugin_runtime::PluginFailure> {
    main_window(&window)?;
    Ok(state.has_records())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_window_snapshot(
    window: WebviewWindow,
    state: tauri::State<'_, PluginWindows>,
    registry: tauri::State<'_, PluginRegistry>,
) -> Result<Value, String> {
    let label = window.label().to_owned();
    if !label.starts_with(PLUGIN_WINDOW_LABEL_PREFIX) {
        return Err("无效的插件歌词窗口".into());
    }
    let app = window.app_handle().clone();
    let Some(record) = state.snapshot_label(&label) else {
        let _ = window.close();
        return Err("无效的插件歌词窗口".into());
    };
    let now = state.now();
    let account = current_account(&app).map_err(|_| "会话已变更".to_string())?;
    let active = account == record.account
        && record.valid_at(now)
        && registry
            .is_active_executable(&record.plugin_id, &record.digest, &record.grants)
            .await;
    if !active {
        if state.remove_label(&label).is_some() {
            state.wake.notify_one();
            state.clear_host_if_empty();
            notify_activity(&app, state.has_records());
        }
        let _ = window.close();
        return Err("插件歌词窗口会话已过期".into());
    }
    let still_current = current_account(&app).is_ok_and(|current| current == record.account)
        && state.snapshot_label(&label).is_some_and(|current| {
            current.handle == record.handle
                && current.account == record.account
                && current.digest == record.digest
                && current.grants == record.grants
                && current.valid_at(state.now())
        });
    if !still_current {
        if state.remove_label(&label).is_some() {
            state.wake.notify_one();
            state.clear_host_if_empty();
            notify_activity(&app, state.has_records());
        }
        let _ = window.close();
        return Err("插件歌词窗口会话已过期".into());
    }
    let stage_candidate = state.host.lock().ok().and_then(|host| host.stage.clone());
    let clock_candidate = state
        .host
        .lock()
        .ok()
        .and_then(|host| host.clock.clone())
        .unwrap_or(Value::Null);
    let stage_payload = match stage_candidate {
        Some(stored) => {
            if stage_authorized(&app, &stored).await {
                Some(stored.payload)
            } else {
                if let Ok(mut host) = state.host.lock() {
                    host.clear_stage();
                }
                emit_stage(&app, &state, Value::Null);
                None
            }
        }
        None => None,
    };
    let still_valid = state.snapshot_label(&label).is_some_and(|current| {
        current.handle == record.handle && current.account == record.account
    });
    if !still_valid {
        let _ = window.close();
        return Err("插件歌词窗口会话已过期".into());
    }
    let mut response = record.frame;
    if let Some(object) = response.as_object_mut() {
        object.insert("stage".into(), stage_payload.unwrap_or(Value::Null));
        object.insert("clock".into(), clock_candidate);
    }
    Ok(response)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn plugin_window_close(
    window: WebviewWindow,
    state: tauri::State<'_, PluginWindows>,
) -> Result<(), String> {
    let label = window.label().to_owned();
    if !label.starts_with(PLUGIN_WINDOW_LABEL_PREFIX) {
        return Err("无效的插件歌词窗口".into());
    }
    let removed = state.remove_label(&label);
    if removed.is_some() {
        state.wake.notify_one();
        state.clear_host_if_empty();
        notify_activity(window.app_handle(), state.has_records());
    }
    window.close().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::Platform;

    fn frame(value: Value) -> Result<(Value, bool), crate::plugin_runtime::PluginFailure> {
        parse_frame(&[json!(null), value], 1234)
    }

    #[test]
    fn platform_registration_is_desktop_only() {
        for platform in [Platform::Macos, Platform::Windows, Platform::Linux] {
            assert_eq!(registered_methods(platform), DIRECT_METHODS);
            assert_eq!(
                window_capabilities(platform),
                Some(WindowCapabilities {
                    always_on_top: true,
                    click_through: true,
                    position: true,
                    transparent: true,
                })
            );
            assert_eq!(window_features(platform), WINDOW_FEATURES);
        }
        for platform in [
            Platform::Ios,
            Platform::Android,
            Platform::Car,
            Platform::Harmony,
        ] {
            assert!(registered_methods(platform).is_empty());
            assert!(window_capabilities(platform).is_none());
            assert!(window_features(platform).is_empty());
        }
    }

    #[test]
    fn frame_schema_rejects_external_urls_and_unbounded_input() {
        let valid = json!({
            "lines": [
                {"timeMs": 2000, "text": "b"},
                {"timeMs": 1000, "text": "a", "endTimeMs": 2000, "translation": "A", "words": [{"text": "a", "startTimeMs": 1000, "endTimeMs": 1500}]}
            ],
            "position": 1.5,
            "id": "track",
            "title": "song",
            "theme": "light",
            "activeColor": "#AABBCC"
        });
        let (normalized, light) = frame(valid).unwrap();
        assert!(light);
        assert_eq!(normalized["capturedAt"], json!(1234));
        assert_eq!(normalized["lines"][0]["timeMs"], json!(1000));
        assert_eq!(normalized["lines"][1]["timeMs"], json!(2000));
        assert_eq!(normalized["alignment"], json!("edges"));
        assert_eq!(normalized["language"], json!("original"));
        assert_eq!(normalized["rate"], json!(1.0));

        for rejected in [
            json!({"lines": [], "position": 0, "url": "https://example.com/a.html"}),
            json!({"lines": [{"timeMs": 0, "text": "a", "src": "https://example.com"}], "position": 0}),
            json!({"lines": [{"timeMs": 0, "text": "a", "words": [{"text": "a", "startTimeMs": 2, "endTimeMs": 1}]}], "position": 0}),
            json!({"lines": [{"timeMs": 0, "text": "a"}], "position": 0, "theme": "system"}),
            json!({"lines": [{"timeMs": 0, "text": "a"}], "position": 0, "activeColor": "red"}),
            json!({"lines": [], "position": -1}),
            json!({"lines": (0..401).map(|index| json!({"timeMs": index, "text": "a"})).collect::<Vec<_>>(), "position": 0}),
        ] {
            let error = frame(rejected).unwrap_err();
            assert!(
                matches!(error.code.as_str(), "invalid_argument" | "limit_exceeded"),
                "{}",
                error.code
            );
        }
    }

    #[test]
    fn frame_schema_validates_floating_background_settings() {
        let (normalized, _) = frame(json!({
            "lines": [],
            "position": 0,
            "background": true,
            "backgroundTone": "light",
            "backgroundOpacity": 72
        }))
        .unwrap();
        assert_eq!(normalized["background"], json!(true));
        assert_eq!(normalized["backgroundTone"], json!("light"));
        assert_eq!(normalized["backgroundOpacity"], json!(72));
        let (defaults, _) = frame(json!({"lines": [], "position": 0})).unwrap();
        assert_eq!(defaults["background"], json!(false));
        assert_eq!(defaults["backgroundTone"], json!("auto"));
        assert_eq!(defaults["backgroundOpacity"], json!(60));
        for rejected in [
            json!({"lines": [], "position": 0, "backgroundTone": "system"}),
            json!({"lines": [], "position": 0, "backgroundOpacity": 19}),
            json!({"lines": [], "position": 0, "backgroundOpacity": 86}),
        ] {
            let error = frame(rejected).unwrap_err();
            assert_eq!(error.code, "invalid_argument");
        }
    }

    #[test]
    fn handle_records_are_bound_to_owner_session_grants_and_expiry() {
        let grants = vec![Grant {
            name: PERMISSION.into(),
            scope: None,
        }];
        let record = WindowRecord {
            handle: "h1".into(),
            label: "plugin-lyrics-h1".into(),
            instance: "instance-a".into(),
            plugin_id: "author.plugin".into(),
            version: "1.0.0".into(),
            digest: "digest".into(),
            account: "account-a".into(),
            grants: grants.clone(),
            expires_at_ms: 1_000,
            frame: Value::Null,
            light: false,
            always_on_top: true,
            click_through: false,
            transparent: true,
            geometry: PluginWindowGeometry {
                x: 0,
                y: 0,
                width: 720,
                height: 176,
            },
            last_update_ms: None,
        };
        assert!(record.valid_at(999));
        assert!(!record.valid_at(1_000));
        assert_eq!(record.geometry.width, 720);
        let mut state = WindowsState::default();
        state.insert(record);
        assert_eq!(
            state.labels.get("plugin-lyrics-h1").map(String::as_str),
            Some("h1")
        );
        assert!(state.remove_label("plugin-lyrics-h1").is_some());
        assert!(state.records.is_empty());
        assert!(state.labels.is_empty());
    }

    #[test]
    fn owner_binding_rejects_cross_session_digest_and_grant_changes() {
        let grants = vec![Grant {
            name: PERMISSION.into(),
            scope: None,
        }];
        let owner = Owner::test_fixture(
            "author.plugin",
            "1.0.0",
            "digest",
            "account-a",
            grants.clone(),
            u64::MAX,
            u64::MAX,
        );
        let record = WindowRecord {
            handle: "h1".into(),
            label: "plugin-lyrics-h1".into(),
            instance: owner.instance.clone(),
            plugin_id: owner.id.clone(),
            version: owner.version.clone(),
            digest: "digest".into(),
            account: owner.account().to_owned(),
            grants: grants.clone(),
            expires_at_ms: 1_000,
            frame: Value::Null,
            light: false,
            always_on_top: true,
            click_through: false,
            transparent: true,
            geometry: PluginWindowGeometry {
                x: 0,
                y: 0,
                width: 720,
                height: 176,
            },
            last_update_ms: None,
        };
        assert!(record.matches_owner(&owner, "digest", &grants));
        assert!(!record.matches_owner(&owner, "other-digest", &grants));
        assert!(!record.matches_owner(&owner, "digest", &[]));
        let other_session = Owner::test_fixture(
            "author.plugin",
            "1.0.0",
            "digest",
            "account-b",
            grants.clone(),
            u64::MAX,
            u64::MAX,
        );
        assert!(!record.matches_owner(&other_session, "digest", &grants));
    }

    #[test]
    fn open_inputs_and_positions_reject_unlisted_areas_and_bad_geometry() {
        let valid = parse_open(&[json!({"area": "floating-lyrics", "position": {"x": 10, "y": 20, "width": 720, "height": 176}, "alwaysOnTop": false, "clickThrough": true, "transparent": false})]).unwrap();
        assert_eq!(valid.geometry.map(|geometry| geometry.width), Some(720));
        assert!(!valid.always_on_top);
        assert!(valid.click_through);
        assert!(!valid.transparent);
        assert!(parse_open(&[json!({"area": "https://example.com"})]).is_err());
        assert!(parse_open(&[json!({"area": "floating-lyrics", "position": {"x": 0, "y": 0, "width": 10, "height": 10}})]).is_err());
        assert!(
            parse_open(&[json!({"area": "floating-lyrics", "url": "https://example.com"})])
                .is_err()
        );
        assert!(
            parse_position(&[
                Value::Null,
                json!({"x": 0, "y": 0, "width": 240, "height": 120})
            ])
            .is_ok()
        );
        assert!(parse_position(&[Value::Null, json!({"x": 100001, "y": 0})]).is_err());
    }

    #[test]
    fn update_rate_limit_bounds_high_frequency_window_frames() {
        assert!(update_allowed(None, 1_000));
        assert!(!update_allowed(Some(1_000), 1_199));
        assert!(update_allowed(Some(1_000), 1_200));
        assert!(update_allowed(Some(1_000), 5_000));
    }

    #[test]
    fn stage_request_is_closed_bounded_and_target_limited() {
        let platform = platform_label(platform()).to_owned();
        let valid = json!({
            "revision": 3,
            "platform": platform,
            "device": "desktop",
            "reducedMotion": false,
            "entries": [{
                "target": "region:lyrics.vertical",
                "source": "preset",
                "reference": "test.stage/effects/vertical-columns",
                "plugin": "test.stage",
                "category": "effects",
                "id": "vertical-columns",
                "digest": "digest-a",
                "title": "竖排"
            }],
            "params": {"accent": "#51dbea", "speed": 1.25}
        });
        assert!(parse_stage_request(&valid).is_ok());
        for invalid in [
            json!({"revision": 1, "platform": platform, "device": "desktop", "reducedMotion": false, "entries": [], "url": "https://example.com"}),
            json!({"revision": 1, "platform": "android", "device": "desktop", "reducedMotion": false, "entries": []}),
            json!({"revision": 1, "platform": platform, "device": "Desktop!", "reducedMotion": false, "entries": []}),
            json!({"revision": 1, "platform": platform, "device": "desktop", "reducedMotion": false, "entries": [{"target": "region:lyrics.vertical", "source": "preset", "reference": "test.stage/effects/vertical-columns", "plugin": "test.stage", "category": "effects", "id": "vertical-columns", "digest": "d"}], "params": {"accent": "https://example.com"}}),
            json!({"revision": 1, "platform": platform, "device": "desktop", "reducedMotion": false, "entries": [{"target": "region:other", "source": "preset", "reference": "test.stage/effects/a", "plugin": "test.stage", "category": "effects", "id": "a", "digest": "d"}]}),
            json!({"revision": 1, "platform": platform, "device": "desktop", "reducedMotion": false, "entries": [{"target": "region:lyrics.bilingual", "source": "preset", "reference": "test.stage/effects/a", "plugin": "test.stage", "category": "effects", "id": "a", "digest": "d"}, {"target": "region:lyrics.bilingual", "source": "preset", "reference": "test.other/effects/a", "plugin": "test.other", "category": "effects", "id": "a", "digest": "d"}]}),
        ] {
            assert!(parse_stage_request(&invalid).is_err());
        }
    }

    #[test]
    fn stage_request_accepts_only_readonly_floating_layouts() {
        let platform = platform_label(platform()).to_owned();
        let layout_root = json!({
            "type": "column",
            "gap": "small",
            "children": [
                {"type": "region", "id": "lyrics.title", "accept": "title"},
                {"type": "region", "id": "lyrics.content", "accept": ["text.line", "text.word"]},
                {"type": "region", "id": "lyrics.translation", "accept": "text.translation", "optional": true, "hidden": true},
                {"type": "region", "id": "lyrics.background", "accept": ["background", "scene", "visualizer"], "optional": true},
                {"type": "region", "id": "lyrics.accessory", "accept": "widget", "optional": true}
            ]
        });
        let valid = json!({
            "revision": 3,
            "platform": platform,
            "device": "desktop",
            "reducedMotion": false,
            "entries": [],
            "layout": {
                "target": "layout:floating-lyrics",
                "source": "global",
                "reference": "test.layout/layouts/floating",
                "plugin": "test.layout",
                "id": "floating",
                "digest": "digest-a",
                "widgets": [{
                    "target": "region:lyrics.accessory",
                    "source": "preset",
                    "reference": "test.layout/widgets/lyrics-badge",
                    "plugin": "test.layout",
                    "id": "lyrics-badge",
                    "digest": "digest-a"
                }],
                "override": layout_root
            }
        });
        let parsed = parse_stage_request(&valid).unwrap();
        assert_eq!(parsed.layout.unwrap().widgets.len(), 1);
        let mut state = LayoutSanitizeState::default();
        let sanitized = sanitize_layout_node(&layout_root, true, &mut state, 1).unwrap();
        assert_eq!(sanitized["children"][4]["accept"], json!("widget"));
        assert_eq!(
            sanitized["children"][1]["accept"],
            json!(["text.line", "text.word"])
        );
        assert_eq!(sanitized["children"][2]["hidden"], json!(true));
        assert_eq!(sanitized["children"][2]["optional"], json!(true));
        let mut visible_regions = HashMap::new();
        collect_layout_regions(&sanitized, &mut visible_regions).unwrap();
        assert!(!visible_regions.contains_key("lyrics.translation"));
        assert!(visible_regions.contains_key("lyrics.title"));
        assert!(visible_regions.contains_key("lyrics.accessory"));
        let hidden_only = json!({"type": "column", "children": [{"type": "region", "id": "lyrics.title", "accept": "title", "hidden": true}]});
        let hidden_only_clean =
            sanitize_layout_node(&hidden_only, true, &mut LayoutSanitizeState::default(), 1)
                .unwrap();
        let mut no_regions = HashMap::new();
        collect_layout_regions(&hidden_only_clean, &mut no_regions).unwrap();
        assert!(no_regions.is_empty());

        let control_root = json!({"type": "column", "children": [{"type": "region", "id": "lyrics.control", "accept": "control"}]});
        let required_root = json!({"type": "column", "children": [{"type": "region", "id": "lyrics.control", "accept": "title", "requiredAction": "playPause"}]});
        let component_root = json!({"type": "column", "children": [{"type": "component", "ref": "host/controls/playPause"}]});
        let dom_root = json!({"type": "column", "children": [{"type": "region", "id": "lyrics.title", "accept": "title", "html": "<div>unsafe</div>", "style": "position:fixed"}]});
        let action_root = json!({"type": "column", "children": [{"type": "region", "id": "lyrics.title", "accept": "title", "action": "player.toggle"}]});
        let hidden_bad_root = json!({"type": "column", "children": [{"type": "region", "id": "lyrics.title", "accept": "title", "hidden": "yes"}]});
        let widget_root = json!({"type": "column", "children": [{"type": "region", "id": "lyrics.accessory", "accept": "widget"}]});
        for invalid_root in [
            control_root,
            required_root,
            component_root,
            dom_root,
            action_root,
            hidden_bad_root,
        ] {
            let invalid = json!({
                "revision": 3,
                "platform": platform,
                "device": "desktop",
                "reducedMotion": false,
                "entries": [],
                "layout": {
                    "target": "layout:floating-lyrics",
                    "source": "global",
                    "reference": "test.layout/layouts/floating",
                    "plugin": "test.layout",
                    "id": "floating",
                    "digest": "digest-a",
                    "widgets": [],
                    "override": invalid_root
                }
            });
            assert!(parse_stage_request(&invalid).is_err());
        }
        for invalid in [
            json!({"target": "layout:player", "source": "global", "reference": "test.layout/layouts/player", "plugin": "test.layout", "id": "player", "digest": "d", "widgets": []}),
            json!({"target": "layout:floating-lyrics", "source": "global", "reference": "test.layout/layouts/floating", "plugin": "test.layout", "id": "floating", "digest": "d", "html": "<div>unsafe</div>", "widgets": []}),
            json!({"target": "layout:floating-lyrics", "source": "global", "reference": "test.layout/layouts/floating", "plugin": "test.layout", "id": "floating", "digest": "d", "gestures": [{"action": "player.toggle"}], "widgets": []}),
            json!({"target": "layout:floating-lyrics", "source": "global", "reference": "test.layout/layouts/floating", "plugin": "test.layout", "id": "floating", "digest": "d", "widgets": [{"target": "region:lyrics.accessory", "source": "preset", "reference": "test.layout/widgets/lyrics-badge", "plugin": "test.layout", "id": "lyrics-badge", "digest": "d", "script": "alert(1)"}]}),
            json!({"target": "layout:floating-lyrics", "source": "global", "reference": "test.layout/layouts/floating", "plugin": "test.layout", "id": "floating", "digest": "d", "widgets": [{"target": "region:lyrics.accessory", "source": "preset", "reference": "test.layout/widgets/lyrics-badge", "plugin": "test.layout", "id": "lyrics-badge", "digest": "d"}, {"target": "region:lyrics.accessory", "source": "preset", "reference": "test.layout/widgets/lyrics-badge", "plugin": "test.layout", "id": "lyrics-badge", "digest": "d"}]}),
        ] {
            let invalid = json!({
                "revision": 3,
                "platform": platform,
                "device": "desktop",
                "reducedMotion": false,
                "entries": [],
                "layout": invalid
            });
            assert!(parse_stage_request(&invalid).is_err());
        }
        assert!(
            sanitize_layout_node(&widget_root, false, &mut LayoutSanitizeState::default(), 1)
                .is_none()
        );
        assert!(document_surface_allows(
            &json!({"surface": "floating-lyrics"}),
            "floating-lyrics"
        ));
        assert!(document_surface_allows(
            &json!({"surfaces": ["floating-lyrics"]}),
            "floating-lyrics"
        ));
        assert!(!document_surface_allows(
            &json!({"surfaces": ["mini-player"]}),
            "floating-lyrics"
        ));

        let unique_breakpoints = json!([{
            "minWidth": 600,
            "root": {
                "type": "column",
                "children": [{"type": "region", "id": "lyrics.wide_content", "accept": ["text.line", "text.word"]}]
            }
        }]);
        let with_breakpoints = json!({
            "revision": 3,
            "platform": platform,
            "device": "desktop",
            "reducedMotion": false,
            "entries": [],
            "layout": {
                "target": "layout:floating-lyrics",
                "source": "global",
                "reference": "test.layout/layouts/floating",
                "plugin": "test.layout",
                "id": "floating",
                "digest": "digest-a",
                "widgets": [],
                "override": layout_root,
                "overrideBreakpoints": unique_breakpoints
            }
        });
        assert!(parse_stage_request(&with_breakpoints).is_ok());
        for invalid_points in [
            json!([{
                "minWidth": 600,
                "root": {"type": "column", "children": [{"type": "region", "id": "lyrics.wide_content", "accept": "control"}]}
            }]),
            json!([{
                "minWidth": 600,
                "root": {"type": "column", "children": [{"type": "region", "id": "lyrics.wide_content", "accept": "text.line", "script": "alert(1)"}]}
            }]),
            json!([{
                "minWidth": 600,
                "root": {"type": "column", "children": [{"type": "region", "id": "lyrics.content", "accept": "text.line"}]}
            }]),
            json!([]),
        ] {
            let invalid = json!({
                "revision": 3,
                "platform": platform,
                "device": "desktop",
                "reducedMotion": false,
                "entries": [],
                "layout": {
                    "target": "layout:floating-lyrics",
                    "source": "global",
                    "reference": "test.layout/layouts/floating",
                    "plugin": "test.layout",
                    "id": "floating",
                    "digest": "digest-a",
                    "widgets": [],
                    "override": layout_root,
                    "overrideBreakpoints": invalid_points
                }
            });
            assert!(parse_stage_request(&invalid).is_err());
        }
    }

    fn stage_request_platform() -> String {
        platform_label(platform()).to_owned()
    }

    fn stage_layout_fixture(styles: Option<Value>, presentation: Option<Value>) -> Value {
        let mut layout = json!({
            "target": "layout:floating-lyrics",
            "source": "preset",
            "reference": "test.layout/layouts/floating",
            "plugin": "test.layout",
            "id": "floating",
            "digest": "digest-a",
            "widgets": []
        });
        if let Some(styles) = styles {
            layout["styles"] = styles;
        }
        if let Some(presentation) = presentation {
            layout["presentation"] = presentation;
        }
        layout
    }

    fn stage_request_fixture(
        platform: &str,
        entries: Value,
        resolved: Option<Value>,
        layout: Option<Value>,
    ) -> Value {
        let mut request = json!({
            "revision": 3,
            "platform": platform,
            "device": "desktop",
            "reducedMotion": false,
            "entries": entries
        });
        if let Some(resolved) = resolved {
            request["resolvedParams"] = resolved;
        }
        if let Some(layout) = layout {
            request["layout"] = layout;
        }
        request
    }

    fn stage_effect_entry(target: &str) -> Value {
        json!({
            "target": target,
            "source": "preset",
            "reference": "test.stage/effects/vertical-columns",
            "plugin": "test.stage",
            "category": "effects",
            "id": "vertical-columns",
            "digest": "digest-a",
            "title": "竖排"
        })
    }

    #[test]
    fn stage_request_deserializes_r50_resolved_params_styles_and_presentation() {
        let platform = stage_request_platform();
        let styles = json!([
            {"node": "root", "part": "heading.primary", "property": "color", "value": "#00ff00"},
            {"node": "lyrics.content", "part": "lyrics.currentText", "property": "background", "value": "linear-gradient(90deg, var(--layout-face), #ccc)"},
            {"node": "surface", "part": "surface", "property": "background", "value": "#000000"}
        ]);
        let presentation = json!({
            "rules": [
                {"part": "surface", "set": {"background": "linear-gradient(90deg, var(--layout-face), #ccc)"}},
                {"part": "heading.primary", "node": "heading_primary", "minWidth": 600, "set": {"color": "#abcdef", "font-size": "14px"}},
                {"part": "lyrics.currentText", "node": "lyrics_content", "maxHeight": 900, "set": {"color": "#ffffff"}}
            ],
            "navigation": {
                "display": "nav.display",
                "input": "nav.input",
                "axis": "rotate",
                "heading": "nav.heading",
                "label": "歌词 3",
                "initial": "lyrics",
                "rows": 3,
                "step": 0.4,
                "pages": {
                    "lyrics": {"menu": "queue"},
                    "queue": {"select": "confirm", "menu": "back"}
                }
            }
        });
        let request = stage_request_fixture(
            &platform,
            json!([stage_effect_entry("region:lyrics.vertical")]),
            Some(json!({
                "region:lyrics.vertical": {
                    "accent": "#51dbea",
                    "speed": 1.25,
                    "enabled": true,
                    "label": ""
                }
            })),
            Some(stage_layout_fixture(
                Some(styles.clone()),
                Some(presentation.clone()),
            )),
        );
        let parsed = parse_stage_request(&request).unwrap();
        let resolved = parsed
            .resolved_params
            .expect("resolvedParams is deserialized");
        let vertical = resolved
            .get("region:lyrics.vertical")
            .and_then(Value::as_object)
            .expect("authorized target keeps its resolved params");
        assert_eq!(vertical.get("accent").cloned(), Some(json!("#51dbea")));
        assert_eq!(vertical.get("speed").cloned(), Some(json!(1.25)));
        assert_eq!(vertical.get("enabled").cloned(), Some(json!(true)));
        assert_eq!(vertical.get("label").cloned(), Some(json!("")));

        let layout = parsed.layout.expect("layout is deserialized");
        let parsed_styles = layout.styles.expect("styles are deserialized");
        assert_eq!(parsed_styles.len(), 3);
        assert_eq!(parsed_styles[0].node.as_str(), "root");
        assert_eq!(parsed_styles[0].part.as_str(), "heading.primary");
        assert_eq!(parsed_styles[0].property.as_str(), "color");
        assert_eq!(parsed_styles[0].value.as_str(), "#00ff00");
        assert_eq!(parsed_styles[1].part.as_str(), "lyrics.currentText");
        assert_eq!(parsed_styles[2].part.as_str(), "surface");
        assert_eq!(
            serde_json::to_value(&parsed_styles[0]).unwrap(),
            styles[0].clone()
        );
        assert_eq!(layout.presentation, Some(presentation));

        // Legacy requests without the R50 fields keep the old shape.
        let legacy = parse_stage_request(&stage_request_fixture(
            &platform,
            json!([stage_effect_entry("region:lyrics.vertical")]),
            None,
            None,
        ))
        .unwrap();
        assert!(legacy.resolved_params.is_none());
        assert!(legacy.layout.is_none());
        let legacy_layout = parse_stage_request(&stage_request_fixture(
            &platform,
            json!([]),
            None,
            Some(stage_layout_fixture(None, None)),
        ))
        .unwrap()
        .layout
        .unwrap();
        assert!(legacy_layout.styles.is_none());
        assert!(legacy_layout.presentation.is_none());
    }

    #[test]
    fn stage_request_validates_r50_resolved_params_targets_values_and_limits() {
        let platform = stage_request_platform();
        let base = || {
            stage_request_fixture(
                &platform,
                json!([stage_effect_entry("region:lyrics.vertical")]),
                None,
                None,
            )
        };

        // The full 16-target budget is accepted when every target is authorized.
        let mut entries = Vec::new();
        let mut resolved = Map::new();
        for index in 0..MAX_STAGE_ENTRIES {
            let target = format!("region:lyrics.effect_{index}");
            let id = format!("effect_{index}");
            entries.push(json!({
                "target": target,
                "source": "preset",
                "reference": format!("test.stage/effects/{id}"),
                "plugin": "test.stage",
                "category": "effects",
                "id": id,
                "digest": "digest-a"
            }));
            resolved.insert(target, json!({"speed": index as f64}));
        }
        let bounded = stage_request_fixture(
            &platform,
            Value::Array(entries),
            Some(Value::Object(resolved.clone())),
            None,
        );
        let parsed = parse_stage_request(&bounded).unwrap();
        assert_eq!(
            parsed.resolved_params.expect("resolved params").len(),
            MAX_STAGE_ENTRIES
        );

        let mut over_limit = resolved;
        over_limit.insert("region:lyrics.effect_16".into(), json!({"speed": 1.0}));
        let request = stage_request_fixture(
            &platform,
            json!([stage_effect_entry("region:lyrics.vertical")]),
            Some(Value::Object(over_limit)),
            None,
        );
        let error = parse_stage_request(&request)
            .err()
            .expect("resolvedParams target count over limit");
        assert_eq!(error.code.as_str(), "limit_exceeded");

        let mut too_many_params = Map::new();
        for index in 0..65 {
            too_many_params.insert(format!("key_{index}"), json!(index));
        }
        let invalid_values = vec![
            json!({"region:lyrics.ghost": {"speed": 1.0}}),
            json!({"region:lyrics.vertical.extra": {"speed": 1.0}}),
            json!({"region:other": {"speed": 1.0}}),
            json!({"region:player.lyrics": {"speed": 1.0}}),
            json!({"region:lyrics.vertical": ["speed"]}),
            json!({"region:lyrics.vertical": "speed"}),
            json!({"region:lyrics.vertical": null}),
            json!({"region:lyrics.vertical": {"Bad Key": 1}}),
            json!({"region:lyrics.vertical": {"__proto__": 1}}),
            json!({"region:lyrics.vertical": {"speed": {"nested": 1}}}),
            json!({"region:lyrics.vertical": {"speed": [1]}}),
            json!({"region:lyrics.vertical": {"speed": null}}),
            json!({"region:lyrics.vertical": {"speed": "https://example.com"}}),
            json!({"region:lyrics.vertical": {"speed": "a..b"}}),
            json!({"region:lyrics.vertical": {"speed": "a/b"}}),
            json!({"region:lyrics.vertical": {"speed": "line\nbreak"}}),
            json!({"region:lyrics.vertical": {"speed": "a".repeat(161)}}),
            json!({"region:lyrics.vertical": Value::Object(too_many_params)}),
            json!([]),
            json!("region:lyrics.vertical"),
        ];
        for resolved in invalid_values {
            let mut request = base();
            request["resolvedParams"] = resolved;
            let error = parse_stage_request(&request)
                .err()
                .expect("invalid resolvedParams accepted");
            assert_eq!(error.code.as_str(), "invalid_argument");
        }

        let mut wrong_place = base();
        wrong_place["layout"] = json!({
            "target": "layout:floating-lyrics",
            "source": "preset",
            "reference": "test.layout/layouts/floating",
            "plugin": "test.layout",
            "id": "floating",
            "digest": "digest-a",
            "widgets": [],
            "resolvedParams": {}
        });
        let error = parse_stage_request(&wrong_place)
            .err()
            .expect("resolvedParams in layout accepted");
        assert_eq!(error.code.as_str(), "invalid_argument");
    }

    #[test]
    fn stage_request_rejects_null_r50_fields_and_omits_reduced_motion_resolved_params() {
        let platform = stage_request_platform();
        let base = || {
            stage_request_fixture(
                &platform,
                json!([stage_effect_entry("region:lyrics.vertical")]),
                Some(json!({"region:lyrics.vertical": {"speed": 1.0}})),
                None,
            )
        };

        let mut null_resolved = base();
        null_resolved["resolvedParams"] = Value::Null;
        let error = parse_stage_request(&null_resolved)
            .err()
            .expect("explicit null resolvedParams accepted");
        assert_eq!(error.code.as_str(), "invalid_argument");

        for field in ["styles", "presentation"] {
            let mut layout = stage_layout_fixture(None, None);
            layout[field] = Value::Null;
            let request = stage_request_fixture(&platform, json!([]), None, Some(layout));
            let error = parse_stage_request(&request)
                .err()
                .expect("explicit null layout field accepted");
            assert_eq!(error.code.as_str(), "invalid_argument");
        }

        // Omitted R50 fields remain valid for legacy requests and older fields.
        let legacy = stage_request_fixture(
            &platform,
            json!([]),
            None,
            Some(stage_layout_fixture(None, None)),
        );
        assert!(parse_stage_request(&legacy).is_ok());
        let mut legacy_null_params = legacy;
        legacy_null_params["params"] = Value::Null;
        assert!(parse_stage_request(&legacy_null_params).is_ok());

        // Reduced motion drops the effect entries, so per-target params are dropped too.
        let mut reduced = base();
        reduced["reducedMotion"] = json!(true);
        let parsed = parse_stage_request(&reduced).expect("reduced motion request");
        assert!(stage_resolved_params(parsed.reduced_motion, parsed.resolved_params).is_none());

        let parsed = parse_stage_request(&base()).expect("normal request");
        assert!(
            stage_resolved_params(parsed.reduced_motion, parsed.resolved_params)
                .is_some_and(|params| params.contains_key("region:lyrics.vertical"))
        );
    }

    #[test]
    fn stage_request_rejects_selectors_and_uncontrolled_layout_styles() {
        let platform = stage_request_platform();
        let within_limit: Vec<Value> = (0..=127)
            .map(|_| {
                json!({"node": "root", "part": "heading.primary", "property": "color", "value": "#00ff00"})
            })
            .collect();
        let request = stage_request_fixture(
            &platform,
            json!([]),
            None,
            Some(stage_layout_fixture(Some(Value::Array(within_limit)), None)),
        );
        assert!(parse_stage_request(&request).is_ok());

        let long_node = "a".repeat(65);
        let long_value = "a".repeat(385);
        let over_limit: Vec<Value> = (0..=128)
            .map(|_| {
                json!({"node": "root", "part": "heading.primary", "property": "color", "value": "#00ff00"})
            })
            .collect();
        let invalid = vec![
            json!([{"node": "root body", "part": "heading.primary", "property": "color", "value": "#00ff00"}]),
            json!([{"node": "#root", "part": "heading.primary", "property": "color", "value": "#00ff00"}]),
            json!([{"node": "root>div", "part": "heading.primary", "property": "color", "value": "#00ff00"}]),
            json!([{"node": "root", "part": "body", "property": "color", "value": "#00ff00"}]),
            json!([{"node": "root", "part": "heading.primary; body", "property": "color", "value": "#00ff00"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "content", "value": "\"evil\""}]),
            json!([{"node": "root", "part": "heading.primary", "property": "background-image", "value": "url(x)"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "url(https://example.com/a.png)"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "red; color: blue"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "red} body { color: blue"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "red/*comment*/"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "red\\0"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "var(--secret)"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "image-set(x)"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "position", "value": "fixed"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "red !important"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": ""}]),
            json!([{"node": long_node, "part": "heading.primary", "property": "color", "value": "#00ff00"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": long_value}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "#00ff00", "selector": "body"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color"}]),
            json!([{"node": "root", "part": "heading.primary", "property": "color", "value": 12}]),
            json!([{"node": ["root"], "part": "heading.primary", "property": "color", "value": "#00ff00"}]),
            json!({"node": "root", "part": "heading.primary", "property": "color", "value": "#00ff00"}),
            Value::Array(over_limit),
        ];
        for styles in invalid {
            let request = stage_request_fixture(
                &platform,
                json!([]),
                None,
                Some(stage_layout_fixture(Some(styles), None)),
            );
            let error = parse_stage_request(&request)
                .err()
                .expect("uncontrolled layout style accepted");
            assert_eq!(error.code.as_str(), "invalid_argument");
        }

        let mut wrong_place = stage_request_fixture(&platform, json!([]), None, None);
        wrong_place["styles"] = json!([{"node": "root", "part": "heading.primary", "property": "color", "value": "#00ff00"}]);
        let error = parse_stage_request(&wrong_place)
            .err()
            .expect("top-level styles accepted");
        assert_eq!(error.code.as_str(), "invalid_argument");
    }

    #[test]
    fn stage_request_rejects_invalid_r50_presentation_rules_and_navigation() {
        let platform = stage_request_platform();
        let within_limit: Vec<Value> = (0..96)
            .map(|_| json!({"part": "surface", "set": {"color": "#fff"}}))
            .collect();
        let request = stage_request_fixture(
            &platform,
            json!([]),
            None,
            Some(stage_layout_fixture(
                None,
                Some(json!({"rules": Value::Array(within_limit)})),
            )),
        );
        assert!(parse_stage_request(&request).is_ok());

        let over_limit: Vec<Value> = (0..=96)
            .map(|_| json!({"part": "surface", "set": {"color": "#fff"}}))
            .collect();
        let mut oversized_set = Map::new();
        for property in [
            "--cyan",
            "--layout-accent",
            "--layout-ink",
            "--part-size",
            "align-items",
            "align-self",
            "aspect-ratio",
            "background",
            "border",
            "border-bottom",
            "border-radius",
            "bottom",
            "box-shadow",
            "color",
            "display",
            "fill",
            "filter",
            "flex",
            "flex-direction",
            "flex-wrap",
            "font-family",
            "font-size",
            "font-weight",
            "gap",
            "grid-column",
        ] {
            oversized_set.insert(property.to_owned(), json!("#fff"));
        }
        let invalid = vec![
            json!([]),
            json!({"rules": {}}),
            json!({"rules": null}),
            json!({"rules": [], "selector": "body"}),
            json!({"rules": [{"part": "surface", "set": {"background": "url(x)"}}]}),
            json!({"rules": [{"part": "surface", "set": {"background": "image-set(x)"}}]}),
            json!({"rules": [{"part": "surface", "set": {"background": "fixed"}}]}),
            json!({"rules": [{"part": "surface", "set": {"background": "var(--secret)"}}]}),
            json!({"rules": [{"part": "surface", "set": {"background": "red; color: blue"}}]}),
            json!({"rules": [{"part": "surface", "set": {"background": "red} body { color: blue"}}]}),
            json!({"rules": [{"part": "body", "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "set": {"content": "evil"}}]}),
            json!({"rules": [{"part": "surface", "set": {"color": "#fff"}, "selector": "body"}]}),
            json!({"rules": [{"part": "node", "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "surface", "node": "root", "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "surface", "shape": "root", "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "surface", "set": {"font-size": "14px"}}]}),
            json!({"rules": [{"part": "surface", "set": []}]}),
            json!({"rules": [{"part": "surface", "set": {"color": 123}}]}),
            json!({"rules": [{"part": "heading", "node": "root body", "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "1root", "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "minWidth": 0, "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "minWidth": 10001, "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "maxHeight": 0, "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "maxHeight": 10001, "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "minWidth": 1.5, "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "maxHeight": "900", "set": {"color": "#fff"}}]}),
            json!({"rules": [{"part": "heading", "node": "root", "set": Value::Object(oversized_set)}]}),
            json!({"rules": Value::Array(over_limit)}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "pages": {"lyrics": {}}, "backdrop": "x"}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics"}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "axis": "diagonal", "initial": "lyrics", "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text display", "input": "keys", "initial": "lyrics", "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "1keys", "initial": "lyrics", "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "heading": "1heading", "initial": "lyrics", "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "label": "歌词!", "initial": "lyrics", "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "label": "1234567890123", "initial": "lyrics", "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "rows": 0, "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "rows": 13, "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "step": 0.05, "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "step": 3.1, "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "queue", "pages": {"lyrics": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "pages": {"lyrics": {}, "player": {}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "pages": {"lyrics": {"click": "back"}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "pages": {"lyrics": {"menu": "nowhere"}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "pages": {"lyrics": {"select": "confirm"}}}}),
            json!({"rules": [], "navigation": {"display": "text", "input": "keys", "initial": "lyrics", "pages": {"lyrics": "queue"}}}),
        ];
        for presentation in invalid {
            let request = stage_request_fixture(
                &platform,
                json!([]),
                None,
                Some(stage_layout_fixture(None, Some(presentation))),
            );
            let error = parse_stage_request(&request)
                .err()
                .expect("invalid presentation accepted");
            assert_eq!(error.code.as_str(), "invalid_argument");
        }

        let mut wrong_place = stage_request_fixture(&platform, json!([]), None, None);
        wrong_place["presentation"] = json!({"rules": []});
        let error = parse_stage_request(&wrong_place)
            .err()
            .expect("top-level presentation accepted");
        assert_eq!(error.code.as_str(), "invalid_argument");
    }

    #[test]
    fn floating_layout_breakpoint_overrides_stay_within_authorized_document() {
        let document_root = json!({
            "type": "column",
            "gap": "small",
            "children": [
                {"type": "region", "id": "lyrics.title", "accept": "title"},
                {"type": "region", "id": "lyrics.content", "accept": ["text.line", "text.word"], "grow": 1},
                {"type": "region", "id": "lyrics.translation", "accept": "text.translation", "optional": true}
            ]
        });
        let document_breakpoints = json!([
            {
                "minWidth": 0,
                "maxWidth": 599,
                "root": {
                    "type": "column",
                    "children": [
                        {"type": "region", "id": "lyrics.narrow_content", "accept": ["text.line", "text.word"], "grow": 1}
                    ]
                }
            },
            {
                "minWidth": 600,
                "root": {
                    "type": "column",
                    "children": [
                        {"type": "region", "id": "lyrics.wide_title", "accept": "title"},
                        {"type": "region", "id": "lyrics.wide_content", "accept": ["text.line", "text.word"], "grow": 1}
                    ]
                }
            }
        ]);
        let override_root = json!({
            "type": "column",
            "gap": "small",
            "children": [
                {"type": "region", "id": "lyrics.title", "accept": "title", "hidden": true},
                {"type": "region", "id": "lyrics.content", "accept": ["text.line", "text.word"], "grow": 1},
                {"type": "region", "id": "lyrics.translation", "accept": "text.translation", "optional": true}
            ]
        });
        let override_breakpoints = json!([
            {
                "minWidth": 0,
                "maxWidth": 599,
                "root": {
                    "type": "column",
                    "children": [
                        {"type": "region", "id": "lyrics.narrow_content", "accept": ["text.line", "text.word"], "grow": 1}
                    ]
                }
            },
            {
                "minWidth": 600,
                "root": {
                    "type": "column",
                    "children": [
                        {"type": "region", "id": "lyrics.wide_title", "accept": "title", "hidden": true},
                        {"type": "region", "id": "lyrics.wide_content", "accept": ["text.line", "text.word"], "grow": 1}
                    ]
                }
            }
        ]);
        let (root, breakpoints) = resolve_authorized_layout(
            &document_root,
            Some(&document_breakpoints),
            Some(&override_root),
            Some(&override_breakpoints),
        )
        .unwrap();
        assert_eq!(root["children"][0]["hidden"], json!(true));
        let points = breakpoints.unwrap();
        let points = points.as_array().unwrap();
        assert_eq!(points.len(), 2);
        assert_eq!(points[0]["minWidth"], json!(0));
        assert_eq!(points[0]["maxWidth"], json!(599));
        assert_eq!(
            points[0]["root"]["children"][0]["id"],
            json!("lyrics.narrow_content")
        );
        assert_eq!(points[1]["minWidth"], json!(600));
        assert_eq!(points[1]["root"]["children"][0]["hidden"], json!(true));
        assert_eq!(
            points[1]["root"]["children"][1]["id"],
            json!("lyrics.wide_content")
        );

        let sparse = json!([{
            "minWidth": 600,
            "root": {
                "type": "column",
                "children": [
                    {"type": "region", "id": "lyrics.wide_content", "accept": ["text.line", "text.word"], "grow": 1},
                    {"type": "region", "id": "lyrics.wide_title", "accept": "title", "hidden": true}
                ]
            }
        }]);
        let (_, sparse_points) = resolve_authorized_layout(
            &document_root,
            Some(&document_breakpoints),
            Some(&override_root),
            Some(&sparse),
        )
        .unwrap();
        let sparse_points = sparse_points.unwrap();
        let sparse_points = sparse_points.as_array().unwrap();
        assert_eq!(
            sparse_points[0]["root"]["children"][0]["id"],
            json!("lyrics.narrow_content")
        );
        assert_eq!(
            sparse_points[1]["root"]["children"][0]["id"],
            json!("lyrics.wide_content")
        );

        let legacy_root = json!({
            "type": "column",
            "children": [
                {"type": "region", "id": "lyrics.wide_content", "accept": ["text.line", "text.word"], "grow": 1},
                {"type": "region", "id": "lyrics.title", "accept": "title", "hidden": true}
            ]
        });
        let (legacy, legacy_breakpoints) = resolve_authorized_layout(
            &document_root,
            Some(&document_breakpoints),
            Some(&legacy_root),
            None,
        )
        .unwrap();
        assert_eq!(legacy, legacy_root);
        assert!(legacy_breakpoints.is_none());

        for root in [
            json!({"type": "column", "children": [{"type": "region", "id": "lyrics.extra", "accept": "title"}]}),
            json!({"type": "column", "children": [{"type": "region", "id": "lyrics.title", "accept": "text.translation"}]}),
        ] {
            assert!(
                resolve_authorized_layout(
                    &document_root,
                    Some(&document_breakpoints),
                    Some(&root),
                    None,
                )
                .is_err()
            );
        }
        let empty_override_root = json!({"type": "column", "children": []});
        for points in [
            json!([{
                "minWidth": 600,
                "root": {"type": "column", "children": [{"type": "region", "id": "lyrics.title", "accept": "title"}]}
            }]),
            json!([{
                "minWidth": 800,
                "root": {"type": "column", "children": [{"type": "region", "id": "lyrics.content", "accept": ["text.line", "text.word"]}]}
            }]),
        ] {
            assert!(
                resolve_authorized_layout(
                    &document_root,
                    Some(&document_breakpoints),
                    Some(&empty_override_root),
                    Some(&points),
                )
                .is_err()
            );
        }
        assert!(
            resolve_authorized_layout(
                &document_root,
                Some(&document_breakpoints),
                Some(&json!({"type": "column", "children": [{"type": "region", "id": "lyrics.title", "accept": "title", "script": "alert(1)"}]})),
                Some(&override_breakpoints),
            )
            .is_err()
        );
        let mut nodes = Vec::new();
        for _ in 0..MAX_LAYOUT_NODES {
            nodes.push(json!({"type": "space"}));
        }
        let oversized = json!({"type": "column", "children": nodes});
        assert!(
            resolve_authorized_layout(
                &document_root,
                Some(&document_breakpoints),
                Some(&oversized),
                None
            )
            .is_err()
        );
        let many_points: Vec<Value> = (0..=MAX_LAYOUT_BREAKPOINTS)
            .map(|index| {
                json!({
                    "minWidth": index * 100,
                    "root": {"type": "column", "children": [{"type": "region", "id": format!("lyrics.point_{index}"), "accept": "text.line"}]}
                })
            })
            .collect();
        let many_points = Value::Array(many_points);
        assert!(
            resolve_authorized_layout(
                &document_root,
                Some(&document_breakpoints),
                Some(&override_root),
                Some(&many_points),
            )
            .is_err()
        );
    }

    #[test]
    fn clock_input_is_minimal_bounded_and_rejects_unknown_fields() {
        let valid = json!({
            "id": "track-1",
            "session": "playback-1",
            "sequence": 7,
            "position": 12.5,
            "playing": true,
            "rate": 1,
            "capturedAt": 1_700_000_000_000u64,
            "durationSeconds": 240
        });
        let parsed = parse_clock_input(&valid).unwrap();
        assert_eq!(parsed["sequence"], json!(7));
        assert_eq!(parsed["capturedAt"], json!(1_700_000_000_000u64));
        for invalid in [
            json!({"id": "track-1", "session": "s", "sequence": 1, "position": 0, "playing": true, "rate": 1, "capturedAt": 0, "durationSeconds": 10, "url": "https://example.com"}),
            json!({"id": "track-1", "session": "s", "sequence": 0, "position": 0, "playing": true, "rate": 1, "capturedAt": 0, "durationSeconds": 10}),
            json!({"id": "track-1", "session": "s", "sequence": 1, "position": 0, "playing": true, "rate": 9, "capturedAt": 0, "durationSeconds": 10}),
            json!({"id": "track-1", "session": "s", "sequence": 1, "position": -1, "playing": true, "rate": 1, "capturedAt": 0, "durationSeconds": 10}),
            json!({"id": "track-1", "session": "s", "sequence": 1, "position": 0, "playing": true, "rate": 1, "capturedAt": 0, "durationSeconds": 10, "biasMs": 0}),
        ] {
            assert!(parse_clock_input(&invalid).is_err());
        }
    }

    #[test]
    fn host_presentation_keeps_latest_stage_and_clock_under_reordering() {
        let mut host = HostPresentation::default();
        let first = host.next_stage_generation();
        let second = host.next_stage_generation();
        assert!(!host.commit_stage(
            first,
            Some(StoredStage {
                payload: json!({"revision": 1}),
                plugins: vec![],
            })
        ));
        assert!(host.commit_stage(
            second,
            Some(StoredStage {
                payload: json!({"revision": 2}),
                plugins: vec![],
            })
        ));
        assert_eq!(host.stage.as_ref().unwrap().payload["revision"], json!(2));
        let pending = host.next_stage_generation();
        host.clear_stage();
        assert!(host.stage.is_none());
        assert!(!host.commit_stage(
            pending,
            Some(StoredStage {
                payload: json!({"revision": 1}),
                plugins: vec![],
            })
        ));
        assert!(host.stage.is_none());

        let clock = |sequence: u64| {
            json!({
                "id": "track-1",
                "session": "session-1",
                "sequence": sequence,
                "position": 1.0,
                "playing": true,
                "rate": 1.0,
                "capturedAt": 1_700_000_000_000u64,
                "durationSeconds": 100.0,
            })
        };
        assert!(host.accept_clock(clock(5)));
        assert!(!host.accept_clock(clock(4)));
        assert!(!host.accept_clock(clock(5)));
        assert!(host.accept_clock(clock(6)));
        assert!(!host.accept_clock(clock(5)));
        assert_eq!(host.clock.as_ref().unwrap()["sequence"], json!(6));
        host.clear();
        assert!(host.clock.is_none());
        assert!(host.accept_clock(clock(1)));
        assert_eq!(host.clock.as_ref().unwrap()["sequence"], json!(1));
    }

    #[test]
    fn registered_window_budget_lifecycle_reclaims_and_rejects_late_first_lease() {
        use super::super::drawing_budget::{DRAWING_BUDGET_DESKTOP, DrawingBudget};
        const MIB: u64 = 1024 * 1024;

        fn record(handle: &str, label: &str, instance: &str, plugin_id: &str) -> WindowRecord {
            WindowRecord {
                handle: handle.into(),
                label: label.into(),
                instance: instance.into(),
                plugin_id: plugin_id.into(),
                version: "1.0.0".into(),
                digest: "digest".into(),
                account: "account-a".into(),
                grants: vec![Grant {
                    name: PERMISSION.into(),
                    scope: None,
                }],
                expires_at_ms: u64::MAX,
                frame: Value::Null,
                light: false,
                always_on_top: true,
                click_through: false,
                transparent: true,
                geometry: PluginWindowGeometry {
                    x: 0,
                    y: 0,
                    width: 720,
                    height: 176,
                },
                last_update_ms: None,
            }
        }

        fn lease(
            state: &PluginWindows,
            budget: &mut DrawingBudget,
            label: &str,
            session: &str,
            bytes: u64,
        ) -> Option<crate::interface::drawing_budget::DrawingBudgetReply> {
            state.with_registered_window(label, || budget.lease(label, session, 1, bytes))
        }

        let mut budget = DrawingBudget::new(DRAWING_BUDGET_DESKTOP);
        let state = PluginWindows::default();
        {
            let mut inner = state.state.lock().unwrap();
            inner.insert(record(
                "h-instance",
                "plugin-lyrics-instance",
                "instance-a",
                "author.a",
            ));
            inner.insert(record(
                "h-plugin",
                "plugin-lyrics-plugin",
                "instance-b",
                "author.b",
            ));
            inner.insert(record(
                "h-close",
                "plugin-lyrics-close",
                "instance-c",
                "author.c",
            ));
        }
        assert!(
            lease(
                &state,
                &mut budget,
                "plugin-lyrics-instance",
                "session-instance",
                24 * MIB,
            )
            .is_some_and(|reply| reply.applied)
        );
        assert!(
            lease(
                &state,
                &mut budget,
                "plugin-lyrics-plugin",
                "session-plugin",
                20 * MIB,
            )
            .is_some_and(|reply| reply.applied)
        );
        assert!(
            lease(
                &state,
                &mut budget,
                "plugin-lyrics-close",
                "session-close",
                20 * MIB,
            )
            .is_some_and(|reply| reply.applied)
        );
        assert_eq!(budget.total_bytes(), 64 * MIB);

        // release_instance
        let removed = state.state.lock().unwrap().remove_matching_with(
            |record| record.instance == "instance-a",
            |label| {
                budget.release_window(label);
            },
        );
        assert_eq!(removed.len(), 1);
        assert_eq!(budget.total_bytes(), 40 * MIB);
        assert!(
            lease(
                &state,
                &mut budget,
                "plugin-lyrics-instance",
                "session-instance",
                24 * MIB,
            )
            .is_none()
        );
        assert!(
            budget
                .lease("plugin-lyrics-instance", "session-instance", 2, MIB)
                .revoked
        );

        // release_plugin
        let removed = state.state.lock().unwrap().remove_matching_with(
            |record| record.plugin_id == "author.b",
            |label| {
                budget.release_window(label);
            },
        );
        assert_eq!(removed.len(), 1);
        assert_eq!(budget.total_bytes(), 20 * MIB);
        assert!(
            lease(
                &state,
                &mut budget,
                "plugin-lyrics-plugin",
                "session-plugin",
                20 * MIB,
            )
            .is_none()
        );
        assert!(
            budget
                .lease("plugin-lyrics-plugin", "session-plugin", 2, MIB)
                .revoked
        );

        // close / expiry / Destroyed handle removal
        let removed = state
            .state
            .lock()
            .unwrap()
            .remove_handle_with("h-close", |label| {
                budget.release_window(label);
            });
        assert_eq!(
            removed.map(|record| record.label),
            Some(String::from("plugin-lyrics-close"))
        );
        assert_eq!(budget.total_bytes(), 0);
        assert!(
            lease(
                &state,
                &mut budget,
                "plugin-lyrics-close",
                "session-close",
                20 * MIB,
            )
            .is_none()
        );
        assert!(
            lease(
                &state,
                &mut budget,
                "plugin-lyrics-unregistered",
                "late-session",
                MIB,
            )
            .is_none()
        );
        assert_eq!(budget.total_bytes(), 0);
        assert!(state.state.lock().unwrap().records.is_empty());
        assert!(state.state.lock().unwrap().labels.is_empty());
    }

    #[test]
    fn fifty_window_record_cycles_release_labels_and_handles() {
        let state = PluginWindows::default();
        for index in 0..50 {
            let handle = format!("handle-{index}");
            let label = format!("{PLUGIN_WINDOW_LABEL_PREFIX}{index}");
            let grants = vec![Grant {
                name: PERMISSION.into(),
                scope: None,
            }];
            let record = WindowRecord {
                handle: handle.clone(),
                label: label.clone(),
                instance: "instance-cycle".into(),
                plugin_id: "author.plugin".into(),
                version: "1.0.0".into(),
                digest: "digest".into(),
                account: "account-a".into(),
                grants,
                expires_at_ms: 10_000,
                frame: Value::Null,
                light: false,
                always_on_top: true,
                click_through: false,
                transparent: true,
                geometry: PluginWindowGeometry {
                    x: 0,
                    y: 0,
                    width: 720,
                    height: 176,
                },
                last_update_ms: None,
            };
            state.state.lock().unwrap().insert(record);
            assert_eq!(state.state.lock().unwrap().records.len(), 1);
            assert!(state.remove_label(&label).is_some());
            assert!(state.snapshot_label(&label).is_none());
            assert!(state.state.lock().unwrap().records.is_empty());
            assert!(state.state.lock().unwrap().labels.is_empty());
        }
        state.host.lock().unwrap().stage = Some(StoredStage {
            payload: json!({}),
            plugins: vec![("author.plugin".into(), "digest".into(), vec![])],
        });
        state.clear_host_if_empty();
        assert!(state.host.lock().unwrap().stage.is_none());
        assert!(state.host.lock().unwrap().clock.is_none());
    }

    fn sample_window_record(
        handle: &str,
        label: &str,
        instance: &str,
        plugin_id: &str,
        digest: &str,
    ) -> WindowRecord {
        WindowRecord {
            handle: handle.into(),
            label: label.into(),
            instance: instance.into(),
            plugin_id: plugin_id.into(),
            version: "1.0.0".into(),
            digest: digest.into(),
            account: "account-a".into(),
            grants: vec![Grant {
                name: PERMISSION.into(),
                scope: None,
            }],
            expires_at_ms: 10_000,
            frame: Value::Null,
            light: false,
            always_on_top: true,
            click_through: false,
            transparent: true,
            geometry: PluginWindowGeometry {
                x: 0,
                y: 0,
                width: 720,
                height: 176,
            },
            last_update_ms: None,
        }
    }

    #[tokio::test]
    async fn pending_window_guard_releases_record_budget_and_quota_on_cancel_drop() {
        use super::super::drawing_budget::{DRAWING_BUDGET_DESKTOP, DrawingBudget};
        use std::sync::atomic::{AtomicBool, Ordering};

        const MIB: u64 = 1024 * 1024;
        let state = Arc::new(PluginWindows::default());
        let budget = Arc::new(Mutex::new(DrawingBudget::new(DRAWING_BUDGET_DESKTOP)));
        let closed = Arc::new(Mutex::new(Vec::<String>::new()));
        let activities = Arc::new(Mutex::new(Vec::<bool>::new()));
        let owner_active = Arc::new(AtomicBool::new(true));

        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
        let (entered_await_tx, entered_await_rx) = tokio::sync::oneshot::channel::<()>();

        let create_future = {
            let state = state.clone();
            let budget = budget.clone();
            let closed = closed.clone();
            let activities = activities.clone();
            let owner_active = owner_active.clone();
            async move {
                let handle = "pending-handle-1".to_string();
                let label = format!("{PLUGIN_WINDOW_LABEL_PREFIX}pending1");
                let guard_state = state.clone();
                let guard_budget = budget.clone();
                let guard_closed = closed.clone();
                let guard_activities = activities.clone();
                let guard_handle = handle.clone();
                let guard_label = label.clone();
                let mut guard = PendingWindowGuard::new(move || {
                    guard_state.abort_pending_with(
                        &guard_handle,
                        &guard_label,
                        |label| {
                            guard_budget.lock().unwrap().release_window(label);
                        },
                        |label| {
                            guard_closed.lock().unwrap().push(label.to_owned());
                        },
                        |active| {
                            guard_activities.lock().unwrap().push(active);
                        },
                    );
                });
                let record = sample_window_record(
                    &handle,
                    &label,
                    "instance-a",
                    "author.lyrics",
                    "digest-a",
                );
                assert!(
                    state
                        .register_pending_record(
                            record,
                            || owner_active.load(Ordering::Acquire),
                            false,
                        )
                        .unwrap()
                );
                assert!(
                    state
                        .with_registered_window(&label, || {
                            budget
                                .lock()
                                .unwrap()
                                .lease(&label, "session-1", 1, 24 * MIB)
                        })
                        .is_some_and(|reply| reply.applied)
                );
                let _ = entered_await_tx.send(());
                // Simulate suspension at `owner.is_current(app).await`.
                std::future::pending::<()>().await;
                guard.disarm();
            }
        };

        let cancelled = tokio::select! {
            biased;
            _ = async {
                let _ = entered_await_rx.await;
                let _ = cancel_tx.send(());
                let _ = (&mut cancel_rx).await;
            } => true,
            _ = create_future => false,
        };
        assert!(cancelled);

        assert!(state.state.lock().unwrap().records.is_empty());
        assert!(state.state.lock().unwrap().labels.is_empty());
        assert_eq!(budget.lock().unwrap().total_bytes(), 0);
        assert_eq!(
            closed.lock().unwrap().as_slice(),
            &[format!("{PLUGIN_WINDOW_LABEL_PREFIX}pending1")]
        );
        assert_eq!(activities.lock().unwrap().as_slice(), &[false]);

        // Quota slot must be reclaimed immediately (no 10-minute conflict lock).
        let retry = sample_window_record(
            "pending-handle-2",
            &format!("{PLUGIN_WINDOW_LABEL_PREFIX}pending2"),
            "instance-a",
            "author.lyrics",
            "digest-a",
        );
        assert!(
            state
                .register_pending_record(retry, || owner_active.load(Ordering::Acquire), false)
                .is_ok()
        );
    }

    #[test]
    fn pending_window_registration_and_confirmation_reject_deactivation_and_concurrent_release() {
        use super::super::drawing_budget::{DRAWING_BUDGET_DESKTOP, DrawingBudget};

        let state = PluginWindows::default();
        let mut budget = DrawingBudget::new(DRAWING_BUDGET_DESKTOP);
        let mut closed = Vec::new();
        let mut activities = Vec::new();

        // 1) Owner deactivated before acquiring records lock: rejected inside lock,
        // and guard cleans up budget + window without inserting any record.
        let handle = "h-deactivated";
        let label = format!("{PLUGIN_WINDOW_LABEL_PREFIX}deactivated");
        let err = {
            let mut guard = PendingWindowGuard::new(|| {
                state.abort_pending_with(
                    handle,
                    &label,
                    |label| {
                        budget.release_window(label);
                    },
                    |label| closed.push(label.to_owned()),
                    |active| activities.push(active),
                );
            });
            let record = sample_window_record(
                handle,
                &label,
                "instance-dead",
                "author.dead",
                "digest-dead",
            );
            let result = state.register_pending_record(record, || false, false);
            if result.is_ok() {
                guard.disarm();
            }
            result.unwrap_err()
        };
        assert_eq!(err.code, "stale_context");
        assert!(state.state.lock().unwrap().records.is_empty());
        assert_eq!(closed, vec![label]);
        assert!(activities.is_empty());

        // 2) Record removed concurrently by `release_instance` during `is_current().await`:
        // `confirm_pending_record` rejects and guard closes the window idempotently.
        closed.clear();
        let handle2 = "h-raced";
        let label2 = format!("{PLUGIN_WINDOW_LABEL_PREFIX}raced");
        let err = {
            let mut guard = PendingWindowGuard::new(|| {
                state.abort_pending_with(
                    handle2,
                    &label2,
                    |label| {
                        budget.release_window(label);
                    },
                    |label| closed.push(label.to_owned()),
                    |active| activities.push(active),
                );
            });
            let record =
                sample_window_record(handle2, &label2, "instance-race", "author.race", "digest-r");
            assert!(
                state
                    .register_pending_record(record, || true, false)
                    .unwrap()
            );
            // Concurrent release_instance removes the record while awaiting.
            state
                .state
                .lock()
                .unwrap()
                .remove_matching_with(|r| r.instance == "instance-race", |_| {});
            let result = state.confirm_pending_record(handle2, || true, false);
            if result.is_ok() {
                guard.disarm();
            }
            result.unwrap_err()
        };
        assert_eq!(err.code, "stale_context");
        assert!(state.state.lock().unwrap().records.is_empty());
        assert_eq!(closed, vec![label2]);
    }

    #[tokio::test]
    async fn recheck_authorized_clears_revoked_entry_null_visual_stage_and_closes_stale_windows() {
        use super::super::drawing_budget::{DRAWING_BUDGET_DESKTOP, DrawingBudget};

        const MIB: u64 = 1024 * 1024;
        let state = PluginWindows::default();
        let mut budget = DrawingBudget::new(DRAWING_BUDGET_DESKTOP);
        let lyrics_label = format!("{PLUGIN_WINDOW_LABEL_PREFIX}lyrics");
        let dep_label = format!("{PLUGIN_WINDOW_LABEL_PREFIX}dep");
        {
            let mut inner = state.state.lock().unwrap();
            inner.insert(sample_window_record(
                "h-lyrics",
                &lyrics_label,
                "inst-lyrics",
                "author.lyrics",
                "digest-lyrics",
            ));
            inner.insert(sample_window_record(
                "h-dep",
                &dep_label,
                "inst-dep",
                "author.dep",
                "digest-dep-v1",
            ));
        }
        assert!(
            state
                .with_registered_window(&dep_label, || {
                    budget.lease(&dep_label, "sess-dep", 1, 16 * MIB)
                })
                .is_some_and(|reply| reply.applied)
        );
        // Set a stage backed by an `entry: null` pure declarative visual package
        // that has no worker instance or window of its own.
        let pre_revocation_generation = {
            let mut host = state.host.lock().unwrap();
            let generation = host.next_stage_generation();
            assert!(host.commit_stage(
                generation,
                Some(StoredStage {
                    payload: json!({"revision": 1}),
                    plugins: vec![("author.visual".into(), "digest-visual".into(), vec![])],
                }),
            ));
            host.next_stage_generation()
        };

        // Step 1: Revoke the `entry: null` visual package only.
        let mut closed = Vec::new();
        let mut stage_cleared_for = Vec::new();
        let mut activities = Vec::new();
        state
            .recheck_authorized_with(
                |id, digest, _| async move {
                    !(id == "author.visual" && digest == "digest-visual")
                },
                |label| {
                    budget.release_window(label);
                },
                |label| closed.push(label.to_owned()),
                |labels| stage_cleared_for.extend(labels.iter().cloned()),
                |active| activities.push(active),
            )
            .await;

        assert!(state.host.lock().unwrap().stage.is_none());
        assert!(closed.is_empty());
        assert_eq!(stage_cleared_for.len(), 2);
        assert!(stage_cleared_for.contains(&lyrics_label));
        assert!(stage_cleared_for.contains(&dep_label));
        // An in-flight stage resolution started before revocation cannot commit afterwards.
        assert!(!state.host.lock().unwrap().commit_stage(
            pre_revocation_generation,
            Some(StoredStage {
                payload: json!({"revision": 2}),
                plugins: vec![("author.visual".into(), "digest-visual".into(), vec![])],
            }),
        ));

        // Step 2: Upgrade/revoke `author.dep` (old digest `digest-dep-v1` is no longer active).
        stage_cleared_for.clear();
        state
            .recheck_authorized_with(
                |id, digest, _| async move { id == "author.lyrics" && digest == "digest-lyrics" },
                |label| {
                    budget.release_window(label);
                },
                |label| closed.push(label.to_owned()),
                |labels| stage_cleared_for.extend(labels.iter().cloned()),
                |active| activities.push(active),
            )
            .await;

        assert_eq!(closed, vec![dep_label]);
        assert_eq!(budget.total_bytes(), 0);
        assert_eq!(activities, vec![true]);
        assert!(state.snapshot_label(&lyrics_label).is_some());
        assert_eq!(state.state.lock().unwrap().records.len(), 1);
    }
}
