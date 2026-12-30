use super::{
    Database, Outcome, SyncState, config_from_connection,
    scheduler::{self, Domain, Hint, Saved},
    statistics, traffic,
};
use crate::infrastructure::diagnostics::{
    Area, Diagnostics, Domain as DiagnosticDomain, Outcome as DiagnosticOutcome, Step, Trace,
};
use rusqlite::OptionalExtension;
use tauri::{AppHandle, State};

pub(super) fn context_key(db: &Database, c: &rusqlite::Connection) -> Result<String, String> {
    let value: Option<String> = c
        .query_row("SELECT json FROM sync_settings WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    let cfg: super::Config =
        serde_json::from_str(&value.ok_or("尚未连接同步服务")?).map_err(|_| "同步设置损坏")?;
    if !super::is_supported_provider(&cfg.provider) {
        return Err("尚未连接同步服务".into());
    }
    super::active(db, &cfg.uid)?;
    scope_key(c, &cfg)
}
pub(super) fn scope_key(c: &rusqlite::Connection, cfg: &super::Config) -> Result<String, String> {
    let target: Option<String> = c
        .query_row(
            "SELECT value FROM sync_info WHERE key='scheduler_binding'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    super::storage::target_key(
        &cfg.provider,
        &cfg.uid,
        &cfg.url,
        target.as_deref().unwrap_or(&cfg.device_id),
    )
}

fn context(db: &Database, state: &SyncState) -> Result<(String, String, String), String> {
    let (scope, session, saved, profile) = db
        .read_with_session(
            |c, session| -> Result<(String, String, Option<String>, String), String> {
                let scope = context_key(db, c)?;
                let saved: Option<String> = c
                    .query_row(
                        "SELECT json FROM sync_scheduler WHERE target=?1",
                        [&scope],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                let profile = crate::interface::media::profile(db);
                Ok((scope, session.to_owned(), saved, profile))
            },
        )
        .map_err(|_| "数据库正忙".to_owned())??;
    let mut runtime = state.scheduler.lock().map_err(|_| "同步调度正忙")?;
    runtime.restore(
        &scope,
        saved
            .and_then(|s| serde_json::from_str::<Saved>(&s).ok())
            .unwrap_or_default(),
        scheduler::now(),
        scheduler::wall(),
    );
    Ok((scope, session, profile))
}

pub async fn run<T>(
    diagnostics: Option<Diagnostics>,
    db: &Database,
    state: &SyncState,
    domain: Domain,
    automatic: bool,
    future: impl std::future::Future<Output = Result<T, String>>,
    inspect: impl FnOnce(&T) -> (bool, bool, bool),
) -> Result<Option<T>, String> {
    // One network exchange per installation; no SQLite/account lock is held during IO.
    let _gate = if automatic {
        let Ok(gate) = state.exchange_gate.try_lock() else {
            return Ok(None);
        };
        gate
    } else {
        state.exchange_gate.lock().await
    };
    let (scope, session, profile) = context(db, state)?;
    let mut trace = Trace::with_journal(diagnostics, profile, Area::Sync);
    trace.event.domain = Some(match domain {
        Domain::Library => DiagnosticDomain::Library,
        Domain::Statistics => DiagnosticDomain::Statistics,
    });
    {
        let mut runtime = state.scheduler.lock().map_err(|_| "同步调度正忙")?;
        if automatic && !runtime.due(domain, scheduler::now()) {
            return Ok(None);
        }
        if !runtime.manual_allowed(scheduler::now()) {
            trace.emit(
                Step::Backoff,
                DiagnosticOutcome::Skipped,
                Some("rate_limited"),
            );
            return Err("同步服务正在限流，请稍后重试".into());
        }
        runtime.start(domain, scheduler::now());
    }
    trace.emit(Step::Exchange, DiagnosticOutcome::Started, None);
    let (result, usage) = traffic::capture(future).await;
    trace.event.bytes = Some(usage.uploaded_bytes.saturating_add(usage.downloaded_bytes));
    trace.event.http = usage.last_error_status;
    let (changed, conflict, partial_failure) = result
        .as_ref()
        .map(inspect)
        .unwrap_or((false, false, false));
    let failed = result.is_err() || partial_failure;
    // Account/connection replacement invalidates the completion. Never write the new profile.
    let c = db.lock_background().map_err(|_| "数据库正忙")?;
    let same_scope = context_key(db, &c).ok().as_deref() == Some(&scope)
        && crate::infrastructure::database::account_session(&c)
            .ok()
            .as_deref()
            == Some(&session);
    let (status, code) = if !same_scope {
        (DiagnosticOutcome::Cancelled, Some("account_changed"))
    } else if usage.retry_after_ms > 0 {
        (DiagnosticOutcome::Failed, Some("rate_limited"))
    } else if automatic
        && failed
        && usage.last_error_status.is_none()
        && usage.connectivity_failures > 0
        && usage.connectivity_failures == usage.failed_requests
    {
        (DiagnosticOutcome::Skipped, Some("offline_unavailable"))
    } else if failed {
        (
            DiagnosticOutcome::Failed,
            Some(if usage.unauthorized {
                "account"
            } else if partial_failure {
                "partial"
            } else {
                "transfer_failed"
            }),
        )
    } else if conflict {
        (DiagnosticOutcome::Skipped, Some("conflict"))
    } else {
        (DiagnosticOutcome::Succeeded, None)
    };
    trace.emit(Step::Exchange, status, code);
    if same_scope {
        let saved = {
            let mut runtime = state.scheduler.lock().map_err(|_| "同步调度正忙")?;
            if runtime.scope() != scope {
                return result.map(Some);
            }
            runtime.finish(scheduler::FinishRequest {
                domain,
                now: scheduler::now(),
                changed,
                failed,
                blocked: conflict || (failed && usage.unauthorized),
                retry_after_ms: usage.retry_after_ms,
                random: uuid::Uuid::new_v4().as_u128() as u64,
            });
            runtime.save(scheduler::now(), scheduler::wall())
        };
        let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
        traffic::persist(&c, &scope, domain.name(), &usage)?;
        c.execute("INSERT INTO sync_scheduler(target,json) VALUES(?1,?2) ON CONFLICT(target) DO UPDATE SET json=excluded.json",rusqlite::params![scope,serde_json::to_string(&saved).map_err(|e|e.to_string())?]).map_err(|e|e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        drop(c);
        refresh_cached_schedule_after_run(db, state, &session, scheduler::now());
    }
    result.map(Some)
}

#[derive(Default)]
pub(super) struct BackgroundScheduleState {
    initialized: bool,
    session_key: String,
    configured: bool,
    library_enabled: bool,
    statistics_enabled: bool,
    bulk_import: bool,
    next_due_at: Option<u64>,
    last_observed_dirty_version: u64,
    flight_seq: u64,
    active_flight: Option<u64>,
}

impl BackgroundScheduleState {
    pub(super) fn reset(&mut self) {
        self.initialized = false;
        self.session_key.clear();
        self.configured = false;
        self.library_enabled = false;
        self.statistics_enabled = false;
        self.bulk_import = false;
        self.next_due_at = None;
        self.last_observed_dirty_version = 0;
        self.active_flight = None;
    }
}

fn refresh_cached_schedule_after_run(db: &Database, state: &SyncState, session: &str, now: u64) {
    let flags = {
        let Ok(bg) = state.background.lock() else {
            return;
        };
        if !bg.initialized || !bg.configured || bg.session_key != session {
            return;
        }
        (bg.library_enabled, bg.statistics_enabled, bg.bulk_import)
    };
    let next_due_at = {
        let Ok(runtime) = state.scheduler.lock() else {
            return;
        };
        runtime.next_background_due_at(flags.0, flags.1, flags.2, now)
    };
    let dirty_version = db.write_dirty_version();
    if let Ok(mut bg) = state.background.lock()
        && bg.initialized
        && bg.configured
        && bg.session_key == session
    {
        bg.next_due_at = next_due_at;
        bg.last_observed_dirty_version = dirty_version;
    }
}

struct FlightGuard<'a> {
    state: &'a SyncState,
    flight_id: u64,
}

impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut bg) = self.state.background.lock()
            && bg.active_flight == Some(self.flight_id)
        {
            bg.active_flight = None;
        }
    }
}

