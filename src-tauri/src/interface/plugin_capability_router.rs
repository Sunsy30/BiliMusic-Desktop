//! Rust-side headless capability router (`HostCapabilityRouter`, #469 ARCH-01).
//!
//! Routes headless plugin SDK capabilities (`http.request`, `files.read`/`write`/`release`,
//! `storage.*`, `blob.*`, `mcp.registerTool`/`unregisterTool`, `statistics.query`,
//! `settings.read`, `library.*`, `metadata.read`, `lyrics.read`, `downloads.list`,
//! `catalog.search`/`resolve`, `player.getState`/`getQueue`/basic `player.run`, `window.*`)
//! and built-in MCP tools (`bm.library_read`, `bm.catalog_search`, and `desktop_output`-backed
//! `bm.player_state`/`bm.queue_read`) directly inside Rust with `Owner` / `Grants` /
//! `account_session` enforcement — eliminating the `"main"` window JS U-turn.
//!
//! Only UI-interactive / view-mounting / WebAudio capabilities remain on the frontend bridge.

use super::{
    batch_matching::pair_version,
    plugin_io::{FILE_CHUNK, FileLeases, grant_http_scope, scoped_request},
    plugin_platform::{DirectAdapter, Owner, PluginHost, current_account, normal_logical_context},
    plugin_settings, plugin_statistics, plugin_storage, plugin_tools,
};
use crate::{
    domain::lyrics::parse_timed_lrc,
    infrastructure::{
        database::{Database, account_session},
        plugins::{Grant, PluginRegistry},
        providers::{
            bilibili::BilibiliProvider,
            lrclib::{LrclibProvider, LyricCandidate},
            music_catalog::MusicCatalogProvider,
        },
        repositories::{
            downloads::{DownloadRecord, DownloadRepository},
            library::{LibraryRepository, TrackRecord},
            lyrics::LyricsRepository,
            playlists::{PlaylistRecord, PlaylistRepository},
        },
    },
    plugin_runtime::{PluginCall, PluginFailure},
};
use rusqlite::OptionalExtension;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio_util::sync::CancellationToken;

const MAX_HANDLES_PER_INSTANCE: usize = 5_000;
const RUST_HANDLE_PREFIX: &str = "rh_";
const HANDLE_RELEASED_EVENT: &str = "bilimusic-extension-handle-released";
const PAGE_SIZE: usize = 50;

/// Routing decision for an incoming plugin SDK capability call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RouteDecision {
    /// Handled directly inside Rust without involving the `"main"` window.
    DirectRust,
    /// Requires the `"main"` window (UI-interactive, view-mounting, or frontend-only state).
    FrontendRequired,
}

#[derive(Clone)]
struct StoredHandle {
    instance: String,
    account: String,
    kind: &'static str,
    value: Value,
    dedup_key: Option<String>,
}

/// Bounded per-instance opaque handle store for headless Rust plugin calls.
/// Cleared whenever an instance stops or an account switches.
#[derive(Default)]
pub(super) struct HandleStore {
    entries: Mutex<HashMap<String, StoredHandle>>,
    dedup: Mutex<HashMap<String, String>>,
}

impl HandleStore {
    pub(super) fn is_rust_handle(handle: &str) -> bool {
        handle.starts_with(RUST_HANDLE_PREFIX)
    }

    pub(super) fn insert(
        &self,
        instance: &str,
        account: &str,
        kind: &'static str,
        value: Value,
        key: Option<&str>,
    ) -> Result<String, PluginFailure> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| PluginFailure::new("internal", "资源句柄状态不可用"))?;
        let mut dedup = self
            .dedup
            .lock()
            .map_err(|_| PluginFailure::new("internal", "资源句柄状态不可用"))?;
        let full_key = key.map(|k| format!("{instance}:{kind}:{k}"));
        if let Some(ref fk) = full_key
            && let Some(existing) = dedup.get(fk).cloned()
            && let Some(stored) = entries.get_mut(&existing)
            && stored.instance == instance
            && stored.account == account
            && stored.kind == kind
        {
            stored.value = value;
            return Ok(existing);
        }
        let owned = entries
            .values()
            .filter(|entry| entry.instance == instance)
            .count();
        if owned >= MAX_HANDLES_PER_INSTANCE {
            return Err(PluginFailure::new("limit_exceeded", "插件持有的资源过多"));
        }
        let handle = format!("{RUST_HANDLE_PREFIX}{}", uuid::Uuid::new_v4().simple());
        if let Some(ref fk) = full_key {
            dedup.insert(fk.clone(), handle.clone());
        }
        entries.insert(
            handle.clone(),
            StoredHandle {
                instance: instance.to_owned(),
                account: account.to_owned(),
                kind,
                value,
                dedup_key: full_key,
            },
        );
        Ok(handle)
    }

    pub(super) fn read(
        &self,
        instance: &str,
        account: &str,
        kind: &str,
        handle: &str,
    ) -> Result<Value, PluginFailure> {
        let entries = self
            .entries
            .lock()
            .map_err(|_| PluginFailure::new("internal", "资源句柄状态不可用"))?;
        let stored = entries
            .get(handle)
            .filter(|entry| {
                entry.instance == instance && entry.account == account && entry.kind == kind
            })
            .ok_or_else(|| PluginFailure::new("stale_context", "这个资源引用已失效"))?;
        Ok(stored.value.clone())
    }

    pub(super) fn clear_instance(&self, instance: &str) {
        if let (Ok(mut entries), Ok(mut dedup)) = (self.entries.lock(), self.dedup.lock()) {
            entries.retain(|_, entry| {
                let keep = entry.instance != instance;
                if !keep && let Some(ref fk) = entry.dedup_key {
                    dedup.remove(fk);
                }
                keep
            });
        }
    }

    /// Extracts any Rust-owned handles referenced in `args` so the frontend bridge
    /// can hydrate them into `PluginSession` when a UI-interactive capability is called.
    pub(super) fn extract_for_args(
        &self,
        instance: &str,
        account: &str,
        args: &[Value],
    ) -> Map<String, Value> {
        let mut out = Map::new();
        let Ok(entries) = self.entries.lock() else {
            return out;
        };
        fn collect(
            value: &Value,
            instance: &str,
            account: &str,
            entries: &HashMap<String, StoredHandle>,
            out: &mut Map<String, Value>,
        ) {
            match value {
                Value::String(text) if text.starts_with(RUST_HANDLE_PREFIX) => {
                    if !out.contains_key(text)
                        && let Some(stored) = entries.get(text)
                        && stored.instance == instance
                        && stored.account == account
                    {
                        out.insert(
                            text.clone(),
                            json!({"kind": stored.kind, "value": stored.value}),
                        );
                    }
                }
                Value::Array(items) => {
                    for item in items {
                        collect(item, instance, account, entries, out);
                    }
                }
                Value::Object(map) => {
                    for item in map.values() {
                        collect(item, instance, account, entries, out);
                    }
                }
                _ => {}
            }
        }
        for arg in args {
            collect(arg, instance, account, &entries, &mut out);
        }
        out
    }
}

/// Pure, centralized capability router deciding whether a plugin SDK call runs
/// directly in Rust or requires the `"main"` window.
pub(super) struct HostCapabilityRouter {
    adapters: Vec<DirectAdapter>,
    handles: Arc<HandleStore>,
}

impl Default for HostCapabilityRouter {
    fn default() -> Self {
        let adapters = {
            #[cfg(desktop)]
            {
                vec![
                    super::plugin_blob::direct_adapter(),
                    super::plugin_window::direct_adapter(),
                ]
            }
            #[cfg(not(desktop))]
            {
                vec![super::plugin_blob::direct_adapter()]
            }
        };
        Self {
            adapters,
            handles: Arc::new(HandleStore::default()),
        }
    }
}

impl HostCapabilityRouter {
    pub(super) fn handles(&self) -> &Arc<HandleStore> {
        &self.handles
    }

    pub(super) fn find_adapter(&self, call: &PluginCall) -> Option<&DirectAdapter> {
        if !normal_logical_context(call) {
            return None;
        }
        self.adapters
            .iter()
            .find(|adapter| adapter.handles(&call.method))
    }

    pub(super) fn classify(&self, call: &PluginCall) -> RouteDecision {
        if !normal_logical_context(call) {
            return RouteDecision::FrontendRequired;
        }
        if self.find_adapter(call).is_some() {
            return RouteDecision::DirectRust;
        }
        match call.method.as_str() {
            "http.request"
            | "mcp.registerTool"
            | "mcp.unregisterTool"
            | "statistics.query"
            | "settings.read"
            | "library.listPlaylists"
            | "downloads.list" => RouteDecision::DirectRust,
            "storage.get" | "storage.scan" | "storage.commit" => {
                if plugin_storage::direct_partition_supported(&call.method, &call.args) {
                    RouteDecision::DirectRust
                } else {
                    RouteDecision::FrontendRequired
                }
            }
            "files.read" | "files.write" | "files.release" => {
                if call
                    .args
                    .first()
                    .and_then(Value::as_str)
                    .is_some_and(FileLeases::is_rust_lease)
                {
                    RouteDecision::DirectRust
                } else {
                    RouteDecision::FrontendRequired
                }
            }
            "library.listTracks" => {
                let kind = call
                    .args
                    .first()
                    .and_then(Value::as_object)
                    .and_then(|obj| obj.get("kind"))
                    .and_then(Value::as_str);
                match kind {
                    Some("saved" | "favorites" | "recent") => RouteDecision::DirectRust,
                    Some("playlist") => {
                        let is_rust = call
                            .args
                            .first()
                            .and_then(Value::as_object)
                            .and_then(|obj| obj.get("playlist"))
                            .and_then(Value::as_str)
                            .is_some_and(HandleStore::is_rust_handle);
                        if is_rust {
                            RouteDecision::DirectRust
                        } else {
                            RouteDecision::FrontendRequired
                        }
                    }
                    _ => RouteDecision::DirectRust,
                }
            }
            "metadata.read" | "lyrics.read" => {
                if call
                    .args
                    .first()
                    .and_then(Value::as_str)
                    .is_some_and(HandleStore::is_rust_handle)
                {
                    RouteDecision::DirectRust
                } else {
                    RouteDecision::FrontendRequired
                }
            }
            "catalog.search" => RouteDecision::DirectRust,
            "catalog.resolve" => {
                let candidate = call
                    .args
                    .first()
                    .and_then(Value::as_object)
                    .and_then(|obj| obj.get("candidate"))
                    .and_then(Value::as_str);
                match candidate {
                    None => RouteDecision::DirectRust,
                    Some(handle) if HandleStore::is_rust_handle(handle) => {
                        RouteDecision::DirectRust
                    }
                    Some(_) => RouteDecision::FrontendRequired,
                }
            }
            #[cfg(bm_output)]
            "player.getState" | "player.getQueue" => {
                if crate::desktop_output::active() {
                    RouteDecision::DirectRust
                } else {
                    RouteDecision::FrontendRequired
                }
            }
            #[cfg(bm_output)]
            "player.run" => {
                let kind = call
                    .args
                    .first()
                    .and_then(Value::as_object)
                    .and_then(|obj| obj.get("kind"))
                    .and_then(Value::as_str);
                if crate::desktop_output::active()
                    && matches!(kind, Some("pause" | "resume" | "skip" | "seek"))
                {
                    RouteDecision::DirectRust
                } else {
                    RouteDecision::FrontendRequired
                }
            }
            _ => RouteDecision::FrontendRequired,
        }
    }

