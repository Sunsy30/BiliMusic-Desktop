use serde::{Deserialize, Serialize};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};
use tauri::{
    AppHandle, Emitter, Manager, WebviewWindow,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
};

pub const LABEL: &str = "tray-player";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const PANEL_SIZE: (f64, f64) = (280., 150.);

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn opens_player(
    button: tauri::tray::MouseButton,
    state: tauri::tray::MouseButtonState,
    right_click_opens_player: bool,
) -> bool {
    use tauri::tray::{MouseButton, MouseButtonState};
    state == MouseButtonState::Up
        && (button == MouseButton::Left
            || (right_click_opens_player && button == MouseButton::Right))
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[cfg_attr(all(test, desktop), serde(rename = "TraySnapshot"))]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub id: Option<String>,
    pub title: String,
    pub artist: String,
    pub cover_url: Option<String>,
    pub duration: f64,
    pub position: f64,
    pub playing: bool,
    pub advancing: bool,
    pub rate: f64,
    pub captured_at: u64,
    pub theme: String,
}

/// 托盘菜单标题的最大显示宽度，按半角列计。
/// 与「Lemon - 米津玄師 · 歌手未知」这一行的宽度相当，超过就截断并加省略号。
const TRACK_TITLE_MAX_WIDTH: usize = 28;

fn char_width(ch: char) -> usize {
    if ch.is_ascii() { 1 } else { 2 }
}

fn track_label(title: &str, artist: &str) -> String {
    let clean_title = title.replace(['\r', '\n', '\0'], " ");
    let clean_artist = artist.replace(['\r', '\n', '\0'], " ");
    let artist_display = if clean_artist.trim().is_empty() {
        "歌手未知"
    } else {
        clean_artist.trim()
    };
    format!("{clean_title} · {artist_display}")
}

fn truncate_title(full: &str, limit: usize, measure: fn(char) -> usize) -> String {
    let mut out = String::new();
    let mut width = 0;
    for ch in full.chars() {
        let next = width + measure(ch);
        if next > limit {
            while width + measure('…') > limit {
                let Some(last) = out.pop() else { return out };
                width -= measure(last);
            }
            out.push('…');
            break;
        }
        out.push(ch);
        width = next;
    }
    out
}

fn fit_track_title(title: &str, artist: &str) -> String {
    truncate_title(
        &track_label(title, artist),
        TRACK_TITLE_MAX_WIDTH,
        char_width,
    )
    .replace('&', "&&")
}

fn windows_tooltip(label: &str) -> String {
    // NOTIFYICONDATAW.szTip 共 128 个 UTF-16 单元，末尾要留给 NUL。
    truncate_title(label, 127, char::len_utf16)
}

fn track_tooltip(snapshot: &Snapshot) -> String {
    if snapshot.id.is_none() {
        return "BiliMusic".into();
    }
    let label = track_label(&snapshot.title, &snapshot.artist);
    if cfg!(target_os = "windows") {
        windows_tooltip(&label)
    } else {
        label.chars().take(200).collect()
    }
}

