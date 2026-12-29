use super::{
    database::{Database, account_session},
    media_proxy::MediaProxy,
    playback_cache::PlaybackCache,
    providers::bilibili::{
        BilibiliProvider, RequestPriority, SubtitleChoice, SubtitleLine, valid_bvid,
    },
    repositories::{
        downloads::DownloadRepository,
        offline_subtitle::{OfflineSubtitleRepository, preferred_choice},
    },
};
use crate::interface::error::CommandError;
use rusqlite::Connection;
use std::{future::Future, sync::MutexGuard, sync::atomic::Ordering, time::Duration};
use tauri::{AppHandle, Manager};

const ONLINE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub(crate) struct SubtitleRequest {
    pub bvid: String,
    pub cid: i64,
    pub session: String,
    cache_generation: Option<u64>,
}

impl SubtitleRequest {
    pub fn new(
        database: &Database,
        cache: Option<&PlaybackCache>,
        bvid: String,
        cid: i64,
        expected_session: Option<&str>,
    ) -> Result<Self, CommandError> {
        if !valid_bvid(&bvid) || cid <= 0 {
            return Err(CommandError::validation("视频分 P 标识无效"));
        }
        let c = database.0.lock().map_err(CommandError::database)?;
        let session = account_session(&c).map_err(CommandError::database)?;
        if expected_session.is_some_and(|expected| expected != session) {
            return Err(expired());
        }
        Ok(Self {
            bvid,
            cid,
            session,
            cache_generation: cache
                .filter(|cache| cache.enabled())
                .map(|cache| cache.generation.load(Ordering::Acquire)),
        })
    }

