//! Lyrics remain in a mouse-transparent window while locked. A separate, tightly
//! bounded window owns the unlock button, so its clicks can never leak down.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use tauri::{
    Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_store::StoreExt;
use tauri_plugin_window_state::{StateFlags, WindowExt};

const LYRICS: &str = "floating-lyrics";
const UNLOCK: &str = "floating-lyrics-unlock";
const UNLOCK_WIDTH: f64 = 64.0;
const UNLOCK_HEIGHT: f64 = 28.0;
// WebKitGTK clamps extension-less webview windows to its 200x200 minimum.
// Keep the Linux unlock window at that minimum and align the button in its
// top-right corner via CSS so the visible control stays 64x28.
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
const UNLOCK_WINDOW_WIDTH: f64 = 200.0;
#[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
const UNLOCK_WINDOW_WIDTH: f64 = UNLOCK_WIDTH;
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
const UNLOCK_WINDOW_HEIGHT: f64 = 200.0;
#[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
const UNLOCK_WINDOW_HEIGHT: f64 = UNLOCK_HEIGHT;
const PLACEMENT_KEY: &str = "floatingLyricsPlacement";

#[derive(Default)]
pub struct FloatingLyrics {
    frame: Mutex<Value>,
    enabled: AtomicBool,
    locked: AtomicBool,
    ready: Mutex<Option<(u64, String)>>,
    failed: AtomicBool,
    watcher: AtomicU64,
    button: AtomicU64,
    supervisor: AtomicU64,
    lifecycle: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct LyricsPlacement {
    x: i32,
    y: i32,
    width: f64,
    height: f64,
}

impl LyricsPlacement {
    fn position_on_display(
        self,
        origin: PhysicalPosition<i32>,
        size: PhysicalSize<u32>,
    ) -> Option<PhysicalPosition<i32>> {
        let dx = i64::from(self.x) - i64::from(origin.x);
        let dy = i64::from(self.y) - i64::from(origin.y);
        ((0..i64::from(size.width)).contains(&dx) && (0..i64::from(size.height)).contains(&dy))
            .then_some(PhysicalPosition::new(self.x, self.y))
    }
}

pub fn remember_placement(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(LYRICS) else {
        return;
    };
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) {
        return;
    }
    let (Ok(position), Ok(size), Ok(scale)) = (
        window.outer_position(),
        window.inner_size(),
        window.scale_factor(),
    ) else {
        return;
    };
    if size.width == 0 || size.height == 0 || !scale.is_finite() || scale <= 0.0 {
        return;
    }
    if let Ok(store) = app.store("settings.json") {
        let size = size.to_logical::<f64>(scale);
        let placement = LyricsPlacement {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        };
        store.set(PLACEMENT_KEY, serde_json::json!(placement));
        let _ = store.save();
    }
}

fn restore_placement(window: &WebviewWindow) {
    let saved = window
        .app_handle()
        .store("settings.json")
        .ok()
        .and_then(|store| store.get(PLACEMENT_KEY))
        .and_then(|value| serde_json::from_value::<LyricsPlacement>(value).ok());
    let Some(placement) = saved else {
        // Earlier versions tracked this window with the generic window-state plugin.
        let _ = window.restore_state(StateFlags::SIZE | StateFlags::POSITION);
        return;
    };
    let position = window.available_monitors().ok().and_then(|monitors| {
        monitors
            .iter()
            .find_map(|monitor| placement.position_on_display(*monitor.position(), *monitor.size()))
    });
    if let Some(position) = position {
        let _ = window.set_position(position);
    }
    if placement.width.is_finite()
        && placement.height.is_finite()
        && placement.width >= 320.0
        && placement.height >= 176.0
    {
        let _ = window.set_size(LogicalSize::new(placement.width, placement.height));
    }
    if position.is_none() {
        let _ = window.center();
    }
}

#[derive(Debug, PartialEq)]
struct UnlockPlacement {
    x: f64,
    y: f64,
    hovered: bool,
}
// Inputs share screen units: macOS uses global logical points; other desktop
// runtimes use physical pixels. Keep negative monitor coordinates intact.
fn unlock_placement(
    origin: (f64, f64),
    size: (f64, f64),
    cursor: (f64, f64),
    scale: f64,
) -> Option<UnlockPlacement> {
    if ![
        origin.0, origin.1, size.0, size.1, cursor.0, cursor.1, scale,
    ]
    .iter()
    .all(|n| n.is_finite())
        || scale <= 0.0
        || size.0 < (UNLOCK_WIDTH + 14.0) * scale
        || size.1 < (UNLOCK_HEIGHT + 5.0) * scale
    {
        return None;
    }
    Some(UnlockPlacement {
        x: origin.0 + size.0 - (UNLOCK_WIDTH + 14.0) * scale,
        y: origin.1 + 5.0 * scale,
        hovered: cursor.0 >= origin.0
            && cursor.0 < origin.0 + size.0
            && cursor.1 >= origin.1
            && cursor.1 < origin.1 + size.1,
    })
}

// `unlock_placement` is the button position; convert it to the auxiliary
// window rectangle. The button sits in the window's top-right corner.
#[cfg(any(not(target_os = "macos"), test))]
fn unlock_window_rect(button_x: f64, button_y: f64, scale: f64) -> (f64, f64, f64, f64) {
    (
        button_x - (UNLOCK_WINDOW_WIDTH - UNLOCK_WIDTH) * scale,
        button_y,
        UNLOCK_WINDOW_WIDTH,
        UNLOCK_WINDOW_HEIGHT,
    )
}