    /// Executes a headless capability directly in Rust. Returns `Ok(Some(value))`
    /// when handled, or `Ok(None)` if a dynamic precondition requires falling back
    /// to the frontend bridge (for example, a linked remote Bilibili playlist or
    /// inactive desktop output).
    pub(super) async fn execute(
        &self,
        app: &AppHandle,
        owner: &Arc<Owner>,
        call: &mut PluginCall,
    ) -> Result<Option<Value>, PluginFailure> {
        if *call.cancelled.borrow() || !owner.is_current(app).await? {
            return Err(PluginFailure::new("cancelled", "插件操作已取消"));
        }
        let result = match call.method.as_str() {
            "http.request" => Some(self.handle_http(app, owner, call).await?),
            "files.read" => Some(self.handle_files_read(app, owner, call).await?),
            "files.write" => Some(self.handle_files_write(app, owner, call).await?),
            "files.release" => Some(self.handle_files_release(app, owner, call)?),
            "storage.get" | "storage.scan" | "storage.commit" => {
                Some(plugin_storage::execute_direct(app, owner, call).await?)
            }
            "mcp.registerTool" | "mcp.unregisterTool" => {
                let host = app.state::<PluginHost>();
                Some(plugin_tools::execute_direct(
                    &host,
                    owner,
                    &call.method,
                    &call.args,
                )?)
            }
            "statistics.query" => Some(self.handle_statistics(app, owner, call).await?),
            "settings.read" => {
                Some(plugin_settings::execute_direct(app, owner, &call.cancelled, None).await?)
            }
            "library.listPlaylists" => Some(self.handle_list_playlists(app, owner, call).await?),
            "library.listTracks" => self.handle_list_tracks(app, owner, call).await?,
            "metadata.read" => Some(self.handle_metadata_read(app, owner, call).await?),
            "lyrics.read" => Some(self.handle_lyrics_read(app, owner, call).await?),
            "downloads.list" => Some(self.handle_downloads_list(app, owner, call).await?),
            "catalog.search" => Some(self.handle_catalog_search(app, owner, call).await?),
            "catalog.resolve" => Some(self.handle_catalog_resolve(app, owner, call).await?),
            #[cfg(bm_output)]
            "player.getState" => self.handle_player_state(app, owner).await?,
            #[cfg(bm_output)]
            "player.getQueue" => self.handle_player_queue(app, owner, call).await?,
            #[cfg(bm_output)]
            "player.run" => self.handle_player_run(app, owner, call).await?,
            _ => None,
        };
        if result.is_some() {
            if *call.cancelled.borrow() {
                return Err(PluginFailure::new("cancelled", "插件操作已取消"));
            }
            if !owner.is_current(app).await? {
                return Err(PluginFailure::new("stale_context", "插件运行上下文已变更"));
            }
        }
        Ok(result)
    }

    async fn handle_http(
        &self,
        _app: &AppHandle,
        owner: &Owner,
        call: &mut PluginCall,
    ) -> Result<Value, PluginFailure> {
        let scope = grant_http_scope(owner.grants())?.clone();
        let input = call
            .args
            .first()
            .ok_or_else(|| PluginFailure::new("invalid_argument", "插件请求参数无效"))?
            .clone();
        let deadline = call.deadline;
        tokio::select! {
            biased;
            _ = call.cancelled.changed() => Err(PluginFailure::new("cancelled", "插件操作已取消")),
            result = async {
                match deadline {
                    Some(limit) => tokio::time::timeout_at(limit, scoped_request(&input, &scope))
                        .await
                        .map_err(|_| PluginFailure::new("timeout", "插件请求超时"))?,
                    None => scoped_request(&input, &scope).await,
                }
            } => result,
        }
    }

