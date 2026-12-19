//! Private native codec bridge for the QuickJS logic and standard contexts.
//!
//! The bridge exposes only pure text/Base64 operations. It is installed on a
//! temporary global before the platform/SDK modules evaluate, removed by those
//! modules, and never exposed to plugin code. Host switches only select the
//! implementation for new invocations; a native failure is returned directly
//! and never retried through the JavaScript path.

use super::{Budget, InvocationState};
use plugin_platform_codec::{Base64Error, CodecError, TextDecodeOptions, base64, text};
use rquickjs::function::Func;
use rquickjs::{
    Array, Ctx, Error as JsError, Exception, Object, String as JsString, TypedArray, Value,
};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Instant,
};

const MAX_NATIVE_BYTES: usize = 48 * 1024 * 1024;
const MAX_BASE64_ENCODE_BYTES: usize = 16 * 1024 * 1024;
const MAX_BASE64_ENCODED_CHARS: usize = 24 * 1024 * 1024;
const CHUNK_UNITS: usize = 8 * 1024;
const CHUNK_BYTES: usize = 3 * 16 * 1024;
const CHECK_INTERVAL: usize = 64 * 1024;
const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Default)]
pub(super) struct NativeCodecStats {
    active: AtomicUsize,
    peak: AtomicUsize,
    total: AtomicU64,
    calls: AtomicU64,
    text_calls: AtomicU64,
    base64_calls: AtomicU64,
}

#[cfg(test)]
pub(super) struct NativeCodecSnapshot {
    pub(super) active_bytes: usize,
    pub(super) peak_bytes: usize,
    pub(super) total_bytes: u64,
    pub(super) calls: u64,
    pub(super) text_calls: u64,
    pub(super) base64_calls: u64,
}

impl NativeCodecStats {
    #[cfg(test)]
    pub(super) fn snapshot(&self) -> NativeCodecSnapshot {
        NativeCodecSnapshot {
            active_bytes: self.active.load(Ordering::Acquire),
            peak_bytes: self.peak.load(Ordering::Acquire),
            total_bytes: self.total.load(Ordering::Relaxed),
            calls: self.calls.load(Ordering::Relaxed),
            text_calls: self.text_calls.load(Ordering::Relaxed),
            base64_calls: self.base64_calls.load(Ordering::Relaxed),
        }
    }

    fn note_text(&self) {
        self.text_calls.fetch_add(1, Ordering::Relaxed);
    }

    fn note_base64(&self) {
        self.base64_calls.fetch_add(1, Ordering::Relaxed);
    }

    fn reserve(self: &Arc<Self>, bytes: usize) -> Result<NativeBufferGuard, BridgeError> {
        if bytes == 0 {
            return Ok(NativeBufferGuard {
                stats: Arc::clone(self),
                bytes: 0,
            });
        }
        loop {
            let active = self.active.load(Ordering::Acquire);
            let next = active.checked_add(bytes).ok_or(BridgeError::Limit)?;
            if next > MAX_NATIVE_BYTES {
                return Err(BridgeError::Limit);
            }
            if self
                .active
                .compare_exchange(active, next, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                let mut peak = self.peak.load(Ordering::Acquire);
                while next > peak {
                    match self.peak.compare_exchange(
                        peak,
                        next,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ) {
                        Ok(_) => break,
                        Err(observed) => peak = observed,
                    }
                }
                self.total.fetch_add(bytes as u64, Ordering::Relaxed);
                self.calls.fetch_add(1, Ordering::Relaxed);
                return Ok(NativeBufferGuard {
                    stats: Arc::clone(self),
                    bytes,
                });
            }
        }
    }
}

struct NativeBufferGuard {
    stats: Arc<NativeCodecStats>,
    bytes: usize,
}

