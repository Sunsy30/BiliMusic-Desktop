//! Isolated last-WebView preflight. Never linked to a product executable.
#[cfg(not(target_os = "macos"))]
fn main() {}
#[cfg(target_os = "macos")]
fn main() {
    probe::run()
}

#[cfg(target_os = "macos")]
mod probe {
    use objc2::{rc::Weak, runtime::AnyObject};
    use std::{cell::RefCell, io::BufRead, sync::mpsc, time::Duration};
    use tauri::{
        AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, tray::TrayIconBuilder,
    };
    thread_local! {
        static VIEWS: RefCell<Vec<Weak<AnyObject>>> = const { RefCell::new(Vec::new()) };
    }
    fn blank() -> WebviewUrl {
        WebviewUrl::External("m17://localhost/blank".parse().unwrap())
    }
    fn open(app: &AppHandle) {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            return;
        }
        let window = WebviewWindowBuilder::new(app, "main", blank())
            .inner_size(720., 420.)
            .focused(false)
            .build()
            .unwrap();
        window
            .with_webview(|w| {
                let view = unsafe { &*w.inner().cast::<AnyObject>() };
                VIEWS.with_borrow_mut(|v| v.push(Weak::new(view)));
            })
            .unwrap();
    }
    fn wake(app: &AppHandle) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || open(&handle));
    }
    fn supervise(app: AppHandle) {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if line == "ready" {
                let (tx, rx) = mpsc::channel();
                let views = app.webview_windows();
                let count = views.len();
                for window in views.into_values() {
                    let tx = tx.clone();
                    window
                        .eval_with_callback(
                            "document.readyState === 'complete' && document.title === 'M17'",
                            move |s| {
                                let _ = tx.send(s == "true");
                            },
                        )
                        .unwrap();
                }
                drop(tx);
                let ready = count > 0
                    && (0..count).all(|_| rx.recv_timeout(Duration::from_secs(1)) == Ok(true));
                println!("M17 {ready}");
                continue;
            }
            let a = app.clone();
            let (tx, rx) = mpsc::channel();
            if line == "quit" {
                break;
            }
            app.run_on_main_thread(move || {
                match line.as_str() {
                    "drop" => {
                        if let Some(w) = a.get_webview_window("main") {
                            w.destroy().unwrap()
                        }
                    }
                    "open" => {
                        open(&a);
                        open(&a);
                    }
                    "multi" => {
                        for (label, x, y) in [("p", 280., 150.), ("l", 720., 176.), ("u", 64., 28.)]
                        {
                            WebviewWindowBuilder::new(&a, label, blank())
                                .inner_size(x, y)
                                .focused(false)
                                .transparent(true)
                                .decorations(false)
                                .build()
                                .unwrap();
                        }
                    }
                    "single" => {
                        for label in ["p", "l", "u"] {
                            a.get_webview_window(label).unwrap().destroy().unwrap();
                        }
                    }
                    "status" => {}
                    _ => panic!("bad command"),
                }
                let (created, live) = VIEWS
                    .with_borrow(|v| (v.len(), v.iter().filter(|w| w.load().is_some()).count()));
                let _ = tx.send((a.webview_windows().len(), created, live));
            })
            .unwrap();
            let (n, c, l) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            println!("M17 [{n},{c},{l}]");
        }
        app.exit(0);
    }
    pub fn run() {
        let mut ctx = tauri::generate_context!();
        ctx.config_mut().app.windows.clear();
        ctx.config_mut().identifier = "app.bilimusic.m17shell".into();
        let app = tauri::Builder::default()
            .register_uri_scheme_protocol("m17", |_, _| {
                tauri::http::Response::builder()
                    .header("Content-Type", "text/html; charset=utf-8")
                    .header("Content-Security-Policy", "default-src 'none'")
                    .body(b"<!doctype html><title>M17</title><body></body>".to_vec())
                    .unwrap()
            })
            .plugin(tauri_plugin_single_instance::init(|app, _, _| wake(app)))
            .setup(|app| {
                TrayIconBuilder::with_id("m17-shell")
                    .icon(tauri::include_image!("icons/tray/32x32.png"))
                    .on_tray_icon_event(|tray, event| {
                        if matches!(event, tauri::tray::TrayIconEvent::Click { .. }) {
                            wake(tray.app_handle())
                        }
                    })
                    .build(app)?;
                let handle = app.handle().clone();
                std::thread::spawn(move || supervise(handle));
                Ok(())
            })
            .build(ctx)
            .unwrap();
        app.run(|app, e| match e {
            RunEvent::ExitRequested {
                code: None, api, ..
            } => api.prevent_exit(),
            RunEvent::Reopen { .. } => wake(app),
            _ => {}
        });
    }
}
