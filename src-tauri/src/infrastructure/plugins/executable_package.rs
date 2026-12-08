use super::permissions_generated::{PERMISSIONS, static_platform_permission};
use super::schema::{self, Author, Platform, Revocation};
use super::service::ServiceDescriptor;
use super::webview::{MinimumWebView, supports_page, valid_minimums};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    io::{Cursor, Read},
    sync::Arc,
};

pub(super) const ARCHIVE_LIMIT: usize = 16 * 1024 * 1024;
const CONTENT_LIMIT: usize = 64 * 1024 * 1024;
const FILE_LIMIT: usize = 2048;
const BMPLUGIN: &str = "bmplugin/1";
const DECLARATION: &str = "declaration/1";
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub(super) fn platform_permissions(platform: Platform) -> Vec<&'static str> {
    PERMISSIONS
        .iter()
        .copied()
        .filter(|name| platform_permission(name, platform))
        .collect()
}

pub(super) fn platform_permission(name: &str, platform: Platform) -> bool {
    // The static matrix comes from `permissions.json`; only the Android page
    // capability depends on runtime state, so it stays in this wrapper.
    #[cfg(target_os = "android")]
    if name == "views.open" && !crate::plugin_runtime::android_pages_supported() {
        return false;
    }
    static_platform_permission(name, platform)
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Value>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionRequest {
    pub name: String,
    #[serde(default = "default_required")]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platforms: Option<Vec<Platform>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Value>,
}

fn default_required() -> bool {
    true
}

impl PermissionRequest {
    pub(super) fn supported(&self, platform: Platform) -> bool {
        platform_permission(&self.name, platform)
    }

    pub(super) fn applies(&self, current: Platform) -> bool {
        self.platforms
            .as_ref()
            .is_none_or(|platforms| platforms.contains(&current))
    }

    pub(super) fn grant(&self) -> Grant {
        Grant {
            name: self.name.clone(),
            scope: self.scope.clone(),
        }
    }
}

fn valid_permissions(requests: &[PermissionRequest], targets: &[Platform]) -> bool {
    let mut names = HashSet::new();
    requests.iter().all(|request| {
        request.name.len() <= 64
            && request.name.contains('.')
            && request
                .name
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_lowercase()))
            && names.insert(&request.name)
            && request.platforms.as_ref().is_none_or(|platforms| {
                !platforms.is_empty()
                    && platforms.iter().collect::<HashSet<_>>().len() == platforms.len()
                    && platforms.iter().all(|platform| targets.contains(platform))
            })
            && request.scope.as_ref().is_none_or(|scope| {
                scope.is_object() && serde_json::to_vec(scope).is_ok_and(|json| json.len() <= 8192)
            })
    })
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Dependency {
    pub id: String,
    pub range: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platforms: Option<Vec<Platform>>,
}

impl Dependency {
    pub(super) fn applies(&self, platform: Platform) -> bool {
        self.platforms
            .as_ref()
            .is_none_or(|targets| targets.contains(&platform))
    }
}

fn valid_dependencies(dependencies: &[Dependency], supported: &[Platform]) -> bool {
    let mut ids = HashSet::new();
    dependencies.len() <= 24
        && dependencies.iter().all(|edge| {
            schema::valid_id(&edge.id)
                && ids.insert(&edge.id)
                && !edge.range.is_empty()
                && edge.range.len() <= 160
                && semver::VersionReq::parse(&edge.range).is_ok()
                && edge.platforms.as_ref().is_none_or(|platforms| {
                    !platforms.is_empty()
                        && platforms
                            .iter()
                            .all(|platform| supported.contains(platform))
                        && platforms.iter().collect::<HashSet<_>>().len() == platforms.len()
                })
        })
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutableManifest {
    format: String,
    pub id: String,
    pub version: Version,
    pub host_api_version: u64,
    min_app_version: Version,
    pub platforms: Vec<Platform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) min_web_view: MinimumWebView,
    pub entry: Option<String>,
    pub permissions: Vec<PermissionRequest>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) dependencies: Vec<Dependency>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub contributes: BTreeMap<String, Value>,
}

