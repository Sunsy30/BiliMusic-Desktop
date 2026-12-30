//! Resize the existing player window: there is only one audio player and one queue.
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

const MINI_HEIGHT: f64 = 72.0;
const NORMAL_MIN: (f64, f64) = (672.0, 460.0);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct WindowBounds {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct NormalWindow {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    maximized: bool,
    fullscreen: bool,
    resizable: bool,
    always_on_top: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    restore_bounds: Option<WindowBounds>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct MonitorRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RestorePlacement {
    Position(i32, i32),
    Center,
    KeepCurrent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RestorePlan {
    size: Option<(u32, u32)>,
    placement: RestorePlacement,
    maximize: bool,
    fullscreen: bool,
}

#[derive(Default)]
pub struct MiniPlayerState(Mutex<WindowMode>);
#[derive(Default)]
struct WindowMode {
    normal: Option<NormalWindow>,
    initialized: bool,
    panel_position: Option<PhysicalPosition<i32>>,
}

fn shape(window: &WebviewWindow, mini: bool) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        crate::window_lifecycle::set_corner_radius(window, mini.then_some(16.))?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, mini);
    Ok(())
}

fn backup_path(window: &WebviewWindow) -> Result<PathBuf, String> {
    window
        .app_handle()
        .path()
        .app_config_dir()
        .map(|p| p.join("mini-player-restore.json"))
        .map_err(|_| "无法保存窗口位置".into())
}

fn persist_normal(path: &Path, normal: &NormalWindow) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法保存窗口状态")?;
    }
    std::fs::write(
        path,
        serde_json::to_vec(normal).map_err(|_| "无法保存窗口状态")?,
    )
    .map_err(|_| "无法保存窗口状态".into())
}

fn read_persisted_normal(path: &Path) -> Option<NormalWindow> {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<NormalWindow>(&bytes).ok())
}

fn capture(window: &WebviewWindow) -> tauri::Result<NormalWindow> {
    let size = window.inner_size()?;
    let position = window.outer_position()?;
    Ok(NormalWindow {
        width: size.width,
        height: size.height,
        x: position.x,
        y: position.y,
        maximized: window.is_maximized()?,
        fullscreen: window.is_fullscreen()?,
        resizable: window.is_resizable()?,
        always_on_top: window.is_always_on_top()?,
        restore_bounds: None,
    })
}

fn extract_unmaximized_bounds(
    before: &NormalWindow,
    after_size: PhysicalSize<u32>,
    after_pos: PhysicalPosition<i32>,
    min_physical: (u32, u32),
) -> Option<WindowBounds> {
    if !before.maximized && !before.fullscreen {
        return None;
    }
    if after_size.width < min_physical.0 || after_size.height < min_physical.1 {
        return None;
    }
    if after_size.width >= before.width && after_size.height >= before.height {
        return None;
    }
    Some(WindowBounds {
        width: after_size.width,
        height: after_size.height,
        x: after_pos.x,
        y: after_pos.y,
    })
}

fn rect_visible(bounds: WindowBounds, monitors: &[MonitorRect]) -> bool {
    monitors.iter().any(|m| {
        bounds.x as i64 + bounds.width as i64 > m.x as i64
            && bounds.y as i64 + bounds.height as i64 > m.y as i64
            && (bounds.x as i64) < m.x as i64 + m.width as i64
            && (bounds.y as i64) < m.y as i64 + m.height as i64
    })
}

fn plan_restore(normal: &NormalWindow, monitors: &[MonitorRect]) -> RestorePlan {
    if normal.maximized || normal.fullscreen {
        if let Some(bounds) = normal.restore_bounds {
            let placement = if rect_visible(bounds, monitors) {
                RestorePlacement::Position(bounds.x, bounds.y)
            } else {
                RestorePlacement::Center
            };
            RestorePlan {
                size: Some((bounds.width, bounds.height)),
                placement,
                maximize: normal.maximized,
                fullscreen: normal.fullscreen,
            }
        } else {
            // Never write maximized/fullscreen workarea dimensions into the
            // unmaximized normal window size before re-maximizing.
            RestorePlan {
                size: None,
                placement: RestorePlacement::KeepCurrent,
                maximize: normal.maximized,
                fullscreen: normal.fullscreen,
            }
        }
    } else {
        let bounds = WindowBounds {
            width: normal.width,
            height: normal.height,
            x: normal.x,
            y: normal.y,
        };
        let placement = if rect_visible(bounds, monitors) {
            RestorePlacement::Position(bounds.x, bounds.y)
        } else {
            RestorePlacement::Center
        };
        RestorePlan {
            size: Some((bounds.width, bounds.height)),
            placement,
            maximize: false,
            fullscreen: false,
        }
    }
}

