//! Portable user data for the active profile. Cloud transport and device storage
//! have separate lifecycles and are outside the backup format.
mod files;
mod library;
#[cfg(test)]
mod tests;

use super::SyncState;
use crate::infrastructure::database::{Database, account_session};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::{Manager, State};

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "lowercase")]
enum Scope {
    Account,
    Guest,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum ImportMode {
    Merge,
    Overwrite,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    safety_snapshot_path: String,
}

fn profile(db: &Database) -> Result<String, String> {
    match std::fs::read_to_string(db.1.join("active-profile")) {
        Ok(uid) if uid.bytes().all(|b| b.is_ascii_digit()) => Ok(uid),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        _ => Err("无法确认当前资料库".into()),
    }
}

fn scope(uid: &str) -> Scope {
    if uid.is_empty() {
        Scope::Guest
    } else {
        Scope::Account
    }
}

fn build(db: &Database, expected_epoch: &str) -> Result<files::Bundle, String> {
    let c = db.lock_background().map_err(|_| "数据库正忙")?;
    if account_session(&c).map_err(|_| "无法确认当前账号")? != expected_epoch {
        return Err("账号已切换，请重新选择文件夹".into());
    }
    let uid = profile(db)?;
    let tx = c.unchecked_transaction().map_err(|_| "无法读取本机资料")?;
    let data = library::capture(&tx, &db.1, &uid)?;
    let bundle = files::build(&tx, scope(&uid), &data)?;
    tx.commit().map_err(|_| "无法读取本机资料")?;
    Ok(bundle)
}

// Above this size the expanded document competes with the safety snapshot.
// Validate before waiting on the gates. Reparse only the immutable command
// payload, never the selected directory, while holding the same account lock.
const STAGE_AT: usize = 8 * 1024 * 1024;

fn parse_checked(manifest: &str, backup: &str, expected: &str) -> Result<library::Library, String> {
    let (metadata, data) = files::parse(manifest, backup)?;
    if metadata.backup_sha256 != expected {
        return Err("备份文件已变更，请重新预览".into());
    }
    Ok(data)
}

enum PreparedImport {
    Ready(Box<library::Library>),
    Staged {
        manifest: String,
        backup: String,
        expected: String,
    },
}

impl PreparedImport {
    fn into_library(self) -> Result<library::Library, String> {
        match self {
            Self::Ready(data) => Ok(*data),
            Self::Staged {
                manifest,
                backup,
                expected,
            } => parse_checked(&manifest, &backup, &expected),
        }
    }
}

fn prepare_import_owned(
    manifest: String,
    backup: String,
    expected: String,
    threshold: usize,
) -> Result<PreparedImport, String> {
    let data = parse_checked(&manifest, &backup, &expected)?;
    if backup.len() < threshold {
        Ok(PreparedImport::Ready(Box::new(data)))
    } else {
        Ok(PreparedImport::Staged {
            manifest,
            backup,
            expected,
        })
    }
}

#[cfg(test)]
fn prepare_import<'a>(
    manifest: &'a str,
    backup: &'a str,
    expected: &'a str,
    threshold: usize,
) -> Result<impl FnOnce() -> Result<library::Library, String> + 'a, String> {
    let data = parse_checked(manifest, backup, expected)?;
    let retained = (backup.len() < threshold).then_some(data);
    Ok(move || match retained {
        Some(data) => Ok(data),
        None => parse_checked(manifest, backup, expected),
    })
}