#[cfg(any(all(target_os = "linux", not(target_env = "ohos")), test))]
fn unlock_input_shape_rect_for(window_width: f64) -> (i32, i32, i32, i32) {
    (
        (window_width - UNLOCK_WIDTH).round() as i32,
        0,
        UNLOCK_WIDTH.round() as i32,
        UNLOCK_HEIGHT.round() as i32,
    )
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
fn apply_linux_unlock_input_shape(button: &WebviewWindow) {
    let window = button.clone();
    let _ = button.run_on_main_thread(move || {
        use gtk::prelude::WidgetExt;
        if let Ok(gtk_window) = window.gtk_window() {
            let (x, y, width, height) = unlock_input_shape_rect_for(UNLOCK_WINDOW_WIDTH);
            let rect = gtk::cairo::RectangleInt::new(x, y, width, height);
            let region = gtk::cairo::Region::create_rectangle(&rect);
            gtk_window.input_shape_combine_region(Some(&region));
            if let Some(gdk_window) = gtk_window.window() {
                gdk_window.input_shape_combine_region(&region, 0, 0);
            }
        }
    });
}

#[cfg(any(target_os = "macos", test))]
fn mac_unlock_placement(
    origin: (f64, f64),
    size: (f64, f64),
    cursor: (f64, f64),
    window_scale: f64,
    cursor_scale: f64,
) -> Option<UnlockPlacement> {
    if !window_scale.is_finite()
        || window_scale <= 0.0
        || !cursor_scale.is_finite()
        || cursor_scale <= 0.0
    {
        return None;
    }
    unlock_placement(
        (origin.0 / window_scale, origin.1 / window_scale),
        (size.0 / window_scale, size.1 / window_scale),
        (cursor.0 / cursor_scale, cursor.1 / cursor_scale),
        1.0,
    )
}

fn sync_unlock(
    floating: &WebviewWindow,
    button: &WebviewWindow,
    previous: &mut Option<(f64, f64, f64)>,
) -> tauri::Result<()> {
    let origin = floating.inner_position()?;
    let size = floating.inner_size()?;
    let cursor = floating.cursor_position()?;
    let scale = floating.scale_factor()?;
    #[cfg(target_os = "macos")]
    let layout = {
        // Tao's global cursor uses the primary display scale, whereas a window's
        // origin uses its own display scale. Normalize before mixed-DPI hit tests.
        let cursor_scale = floating
            .primary_monitor()?
            .map(|m| m.scale_factor())
            .unwrap_or(scale);
        mac_unlock_placement(
            (origin.x as f64, origin.y as f64),
            (size.width as f64, size.height as f64),
            (cursor.x, cursor.y),
            scale,
            cursor_scale,
        )
    };
    #[cfg(not(target_os = "macos"))]
    let layout = unlock_placement(
        (origin.x as f64, origin.y as f64),
        (size.width as f64, size.height as f64),
        (cursor.x, cursor.y),
        scale,
    );
    let layout = layout
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("Invalid unlock placement")))?;
    if !layout.hovered || !floating.is_visible()? || floating.is_minimized()? {
        if button.is_visible()? {
            button.hide()?;
        }
        return Ok(());
    }
    let placement = (layout.x, layout.y, scale);
    let was_visible = button.is_visible()?;
    #[cfg(target_os = "macos")]
    {
        if previous.as_ref() != Some(&placement) {
            button.set_position(tauri::LogicalPosition::new(layout.x, layout.y))?;
            *previous = Some(placement);
        }
        if !was_visible {
            button.show()?;
        }
    }
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        // X11 ignores moves for hidden windows; map first, then apply size and
        // position. Re-apply on every show because the window manager may
        // center a newly mapped window.
        if !was_visible {
            button.show()?;
        }
        if previous.as_ref() != Some(&placement) || !was_visible {
            let (window_x, window_y, window_width, window_height) =
                unlock_window_rect(layout.x, layout.y, scale);
            button.set_size(tauri::PhysicalSize::new(
                (window_width * scale).round() as u32,
                (window_height * scale).round() as u32,
            ))?;
            button.set_position(tauri::PhysicalPosition::new(
                window_x.round() as i32,
                window_y.round() as i32,
            ))?;
            apply_linux_unlock_input_shape(button);
            *previous = Some(placement);
        }
    }
    #[cfg(all(
        not(target_os = "macos"),
        not(all(target_os = "linux", not(target_env = "ohos")))
    ))]
    {
        if previous.as_ref() != Some(&placement) {
            let (window_x, window_y, window_width, window_height) =
                unlock_window_rect(layout.x, layout.y, scale);
            button.set_position(tauri::PhysicalPosition::new(
                window_x.round() as i32,
                window_y.round() as i32,
            ))?;
            button.set_size(tauri::PhysicalSize::new(
                (window_width * scale).round() as u32,
                (window_height * scale).round() as u32,
            ))?;
            *previous = Some(placement);
        }
        if !was_visible {
            button.show()?;
        }
    }
    Ok(())
}

impl FloatingLyrics {
    fn ready_document(&self) -> Option<String> {
        let serial = self.button.load(Ordering::Acquire);
        self.ready
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(owner, _)| *owner == serial)
            .map(|(_, id)| id.clone())
    }
    fn acknowledged(&self) -> bool {
        self.ready_document()
            .is_some_and(|doc| crate::interface::drawing_budget::document_matches(UNLOCK, &doc))
    }
    fn forget_button(&self) {
        *self.ready.lock().unwrap() = None;
    }
    fn supervision_active(&self, serial: u64, supervisor: u64) -> bool {
        self.enabled.load(Ordering::Acquire)
            && self.button.load(Ordering::Acquire) == serial
            && self.supervisor.load(Ordering::Acquire) == supervisor
    }
}

fn validate_button(window: &WebviewWindow, document: &str) -> Result<(), String> {
    if !crate::interface::drawing_budget::document_matches(UNLOCK, document)
        || window
            .state::<FloatingLyrics>()
            .failed
            .load(Ordering::Acquire)
    {
        return Err("解锁页面已失效".into());
    }
    let active = window
        .app_handle()
        .get_webview_window(UNLOCK)
        .ok_or("解锁窗口已关闭")?;
    #[cfg(target_os = "macos")]
    if active.ns_window().map_err(|e| e.to_string())?
        != window.ns_window().map_err(|e| e.to_string())?
    {
        return Err("解锁窗口已过期".into());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = active;
    Ok(())
}

// Called under lifecycle. Invalidate callbacks before queuing native teardown.
fn fail_open(app: &tauri::AppHandle) {
    let state = app.state::<FloatingLyrics>();
    state.button.fetch_add(1, Ordering::AcqRel);
    state.forget_button();
    state.failed.store(true, Ordering::Release);
    state.locked.store(false, Ordering::Release);
    if let Some(floating) = app.get_webview_window(LYRICS) {
        let _ = floating.set_ignore_cursor_events(false);
        let _ = floating.set_resizable(true);
    }
    if let Some(button) = app.get_webview_window(UNLOCK) {
        let _ = button.hide();
        let _ = button.destroy();
    }
    let _ = app.emit_to("main", "floating-lyrics-unlock", ());
}

async fn ensure_unlock(app: &tauri::AppHandle, floating: &WebviewWindow) -> Result<(), String> {
    let state = app.state::<FloatingLyrics>();
    if let Some(old) = app.get_webview_window(UNLOCK) {
        if !state.failed.load(Ordering::Acquire)
            && (state.ready_document().is_none() || state.acknowledged())
        {
            start_supervisor(app.clone(), state.button.load(Ordering::Acquire));
            return Ok(());
        }
        state.forget_button();
        state.button.fetch_add(1, Ordering::AcqRel);
        floating
            .set_ignore_cursor_events(false)
            .map_err(|e| e.to_string())?;
        floating.set_resizable(true).map_err(|e| e.to_string())?;
        retire(old).await?;
    }
    state.failed.store(false, Ordering::Release);
    state.forget_button();
    #[cfg(target_os = "macos")]
    let _ = floating;
    let button = WebviewWindowBuilder::new(
        app,
        UNLOCK,
        WebviewUrl::App("index.html?window=lyrics-unlock".into()),
    )
    .title("解锁悬浮歌词")
    .inner_size(UNLOCK_WINDOW_WIDTH, UNLOCK_WINDOW_HEIGHT)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .focusable(false)
    .accept_first_mouse(true)
    .visible(false);
    // AppKit child windows inherit their parent's ordering/hiding behavior.
    // Keep the button independent so it can show above a mouse-ignoring window.
    #[cfg(not(target_os = "macos"))]
    let button = button.parent(floating).map_err(|e| e.to_string())?;

    let button =
        crate::interface::drawing_budget::build_auxiliary(button).map_err(|e| e.to_string())?;
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    apply_linux_unlock_input_shape(&button);
    let handle = app.clone();
    let serial = state.button.fetch_add(1, Ordering::AcqRel) + 1;
    button.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let a = handle.clone();
            tauri::async_runtime::spawn(async move {
                let state = a.state::<FloatingLyrics>();
                let _guard = state.lifecycle.lock().await;
                if state.button.load(Ordering::Acquire) == serial {
                    state.forget_button();
                    if state.locked.load(Ordering::Acquire)
                        && a.get_webview_window(LYRICS).is_some()
                    {
                        fail_open(&a);
                    }
                }
            });
        }
    });
    start_supervisor(app.clone(), serial);
    Ok(())
}