impl ExecutableManifest {
    pub(super) fn is_pure_theme(&self, kind: &str) -> bool {
        self.entry.is_none()
            && self.contributes.len() == 1
            && self
                .contributes
                .get(kind)
                .and_then(Value::as_array)
                .is_some_and(|themes| !themes.is_empty())
    }
}

#[derive(Clone)]
pub struct ExecutablePlugin {
    pub manifest: ExecutableManifest,
    pub digest: String,
    pub grants: Vec<Grant>,
    resources: Arc<BTreeMap<String, Vec<u8>>>,
}

impl ExecutablePlugin {
    pub fn icon_theme(&self, id: &str) -> Option<Value> {
        let path = super::icon_themes::resource(self.manifest.contributes.get("iconThemes")?, id)?;
        super::icon_themes::parse(self.asset(path)?)
    }

    pub fn asset(&self, path: &str) -> Option<&[u8]> {
        self.resources.get(path).map(Vec::as_slice)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopCatalog {
    schema_version: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signing_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    issued_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_id: Option<String>,
    pub revision: u64,
    pub expires_at: u64,
    pub(super) authors: Vec<Author>,
    pub plugins: Vec<DesktopEntry>,
    pub revoked: Vec<Revocation>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub service_descriptors: Vec<ServiceDescriptor>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DesktopEntry {
    pub id: String,
    pub(super) name: String,
    description: String,
    pub(super) author: String,
    category: String,
    keywords: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default)]
    screenshots: Vec<String>,
    pub releases: Vec<DesktopRelease>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopRelease {
    pub format: String,
    pub host_api_version: u64,
    pub version: Version,
    pub min_app_version: Version,
    pub platforms: Vec<Platform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) min_web_view: MinimumWebView,
    permissions: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) dependencies: Vec<Dependency>,
    pub changelog: Vec<String>,
    pub sha256: String,
    pub size: usize,
}

impl DesktopRelease {
    pub(super) fn permission_requests(&self) -> Option<Vec<PermissionRequest>> {
        serde_json::from_value(self.permissions.clone()).ok()
    }

    pub fn executable(&self) -> bool {
        self.format == BMPLUGIN && matches!(self.host_api_version, 1 | 2)
    }

    pub fn compatible(
        &self,
        platform: Platform,
        version: &Version,
        web_view: Option<&str>,
    ) -> bool {
        self.executable()
            && self.platforms.contains(&platform)
            && self.min_app_version.cmp_precedence(version).is_le()
            && serde_json::from_value::<Vec<PermissionRequest>>(self.permissions.clone()).is_ok_and(
                |permissions| {
                    permissions
                        .iter()
                        .filter(|permission| permission.required && permission.applies(platform))
                        .all(|permission| {
                            permission.supported(platform)
                                && (permission.name != "views.open"
                                    || supports_page(&self.min_web_view, platform, web_view))
                        })
                },
            )
    }

    pub(super) fn path(&self, id: &str) -> String {
        format!("packages/{id}/{}/{}.bmplugin", self.version, self.sha256)
    }