fn restore(window: &WebviewWindow, normal: &NormalWindow) -> tauri::Result<()> {
    shape(window, false)?;
    window.set_max_size(None::<LogicalSize<f64>>)?;
    window.set_min_size(Some(LogicalSize::new(NORMAL_MIN.0, NORMAL_MIN.1)))?;
    let app = window.app_handle();
    if let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == window.label())
    {
        window.set_decorations(config.decorations)?;
        // Restoring decorations recreates the native title bar and drops the overlay style.
        #[cfg(target_os = "macos")]
        window.set_title_bar_style(config.title_bar_style)?;
    }
    window.set_resizable(normal.resizable)?;
    window.set_always_on_top(normal.always_on_top)?;
    let monitors: Vec<MonitorRect> = window
        .available_monitors()?
        .into_iter()
        .map(|monitor| {
            let p = monitor.position();
            let s = monitor.size();
            MonitorRect {
                x: p.x,
                y: p.y,
                width: s.width,
                height: s.height,
            }
        })
        .collect();
    let plan = plan_restore(normal, &monitors);
    if let Some((width, height)) = plan.size {
        window.set_size(PhysicalSize::new(width, height))?;
    }
    match plan.placement {
        RestorePlacement::Position(x, y) => window.set_position(PhysicalPosition::new(x, y))?,
        RestorePlacement::Center => window.center()?,
        RestorePlacement::KeepCurrent => {}
    }
    if plan.maximize {
        window.maximize()?
    }
    if plan.fullscreen {
        window.set_fullscreen(true)?
    }
    Ok(())
}

fn recover_persisted(window: &WebviewWindow, mode: &mut WindowMode) -> Result<(), String> {
    if mode.initialized {
        return Ok(());
    }
    // The window-state plugin must never make a previous mini size the normal size.
    // Keep this snapshot across process exits/crashes, and recover during startup setup.
    let path = backup_path(window)?;
    if let Some(normal) = read_persisted_normal(&path) {
        restore(window, &normal).map_err(|_| "无法恢复上次的窗口大小")?;
        let _ = std::fs::remove_file(path);
    }
    mode.initialized = true;
    Ok(())
}

