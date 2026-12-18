//! Restricted direct path for Blob chunk reads and writes.
//!
//! Only the normal logical plugin context is eligible. The adapter validates
//! the same argument shapes and limits as the SDK/frontend bridge, then calls
//! the shared Rust authorization case with the runtime-owned owner. It never
//! emits a frontend RPC request and never falls back to the legacy IPC path.

use super::*;
use crate::interface::plugin_platform::{DirectAdapter, DirectLease};
use crate::plugin_runtime::PluginCall;
use base64::{
    Engine, alphabet,
    engine::{GeneralPurpose, GeneralPurposeConfig},
};
use serde_json::Value;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_BASE64_CHARS: usize = 24 * 1024 * 1024;
const MAX_READ_BYTES: u64 = 1_048_576;

fn invalid_count() -> PluginFailure {
    PluginFailure::new("invalid_argument", "Invalid number of SDK arguments")
}

fn invalid_argument() -> PluginFailure {
    let mut failure = PluginFailure::new("invalid_argument", "Invalid SDK argument");
    failure.field = Some("0".into());
    failure
}

fn text_handle(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    if text.is_empty() || text.contains('\0') || text.encode_utf16().count() > 512 {
        return None;
    }
    Some(text.to_owned())
}

fn integer(value: &Value, min: u64, max: u64) -> Option<u64> {
    if let Some(value) = value.as_u64() {
        return (value >= min && value <= max).then_some(value);
    }
    let value = value.as_f64()?;
    if !value.is_finite() || value.fract() != 0.0 || value < 0.0 || value > MAX_SAFE_INTEGER as f64
    {
        return None;
    }
    let value = value as u64;
    (value >= min && value <= max).then_some(value)
}

fn valid_base64_shape(encoded: &str) -> bool {
    let bytes = encoded.as_bytes();
    if bytes.len() > MAX_BASE64_CHARS || !bytes.len().is_multiple_of(4) {
        return false;
    }
    let mut padding = 0usize;
    while padding < bytes.len() && bytes[bytes.len() - 1 - padding] == b'=' {
        padding += 1;
        if padding > 2 {
            return false;
        }
    }
    bytes[..bytes.len() - padding].iter().all(|byte| {
        matches!(
            byte,
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/'
        )
    })
}

fn decode_direct_bytes(encoded: &str) -> Result<Vec<u8>, PluginFailure> {
    let engine = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
    );
    engine
        .decode(encoded.as_bytes())
        .map_err(|_| PluginFailure::new("invalid_argument", "无效的二进制数据"))
}

/// Validates `blob.read`/`blob.write` arguments without the frontend bridge.
///
/// Shape checks mirror the generated SDK contract and the byte/offset limits
/// mirror `io.ts`; conditional uploads, finish and all other Blob methods stay
/// on the legacy IPC path.
pub(super) enum DirectRequest {
    Read {
        read_id: String,
        offset: u64,
        length: u64,
    },
    WriteUpload {
        upload_id: String,
        offset: u64,
        encoded: String,
    },
}

impl DirectRequest {
    fn decode(self) -> Result<BlobCall, PluginFailure> {
        match self {
            Self::Read {
                read_id,
                offset,
                length,
            } => Ok(BlobCall::Read {
                read_id,
                offset,
                length: Some(length),
            }),
            Self::WriteUpload {
                upload_id,
                offset,
                encoded,
            } => {
                let bytes = decode_direct_bytes(&encoded)?;
                if bytes.len() > MAX_PUT_BYTES {
                    return Err(PluginFailure::new(
                        "storage_too_large",
                        "单次写入不能超过 1 MiB",
                    ));
                }
                Ok(BlobCall::WriteUpload {
                    upload_id,
                    offset,
                    bytes,
                })
            }
        }
    }
}

/// Shape-only validation that does not decode large byte payloads. Callers
/// must authorize the call before calling `DirectRequest::decode`.
pub(super) fn parse_direct_request(
    method: &str,
    args: &[Value],
) -> Result<DirectRequest, PluginFailure> {
    if args.len() != 1 {
        return Err(invalid_count());
    }
    let input = args[0].as_object().ok_or_else(invalid_argument)?;
    match method {
        "blob.read" => {
            if input.len() != 3
                || !input.contains_key("readId")
                || !input.contains_key("offset")
                || !input.contains_key("length")
            {
                return Err(invalid_argument());
            }
            let read_id = input
                .get("readId")
                .and_then(text_handle)
                .ok_or_else(invalid_argument)?;
            let offset = input
                .get("offset")
                .and_then(|value| integer(value, 0, MAX_SAFE_INTEGER))
                .ok_or_else(invalid_argument)?;
            let length = input
                .get("length")
                .and_then(|value| integer(value, 1, MAX_READ_BYTES))
                .ok_or_else(invalid_argument)?;
            Ok(DirectRequest::Read {
                read_id,
                offset,
                length,
            })
        }
        "blob.write" => {
            if input.len() != 3
                || !input.contains_key("uploadId")
                || !input.contains_key("offset")
                || !input.contains_key("bytes")
            {
                return Err(invalid_argument());
            }
            let upload_id = input
                .get("uploadId")
                .and_then(text_handle)
                .ok_or_else(invalid_argument)?;
            let offset = input
                .get("offset")
                .and_then(|value| integer(value, 0, MAX_SAFE_INTEGER))
                .ok_or_else(invalid_argument)?;
            let bytes_value = input.get("bytes").ok_or_else(invalid_argument)?;
            let bytes_object = bytes_value.as_object().ok_or_else(invalid_argument)?;
            if bytes_object.len() != 1 {
                return Err(invalid_argument());
            }
            let encoded = bytes_object
                .get("$bytes")
                .and_then(Value::as_str)
                .ok_or_else(invalid_argument)?;
            if !valid_base64_shape(encoded) {
                return Err(invalid_argument());
            }
            Ok(DirectRequest::WriteUpload {
                upload_id,
                offset,
                encoded: encoded.to_owned(),
            })
        }
        _ => Err(PluginFailure::new(
            "unsupported",
            "当前环境未提供此插件接口",
        )),
    }
}

