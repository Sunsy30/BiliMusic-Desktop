use super::direct::parse_direct_call;
use super::*;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

struct BlobFixture {
    root: PathBuf,
    storage: BlobStorage,
    grants: Vec<Grant>,
    identity: BlobIdentity,
}

impl BlobFixture {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("bilimusic-r23-blob-{}", uuid::Uuid::new_v4()));
        let storage = BlobStorage::at(&root);
        storage.initialize().unwrap();
        Self {
            root,
            storage,
            grants: vec![Grant {
                name: "storage.blob".into(),
                scope: None,
            }],
            identity: BlobIdentity {
                publisher: "r23-publisher".into(),
                key_id: Some("r23-key".into()),
            },
        }
    }

    fn principal(&self) -> BlobPrincipal<'_> {
        BlobPrincipal {
            plugin_id: "r23.test",
            grants: &self.grants,
            blob_identity: Some(&self.identity),
        }
    }

    fn run_wire(&self, operation: BlobOperation) -> Result<Value, PluginFailure> {
        let call = BlobCall::from_operation(operation)?;
        self.run_call(call)
    }

    fn run_call(&self, call: BlobCall) -> Result<Value, PluginFailure> {
        self.run_call_with(call, || Ok(()))
    }

    fn run_call_with(
        &self,
        call: BlobCall,
        verify: impl Fn() -> Result<(), PluginFailure>,
    ) -> Result<Value, PluginFailure> {
        execute_authorized(&self.storage, self.principal(), call, verify, None)
    }

    fn wire(&self, value: Value) -> Result<Value, PluginFailure> {
        let operation: BlobOperation = serde_json::from_value(value).unwrap();
        self.run_wire(operation)
    }

    fn create_upload(&self, key: &str) -> String {
        let value = self
            .wire(json!({"kind": "createUpload", "key": key}))
            .unwrap();
        value["id"].as_str().unwrap().to_owned()
    }

    fn finish(&self, upload_id: &str) -> Result<Value, PluginFailure> {
        self.wire(json!({"kind": "finishUpload", "uploadId": upload_id}))
    }

    fn open_read(&self, key: &str) -> String {
        let value = self.wire(json!({"kind": "openRead", "key": key})).unwrap();
        value["id"].as_str().unwrap().to_owned()
    }
}

impl Drop for BlobFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn payload(len: usize) -> Vec<u8> {
    (0..len).map(|index| (index % 251) as u8).collect()
}

fn read_blocks(fixture: &BlobFixture, lease: &str, length: u64) -> Result<Vec<u8>, PluginFailure> {
    let value = fixture.run_call(BlobCall::Read {
        read_id: lease.to_owned(),
        offset: 0,
        length: Some(length),
    })?;
    let encoded = value["$bytes"].as_str().unwrap();
    Ok(STANDARD.decode(encoded).unwrap())
}

