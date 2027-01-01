use super::*;
use serde_json::json;
use std::{ffi::c_void, os::unix::fs::PermissionsExt, path::PathBuf, sync::atomic::AtomicBool};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::{Semaphore, mpsc},
};

const BOOTSTRAP: &str = "__bilimusic_native_page.js";
const MAX_ASSET: usize = 16 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(2);

struct Bridge(PluginHandle<tauri::Wry>);

static PRIVATE_WEBVIEW_SUPPORTED: AtomicBool = AtomicBool::new(false);
static TESTBED_WEBVIEW_DEBUG: AtomicBool = AtomicBool::new(false);

/// Enables WebView debugging for the plugin renderer only while an active
/// debug testbed session requested `cdp:true`. Normal launches keep it off.
#[cfg(feature = "plugin-testbed")]
pub(crate) fn set_testbed_debug_enabled(enabled: bool) {
    TESTBED_WEBVIEW_DEBUG.store(enabled, Ordering::Release);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_bilimusic_plugins_PluginSurfaceBridge_testbedDebugEnabled(
    _env: *mut c_void,
    _receiver: *mut c_void,
) -> u8 {
    u8::from(TESTBED_WEBVIEW_DEBUG.load(Ordering::Acquire))
}

pub(crate) fn supported() -> bool {
    PRIVATE_WEBVIEW_SUPPORTED.load(Ordering::Acquire)
}

// Kotlin reports the capability of the WebView provider actually selected by Android.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_bilimusic_plugins_PluginSurfaceBridge_setPrivateWebViewSupported(
    _env: *mut c_void,
    _receiver: *mut c_void,
    supported: u8,
) {
    PRIVATE_WEBVIEW_SUPPORTED.store(supported != 0, Ordering::Release);
}

pub(crate) fn init() -> TauriPlugin<tauri::Wry> {
    Builder::new("extension-page")
        .setup(|app, api| {
            app.manage(Bridge(api.register_android_plugin(
                "app.bilimusic.plugins",
                "PluginSurfaceBridge",
            )?));
            Ok(())
        })
        .build()
}

pub(super) struct Surface {
    control: mpsc::Sender<Value>,
    server: AbortHandle,
    _socket: SocketFile,
}

impl Surface {
    pub(super) fn open(document: NativeDocument) -> Result<Self, PluginFailure> {
        let socket = document
            .app
            .path()
            .app_cache_dir()
            .map_err(|_| layout_error())?
            .join(format!("ep-{}", &document.label[12..28]));
        let listener =
            std::os::unix::net::UnixListener::bind(&socket).map_err(|_| layout_error())?;
        let cleanup = SocketFile(socket);
        std::fs::set_permissions(&cleanup.0, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| layout_error())?;
        listener.set_nonblocking(true).map_err(|_| layout_error())?;
        let document = Arc::new(document);
        let (control, operations) = mpsc::channel(32);
        let server = tauri::async_runtime::spawn({
            let document = document.clone();
            async move {
                match UnixListener::from_std(listener) {
                    Ok(listener) => serve(listener, document).await,
                    Err(_) => native_page_lost(&document).await,
                }
            }
        });
        tauri::async_runtime::spawn(run_control(document, cleanup.0.clone(), operations));
        Ok(Self {
            control,
            server: server.inner().abort_handle(),
            _socket: cleanup,
        })
    }

    fn send(&self, value: Value) -> Result<(), ()> {
        self.control.try_send(value).map_err(|_| ())
    }

    pub(super) fn place(&self, layout: PageLayout) -> Result<(), ()> {
        let position = layout.bounds.position.to_physical::<i32>(1.0);
        let size = layout.bounds.size.to_physical::<u32>(1.0);
        self.send(
            json!({"operation": "layout", "left": position.x, "top": position.y,
            "width": size.width, "exposedWidth": layout.visible_width, "height": size.height}),
        )
    }

    pub(super) fn set_visible(&self, visible: bool) -> Result<(), ()> {
        self.send(json!({"operation": "visible", "visible": visible}))
    }

    pub(super) fn focus(&self) -> Result<(), ()> {
        self.send(json!({"operation": "focus"}))
    }

    pub(super) fn evaluate_script(&self, script: &str) -> Result<(), ()> {
        self.send(json!({"operation": "evaluate", "script": script}))
    }
}

struct SocketFile(PathBuf);

impl Drop for SocketFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn run_control(
    document: Arc<NativeDocument>,
    socket: PathBuf,
    mut operations: mpsc::Receiver<Value>,
) {
    let native = document.app.state::<Bridge>();
    let control = |request: Value| {
        native
            .0
            .run_mobile_plugin_async::<()>("pageControl", request)
    };
    let opened = tokio::time::timeout(
        TIMEOUT,
        control(json!({"operation": "open", "label": document.label,
        "entry": document.url, "socket": socket})),
    )
    .await;
    if matches!(opened, Ok(Ok(()))) {
        while let Some(mut request) = operations.recv().await {
            if document.session.closed.load(Ordering::Acquire) {
                break;
            }
            request["label"] = json!(document.label);
            if !matches!(
                tokio::time::timeout(TIMEOUT, control(request)).await,
                Ok(Ok(()))
            ) {
                native_page_lost(&document).await;
                break;
            }
        }
    } else {
        native_page_lost(&document).await;
    }
    let _ = tokio::time::timeout(
        TIMEOUT,
        control(json!({"operation": "close", "label": document.label})),
    )
    .await;
}

