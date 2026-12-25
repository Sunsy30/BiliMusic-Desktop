//! Worker-local console bridge and bounded value serializer.
//!
//! Plugin `console.*` methods call private native functions installed before
//! the platform source evaluates. Disabled or rate-limited calls return before
//! reading arguments. Enabled calls serialize values with strict depth, size,
//! key and element limits, batch the results per invocation, and leave the
//! 8 MiB business-frame channel untouched.

use super::super::{
    logging_generated as limits,
    protocol::{LogEntry, LogLevel, WorkerFrame},
};
use rquickjs::{
    Atom, Coerced, Ctx, Exception, Function, IntoJs, Object, Value,
    function::{Func, Rest, This},
    qjs,
};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    rc::Rc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const _: () = assert!(limits::CONTRACT_VERSION == 1);

pub(super) struct LogState {
    enabled: bool,
    serializing: Cell<bool>,
    dropped: Cell<u64>,
    reported_dropped: Cell<u64>,
    inner: RefCell<LogInner>,
}

struct LogInner {
    pending: Vec<LogEntry>,
    pending_bytes: usize,
    window_start: Instant,
    window_entries: usize,
}

impl LogState {
    pub(super) fn new(enabled: bool) -> Rc<Self> {
        Rc::new(Self {
            enabled,
            serializing: Cell::new(false),
            dropped: Cell::new(0),
            reported_dropped: Cell::new(0),
            inner: RefCell::new(LogInner {
                pending: Vec::new(),
                pending_bytes: 0,
                window_start: Instant::now(),
                window_entries: 0,
            }),
        })
    }

    fn allow_rate(&self) -> bool {
        let mut inner = self.inner.borrow_mut();
        if inner.window_start.elapsed() >= Duration::from_millis(limits::RATE_WINDOW_MS as u64) {
            inner.window_start = Instant::now();
            inner.window_entries = 0;
        }
        if inner.window_entries >= limits::MAX_WORKER_ENTRIES_PER_WINDOW {
            return false;
        }
        inner.window_entries += 1;
        true
    }

    fn drop_entry(&self) {
        self.dropped.set(self.dropped.get().saturating_add(1));
    }

    fn push_entry(&self, entry: LogEntry) {
        let size = entry.args.iter().map(String::len).sum::<usize>();
        let mut inner = self.inner.borrow_mut();
        if inner.pending.len() >= limits::MAX_PENDING_ENTRIES
            || inner.pending_bytes.saturating_add(size) > limits::MAX_PENDING_BYTES
        {
            drop(inner);
            self.drop_entry();
            return;
        }
        inner.pending_bytes += size;
        inner.pending.push(entry);
    }

    fn emit<'js>(self: &Rc<Self>, ctx: &Ctx<'js>, level: LogLevel, args: Vec<Value<'js>>) {
        if !self.enabled {
            return;
        }
        if self.serializing.get() {
            if !self.allow_rate() {
                self.drop_entry();
                return;
            }
            self.push_entry(LogEntry {
                level,
                at: now_ms(),
                args: vec!["[Nested]".into()],
            });
            return;
        }
        if !self.allow_rate() {
            self.drop_entry();
            return;
        }
        self.serializing.set(true);
        let rendered = render_args(ctx, args);
        self.serializing.set(false);
        if ctx.has_exception() {
            let _ = ctx.catch();
        }
        self.push_entry(LogEntry {
            level,
            at: now_ms(),
            args: rendered,
        });
    }

    /// Drain pending entries into bounded log batches.
    pub(super) fn drain_batches(&self) -> Vec<WorkerFrame> {
        let dropped_total = self.dropped.get();
        let dropped_delta = dropped_total.saturating_sub(self.reported_dropped.get());
        self.reported_dropped.set(dropped_total);
        let entries = {
            let mut inner = self.inner.borrow_mut();
            let entries = std::mem::take(&mut inner.pending);
            inner.pending_bytes = 0;
            entries
        };
        if entries.is_empty() {
            if dropped_delta == 0 {
                return Vec::new();
            }
            return vec![WorkerFrame::LogBatch {
                entries: Vec::new(),
                dropped: dropped_delta,
            }];
        }
        let mut entries = VecDeque::from(entries);
        let mut batches = Vec::new();
        let mut dropped_left = dropped_delta;
        while !entries.is_empty() {
            let mut batch = Vec::new();
            let mut bytes = 0usize;
            while let Some(entry) = entries.front() {
                let size = entry.args.iter().map(String::len).sum::<usize>();
                if !batch.is_empty()
                    && (batch.len() >= limits::MAX_BATCH_ENTRIES
                        || bytes.saturating_add(size) > limits::MAX_BATCH_BYTES)
                {
                    break;
                }
                let entry = entries.pop_front().unwrap();
                bytes = bytes.saturating_add(size);
                batch.push(entry);
            }
            batches.push(WorkerFrame::LogBatch {
                entries: batch,
                dropped: if batches.is_empty() { dropped_left } else { 0 },
            });
            dropped_left = 0;
        }
        batches
    }
}