#[test]
fn direct_validation_mirrors_contract_limits_and_rejects_non_chunk_methods() {
    let valid_payload = STANDARD.encode([1u8, 2, 3]);
    let read = parse_direct_call(
        "blob.read",
        &[json!({"readId": "lease", "offset": 4, "length": 1024})],
    )
    .unwrap();
    assert!(matches!(
        read,
        BlobCall::Read {
            read_id,
            offset: 4,
            length: Some(1024)
        } if read_id == "lease"
    ));
    let write = parse_direct_call(
        "blob.write",
        &[json!({"uploadId": "upload", "offset": 0, "bytes": {"$bytes": valid_payload}})],
    )
    .unwrap();
    assert!(matches!(
        write,
        BlobCall::WriteUpload { upload_id, offset: 0, bytes } if upload_id == "upload" && bytes == vec![1, 2, 3]
    ));

    for (method, args) in [
        ("blob.read", vec![]),
        ("blob.read", vec![json!({"readId": "lease"})]),
        ("blob.read", vec![json!({"readId": "lease", "offset": 0})]),
        (
            "blob.read",
            vec![json!({"readId": "lease", "offset": 0, "length": 0})],
        ),
        (
            "blob.read",
            vec![json!({"readId": "lease", "offset": 0, "length": 1_048_577})],
        ),
        ("blob.read", vec![json!({"readId": "lease", "offset": -1})]),
        (
            "blob.read",
            vec![json!({"readId": "lease", "offset": 0, "extra": true})],
        ),
        (
            "blob.write",
            vec![json!({"uploadId": "", "offset": 0, "bytes": {"$bytes": valid_payload}})],
        ),
        (
            "blob.write",
            vec![
                json!({"uploadId": "upload", "offset": 0, "bytes": {"$bytes": "AB==", "extra": 1}}),
            ],
        ),
        (
            "blob.write",
            vec![
                json!({"uploadId": "upload", "offset": 0, "bytes": {"$bytes": valid_payload}, "extra": 1}),
            ],
        ),
        (
            "blob.write",
            vec![json!({"uploadId": "upload", "offset": 0, "bytes": {"$bytes": "not-base64"}})],
        ),
        (
            "blob.write",
            vec![json!({"uploadId": "upload", "offset": 0, "bytes": {"$bytes": "A==="}})],
        ),
    ] {
        let error = parse_direct_call(method, &args).err().unwrap();
        assert_eq!(error.code, "invalid_argument", "{method} {args:?}");
    }

    let oversized = STANDARD.encode(vec![7u8; 1024 * 1024 + 1]);
    let error = parse_direct_call(
        "blob.write",
        &[json!({"uploadId": "upload", "offset": 0, "bytes": {"$bytes": oversized}})],
    )
    .err()
    .unwrap();
    assert_eq!(error.code, "storage_too_large");

    let exact = STANDARD.encode(vec![7u8; 1024 * 1024]);
    assert!(
        parse_direct_call(
            "blob.write",
            &[json!({"uploadId": "upload", "offset": 0, "bytes": {"$bytes": exact}})],
        )
        .is_ok()
    );
    for other in [
        "blob.finish",
        "blob.put",
        "blob.createUpload",
        "blob.delete",
        "blob.openRead",
        "blob.closeRead",
        "blob.get",
    ] {
        let error = parse_direct_call(other, &[json!({})]).err().unwrap();
        assert_eq!(error.code, "unsupported", "{other}");
    }
}

#[test]
fn legacy_and_direct_chunk_reads_match_for_one_mebibyte_thirty_times() {
    let fixture = BlobFixture::new();
    let body = payload(1024 * 1024);
    let direct_upload = fixture.create_upload("direct-body");
    let direct = fixture
        .run_call(BlobCall::WriteUpload {
            upload_id: direct_upload.clone(),
            offset: 0,
            bytes: body.clone(),
        })
        .unwrap();
    assert_eq!(direct["offset"], json!(1024 * 1024));
    assert_eq!(
        fixture.finish(&direct_upload).unwrap()["sizeBytes"],
        json!(1024 * 1024)
    );
    let direct_lease = fixture.open_read("direct-body");
    for _ in 0..30 {
        assert_eq!(
            read_blocks(&fixture, &direct_lease, 1024 * 1024).unwrap(),
            body
        );
    }

    let legacy_upload = fixture.create_upload("legacy-body");
    let legacy = fixture
        .wire(json!({
            "kind": "writeUpload",
            "uploadId": legacy_upload,
            "offset": 0,
            "bytes": STANDARD.encode(&body)
        }))
        .unwrap();
    assert_eq!(legacy["offset"], json!(1024 * 1024));
    assert_eq!(
        fixture.finish(&legacy_upload).unwrap()["sizeBytes"],
        json!(1024 * 1024)
    );
    let legacy_lease = fixture.open_read("legacy-body");
    for _ in 0..30 {
        let response = fixture
            .wire(json!({
                "kind": "read",
                "readId": legacy_lease,
                "offset": 0,
                "length": 1024 * 1024
            }))
            .unwrap();
        let decoded = STANDARD
            .decode(response["$bytes"].as_str().unwrap())
            .unwrap();
        assert_eq!(decoded, body);
    }
    // Both paths read the same committed bytes through the same lease.
    assert_eq!(
        read_blocks(&fixture, &legacy_lease, 1024 * 1024).unwrap(),
        body
    );
}