    async fn handle_files_read(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        require_grant(owner.grants(), "files.read")?;
        let lease = call
            .args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "文件句柄无效"))?;
        let opts = call.args.get(1).and_then(Value::as_object);
        let offset = match opts.and_then(|o| o.get("offset")) {
            None | Some(Value::Null) => 0,
            Some(v) => v
                .as_u64()
                .ok_or_else(|| PluginFailure::new("invalid_argument", "偏移量无效"))?,
        };
        let length = match opts.and_then(|o| o.get("length")) {
            None | Some(Value::Null) => FILE_CHUNK,
            Some(v) => {
                let n = v
                    .as_u64()
                    .ok_or_else(|| PluginFailure::new("invalid_argument", "读取长度无效"))?;
                if n > FILE_CHUNK as u64 {
                    return Err(PluginFailure::new("limit_exceeded", "读取块过大"));
                }
                n as usize
            }
        };
        let leases = app.state::<FileLeases>();
        leases
            .read_chunk(lease, &owner.instance, owner.account(), offset, length)
            .await
    }

    async fn handle_files_write(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        require_grant(owner.grants(), "files.write")?;
        let lease = call
            .args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "文件句柄无效"))?;
        let encoded = call
            .args
            .get(1)
            .and_then(Value::as_object)
            .and_then(|obj| obj.get("$bytes"))
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "无效的二进制数据"))?
            .to_owned();
        let opts = call.args.get(2).and_then(Value::as_object);
        let offset = match opts.and_then(|o| o.get("offset")) {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                v.as_u64()
                    .ok_or_else(|| PluginFailure::new("invalid_argument", "偏移量无效"))?,
            ),
        };
        let commit = match opts {
            None => true,
            Some(o) => o.get("commit").and_then(Value::as_bool).unwrap_or(false),
        };
        let leases = app.state::<FileLeases>();
        leases
            .write_direct(
                lease,
                &owner.instance,
                owner.account(),
                encoded,
                offset,
                commit,
            )
            .await
    }

    fn handle_files_release(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        let lease = call
            .args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "文件句柄无效"))?;
        let leases = app.state::<FileLeases>();
        leases.release(lease, &owner.instance, owner.account())?;
        // Notify main window asynchronously (best-effort) so frontend PluginSession
        // drops the mirrored FileRef handle without leaking its 5,000-handle budget.
        let _ = app.emit_to(
            "main",
            HANDLE_RELEASED_EVENT,
            json!({"instance": &owner.instance, "handle": lease}),
        );
        Ok(Value::Null)
    }

    async fn handle_statistics(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        let registry = app.state::<PluginRegistry>();
        plugin_statistics::authorize(owner.grants(), registry.plugin_statistics_available())?;
        let application = app.clone();
        let account = owner.account().to_owned();
        let args = call.args.clone();
        tauri::async_runtime::spawn_blocking(move || {
            plugin_statistics::query(&application, &account, args)
        })
        .await
        .map_err(|_| PluginFailure::new("internal", "插件宿主暂时不可用"))?
    }

    async fn handle_list_playlists(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        require_grant(owner.grants(), "library.read")?;
        let offset = parse_offset_cursor(call.args.first())?;
        let app_clone = app.clone();
        let expected_account = owner.account().to_owned();
        let rows: Vec<(PlaylistRecord, Vec<String>)> =
            tauri::async_runtime::spawn_blocking(move || {
                let db = app_clone.state::<Database>();
                load_playlists_with_track_ids(&db, &expected_account)
            })
            .await
            .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))??;
        let (slice, next) = paginate(&rows, offset);
        let mut items = Vec::with_capacity(slice.len());
        for (playlist, ids) in slice {
            let kind = if playlist.bili_folder_id.is_some() {
                "linked"
            } else if playlist.is_system {
                "favorite"
            } else {
                "local"
            };
            let pl_value = serde_json::to_value(playlist)
                .map_err(|_| PluginFailure::new("internal", "歌单序列化失败"))?;
            let signature = json!({"id": playlist.id, "name": playlist.name, "tracks": ids});
            let sig_key = signature.to_string();
            let pl_ref = self.handles.insert(
                &owner.instance,
                owner.account(),
                "playlist",
                pl_value,
                Some(&playlist.id),
            )?;
            let rev_ref = self.handles.insert(
                &owner.instance,
                owner.account(),
                "playlistRevision",
                signature,
                Some(&sig_key),
            )?;
            items.push(json!({
                "ref": pl_ref,
                "name": playlist.name,
                "itemCount": playlist.track_count,
                "kind": kind,
                "revision": rev_ref,
            }));
        }
        Ok(page_envelope(items, next))
    }

    async fn handle_list_tracks(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Option<Value>, PluginFailure> {
        let query = call
            .args
            .first()
            .and_then(Value::as_object)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少有效的请求数据"))?;
        let kind = query
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少有效的查询类型"))?;
        allow_grant_field(owner.grants(), "library.read", "kinds", kind)?;
        let offset = parse_offset_cursor(query.get("cursor"))?;
        let playlist_id = if kind == "playlist" {
            let handle = query
                .get("playlist")
                .and_then(Value::as_str)
                .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少歌单句柄"))?;
            let pl = self
                .handles
                .read(&owner.instance, owner.account(), "playlist", handle)?;
            if pl.get("biliFolderId").and_then(Value::as_i64).is_some() {
                // Linked remote Bilibili folder requires network/folder resolution in frontend.
                return Ok(None);
            }
            Some(
                pl.get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| PluginFailure::new("stale_context", "这个资源引用已失效"))?
                    .to_owned(),
            )
        } else {
            None
        };
        let kind_owned = kind.to_owned();
        let app_clone = app.clone();
        let expected_account = owner.account().to_owned();
        let tracks = tauri::async_runtime::spawn_blocking(move || {
            let db = app_clone.state::<Database>();
            let conn =
                db.0.lock()
                    .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            verify_db_session(&conn, &expected_account)?;
            let rows = match kind_owned.as_str() {
                "recent" => LibraryRepository::recent(&conn, 200),
                "favorites" => {
                    LibraryRepository::list(&conn, true, LibraryRepository::MAX_LIST_LIMIT)
                }
                "saved" => LibraryRepository::saved(&conn, LibraryRepository::MAX_LIST_LIMIT),
                "playlist" => {
                    PlaylistRepository::tracks(&conn, playlist_id.as_deref().unwrap_or(""))
                }
                _ => return Err(PluginFailure::new("invalid_argument", "不支持的音乐库类型")),
            }
            .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            Ok::<_, PluginFailure>(rows)
        })
        .await
        .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))??;
        let (slice, next) = paginate(&tracks, offset);
        let mut items = Vec::with_capacity(slice.len());
        for track in slice {
            items.push(self.track_info_json(owner, track)?);
        }
        Ok(Some(page_envelope(items, next)))
    }

    async fn handle_metadata_read(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        let grant = require_grant(owner.grants(), "metadata.read")?;
        let handle = call
            .args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少曲目句柄"))?;
        let stored_track = self
            .handles
            .read(&owner.instance, owner.account(), "track", handle)?;
        let track_id = stored_track
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("stale_context", "这个资源引用已失效"))?
            .to_owned();
        let app_clone = app.clone();
        let expected_account = owner.account().to_owned();
        let tid = track_id.clone();
        let (fresh, revision) = tauri::async_runtime::spawn_blocking(move || {
            let db = app_clone.state::<Database>();
            let conn =
                db.0.lock()
                    .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            verify_db_session(&conn, &expected_account)?;
            let fresh = LibraryRepository::get(&conn, &tid)
                .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            let rev = pair_version(&conn, &tid)
                .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            Ok::<_, PluginFailure>((fresh, rev))
        })
        .await
        .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))??;

        let allowed_fields: Option<Vec<String>> = grant
            .scope
            .as_ref()
            .and_then(|s| s.get("fields"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            });
        let visible = |field: &str| {
            allowed_fields
                .as_ref()
                .is_none_or(|list| list.iter().any(|f| f == field))
        };

        let mut public_track = match &fresh {
            Some(record) => self.track_info_json(owner, record)?,
            None => self.track_info_from_value(owner, &stored_track)?,
        };
        if !visible("title") {
            public_track["title"] = json!("");
        }
        if !visible("artist")
            && let Some(obj) = public_track.as_object_mut()
        {
            obj.remove("artist");
        }
        if !visible("album")
            && let Some(obj) = public_track.as_object_mut()
        {
            obj.remove("album");
        }
        if !visible("artwork")
            && let Some(obj) = public_track.as_object_mut()
        {
            obj.remove("artwork");
        }
        let orig_title = stored_track
            .get("videoTitle")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| stored_track.get("title").and_then(Value::as_str))
            .unwrap_or("");
        let orig_artist = stored_track.get("artist").and_then(Value::as_str);
        let orig_album = stored_track.get("album").and_then(Value::as_str);
        let title_overridden = fresh
            .as_ref()
            .map(|r| r.title_overridden)
            .or_else(|| stored_track.get("titleOverridden").and_then(Value::as_bool))
            .unwrap_or(false);
        let rev_payload = track_revision_payload(&track_id, &revision);
        let rev_handle = self.handles.insert(
            &owner.instance,
            owner.account(),
            "metadataRevision",
            rev_payload,
            Some(&format!("{track_id}:{revision}")),
        )?;
        let mut original = Map::new();
        original.insert(
            "title".into(),
            json!(if visible("title") { orig_title } else { "" }),
        );
        original.insert(
            "artists".into(),
            if visible("artist") {
                match orig_artist {
                    Some(a) if !a.is_empty() => json!([a]),
                    _ => json!([]),
                }
            } else {
                json!([])
            },
        );
        if visible("album")
            && let Some(album) = orig_album
        {
            original.insert("album".into(), json!(album));
        }
        Ok(json!({
            "track": public_track,
            "original": Value::Object(original),
            "manual": if title_overridden && visible("title") { json!(["title"]) } else { json!([]) },
            "revision": rev_handle,
        }))
    }

    async fn handle_lyrics_read(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        require_grant(owner.grants(), "lyrics.read")?;
        let handle = call
            .args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少曲目句柄"))?;
        let stored_track = self
            .handles
            .read(&owner.instance, owner.account(), "track", handle)?;
        let track_id = stored_track
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("stale_context", "这个资源引用已失效"))?
            .to_owned();
        let app_clone = app.clone();
        let expected_account = owner.account().to_owned();
        let tid = track_id.clone();
        let (stored, revision) = tauri::async_runtime::spawn_blocking(move || {
            let db = app_clone.state::<Database>();
            let conn =
                db.0.lock()
                    .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            verify_db_session(&conn, &expected_account)?;
            let lyrics = LyricsRepository::get(&conn, &tid)
                .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            let rev = pair_version(&conn, &tid)
                .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            Ok::<_, PluginFailure>((lyrics, rev))
        })
        .await
        .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))??;

        let Some(lyrics) = stored else {
            return Ok(Value::Null);
        };
        let lines = stored_lyrics_sdk_lines(&lyrics.raw_text, &lyrics.parsed_json);
        let rev_payload = track_revision_payload(&track_id, &revision);
        let rev_handle = self.handles.insert(
            &owner.instance,
            owner.account(),
            "lyricsRevision",
            rev_payload,
            Some(&format!("{track_id}:{revision}")),
        )?;
        Ok(json!({
            "selection": {
                "provider": lyrics.provider,
                "id": lyrics.provider_lyric_id,
            },
            "lines": lines,
            "offsetMs": lyrics.bias_ms,
            "revision": rev_handle,
        }))
    }

    async fn handle_downloads_list(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Value, PluginFailure> {
        require_grant(owner.grants(), "downloads.read")?;
        let filter = call.args.first().and_then(Value::as_object);
        let status_filter = filter
            .and_then(|f| f.get("status"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let offset = parse_offset_cursor(filter.and_then(|f| f.get("cursor")))?;
        let app_clone = app.clone();
        let expected_account = owner.account().to_owned();
        let rows = tauri::async_runtime::spawn_blocking(move || {
            let db = app_clone.state::<Database>();
            let conn =
                db.0.lock()
                    .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
            verify_db_session(&conn, &expected_account)?;
            DownloadRepository::list_with_tracks(&conn)
                .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))
        })
        .await
        .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))??;

        let filtered: Vec<_> = rows
            .into_iter()
            .filter(|row| {
                status_filter
                    .as_deref()
                    .is_none_or(|want| map_download_status(&row.status) == want)
            })
            .collect();
        let (slice, next) = paginate(&filtered, offset);
        let mut items = Vec::with_capacity(slice.len());
        for row in slice {
            let status = map_download_status(&row.status);
            let dl_val = download_record_to_frontend_value(row);
            let dl_ref = self.handles.insert(
                &owner.instance,
                owner.account(),
                "download",
                dl_val,
                Some(&row.id),
            )?;
            let track_val = match &row.track {
                Some(t) => self.track_info_json(owner, t)?,
                None => Value::Null,
            };
            let mut obj = Map::new();
            obj.insert("ref".into(), json!(dl_ref));
            obj.insert("status".into(), json!(status));
            obj.insert("track".into(), track_val);
            obj.insert("downloadedBytes".into(), json!(row.received_bytes));
            if let Some(total) = row.total_bytes {
                obj.insert("totalBytes".into(), json!(total));
            }
            if status == "failed" {
                obj.insert("error".into(), json!("upstream_error"));
            } else if status == "missing" {
                obj.insert("error".into(), json!("not_found"));
            }
            items.push(Value::Object(obj));
        }
        Ok(page_envelope(items, next))
    }

    async fn handle_catalog_search(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &mut PluginCall,
    ) -> Result<Value, PluginFailure> {
        let input = call
            .args
            .first()
            .and_then(Value::as_object)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少有效的请求数据"))?
            .clone();
        let kind = input
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "目录类型无效"))?;
        allow_grant_field(owner.grants(), "catalog.search", "kinds", kind)?;
        let grant = require_grant(owner.grants(), "catalog.search")?;
        if let Some(provider) = input.get("provider").and_then(Value::as_str) {
            allow_grant_field(owner.grants(), "catalog.search", "providers", provider)?;
        }
        if kind == "video" {
            allow_grant_field(owner.grants(), "catalog.search", "providers", "bilibili")?;
            let page = parse_video_cursor(input.get("cursor"))?;
            let query = input
                .get("query")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 512)
                .ok_or_else(|| PluginFailure::new("invalid_argument", "请求文字无效"))?
                .to_owned();
            let provider = app.state::<BilibiliProvider>();
            let results = tokio::select! {
                biased;
                _ = call.cancelled.changed() => return Err(PluginFailure::new("cancelled", "插件操作已取消")),
                res = provider.search(&query, page, 20) => res.map_err(|_| PluginFailure::new("upstream_error", "搜索服务暂时不可用"))?,
            };
            let mut items = Vec::with_capacity(results.items.len());
            for item in &results.items {
                let cand = self.handles.insert(
                    &owner.instance,
                    owner.account(),
                    "video",
                    json!({"bvid": item.bvid}),
                    Some(&item.bvid),
                )?;
                let art = self.artwork_handle(owner, Some(item.cover_url.as_str()))?;
                let mut row = Map::new();
                row.insert("candidate".into(), json!(cand));
                row.insert(
                    "source".into(),
                    json!({"provider": "bilibili", "videoId": item.bvid}),
                );
                row.insert("title".into(), json!(item.title));
                row.insert("uploader".into(), json!(item.uploader_name));
                row.insert("durationMs".into(), json!(item.duration_seconds * 1000));
                row.insert("playCount".into(), json!(item.play_count));
                if let Some(a) = art {
                    row.insert("artwork".into(), json!(a));
                }
                items.push(Value::Object(row));
            }
            let has_next = !results.items.is_empty()
                && (page as u64) * (results.page_size as u64) < results.total;
            return Ok(page_envelope(
                items,
                has_next.then(|| (page + 1).to_string()),
            ));
        }
        let has_provider_scope = grant
            .scope
            .as_ref()
            .and_then(|s| s.get("providers"))
            .is_some();
        if input.get("provider").is_some() || has_provider_scope {
            return Err(PluginFailure::new(
                "unsupported",
                "此搜索需要不限定来源的授权",
            ));
        }
        let query_obj = input
            .get("query")
            .and_then(Value::as_object)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "歌曲查询参数无效"))?;
        let title = query_obj
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 512)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "歌曲标题无效"))?
            .to_owned();
        let artists: Vec<String> = query_obj
            .get("artists")
            .and_then(Value::as_array)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "歌手列表无效"))?
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 200)
                    .map(str::to_owned)
                    .ok_or_else(|| PluginFailure::new("invalid_argument", "歌手名无效"))
            })
            .collect::<Result<_, _>>()?;
        let artist_joined = artists.join(" / ");
        let offset = parse_offset_cursor(input.get("cursor"))?;

        match kind {
            "recording" => {
                let provider = app.state::<MusicCatalogProvider>();
                let candidates = tokio::select! {
                    biased;
                    _ = call.cancelled.changed() => return Err(PluginFailure::new("cancelled", "插件操作已取消")),
                    res = provider.search(&title, &artist_joined, "auto") => res.map_err(|_| PluginFailure::new("upstream_error", "歌曲目录服务暂时不可用"))?,
                };
                let (slice, next) = paginate(&candidates, offset);
                let mut items = Vec::with_capacity(slice.len());
                for item in slice {
                    let cand_val = serde_json::to_value(item)
                        .map_err(|_| PluginFailure::new("internal", "候选序列化失败"))?;
                    let cand = self.handles.insert(
                        &owner.instance,
                        owner.account(),
                        "recording",
                        cand_val,
                        None,
                    )?;
                    let art = self.artwork_handle(owner, item.artwork_url.as_deref())?;
                    let mut row = Map::new();
                    row.insert("candidate".into(), json!(cand));
                    row.insert(
                        "song".into(),
                        json!({
                            "title": item.track_name,
                            "artists": [item.artist_name],
                            "album": item.collection_name,
                        }),
                    );
                    if let Some(a) = art {
                        row.insert("artwork".into(), json!(a));
                    }
                    items.push(Value::Object(row));
                }
                Ok(page_envelope(items, next))
            }
            "lyrics" => {
                let provider = app.state::<LrclibProvider>();
                let artist_arg = (!artist_joined.is_empty()).then_some(artist_joined.as_str());
                let outcome = tokio::select! {
                    biased;
                    _ = call.cancelled.changed() => return Err(PluginFailure::new("cancelled", "插件操作已取消")),
                    res = provider.search(&title, artist_arg) => res.map_err(|_| PluginFailure::new("upstream_error", "歌词服务暂时不可用"))?,
                };
                let (slice, next) = paginate(&outcome.candidates, offset);
                let mut items = Vec::with_capacity(slice.len());
                for item in slice {
                    let cand_val = serde_json::to_value(item)
                        .map_err(|_| PluginFailure::new("internal", "歌词候选序列化失败"))?;
                    let cand = self.handles.insert(
                        &owner.instance,
                        owner.account(),
                        "lyrics",
                        cand_val,
                        None,
                    )?;
                    items.push(json!({
                        "candidate": cand,
                        "song": {
                            "title": item.track_name,
                            "artists": [item.artist_name],
                            "album": item.album_name,
                        },
                        "instrumental": item.instrumental,
                        "lines": lyric_candidate_lines(item),
                    }));
                }
                Ok(page_envelope(items, next))
            }
            _ => Err(PluginFailure::new("invalid_argument", "目录类型无效")),
        }
    }

    async fn handle_catalog_resolve(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &mut PluginCall,
    ) -> Result<Value, PluginFailure> {
        allow_grant_field(owner.grants(), "catalog.search", "kinds", "video")?;
        allow_grant_field(owner.grants(), "catalog.search", "providers", "bilibili")?;
        let input = call
            .args
            .first()
            .and_then(Value::as_object)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少有效的请求数据"))?;
        let (bvid, cid, page_num) =
            if let Some(cand) = input.get("candidate").and_then(Value::as_str) {
                let stored = self
                    .handles
                    .read(&owner.instance, owner.account(), "video", cand)?;
                let bvid = stored
                    .get("bvid")
                    .and_then(Value::as_str)
                    .ok_or_else(|| PluginFailure::new("stale_context", "这个资源引用已失效"))?
                    .to_owned();
                (bvid, None, None)
            } else if let Some(source) = input.get("source").and_then(Value::as_object) {
                if source.get("provider").and_then(Value::as_str) != Some("bilibili") {
                    return Err(PluginFailure::new("unsupported", "不支持这个视频来源"));
                }
                let bvid = source
                    .get("videoId")
                    .and_then(Value::as_str)
                    .filter(|id| valid_bvid(id))
                    .ok_or_else(|| PluginFailure::new("unsupported", "不支持这个视频来源"))?
                    .to_owned();
                let cid = source
                    .get("partId")
                    .and_then(Value::as_str)
                    .and_then(|s| s.parse::<i64>().ok())
                    .filter(|n| *n > 0);
                let page_num = source
                    .get("part")
                    .and_then(Value::as_u64)
                    .filter(|n| *n > 0)
                    .map(|n| n as u32);
                (bvid, cid, page_num)
            } else if let Some(url) = input.get("url").and_then(Value::as_str) {
                parse_bvid_url(url)?
            } else {
                return Err(PluginFailure::new("invalid_argument", "缺少视频引用"));
            };

        let provider = app.state::<BilibiliProvider>();
        let detail = tokio::select! {
            biased;
            _ = call.cancelled.changed() => return Err(PluginFailure::new("cancelled", "插件操作已取消")),
            res = provider.video_parts(&bvid) => res.map_err(|_| PluginFailure::new("upstream_error", "无法解析视频分 P"))?,
        };
        let matching: Vec<_> = detail
            .parts
            .iter()
            .filter(|part| {
                if let Some(target_cid) = cid {
                    part.cid == target_cid
                } else if let Some(target_page) = page_num {
                    part.page == target_page
                } else {
                    true
                }
            })
            .collect();
        if matching.is_empty() {
            return Err(PluginFailure::new("not_found", "未找到对应的视频分 P"));
        }
        let mut tracks = Vec::with_capacity(matching.len());
        for part in matching {
            let track_id = format!("bilibili:{}:{}", detail.bvid, part.cid);
            let title = if detail.parts.len() > 1 && !part.title.trim().is_empty() {
                part.title.clone()
            } else {
                detail.title.clone()
            };
            let track_val = json!({
                "id": track_id,
                "source": {
                    "provider": "bilibili",
                    "bvid": detail.bvid,
                    "aid": detail.aid,
                    "cid": part.cid,
                    "page": part.page,
                    "uploaderId": detail.uploader_id,
                    "uploaderName": detail.uploader_name,
                },
                "title": title,
                "videoTitle": detail.title,
                "artist": detail.uploader_name,
                "coverUrl": detail.cover_url,
                "durationSeconds": part.duration_seconds,
                "liked": false,
                "playCount": detail.play_count,
                "partCount": detail.parts.len(),
            });
            tracks.push(self.track_info_from_value(owner, &track_val)?);
        }
        let mut response = Map::new();
        response.insert("tracks".into(), Value::Array(tracks));
        if let Some(season) = &detail.season {
            let season_val = serde_json::to_value(season)
                .map_err(|_| PluginFailure::new("internal", "合集序列化失败"))?;
            let col_ref = self.handles.insert(
                &owner.instance,
                owner.account(),
                "collection",
                season_val,
                Some(&format!("{}:{}", season.uploader_id, season.id)),
            )?;
            let art = self.artwork_handle(owner, Some(season.cover_url.as_str()))?;
            let mut col = Map::new();
            col.insert("ref".into(), json!(col_ref));
            col.insert(
                "source".into(),
                json!({
                    "provider": "bilibili",
                    "kind": "season",
                    "creatorId": season.uploader_id.to_string(),
                    "collectionId": season.id.to_string(),
                }),
            );
            col.insert("title".into(), json!(season.title));
            if let Some(a) = art {
                col.insert("artwork".into(), json!(a));
            }
            response.insert("collection".into(), Value::Object(col));
        }
        Ok(Value::Object(response))
    }

    #[cfg(bm_output)]
    async fn handle_player_state(
        &self,
        app: &AppHandle,
        owner: &Owner,
    ) -> Result<Option<Value>, PluginFailure> {
        require_grant(owner.grants(), "player.read")?;
        let Some(snap) = crate::desktop_output::snapshot(app, owner.account()).await else {
            return Ok(None);
        };
        let rev_token =
            match queue_token_from_snapshot(&snap.queue_header, &snap.track, &snap.queue_rows) {
                Some(token) => token,
                None if app.get_webview_window("main").is_some() => {
                    // When the live main window is available and desktop_output has no
                    // queueId/queueRevision (e.g. empty queue), delegate to frontend so
                    // player.editQueue always sees the exact EntryQueue queueToken.
                    return Ok(None);
                }
                None => format!(
                    "rust:{}",
                    snap.queue_header["version"].as_u64().unwrap_or(0)
                ),
            };
        let track = if snap.track.is_object() {
            self.track_info_from_value(owner, &snap.track)?
        } else {
            Value::Null
        };
        let rev_handle = self.handles.insert(
            &owner.instance,
            owner.account(),
            "queueRevision",
            json!(rev_token),
            Some(&rev_token),
        )?;
        Ok(Some(json!({
            "track": track,
            "mode": playback_mode_from_header(&snap.queue_header),
            "status": normalize_player_status(snap.state["status"].as_str()),
            "positionMs": (snap.state["position"].as_f64().unwrap_or(0.0) * 1000.0).round() as i64,
            "durationMs": (snap.state["duration"].as_f64().unwrap_or(0.0) * 1000.0).round() as i64,
            "speed": snap.state["rate"].as_f64().unwrap_or(1.0),
            "volume": snap.volume,
            "queueRevision": rev_handle,
        })))
    }

    #[cfg(bm_output)]
    async fn handle_player_queue(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Option<Value>, PluginFailure> {
        require_grant(owner.grants(), "player.read")?;
        let offset = parse_offset_cursor(call.args.first())?;
        let Some(snap) = crate::desktop_output::snapshot(app, owner.account()).await else {
            return Ok(None);
        };
        let rev_token =
            match queue_token_from_snapshot(&snap.queue_header, &snap.track, &snap.queue_rows) {
                Some(token) => token,
                None if app.get_webview_window("main").is_some() => return Ok(None),
                None => format!(
                    "rust:{}",
                    snap.queue_header["version"].as_u64().unwrap_or(0)
                ),
            };
        let rev_handle = self.handles.insert(
            &owner.instance,
            owner.account(),
            "queueRevision",
            json!(rev_token),
            Some(&rev_token),
        )?;
        let current_entry = snap.queue_header["currentQueueEntryId"]
            .as_str()
            .or_else(|| snap.track["queueEntryId"].as_str())
            .or_else(|| snap.track["id"].as_str())
            .unwrap_or("");
        let (slice, next) = paginate(&snap.queue_rows, offset);
        let mut items = Vec::with_capacity(slice.len());
        for row in slice {
            let entry_key = row["queueEntryId"]
                .as_str()
                .or_else(|| row["id"].as_str())
                .unwrap_or("");
            let entry_handle = self.handles.insert(
                &owner.instance,
                owner.account(),
                "queueTrack",
                json!(entry_key),
                Some(entry_key),
            )?;
            items.push(json!({
                "entryId": entry_handle,
                "track": self.track_info_from_value(owner, row)?,
                "isCurrent": !current_entry.is_empty() && entry_key == current_entry,
            }));
        }
        let mut envelope = page_envelope(items, next);
        if let Some(obj) = envelope.as_object_mut() {
            obj.insert("revision".into(), json!(rev_handle));
        }
        Ok(Some(envelope))
    }

    #[cfg(bm_output)]
    async fn handle_player_run(
        &self,
        app: &AppHandle,
        owner: &Owner,
        call: &PluginCall,
    ) -> Result<Option<Value>, PluginFailure> {
        let user_initiated = call
            .context
            .get("context")
            .and_then(|ctx| ctx.get("userInitiated"))
            .and_then(Value::as_bool)
            == Some(true);
        if !user_initiated {
            return Err(PluginFailure::new(
                "permission_denied",
                "此操作需要用户交互触发",
            ));
        }
        let action = call
            .args
            .first()
            .and_then(Value::as_object)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少播放控制参数"))?;
        let kind = action
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "播放动作无效"))?;
        allow_grant_field(owner.grants(), "player.control", "actions", kind)?;
        let Some((cmd, value)) = translate_player_run_action(action)? else {
            return Ok(None);
        };
        if crate::desktop_output::snapshot(app, owner.account())
            .await
            .is_none()
        {
            return Ok(None);
        }
        if !crate::desktop_output::command(app, cmd, value) {
            return Ok(None);
        }
        Ok(Some(Value::Null))
    }

    fn artwork_handle(
        &self,
        owner: &Owner,
        url: Option<&str>,
    ) -> Result<Option<String>, PluginFailure> {
        let Some(url) = url.filter(|u| u.len() >= 8 && u[..8].eq_ignore_ascii_case("https://"))
        else {
            return Ok(None);
        };
        let handle = self.handles.insert(
            &owner.instance,
            owner.account(),
            "artwork",
            json!(url),
            Some(url),
        )?;
        Ok(Some(handle))
    }

    fn track_info_json(&self, owner: &Owner, record: &TrackRecord) -> Result<Value, PluginFailure> {
        let track_val = track_record_to_frontend_value(record);
        self.track_info_from_value(owner, &track_val)
    }

    fn track_info_from_value(
        &self,
        owner: &Owner,
        track_val: &Value,
    ) -> Result<Value, PluginFailure> {
        let id = track_val["id"].as_str().unwrap_or("");
        let track_ref = self.handles.insert(
            &owner.instance,
            owner.account(),
            "track",
            track_val.clone(),
            (!id.is_empty()).then_some(id),
        )?;
        let artwork = self.artwork_handle(owner, track_val["coverUrl"].as_str())?;
        let mut plain = plain_track_from_value(track_val);
        if let Some(obj) = plain.as_object_mut() {
            obj.remove("id");
            obj.insert("ref".into(), json!(track_ref));
            if let Some(art) = artwork {
                obj.insert("artwork".into(), json!(art));
            } else {
                obj.remove("artwork");
            }
        }
        Ok(plain)
    }
}