/// Test and benchmark helper that parses and decodes in one step. Production
/// requests use `parse_direct_request`, authorize, then decode in a blocking
/// worker task.
#[cfg(test)]
pub(super) fn parse_direct_call(method: &str, args: &[Value]) -> Result<BlobCall, PluginFailure> {
    parse_direct_request(method, args)?.decode()
}

fn deadline_expired(call: &PluginCall) -> bool {
    let now = tokio::time::Instant::now();
    // The dispatch snapshot cannot track pauses or later caps on a shared budget.
    match &call.budget {
        Some(budget) => budget.is_expired(now),
        None => call.deadline.is_some_and(|deadline| now >= deadline),
    }
}

async fn verify_async(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
) -> Result<(), PluginFailure> {
    let (authorized, account_matches) = sync_owner_authority(app, owner)?;
    let (_, grants) = owner.storage_identity();
    let pre = BlobAuthCheck {
        active: owner.is_active(),
        granted: grants.iter().any(|grant| grant.name == "storage.blob"),
        authorized,
        account_matches,
        call_current: normal_logical_context(call),
        cancelled: *call.cancelled.borrow(),
        expired: deadline_expired(call),
    };
    pre.verify()?;
    if !owner.is_current(app).await? {
        return Err(PluginFailure::new(
            "stale_context",
            "插件、权限或实例已切换",
        ));
    }
    Ok(())
}

fn verify_sync(
    app: &AppHandle,
    owner: &Owner,
    call: &PluginCall,
    aborted: &AtomicBool,
) -> Result<(), PluginFailure> {
    let (authorized, account_matches) = sync_owner_authority(app, owner)?;
    let (_, grants) = owner.storage_identity();
    BlobAuthCheck {
        active: owner.is_active(),
        granted: grants.iter().any(|grant| grant.name == "storage.blob"),
        authorized,
        account_matches,
        call_current: normal_logical_context(call),
        cancelled: *call.cancelled.borrow() || aborted.load(Ordering::Acquire),
        expired: deadline_expired(call),
    }
    .verify()
}

async fn handle(
    app: AppHandle,
    owner: Arc<Owner>,
    call: PluginCall,
    lease: DirectLease,
) -> Result<Value, PluginFailure> {
    let request = parse_direct_request(&call.method, &call.args)?;
    verify_async(&app, &owner, &call).await?;
    let operation = call.operation.clone();
    let abort = Arc::new(AtomicBool::new(false));
    let _abort_on_drop = DropAbort(abort.clone());
    let task_app = app.clone();
    let task_owner = owner.clone();
    let task = tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        let verify = || verify_sync(&task_app, &task_owner, &call, &abort);
        // Authorization above the decode boundary: a large payload is not
        // decoded until the current owner, signature, account, grant, call
        // context, cancellation and deadline have all been re-checked.
        verify()?;
        let parsed = request.decode()?;
        let storage = task_app.state::<Blobs>().storage()?;
        let principal = BlobPrincipal::from_owner(&task_owner);
        execute_authorized(
            &storage,
            principal,
            parsed,
            verify,
            Some((&task_app, operation.as_str())),
        )
    });
    task.await
        .map_err(|_| PluginFailure::new("internal", "插件宿主暂时不可用"))?
}

pub(super) fn adapter() -> DirectAdapter {
    DirectAdapter::new(
        &["blob.read", "blob.write"],
        Arc::new(|app, owner, call, lease| {
            Box::pin(async move { handle(app, owner, call, lease).await })
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_runtime::CallBudget;
    use std::time::Duration;
    use tokio::time::Instant;

    #[test]
    fn direct_deadline_follows_live_budget_across_interactive_waits() {
        let budget = Arc::new(CallBudget::new(Duration::from_secs(60)));
        // Model the original deadline passing while a sibling prompt is visible.
        // No sleeps: the old snapshot is already due, the shared budget is live.
        let mut call = PluginCall {
            method: "blob.write".into(),
            args: Vec::new(),
            invocation: "command".into(),
            operation: "upload".into(),
            context: Value::Null,
            programmatic: false,
            cancelled: tokio::sync::watch::channel(false).1,
            deadline: Some(Instant::now()),
            budget: Some(Arc::clone(&budget)),
        };
        let prompt = budget.pause_interactive();
        assert!(!deadline_expired(&call));
        drop(prompt);
        assert!(!deadline_expired(&call));

        // A later snapshot must not extend the host's actual budget either.
        call.deadline = Some(Instant::now() + Duration::from_secs(60));
        budget.cap_deadline(Instant::now());
        assert!(deadline_expired(&call));

        call.budget = None;
        assert!(!deadline_expired(&call));
        call.deadline = Some(Instant::now());
        assert!(deadline_expired(&call));
        call.deadline = None;
        assert!(!deadline_expired(&call));
    }
}
