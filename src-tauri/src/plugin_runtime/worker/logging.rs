//! Worker-local console bridge and bounded value serializer.
//!
//! Plugin `console.*` methods call private native functions installed before
//! the platform source evaluates. Disabled or rate-limited calls return before
//! reading arguments. Enabled calls serialize values through raw QuickJS type
//! checks and own-property descriptors so logging never runs plugin code,
//! getters, proxy traps or conversions, and bounds every read and allocation.
//! Batches are handed to a dedicated writer thread through a bounded
//! non-blocking channel so a slow consumer can drop logs but never block
//! business frames or cancellation.

use super::super::{
    logging_generated as limits,
    protocol::{self, LogEntry, LogLevel, WorkerFrame},
};
use rquickjs::{
    Ctx, Function, Value,
    function::{IntoJsFunc, ParamRequirement, Params},
    qjs,
};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    ffi::CStr,
    io::{self, Write},
    rc::Rc,
    sync::mpsc::{self, SyncSender},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const _: () = assert!(limits::CONTRACT_VERSION == 1);

const LOG_QUEUE_DEPTH: usize = 4;
const MAX_KEY_BYTES: usize = 512;

/// Dedicated worker log writer. The worker thread only enqueues batches into
/// this bounded channel; a slow output can fill the queue but never block the
/// runtime or cancellation path.
pub(super) struct LogChannel {
    sender: SyncSender<WorkerFrame>,
    thread: Option<thread::JoinHandle<()>>,
}

impl LogChannel {
    pub(super) fn spawn(output: impl Write + Send + 'static) -> io::Result<Self> {
        let (sender, receiver) = mpsc::sync_channel::<WorkerFrame>(LOG_QUEUE_DEPTH);
        let thread = thread::Builder::new()
            .name("bilimusic-plugin-logs".into())
            .spawn(move || {
                let mut output = output;
                while let Ok(frame) = receiver.recv() {
                    if protocol::write(&mut output, &frame).is_err() {
                        break;
                    }
                }
            })?;
        Ok(Self {
            sender,
            thread: Some(thread),
        })
    }

    pub(super) fn sender(&self) -> SyncSender<WorkerFrame> {
        self.sender.clone()
    }

    pub(super) fn close(mut self) {
        drop(self.sender);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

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

    fn mark_dropped_reported(&self, delta: u64) {
        self.reported_dropped
            .set(self.reported_dropped.get().saturating_add(delta));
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

    fn emit_params<'js>(&self, ctx: &Ctx<'js>, level: LogLevel, params: &Params<'_, 'js>) {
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
        let rendered = render_params(ctx, params);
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

    /// Enqueue pending entries into the bounded log channel without blocking.
    /// Anything that cannot be queued is counted as dropped and reported on a
    /// later successful batch.
    pub(super) fn flush_into(&self, sender: &SyncSender<WorkerFrame>) {
        let entries = {
            let mut inner = self.inner.borrow_mut();
            let entries = std::mem::take(&mut inner.pending);
            inner.pending_bytes = 0;
            entries
        };
        let mut dropped_delta = self
            .dropped
            .get()
            .saturating_sub(self.reported_dropped.get());
        if entries.is_empty() {
            if dropped_delta == 0 {
                return;
            }
            let frame = WorkerFrame::LogBatch {
                entries: Vec::new(),
                dropped: dropped_delta,
            };
            if sender.try_send(frame).is_ok() {
                self.mark_dropped_reported(dropped_delta);
            }
            return;
        }
        let mut entries = VecDeque::from(entries);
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
            let batch_len = batch.len() as u64;
            let frame = WorkerFrame::LogBatch {
                entries: batch,
                dropped: dropped_delta,
            };
            match sender.try_send(frame) {
                Ok(()) => {
                    if dropped_delta > 0 {
                        self.mark_dropped_reported(dropped_delta);
                        dropped_delta = 0;
                    }
                }
                Err(_) => {
                    let lost = batch_len.saturating_add(entries.len() as u64);
                    self.dropped.set(self.dropped.get().saturating_add(lost));
                    return;
                }
            }
        }
    }
}

struct ConsoleFunction {
    state: Rc<LogState>,
    level: LogLevel,
}

impl<'js> IntoJsFunc<'js, ()> for ConsoleFunction {
    fn param_requirements() -> ParamRequirement {
        ParamRequirement::any()
    }