    fn valid(&self) -> bool {
        let common = schema::stable_version(&self.version)
            && schema::stable_version(&self.min_app_version)
            && (1..=MAX_SAFE_INTEGER).contains(&self.host_api_version)
            && !self.platforms.is_empty()
            && self.platforms.iter().collect::<HashSet<_>>().len() == self.platforms.len()
            && self.changelog.len() <= 20
            && self
                .changelog
                .iter()
                .all(|note| schema::valid_text(note, 300))
            && (self.dependencies.is_empty() || self.host_api_version == 2 && self.executable())
            && valid_dependencies(&self.dependencies, &self.platforms)
            && schema::lower_hex(&self.sha256, 64)
            && (1..=ARCHIVE_LIMIT).contains(&self.size);
        common
            && match (self.format.as_str(), self.host_api_version) {
                (BMPLUGIN, 1 | 2) => {
                    serde_json::from_value::<Vec<PermissionRequest>>(self.permissions.clone())
                        .is_ok_and(|requests| {
                            valid_permissions(&requests, &self.platforms)
                                && valid_minimums(&self.min_web_view, &self.platforms, &requests)
                        })
                }
                (DECLARATION, 1) => {
                    self.min_web_view.is_none()
                        && self.size <= schema::PACKAGE_LIMIT
                        && self.permissions.is_array()
                }
                _ => true,
            }
    }
}

impl DesktopCatalog {
    pub(super) fn verify(bytes: &[u8], key: &[u8; 32], epoch: u64) -> Option<(Self, Vec<u8>)> {
        let payload = schema::verify_envelope(bytes, key)?;
        let catalog: Self = serde_json::from_slice(&payload).ok()?;
        (catalog.schema_version == 3
            && catalog.signing_epoch == Some(epoch)
            && catalog.epoch.is_none()
            && catalog.issued_at.is_none()
            && catalog.key_id.is_none()
            && catalog.valid())
        .then_some((catalog, payload))
    }

    pub(super) fn verify_v4(
        bytes: &[u8],
        key: &[u8; 32],
        epoch: u64,
        key_id: &str,
        max_lifetime: u64,
    ) -> Option<(Self, Vec<u8>)> {
        let payload = schema::verify_envelope(bytes, key)?;
        let catalog: Self = serde_json::from_slice(&payload).ok()?;
        let issued = catalog.issued_at?;
        (catalog.schema_version == 4
            && catalog.epoch == Some(epoch)
            && catalog.signing_epoch.is_none()
            && catalog.key_id.as_deref() == Some(key_id)
            && (1..=MAX_SAFE_INTEGER).contains(&issued)
            && (1..=max_lifetime).contains(&catalog.expires_at.checked_sub(issued)?)
            && catalog.plugins.iter().all(|item| {
                item.releases
                    .iter()
                    .all(|release| release.format == BMPLUGIN)
            })
            && catalog.valid())
        .then_some((catalog, payload))
    }

    pub(super) fn issued_at(&self) -> Option<u64> {
        self.issued_at
    }

    pub(super) fn revoked(&self, id: &str, version: &Version) -> bool {
        self.revoked
            .iter()
            .any(|entry| entry.id == id && &entry.version == version)
    }

    pub(super) fn supports_service_scope(&self, grant: &Grant) -> bool {
        let field = match grant.name.as_str() {
            "accounts.connect" => "providers",
            "accounts.request" => "routes",
            _ => return true,
        };
        grant
            .scope
            .as_ref()
            .and_then(|scope| scope.get(field))
            .and_then(Value::as_array)
            .is_some_and(|values| {
                !values.is_empty()
                    && values.iter().all(|value| {
                        value.as_str().is_some_and(|value| {
                            if field == "routes" {
                                super::service::application_service_route(value).is_some()
                                    || value.rsplit_once('.').is_some_and(|(provider, route)| {
                                        self.service_descriptors.iter().any(|service| {
                                            service.id == provider
                                                && service
                                                    .routes
                                                    .iter()
                                                    .any(|item| item.id == route)
                                        })
                                    })
                            } else {
                                matches!(value, "bilibili" | "netease")
                                    || self
                                        .service_descriptors
                                        .iter()
                                        .any(|service| service.id == value)
                            }
                        })
                    })
            })
    }