#[test]
fn authorization_cancel_account_revoke_and_precommit_rechecks_block_changes() {
    let fixture = BlobFixture::new();
    let upload = fixture.create_upload("guarded");
    let body = payload(1024);

    for (check, code) in [
        (
            BlobAuthCheck {
                active: false,
                granted: true,
                authorized: true,
                account_matches: true,
                call_current: true,
                cancelled: false,
                expired: false,
            },
            "cancelled",
        ),
        (
            BlobAuthCheck {
                active: true,
                granted: false,
                authorized: true,
                account_matches: true,
                call_current: true,
                cancelled: false,
                expired: false,
            },
            "permission_denied",
        ),
        (
            BlobAuthCheck {
                active: true,
                granted: true,
                authorized: true,
                account_matches: false,
                call_current: true,
                cancelled: false,
                expired: false,
            },
            "stale_context",
        ),
        (
            BlobAuthCheck {
                active: true,
                granted: true,
                authorized: false,
                account_matches: true,
                call_current: true,
                cancelled: false,
                expired: false,
            },
            "stale_context",
        ),
        (
            BlobAuthCheck {
                active: true,
                granted: true,
                authorized: true,
                account_matches: true,
                call_current: true,
                cancelled: true,
                expired: false,
            },
            "cancelled",
        ),
        (
            BlobAuthCheck {
                active: true,
                granted: true,
                authorized: true,
                account_matches: true,
                call_current: true,
                cancelled: false,
                expired: true,
            },
            "timeout",
        ),
    ] {
        assert_eq!(check.verify().unwrap_err().code, code);
    }

    // A revoked grant fails before the storage operation is reached.
    let no_grant: Vec<Grant> = Vec::new();
    let denied = execute_authorized(
        &fixture.storage,
        BlobPrincipal {
            plugin_id: "r23.test",
            grants: &no_grant,
            blob_identity: Some(&fixture.identity),
        },
        BlobCall::WriteUpload {
            upload_id: "missing".into(),
            offset: 0,
            bytes: vec![1],
        },
        || Ok(()),
        None,
    )
    .unwrap_err();
    assert_eq!(denied.code, "permission_denied");

    // Cancellation, account switch and deadline are checked before storage.
    for (error, code) in [
        (
            PluginFailure::new("cancelled", "插件操作已取消"),
            "cancelled",
        ),
        (
            PluginFailure::new("stale_context", "账号已切换"),
            "stale_context",
        ),
        (PluginFailure::new("timeout", "插件请求超时"), "timeout"),
    ] {
        let expected = error.code.clone();
        let actual = fixture
            .run_call_with(
                BlobCall::WriteUpload {
                    upload_id: "missing".into(),
                    offset: 0,
                    bytes: vec![1],
                },
                || Err(error.clone()),
            )
            .unwrap_err();
        assert_eq!(actual.code, code);
        assert_eq!(expected, code);
    }

    // Re-check after waiting for the storage lock but before commit: the
    // fifth check happens after the file write and metadata update, so the
    // implementation must roll back and leave the upload at offset 0.
    let attempts = AtomicUsize::new(0);
    let failed = fixture
        .run_call_with(
            BlobCall::WriteUpload {
                upload_id: upload.clone(),
                offset: 0,
                bytes: body.clone(),
            },
            || {
                let count = attempts.fetch_add(1, Ordering::SeqCst) + 1;
                if count >= 5 {
                    Err(PluginFailure::new("cancelled", "插件操作已取消"))
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
    assert_eq!(failed.code, "cancelled");
    assert_eq!(attempts.load(Ordering::SeqCst), 5);

    let retried = fixture
        .run_call(BlobCall::WriteUpload {
            upload_id: upload.clone(),
            offset: 0,
            bytes: body.clone(),
        })
        .unwrap();
    assert_eq!(retried["offset"], json!(body.len()));

    // Retrying the same offset is rejected instead of appending twice.
    let duplicate = fixture
        .run_call(BlobCall::WriteUpload {
            upload_id: upload.clone(),
            offset: 0,
            bytes: body.clone(),
        })
        .unwrap_err();
    assert_eq!(duplicate.code, "invalid_argument");
    let next = fixture
        .run_call(BlobCall::WriteUpload {
            upload_id: upload,
            offset: body.len() as u64,
            bytes: vec![9],
        })
        .unwrap();
    assert_eq!(next["offset"], json!(body.len() + 1));
}

#[test]
fn expired_lease_quota_conditional_write_and_idempotent_delete_keep_shared_semantics() {
    let fixture = BlobFixture::new();
    let body = payload(1024);
    let upload = fixture.create_upload("leased");
    fixture
        .run_call(BlobCall::WriteUpload {
            upload_id: upload.clone(),
            offset: 0,
            bytes: body.clone(),
        })
        .unwrap();
    fixture.finish(&upload).unwrap();
    let lease = fixture.open_read("leased");
    fixture.storage.test_expire_leases(u64::MAX);
    let expired = read_blocks(&fixture, &lease, 1024).unwrap_err();
    assert_eq!(expired.code, "not_found");
    let fresh = fixture.open_read("leased");
    assert_eq!(read_blocks(&fixture, &fresh, 1024).unwrap(), body);

    // Quota rejects the chunk before it is accepted.
    fixture.storage.set_quota("r23.test", 8192).unwrap();
    let upload = fixture.create_upload("quota");
    assert_eq!(
        fixture
            .run_call(BlobCall::WriteUpload {
                upload_id: upload.clone(),
                offset: 0,
                bytes: payload(8192),
            })
            .unwrap()["offset"],
        json!(8192)
    );
    let full = fixture
        .run_call(BlobCall::WriteUpload {
            upload_id: upload,
            offset: 8192,
            bytes: vec![1],
        })
        .unwrap_err();
    assert_eq!(full.code, "storage_full");

    // Conditional writes and upload finish remain on the legacy wire path.
    let created = fixture
        .wire(json!({"kind": "put", "key": "cond", "bytes": STANDARD.encode(b"one")}))
        .unwrap();
    let revision = created["revision"].as_str().unwrap().to_owned();
    let conflict = fixture
        .wire(json!({
            "kind": "put",
            "key": "cond",
            "bytes": STANDARD.encode(b"two"),
            "expected": "wrong-revision"
        }))
        .unwrap_err();
    assert_eq!(conflict.code, "blob_revision_conflict");
    assert_eq!(
        fixture
            .wire(json!({"kind": "stat", "key": "cond"}))
            .unwrap()["revision"],
        json!(revision)
    );
    // The create-only precondition is checked when the upload finishes.
    let conditional_upload = fixture
        .wire(json!({"kind": "createUpload", "key": "cond", "expected": null}))
        .unwrap();
    let finish_conflict = fixture
        .finish(conditional_upload["id"].as_str().unwrap())
        .unwrap_err();
    assert_eq!(finish_conflict.code, "blob_revision_conflict");

    // Delete is idempotent and reports whether an object was removed.
    assert_eq!(
        fixture
            .wire(json!({"kind": "delete", "key": "leased"}))
            .unwrap(),
        json!(true)
    );
    assert_eq!(
        fixture
            .wire(json!({"kind": "delete", "key": "leased"}))
            .unwrap(),
        json!(false)
    );

    // Publisher isolation applies to both paths before serving bytes.
    let other = BlobIdentity {
        publisher: "other-publisher".into(),
        key_id: Some("r23-key".into()),
    };
    let denied = execute_authorized(
        &fixture.storage,
        BlobPrincipal {
            plugin_id: "r23.test",
            grants: &fixture.grants,
            blob_identity: Some(&other),
        },
        BlobCall::Read {
            read_id: fixture.open_read("cond"),
            offset: 0,
            length: Some(3),
        },
        || Ok(()),
        None,
    )
    .unwrap_err();
    assert_eq!(denied.code, "permission_denied");
}

#[cfg(unix)]
mod benchmark {
    use super::*;
    use crate::infrastructure::storage_governance::test_peak_rss_bytes as r23_peak_rss_bytes;
    use serde::Serialize;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    const ROUNDS: usize = 30;
    const ROUNDTRIP_BYTES: usize = 1024 * 1024;

    #[derive(Clone, Serialize)]
    struct R23Sample {
        direction: String,
        iteration: usize,
        order: usize,
        arm: String,
        operation: String,
        duration_ns: u64,
        ok: bool,
        error: Option<String>,
        peak_rss_bytes: u64,
    }

    struct Arm {
        name: &'static str,
        plugin: &'static str,
        kind: ArmKind,
    }

    #[derive(Clone, Copy)]
    enum ArmKind {
        Service,
        Legacy,
        Direct,
    }

    struct ArmState {
        arm: Arm,
        read_lease: String,
        write_upload: String,
        write_offset: u64,
    }

    fn principal<'a>(fixture: &'a BlobFixture, plugin: &'a str) -> BlobPrincipal<'a> {
        BlobPrincipal {
            plugin_id: plugin,
            grants: &fixture.grants,
            blob_identity: Some(&fixture.identity),
        }
    }

    fn run_authorized(
        fixture: &BlobFixture,
        plugin: &str,
        call: BlobCall,
    ) -> Result<Value, PluginFailure> {
        execute_authorized(
            &fixture.storage,
            principal(fixture, plugin),
            call,
            || Ok(()),
            None,
        )
    }

    fn prepare(fixture: &BlobFixture, arm: &Arm, payload: &[u8]) -> ArmState {
        fixture
            .storage
            .set_quota(arm.plugin, 512 * 1024 * 1024)
            .unwrap();
        let upload = run_authorized(
            fixture,
            arm.plugin,
            BlobCall::from_operation(BlobOperation::CreateUpload {
                key: "read-body".into(),
                size_hint: None,
                content_type: None,
                cache: None,
                expected: None,
            })
            .unwrap(),
        )
        .unwrap();
        let upload_id = upload["id"].as_str().unwrap().to_owned();
        run_authorized(
            fixture,
            arm.plugin,
            BlobCall::WriteUpload {
                upload_id: upload_id.clone(),
                offset: 0,
                bytes: payload.to_vec(),
            },
        )
        .unwrap();
        run_authorized(
            fixture,
            arm.plugin,
            BlobCall::from_operation(BlobOperation::FinishUpload { upload_id }).unwrap(),
        )
        .unwrap();
        let lease = run_authorized(
            fixture,
            arm.plugin,
            BlobCall::from_operation(BlobOperation::OpenRead {
                key: "read-body".into(),
            })
            .unwrap(),
        )
        .unwrap();
        let read_lease = lease["id"].as_str().unwrap().to_owned();
        let write_upload = run_authorized(
            fixture,
            arm.plugin,
            BlobCall::from_operation(BlobOperation::CreateUpload {
                key: "write-body".into(),
                size_hint: None,
                content_type: None,
                cache: None,
                expected: None,
            })
            .unwrap(),
        )
        .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        ArmState {
            arm: Arm {
                name: arm.name,
                plugin: arm.plugin,
                kind: arm.kind,
            },
            read_lease,
            write_upload,
            write_offset: 0,
        }
    }

    fn measure_service_read(
        fixture: &BlobFixture,
        state: &ArmState,
        payload: &[u8],
    ) -> (Result<(), String>, u64) {
        let started = Instant::now();
        let result = fixture.storage.read_lease(
            state.arm.plugin,
            &state.read_lease,
            0,
            Some(ROUNDTRIP_BYTES as u64),
        );
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        match result {
            Ok(bytes) if bytes == payload => (Ok(()), duration_ns),
            Ok(_) => (Err("service read bytes mismatch".into()), duration_ns),
            Err(error) => (Err(format!("{error}")), duration_ns),
        }
    }

    fn read_legacy(
        fixture: &BlobFixture,
        state: &ArmState,
        payload: &[u8],
    ) -> (Result<(), String>, u64) {
        let operation = serde_json::from_value(json!({
            "kind": "read",
            "readId": &state.read_lease,
            "offset": 0,
            "length": ROUNDTRIP_BYTES
        }))
        .unwrap();
        let started = Instant::now();
        let result = BlobCall::from_operation(operation).and_then(|call| {
            execute_authorized(
                &fixture.storage,
                principal(fixture, state.arm.plugin),
                call,
                || Ok(()),
                None,
            )
        });
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        let outcome = match result {
            Ok(value) => STANDARD
                .decode(value["$bytes"].as_str().unwrap_or_default())
                .map_err(|error| error.to_string())
                .and_then(|bytes| {
                    if bytes == payload {
                        Ok(())
                    } else {
                        Err("legacy read bytes mismatch".into())
                    }
                }),
            Err(error) => Err(error.code),
        };
        (outcome, duration_ns)
    }

    fn read_direct(
        fixture: &BlobFixture,
        state: &ArmState,
        payload: &[u8],
    ) -> (Result<(), String>, u64) {
        let args = vec![json!({
            "readId": &state.read_lease,
            "offset": 0,
            "length": ROUNDTRIP_BYTES
        })];
        let started = Instant::now();
        let result = parse_direct_call("blob.read", &args).and_then(|call| {
            execute_authorized(
                &fixture.storage,
                principal(fixture, state.arm.plugin),
                call,
                || Ok(()),
                None,
            )
        });
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        let outcome = match result {
            Ok(value) => STANDARD
                .decode(value["$bytes"].as_str().unwrap_or_default())
                .map_err(|error| error.to_string())
                .and_then(|bytes| {
                    if bytes == payload {
                        Ok(())
                    } else {
                        Err("direct read bytes mismatch".into())
                    }
                }),
            Err(error) => Err(error.code),
        };
        (outcome, duration_ns)
    }

    fn write_service(
        fixture: &BlobFixture,
        state: &mut ArmState,
        payload: &[u8],
    ) -> (Result<(), String>, u64) {
        let started = Instant::now();
        let result = fixture.storage.write_upload(
            state.arm.plugin,
            &state.write_upload,
            state.write_offset,
            payload,
        );
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        match result {
            Ok(offset) if offset == state.write_offset + payload.len() as u64 => {
                state.write_offset = offset;
                (Ok(()), duration_ns)
            }
            Ok(_) => (Err("service write offset mismatch".into()), duration_ns),
            Err(error) => (Err(format!("{error}")), duration_ns),
        }
    }

    fn write_legacy(
        fixture: &BlobFixture,
        state: &mut ArmState,
        payload: &[u8],
    ) -> (Result<(), String>, u64) {
        let encoded = STANDARD.encode(payload);
        let operation = BlobOperation::WriteUpload {
            upload_id: state.write_upload.clone(),
            offset: state.write_offset,
            bytes: encoded,
        };
        let started = Instant::now();
        let result = BlobCall::from_operation(operation).and_then(|call| {
            execute_authorized(
                &fixture.storage,
                principal(fixture, state.arm.plugin),
                call,
                || Ok(()),
                None,
            )
        });
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        match result {
            Ok(value)
                if value["offset"].as_u64() == Some(state.write_offset + payload.len() as u64) =>
            {
                state.write_offset += payload.len() as u64;
                (Ok(()), duration_ns)
            }
            Ok(_) => (Err("legacy write offset mismatch".into()), duration_ns),
            Err(error) => (Err(error.code), duration_ns),
        }
    }

    fn write_direct(
        fixture: &BlobFixture,
        state: &mut ArmState,
        payload: &[u8],
    ) -> (Result<(), String>, u64) {
        let encoded = STANDARD.encode(payload);
        let args = vec![json!({
            "uploadId": &state.write_upload,
            "offset": state.write_offset,
            "bytes": {"$bytes": encoded}
        })];
        let started = Instant::now();
        let result = parse_direct_call("blob.write", &args).and_then(|call| {
            execute_authorized(
                &fixture.storage,
                principal(fixture, state.arm.plugin),
                call,
                || Ok(()),
                None,
            )
        });
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        match result {
            Ok(value)
                if value["offset"].as_u64() == Some(state.write_offset + payload.len() as u64) =>
            {
                state.write_offset += payload.len() as u64;
                (Ok(()), duration_ns)
            }
            Ok(_) => (Err("direct write offset mismatch".into()), duration_ns),
            Err(error) => (Err(error.code), duration_ns),
        }
    }

    fn measure_arm(
        fixture: &BlobFixture,
        state: &mut ArmState,
        direction: &str,
        iteration: usize,
        order: usize,
        operation: &str,
        payload: &[u8],
    ) -> R23Sample {
        let (result, duration_ns) = match (state.arm.kind, operation) {
            (ArmKind::Service, "read") => measure_service_read(fixture, state, payload),
            (ArmKind::Service, _) => {
                let (result, duration) = write_service(fixture, state, payload);
                (result, duration)
            }
            (ArmKind::Legacy, "read") => read_legacy(fixture, state, payload),
            (ArmKind::Legacy, _) => write_legacy(fixture, state, payload),
            (ArmKind::Direct, "read") => read_direct(fixture, state, payload),
            (ArmKind::Direct, _) => write_direct(fixture, state, payload),
        };
        let (ok, error) = match result {
            Ok(()) => (true, None),
            Err(error) => (false, Some(error)),
        };
        R23Sample {
            direction: direction.into(),
            iteration,
            order,
            arm: state.arm.name.into(),
            operation: operation.into(),
            duration_ns,
            ok,
            error,
            peak_rss_bytes: r23_peak_rss_bytes(),
        }
    }

    #[ignore = "R23 benchmark; run with --ignored --nocapture"]
    #[test]
    fn r23_blob_direct_benchmark() {
        let fixture = BlobFixture::new();
        let payload = payload(ROUNDTRIP_BYTES);
        let arms = [
            Arm {
                name: "A0",
                plugin: "r23.bench.a0",
                kind: ArmKind::Legacy,
            },
            Arm {
                name: "B",
                plugin: "r23.bench.b",
                kind: ArmKind::Direct,
            },
            Arm {
                name: "A1",
                plugin: "r23.bench.a1",
                kind: ArmKind::Legacy,
            },
            Arm {
                name: "S",
                plugin: "r23.bench.s",
                kind: ArmKind::Service,
            },
        ];
        let mut states: Vec<ArmState> = arms
            .iter()
            .map(|arm| prepare(&fixture, arm, &payload))
            .collect();
        let mut samples = Vec::new();
        for direction in ["forward", "reverse"] {
            for iteration in 0..ROUNDS {
                let order: Vec<usize> = if direction == "forward" {
                    (0..states.len()).collect()
                } else {
                    (0..states.len()).rev().collect()
                };
                for (position, index) in order.into_iter().enumerate() {
                    for operation in ["read", "write"] {
                        samples.push(measure_arm(
                            &fixture,
                            &mut states[index],
                            direction,
                            iteration,
                            position,
                            operation,
                            &payload,
                        ));
                    }
                }
            }
        }
        let mut summary = serde_json::Map::new();
        let mut failures = 0usize;
        for arm in ["A0", "B", "A1", "S"] {
            for operation in ["read", "write"] {
                let arm_samples: Vec<&R23Sample> = samples
                    .iter()
                    .filter(|sample| sample.arm == arm && sample.operation == operation)
                    .collect();
                let mut durations: Vec<u64> = arm_samples
                    .iter()
                    .filter(|sample| sample.ok)
                    .map(|sample| sample.duration_ns)
                    .collect();
                durations.sort_unstable();
                let arm_failures = arm_samples.iter().filter(|sample| !sample.ok).count();
                failures += arm_failures;
                let percentile = |quantile: f64| -> Option<f64> {
                    if durations.is_empty() {
                        return None;
                    }
                    let index = ((durations.len() as f64 - 1.0) * quantile).round() as usize;
                    Some(durations[index] as f64 / 1_000_000.0)
                };
                summary.insert(
                    format!("{arm}:{operation}"),
                    json!({
                        "samples": arm_samples.len(),
                        "failures": arm_failures,
                        "bytes_per_sample": ROUNDTRIP_BYTES,
                        "duration_ms": {
                            "min": durations.first().map(|value| *value as f64 / 1_000_000.0),
                            "p50": percentile(0.5),
                            "p95": percentile(0.95),
                            "max": durations.last().map(|value| *value as f64 / 1_000_000.0),
                        },
                        "peak_rss_bytes": arm_samples.iter().map(|sample| sample.peak_rss_bytes).max().unwrap_or(0),
                    }),
                );
            }
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let environment = json!({
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
            "rustc": std::process::Command::new("rustc")
                .arg("--version")
                .output()
                .ok()
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
                .unwrap_or_else(|| "unknown".into()),
            "payload_bytes": ROUNDTRIP_BYTES,
            "iterations_per_arm_per_direction": ROUNDS,
            "directions": ["A0/B/A1/S forward", "S/A1/B/A0 reverse"],
            "arms": {
                "A0": "legacy IPC shared authorization case (baseline 1)",
                "B": "restricted direct shared authorization case",
                "A1": "legacy IPC shared authorization case (baseline 2)",
                "S": "BlobStorage service only (no JSON/base64/authorization wrapper)",
            },
            "process_peak_rss_bytes": r23_peak_rss_bytes(),
            "note": "Measures the production Rust shared Blob authorization case over real temporary BlobStorage (1 MiB chunk read/write). Service arm calls BlobStorage directly; legacy arm converts deserialized BlobOperation and base64 to the shared case; direct arm parses the production direct $bytes args and runs the same shared case. Excludes Tauri IPC, frontend host.ts/io.ts forwarding, frontend base64 decode/re-encode, subprocess/embedded worker JSON frames and SDK encode/decode, and real UI rendering; the separate plugin_worker integration test covers the real worker protocol chain.",
        });
        let report = json!({
            "benchmark": "r23-blob-direct",
            "generated_at_unix": now,
            "environment": environment,
            "summary": &summary,
            "samples": &samples,
        });
        let output_dir = std::env::var_os("BILIMUSIC_R23_BENCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("bilimusic-r23-bench"));
        std::fs::create_dir_all(&output_dir).unwrap();
        std::fs::write(
            output_dir.join("R23-bench.json"),
            serde_json::to_vec_pretty(&report).unwrap(),
        )
        .unwrap();
        let mut csv = String::from(
            "direction,iteration,order,arm,operation,duration_ns,ok,error,peak_rss_bytes\n",
        );
        for sample in &samples {
            csv.push_str(&format!(
                "{},{},{},{},{},{},{},{},{}\n",
                sample.direction,
                sample.iteration,
                sample.order,
                sample.arm,
                sample.operation,
                sample.duration_ns,
                sample.ok,
                sample.error.as_deref().unwrap_or(""),
                sample.peak_rss_bytes
            ));
        }
        std::fs::write(output_dir.join("R23-bench.csv"), csv).unwrap();
        println!("R23 benchmark output: {}", output_dir.display());
        println!("{}", serde_json::to_string_pretty(&summary).unwrap());
        assert_eq!(failures, 0, "R23 benchmark recorded failures");
    }
}
