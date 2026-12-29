//! Local hardware policy only. The transport remains the only playback owner.
use super::device;
use cpal::traits::{DeviceTrait, HostTrait};
use serde_json::{Value, json};
use std::sync::Mutex;
use tauri::Manager;
use tauri::{AppHandle, Emitter};

const STORE: &str = "audio-endpoint.json";
static ROUTE: Mutex<Selection> = Mutex::new(Selection {
    pin: String::new(),
    observed: None,
    lost: false,
    revision: 0,
});
struct Selection {
    pin: String,
    observed: Option<String>,
    lost: bool,
    revision: u64,
}
impl Selection {
    fn observe(&mut self, revision: u64, actual: Option<String>) -> bool {
        if revision != self.revision {
            return false;
        }
        let lost = !self.pin.is_empty() && actual.as_ref() != Some(&self.pin);
        let changed = self.observed != actual || self.lost != lost;
        self.observed = actual;
        self.lost = lost;
        changed
    }
}
fn id(dev: &cpal::Device) -> Option<String> {
    dev.id().ok().map(|d| d.to_string())
}
// The ALSA "default", pulse and pipewire PCMs are routes, not pinned hardware.
// Numeric card indices can also be reassigned after hotplug.
#[cfg(target_os = "linux")]
fn stable_pcm(name: &str) -> bool {
    let Some((backend, params)) = name.split_once(':') else {
        return false;
    };
    let card = params.split(',').find_map(|p| p.strip_prefix("CARD="));
    matches!(backend, "hw" | "plughw")
        && card.is_some_and(|id| !id.is_empty() && id.parse::<u32>().is_err())
}
#[cfg(all(test, target_os = "linux"))]
#[test]
fn virtual_default_is_not_a_pinned_card() {
    for alias in ["default", "pulse", "pipewire", "hw:0", "plughw:CARD=1"] {
        assert!(!stable_pcm(alias))
    }
    assert!(stable_pcm("plughw:CARD=USB,DEV=0"));
}
fn resolve(pin: &str) -> Option<cpal::Device> {
    let host = cpal::default_host();
    if pin.is_empty() {
        return host.default_output_device();
    }
    #[cfg(target_os = "linux")]
    if !stable_pcm(&pin.parse::<cpal::DeviceId>().ok()?.1) {
        return None;
    }
    let dev = host.device_by_id(&pin.parse().ok()?)?;
    (id(&dev).as_deref() == Some(pin)).then_some(dev)
}
pub(super) fn selected() -> Option<cpal::Device> {
    let pin = ROUTE.lock().ok()?.pin.clone();
    resolve(&pin)
}
pub(super) fn pinned() -> bool {
    ROUTE.lock().map_or(true, |r| !r.pin.is_empty())
}
pub(super) fn lost() -> bool {
    ROUTE.lock().map_or(true, |r| r.lost)
}
pub(super) fn interrupt() {
    let mut state = ROUTE.lock().unwrap();
    if !state.pin.is_empty() && !state.lost {
        state.revision += 1;
        state.lost = true;
        device::bm_endpoint(false);
    }
}
pub(super) fn sample(app: &AppHandle) -> bool {
    let (revision, pin) = {
        let r = ROUTE.lock().unwrap();
        (r.revision, r.pin.clone())
    };
    let actual = resolve(&pin)
        .filter(|d| device::config(d).is_some())
        .and_then(|d| id(&d));
    let available = actual.is_some();
    let changed = ROUTE.lock().unwrap().observe(revision, actual);
    if changed {
        device::bm_endpoint(false);
        let _ = app.emit_to("main", "desktop-endpoints-changed", ());
    }
    available
}
pub(super) fn init(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let file = app.path().app_local_data_dir()?.join(STORE);
    match std::fs::read(&file) {
        Ok(data) => ROUTE.lock().unwrap().pin = serde_json::from_slice(&data)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    sample(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if super::active() {
                let a = app.clone();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    let service = a.state::<tokio::sync::Mutex<super::Service>>();
                    if let Ok(_guard) = service.try_lock() {
                        sample(&a);
                    }
                })
                .await;
            }
        }
    });
    Ok(())
}

pub(super) fn command(app: &AppHandle, request: &Value) -> Result<Value, String> {
    let devices: Vec<_> = cpal::default_host()
        .output_devices()
        .map_err(|e| e.to_string())?
        .filter_map(|dev| {
            #[cfg(target_os = "linux")]
            if !stable_pcm(&dev.id().ok()?.1) {
                return None;
            }
            device::config(&dev)?;
            Some(json!({"value":id(&dev)?,"label":dev.description().ok()?.name()}))
        })
        .collect();
    if let Some(pin) = request["pin"].as_str() {
        if !pin.is_empty() && !devices.iter().any(|d| d["value"] == pin) {
            return Err("输出设备不可用".into());
        }
        let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
        let mut state = ROUTE.lock().unwrap();
        if state.pin != pin {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let mut file = tempfile::NamedTempFile::new_in(&dir).map_err(|e| e.to_string())?;
            serde_json::to_writer(file.as_file_mut(), pin).map_err(|e| e.to_string())?;
            file.as_file().sync_all().map_err(|e| e.to_string())?;
            file.persist(dir.join(STORE)).map_err(|e| e.to_string())?;
            state.pin = pin.into();
            state.revision += 1;
            state.lost = false;
            device::bm_endpoint(false);
        }
    }
    sample(app);
    let state = ROUTE.lock().unwrap();
    Ok(json!({"devices":devices,"pin":state.pin,"lost":state.lost}))
}

#[test]
fn pin_loss_never_selects_the_speakers() {
    let mut state = Selection {
        pin: "usb".into(),
        observed: Some("usb".into()),
        lost: false,
        revision: 3,
    };
    assert!(!state.observe(2, None));
    assert!(state.observe(3, None));
    assert!(state.lost);
    assert!(!state.observe(3, None));
    assert!(state.observe(3, Some("usb".into())));
    assert!(!state.lost);
    state.pin.clear();
    assert!(state.observe(3, Some("speakers".into())));
    assert!(!state.lost);
}
