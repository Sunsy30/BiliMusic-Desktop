//! Frozen Blob parameters, from `docs/PLUGIN_BLOB_STORAGE.md` and issue #126.
//!
//! Every value here is enforced by the metadata schema or the cleanup pass, so
//! the implementation contains no second copy of a limit. Changing a value
//! means changing the document, the issue and this table in the same review.
//! Parameters that only the upload, GC and migration paths can enforce
//! (upload TTL, write payload, object count, GC grace, migration headroom) are
//! added here together with the code that consumes them.

/// Largest UTF-8 encoded object key, in bytes. Longer keys are rejected with
/// `invalid_argument` before they reach SQLite.
pub(super) const MAX_KEY_BYTES: usize = 256;

/// Largest UTF-8 encoded namespace, in bytes.
pub(super) const MAX_NAMESPACE_BYTES: usize = 64;

/// Quota for a plugin that has not been granted `storage.blob`. The granted
/// tiers (50/100/200/512 MiB) are stored per plugin as a byte count; only the
/// default lives here.
pub(super) const DEFAULT_QUOTA_BYTES: u64 = 20 * 1024 * 1024;

/// Upper bound for one chunk. The final chunk of an object may be shorter; the
/// host picks the 1 MiB chunk size and the 256 KiB floor when it writes.
pub(super) const MAX_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