// ---------------------------------------------------------------------------
// Shared Headless MCP Built-in Execution (ARCH-01 + L-20)
// ---------------------------------------------------------------------------

/// Executes headless built-in MCP tools directly in Rust without waking the
/// `"main"` window. Returns `Ok(Some(value))` when handled in Rust, or
/// `Ok(None)` when the tool genuinely needs the live frontend state (for example
/// `bm.player_state` / `bm.queue_read` while HTML audio is active).
pub(super) async fn execute_mcp_builtin(
    app: &AppHandle,
    name: &str,
    input: &Value,
    expected_account_session: &str,
    cancellation: &CancellationToken,
) -> Result<Option<Value>, PluginFailure> {
    if cancellation.is_cancelled() {
        return Err(PluginFailure::new("cancelled", "MCP 调用已取消"));
    }
    if current_account(app)? != expected_account_session {
        return Err(PluginFailure::new(
            "stale_context",
            "账号会话已切换，请重新发起 MCP 调用",
        ));
    }
    let result = match name {
        "bm.library_read" => {
            Some(mcp_library_read(app, input, expected_account_session, cancellation).await?)
        }
        "bm.catalog_search" => {
            Some(mcp_catalog_search(app, input, expected_account_session, cancellation).await?)
        }
        #[cfg(bm_output)]
        "bm.player_state" => {
            validate_strict_args(input, &[])?;
            mcp_player_state_desktop(app, expected_account_session).await?
        }
        #[cfg(bm_output)]
        "bm.queue_read" => {
            let args = validate_strict_args(input, &["cursor"])?;
            let offset = parse_offset_cursor(args.get("cursor"))?;
            mcp_queue_read_desktop(app, expected_account_session, offset).await?
        }
        _ => None,
    };
    if result.is_some() {
        if cancellation.is_cancelled() {
            return Err(PluginFailure::new("cancelled", "MCP 调用已取消"));
        }
        if current_account(app)? != expected_account_session {
            return Err(PluginFailure::new(
                "stale_context",
                "账号会话已切换，结果已丢弃",
            ));
        }
    }
    Ok(result)
}