fn start_supervisor(app: tauri::AppHandle, serial: u64) {
    let state = app.state::<FloatingLyrics>();
    if !state.enabled.load(Ordering::Acquire) {
        return;
    }
    let supervisor = state.supervisor.fetch_add(1, Ordering::AcqRel) + 1;
    supervise_button(app, serial, supervisor);
}

// No frame traffic. Probe only a locked channel. A hidden WKWebView can
// suspend timers and callbacks. A single delayed reply (e.g. sleep) is not
// evidence of failure. A replaced document or missing control is definitive.
fn supervise_button(app: tauri::AppHandle, serial: u64, supervisor: u64) {
    tauri::async_runtime::spawn(async move {
        let mut misses = 0;
        let start = std::time::Instant::now();
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            let state = app.state::<FloatingLyrics>();
            if !state.supervision_active(serial, supervisor) {
                return;
            }
            let current = state.ready_document();
            if current.is_none() && start.elapsed().as_secs() < 4 {
                continue;
            }
            if let Some(doc) = current.as_ref()
                && crate::interface::drawing_budget::document_matches(UNLOCK, doc)
                && let Some(button) = app.get_webview_window(UNLOCK)
            {
                if !state.locked.load(Ordering::Acquire) {
                    misses = 0;
                    continue;
                }
                let (tx, mut rx) = tokio::sync::mpsc::channel(1);
                let check = format!(
                    "window.__BM_DOCUMENT__ === '{doc}' && !!document.querySelector('.floating-unlock-window button:not(:disabled)') && typeof window.__TAURI_INTERNALS__?.invoke === 'function'"
                );
                if button
                    .eval_with_callback(check, move |s| {
                        let _ = tx.try_send(s == "true");
                    })
                    .is_ok()
                {
                    match tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv()).await {
                        Ok(Some(true)) => {
                            misses = 0;
                            continue;
                        }
                        Err(_) if !button.is_visible().unwrap_or(false) => {
                            misses = 0;
                            continue;
                        }
                        Err(_) if misses == 0 => {
                            misses += 1;
                            continue;
                        }
                        _ => {}
                    }
                }
            }
            let _guard = state.lifecycle.lock().await;
            if !state.supervision_active(serial, supervisor) {
                return;
            }
            if state.ready_document() != current {
                continue;
            }
            fail_open(&app);
            return;
        }
    });
}

#[test]
fn acknowledgement_belongs_to_one_button_incarnation() {
    let state = FloatingLyrics::default();
    *state.ready.lock().unwrap() = Some((0, "doc".into()));
    assert_eq!(state.ready_document().as_deref(), Some("doc"));
    state.button.fetch_add(1, Ordering::AcqRel);
    assert!(state.ready_document().is_none());
    state.forget_button();
    assert!(!state.acknowledged());
}

fn can_pass_through(requested: bool, ready: bool, live: bool) -> bool {
    requested && ready && live
}

#[test]
fn never_ignore_pointer_without_a_live_ready_button() {
    assert!(!can_pass_through(true, false, true));
    assert!(!can_pass_through(true, true, false));
    assert!(!can_pass_through(false, true, true));
    assert!(can_pass_through(true, true, true));
}

