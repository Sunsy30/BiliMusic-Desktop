//! Installer plans are created by trusted release checks, never by frontend URLs.
use super::{
    storage_governance::{cache_directory_exists, cache_file_exists},
    updates::{self, DownloadPackage, UpdateRelease},
};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{Manager, State, ipc::Channel};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;
#[derive(Default)]
pub struct UpdateState(Mutex<Session>);
#[derive(Default)]
struct Session {
    release: Option<UpdateRelease>,
    plan: Option<Plan>,
    bytes: Option<Vec<u8>>,
    path: Option<PathBuf>,
}

impl Session {
    fn clear_prepared(&mut self) {
        self.bytes = None;
        self.path = None;
    }

    fn prune_missing_path(&mut self) {
        let present = self
            .path
            .as_deref()
            .is_some_and(|path| cache_file_exists(path).unwrap_or(false));
        if !present {
            self.path = None;
        }
    }

    fn has_prepared(&mut self) -> bool {
        self.prune_missing_path();
        self.bytes.is_some() || self.path.is_some()
    }
}
// A plan is built once per update check and never stored in collections; the
// updater payload is naturally larger than the Android one, and boxing it would
// only move the allocation.
#[allow(clippy::large_enum_variant)]
enum Plan {
    // Constructed and matched only by the Android installer.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Android(DownloadPackage),
    #[cfg(all(desktop, not(target_env = "ohos")))]
    Desktop(tauri_plugin_updater::Update),
}
#[derive(Clone, serde::Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[cfg_attr(all(test, desktop), serde(rename = "UpdateProgress"))]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    phase: &'static str,
    received: u64,
    total: Option<u64>,
}
impl Progress {
    fn send(channel: &Channel<Self>, phase: &'static str, received: u64, total: Option<u64>) {
        let _ = channel.send(Self {
            phase,
            received,
            total,
        });
    }
}
impl UpdateState {
    pub(crate) async fn clear_cache(&self, cache_dir: &Path) -> Result<(), String> {
        let mut session = self
            .0
            .try_lock()
            .map_err(|_| "正在检查或下载更新，请稍后再清理")?;
        session.prune_missing_path();
        if session.path.is_some() {
            return Err("已下载的安装包正在等待安装，暂时无法清理".into());
        }
        clean_installers(cache_dir, InstallerCleanup::Manual).await
    }

    pub async fn check(&self, app: &tauri::AppHandle) -> Result<UpdateRelease, String> {
        let mut session = self.0.try_lock().map_err(|_| "更新操作正在进行，请稍候")?;
        if session.has_prepared() {
            if let Some(release) = session.release.clone() {
                return Ok(release);
            }
            session.clear_prepared();
        }
        let large = app.config().identifier == "app.bilimusic.large";
        let platform = updates::installed_platform(large);
        let checked = updates::fetch_selection(platform).await;
        #[cfg(all(desktop, not(target_env = "ohos")))]
        if let Some(target) = platform.and_then(updates::desktop_target) {
            use tauri_plugin_updater::UpdaterExt;
            'check: {
                let endpoint = updates::endpoint(platform, "updater");
                let updater = app
                    .updater_builder()
                    .endpoints(vec![endpoint.parse().map_err(|_| "更新地址配置无效")?])
                    .map_err(|e| e.to_string())?
                    .target(target)
                    // Tauri verifies the signature. The per-target build is checked below
                    // after deserialization, where the plugin exposes the original JSON.
                    .version_comparator(|current, remote| {
                        remote.version.cmp_precedence(&current).is_ge()
                    })
                    .timeout(Duration::from_secs(5))
                    .build()
                    .map_err(|e| e.to_string())?;
                if let Ok(Some(mut update)) = updater.check().await {
                    let Some(build) = updates::desktop_build(&update.raw_json, target) else {
                        break 'check;
                    };
                    if !updates::allowed_download(update.download_url.as_str())
                        || update.signature.is_empty()
                        || !updates::compare_release(
                            &update.version,
                            build,
                            &app.package_info().version,
                        )
                        .is_some_and(|order| order.is_gt())
                        || !updates::desktop_matches_catalog(&checked, &update.version, build)
                    {
                        break 'check;
                    }
                    update.timeout = Some(Duration::from_secs(600));
                    let release = UpdateRelease {
                        version: update.version.clone(),
                        build,
                        current_build: updates::current_build(),
                        available: true,
                        installable: true,
                        request_id: Some(uuid::Uuid::new_v4().to_string()),
                        platform: platform.map(str::to_owned),
                        size: update
                            .raw_json
                            .get("platforms")
                            .and_then(|platforms| platforms.get(target))
                            .and_then(|entry| entry.get("size"))
                            .and_then(serde_json::Value::as_u64)
                            .filter(|size| (1..=updates::MAX_PACKAGE_BYTES).contains(size)),
                        update_notes: checked
                            .as_ref()
                            .ok()
                            .map(|(catalog, _)| catalog.update_notes.clone())
                            .unwrap_or_default(),
                    };
                    session.plan = Some(Plan::Desktop(update));
                    session.release = Some(release.clone());
                    return Ok(release);
                }
            }
        }
        #[allow(unused_mut)]
        let (mut release, package) = checked?;
        session.plan = None;
        #[cfg(target_os = "android")]
        if updates::compare_release(&release.version, release.build, &app.package_info().version)
            .is_some_and(|order| order.is_gt())
        {
            if let Some(package) = package {
                release.installable = true;
                release.request_id = Some(uuid::Uuid::new_v4().to_string());
                session.plan = Some(Plan::Android(package));
            }
        }
        #[cfg(not(target_os = "android"))]
        let _ = package;
        session.release = Some(release.clone());
        Ok(release)
    }
}