    pub fn connection<'a>(
        &self,
        database: &'a Database,
    ) -> Result<MutexGuard<'a, Connection>, CommandError> {
        let c = database.0.lock().map_err(CommandError::database)?;
        if account_session(&c).map_err(CommandError::database)? != self.session {
            return Err(expired());
        }
        Ok(c)
    }

    fn cache_current(&self, cache: Option<&PlaybackCache>) -> bool {
        cache.is_some_and(|cache| {
            cache.enabled()
                && self.cache_generation == Some(cache.generation.load(Ordering::Acquire))
        })
    }

    pub fn has_audio(&self, c: &Connection, cache: Option<&PlaybackCache>) -> bool {
        (self.cache_current(cache)
            && cache.is_some_and(|cache| cache.has_subtitle_source(&self.bvid, self.cid)))
            || DownloadRepository::has_subtitle_source(c, &self.bvid, self.cid).unwrap_or(false)
    }

    async fn lookup<T>(
        &self,
        database: &Database,
        offline_only: bool,
        local: impl FnOnce(&Connection) -> rusqlite::Result<Vec<T>>,
        online: impl Future<Output = Result<Vec<T>, CommandError>>,
    ) -> Result<Vec<T>, CommandError> {
        drop(self.connection(database)?);
        let result = if offline_only {
            Ok(vec![])
        } else {
            match tokio::time::timeout(ONLINE_TIMEOUT, online).await {
                Ok(result) => result,
                Err(_) => Err(CommandError::new("subtitle_timeout", "字幕加载超时", true)),
            }
        };
        let c = self.connection(database)?;
        if result.as_ref().is_ok_and(|rows| !rows.is_empty()) {
            return result;
        }
        let saved = local(&c).map_err(CommandError::database)?;
        if saved.is_empty() { result } else { Ok(saved) }
    }

    fn persist_for_audio(
        &self,
        database: &Database,
        cache: Option<&PlaybackCache>,
        write: &impl Fn(&Connection, &str, i64),
    ) -> Result<bool, CommandError> {
        let c = self.connection(database)?;
        if !self.has_audio(&c, cache) {
            return Ok(false);
        }
        write(&c, &self.bvid, self.cid);
        Ok(true)
    }

    // An online response may arrive before the first audio block. Give the
    // active generation a short chance to acquire a reference, off the IPC path.
    fn persist(&self, app: &AppHandle, write: impl Fn(&Connection, &str, i64) + Send + 'static) {
        let database = app.state::<Database>();
        let proxy = app.state::<MediaProxy>();
        let cache = proxy.cache().ok().map(|cache| cache.as_ref());
        if !matches!(self.persist_for_audio(&database, cache, &write), Ok(false))
            || !self.cache_current(cache)
        {
            return;
        }
        let request = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            for millis in [250, 750, 2000, 3000] {
                tokio::time::sleep(Duration::from_millis(millis)).await;
                let database = app.state::<Database>();
                let proxy = app.state::<MediaProxy>();
                let cache = proxy.cache().ok().map(|cache| cache.as_ref());
                if !matches!(
                    request.persist_for_audio(&database, cache, &write),
                    Ok(false)
                ) || !request.cache_current(cache)
                {
                    return;
                }
            }
        });
    }

    pub async fn choices(
        &self,
        app: &AppHandle,
        offline_only: bool,
    ) -> Result<Vec<SubtitleChoice>, CommandError> {
        self.lookup(
            &app.state::<Database>(),
            offline_only,
            |c| OfflineSubtitleRepository::choices(c, &self.bvid, self.cid),
            self.online_choices(app, RequestPriority::Foreground),
        )
        .await
    }

    async fn online_choices(
        &self,
        app: &AppHandle,
        priority: RequestPriority,
    ) -> Result<Vec<SubtitleChoice>, CommandError> {
        let choices = app
            .state::<BilibiliProvider>()
            .subtitles(&self.bvid, self.cid, priority)
            .await
            .map_err(CommandError::bilibili)?;
        if !choices.is_empty() {
            let cached = choices.clone();
            self.persist(app, move |c, bvid, cid| {
                let _ = OfflineSubtitleRepository::save_choices(c, bvid, cid, &cached);
            });
        }
        Ok(choices)
    }

    pub async fn lines(
        &self,
        app: &AppHandle,
        language: &str,
        offline_only: bool,
    ) -> Result<Vec<SubtitleLine>, CommandError> {
        self.lookup(
            &app.state::<Database>(),
            offline_only,
            |c| OfflineSubtitleRepository::lines(c, &self.bvid, self.cid, language),
            self.online_lines(app, Selection::Exact(language), RequestPriority::Foreground),
        )
        .await
    }

    #[cfg(any(
        test,
        target_os = "macos",
        target_os = "android",
        target_os = "ios",
        target_env = "ohos"
    ))]
    pub async fn preferred_subtitle_lines(
        &self,
        app: &AppHandle,
        language: Option<&str>,
        offline_only: bool,
    ) -> Result<Vec<SubtitleLine>, CommandError> {
        self.lookup(
            &app.state::<Database>(),
            offline_only,
            |c| OfflineSubtitleRepository::preferred_lines(c, &self.bvid, self.cid, language),
            self.online_lines(
                app,
                Selection::Preferred(language),
                RequestPriority::Foreground,
            ),
        )
        .await
    }

    pub async fn prefetch(&self, app: &AppHandle, language: Option<&str>) {
        let _ = tokio::time::timeout(
            ONLINE_TIMEOUT,
            self.online_lines(
                app,
                Selection::Preferred(language),
                RequestPriority::Background,
            ),
        )
        .await;
    }

    async fn online_lines(
        &self,
        app: &AppHandle,
        selection: Selection<'_>,
        priority: RequestPriority,
    ) -> Result<Vec<SubtitleLine>, CommandError> {
        let choices = self.online_choices(app, priority).await?;
        let choice = match selection {
            Selection::Exact(language) => choices.into_iter().find(|c| c.language == language),
            Selection::Preferred(language) => preferred_choice(&choices, language).cloned(),
        };
        let Some(choice) = choice else {
            return Ok(vec![]);
        };
        let lines = app
            .state::<BilibiliProvider>()
            .subtitle_lines(&self.bvid, self.cid, &choice.language, priority)
            .await
            .map_err(CommandError::bilibili)?;
        if !lines.is_empty() {
            let cached = lines.clone();
            self.persist(app, move |c, bvid, cid| {
                let _ = OfflineSubtitleRepository::save_lines(c, bvid, cid, &choice, &cached);
            });
        }
        Ok(lines)
    }
}