    fn call<'a>(&self, params: Params<'a, 'js>) -> rquickjs::Result<Value<'js>> {
        let ctx = params.ctx().clone();
        self.state.emit_params(&ctx, self.level, &params);
        Ok(Value::new_undefined(ctx))
    }
}

pub(super) fn install_natives<'js>(ctx: &Ctx<'js>, state: Rc<LogState>) -> rquickjs::Result<()> {
    let globals = ctx.globals();
    let debug = Function::new::<(), _>(
        ctx.clone(),
        ConsoleFunction {
            state: Rc::clone(&state),
            level: LogLevel::Debug,
        },
    )?;
    let info = Function::new::<(), _>(
        ctx.clone(),
        ConsoleFunction {
            state: Rc::clone(&state),
            level: LogLevel::Info,
        },
    )?;
    let warn = Function::new::<(), _>(
        ctx.clone(),
        ConsoleFunction {
            state: Rc::clone(&state),
            level: LogLevel::Warn,
        },
    )?;
    let error = Function::new::<(), _>(
        ctx.clone(),
        ConsoleFunction {
            state,
            level: LogLevel::Error,
        },
    )?;
    globals.set(limits::NATIVE_DEBUG, debug)?;
    globals.set(limits::NATIVE_INFO, info)?;
    globals.set(limits::NATIVE_WARN, warn)?;
    globals.set(limits::NATIVE_ERROR, error)?;
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn render_params<'js>(ctx: &Ctx<'js>, params: &Params<'_, 'js>) -> Vec<String> {
    let mut rendered = Vec::new();
    let mut remaining = limits::MAX_ENTRY_BYTES;
    let count = params.len().min(limits::MAX_ARGS);
    for index in 0..count {
        if remaining == 0 {
            break;
        }
        let Some(value) = params.arg(index) else {
            break;
        };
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

fn clamp_utf16_prefix(prefix: &str, max_bytes: usize, total_units: usize) -> String {
    let reserve = 32.min(max_bytes / 2);
    let initial = floor_char_boundary(prefix, max_bytes.saturating_sub(reserve));
    let prefix = &prefix[..initial];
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

fn js_string_length(ctx: &Ctx<'_>, raw: qjs::JSValue) -> usize {
    let raw_ctx = ctx.as_raw().as_ptr();
    // SAFETY: `raw` is a primitive string owned by `ctx`; reading its length
    // uses QuickJS's internal string fast path without running JS.
    let length = unsafe { qjs::JS_GetProperty(raw_ctx, raw, qjs::JS_ATOM_length as qjs::JSAtom) };
    // SAFETY: `JS_GetProperty` returns an owned `JSValue`; wrapping takes it.
    let length_value = unsafe { Value::from_raw(ctx.clone(), length) };
    length_value.as_int().unwrap_or(0).max(0) as usize
}

fn js_string_code_unit(ctx: &Ctx<'_>, raw: qjs::JSValue, index: usize) -> u16 {
    let raw_ctx = ctx.as_raw().as_ptr();
    // SAFETY: for a primitive string, index lookup returns a one-code-unit
    // string without consulting prototypes or calling JS.
    let character = unsafe { qjs::JS_GetPropertyUint32(raw_ctx, raw, index as u32) };
    if unsafe { qjs::JS_IsException(character) } {
        return 0;
    }
    let mut len: qjs::size_t = 0;
    // SAFETY: converting a one-code-unit string to UTF-16 cannot run JS.
    let pointer = unsafe { qjs::JS_ToCStringLenUTF16(raw_ctx, &mut len, character) };
    let unit = if pointer.is_null() || len == 0 {
        0
    } else {
        // SAFETY: QuickJS returned at least one UTF-16 code unit.
        unsafe { *pointer }
    };
    if !pointer.is_null() {
        // SAFETY: `pointer` came from `JS_ToCStringLenUTF16`.
        unsafe { qjs::JS_FreeCStringUTF16(raw_ctx, pointer) };
    }
    // SAFETY: `character` is an owned value returned by
    // `JS_GetPropertyUint32`.
    unsafe { qjs::JS_FreeValue(raw_ctx, character) };
    unit
}

fn bounded_js_string(ctx: &Ctx<'_>, raw: qjs::JSValue, max_bytes: usize) -> String {
    if max_bytes == 0 {
        return String::new();
    }
    let total_units = js_string_length(ctx, raw);
    if total_units == 0 {
        return String::new();
    }
    let read_units = total_units.min(max_bytes);
    let mut units = Vec::with_capacity(read_units);
    for index in 0..read_units {
        units.push(js_string_code_unit(ctx, raw, index));
    }
    let prefix = String::from_utf16_lossy(&units);
    if total_units <= read_units && prefix.len() <= max_bytes {
        prefix
    } else {
        clamp_utf16_prefix(&prefix, max_bytes, total_units)
    }
}

struct OwnedAtom {
    raw_ctx: *mut qjs::JSContext,
    atom: qjs::JSAtom,
}

impl Drop for OwnedAtom {
    fn drop(&mut self) {
        // SAFETY: the atom was duplicated for this guard in the same context.
        unsafe { qjs::JS_FreeAtom(self.raw_ctx, self.atom) };
    }
}

struct OwnProperty<'js> {
    flags: i32,
    value: Value<'js>,
    getter: Value<'js>,
    setter: Value<'js>,
}

impl OwnProperty<'_> {
    fn is_accessor(&self) -> bool {
        self.flags & qjs::JS_PROP_GETSET as i32 != 0
    }

    fn accessor_summary(&self) -> &'static str {
        match (self.getter.is_undefined(), self.setter.is_undefined()) {
            (false, false) => "[Getter/Setter]",
            (false, true) => "[Getter]",
            (true, false) => "[Setter]",
            (true, true) => "[Accessor]",
        }
    }
}

