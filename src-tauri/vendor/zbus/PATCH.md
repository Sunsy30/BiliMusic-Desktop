# Linux D-Bus compatibility patch

Upstream source is the MIT-licensed [zbus 5.19.0 crate](https://crates.io/crates/zbus/5.19.0),
SHA-256 `5db4be7c075cb421e4b7ee645541604239bd243ba7c357511f4ff3a74b555907`.
Keep the upstream library, README and LICENSE. The normalized manifest omits
the upstream example, integration test and benchmark targets.

Tauri 2 notification, opener and single-instance use the blocking API removed
in zbus 6. This backports [RUSTSEC-2026-0724](https://rustsec.org/advisories/RUSTSEC-2026-0724.html)
from [upstream](https://github.com/z-galaxy/zbus/pull/2251) to the 5.x decoder.
Only src/message/{field_code,fields,header}.rs differ from upstream. Decode a
complete variant before ignoring a future field and mask unsupported flag bits.
Keep type checks for recognized fields. No change to sender permissions.

Run `cargo test --manifest-path src-tauri/vendor/zbus/Cargo.toml --test header_extensions`.
The path patch is local code, so check upstream advisories for 5.x manually
when updating Tauri. Remove the patch and this directory when the last blocking
consumer migrates or a fixed 5.x release is available. Recheck the Linux
dependency graph, cargo deny and the zvariant exceptions at that point.
