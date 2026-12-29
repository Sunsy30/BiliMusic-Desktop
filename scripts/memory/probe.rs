// Included only by build.py in a disposable Mac measurement build.
use objc2::{msg_send, rc::Weak, runtime::AnyObject};
use serde_json::{Value, json};
use std::{cell::RefCell, io::BufRead, sync::mpsc, time::Duration};
use tauri::{AppHandle, Manager};

thread_local! {
    static VIEWS: RefCell<Vec<(String,Weak<AnyObject>)>> = const { RefCell::new(Vec::new()) };
}

fn census(app: AppHandle) -> Value {
    let mut windows = json!({});
    let mut retiring = Vec::new();
    for (name, w) in app.webview_windows() {
        let id = name.clone();
        // The registry can still contain a window while AppKit is tearing down
        // its handle. Keep the prior weak reference, flag this sample separately.
        let (Ok(native), Ok(visible), Ok(size), Ok(scale)) = (
            w.ns_window(),
            w.is_visible(),
            w.inner_size(),
            w.scale_factor(),
        ) else {
            retiring.push(name);
            continue;
        };
        if w.with_webview(move |web| {
            let view = unsafe { &*web.inner().cast::<AnyObject>() };
            VIEWS.with_borrow_mut(|v| {
                if !v
                    .iter()
                    .any(|(_, weak)| weak.load().is_some_and(|live| std::ptr::eq(&*live, view)))
                {
                    v.push((id, Weak::new(view)));
                }
            });
        })
        .is_err()
        {
            retiring.push(name);
            continue;
        }
        let native = native.cast::<AnyObject>();
        let ignore: bool = unsafe { msg_send![native, ignoresMouseEvents] };
        let handle: isize = unsafe { msg_send![native, windowNumber] };
        let occlusion: usize = unsafe { msg_send![native, occlusionState] };
        windows[name] = json!([visible, ignore, handle, size, scale, occlusion]);
    }
    let live = VIEWS.with_borrow(|v| {
        v.iter()
            .enumerate()
            .filter_map(|(n, (label, weak))| weak.load().map(|_| json!([label, n])))
            .collect::<Vec<_>>()
    });
    json!({"retiring":retiring,"windows":windows,"live":live,"leases":crate::interface::drawing_budget::probe_budget()})
}

fn request(app: &AppHandle, line: &str) -> Value {
    let main = app.get_webview_window("main").unwrap();
    let (send, recv) = mpsc::channel();
    let a = app.clone();
    match line {
        "status" => app
            .run_on_main_thread(move || {
                let _ = send.send(census(a));
            })
            .unwrap(),
        "panel" | "dismiss" => {
            let open = line == "panel";
            app.run_on_main_thread(move || {
                let result = crate::tray_player::probe_panel(&a, open);
                let _ = send.send(json!(result.is_ok()));
            })
            .unwrap();
        }
        "on" | "off" => {
            return json!(
                tauri::async_runtime::block_on(crate::floating_lyrics::floating_lyrics_enable(
                    main,
                    line == "on"
                ))
                .is_ok()
            );
        }
        "hide" => return json!(main.hide().is_ok()),
        "min" => return json!(main.minimize().is_ok()),
        "show" => {
            crate::show_main_window(app);
            return json!(true);
        }
        "quit" => {
            app.exit(0);
            return json!(true);
        }
        _ => {
            let (name, js) = line.split_once(' ').unwrap();
            let Some(w) = app.get_webview_window(name) else {
                return Value::Null;
            };
            w.eval_with_callback(js, move |s| {
                let _ = send.send(serde_json::from_str(&s).unwrap_or(Value::Null));
            })
            .unwrap();
        }
    }
    recv.recv_timeout(Duration::from_secs(5))
        .unwrap_or(Value::Null)
}

pub fn start(app: AppHandle) {
    assert_eq!(app.config().identifier, "app.bilimusic.m17qa");
    if let Some(path) = std::env::var_os("M17_SIGNAL") {
        crate::interface::local_music::probe_signal(&app, path.into());
    }
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            println!("M17 {}", request(&app, &line));
        }
        app.exit(0);
    });
}