pub(super) fn install_natives<'js>(ctx: &Ctx<'js>, state: Rc<LogState>) -> rquickjs::Result<()> {
    let globals = ctx.globals();
    globals.set(
        limits::NATIVE_DEBUG,
        log_function(Rc::clone(&state), LogLevel::Debug),
    )?;
    globals.set(
        limits::NATIVE_INFO,
        log_function(Rc::clone(&state), LogLevel::Info),
    )?;
    globals.set(
        limits::NATIVE_WARN,
        log_function(Rc::clone(&state), LogLevel::Warn),
    )?;
    globals.set(limits::NATIVE_ERROR, log_function(state, LogLevel::Error))?;
    Ok(())
}

fn log_function<'js>(state: Rc<LogState>, level: LogLevel) -> impl IntoJs<'js> {
    Func::from(move |ctx: Ctx<'js>, args: Rest<Value<'js>>| {
        state.emit(&ctx, level, args.0);
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn render_args<'js>(ctx: &Ctx<'js>, args: Vec<Value<'js>>) -> Vec<String> {
    let mut rendered = Vec::new();
    let mut remaining = limits::MAX_ENTRY_BYTES;
    for value in args.into_iter().take(limits::MAX_ARGS) {
        if remaining == 0 {
            break;
        }
        if value.is_undefined() {
            continue;
        }
        let mut writer = Bounded::new(remaining);
        let mut renderer = Renderer {
            ctx,
            stack: Vec::new(),
        };
        renderer.write_value(&value, 0, false, &mut writer);
        let text = writer.finish();
        remaining = remaining.saturating_sub(text.len());
        rendered.push(text);
    }
    rendered
}

struct Bounded {
    text: String,
    limit: usize,
    truncated: bool,
}

impl Bounded {
    fn new(limit: usize) -> Self {
        Self {
            text: String::new(),
            limit,
            truncated: false,
        }
    }

    fn remaining(&self) -> usize {
        self.limit.saturating_sub(self.text.len())
    }

    fn push(&mut self, chunk: &str) -> bool {
        if self.truncated {
            return false;
        }
        let remaining = self.remaining();
        if chunk.len() <= remaining {
            self.text.push_str(chunk);
            true
        } else {
            let end = floor_char_boundary(chunk, remaining);
            self.text.push_str(&chunk[..end]);
            self.truncated = true;
            false
        }
    }

    fn finish(mut self) -> String {
        if self.truncated && self.text.len() + '…'.len_utf8() <= self.limit {
            self.text.push('…');
        }
        self.text
    }
}

fn floor_char_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn clamp_string(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_owned();
    }
    let total_units = raw.encode_utf16().count();
    let reserve = 32.min(max_bytes / 2);
    let initial = floor_char_boundary(raw, max_bytes.saturating_sub(reserve));
    let prefix = &raw[..initial];
    let used_units = prefix.encode_utf16().count();
    let suffix = format!("…(+{} chars)", total_units.saturating_sub(used_units));
    let allowed = max_bytes.saturating_sub(suffix.len());
    let prefix = &prefix[..floor_char_boundary(prefix, allowed)];
    let used_units = prefix.encode_utf16().count();
    format!(
        "{prefix}…(+{} chars)",
        total_units.saturating_sub(used_units)
    )
}

struct Renderer<'a, 'js> {
    ctx: &'a Ctx<'js>,
    stack: Vec<usize>,
}

impl<'a, 'js> Renderer<'a, 'js> {
    fn write_value(&mut self, value: &Value<'js>, depth: usize, nested: bool, out: &mut Bounded) {
        if out.truncated {
            return;
        }
        if value.is_undefined() {
            out.push("undefined");
            return;
        }
        if value.is_null() {
            out.push("null");
            return;
        }
        if let Some(value) = value.as_bool() {
            out.push(if value { "true" } else { "false" });
            return;
        }
        if let Some(value) = value.as_int() {
            out.push(&value.to_string());
            return;
        }
        if let Some(value) = value.as_float() {
            out.push(&format_float(value));
            return;
        }
        if let Some(value) = value.as_string() {
            let raw = value.to_string_lossy().unwrap_or_default();
            let clamped = clamp_string(&raw, limits::MAX_VALUE_STRING_BYTES);
            if nested {
                match serde_json::to_string(&clamped) {
                    Ok(quoted) => {
                        out.push(&quoted);
                    }
                    Err(_) => {
                        out.push("\"…\"");
                    }
                }
            } else {
                out.push(&clamped);
            }
            return;
        }
        if let Some(symbol) = value.as_symbol() {
            let description = symbol
                .description()
                .ok()
                .and_then(|value| {
                    value
                        .as_string()
                        .and_then(|text| text.to_string_lossy().ok())
                })
                .map(|text| clamp_string(&text, limits::MAX_VALUE_STRING_BYTES));
            match description {
                Some(description) => {
                    out.push(&format!("Symbol({description})"));
                }
                None => {
                    out.push("Symbol()");
                }
            }
            return;
        }
        if value.is_big_int() {
            match value.get::<Coerced<String>>() {
                Ok(text) => {
                    let clamped = clamp_string(&text.0, limits::MAX_VALUE_STRING_BYTES);
                    out.push(&clamped);
                }
                Err(_) => {
                    let _ = self.ctx.catch();
                    out.push("[BigInt]");
                }
            }
            return;
        }
        if value.is_function() {
            out.push("[Function]");
            return;
        }
        if value.is_promise() {
            let state = value
                .as_promise()
                .map(|promise| match promise.state() {
                    rquickjs::promise::PromiseState::Pending => 0,
                    rquickjs::promise::PromiseState::Resolved => 1,
                    rquickjs::promise::PromiseState::Rejected => 2,
                })
                .unwrap_or(0);
            out.push(&format!("[Promise({state})]"));
            return;
        }
        if value.is_error() {
            self.write_error(value, out);
            return;
        }
        if value.is_array() {
            self.write_array(value, depth, out);
            return;
        }
        let Some(object) = value.as_object() else {
            out.push("[Value]");
            return;
        };
        match class_name(self.ctx, value).as_deref() {
            Some("Map") => {
                self.write_collection(value, object, depth, true, out);
                return;
            }
            Some("Set") => {
                self.write_collection(value, object, depth, false, out);
                return;
            }
            _ => {}
        }
        self.write_object(value, object, depth, out);
    }

    fn write_error(&self, value: &Value<'js>, out: &mut Bounded) {
        let Some(object) = value.as_object() else {
            out.push("[Error]");
            return;
        };
        let Some(exception) = Exception::from_object(object.clone()) else {
            out.push("[Error]");
            return;
        };
        let name = object
            .get::<_, Option<Coerced<String>>>("name")
            .ok()
            .flatten()
            .map(|name| clamp_string(&name.0, 128))
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "Error".into());
        let message = exception
            .message()
            .map(|message| clamp_string(&message, limits::MAX_VALUE_STRING_BYTES))
            .unwrap_or_default();
        out.push(&name);
        if !message.is_empty() {
            out.push(": ");
            out.push(&message);
        }
        let stack = exception
            .stack()
            .map(|stack| clamp_string(&stack, limits::MAX_VALUE_STRING_BYTES))
            .unwrap_or_default();
        if !stack.is_empty() {
            out.push("\n");
            out.push(&stack);
        }
    }

    fn write_array(&mut self, value: &Value<'js>, depth: usize, out: &mut Bounded) {
        if depth >= limits::MAX_DEPTH {
            out.push("[MaxDepth]");
            return;
        }
        let identity = identity(value);
        if self.stack.contains(&identity) {
            out.push("[Circular]");
            return;
        }
        let Some(array) = value.as_array() else {
            out.push("[Array]");
            return;
        };
        let len = array.len();
        let count = len.min(limits::MAX_ARRAY_ITEMS);
        self.stack.push(identity);
        out.push("[");
        for index in 0..count {
            if out.truncated {
                break;
            }
            if index > 0 {
                out.push(", ");
            }
            match array.get::<Value>(index) {
                Ok(item) => self.write_value(&item, depth + 1, true, out),
                Err(_) => {
                    let summary = exception_summary(self.ctx);
                    out.push(&summary);
                }
            }
        }
        if len > count && !out.truncated {
            out.push(&format!(", …(+{} more)", len - count));
        }
        out.push("]");
        self.stack.pop();
    }

    fn write_object(
        &mut self,
        value: &Value<'js>,
        object: &Object<'js>,
        depth: usize,
        out: &mut Bounded,
    ) {
        if depth >= limits::MAX_DEPTH {
            out.push("[MaxDepth]");
            return;
        }
        let identity = identity(value);
        if self.stack.contains(&identity) {
            out.push("[Circular]");
            return;
        }
        self.stack.push(identity);
        let mut keys = object.keys::<Atom>();
        let total = keys.len();
        let count = total.min(limits::MAX_OBJECT_KEYS);
        out.push("{");
        let mut written = 0usize;
        for _ in 0..count {
            if out.truncated {
                break;
            }
            let Some(key) = keys.next() else {
                break;
            };
            let key = match key {
                Ok(key) => key,
                Err(_) => {
                    let summary = exception_summary(self.ctx);
                    if written > 0 {
                        out.push(", ");
                    }
                    out.push(&summary);
                    written += 1;
                    break;
                }
            };
            let key_text = key.to_string_lossy().unwrap_or_default();
            let property = match object.get::<_, Value>(key) {
                Ok(value) => value,
                Err(_) => {
                    let summary = exception_summary(self.ctx);
                    if written > 0 {
                        out.push(", ");
                    }
                    let key_text = clamp_string(&key_text, 512);
                    let key_text =
                        serde_json::to_string(&key_text).unwrap_or_else(|_| "\"…\"".into());
                    out.push(&key_text);
                    out.push(": ");
                    out.push(&summary);
                    written += 1;
                    continue;
                }
            };
            if property.is_undefined() {
                continue;
            }
            if written > 0 {
                out.push(", ");
            }
            let key_text = clamp_string(&key_text, 512);
            let key_text = serde_json::to_string(&key_text).unwrap_or_else(|_| "\"…\"".into());
            out.push(&key_text);
            out.push(": ");
            self.write_value(&property, depth + 1, true, out);
            written += 1;
        }
        if total > count && !out.truncated {
            if written > 0 {
                out.push(", ");
            }
            out.push(&format!("…(+{} more)", total - count));
        }
        out.push("}");
        self.stack.pop();
    }

    fn write_collection(
        &mut self,
        value: &Value<'js>,
        object: &Object<'js>,
        depth: usize,
        is_map: bool,
        out: &mut Bounded,
    ) {
        let name = if is_map { "Map" } else { "Set" };
        if depth >= limits::MAX_DEPTH {
            out.push("[MaxDepth]");
            return;
        }
        let identity = identity(value);
        if self.stack.contains(&identity) {
            out.push("[Circular]");
            return;
        }
        let size = object
            .get::<_, Option<Coerced<i64>>>("size")
            .ok()
            .flatten()
            .map(|value| value.0.max(0) as usize)
            .unwrap_or(0);
        self.stack.push(identity);
        out.push(&format!("{name}({size}) {{"));
        let entries: rquickjs::Result<Object<'js>> = (|| {
            let method = if is_map { "entries" } else { "values" };
            let entries: Function<'js> = object.get(method)?;
            let iterator: Object<'js> = entries.call((This(object.clone()),))?;
            Ok(iterator)
        })();
        match entries {
            Ok(iterator) => {
                let next: Function<'js> = match iterator.get("next") {
                    Ok(next) => next,
                    Err(_) => {
                        let summary = exception_summary(self.ctx);
                        out.push(&summary);
                        out.push("}");
                        self.stack.pop();
                        return;
                    }
                };
                let count = size.min(limits::MAX_ARRAY_ITEMS);
                for index in 0..count {
                    if out.truncated {
                        break;
                    }
                    let step: Object<'js> = match next.call((This(iterator.clone()),)) {
                        Ok(step) => step,
                        Err(_) => {
                            if index > 0 {
                                out.push(", ");
                            }
                            let summary = exception_summary(self.ctx);
                            out.push(&summary);
                            break;
                        }
                    };
                    let done = step.get::<_, bool>("done").unwrap_or(true);
                    if done {
                        break;
                    }
                    let item = match step.get::<_, Value>("value") {
                        Ok(item) => item,
                        Err(_) => {
                            if index > 0 {
                                out.push(", ");
                            }
                            let summary = exception_summary(self.ctx);
                            out.push(&summary);
                            break;
                        }
                    };
                    if index > 0 {
                        out.push(", ");
                    }
                    if is_map {
                        self.write_map_entry(&item, depth, out);
                    } else {
                        self.write_value(&item, depth + 1, true, out);
                    }
                }
                if size > count && !out.truncated {
                    if count > 0 {
                        out.push(", ");
                    }
                    out.push(&format!("…(+{} more)", size - count));
                }
            }
            Err(_) => {
                let summary = exception_summary(self.ctx);
                out.push(&summary);
            }
        }
        out.push("}");
        self.stack.pop();
    }

    fn write_map_entry(&mut self, item: &Value<'js>, depth: usize, out: &mut Bounded) {
        let Some(pair) = item.as_array() else {
            out.push("[Entry]");
            return;
        };
        if pair.len() != 2 {
            out.push("[Entry]");
            return;
        }
        let key = pair.get::<Value>(0);
        let value = pair.get::<Value>(1);
        match (key, value) {
            (Ok(key), Ok(value)) => {
                self.write_value(&key, depth + 1, true, out);
                out.push(" => ");
                self.write_value(&value, depth + 1, true, out);
            }
            _ => {
                let summary = exception_summary(self.ctx);
                out.push(&summary);
            }
        }
    }
}