impl Drop for NativeBufferGuard {
    fn drop(&mut self) {
        self.stats.active.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

#[derive(Clone)]
pub(super) struct CodecControl {
    deadline: Arc<Mutex<Option<Instant>>>,
    expired: Arc<AtomicBool>,
    current: Arc<Mutex<Option<Arc<InvocationState>>>>,
    instance_cancelled: Arc<AtomicBool>,
}

impl CodecControl {
    pub(super) fn from_budget(budget: &Budget) -> Self {
        Self {
            deadline: Arc::clone(&budget.deadline),
            expired: Arc::clone(&budget.expired),
            current: Arc::clone(&budget.current),
            instance_cancelled: Arc::clone(&budget.instance_cancelled),
        }
    }

    fn abort(&self) -> Option<(&'static str, &'static str)> {
        let instance_cancelled = self.instance_cancelled.load(Ordering::Acquire);
        let state = self.current.lock().ok().and_then(|slot| slot.clone());
        if instance_cancelled || state.as_ref().is_some_and(|state| state.is_cancelled()) {
            let timeout = !instance_cancelled
                && state
                    .and_then(|state| state.reason())
                    .is_some_and(|reason| reason == super::super::protocol::CancelReason::Timeout);
            return Some(if timeout {
                ("timeout", "插件执行已超时")
            } else {
                ("cancelled", "插件操作已取消")
            });
        }
        if self.expired.load(Ordering::Relaxed) {
            return Some(("timeout", "插件执行已超时"));
        }
        let overdue = self
            .deadline
            .lock()
            .ok()
            .and_then(|value| *value)
            .is_some_and(|limit| Instant::now() >= limit);
        if overdue {
            self.expired.store(true, Ordering::Relaxed);
            return Some(("timeout", "插件执行已超时"));
        }
        None
    }

    fn check(&self) -> Result<(), BridgeError> {
        if let Some((code, message)) = self.abort() {
            return Err(BridgeError::Control(code, message));
        }
        Ok(())
    }
}

enum BridgeError {
    Codec(CodecError),
    Control(&'static str, &'static str),
    Limit,
    InvalidArgument(&'static str),
    Internal,
}

impl BridgeError {
    fn throw(self, ctx: &Ctx<'_>) -> JsError {
        match self {
            Self::Codec(CodecError::UnsupportedLabel) => {
                Exception::throw_range(ctx, "Only UTF-8 is available")
            }
            Self::Codec(CodecError::StreamingUnsupported) => {
                Exception::throw_type(ctx, "Streaming text decoding is unavailable")
            }
            Self::Codec(CodecError::InvalidUtf8) => {
                Exception::throw_type(ctx, "Invalid UTF-8 input")
            }
            Self::Codec(
                CodecError::InvalidBase64(_)
                | CodecError::OutputLimitExceeded { .. }
                | CodecError::OutputTooSmall { .. },
            ) => throw_coded(
                ctx,
                "limit_exceeded",
                "Codec output exceeds the native limit",
            ),
            Self::Control(code, message) => throw_coded(ctx, code, message),
            Self::Limit => throw_coded(
                ctx,
                "limit_exceeded",
                "Codec output exceeds the native limit",
            ),
            Self::InvalidArgument(message) => Exception::throw_type(ctx, message),
            Self::Internal => throw_coded(ctx, "internal", "Codec operation failed"),
        }
    }
}

impl From<CodecError> for BridgeError {
    fn from(value: CodecError) -> Self {
        Self::Codec(value)
    }
}

fn throw_coded(ctx: &Ctx<'_>, code: &'static str, message: &'static str) -> JsError {
    match Exception::from_message(ctx.clone(), message) {
        Ok(exception) => {
            let _ = exception.as_object().set("code", code);
            exception.throw()
        }
        Err(error) => error,
    }
}

fn try_buffer(bytes: usize) -> Result<Vec<u8>, BridgeError> {
    let mut buffer = Vec::new();
    buffer
        .try_reserve_exact(bytes)
        .map_err(|_| BridgeError::Limit)?;
    buffer.resize(bytes, 0);
    Ok(buffer)
}

fn try_units(capacity: usize) -> Result<Vec<u16>, BridgeError> {
    let mut units = Vec::new();
    units
        .try_reserve_exact(capacity)
        .map_err(|_| BridgeError::Limit)?;
    Ok(units)
}

fn utf8_width(value: u32) -> usize {
    if value < 0x80 {
        1
    } else if value < 0x800 {
        2
    } else if value < 0x10000 {
        3
    } else {
        4
    }
}

fn next_scalar(units: &[u16], index: usize) -> (u32, usize) {
    let unit = units[index];
    if (0xd800..=0xdbff).contains(&unit) {
        if let Some(&low) = units.get(index + 1)
            && (0xdc00..=0xdfff).contains(&low)
        {
            let high = u32::from(unit - 0xd800);
            let low = u32::from(low - 0xdc00);
            return (0x10000 + ((high << 10) | low), 2);
        }
        return (0xfffd, 1);
    }
    if (0xdc00..=0xdfff).contains(&unit) {
        return (0xfffd, 1);
    }
    (u32::from(unit), 1)
}

/// Parse QuickJS WTF-8 code units without losing lone surrogates.
fn parse_wtf8(
    bytes: &[u8],
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> Result<(Vec<u16>, NativeBufferGuard), BridgeError> {
    let reserve = bytes.len().checked_mul(2).ok_or(BridgeError::Limit)?;
    let guard = stats.reserve(reserve)?;
    let mut units = try_units(bytes.len())?;
    let mut index = 0usize;
    while index < bytes.len() {
        if index.is_multiple_of(CHECK_INTERVAL) {
            control.check()?;
        }
        let first = bytes[index];
        if first < 0x80 {
            units.push(u16::from(first));
            index += 1;
        } else if (0xc2..=0xdf).contains(&first)
            && bytes
                .get(index + 1)
                .is_some_and(|byte| (0x80..=0xbf).contains(byte))
        {
            let value = (u32::from(first & 0x1f) << 6) | u32::from(bytes[index + 1] & 0x3f);
            units.push(value as u16);
            index += 2;
        } else if (0xe0..=0xef).contains(&first)
            && bytes
                .get(index + 1)
                .is_some_and(|byte| (0x80..=0xbf).contains(byte))
            && bytes
                .get(index + 2)
                .is_some_and(|byte| (0x80..=0xbf).contains(byte))
        {
            let value = (u32::from(first & 0x0f) << 12)
                | (u32::from(bytes[index + 1] & 0x3f) << 6)
                | u32::from(bytes[index + 2] & 0x3f);
            units.push(u16::try_from(value).unwrap_or(0xfffd));
            index += 3;
        } else if (0xf0..=0xf4).contains(&first)
            && bytes
                .get(index + 1)
                .is_some_and(|byte| (0x80..=0xbf).contains(byte))
            && bytes
                .get(index + 2)
                .is_some_and(|byte| (0x80..=0xbf).contains(byte))
            && bytes
                .get(index + 3)
                .is_some_and(|byte| (0x80..=0xbf).contains(byte))
        {
            let value = (u32::from(first & 0x07) << 18)
                | (u32::from(bytes[index + 1] & 0x3f) << 12)
                | (u32::from(bytes[index + 2] & 0x3f) << 6)
                | u32::from(bytes[index + 3] & 0x3f);
            if (0x10000..=0x10ffff).contains(&value) {
                let scalar = value - 0x10000;
                units.push((0xd800 + (scalar >> 10)) as u16);
                units.push((0xdc00 + (scalar & 0x3ff)) as u16);
            } else {
                units.push(0xfffd);
            }
            index += 4;
        } else {
            units.push(0xfffd);
            index += 1;
        }
    }
    control.check()?;
    Ok((units, guard))
}

fn wtf8_unit_count(bytes: &[u8]) -> usize {
    let mut count = 0usize;
    let mut index = 0usize;
    while index < bytes.len() {
        let first = bytes[index];
        if first < 0x80 {
            index += 1;
            count += 1;
        } else if (0xc2..=0xdf).contains(&first) {
            index += if bytes.get(index + 1).is_some() { 2 } else { 1 };
            count += 1;
        } else if (0xe0..=0xef).contains(&first) {
            index += if bytes.get(index + 2).is_some() { 3 } else { 1 };
            count += 1;
        } else if (0xf0..=0xf4).contains(&first) {
            index += if bytes.get(index + 3).is_some() { 4 } else { 1 };
            count += 2;
        } else {
            index += 1;
            count += 1;
        }
    }
    count
}

fn encoded_units_len(units: &[u16], control: &CodecControl) -> Result<usize, BridgeError> {
    let mut bytes = 0usize;
    let mut index = 0usize;
    while index < units.len() {
        if index.is_multiple_of(CHECK_INTERVAL) {
            control.check()?;
        }
        let (value, consumed) = next_scalar(units, index);
        bytes = bytes
            .checked_add(utf8_width(value))
            .ok_or(BridgeError::Limit)?;
        index += consumed;
    }
    control.check()?;
    Ok(bytes)
}

fn write_units_into(
    units: &[u16],
    control: &CodecControl,
    output: &mut [u8],
) -> Result<usize, BridgeError> {
    let mut read = 0usize;
    let mut written = 0usize;
    while read < units.len() {
        control.check()?;
        let mut end = (read + CHUNK_UNITS).min(units.len());
        if end < units.len()
            && (0xd800..=0xdbff).contains(&units[end - 1])
            && (0xdc00..=0xdfff).contains(&units[end])
        {
            end -= 1;
        }
        if end == read {
            end = (read + 1).min(units.len());
        }
        let encoded = text::encode_into(&units[read..end], &mut output[written..]);
        if encoded.read != end - read {
            return Err(BridgeError::Internal);
        }
        read = end;
        written += encoded.written;
    }
    Ok(written)
}

fn encode_full(
    bytes: &[u8],
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> Result<Vec<u8>, BridgeError> {
    stats.note_text();
    let (units, _units_guard) = parse_wtf8(bytes, control, stats)?;
    let output_len = encoded_units_len(&units, control)?;
    let _output_guard = stats.reserve(output_len)?;
    let mut output = try_buffer(output_len)?;
    let written = write_units_into(&units, control, &mut output)?;
    if written != output_len {
        return Err(BridgeError::Internal);
    }
    Ok(output)
}

fn encode_into_fit(
    units: &[u16],
    capacity: usize,
    control: &CodecControl,
) -> Result<(usize, usize), BridgeError> {
    let mut read = 0usize;
    let mut written = 0usize;
    while read < units.len() {
        if read.is_multiple_of(CHECK_INTERVAL) {
            control.check()?;
        }
        let (value, consumed) = next_scalar(units, read);
        let width = utf8_width(value);
        let Some(next) = written.checked_add(width) else {
            break;
        };
        if next > capacity {
            break;
        }
        read += consumed;
        written = next;
    }
    control.check()?;
    Ok((read, written))
}

fn encode_into_buffer(
    bytes: &[u8],
    capacity: usize,
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> Result<(usize, usize, Vec<u8>), BridgeError> {
    stats.note_text();
    let (units, _units_guard) = parse_wtf8(bytes, control, stats)?;
    let (read, written) = encode_into_fit(&units, capacity, control)?;
    let _output_guard = stats.reserve(written)?;
    let mut output = try_buffer(written)?;
    let actual = write_units_into(&units[..read], control, &mut output)?;
    if actual != written {
        return Err(BridgeError::Internal);
    }
    Ok((read, written, output))
}

fn decode_text(
    bytes: &[u8],
    fatal: bool,
    ignore_bom: bool,
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> Result<String, BridgeError> {
    stats.note_text();
    control.check()?;
    let units_reserve = bytes.len().checked_mul(2).ok_or(BridgeError::Limit)?;
    let _units_guard = stats.reserve(units_reserve)?;
    let options = TextDecodeOptions {
        fatal,
        ignore_bom,
        stream: false,
    };
    let units = text::decode_bounded(bytes, options, bytes.len())?;
    control.check()?;
    let output_len = encoded_units_len(&units, control)?;
    let _output_guard = stats.reserve(output_len)?;
    let mut output = String::with_capacity(output_len);
    for character in char::decode_utf16(units.iter().copied()) {
        match character {
            Ok(value) => output.push(value),
            Err(_) => output.push('\u{FFFD}'),
        }
    }
    if output.len() != output_len {
        return Err(BridgeError::Internal);
    }
    control.check()?;
    Ok(output)
}

fn encode_base64(
    bytes: &[u8],
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> Result<String, BridgeError> {
    stats.note_base64();
    if bytes.len() > MAX_BASE64_ENCODE_BYTES {
        return Err(BridgeError::Limit);
    }
    control.check()?;
    let required = base64::encoded_len(bytes.len()).ok_or(BridgeError::Limit)?;
    let _output_guard = stats.reserve(required)?;
    let mut output = try_buffer(required)?;
    let mut written = 0usize;
    for chunk in bytes.chunks(CHUNK_BYTES) {
        control.check()?;
        let needed = base64::encoded_len(chunk.len()).ok_or(BridgeError::Limit)?;
        let encoded = base64::encode_into(chunk, &mut output[written..written + needed])?;
        if encoded != needed {
            return Err(BridgeError::Internal);
        }
        written += encoded;
    }
    if written != required {
        return Err(BridgeError::Internal);
    }
    String::from_utf8(output).map_err(|_| BridgeError::Internal)
}

fn decode_base64(
    bytes: &[u8],
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> Result<Option<Vec<u8>>, BridgeError> {
    stats.note_base64();
    if bytes.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let ascii = bytes.iter().all(|byte| *byte < 0x80);
    let units = if ascii {
        bytes.len()
    } else {
        wtf8_unit_count(bytes)
    };
    if !ascii || units % 4 != 0 || units > MAX_BASE64_ENCODED_CHARS {
        return Ok(None);
    }
    control.check()?;
    let Ok(encoded) = std::str::from_utf8(bytes) else {
        return Ok(None);
    };
    let groups = bytes.len() / 4;
    let mut expected = groups.checked_mul(3).ok_or(BridgeError::Limit)?;
    if bytes.last() == Some(&b'=') {
        expected -= if bytes.len() >= 2 && bytes[bytes.len() - 2] == b'=' {
            2
        } else {
            1
        };
    }
    let scratch = if encoded.len() > CHECK_INTERVAL {
        (CHECK_INTERVAL / 4) * 3
    } else {
        0
    };
    let _scratch_guard = stats.reserve(scratch)?;
    let _output_guard = stats.reserve(expected)?;
    let mut output = Vec::new();
    output
        .try_reserve_exact(expected)
        .map_err(|_| BridgeError::Limit)?;
    let mut start = 0usize;
    while start < encoded.len() {
        control.check()?;
        let end = (start + CHECK_INTERVAL).min(encoded.len());
        let piece = &encoded[start..end];
        let last = end == encoded.len();
        if !last && piece.as_bytes().contains(&b'=') {
            return Ok(None);
        }
        let decoded = match decode_sdk_piece(piece) {
            Ok(decoded) => decoded,
            Err(CodecError::InvalidBase64(
                Base64Error::InvalidLength
                | Base64Error::InvalidCharacter
                | Base64Error::InvalidPadding
                | Base64Error::NonCanonicalPadding,
            )) => return Ok(None),
            Err(_) => return Err(BridgeError::Internal),
        };
        output.extend_from_slice(&decoded);
        start = end;
    }
    if output.len() != expected {
        return Err(BridgeError::Internal);
    }
    Ok(Some(output))
}

fn base64_index(byte: u8) -> Option<u8> {
    BASE64_ALPHABET
        .iter()
        .position(|candidate| *candidate == byte)
        .map(|index| index as u8)
}

/// The legacy SDK decoder ignored unused trailing bits in the final quantum.
///
/// Keep the strict Rust library untouched, but normalize only that trailing
/// quantum inside the SDK bridge before decoding so embedded padding rules are
/// still validated by the strict decoder.
fn decode_sdk_piece(piece: &str) -> Result<Vec<u8>, CodecError> {
    match base64::decode(piece) {
        Err(CodecError::InvalidBase64(Base64Error::NonCanonicalPadding)) => {
            let mut normalized = piece.as_bytes().to_vec();
            let len = normalized.len();
            if len < 4 || normalized[len - 1] != b'=' {
                return Err(CodecError::InvalidBase64(Base64Error::NonCanonicalPadding));
            }
            let (index, mask) = if normalized[len - 2] == b'=' {
                (len - 3, 0x30u8)
            } else {
                (len - 2, 0x3cu8)
            };
            let value = base64_index(normalized[index])
                .ok_or(CodecError::InvalidBase64(Base64Error::InvalidCharacter))?;
            normalized[index] = BASE64_ALPHABET[(value & mask) as usize];
            let normalized = std::str::from_utf8(&normalized)
                .map_err(|_| CodecError::InvalidBase64(Base64Error::InvalidCharacter))?;
            base64::decode(normalized)
        }
        other => other,
    }
}

/// Run a pure operation over a borrowed JS byte view without re-entering JS.
fn with_bytes<'js, T>(
    input: &TypedArray<'js, u8>,
    operation: impl FnOnce(&[u8]) -> Result<T, BridgeError>,
) -> Result<T, BridgeError> {
    let raw = input
        .as_raw()
        .ok_or(BridgeError::InvalidArgument("Uint8Array is detached"))?;
    // SAFETY: `raw` belongs to the JS typed array currently passed into this
    // synchronous callback. The closure performs only bounded pure Rust work
    // and never calls back into the engine, so the view cannot detach or move.
    // No pointer escapes this scope.
    {
        let bytes = unsafe { raw.as_ref() };
        operation(bytes)
    }
}

fn text_encode<'js>(
    ctx: Ctx<'js>,
    input: JsString<'js>,
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> rquickjs::Result<Value<'js>> {
    let cstring = input.to_cstring()?;
    let bytes = cstring.as_bytes();
    let outcome = encode_full(bytes, control, stats);
    match outcome {
        Ok(output) => Ok(TypedArray::new(ctx, output)?.into_value()),
        Err(error) => Err(error.throw(&ctx)),
    }
}

fn text_encode_into<'js>(
    ctx: Ctx<'js>,
    input: JsString<'js>,
    capacity: usize,
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> rquickjs::Result<Value<'js>> {
    let cstring = input.to_cstring()?;
    let bytes = cstring.as_bytes();
    match encode_into_buffer(bytes, capacity, control, stats) {
        Ok((read, written, output)) => {
            let array = Array::new(ctx.clone())?;
            array.set(0, read)?;
            array.set(1, written)?;
            array.set(2, TypedArray::new(ctx.clone(), output)?)?;
            Ok(array.into_value())
        }
        Err(error) => Err(error.throw(&ctx)),
    }
}

fn text_decode<'js>(
    ctx: Ctx<'js>,
    input: TypedArray<'js, u8>,
    fatal: bool,
    ignore_bom: bool,
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> rquickjs::Result<Value<'js>> {
    let outcome = with_bytes(&input, |bytes| {
        decode_text(bytes, fatal, ignore_bom, control, stats)
    });
    match outcome {
        Ok(output) => Ok(JsString::from_str(ctx, &output)?.into_value()),
        Err(error) => Err(error.throw(&ctx)),
    }
}

fn base64_encode<'js>(
    ctx: Ctx<'js>,
    input: TypedArray<'js, u8>,
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> rquickjs::Result<Value<'js>> {
    let outcome = with_bytes(&input, |bytes| encode_base64(bytes, control, stats));
    match outcome {
        Ok(output) => Ok(JsString::from_str(ctx, &output)?.into_value()),
        Err(error) => Err(error.throw(&ctx)),
    }
}

fn base64_decode<'js>(
    ctx: Ctx<'js>,
    input: JsString<'js>,
    control: &CodecControl,
    stats: &Arc<NativeCodecStats>,
) -> rquickjs::Result<Value<'js>> {
    let cstring = input.to_cstring()?;
    let bytes = cstring.as_bytes();
    let outcome = decode_base64(bytes, control, stats);
    match outcome {
        Ok(Some(output)) => Ok(TypedArray::new(ctx, output)?.into_value()),
        Ok(None) => Ok(JsString::from_str(ctx, "invalid_argument")?.into_value()),
        Err(error) => Err(error.throw(&ctx)),
    }
}

pub(super) fn install<'js>(
    ctx: &Ctx<'js>,
    control: CodecControl,
    stats: Arc<NativeCodecStats>,
) -> rquickjs::Result<()> {
    let bridge = Object::new(ctx.clone())?;
    {
        let control = control.clone();
        let stats = Arc::clone(&stats);
        bridge.set(
            "textEncode",
            Func::from(move |ctx: Ctx<'js>, input: JsString<'js>| {
                text_encode(ctx, input, &control, &stats)
            }),
        )?;
    }
    {
        let control = control.clone();
        let stats = Arc::clone(&stats);
        bridge.set(
            "textEncodeInto",
            Func::from(
                move |ctx: Ctx<'js>, input: JsString<'js>, capacity: usize| {
                    text_encode_into(ctx, input, capacity, &control, &stats)
                },
            ),
        )?;
    }
    {
        let control = control.clone();
        let stats = Arc::clone(&stats);
        bridge.set(
            "textDecode",
            Func::from(
                move |ctx: Ctx<'js>, input: TypedArray<'js, u8>, fatal: bool, ignore_bom: bool| {
                    text_decode(ctx, input, fatal, ignore_bom, &control, &stats)
                },
            ),
        )?;
    }
    {
        let control = control.clone();
        let stats = Arc::clone(&stats);
        bridge.set(
            "base64Encode",
            Func::from(move |ctx: Ctx<'js>, input: TypedArray<'js, u8>| {
                base64_encode(ctx, input, &control, &stats)
            }),
        )?;
    }
    bridge.set(
        "base64Decode",
        Func::from(move |ctx: Ctx<'js>, input: JsString<'js>| {
            base64_decode(ctx, input, &control, &stats)
        }),
    )?;
    ctx.globals().set("__bilimusicPrivateNativeCodec", bridge)
}

pub(super) fn install_text_hook<'js>(
    ctx: &Ctx<'js>,
) -> rquickjs::Result<Option<rquickjs::Function<'js>>> {
    ctx.eval::<(), _>(super::super::PLATFORM_SOURCE)?;
    let globals = ctx.globals();
    let hook: Option<rquickjs::Function<'js>> = globals.get("__bilimusicPrivateTextCodecMode")?;
    globals.remove("__bilimusicPrivateTextCodecMode")?;
    globals.remove("__bilimusicPrivateNativeCodec")?;
    Ok(hook)
}

pub(super) fn capture_sdk_hook<'js>(
    ctx: &Ctx<'js>,
) -> rquickjs::Result<Option<rquickjs::Function<'js>>> {
    let globals = ctx.globals();
    let hook: Option<rquickjs::Function<'js>> = globals.get("__bilimusicPrivateSdkCodecMode")?;
    globals.remove("__bilimusicPrivateSdkCodecMode")?;
    globals.remove("__bilimusicPrivateNativeCodec")?;
    Ok(hook)
}

pub(super) fn apply_mode(
    hooks: &[Option<rquickjs::Function<'_>>],
    mode: u8,
) -> rquickjs::Result<()> {
    for hook in hooks.iter().flatten() {
        hook.call::<_, ()>((u32::from(mode),))?;
    }
    Ok(())
}