/// 重建整份托盘菜单：Windows 原生菜单第一次测量后的宽度不会因文字变短而回缩，
/// 所以标题或播放状态变化时重新创建菜单，而不是原地 set_text。
fn build_menu(app: &AppHandle, snapshot: Option<&Snapshot>) -> tauri::Result<Menu<tauri::Wry>> {
    let active = snapshot.filter(|snapshot| snapshot.id.is_some());
    let title = match active {
        Some(snapshot) => fit_track_title(&snapshot.title, &snapshot.artist),
        None => "未在播放".into(),
    };
    let playing = active.is_some_and(|snapshot| snapshot.playing);
    let enabled = active.is_some();
    let track = MenuItem::with_id(app, "tray-track", title, false, None::<&str>)?;
    let show = MenuItem::with_id(app, "tray-show", "打开 BiliMusic", true, None::<&str>)?;
    let toggle = MenuItem::with_id(
        app,
        "tray-toggle",
        if playing { "暂停" } else { "播放" },
        enabled,
        None::<&str>,
    )?;
    let previous = MenuItem::with_id(app, "tray-previous", "上一首", enabled, None::<&str>)?;
    let next = MenuItem::with_id(app, "tray-next", "下一首", enabled, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    Menu::with_items(
        app,
        &[&track, &separator, &previous, &toggle, &next, &show, &quit],
    )
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct Retirement {
    overdue: bool,
    serial: Option<u64>,
    reopen: Option<(tauri::PhysicalPosition<f64>, tauri::Rect)>,
}

#[cfg(target_os = "macos")]
impl Retirement {
    fn begin(&mut self, serial: u64) -> bool {
        if self.serial.is_some() {
            return false;
        }
        self.serial = Some(serial);
        true
    }
    fn defer(&mut self, cursor: tauri::PhysicalPosition<f64>, rect: tauri::Rect) -> bool {
        if self.serial.is_none() {
            return false;
        }
        self.reopen = Some((cursor, rect));
        true
    }
    fn timeout(&mut self, serial: u64) -> bool {
        if self.serial != Some(serial) {
            return false;
        }
        self.overdue = true;
        self.reopen.take().is_some()
    }
    fn finish(&mut self, serial: u64) -> Option<(tauri::PhysicalPosition<f64>, tauri::Rect)> {
        if self.serial != Some(serial) {
            return None;
        }
        self.overdue = false;
        self.serial = None;
        self.reopen.take()
    }
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct LoadWatchdog {
    unready: Option<u64>,
    armed: Option<(u64, u64)>,
    epoch: u64,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}

#[cfg(target_os = "macos")]
impl LoadWatchdog {
    fn abort_task(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }

    fn created(&mut self, serial: u64) {
        self.abort_task();
        self.epoch += 1;
        self.unready = Some(serial);
        self.armed = None;
    }

    fn arm(&mut self, serial: u64) -> Option<u64> {
        if self.unready != Some(serial) {
            return None;
        }
        self.abort_task();
        self.epoch += 1;
        self.armed = Some((serial, self.epoch));
        Some(self.epoch)
    }

    fn set_task(&mut self, serial: u64, epoch: u64, task: tauri::async_runtime::JoinHandle<()>) {
        if self.armed == Some((serial, epoch)) {
            self.task = Some(task);
        } else {
            task.abort();
        }
    }

    fn is_loading(&self) -> bool {
        self.armed.is_some()
    }

    fn disarm(&mut self) {
        self.abort_task();
        self.epoch += 1;
        self.armed = None;
    }

    fn mark_ready(&mut self, serial: Option<u64>) {
        if serial.is_none() || self.unready == serial {
            self.abort_task();
            self.epoch += 1;
            self.unready = None;
            self.armed = None;
        }
    }

    fn fire(&mut self, serial: u64, epoch: u64) -> bool {
        if self.unready == Some(serial) && self.armed == Some((serial, epoch)) {
            self.task = None;
            self.unready = None;
            self.armed = None;
            true
        } else {
            false
        }
    }

    fn retire(&mut self, serial: u64) {
        if self.unready == Some(serial) || self.armed.is_some_and(|(s, _)| s == serial) {
            self.abort_task();
            self.epoch += 1;
            self.unready = None;
            self.armed = None;
        }
    }
}

struct TrayPlayer {
    #[cfg(target_os = "macos")]
    retiring: Mutex<Retirement>,
    visible: AtomicBool,
    #[cfg(target_os = "macos")]
    watchdog: Mutex<LoadWatchdog>,
    #[cfg(target_os = "macos")]
    idle: std::sync::atomic::AtomicU64,
    #[cfg(target_os = "macos")]
    pending: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    snapshot: Mutex<Snapshot>,
    menu_enabled: AtomicBool,
}

impl TrayPlayer {
    fn update_menu(&self, app: &AppHandle, snapshot: &Snapshot) -> tauri::Result<()> {
        let Some(tray) = app.tray_by_id("bilimusic") else {
            return Ok(());
        };
        if self.menu_enabled.load(Ordering::Relaxed) {
            tray.set_menu(Some(build_menu(app, Some(snapshot))?))?;
        }
        tray.set_tooltip(Some(track_tooltip(snapshot)))?;
        Ok(())
    }
}

pub fn initialize(app: &AppHandle) -> tauri::Result<()> {
    // Register the state before the tray webview or tray icon can deliver commands
    // or lifecycle callbacks; the tray page can call snapshot/update before setup ends.
    app.manage(TrayPlayer {
        visible: AtomicBool::new(false),
        #[cfg(target_os = "macos")]
        watchdog: Default::default(),
        #[cfg(target_os = "macos")]
        idle: Default::default(),
        #[cfg(target_os = "macos")]
        pending: Mutex::new(None),
        #[cfg(target_os = "macos")]
        retiring: Default::default(),
        snapshot: Mutex::new(Snapshot::default()),
        menu_enabled: AtomicBool::new(!cfg!(target_os = "macos")),
    });
    #[cfg(target_os = "macos")]
    let panel_available = true;
    #[cfg(target_os = "windows")]
    let panel_available = create_panel(app)
        .inspect_err(|error| {
            eprintln!("Unable to create tray player: {error}");
        })
        .is_ok();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let panel_available = false;
    // AppKit 的托盘由面板提供全部操作，不挂菜单；其余平台（以及面板创建失败时）用托盘菜单。
    let menu_enabled = !panel_available || !cfg!(target_os = "macos");
    app.state::<TrayPlayer>()
        .menu_enabled
        .store(menu_enabled, Ordering::Relaxed);
    let mut tray = TrayIconBuilder::with_id("bilimusic")
        .tooltip("BiliMusic")
        .show_menu_on_left_click(!panel_available)
        .on_menu_event(|app, event| {
            let action = match event.id.as_ref() {
                "tray-show" => Action::Show,
                "tray-toggle" => Action::Toggle,
                "tray-previous" => Action::Previous,
                "tray-next" => Action::Next,
                "tray-quit" => Action::Quit,
                _ => return,
            };
            let _ = perform(app, action);
        });
    // AppKit opens an attached menu on right mouse down. The macOS panel
    // already provides all actions, so leave the status item menu-free.
    if menu_enabled {
        tray = tray.menu(&build_menu(app, None)?);
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
        if panel_available || cfg!(target_os = "windows") {
            let suppress_release = AtomicBool::new(false);
            tray = tray.on_tray_icon_event(move |tray, event| {
                if cfg!(target_os = "windows")
                    && matches!(
                        event,
                        TrayIconEvent::DoubleClick {
                            button: MouseButton::Left,
                            ..
                        }
                    )
                {
                    suppress_release.store(true, Ordering::Relaxed);
                    let _ = perform(tray.app_handle(), Action::Show);
                    return;
                }
                if let TrayIconEvent::Click {
                    button,
                    button_state,
                    position,
                    rect,
                    ..
                } = event
                {
                    if cfg!(target_os = "windows") && button == MouseButton::Left {
                        let was_double = suppress_release.swap(false, Ordering::Relaxed);
                        if button_state == MouseButtonState::Up && was_double {
                            return;
                        }
                    }
                    if panel_available
                        && opens_player(button, button_state, cfg!(target_os = "macos"))
                        && let Err(error) = toggle_panel(tray.app_handle(), position, rect)
                    {
                        eprintln!("Unable to display tray player: {error}");
                        crate::show_main_window(tray.app_handle());
                    }
                }
            });
        }
    }
    #[cfg(target_os = "macos")]
    {
        tray = tray.icon(tauri::include_image!("icons/tray/32x32.png"));
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(test)]
mod startup_order_tests {
    #[cfg(target_os = "macos")]
    #[test]
    fn reopen_coalesces_only_during_the_matching_retirement() {
        let mut r = super::Retirement::default();
        let pos = |x| tauri::PhysicalPosition::new(x, 1.);
        assert!(!r.defer(pos(1.), Default::default()));
        assert!(r.begin(7));
        assert!(!r.begin(7));
        assert!(r.defer(pos(2.), Default::default()));
        assert!(r.defer(pos(3.), Default::default()));
        assert!(r.finish(6).is_none());
        assert_eq!(r.finish(7).unwrap().0.x, 3.);
        assert!(r.finish(7).is_none());
        assert!(!r.defer(pos(4.), Default::default()));
        assert!(r.begin(8));
        assert!(r.finish(8).is_none()); // destroy rejected, retry possible
        assert!(r.begin(8));
        assert!(r.finish(7).is_none());
        assert_eq!(r.serial, Some(8));
        assert!(r.defer(pos(5.), Default::default()));
        assert!(!r.timeout(7));
        assert!(!r.overdue);
        assert!(r.timeout(8));
        assert!(r.overdue);
        assert!(!r.begin(9));
        assert!(r.finish(8).is_none());
        assert!(r.begin(9));
    }

    const INITIALIZE: &str = "pub fn initialize(app: &AppHandle) -> tauri::Result<()> {";

    #[cfg(target_os = "macos")]
    #[test]
    fn reopening_invalidates_already_queued_idle_release() {
        let state = super::TrayPlayer {
            visible: Default::default(),
            watchdog: Default::default(),
            #[cfg(target_os = "macos")]
            idle: Default::default(),
            pending: Default::default(),
            retiring: Default::default(),
            snapshot: Default::default(),
            menu_enabled: Default::default(),
        };
        let pending = super::invalidate_idle(&state);
        super::invalidate_idle(&state);
        assert_ne!(pending, state.idle.load(super::Ordering::Acquire));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn watchdog_resets_across_focus_loss_and_subsequent_opens() {
        let mut w = super::LoadWatchdog::default();
        w.created(1);
        let first = w.arm(1).expect("first open arms watchdog");
        assert!(w.is_loading());

        // Focused(false) hides the panel before the webview finishes loading.
        w.disarm();
        assert!(!w.is_loading());
        // The stale watchdog from the first open must not trigger while hidden
        // or after a subsequent open.
        assert!(!w.fire(1, first));

        // Reopening an unready panel starts a fresh 4-second watchdog epoch.
        let second = w.arm(1).expect("subsequent open arms fresh watchdog");
        assert_ne!(first, second);
        assert!(w.is_loading());
        assert!(!w.fire(1, first));

        // Once tray_player_snapshot succeeds, the panel is ready and no longer arms.
        w.mark_ready(Some(1));
        assert!(!w.is_loading());
        assert!(!w.fire(1, second));
        assert!(w.arm(1).is_none());

        // A genuinely stuck panel times out on its active epoch.
        w.created(2);
        let stuck = w.arm(2).expect("new panel generation arms watchdog");
        assert!(w.fire(2, stuck));
        assert!(!w.is_loading());
        assert!(!w.fire(2, stuck));

        // Retiring clears any armed watchdog for that generation.
        w.created(3);
        let retired = w.arm(3).expect("panel 3 arms watchdog");
        w.retire(3);
        assert!(!w.is_loading());
        assert!(!w.fire(3, retired));
    }

    #[test]
    fn tray_player_state_is_registered_before_panel_and_tray_creation() {
        let source = include_str!("tray_player.rs");
        let initialize = source
            .split_once(INITIALIZE)
            .expect("tray_player::initialize must exist")
            .1;
        let manage = initialize
            .find("app.manage(TrayPlayer")
            .expect("initialize must register TrayPlayer");
        #[cfg(target_os = "windows")]
        let panel = initialize
            .find("create_panel(app)")
            .expect("initialize must create the tray panel");
        let tray = initialize
            .find("tray.build(app)?")
            .expect("initialize must build the tray icon");
        #[cfg(target_os = "windows")]
        assert!(
            manage < panel,
            "TrayPlayer must be managed before create_panel can load the tray webview"
        );
        assert!(
            manage < tray,
            "TrayPlayer must be managed before the tray icon callbacks are registered"
        );
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "windows")))]
mod tests {
    use super::opens_player;
    use tauri::tray::{MouseButton, MouseButtonState};

    #[test]
    fn tray_opens_once_on_release_and_keeps_windows_right_click_for_the_menu() {
        for button in [MouseButton::Left, MouseButton::Right] {
            assert!(!opens_player(button, MouseButtonState::Down, true));
            assert!(opens_player(button, MouseButtonState::Up, true));
        }
        assert!(!opens_player(
            MouseButton::Middle,
            MouseButtonState::Up,
            true
        ));
        assert!(opens_player(MouseButton::Left, MouseButtonState::Up, false));
        assert!(!opens_player(
            MouseButton::Right,
            MouseButtonState::Up,
            false
        ));
    }
}

pub fn update(app: &AppHandle, snapshot: &Snapshot) {
    let state = app.state::<TrayPlayer>();
    let menu_changed = {
        let Ok(mut current) = state.snapshot.lock() else {
            return;
        };
        if current.captured_at > snapshot.captured_at {
            return;
        }
        let changed = current.id != snapshot.id
            || current.title != snapshot.title
            || current.artist != snapshot.artist
            || current.playing != snapshot.playing;
        *current = snapshot.clone();
        changed
    };
    if menu_changed {
        let _ = state.update_menu(app, snapshot);
    }
    if state.visible.load(Ordering::Acquire)
        && let Some(window) = app.get_webview_window(LABEL)
    {
        let _ = window.emit_to(LABEL, "tray-player-state", snapshot);
    }
}

fn live_document(window: &WebviewWindow, document: &str) -> bool {
    #[cfg(target_os = "macos")]
    if window
        .state::<TrayPlayer>()
        .retiring
        .lock()
        .unwrap()
        .serial
        .is_some()
    {
        return false;
    }
    window.label() == LABEL && crate::interface::drawing_budget::document_matches(LABEL, document)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn tray_player_snapshot(window: WebviewWindow, document: String) -> Result<Snapshot, String> {
    if !live_document(&window, &document) {
        return Err("Invalid tray player window".into());
    }
    let state = window.state::<TrayPlayer>();
    #[cfg(target_os = "macos")]
    {
        // The page requests this after installing its event listener.
        let live = window
            .app_handle()
            .get_webview_window(LABEL)
            .ok_or("Closed tray")?;
        if live.ns_window().map_err(|e| e.to_string())?
            != window.ns_window().map_err(|e| e.to_string())?
        {
            return Err("Stale tray".into());
        }
        state
            .watchdog
            .lock()
            .unwrap()
            .mark_ready(crate::interface::drawing_budget::generation(LABEL));
    }
    state
        .snapshot
        .lock()
        .map(|value| value.clone())
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", tag = "action")]
pub enum Action {
    Dismiss,
    Show,
    Quit,
    Previous,
    Toggle,
    Next,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn tray_player_action(
    window: WebviewWindow,
    action: Action,
    document: String,
) -> Result<(), String> {
    if !live_document(&window, &document) {
        return Err("Invalid tray player window".into());
    }
    let app = window.app_handle().clone();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if !live_document(&window, &document) {
            return;
        }
        let _ = perform(&handle, action);
    })
    .map_err(|e| e.to_string())
}

fn perform(app: &AppHandle, action: Action) -> tauri::Result<()> {
    match action {
        Action::Dismiss | Action::Show => {
            if let Some(window) = app.get_webview_window(LABEL) {
                dismiss_panel(&window)?;
            }
            if matches!(action, Action::Show) {
                crate::show_main_window(app);
            }
            Ok(())
        }
        Action::Quit => {
            app.exit(0);
            Ok(())
        }
        Action::Previous => crate::desktop_media::emit_action(app, "previous", 0.),
        Action::Toggle => crate::desktop_media::emit_action(app, "toggle", 0.),
        Action::Next => crate::desktop_media::emit_action(app, "next", 0.),
    }
}

#[cfg(target_os = "macos")]
fn invalidate_idle(state: &TrayPlayer) -> u64 {
    let epoch = state.idle.fetch_add(1, Ordering::AcqRel) + 1;
    if let Some(task) = state.pending.lock().unwrap().take() {
        task.abort();
    }
    epoch
}

#[cfg(target_os = "macos")]
fn arm_watchdog(app: &AppHandle, serial: u64) {
    let state = app.state::<TrayPlayer>();
    let Some(epoch) = state.watchdog.lock().unwrap().arm(serial) else {
        return;
    };
    let handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        let a = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let state = a.state::<TrayPlayer>();
            if crate::interface::drawing_budget::generation(LABEL) == Some(serial)
                && state.watchdog.lock().unwrap().fire(serial, epoch)
                && let Some(panel) = a.get_webview_window(LABEL)
            {
                let visible = state.visible.swap(false, Ordering::AcqRel);
                retire_panel(&panel, serial);
                if visible {
                    crate::show_main_window(&a);
                }
            }
        });
    });
    state.watchdog.lock().unwrap().set_task(serial, epoch, task);
}