    fn valid(&self) -> bool {
        let authors = self.authors.iter().map(Author::id).collect::<HashSet<_>>();
        let mut plugins = HashSet::new();
        let mut services = HashSet::new();
        (1..=MAX_SAFE_INTEGER).contains(&self.revision)
            && (1..=MAX_SAFE_INTEGER).contains(&self.expires_at)
            && self.authors.len() == authors.len()
            && self.authors.iter().all(Author::valid)
            && self.service_descriptors.len() <= 100
            && self.service_descriptors.iter().all(|service| {
                service.valid()
                    && services.insert(service.id.as_str())
                    && service
                        .id
                        .split_once('.')
                        .is_some_and(|(author, _)| authors.contains(author))
            })
            && self.plugins.iter().all(|entry| {
                let mut versions = HashSet::new();
                schema::valid_id(&entry.id)
                    && plugins.insert(&entry.id)
                    && entry
                        .id
                        .split_once('.')
                        .is_some_and(|(author, _)| author == entry.author)
                    && authors.contains(entry.author.as_str())
                    && schema::valid_text(&entry.name, 120)
                    && schema::valid_text(&entry.description, 1000)
                    && schema::valid_text(&entry.category, 60)
                    && entry.keywords.len() <= 20
                    && entry
                        .keywords
                        .iter()
                        .all(|word| schema::valid_text(word, 80))
                    && entry
                        .icon
                        .as_ref()
                        .is_none_or(|asset| schema::valid_asset(asset))
                    && entry.screenshots.len() <= 8
                    && entry
                        .screenshots
                        .iter()
                        .all(|asset| schema::valid_asset(asset))
                    && !entry.releases.is_empty()
                    && entry
                        .releases
                        .iter()
                        .all(|release| versions.insert(&release.version) && release.valid())
            })
            && self.revoked.iter().collect::<HashSet<_>>().len() == self.revoked.len()
            && self
                .revoked
                .iter()
                .all(|entry| schema::valid_id(&entry.id) && schema::stable_version(&entry.version))
    }

    pub(super) fn advances(&self, previous: &Self) -> bool {
        self.revision >= previous.revision && self.preserves_releases(previous)
    }

    pub(super) fn preserves_releases(&self, previous: &Self) -> bool {
        previous
            .revoked
            .iter()
            .all(|entry| self.revoked.contains(entry))
            && previous.plugins.iter().all(|previous_entry| {
                self.plugins
                    .iter()
                    .find(|entry| entry.id == previous_entry.id)
                    .is_some_and(|entry| {
                        previous_entry
                            .releases
                            .iter()
                            .all(|release| entry.releases.contains(release))
                    })
            })
    }

    pub(super) fn into_executable_projection(mut self) -> Self {
        self.plugins.retain_mut(|entry| {
            entry.releases.retain(|release| release.format == BMPLUGIN);
            !entry.releases.is_empty()
        });
        self.revoked.retain(|revoked| {
            self.plugins.iter().any(|entry| {
                entry.id == revoked.id
                    && entry
                        .releases
                        .iter()
                        .any(|release| release.version == revoked.version)
            })
        });
        self
    }
}

