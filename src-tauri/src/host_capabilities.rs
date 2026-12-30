use serde::Serialize;

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostPlatform {
    MacOs,
    Windows,
    Linux,
    Android,
    Ios,
    Ohos,
}

impl HostPlatform {
    pub const fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self::MacOs
        }
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        {
            Self::Linux
        }
        #[cfg(target_os = "android")]
        {
            Self::Android
        }
        #[cfg(target_os = "ios")]
        {
            Self::Ios
        }
        #[cfg(target_env = "ohos")]
        {
            Self::Ohos
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MacOs => "macos",
            Self::Windows => "windows",
            Self::Linux => "linux",
            Self::Android => "android",
            Self::Ios => "ios",
            Self::Ohos => "ohos",
        }
    }
}

/// Runtime platform capabilities dynamically assembled by the Rust host so UI
/// settings and feature gates rely on real host capabilities instead of UA
/// string heuristics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    pub platform: &'static str,
    pub has_system_tray: bool,
    pub supports_close_to_tray: bool,
    pub supports_close_ask: bool,
    pub supports_system_title_lyrics: bool,
    pub supports_desktop_sleep: bool,
    pub supports_mobile_audio: bool,
    pub supports_floating_lyrics: bool,
    pub supports_global_shortcuts: bool,
}

pub const fn assemble_host_capabilities(
    platform: HostPlatform,
    has_system_tray: bool,
) -> HostCapabilities {
    let is_desktop = matches!(
        platform,
        HostPlatform::MacOs | HostPlatform::Windows | HostPlatform::Linux
    );
    let is_mobile = matches!(
        platform,
        HostPlatform::Android | HostPlatform::Ios | HostPlatform::Ohos
    );
    let tray_available = is_desktop && has_system_tray;
    HostCapabilities {
        platform: platform.as_str(),
        has_system_tray: tray_available,
        // macOS always hides to dock/tray without exposing a close-behavior toggle.
        // Windows and desktop Linux expose close-to-tray whenever a system tray is live.
        supports_close_to_tray: matches!(platform, HostPlatform::Windows | HostPlatform::Linux)
            && tray_available,
        supports_close_ask: matches!(platform, HostPlatform::Windows) && tray_available,
        // System status-bar / title lyrics are only supported on Android and HarmonyOS.
        supports_system_title_lyrics: matches!(
            platform,
            HostPlatform::Android | HostPlatform::Ohos
        ),
        supports_desktop_sleep: is_desktop,
        supports_mobile_audio: is_mobile,
        supports_floating_lyrics: is_desktop,
        supports_global_shortcuts: is_desktop,
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn host_capabilities(app: tauri::AppHandle) -> HostCapabilities {
    #[cfg(desktop)]
    let has_system_tray = app.tray_by_id("bilimusic").is_some();
    #[cfg(not(desktop))]
    let has_system_tray = {
        let _ = app;
        false
    };
    assemble_host_capabilities(HostPlatform::current(), has_system_tray)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_with_tray_exposes_close_to_tray_without_windows_prompt() {
        let with_tray = assemble_host_capabilities(HostPlatform::Linux, true);
        assert_eq!(with_tray.platform, "linux");
        assert!(with_tray.has_system_tray);
        assert!(with_tray.supports_close_to_tray);
        assert!(!with_tray.supports_close_ask);
        assert!(!with_tray.supports_system_title_lyrics);
        assert!(with_tray.supports_desktop_sleep);
        assert!(!with_tray.supports_mobile_audio);

        let without_tray = assemble_host_capabilities(HostPlatform::Linux, false);
        assert!(!without_tray.has_system_tray);
        assert!(!without_tray.supports_close_to_tray);
        assert!(!without_tray.supports_close_ask);
    }

    #[test]
    fn windows_and_macos_desktop_capabilities_match_native_behavior() {
        let windows = assemble_host_capabilities(HostPlatform::Windows, true);
        assert!(windows.supports_close_to_tray);
        assert!(windows.supports_close_ask);
        assert!(!windows.supports_system_title_lyrics);
        assert!(windows.supports_desktop_sleep);

        let macos = assemble_host_capabilities(HostPlatform::MacOs, true);
        assert!(macos.has_system_tray);
        assert!(!macos.supports_close_to_tray);
        assert!(!macos.supports_close_ask);
        assert!(!macos.supports_system_title_lyrics);
        assert!(macos.supports_desktop_sleep);
    }

    #[test]
    fn system_title_lyrics_is_gated_to_android_and_ohos_only() {
        let android = assemble_host_capabilities(HostPlatform::Android, false);
        assert!(android.supports_system_title_lyrics);
        assert!(android.supports_mobile_audio);
        assert!(!android.supports_desktop_sleep);
        assert!(!android.supports_close_to_tray);

        let ohos = assemble_host_capabilities(HostPlatform::Ohos, false);
        assert!(ohos.supports_system_title_lyrics);
        assert!(ohos.supports_mobile_audio);

        let ios = assemble_host_capabilities(HostPlatform::Ios, false);
        assert!(!ios.supports_system_title_lyrics);
        assert!(ios.supports_mobile_audio);

        // Even if someone passes has_system_tray=true on mobile, tray is never reported.
        assert!(!assemble_host_capabilities(HostPlatform::Android, true).has_system_tray);
    }
}