// destroy() submits a native operation. The old label may still resolve
// until both the Destroyed hook and Tauri's manager cleanup have run.
#[cfg(target_os = "macos")]
fn retire_panel(panel: &WebviewWindow, serial: u64) {
    let app = panel.app_handle().clone();
    let state = app.state::<TrayPlayer>();
    state.watchdog.lock().unwrap().retire(serial);
    if !state.retiring.lock().unwrap().begin(serial) {
        return;
    }
    if panel.destroy().is_err() {
        state.retiring.lock().unwrap().finish(serial);
        crate::show_main_window(&app);
        return;
    }
    tauri::async_runtime::spawn(async move {
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            if app.get_webview_window(LABEL).is_none()
                && crate::interface::drawing_budget::generation(LABEL) != Some(serial)
            {
                break;
            }
        }
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = a.state::<TrayPlayer>();
            if a.get_webview_window(LABEL).is_some()
                || crate::interface::drawing_budget::generation(LABEL).is_some()
            {
                if state.retiring.lock().unwrap().timeout(serial) {
                    crate::show_main_window(&a);
                }
                return;
            }
            let intent = state.retiring.lock().unwrap().finish(serial);
            if let Some((cursor, rect)) = intent
                && toggle_panel(&a, cursor, rect).is_err()
            {
                crate::show_main_window(&a);
            }
        });
    });
}