fn own_property<'js>(
    ctx: &Ctx<'js>,
    object: qjs::JSValue,
    atom: qjs::JSAtom,
) -> Option<OwnProperty<'js>> {
    let raw_ctx = ctx.as_raw().as_ptr();
    let mut desc = std::mem::MaybeUninit::<qjs::JSPropertyDescriptor>::uninit();
    // SAFETY: `object` is a non-proxy object whose own-property lookup does
    // not run JS; `desc` is initialized only when the call returns 1.
    let found = unsafe { qjs::JS_GetOwnProperty(raw_ctx, desc.as_mut_ptr(), object, atom) };
    if found != 1 {
        return None;
    }
    // SAFETY: `found == 1` means QuickJS initialized all descriptor fields
    // with owned values.
    let desc = unsafe { desc.assume_init() };
    Some(OwnProperty {
        flags: desc.flags,
        // SAFETY: the descriptor owns one reference to each value.
        value: unsafe { Value::from_raw(ctx.clone(), desc.value) },
        getter: unsafe { Value::from_raw(ctx.clone(), desc.getter) },
        setter: unsafe { Value::from_raw(ctx.clone(), desc.setter) },
    })
}

fn own_enumerable_string_keys(ctx: &Ctx<'_>, object: qjs::JSValue) -> (Vec<OwnedAtom>, u32) {
    let raw_ctx = ctx.as_raw().as_ptr();
    let mut tab: *mut qjs::JSPropertyEnum = std::ptr::null_mut();
    let mut len: u32 = 0;
    let flags = (qjs::JS_GPN_STRING_MASK | qjs::JS_GPN_ENUM_ONLY) as i32;
    // SAFETY: `object` is a non-proxy object with the ordinary Object class;
    // enumerating its own enumerable string keys cannot run JS.
    let result = unsafe { qjs::JS_GetOwnPropertyNames(raw_ctx, &mut tab, &mut len, object, flags) };
    if result < 0 || tab.is_null() {
        return (Vec::new(), 0);
    }
    let count = (len as usize).min(limits::MAX_OBJECT_KEYS);
    let mut keys = Vec::with_capacity(count);
    // SAFETY: QuickJS returned `len` entries in `tab`.
    unsafe {
        for index in 0..count {
            let atom = (*tab.add(index)).atom;
            let atom = qjs::JS_DupAtom(raw_ctx, atom);
            keys.push(OwnedAtom { raw_ctx, atom });
        }
        qjs::JS_FreePropertyEnum(raw_ctx, tab, len);
    }
    (keys, len)
}

fn atom_to_bounded_string(ctx: &Ctx<'_>, atom: qjs::JSAtom, max_bytes: usize) -> String {
    let raw_ctx = ctx.as_raw().as_ptr();
    // SAFETY: converting a property atom to its string value does not run JS.
    let raw_key = unsafe { qjs::JS_AtomToString(raw_ctx, atom) };
    // SAFETY: `JS_AtomToString` returns an owned value.
    let key = unsafe { Value::from_raw(ctx.clone(), raw_key) };
    if key.is_string() {
        bounded_js_string(ctx, key.as_raw(), max_bytes)
    } else {
        String::new()
    }
}

