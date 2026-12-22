use super::super::contracts_generated::{
    LAYOUT_DERIVATION_MINIMUM_APP, OPTIONS_MINIMUM_APP, VISUAL_MINIMUM_APP,
};
use super::super::schema::Platform;
use super::super::visual_generated::VISUAL_JSON;
use super::{ExecutableManifest, local_id, package_path};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::OnceLock,
};

type Resources = BTreeMap<String, Vec<u8>>;

fn visual() -> &'static Value {
    static CATALOG: OnceLock<Value> = OnceLock::new();
    CATALOG.get_or_init(|| serde_json::from_str(VISUAL_JSON).expect("generated visual catalog"))
}

fn limit(name: &str) -> usize {
    visual()["limits"][name].as_u64().unwrap_or(0) as usize
}

fn catalog_array(name: &str) -> &'static [Value] {
    visual()[name].as_array().expect("visual catalog array")
}

fn catalog_object(name: &str) -> &'static Map<String, Value> {
    visual()[name].as_object().expect("visual catalog object")
}

fn contains_str(list: &[Value], value: &str) -> bool {
    list.iter().any(|item| item.as_str() == Some(value))
}

fn contains(value: &Value, name: &str) -> bool {
    value.as_object().is_some_and(|map| map.contains_key(name))
}

fn choice(value: &Value, list: &[Value]) -> bool {
    value.as_str().is_some_and(|text| contains_str(list, text))
}

fn object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn closed<'a>(
    value: &'a Value,
    required: &[&str],
    optional: &[&str],
) -> Option<&'a Map<String, Value>> {
    let map = object(value)?;
    for key in required {
        if !map.contains_key(*key) {
            return None;
        }
    }
    for key in map.keys() {
        if key == "__proto__" || key == "constructor" || key == "prototype" {
            return None;
        }
        if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            return None;
        }
    }
    Some(map)
}

fn text(value: &Value, max: usize, min: usize) -> Option<&str> {
    let text = value.as_str()?;
    let length = text.encode_utf16().count();
    (length >= min && length <= max && !text.contains('\0')).then_some(text)
}

fn number(value: &Value, min: f64, max: f64) -> Option<f64> {
    let number = value.as_f64()?;
    (number.is_finite() && number >= min && number <= max).then_some(number)
}

fn integer(value: &Value, min: i64, max: i64) -> Option<i64> {
    let number = value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|item| i64::try_from(item).ok()))?;
    (number >= min && number <= max).then_some(number)
}

fn boolean(value: &Value) -> Option<bool> {
    value.as_bool()
}

fn color(value: &Value) -> Option<()> {
    let text = value.as_str()?;
    if !text.starts_with('#') {
        return None;
    }
    let digits = &text[1..];
    if !matches!(digits.len(), 3 | 4 | 6 | 8)
        || !digits.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    Some(())
}

fn region_id_str(text: &str) -> Option<&str> {
    if text.len() > 128 {
        return None;
    }
    let parts: Vec<&str> = text.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    for part in &parts {
        let mut bytes = part.bytes();
        if !(1..=64).contains(&part.len())
            || !bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        {
            return None;
        }
        if !bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        }) {
            return None;
        }
    }
    Some(text)
}

fn region_id(value: &Value) -> Option<&str> {
    region_id_str(value.as_str()?)
}

fn platform_name(platform: Platform) -> &'static str {
    match platform {
        Platform::Macos => "macos",
        Platform::Windows => "windows",
        Platform::Linux => "linux",
        Platform::Ios => "ios",
        Platform::Android => "android",
        Platform::Car => "car",
        Platform::Harmony => "harmony",
    }
}

fn effective_platforms(
    manifest: &ExecutableManifest,
    document: &Value,
) -> Option<Vec<&'static str>> {
    if let Some(value) = document.get("platforms") {
        let list = value.as_array()?;
        if list.is_empty() || list.len() > catalog_array("platforms").len() {
            return None;
        }
        let mut seen = BTreeSet::new();
        let mut result = Vec::new();
        for entry in list {
            let name = entry.as_str()?;
            if !contains_str(catalog_array("platforms"), name) || !seen.insert(name) {
                return None;
            }
            let platform = manifest
                .platforms
                .iter()
                .copied()
                .find(|platform| platform_name(*platform) == name)?;
            result.push(platform_name(platform));
        }
        Some(result)
    } else {
        Some(
            manifest
                .platforms
                .iter()
                .map(|platform| platform_name(*platform))
                .collect(),
        )
    }
}

fn parse_capabilities(document: &Value, platforms: &[&str]) -> Option<(BTreeSet<String>, bool)> {
    let mut declared = BTreeSet::new();
    let Some(value) = document.get("capabilities") else {
        return Some((declared, false));
    };
    let list = value.as_array()?;
    if list.len() > 32 {
        return None;
    }
    let capabilities = catalog_object("capabilities");
    let unsupported = catalog_array("unsupportedCapabilities");
    for entry in list {
        let name = text(entry, 64, 1)?;
        if declared.contains(name) {
            return None;
        }
        declared.insert(name.to_owned());
        if contains_str(unsupported, name) || !capabilities.contains_key(name) {
            return None;
        }
        let supported: Vec<&str> = capabilities[name]
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .collect();
        if !platforms
            .iter()
            .all(|platform| supported.contains(platform))
        {
            return None;
        }
    }
    Some((declared, true))
}

fn require_capabilities(declared: &BTreeSet<String>, required: &BTreeSet<String>) -> Option<()> {
    required
        .iter()
        .all(|name| declared.contains(name))
        .then_some(())
}

fn scalar_map(value: &Value, max: usize) -> Option<()> {
    let map = object(value)?;
    if map.len() > max {
        return None;
    }
    let sensitive: Vec<&str> = catalog_array("sensitiveTokens")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for (key, entry) in map {
        if !local_id(key) {
            return None;
        }
        let lower = key.to_ascii_lowercase();
        if sensitive.iter().any(|token| lower.contains(token)) {
            return None;
        }
        match entry {
            Value::Number(number) => {
                if !number.as_f64().is_some_and(f64::is_finite) {
                    return None;
                }
            }
            Value::Bool(_) => {}
            Value::String(text) => {
                if text.encode_utf16().count() > 160
                    || text.chars().any(char::is_control)
                    || text.contains("://")
                    || text.contains("..")
                    || text.chars().any(|character| {
                        matches!(character, '\\' | '/' | ':' | '<' | '>' | '{' | '}')
                    })
                {
                    return None;
                }
            }
            _ => return None,
        }
    }
    Some(())
}

#[derive(Clone)]
#[allow(dead_code)]
struct Param {
    kind: String,
    min: Option<f64>,
    max: Option<f64>,
    step: Option<f64>,
    values: Vec<String>,
    max_length: Option<usize>,
}

fn parse_params(value: Option<&Value>) -> Option<HashMap<String, Param>> {
    let mut result = HashMap::new();
    let Some(value) = value else {
        return Some(result);
    };
    let list = value.as_array()?;
    if list.len() > limit("params") {
        return None;
    }
    for entry in list {
        let map = closed(
            entry,
            &["id", "type"],
            &[
                "default",
                "min",
                "max",
                "step",
                "unit",
                "values",
                "label",
                "maxLength",
            ],
        )?;
        let id = map["id"].as_str()?;
        if !local_id(id) || result.contains_key(id) {
            return None;
        }
        let kind = map["type"].as_str()?;
        if !contains_str(catalog_array("paramTypes"), kind) {
            return None;
        }
        if let Some(label) = map.get("label") {
            text(label, 160, 1)?;
        }
        let forbidden = |keys: &[&str]| -> Option<()> {
            keys.iter().all(|key| !map.contains_key(*key)).then_some(())
        };
        let param = match kind {
            "number" => {
                forbidden(&["values", "maxLength"])?;
                let min = match map.get("min") {
                    Some(value) => Some(number(value, -1e9, 1e9)?),
                    None => None,
                };
                let max = match map.get("max") {
                    Some(value) => Some(number(value, -1e9, 1e9)?),
                    None => None,
                };
                if min.is_some() && max.is_some() && min > max {
                    return None;
                }
                let step = match map.get("step") {
                    Some(value) => Some(number(value, 1e-9, 1e9)?),
                    None => None,
                };
                if let Some(unit) = map.get("unit") {
                    let unit = unit.as_str()?;
                    if !contains_str(catalog_array("paramUnits"), unit) {
                        return None;
                    }
                }
                if let Some(default) = map.get("default") {
                    let value = number(default, -1e9, 1e9)?;
                    if min.is_some_and(|bound| value < bound)
                        || max.is_some_and(|bound| value > bound)
                    {
                        return None;
                    }
                }
                Param {
                    kind: "number".into(),
                    min,
                    max,
                    step,
                    values: vec![],
                    max_length: None,
                }
            }
            "color" => {
                forbidden(&["min", "max", "step", "unit", "values", "maxLength"])?;
                if let Some(default) = map.get("default") {
                    color(default)?;
                }
                Param {
                    kind: "color".into(),
                    min: None,
                    max: None,
                    step: None,
                    values: vec![],
                    max_length: None,
                }
            }
            "boolean" => {
                forbidden(&["min", "max", "step", "unit", "values", "maxLength"])?;
                if let Some(default) = map.get("default") {
                    boolean(default)?;
                }
                Param {
                    kind: "boolean".into(),
                    min: None,
                    max: None,
                    step: None,
                    values: vec![],
                    max_length: None,
                }
            }
            "enum" => {
                forbidden(&["min", "max", "step", "unit", "maxLength"])?;
                let values = map.get("values")?.as_array()?;
                if values.is_empty() || values.len() > 32 {
                    return None;
                }
                let mut items = Vec::new();
                for entry in values {
                    let item = text(entry, 64, 1)?;
                    if items.iter().any(|existing| existing == item) {
                        return None;
                    }
                    items.push(item.to_owned());
                }
                if let Some(default) = map.get("default") {
                    let default = text(default, 64, 1)?;
                    if !items.iter().any(|item| item == default) {
                        return None;
                    }
                }
                Param {
                    kind: "enum".into(),
                    min: None,
                    max: None,
                    step: None,
                    values: items,
                    max_length: None,
                }
            }
            _ => {
                forbidden(&["min", "max", "step", "unit", "values"])?;
                let max_length = match map.get("maxLength") {
                    Some(value) => integer(value, 1, 4096)? as usize,
                    None => 4096,
                };
                if let Some(default) = map.get("default") {
                    text(default, max_length, 0)?;
                }
                Param {
                    kind: "string".into(),
                    min: None,
                    max: None,
                    step: None,
                    values: vec![],
                    max_length: Some(max_length),
                }
            }
        };
        result.insert(id.to_owned(), param);
    }
    Some(result)
}

fn input_capability(name: &str) -> Option<&'static str> {
    catalog_array("inputs")
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(name))
        .and_then(|item| item.get("capability"))
        .and_then(Value::as_str)
}