fn dismiss_panel(panel: &WebviewWindow) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    if panel
        .state::<TrayPlayer>()
        .retiring
        .lock()
        .unwrap()
        .serial
        .is_some()
    {
        return Ok(());
    }
    panel.hide()?;
    let _ = panel.eval(
        "window.__BM_PANEL_HIDDEN__=true;window.dispatchEvent(new Event('bm-panel-visibility'))",
    );
    panel
        .state::<TrayPlayer>()
        .visible
        .store(false, Ordering::Release);
    #[cfg(target_os = "macos")]
    {
        panel
            .state::<TrayPlayer>()
            .watchdog
            .lock()
            .unwrap()
            .disarm();
        use crate::interface::drawing_budget::generation;
        let app = panel.app_handle().clone();
        let state = panel.state::<TrayPlayer>();
        let Some(id) = generation(LABEL) else {
            return Ok(());
        };
        let epoch = invalidate_idle(&state);
        *state.pending.lock().unwrap() = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                let state = handle.state::<TrayPlayer>();
                if state.idle.load(Ordering::Acquire) == epoch
                    && generation(LABEL) == Some(id)
                    && let Some(panel) = handle.get_webview_window(LABEL)
                    && matches!(panel.is_visible(), Ok(false))
                {
                    retire_panel(&panel, id);
                }
            });
        }));
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn create_panel(app: &AppHandle) -> tauri::Result<()> {
    use tauri::{WebviewUrl, WebviewWindowBuilder, WindowEvent};
    let window = crate::interface::drawing_budget::build_auxiliary(
        WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html?window=tray".into()))
            .title("BiliMusic")
            .decorations(false)
            .transparent(true)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .shadow(true)
            .visible(false)
            .focused(false)
            .inner_size(PANEL_SIZE.0, PANEL_SIZE.1),
    )?;
    #[cfg(target_os = "macos")]
    crate::window_lifecycle::set_corner_radius(&window, Some(14.))?;
    let app = app.clone();
    #[cfg(target_os = "macos")]
    let id = crate::interface::drawing_budget::generation(LABEL);
    #[cfg(target_os = "macos")]
    if let Some(serial) = id {
        app.state::<TrayPlayer>()
            .watchdog
            .lock()
            .unwrap()
            .created(serial);
    }
    window.on_window_event(move |event| {
        if !matches!(
            event,
            WindowEvent::Focused(false) | WindowEvent::CloseRequested { .. }
        ) {
            return;
        }
        #[cfg(target_os = "macos")]
        if id != crate::interface::drawing_budget::generation(LABEL) {
            return;
        }
        let Some(handle) = app.get_webview_window(LABEL) else {
            return;
        };
        match event {
            WindowEvent::Focused(false) => {
                let _ = dismiss_panel(&handle);
            }
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = dismiss_panel(&handle);
            }
            _ => {}
        }
    });
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn toggle_panel(
    app: &AppHandle,
    cursor: tauri::PhysicalPosition<f64>,
    rect: tauri::Rect,
) -> tauri::Result<()> {
    use tauri::{LogicalSize, PhysicalPosition};
    #[cfg(target_os = "macos")]
    {
        let state = app.state::<TrayPlayer>();
        let overdue = state.retiring.lock().unwrap().overdue;
        if overdue {
            // Do not revive a native object whose destroy was accepted but
            // still has not completed. The main window remains accessible.
            if app.get_webview_window(LABEL).is_some()
                || crate::interface::drawing_budget::generation(LABEL).is_some()
            {
                crate::show_main_window(app);
                return Ok(());
            }
            *state.retiring.lock().unwrap() = Retirement::default();
        } else if state.retiring.lock().unwrap().defer(cursor, rect) {
            return Ok(());
        }
        invalidate_idle(&state);
        if app.get_webview_window(LABEL).is_none() {
            create_panel(app)?;
        }
    }
    let Some(panel) = app.get_webview_window(LABEL) else {
        return Ok(());
    };
    if panel.is_visible()? {
        #[cfg(target_os = "macos")]
        if app
            .state::<TrayPlayer>()
            .watchdog
            .lock()
            .unwrap()
            .is_loading()
        {
            return Ok(());
        }
        return dismiss_panel(&panel);
    }
    let Some(monitor) = app
        .monitor_from_point(cursor.x, cursor.y)?
        .or(app.primary_monitor()?)
    else {
        return Ok(());
    };
    let scale = monitor.scale_factor();
    let icon = rect.position.to_physical::<f64>(scale);
    let icon_size = rect.size.to_physical::<f64>(scale);
    let work = monitor.work_area();
    let gap = 7. * scale;
    let left = f64::from(work.position.x);
    let top = f64::from(work.position.y);
    let right = left + f64::from(work.size.width);
    let bottom = top + f64::from(work.size.height);
    let width = PANEL_SIZE.0 * scale;
    let height = PANEL_SIZE.1 * scale;
    let above = icon.y - height - gap;
    let below = icon.y + icon_size.height + gap;
    let x = (icon.x + (icon_size.width - width) / 2.).clamp(left, (right - width).max(left));
    let y = if above >= top { above } else { below }.clamp(top, (bottom - height).max(top));
    panel.set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))?;
    panel.set_size(LogicalSize::new(PANEL_SIZE.0, PANEL_SIZE.1))?;
    panel.show()?;
    let _ = panel.eval(
        "window.__BM_PANEL_HIDDEN__=false;window.dispatchEvent(new Event('bm-panel-visibility'))",
    );
    panel
        .state::<TrayPlayer>()
        .visible
        .store(true, Ordering::Release);
    #[cfg(target_os = "macos")]
    if let Some(serial) = crate::interface::drawing_budget::generation(LABEL) {
        arm_watchdog(app, serial);
    }
    // A cold view requests the latest snapshot after subscribing. A warm view
    // has intentionally missed every update since dismissal.
    let snapshot = app.state::<TrayPlayer>().snapshot.lock().unwrap().clone();
    let _ = panel.emit_to(LABEL, "tray-player-state", snapshot);
    panel.set_focus()
}