fn own_string_property(
    ctx: &Ctx<'_>,
    object: qjs::JSValue,
    name: &CStr,
    max_bytes: usize,
) -> Option<String> {
    let raw_ctx = ctx.as_raw().as_ptr();
    // SAFETY: `name` is a valid NUL-terminated string.
    let atom = unsafe { qjs::JS_NewAtom(raw_ctx, name.as_ptr()) };
    if atom == qjs::JS_ATOM_NULL {
        return None;
    }
    let property = own_property(ctx, object, atom);
    // SAFETY: the temporary atom belongs to this function.
    unsafe { qjs::JS_FreeAtom(raw_ctx, atom) };
    let property = property?;
    if property.is_accessor() || !property.value.is_string() {
        return None;
    }
    Some(bounded_js_string(ctx, property.value.as_raw(), max_bytes))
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
        if value.is_string() {
            self.write_string(value.as_raw(), nested, out);
            return;
        }
        if value.is_symbol() {
            out.push("[Symbol]");
            return;
        }
        if value.is_big_int() {
            out.push(&bigint_text(self.ctx, value));
            return;
        }
        if value.is_proxy() {
            out.push("[Proxy]");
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
        match class_name(self.ctx, value).as_deref() {
            Some("Object") => self.write_object(value, depth, out),
            Some(name) => {
                out.push("[");
                out.push(name);
                out.push("]");
            }
            None => {
                out.push("[Object]");
            }
        }
    }

    fn write_string(&self, raw: qjs::JSValue, nested: bool, out: &mut Bounded) {
        let clamped = bounded_js_string(self.ctx, raw, limits::MAX_VALUE_STRING_BYTES);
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
    }

    fn write_error(&self, value: &Value<'js>, out: &mut Bounded) {
        out.push("[Error");
        if let Some(message) = own_string_property(
            self.ctx,
            value.as_raw(),
            c"message",
            limits::MAX_VALUE_STRING_BYTES,
        ) && !message.is_empty()
        {
            out.push(": ");
            out.push(&message);
        }
        out.push("]");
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
        let raw = value.as_raw();
        let raw_ctx = self.ctx.as_raw().as_ptr();
        let mut length: i64 = 0;
        // SAFETY: `value` is a non-proxy Array; length is an own data property
        // and cannot invoke getters or proxy traps.
        if unsafe { qjs::JS_GetLength(raw_ctx, raw, &mut length) } < 0 {
            out.push("[Array]");
            return;
        }
        let length = u64::try_from(length).unwrap_or(0);
        let count = length.min(limits::MAX_ARRAY_ITEMS as u64) as usize;
        self.stack.push(identity);
        out.push("[");
        for index in 0..count {
            if out.truncated {
                break;
            }
            if index > 0 {
                out.push(", ");
            }
            // SAFETY: creating a numeric atom does not run JS.
            let atom = unsafe { qjs::JS_NewAtomUInt32(raw_ctx, index as u32) };
            if atom == qjs::JS_ATOM_NULL {
                out.push("[Error]");
                continue;
            }
            let property = own_property(self.ctx, raw, atom);
            // SAFETY: the atom belongs to this iteration.
            unsafe { qjs::JS_FreeAtom(raw_ctx, atom) };
            match property {
                Some(property) if property.is_accessor() => {
                    out.push(property.accessor_summary());
                }
                Some(property) => self.write_value(&property.value, depth + 1, true, out),
                None => {
                    out.push("undefined");
                }
            }
        }
        if length > count as u64 && !out.truncated {
            out.push(&format!(", …(+{} more)", length - count as u64));
        }
        out.push("]");
        self.stack.pop();
    }

    fn write_object(&mut self, value: &Value<'js>, depth: usize, out: &mut Bounded) {
        if depth >= limits::MAX_DEPTH {
            out.push("[MaxDepth]");
            return;
        }
        let identity = identity(value);
        if self.stack.contains(&identity) {
            out.push("[Circular]");
            return;
        }
        let raw = value.as_raw();
        let (keys, total) = own_enumerable_string_keys(self.ctx, raw);
        let count = keys.len();
        self.stack.push(identity);
        out.push("{");
        let mut written = 0usize;
        for key in keys {
            if out.truncated {
                break;
            }
            let key_text = atom_to_bounded_string(self.ctx, key.atom, MAX_KEY_BYTES);
            let quoted = serde_json::to_string(&key_text).unwrap_or_else(|_| "\"…\"".into());
            let Some(property) = own_property(self.ctx, raw, key.atom) else {
                if written > 0 {
                    out.push(", ");
                }
                out.push(&quoted);
                out.push(": [Error]");
                written += 1;
                continue;
            };
            if !property.is_accessor() && property.value.is_undefined() {
                continue;
            }
            if written > 0 {
                out.push(", ");
            }
            out.push(&quoted);
            out.push(": ");
            if property.is_accessor() {
                out.push(property.accessor_summary());
            } else {
                self.write_value(&property.value, depth + 1, true, out);
            }
            written += 1;
        }
        if total as usize > count && !out.truncated {
            if written > 0 {
                out.push(", ");
            }
            out.push(&format!("…(+{} more)", total as usize - count));
        }
        out.push("}");
        self.stack.pop();
    }
}

