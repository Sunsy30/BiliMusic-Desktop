use super::super::{
    contracts_generated::{COMPONENTS, CONTENT_CONTRACTS, ICON_LIMIT, MINIMUM_APP},
    icon_themes, limits_generated,
};
use super::{ExecutableManifest, local_id, package_path};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

type Resources = BTreeMap<String, Vec<u8>>;

fn items<'a>(manifest: &'a ExecutableManifest, key: &str) -> Option<&'a [Value]> {
    match manifest.contributes.get(key) {
        None => Some(&[]),
        Some(value) => value.as_array().map(Vec::as_slice),
    }
}

fn only(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| keys.contains(&key.as_str())))
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}

fn id<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    text(value, key).filter(|value| local_id(value))
}

fn resource<'a>(
    resources: &'a Resources,
    path: &str,
    root: &str,
    suffix: &str,
) -> Option<&'a [u8]> {
    if !package_path(path)
        || !path.starts_with(root)
        || !path.ends_with(suffix)
        || path.len() <= root.len() + suffix.len()
    {
        return None;
    }
    resources.get(path).map(Vec::as_slice)
}

// Both installation and signed style previews must enforce the same minimum.
// Theme customization is host-owned and does not grant the plugin file access.
pub(super) fn validate_themes(manifest: &ExecutableManifest, resources: &Resources) -> Option<()> {
    if manifest.contributes.contains_key("wallpapers") {
        return check_wallpaper(manifest, resources);
    }
    let mut checked = BTreeSet::new();
    for entry in items(manifest, "themes")? {
        let path = text(entry, "entry")?;
        if !checked.insert(path) {
            continue;
        }
        let bytes = resource(resources, path, "", ".json")?;
        if bytes.len() > 16 * 1024 {
            return None;
        }
        let document: Value = serde_json::from_slice(bytes).ok()?;
        if let Some(customization) = document.as_object()?.get("customization") {
            check_customization(customization, &manifest.min_app_version)?;
        }
    }
    Some(())
}

fn check_wallpaper(manifest: &ExecutableManifest, resources: &Resources) -> Option<()> {
    let [entry] = items(manifest, "wallpapers")? else {
        return None;
    };
    if manifest.host_api_version != 2
        || manifest.entry.is_some()
        || !manifest.permissions.is_empty()
        || manifest.contributes.len() != 1
        || !only(entry, &["id", "title", "entry"])
    {
        return None;
    }
    // Legacy manifests could omit entry. New declarative packages must
    // explicitly opt out of executable code with entry: null.
    let raw: Value = serde_json::from_slice(resources.get("manifest.json")?).ok()?;
    if !raw.get("entry")?.is_null() {
        return None;
    }
    id(entry, "id")?;
    let title = text(entry, "title")?;
    let path = text(entry, "entry")?;
    if title.is_empty()
        || title.contains('\0')
        || title.encode_utf16().count() > 160
        || !["assets/", "views/", "themes/"]
            .iter()
            .any(|root| path.starts_with(root))
    {
        return None;
    }
    let bytes = resource(resources, path, "", ".json")?;
    if bytes.len() > 16 * 1024 {
        return None;
    }
    let document: Value = serde_json::from_slice(bytes).ok()?;
    let backgrounds = document.get("backgrounds")?;
    let customization = document.get("customization")?;
    if !only(&document, &["backgrounds", "customization", "material"])
        || !only(backgrounds, &["app"])
        || text(customization, "background")? != "user"
    {
        return None;
    }
    check_customization(customization, &manifest.min_app_version)?;
    if let Some(material) = document.get("material") {
        check_wallpaper_material(material)?;
    }
    let path = text(backgrounds, "app")?;
    if !path.starts_with("assets/") && !path.starts_with("themes/") {
        return None;
    }
    let image = resource(resources, path, "", ".png")?;
    super::ExecutablePlugin::valid_theme_png("backgrounds", image).then_some(())
}

