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
#[cfg(any(test, target_os = "linux"))]
fn stable_pcm(name: &str) -> bool {
    let Some((backend, params)) = name.split_once(':') else {
        return false;
    };
    let card = params.split(',').find_map(|p| p.strip_prefix("CARD="));
    matches!(backend, "hw" | "plughw")
        && card.is_some_and(|id| !id.is_empty() && id.parse::<u32>().is_err())
}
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
// CPAL ALSA queries configuration by opening a PCM. Even a different name
// (hw, plughw, default) can alias our exclusive handle. While held, enumerate
// identities only. A newly selected endpoint must still pass Pipe::connect
// after releasing that handle, before any frames can be consumed.
fn usable(held: bool, probe: impl FnOnce() -> bool) -> bool {
    held || probe()
}
fn observed<T>(
    device: Option<T>,
    held: bool,
    failed: bool,
    probe: impl FnOnce(&T) -> bool,
    identity: impl FnOnce(&T) -> Option<String>,
) -> Option<String> {
    let dev = device?;
    if failed || !usable(held, || probe(&dev)) {
        return None;
    }
    identity(&dev)
}
pub(super) fn sample(app: &AppHandle, output: Option<&device::Output>) -> bool {
    let (revision, pin) = {
        let r = ROUTE.lock().unwrap();
        (r.revision, r.pin.clone())
    };
    let held = cfg!(target_os = "linux") && output.is_some_and(device::Output::has_stream);
    let failed = held && output.is_some_and(device::Output::failed_stream);
    let actual = observed(
        resolve(&pin),
        held,
        failed,
        |d| device::config(d).is_some(),
        id,
    );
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
    sample(app, None);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if super::active() {
                let a = app.clone();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    let service = a.state::<tokio::sync::Mutex<super::Service>>();
                    if let Ok(service) = service.try_lock() {
                        sample(&a, Some(&service.output));
                    }
                })
                .await;
            }
        }
    });
    Ok(())
}

pub(super) fn command(
    app: &AppHandle,
    request: &Value,
    output: &device::Output,
) -> Result<Value, String> {
    let devices: Vec<_> = cpal::default_host()
        .output_devices()
        .map_err(|e| e.to_string())?
        .filter_map(|dev| {
            #[cfg(target_os = "linux")]
            if !stable_pcm(&dev.id().ok()?.1) {
                return None;
            }
            if !usable(cfg!(target_os = "linux") && output.has_stream(), || {
                device::config(&dev).is_some()
            }) {
                return None;
            }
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
    sample(app, Some(output));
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

#[test]
fn healthy_pcm_is_not_probed_even_when_paused_and_real_loss_is_observed() {
    let pin = "hw:CARD=USB,DEV=0".to_owned();
    let mut state = Selection {
        pin: pin.clone(),
        observed: Some(pin.clone()),
        revision: 1,
        lost: false,
    };
    let busy = |_: &String| -> bool { panic!("EBUSY: second open") };
    for _ in 0..4 {
        let actual = observed(Some(pin.clone()), true, false, busy, |s| Some(s.clone()));
        assert!(!state.observe(1, actual));
        assert!(!state.lost);
        assert!(usable(true, || busy(&pin)));
    }
    for present in [true, false] {
        let gone = observed(present.then(|| pin.clone()), true, present, busy, |s| {
            Some(s.clone())
        });
        assert!(state.observe(1, gone));
        assert!(state.lost);
        assert!(
            observed(
                Some(pin.clone()),
                false,
                false,
                |_| false,
                |s| Some(s.clone())
            )
            .is_none()
        );
        assert!(state.observe(1, Some(pin.clone())));
    }
}