fn nodes(
    value: Option<&Value>,
    params: &HashMap<String, Param>,
    required: &mut BTreeSet<String>,
) -> Option<BTreeSet<String>> {
    let mut ids = BTreeSet::new();
    let Some(value) = value else {
        return Some(ids);
    };
    let list = value.as_array()?;
    if list.len() > limit("nodes") {
        return None;
    }
    let mut definitions: HashMap<String, Vec<String>> = HashMap::new();
    for entry in list {
        let raw = object(entry)?;
        let op = raw.get("op")?.as_str()?;
        if !contains_str(catalog_array("nodeOps"), op) {
            return None;
        }
        let (required_fields, optional_fields): (Vec<&str>, Vec<&str>) = match op {
            "const" => (vec!["id", "op", "value"], vec![]),
            "param" | "input" => (vec!["id", "op", "name"], vec![]),
            "clamp" => (vec!["id", "op", "inputs", "min", "max"], vec![]),
            "range" => (
                vec!["id", "op", "inputs", "min", "max", "outMin", "outMax"],
                vec![],
            ),
            "seededRandom" => (vec!["id", "op", "seed"], vec![]),
            _ => (vec!["id", "op", "inputs"], vec![]),
        };
        let map = closed(entry, &required_fields, &optional_fields)?;
        let id = map["id"].as_str()?;
        if !local_id(id) || !ids.insert(id.to_owned()) {
            return None;
        }
        let references = match op {
            "const" => {
                let constant = &map["value"];
                if constant.is_number() {
                    number(constant, -9_007_199_254_740_991.0, 9_007_199_254_740_991.0)?;
                } else {
                    color(constant)?;
                }
                vec![]
            }
            "param" => {
                let name = map["name"].as_str()?;
                if !local_id(name) || !params.contains_key(name) {
                    return None;
                }
                vec![]
            }
            "input" => {
                let name = text(&map["name"], 64, 1)?;
                required.insert(input_capability(name)?.to_owned());
                vec![]
            }
            "seededRandom" => {
                integer(&map["seed"], 0, 2_147_483_647)?;
                vec![]
            }
            "clamp" => {
                let inputs = map["inputs"].as_array()?;
                if inputs.len() != 1 {
                    return None;
                }
                let min = number(&map["min"], -1e9, 1e9)?;
                let max = number(&map["max"], -1e9, 1e9)?;
                if min > max {
                    return None;
                }
                vec![inputs[0].as_str()?.to_owned()]
            }
            "range" => {
                let inputs = map["inputs"].as_array()?;
                if inputs.len() != 1 {
                    return None;
                }
                for field in ["min", "max", "outMin", "outMax"] {
                    number(&map[field], -1e9, 1e9)?;
                }
                vec![inputs[0].as_str()?.to_owned()]
            }
            other => {
                let arity = match other {
                    "sin" | "cos" | "abs" | "floor" | "round" => 1,
                    "lerp" | "mixColor" => 3,
                    _ => 2,
                };
                let inputs = map["inputs"].as_array()?;
                if inputs.len() != arity {
                    return None;
                }
                inputs
                    .iter()
                    .map(|item| item.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()?
            }
        };
        definitions.insert(id.to_owned(), references);
    }
    for references in definitions.values() {
        if references
            .iter()
            .any(|reference| !local_id(reference) || !definitions.contains_key(reference))
        {
            return None;
        }
    }
    fn visit(
        id: &str,
        definitions: &HashMap<String, Vec<String>>,
        status: &mut HashMap<String, u8>,
        depths: &mut HashMap<String, usize>,
    ) -> Option<usize> {
        match status.get(id).copied() {
            Some(1) => return None,
            Some(2) => return Some(*depths.get(id)?),
            _ => {}
        }
        status.insert(id.to_owned(), 1);
        let mut depth = 1;
        for reference in definitions.get(id)? {
            depth = depth.max(visit(reference, definitions, status, depths)? + 1);
        }
        if depth > limit("depth") {
            return None;
        }
        status.insert(id.to_owned(), 2);
        depths.insert(id.to_owned(), depth);
        Some(depth)
    }
    let mut status = HashMap::new();
    let mut depths = HashMap::new();
    for id in definitions.keys() {
        visit(id, &definitions, &mut status, &mut depths)?;
    }
    Some(ids)
}

fn point(value: &Value) -> Option<()> {
    let list = value.as_array()?;
    if list.len() != 2 {
        return None;
    }
    number(&list[0], -10000.0, 10000.0)?;
    number(&list[1], -10000.0, 10000.0)?;
    Some(())
}

fn paths(value: Option<&Value>) -> Option<BTreeSet<String>> {
    let mut ids = BTreeSet::new();
    let Some(value) = value else {
        return Some(ids);
    };
    let list = value.as_array()?;
    if list.len() > limit("paths") {
        return None;
    }
    for entry in list {
        let raw = object(entry)?;
        let kind = raw.get("kind")?.as_str()?;
        if !contains_str(catalog_array("pathKinds"), kind) {
            return None;
        }
        let (required, optional): (Vec<&str>, Vec<&str>) = match kind {
            "line" => (vec!["id", "kind", "from", "to"], vec![]),
            "polyline" => (vec!["id", "kind", "points"], vec![]),
            "arc" => (
                vec!["id", "kind", "center", "radius", "startAngle", "endAngle"],
                vec!["clockwise"],
            ),
            "circle" => (vec!["id", "kind", "center", "radius"], vec![]),
            "ellipse" => (vec!["id", "kind", "center", "radiusX", "radiusY"], vec![]),
            "rect" => (vec!["id", "kind", "x", "y", "width", "height"], vec![]),
            "cubic" => (
                vec!["id", "kind", "from", "control1", "control2", "to"],
                vec![],
            ),
            _ => (vec!["id", "kind", "from", "control", "to"], vec![]),
        };
        let map = closed(entry, &required, &optional)?;
        let id = map["id"].as_str()?;
        if !local_id(id) || !ids.insert(id.to_owned()) {
            return None;
        }
        match kind {
            "line" => {
                point(&map["from"])?;
                point(&map["to"])?;
            }
            "polyline" => {
                let points = map["points"].as_array()?;
                if points.len() < 2 || points.len() > limit("pathPoints") {
                    return None;
                }
                for entry in points {
                    point(entry)?;
                }
            }
            "arc" => {
                point(&map["center"])?;
                number(&map["radius"], 0.0, 10000.0)?;
                number(&map["startAngle"], -3600.0, 3600.0)?;
                number(&map["endAngle"], -3600.0, 3600.0)?;
                if let Some(value) = map.get("clockwise") {
                    boolean(value)?;
                }
            }
            "circle" => {
                point(&map["center"])?;
                number(&map["radius"], 0.0, 10000.0)?;
            }
            "ellipse" => {
                point(&map["center"])?;
                number(&map["radiusX"], 0.0, 10000.0)?;
                number(&map["radiusY"], 0.0, 10000.0)?;
            }
            "rect" => {
                number(&map["x"], -10000.0, 10000.0)?;
                number(&map["y"], -10000.0, 10000.0)?;
                number(&map["width"], 0.0, 10000.0)?;
                number(&map["height"], 0.0, 10000.0)?;
            }
            "cubic" => {
                point(&map["from"])?;
                point(&map["control1"])?;
                point(&map["control2"])?;
                point(&map["to"])?;
            }
            _ => {
                point(&map["from"])?;
                point(&map["control"])?;
                point(&map["to"])?;
            }
        }
    }
    Some(ids)
}

fn stops(value: &Value) -> Option<()> {
    let list = value.as_array()?;
    if list.len() < 2 || list.len() > limit("gradientStops") {
        return None;
    }
    let mut previous = f64::NEG_INFINITY;
    for entry in list {
        let map = closed(entry, &["at", "color"], &[])?;
        let offset = number(&map["at"], 0.0, 1.0)?;
        if offset < previous {
            return None;
        }
        previous = offset;
        color(&map["color"])?;
    }
    Some(())
}

fn masks(value: Option<&Value>, path_ids: &BTreeSet<String>) -> Option<BTreeSet<String>> {
    let mut ids = BTreeSet::new();
    let Some(value) = value else {
        return Some(ids);
    };
    let list = value.as_array()?;
    if list.len() > limit("masks") {
        return None;
    }
    for entry in list {
        let raw = object(entry)?;
        let kind = raw.get("kind")?.as_str()?;
        if !contains_str(catalog_array("maskKinds"), kind) {
            return None;
        }
        let (required, optional): (Vec<&str>, Vec<&str>) = match kind {
            "rect" | "ellipse" => (vec!["id", "kind", "x", "y", "width", "height"], vec![]),
            "path" => (vec!["id", "kind", "path"], vec!["fillRule"]),
            "linear-gradient" => (vec!["id", "kind", "from", "to", "stops"], vec![]),
            _ => (vec!["id", "kind", "center", "radius", "stops"], vec![]),
        };
        let map = closed(entry, &required, &optional)?;
        let id = map["id"].as_str()?;
        if !local_id(id) || !ids.insert(id.to_owned()) {
            return None;
        }
        if kind == "rect" || kind == "ellipse" {
            number(&map["x"], -10000.0, 10000.0)?;
            number(&map["y"], -10000.0, 10000.0)?;
            number(&map["width"], 0.0, 10000.0)?;
            number(&map["height"], 0.0, 10000.0)?;
        } else if kind == "path" {
            let path = map["path"].as_str()?;
            if !local_id(path) || !path_ids.contains(path) {
                return None;
            }
            if let Some(rule) = map.get("fillRule")
                && !matches!(rule.as_str(), Some("nonzero" | "evenodd"))
            {
                return None;
            }
        } else if kind == "linear-gradient" {
            point(&map["from"])?;
            point(&map["to"])?;
            stops(&map["stops"])?;
        } else {
            point(&map["center"])?;
            number(&map["radius"], 0.0, 10000.0)?;
            stops(&map["stops"])?;
        }
    }
    Some(ids)
}

fn drawing_limit(name: &str) -> usize {
    visual()["drawing"]["limits"][name].as_u64().unwrap_or(0) as usize
}

fn drawing_target(value: &Value, paths: &BTreeSet<String>) -> Option<()> {
    let target = text(value, 96, 1)?;
    let segments: Vec<&str> = target.split('.').collect();
    if segments.len() > 3 || !segments.iter().all(|segment| local_id(segment)) {
        return None;
    }
    if contains(&visual()["roles"], target) {
        return Some(());
    }
    if segments.len() != 2 {
        return None;
    }
    let (prefix, id) = (segments[0], segments[1]);
    if prefix == "path" {
        return paths.contains(id).then_some(());
    }
    matches!(
        prefix,
        "source" | "destination" | "target" | "region" | "self"
    )
    .then_some(())
}

fn drawing(
    value: Option<&Value>,
    paths: &BTreeSet<String>,
    required: &mut BTreeSet<String>,
) -> Option<()> {
    let Some(value) = value else {
        return Some(());
    };
    let map = closed(value, &["backend", "layers"], &[])?;
    let backend = map["backend"].as_str()?;
    let catalog = catalog_object("drawing");
    if !contains_str(catalog.get("backends")?.as_array()?, backend) {
        return None;
    }
    required.insert(
        if matches!(backend, "canvas2d" | "auto") {
            "render.canvas2d"
        } else {
            "render.webgl2"
        }
        .to_owned(),
    );
    let layers = map["layers"].as_array()?;
    if layers.is_empty() || layers.len() > drawing_limit("layers") {
        return None;
    }
    let mut ids = BTreeSet::new();
    for entry in layers {
        let raw = object(entry)?;
        let kind = raw.get("kind")?.as_str()?;
        if !contains_str(catalog.get("layerKinds")?.as_array()?, kind) {
            return None;
        }
        let (required_fields, optional_fields): (Vec<&str>, Vec<&str>) = match kind {
            "rect" => (
                vec!["id", "kind", "x", "y", "width", "height"],
                vec![
                    "target",
                    "color",
                    "opacity",
                    "z",
                    "radius",
                    "stroke",
                    "strokeWidth",
                ],
            ),
            "ellipse" => (
                vec!["id", "kind", "x", "y", "width", "height"],
                vec!["target", "color", "opacity", "z", "stroke", "strokeWidth"],
            ),
            "path" => (
                vec!["id", "kind", "path"],
                vec!["target", "color", "opacity", "z", "strokeWidth", "stroke"],
            ),
            "bars" => (
                vec!["id", "kind", "x", "y", "width", "height", "count"],
                vec!["target", "color", "opacity", "z", "gap"],
            ),
            _ => (
                vec!["id", "kind", "x", "y", "width", "height", "count", "seed"],
                vec!["target", "color", "opacity", "z", "size"],
            ),
        };
        let layer = closed(entry, &required_fields, &optional_fields)?;
        let id = layer["id"].as_str()?;
        if !local_id(id) || !ids.insert(id.to_owned()) {
            return None;
        }
        if let Some(target) = layer.get("target") {
            drawing_target(target, paths)?;
        }
        if kind == "path" {
            let path = layer["path"].as_str()?;
            if !local_id(path) || !paths.contains(path) {
                return None;
            }
        } else {
            number(&layer["x"], -10000.0, 10000.0)?;
            number(&layer["y"], -10000.0, 10000.0)?;
            number(&layer["width"], 0.0, 10000.0)?;
            number(&layer["height"], 0.0, 10000.0)?;
            if kind == "bars" {
                integer(&layer["count"], 1, drawing_limit("bars") as i64)?;
                required.insert("audio.bands".to_owned());
            } else if kind == "particles" {
                integer(&layer["count"], 1, drawing_limit("instances") as i64)?;
                integer(&layer["seed"], 0, 2_147_483_647)?;
            }
        }
        if let Some(value) = layer.get("color") {
            color(value)?;
        }
        if let Some(value) = layer.get("stroke") {
            color(value)?;
        }
        if let Some(opacity) = layer.get("opacity") {
            number(opacity, 0.0, 1.0)?;
        }
        if let Some(z) = layer.get("z") {
            number(z, -1000.0, 1000.0)?;
        }
        if let Some(radius) = layer.get("radius") {
            number(radius, 0.0, 10000.0)?;
        }
        if let Some(width) = layer.get("strokeWidth") {
            number(width, 0.0, 256.0)?;
        }
        if let Some(gap) = layer.get("gap") {
            number(gap, 0.0, 1.0)?;
        }
        if let Some(size) = layer.get("size") {
            number(size, 0.0, 100.0)?;
        }
    }
    Some(())
}

fn states(value: Option<&Value>, required: &mut BTreeSet<String>) -> Option<()> {
    let Some(value) = value else {
        return Some(());
    };
    let map = closed(value, &["initial", "states", "transitions"], &[])?;
    let initial = map["initial"].as_str()?;
    if !local_id(initial) {
        return None;
    }
    let names = map["states"].as_array()?;
    if names.is_empty() || names.len() > limit("states") {
        return None;
    }
    let mut state_names = Vec::new();
    for entry in names {
        let name = entry.as_str()?;
        if !local_id(name) || state_names.contains(&name) {
            return None;
        }
        state_names.push(name);
    }
    if !state_names.contains(&initial) {
        return None;
    }
    let transitions = map["transitions"].as_array()?;
    if transitions.len() > limit("transitions") {
        return None;
    }
    for entry in transitions {
        let transition = closed(entry, &["from", "to", "on"], &[])?;
        for key in ["from", "to"] {
            let name = transition[key].as_str()?;
            if !local_id(name) || !state_names.contains(&name) {
                return None;
            }
        }
        let event = transition["on"].as_str()?;
        if !contains_str(catalog_array("stateEvents"), event) {
            return None;
        }
    }
    required.insert("visual.states".to_owned());
    Some(())
}

fn action_param(meta: &Value, value: &Value) -> Option<()> {
    let param = meta.get("param")?;
    match param.get("type")?.as_str()? {
        "number" => {
            let number = number(value, -9_007_199_254_740_991.0, 9_007_199_254_740_991.0)?;
            if param
                .get("min")
                .and_then(Value::as_f64)
                .is_some_and(|min| number < min)
                || param
                    .get("max")
                    .and_then(Value::as_f64)
                    .is_some_and(|max| number > max)
            {
                return None;
            }
            Some(())
        }
        "enum" => {
            let value = value.as_str()?;
            param
                .get("values")?
                .as_array()?
                .iter()
                .any(|item| item.as_str() == Some(value))
                .then_some(())
        }
        "boolean" => boolean(value).map(|_| ()),
        _ => None,
    }
}

fn gestures(
    value: Option<&Value>,
    manifest: &ExecutableManifest,
    platforms: &[&str],
    required: &mut BTreeSet<String>,
) -> Option<()> {
    let Some(value) = value else {
        return Some(());
    };
    let list = value.as_array()?;
    if list.len() > limit("gestures") {
        return None;
    }
    let mut ids = BTreeSet::new();
    for entry in list {
        let map = closed(
            entry,
            &["id", "kind", "bindings"],
            &["axis", "deadzone", "thresholdPx", "continuous"],
        )?;
        let id = map["id"].as_str()?;
        if !local_id(id) || !ids.insert(id.to_owned()) {
            return None;
        }
        let kind = map["kind"].as_str()?;
        if !contains_str(catalog_array("gestureKinds"), kind) {
            return None;
        }
        if let Some(axis) = map.get("axis") {
            let axis = axis.as_str()?;
            if !contains_str(catalog_array("gestureAxes"), axis) {
                return None;
            }
        }
        if let Some(deadzone) = map.get("deadzone") {
            number(deadzone, 0.0, 0.5)?;
        }
        if let Some(threshold) = map.get("thresholdPx") {
            number(threshold, 0.0, 512.0)?;
        }
        if let Some(continuous) = map.get("continuous") {
            boolean(continuous)?;
        }
        required.insert("visual.gestures".to_owned());
        required.insert(
            match kind {
                "tap" | "press" => "input.pointer",
                "wheel" => "input.wheel",
                "key" => "input.keyboard",
                _ => "input.gesture",
            }
            .to_owned(),
        );
        let bindings = map["bindings"].as_array()?;
        if bindings.is_empty() || bindings.len() > limit("bindings") {
            return None;
        }
        for entry in bindings {
            let binding = closed(entry, &["event", "action"], &["mapping", "value"])?;
            let event = binding["event"].as_str()?;
            if !contains_str(catalog_array("gestureEvents"), event) {
                return None;
            }
            let action_name = text(&binding["action"], 96, 1)?;
            let meta = catalog_object("actions").get(action_name)?;
            if let Some(capability) = meta.get("capability").and_then(Value::as_str) {
                required.insert(capability.to_owned());
            }
            if let Some(permission) = meta.get("permission").and_then(Value::as_str) {
                let request = manifest
                    .permissions
                    .iter()
                    .find(|item| item.name == permission && item.required)?;
                if let Some(allowed) = request.platforms.as_ref()
                    && !platforms.iter().all(|platform| {
                        allowed.iter().any(|item| platform_name(*item) == *platform)
                    })
                {
                    return None;
                }
            }
            let has_mapping = binding.contains_key("mapping");
            let has_value = binding.contains_key("value");
            let param = meta.get("param").filter(|value| !value.is_null());
            let Some(param) = param else {
                if has_mapping || has_value {
                    return None;
                }
                continue;
            };
            if has_mapping && has_value {
                return None;
            }
            if has_mapping {
                if param.get("type").and_then(Value::as_str) != Some("number") {
                    return None;
                }
                let mapping = closed(
                    &binding["mapping"],
                    &["input", "inMin", "inMax", "outMin", "outMax"],
                    &["clamp", "deadzone", "step"],
                )?;
                let input = mapping["input"].as_str()?;
                if !contains_str(catalog_array("gestureInputs"), input) {
                    return None;
                }
                let in_min = number(
                    &mapping["inMin"],
                    -9_007_199_254_740_991.0,
                    9_007_199_254_740_991.0,
                )?;
                let in_max = number(
                    &mapping["inMax"],
                    -9_007_199_254_740_991.0,
                    9_007_199_254_740_991.0,
                )?;
                if in_min >= in_max {
                    return None;
                }
                let out_min = number(
                    &mapping["outMin"],
                    -9_007_199_254_740_991.0,
                    9_007_199_254_740_991.0,
                )?;
                let out_max = number(
                    &mapping["outMax"],
                    -9_007_199_254_740_991.0,
                    9_007_199_254_740_991.0,
                )?;
                for output in [out_min, out_max] {
                    if param
                        .get("min")
                        .and_then(Value::as_f64)
                        .is_some_and(|min| output < min)
                        || param
                            .get("max")
                            .and_then(Value::as_f64)
                            .is_some_and(|max| output > max)
                    {
                        return None;
                    }
                }
                if let Some(clamp) = mapping.get("clamp") {
                    boolean(clamp)?;
                }
                if let Some(deadzone) = mapping.get("deadzone") {
                    number(deadzone, 0.0, 0.5)?;
                }
                if let Some(step) = mapping.get("step") {
                    number(step, 1e-9, 1e9)?;
                }
            } else if has_value {
                action_param(meta, &binding["value"])?;
            } else {
                return None;
            }
        }
    }
    Some(())
}

fn validate_ref(
    manifest: &ExecutableManifest,
    value: &Value,
    allowed: &[&str],
    allow_host: bool,
) -> Option<()> {
    let text = text(value, 200, 1)?;
    let parts: Vec<&str> = text.split('/').collect();
    if parts.len() != 3 {
        return None;
    }
    let (namespace, category, id) = (parts[0], parts[1], parts[2]);
    if namespace == "host" {
        if !allow_host
            || !contains_str(catalog_array("hostRefCategories"), category)
            || !contains_str(catalog_array("hostControls"), id)
        {
            return None;
        }
        return Some(());
    }
    if !local_id(id)
        || !super::super::schema::valid_id(namespace)
        || !contains_str(catalog_array("categories"), category)
        || !allowed.contains(&category)
    {
        return None;
    }
    if namespace == manifest.id {
        let declared = manifest
            .contributes
            .get(category)
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item.get("id").and_then(Value::as_str) == Some(id))
            });
        return declared.then_some(());
    }
    manifest
        .dependencies
        .iter()
        .any(|dependency| dependency.id == namespace)
        .then_some(())
}

