use crate::infrastructure::plugins::ExecutablePlugin;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

const MAX_DOCUMENT: usize = 16 * 1024;
const MAX_THEME_ASSETS: usize = 2 * 1024 * 1024;
const FONT: &[&str] = &["ui", "lyrics", "mono"];
const ICON: &[&str] = &["play", "pause", "previous", "next", "queue"];
const BACKGROUND: &[&str] = &["app", "player", "lyrics"];

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct ThemeView {
    id: String,
    document: Value,
    assets: BTreeMap<String, String>,
}

fn number(bytes: &[u8], offset: usize) -> u32 {
    bytes
        .get(offset..offset + 4)
        .and_then(|slice| slice.try_into().ok())
        .map(u32::from_be_bytes)
        .unwrap_or_default()
}

fn font(bytes: &[u8]) -> bool {
    bytes.len() >= 48
        && bytes.len() <= 512 * 1024
        && bytes.starts_with(b"wOF2")
        && number(bytes, 8) as usize == bytes.len()
        && (1..=3 * 1024 * 1024).contains(&number(bytes, 16))
}

fn png(bytes: &[u8], size: usize, dimension: u32) -> bool {
    (45..=size).contains(&bytes.len())
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
        && [number(bytes, 16), number(bytes, 20)]
            .iter()
            .all(|value| (1..=dimension).contains(value))
}

fn theme_document<'a>(
    plugin: &ExecutablePlugin,
    declaration: &'a Value,
) -> Option<(&'a str, Value)> {
    let id = declaration.get("id")?.as_str()?;
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
    {
        return None;
    }
    let bytes = plugin.asset(declaration.get("entry")?.as_str()?)?;
    if bytes.len() > MAX_DOCUMENT {
        return None;
    }
    let document: Value = serde_json::from_slice(bytes).ok()?;
    document.as_object()?;
    Some((id, document))
}

fn load_theme(plugin: &ExecutablePlugin, declaration: &Value) -> Option<ThemeView> {
    let (id, document) = theme_document(plugin, declaration)?;
    let mut assets = BTreeMap::new();
    let mut used = 0;
    for (kind, slots) in [
        ("fonts", FONT),
        ("icons", ICON),
        ("backgrounds", BACKGROUND),
    ] {
        for slot in slots {
            let Some(path) = document
                .get(kind)
                .and_then(|value| value.get(*slot))
                .and_then(Value::as_str)
            else {
                continue;
            };
            if !(path.starts_with("assets/") || path.starts_with("themes/"))
                || assets.contains_key(path)
            {
                continue;
            }
            let Some(resource) = plugin.asset(path) else {
                continue;
            };
            let compatible = match kind {
                "fonts" => path.ends_with(".woff2") && font(resource),
                "icons" => path.ends_with(".png") && png(resource, 64 * 1024, 128),
                _ => path.ends_with(".png") && png(resource, 768 * 1024, 2048),
            };
            if compatible {
                used += resource.len();
                if used > MAX_THEME_ASSETS {
                    return None;
                }
                assets.insert(path.to_owned(), STANDARD.encode(resource));
            }
        }
    }
    Some(ThemeView {
        id: id.to_owned(),
        document,
        assets,
    })
}

/// Export only the closed declarative formats. Never provide a path-based
/// asset reader, executable entries, plugin state or actual grants to previews.
pub(super) fn preview(mut plugin: ExecutablePlugin) -> Value {
    plugin.retain_style_contributions();
    let mut documents = BTreeMap::new();
    // Several declarations may alias the same large resource. Bound the
    // expanded response independently of the archive size.
    let mut remaining = 6 * 1024 * 1024usize;
    for (kind, declarations) in &plugin.manifest.contributes {
        for item in declarations.as_array().into_iter().flatten() {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            let doc = match kind.as_str() {
                "themes" => theme_document(&plugin, item).map(|(id, document)| {
                        let has_assets = ["fonts", "icons", "backgrounds"].iter()
                            .any(|kind| document[*kind].as_object().is_some_and(|map| !map.is_empty()));
                        serde_json::json!({"id": id, "document": document, "hasAssets": has_assets, "assets": {}})
                    }),
                "iconThemes" => plugin.icon_theme(id),
                _ => plugin.visual_document(kind, id),
            };
            if let Some(doc) = doc {
                let size = doc.to_string().len();
                if size > remaining {
                    break;
                }
                remaining -= size;
                documents.insert(format!("{}/{kind}/{id}", plugin.manifest.id), doc);
            }
        }
    }
    serde_json::json!({"manifest": plugin.manifest, "documents": documents})
}

pub(super) fn theme(plugin: &ExecutablePlugin, id: &str) -> Option<ThemeView> {
    plugin
        .manifest
        .contributes
        .get("themes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(25)
        .find(|declaration| declaration.get("id").and_then(Value::as_str) == Some(id))
        .and_then(|declaration| load_theme(plugin, declaration))
}

pub(super) fn icon_theme(plugin: &ExecutablePlugin, id: &str) -> Option<Value> {
    plugin.icon_theme(id)
}