// destroy() only queues a Tao event. Keep the lifecycle mutex until the
// old label is gone, so a fast reopen cannot show a retiring native window.
async fn retire(window: WebviewWindow) -> Result<(), String> {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    window.destroy().map_err(|e| e.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while app.get_webview_window(&label).is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .map_err(|_| "窗口仍在关闭".to_owned())
}

async fn apply_lock(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<FloatingLyrics>();
    let Some(floating) = app.get_webview_window(LYRICS) else {
        return Ok(());
    };
    if !state.enabled.load(Ordering::Acquire) {
        floating
            .set_ignore_cursor_events(false)
            .map_err(|e| e.to_string())?;
        floating.set_resizable(true).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let locked = state.locked.load(Ordering::Acquire);
    if locked {
        ensure_unlock(app, &floating).await?;
    }
    let transparent = can_pass_through(
        locked,
        state.acknowledged(),
        app.get_webview_window(UNLOCK).is_some(),
    );
    floating
        .set_ignore_cursor_events(transparent)
        .map_err(|e| e.to_string())?;
    floating
        .set_resizable(!transparent)
        .map_err(|e| e.to_string())?;
    if !locked && let Some(button) = app.get_webview_window(UNLOCK) {
        button.hide().map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        {
            state.button.fetch_add(1, Ordering::AcqRel);
            state.forget_button();
            retire(button).await?;
        }
    }
    Ok(())
}

fn watch_unlock(app: tauri::AppHandle, generation: u64) {
    tauri::async_runtime::spawn(async move {
        let queued = Arc::new(AtomicBool::new(false));
        let placement = Arc::new(Mutex::new(None));
        let mut last_button = 0;
        let mut timer = tokio::time::interval(std::time::Duration::from_millis(80));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            timer.tick().await;
            let state = app.state::<FloatingLyrics>();
            if state.watcher.load(Ordering::Acquire) != generation {
                break;
            }
            if !state.locked.load(Ordering::Acquire) || !state.acknowledged() {
                continue;
            }
            // Batch all AppKit reads/writes on the UI thread, without blocking a
            // runtime worker on a sequence of cross-thread getters. At most one
            // batch may wait in the event queue while the app is busy.
            if queued.swap(true, Ordering::AcqRel) {
                continue;
            }
            let button_id = state.button.load(Ordering::Acquire);
            if last_button != button_id {
                last_button = button_id;
                *placement.lock().unwrap() = None;
            }
            let handle = app.clone();
            let pending = queued.clone();
            let previous = placement.clone();
            if app
                .run_on_main_thread(move || {
                    let state = handle.state::<FloatingLyrics>();
                    if state.button.load(Ordering::Acquire) == button_id
                        && state.watcher.load(Ordering::Acquire) == generation
                        && state.locked.load(Ordering::Acquire)
                        && state.acknowledged()
                        && let (Some(floating), Some(button)) = (
                            handle.get_webview_window(LYRICS),
                            handle.get_webview_window(UNLOCK),
                        )
                        && sync_unlock(&floating, &button, &mut previous.lock().unwrap()).is_err()
                    {
                        let a = handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let state = a.state::<FloatingLyrics>();
                            let _guard = state.lifecycle.lock().await;
                            if state.button.load(Ordering::Acquire) == button_id
                                && state.watcher.load(Ordering::Acquire) == generation
                                && state.locked.load(Ordering::Acquire)
                            {
                                fail_open(&a);
                            }
                        });
                    }
                    pending.store(false, Ordering::Release);
                })
                .is_err()
            {
                queued.store(false, Ordering::Release);
                break;
            }
        }
    });
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn floating_lyrics_snapshot(
    window: WebviewWindow,
    state: tauri::State<'_, FloatingLyrics>,
) -> Value {
    let stored = state.frame.lock().unwrap();
    if window.label() == UNLOCK {
        return serde_json::json!({"theme":stored["theme"]});
    }
    stored.clone()
}

// Each window owns a full reconnect snapshot. Transport never clones that
// snapshot for a clock tick. A content identifier also fences late deltas.
pub(crate) fn lyric_packet(stored: &mut Value, mut packet: Value) -> Result<Value, String> {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    if !packet.is_object() {
        return Err("无效的歌词消息".into());
    }
    let serial = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
    let full = packet["lines"].is_array();
    if !full
        && (!stored["lines"].is_array()
            || packet["binding"].as_str().is_none()
            || packet["binding"] != stored["binding"])
    {
        return Err("歌词内容版本已失效".into());
    }
    let same = !full
        || (stored["driver"] == packet["driver"]
            && stored["id"] == packet["id"]
            && stored["lines"] == packet["lines"]
            && stored["contentVersion"].is_u64());
    packet["delivery"] = serial.into();
    packet["contentVersion"] = if same {
        stored["contentVersion"].clone()
    } else {
        serial.into()
    };
    if same {
        packet.as_object_mut().unwrap().remove("lines");
        if packet["clockOnly"] == true {
            for key in ["position", "rate", "playing", "capturedAt", "delivery"] {
                stored[key] = packet[key].clone()
            }
        } else {
            let lines = stored["lines"].take();
            *stored = packet.clone();
            stored["lines"] = lines;
        }
    } else {
        *stored = packet.clone();
    }
    Ok(packet)
}

#[cfg(test)]
mod packet_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn clock_cannot_resurrect_a_previous_timeline() {
        let mut stored = Value::Null;
        let content = json!({"id":"a","lines":[{"text":"verse"}],"binding":"a","position":0});
        let first = lyric_packet(&mut stored, content.clone()).unwrap();
        assert!(first["lines"].is_array());
        let ptr = stored["lines"].as_array().unwrap().as_ptr();
        assert!(
            lyric_packet(&mut stored, content)
                .unwrap()
                .get("lines")
                .is_none()
        );
        let clock = lyric_packet(
            &mut stored,
            json!({"clockOnly":true,"binding":"a","position":3}),
        )
        .unwrap();
        assert!(clock.get("lines").is_none());
        assert_eq!(ptr, stored["lines"].as_array().unwrap().as_ptr());
        assert_eq!(clock["contentVersion"], first["contentVersion"]);
        assert_eq!(stored["position"], 3);
        let next = lyric_packet(&mut stored, json!({"id":"a","binding":"b","lines":[]})).unwrap();
        assert_ne!(next["contentVersion"], first["contentVersion"]);
        assert!(lyric_packet(&mut stored, clock).is_err());
        assert_eq!(stored["lines"], json!([]));
    }
}