pub(super) fn verify_executable(
    bytes: &[u8],
    id: &str,
    release: &DesktopRelease,
) -> Option<ExecutablePlugin> {
    if !release.executable()
        || bytes.len() != release.size
        || schema::sha256(bytes) != release.sha256
    {
        return None;
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).ok()?;
    if archive.is_empty()
        || archive.len() > FILE_LIMIT
        || archive.has_duplicate_names()
        || archive.has_overlapping_entries().ok()?
    {
        return None;
    }
    let mut resources = BTreeMap::new();
    let mut paths = BTreeSet::new();
    let mut remaining = CONTENT_LIMIT;
    for index in 0..archive.len() {
        let mut item = archive.by_index(index).ok()?;
        let path = std::str::from_utf8(item.name_raw()).ok()?.to_owned();
        if !package_path(&path)
            || !paths.insert(path.to_ascii_lowercase())
            || item.encrypted()
            || !item.is_file()
            || item
                .unix_mode()
                .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o100000))
            || !matches!(
                item.compression(),
                zip::CompressionMethod::Stored | zip::CompressionMethod::Deflated
            )
        {
            return None;
        }
        let limit = if path == "manifest.json" {
            remaining.min(schema::PACKAGE_LIMIT)
        } else {
            remaining
        };
        if item.size() > limit as u64 {
            return None;
        }
        let mut content = Vec::new();
        (&mut item)
            .take((limit + 1) as u64)
            .read_to_end(&mut content)
            .ok()?;
        if content.len() > limit || item.size() != content.len() as u64 {
            return None;
        }
        remaining -= content.len();
        resources.insert(path, content);
    }
    // Refuse archives whose paths require the same item to be a file and a directory.
    for path in &paths {
        if path
            .match_indices('/')
            .any(|(index, _)| paths.contains(&path[..index]))
        {
            return None;
        }
    }
    let manifest: ExecutableManifest =
        serde_json::from_slice(resources.get("manifest.json")?).ok()?;
    let permissions: Vec<PermissionRequest> =
        serde_json::from_value(release.permissions.clone()).ok()?;
    if manifest.format != BMPLUGIN
        || manifest.host_api_version != release.host_api_version
        || manifest.id != id
        || manifest.version != release.version
        || manifest.min_app_version != release.min_app_version
        || manifest.platforms != release.platforms
        || manifest.min_web_view != release.min_web_view
        || (manifest.min_web_view.is_some()
            && !manifest
                .contributes
                .get("views")
                .and_then(Value::as_array)
                .is_some_and(|views| !views.is_empty()))
        || manifest.permissions != permissions
        || manifest.dependencies != release.dependencies
        || manifest
            .dependencies
            .iter()
            .any(|dependency| dependency.id == manifest.id)
        || !manifest.entry.as_ref().is_none_or(|path| {
            path.starts_with("code/")
                && path.ends_with(".js")
                && resources
                    .get(path)
                    .is_some_and(|code| std::str::from_utf8(code).is_ok())
        })
        || !manifest.contributes.keys().all(|kind| {
            matches!(
                kind.as_str(),
                "commands"
                    | "views"
                    | "slots"
                    | "settings"
                    | "configuration"
                    | "themes"
                    | "iconThemes"
                    | "activationEvents"
                    | "providers"
                    | "deviceLayout"
            )
        })
        || !manifest
            .contributes
            .get("configuration")
            .is_none_or(|config| {
                manifest.host_api_version == 2
                    && super::settings::Configuration::parse(config).is_ok()
            })
        || !manifest
            .contributes
            .get("deviceLayout")
            .is_none_or(|layout| {
                manifest.host_api_version == 2
                    && manifest.min_app_version >= Version::new(0, 5, 2)
                    && manifest
                        .platforms
                        .iter()
                        .any(|platform| matches!(platform, Platform::Android | Platform::Harmony))
                    && valid_device_layout(layout)
            })
        || !manifest
            .contributes
            .get("providers")
            .is_none_or(|providers| {
                manifest.host_api_version == 2
                    && manifest.entry.is_some()
                    && super::providers::valid_declarations(providers)
            })
        || !manifest
            .contributes
            .get("iconThemes")
            .is_none_or(|value| super::icon_themes::valid_declarations(value, &resources))
        || (manifest.host_api_version == 2 && manifest.contributes.contains_key("settings"))
        || !manifest
            .contributes
            .get("slots")
            .is_none_or(valid_slot_labels)
    {
        return None;
    }
    for (kind, extension) in [("views", ".html"), ("themes", ".json")] {
        if let Some(entries) = manifest.contributes.get(kind)
            && !entries.as_array()?.iter().all(|entry| {
                entry
                    .get("entry")
                    .and_then(Value::as_str)
                    .is_some_and(|path| {
                        path.ends_with(extension)
                            && resources
                                .get(path)
                                .is_some_and(|content| std::str::from_utf8(content).is_ok())
                    })
            })
        {
            return None;
        }
    }
    Some(ExecutablePlugin {
        manifest,
        digest: release.sha256.clone(),
        grants: Vec::new(),
        resources: Arc::new(resources),
    })
}