fn check_wallpaper_material(material: &Value) -> Option<()> {
    if !only(material, &["background", "light", "dark"]) || material.as_object()?.is_empty() {
        return None;
    }
    if let Some(background) = material.get("background") {
        check_wallpaper_background(background)?;
    }
    for mode in ["light", "dark"] {
        if let Some(layer) = material.get(mode) {
            if !only(layer, &["background"]) {
                return None;
            }
            check_wallpaper_background(layer.get("background")?)?;
        }
    }
    Some(())
}

fn check_wallpaper_background(background: &Value) -> Option<()> {
    let fields = background.as_object()?;
    let within = |v: &Value, max| v.as_f64().is_some_and(|n| (0.0..=max).contains(&n));
    let shade = |v: &Value| within(v, 1.0);
    (!fields.is_empty()
        && fields.iter().all(|(key, value)| match key.as_str() {
            "source" => value == "app",
            "blur" => within(value, 64.0),
            "saturation" => within(value, 2.0),
            "shade" => {
                shade(value)
                    || value
                        .as_array()
                        .is_some_and(|stops| stops.len() == 3 && stops.iter().all(shade))
            }
            _ => false,
        }))
    .then_some(())
}

fn check_customization(value: &Value, minimum: &semver::Version) -> Option<()> {
    const CONTROLS: &[&str] = &[
        "opacity",
        "blur",
        "brightness",
        "saturation",
        "panelOpacity",
        "chromeOpacity",
        "accentFromImage",
    ];
    if minimum < &semver::Version::new(0, 6, 6)
        || !only(value, &["background", "controls"])
        || value.as_object()?.is_empty()
        || value
            .get("background")
            .is_some_and(|source| source != "user")
    {
        return None;
    }
    if let Some(controls) = value.get("controls") {
        let controls = controls.as_array()?;
        if controls.is_empty() || controls.len() > CONTROLS.len() {
            return None;
        }
        let mut seen = BTreeSet::new();
        for control in controls {
            let name = control.as_str()?;
            if !CONTROLS.contains(&name)
                || !seen.insert(name)
                || (name == "accentFromImage" && value.get("background").is_none())
            {
                return None;
            }
        }
    }
    Some(())
}

fn check_icons<'a>(icons: &'a [Value], resources: &Resources) -> Option<BTreeSet<&'a str>> {
    if icons.len() > ICON_LIMIT {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut parsed = BTreeMap::new();
    for icon in icons {
        if !only(icon, &["id", "entry", "name"]) || !ids.insert(id(icon, "id")?) {
            return None;
        }
        let path = text(icon, "entry")?;
        let document = parsed
            .entry(path)
            .or_insert_with(|| icon_themes::parse(resource(resources, path, "icons/", ".json")?))
            .as_ref()?;
        document.get("icons")?.get(id(icon, "name")?)?;
    }
    Some(ids)
}

pub(super) fn icon_documents(
    manifest: &ExecutableManifest,
    resources: &Resources,
) -> Option<Value> {
    let mut files = BTreeMap::<&str, BTreeSet<&str>>::new();
    for icon in items(manifest, "icons")? {
        files
            .entry(text(icon, "entry")?)
            .or_default()
            .insert(id(icon, "name")?);
    }
    if files.is_empty() {
        return None;
    }
    let mut result = serde_json::Map::new();
    for (path, names) in files {
        let mut document = icon_themes::parse(resource(resources, path, "icons/", ".json")?)?;
        document
            .get_mut("icons")?
            .as_object_mut()?
            .retain(|key, _| names.contains(key.as_str()));
        result.insert(path.to_owned(), document);
    }
    Some(Value::Object(result))
}

fn valid_ref(value: &Value, icons: &BTreeSet<&str>) -> bool {
    only(value, &["kind", "id"])
        && id(value, "id").is_some_and(|name| match text(value, "kind") {
            Some("host") => true,
            Some("plugin") => icons.contains(name),
            _ => false,
        })
}