enum InstallerCleanup {
    Manual,
    BeforeDownload,
}

// Both callers hold the update session. A bad directory must stop a write,
// but failure to prune an old installer must not block a new download.
async fn clean_installers(cache_dir: &Path, mode: InstallerCleanup) -> Result<(), String> {
    let cache_dir = cache_dir.to_owned();
    tokio::task::spawn_blocking(move || -> io::Result<()> {
        let folder = cache_dir.join("updates");
        if !cache_directory_exists(&cache_dir)? || !cache_directory_exists(&folder)? {
            return Ok(());
        }
        let result = remove_stale_installers(&folder);
        if matches!(mode, InstallerCleanup::Manual) {
            result?;
        }
        Ok(())
    })
    .await
    .map_err(|_| "清理更新缓存任务中断")?
    .map_err(|_| "无法清理更新缓存，请稍后重试".to_owned())
}

fn remove_stale_installers(folder: &Path) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".apk")) else {
            continue;
        };
        if let Ok(uuid) = uuid::Uuid::parse_str(id)
            && uuid.get_version_num() == 4
            && uuid.get_variant() == uuid::Variant::RFC4122
            && uuid.to_string() == id
            && cache_file_exists(&entry.path())?
        {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

fn valid_request(session: &Session, id: &str) -> Result<(), String> {
    if session
        .release
        .as_ref()
        .and_then(|r| r.request_id.as_deref())
        != Some(id)
    {
        Err("更新信息已失效，请重新检查更新".into())
    } else {
        Ok(())
    }
}
#[cfg(test)]
pub(super) fn verify_download(data: &[u8], package: &DownloadPackage) -> Result<(), String> {
    let digest = ring::digest::digest(&ring::digest::SHA256, data);
    verify_digest(data.len() as u64, digest, package)
}
fn verify_digest(
    size: u64,
    digest: ring::digest::Digest,
    package: &DownloadPackage,
) -> Result<(), String> {
    let actual = digest
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if size != package.size || !actual.eq_ignore_ascii_case(&package.sha256) {
        return Err("安装包校验失败，请重新下载".into());
    }
    Ok(())
}
async fn verify_file(path: &Path, package: &DownloadPackage) -> Result<(), String> {
    let mut input = tokio::fs::File::open(path)
        .await
        .map_err(|_| "无法打开安装包")?;
    let mut buffer = vec![0; 64 * 1024];
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut size = 0;
    loop {
        let n = input
            .read(&mut buffer)
            .await
            .map_err(|_| "读取安装包失败")?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > package.size {
            return Err("安装包过大".into());
        }
        hash.update(&buffer[..n]);
    }
    verify_digest(size, hash.finish(), package)
}
async fn publish_apk(
    temp: tempfile::TempPath,
    path: &Path,
    package: &DownloadPackage,
) -> Result<(), String> {
    verify_file(&temp, package).await?;
    temp.persist_noclobber(path).map_err(|_| "无法发布安装包")?;
    Ok(())
}
async fn write_apk_chunk(
    file: &mut (impl tokio::io::AsyncWrite + Unpin),
    chunk: &[u8],
) -> Result<(), String> {
    for part in chunk.chunks(64 * 1024) {
        file.write_all(part)
            .await
            .map_err(|_| "安装包写入失败，请检查可用空间")?;
    }
    Ok(())
}

async fn download_apk(
    package: &DownloadPackage,
    on_progress: &Channel<Progress>,
    path: &Path,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|_| "无法初始化下载服务")?;
    let mut last = "安装包下载失败，请检查网络后重试".to_owned();
    for channel in &package.channels {
        let Some(url) = channel
            .url
            .as_deref()
            .filter(|u| updates::allowed_download(u))
        else {
            continue;
        };
        let attempt = async {
            Progress::send(on_progress, "downloading", 0, Some(package.size));
            let mut response = client
                .get(url)
                .send()
                .await
                .map_err(|_| "连接下载源失败")?
                .error_for_status()
                .map_err(|_| "下载源暂不可用")?;
            if response
                .content_length()
                .is_some_and(|size| size != package.size)
            {
                return Err("下载源返回了错误的文件".to_owned());
            }
            let (file, temp) =
                tempfile::NamedTempFile::new_in(path.parent().ok_or("更新目录无效")?)
                    .map_err(|_| "无法创建安装包临时文件")?
                    .into_parts();
            let mut file = tokio::fs::File::from_std(file);
            let mut received = 0u64;
            let mut last_progress = std::time::Instant::now();
            while let Some(chunk) = response.chunk().await.map_err(|_| "安装包下载中断")? {
                if received.saturating_add(chunk.len() as u64) > package.size {
                    return Err("下载文件大小异常".into());
                }
                write_apk_chunk(&mut file, &chunk).await?;
                received += chunk.len() as u64;
                if last_progress.elapsed() >= Duration::from_millis(100) || received == package.size
                {
                    Progress::send(on_progress, "downloading", received, Some(package.size));
                    last_progress = std::time::Instant::now();
                }
            }
            Progress::send(on_progress, "verifying", received, Some(package.size));
            file.sync_all()
                .await
                .map_err(|_| "安装包写入失败，请检查可用空间")?;
            drop(file);
            publish_apk(temp, path, package).await?;
            Ok(())
        }
        .await;
        match attempt {
            Ok(()) => return Ok(()),
            Err(error) => last = error,
        }
    }
    Err(last)
}
async fn prepared_update_ready(session: &mut Session) -> bool {
    if session.bytes.is_some() {
        return true;
    }
    session.prune_missing_path();
    let Some(path) = session.path.clone() else {
        return false;
    };
    let Some(Plan::Android(package)) = session.plan.as_ref() else {
        session.clear_prepared();
        return false;
    };
    if verify_file(&path, package).await.is_ok() {
        return true;
    }
    if cache_file_exists(&path).unwrap_or(false) {
        let _ = tokio::fs::remove_file(&path).await;
    }
    session.clear_prepared();
    false
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
async fn prepare_android_installer_for_install(
    session: &mut Session,
    package: &DownloadPackage,
) -> Result<PathBuf, String> {
    session.prune_missing_path();
    let Some(path) = session.path.clone() else {
        session.clear_prepared();
        return Err("安装包已失效或被清理，请重新下载".into());
    };
    if let Err(error) = verify_file(&path, package).await {
        if cache_file_exists(&path).unwrap_or(false) {
            let _ = tokio::fs::remove_file(&path).await;
        }
        session.clear_prepared();
        return Err(error);
    }
    Ok(path)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn app_download_update(
    app: tauri::AppHandle,
    state: State<'_, UpdateState>,
    request_id: String,
    on_progress: Channel<Progress>,
) -> Result<(), String> {
    #[cfg(all(desktop, feature = "plugin-testbed"))]
    if crate::testbed::is_active() {
        let _ = (&app, &state, &request_id, &on_progress);
        return Err("集成测试配置不提供更新功能".into());
    }
    let mut session = state.0.try_lock().map_err(|_| "更新操作正在进行，请稍候")?;
    valid_request(&session, &request_id)?;
    if prepared_update_ready(&mut session).await {
        Progress::send(&on_progress, "ready", 0, None);
        return Ok(());
    }
    let plan = session.plan.as_ref().ok_or("当前版本需前往官网下载")?;
    match plan {
        Plan::Android(package) => {
            let cache_dir = app
                .path()
                .app_cache_dir()
                .map_err(|_| "无法读取更新缓存目录")?;
            clean_installers(&cache_dir, InstallerCleanup::BeforeDownload).await?;
            let folder = cache_dir.join("updates");
            tokio::fs::create_dir_all(&folder)
                .await
                .map_err(|_| "无法创建更新缓存")?;
            let path = folder.join(format!("{request_id}.apk"));
            download_apk(package, &on_progress, &path).await?;
            // Statistics are best effort and include successful app downloads only.
            let package = package.clone();
            tauri::async_runtime::spawn(record_download(
                package.version,
                package.platform,
                "ota".into(),
            ));
            session.path = Some(path);
        }
        #[cfg(all(desktop, not(target_env = "ohos")))]
        Plan::Desktop(update) => {
            let mut update = update.clone();
            let mut bytes = None;
            let original = update.download_url.to_string();
            let mut urls = vec![original.clone()];
            if let Some(entry) = update.raw_json["platforms"].as_object().and_then(|items| {
                items
                    .values()
                    .find(|item| item["url"].as_str() == Some(original.as_str()))
            }) && let Some(fallbacks) = entry["fallbacks"].as_array()
            {
                for url in fallbacks.iter().take(3).filter_map(|item| item.as_str()) {
                    if updates::allowed_download(url) && url != original {
                        urls.push(url.to_owned());
                    }
                }
            }
            let mut last = String::new();
            for url in &urls {
                update.download_url = url.parse().map_err(|_| "下载地址无效")?;
                let mut received = 0;
                let mut last_progress = std::time::Instant::now();
                Progress::send(&on_progress, "downloading", 0, None);
                match update
                    .download(
                        |chunk, total| {
                            received += chunk as u64;
                            if last_progress.elapsed() >= Duration::from_millis(100)
                                || total == Some(received)
                            {
                                Progress::send(&on_progress, "downloading", received, total);
                                last_progress = std::time::Instant::now();
                            }
                        },
                        || Progress::send(&on_progress, "verifying", 0, None),
                    )
                    .await
                {
                    Ok(data) => {
                        bytes = Some(data);
                        break;
                    }
                    Err(error) => last = error.to_string(),
                }
            }
            session.bytes = Some(bytes.ok_or_else(|| format!("更新下载或签名校验失败：{last}"))?);
            let release = session.release.as_ref().unwrap();
            tauri::async_runtime::spawn(record_download(
                release.version.clone(),
                release.platform.clone().unwrap_or_default(),
                "ota".into(),
            ));
        }
    }
    Progress::send(&on_progress, "ready", 0, None);
    Ok(())
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn app_install_update(
    app: tauri::AppHandle,
    state: State<'_, UpdateState>,
    request_id: String,
) -> Result<String, String> {
    #[cfg(all(desktop, feature = "plugin-testbed"))]
    if crate::testbed::is_active() {
        let _ = (&app, &state, &request_id);
        return Err("集成测试配置不提供更新功能".into());
    }
    let mut session = state.0.try_lock().map_err(|_| "更新操作正在进行，请稍候")?;
    valid_request(&session, &request_id)?;
    let plan = session.plan.as_ref().ok_or("更新信息已失效")?;
    match plan {
        #[cfg(all(desktop, not(target_env = "ohos")))]
        Plan::Desktop(update) => {
            let update = update.clone();
            let Some(bytes) = session.bytes.as_ref() else {
                session.clear_prepared();
                return Err("安装包已失效，请重新下载".into());
            };
            if let Err(error) = update.install(bytes) {
                session.clear_prepared();
                return Err(format!("安装更新失败：{error}"));
            }
            app.restart();
        }
        Plan::Android(package) => {
            let package = package.clone();
            #[cfg(target_os = "android")]
            {
                let path = prepare_android_installer_for_install(&mut session, &package).await?;
                let code = updates::android_version_code(&package.version, package.build);
                let result = tauri_plugin_android_player::install_update(
                    &app,
                    &path,
                    &package.version,
                    code,
                )
                .await;
                if result.is_err() {
                    session.clear_prepared();
                }
                result
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (app, package);
                Err("当前平台不支持 APK 更新".into())
            }
        }
    }
}
async fn record_download(version: String, platform: String, source: String) {
    let Ok(client) = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return;
    };
    let _ = client
        .post("https://bilimusic.cn/api/v1/update-download")
        .json(&serde_json::json!({"version":version,"platform":platform,"source":source}))
        .send()
        .await;
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn clear_cache_preserves_in_use_and_unrelated_installers() {
        let root = tempfile::tempdir().unwrap();
        let updates = root.path().join("updates");
        let state = UpdateState::default();
        state.clear_cache(root.path()).await.unwrap();
        assert!(!updates.exists());
        fs::create_dir(&updates).unwrap();
        let installer = updates.join(format!("{}.apk", uuid::Uuid::new_v4()));
        let unrelated = updates.join("personal.apk");
        let nested = updates.join("nested");
        fs::create_dir(&nested).unwrap();
        let nested = nested.join(format!("{}.apk", uuid::Uuid::new_v4()));
        for path in [&installer, &unrelated, &nested] {
            fs::write(path, "apk").unwrap();
        }
        let mut session = state.0.lock().await;
        assert!(state.clear_cache(root.path()).await.is_err());
        session.path = Some(installer.clone());
        drop(session);
        assert!(state.clear_cache(root.path()).await.is_err());
        assert!(installer.exists());
        state.0.lock().await.path = None;
        state.clear_cache(root.path()).await.unwrap();
        assert!(!installer.exists());
        assert!(unrelated.exists());
        assert!(nested.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn clear_cache_does_not_follow_an_updates_symlink() {
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let installer = other.path().join(format!("{}.apk", uuid::Uuid::new_v4()));
        fs::write(&installer, "private").unwrap();
        std::os::unix::fs::symlink(other.path(), root.path().join("updates")).unwrap();
        assert!(
            UpdateState::default()
                .clear_cache(root.path())
                .await
                .is_err()
        );
        assert!(
            clean_installers(root.path(), InstallerCleanup::BeforeDownload)
                .await
                .is_err()
        );
        fs::remove_file(root.path().join("updates")).unwrap();
        fs::create_dir(root.path().join("updates")).unwrap();
        let link = root
            .path()
            .join("updates")
            .join(installer.file_name().unwrap());
        std::os::unix::fs::symlink(&installer, &link).unwrap();
        assert!(
            UpdateState::default()
                .clear_cache(root.path())
                .await
                .is_err()
        );
        clean_installers(root.path(), InstallerCleanup::BeforeDownload)
            .await
            .unwrap();
        assert!(link.is_symlink());
        assert_eq!(fs::read_to_string(installer).unwrap(), "private");
    }

    #[tokio::test]
    async fn corrupt_or_truncated_apk_never_reaches_installer() {
        let bytes = b"test apk";
        let hash = ring::digest::digest(&ring::digest::SHA256, bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let package = DownloadPackage {
            version: "1.0.0".into(),
            build: 1,
            platform: "android".into(),
            file: "app.apk".into(),
            size: bytes.len() as u64,
            sha256: hash,
            channels: vec![],
        };
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("upgrade.apk");
        let stage = |data: &[u8]| {
            let tmp = tempfile::NamedTempFile::new_in(dir.path())
                .unwrap()
                .into_temp_path();
            fs::write(&tmp, data).unwrap();
            tmp
        };
        // Exhaust a fixed-size writer across the second chunk, never the host volume.
        let mut storage = vec![0; 65537];
        let mut limited = std::io::Cursor::new(storage.as_mut_slice());
        assert!(
            write_apk_chunk(&mut limited, &vec![1; 131072])
                .await
                .unwrap_err()
                .contains("空间")
        );
        assert_eq!(limited.position(), 65537);
        assert!(!target.exists());
        let cancelled = stage(bytes);
        let name = cancelled.to_path_buf();
        drop(publish_apk(cancelled, &target, &package));
        assert!(!name.exists());
        for bad in [b"test".as_slice(), b"test apx", b"test apk!"] {
            assert!(publish_apk(stage(bad), &target, &package).await.is_err());
            assert!(!target.exists());
        }
        publish_apk(stage(bytes), &target, &package).await.unwrap();
        fs::write(&target, b"test apx").unwrap();
        assert!(verify_file(&target, &package).await.is_err());
        assert!(publish_apk(stage(bytes), &target, &package).await.is_err());
        assert_eq!(fs::read(target).unwrap(), b"test apx");
        assert!(verify_download(bytes, &package).is_ok());
        assert!(verify_download(b"test apx", &package).is_err());
        assert!(verify_download(b"test", &package).is_err());
    }
    #[test]
    fn stale_check_cannot_install_another_plan() {
        let session = Session::default();
        assert!(valid_request(&session, "old").is_err());
    }

    fn test_android_package(bytes: &[u8]) -> DownloadPackage {
        let hash = ring::digest::digest(&ring::digest::SHA256, bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        DownloadPackage {
            version: "2.0.0".into(),
            build: 2,
            platform: "android".into(),
            file: "app.apk".into(),
            size: bytes.len() as u64,
            sha256: hash,
            channels: vec![],
        }
    }

    #[tokio::test]
    async fn clear_cache_and_session_unlock_when_cached_installer_is_missing_on_disk() {
        let root = tempfile::tempdir().unwrap();
        let updates = root.path().join("updates");
        fs::create_dir(&updates).unwrap();
        let active = updates.join(format!("{}.apk", uuid::Uuid::new_v4()));
        let stale = updates.join(format!("{}.apk", uuid::Uuid::new_v4()));
        fs::write(&active, b"apk-active").unwrap();
        fs::write(&stale, b"apk-stale").unwrap();

        let state = UpdateState::default();
        state.0.lock().await.path = Some(active.clone());
        assert!(state.clear_cache(root.path()).await.is_err());

        // Simulate OS cache eviction deleting the previously downloaded installer.
        fs::remove_file(&active).unwrap();
        state.clear_cache(root.path()).await.unwrap();
        assert!(state.0.lock().await.path.is_none());
        assert!(!stale.exists());
    }

    #[tokio::test]
    async fn prepared_update_ready_clears_missing_and_corrupt_cached_installers() {
        let bytes = b"valid-apk-payload";
        let package = test_android_package(bytes);
        let dir = tempfile::tempdir().unwrap();
        let apk = dir.path().join("upgrade.apk");
        fs::write(&apk, bytes).unwrap();

        let mut session = Session {
            release: None,
            plan: Some(Plan::Android(package.clone())),
            bytes: None,
            path: Some(apk.clone()),
        };
        assert!(prepared_update_ready(&mut session).await);
        assert!(session.has_prepared());

        // Corrupt the cached installer on disk: readiness must return false and clear session.path.
        fs::write(&apk, b"corrupt-payload!!").unwrap();
        assert!(!prepared_update_ready(&mut session).await);
        assert!(session.path.is_none());
        assert!(!apk.exists());
        assert!(!session.has_prepared());

        // Missing file on disk also clears session.path instead of short-circuiting check/download.
        session.path = Some(dir.path().join("evicted.apk"));
        assert!(!session.has_prepared());
        assert!(session.path.is_none());
    }

    #[tokio::test]
    async fn install_preparation_clears_session_when_apk_is_missing_or_corrupt() {
        let bytes = b"valid-apk-payload";
        let package = test_android_package(bytes);
        let dir = tempfile::tempdir().unwrap();
        let apk = dir.path().join("upgrade.apk");
        fs::write(&apk, bytes).unwrap();

        let mut session = Session {
            release: None,
            plan: Some(Plan::Android(package.clone())),
            bytes: None,
            path: Some(apk.clone()),
        };
        assert_eq!(
            prepare_android_installer_for_install(&mut session, &package)
                .await
                .unwrap(),
            apk
        );

        // Corrupt cached APK -> verification fails AND clears session so user can re-download/re-check.
        fs::write(&apk, b"tampered-payload!").unwrap();
        let err = prepare_android_installer_for_install(&mut session, &package)
            .await
            .unwrap_err();
        assert!(err.contains("校验失败"));
        assert!(session.path.is_none());
        assert!(session.bytes.is_none());
        assert!(!apk.exists());

        // Evicted/missing APK -> fails cleanly and clears session.path.
        session.path = Some(dir.path().join("deleted.apk"));
        let err = prepare_android_installer_for_install(&mut session, &package)
            .await
            .unwrap_err();
        assert!(err.contains("重新下载"));
        assert!(session.path.is_none());
    }
}