#[cfg(any(bm_output, test))]
fn merge_driver(stored: &mut Value, frame: &Value) -> Result<Option<Value>, String> {
    if frame["clockOnly"] == true
        || frame["id"] != stored["id"]
        || !frame["driver"].is_string()
        || frame["driver"] != stored["driver"]
    {
        return Ok(None);
    }
    let Some(rev) = frame["timelineRevision"].as_u64() else {
        return Ok(None);
    };
    if let Some(last) = stored["timelineRevision"].as_u64()
        && (last > rev || (last == rev && frame["binding"] != stored["pageBinding"]))
    {
        return Ok(None);
    }
    if !frame["binding"].is_string() {
        return Ok(None);
    }
    let mut packet = stored.clone();
    packet["clockOnly"] = false.into();
    packet["timelineRevision"] = rev.into();
    packet["pageBinding"] = frame["binding"].clone();
    for k in [
        "theme",
        "fontSize",
        "locked",
        "language",
        "alignment",
        "activeColor",
        "inactiveColor",
        "background",
        "backgroundTone",
        "backgroundOpacity",
        "biasMs",
        "subtitles",
    ] {
        if matches!(k, "biasMs" | "subtitles") && frame["querying"] == true {
            continue;
        }
        if let Some(value) = frame.get(k) {
            if matches!(k, "biasMs" | "subtitles") {
                packet[format!("page_{k}")] = true.into();
            }
            packet[k] = value.clone()
        }
    }
    for k in ["title", "artist"] {
        if frame[k].as_str().is_some_and(|v| !v.trim().is_empty()) {
            packet[k] = frame[k].clone();
            packet[format!("page_{k}")] = true.into();
        }
    }
    if frame["lines"].is_array() && frame["querying"] != true {
        packet["lines"] = frame["lines"].clone();
        packet["pageTimeline"] = true.into();
    }
    lyric_packet(stored, packet).map(Some)
}
#[test]
fn desktop_lyric_deltas_are_bound_and_empty_is_explicit() {
    use serde_json::json;
    let mut stored = Value::Null;
    lyric_packet(&mut stored,json!({"driver":"new","binding":"new","id":"same","lines":[{"text":"current"}],"playing":false})).unwrap();
    let mut page = json!({"driver":"new","binding":"page","id":"same","timelineRevision":2,"biasMs":600,"background":true,"backgroundTone":"dark","backgroundOpacity":70});
    assert!(
        merge_driver(&mut stored, &page)
            .unwrap()
            .unwrap()
            .get("lines")
            .is_none()
    );
    assert_eq!(stored["biasMs"], 600);
    assert_eq!(stored["background"], true);
    assert_eq!(stored["backgroundTone"], "dark");
    assert_eq!(stored["backgroundOpacity"], 70);
    page["lines"] = json!([]);
    page["biasMs"] = 0.into();
    page["querying"] = true.into();
    merge_driver(&mut stored, &page).unwrap();
    assert_eq!(stored["biasMs"], 600);
    assert_eq!(stored["lines"][0]["text"], "current");
    page["querying"] = false.into();
    assert_eq!(
        merge_driver(&mut stored, &page).unwrap().unwrap()["lines"],
        json!([])
    );
    page["lines"] = json!([{"text":"late"}]);
    page["timelineRevision"] = 1.into();
    assert!(merge_driver(&mut stored, &page).unwrap().is_none());
    page["driver"] = "old".into();
    page["timelineRevision"] = 3.into();
    assert!(merge_driver(&mut stored, &page).unwrap().is_none());
    assert_eq!(stored["lines"], json!([]));
}