#[derive(Default, serde::Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Report {
    library: Option<Outcome>,
    library_error: Option<String>,
    statistics: bool,
    statistics_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_due_ms: Option<u64>,
}

#[derive(serde::Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    domain: String,
    requests: u64,
    uploaded_bytes: u64,
    downloaded_bytes: u64,
    cache_hits: u64,
    failed_requests: u64,
}

/// Rolling 30-day payload estimates, including unsuccessful exchanges.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn sync_diagnostics(database: State<'_, Database>) -> Result<Vec<Diagnostic>, String> {
    database
        .read(|c| {
            let scope = context_key(&database, c)?;
            let mut q = c
                .prepare("SELECT domain,SUM(requests),SUM(uploaded),SUM(downloaded),SUM(cache_hits),SUM(failed) FROM sync_traffic WHERE target=?1 AND day>=date('now','-29 days') GROUP BY domain")
                .map_err(|e| e.to_string())?;
            q.query_map([scope], |r| {
                Ok(Diagnostic {
                    domain: r.get(0)?,
                    requests: r.get(1)?,
                    uploaded_bytes: r.get(2)?,
                    downloaded_bytes: r.get(3)?,
                    cache_hits: r.get(4)?,
                    failed_requests: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
        })
        .map_err(|_| "数据库正忙".to_owned())?
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_background(
    app: AppHandle,
    database: State<'_, Database>,
    state: State<'_, SyncState>,
    hint: Hint,
    bulk_import: Option<bool>,
) -> Result<Report, String> {
    // The WebView bridge schedules this future on a small native stack.
    // Construct the sync job on the async executor when the command is polled.
    let job = Box::pin(background_inner(app, database, state, hint, bulk_import));
    super::v2_net::discovery_round(job).await
}
fn eligible_from_connection(
    database: &Database,
    c: &rusqlite::Connection,
) -> Result<Option<super::Config>, String> {
    let cfg = config_from_connection(c)?.unwrap_or_default();
    if !super::is_supported_provider(&cfg.provider)
        || cfg.uid.is_empty()
        || super::active(database, &cfg.uid).is_err()
    {
        return Ok(None);
    }
    Ok(Some(cfg))
}

#[cfg(test)]
pub(super) fn background_eligible(database: &Database) -> Result<Option<super::Config>, String> {
    database
        .read(|c| eligible_from_connection(database, c))
        .map_err(|_| "数据库正忙".to_owned())?
}

struct ActiveBackgroundRun {
    flight_id: u64,
    session: String,
    cfg: super::Config,
    run_library: bool,
    run_statistics: bool,
    bulk_import: bool,
}

enum BackgroundPlan {
    Done(Report),
    Run(ActiveBackgroundRun),
}

struct LoadedBackgroundContext {
    cfg: super::Config,
    scope: String,
    saved: Option<String>,
}

fn prepare_background_round(
    database: &Database,
    state: &SyncState,
    hint: Hint,
    bulk_import: bool,
    now: u64,
) -> Result<BackgroundPlan, String> {
    let dirty_version = database.write_dirty_version();
    let (flight_id, prev_session, db_mutated) = {
        let mut bg = state.background.lock().map_err(|_| "同步调度正忙")?;
        if bg.active_flight.is_some() {
            let initialized = bg.initialized;
            drop(bg);
            if hint != Hint::Tick
                && initialized
                && let Ok(mut runtime) = state.scheduler.lock()
            {
                runtime.hint(hint, now);
            }
            return Ok(BackgroundPlan::Done(Report {
                next_due_ms: Some(scheduler::SECOND),
                ..Report::default()
            }));
        }
        if hint == Hint::Tick
            && bg.initialized
            && dirty_version == bg.last_observed_dirty_version
            && bg.bulk_import == bulk_import
        {
            if !bg.configured {
                return Ok(BackgroundPlan::Done(Report::default()));
            }
            match bg.next_due_at {
                None => return Ok(BackgroundPlan::Done(Report::default())),
                Some(due_at) if now < due_at => {
                    return Ok(BackgroundPlan::Done(Report {
                        next_due_ms: Some(due_at.saturating_sub(now)),
                        ..Report::default()
                    }));
                }
                Some(_) => {}
            }
        }
        let prev_session = bg.session_key.clone();
        let db_mutated = bg.initialized && dirty_version != bg.last_observed_dirty_version;
        bg.flight_seq = bg.flight_seq.wrapping_add(1);
        let flight_id = bg.flight_seq;
        bg.active_flight = Some(flight_id);
        (flight_id, prev_session, db_mutated)
    };
    let guard = FlightGuard { state, flight_id };

    let loaded = database
        .read_with_session(
            |c, session| -> Result<(String, Option<LoadedBackgroundContext>), String> {
                let Some(cfg) = eligible_from_connection(database, c)? else {
                    return Ok((session.to_owned(), None));
                };
                let scope = scope_key(c, &cfg)?;
                let saved: Option<String> = c
                    .query_row(
                        "SELECT json FROM sync_scheduler WHERE target=?1",
                        [&scope],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                Ok((
                    session.to_owned(),
                    Some(LoadedBackgroundContext { cfg, scope, saved }),
                ))
            },
        )
        .map_err(|_| "数据库正忙".to_owned())??;

    let (session, Some(LoadedBackgroundContext { cfg, scope, saved })) = loaded else {
        let observed = database.write_dirty_version();
        if let Ok(mut bg) = state.background.lock()
            && bg.active_flight == Some(flight_id)
        {
            bg.initialized = true;
            bg.session_key = loaded.0;
            bg.configured = false;
            bg.library_enabled = false;
            bg.statistics_enabled = false;
            bg.bulk_import = false;
            bg.next_due_at = None;
            bg.last_observed_dirty_version = observed;
        }
        drop(guard);
        return Ok(BackgroundPlan::Done(Report::default()));
    };

    let library_enabled = cfg.enabled;
    let statistics_enabled = cfg.enabled || cfg.initialized;
    let (run_library, run_statistics, next_due_at) = {
        let mut runtime = state.scheduler.lock().map_err(|_| "同步调度正忙")?;
        runtime.restore(
            &scope,
            saved
                .and_then(|s| serde_json::from_str::<Saved>(&s).ok())
                .unwrap_or_default(),
            now,
            scheduler::wall(),
        );
        runtime.hint(hint, now);
        if hint == Hint::Tick && db_mutated && prev_session == session && library_enabled {
            runtime.hint(Hint::Data, now);
        }
        let allow_library = library_enabled && runtime.allow_bulk_library(now, bulk_import);
        let run_library = allow_library && runtime.due(Domain::Library, now);
        let run_statistics = statistics_enabled && runtime.due(Domain::Statistics, now);
        let next_due_at =
            runtime.next_background_due_at(library_enabled, statistics_enabled, bulk_import, now);
        (run_library, run_statistics, next_due_at)
    };

    if !run_library && !run_statistics {
        let observed = database.write_dirty_version();
        if let Ok(mut bg) = state.background.lock()
            && bg.active_flight == Some(flight_id)
        {
            bg.initialized = true;
            bg.session_key = session;
            bg.configured = true;
            bg.library_enabled = library_enabled;
            bg.statistics_enabled = statistics_enabled;
            bg.bulk_import = bulk_import;
            bg.next_due_at = next_due_at;
            bg.last_observed_dirty_version = observed;
        }
        drop(guard);
        return Ok(BackgroundPlan::Done(Report {
            next_due_ms: next_due_at.map(|at| at.saturating_sub(now)),
            ..Report::default()
        }));
    }

    // Transfer ownership of `active_flight` to the async runner.
    std::mem::forget(guard);
    Ok(BackgroundPlan::Run(ActiveBackgroundRun {
        flight_id,
        session,
        cfg,
        run_library,
        run_statistics,
        bulk_import,
    }))
}

fn finish_background_round(
    database: &Database,
    state: &SyncState,
    active: ActiveBackgroundRun,
    report: &mut Report,
    now: u64,
) {
    let library_enabled = active.cfg.enabled;
    let statistics_enabled = active.cfg.enabled || active.cfg.initialized;
    let next_due_at = state.scheduler.lock().ok().and_then(|runtime| {
        runtime.next_background_due_at(library_enabled, statistics_enabled, active.bulk_import, now)
    });
    let observed = database.write_dirty_version();
    if let Ok(mut bg) = state.background.lock()
        && bg.active_flight == Some(active.flight_id)
    {
        bg.initialized = true;
        bg.session_key = active.session;
        bg.configured = true;
        bg.library_enabled = library_enabled;
        bg.statistics_enabled = statistics_enabled;
        bg.bulk_import = active.bulk_import;
        bg.next_due_at = next_due_at;
        bg.last_observed_dirty_version = observed;
    }
    report.next_due_ms = next_due_at.map(|at| {
        if at <= now {
            scheduler::SECOND
        } else {
            at.saturating_sub(now)
        }
    });
}

async fn background_inner(
    app: AppHandle,
    database: State<'_, Database>,
    state: State<'_, SyncState>,
    hint: Hint,
    bulk_import: Option<bool>,
) -> Result<Report, String> {
    let plan = prepare_background_round(
        &database,
        &state,
        hint,
        bulk_import.unwrap_or(false),
        scheduler::now(),
    )?;
    let BackgroundPlan::Run(active) = plan else {
        let BackgroundPlan::Done(report) = plan else {
            unreachable!()
        };
        return Ok(report);
    };
    let _guard = FlightGuard {
        state: &state,
        flight_id: active.flight_id,
    };
    let mut report = Report::default();
    if active.run_library {
        match super::sync_now(
            app.clone(),
            database.clone(),
            state.clone(),
            None,
            Some(false),
            Some(true),
        )
        .await
        {
            Ok(outcome) if !outcome.skipped => report.library = Some(outcome),
            Err(e) => report.library_error = Some(e),
            _ => {}
        }
    }
    // Library conflicts and pause never disable independent account statistics.
    if active.run_statistics {
        match statistics::listening_sync(app, database.clone(), state.clone(), Some(true)).await {
            Ok(synced) => report.statistics = synced,
            Err(e) => report.statistics_error = Some(e),
        }
    }
    finish_background_round(&database, &state, active, &mut report, scheduler::now());
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_command_futures_fit_the_mobile_ipc_stack() {
        fn future_size<Args, F>(_: impl FnOnce(Args) -> F) -> usize {
            std::mem::size_of::<F>()
        }

        let sizes = [
            (
                "background",
                future_size(|(app, db, state)| {
                    sync_background(app, db, state, Hint::Foreground, None)
                }),
            ),
            (
                "library",
                future_size(|(app, db, state)| {
                    super::super::sync_now(app, db, state, None, None, None)
                }),
            ),
            (
                "statistics",
                future_size(|(app, db, state)| statistics::listening_sync(app, db, state, None)),
            ),
        ];
        for (command, size) in sizes {
            assert!(
                size <= 4096,
                "{command} sync retains {size} bytes in the IPC future"
            );
        }
    }

    fn fixture() -> (Database, SyncState) {
        let dir = std::env::temp_dir().join(format!("sync-schedule-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("active-profile"), "42").unwrap();
        let c = rusqlite::Connection::open_in_memory().unwrap();
        super::super::storage::init(&c).unwrap();
        let cfg = super::super::Config {
            uid: "42".into(),
            enabled: true,
            initialized: true,
            ..Default::default()
        };
        c.execute(
            "INSERT INTO sync_settings VALUES(1,?1)",
            [serde_json::to_string(&cfg).unwrap()],
        )
        .unwrap();
        (Database::from_connection(c, dir), SyncState::default())
    }
    #[tokio::test]
    async fn conflicts_block_only_library_and_failed_attempts_are_persisted() {
        let (db, state) = fixture();
        let value = run(
            None,
            &db,
            &state,
            Domain::Library,
            true,
            async {
                traffic::bridge_started(100);
                traffic::downloaded(7);
                Ok(true)
            },
            |_| (false, true, false),
        )
        .await
        .unwrap();
        assert_eq!(value, Some(true));
        assert!(
            run(
                None,
                &db,
                &state,
                Domain::Library,
                true,
                async {
                    panic!("blocked library started IO");
                    #[allow(unreachable_code)]
                    Ok(())
                },
                |_| (false, false, false)
            )
            .await
            .unwrap()
            .is_none()
        );
        assert!(
            run(
                None,
                &db,
                &state,
                Domain::Statistics,
                true,
                async { Ok(()) },
                |_| (false, false, false)
            )
            .await
            .unwrap()
            .is_some()
        );
        let c = db.0.lock().unwrap();
        assert_eq!(
            c.query_row("SELECT SUM(uploaded) FROM sync_traffic", [], |r| r
                .get::<_, u64>(0))
                .unwrap(),
            100
        );
        assert_eq!(
            c.query_row("SELECT SUM(downloaded) FROM sync_traffic", [], |r| r
                .get::<_, u64>(0))
                .unwrap(),
            7
        );
        drop(c);
        std::fs::remove_dir_all(db.1).unwrap();
    }
    #[tokio::test]
    async fn offline_background_sync_backs_off_without_a_failed_diagnostic() {
        struct OfflineDns;
        impl reqwest::dns::Resolve for OfflineDns {
            fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
                Box::pin(async {
                    Err(std::io::Error::from(std::io::ErrorKind::NetworkUnreachable).into())
                })
            }
        }

        for (automatic, http_status, expected) in [
            (true, None, DiagnosticOutcome::Skipped),
            (false, None, DiagnosticOutcome::Failed),
            (true, Some(500), DiagnosticOutcome::Failed),
        ] {
            let (db, state) = fixture();
            let diagnostics = Diagnostics::open(db.1.join("diagnostics"));
            let profile = crate::interface::media::profile(&db);
            let result = run::<()>(
                Some(diagnostics.clone()),
                &db,
                &state,
                Domain::Library,
                automatic,
                async {
                    if let Some(status) = http_status {
                        traffic::bridge_started(0);
                        traffic::bridge_finished(Some(status));
                        return Err("server error".into());
                    }
                    let client = reqwest::Client::builder()
                        .no_proxy()
                        .dns_resolver(std::sync::Arc::new(OfflineDns))
                        .build()
                        .unwrap();
                    traffic::send(client.get("http://offline.test"))
                        .await
                        .map(|_| ())
                        .map_err(|error| error.to_string())
                },
                |_| (false, false, false),
            )
            .await;
            assert!(result.is_err());
            let records = diagnostics
                .snapshot_filtered(profile, None, Some(Area::Sync))
                .await
                .unwrap();
            assert_eq!(records.len(), 2);
            assert!(records.iter().any(|record| {
                record.event.outcome == expected
                    && record.event.http == http_status
                    && record.event.code.as_deref()
                        == Some(if expected == DiagnosticOutcome::Skipped {
                            "offline_unavailable"
                        } else {
                            "transfer_failed"
                        })
            }));
            assert!(
                run(
                    None,
                    &db,
                    &SyncState::default(),
                    Domain::Library,
                    true,
                    async {
                        panic!("failed attempt did not persist scheduler backoff");
                        #[allow(unreachable_code)]
                        Ok(())
                    },
                    |_| (false, false, false),
                )
                .await
                .unwrap()
                .is_none()
            );
            diagnostics.flush_on_exit();
            drop(diagnostics);
            std::fs::remove_dir_all(db.1).unwrap();
        }
    }

    #[tokio::test]
    async fn server_limit_survives_restart_and_still_gates_manual_work() {
        let (db, state) = fixture();
        assert!(
            run::<()>(
                None,
                &db,
                &state,
                Domain::Library,
                true,
                async {
                    traffic::bridge_started(100);
                    traffic::bridge_finished(Some(429));
                    Err("limited".into())
                },
                |_| (false, false, false)
            )
            .await
            .is_err()
        );
        let restarted = SyncState::default();
        assert!(
            run(
                None,
                &db,
                &restarted,
                Domain::Statistics,
                true,
                async {
                    panic!("limited account started IO");
                    #[allow(unreachable_code)]
                    Ok(())
                },
                |_| (false, false, false)
            )
            .await
            .unwrap()
            .is_none()
        );
        assert!(
            run(
                None,
                &db,
                &restarted,
                Domain::Statistics,
                false,
                async { Ok(()) },
                |_| (false, false, false)
            )
            .await
            .unwrap_err()
            .contains("限流")
        );
        std::fs::remove_dir_all(db.1).unwrap();
    }
    #[tokio::test]
    async fn completion_for_previous_profile_never_writes_new_profile_metadata() {
        let (db, state) = fixture();
        run(
            None,
            &db,
            &state,
            Domain::Library,
            true,
            async {
                traffic::bridge_started(100);
                let mut cfg = super::super::config(&db)?;
                cfg.uid = "43".into();
                db.0.lock()
                    .unwrap()
                    .execute(
                        "UPDATE sync_settings SET json=?1",
                        [serde_json::to_string(&cfg).unwrap()],
                    )
                    .unwrap();
                std::fs::write(db.1.join("active-profile"), "43").unwrap();
                Ok(())
            },
            |_| (false, false, false),
        )
        .await
        .unwrap();
        let c = db.0.lock().unwrap();
        for table in ["sync_scheduler", "sync_traffic"] {
            assert_eq!(
                c.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r
                    .get::<_, u64>(0))
                    .unwrap(),
                0
            );
        }
        drop(c);
        std::fs::remove_dir_all(db.1).unwrap();
    }
    #[tokio::test]
    async fn first_upgrade_establishing_baseline_target_keeps_its_traffic_and_cadence() {
        let (db, state) = fixture();
        run(
            None,
            &db,
            &state,
            Domain::Library,
            true,
            async {
                traffic::bridge_started(100);
                db.0.lock()
                    .unwrap()
                    .execute(
                        "INSERT INTO sync_info VALUES('active_target','newly-bound-target')",
                        [],
                    )
                    .unwrap();
                Ok(())
            },
            |_| (false, false, false),
        )
        .await
        .unwrap();
        assert!(
            run(
                None,
                &db,
                &state,
                Domain::Library,
                true,
                async {
                    panic!("first sync lost its admission state");
                    #[allow(unreachable_code)]
                    Ok(())
                },
                |_| (false, false, false)
            )
            .await
            .unwrap()
            .is_none()
        );
        assert_eq!(
            db.0.lock()
                .unwrap()
                .query_row("SELECT SUM(uploaded) FROM sync_traffic", [], |r| r
                    .get::<_, u64>(0))
                .unwrap(),
            100
        );
        std::fs::remove_dir_all(db.1).unwrap();
    }

    #[test]
    fn tick_short_circuits_in_memory_without_sqlite_lock_and_wakes_on_dirty_due_or_reset() {
        use std::sync::Arc;
        use std::time::Duration;

        let (db, state) = fixture();
        let db = Arc::new(db);
        let state = Arc::new(state);
        let t0 = 1_000_u64;

        // First configured call detects both domains are due.
        let plan = prepare_background_round(&db, &state, Hint::Configured, false, t0).unwrap();
        let BackgroundPlan::Run(active) = plan else {
            panic!("expected initial configured round to run");
        };
        assert!(active.run_library);
        assert!(active.run_statistics);

        // Simulate both domains succeeding at t0 (`changed: false` -> idle=1 -> 360s library / 900s stats).
        {
            let mut runtime = state.scheduler.lock().unwrap();
            for domain in [Domain::Library, Domain::Statistics] {
                runtime.start(domain, t0);
                runtime.finish(scheduler::FinishRequest {
                    domain,
                    now: t0,
                    changed: false,
                    failed: false,
                    blocked: false,
                    retry_after_ms: 0,
                    random: 0,
                });
            }
        }
        let mut report = Report::default();
        let guard = FlightGuard {
            state: &state,
            flight_id: active.flight_id,
        };
        finish_background_round(&db, &state, active, &mut report, t0);
        drop(guard);
        assert_eq!(report.next_due_ms, Some(360 * scheduler::SECOND));

        // Prove `'tick'` touches NEITHER SQLite NOR disk while not due & dirty_version unchanged:
        // hold the primary writer mutex on this thread (in-memory DB has no separate reader) AND
        // remove `active-profile` from disk!
        let active_profile_path = db.1.join("active-profile");
        let saved_profile = std::fs::read_to_string(&active_profile_path).unwrap();
        std::fs::remove_file(&active_profile_path).unwrap();
        let held_writer = db.0.lock().unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        let db_clone = Arc::clone(&db);
        let state_clone = Arc::clone(&state);
        std::thread::spawn(move || {
            let outcome = prepare_background_round(
                &db_clone,
                &state_clone,
                Hint::Tick,
                false,
                t0 + 5 * scheduler::SECOND,
            );
            let _ = tx.send(outcome);
        });
        let tick_plan = rx
            .recv_timeout(Duration::from_millis(500))
            .expect("in-memory tick must not block on SQLite lock")
            .unwrap();
        let BackgroundPlan::Done(tick_report) = tick_plan else {
            panic!("expected tick before deadline to short-circuit");
        };
        assert_eq!(tick_report.next_due_ms, Some(355 * scheduler::SECOND));

        drop(held_writer);
        std::fs::write(&active_profile_path, &saved_profile).unwrap();

        // Advancing `write_dirty_version()` via a DB write wakes `'tick'` even before 180s.
        db.write_high(|c| {
            c.execute(
                "INSERT INTO sync_info(key,value) VALUES('test_mutation','1')",
                [],
            )
            .unwrap();
        })
        .unwrap();
        // At t0 + 65s (past 60s MIN_GAP, well before 180s), dirty tick arms the 10s dirty deadline.
        let dirty_plan =
            prepare_background_round(&db, &state, Hint::Tick, false, t0 + 65 * scheduler::SECOND)
                .unwrap();
        let BackgroundPlan::Done(dirty_report) = dirty_plan else {
            panic!("expected dirty tick to arm 10s debounce deadline");
        };
        assert_eq!(dirty_report.next_due_ms, Some(10 * scheduler::SECOND));

        // Once the 10s dirty deadline elapses (t0 + 75s), `'tick'` wakes and runs Library!
        let due_plan =
            prepare_background_round(&db, &state, Hint::Tick, false, t0 + 75 * scheduler::SECOND)
                .unwrap();
        let BackgroundPlan::Run(active2) = due_plan else {
            panic!("expected tick at due deadline to run");
        };
        assert!(active2.run_library);
        assert!(!active2.run_statistics);

        // While active2 is in flight, a concurrent tick short-circuits in memory without SQLite!
        let _guard2 = FlightGuard {
            state: &state,
            flight_id: active2.flight_id,
        };
        let held_writer2 = db.0.lock().unwrap();
        let (tx2, rx2) = std::sync::mpsc::channel();
        let db_clone2 = Arc::clone(&db);
        let state_clone2 = Arc::clone(&state);
        std::thread::spawn(move || {
            let outcome = prepare_background_round(
                &db_clone2,
                &state_clone2,
                Hint::Tick,
                false,
                t0 + 76 * scheduler::SECOND,
            );
            let _ = tx2.send(outcome);
        });
        let inflight_plan = rx2
            .recv_timeout(Duration::from_millis(500))
            .expect("in-flight single-flight guard must not block on SQLite lock")
            .unwrap();
        let BackgroundPlan::Done(inflight_report) = inflight_plan else {
            panic!("expected concurrent tick while in flight to short-circuit");
        };
        assert_eq!(inflight_report.next_due_ms, Some(scheduler::SECOND));
        drop(held_writer2);
        drop(_guard2);

        // Resetting caches (account switch / config change) invalidates the cached deadline.
        db.write_high(|c| {
            let disabled = super::super::Config {
                uid: "42".into(),
                enabled: false,
                initialized: false,
                ..Default::default()
            };
            c.execute(
                "UPDATE sync_settings SET json=?1 WHERE id=1",
                [serde_json::to_string(&disabled).unwrap()],
            )
            .unwrap();
        })
        .unwrap();
        state.reset_caches();
        let after_reset =
            prepare_background_round(&db, &state, Hint::Tick, false, t0 + 77 * scheduler::SECOND)
                .unwrap();
        let BackgroundPlan::Done(disabled_report) = after_reset else {
            panic!("expected disabled sync after reset to stay done");
        };
        assert_eq!(disabled_report.next_due_ms, None);

        // Subsequent tick on disabled config also short-circuits in memory with zero SQLite lock.
        let held_writer3 = db.0.lock().unwrap();
        let (tx3, rx3) = std::sync::mpsc::channel();
        let db_clone3 = Arc::clone(&db);
        let state_clone3 = Arc::clone(&state);
        std::thread::spawn(move || {
            let outcome = prepare_background_round(
                &db_clone3,
                &state_clone3,
                Hint::Tick,
                false,
                t0 + 120 * scheduler::SECOND,
            );
            let _ = tx3.send(outcome);
        });
        let idle_plan = rx3
            .recv_timeout(Duration::from_millis(500))
            .expect("disabled tick must not block on SQLite lock")
            .unwrap();
        let BackgroundPlan::Done(idle_report) = idle_plan else {
            panic!("expected disabled tick to short-circuit");
        };
        assert_eq!(idle_report.next_due_ms, None);
        drop(held_writer3);

        let _ = std::fs::remove_dir_all(&db.1);
    }
}