#[cfg(test)]
mod title_tests {
    use super::*;

    #[test]
    fn short_track_titles_are_kept() {
        assert_eq!(fit_track_title("Lemon", "米津玄師"), "Lemon · 米津玄師");
    }

    #[test]
    fn long_track_titles_fit_the_tray_menu() {
        let title = fit_track_title(
            "【Hi-Res·无损】街道办GDC x 欧阳耀莹《春娇与志明》歌词纯享版 · “重新出发吗 huh 更渴望未来 以往这少年懂爱吗”",
            "歌手未知",
        );
        assert!(title.ends_with('…'), "title was not truncated: {title}");
        let width: usize = title.chars().map(char_width).sum();
        assert!(
            width <= TRACK_TITLE_MAX_WIDTH,
            "title width {width} exceeds {TRACK_TITLE_MAX_WIDTH}"
        );
    }

    #[test]
    fn menu_ampersands_are_escaped() {
        assert_eq!(fit_track_title("A&B", "C"), "A&&B · C");
    }

    #[test]
    fn windows_tooltip_keeps_whole_characters_and_room_for_nul() {
        let exact = format!("{}🐈", "a".repeat(125));
        assert_eq!(windows_tooltip(&exact), exact);
        assert_eq!(
            windows_tooltip(&format!("{exact}b")),
            format!("{}…", "a".repeat(125))
        );
        let long = windows_tooltip(&"🐈".repeat(64));
        assert!(long.ends_with('…'));
        assert_eq!(long.encode_utf16().count(), 127);
    }

    #[test]
    fn tooltip_is_single_line_and_keeps_literal_ampersands() {
        let mut snapshot = Snapshot::default();
        assert_eq!(track_tooltip(&snapshot), "BiliMusic");
        snapshot.id = Some("1".into());
        snapshot.title = "A&B\nC".into();
        snapshot.artist = "歌\0手".into();
        assert_eq!(track_tooltip(&snapshot), "A&B C · 歌 手");
    }

    #[test]
    fn empty_artist_does_not_leave_dangling_separator_in_tray_menu_or_tooltip() {
        assert_eq!(fit_track_title("Lemon", ""), "Lemon · 歌手未知");
        assert_eq!(fit_track_title("Lemon", "   \n "), "Lemon · 歌手未知");
        let snapshot = Snapshot {
            id: Some("1".into()),
            title: "Solo Track".into(),
            artist: String::new(),
            ..Default::default()
        };
        assert_eq!(track_tooltip(&snapshot), "Solo Track · 歌手未知");
    }
}