enum Selection<'a> {
    Exact(&'a str),
    Preferred(Option<&'a str>),
}

fn expired() -> CommandError {
    CommandError::validation("ACCOUNT_SESSION_EXPIRED")
}

pub(crate) fn prune(c: &Connection, cache: Option<&PlaybackCache>) -> Result<(), CommandError> {
    if !c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM offline_subtitles)",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(CommandError::database)?
    {
        return Ok(());
    }
    let mut active = DownloadRepository::subtitle_sources(c).map_err(CommandError::database)?;
    let result = if let Some(cache) = cache {
        cache
            .with_subtitle_sources(|cached| {
                active.extend(cached);
                OfflineSubtitleRepository::prune(c, &active)
            })
            .map_err(CommandError::database)?
    } else {
        OfflineSubtitleRepository::prune(c, &active)
    };
    result.map_err(CommandError::database)
}

pub(crate) fn prune_in_background(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let database = app.state::<Database>();
        let proxy = app.state::<MediaProxy>();
        if let Ok(c) = database.0.lock() {
            let _ = prune(&c, proxy.cache().ok().map(|cache| cache.as_ref()));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::{migrations, playback_cache::Variant};
    use std::{path::PathBuf, sync::Mutex};

    const BVID: &str = "BV1test12345";
    const TRACK: &str = "bilibili:BV1test12345:42";

    fn database() -> Database {
        let c = Connection::open_in_memory().unwrap();
        migrations::migrate(&c).unwrap();
        c.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('s','bilibili','BV1test12345',42);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV1test12345:42','s','离线样本');",
        ).unwrap();
        Database(Mutex::new(c), PathBuf::new())
    }

    fn choice(tag: &str) -> SubtitleChoice {
        SubtitleChoice {
            language: tag.into(),
            language_key: super::super::providers::bilibili::subtitle_language_key(tag),
            label: tag.into(),
            ai: tag.starts_with("ai-"),
        }
    }

    fn cue() -> SubtitleLine {
        SubtitleLine {
            time_ms: 1200,
            end_time_ms: 2400,
            text: "离线字幕样本".into(),
        }
    }

    #[tokio::test]
    async fn subtitle_list_and_lines_bypass_network_or_recover_from_empty_and_failure() {
        let db = database();
        let request = SubtitleRequest::new(&db, None, BVID.into(), 42, None).unwrap();
        {
            let c = db.0.lock().unwrap();
            let en = choice("ai-en");
            OfflineSubtitleRepository::save_choices(&c, BVID, 42, &[en, choice("zh-CN")]).unwrap();
            OfflineSubtitleRepository::save_lines(&c, BVID, 42, &choice("zh-CN"), &[cue()])
                .unwrap();
        }
        let local_choices = |c: &Connection| OfflineSubtitleRepository::choices(c, BVID, 42);
        let choices = request
            .lookup(&db, true, local_choices, async {
                panic!("offline list touched network")
            })
            .await
            .unwrap();
        assert_eq!(
            choices,
            vec![choice("zh-CN")],
            "list offers only downloaded tracks"
        );
        let failed = request
            .lookup(&db, false, local_choices, async {
                Err(CommandError::validation("no connection"))
            })
            .await
            .unwrap();
        assert_eq!(failed, choices);
        let local_lines = |c: &Connection| OfflineSubtitleRepository::lines(c, BVID, 42, "zh-CN");
        let lines = request
            .lookup(&db, false, local_lines, async { Ok(vec![]) })
            .await
            .unwrap();
        assert_eq!(lines, vec![cue()]);
        let exact = request
            .lookup(&db, true, local_lines, async {
                panic!("offline cues touched network")
            })
            .await
            .unwrap();
        assert_eq!(exact, lines);
        let newer = SubtitleLine {
            text: "更新的字幕".into(),
            ..cue()
        };
        assert_eq!(
            request
                .lookup(&db, false, local_lines, async { Ok(vec![newer.clone()]) })
                .await
                .unwrap(),
            vec![newer]
        );
    }

    #[tokio::test]
    async fn account_session_is_checked_after_network_success_and_failure() {
        let db = database();
        let request = SubtitleRequest::new(&db, None, BVID.into(), 42, None).unwrap();
        let change_session = || {
            let c = db.0.lock().unwrap();
            c.execute("UPDATE account_session SET token='new-session'", [])
                .unwrap();
        };
        for online in [Ok(vec![cue()]), Err(CommandError::validation("failed"))] {
            db.0.lock()
                .unwrap()
                .execute("UPDATE account_session SET token=?1", [&request.session])
                .unwrap();
            let response: Result<Vec<SubtitleLine>, _> = request
                .lookup(
                    &db,
                    false,
                    |_| panic!("stale response accessed new account"),
                    async {
                        change_session();
                        online
                    },
                )
                .await;
            assert_eq!(response.unwrap_err().message, "ACCOUNT_SESSION_EXPIRED");
        }
    }

    #[test]
    fn download_and_playback_cache_references_control_write_and_prune() {
        let db = database();
        let root = std::env::temp_dir().join(format!("bilimusic-offline-{}", uuid::Uuid::new_v4()));
        let cache = PlaybackCache::open(root.join("cache"), root.join("settings")).unwrap();
        let request = SubtitleRequest::new(&db, Some(&cache), BVID.into(), 42, None).unwrap();
        let write = |c: &Connection, bvid: &str, cid: i64| {
            OfflineSubtitleRepository::save_lines(c, bvid, cid, &choice("ai-zh"), &[cue()])
                .unwrap();
        };
        let variant = Variant {
            key: "a".repeat(32),
            track_id: TRACK.into(),
            bvid: BVID.into(),
            cid: 42,
            quality: 0,
            fingerprint: "aac".into(),
            mime: "audio/mp4".into(),
            total: 8,
        };
        assert!(
            !request
                .persist_for_audio(&db, Some(&cache), &write)
                .unwrap()
        );
        assert!(cache.write(&variant, 8, 0, &[0; 8], 0).unwrap().stored);
        assert!(
            request
                .persist_for_audio(&db, Some(&cache), &write)
                .unwrap()
        );

        let path = root.join("local.m4a");
        std::fs::write(&path, b"fixture").unwrap();
        let c = db.0.lock().unwrap();
        DownloadRepository::create(&c, "audio", TRACK, path.to_str().unwrap()).unwrap();
        DownloadRepository::complete(&c, "audio", 7).unwrap();
        drop(c);
        cache.clear().unwrap();
        let c = db.0.lock().unwrap();
        prune(&c, Some(&cache)).unwrap();
        assert_eq!(
            OfflineSubtitleRepository::lines(&c, BVID, 42, "ai-zh").unwrap(),
            vec![cue()]
        );
        let generation = cache.generation.load(Ordering::Acquire);
        cache.write(&variant, 8, 0, &[0; 8], generation).unwrap();
        DownloadRepository::remove(&c, "audio").unwrap();
        prune(&c, Some(&cache)).unwrap();
        assert_eq!(
            OfflineSubtitleRepository::lines(&c, BVID, 42, "ai-zh").unwrap(),
            vec![cue()]
        );

        // Evicting the last audio variant makes this part an orphan.
        let newer = Variant {
            key: "b".repeat(32),
            cid: 43,
            ..variant
        };
        cache.set_limit(1).unwrap();
        std::thread::sleep(Duration::from_millis(3));
        for index in 0..=4 {
            let saved = cache
                .write(
                    &newer,
                    super::super::playback_cache::CHUNK_SIZE * 5,
                    index,
                    &vec![0; super::super::playback_cache::CHUNK_SIZE as usize],
                    generation,
                )
                .unwrap();
            assert!(saved.stored);
            assert_eq!(saved.evicted, index == 3);
        }
        prune(&c, Some(&cache)).unwrap();
        assert!(
            OfflineSubtitleRepository::choices(&c, BVID, 42)
                .unwrap()
                .is_empty()
        );
        // A new download can independently own the cached subtitle.
        std::fs::write(&path, b"fixture").unwrap();
        DownloadRepository::create(&c, "audio-again", TRACK, path.to_str().unwrap()).unwrap();
        DownloadRepository::complete(&c, "audio-again", 7).unwrap();
        drop(c);
        assert!(
            request
                .persist_for_audio(&db, Some(&cache), &write)
                .unwrap()
        );
        let c = db.0.lock().unwrap();
        DownloadRepository::remove(&c, "audio-again").unwrap();
        prune(&c, Some(&cache)).unwrap();
        assert!(
            OfflineSubtitleRepository::choices(&c, BVID, 42)
                .unwrap()
                .is_empty()
        );
        drop(c);
        assert!(
            !request
                .persist_for_audio(&db, Some(&cache), &write)
                .unwrap()
        );
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
}