/// Restores a persisted pre-mini window snapshot during Tauri `setup()` before
/// the frontend boots so RecoveryShell is never trapped in the 480x72 mini strip.
pub fn restore_persisted_on_startup(window: &WebviewWindow) {
    let state = window.app_handle().state::<MiniPlayerState>();
    let Ok(mut mode) = state.0.lock() else {
        return;
    };
    if let Err(error) = recover_persisted(window, &mut mode) {
        eprintln!("Failed to restore mini-player window state on startup: {error}");
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn desktop_mini_state(
    window: WebviewWindow,
    state: tauri::State<'_, MiniPlayerState>,
) -> Result<bool, String> {
    let mut mode = state.0.lock().map_err(|_| "窗口正在切换，请稍后重试")?;
    recover_persisted(&window, &mut mode)?;
    Ok(mode.normal.is_some())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn desktop_mini_set(
    window: WebviewWindow,
    state: tauri::State<'_, MiniPlayerState>,
    enabled: bool,
) -> Result<bool, String> {
    let mut mode = state.0.lock().map_err(|_| "窗口正在切换，请稍后重试")?;
    if enabled == mode.normal.is_some() {
        return Ok(enabled);
    }
    let path = backup_path(&window)?;
    if enabled {
        let mut normal = capture(&window).map_err(|_| "无法读取当前窗口状态")?;
        persist_normal(&path, &normal)?;
        let change = (|| -> tauri::Result<()> {
            if normal.fullscreen {
                window.set_fullscreen(false)?
            }
            if normal.maximized {
                window.unmaximize()?
            }
            if (normal.maximized || normal.fullscreen)
                && let (Ok(size), Ok(pos), Ok(scale)) = (
                    window.inner_size(),
                    window.outer_position(),
                    window.scale_factor(),
                )
            {
                let min_w = (NORMAL_MIN.0 * scale).round().max(1.0) as u32;
                let min_h = (NORMAL_MIN.1 * scale).round().max(1.0) as u32;
                if let Some(bounds) = extract_unmaximized_bounds(&normal, size, pos, (min_w, min_h))
                {
                    normal.restore_bounds = Some(bounds);
                    let _ = persist_normal(&path, &normal);
                }
            }
            window.set_min_size(Some(LogicalSize::new(400.0, MINI_HEIGHT)))?;
            window.set_max_size(Some(LogicalSize::new(720.0, MINI_HEIGHT)))?;
            window.set_decorations(false)?;
            window.set_shadow(true)?;
            window.set_resizable(true)?;
            window.set_size(LogicalSize::new(480.0, MINI_HEIGHT))?;
            window.set_always_on_top(true)?;
            shape(&window, true)?;
            Ok(())
        })();
        if change.is_err() {
            if restore(&window, &normal).is_ok() {
                let _ = std::fs::remove_file(path);
            }
            return Err("无法打开迷你播放器，请重试".into());
        }
        mode.normal = Some(normal);
        mode.panel_position = None;
    } else if let Some(normal) = mode.normal.as_ref() {
        restore(&window, normal).map_err(|_| "无法恢复窗口，请重试")?;
        mode.normal = None;
        mode.panel_position = None;
        let _ = std::fs::remove_file(path);
    }
    mode.initialized = true;
    Ok(enabled)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn desktop_mini_panel(
    window: WebviewWindow,
    state: tauri::State<'_, MiniPlayerState>,
    expanded: bool,
) -> Result<(), String> {
    let mut mode = state.0.lock().map_err(|_| "窗口正在切换")?;
    if mode.normal.is_none() {
        return Ok(());
    }
    let change = (|| -> tauri::Result<()> {
        if expanded && mode.panel_position.is_none() {
            mode.panel_position = Some(window.outer_position()?);
        }
        let height = if expanded { 304.0 } else { MINI_HEIGHT };
        let size = window
            .inner_size()?
            .to_logical::<f64>(window.scale_factor()?);
        window.set_min_size(Some(LogicalSize::new(400.0, MINI_HEIGHT)))?;
        window.set_max_size(None::<LogicalSize<f64>>)?;
        window.set_size(LogicalSize::new(size.width, height))?;
        window.set_min_size(Some(LogicalSize::new(400.0, height)))?;
        window.set_max_size(Some(LogicalSize::new(720.0, height)))?;
        if expanded {
            if let Some(monitor) = window.current_monitor()? {
                let bottom = monitor.position().y + monitor.size().height as i32;
                let position = window.outer_position()?;
                let pixels = (height * window.scale_factor()?) as i32;
                if position.y + pixels > bottom {
                    window.set_position(PhysicalPosition::new(
                        position.x,
                        (bottom - pixels - 12).max(monitor.position().y),
                    ))?;
                }
            }
        } else if let Some(position) = mode.panel_position.take() {
            window.set_position(position)?;
        }
        Ok(())
    })();
    change.map_err(|_| "无法调整迷你播放列表".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_monitor() -> Vec<MonitorRect> {
        vec![MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }]
    }

    #[test]
    fn normal_window_restores_exact_size_and_position_when_visible() {
        let normal = NormalWindow {
            width: 1200,
            height: 800,
            x: 120,
            y: 90,
            maximized: false,
            fullscreen: false,
            resizable: true,
            always_on_top: false,
            restore_bounds: None,
        };
        assert_eq!(
            plan_restore(&normal, &primary_monitor()),
            RestorePlan {
                size: Some((1200, 800)),
                placement: RestorePlacement::Position(120, 90),
                maximize: false,
                fullscreen: false,
            }
        );
    }

    #[test]
    fn offscreen_normal_window_centers_instead_of_restoring_invisible_position() {
        let normal = NormalWindow {
            width: 1200,
            height: 800,
            x: 3200,
            y: 120,
            maximized: false,
            fullscreen: false,
            resizable: true,
            always_on_top: false,
            restore_bounds: None,
        };
        assert_eq!(
            plan_restore(&normal, &primary_monitor()),
            RestorePlan {
                size: Some((1200, 800)),
                placement: RestorePlacement::Center,
                maximize: false,
                fullscreen: false,
            }
        );
    }

    #[test]
    fn maximized_or_fullscreen_without_unmaximized_bounds_never_writes_workarea_size() {
        for (maximized, fullscreen) in [(true, false), (false, true), (true, true)] {
            let normal = NormalWindow {
                width: 1920,
                height: 1040,
                x: 0,
                y: 0,
                maximized,
                fullscreen,
                resizable: true,
                always_on_top: false,
                restore_bounds: None,
            };
            assert_eq!(
                plan_restore(&normal, &primary_monitor()),
                RestorePlan {
                    size: None,
                    placement: RestorePlacement::KeepCurrent,
                    maximize: maximized,
                    fullscreen,
                }
            );
        }
    }

    #[test]
    fn maximized_window_with_unmaximized_bounds_restores_normal_geometry_before_maximizing() {
        let bounds = WindowBounds {
            width: 1180,
            height: 760,
            x: 160,
            y: 100,
        };
        let normal = NormalWindow {
            width: 1920,
            height: 1040,
            x: 0,
            y: 0,
            maximized: true,
            fullscreen: false,
            resizable: true,
            always_on_top: false,
            restore_bounds: Some(bounds),
        };
        assert_eq!(
            plan_restore(&normal, &primary_monitor()),
            RestorePlan {
                size: Some((1180, 760)),
                placement: RestorePlacement::Position(160, 100),
                maximize: true,
                fullscreen: false,
            }
        );

        let offscreen = NormalWindow {
            restore_bounds: Some(WindowBounds { x: -2400, ..bounds }),
            ..normal
        };
        assert_eq!(
            plan_restore(&offscreen, &primary_monitor()),
            RestorePlan {
                size: Some((1180, 760)),
                placement: RestorePlacement::Center,
                maximize: true,
                fullscreen: false,
            }
        );
    }

    #[test]
    fn extract_unmaximized_bounds_validates_shrunk_and_minimum_dimensions() {
        let maximized = NormalWindow {
            width: 1920,
            height: 1040,
            x: 0,
            y: 0,
            maximized: true,
            fullscreen: false,
            resizable: true,
            always_on_top: false,
            restore_bounds: None,
        };
        assert_eq!(
            extract_unmaximized_bounds(
                &maximized,
                PhysicalSize::new(1280, 800),
                PhysicalPosition::new(100, 80),
                (672, 460),
            ),
            Some(WindowBounds {
                width: 1280,
                height: 800,
                x: 100,
                y: 80,
            })
        );
        // Async unmaximize still reports workarea size: must not treat as normal bounds.
        assert_eq!(
            extract_unmaximized_bounds(
                &maximized,
                PhysicalSize::new(1920, 1040),
                PhysicalPosition::new(0, 0),
                (672, 460),
            ),
            None
        );
        // Mini-strip size is below normal minimum and must be rejected.
        assert_eq!(
            extract_unmaximized_bounds(
                &maximized,
                PhysicalSize::new(480, 72),
                PhysicalPosition::new(100, 80),
                (672, 460),
            ),
            None
        );
    }

    #[test]
    fn persisted_normal_window_roundtrips_and_accepts_legacy_json_without_restore_bounds() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mini-player-restore.json");
        let legacy = serde_json::json!({
            "width": 1920,
            "height": 1040,
            "x": 0,
            "y": 0,
            "maximized": true,
            "fullscreen": false,
            "resizable": true,
            "always_on_top": false
        });
        std::fs::write(&file, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let loaded = read_persisted_normal(&file).unwrap();
        assert!(loaded.maximized);
        assert_eq!(loaded.restore_bounds, None);

        let updated = NormalWindow {
            restore_bounds: Some(WindowBounds {
                width: 1200,
                height: 800,
                x: 100,
                y: 100,
            }),
            ..loaded
        };
        persist_normal(&file, &updated).unwrap();
        assert_eq!(read_persisted_normal(&file), Some(updated));
    }
}