struct TreeContext {
    count: usize,
    ids: BTreeSet<String>,
    regions: BTreeSet<String>,
}

fn tree(
    value: &Value,
    manifest: &ExecutableManifest,
    context: &mut TreeContext,
    depth: usize,
) -> Option<()> {
    if depth > limit("depth") {
        return None;
    }
    context.count += 1;
    if context.count > limit("layoutNodes") {
        return None;
    }
    let raw = object(value)?;
    let kind = raw.get("type")?.as_str()?;
    if !contains_str(catalog_array("layoutNodeTypes"), kind) {
        return None;
    }
    let geometry = [
        "id",
        "grow",
        "width",
        "height",
        "minWidth",
        "maxWidth",
        "minHeight",
        "maxHeight",
        "safeArea",
        "clip",
    ];
    let container = [
        "gap",
        "padding",
        "align",
        "justify",
        "wrap",
        "columns",
        "minColumnWidth",
        "children",
    ];
    let mut allowed: Vec<&str> = vec!["type"];
    allowed.extend(geometry);
    let required: Vec<&str> = match kind {
        "region" => {
            allowed.extend(["accept", "optional", "hidden", "requiredAction", "children"]);
            vec!["type", "id", "accept"]
        }
        "component" | "widget" => {
            allowed.extend(["ref", "params"]);
            vec!["type", "ref"]
        }
        "space" => vec!["type"],
        "canvas" => {
            allowed.extend(["children"]);
            vec!["type"]
        }
        "absolute" => {
            allowed.extend(["children", "anchor"]);
            vec!["type"]
        }
        _ => {
            allowed.extend(container);
            vec!["type"]
        }
    };
    let map = closed(raw.get("type").map(|_| value)?, &required, &allowed[1..])?;
    if let Some(id) = map.get("id") {
        let id = region_id(id)?;
        if !context.ids.insert(id.to_owned()) {
            return None;
        }
        if kind == "region" && !context.regions.insert(id.to_owned()) {
            return None;
        }
    }
    if let Some(grow) = map.get("grow") {
        number(grow, 0.0, 12.0)?;
    }
    for key in [
        "width",
        "height",
        "minWidth",
        "maxWidth",
        "minHeight",
        "maxHeight",
    ] {
        if let Some(value) = map.get(key) {
            integer(value, 0, 10000)?;
        }
    }
    if let (Some(min), Some(max)) = (
        map.get("minWidth").and_then(Value::as_i64),
        map.get("maxWidth").and_then(Value::as_i64),
    ) && min > max
    {
        return None;
    }
    if let (Some(min), Some(max)) = (
        map.get("minHeight").and_then(Value::as_i64),
        map.get("maxHeight").and_then(Value::as_i64),
    ) && min > max
    {
        return None;
    }
    if let Some(value) = map.get("safeArea") {
        boolean(value)?;
    }
    if let Some(value) = map.get("clip") {
        boolean(value)?;
    }
    for key in ["gap", "padding"] {
        if let Some(value) = map.get(key) {
            if value.is_string() {
                if !matches!(value.as_str(), Some("none" | "small" | "medium" | "large")) {
                    return None;
                }
            } else {
                number(value, 0.0, 256.0)?;
            }
        }
    }
    if let Some(value) = map.get("align")
        && !matches!(value.as_str(), Some("start" | "center" | "end" | "stretch"))
    {
        return None;
    }
    if let Some(value) = map.get("justify")
        && !matches!(value.as_str(), Some("start" | "center" | "end" | "between"))
    {
        return None;
    }
    if let Some(value) = map.get("wrap") {
        boolean(value)?;
    }
    if let Some(value) = map.get("columns") {
        integer(value, 1, 12)?;
    }
    if let Some(value) = map.get("minColumnWidth") {
        integer(value, 80, 600)?;
    }
    if kind == "absolute"
        && let Some(anchor) = map.get("anchor")
        && !matches!(
            anchor.as_str(),
            Some(
                "top-left"
                    | "top"
                    | "top-right"
                    | "left"
                    | "center"
                    | "right"
                    | "bottom-left"
                    | "bottom"
                    | "bottom-right"
            )
        )
    {
        return None;
    }
    if kind == "region" {
        let accept = &map["accept"];
        if accept.is_string() {
            if !contains(&visual()["roles"], accept.as_str()?) {
                return None;
            }
        } else {
            let list = accept.as_array()?;
            if list.is_empty() || list.len() > 8 {
                return None;
            }
            let mut seen = BTreeSet::new();
            for entry in list {
                let role = entry.as_str()?;
                if !contains(&visual()["roles"], role) || !seen.insert(role) {
                    return None;
                }
            }
        }
        if let Some(value) = map.get("optional") {
            boolean(value)?;
        }
        if let Some(action) = map.get("requiredAction") {
            let action = action.as_str()?;
            if !contains_str(catalog_array("hostControls"), action) {
                return None;
            }
        }
        if let Some(value) = map.get("hidden") {
            let hidden = boolean(value)?;
            if hidden && map.contains_key("requiredAction") {
                return None;
            }
        }
    }
    if kind == "component" || kind == "widget" {
        validate_ref(manifest, &map["ref"], &["widgets", "effects"], true)?;
        if let Some(params) = map.get("params") {
            scalar_map(params, limit("presetEntries"))?;
        }
    }
    let needs_children = matches!(kind, "row" | "column" | "stack" | "grid" | "absolute");
    if needs_children || matches!(kind, "region" | "canvas") {
        if let Some(children) = map.get("children") {
            let list = children.as_array()?;
            if list.len() > limit("layoutNodes") {
                return None;
            }
            for child in list {
                tree(child, manifest, context, depth + 1)?;
            }
        } else if needs_children {
            return None;
        }
    }
    Some(())
}

fn tracks(
    value: &Value,
    required: &mut BTreeSet<String>,
    node_ids: &BTreeSet<String>,
    path_ids: &BTreeSet<String>,
    mask_ids: &BTreeSet<String>,
) -> Option<()> {
    let list = value.as_array()?;
    if list.len() > limit("tracks") {
        return None;
    }
    if !list.is_empty() {
        required.insert("visual.keyframes".to_owned());
    }
    let mut track_ids = BTreeSet::new();
    let properties = catalog_object("properties");
    for entry in list {
        let map = closed(
            entry,
            &["target", "property", "keys"],
            &[
                "id",
                "easing",
                "mode",
                "offset",
                "stagger",
                "repeat",
                "direction",
            ],
        )?;
        let target = text(&map["target"], 96, 1)?;
        let segments: Vec<&str> = target.split('.').collect();
        if segments.len() > 3 || !segments.iter().all(|segment| local_id(segment)) {
            return None;
        }
        if !contains(&visual()["roles"], target) {
            if segments.len() == 2 && matches!(segments[0], "node" | "path" | "mask") {
                let pool = match segments[0] {
                    "node" => node_ids,
                    "path" => path_ids,
                    _ => mask_ids,
                };
                if !pool.contains(segments[1]) {
                    return None;
                }
            } else if !(segments.len() == 2
                && matches!(
                    segments[0],
                    "source" | "destination" | "target" | "region" | "self"
                ))
            {
                return None;
            }
        }
        let property = map["property"].as_str()?;
        let spec = properties.get(property)?;
        let kind = spec.get("kind")?.as_str()?;
        let keys = map["keys"].as_array()?;
        if keys.is_empty() || keys.len() > limit("keyframes") {
            return None;
        }
        let mut previous = f64::NEG_INFINITY;
        for key in keys {
            let pair = key.as_array()?;
            if pair.len() != 2 {
                return None;
            }
            let time = number(&pair[0], 0.0, 1.0)?;
            if time < previous {
                return None;
            }
            previous = time;
            if kind == "color" {
                color(&pair[1])?;
            } else {
                let min = spec.get("min").and_then(Value::as_f64).unwrap_or(-f64::MAX);
                let max = spec.get("max").and_then(Value::as_f64).unwrap_or(f64::MAX);
                number(&pair[1], min, max)?;
            }
        }
        if let Some(id) = map.get("id") {
            let id = id.as_str()?;
            if !local_id(id) || !track_ids.insert(id.to_owned()) {
                return None;
            }
        }
        if let Some(easing) = map.get("easing") {
            let easing = easing.as_str()?;
            if !contains_str(catalog_array("easings"), easing) {
                return None;
            }
        }
        if let Some(mode) = map.get("mode")
            && !matches!(mode.as_str(), Some("continuous" | "discrete"))
        {
            return None;
        }
        for key in ["offset", "stagger"] {
            if let Some(value) = map.get(key) {
                number(value, -1.0, 1.0)?;
            }
        }
        if let Some(repeat) = map.get("repeat") {
            integer(repeat, 0, 1000)?;
        }
        if let Some(direction) = map.get("direction")
            && !matches!(
                direction.as_str(),
                Some("forward" | "reverse" | "alternate")
            )
        {
            return None;
        }
    }
    Some(())
}

fn layout_derivation() -> &'static Value {
    &visual()["layoutDerivation"]
}

fn builtin_record(surface: &str, version: u64) -> Option<&'static Value> {
    catalog_array("builtinLayouts").iter().find(|record| {
        record.get("surface").and_then(Value::as_str) == Some(surface)
            && record.get("version").and_then(Value::as_u64) == Some(version)
    })
}

fn catalog_key_allowed(list: &[Value], key: &str) -> bool {
    list.iter().any(|item| item.as_str() == Some(key))
}

fn max_builtin_version() -> u64 {
    layout_derivation()
        .get("maxVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0)
}

pub(super) fn is_derived_layout_document(document: &Value) -> bool {
    document
        .as_object()
        .is_some_and(|map| map.contains_key("base") || map.contains_key("adjustments"))
}

fn parse_builtin_reference_text(
    text: &str,
    current_reference: Option<&str>,
) -> Option<(String, u64)> {
    if current_reference.is_some_and(|reference| reference == text) {
        return None;
    }
    let rest = text.strip_prefix("builtin/")?;
    let (surface, version_text) = rest.split_once('@')?;
    if version_text.is_empty()
        || version_text.starts_with('0')
        || !version_text.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let version: u64 = version_text.parse().ok()?;
    if version < 1 || version > max_builtin_version() {
        return None;
    }
    if !contains_str(catalog_array("surfaces"), surface) {
        return None;
    }
    let record = builtin_record(surface, version)?;
    if record.get("reference").and_then(Value::as_str) != Some(text) {
        return None;
    }
    Some((surface.to_owned(), version))
}

fn normalize_builtin_base(value: &Value, current_reference: Option<&str>) -> Option<(String, u64)> {
    if let Some(text) = value.as_str() {
        return parse_builtin_reference_text(text, current_reference);
    }
    let map = object(value)?;
    let base_keys = layout_derivation().get("baseKeys")?.as_array()?;
    if map.keys().any(|key| {
        matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
            || !catalog_key_allowed(base_keys, key)
    }) {
        return None;
    }
    if let Some(kind) = map.get("kind")
        && kind.as_str() != Some("builtin")
    {
        return None;
    }
    if !map.contains_key("surface") && !map.contains_key("version") {
        let reference = map.get("reference")?.as_str()?;
        return normalize_builtin_base(&Value::String(reference.to_owned()), current_reference);
    }
    let surface = map.get("surface")?.as_str()?;
    let version = integer(map.get("version")?, 1, max_builtin_version() as i64)? as u64;
    if !contains_str(catalog_array("surfaces"), surface) {
        return None;
    }
    let reference = format!("builtin/{surface}@{version}");
    if let Some(value) = map.get("reference")
        && value.as_str() != Some(reference.as_str())
    {
        return None;
    }
    if current_reference == Some(reference.as_str()) {
        return None;
    }
    let record = builtin_record(surface, version)?;
    if record.get("reference").and_then(Value::as_str) != Some(reference.as_str()) {
        return None;
    }
    Some((surface.to_owned(), version))
}

fn builtin_regions(record: &Value) -> Vec<(String, Option<String>)> {
    record
        .get("regions")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|region| {
                    let id = region.get("id")?.as_str()?.to_owned();
                    let action = region
                        .get("requiredAction")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    Some((id, action))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn find_region_path(node: &Value, id: &str, path: &mut Vec<usize>) -> bool {
    if node.get("type").and_then(Value::as_str) == Some("region")
        && node.get("id").and_then(Value::as_str) == Some(id)
    {
        return true;
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for (index, child) in children.iter().enumerate() {
            path.push(index);
            if find_region_path(child, id, path) {
                return true;
            }
            path.pop();
        }
    }
    false
}

fn locate_region(roots: &[Value], id: &str) -> Option<(usize, Vec<usize>)> {
    for (root_index, root) in roots.iter().enumerate() {
        let mut path = Vec::new();
        if find_region_path(root, id, &mut path) {
            return Some((root_index, path));
        }
    }
    None
}

fn node_at_path<'a>(root: &'a Value, path: &[usize]) -> Option<&'a Value> {
    let mut node = root;
    for &index in path {
        node = node.get("children")?.as_array()?.get(index)?;
    }
    Some(node)
}

fn node_at_path_mut<'a>(node: &'a mut Value, path: &[usize]) -> Option<&'a mut Value> {
    if let Some((&index, rest)) = path.split_first() {
        let children = node.get_mut("children")?.as_array_mut()?;
        let child = children.get_mut(index)?;
        return node_at_path_mut(child, rest);
    }
    Some(node)
}

fn replace_at_path(root: &mut Value, path: &[usize], replacement: Value) -> bool {
    if path.is_empty() {
        *root = replacement;
        return true;
    }
    let Some((&index, parent_path)) = path.split_last() else {
        return false;
    };
    let Some(parent) = node_at_path_mut(root, parent_path) else {
        return false;
    };
    let Some(slot) = parent
        .get_mut("children")
        .and_then(Value::as_array_mut)
        .and_then(|children| children.get_mut(index))
    else {
        return false;
    };
    *slot = replacement;
    true
}

fn remove_at_path(root: &mut Value, path: &[usize]) -> Option<Value> {
    let (&index, parent_path) = path.split_last()?;
    let parent = node_at_path_mut(root, parent_path)?;
    let children = parent.get_mut("children")?.as_array_mut()?;
    if index >= children.len() {
        return None;
    }
    Some(children.remove(index))
}

fn insert_at_path(root: &mut Value, path: &[usize], item: Value) -> bool {
    let Some((&index, parent_path)) = path.split_last() else {
        return false;
    };
    let Some(parent) = node_at_path_mut(root, parent_path) else {
        return false;
    };
    let Some(children) = parent.get_mut("children").and_then(Value::as_array_mut) else {
        return false;
    };
    if index > children.len() {
        return false;
    }
    children.insert(index, item);
    true
}

fn collect_region_ids(node: &Value, ids: &mut BTreeSet<String>) {
    if node.get("type").and_then(Value::as_str) == Some("region")
        && let Some(id) = node.get("id").and_then(Value::as_str)
    {
        ids.insert(id.to_owned());
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_region_ids(child, ids);
        }
    }
}

fn collect_required_actions(node: &Value, actions: &mut BTreeMap<String, String>) {
    if node.get("type").and_then(Value::as_str) == Some("region")
        && let (Some(id), Some(action)) = (
            node.get("id").and_then(Value::as_str),
            node.get("requiredAction").and_then(Value::as_str),
        )
    {
        actions.insert(id.to_owned(), action.to_owned());
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_required_actions(child, actions);
        }
    }
}

enum PreparedAdjustment {
    Replace {
        region: String,
        node: Value,
    },
    Hide {
        region: String,
    },
    Remove {
        region: String,
    },
    Move {
        region: String,
        anchor: String,
        after: bool,
    },
}