fn valid_components(components: &Value) -> bool {
    let Some(values) = components.as_array() else {
        return false;
    };
    let mut seen = BTreeSet::new();
    !values.is_empty()
        && values.len() <= COMPONENTS.len()
        && values.iter().all(|value| {
            value
                .as_str()
                .is_some_and(|name| COMPONENTS.contains(&name) && seen.insert(name))
        })
}

fn standard(view: &Value) -> bool {
    text(view, "renderer") == Some("standard")
}

fn valid_fallback(views: &[Value], value: &Value) -> bool {
    value.as_str().is_some_and(|name| {
        views
            .iter()
            .any(|v| !standard(v) && text(v, "id") == Some(name))
    })
}

fn check_views(
    manifest: &ExecutableManifest,
    views: &[Value],
    resources: &Resources,
) -> Option<()> {
    if views.len() > 50 || (!views.is_empty() && manifest.entry.is_none()) {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut registrations = BTreeSet::new();
    for view in views {
        let title = text(view, "title")?;
        if !ids.insert(id(view, "id")?)
            || title.is_empty()
            || title.contains('\0')
            || title.encode_utf16().count() > 160
            || !matches!(
                text(view, "presentation"),
                Some("page" | "panel" | "dialog")
            )
            || view
                .get("skeleton")
                .is_some_and(|v| !matches!(v.as_str(), Some("list" | "grid" | "detail")))
        {
            return None;
        }
        if standard(view) {
            let path = text(view, "uiEntry")?;
            let bytes = resource(resources, path, "code/", ".js")?;
            if !only(
                view,
                &[
                    "id",
                    "title",
                    "presentation",
                    "renderer",
                    "skeleton",
                    "icon",
                    "registration",
                    "uiEntry",
                    "fallback",
                    "components",
                ],
            ) || !registrations.insert(id(view, "registration")?)
                || Some(path) == manifest.entry.as_deref()
                || bytes.is_empty()
                || bytes.len() > limits_generated::ENTRY_SOURCE_BYTES
                || view.get("components").is_some_and(|c| !valid_components(c))
                || view
                    .get("fallback")
                    .is_some_and(|value| !valid_fallback(views, value))
            {
                return None;
            }
            std::str::from_utf8(bytes).ok()?;
        } else {
            if !only(
                view,
                &[
                    "id",
                    "title",
                    "presentation",
                    "renderer",
                    "skeleton",
                    "icon",
                    "entry",
                ],
            ) || view.get("renderer").is_some_and(|r| r != "webview")
            {
                return None;
            }
            std::str::from_utf8(resource(
                resources,
                text(view, "entry")?,
                "views/",
                ".html",
            )?)
            .ok()?;
        }
    }
    let has_html = views.iter().any(|view| !standard(view));
    if manifest.min_web_view.is_some() && !has_html {
        return None;
    }
    let open = manifest.permissions.iter().find(|p| p.name == "views.open");
    if open
        .and_then(|p| p.scope.as_ref())
        .is_some_and(|scope| !only(scope, &["renderers"]))
    {
        return None;
    }
    let renderers = open
        .and_then(|p| p.scope.as_ref())
        .and_then(|scope| scope.get("renderers"));
    if views.iter().any(standard) || renderers.is_some() {
        let names = renderers?.as_array()?;
        let mut expected = BTreeSet::new();
        let direct = names.iter().any(|item| item == "standard")
            && items(manifest, "providers")?
                .iter()
                .any(|provider| text(provider, "contract") == Some("bilimusic.content.browse"));
        if views.iter().any(standard) || direct {
            expected.insert("standard");
        }
        if has_html {
            expected.insert("webview");
        }
        if names.is_empty()
            || names.len() != expected.len()
            || !names
                .iter()
                .all(|value| value.as_str().is_some_and(|name| expected.remove(name)))
        {
            return None;
        }
    }
    Some(())
}

pub(super) fn validate(manifest: &ExecutableManifest, resources: &Resources) -> Option<()> {
    let icons = items(manifest, "icons")?;
    if icons.is_empty() && manifest.contributes.contains_key("icons") {
        return None;
    }
    let ids = check_icons(icons, resources)?;
    let views = items(manifest, "views")?;
    check_views(manifest, views, resources)?;
    let scoped = manifest.permissions.iter().any(|p| {
        p.name == "views.open"
            && p.scope
                .as_ref()
                .is_some_and(|scope| scope.get("renderers").is_some())
    });
    let mut extended = scoped
        || !icons.is_empty()
        || views
            .iter()
            .any(|view| view.get("renderer").is_some() || view.get("skeleton").is_some());
    for contribution in views.iter().chain(items(manifest, "slots")?) {
        if let Some(icon) = contribution.get("icon") {
            extended = true;
            if !valid_ref(icon, &ids) {
                return None;
            }
        }
    }
    for command in items(manifest, "commands")? {
        match command.get("icon") {
            None => {}
            Some(Value::String(path))
                if package_path(path)
                    && resources.contains_key(path)
                    && ["assets/", "views/", "themes/"]
                        .iter()
                        .any(|prefix| path.starts_with(prefix)) => {}
            Some(icon) if valid_ref(icon, &ids) => extended = true,
            _ => return None,
        }
    }
    for provider in items(manifest, "providers")? {
        let name = text(provider, "contract")?;
        if let Some((_, version)) = CONTENT_CONTRACTS.iter().find(|(key, _)| name == *key) {
            let provided = manifest.permissions.iter().any(|p| {
                p.name == "extensions.provide"
                    && p.scope
                        .as_ref()
                        .and_then(|s| s["contracts"].as_array())
                        .is_some_and(|names| names.iter().any(|item| item == name))
            });
            if !provided || provider.get("version")?.as_u64()? != *version {
                return None;
            }
            extended = true;
        }
    }
    let v = &manifest.min_app_version;
    if extended && (manifest.host_api_version != 2 || (v.major, v.minor, v.patch) < MINIMUM_APP) {
        return None;
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::super::{DesktopRelease, Platform, schema, verify_executable};
    use super::check_customization;
    use semver::Version;
    use serde_json::{Value, json};
    use std::io::{Cursor, Write};

    #[test]
    fn generated_manifests_match_sdk_and_archive() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/ui-plugin/protocols.json"
        ))
        .unwrap();
        for case in fixtures["manifestCases"].as_array().unwrap() {
            let mut manifest = case["manifest"].clone();
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.start_file("manifest.json", options).unwrap();
            writer
                .write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            for (path, source) in fixtures["resources"].as_object().unwrap() {
                writer.start_file(path, options).unwrap();
                writer
                    .write_all(source.as_str().unwrap().as_bytes())
                    .unwrap();
            }
            let bytes = writer.finish().unwrap().into_inner();
            for key in ["contributes", "entry", "id"] {
                manifest.as_object_mut().unwrap().remove(key);
            }
            manifest["sha256"] = json!(schema::sha256(&bytes));
            manifest["size"] = json!(bytes.len());
            manifest["changelog"] = json!([]);
            let release: DesktopRelease = serde_json::from_value(manifest).unwrap();
            let plugin = verify_executable(&bytes, "fixture.music", &release);
            let accepted = plugin.is_some();
            if case["id"] == "icon-and-slot" {
                let documents = plugin.unwrap().contribution_icons().unwrap();
                assert!(documents["icons/list.json"]["icons"]["bars"].is_array());
                assert_eq!(documents.as_object().unwrap().len(), 1);
            }
            assert_eq!(accepted, case["error"].is_null(), "{}", case["id"]);
            if case["id"] == "mixed" {
                assert!(release.compatible(Platform::Ios, &semver::Version::new(0, 6, 0), None));
            }
        }
    }

    #[test]
    fn theme_controls_require_066_and_cannot_supply_image_paths() {
        let stable = Version::new(0, 6, 6);
        let previous = Version::new(0, 6, 5);
        for valid in [
            json!({"background": "user"}),
            json!({"controls": ["panelOpacity"]}),
            json!({"background": "user", "controls": ["opacity", "blur", "brightness", "saturation", "panelOpacity", "chromeOpacity", "accentFromImage"]}),
        ] {
            assert!(check_customization(&valid, &stable).is_some());
            assert!(check_customization(&valid, &previous).is_none());
        }
        for invalid in [
            json!(null),
            json!({}),
            json!({"background": null}),
            json!({"background": "assets/image.png"}),
            json!({"background": "user", "url": "file:///tmp/bg"}),
            json!({"controls": []}),
            json!({"controls": ["accentFromImage"]}),
            json!({"controls": ["blur", "blur"]}),
            json!({"controls": ["css"]}),
            json!({"controls": [42]}),
        ] {
            assert!(check_customization(&invalid, &stable).is_none());
        }
    }

    #[test]
    fn wallpaper_declaration_is_a_single_non_executable_background() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let declaration = json!({"id":"wall","title":"Wall","entry":"assets/wall.json"});
        let manifest = json!({
            "format":"bmplugin/1", "id":"demo.background", "version":"1.0.0",
            "hostApiVersion":2, "minAppVersion":"0.6.6", "platforms":["car","harmony"],
            "permissions":[], "entry":null, "contributes":{"wallpapers":[declaration]}
        });
        let document =
            json!({"backgrounds":{"app":"assets/wall.png"},"customization":{"background":"user"}});
        let image = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap();
        let check = |raw: &Value, doc: &Value, bytes: &[u8]| {
            let resources = super::Resources::from([
                ("manifest.json".into(), serde_json::to_vec(raw).unwrap()),
                ("assets/wall.json".into(), serde_json::to_vec(doc).unwrap()),
                ("assets/wall.png".into(), bytes.to_vec()),
            ]);
            let manifest = serde_json::from_value(raw.clone()).unwrap();
            super::validate_themes(&manifest, &resources).is_some()
        };
        assert!(check(&manifest, &document, &image));
        assert!(!check(&manifest, &document, b"not a bitmap"));
        for (key, value) in [
            ("hostApiVersion", json!(1)),
            ("minAppVersion", json!("0.6.5")),
            ("entry", json!("code/index.js")),
            ("permissions", json!([{"name":"storage.read"}])),
            ("contributes", json!({"wallpapers":[]})),
            (
                "contributes",
                json!({"wallpapers":[declaration, declaration]}),
            ),
            (
                "contributes",
                json!({"wallpapers":[declaration], "themes":[declaration]}),
            ),
        ] {
            let mut bad = manifest.clone();
            bad[key] = value;
            assert!(!check(&bad, &document, &image), "{bad}");
        }
        for (key, value) in [
            (
                "backgrounds",
                json!({"app":"assets/wall.png","player":"assets/wall.png"}),
            ),
            ("backgrounds", json!({"app":"file:///tmp/photo.png"})),
            ("customization", json!({"controls":["opacity"]})),
            ("dark", json!({"accent":"#aabbcc"})),
            ("bindings", json!({})),
            ("material", json!({"dark":{"panel":{"opacity":0.5}}})),
            ("material", json!({"background":{"source":"nowPlaying"}})),
            ("material", json!({"background":{"blur":65}})),
            ("material", json!({"background":{"saturation":-1}})),
            ("material", json!({"background":{"shade":[0.2,0.6,2]}})),
        ] {
            let mut bad = document.clone();
            bad[key] = value;
            assert!(!check(&manifest, &bad, &image), "{bad}");
        }
    }
}