async fn read_request(stream: &mut UnixStream) -> std::io::Result<(u8, String)> {
    let operation = stream.read_u8().await?;
    let length = stream.read_u32().await? as usize;
    let allowed = match operation {
        0 => (1..=2048).contains(&length),
        1 => (1..=FRAME_LIMIT / 2).contains(&length),
        2 | 3 => length == 0,
        _ => false,
    };
    if !allowed {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut bytes = vec![0; length];
    stream.read_exact(&mut bytes).await?;
    let body = String::from_utf8(bytes).map_err(|_| std::io::ErrorKind::InvalidData)?;
    Ok((operation, body))
}

async fn serve(listener: UnixListener, document: Arc<NativeDocument>) {
    let transfers = Arc::new(Semaphore::new(8));
    let mut tasks = tokio::task::JoinSet::new();
    let mut ready = false;
    let startup = tokio::time::sleep(Duration::from_secs(12));
    tokio::pin!(startup);
    loop {
        let mut stream = tokio::select! {
            result = listener.accept() => match result {
                Ok((stream, _)) => stream,
                Err(_) => break,
            },
            _ = &mut startup, if !ready => break,
            Some(_) = tasks.join_next(), if !tasks.is_empty() => continue,
        };
        let Ok(Ok((operation, input))) =
            tokio::time::timeout(TIMEOUT, read_request(&mut stream)).await
        else {
            continue;
        };
        if document.session.closed.load(Ordering::Acquire) {
            return;
        }
        match operation {
            0 => {
                if let Ok(permit) = transfers.clone().try_acquire_owned() {
                    let document = document.clone();
                    tasks.spawn(async move {
                        let _permit = permit;
                        let _ = tokio::time::timeout(
                            TIMEOUT,
                            write_asset(&document, &mut stream, &input),
                        )
                        .await;
                    });
                }
            }
            1 => handle_incoming(
                &document.app,
                &document.label,
                &document.session,
                &document.callback,
                &document.token,
                &input,
            ),
            2 => {
                ready = true;
                page_ready(&document.app, document.label.clone());
            }
            3 => break,
            _ => unreachable!(),
        }
    }
    native_page_lost(&document).await;
}

async fn write_asset(
    document: &NativeDocument,
    stream: &mut UnixStream,
    url: &str,
) -> std::io::Result<()> {
    let request = Request::builder()
        .uri(url)
        .body(vec![])
        .map_err(|_| std::io::ErrorKind::InvalidData)?;
    let lookup: PageAssets = {
        let initialization = document.initialization.clone();
        let entry = document.entry.clone();
        let assets = document.assets.clone();
        Arc::new(move |path| {
            if path == BOOTSTRAP {
                assets(&entry)?;
                return Some(initialization.as_bytes().to_vec());
            }
            let bytes = assets(path)?;
            if path == entry {
                add_bootstrap(bytes)
            } else {
                Some(bytes)
            }
        })
    };
    let response = resource(&document.origins, &lookup, request);
    if response.status() != StatusCode::OK || response.body().len() > MAX_ASSET {
        return stream.write_u32(0).await;
    }
    let content_type = response.headers()["Content-Type"]
        .to_str()
        .map_err(|_| std::io::ErrorKind::InvalidData)?;
    let headers = response
        .headers()
        .iter()
        .filter_map(|(name, value)| value.to_str().ok().map(|value| (name.as_str(), value)))
        .collect::<HashMap<_, _>>();
    let header = serde_json::to_vec(&json!({"contentType": content_type, "length": response.body().len(),
        "encoding": if content_type.ends_with("charset=utf-8") { "UTF-8" } else { "" }, "headers": headers})).map_err(std::io::Error::other)?;
    stream.write_u32(header.len() as u32).await?;
    stream.write_all(&header).await?;
    stream.write_all(response.body()).await
}

fn add_bootstrap(bytes: Vec<u8>) -> Option<Vec<u8>> {
    // Android WebView 66 cannot inject document-start scripts. Use a blocking
    // same-origin script before any package code runs and preserve standards mode.
    let html = std::str::from_utf8(&bytes)
        .ok()?
        .trim_start_matches('\u{feff}');
    let start = html.trim_start_matches(|ch: char| ch.is_ascii_whitespace());
    let doctype = start
        .get(..9)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("<!doctype"));
    let body = if doctype {
        start.split_once('>')?.1
    } else {
        html
    };
    Some(format!("<!DOCTYPE html><script src=\"/{BOOTSTRAP}\"></script>{body}").into_bytes())
}
