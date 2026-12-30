//! WebKit's model belongs to the process pool. Set it once, never per view.
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
pub fn install(app: &tauri::AppHandle) {
    use gtk::glib::{Object, prelude::ObjectExt, translate::from_glib_full};
    use tauri::Manager;
    use webkit2gtk::{CacheModel, WebContextExt, WebViewExt};
    if let Ok(value) = std::env::var("BILIMUSIC_WEBKIT_CACHE")
        && let Some(view) = app.get_webview_window("main")
        && let Some(viewer) = cache(&value)
    {
        let _ = view.with_webview(move |w| {
            if let Some(ctx) = WebViewExt::context(&w.inner()) {
                ctx.set_cache_model(if viewer {
                    CacheModel::DocumentViewer
                } else {
                    CacheModel::DocumentBrowser
                });
                eprintln!("WebKit cache model {:?}", ctx.cache_model());
            }
        });
    }
    // GLib < 2.64 may not export this symbol. Keep the old runtime loadable.
    type Dup = unsafe extern "C" fn() -> *mut gtk::glib::gobject_ffi::GObject;
    // SAFETY: `RTLD_DEFAULT` searches already-loaded process symbols for a valid
    // static NUL-terminated C string; a null return is checked before use.
    let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"g_memory_monitor_dup_default".as_ptr()) };
    if ptr.is_null() {
        return;
    }
    // SAFETY: `ptr` is non-null and resolves to GIO's `g_memory_monitor_dup_default`,
    // which takes no arguments and returns an owned `GMemoryMonitor` (`GObject`) or null.
    let monitor: Option<Object> =
        unsafe { from_glib_full(std::mem::transmute::<*mut libc::c_void, Dup>(ptr)()) };
    if let Some(monitor) = monitor {
        let handle = app.clone();
        monitor.connect("low-memory-warning", false, move |_| {
            crate::interface::plugin_platform::purge_page_cache(&handle);
            None
        });
        // One subscription on the GTK thread for the lifetime of the application.
        thread_local! {static MONITOR:std::cell::OnceCell<Object>=const{std::cell::OnceCell::new()};}
        MONITOR.with(|slot| {
            let _ = slot.set(monitor);
        });
    }
}

fn cache(s: &str) -> Option<bool> {
    match s {
        "viewer" => Some(true),
        "browser" => Some(false),
        _ => None,
    }
}
#[test]
fn shared_cache_changes_only_on_explicit_request() {
    assert_eq!(cache(""), None);
    assert_eq!(cache("1"), None);
    assert_eq!(cache("browser"), Some(false));
    assert_eq!(cache("viewer"), Some(true));
}
