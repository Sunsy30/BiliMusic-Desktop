mod declarations;
#[cfg(test)]
mod r34_parity;
#[cfg(test)]
mod r47_parity;
#[cfg(test)]
mod r49_parity;
mod visual;
use super::limits_generated;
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
pub(crate) use visual::{valid_stage_presentation, valid_stage_style};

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
    #[cfg(target_os = "android")]
    if name == "views.open" && !crate::plugin_runtime::android_pages_supported() {
        return false;
    }
    static_platform_permission(name, platform)
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Value>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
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
        if self.standard_page() {
            return static_platform_permission(&self.name, platform);
        }
        platform_permission(&self.name, platform)
    }

    fn standard_page(&self) -> bool {
        self.name == "views.open"
            && self
                .scope
                .as_ref()
                .and_then(|value| value.get("renderers"))
                .and_then(Value::as_array)
                .is_some_and(|names| names.iter().any(|item| item == "standard"))
    }

    pub(super) fn accepts_webview(&self, available: bool) -> bool {
        self.name != "views.open" || self.standard_page() || available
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
#[cfg_attr(all(test, desktop), derive(specta::Type))]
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

/// Optional worker console configuration declared by a plugin manifest.
#[derive(Clone, Copy, Debug, Default, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ConsoleConfig {
    // Even an empty config is an unknown manifest field on older hosts.
    #[serde(skip)]
    declared: bool,
    /// Allows console serialization to invoke explicit inspect hooks. Disabled by default.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub inspect_hooks: bool,
}

impl<'de> Deserialize<'de> for ConsoleConfig {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let map = serde_json::Map::<String, Value>::deserialize(deserializer)?;
        let mut config = Self {
            declared: true,
            inspect_hooks: false,
        };
        for (key, value) in map {
            match key.as_str() {
                "inspectHooks" => {
                    config.inspect_hooks = value.as_bool().ok_or_else(|| {
                        <D::Error as serde::de::Error>::custom(
                            "console.inspectHooks must be a boolean",
                        )
                    })?;
                }
                _ => {
                    return Err(<D::Error as serde::de::Error>::custom(
                        "unknown console option",
                    ));
                }
            }
        }
        Ok(config)
    }
}

impl ConsoleConfig {
    fn is_absent(&self) -> bool {
        !self.declared
    }

    fn supports_minimum(&self, minimum: &Version) -> bool {
        self.is_absent() || minimum >= &Version::new(0, 6, 6)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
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
    #[serde(default, skip_serializing_if = "ConsoleConfig::is_absent")]
    console: ConsoleConfig,
    pub entry: Option<String>,
    pub permissions: Vec<PermissionRequest>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) dependencies: Vec<Dependency>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub contributes: BTreeMap<String, Value>,
}

impl ExecutableManifest {
    /// Whether the plugin opted into running explicit console inspect hooks.
    pub fn console_inspect_hooks(&self) -> bool {
        self.console.inspect_hooks
    }

    fn matches_release(&self, id: &str, release: &DesktopRelease) -> bool {
        self.format == BMPLUGIN
            && self.host_api_version == release.host_api_version
            && self.id == id
            && self.version == release.version
            && self.min_app_version == release.min_app_version
            && self.console.supports_minimum(&self.min_app_version)
            && self.platforms == release.platforms
            && self.min_web_view == release.min_web_view
            && release.permission_requests().as_ref() == Some(&self.permissions)
            && self.dependencies == release.dependencies
            && !self
                .dependencies
                .iter()
                .any(|dependency| dependency.id == self.id)
    }

    pub(super) fn style_contribution(kind: &str) -> bool {
        matches!(
            kind,
            "themes" | "iconThemes" | "layouts" | "presets" | "widgets" | "effects"
        )
    }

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
    // Installation and IPC must agree on which PNGs the host can render.
    pub(crate) fn valid_theme_png(kind: &str, bytes: &[u8]) -> bool {
        let (limit, dimension) = match kind {
            "icons" => (64 * 1024, 128),
            "backgrounds" => (768 * 1024, 2048),
            _ => return false,
        };
        (45..=limit).contains(&bytes.len())
            && bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
            && bytes[16..24]
                .as_chunks::<4>()
                .0
                .iter()
                .all(|axis| (1..=dimension).contains(&u32::from_be_bytes(*axis)))
    }