async fn mcp_library_read(
    app: &AppHandle,
    input: &Value,
    expected_account_session: &str,
    cancellation: &CancellationToken,
) -> Result<Value, PluginFailure> {
    let args = validate_strict_args(input, &["kind", "cursor"])?;
    let kind = match args.get("kind") {
        None => "all",
        Some(Value::String(s))
            if matches!(s.as_str(), "all" | "favorites" | "saved" | "recent") =>
        {
            s.as_str()
        }
        Some(_) => return Err(PluginFailure::new("invalid_argument", "类型无效")),
    }
    .to_owned();
    let offset = parse_offset_cursor(args.get("cursor"))?;
    let app_clone = app.clone();
    let expected = expected_account_session.to_owned();
    let fetch = tauri::async_runtime::spawn_blocking(move || {
        let db = app_clone.state::<Database>();
        mcp_library_read_from_db(&db, &kind, offset, &expected)
    });
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => Err(PluginFailure::new("cancelled", "MCP 调用已取消")),
        res = fetch => res.map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?,
    }
}

fn mcp_library_read_from_db(
    db: &Database,
    kind: &str,
    offset: usize,
    expected_account_session: &str,
) -> Result<Value, PluginFailure> {
    let conn =
        db.0.lock()
            .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
    verify_db_session(&conn, expected_account_session)?;
    let tracks = match kind {
        "recent" => LibraryRepository::recent(&conn, 200),
        "favorites" => LibraryRepository::list(&conn, true, LibraryRepository::MAX_LIST_LIMIT),
        "saved" => LibraryRepository::saved(&conn, LibraryRepository::MAX_LIST_LIMIT),
        "all" => LibraryRepository::list(&conn, false, LibraryRepository::MAX_LIST_LIMIT),
        _ => return Err(PluginFailure::new("invalid_argument", "类型无效")),
    }
    .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
    let (slice, next) = paginate(&tracks, offset);
    let items: Vec<Value> = slice.iter().map(plain_track_from_record).collect();
    Ok(page_envelope(items, next))
}

async fn mcp_catalog_search(
    app: &AppHandle,
    input: &Value,
    _expected_account_session: &str,
    cancellation: &CancellationToken,
) -> Result<Value, PluginFailure> {
    let args = validate_strict_args(input, &["kind", "query", "title", "artists", "cursor"])?;
    let kind = match args.get("kind") {
        None => "video",
        Some(Value::String(s)) if matches!(s.as_str(), "video" | "recording" | "lyrics") => {
            s.as_str()
        }
        Some(_) => return Err(PluginFailure::new("invalid_argument", "类型无效")),
    };
    let artists = match args.get("artists") {
        None => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 200)
                    .map(str::to_owned)
                    .ok_or_else(|| PluginFailure::new("invalid_argument", "歌手列表无效"))
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err(PluginFailure::new("invalid_argument", "歌手列表无效")),
    };
    if kind == "video" {
        if args.contains_key("title") {
            return Err(PluginFailure::new("invalid_argument", "视频搜索使用 query"));
        }
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 512)
            .ok_or_else(|| PluginFailure::new("invalid_argument", "请求文字无效"))?;
        let page = parse_video_cursor(args.get("cursor"))?;
        let provider = app.state::<BilibiliProvider>();
        let results = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(PluginFailure::new("cancelled", "MCP 调用已取消")),
            res = provider.search(query, page, 20) => res.map_err(|_| PluginFailure::new("upstream_error", "搜索服务暂时不可用"))?,
        };
        let items: Vec<Value> = results
            .items
            .iter()
            .map(|item| {
                let mut row = Map::new();
                row.insert(
                    "source".into(),
                    json!({"provider": "bilibili", "videoId": item.bvid}),
                );
                row.insert("title".into(), json!(item.title));
                row.insert("uploader".into(), json!(item.uploader_name));
                row.insert("durationMs".into(), json!(item.duration_seconds * 1000));
                row.insert("playCount".into(), json!(item.play_count));
                if item.cover_url.len() >= 8 && item.cover_url[..8].eq_ignore_ascii_case("https://")
                {
                    row.insert("artwork".into(), json!(item.cover_url));
                }
                Value::Object(row)
            })
            .collect();
        let has_next =
            !results.items.is_empty() && (page as u64) * (results.page_size as u64) < results.total;
        return Ok(page_envelope(
            items,
            has_next.then(|| (page + 1).to_string()),
        ));
    }
    if args.contains_key("query") {
        return Err(PluginFailure::new("invalid_argument", "歌曲搜索使用 title"));
    }
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .ok_or_else(|| PluginFailure::new("invalid_argument", "请求文字无效"))?;
    let offset = parse_offset_cursor(args.get("cursor"))?;
    let artist_joined = artists.join(" / ");
    if kind == "recording" {
        let provider = app.state::<MusicCatalogProvider>();
        let candidates = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(PluginFailure::new("cancelled", "MCP 调用已取消")),
            res = provider.search(title, &artist_joined, "auto") => res.map_err(|_| PluginFailure::new("upstream_error", "歌曲目录服务暂时不可用"))?,
        };
        let (slice, next) = paginate(&candidates, offset);
        let items: Vec<Value> = slice
            .iter()
            .map(|item| {
                let mut row = Map::new();
                row.insert(
                    "song".into(),
                    json!({
                        "title": item.track_name,
                        "artists": [item.artist_name],
                        "album": item.collection_name,
                    }),
                );
                if let Some(art) = item
                    .artwork_url
                    .as_deref()
                    .filter(|u| u.len() >= 8 && u[..8].eq_ignore_ascii_case("https://"))
                {
                    row.insert("artwork".into(), json!(art));
                }
                Value::Object(row)
            })
            .collect();
        return Ok(page_envelope(items, next));
    }
    let provider = app.state::<LrclibProvider>();
    let artist_arg = (!artist_joined.is_empty()).then_some(artist_joined.as_str());
    let outcome = tokio::select! {
        biased;
        _ = cancellation.cancelled() => return Err(PluginFailure::new("cancelled", "MCP 调用已取消")),
        res = provider.search(title, artist_arg) => res.map_err(|_| PluginFailure::new("upstream_error", "歌词服务暂时不可用"))?,
    };
    let (slice, next) = paginate(&outcome.candidates, offset);
    let items: Vec<Value> = slice
        .iter()
        .map(|item| {
            json!({
                "song": {
                    "title": item.track_name,
                    "artists": [item.artist_name],
                    "album": item.album_name,
                },
                "instrumental": item.instrumental,
                "lines": lyric_candidate_lines(item),
            })
        })
        .collect();
    Ok(page_envelope(items, next))
}

#[cfg(bm_output)]
async fn mcp_player_state_desktop(
    app: &AppHandle,
    expected_account_session: &str,
) -> Result<Option<Value>, PluginFailure> {
    let Some(snap) = crate::desktop_output::snapshot(app, expected_account_session).await else {
        return Ok(None);
    };
    let track = if snap.track.is_object() {
        plain_track_from_value(&snap.track)
    } else {
        Value::Null
    };
    let queue_revision =
        queue_token_from_snapshot(&snap.queue_header, &snap.track, &snap.queue_rows)
            .unwrap_or_else(|| {
                format!(
                    "rust:{}",
                    snap.queue_header["version"].as_u64().unwrap_or(0)
                )
            });
    Ok(Some(json!({
        "track": track,
        "mode": playback_mode_from_header(&snap.queue_header),
        "status": normalize_player_status(snap.state["status"].as_str()),
        "positionMs": (snap.state["position"].as_f64().unwrap_or(0.0) * 1000.0).round() as i64,
        "durationMs": (snap.state["duration"].as_f64().unwrap_or(0.0) * 1000.0).round() as i64,
        "speed": snap.state["rate"].as_f64().unwrap_or(1.0),
        "volume": if snap.muted { 0.0 } else { snap.volume },
        "muted": snap.muted,
        "queueRevision": queue_revision,
    })))
}

#[cfg(bm_output)]
async fn mcp_queue_read_desktop(
    app: &AppHandle,
    expected_account_session: &str,
    offset: usize,
) -> Result<Option<Value>, PluginFailure> {
    let Some(snap) = crate::desktop_output::snapshot(app, expected_account_session).await else {
        return Ok(None);
    };
    let current_entry = snap.queue_header["currentQueueEntryId"]
        .as_str()
        .or_else(|| snap.track["queueEntryId"].as_str())
        .or_else(|| snap.track["id"].as_str())
        .unwrap_or("");
    let (slice, next) = paginate(&snap.queue_rows, offset);
    let items: Vec<Value> = slice
        .iter()
        .map(|row| {
            let entry_id = row["queueEntryId"]
                .as_str()
                .or_else(|| row["id"].as_str())
                .unwrap_or("");
            json!({
                "entryId": entry_id,
                "track": plain_track_from_value(row),
                "isCurrent": !current_entry.is_empty() && entry_id == current_entry,
            })
        })
        .collect();
    Ok(Some(page_envelope(items, next)))
}

// ---------------------------------------------------------------------------
// Pure Helpers (Shared & Unit-Tested)
// ---------------------------------------------------------------------------

