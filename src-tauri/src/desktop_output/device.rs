//! Mac-only ABI. No render callback enters Rust or the WebView.
use serde_json::Value;
use std::ffi::{CStr, CString, c_char};

unsafe extern "C" {
    fn bm_output_available() -> bool;
    fn bm_output_dispatch(request: *const c_char) -> *mut c_char;
}

pub(super) fn available() -> bool {
    // SAFETY: no arguments or retained memory, Core Audio default endpoint query.
    unsafe { bm_output_available() }
}

fn dispatch(request: CString) -> Result<Value, String> {
    // SAFETY: Swift copies the request synchronously. The non-null response is
    // a NUL-terminated strdup allocation with a single owner on this thread.
    unsafe {
        let p = bm_output_dispatch(request.as_ptr());
        if p.is_null() {
            return Err("音频设备无响应".into());
        }
        let value = serde_json::from_slice(CStr::from_ptr(p).to_bytes());
        libc::free(p.cast());
        value.map_err(|e| e.to_string())
    }
}
pub(super) async fn call(app: &tauri::AppHandle, args: &Value) -> Result<Value, String> {
    let request = CString::new(args.to_string()).map_err(|e| e.to_string())?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(dispatch(request));
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}