#[allow(clippy::too_many_lines)]
pub(super) fn expand_layout_document(
    manifest: &ExecutableManifest,
    document: &Value,
) -> Option<Value> {
    let (major, minor, patch) = LAYOUT_DERIVATION_MINIMUM_APP;
    if (
        manifest.min_app_version.major,
        manifest.min_app_version.minor,
        manifest.min_app_version.patch,
    ) < (major, minor, patch)
    {
        return None;
    }
    let serialized = serde_json::to_vec(document).ok()?;
    if serialized.len() > limit("documentBytes") {
        return None;
    }
    let map = object(document)?;
    let derivation = layout_derivation();
    let document_keys = derivation.get("documentKeys")?.as_array()?;
    for key in map.keys() {
        if !catalog_key_allowed(document_keys, key) {
            return None;
        }
    }
    if map.get("schema").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let surface = map.get("surface")?.as_str()?;
    if !contains_str(catalog_array("surfaces"), surface) {
        return None;
    }
    let (base_surface, base_version) = normalize_builtin_base(map.get("base")?, None)?; // Package-level self references are plugin refs and denied below.
    if base_surface != surface {
        return None;
    }
    let record = builtin_record(&base_surface, base_version)?;
    let manifest_platforms: Vec<String> = manifest
        .platforms
        .iter()
        .map(|platform| platform_name(*platform).to_owned())
        .collect();
    let base_platforms: Vec<String> = record
        .get("platforms")?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let effective_platforms: Vec<String> = if let Some(value) = map.get("platforms") {
        let list = value.as_array()?;
        if list.is_empty() || list.len() > catalog_array("platforms").len() {
            return None;
        }
        let mut seen = BTreeSet::new();
        let mut result = Vec::new();
        for entry in list {
            let name = entry.as_str()?;
            if !contains_str(catalog_array("platforms"), name)
                || !seen.insert(name.to_owned())
                || !manifest_platforms.iter().any(|platform| platform == name)
            {
                return None;
            }
            if base_platforms.iter().any(|platform| platform == name) {
                result.push(name.to_owned());
            }
        }
        result
    } else {
        manifest_platforms
            .iter()
            .filter(|platform| base_platforms.iter().any(|base| base == *platform))
            .cloned()
            .collect()
    };
    if effective_platforms.is_empty() {
        return None;
    }
    let adjustments = map.get("adjustments")?.as_array()?;
    if adjustments.len() > limit("layoutNodes") {
        return None;
    }
    let base_document = record.get("document")?;
    let mut breakpoints: Vec<Value> = base_document
        .get("breakpoints")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut roots = Vec::with_capacity(1 + breakpoints.len());
    roots.push(base_document.get("root")?.clone());
    for point in &breakpoints {
        roots.push(point.get("root")?.clone());
    }
    let base_regions: BTreeMap<String, Option<String>> =
        builtin_regions(record).into_iter().collect();
    let mut base_actions = BTreeMap::new();
    for root in &roots {
        collect_required_actions(root, &mut base_actions);
    }
    let mut prepared = Vec::new();
    let mut replacement_nodes = 0usize;
    for item in adjustments {
        let adjustment = object(item)?;
        let op = adjustment.get("op")?.as_str()?;
        let meta = derivation
            .get("adjustments")?
            .as_object()?
            .get(op)?
            .as_object()?;
        let required = meta.get("required")?.as_array()?;
        let optional = meta.get("optional")?.as_array()?;
        for key in required {
            if !adjustment.contains_key(key.as_str()?) {
                return None;
            }
        }
        for key in adjustment.keys() {
            if matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                || (!catalog_key_allowed(required, key) && !catalog_key_allowed(optional, key))
            {
                return None;
            }
        }
        let region = adjustment.get("region")?.as_str()?;
        region_id(&Value::String(region.to_owned()))?;
        let protected = base_regions.get(region)?;
        match op {
            "replace" => {
                let node = adjustment.get("node")?.clone();
                if let Some(action) = protected
                    && (node.get("type").and_then(Value::as_str) != Some("region")
                        || node.get("id").and_then(Value::as_str) != Some(region)
                        || node.get("requiredAction").and_then(Value::as_str)
                            != Some(action.as_str())
                        || node.get("hidden").and_then(Value::as_bool) == Some(true))
                {
                    return None;
                }
                let mut replacement_context = TreeContext {
                    count: replacement_nodes,
                    ids: BTreeSet::new(),
                    regions: BTreeSet::new(),
                };
                tree(&node, manifest, &mut replacement_context, 1)?;
                let mut replacement_regions = BTreeSet::new();
                collect_region_ids(&node, &mut replacement_regions);
                // M11 allowed `replace` sub-trees to add differently named legal regions; base-registered regions stay reserved even after hide/remove.
                if replacement_regions
                    .iter()
                    .any(|id| id != region && base_regions.contains_key(id))
                {
                    return None;
                }
                replacement_nodes = replacement_context.count;
                prepared.push(PreparedAdjustment::Replace {
                    region: region.to_owned(),
                    node,
                });
            }
            "hide" => {
                if protected.is_some() {
                    return None;
                }
                prepared.push(PreparedAdjustment::Hide {
                    region: region.to_owned(),
                });
            }
            "remove" => {
                if protected.is_some() {
                    return None;
                }
                prepared.push(PreparedAdjustment::Remove {
                    region: region.to_owned(),
                });
            }
            "move" => {
                let before = adjustment.get("before").and_then(Value::as_str);
                let after = adjustment.get("after").and_then(Value::as_str);
                if before.is_some() == after.is_some() {
                    return None;
                }
                let anchor = before.or(after)?;
                region_id(&Value::String(anchor.to_owned()))?;
                if anchor == region || !base_regions.contains_key(anchor) {
                    return None;
                }
                let (root_index, path) = locate_region(&roots, region)?;
                let target = node_at_path(&roots[root_index], &path)?;
                let mut ids = BTreeSet::new();
                collect_region_ids(target, &mut ids);
                if ids.contains(anchor) {
                    return None;
                }
                prepared.push(PreparedAdjustment::Move {
                    region: region.to_owned(),
                    anchor: anchor.to_owned(),
                    after: after.is_some(),
                });
            }
            _ => return None,
        }
    }
    for adjustment in prepared {
        match adjustment {
            PreparedAdjustment::Replace { region, node } => {
                let (root_index, path) = locate_region(&roots, &region)?;
                if !replace_at_path(&mut roots[root_index], &path, node) {
                    return None;
                }
            }
            PreparedAdjustment::Hide { region } => {
                let (root_index, path) = locate_region(&roots, &region)?;
                let node = node_at_path_mut(&mut roots[root_index], &path)?;
                if node.get("requiredAction").is_some() {
                    return None;
                }
                node.as_object_mut()?
                    .insert("hidden".to_owned(), Value::Bool(true));
            }
            PreparedAdjustment::Remove { region } => {
                let (root_index, path) = locate_region(&roots, &region)?;
                if path.is_empty() {
                    return None;
                }
                remove_at_path(&mut roots[root_index], &path)?;
            }
            PreparedAdjustment::Move {
                region,
                anchor,
                after,
            } => {
                let (root_index, path) = locate_region(&roots, &region)?;
                if path.is_empty() {
                    return None;
                }
                let moved = remove_at_path(&mut roots[root_index], &path)?;
                let (anchor_root, mut anchor_path) = locate_region(&roots, &anchor)?;
                if anchor_path.is_empty() {
                    return None;
                }
                if after {
                    *anchor_path.last_mut()? += 1;
                }
                if !insert_at_path(&mut roots[anchor_root], &anchor_path, moved) {
                    return None;
                }
            }
        }
    }
    let mut expanded_actions = BTreeMap::new();
    for root in &roots {
        collect_required_actions(root, &mut expanded_actions);
    }
    for (region, action) in &base_actions {
        if expanded_actions.get(region) != Some(action) {
            return None;
        }
    }
    for (index, point) in breakpoints.iter_mut().enumerate() {
        point
            .as_object_mut()?
            .insert("root".to_owned(), roots[index + 1].clone());
    }
    let mut expanded = Map::new();
    expanded.insert("schema".to_owned(), Value::from(1));
    expanded.insert("surface".to_owned(), Value::String(surface.to_owned()));
    expanded.insert("root".to_owned(), roots[0].clone());
    if !breakpoints.is_empty() {
        expanded.insert("breakpoints".to_owned(), Value::Array(breakpoints));
    }
    expanded.insert(
        "platforms".to_owned(),
        Value::Array(effective_platforms.into_iter().map(Value::String).collect()),
    );
    if let Some(capabilities) = map.get("capabilities") {
        expanded.insert("capabilities".to_owned(), capabilities.clone());
    }
    Some(Value::Object(expanded))
}

fn part_value(value: &str, spec: &Value) -> Option<()> {
    if value.is_empty()
        || value.len() > 384
        || value.contains("/*")
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" #.,%()+*/-".contains(&b))
    {
        return None;
    }
    let mut depth = 0;
    for (i, c) in value.char_indices() {
        if c == '(' {
            depth += 1;
            let function = value[..i]
                .trim_end()
                .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '-')
                .next()?;
            if depth > 5 || !contains_str(spec["functions"].as_array()?, function) {
                return None;
            }
        } else if c == ')' {
            depth -= 1;
            if depth < 0 {
                return None;
            }
        }
    }
    for token in value.split(|c: char| !c.is_ascii_alphanumeric() && c != '-') {
        if token.starts_with("--") && !contains_str(spec["tokens"].as_array()?, token) {
            return None;
        }
    }
    for token in value.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
        if ["fixed", "sticky", "inherit", "unset", "revert", "initial"]
            .iter()
            .any(|keyword| token.eq_ignore_ascii_case(keyword))
        {
            return None;
        }
    }
    (depth == 0).then_some(())
}

fn validate_presentation(value: &Value) -> Option<()> {
    let spec = &visual()["presentation"];
    let p = closed(value, &["rules"], &["navigation"])?;
    let rules = p["rules"].as_array()?;
    if rules.len() > 96 {
        return None;
    }
    let id = |v: &Value| {
        let s = v.as_str()?;
        (s.len() <= 64
            && s.as_bytes().first()?.is_ascii_alphabetic()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)))
        .then_some(())
    };
    for rule in rules {
        let r = closed(
            rule,
            &["part", "set"],
            &["node", "shape", "minWidth", "maxHeight"],
        )?;
        if !contains_str(spec["parts"].as_array()?, r["part"].as_str()?) {
            return None;
        }
        for k in ["node", "shape"] {
            if let Some(v) = r.get(k) {
                id(v)?;
            }
        }
        for k in ["minWidth", "maxHeight"] {
            if let Some(v) = r.get(k) {
                integer(v, 1, 10000)?;
            }
        }
        let props = object(&r["set"])?;
        if r["part"] == "node" && !r.contains_key("node") {
            return None;
        }
        if r["part"] == "surface"
            && (r.contains_key("node")
                || r.contains_key("shape")
                || props.keys().any(|k| k != "background" && k != "color"))
        {
            return None;
        }
        if props.len() > 24 {
            return None;
        }
        for (key, v) in props {
            if !contains_str(spec["properties"].as_array()?, key) {
                return None;
            }
            part_value(v.as_str()?, spec)?;
        }
    }
    if let Some(nav) = p.get("navigation") {
        let n = closed(
            nav,
            &["display", "input", "initial", "pages"],
            &["heading", "label", "step", "rows", "axis"],
        )?;
        if let Some(v) = n.get("axis")
            && !matches!(v.as_str()?, "rotate" | "horizontal" | "vertical")
        {
            return None;
        }
        id(&n["display"])?;
        id(&n["input"])?;
        if let Some(v) = n.get("heading") {
            id(v)?;
        }
        if let Some(v) = n.get("rows") {
            integer(v, 1, 12)?;
        }
        if let Some(v) = n.get("step") {
            number(v, 0.1, 3.)?;
        }
        if let Some(v) = n.get("label") {
            let s = v.as_str()?;
            if s.is_empty()
                || s.chars().count() > 12
                || !s
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == ' ' || ('一'..='鿿').contains(&c))
            {
                return None;
            }
        }
        let pages = object(&n["pages"])?;
        pages.get(n["initial"].as_str()?)?;
        for (name, page) in pages {
            if !contains_str(spec["pages"].as_array()?, name) {
                return None;
            }
            for (event, target) in object(page)? {
                if !contains_str(spec["events"].as_array()?, event) {
                    return None;
                }
                let t = target.as_str()?;
                if t != "back"
                    && !pages.contains_key(t)
                    && !(name == "queue" && event == "select" && t == "confirm")
                {
                    return None;
                }
            }
        }
    }
    Some(())
}

pub(crate) fn valid_stage_presentation(value: &Value) -> bool {
    validate_presentation(value).is_some()
}

pub(crate) fn valid_stage_style(node: &str, part: &str, property: &str, value: &str) -> bool {
    let spec = &visual()["presentation"];
    let valid_node = !node.is_empty()
        && node.len() <= 64
        && node.as_bytes()[0].is_ascii_alphabetic()
        && node
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    if !valid_node {
        return false;
    }
    let listed = |field: &str, entry: &str| {
        spec[field]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(entry)))
    };
    listed("parts", part) && listed("properties", property) && part_value(value, spec).is_some()
}

fn option_limit(name: &str) -> usize {
    visual()["options"]["limits"][name].as_u64().unwrap_or(0) as usize
}

fn option_step_tolerance() -> f64 {
    visual()["options"]["stepTolerance"]
        .as_f64()
        .unwrap_or(1e-9)
}

fn option_on_step(value: f64, origin: f64, step: f64) -> bool {
    let quotient = (value - origin) / step;
    (quotient - quotient.round()).abs() <= option_step_tolerance()
}

fn option_number_allowed(
    min: Option<f64>,
    max: Option<f64>,
    step: Option<f64>,
    value: f64,
) -> bool {
    value.is_finite()
        && min.is_none_or(|bound| value >= bound)
        && max.is_none_or(|bound| value <= bound)
        && step.is_none_or(|step| option_on_step(value, min.unwrap_or(0.0), step))
}

fn option_style_enum_value(property: &str, value: &str) -> bool {
    let rules = &visual()["options"]["styleEnumRules"];
    let Some(rule) = rules.get(property) else {
        return true;
    };
    let Some(kind) = rule["kind"].as_str() else {
        return false;
    };
    match kind {
        "values" => rule["values"]
            .as_array()
            .is_some_and(|values| contains_str(values, value)),
        "tokens" => {
            let tokens: Vec<&str> = value.split_whitespace().collect();
            let max = rule["maxTokens"].as_u64().unwrap_or(1) as usize;
            !tokens.is_empty()
                && tokens.len() <= max
                && rule["values"]
                    .as_array()
                    .is_some_and(|values| tokens.iter().all(|token| contains_str(values, token)))
        }
        "grid-line" => option_grid_line(value),
        "track-list" => option_track_list(value),
        "function-list" => option_function_list(value, rule),
        "place-items" => option_place_items(value),
        _ => false,
    }
}

fn option_grid_integer(text: &str, allow_negative: bool) -> bool {
    let digits = if allow_negative {
        text.strip_prefix('-').unwrap_or(text)
    } else {
        text
    };
    !digits.is_empty()
        && digits.bytes().all(|byte| byte.is_ascii_digit())
        && digits != "0"
        && (digits.len() == 1 || !digits.starts_with('0'))
}

fn option_grid_line(value: &str) -> bool {
    let sides: Vec<&str> = value.split('/').collect();
    if sides.is_empty() || sides.len() > 2 {
        return false;
    }
    sides.iter().all(|side| {
        let tokens: Vec<&str> = side.split_whitespace().collect();
        match tokens.as_slice() {
            [one] => *one == "auto" || option_grid_integer(one, true),
            [span, count] => *span == "span" && option_grid_integer(count, false),
            _ => false,
        }
    })
}

fn option_track_token(token: &str) -> bool {
    if matches!(token, "auto" | "min-content" | "max-content") {
        return true;
    }
    if let Some(inner) = token
        .strip_prefix("var(--")
        .and_then(|rest| rest.strip_suffix(')'))
    {
        return !inner.is_empty()
            && inner
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    }
    let bytes = token.as_bytes();
    let mut index = 0;
    let mut digits = 0;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
        digits += 1;
    }
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return false;
    }
    let unit = &token[index..];
    if unit.is_empty() {
        return token.parse::<f64>().is_ok_and(|value| value == 0.0);
    }
    matches!(
        unit,
        "fr" | "px" | "%" | "em" | "rem" | "vh" | "vw" | "vmin" | "vmax" | "ch"
    )
}