fn format_float(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value == f64::INFINITY {
        "Infinity".into()
    } else if value == f64::NEG_INFINITY {
        "-Infinity".into()
    } else if value == 0.0 && value.is_sign_negative() {
        "-0".into()
    } else {
        value.to_string()
    }
}

fn identity(value: &Value<'_>) -> usize {
    unsafe { value.as_raw().u.uint64 as usize }
}

fn class_name(ctx: &Ctx<'_>, value: &Value<'_>) -> Option<String> {
    unsafe {
        let raw = ctx.as_raw().as_ptr();
        let runtime = qjs::JS_GetRuntime(raw);
        let class_id = qjs::JS_GetClassID(value.as_raw());
        let atom = qjs::JS_GetClassName(runtime, class_id);
        if atom == 0 {
            return None;
        }
        let mut len: u64 = 0;
        let ptr = qjs::JS_AtomToCStringLen(raw, &mut len, atom);
        qjs::JS_FreeAtom(raw, atom);
        if ptr.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(ptr.cast::<u8>(), len as usize);
        let name = String::from_utf8_lossy(bytes).into_owned();
        qjs::JS_FreeCString(raw, ptr);
        Some(name)
    }
}

fn exception_summary(ctx: &Ctx<'_>) -> String {
    if !ctx.has_exception() {
        return "[Error]".into();
    }
    let thrown = ctx.catch();
    if let Some(object) = thrown.as_object()
        && object.is_error()
    {
        let name = object
            .get::<_, Option<Coerced<String>>>("name")
            .ok()
            .flatten()
            .map(|name| name.0)
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "Error".into());
        let message = Exception::from_object(object.clone())
            .and_then(|error| error.message())
            .unwrap_or_default();
        return if message.is_empty() {
            format!("[{name}]")
        } else {
            format!("[{name}: {}]", clamp_string(&message, 512))
        };
    }
    if let Some(text) = thrown.as_string() {
        let text = text.to_string_lossy().unwrap_or_default();
        return format!("[Thrown: {}]", clamp_string(&text, 512));
    }
    "[Thrown]".into()
}