pub(super) fn is_local_track_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("local:music:") else {
        return false;
    };
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.len() != 5 {
        return false;
    }
    let lengths = [8, 4, 4, 4, 12];
    parts.iter().zip(lengths).all(|(part, len)| {
        part.len() == len && part.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub(super) fn plain_track_from_record(record: &TrackRecord) -> Value {
    let display_title = if !record.title_overridden && !record.source_display_title.is_empty() {
        record.source_display_title.as_str()
    } else {
        record.title.as_str()
    };
    let is_local = is_local_track_id(&record.id);
    let source = if is_local {
        json!({"provider": "local"})
    } else {
        json!({
            "provider": "bilibili",
            "videoId": record.bvid,
            "partId": record.cid.to_string(),
            "part": record.page,
        })
    };
    let mut obj = Map::new();
    obj.insert("id".into(), json!(record.id));
    obj.insert("title".into(), json!(display_title));
    if let Some(artist) = &record.artist {
        obj.insert("artist".into(), json!(artist));
    }
    if let Some(album) = &record.album {
        obj.insert("album".into(), json!(album));
    }
    if let Some(cover) = record
        .cover_url
        .as_deref()
        .filter(|u| u.len() >= 8 && u[..8].eq_ignore_ascii_case("https://"))
    {
        obj.insert("artwork".into(), json!(cover));
    }
    obj.insert("durationMs".into(), json!(record.duration_seconds * 1000));
    obj.insert("source".into(), source);
    Value::Object(obj)
}

pub(super) fn plain_track_from_value(track: &Value) -> Value {
    let id = track["id"].as_str().unwrap_or("");
    let title = track["displayTitle"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| track["title"].as_str())
        .unwrap_or("");
    let is_local = track["source"]["provider"].as_str() == Some("local") && is_local_track_id(id);
    let source = if is_local {
        json!({"provider": "local"})
    } else {
        json!({
            "provider": "bilibili",
            "videoId": track["source"]["bvid"].as_str().unwrap_or(""),
            "partId": track["source"]["cid"].as_i64().unwrap_or(0).to_string(),
            "part": track["source"]["page"].as_i64().unwrap_or(1),
        })
    };
    let duration_ms = (track["durationSeconds"].as_f64().unwrap_or(0.0) * 1000.0).round() as i64;
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("title".into(), json!(title));
    if let Some(artist) = track["artist"].as_str() {
        obj.insert("artist".into(), json!(artist));
    }
    if let Some(album) = track["album"].as_str() {
        obj.insert("album".into(), json!(album));
    }
    if let Some(cover) = track["coverUrl"]
        .as_str()
        .filter(|u| u.len() >= 8 && u[..8].eq_ignore_ascii_case("https://"))
    {
        obj.insert("artwork".into(), json!(cover));
    }
    obj.insert("durationMs".into(), json!(duration_ms));
    obj.insert("source".into(), source);
    Value::Object(obj)
}

fn track_revision_payload(track_id: &str, version: &str) -> Value {
    json!({"id": track_id, "version": version})
}

fn load_playlists_with_track_ids(
    db: &Database,
    expected_account: &str,
) -> Result<Vec<(PlaylistRecord, Vec<String>)>, PluginFailure> {
    let conn =
        db.0.lock()
            .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
    verify_db_session(&conn, expected_account)?;
    let mut playlists = PlaylistRepository::list(&conn)
        .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
    let linked = super::linked_folders::list_as_playlists(&conn)
        .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
    playlists.extend(linked);
    playlists.sort_by(|a, b| {
        b.is_system
            .cmp(&a.is_system)
            .then_with(|| b.added_at.total_cmp(&a.added_at))
    });
    let mut out = Vec::with_capacity(playlists.len());
    for playlist in playlists {
        let ids = if let Some(folder_id) = playlist.bili_folder_id {
            linked_folder_track_ids(&conn, folder_id)?
        } else {
            PlaylistRepository::tracks(&conn, &playlist.id)
                .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?
                .into_iter()
                .map(|t| t.id)
                .collect()
        };
        out.push((playlist, ids));
    }
    Ok(out)
}

fn linked_folder_track_ids(
    conn: &rusqlite::Connection,
    folder_id: i64,
) -> Result<Vec<String>, PluginFailure> {
    let videos_json: Option<String> = conn
        .query_row(
            "SELECT videos_json FROM linked_bili_folders WHERE folder_id = ?1",
            [folder_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| PluginFailure::new("internal", "音乐库暂时不可用"))?;
    let Some(raw) = videos_json else {
        return Ok(Vec::new());
    };
    let videos = serde_json::from_str::<Vec<Value>>(&raw).unwrap_or_default();
    Ok(videos
        .into_iter()
        .filter_map(|video| {
            video
                .get("bvid")
                .and_then(Value::as_str)
                .filter(|bvid| !bvid.is_empty())
                .map(|bvid| format!("bilibili:{bvid}:0"))
        })
        .collect())
}

fn download_record_to_frontend_value(record: &DownloadRecord) -> Value {
    let mut obj = Map::new();
    obj.insert("id".into(), json!(record.id));
    obj.insert("trackId".into(), json!(record.track_id));
    obj.insert("targetPath".into(), json!(record.target_path));
    obj.insert("status".into(), json!(record.status));
    obj.insert("receivedBytes".into(), json!(record.received_bytes));
    obj.insert("totalBytes".into(), json!(record.total_bytes));
    obj.insert("errorMessage".into(), json!(record.error_message));
    if let Some(track) = &record.track {
        obj.insert("track".into(), track_record_to_frontend_value(track));
    }
    if let Some(options) = &record.options
        && let Ok(val) = serde_json::to_value(options)
    {
        obj.insert("options".into(), val);
    }
    Value::Object(obj)
}

fn track_record_to_frontend_value(record: &TrackRecord) -> Value {
    let is_local = is_local_track_id(&record.id);
    let display_title = if !record.title_overridden && !record.source_display_title.is_empty() {
        record.source_display_title.as_str()
    } else {
        record.title.as_str()
    };
    json!({
        "id": record.id,
        "source": {
            "provider": if is_local { "local" } else { "bilibili" },
            "bvid": record.bvid,
            "aid": record.aid,
            "cid": record.cid,
            "page": record.page,
            "uploaderId": record.uploader_id,
            "uploaderName": record.uploader_name,
        },
        "title": record.title,
        "displayTitle": display_title,
        "videoTitle": record.source_video_title,
        "titleOverridden": record.title_overridden,
        "artist": record.artist,
        "album": record.album,
        "coverUrl": record.cover_url,
        "durationSeconds": record.duration_seconds,
        "liked": record.liked,
    })
}

/// Strictly validates video search pagination cursor (`1..=1000` positive integer).
pub(super) fn parse_video_cursor(cursor: Option<&Value>) -> Result<u32, PluginFailure> {
    let Some(raw) = cursor.filter(|v| !v.is_null()) else {
        return Ok(1);
    };
    let text = raw
        .as_str()
        .ok_or_else(|| PluginFailure::new("invalid_argument", "分页游标无效"))?;
    if text.is_empty()
        || text.len() > 4
        || text.starts_with('0')
        || !text.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(PluginFailure::new("invalid_argument", "分页游标无效"));
    }
    let page = text
        .parse::<u32>()
        .map_err(|_| PluginFailure::new("invalid_argument", "分页游标无效"))?;
    if !(1..=1000).contains(&page) {
        return Err(PluginFailure::new("invalid_argument", "分页游标超出范围"));
    }
    Ok(page)
}

/// Strictly validates offset pagination cursor (non-negative integer).
pub(super) fn parse_offset_cursor(cursor: Option<&Value>) -> Result<usize, PluginFailure> {
    let Some(raw) = cursor.filter(|v| !v.is_null()) else {
        return Ok(0);
    };
    let text = raw
        .as_str()
        .ok_or_else(|| PluginFailure::new("invalid_argument", "分页游标无效"))?;
    if text.is_empty()
        || text.len() > 9
        || (text.len() > 1 && text.starts_with('0'))
        || !text.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(PluginFailure::new("invalid_argument", "分页游标无效"));
    }
    text.parse::<usize>()
        .map_err(|_| PluginFailure::new("invalid_argument", "分页游标无效"))
}

fn validate_strict_args<'a>(
    input: &'a Value,
    allowed: &[&str],
) -> Result<&'a Map<String, Value>, PluginFailure> {
    static EMPTY: std::sync::LazyLock<Map<String, Value>> = std::sync::LazyLock::new(Map::new);
    if input.is_null() {
        return Ok(&EMPTY);
    }
    let map = input
        .as_object()
        .ok_or_else(|| PluginFailure::new("invalid_argument", "缺少有效的请求数据"))?;
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(PluginFailure::new(
                "invalid_argument",
                format!("不支持的参数：{key}"),
            ));
        }
    }
    Ok(map)
}

fn require_grant<'a>(grants: &'a [Grant], name: &str) -> Result<&'a Grant, PluginFailure> {
    grants
        .iter()
        .find(|grant| grant.name == name)
        .ok_or_else(|| PluginFailure::new("permission_denied", "此插件尚未获得所需权限"))
}

fn allow_grant_field(
    grants: &[Grant],
    permission: &str,
    field: &str,
    value: &str,
) -> Result<(), PluginFailure> {
    let grant = require_grant(grants, permission)?;
    if let Some(limit) = grant
        .scope
        .as_ref()
        .and_then(|s| s.get(field))
        .and_then(Value::as_array)
        && !limit.iter().any(|item| item.as_str() == Some(value))
    {
        return Err(PluginFailure::new(
            "permission_denied",
            "此操作超出已授权范围",
        ));
    }
    Ok(())
}

fn verify_db_session(conn: &rusqlite::Connection, expected: &str) -> Result<(), PluginFailure> {
    let current = account_session(conn)
        .map_err(|_| PluginFailure::new("internal", "无法读取当前账号会话"))?;
    if current != expected {
        return Err(PluginFailure::new(
            "stale_context",
            "账号会话已切换，结果已丢弃",
        ));
    }
    Ok(())
}

fn paginate<T>(items: &[T], offset: usize) -> (&[T], Option<String>) {
    if offset >= items.len() {
        return (&[], None);
    }
    let end = (offset + PAGE_SIZE).min(items.len());
    let next = (end < items.len()).then(|| end.to_string());
    (&items[offset..end], next)
}

fn page_envelope(items: Vec<Value>, next: Option<String>) -> Value {
    let mut map = Map::new();
    map.insert("items".into(), Value::Array(items));
    if let Some(next) = next {
        map.insert("next".into(), json!(next));
    }
    Value::Object(map)
}

fn map_download_status(status: &str) -> &str {
    match status {
        "queued" | "paused" => "pending",
        other => other,
    }
}

fn sdk_lyric_line(line: Value) -> Value {
    let mut obj = Map::new();
    if let Some(v) = line.get("timeMs") {
        obj.insert("startMs".into(), v.clone());
    }
    if let Some(v) = line.get("endTimeMs").filter(|v| !v.is_null()) {
        obj.insert("endMs".into(), v.clone());
    }
    obj.insert(
        "text".into(),
        line.get("text").cloned().unwrap_or_else(|| json!("")),
    );
    if let Some(v) = line.get("translation").filter(|v| !v.is_null()) {
        obj.insert("translation".into(), v.clone());
    }
    if let Some(v) = line.get("romanization").filter(|v| !v.is_null()) {
        obj.insert("romanization".into(), v.clone());
    }
    if let Some(words) = line.get("words").and_then(Value::as_array) {
        let mapped: Vec<Value> = words
            .iter()
            .map(|w| {
                json!({
                    "startMs": w.get("startTimeMs").cloned().unwrap_or(json!(0)),
                    "endMs": w.get("endTimeMs").cloned().unwrap_or(json!(0)),
                    "text": w.get("text").cloned().unwrap_or(json!("")),
                })
            })
            .collect();
        obj.insert("words".into(), Value::Array(mapped));
    }
    Value::Object(obj)
}

fn stored_lyrics_sdk_lines(raw_text: &str, parsed_json: &str) -> Vec<Value> {
    if let Ok(lines) = serde_json::from_str::<Vec<Value>>(parsed_json)
        && !lines.is_empty()
    {
        return lines.into_iter().map(sdk_lyric_line).collect();
    }
    let timed = parse_timed_lrc(raw_text);
    if !timed.is_empty() {
        return timed.into_iter().map(sdk_lyric_line).collect();
    }
    plain_lyrics_lines(raw_text)
        .into_iter()
        .map(sdk_lyric_line)
        .collect()
}

fn plain_lyrics_lines(text: &str) -> Vec<Value> {
    text.lines()
        .map(|line| line.trim_end_matches('\r'))
        .filter(|line| !line.is_empty())
        .enumerate()
        .map(|(index, line)| json!({"timeMs": (index as u64) * 4_000, "text": line}))
        .collect()
}

fn attach_supplemental_lyrics(
    mut lines: Vec<Value>,
    translated: Option<&str>,
    romanized: Option<&str>,
) -> Vec<Value> {
    for (field, source) in [("translation", translated), ("romanization", romanized)] {
        let Some(source) = source.filter(|s| !s.is_empty()) else {
            continue;
        };
        for auxiliary in parse_timed_lrc(source) {
            let Some(aux_time) = auxiliary["timeMs"].as_u64() else {
                continue;
            };
            let text = auxiliary["text"].as_str().unwrap_or("").trim();
            if text.is_empty() || text == "//" {
                continue;
            }
            let mut low = 0usize;
            let mut high = lines.len();
            while low < high {
                let mid = (low + high) / 2;
                if lines[mid]["timeMs"].as_u64().unwrap_or(0) < aux_time {
                    low = mid + 1;
                } else {
                    high = mid;
                }
            }
            let best = [low.checked_sub(1), Some(low)]
                .into_iter()
                .flatten()
                .filter(|&idx| idx < lines.len())
                .min_by_key(|&idx| {
                    lines[idx]["timeMs"]
                        .as_u64()
                        .unwrap_or(0)
                        .abs_diff(aux_time)
                });
            let Some(index) = best else {
                continue;
            };
            if lines[index]["timeMs"]
                .as_u64()
                .unwrap_or(0)
                .abs_diff(aux_time)
                > 120
            {
                continue;
            }
            if lines[index]["text"].as_str() == Some(text)
                || lines[index].get(field).and_then(Value::as_str) == Some(text)
            {
                continue;
            }
            if let Some(obj) = lines[index].as_object_mut() {
                let merged = match obj.get(field).and_then(Value::as_str) {
                    Some(existing) if !existing.is_empty() => format!("{existing} / {text}"),
                    _ => text.to_owned(),
                };
                obj.insert(field.into(), json!(merged));
            }
        }
    }
    lines
}

fn lyric_candidate_lines(candidate: &LyricCandidate) -> Vec<Value> {
    let synced = candidate
        .synced_lyrics
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(parse_timed_lrc)
        .unwrap_or_default();
    let lines = if !synced.is_empty() {
        attach_supplemental_lyrics(
            synced,
            candidate.translated_lyrics.as_deref(),
            candidate.romanized_lyrics.as_deref(),
        )
    } else if let Some(plain) = candidate.plain_lyrics.as_deref().filter(|s| !s.is_empty()) {
        plain_lyrics_lines(plain)
    } else {
        Vec::new()
    };
    lines.into_iter().map(sdk_lyric_line).collect()
}