#[test]
fn supervision_stops_when_disabled_and_merged_driver_keeps_theme() {
    use serde_json::json;
    let state = FloatingLyrics::default();
    assert!(!state.supervision_active(0, 0));
    state.enabled.store(true, Ordering::Release);
    let serial = state.button.fetch_add(1, Ordering::AcqRel) + 1;
    let supervisor = state.supervisor.fetch_add(1, Ordering::AcqRel) + 1;
    assert!(state.supervision_active(serial, supervisor));
    // Disabling immediately stops button supervision polling.
    state.enabled.store(false, Ordering::Release);
    state.supervisor.fetch_add(1, Ordering::AcqRel);
    assert!(!state.supervision_active(serial, supervisor));
    // Re-enabling starts a fresh supervisor generation while keeping old tasks retired.
    state.enabled.store(true, Ordering::Release);
    let next_supervisor = state.supervisor.fetch_add(1, Ordering::AcqRel) + 1;
    assert!(!state.supervision_active(serial, supervisor));
    assert!(state.supervision_active(serial, next_supervisor));

    let mut stored = Value::Null;
    lyric_packet(
        &mut stored,
        json!({"driver":"drv","binding":"drv","id":"track","lines":[{"text":"line"}],"playing":true}),
    )
    .unwrap();
    let merged = merge_driver(
        &mut stored,
        &json!({"driver":"drv","binding":"page","id":"track","timelineRevision":1,"theme":"light","title":"Chapter 2 - Song","artist":"Edited Artist"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(merged.get("theme"), Some(&json!("light")));
    assert_eq!(merged.get("title"), Some(&json!("Chapter 2 - Song")));
    assert_eq!(merged.get("artist"), Some(&json!("Edited Artist")));
    assert_eq!(stored["title"], "Chapter 2 - Song");
    assert_eq!(stored["artist"], "Edited Artist");
    assert_eq!(stored["page_title"], true);
    assert_eq!(stored["page_artist"], true);

    // Blank title/artist in a page frame must not erase existing non-empty values.
    let kept = merge_driver(
        &mut stored,
        &json!({"driver":"drv","binding":"page","id":"track","timelineRevision":2,"title":"  ","artist":""}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(kept.get("title"), Some(&json!("Chapter 2 - Song")));
    assert_eq!(kept.get("artist"), Some(&json!("Edited Artist")));
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn floating_lyrics_update(
    window: WebviewWindow,
    state: tauri::State<'_, FloatingLyrics>,
    frame: Value,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("此窗口不能修改播放状态".into());
    }
    if frame.to_string().len() > 1_000_000 {
        return Err("歌词内容过长".into());
    }
    let frame = {
        #[cfg(bm_output)]
        let merged = if crate::desktop_output::active() {
            let mut stored = state.frame.lock().unwrap();
            if stored["driver"].is_string() {
                if !frame["document"].as_str().is_some_and(|id| {
                    crate::interface::drawing_budget::document_matches("main", id)
                }) {
                    return Ok(());
                }
                if frame["document"] != stored["document"] {
                    stored["timelineRevision"] = Value::Null;
                    stored["document"] = frame["document"].clone();
                }
                let Some(packet) = merge_driver(&mut stored, &frame)? else {
                    return Ok(());
                };
                Some(packet)
            } else {
                None
            }
        } else {
            None
        };
        #[cfg(not(bm_output))]
        let merged: Option<Value> = None;
        match merged {
            Some(packet) => packet,
            None => lyric_packet(&mut state.frame.lock().unwrap(), frame)?,
        }
    };
    if let Some(theme) = frame.get("theme")
        && let Some(button) = window.app_handle().get_webview_window(UNLOCK)
    {
        let _ = button.emit("floating-lyrics-theme", theme.clone());
    }
    window
        .app_handle()
        .emit_to(LYRICS, "floating-lyrics-frame", frame)
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn floating_lyrics_enable(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    let app = window.app_handle();
    let state = app.state::<FloatingLyrics>();
    let _lifecycle = state.lifecycle.lock().await;
    if !enabled {
        state.enabled.store(false, Ordering::Release);
        state.watcher.fetch_add(1, Ordering::AcqRel);
        state.supervisor.fetch_add(1, Ordering::AcqRel);
        remember_placement(app);
        #[cfg(target_os = "macos")]
        {
            state.button.fetch_add(1, Ordering::AcqRel);
            state.forget_button();
            if let Some(floating) = app.get_webview_window(LYRICS) {
                floating
                    .set_ignore_cursor_events(false)
                    .map_err(|e| e.to_string())?;
                retire(floating).await?;
            }
            if let Some(button) = app.get_webview_window(UNLOCK) {
                retire(button).await?;
            }
            *state.frame.lock().unwrap() = Value::Null;
        }
        #[cfg(not(target_os = "macos"))]
        {
            if let Some(button) = app.get_webview_window(UNLOCK) {
                button.hide().map_err(|e| e.to_string())?;
            }
            if let Some(floating) = app.get_webview_window(LYRICS) {
                floating.hide().map_err(|e| e.to_string())?;
            }
        }
        let _ = app.emit_to("main", "floating-lyrics-closed", ());
        return Ok(());
    }
    if window.label() != "main" {
        return Err("请从主窗口开启悬浮歌词".into());
    }
    state.enabled.store(true, Ordering::Release);
    if let Some(floating) = app.get_webview_window(LYRICS) {
        if (!cfg!(target_os = "macos") || state.locked.load(Ordering::Acquire))
            && let Err(error) = ensure_unlock(app, &floating).await
        {
            fail_open(app);
            if !cfg!(target_os = "macos") {
                state.enabled.store(false, Ordering::Release);
                state.supervisor.fetch_add(1, Ordering::AcqRel);
                return Err(error);
            }
        }
        if let Err(error) = apply_lock(app).await {
            fail_open(app);
            if !cfg!(target_os = "macos") {
                state.enabled.store(false, Ordering::Release);
                state.supervisor.fetch_add(1, Ordering::AcqRel);
                return Err(error);
            }
        }
        if let Err(error) = floating.show().map_err(|e| e.to_string()) {
            state.enabled.store(false, Ordering::Release);
            state.supervisor.fetch_add(1, Ordering::AcqRel);
            return Err(error);
        }
        let generation = state.watcher.fetch_add(1, Ordering::AcqRel) + 1;
        watch_unlock(app.clone(), generation);
        return Ok(());
    }
    state.forget_button();
    let floating = crate::interface::drawing_budget::build_auxiliary(
        WebviewWindowBuilder::new(
            app,
            LYRICS,
            WebviewUrl::App("index.html?window=lyrics".into()),
        )
        .title("BiliMusic 悬浮歌词")
        .inner_size(720.0, 176.0)
        .min_inner_size(320.0, 176.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .focused(false)
        .visible(false),
    )
    .map_err(|e| {
        state.enabled.store(false, Ordering::Release);
        state.supervisor.fetch_add(1, Ordering::AcqRel);
        e.to_string()
    })?;
    if (!cfg!(target_os = "macos") || state.locked.load(Ordering::Acquire))
        && let Err(error) = ensure_unlock(app, &floating).await
    {
        fail_open(app);
        if !cfg!(target_os = "macos") {
            state.enabled.store(false, Ordering::Release);
            state.supervisor.fetch_add(1, Ordering::AcqRel);
            let _ = floating.close();
            return Err(error);
        }
    }
    let handle = app.clone();
    let generation = state.watcher.fetch_add(1, Ordering::AcqRel) + 1;
    floating.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
            remember_placement(&handle);
        }
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let state = handle.state::<FloatingLyrics>();
            #[cfg(target_os = "macos")]
            if state.watcher.load(Ordering::Acquire) != generation {
                return;
            }
            state.enabled.store(false, Ordering::Release);
            state.supervisor.fetch_add(1, Ordering::AcqRel);
            let destroyed_generation = state.watcher.fetch_add(1, Ordering::AcqRel) + 1;
            {
                state.forget_button();
                let app = handle.clone();
                // Window event listeners are called while runtime listener
                // locks are held. Close the companion outside that callback.
                tauri::async_runtime::spawn(async move {
                    let state = app.state::<FloatingLyrics>();
                    let _guard = state.lifecycle.lock().await;
                    if app
                        .state::<FloatingLyrics>()
                        .watcher
                        .load(Ordering::Acquire)
                        != destroyed_generation
                    {
                        return;
                    }
                    if let Some(button) = app.get_webview_window(UNLOCK) {
                        let _ = button.close();
                    }
                    let _ = app.emit_to("main", "floating-lyrics-closed", ());
                });
            }
        }
    });
    let (shown, result) = tokio::sync::oneshot::channel();
    let opening = floating.clone();
    floating
        .run_on_main_thread(move || {
            restore_placement(&opening);
            let _ = shown.send(opening.show().map_err(|error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;
    result.await.map_err(|error| error.to_string())??;
    watch_unlock(app.clone(), generation);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn floating_lyrics_control(window: WebviewWindow, action: String) -> Result<(), String> {
    if !["toggle", "previous", "next"].contains(&action.as_str()) {
        return Err("不支持的播放操作".into());
    }
    #[cfg(bm_output)]
    if crate::desktop_output::command(window.app_handle(), &action, 0.) {
        return Ok(());
    }
    window
        .app_handle()
        .emit_to("main", "floating-lyrics-control", action)
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn floating_lyrics_configure(window: WebviewWindow, locked: bool) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请从主窗口调整锁定状态".into());
    }
    let app = window.app_handle();
    let state = app.state::<FloatingLyrics>();
    let _guard = state.lifecycle.lock().await;
    state.locked.store(locked, Ordering::Release);
    apply_lock(app).await.inspect_err(|_| fail_open(app))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn floating_lyrics_unlock_ready(
    window: WebviewWindow,
    document: String,
) -> Result<(), String> {
    if window.label() != UNLOCK {
        return Err("无效的歌词按钮窗口".into());
    }
    let app = window.app_handle();
    let state = app.state::<FloatingLyrics>();
    let _guard = state.lifecycle.lock().await;
    validate_button(&window, &document)?;
    if state.ready_document().is_some_and(|id| id != document) {
        fail_open(app);
        return Err("解锁页面已更换".into());
    }
    *state.ready.lock().unwrap() = Some((state.button.load(Ordering::Acquire), document));
    apply_lock(app).await.inspect_err(|_| fail_open(app))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn floating_lyrics_unlock(window: WebviewWindow, document: String) -> Result<(), String> {
    if window.label() != UNLOCK {
        return Err("请使用悬浮歌词解锁按钮".into());
    }
    let app = window.app_handle();
    let state = app.state::<FloatingLyrics>();
    let _guard = state.lifecycle.lock().await;
    validate_button(&window, &document)?;
    if !state.acknowledged() {
        return Err("解锁页面尚未就绪".into());
    }
    state.locked.store(false, Ordering::Release);
    apply_lock(app).await.inspect_err(|_| fail_open(app))?;
    app.emit_to("main", "floating-lyrics-unlock", ())
        .map_err(|e| e.to_string())
}

pub(crate) const PLUGIN_WINDOW_LABEL_PREFIX: &str = "plugin-lyrics-";

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PluginWindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

pub(crate) fn plugin_window_geometry(
    window: &WebviewWindow,
    requested: PluginWindowGeometry,
) -> PluginWindowGeometry {
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let width = requested.width.clamp(240, 1600);
    let height = requested.height.clamp(120, 900);
    let monitors = window.available_monitors().unwrap_or_default();
    let px = |value: i32| f64::from(value) * scale;
    let on_display = monitors.iter().any(|monitor| {
        let origin = monitor.position();
        let size = monitor.size();
        px(requested.x) >= f64::from(origin.x)
            && px(requested.x) < f64::from(origin.x) + f64::from(size.width)
            && px(requested.y) >= f64::from(origin.y)
            && px(requested.y) < f64::from(origin.y) + f64::from(size.height)
    });
    if on_display || monitors.is_empty() {
        return PluginWindowGeometry {
            x: requested.x,
            y: requested.y,
            width,
            height,
        };
    }
    let monitor = window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| monitors.into_iter().next());
    let Some(monitor) = monitor else {
        return PluginWindowGeometry {
            x: requested.x,
            y: requested.y,
            width,
            height,
        };
    };
    let origin = monitor.position();
    let size = monitor.size();
    let monitor_scale = monitor.scale_factor();
    let monitor_scale = if monitor_scale.is_finite() && monitor_scale > 0.0 {
        monitor_scale
    } else {
        scale
    };
    let monitor_x = f64::from(origin.x) / monitor_scale;
    let monitor_y = f64::from(origin.y) / monitor_scale;
    let monitor_width = f64::from(size.width) / monitor_scale;
    let monitor_height = f64::from(size.height) / monitor_scale;
    PluginWindowGeometry {
        x: (monitor_x + ((monitor_width - f64::from(width)) / 2.0).max(0.0)).round() as i32,
        y: (monitor_y + ((monitor_height - f64::from(height)) / 2.0).max(0.0)).round() as i32,
        width,
        height,
    }
}

pub(crate) fn apply_plugin_window_geometry(
    window: &WebviewWindow,
    requested: PluginWindowGeometry,
) -> tauri::Result<PluginWindowGeometry> {
    let geometry = plugin_window_geometry(window, requested);
    window.set_size(LogicalSize::new(
        f64::from(geometry.width),
        f64::from(geometry.height),
    ))?;
    window.set_position(LogicalPosition::new(
        f64::from(geometry.x),
        f64::from(geometry.y),
    ))?;
    Ok(geometry)
}

pub(crate) fn apply_plugin_window_transparency(
    window: &WebviewWindow,
    transparent: bool,
    light: bool,
) -> tauri::Result<()> {
    let color = if transparent {
        tauri::window::Color(0, 0, 0, 0)
    } else if light {
        tauri::window::Color(242, 245, 250, 255)
    } else {
        tauri::window::Color(11, 23, 33, 255)
    };
    window.set_background_color(Some(color))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn create_plugin_lyrics_window(
    app: &tauri::AppHandle,
    label: &str,
    width: u32,
    height: u32,
    position: Option<(i32, i32)>,
    always_on_top: bool,
    click_through: bool,
    transparent: bool,
) -> Result<(WebviewWindow, PluginWindowGeometry), String> {
    let width = width.clamp(240, 1600);
    let height = height.clamp(120, 900);
    let window = crate::interface::drawing_budget::build_auxiliary(
        WebviewWindowBuilder::new(
            app,
            label,
            WebviewUrl::App("index.html?window=plugin-lyrics".into()),
        )
        .title("BiliMusic 插件歌词")
        .inner_size(f64::from(width), f64::from(height))
        .min_inner_size(240.0, 120.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(always_on_top)
        .skip_taskbar(true)
        .resizable(!click_through)
        .focused(false)
        .visible(false),
    )
    .map_err(|error| error.to_string())?;
    let geometry = match position {
        Some((x, y)) => match apply_plugin_window_geometry(
            &window,
            PluginWindowGeometry {
                x,
                y,
                width,
                height,
            },
        ) {
            Ok(geometry) => geometry,
            Err(error) => {
                let _ = window.close();
                return Err(error.to_string());
            }
        },
        None => match center_plugin_window(&window, width, height) {
            Ok(geometry) => geometry,
            Err(error) => {
                let _ = window.close();
                return Err(error.to_string());
            }
        },
    };
    if let Err(error) = window
        .set_ignore_cursor_events(click_through)
        .and_then(|_| apply_plugin_window_transparency(&window, transparent, false))
    {
        let _ = window.close();
        return Err(error.to_string());
    }
    Ok((window, geometry))
}

pub(crate) fn center_plugin_window(
    window: &WebviewWindow,
    width: u32,
    height: u32,
) -> tauri::Result<PluginWindowGeometry> {
    let width = width.clamp(240, 1600);
    let height = height.clamp(120, 900);
    let fallback = PluginWindowGeometry {
        x: 0,
        y: 0,
        width,
        height,
    };
    let monitor = window.primary_monitor().ok().flatten().or_else(|| {
        window
            .available_monitors()
            .ok()
            .and_then(|mut list| list.drain(..).next())
    });
    let geometry = match monitor {
        Some(monitor) => {
            let origin = monitor.position();
            let size = monitor.size();
            let scale = monitor.scale_factor();
            let scale = if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            };
            let monitor_x = f64::from(origin.x) / scale;
            let monitor_y = f64::from(origin.y) / scale;
            let monitor_width = f64::from(size.width) / scale;
            let monitor_height = f64::from(size.height) / scale;
            PluginWindowGeometry {
                x: (monitor_x + ((monitor_width - f64::from(width)) / 2.0).max(0.0)).round() as i32,
                y: (monitor_y + ((monitor_height - f64::from(height)) / 2.0).max(0.0)).round()
                    as i32,
                width,
                height,
            }
        }
        None => fallback,
    };
    window.set_size(LogicalSize::new(
        f64::from(geometry.width),
        f64::from(geometry.height),
    ))?;
    window.set_position(LogicalPosition::new(
        f64::from(geometry.x),
        f64::from(geometry.y),
    ))?;
    Ok(geometry)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn saved_placement_survives_restart_and_ignores_a_disconnected_display() {
        let saved = LyricsPlacement {
            x: -1700,
            y: 400,
            width: 720.0,
            height: 176.0,
        };
        let restored: LyricsPlacement =
            serde_json::from_str(&serde_json::to_string(&saved).unwrap()).unwrap();
        assert_eq!(restored, saved);
        let display_size = PhysicalSize::new(1920, 1080);
        assert_eq!(
            restored.position_on_display(PhysicalPosition::new(-1920, 0), display_size),
            Some(PhysicalPosition::new(-1700, 400))
        );
        assert_eq!(
            restored.position_on_display(PhysicalPosition::new(0, 0), display_size),
            None
        );
    }

    #[test]
    fn unlock_bounds_remain_small_on_scaled_and_negative_displays() {
        let point =
            unlock_placement((-1920.0, 100.0), (720.0, 176.0), (-1300.0, 120.0), 1.0).unwrap();
        assert_eq!((point.x, point.y), (-1278.0, 105.0));
        assert!(point.hovered);
        let retina =
            unlock_placement((200.0, 300.0), (1440.0, 352.0), (1000.0, 400.0), 2.0).unwrap();
        assert_eq!((retina.x, retina.y), (1484.0, 310.0));
        assert!(retina.hovered);
    }
    #[test]
    fn mac_hit_test_normalizes_primary_and_window_dpi_independently() {
        let external =
            mac_unlock_placement((-1500.0, 100.0), (720.0, 176.0), (-2600.0, 240.0), 1.0, 2.0)
                .unwrap();
        assert_eq!((external.x, external.y), (-858.0, 105.0));
        assert!(external.hovered);
        let retina =
            mac_unlock_placement((200.0, 300.0), (1440.0, 352.0), (500.0, 200.0), 2.0, 1.0)
                .unwrap();
        assert_eq!((retina.x, retina.y), (742.0, 155.0));
        assert!(retina.hovered);
        assert!(mac_unlock_placement((0.0, 0.0), (720.0, 176.0), (0.0, 0.0), 1.0, 0.0).is_none());
    }
    #[test]
    fn unlock_visibility_does_not_expand_the_lyric_windows_hit_region() {
        assert!(
            !unlock_placement((0.0, 0.0), (720.0, 176.0), (720.0, 20.0), 1.0)
                .unwrap()
                .hovered
        );
        assert!(
            !unlock_placement((0.0, 0.0), (720.0, 176.0), (10.0, 176.0), 1.0)
                .unwrap()
                .hovered
        );
        assert!(
            unlock_placement((0.0, 0.0), (720.0, 176.0), (0.0, 0.0), 1.0)
                .unwrap()
                .hovered
        );
        assert!(unlock_placement((0.0, 0.0), (20.0, 10.0), (1.0, 1.0), 1.0).is_none());
        assert!(unlock_placement((0.0, 0.0), (720.0, 176.0), (1.0, 1.0), f64::NAN).is_none());
    }

    #[test]
    fn unlock_window_keeps_button_at_top_right_for_scaled_sizes() {
        for scale in [1.0, 1.5, 2.0] {
            let (button_x, button_y) = (1000.0, 120.0);
            let (window_x, window_y, window_width, window_height) =
                unlock_window_rect(button_x, button_y, scale);
            assert_eq!(window_y, button_y);
            assert_eq!(window_x + (window_width - UNLOCK_WIDTH) * scale, button_x);
            assert_eq!(window_width, UNLOCK_WINDOW_WIDTH);
            assert_eq!(window_height, UNLOCK_WINDOW_HEIGHT);
            assert!(window_width >= UNLOCK_WIDTH);
            assert!(window_height >= UNLOCK_HEIGHT);
        }
    }

    #[test]
    fn unlock_input_shape_matches_top_right_button_bounds() {
        assert_eq!(unlock_input_shape_rect_for(200.0), (136, 0, 64, 28));
        assert_eq!(unlock_input_shape_rect_for(UNLOCK_WIDTH), (0, 0, 64, 28));
    }
}

#[cfg(bm_output)]
pub(crate) fn driver_frame(app: &tauri::AppHandle, v: &Value, timeline: Option<&Value>) {
    use serde_json::json;
    let state = app.state::<FloatingLyrics>();
    let Ok(mut stored) = state.frame.lock() else {
        return;
    };
    let binding = &v["sessionId"];
    let mut packet = json!({"binding":binding,"clockOnly":true,"position":v["position"],"playing":v["advancing"],"rate":v["rate"],
 "capturedAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64});
    let metadata_updated = stored["driver"] == *binding
        && timeline.is_none()
        && ((stored["page_title"] != true
            && v["track"]["title"].is_string()
            && v["track"]["title"] != stored["title"])
            || (stored["page_artist"] != true
                && v["track"]["artist"].is_string()
                && v["track"]["artist"] != stored["artist"]));
    if stored["driver"] != *binding || timeline.is_some() || metadata_updated {
        if timeline.is_some() && stored["driver"] == *binding && stored["pageTimeline"] == true {
            return;
        }
        if stored["driver"] == *binding {
            for k in ["pageBinding", "timelineRevision", "document"] {
                packet[k] = stored[k].clone();
            }
        }
        packet["clockOnly"] = json!(false);
        packet["driver"] = binding.clone();
        packet["id"] = v["track"]["id"].clone();
        for k in ["artist", "title"] {
            let marker = format!("page_{k}");
            if stored["driver"] == *binding && stored[&marker] == true {
                packet[&marker] = true.into();
                packet[k] = stored[k].clone();
            } else {
                packet[k] = v["track"][k].clone();
            }
        }
        packet["lines"] = if metadata_updated && stored["lines"].is_array() {
            stored["lines"].clone()
        } else {
            json!([])
        };
        packet["biasMs"] = if metadata_updated {
            stored["biasMs"].clone()
        } else {
            json!(0)
        };
        if metadata_updated {
            for k in ["subtitles", "page_biasMs", "page_subtitles", "pageTimeline"] {
                if let Some(val) = stored.get(k) {
                    packet[k] = val.clone();
                }
            }
        }
        packet["locked"] = json!(state.locked.load(Ordering::Acquire));
        for k in [
            "theme",
            "fontSize",
            "language",
            "alignment",
            "activeColor",
            "inactiveColor",
            "background",
            "backgroundTone",
            "backgroundOpacity",
        ] {
            if let Some(t) = stored.get(k) {
                packet[k] = t.clone()
            }
        }
        if let Some(t) = timeline {
            for k in ["lines", "biasMs", "subtitles"] {
                let marker = format!("page_{k}");
                if stored["driver"] == *binding && stored[&marker] == true {
                    packet[&marker] = true.into();
                    packet[k] = stored[k].clone();
                } else {
                    packet[k] = t[k].clone()
                }
            }
        }
    }
    if let Ok(frame) = lyric_packet(&mut stored, packet) {
        drop(stored);
        let _ = app.emit_to(LYRICS, "floating-lyrics-frame", frame);
    }
}