fn valid_device_layout(layout: &Value) -> bool {
    layout.as_object().is_some_and(|fields| fields.len() == 1)
        && layout
            .get("safeArea")
            .and_then(Value::as_object)
            .filter(|fields| fields.len() == 1)
            .and_then(|fields| fields.get("title"))
            .and_then(Value::as_str)
            .is_some_and(|title| {
                !title.trim().is_empty()
                    && title.encode_utf16().count() <= 160
                    && !title.contains('\0')
            })
}

fn valid_slot_labels(slots: &Value) -> bool {
    slots.as_array().is_some_and(|slots| {
        slots.iter().all(|slot| {
            slot.get("tabLabel").is_none_or(|label| {
                slot.get("template").and_then(Value::as_str) == Some("rankedList")
                    && label.as_str().is_some_and(|label| {
                        !label.trim().is_empty()
                            && label.encode_utf16().count() <= 80
                            && !label.contains('\0')
                    })
            })
        })
    })
}

fn package_path(path: &str) -> bool {
    if path == "manifest.json" {
        return true;
    }
    if !path
        .split_once('/')
        .is_some_and(|(root, _)| matches!(root, "code" | "views" | "assets" | "themes" | "icons"))
        || path.len() > 240
        || path.to_ascii_lowercase().ends_with(".bmplugin")
    {
        return false;
    }
    path.split('/').all(|segment| {
        let lower = segment.to_ascii_lowercase();
        let stem = lower.split('.').next().unwrap_or_default();
        !segment.is_empty()
            && !segment.starts_with('.')
            && !segment.ends_with('.')
            && !matches!(stem, "con" | "prn" | "aux" | "nul")
            && !(stem.len() == 4
                && (stem.starts_with("com") || stem.starts_with("lpt"))
                && stem.as_bytes()[3].is_ascii_digit())
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    })
}

#[cfg(test)]
mod tests {
    use super::{
        DesktopRelease, Platform, platform_permission, schema, valid_device_layout,
        valid_slot_labels, verify_executable,
    };
    use semver::Version;
    use serde_json::json;

    // The Android WebView capability is runtime state, so the equality only
    // holds where that branch is compiled out.
    #[cfg(not(target_os = "android"))]
    #[test]
    fn platform_wrapper_exposes_the_generated_matrix() {
        for permission in super::PERMISSIONS {
            for platform in [
                Platform::Macos,
                Platform::Windows,
                Platform::Linux,
                Platform::Ios,
                Platform::Android,
                Platform::Car,
                Platform::Harmony,
            ] {
                assert_eq!(
                    platform_permission(permission, platform),
                    crate::infrastructure::plugins::permissions_generated::static_platform_permission(permission, platform),
                    "{permission}"
                );
            }
        }
    }

    #[test]
    fn portable_file_and_clipboard_capabilities_follow_native_adapters() {
        for platform in [
            Platform::Macos,
            Platform::Windows,
            Platform::Linux,
            Platform::Ios,
            Platform::Android,
            Platform::Car,
            Platform::Harmony,
        ] {
            assert!(platform_permission("files.read", platform));
            assert_eq!(
                platform_permission("files.write", platform),
                platform.is_desktop()
            );
            assert_eq!(
                platform_permission("notifications.send", platform),
                platform != Platform::Harmony
            );
            for permission in ["clipboard.read", "clipboard.write"] {
                assert_eq!(
                    platform_permission(permission, platform),
                    platform.is_desktop() || platform == Platform::Ios
                );
            }
        }
    }