/// Translates a plugin `player.run` action into a `desktop_output::command` pair.
/// Returns `Ok(None)` for actions that must stay on the frontend bridge (such as
/// `setVolume`, which updates `playerStore` + persistence to prevent `L-07` desync).
#[cfg(any(bm_output, test))]
fn translate_player_run_action(
    action: &Map<String, Value>,
) -> Result<Option<(&'static str, f64)>, PluginFailure> {
    let kind = action
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| PluginFailure::new("invalid_argument", "播放动作无效"))?;
    match kind {
        "pause" => Ok(Some(("pause", 0.0))),
        "resume" => Ok(Some(("play", 0.0))),
        "skip" => match action.get("direction").and_then(Value::as_str) {
            Some("next") => Ok(Some(("next", 0.0))),
            Some("previous") => Ok(Some(("previous", 0.0))),
            _ => Err(PluginFailure::new("invalid_argument", "切歌方向无效")),
        },
        "seek" => {
            let pos_ms = action
                .get("positionMs")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v >= 0.0)
                .ok_or_else(|| PluginFailure::new("invalid_argument", "跳转时间无效"))?;
            Ok(Some(("seek", pos_ms / 1000.0)))
        }
        _ => Ok(None),
    }
}

/// Extracts the frontend-compatible `queueToken` (`"{queueId}/{queueRevision}"`) from a
/// `desktop_output` snapshot so `player.getState`/`player.getQueue` revision handles match
/// `music.ts`'s `queueRevision()` without triggering `conflict` in `player.editQueue`.
#[cfg(any(bm_output, test))]
fn queue_token_from_snapshot(
    queue_header: &Value,
    track: &Value,
    queue_rows: &[Value],
) -> Option<String> {
    if let Some(token) = queue_header
        .get("queueToken")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(token.to_owned());
    }
    let from_node = |node: &Value| -> Option<String> {
        let queue_id = node
            .get("queueId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?;
        let revision = node.get("queueRevision").and_then(Value::as_u64)?;
        Some(format!("{queue_id}/{revision}"))
    };
    from_node(queue_header)
        .or_else(|| from_node(track))
        .or_else(|| queue_rows.iter().find_map(from_node))
}

fn valid_bvid(value: &str) -> bool {
    value.len() == 12
        && value.starts_with("BV")
        && value[2..].bytes().all(|b| b.is_ascii_alphanumeric())
}

fn parse_bvid_url(url: &str) -> Result<(String, Option<i64>, Option<u32>), PluginFailure> {
    if url.contains('\r') || url.contains('\n') {
        return Err(PluginFailure::new(
            "invalid_argument",
            "请输入有效的 B 站视频链接或 BV 号",
        ));
    }
    let path = url.split(['?', '#']).next().unwrap_or("");
    let trimmed = path.trim_end_matches('/');
    let bvid = if valid_bvid(trimmed) {
        trimmed.to_owned()
    } else {
        let rest = trimmed
            .strip_prefix("https://")
            .or_else(|| trimmed.strip_prefix("http://"))
            .unwrap_or(trimmed);
        let after_host = rest
            .strip_prefix("www.bilibili.com/video/")
            .or_else(|| rest.strip_prefix("m.bilibili.com/video/"))
            .or_else(|| rest.strip_prefix("bilibili.com/video/"))
            .ok_or_else(|| {
                PluginFailure::new("invalid_argument", "请输入有效的 B 站视频链接或 BV 号")
            })?;
        if !valid_bvid(after_host) {
            return Err(PluginFailure::new(
                "invalid_argument",
                "请输入有效的 B 站视频链接或 BV 号",
            ));
        }
        after_host.to_owned()
    };
    let page = url.split_once('?').and_then(|(_, q)| {
        q.split('&').find_map(|pair| {
            pair.strip_prefix("p=")
                .and_then(|v| v.split('#').next())
                .and_then(|v| v.parse::<u32>().ok())
                .filter(|n| *n >= 1)
        })
    });
    Ok((bvid, None, page))
}

#[cfg(any(bm_output, test))]
fn playback_mode_from_header(header: &Value) -> &'static str {
    if header["shuffled"].as_bool() == Some(true) {
        "shuffle"
    } else if header["repeatMode"].as_str() == Some("one") {
        "single"
    } else if header["repeatMode"].as_str() == Some("all") {
        "repeat"
    } else {
        "ordered"
    }
}