fn bigint_text(ctx: &Ctx<'_>, value: &Value<'_>) -> String {
    let raw = value.as_raw();
    let tag = unsafe { qjs::JS_VALUE_GET_TAG(raw) };
    if tag == qjs::JS_TAG_SHORT_BIG_INT {
        // SAFETY: short BigInts store their signed 32-bit value inline.
        let short = unsafe { qjs::JS_VALUE_GET_INT(raw) };
        return short.to_string();
    }
    let raw_ctx = ctx.as_raw().as_ptr();
    let mut signed: i64 = 0;
    // SAFETY: `value` is a primitive BigInt; conversion cannot run JS.
    if unsafe { qjs::JS_ToBigInt64(raw_ctx, &mut signed, raw) } == 0 {
        // SAFETY: creating a comparison BigInt does not run JS.
        let check = unsafe { qjs::JS_NewBigInt64(raw_ctx, signed) };
        // SAFETY: both operands are BigInt primitives in this context.
        let equal = unsafe { qjs::JS_IsStrictEqual(raw_ctx, check, raw) };
        // SAFETY: `check` is owned.
        unsafe { qjs::JS_FreeValue(raw_ctx, check) };
        if equal {
            return signed.to_string();
        }
    }
    let mut unsigned: u64 = 0;
    // SAFETY: `value` is a primitive BigInt; conversion cannot run JS.
    if unsafe { qjs::JS_ToBigUint64(raw_ctx, &mut unsigned, raw) } == 0 {
        // SAFETY: creating a comparison BigInt does not run JS.
        let check = unsafe { qjs::JS_NewBigUint64(raw_ctx, unsigned) };
        // SAFETY: both operands are BigInt primitives in this context.
        let equal = unsafe { qjs::JS_IsStrictEqual(raw_ctx, check, raw) };
        // SAFETY: `check` is owned.
        unsafe { qjs::JS_FreeValue(raw_ctx, check) };
        if equal {
            return unsigned.to_string();
        }
    }
    "[BigInt]".into()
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
    // SAFETY: reading the pointer bits from a live JSValue has no side effects
    // and works for both 32-bit (u64 encoding) and 64-bit (NaN-boxed) builds.
    unsafe { qjs::JS_VALUE_GET_PTR(value.as_raw()) as usize }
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
        let mut len: qjs::size_t = 0;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn entry(index: usize) -> LogEntry {
        LogEntry {
            level: LogLevel::Info,
            at: index as u64,
            args: vec![format!("entry-{index}")],
        }
    }

    #[test]
    fn flush_into_drops_full_queue_and_reports_loss_later() {
        let state = LogState::new(true);
        for index in 0..130 {
            state.push_entry(entry(index));
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        state.flush_into(&sender);
        let first = receiver.try_recv().expect("first batch should be queued");
        match first {
            WorkerFrame::LogBatch { entries, dropped } => {
                assert_eq!(entries.len(), limits::MAX_BATCH_ENTRIES);
                assert_eq!(dropped, 0);
            }
            other => panic!("unexpected frame: {other:?}"),
        }
        assert!(receiver.try_recv().is_err());
        assert!(state.inner.borrow().pending.is_empty());
        let dropped = state.dropped.get();
        assert_eq!(dropped, (64 + 2) as u64);

        state.flush_into(&sender);
        let report = receiver
            .try_recv()
            .expect("dropped entries should be reported");
        match report {
            WorkerFrame::LogBatch { entries, dropped } => {
                assert!(entries.is_empty());
                assert_eq!(dropped, 66);
            }
            other => panic!("unexpected frame: {other:?}"),
        }
        assert_eq!(state.reported_dropped.get(), 66);

        state.flush_into(&sender);
        assert!(receiver.try_recv().is_err());
    }
}