fn restore_with(
    db: &Database,
    read: impl FnOnce() -> Result<library::Library, String>,
    mode: ImportMode,
    expected_epoch: &str,
) -> Result<ImportResult, String> {
    let mut c = db.lock_background().map_err(|_| "数据库正忙")?;
    if account_session(&c).map_err(|_| "无法确认当前账号")? != expected_epoch {
        return Err("账号已切换，请重新选择备份文件夹".into());
    }
    let uid = profile(db)?;
    let tx = c
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| "数据库正忙，请稍后重试")?;
    let snapshot = files::build(&tx, scope(&uid), &library::capture(&tx, &db.1, &uid)?)?;
    let saved =
        files::write_bundle(&db.1, &snapshot).map_err(|_| "无法保存安全快照，导入已取消")?;
    drop(snapshot);
    read()
        .and_then(|data| library::apply(&tx, &db.1, &uid, data, mode))
        .and_then(|_| tx.commit().map_err(|_| "无法提交资料".into()))
        .map_err(|error| {
            format!(
                "导入失败，资料已回滚。{error}。安全快照位于 {}",
                saved.display()
            )
        })?;
    Ok(ImportResult {
        safety_snapshot_path: saved.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
pub(super) fn export_payload_for_test(
    db: &Database,
    expected_epoch: &str,
) -> Result<(String, String), String> {
    let bundle = build(db, expected_epoch)?;
    Ok((bundle.manifest_json, bundle.backup_json))
}

#[cfg(test)]
pub(super) fn restore_payload_for_test(
    db: &Database,
    manifest_json: &str,
    backup_json: &str,
    mode: ImportMode,
    expected_epoch: &str,
) -> Result<ImportResult, String> {
    let (_, data) = files::parse(manifest_json, backup_json)?;
    restore_with(db, || Ok(data), mode, expected_epoch)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_data_build_bundle(
    app: tauri::AppHandle,
    expected_epoch: String,
) -> Result<files::Bundle, String> {
    tokio::task::spawn_blocking(move || {
        let database = app.state::<Database>();
        build(&database, &expected_epoch)
    })
    .await
    .map_err(|_| "本机资料导出任务中断".to_owned())?
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_data_export_to_directory(
    app: tauri::AppHandle,
    directory: String,
    expected_epoch: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let database = app.state::<Database>();
        let bundle = build(&database, &expected_epoch)?;
        files::write_bundle(Path::new(&directory), &bundle)
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|_| "本机资料导出任务中断".to_owned())?
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_data_preview_import_directory(directory: String) -> Result<files::Preview, String> {
    let (manifest, backup) = files::read_directory(Path::new(&directory))?;
    local_data_preview_import_payload(manifest, backup)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_data_preview_import_payload(
    manifest_json: String,
    backup_json: String,
) -> Result<files::Preview, String> {
    files::parse(&manifest_json, &backup_json).map(|(manifest, _)| files::Preview::from(manifest))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_data_import_directory(
    app: tauri::AppHandle,
    state: State<'_, SyncState>,
    directory: String,
    mode: ImportMode,
    expected_epoch: String,
    expected_sha256: String,
) -> Result<ImportResult, String> {
    let (manifest, backup) =
        tokio::task::spawn_blocking(move || files::read_directory(Path::new(&directory)))
            .await
            .map_err(|_| "读取备份目录任务中断".to_owned())??;
    local_data_import_payload(
        app,
        state,
        manifest,
        backup,
        mode,
        expected_epoch,
        expected_sha256,
    )
    .await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_data_import_payload(
    app: tauri::AppHandle,
    state: State<'_, SyncState>,
    manifest_json: String,
    backup_json: String,
    mode: ImportMode,
    expected_epoch: String,
    expected_sha256: String,
) -> Result<ImportResult, String> {
    let prepared = tokio::task::spawn_blocking(move || {
        prepare_import_owned(manifest_json, backup_json, expected_sha256, STAGE_AT)
    })
    .await
    .map_err(|_| "备份校验任务中断".to_owned())??;
    let _gate = state.gate.lock().await;
    let _statistics = state.statistics_gate.lock().await;
    tokio::task::spawn_blocking(move || {
        let database = app.state::<Database>();
        restore_with(&database, || prepared.into_library(), mode, &expected_epoch)
    })
    .await
    .map_err(|_| "本机资料导入任务中断".to_owned())?
}