    /// Reuse the package's resource readers and validators without accepting an
    /// entrypoint, installation, grants or arbitrary files from a preview.
    pub(super) fn from_preview(
        id: &str,
        release: &DesktopRelease,
        manifest: ExecutableManifest,
        documents: BTreeMap<String, Value>,
    ) -> Option<Self> {
        if !manifest.matches_release(id, release)
            || manifest.entry.is_some()
            || manifest.contributes.is_empty()
            || documents.len() > limits_generated::FILE_COUNT
        {
            return None;
        }
        let mut resources = BTreeMap::new();
        for (kind, declarations) in &manifest.contributes {
            if !ExecutableManifest::style_contribution(kind) {
                return None;
            }
            for declaration in declarations.as_array()? {
                let path = declaration.get("entry")?.as_str()?;
                if !package_path(path) || !path.ends_with(".json") {
                    return None;
                }
                if !resources.contains_key(path) {
                    resources.insert(
                        path.to_owned(),
                        serde_json::to_vec(documents.get(path)?).ok()?,
                    );
                }
            }
        }
        if resources.len() != documents.len()
            || manifest
                .contributes
                .get("iconThemes")
                .is_some_and(|icons| !super::icon_themes::valid_declarations(icons, &resources))
        {
            return None;
        }
        declarations::validate_themes(&manifest, &resources)?;
        visual::validate(&manifest, &resources)?;
        Some(Self {
            manifest,
            digest: release.sha256.clone(),
            grants: vec![],
            resources: Arc::new(resources),
        })
    }

    pub(super) fn add_preview_asset(&mut self, path: String, bytes: Vec<u8>) {
        Arc::make_mut(&mut self.resources)
            .entry(path)
            .or_insert(bytes);
    }

    pub(crate) fn retain_style_contributions(&mut self) {
        self.manifest.entry = None;
        self.manifest
            .contributes
            .retain(|kind, _| ExecutableManifest::style_contribution(kind));
        self.grants.clear();
    }

    pub(super) fn resource_bytes(&self) -> usize {
        self.resources.values().map(Vec::len).sum()
    }

    #[cfg(test)]
    pub(crate) fn shares_assets(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.resources, &other.resources)
    }

    /// Only declared shapes are exposed to the main UI. Loading the snapshot
    /// neither instantiates the plugin nor requires a network connection.
    pub fn contribution_icons(&self) -> Option<Value> {
        declarations::icon_documents(&self.manifest, &self.resources)
    }

    pub fn icon_theme(&self, id: &str) -> Option<Value> {
        let path = super::icon_themes::resource(self.manifest.contributes.get("iconThemes")?, id)?;
        super::icon_themes::parse(self.asset(path)?)
    }

    pub fn asset(&self, path: &str) -> Option<&[u8]> {
        self.resources.get(path).map(Vec::as_slice)
    }

    /// Returns validated declarative service routes declared by this plugin's
    /// `contributes.serviceRoutes` section.
    pub fn declarative_service_routes(
        &self,
    ) -> BTreeMap<String, super::service::ApplicationServiceRoute> {
        self.manifest
            .contributes
            .get("serviceRoutes")
            .and_then(|value| super::service::parse_declarative_service_routes(value).ok())
            .unwrap_or_default()
    }

    /// Returns a validated visual contribution document for later runtime
    /// consumers. Package installation already verified the closed schema.
    pub fn visual_document(&self, category: &str, id: &str) -> Option<Value> {
        let entries = self.manifest.contributes.get(category)?.as_array()?;
        let entry = entries
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id))?;
        let path = entry.get("entry").and_then(Value::as_str)?;
        serde_json::from_slice(self.asset(path)?).ok()
    }

    /// Returns a full layout document for native consumers, expanding derived
    /// layouts against the published host catalog before handing it out.
    pub fn resolved_visual_document(&self, category: &str, id: &str) -> Option<Value> {
        let document = self.visual_document(category, id)?;
        if category == "layouts" && visual::is_derived_layout_document(&document) {
            return visual::expand_layout_document(&self.manifest, &document);
        }
        Some(document)
    }
}