    #[test]
    fn only_required_pages_gate_installation_on_the_declared_engine() {
        let mut input = json!({
            "format": "bmplugin/1", "hostApiVersion": 2, "version": "1.0.0",
            "minAppVersion": "0.4.8", "platforms": ["ios", "macos", "harmony", "windows", "linux", "android", "car"],
            "permissions": [{"name": "views.open"}], "minWebView": {"ios": "8618", "car": "74.0.1", "linux": "2.52.1"},
            "changelog": ["test"], "sha256": "1".repeat(64), "size": 100
        });
        let version = Version::parse("0.4.8").unwrap();
        let release: DesktopRelease = serde_json::from_value(input.clone()).unwrap();
        assert!(release.valid());
        assert!(!release.compatible(Platform::Car, &version, Some("74")));
        assert!(release.compatible(Platform::Car, &version, Some("74.0.1")));
        assert!(!release.compatible(Platform::Ios, &version, None));
        assert!(release.compatible(Platform::Macos, &version, None));
        assert!(!release.compatible(Platform::Linux, &version, Some("2.50.12")));
        assert!(!release.compatible(Platform::Linux, &version, None));
        assert!(release.compatible(Platform::Linux, &version, Some("2.54.3")));

        input["permissions"][0]["required"] = json!(false);
        let release: DesktopRelease = serde_json::from_value(input.clone()).unwrap();
        assert!(release.compatible(Platform::Car, &version, Some("66")));
        assert!(release.compatible(Platform::Linux, &version, Some("2.50.12")));
        input["permissions"][0]["platforms"] = json!(["car"]);
        let release: DesktopRelease = serde_json::from_value(input).unwrap();
        assert!(!release.valid());
    }

    #[test]
    fn safe_area_package_is_declarative_and_requires_a_supported_app_and_platform() {
        use std::io::{Cursor, Write};

        let id = "fixture.device-layout";
        let mut metadata = json!({
            "format": "bmplugin/1", "hostApiVersion": 2, "version": "1.0.0",
            "minAppVersion": "0.5.2", "platforms": ["android", "harmony"], "permissions": []
        });
        let mut manifest = metadata.clone();
        manifest["id"] = json!(id);
        manifest["entry"] = json!(null);
        manifest["contributes"] = json!({"deviceLayout": {"safeArea": {"title": "安全区"}}});
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file("manifest.json", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer
            .write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        let archive = writer.finish().unwrap().into_inner();
        metadata["changelog"] = json!(["Test release"]);
        metadata["sha256"] = json!(schema::sha256(&archive));
        metadata["size"] = json!(archive.len());
        let release: DesktopRelease = serde_json::from_value(metadata).unwrap();
        assert!(release.valid());
        for platform in [Platform::Android, Platform::Harmony] {
            assert!(!release.compatible(platform, &Version::new(0, 5, 0), None));
            assert!(!release.compatible(platform, &Version::new(0, 5, 1), None));
            assert!(release.compatible(platform, &Version::new(0, 5, 2), None));
        }
        assert!(!release.compatible(Platform::Car, &Version::new(0, 5, 2), None));
        let plugin = verify_executable(&archive, id, &release).unwrap();
        assert!(plugin.manifest.entry.is_none());
        assert!(plugin.manifest.permissions.is_empty());
        assert!(!valid_device_layout(&json!({"safeArea": {"title": " "}})));
        assert!(!valid_device_layout(
            &json!({"safeArea": {"title": "有效", "extra": true}})
        ));
    }

    #[test]
    fn only_ranked_list_slots_accept_short_tab_labels() {
        assert!(valid_slot_labels(&json!([{"template": "rankedList"}])));
        assert!(valid_slot_labels(
            &json!([{"template": "rankedList", "tabLabel": "乐评"}])
        ));
        assert!(!valid_slot_labels(
            &json!([{"template": "card", "tabLabel": "乐评"}])
        ));
        assert!(!valid_slot_labels(
            &json!([{"template": "rankedList", "tabLabel": "　"}])
        ));
        assert!(!valid_slot_labels(
            &json!([{"template": "rankedList", "tabLabel": "🎵".repeat(41)}])
        ));
    }
}