#[cfg(any(bm_output, test))]
fn normalize_player_status(status: Option<&str>) -> &'static str {
    match status {
        Some("playing") => "playing",
        Some("paused") => "paused",
        Some("resolving" | "buffering" | "loading") => "loading",
        Some("error") => "error",
        _ => "idle",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::watch;

    fn call(invocation: &str, method: &str, args: Vec<Value>) -> PluginCall {
        PluginCall {
            method: method.to_owned(),
            args,
            invocation: invocation.to_owned(),
            operation: "test-op".to_owned(),
            context: json!({}),
            programmatic: false,
            cancelled: watch::channel(false).1,
            deadline: None,
            budget: None,
        }
    }

    #[test]
    fn router_classifies_headless_vs_ui_interactive_capabilities() {
        let router = HostCapabilityRouter::default();
        for (method, args) in [
            ("http.request", vec![json!({"url": "https://example.com"})]),
            ("storage.get", vec![json!(["k"])]),
            ("storage.scan", vec![json!({"prefix": "p/"})]),
            ("storage.commit", vec![json!({"partition": "account"})]),
            ("blob.put", vec![json!({})]),
            ("blob.read", vec![json!({})]),
            ("blob.delete", vec![json!({})]),
            ("blob.usage", vec![]),
            ("mcp.registerTool", vec![json!({})]),
            ("mcp.unregisterTool", vec![json!("a.b.c")]),
            ("statistics.query", vec![json!({})]),
            ("settings.read", vec![]),
            ("library.listPlaylists", vec![]),
            ("library.listTracks", vec![json!({"kind": "favorites"})]),
            ("downloads.list", vec![]),
            (
                "catalog.search",
                vec![json!({"kind": "video", "query": "test"})],
            ),
            ("catalog.resolve", vec![json!({"url": "BV1xx411c7mD"})]),
            ("files.read", vec![json!("fl_abc123")]),
            (
                "files.write",
                vec![json!("fl_abc123"), json!({"$bytes": ""})],
            ),
            ("files.release", vec![json!("fl_abc123")]),
        ] {
            assert_eq!(
                router.classify(&call("command", method, args)),
                RouteDecision::DirectRust,
                "{method} must route directly in Rust"
            );
        }

        // UI-interactive / view-mounting / mobile browser File / connection-partition calls stay on frontend.
        for (method, args) in [
            ("workspace.open", vec![json!({})]),
            ("workspace.prompt", vec![json!({})]),
            ("views.open", vec![json!("main")]),
            ("views.publishSlot", vec![json!("home"), json!(null)]),
            ("files.pick", vec![json!({"mode": "open"})]),
            ("files.read", vec![json!("browser-file-handle")]),
            (
                "storage.get",
                vec![json!(["k"]), json!({"partition": {"connection": "c1"}})],
            ),
            ("host.requestPermission", vec![json!("library.read")]),
            ("clipboard.read", vec![json!({"type": "text"})]),
            ("audio.sample", vec![json!({"source": "microphone"})]),
            ("library.choosePlaylist", vec![]),
            ("library.commit", vec![json!({})]),
            ("notifications.send", vec![json!({})]),
        ] {
            assert_eq!(
                router.classify(&call("command", method, args)),
                RouteDecision::FrontendRequired,
                "{method} must route to frontend"
            );
        }

        // Non-normal contexts (prepare, deactivate, $standard) never bypass validation.
        for invocation in ["prepare", "deactivate", "$standard"] {
            assert_eq!(
                router.classify(&call(invocation, "http.request", vec![])),
                RouteDecision::FrontendRequired,
                "{invocation} must not bypass to direct router"
            );
        }
    }

    #[test]
    fn handle_store_is_instance_isolated_and_hydrates_for_frontend_handoff() {
        let store = HandleStore::default();
        let h1 = store
            .insert(
                "inst-1",
                "acc-a",
                "track",
                json!({"id": "bilibili:BV1xx411c7mD:1", "title": "Song"}),
                Some("bilibili:BV1xx411c7mD:1"),
            )
            .unwrap();
        assert!(HandleStore::is_rust_handle(&h1));
        assert_eq!(
            store.read("inst-1", "acc-a", "track", &h1).unwrap()["title"],
            "Song"
        );
        // Cross-instance and cross-account access is rejected.
        assert_eq!(
            store
                .read("inst-2", "acc-a", "track", &h1)
                .unwrap_err()
                .code,
            "stale_context"
        );
        assert_eq!(
            store
                .read("inst-1", "acc-b", "track", &h1)
                .unwrap_err()
                .code,
            "stale_context"
        );
        // Extraction collects handles nested in args for frontend hydration.
        let extracted = store.extract_for_args(
            "inst-1",
            "acc-a",
            &[json!({"target": h1, "other": "plain"})],
        );
        assert_eq!(extracted[&h1]["kind"], "track");
        assert_eq!(extracted[&h1]["value"]["title"], "Song");
        // Clearing the instance removes all handles cleanly.
        store.clear_instance("inst-1");
        assert!(store.read("inst-1", "acc-a", "track", &h1).is_err());
    }

    #[test]
    fn local_tracks_report_local_provider_and_video_cursor_validates_strictly() {
        let local_id = "local:music:12345678-1234-1234-1234-123456789abc";
        assert!(is_local_track_id(local_id));
        assert!(!is_local_track_id("bilibili:BV1xx411c7mD:1"));
        assert!(!is_local_track_id("local:legacy:123"));

        let local_record = TrackRecord {
            id: local_id.into(),
            bvid: local_id.into(),
            aid: None,
            cid: 1,
            page: 1,
            title: "My Local Track".into(),
            artist: Some("Local Artist".into()),
            album: Some("Local Album".into()),
            cover_url: None,
            duration_seconds: 215,
            uploader_id: None,
            uploader_name: None,
            liked: true,
            source_display_title: "My Local Track".into(),
            source_video_title: "My Local Track".into(),
            title_overridden: false,
            source_title_context: None,
        };
        let plain = plain_track_from_record(&local_record);
        assert_eq!(plain["source"], json!({"provider": "local"}));
        assert_eq!(plain["durationMs"], json!(215_000));

        let bili_record = TrackRecord {
            id: "bilibili:BV1xx411c7mD:42".into(),
            bvid: "BV1xx411c7mD".into(),
            aid: Some(10),
            cid: 42,
            page: 2,
            title: "Bili Song".into(),
            artist: None,
            album: None,
            cover_url: Some("https://i0.hdslb.com/bfs/archive/a.jpg".into()),
            duration_seconds: 180,
            uploader_id: None,
            uploader_name: None,
            liked: false,
            source_display_title: "Bili Song".into(),
            source_video_title: "Bili Song".into(),
            title_overridden: false,
            source_title_context: None,
        };
        let bili_plain = plain_track_from_record(&bili_record);
        assert_eq!(
            bili_plain["source"],
            json!({"provider": "bilibili", "videoId": "BV1xx411c7mD", "partId": "42", "part": 2})
        );

        // Strict video cursor validation (1..=1000)
        assert_eq!(parse_video_cursor(None).unwrap(), 1);
        assert_eq!(parse_video_cursor(Some(&Value::Null)).unwrap(), 1);
        assert_eq!(parse_video_cursor(Some(&json!("1"))).unwrap(), 1);
        assert_eq!(parse_video_cursor(Some(&json!("1000"))).unwrap(), 1000);
        for bad in [
            json!(""),
            json!("0"),
            json!("01"),
            json!("-1"),
            json!("1001"),
            json!("abc"),
            json!("1.5"),
            json!(2),
        ] {
            assert_eq!(
                parse_video_cursor(Some(&bad)).unwrap_err().code,
                "invalid_argument",
                "bad video cursor {bad} must be rejected"
            );
        }

        // Strict offset cursor validation
        assert_eq!(parse_offset_cursor(None).unwrap(), 0);
        assert_eq!(parse_offset_cursor(Some(&json!("0"))).unwrap(), 0);
        assert_eq!(parse_offset_cursor(Some(&json!("50"))).unwrap(), 50);
        for bad in [json!(""), json!("-5"), json!("05"), json!("abc"), json!(50)] {
            assert_eq!(
                parse_offset_cursor(Some(&bad)).unwrap_err().code,
                "invalid_argument",
                "bad offset cursor {bad} must be rejected"
            );
        }
    }

    #[test]
    fn headless_mcp_library_and_plugin_tool_calls_succeed_without_main_webview() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-router-headless-test-{}",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open_at(dir.clone()).unwrap();
        let session = {
            let conn = db.0.lock().unwrap();
            conn.execute(
                "INSERT INTO source_items(id, provider, bvid, cid, page, source_title) VALUES('bilibili:BV1xx411c7mD:7', 'bilibili', 'BV1xx411c7mD', 7, 1, 'Bili Audio')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tracks(id, source_item_id, title, duration_seconds) VALUES('bilibili:BV1xx411c7mD:7', 'bilibili:BV1xx411c7mD:7', 'Bili Audio', 200)",
                [],
            )
            .unwrap();
            account_session(&conn).unwrap()
        };

        // Direct Rust MCP library read succeeds with zero renderer involvement.
        let page = mcp_library_read_from_db(&db, "all", 0, &session).unwrap();
        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "Bili Audio");
        assert_eq!(items[0]["source"]["provider"], "bilibili");

        // Local music tracks in queue/player state accurately report `provider: "local"`.
        let local_id = "local:music:12345678-1234-1234-1234-123456789abc";
        let local_plain = plain_track_from_value(&json!({
            "id": local_id,
            "source": {"provider": "local", "bvid": local_id, "cid": 1, "page": 1},
            "title": "Local Audio",
            "durationSeconds": 140
        }));
        assert_eq!(local_plain["source"], json!({"provider": "local"}));
        assert_eq!(local_plain["durationMs"], json!(140_000));

        // Stale account session is immediately rejected before leaking any personal library data.
        let stale = mcp_library_read_from_db(&db, "all", 0, "stale-session").unwrap_err();
        assert_eq!(stale.code, "stale_context");

        // Direct Rust plugin tool registration works with zero renderer involvement and enforces grants.
        let host = PluginHost::default();
        let owner_with_grant = Owner::test_fixture(
            "demo.headless",
            "1.0.0",
            "digest-1",
            &session,
            vec![Grant {
                name: "mcp.serve".into(),
                scope: None,
            }],
            1,
            u64::MAX,
        );
        let registered = plugin_tools::execute_direct(
            &host,
            &owner_with_grant,
            "mcp.registerTool",
            &[json!({
                "name": "demo.headless.ping",
                "description": "Headless direct tool",
                "inputSchema": {"type": "object"},
                "risk": "read",
                "confirm": "never",
                "requiredPermissions": []
            })],
        )
        .unwrap();
        assert_eq!(registered["name"], "demo.headless.ping");
        assert!(host.tools().get("demo.headless.ping").is_some());

        plugin_tools::execute_direct(
            &host,
            &owner_with_grant,
            "mcp.unregisterTool",
            &[json!("demo.headless.ping")],
        )
        .unwrap();
        assert!(host.tools().get("demo.headless.ping").is_none());

        // Without mcp.serve grant, direct registration is rejected.
        let owner_without_grant = Owner::test_fixture(
            "demo.denied",
            "1.0.0",
            "digest-2",
            &session,
            vec![],
            1,
            u64::MAX,
        );
        assert_eq!(
            plugin_tools::execute_direct(
                &host,
                &owner_without_grant,
                "mcp.registerTool",
                &[json!({
                    "name": "demo.denied.ping",
                    "description": "Should fail",
                    "inputSchema": {"type": "object"},
                    "risk": "read",
                    "confirm": "never",
                    "requiredPermissions": []
                })],
            )
            .unwrap_err()
            .code,
            "permission_denied"
        );

        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn hydrated_handles_match_frontend_plugin_session_shapes() {
        // metadataRevision & lyricsRevision must store `{id, version}` (matching externalEvidence.ts:19).
        let rev = track_revision_payload("bilibili:BV1xx411c7mD:101", "v42");
        assert_eq!(
            rev,
            json!({"id": "bilibili:BV1xx411c7mD:101", "version": "v42"})
        );
        assert!(rev.get("trackId").is_none());

        // download handle must hydrate nested `track.source` (matching desktopApi.ts:408 & library.ts:555).
        let dl = DownloadRecord {
            id: "dl-1".into(),
            track_id: "bilibili:BV1xx411c7mD:101".into(),
            target_path: "/tmp/song.m4a".into(),
            status: "failed".into(),
            received_bytes: 128,
            total_bytes: Some(1024),
            error_message: Some("network".into()),
            track: Some(TrackRecord {
                id: "bilibili:BV1xx411c7mD:101".into(),
                bvid: "BV1xx411c7mD".into(),
                aid: Some(123),
                cid: 101,
                page: 1,
                title: "Song".into(),
                source_display_title: "Display Song".into(),
                source_video_title: "Video Song".into(),
                title_overridden: false,
                artist: Some("Artist".into()),
                album: Some("Album".into()),
                cover_url: Some("https://example.com/a.jpg".into()),
                duration_seconds: 180,
                uploader_id: Some(77),
                uploader_name: Some("UP".into()),
                liked: true,
                source_title_context: None,
            }),
            options: None,
        };
        let hydrated = download_record_to_frontend_value(&dl);
        assert_eq!(hydrated["id"], "dl-1");
        assert_eq!(hydrated["targetPath"], "/tmp/song.m4a");
        assert_eq!(hydrated["track"]["id"], "bilibili:BV1xx411c7mD:101");
        assert_eq!(hydrated["track"]["source"]["provider"], "bilibili");
        assert_eq!(hydrated["track"]["source"]["bvid"], "BV1xx411c7mD");
        assert_eq!(hydrated["track"]["source"]["cid"], 101);
        assert_eq!(hydrated["track"]["source"]["page"], 1);
    }

    #[test]
    fn linked_folder_playlists_populate_track_ids_for_revision_handles() {
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-router-linked-pl-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Database::open_at(dir.clone()).unwrap();
        let session = {
            let conn = db.0.lock().unwrap();
            let videos = json!([
                {"bvid": "BV1aa411c7mD", "title": "First", "cover": "https://example.com/1.jpg"},
                {"bvid": "BV1bb411c7mD", "title": "Second", "cover": "https://example.com/2.jpg"}
            ])
            .to_string();
            conn.execute(
                "INSERT INTO linked_bili_folders(folder_id, owner_uid, name, refreshed_at, videos_json) VALUES (999, 1001, 'Linked Fav', 1700000000, ?1)",
                [videos],
            )
            .unwrap();
            account_session(&conn).unwrap()
        };

        let rows = load_playlists_with_track_ids(&db, &session).unwrap();
        let linked = rows
            .iter()
            .find(|(pl, _)| pl.bili_folder_id == Some(999))
            .expect("linked folder should appear in playlists");
        assert_eq!(linked.0.id, "bili-folder:999");
        assert_eq!(
            linked.1,
            vec![
                "bilibili:BV1aa411c7mD:0".to_owned(),
                "bilibili:BV1bb411c7mD:0".to_owned()
            ]
        );

        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn lyric_candidate_and_stored_lyrics_parse_timed_supplemental_and_plain_lines() {
        let candidate = LyricCandidate {
            provider: "netease".into(),
            id: 42,
            track_name: "Demo".into(),
            artist_name: "Singer".into(),
            album_name: "Album".into(),
            artwork_url: None,
            duration: 120.0,
            instrumental: false,
            plain_lyrics: Some("Line A\nLine B".into()),
            synced_lyrics: Some("[00:01.00]Hello\n[00:05.50]World".into()),
            translated_lyrics: Some("[00:01.05]你好\n[00:05.50]世界".into()),
            romanized_lyrics: Some("[00:01.00]he-lo".into()),
        };
        let lines = lyric_candidate_lines(&candidate);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["startMs"], 1_000);
        assert_eq!(lines[0]["text"], "Hello");
        assert_eq!(lines[0]["translation"], "你好");
        assert_eq!(lines[0]["romanization"], "he-lo");
        assert_eq!(lines[1]["startMs"], 5_500);
        assert_eq!(lines[1]["text"], "World");
        assert_eq!(lines[1]["translation"], "世界");

        // Plain-only candidate falls back to 4s-spaced lines (matching src/domain/lrc.ts:104).
        let plain_candidate = LyricCandidate {
            synced_lyrics: None,
            translated_lyrics: None,
            romanized_lyrics: None,
            ..candidate
        };
        let plain_lines = lyric_candidate_lines(&plain_candidate);
        assert_eq!(plain_lines.len(), 2);
        assert_eq!(plain_lines[0]["startMs"], 0);
        assert_eq!(plain_lines[0]["text"], "Line A");
        assert_eq!(plain_lines[1]["startMs"], 4_000);
        assert_eq!(plain_lines[1]["text"], "Line B");

        // Stored plain/manual lyrics stored in parsed_json must be returned even without LRC stamps.
        let stored_parsed = json!([
            {"timeMs": 0, "text": "Plain line 1"},
            {"timeMs": 4000, "text": "Plain line 2"}
        ])
        .to_string();
        let stored = stored_lyrics_sdk_lines("Plain line 1\nPlain line 2", &stored_parsed);
        assert_eq!(stored.len(), 2);
        assert_eq!(stored[0]["text"], "Plain line 1");
        assert_eq!(stored[1]["startMs"], 4_000);

        // Legacy row with empty parsed_json falls back to parsing raw_text.
        let fallback = stored_lyrics_sdk_lines("[00:02.00]Legacy timed", "[]");
        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0]["startMs"], 2_000);
        assert_eq!(fallback[0]["text"], "Legacy timed");
    }

    #[test]
    fn player_run_translation_matches_sdk_contract_and_keeps_set_volume_on_frontend() {
        let map = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(
            translate_player_run_action(&map(json!({"kind": "pause"}))).unwrap(),
            Some(("pause", 0.0))
        );
        assert_eq!(
            translate_player_run_action(&map(json!({"kind": "resume"}))).unwrap(),
            Some(("play", 0.0))
        );
        assert_eq!(
            translate_player_run_action(&map(json!({"kind": "skip", "direction": "next"})))
                .unwrap(),
            Some(("next", 0.0))
        );
        assert_eq!(
            translate_player_run_action(&map(json!({"kind": "skip", "direction": "previous"})))
                .unwrap(),
            Some(("previous", 0.0))
        );
        assert_eq!(
            translate_player_run_action(&map(json!({"kind": "skip", "direction": "sideways"})))
                .unwrap_err()
                .code,
            "invalid_argument"
        );
        assert_eq!(
            translate_player_run_action(&map(json!({"kind": "seek", "positionMs": 12500})))
                .unwrap(),
            Some(("seek", 12.5))
        );
        // setVolume must return Ok(None) so it stays on frontend playerStore.setVolume (no L-07 desync).
        assert_eq!(
            translate_player_run_action(&map(json!({"kind": "setVolume", "volume": 0.5}))).unwrap(),
            None
        );
    }

    #[test]
    fn queue_token_from_snapshot_matches_frontend_entry_queue_token() {
        let rows = vec![json!({
            "id": "bilibili:BV1xx411c7mD:101",
            "queueId": "q-abc",
            "queueRevision": 7,
            "queueEntryId": "e-1"
        })];
        assert_eq!(
            queue_token_from_snapshot(&json!({"version": 3}), &Value::Null, &rows).as_deref(),
            Some("q-abc/7")
        );
        assert_eq!(
            queue_token_from_snapshot(
                &json!({"version": 3}),
                &json!({"queueId": "q-cur", "queueRevision": 12}),
                &[]
            )
            .as_deref(),
            Some("q-cur/12")
        );
        assert_eq!(
            queue_token_from_snapshot(&json!({"version": 3}), &Value::Null, &[]),
            None
        );
    }
}