fn option_track_list(value: &str) -> bool {
    let tokens: Vec<&str> = value.split_whitespace().collect();
    if tokens.is_empty() || tokens.len() > 32 {
        return false;
    }
    if tokens
        .iter()
        .any(|token| matches!(*token, "none" | "subgrid" | "masonry"))
    {
        return tokens.len() == 1;
    }
    tokens.iter().all(|token| option_track_token(token))
}

fn option_decimal_literal(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut index = if matches!(bytes[0], b'+' | b'-') {
        1
    } else {
        0
    };
    let mut whole = 0;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
        whole += 1;
    }
    let mut fraction = 0;
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
            fraction += 1;
        }
        if fraction == 0 {
            return false;
        }
    }
    index == bytes.len() && (whole > 0 || fraction > 0)
}

fn option_function_argument(name: &str, argument: &str) -> bool {
    if name != "scale" {
        return false;
    }
    let parts: Vec<&str> = argument
        .split(|character: char| character == ',' || character.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect();
    !parts.is_empty() && parts.len() <= 2 && parts.iter().all(|part| option_decimal_literal(part))
}

fn option_function_list(value: &str, rule: &Value) -> bool {
    let Some(keywords) = rule["values"].as_array() else {
        return false;
    };
    let Some(functions) = rule["functions"].as_array() else {
        return false;
    };
    let bytes = value.as_bytes();
    let mut index = 0;
    let mut count = 0;
    while index < bytes.len() {
        while index < bytes.len() && (bytes[index].is_ascii_whitespace() || bytes[index] == b',') {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        let start = index;
        while index < bytes.len()
            && (bytes[index].is_ascii_alphanumeric()
                || bytes[index] == b'-'
                || bytes[index] == b'_')
        {
            index += 1;
        }
        if index == start {
            return false;
        }
        let name = &value[start..index];
        if index < bytes.len() && bytes[index] == b'(' {
            if !contains_str(functions, name) {
                return false;
            }
            let argument_start = index + 1;
            let mut depth = 1i32;
            index = argument_start;
            while index < bytes.len() && depth > 0 {
                if bytes[index] == b'(' {
                    depth += 1;
                } else if bytes[index] == b')' {
                    depth -= 1;
                }
                if depth > 0 {
                    index += 1;
                }
            }
            if depth != 0 {
                return false;
            }
            if !option_function_argument(name, &value[argument_start..index]) {
                return false;
            }
            index += 1;
        } else if !contains_str(keywords, name) {
            return false;
        }
        count += 1;
        if index < bytes.len() && !(bytes[index].is_ascii_whitespace() || bytes[index] == b',') {
            return false;
        }
    }
    count > 0
}

fn option_place_items_keyword(word: &str) -> bool {
    matches!(
        word,
        "normal"
            | "stretch"
            | "center"
            | "start"
            | "end"
            | "flex-start"
            | "flex-end"
            | "baseline"
            | "self-start"
            | "self-end"
            | "left"
            | "right"
    )
}

fn option_place_items_modified_keyword(word: &str) -> bool {
    matches!(
        word,
        "center"
            | "start"
            | "end"
            | "flex-start"
            | "flex-end"
            | "self-start"
            | "self-end"
            | "left"
            | "right"
    )
}

fn option_place_items(value: &str) -> bool {
    let tokens: Vec<&str> = value.split_whitespace().collect();
    if tokens.is_empty() || tokens.len() > 4 {
        return false;
    }
    let mut index = 0;
    let mut items = 0;
    while index < tokens.len() && items < 2 {
        if matches!(tokens[index], "safe" | "unsafe") {
            index += 1;
            if index >= tokens.len() || !option_place_items_modified_keyword(tokens[index]) {
                return false;
            }
        } else if !option_place_items_keyword(tokens[index]) {
            return false;
        }
        index += 1;
        items += 1;
    }
    items >= 1 && index == tokens.len()
}

fn option_scalar(value: &Value) -> Option<()> {
    match value {
        Value::Number(number) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .map(|_| ()),
        Value::Bool(_) => Some(()),
        Value::String(text) => {
            let length = text.encode_utf16().count();
            (length <= 160
                && !text.chars().any(char::is_control)
                && !text.contains("://")
                && !text.contains("..")
                && !text
                    .chars()
                    .any(|character| matches!(character, '\\' | '/' | ':' | '<' | '>' | '{' | '}')))
            .then_some(())
        }
        _ => None,
    }
}

fn option_param_key(value: &Value) -> Option<String> {
    let key = value.as_str()?;
    if !local_id(key) {
        return None;
    }
    let lower = key.to_ascii_lowercase();
    let sensitive: Vec<&str> = catalog_array("sensitiveTokens")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    if sensitive.iter().any(|token| lower.contains(token)) {
        return None;
    }
    Some(key.to_owned())
}

fn option_instance_path(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    if text.is_empty()
        || text.encode_utf16().count() > option_limit("pathLength")
        || text.contains('\0')
        || text.contains('|')
    {
        return None;
    }
    let segments: Vec<&str> = text.split('/').collect();
    if segments.is_empty() || segments.len() > option_limit("pathSegments") {
        return None;
    }
    for segment in &segments {
        region_id_str(segment)?;
    }
    Some(text.to_owned())
}

fn option_layout_target(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    if text.encode_utf16().count() > 160 {
        return None;
    }
    let surface = text.strip_prefix("layout:")?;
    contains_str(catalog_array("surfaces"), surface).then(|| text.to_owned())
}

#[derive(Clone)]
struct OptionBinding {
    kind: String,
    target: String,
    instance_path: String,
    contribution_ref: String,
    param: Option<String>,
    part: Option<String>,
    property: Option<String>,
    region: Option<String>,
}

#[derive(Clone)]
struct OptionDecl {
    id: String,
    kind: String,
    default: Option<Value>,
    min: Option<f64>,
    max: Option<f64>,
    step: Option<f64>,
    values: Vec<String>,
    max_length: Option<usize>,
    platforms: Vec<String>,
    when: Option<(String, Value)>,
    bindings: Vec<OptionBinding>,
}

fn parse_option_binding(value: &Value, manifest: &ExecutableManifest) -> Option<OptionBinding> {
    let raw = object(value)?;
    let kind = raw.get("type")?.as_str()?;
    if !contains_str(visual()["options"]["targetTypes"].as_array()?, kind) {
        return None;
    }
    let (required, categories): (Vec<&str>, Vec<&str>) = match kind {
        "component" => (
            vec!["type", "target", "instancePath", "contributionRef", "param"],
            vec!["widgets"],
        ),
        "effect" => (
            vec!["type", "target", "instancePath", "contributionRef", "param"],
            vec!["effects"],
        ),
        "style" => (
            vec![
                "type",
                "target",
                "instancePath",
                "contributionRef",
                "part",
                "property",
            ],
            vec!["layouts"],
        ),
        _ => (
            vec![
                "type",
                "target",
                "instancePath",
                "contributionRef",
                "region",
            ],
            vec!["layouts"],
        ),
    };
    let map = closed(value, &required, &[])?;
    let target = option_layout_target(&map["target"])?;
    let instance_path = option_instance_path(&map["instancePath"])?;
    validate_ref(manifest, &map["contributionRef"], &categories, false)?;
    let contribution_ref = map["contributionRef"].as_str()?.to_owned();
    match kind {
        "component" | "effect" => {
            let param = option_param_key(&map["param"])?;
            Some(OptionBinding {
                kind: kind.to_owned(),
                target,
                instance_path,
                contribution_ref,
                param: Some(param),
                part: None,
                property: None,
                region: None,
            })
        }
        "style" => {
            let part = map["part"].as_str()?;
            if !contains_str(visual()["presentation"]["parts"].as_array()?, part) {
                return None;
            }
            let property = map["property"].as_str()?;
            if !contains_str(visual()["presentation"]["properties"].as_array()?, property) {
                return None;
            }
            Some(OptionBinding {
                kind: kind.to_owned(),
                target,
                instance_path,
                contribution_ref,
                param: None,
                part: Some(part.to_owned()),
                property: Some(property.to_owned()),
                region: None,
            })
        }
        _ => {
            let region = region_id(&map["region"])?.to_owned();
            Some(OptionBinding {
                kind: kind.to_owned(),
                target,
                instance_path,
                contribution_ref,
                param: None,
                part: None,
                property: None,
                region: Some(region),
            })
        }
    }
}

fn parse_option_decl(
    value: &Value,
    manifest: &ExecutableManifest,
    preset_platforms: &[&str],
) -> Option<OptionDecl> {
    let map = closed(
        value,
        &["id", "type", "label", "bindings"],
        &[
            "default",
            "min",
            "max",
            "step",
            "unit",
            "values",
            "valueLabels",
            "maxLength",
            "group",
            "order",
            "advanced",
            "platforms",
            "when",
        ],
    )?;
    let id = option_param_key(&map["id"])?;
    let kind = map["type"].as_str()?;
    if !contains_str(catalog_array("paramTypes"), kind) {
        return None;
    }
    text(&map["label"], option_limit("labelLength"), 1)?;
    let forbidden = |keys: &[&str]| -> Option<()> {
        keys.iter().all(|key| !map.contains_key(*key)).then_some(())
    };
    let mut min = None;
    let mut max = None;
    let mut step = None;
    let default = map.get("default").cloned();
    let mut values = Vec::new();
    let mut max_length = None;
    match kind {
        "number" => {
            forbidden(&["values", "valueLabels", "maxLength"])?;
            min = match map.get("min") {
                Some(value) => Some(number(value, -1e9, 1e9)?),
                None => None,
            };
            max = match map.get("max") {
                Some(value) => Some(number(value, -1e9, 1e9)?),
                None => None,
            };
            if min.is_some() && max.is_some() && min > max {
                return None;
            }
            if let Some(value) = map.get("step") {
                step = Some(number(value, 1e-9, 1e9)?);
            }
            if let Some(unit) = map.get("unit")
                && !contains_str(catalog_array("paramUnits"), unit.as_str()?)
            {
                return None;
            }
            if let Some(value) = map.get("default") {
                let number_value = number(value, -1e9, 1e9)?;
                if !option_number_allowed(min, max, step, number_value) {
                    return None;
                }
            }
        }
        "color" => {
            forbidden(&[
                "min",
                "max",
                "step",
                "unit",
                "values",
                "valueLabels",
                "maxLength",
            ])?;
            if let Some(value) = map.get("default") {
                color(value)?;
            }
        }
        "boolean" => {
            forbidden(&[
                "min",
                "max",
                "step",
                "unit",
                "values",
                "valueLabels",
                "maxLength",
            ])?;
            if let Some(value) = map.get("default") {
                boolean(value)?;
            }
        }
        "enum" => {
            forbidden(&["min", "max", "step", "unit", "maxLength"])?;
            let list = map.get("values")?.as_array()?;
            if list.is_empty() || list.len() > 32 {
                return None;
            }
            for entry in list {
                let item = text(entry, 64, 1)?.to_owned();
                if values.contains(&item) {
                    return None;
                }
                values.push(item);
            }
            if let Some(value) = map.get("default") {
                let fallback = text(value, 64, 1)?;
                if !values.iter().any(|item| item == fallback) {
                    return None;
                }
            }
            if let Some(labels) = map.get("valueLabels") {
                let labels = object(labels)?;
                if labels.len() > option_limit("valueLabels") {
                    return None;
                }
                for (key, label) in labels {
                    if key == "__proto__"
                        || key == "constructor"
                        || key == "prototype"
                        || !values.iter().any(|item| item == key)
                    {
                        return None;
                    }
                    text(label, option_limit("labelLength"), 1)?;
                }
            }
        }
        _ => {
            forbidden(&["min", "max", "step", "unit", "values", "valueLabels"])?;
            let maximum = match map.get("maxLength") {
                Some(value) => integer(value, 1, 4096)? as usize,
                None => 4096,
            };
            max_length = Some(maximum);
            if let Some(value) = map.get("default") {
                text(value, maximum, 0)?;
            }
        }
    }
    if let Some(group) = map.get("group") {
        text(group, option_limit("groupLength"), 1)?;
    }
    if let Some(order) = map.get("order") {
        number(order, -10000.0, 10000.0)?;
    }
    if let Some(advanced) = map.get("advanced") {
        boolean(advanced)?;
    }
    let mut platforms: Vec<String> = preset_platforms
        .iter()
        .map(|platform| (*platform).to_owned())
        .collect();
    if let Some(value) = map.get("platforms") {
        let list = value.as_array()?;
        if list.is_empty() || list.len() > catalog_array("platforms").len() {
            return None;
        }
        let mut seen = BTreeSet::new();
        let mut result = Vec::new();
        for entry in list {
            let name = entry.as_str()?;
            if !contains_str(catalog_array("platforms"), name)
                || !seen.insert(name.to_owned())
                || !preset_platforms.contains(&name)
            {
                return None;
            }
            result.push(name.to_owned());
        }
        platforms = result;
    }
    let when = match map.get("when") {
        Some(value) => {
            let condition = closed(value, &["option", "equals"], &[])?;
            let option = condition["option"].as_str()?;
            if !local_id(option) {
                return None;
            }
            option_scalar(&condition["equals"])?;
            Some((option.to_owned(), condition["equals"].clone()))
        }
        None => None,
    };
    let raw_bindings = map.get("bindings")?.as_array()?;
    if raw_bindings.is_empty() || raw_bindings.len() > option_limit("bindings") {
        return None;
    }
    let mut bindings = Vec::new();
    for entry in raw_bindings {
        bindings.push(parse_option_binding(entry, manifest)?);
    }
    for binding in &bindings {
        if binding.kind == "style" {
            let part = binding.part.as_deref()?;
            let property = binding.property.as_deref()?;
            if part == "surface" && property != "background" && property != "color" {
                return None;
            }
            let style_kind = visual()["options"]["styleKinds"].get(property)?.as_str()?;
            match style_kind {
                "color" | "number" | "enum" => {
                    if kind != style_kind {
                        return None;
                    }
                }
                _ => return None,
            }
            if style_kind == "enum" {
                for value in &values {
                    part_value(value, &visual()["presentation"])?;
                    if !option_style_enum_value(property, value) {
                        return None;
                    }
                }
                if let Some(value) = &default {
                    let value = value.as_str()?;
                    part_value(value, &visual()["presentation"])?;
                    if !option_style_enum_value(property, value) {
                        return None;
                    }
                }
            }
        }
        if binding.kind == "region" && kind != "boolean" {
            return None;
        }
    }
    Some(OptionDecl {
        id,
        kind: kind.to_owned(),
        default,
        min,
        max,
        step,
        values,
        max_length,
        platforms,
        when,
        bindings,
    })
}

fn option_accepts(decl: &OptionDecl, value: &Value) -> bool {
    if option_scalar(value).is_none() {
        return false;
    }
    match decl.kind.as_str() {
        "number" => {
            let Some(number_value) = value.as_f64() else {
                return false;
            };
            option_number_allowed(decl.min, decl.max, decl.step, number_value)
        }
        "boolean" => value.is_boolean(),
        "color" => value
            .as_str()
            .is_some_and(|text| color(&Value::String(text.to_owned())).is_some()),
        "enum" => value
            .as_str()
            .is_some_and(|text| decl.values.iter().any(|item| item == text)),
        _ => value
            .as_str()
            .is_some_and(|text| text.encode_utf16().count() <= decl.max_length.unwrap_or(4096)),
    }
}

fn param_accepts(param: &Param, value: &Value) -> bool {
    match param.kind.as_str() {
        "number" => {
            let Some(number_value) = value.as_f64() else {
                return false;
            };
            option_number_allowed(param.min, param.max, param.step, number_value)
        }
        "color" => value
            .as_str()
            .is_some_and(|text| color(&Value::String(text.to_owned())).is_some()),
        "boolean" => value.is_boolean(),
        "enum" => value
            .as_str()
            .is_some_and(|text| param.values.iter().any(|item| item == text)),
        _ => value
            .as_str()
            .is_some_and(|text| text.encode_utf16().count() <= param.max_length.unwrap_or(4096)),
    }
}

fn option_param_matches(decl: &OptionDecl, param: &Param) -> bool {
    if decl.kind != param.kind {
        return false;
    }
    if decl.kind == "number" {
        if param.min.is_some() && decl.min.is_none_or(|value| value < param.min.unwrap()) {
            return false;
        }
        if param.max.is_some() && decl.max.is_none_or(|value| value > param.max.unwrap()) {
            return false;
        }
        if let Some(target_step) = param.step {
            let Some(option_step) = decl.step else {
                return false;
            };
            let target_origin = param.min.unwrap_or(0.0);
            if !option_on_step(decl.min.unwrap_or(0.0), target_origin, target_step) {
                return false;
            }
            if !option_on_step(option_step, 0.0, target_step) {
                return false;
            }
        }
    }
    if decl.kind == "enum"
        && !decl
            .values
            .iter()
            .all(|value| param.values.iter().any(|item| item == value))
    {
        return false;
    }
    if decl.kind == "string" {
        let maximum = decl.max_length.unwrap_or(4096);
        if maximum > param.max_length.unwrap_or(4096) {
            return false;
        }
    }
    decl.default
        .as_ref()
        .is_none_or(|value| param_accepts(param, value))
}

fn option_write_key(binding: &OptionBinding) -> String {
    match binding.kind.as_str() {
        "component" | "effect" => format!(
            "{}:{}:{}:{}:{}",
            binding.kind,
            binding.target,
            binding.instance_path,
            binding.contribution_ref,
            binding.param.as_deref().unwrap_or_default()
        ),
        "style" => format!(
            "style:{}:{}:{}:{}:{}",
            binding.target,
            binding.instance_path,
            binding.contribution_ref,
            binding.part.as_deref().unwrap_or_default(),
            binding.property.as_deref().unwrap_or_default()
        ),
        _ => format!(
            "region:{}:{}:{}:{}",
            binding.target,
            binding.instance_path,
            binding.contribution_ref,
            binding.region.as_deref().unwrap_or_default()
        ),
    }
}

fn option_cycle(
    states: &mut BTreeMap<String, u8>,
    decls: &[OptionDecl],
    by_id: &BTreeMap<String, usize>,
    id: &str,
) -> Option<()> {
    match states.get(id).copied() {
        Some(1) => return None,
        Some(2) => return Some(()),
        _ => {}
    }
    let index = *by_id.get(id)?;
    states.insert(id.to_owned(), 1);
    if let Some((next, _)) = &decls[index].when {
        option_cycle(states, decls, by_id, next)?;
    }
    states.insert(id.to_owned(), 2);
    Some(())
}

fn parse_options(
    manifest: &ExecutableManifest,
    document: &Value,
    platforms: &[&str],
) -> Option<Vec<OptionDecl>> {
    let raw = document.get("options")?;
    let list = raw.as_array()?;
    if list.is_empty() || list.len() > option_limit("options") {
        return None;
    }
    let mut decls = Vec::new();
    let mut by_id = BTreeMap::new();
    for entry in list {
        let decl = parse_option_decl(entry, manifest, platforms)?;
        if by_id.insert(decl.id.clone(), decls.len()).is_some() {
            return None;
        }
        decls.push(decl);
    }
    for decl in &decls {
        if let Some((target_id, value)) = &decl.when {
            let index = *by_id.get(target_id)?;
            if index == *by_id.get(&decl.id)? {
                return None;
            }
            if !option_accepts(&decls[index], value) {
                return None;
            }
        }
    }
    let mut states = BTreeMap::new();
    for decl in &decls {
        option_cycle(&mut states, &decls, &by_id, &decl.id)?;
    }
    let mut writes = BTreeSet::new();
    for decl in &decls {
        for binding in &decl.bindings {
            if !writes.insert(option_write_key(binding)) {
                return None;
            }
        }
    }
    Some(decls)
}

fn preset_merged_for_platform(
    document: &Value,
    platform: &str,
) -> Option<(Option<String>, BTreeMap<String, String>)> {
    let map = object(document)?;
    let mut layout = map.get("layout").and_then(Value::as_str).map(str::to_owned);
    let mut bindings = BTreeMap::new();
    let collect = |value: Option<&Value>, bindings: &mut BTreeMap<String, String>| {
        if let Some(map) = value.and_then(Value::as_object) {
            for (region, reference) in map {
                if let Some(text) = reference.as_str() {
                    bindings.insert(region.clone(), text.to_owned());
                }
            }
        }
    };
    collect(map.get("bindings"), &mut bindings);
    if let Some(variants) = map.get("variants").and_then(Value::as_array)
        && let Some(variant) = variants.iter().find(|variant| {
            variant
                .get("platforms")
                .and_then(Value::as_array)
                .is_some_and(|platforms| {
                    platforms
                        .iter()
                        .any(|value| value.as_str() == Some(platform))
                })
        })
    {
        if let Some(value) = variant.get("layout").and_then(Value::as_str) {
            layout = Some(value.to_owned());
        }
        collect(variant.get("bindings"), &mut bindings);
    }
    Some((layout, bindings))
}

struct OptionLayoutIndex {
    regions: Vec<(String, String, Value)>,
    components: Vec<(String, String)>,
    nodes: BTreeSet<String>,
    root_path: Option<String>,
}

fn option_index_layout(document: &Value) -> Option<OptionLayoutIndex> {
    fn walk(value: &Value, parent: &[String], index: &mut OptionLayoutIndex) -> Option<()> {
        let node = object(value)?;
        let id = node
            .get("id")
            .and_then(Value::as_str)
            .filter(|text| region_id_str(text).is_some());
        let mut segments = parent.to_vec();
        if let Some(id) = id {
            segments.push(id.to_owned());
        }
        let path = segments.join("/");
        if id.is_some() {
            index.nodes.insert(path.clone());
            if parent.is_empty() && index.root_path.is_none() {
                index.root_path = Some(path.clone());
            }
        }
        match node.get("type").and_then(Value::as_str)? {
            "region" => {
                if let Some(id) = id {
                    index.regions.push((id.to_owned(), path, value.clone()));
                }
                return Some(());
            }
            "component" | "widget" => {
                if id.is_some()
                    && let Some(reference) = node.get("ref").and_then(Value::as_str)
                {
                    index.components.push((reference.to_owned(), path));
                }
                return Some(());
            }
            _ => {}
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            for child in children {
                walk(child, &segments, index)?;
            }
        }
        Some(())
    }
    let mut index = OptionLayoutIndex {
        regions: Vec::new(),
        components: Vec::new(),
        nodes: BTreeSet::new(),
        root_path: None,
    };
    walk(document.get("root")?, &[], &mut index)?;
    if let Some(breakpoints) = document.get("breakpoints").and_then(Value::as_array) {
        for point in breakpoints {
            if let Some(root) = point.get("root") {
                walk(root, &[], &mut index)?;
            }
        }
    }
    Some(index)
}

fn validate_preset_option_targets(
    manifest: &ExecutableManifest,
    preset: &Value,
    platforms: &[&str],
    layout_docs: &BTreeMap<String, Value>,
    widget_docs: &BTreeMap<String, Value>,
    effect_docs: &BTreeMap<String, Value>,
) -> Option<()> {
    if preset.get("options").is_none() {
        return Some(());
    }
    let decls = parse_options(manifest, preset, platforms)?;
    for decl in &decls {
        for binding in &decl.bindings {
            for platform in &decl.platforms {
                let (layout_ref, bindings) = preset_merged_for_platform(preset, platform)?;
                let layout_ref = layout_ref?;
                let parts: Vec<&str> = layout_ref.split('/').collect();
                if parts.len() != 3
                    || parts[0] != manifest.id
                    || parts[1] != "layouts"
                    || !local_id(parts[2])
                {
                    return None;
                }
                let layout_doc = layout_docs.get(parts[2])?;
                let surface = layout_doc.get("surface")?.as_str()?;
                if binding.target != format!("layout:{surface}") {
                    return None;
                }
                let index = option_index_layout(layout_doc)?;
                match binding.kind.as_str() {
                    "component" | "effect" => {
                        if binding.contribution_ref == layout_ref
                            || !binding
                                .contribution_ref
                                .starts_with(&format!("{}/", manifest.id))
                        {
                            return None;
                        }
                        let mut matches = 0usize;
                        for (reference, path) in &index.components {
                            if path.as_str() == binding.instance_path
                                && reference.as_str() == binding.contribution_ref
                            {
                                matches += 1;
                            }
                        }
                        for (region, path, _) in &index.regions {
                            if path.as_str() == binding.instance_path
                                && bindings.get(region.as_str()).map(String::as_str)
                                    == Some(binding.contribution_ref.as_str())
                            {
                                matches += 1;
                            }
                        }
                        if matches != 1 {
                            return None;
                        }
                        let ref_parts: Vec<&str> = binding.contribution_ref.split('/').collect();
                        let expected_category = if binding.kind == "component" {
                            "widgets"
                        } else {
                            "effects"
                        };
                        if ref_parts.len() != 3
                            || ref_parts[0] != manifest.id
                            || ref_parts[1] != expected_category
                        {
                            return None;
                        }
                        let target_doc = if binding.kind == "component" {
                            widget_docs.get(ref_parts[2])?
                        } else {
                            effect_docs.get(ref_parts[2])?
                        };
                        let params = parse_params(target_doc.get("params"))?;
                        let param = binding.param.as_deref()?;
                        let target = params.get(param)?;
                        if !option_param_matches(decl, target) {
                            return None;
                        }
                    }
                    "style" => {
                        if binding.contribution_ref != layout_ref
                            || !index.nodes.contains(&binding.instance_path)
                        {
                            return None;
                        }
                        if binding.part.as_deref() == Some("surface")
                            && (binding.property.as_deref() != Some("background")
                                && binding.property.as_deref() != Some("color")
                                || index.root_path.as_deref()
                                    != Some(binding.instance_path.as_str()))
                        {
                            return None;
                        }
                    }
                    _ => {
                        if binding.contribution_ref != layout_ref {
                            return None;
                        }
                        let region = binding.region.as_deref()?;
                        let mut regs: Vec<&Value> = Vec::new();
                        for (id, path, node) in &index.regions {
                            if path.as_str() == binding.instance_path && id.as_str() == region {
                                regs.push(node);
                            }
                        }
                        if regs.len() != 1 {
                            return None;
                        }
                        let node = regs[0];
                        if node.get("optional") != Some(&Value::Bool(true))
                            || node.get("requiredAction").is_some()
                            || node.get("hidden") == Some(&Value::Bool(true))
                        {
                            return None;
                        }
                    }
                }
            }
        }
    }
    Some(())
}

fn validate_document(
    manifest: &ExecutableManifest,
    category: &str,
    document: &Value,
) -> Option<()> {
    if !contains_str(catalog_array("categories"), category) {
        return None;
    }
    let serialized = serde_json::to_vec(document).ok()?;
    if serialized.len() > limit("documentBytes") {
        return None;
    }
    let base_optional = ["capabilities", "platforms"];
    let (required, mut optional) = match category {
        "effects" => (
            vec!["schema", "match", "driver", "tracks"],
            vec![
                "params", "nodes", "paths", "masks", "states", "gestures", "fallback", "drawing",
            ],
        ),
        "widgets" => (
            vec!["schema", "accessibleName", "root"],
            vec![
                "surface",
                "surfaces",
                "regions",
                "minSize",
                "idealSize",
                "focusable",
                "params",
                "gestures",
            ],
        ),
        "layouts" => (
            vec!["schema", "surface", "root"],
            vec!["breakpoints", "presentation"],
        ),
        _ => (
            vec!["schema"],
            vec!["layout", "bindings", "params", "variants", "options"],
        ),
    };
    optional.extend(base_optional);
    let map = closed(document, &required, &optional)?;
    if map.get("schema").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let platforms = effective_platforms(manifest, document)?;
    let mut required_capabilities = BTreeSet::new();
    let (declared_capabilities, declares_capabilities) = parse_capabilities(document, &platforms)?;
    match category {
        "effects" => {
            required_capabilities.insert("visual.keyframes".to_owned());
            let match_map = closed(&map["match"], &["role"], &["intent", "surface", "region"])?;
            let role = match_map["role"].as_str()?;
            if !contains(&visual()["roles"], role) {
                return None;
            }
            if let Some(intent) = match_map.get("intent")
                && !choice(intent, catalog_array("intents"))
            {
                return None;
            }
            if let Some(surface) = match_map.get("surface")
                && !choice(surface, catalog_array("surfaces"))
            {
                return None;
            }
            if let Some(region) = match_map.get("region") {
                region_id(region)?;
            }
            let driver = map["driver"].as_str()?;
            if !contains_str(catalog_array("drivers"), driver) {
                return None;
            }
            required_capabilities.insert(input_capability(driver)?.to_owned());
            if let Some(fallback) = map.get("fallback")
                && !matches!(fallback.as_str(), Some("host" | "none"))
            {
                return None;
            }
            let param_defs = parse_params(map.get("params"))?;
            let node_ids = nodes(map.get("nodes"), &param_defs, &mut required_capabilities)?;
            let path_ids = paths(map.get("paths"))?;
            if !path_ids.is_empty() {
                required_capabilities.insert("visual.paths".to_owned());
            }
            drawing(map.get("drawing"), &path_ids, &mut required_capabilities)?;
            let mask_ids = masks(map.get("masks"), &path_ids)?;
            if !mask_ids.is_empty() {
                required_capabilities.insert("visual.masks".to_owned());
            }
            states(map.get("states"), &mut required_capabilities)?;
            tracks(
                &map["tracks"],
                &mut required_capabilities,
                &node_ids,
                &path_ids,
                &mask_ids,
            )?;
            gestures(
                map.get("gestures"),
                manifest,
                &platforms,
                &mut required_capabilities,
            )?;
        }
        "widgets" => {
            required_capabilities.insert("visual.widgets".to_owned());
            required_capabilities.insert("visual.layout".to_owned());
            let mut surfaces = Vec::new();
            if let Some(surface) = map.get("surface") {
                let surface = surface.as_str()?;
                if !contains_str(catalog_array("surfaces"), surface) {
                    return None;
                }
                surfaces.push(surface);
            }
            if let Some(value) = map.get("surfaces") {
                let list = value.as_array()?;
                if list.is_empty() || list.len() > catalog_array("surfaces").len() {
                    return None;
                }
                let mut seen = BTreeSet::new();
                for entry in list {
                    let surface = entry.as_str()?;
                    if !contains_str(catalog_array("surfaces"), surface)
                        || !seen.insert(surface.to_owned())
                    {
                        return None;
                    }
                    surfaces.push(surface);
                }
            }
            if surfaces.is_empty() {
                return None;
            }
            let unique: BTreeSet<&str> = surfaces.iter().copied().collect();
            if unique.len() != surfaces.len() {
                return None;
            }
            if let Some(value) = map.get("regions") {
                let list = value.as_array()?;
                if list.is_empty() || list.len() > 16 {
                    return None;
                }
                let mut seen = BTreeSet::new();
                for entry in list {
                    let region = region_id(entry)?;
                    if !seen.insert(region.to_owned()) {
                        return None;
                    }
                }
            }
            let size = |value: &Value| -> Option<(i64, i64)> {
                let map = closed(value, &["width", "height"], &[])?;
                Some((
                    integer(&map["width"], 1, 4096)?,
                    integer(&map["height"], 1, 4096)?,
                ))
            };
            let min = match map.get("minSize") {
                Some(value) => Some(size(value)?),
                None => None,
            };
            let ideal = match map.get("idealSize") {
                Some(value) => Some(size(value)?),
                None => None,
            };
            if let (Some(min), Some(ideal)) = (min, ideal)
                && (ideal.0 < min.0 || ideal.1 < min.1)
            {
                return None;
            }
            if let Some(value) = map.get("focusable") {
                boolean(value)?;
            }
            text(&map["accessibleName"], 160, 1)?;
            parse_params(map.get("params"))?;
            let mut context = TreeContext {
                count: 0,
                ids: BTreeSet::new(),
                regions: BTreeSet::new(),
            };
            tree(&map["root"], manifest, &mut context, 1)?;
            gestures(
                map.get("gestures"),
                manifest,
                &platforms,
                &mut required_capabilities,
            )?;
        }
        "layouts" => {
            required_capabilities.insert("visual.layout".to_owned());
            if let Some(v) = map.get("presentation") {
                validate_presentation(v)?;
                if v.pointer("/navigation/pages/queue").is_some() {
                    let request = manifest
                        .permissions
                        .iter()
                        .find(|item| item.name == "player.control" && item.required)?;
                    if let Some(allowed) = request.platforms.as_ref()
                        && !platforms.iter().all(|platform| {
                            allowed.iter().any(|item| platform_name(*item) == *platform)
                        })
                    {
                        return None;
                    }
                }
            }
            let surface = map["surface"].as_str()?;
            if !contains_str(catalog_array("surfaces"), surface) {
                return None;
            }
            let strict = visual()["layoutDerivation"]["strictSurfacePlatforms"]
                .as_array()
                .is_some_and(|list| contains_str(list, surface));
            if strict && let Some(record) = builtin_record(surface, 1) {
                let allowed = record.get("platforms")?.as_array()?;
                if !platforms
                    .iter()
                    .all(|platform| contains_str(allowed, platform))
                {
                    return None;
                }
            }
            let mut context = TreeContext {
                count: 0,
                ids: BTreeSet::new(),
                regions: BTreeSet::new(),
            };
            tree(&map["root"], manifest, &mut context, 1)?;
            if let Some(value) = map.get("breakpoints") {
                let list = value.as_array()?;
                if list.is_empty() || list.len() > limit("breakpoints") {
                    return None;
                }
                let mut seen = BTreeSet::new();
                for entry in list {
                    let point = closed(entry, &["minWidth", "root"], &["maxWidth"])?;
                    let min_width = integer(&point["minWidth"], 0, 10000)?;
                    if !seen.insert(min_width) {
                        return None;
                    }
                    if let Some(max_width) = point.get("maxWidth") {
                        integer(max_width, min_width, 10000)?;
                    }
                    tree(&point["root"], manifest, &mut context, 1)?;
                }
            }
        }
        _ => {
            required_capabilities.insert("visual.presets".to_owned());
            let mut has_selection = false;
            if let Some(layout) = map.get("layout") {
                validate_ref(manifest, layout, &["layouts"], false)?;
                has_selection = true;
            }
            let validate_bindings = |value: &Value| -> Option<bool> {
                let bindings = object(value)?;
                if bindings.len() > limit("presetEntries") {
                    return None;
                }
                for (region, reference) in bindings {
                    region_id(&Value::String(region.clone()))?;
                    validate_ref(manifest, reference, &["effects", "widgets"], true)?;
                }
                Some(!bindings.is_empty())
            };
            if let Some(bindings) = map.get("bindings")
                && validate_bindings(bindings)?
            {
                has_selection = true;
            }
            if let Some(params) = map.get("params") {
                scalar_map(params, limit("presetEntries"))?;
            }
            if let Some(value) = map.get("variants") {
                let list = value.as_array()?;
                if list.is_empty() || list.len() > limit("variants") {
                    return None;
                }
                for entry in list {
                    let variant = closed(entry, &["platforms"], &["layout", "bindings", "params"])?;
                    let platforms_list = variant["platforms"].as_array()?;
                    if platforms_list.is_empty()
                        || platforms_list.len() > catalog_array("platforms").len()
                    {
                        return None;
                    }
                    let mut seen = BTreeSet::new();
                    for platform in platforms_list {
                        let name = platform.as_str()?;
                        if !contains_str(catalog_array("platforms"), name)
                            || !seen.insert(name.to_owned())
                            || !manifest
                                .platforms
                                .iter()
                                .any(|item| platform_name(*item) == name)
                        {
                            return None;
                        }
                    }
                    let mut variant_selection = false;
                    if let Some(layout) = variant.get("layout") {
                        validate_ref(manifest, layout, &["layouts"], false)?;
                        variant_selection = true;
                    }
                    if let Some(bindings) = variant.get("bindings")
                        && validate_bindings(bindings)?
                    {
                        variant_selection = true;
                    }
                    if let Some(params) = variant.get("params") {
                        scalar_map(params, limit("presetEntries"))?;
                        variant_selection = true;
                    }
                    if !variant_selection {
                        return None;
                    }
                    has_selection = true;
                }
            }
            if !has_selection {
                return None;
            }
            if map.get("options").is_some() {
                let (major, minor, patch) = OPTIONS_MINIMUM_APP;
                if (
                    manifest.min_app_version.major,
                    manifest.min_app_version.minor,
                    manifest.min_app_version.patch,
                ) < (major, minor, patch)
                {
                    return None;
                }
                parse_options(manifest, document, &platforms)?;
            }
        }
    }
    let capabilities = catalog_object("capabilities");
    let unsupported = catalog_array("unsupportedCapabilities");
    for name in &required_capabilities {
        let supported = capabilities.get(name).and_then(Value::as_array)?;
        if contains_str(unsupported, name)
            || !platforms.iter().all(|platform| {
                supported
                    .iter()
                    .any(|item| item.as_str() == Some(*platform))
            })
        {
            return None;
        }
    }
    if declares_capabilities {
        require_capabilities(&declared_capabilities, &required_capabilities)?;
    }
    Some(())
}

fn visual_entry_path(category: &str, path: &str) -> bool {
    let prefix = format!("{category}/");
    path.len() > prefix.len() + 5
        && path.len() <= 240
        && path.starts_with(&prefix)
        && path.ends_with(".json")
        && package_path(path)
}

#[derive(Clone, Copy)]
struct ExpandedSize {
    nodes: usize,
    depth: usize,
}

struct VisualExpander<'a> {
    manifest_id: &'a str,
    widget_roots: &'a BTreeMap<String, Value>,
    states: HashMap<String, u8>,
    metrics: HashMap<String, ExpandedSize>,
    max_depth: usize,
    max_nodes: usize,
    node_cap: usize,
    depth_cap: usize,
}

impl<'a> VisualExpander<'a> {
    fn new(manifest_id: &'a str, widget_roots: &'a BTreeMap<String, Value>) -> Self {
        let max_depth = limit("depth");
        let max_nodes = limit("layoutNodes");
        Self {
            manifest_id,
            widget_roots,
            states: HashMap::new(),
            metrics: HashMap::new(),
            max_depth,
            max_nodes,
            node_cap: max_nodes + 1,
            depth_cap: max_depth + 1,
        }
    }

    fn measure_node(&mut self, value: &Value) -> Option<ExpandedSize> {
        let raw = object(value)?;
        let kind = raw.get("type")?.as_str()?;
        if kind == "component" || kind == "widget" {
            let reference = raw.get("ref")?.as_str()?;
            let parts: Vec<&str> = reference.split('/').collect();
            if parts.len() == 3 && parts[0] == self.manifest_id && parts[1] == "widgets" {
                let target = self.measure_widget(parts[2])?;
                return Some(ExpandedSize {
                    nodes: (1 + target.nodes).min(self.node_cap),
                    depth: (target.depth + 1).min(self.depth_cap),
                });
            }
            return Some(ExpandedSize { nodes: 1, depth: 1 });
        }
        let mut nodes = 1usize;
        let mut depth = 1usize;
        if let Some(children) = raw.get("children").and_then(Value::as_array) {
            for child in children {
                let measured = self.measure_node(child)?;
                nodes = (nodes + measured.nodes).min(self.node_cap);
                depth = depth.max((measured.depth + 1).min(self.depth_cap));
            }
        }
        Some(ExpandedSize { nodes, depth })
    }

    fn measure_widget(&mut self, id: &str) -> Option<ExpandedSize> {
        if let Some(measured) = self.metrics.get(id) {
            return Some(*measured);
        }
        match self.states.get(id).copied() {
            Some(1) => return None,
            Some(2) => return self.metrics.get(id).copied(),
            _ => {}
        }
        self.states.insert(id.to_owned(), 1);
        let widget_roots = self.widget_roots;
        let measured = self.measure_node(widget_roots.get(id)?)?;
        self.states.insert(id.to_owned(), 2);
        self.metrics.insert(id.to_owned(), measured);
        Some(measured)
    }
}

fn validate_expansion(
    manifest: &ExecutableManifest,
    widget_roots: &BTreeMap<String, Value>,
    layouts: &[Value],
) -> Option<()> {
    let mut expander = VisualExpander::new(&manifest.id, widget_roots);
    for id in widget_roots.keys() {
        let measured = expander.measure_widget(id)?;
        if measured.depth > expander.max_depth || measured.nodes > expander.max_nodes {
            return None;
        }
    }
    for document in layouts {
        let mut total = 0usize;
        let mut roots: Vec<&Value> = vec![document.get("root")?];
        if let Some(breakpoints) = document.get("breakpoints").and_then(Value::as_array) {
            for breakpoint in breakpoints {
                roots.push(breakpoint.get("root")?);
            }
        }
        for root in roots {
            let measured = expander.measure_node(root)?;
            if measured.depth > expander.max_depth {
                return None;
            }
            total = (total + measured.nodes).min(expander.node_cap);
            if total > expander.max_nodes {
                return None;
            }
        }
    }
    Some(())
}

pub(super) fn validate(manifest: &ExecutableManifest, resources: &Resources) -> Option<()> {
    let mut has_visual = false;
    let mut widget_roots = BTreeMap::new();
    let mut layouts = Vec::new();
    let mut layout_docs = BTreeMap::new();
    let mut widget_docs = BTreeMap::new();
    let mut effect_docs = BTreeMap::new();
    let mut preset_docs = BTreeMap::new();
    for category in ["layouts", "widgets", "effects", "presets"] {
        let mut ids = BTreeSet::new();
        let Some(value) = manifest.contributes.get(category) else {
            continue;
        };
        let items = value.as_array()?;
        if items.len() > limit("manifestEntries") {
            return None;
        }
        if !items.is_empty() {
            has_visual = true;
        }
        for item in items {
            let map = closed(item, &["id", "title", "entry"], &[])?;
            let id = map["id"].as_str()?;
            if !local_id(id) || !ids.insert(id.to_owned()) {
                return None;
            }
            text(&map["title"], 160, 1)?;
            let entry = map["entry"].as_str()?;
            if !visual_entry_path(category, entry) {
                return None;
            }
            let bytes = resources.get(entry)?;
            if bytes.len() > limit("documentBytes") {
                return None;
            }
            let raw_document: Value = serde_json::from_slice(bytes).ok()?;
            let derived = category == "layouts" && is_derived_layout_document(&raw_document);
            if derived || (category == "layouts" && raw_document.get("presentation").is_some()) {
                let (major, minor, patch) = LAYOUT_DERIVATION_MINIMUM_APP;
                if (
                    manifest.min_app_version.major,
                    manifest.min_app_version.minor,
                    manifest.min_app_version.patch,
                ) < (major, minor, patch)
                {
                    return None;
                }
            }
            if category == "presets" && raw_document.get("options").is_some() {
                let (major, minor, patch) = OPTIONS_MINIMUM_APP;
                if (
                    manifest.min_app_version.major,
                    manifest.min_app_version.minor,
                    manifest.min_app_version.patch,
                ) < (major, minor, patch)
                {
                    return None;
                }
            }
            let document = if derived {
                let expanded = expand_layout_document(manifest, &raw_document)?;
                validate_document(manifest, category, &expanded)?;
                expanded
            } else {
                validate_document(manifest, category, &raw_document)?;
                raw_document
            };
            match category {
                "widgets" => {
                    widget_docs.insert(id.to_owned(), document.clone());
                    widget_roots.insert(id.to_owned(), document.get("root")?.clone());
                }
                "layouts" => {
                    layout_docs.insert(id.to_owned(), document.clone());
                    layouts.push(document);
                }
                "effects" => {
                    effect_docs.insert(id.to_owned(), document);
                }
                "presets" => {
                    preset_docs.insert(id.to_owned(), document);
                }
                _ => {}
            }
        }
    }
    for preset in preset_docs.values() {
        let platforms = effective_platforms(manifest, preset)?;
        validate_preset_option_targets(
            manifest,
            preset,
            &platforms,
            &layout_docs,
            &widget_docs,
            &effect_docs,
        )?;
    }
    validate_expansion(manifest, &widget_roots, &layouts)?;
    if has_visual {
        let (major, minor, patch) = VISUAL_MINIMUM_APP;
        if manifest.host_api_version != 2
            || (
                manifest.min_app_version.major,
                manifest.min_app_version.minor,
                manifest.min_app_version.patch,
            ) < (major, minor, patch)
        {
            return None;
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::super::{DesktopRelease, schema, verify_executable};
    use serde_json::{Value, json};
    use std::{
        fs,
        io::{Cursor, Write},
        path::Path,
    };

    fn package_release(manifest: &Value, bytes: &[u8]) -> DesktopRelease {
        let mut release_manifest = manifest.clone();
        for key in ["contributes", "entry", "id"] {
            release_manifest.as_object_mut().unwrap().remove(key);
        }
        release_manifest["sha256"] = json!(schema::sha256(bytes));
        release_manifest["size"] = json!(bytes.len());
        release_manifest["changelog"] = json!([]);
        serde_json::from_value(release_manifest).unwrap()
    }

    #[test]
    fn external_derived_author_package_installs_and_rejects_unauthorized_refs() {
        let authors = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/visual-r34/authors");
        let root = fs::read_dir(authors)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| {
                path.join("manifest.json").is_file() && path.join("layouts/player.json").is_file()
            })
            .expect("derived author fixture exists");
        let manifest: Value =
            serde_json::from_str(&fs::read_to_string(root.join("manifest.json")).unwrap()).unwrap();
        let plugin_id = manifest["id"]
            .as_str()
            .expect("fixture manifest declares an id");
        let layout: Value =
            serde_json::from_str(&fs::read_to_string(root.join("layouts/player.json")).unwrap())
                .unwrap();
        let package = |document_manifest: &Value| -> Vec<u8> {
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.start_file("manifest.json", options).unwrap();
            writer
                .write_all(&serde_json::to_vec(document_manifest).unwrap())
                .unwrap();
            writer.start_file("layouts/player.json", options).unwrap();
            writer
                .write_all(&serde_json::to_vec(&layout).unwrap())
                .unwrap();
            writer.finish().unwrap().into_inner()
        };
        let bytes = package(&manifest);
        let release = package_release(&manifest, &bytes);
        let plugin = verify_executable(&bytes, plugin_id, &release)
            .expect("valid external derived package must install");
        assert!(
            plugin
                .visual_document("layouts", "player")
                .unwrap()
                .get("base")
                .is_some()
        );
        let expanded = plugin
            .resolved_visual_document("layouts", "player")
            .expect("native consumers receive the expanded layout");
        assert!(expanded.get("root").is_some());
        assert!(expanded.get("base").is_none());
        let expected_widget = layout["adjustments"][0]["node"]["children"][0]["ref"]
            .as_str()
            .expect("fixture declares the cross-package widget reference");
        assert!(expanded.to_string().contains(expected_widget));

        let mut unauthorized = manifest.clone();
        unauthorized["dependencies"] = json!([]);
        let invalid_bytes = package(&unauthorized);
        let invalid_release = package_release(&unauthorized, &invalid_bytes);
        assert!(
            verify_executable(&invalid_bytes, plugin_id, &invalid_release).is_none(),
            "unauthorized cross-package references must be rejected"
        );
    }

    #[test]
    fn visual_manifest_archive_cases_match_sdk_and_rust() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/ui-plugin/protocols.json"
        ))
        .unwrap();
        let cases = fixtures["visual"]["cases"].as_array().unwrap();
        assert!(cases.len() >= 50);
        for case in cases {
            let manifest = case["manifest"].clone();
            let files = case["files"].as_object().unwrap();
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.start_file("manifest.json", options).unwrap();
            writer
                .write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            for (path, content) in files {
                writer.start_file(path, options).unwrap();
                let bytes = match content {
                    Value::String(text) => text.as_bytes().to_vec(),
                    other => serde_json::to_vec(other).unwrap(),
                };
                writer.write_all(&bytes).unwrap();
            }
            let bytes = writer.finish().unwrap().into_inner();
            let mut release_manifest = manifest.clone();
            for key in ["contributes", "entry", "id"] {
                release_manifest.as_object_mut().unwrap().remove(key);
            }
            release_manifest["sha256"] = json!(schema::sha256(&bytes));
            release_manifest["size"] = json!(bytes.len());
            release_manifest["changelog"] = json!([]);
            let release: DesktopRelease = serde_json::from_value(release_manifest).unwrap();
            let plugin = verify_executable(&bytes, manifest["id"].as_str().unwrap(), &release);
            let expected = case["error"].is_null();
            assert_eq!(plugin.is_some(), expected, "{}", case["id"]);
            if case["id"] == "widget-sample"
                && let Some(plugin) = plugin.as_ref()
            {
                assert!(plugin.visual_document("widgets", "dial").is_some());
                assert!(plugin.visual_document("widgets", "missing").is_none());
            }
            if case["id"] == "layout-derived-sample"
                && let Some(plugin) = plugin.as_ref()
            {
                let raw = plugin.visual_document("layouts", "derived").unwrap();
                assert!(raw.get("base").is_some());
                let expanded = plugin
                    .resolved_visual_document("layouts", "derived")
                    .unwrap();
                assert!(expanded.get("root").is_some());
                assert!(expanded.get("base").is_none());
                assert!(expanded.get("adjustments").is_none());
                assert!(
                    !serde_json::to_string(&expanded)
                        .unwrap()
                        .contains("\"player.queue\"")
                );
            }
            if case["id"] == "layout-derived-cross-package-authorized"
                && let Some(plugin) = plugin.as_ref()
            {
                let expanded = plugin
                    .resolved_visual_document("layouts", "derived")
                    .unwrap();
                let expected_widget = files
                    .get("layouts/derived.json")
                    .and_then(|document| {
                        document["adjustments"][0]["node"]["children"][0]["ref"].as_str()
                    })
                    .expect("fixture declares the cross-package widget reference");
                assert!(
                    serde_json::to_string(&expanded)
                        .unwrap()
                        .contains(expected_widget)
                );
            }
        }
    }

    fn visual_manifest(widgets: &[&str], layouts: &[&str]) -> Value {
        let mut contributes = serde_json::Map::new();
        if !widgets.is_empty() {
            let entries: Vec<Value> = widgets
                .iter()
                .map(|id| {
                    json!({
                        "id": id,
                        "title": id,
                        "entry": format!("widgets/{id}.json")
                    })
                })
                .collect();
            contributes.insert("widgets".into(), json!(entries));
        }
        if !layouts.is_empty() {
            let entries: Vec<Value> = layouts
                .iter()
                .map(|id| {
                    json!({
                        "id": id,
                        "title": id,
                        "entry": format!("layouts/{id}.json")
                    })
                })
                .collect();
            contributes.insert("layouts".into(), json!(entries));
        }
        let mut manifest = json!({
            "format": "bmplugin/1",
            "id": "unit-test.visual-fixture",
            "version": "1.0.0",
            "hostApiVersion": 2,
            "minAppVersion": "0.6.0",
            "platforms": ["macos"],
            "entry": null,
            "permissions": [],
            "dependencies": [],
            "contributes": {}
        });
        manifest["contributes"] = Value::Object(contributes);
        manifest
    }

    fn visual_widget_file(root: Value) -> Value {
        json!({
            "schema": 1,
            "surfaces": ["compact-player"],
            "accessibleName": "Widget",
            "capabilities": ["visual.widgets", "visual.layout"],
            "platforms": ["macos"],
            "root": root
        })
    }

    fn visual_layout_file(root: Value, breakpoints: Option<Value>) -> Value {
        let mut document = json!({
            "schema": 1,
            "surface": "player",
            "capabilities": ["visual.layout"],
            "platforms": ["macos"],
            "root": root
        });
        if let Some(breakpoints) = breakpoints {
            document["breakpoints"] = breakpoints;
        }
        document
    }

    fn verify_visual(manifest: &Value, files: &[(String, Value)]) -> bool {
        verify_visual_plugin(manifest, files).is_some()
    }

    fn verify_visual_plugin(
        manifest: &Value,
        files: &[(String, Value)],
    ) -> Option<super::super::ExecutablePlugin> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer.start_file("manifest.json", options).unwrap();
        writer
            .write_all(&serde_json::to_vec(manifest).unwrap())
            .unwrap();
        for (path, content) in files {
            writer.start_file(path.as_str(), options).unwrap();
            writer
                .write_all(&serde_json::to_vec(content).unwrap())
                .unwrap();
        }
        let bytes = writer.finish().unwrap().into_inner();
        let mut release_manifest = manifest.clone();
        for key in ["contributes", "entry", "id"] {
            release_manifest.as_object_mut().unwrap().remove(key);
        }
        release_manifest["sha256"] = json!(schema::sha256(&bytes));
        release_manifest["size"] = json!(bytes.len());
        release_manifest["changelog"] = json!([]);
        let release: DesktopRelease = serde_json::from_value(release_manifest).unwrap();
        verify_executable(&bytes, manifest["id"].as_str().unwrap(), &release)
    }

    fn find_visual_region<'a>(value: &'a Value, id: &str) -> Option<&'a Value> {
        if value.get("type").and_then(Value::as_str) == Some("region")
            && value.get("id").and_then(Value::as_str) == Some(id)
        {
            return Some(value);
        }
        value
            .get("children")
            .and_then(Value::as_array)
            .and_then(|children| {
                children
                    .iter()
                    .find_map(|child| find_visual_region(child, id))
            })
    }

    fn visual_region_ids(value: &Value, ids: &mut Vec<String>) {
        if value.get("type").and_then(Value::as_str) == Some("region")
            && let Some(id) = value.get("id").and_then(Value::as_str)
        {
            ids.push(id.to_owned());
        }
        if let Some(children) = value.get("children").and_then(Value::as_array) {
            for child in children {
                visual_region_ids(child, ids);
            }
        }
    }

    fn visual_widget_files(widgets: Vec<(String, Value)>) -> Vec<(String, Value)> {
        widgets
            .into_iter()
            .map(|(id, root)| (format!("widgets/{id}.json"), visual_widget_file(root)))
            .collect()
    }

    fn fan_roots(levels: usize) -> Vec<(String, Value)> {
        let mut widgets = vec![("base".to_owned(), json!({"type": "space"}))];
        for level in 1..=levels {
            let previous = if level == 1 {
                "base".to_owned()
            } else {
                format!("fan{}", level - 1)
            };
            let reference = format!("unit-test.visual-fixture/widgets/{previous}");
            widgets.push((
                format!("fan{level}"),
                json!({
                    "type": "row",
                    "children": [
                        {"type": "component", "ref": reference},
                        {"type": "widget", "ref": reference}
                    ]
                }),
            ));
        }
        widgets
    }

    #[test]
    fn visual_graph_rejects_cycles_and_expansion_overruns_like_sdk() {
        let self_loop = visual_widget_files(vec![(
            "self".to_owned(),
            json!({"type": "widget", "ref": "unit-test.visual-fixture/widgets/self"}),
        )]);
        assert!(!verify_visual(&visual_manifest(&["self"], &[]), &self_loop));

        let double_loop = visual_widget_files(vec![
            (
                "first".to_owned(),
                json!({"type": "widget", "ref": "unit-test.visual-fixture/widgets/second"}),
            ),
            (
                "second".to_owned(),
                json!({"type": "component", "ref": "unit-test.visual-fixture/widgets/first"}),
            ),
        ]);
        assert!(!verify_visual(
            &visual_manifest(&["first", "second"], &[]),
            &double_loop
        ));

        let fan5 = fan_roots(5);
        let fan5_ids: Vec<&str> = fan5.iter().map(|(id, _)| id.as_str()).collect();
        assert!(verify_visual(
            &visual_manifest(&fan5_ids, &[]),
            &visual_widget_files(fan5)
        ));
        let fan24 = fan_roots(24);
        let fan24_ids: Vec<&str> = fan24.iter().map(|(id, _)| id.as_str()).collect();
        assert!(!verify_visual(
            &visual_manifest(&fan24_ids, &[]),
            &visual_widget_files(fan24)
        ));

        let wide_children: Vec<Value> =
            vec![json!({"type": "component", "ref": "unit-test.visual-fixture/widgets/base"}); 127];
        let reused = visual_widget_files(vec![
            ("base".to_owned(), json!({"type": "space"})),
            (
                "wide".to_owned(),
                json!({
                    "type": "row",
                    "children": wide_children
                }),
            ),
            (
                "reused".to_owned(),
                json!({
                    "type": "row",
                    "children": [
                        {"type": "component", "ref": "unit-test.visual-fixture/widgets/wide"},
                        {"type": "widget", "ref": "unit-test.visual-fixture/widgets/wide"}
                    ]
                }),
            ),
        ]);
        assert!(!verify_visual(
            &visual_manifest(&["base", "wide", "reused"], &[]),
            &reused
        ));

        let mut chain = Vec::new();
        for index in 1..12 {
            chain.push((
                format!("w{index}"),
                json!({"type": "widget", "ref": format!("unit-test.visual-fixture/widgets/w{}", index + 1)}),
            ));
        }
        chain.push(("w12".to_owned(), json!({"type": "space"})));
        let chain_ids: Vec<&str> = chain.iter().map(|(id, _)| id.as_str()).collect();
        assert!(verify_visual(
            &visual_manifest(&chain_ids, &[]),
            &visual_widget_files(chain)
        ));

        let mut deep = Vec::new();
        for index in 1..13 {
            deep.push((
                format!("w{index}"),
                json!({"type": "widget", "ref": format!("unit-test.visual-fixture/widgets/w{}", index + 1)}),
            ));
        }
        deep.push(("w13".to_owned(), json!({"type": "space"})));
        let deep_ids: Vec<&str> = deep.iter().map(|(id, _)| id.as_str()).collect();
        assert!(!verify_visual(
            &visual_manifest(&deep_ids, &[]),
            &visual_widget_files(deep)
        ));
    }

    #[test]
    fn presentation_is_bounded_and_cannot_load_remote_resources() {
        let valid = json!({"rules":[{"part":"surface","set":{"background":"linear-gradient(90deg, var(--layout-face), #ccc)"}}],
          "navigation":{"display":"text","input":"keys","initial":"lyrics","pages":{"lyrics":{"menu":"queue"},"queue":{"select":"confirm","menu":"back"}}}});
        assert!(super::validate_presentation(&valid).is_some());
        for bad in [
            "url(x)",
            "fixed",
            "-webkit-sticky",
            "foo-fixed",
            "FOO-INITIAL",
            "image-set(x)",
            "var(--secret)",
            "red;}",
        ] {
            assert!(
                super::validate_presentation(
                    &json!({"rules":[{"part":"surface","set":{"background":bad}}]})
                )
                .is_none()
            );
        }
        assert!(super::valid_stage_style(
            "root",
            "heading.primary",
            "color",
            "#00ff00"
        ));
        assert!(!super::valid_stage_style(
            "root",
            "heading.primary",
            "color",
            "foo-fixed"
        ));
    }

    #[test]
    fn visual_expansion_limits_layout_breakpoints_and_keeps_external_refs_as_leaves() {
        let children: Vec<Value> = (0..127)
            .map(|_| json!({"type": "component", "ref": "unit-test.visual-fixture/widgets/base"}))
            .collect();
        let widgets = vec![
            ("base".to_owned(), json!({"type": "space"})),
            (
                "block".to_owned(),
                json!({"type": "row", "children": children}),
            ),
        ];
        let mut files = visual_widget_files(widgets);
        files.push((
            "layouts/exact.json".to_owned(),
            visual_layout_file(
                json!({"type": "component", "ref": "unit-test.visual-fixture/widgets/block"}),
                None,
            ),
        ));
        assert!(verify_visual(
            &visual_manifest(&["base", "block"], &["exact"]),
            &files
        ));
        files.pop();
        files.push((
            "layouts/over.json".to_owned(),
            visual_layout_file(
                json!({"type": "component", "ref": "unit-test.visual-fixture/widgets/block"}),
                Some(json!([{"minWidth": 0, "root": {"type": "space"}}])),
            ),
        ));
        assert!(!verify_visual(
            &visual_manifest(&["base", "block"], &["over"]),
            &files
        ));

        let mut host_chain = Vec::new();
        for index in 1..12 {
            host_chain.push((
                format!("w{index}"),
                json!({"type": "widget", "ref": format!("unit-test.visual-fixture/widgets/w{}", index + 1)}),
            ));
        }
        host_chain.push((
            "w12".to_owned(),
            json!({"type": "component", "ref": "host/controls/playPause"}),
        ));
        let host_ids: Vec<&str> = host_chain.iter().map(|(id, _)| id.as_str()).collect();
        assert!(verify_visual(
            &visual_manifest(&host_ids, &[]),
            &visual_widget_files(host_chain)
        ));

        let mut manifest = visual_manifest(&[], &["external"]);
        manifest["dependencies"] = json!([{"id": "other.author", "range": ">=1.0.0"}]);
        let files = vec![(
            "layouts/external.json".to_owned(),
            visual_layout_file(
                json!({"type": "component", "ref": "other.author/widgets/dial"}),
                None,
            ),
        )];
        assert!(verify_visual(&manifest, &files));
    }

    #[test]
    fn derived_hide_marks_hidden_keeps_declarations_and_restores_when_removed() {
        let mut manifest = visual_manifest(&[], &["derived"]);
        manifest["minAppVersion"] = json!("0.6.3");
        let derived = json!({
            "schema": 1,
            "surface": "player",
            "base": "builtin/player@1",
            "adjustments": [
                {"op": "hide", "region": "player.title"},
                {"op": "move", "region": "player.favorite", "before": "player.back"}
            ],
            "capabilities": ["visual.layout"]
        });
        let files = vec![("layouts/derived.json".to_owned(), derived)];
        let plugin =
            verify_visual_plugin(&manifest, &files).expect("derived hide package installs");
        let raw = plugin.visual_document("layouts", "derived").unwrap();
        assert!(raw.get("base").is_some());
        let expanded = plugin
            .resolved_visual_document("layouts", "derived")
            .expect("expanded layout is available");
        let title = find_visual_region(&expanded["root"], "player.title")
            .expect("hidden region is retained");
        assert_eq!(title.get("hidden").and_then(Value::as_bool), Some(true));
        assert!(
            title.get("optional").is_none(),
            "hide must not rewrite optional"
        );
        assert_eq!(title.get("accept").and_then(Value::as_str), Some("title"));
        let mut ids = Vec::new();
        visual_region_ids(&expanded["root"], &mut ids);
        assert!(
            ids.iter().position(|id| id == "player.favorite").unwrap()
                < ids.iter().position(|id| id == "player.back").unwrap()
        );
        assert!(
            ids.iter().position(|id| id == "player.back").unwrap()
                < ids.iter().position(|id| id == "player.title").unwrap()
        );

        let restored_doc = json!({
            "schema": 1,
            "surface": "player",
            "base": "builtin/player@1",
            "adjustments": [
                {"op": "move", "region": "player.favorite", "before": "player.back"}
            ],
            "capabilities": ["visual.layout"]
        });
        let restored_plugin = verify_visual_plugin(
            &manifest,
            &[("layouts/derived.json".to_owned(), restored_doc)],
        )
        .expect("restored package installs");
        let restored = restored_plugin
            .resolved_visual_document("layouts", "derived")
            .unwrap();
        let mut restored_ids = Vec::new();
        visual_region_ids(&restored["root"], &mut restored_ids);
        assert_eq!(ids, restored_ids);
        let restored_title = find_visual_region(&restored["root"], "player.title").unwrap();
        assert!(restored_title.get("hidden").is_none());
        assert_eq!(
            restored_title.get("accept").and_then(Value::as_str),
            Some("title")
        );

        let hidden_full = visual_layout_file(
            json!({"type": "region", "id": "player.title", "accept": "title", "hidden": true}),
            None,
        );
        assert!(
            verify_visual_plugin(
                &manifest,
                &[("layouts/derived.json".to_owned(), hidden_full)]
            )
            .is_some()
        );
        let hidden_action = visual_layout_file(
            json!({"type": "region", "id": "player.primary", "accept": "control", "requiredAction": "playPause", "hidden": true}),
            None,
        );
        assert!(
            verify_visual_plugin(
                &manifest,
                &[("layouts/derived.json".to_owned(), hidden_action)]
            )
            .is_none()
        );
        let invalid_hidden = visual_layout_file(
            json!({"type": "region", "id": "player.title", "accept": "title", "hidden": "yes"}),
            None,
        );
        assert!(
            verify_visual_plugin(
                &manifest,
                &[("layouts/derived.json".to_owned(), invalid_hidden)]
            )
            .is_none()
        );

        let mut mobile_manifest = visual_manifest(&[], &["derived"]);
        mobile_manifest["minAppVersion"] = json!("0.6.3");
        mobile_manifest["platforms"] = json!(["ios"]);
        let protected = json!({
            "schema": 1,
            "surface": "compact-player",
            "base": "builtin/compact-player@1",
            "adjustments": [{"op": "hide", "region": "player.primary"}],
            "platforms": ["ios"],
            "capabilities": ["visual.layout"]
        });
        assert!(
            verify_visual_plugin(
                &mobile_manifest,
                &[("layouts/derived.json".to_owned(), protected)]
            )
            .is_none()
        );
    }
}