#[cfg(test)]
impl ExecutablePlugin {
    pub(crate) fn test_fixture(
        id: &str,
        version: Version,
        digest: &str,
        grants: Vec<Grant>,
        source: &str,
    ) -> Self {
        let manifest = ExecutableManifest {
            format: BMPLUGIN.into(),
            id: id.into(),
            version,
            host_api_version: 1,
            min_app_version: Version::new(0, 4, 7),
            platforms: vec![
                Platform::Macos,
                Platform::Windows,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Car,
                Platform::Harmony,
            ],
            min_web_view: None,
            console: ConsoleConfig::default(),
            entry: Some("code/main.js".into()),
            permissions: Vec::new(),
            dependencies: Vec::new(),
            contributes: BTreeMap::new(),
        };
        let mut resources = BTreeMap::new();
        resources.insert("code/main.js".into(), source.as_bytes().to_vec());
        Self {
            manifest,
            digest: digest.into(),
            grants,
            resources: Arc::new(resources),
        }
    }
}

#[cfg(test)]
impl DesktopCatalog {
    pub(crate) fn test_fixture(plugin: &ExecutablePlugin, expires_at: u64) -> Self {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": 4,
            "revision": 1,
            "expiresAt": expires_at,
            "authors": [{"id": "test", "name": "Test", "description": "Test"}],
            "plugins": [{
                "id": plugin.manifest.id,
                "name": "Test",
                "description": "Test",
                "author": "test",
                "category": "test",
                "keywords": [],
                "releases": [{
                    "format": BMPLUGIN,
                    "hostApiVersion": plugin.manifest.host_api_version,
                    "version": plugin.manifest.version,
                    "minAppVersion": plugin.manifest.min_app_version,
                    "platforms": plugin.manifest.platforms,
                    "permissions": plugin.manifest.permissions,
                    "changelog": ["test"],
                    "sha256": plugin.digest,
                    "size": 1
                }]
            }],
            "revoked": []
        }))
        .expect("valid test desktop catalog")
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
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
#[cfg_attr(all(test, desktop), derive(specta::Type))]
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
#[cfg_attr(all(test, desktop), derive(specta::Type))]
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
                                && permission.accepts_webview(supports_page(
                                    &self.min_web_view,
                                    platform,
                                    web_view,
                                ))
                        })
                },
            )
    }

    pub(super) fn path(&self, id: &str) -> String {
        format!("packages/{id}/{}/{}.bmplugin", self.version, self.sha256)
    }

    pub(super) fn valid(&self) -> bool {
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
            && (1..=limits_generated::ARCHIVE_BYTES).contains(&self.size);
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

    /// Identifier of the trust key that signed this catalog. It is shared by
    /// every plugin in the catalog and rotates with the trust epoch, so it is
    /// recorded with Blob objects for diagnostics but never compared when
    /// mounting retained data.
    pub(super) fn signing_key_id(&self) -> Option<&str> {
        self.key_id.as_deref()
    }

    pub(super) fn revoked(&self, id: &str, version: &Version) -> bool {
        self.revoked
            .iter()
            .any(|entry| entry.id == id && &entry.version == version)
    }

    pub(super) fn supports_service_scope_for(
        &self,
        grant: &Grant,
        own_routes: Option<
            &std::collections::BTreeMap<String, super::service::ApplicationServiceRoute>,
        >,
    ) -> bool {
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
                                    || own_routes.is_some_and(|routes| routes.contains_key(value))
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LocalPackageError {
    Invalid,
    IdMismatch,
}

type Archive = (ExecutableManifest, BTreeMap<String, Vec<u8>>);

fn read_executable_archive(bytes: &[u8]) -> Option<Archive> {
    if bytes.is_empty() || bytes.len() > limits_generated::ARCHIVE_BYTES {
        return None;
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).ok()?;
    if archive.is_empty()
        || archive.len() > limits_generated::FILE_COUNT
        || archive.has_duplicate_names()
        || archive.has_overlapping_entries().ok()?
    {
        return None;
    }
    let mut resources = BTreeMap::new();
    let mut paths = BTreeSet::new();
    let mut remaining = limits_generated::EXPANDED_BYTES;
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
            remaining.min(limits_generated::MANIFEST_BYTES)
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
    Some((manifest, resources))
}

fn validate_executable_package(
    manifest: ExecutableManifest,
    resources: BTreeMap<String, Vec<u8>>,
    id: &str,
    release: &DesktopRelease,
) -> Option<ExecutablePlugin> {
    if !manifest.matches_release(id, release)
        || (manifest.min_web_view.is_some()
            && !manifest
                .contributes
                .get("views")
                .and_then(Value::as_array)
                .is_some_and(|views| !views.is_empty()))
        || !manifest.entry.as_ref().is_none_or(|path| {
            path.starts_with("code/")
                && path.ends_with(".js")
                && resources.get(path).is_some_and(|code| {
                    !code.is_empty()
                        && code.len() <= limits_generated::ENTRY_SOURCE_BYTES
                        && std::str::from_utf8(code).is_ok()
                })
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
                    | "wallpapers"
                    | "icons"
                    | "iconThemes"
                    | "activationEvents"
                    | "providers"
                    | "serviceRoutes"
                    | "deviceLayout"
                    | "layouts"
                    | "widgets"
                    | "effects"
                    | "presets"
            )
        })
        || !manifest
            .contributes
            .get("serviceRoutes")
            .is_none_or(|routes| {
                manifest.host_api_version == 2
                    && super::service::parse_declarative_service_routes(routes).is_ok()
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
        || !valid_slots(&manifest)
    {
        return None;
    }
    declarations::validate(&manifest, &resources)?;
    declarations::validate_themes(&manifest, &resources)?;
    visual::validate(&manifest, &resources)?;
    Some(ExecutablePlugin {
        manifest,
        digest: release.sha256.clone(),
        grants: Vec::new(),
        resources: Arc::new(resources),
    })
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
    let (manifest, resources) = read_executable_archive(bytes)?;
    validate_executable_package(manifest, resources, id, release)
}

/// Both local sources validate the original identity before applying their own
/// activation policy. The resulting release has no market signature or grants.
pub(super) fn verify_local_package(
    bytes: &[u8],
    expected_id: Option<&str>,
) -> Result<(ExecutablePlugin, DesktopRelease), LocalPackageError> {
    let (manifest, resources) = read_executable_archive(bytes).ok_or(LocalPackageError::Invalid)?;
    if let Some(expected) = expected_id
        && manifest.id != expected
    {
        return Err(LocalPackageError::IdMismatch);
    }
    let id = manifest.id.clone();
    if !schema::valid_id(&id) {
        return Err(LocalPackageError::Invalid);
    }
    let permissions =
        serde_json::to_value(&manifest.permissions).map_err(|_| LocalPackageError::Invalid)?;
    let release = DesktopRelease {
        format: manifest.format.clone(),
        host_api_version: manifest.host_api_version,
        version: manifest.version.clone(),
        min_app_version: manifest.min_app_version.clone(),
        platforms: manifest.platforms.clone(),
        min_web_view: manifest.min_web_view.clone(),
        permissions,
        dependencies: manifest.dependencies.clone(),
        changelog: vec!["本机开发包".into()],
        sha256: schema::sha256(bytes),
        size: bytes.len(),
    };
    if !release.executable() || !release.valid() {
        return Err(LocalPackageError::Invalid);
    }
    let package = validate_executable_package(manifest, resources, &id, &release)
        .ok_or(LocalPackageError::Invalid)?;
    Ok((package, release))
}

/// Local metadata is never persisted as a signed publication.
pub(super) fn local_catalog(
    packages: &[(&str, &DesktopRelease)],
    revision: u64,
    expires_at: u64,
    revoked: Vec<Revocation>,
) -> Option<DesktopCatalog> {
    let mut authors = BTreeSet::new();
    let mut entries: BTreeMap<&str, Vec<&DesktopRelease>> = BTreeMap::new();
    for (id, release) in packages {
        let (author, _) = id.split_once('.')?;
        authors.insert(author);
        entries.entry(id).or_default().push(release);
    }
    let catalog = serde_json::json!({
        "schemaVersion": 4,
        "revision": revision,
        "expiresAt": expires_at,
        "authors": authors
            .into_iter()
            .map(|author| serde_json::json!({
                "id": author,
                "name": author,
                "description": "本机开发包",
            }))
            .collect::<Vec<_>>(),
        "plugins": entries
            .into_iter()
            .map(|(id, releases)| {
                let author = id.split_once('.').map_or(id, |(author, _)| author);
                serde_json::json!({
                    "id": id,
                    "name": id,
                    "description": "本机开发包",
                    "author": author,
                    "category": "local",
                    "keywords": [],
                    "releases": releases,
                })
            })
            .collect::<Vec<_>>(),
        "revoked": revoked,
    });
    let catalog: DesktopCatalog = serde_json::from_value(catalog).ok()?;
    catalog.valid().then_some(catalog)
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SlotDeclaration {
    id: String,
    title: String,
    placement: SlotPlacement,
    template: SlotTemplate,
    #[serde(default, rename = "icon")]
    _icon: Option<Value>,
    #[serde(default, deserialize_with = "optional_text")]
    command: Option<String>,
    #[serde(default, rename = "tabLabel", deserialize_with = "optional_text")]
    tab_label: Option<String>,
}

#[derive(Deserialize, PartialEq, Eq)]
enum SlotPlacement {
    #[serde(rename = "explore.cards")]
    Cards,
    #[serde(rename = "explore.rankings")]
    Rankings,
}

#[derive(Deserialize, PartialEq, Eq)]
enum SlotTemplate {
    #[serde(rename = "card")]
    Card,
    #[serde(rename = "rankedList")]
    RankedList,
}

fn optional_text<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(String::deserialize(deserializer)?))
}

fn local_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    (1..=64).contains(&value.len())
        && bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

fn valid_slots(manifest: &ExecutableManifest) -> bool {
    let Some(value) = manifest.contributes.get("slots") else {
        return true;
    };
    let Ok(slots) = serde_json::from_value::<Vec<SlotDeclaration>>(value.clone()) else {
        return false;
    };
    if slots.is_empty() {
        return true;
    }
    // Slot entries point at plugin code, so resource-only packages cannot
    // declare them. The same rule is enforced by the SDK before publishing.
    if manifest.entry.is_none() || slots.len() > 50 {
        return false;
    }
    let commands = manifest
        .contributes
        .get("commands")
        .and_then(Value::as_array);
    let mut ids = BTreeSet::new();
    slots.iter().all(|slot| {
        local_id(&slot.id)
            && !slot.title.trim().is_empty()
            && slot.title.encode_utf16().count() <= 160
            && !slot.title.contains('\0')
            && (slot.placement == SlotPlacement::Cards) == (slot.template == SlotTemplate::Card)
            && slot.command.as_deref().is_none_or(|command| {
                local_id(command)
                    && commands.is_some_and(|commands| {
                        commands
                            .iter()
                            .any(|item| item.get("id").and_then(Value::as_str) == Some(command))
                    })
            })
            && slot.tab_label.as_deref().is_none_or(|label| {
                slot.template == SlotTemplate::RankedList
                    && !label.trim().is_empty()
                    && label.encode_utf16().count() <= 80
                    && !label.contains('\0')
            })
            && ids.insert(slot.id.as_str())
    })
}

fn package_path(path: &str) -> bool {
    if path == "manifest.json" {
        return true;
    }
    let lower_path = path.to_ascii_lowercase();
    if !path.split_once('/').is_some_and(|(root, _)| {
        matches!(
            root,
            "code"
                | "views"
                | "assets"
                | "themes"
                | "icons"
                | "layouts"
                | "widgets"
                | "effects"
                | "presets"
        )
    }) || path.len() > 240
        || lower_path.ends_with(".bmplugin")
        || lower_path.ends_with(".zip")
    {
        return false;
    }
    path.split('/').all(|segment| {
        let lower = segment.to_ascii_lowercase();
        let stem = lower.split('.').next().unwrap_or_default();
        !segment.is_empty()
            && segment.len() <= 120
            && !segment.starts_with('.')
            && !segment.ends_with('.')
            && !matches!(stem, "con" | "prn" | "aux" | "nul")
            && !(stem.len() == 4
                && (stem.starts_with("com") || stem.starts_with("lpt"))
                && matches!(stem.as_bytes()[3], b'1'..=b'9'))
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    })
}

#[cfg(test)]
mod tests {
    use super::{
        DesktopRelease, ExecutableManifest, Platform, platform_permission, schema,
        valid_device_layout, valid_slots, verify_executable,
    };
    use semver::Version;
    use serde_json::{Value, json};

    fn slots_are_valid(entry: Option<&str>, contributes: Value) -> bool {
        let manifest: ExecutableManifest = serde_json::from_value(json!({
            "format": "bmplugin/1",
            "id": "fixture.slots",
            "version": "1.0.0",
            "hostApiVersion": 2,
            "minAppVersion": "0.4.8",
            "platforms": ["windows"],
            "entry": entry,
            "permissions": [],
            "contributes": contributes
        }))
        .unwrap();
        valid_slots(&manifest)
    }

    fn slot_is_valid(fields: Value) -> bool {
        slots_are_valid(Some("code/main.js"), json!({"slots": [fields]}))
    }

    fn ranked_slot() -> Value {
        json!({
            "id": "review",
            "title": "乐评",
            "placement": "explore.rankings",
            "template": "rankedList"
        })
    }

    #[test]
    fn manifest_console_inspect_hooks_default_off_and_stay_strict() {
        let manifest = |console: Option<Value>| {
            let mut input = json!({
                "format": "bmplugin/1",
                "id": "fixture.console",
                "version": "1.0.0",
                "hostApiVersion": 2,
                "minAppVersion": "0.6.4",
                "platforms": ["windows"],
                "entry": null,
                "permissions": []
            });
            if let Some(console) = console {
                input["console"] = console;
            }
            serde_json::from_value::<ExecutableManifest>(input)
        };
        let default = manifest(None).unwrap();
        assert!(!default.console_inspect_hooks());
        assert!(default.console.supports_minimum(&default.min_app_version));
        for value in [
            json!({}),
            json!({"inspectHooks": false}),
            json!({"inspectHooks": true}),
        ] {
            let explicit = manifest(Some(value)).unwrap();
            assert!(!explicit.console.supports_minimum(&Version::new(0, 6, 5)));
            assert!(explicit.console.supports_minimum(&Version::new(0, 6, 6)));
            assert!(
                serde_json::to_value(&explicit)
                    .unwrap()
                    .get("console")
                    .is_some()
            );
        }
        assert!(
            !serde_json::to_string(&default)
                .unwrap()
                .contains("\"console\":")
        );
        assert!(!manifest(Some(json!({}))).unwrap().console_inspect_hooks());
        assert!(
            !manifest(Some(json!({"inspectHooks": false})))
                .unwrap()
                .console_inspect_hooks()
        );
        let enabled = manifest(Some(json!({"inspectHooks": true}))).unwrap();
        assert!(enabled.console_inspect_hooks());
        assert!(
            serde_json::to_string(&enabled)
                .unwrap()
                .contains(r#""console":{"inspectHooks":true}"#)
        );
        for invalid in [
            json!(null),
            json!(true),
            json!([]),
            json!({"inspectHooks": "yes"}),
            json!({"inspectHooks": 1}),
            json!({"unknown": true}),
        ] {
            assert!(
                manifest(Some(invalid.clone())).is_err(),
                "accepted {invalid}"
            );
        }
    }

    #[test]
    fn mcp_serve_is_installable_with_the_wired_service() {
        let mut release: DesktopRelease = serde_json::from_value(json!({
            "format": "bmplugin/1", "hostApiVersion": 2, "version": "1.0.0",
            "minAppVersion": "0.6.2", "platforms": ["macos"],
            "permissions": [{"name": "mcp.serve"}],
            "changelog": ["test"], "sha256": "1".repeat(64), "size": 100
        }))
        .unwrap();
        let version = Version::new(0, 6, 2);
        let platform = Platform::Macos;
        assert!(release.valid());
        assert!(release.compatible(platform, &version, None));
        assert!(super::platform_permissions(platform).contains(&"mcp.serve"));
        let requests = release.permission_requests().unwrap();
        assert!(requests[0].supported(platform));
        release.permissions[0]["required"] = json!(false);
        assert!(release.compatible(platform, &version, None));
    }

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
    fn installation_rejects_empty_and_oversized_entry_sources() {
        use std::io::{Cursor, Write};

        let id = "fixture.entry-source";
        let metadata = json!({
            "format": "bmplugin/1", "hostApiVersion": 2, "version": "1.0.0",
            "minAppVersion": "0.4.8", "platforms": ["windows"], "permissions": []
        });
        let mut manifest = metadata.clone();
        manifest["id"] = json!(id);
        manifest["entry"] = json!("code/main.js");
        let archive = |code: &[u8]| {
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            writer
                .start_file("manifest.json", zip::write::SimpleFileOptions::default())
                .unwrap();
            writer
                .write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            writer
                .start_file("code/main.js", zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(code).unwrap();
            writer.finish().unwrap().into_inner()
        };
        let release = |archive: &[u8]| {
            let mut fields = metadata.clone();
            fields["changelog"] = json!(["Test release"]);
            fields["sha256"] = json!(schema::sha256(archive));
            fields["size"] = json!(archive.len());
            serde_json::from_value::<DesktopRelease>(fields).unwrap()
        };

        let code = b"export function activate() {}\n";
        let valid = archive(code);
        assert!(verify_executable(&valid, id, &release(&valid)).is_some());
        let empty = archive(b"");
        assert!(verify_executable(&empty, id, &release(&empty)).is_none());
        let oversized = archive(&vec![b' '; super::limits_generated::ENTRY_SOURCE_BYTES + 1]);
        assert!(verify_executable(&oversized, id, &release(&oversized)).is_none());
        let limit = archive(&vec![b' '; super::limits_generated::ENTRY_SOURCE_BYTES]);
        assert!(verify_executable(&limit, id, &release(&limit)).is_some());
    }

    #[test]
    fn only_ranked_list_slots_accept_short_tab_labels() {
        assert!(slot_is_valid(ranked_slot()));

        let mut slot = ranked_slot();
        slot["tabLabel"] = json!("乐评");
        assert!(slot_is_valid(slot.clone()));
        slot["tabLabel"] = json!("　");
        assert!(!slot_is_valid(slot.clone()));
        slot["tabLabel"] = json!("🎵".repeat(41));
        assert!(!slot_is_valid(slot.clone()));
        slot["tabLabel"] = json!("a\u{0}b");
        assert!(!slot_is_valid(slot.clone()));
        slot["tabLabel"] = Value::Null;
        assert!(!slot_is_valid(slot));

        let card = json!({
            "id": "featured",
            "title": "精选",
            "placement": "explore.cards",
            "template": "card",
            "tabLabel": "乐评"
        });
        assert!(!slot_is_valid(card));
    }

    #[test]
    fn slot_declarations_follow_the_shared_contract() {
        assert!(slot_is_valid(json!({
            "id": "featured",
            "title": "精选",
            "placement": "explore.cards",
            "template": "card"
        })));
        assert!(slots_are_valid(None, json!({"slots": []})));
        assert!(!slots_are_valid(Some("code/main.js"), json!({"slots": {}})));
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"slots": [null]})
        ));
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"slots": ["featured"]})
        ));

        let mut slot = ranked_slot();
        assert!(slot.as_object_mut().unwrap().remove("id").is_some());
        assert!(!slot_is_valid(slot));
        let mut slot = ranked_slot();
        assert!(slot.as_object_mut().unwrap().remove("title").is_some());
        assert!(!slot_is_valid(slot));
        let mut slot = ranked_slot();
        slot["placement"] = json!("explore.recent");
        assert!(!slot_is_valid(slot));
        let mut slot = ranked_slot();
        slot["template"] = json!("grid");
        assert!(!slot_is_valid(slot));
        let mut slot = ranked_slot();
        slot["extra"] = json!(true);
        assert!(!slot_is_valid(slot));

        for id in ["", "Review", "1review", "review.x"] {
            let mut slot = ranked_slot();
            slot["id"] = json!(id);
            assert!(!slot_is_valid(slot), "{id}");
        }
        let mut slot = ranked_slot();
        slot["id"] = json!("a".repeat(64));
        assert!(slot_is_valid(slot));
        let mut slot = ranked_slot();
        slot["id"] = json!("a".repeat(65));
        assert!(!slot_is_valid(slot));

        for title in ["", " ", "\u{0}"] {
            let mut slot = ranked_slot();
            slot["title"] = json!(title);
            assert!(!slot_is_valid(slot), "{title:?}");
        }
        let mut slot = ranked_slot();
        slot["title"] = json!("a".repeat(160));
        assert!(slot_is_valid(slot));
        let mut slot = ranked_slot();
        slot["title"] = json!("a".repeat(161));
        assert!(!slot_is_valid(slot));
        let mut slot = ranked_slot();
        slot["title"] = json!("乐".repeat(160));
        assert!(slot_is_valid(slot));

        assert!(!slot_is_valid(json!({
            "id": "review",
            "title": "乐评",
            "placement": "explore.cards",
            "template": "rankedList"
        })));
        assert!(!slot_is_valid(json!({
            "id": "featured",
            "title": "精选",
            "placement": "explore.rankings",
            "template": "card"
        })));
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"slots": [ranked_slot(), ranked_slot()]})
        ));
    }

    #[test]
    fn slot_commands_resolve_against_local_commands() {
        let mut slot = ranked_slot();
        slot["command"] = json!("open-review");
        assert!(slots_are_valid(
            Some("code/main.js"),
            json!({"commands": [{"id": "open-review"}], "slots": [slot.clone()]})
        ));
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"slots": [slot.clone()]})
        ));
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"commands": [{"id": "other"}], "slots": [slot.clone()]})
        ));
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"commands": {"id": "open-review"}, "slots": [slot.clone()]})
        ));
        slot["command"] = json!("Open");
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"commands": [{"id": "Open"}], "slots": [slot.clone()]})
        ));
        slot["command"] = Value::Null;
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"slots": [slot]})
        ));
    }

    #[test]
    fn slot_lists_are_limited_and_require_plugin_code() {
        let slots = (0..50)
            .map(|index| {
                json!({
                    "id": format!("slot-{index}"),
                    "title": "条目",
                    "placement": "explore.cards",
                    "template": "card"
                })
            })
            .collect::<Vec<_>>();
        assert!(slots_are_valid(
            Some("code/main.js"),
            json!({"slots": slots.clone()})
        ));
        let mut too_many = slots;
        too_many.push(json!({
            "id": "slot-50",
            "title": "条目",
            "placement": "explore.cards",
            "template": "card"
        }));
        assert!(!slots_are_valid(
            Some("code/main.js"),
            json!({"slots": too_many})
        ));
        assert!(!slots_are_valid(
            None,
            json!({"slots": [{
                "id": "card",
                "title": "条目",
                "placement": "explore.cards",
                "template": "card"
            }]})
        ));
    }
}
