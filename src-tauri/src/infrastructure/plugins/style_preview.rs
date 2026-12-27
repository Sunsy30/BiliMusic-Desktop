//! Optional, read-only projections. No package download or activation on this path.
use super::{
    DesktopRelease, ExecutableManifest, ExecutablePlugin, PluginError, PluginRegistry, Version,
    schema,
};
use flate2::read::GzDecoder;
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    io::Read,
    sync::Arc,
};

const ENVELOPE_LIMIT: usize = 512 * 1024;
const PLAIN_LIMIT: usize = 2 * 1024 * 1024;
const ASSET_LIMIT: usize = 768 * 1024;
const CACHE_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub(in crate::infrastructure::plugins) struct PreviewCache(VecDeque<(String, Arc<[u8]>)>);

impl PreviewCache {
    fn insert(&mut self, path: &str, bytes: Vec<u8>) {
        self.0.retain(|(key, _)| key != path);
        self.0.push_back((path.to_owned(), bytes.into()));
        let mut total = self.0.iter().map(|(_, data)| data.len()).sum::<usize>();
        while self.0.len() > 64 || total > CACHE_LIMIT {
            if let Some((_, data)) = self.0.pop_front() {
                total -= data.len();
            }
        }
    }
}

#[derive(Deserialize)]
struct Projection {
    format: String,
    sha256: String,
    manifest: ExecutableManifest,
    documents: BTreeMap<String, Value>,
    assets: BTreeMap<String, String>,
}

fn verify_preview(
    bytes: &[u8],
    key: &[u8; 32],
    id: &str,
    release: &DesktopRelease,
) -> Option<(ExecutablePlugin, BTreeMap<String, String>)> {
    let signed = schema::verify_envelope(bytes, key)?;
    let mut plain = Vec::new();
    GzDecoder::new(signed.as_slice())
        .take(PLAIN_LIMIT as u64 + 1)
        .read_to_end(&mut plain)
        .ok()?;
    if plain.len() > PLAIN_LIMIT {
        return None;
    }
    let data: Projection = serde_json::from_slice(&plain).ok()?;
    if data.format != "bm-style-preview/1" || data.sha256 != release.sha256 {
        return None;
    }
    let preview = ExecutablePlugin::from_preview(id, release, data.manifest, data.documents)?;
    Some((preview, data.assets))
}

impl PluginRegistry {
    async fn preview_resource<T>(
        &self,
        path: &str,
        limit: usize,
        verify: impl Fn(&[u8]) -> Option<T>,
    ) -> Option<T> {
        let cached = self.preview_cache.lock().ok().and_then(|cache| {
            cache
                .0
                .iter()
                .find(|(k, _)| k == path)
                .map(|(_, bytes)| Arc::clone(bytes))
        });
        if let Some(value) = cached.as_deref().and_then(&verify) {
            return Some(value);
        }
        for origin in &self.origins {
            if let Some(bytes) = self.fetch(origin, path, limit).await
                && let Some(value) = verify(&bytes)
            {
                if let Ok(mut cache) = self.preview_cache.lock() {
                    cache.insert(path, bytes);
                }
                return Some(value);
            }
        }
        None
    }

    async fn preview_assets(
        &self,
        package: &mut ExecutablePlugin,
        hashes: &BTreeMap<String, String>,
        theme: &str,
    ) -> Option<()> {
        let document = package.visual_document("themes", theme)?;
        let paths: BTreeSet<_> = ["fonts", "backgrounds", "icons"]
            .iter()
            .filter_map(|kind| document[*kind].as_object())
            .flat_map(|slots| slots.values().filter_map(Value::as_str))
            .filter(|path| path.starts_with("assets/") || path.starts_with("themes/"))
            .filter(|path| path.ends_with(".woff2") || path.ends_with(".png"))
            .map(str::to_owned)
            .collect();
        if paths.len() > 11 {
            return None;
        }
        let mut remaining = PLAIN_LIMIT;
        let mut requests = stream::iter(paths)
            .map(|path| async move {
                let hash = hashes
                    .get(&path)
                    .filter(|hash| schema::lower_hex(hash, 64))?;
                let url = format!("previews/v1/assets/{hash}.bin");
                let bytes = self
                    .preview_resource(&url, ASSET_LIMIT, |bytes| {
                        (schema::sha256(bytes) == *hash).then(|| bytes.to_vec())
                    })
                    .await?;
                Some((path, bytes))
            })
            .buffer_unordered(3);
        while let Some(asset) = requests.next().await {
            let (path, bytes) = asset?;
            remaining = remaining.checked_sub(bytes.len())?;
            package.add_preview_asset(path, bytes);
        }
        Some(())
    }

    pub(crate) async fn style_preview_package(
        &self,
        id: &str,
        version: &Version,
        theme: Option<&str>,
    ) -> Result<ExecutablePlugin, PluginError> {
        let (release, key) = {
            let _guard = self.operations.lock().await;
            let (catalog, key) = if self.uses_desktop_v4() {
                let (catalog, key) = self
                    .cached_signed_catalog()
                    .ok_or(PluginError::Unavailable)?;
                (catalog, Some(key))
            } else {
                (
                    self.cached_desktop_catalog()
                        .ok_or(PluginError::Unavailable)?,
                    None,
                )
            };
            let release = self.trusted_release(&catalog, id, version)?;
            if let Some(row) = self.read_desktop_state()?.plugins.get(id)
                && &row.active.version == version
            {
                return self.load_published_package(id, &row.active, release);
            }
            (release.clone(), key.ok_or(PluginError::Unavailable)?)
        };
        let path = format!(
            "previews/v1/{}/{}.json",
            schema::sha256(&key),
            release.sha256
        );
        let (mut package, hashes) = self
            .preview_resource(&path, ENVELOPE_LIMIT, |bytes| {
                verify_preview(bytes, &key, id, &release)
            })
            .await
            .ok_or(PluginError::Unavailable)?;
        if let Some(theme) = theme {
            self.preview_assets(&mut package, &hashes, theme)
                .await
                .ok_or(PluginError::Unavailable)?;
        }
        // Catalog refreshes, revocations and key rotations can race the fetch.
        let _guard = self.operations.lock().await;
        let (catalog, current_key) = self
            .cached_signed_catalog()
            .ok_or(PluginError::Unavailable)?;
        if current_key != key || self.trusted_release(&catalog, id, version)? != &release {
            return Err(PluginError::StaleContext);
        }
        Ok(package)
    }
}
