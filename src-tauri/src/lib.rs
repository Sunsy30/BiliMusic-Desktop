#[cfg(all(feature = "plugin-testbed", not(debug_assertions)))]
compile_error!("the plugin-testbed feature is debug-only and cannot be enabled in release builds");

#[cfg(target_os = "android")]
mod android_playback;
#[cfg(all(test, desktop))]
mod bindings;
#[cfg(desktop)]
mod desktop_media;
#[cfg(bm_output)]
mod desktop_output;
mod domain;
#[cfg(desktop)]
mod floating_lyrics;
mod global_shortcuts;
mod host_capabilities;
mod infrastructure;
mod interface;
#[cfg(target_os = "ios")]
mod ios_playback;
#[cfg(any(all(target_os = "linux", not(target_env = "ohos")), all(test, desktop)))]
mod linux_memory;
#[cfg(desktop)]
mod mini_player;
#[path = "native_playback/mobile_plan.rs"]
pub(crate) mod mobile_plan;
#[cfg(any(target_os = "ios", target_os = "android", target_env = "ohos", test))]
mod native_playback;
#[cfg(target_env = "ohos")]
mod ohos_playback;
pub mod playback_core;
#[cfg(any(
    target_os = "ios",
    bm_output,
    target_os = "android",
    target_env = "ohos",
    test
))]
mod playback_service;
pub mod plugin_runtime;
mod sync;
#[cfg(any(desktop, all(target_os = "android", feature = "plugin-testbed")))]
mod testbed;
#[cfg(target_os = "android")]
mod testbed_android_bridge;
#[cfg(desktop)]
mod tray_player;
mod window_lifecycle;
#[cfg(any(windows, all(desktop, test)))]
mod windows_memory;
#[cfg(target_os = "windows")]
mod windows_taskbar;

use infrastructure::media_proxy::MediaProxy;
use infrastructure::providers::bilibili::BilibiliProvider;
#[cfg(any(not(feature = "external-desktop-plugins"), test))]
use infrastructure::providers::hot_search::HotSearchProvider;
use infrastructure::providers::lrclib::LrclibProvider;
use infrastructure::providers::music_catalog::MusicCatalogProvider;
use infrastructure::repositories::auth::AuthRepository;
use tauri::Manager;

#[cfg(desktop)]
pub fn prepare_testbed_process() -> Option<i32> {
    testbed::run_if_requested()
}

#[cfg(all(desktop, feature = "plugin-testbed", target_os = "windows"))]
static TESTBED_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn testbed_mode() -> bool {
    #[cfg(any(desktop, all(target_os = "android", feature = "plugin-testbed")))]
    {
        testbed::is_active()
    }
    #[cfg(not(any(desktop, all(target_os = "android", feature = "plugin-testbed"))))]
    {
        false
    }
}

fn testbed_minimal() -> bool {
    #[cfg(all(feature = "plugin-testbed", any(desktop, target_os = "android")))]
    {
        testbed::is_minimal()
    }
    #[cfg(not(all(feature = "plugin-testbed", any(desktop, target_os = "android"))))]
    {
        false
    }
}

#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(target_os = "macos")]
        interface::drawing_budget::retry_on_recall(&window);
        #[cfg(target_os = "macos")]
        let _ = window.eval("window.dispatchEvent(new Event('bm-main-recall'))");
        #[cfg(windows)]
        windows_memory::transition(&window, true);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(all(target_os = "android", feature = "plugin-testbed"))]
    if let Some(code) = testbed::prepare_android_launch() {
        testbed::exit_process(code);
    }
    let builder = tauri::Builder::default().on_page_load(|view, payload| {
        if view.label() == "main" {
            interface::drawing_budget::page_event(view, None, payload.event());
        }
    });
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(interface::drawing_budget::terminated);
    #[cfg(bm_output)]
    let builder = desktop_output::install(builder);
    let builder = builder
        .manage(infrastructure::update_install::UpdateState::default())
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("song-recognition")
                .invoke_handler(tauri::generate_handler![
                    interface::song_recognition::recognition_cache_get,
                    interface::song_recognition::recognition_cache_put,
                    interface::song_recognition::recognition_user_artists,
                    interface::song_recognition::recognition_uploader_affinities,
                    interface::song_recognition::music_lexicon_recognize
                ])
                .build(),
        )
        .manage(infrastructure::music_lexicon::MusicLexiconState::default());
    #[cfg(all(desktop, not(target_env = "ohos")))]
    let builder = if testbed_mode() {
        builder
    } else {
        builder.plugin(
            tauri_plugin_updater::Builder::new()
                .pubkey(include_str!("../update-public-key.txt").trim())
                .build(),
        )
    };
    #[cfg(desktop)]
    let builder = if testbed_mode() {
        builder
    } else {
        builder
            .plugin(
                tauri_plugin_window_state::Builder::default()
                    .with_denylist(&[
                        "floating-lyrics",
                        "floating-lyrics-unlock",
                        tray_player::LABEL,
                    ])
                    .with_filter(|label| {
                        !label.starts_with("plugin-page-") && !label.starts_with("plugin-lyrics-")
                    })
                    .with_state_flags(
                        tauri_plugin_window_state::StateFlags::SIZE
                            | tauri_plugin_window_state::StateFlags::POSITION
                            | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                    )
                    .build(),
            )
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
                show_main_window(app);
            }))
    };
    #[cfg(target_os = "android")]
    let builder = {
        #[cfg(feature = "plugin-testbed")]
        let builder = if testbed_minimal() {
            builder
        } else {
            builder.plugin(tauri_plugin_android_player::init())
        };
        #[cfg(not(feature = "plugin-testbed"))]
        let builder = builder.plugin(tauri_plugin_android_player::init());
        builder.plugin(plugin_runtime::init_android_pages())
    };
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_ios_player::init());
    #[cfg(target_env = "ohos")]
    let builder = builder
        .plugin(tauri_plugin_ohos_player::init())
        .plugin(plugin_runtime::init_ohos_pages());
    #[cfg(not(target_env = "ohos"))]
    let builder = if testbed_mode() {
        builder
    } else {
        builder
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_notification::init())
            .plugin(
                tauri_plugin_opener::Builder::new()
                    .open_js_links_on_click(false)
                    .build(),
            )
    };
    let builder = if testbed_minimal() {
        builder
    } else {
        builder.plugin(tauri_plugin_store::Builder::default().build())
    };

    let builder = builder
        .setup(|app| {
            use infrastructure::diagnostics::{Diagnostics, Outcome, Step};
            let app_data = app.path().app_data_dir()?;
            let diagnostics = Diagnostics::open(app_data.join("diagnostics-v1"));
            diagnostics.begin_startup();
            app.manage(diagnostics.clone());
            app.manage(infrastructure::operation_timeline::OperationTimeline::default());
            let opened = infrastructure::startup_recovery::open_database_for_startup(
                app_data.clone(),
                !testbed_minimal(),
            );
            #[cfg(all(
                feature = "plugin-testbed",
                any(target_os = "windows", target_os = "android")
            ))]
            if testbed_minimal() && opened.is_err() {
                // Setup runs on the native event loop. Fail explicitly before
                // Ready instead of relying on a panic unwinding through Win32.
                diagnostics.startup_step(Step::Database, Outcome::Failed);
                eprintln!("BiliMusic testbed: database initialization failed");
                testbed::release_session();
                testbed::exit_process(3);
            }
            let (database, boot_status) = opened?;
            if boot_status.database_ok {
                diagnostics.startup_step(Step::Database, Outcome::Succeeded);
            } else {
                diagnostics.startup_step(Step::Database, Outcome::Failed);
            }
            let recovery_required = boot_status.recovery_required;
            app.manage(infrastructure::startup_recovery::StartupRecoveryState::new(
                app_data.clone(),
                boot_status,
            ));
            app.manage(database);
            // Minimal states shared by both full startup and the recovery entry.
            app.manage(interface::playback::LoudnessSession::default());
            app.manage(interface::downloads::ActiveDownloads::default());
            app.manage(interface::downloads::DownloadQueueState::default());
            app.manage(interface::playlist_import::PlaylistImportJobs::default());
            app.manage(sync::SyncState::default());
            let storage_state = infrastructure::storage_governance::StorageState::default();
            app.manage(storage_state.clone());
            let blobs = std::sync::Arc::new(
                infrastructure::plugins::blob::BlobStorage::at(app_data.join("plugin-blobs"))
                    .with_storage_state(storage_state.clone()),
            );
            storage_state.register_reclaimer(blobs.clone());
            let plugin_identifier = {
                #[cfg(all(target_os = "android", feature = "plugin-testbed"))]
                {
                    if testbed_mode() {
                        testbed::runtime_identifier()
                            .unwrap_or_else(|| app.config().identifier.clone())
                    } else {
                        app.config().identifier.clone()
                    }
                }
                #[cfg(not(all(target_os = "android", feature = "plugin-testbed")))]
                {
                    app.config().identifier.clone()
                }
            };
            let registry = infrastructure::plugins::PluginRegistry::new(
                app_data.join("plugins-v1"),
                app.package_info().version.clone(),
                &plugin_identifier,
            )
            .with_private_blobs((*blobs).clone());
            #[cfg(all(
                feature = "plugin-testbed",
                any(target_os = "windows", target_os = "android")
            ))]
            let registry = if testbed_minimal() {
                registry.with_testbed_overlay()
            } else {
                registry
            };
            app.manage(registry);
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::plugin_device::Device::default());
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::plugin_platform::PluginHost::default());
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::mcp_host::McpHost::new(app.handle())?);
            app.manage(interface::queue_resolution::Tasks::default());
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::plugin_blob::Blobs::new(
                blobs,
                app.handle().clone(),
            ));
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::plugin_service::PluginServices::default());
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::plugin_io::FileLeases::default());
            #[cfg(desktop)]
            {
                app.manage(mini_player::MiniPlayerState::default());
                if !testbed_minimal()
                    && let Some(main) = app.get_webview_window("main")
                {
                    mini_player::restore_persisted_on_startup(&main);
                }
            }
            #[cfg(desktop)]
            app.manage(floating_lyrics::FloatingLyrics::default());
            #[cfg(desktop)]
            app.manage(interface::plugin_window::PluginWindows::default());

            if recovery_required || testbed_minimal() {
                // Recovery and the hidden testbed minimal shell keep only the controls
                // they need and must not let optional background services start.
                diagnostics.startup_step(Step::MediaProxy, Outcome::Skipped);
                diagnostics.startup_step(Step::NativeReady, Outcome::Skipped);
            } else {
                diagnostics.startup_step(Step::MediaProxy, Outcome::Started);
                let media_proxy =
                    tauri::async_runtime::block_on(MediaProxy::start_cached(app.handle().clone()))
                        .inspect_err(|_| {
                            diagnostics.startup_step(Step::MediaProxy, Outcome::Failed)
                        })?;
                diagnostics.startup_step(Step::MediaProxy, Outcome::Succeeded);
                diagnostics.startup_step(Step::NativeReady, Outcome::Started);
                infrastructure::providers::bilibili::initialize_requests(&app_data);
                let bilibili = BilibiliProvider::new()?;
                let saved_cookie = app
                    .state::<infrastructure::database::Database>()
                    .0
                    .lock()
                    .ok()
                    .and_then(|connection| {
                        AuthRepository::get_cookie(&connection, "bilibili")
                            .ok()
                            .flatten()
                    });
                tauri::async_runtime::block_on(bilibili.set_session_cookie(saved_cookie));
                app.manage(interface::recommendation::RecommendationState::new(
                    app.handle(),
                ));
                app.manage(media_proxy);
                app.manage(bilibili);
                app.manage(LrclibProvider::new()?);
                app.manage(infrastructure::offline_media::OfflineMedia::default());
                infrastructure::offline_subtitles::prune_in_background(app.handle());
                app.manage(MusicCatalogProvider::new()?);
                #[cfg(any(not(feature = "external-desktop-plugins"), test))]
                app.manage(HotSearchProvider::new(
                    app.path()
                        .app_cache_dir()
                        .ok()
                        .map(|path| path.join("music-hot-search-v1")),
                )?);
                let shortcuts_enabled = {
                    #[cfg(desktop)]
                    {
                        !testbed_mode()
                    }
                    #[cfg(not(desktop))]
                    {
                        true
                    }
                };
                if shortcuts_enabled {
                    global_shortcuts::start(app.handle().clone());
                }
                #[cfg(desktop)]
                if !testbed_mode() {
                    desktop_media::initialize(app.handle());
                }
                #[cfg(target_os = "ios")]
                ios_playback::initialize(app.handle().clone());
                #[cfg(target_os = "android")]
                {
                    interface::media::observe_android_listening(app.handle().clone());
                    android_playback::initialize(app.handle().clone());
                }
                #[cfg(target_env = "ohos")]
                {
                    ohos_playback::initialize(app.handle().clone());
                    interface::media::observe_ohos_listening(app.handle().clone());
                }
                #[cfg(desktop)]
                if !testbed_mode() {
                    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
                    linux_memory::install(app.handle());
                    if let Err(error) = tray_player::initialize(app.handle()) {
                        diagnostics.startup_step(Step::NativeReady, Outcome::Failed);
                        #[cfg(not(target_os = "linux"))]
                        return Err(error.into());
                        #[cfg(target_os = "linux")]
                        eprintln!("Tray unavailable, retaining main window: {error}");
                    }
                }
                diagnostics.startup_step(Step::NativeReady, Outcome::Succeeded);
            }
            if testbed_minimal() {
                diagnostics.startup_step(Step::WebviewReady, Outcome::Skipped);
            } else {
                diagnostics.startup_step(Step::WebviewReady, Outcome::Started);
                #[cfg(target_os = "windows")]
                if let Some(webview) = app.get_webview_window("main") {
                    interface::diagnostics::observe_windows_webview(webview, diagnostics);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            interface::playback_cache::playback_cache_status,
            interface::playback_cache::offline_playable_tracks,
            interface::playback_cache::playback_cache_limit,
            interface::playback_cache::playback_cache_clear,
            interface::storage::storage_overview,
            interface::storage::storage_clear_cache,
            #[cfg(desktop)]
            desktop_media::desktop_media_update,
            #[cfg(desktop)]
            desktop_media::desktop_audio,
            #[cfg(desktop)]
            tray_player::tray_player_snapshot,
            #[cfg(desktop)]
            tray_player::tray_player_action,
            #[cfg(desktop)]
            mini_player::desktop_mini_state,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_snapshot,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_update,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_enable,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_control,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_configure,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_unlock,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_unlock_ready,
            #[cfg(desktop)]
            interface::plugin_window::plugin_window_snapshot,
            #[cfg(desktop)]
            interface::plugin_window::plugin_window_close,
            #[cfg(desktop)]
            interface::plugin_window::plugin_window_host_stage,
            #[cfg(desktop)]
            interface::plugin_window::plugin_window_host_clock,
            #[cfg(desktop)]
            interface::plugin_window::plugin_window_activity,
            #[cfg(desktop)]
            mini_player::desktop_mini_set,
            #[cfg(desktop)]
            mini_player::desktop_mini_panel,
            interface::playlist_import::external_playlist_read,
            #[cfg(all(desktop, not(target_env = "ohos")))]
            interface::local_playlist::local_playlist_pick,
            interface::local_music::local_music_summary,
            interface::local_music::local_music_tracks,
            interface::local_music::local_music_create_playlist,
            interface::local_music::local_music_rename_playlist,
            interface::local_music::local_music_delete_playlist,
            interface::local_music::local_music_add_tracks,
            interface::local_music::local_music_remove_tracks,
            interface::local_music::local_music_import,
            interface::local_music::local_music_cover,
            interface::local_music::local_music_lyrics,
            interface::local_music::local_music_fill_cover,
            interface::playlist_import::playlist_import_scope,
            interface::playlist_import::playlist_import_archive,
            interface::playlist_import::playlist_import_commit,
            interface::playlist_import::jobs::playlist_import_job_status,
            interface::playlist_import::jobs::playlist_import_job_create,
            interface::playlist_import::jobs::playlist_import_job_start,
            interface::playlist_import::jobs::playlist_import_job_retry_playlist,
            interface::playlist_import::jobs::playlist_import_job_pause,
            interface::playlist_import::jobs::playlist_import_job_clear,
            interface::imported_entries::playlist_import_entries,
            interface::imported_entries::playlist_import_contexts,
            interface::imported_entries::playlist_import_seed,
            interface::imported_entries::playlist_import_bind,
            interface::imported_entries::playlist_import_remove_missing,
            interface::batch_matching::batch_match_preflight,
            interface::batch_matching::batch_match_prepare,
            interface::batch_matching::batch_match_snapshot,
            interface::batch_matching::batch_match_commit_v2,
            interface::batch_matching::batch_match_commit,
            interface::batch_matching::lyric_match_version,
            interface::linked_batch_matching::linked_batch_match_job,
            interface::linked_batch_matching::linked_batch_match_start,
            interface::linked_batch_matching::linked_batch_match_update,
            global_shortcuts::global_shortcuts_apply,
            global_shortcuts::global_shortcuts_show,
            interface::media::bili_creator_catalog_v2,
            interface::media::bili_creator_catalog,
            interface::commands::collections_list,
            interface::commands::collection_snapshots,
            interface::commands::collection_snapshot_save,
            interface::commands::collections_change,
            interface::commands::collections_import_seasons,
            sync::sync_status,
            sync::repair::sync_archive_invalid_track_references,
            sync::devices::sync_devices,
            sync::devices::sync_retire_device,
            sync::background::sync_background,
            sync::background::sync_diagnostics,
            sync::sync_connect_v2,
            sync::sync_connect,
            sync::sync_pause,
            sync::sync_disconnect,
            sync::sync_now,
            sync::sync_conflict_options,
            sync::sync_import_guest,
            sync::sync_hydrate_sources,
            interface::visibility::content_visibility,
            interface::visibility::content_visibility_save,
            interface::chapters::get_saved_chapters,
            interface::chapters::get_chapter_songs,
            interface::chapters::save_chapter_songs,
            interface::chapters::save_chapters,
            interface::list_preferences::list_preferences,
            interface::list_preferences::list_preferences_save,
            sync::sync_current_track,
            sync::sync_export,
            sync::local_data::local_data_build_bundle,
            sync::local_data::local_data_export_to_directory,
            sync::local_data::local_data_preview_import_directory,
            sync::local_data::local_data_preview_import_payload,
            sync::local_data::local_data_import_directory,
            sync::local_data::local_data_import_payload,
            sync::sync_delete_cloud,
            interface::commands::app_health,
            interface::diagnostics::diagnostic_environment,
            interface::diagnostics::startup_boot_status,
            interface::diagnostics::startup_retry_database_open,
            interface::diagnostics::diagnostics_record,
            interface::diagnostics::diagnostics_recent,
            interface::diagnostics::diagnostics_clear,
            interface::diagnostics::operation_timeline_set_enabled,
            interface::diagnostics::operation_timeline_record,
            interface::diagnostics::operation_timeline_finish,
            interface::diagnostics::operation_timeline_snapshot,
            interface::diagnostics::operation_timeline_clear,
            interface::diagnostics::diagnostics_ready,
            interface::drawing_budget::drawing_document_closed,
            interface::drawing_budget::drawing_budget_lease,
            #[cfg(desktop)]
            interface::diagnostics::diagnostics_save_report,
            interface::commands::app_check_update,
            interface::commands::music_lexicon_load,
            interface::commands::music_lexicon_check_update,
            infrastructure::update_install::app_download_update,
            infrastructure::update_install::app_install_update,
            interface::commands::app_open_download_page,
            interface::commands::app_open_release_notes,
            interface::commands::bili_open_verification_page,
            interface::commands::feedback_open_link,
            interface::commands::library_summary,
            interface::commands::library_record_play,
            interface::commands::library_save_track,
            interface::playback::track_playback_url,
            interface::playback::playback_route_decision,
            interface::playback::track_playback_plan,
            interface::playback::playback_configure_loudness,
            interface::commands::playlist_rename,
            interface::commands::library_tracks,
            interface::commands::library_recent,
            interface::playback::playback_position,
            interface::playback::playback_checkpoint,
            interface::playback::mobile_playback_plan,
            interface::playback::collection_progress,
            interface::commands::library_toggle_favorite,
            interface::commands::library_update_metadata,
            interface::commands::library_history_presence,
            interface::commands::library_remove_history,
            interface::commands::bili_search,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::commands::bili_personalized_feed,
            interface::commands::bili_search_suggestions,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::hot_search::hot_search_chart,
            interface::plugins::plugin_snapshot,
            interface::plugins::plugin_market_refresh,
            interface::plugins::plugin_market_stats,
            interface::plugins::plugin_market_display,
            interface::plugins::plugin_reset_theme,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_select_icon_theme,
            interface::plugins::plugin_rate,
            interface::plugins::plugin_set_enabled,
            interface::plugins::plugin_uninstall,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_device::plugin_device,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_install,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_install_plan,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_apply_install_plan,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_grant,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_revoke,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_rollback,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_rollback_preview,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_active,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_page_acceleration,
            interface::plugin_platform::extension_safe_mode,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_set_safe_mode,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_runtime_status,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_retry_runtime,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_style_preview,
            interface::plugin_platform::extension_style_preview_theme,
            interface::plugin_platform::extension_theme,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_visual_document,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_icon_theme,
            #[cfg(desktop)]
            interface::plugin_platform::extension_current_icon_theme,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_dispatch,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_cancel,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_task_scope,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_complete,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_focus_main,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_user_wait,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_library::extension_library_commit,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_stop_all,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_standard_view,
            interface::plugin_pages::extension_open_view,
            interface::plugin_pages::extension_artwork,
            interface::plugin_pages::extension_cancel_artwork,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_view_skeleton,
            interface::plugin_pages::extension_layout_view,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_close_view,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_post_view,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_view_appearance,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_http,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_service,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_info,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_list,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_connect,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_disconnect,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_request,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_storage::plugin_storage,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_blob::plugin_blob,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_blob::plugin_blob_quota,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_blob::plugin_blob_grant,
            interface::plugin_blob::plugin_blob_overview,
            interface::plugin_blob::plugin_blob_diagnostics,
            interface::plugin_blob::plugin_blob_location,
            interface::plugin_blob::plugin_blob_pick_target,
            interface::plugin_blob::plugin_blob_migrate,
            interface::plugin_blob::plugin_blob_delete_previous_root,
            interface::plugin_blob::plugin_blob_reset_root,
            interface::plugin_blob::plugin_blob_clear,
            interface::plugin_tools::plugin_tool,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::mcp_host::mcp_status,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::mcp_host::mcp_start,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::mcp_host::mcp_stop,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::mcp_host::mcp_rotate_token,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::mcp_host::mcp_complete,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::mcp_host::mcp_confirm,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_settings::plugin_settings,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_pick_files,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_read_file,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_write_file,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_release_file,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_open_external,
            #[cfg(any(desktop, target_os = "ios"))]
            interface::plugin_io::clipboard::extension_clipboard,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::track_enrichment::extension_enrich_track,
            interface::commands::search_history_list,
            interface::commands::search_history_clear,
            interface::commands::playlists_list,
            interface::commands::playlist_create,
            interface::commands::download_membership,
            interface::commands::download_directory_page,
            interface::commands::playlist_tracks,
            interface::commands::playlist_reorder,
            interface::commands::playlist_replace_video,
            interface::commands::playlist_add_track,
            interface::commands::playlist_add_tracks,
            interface::commands::playlist_remove_track,
            interface::commands::playlist_remove_tracks,
            interface::commands::playlist_delete,
            interface::media::bili_season,
            interface::media::bili_season_cover,
            interface::media::bili_video_chapters,
            interface::media::media_set_subtitle_preference,
            interface::media::bili_subtitles,
            interface::media::bili_subtitle_lines,
            interface::media::bili_media_options,
            interface::media::media_preferences,
            interface::media::media_set_preferences,
            interface::media::listening_scope,
            interface::media::listening_record,
            interface::media::listening_statistics,
            interface::media::listening_hydrate_tags,
            sync::statistics::listening_sync,
            sync::statistics::listening_sync_configure,
            interface::commands::bili_video_parts,
            interface::commands::bili_video_description,
            interface::commands::bili_video_pagelist,
            interface::commands::bili_playback_source,
            interface::commands::bili_video_source_v2,
            interface::commands::bili_video_source,
            interface::commands::bili_cancel_warm_playback,
            interface::commands::bili_warm_playback,
            interface::commands::bili_danmaku,
            interface::account::bili_qr_login_generate,
            interface::account::bili_qr_login_poll,
            interface::account::bili_account_profile,
            interface::feedback::get_feedback_policy,
            interface::feedback::feedback_account,
            interface::feedback::preview_feedback_diagnostic,
            interface::feedback::submit_app_feedback,
            interface::feedback::list_tracked_feedback,
            interface::feedback::get_tracked_feedback_status,
            interface::feedback::sync_feedback_devices,
            interface::feedback::get_tracked_feedback_updates,
            interface::feedback::confirm_tracked_feedback,
            interface::feedback::submit_tracked_feedback_follow_up,
            interface::recommendation::netease_qr_login_generate,
            interface::recommendation::netease_qr_login_poll,
            interface::recommendation::netease_qr_login_cancel,
            interface::recommendation::netease_web_login,
            interface::recommendation::netease_web_login_cancel,
            interface::recommendation::recommendation_sources,
            interface::recommendation::recommendation_daily,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_refresh,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_bind,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_bind_manual,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_prepare_tracks,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_match_fail_v2,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_match_fail,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_match_reset,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_source_rename,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_source_remove,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_clear_all,
            interface::account::bili_favorite_folders,
            interface::account::bili_subscribed_seasons,
            interface::account::bili_favorite_videos,
            interface::linked_folders::bili_linked_folder,
            interface::linked_folders::bili_linked_matched_covers,
            interface::linked_folders::bili_linked_create,
            interface::linked_folders::bili_linked_refresh,
            interface::linked_folders::bili_linked_change,
            interface::linked_folders::bili_linked_remove_selected,
            interface::linked_folders::bili_linked_unlink,
            interface::account::bili_logout,
            interface::commands::bili_comments,
            interface::commands::bili_comment_emotes,
            interface::commands::bili_comment_replies,
            interface::commands::bili_comment_reply_page,
            interface::commands::bili_comment_like,
            interface::commands::bili_comment_reply,
            interface::commands::lyrics_search,
            interface::commands::metadata_catalog_search,
            interface::account::account_session,
            interface::playback_queue::playback_queue_read,
            interface::playback_queue::playback_queue_commit,
            interface::queue_resolution::playback_queue_resolve,
            interface::queue_resolution::playback_queue_cancel,
            interface::commands::lyrics_get,
            interface::commands::lyrics_complete_selected,
            interface::commands::lyrics_restore_selected,
            interface::commands::lyrics_save,
            interface::commands::lyrics_clear,
            interface::commands::lyrics_save_with_metadata,
            interface::commands::lyrics_set_bias,
            interface::downloads::mobile_download_directory,
            #[cfg(target_os = "android")]
            interface::downloads::android_download_destination,
            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
            interface::downloads::mobile_export_download,
            window_lifecycle::window_close_behavior,
            host_capabilities::host_capabilities,
            interface::downloads::downloads_list,
            interface::downloads::download_remove_many,
            interface::downloads::queue::download_batch_enqueue,
            interface::downloads::queue::download_queue_status,
            interface::downloads::queue::download_resume,
            interface::downloads::queue::download_retry,
            interface::downloads::download_track_v2,
            interface::downloads::download_run,
            interface::downloads::download_pause,
            interface::downloads::download_cancel,
            interface::downloads::download_track,
        ])
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if window.label() == "main"
                    && let Some(host) = window.try_state::<interface::mcp_host::McpHost>()
                {
                    host.cancel_prompts();
                }
                // Auxiliary teardown is bound to its native incarnation.
                if window.label() == "main" {
                    interface::drawing_budget::release_window(window.label());
                }
            }
            #[cfg(desktop)]
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::Focused(true))
                && let Some(registry) =
                    window.try_state::<infrastructure::plugins::PluginRegistry>()
            {
                registry.recheck_desktop_authority();
            }
            #[cfg(desktop)]
            if window.label() == "main"
                && let tauri::WindowEvent::CloseRequested { api, .. } = event
            {
                if let Some(host) = window.try_state::<interface::mcp_host::McpHost>() {
                    host.cancel_prompts();
                }
                if testbed_mode() {
                    // Visible testbed prepare has no tray or close prompt. Let
                    // the normal window close complete and keep the profile.
                    return;
                }
                // Keep the main WebView alive when hiding; otherwise exit the
                // whole application, including lyrics and the tray icon.
                api.prevent_close();
                let window = window.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    window_lifecycle::close_main(&window);
                });
            }
            #[cfg(mobile)]
            let _ = (window, event);
        });
    let on_run_event = |app: &tauri::AppHandle, event: tauri::RunEvent| {
        #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
        if matches!(event, tauri::RunEvent::Resumed)
            && let Some(registry) = app.try_state::<infrastructure::plugins::PluginRegistry>()
        {
            registry.recheck_desktop_authority();
        }
        if matches!(event, tauri::RunEvent::Exit) {
            interface::drawing_budget::release_all_windows();
            if let Some(diagnostics) = app.try_state::<infrastructure::diagnostics::Diagnostics>() {
                diagnostics.flush_on_exit();
            }
        }
        // Exit drains in-flight MCP calls and invalidates the token with
        // the sessions (MCP-11).
        #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
        if matches!(event, tauri::RunEvent::Exit)
            && let Some(host) = app.try_state::<interface::mcp_host::McpHost>()
        {
            tauri::async_runtime::block_on(host.shutdown());
        }
        #[cfg(desktop)]
        if let tauri::RunEvent::ExitRequested { code, ref api, .. } = event
            && !testbed_mode()
        {
            floating_lyrics::remember_placement(app);
            if let Some(host) = app.try_state::<interface::plugin_platform::PluginHost>() {
                host.defer_exit(app, code, api);
            }
        }
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::RunEvent::Reopen { .. }) {
            show_main_window(app);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app, event);
    };
    #[cfg(all(desktop, feature = "plugin-testbed", target_os = "windows"))]
    {
        let mut context = tauri::generate_context!();
        testbed::apply_tauri_directories(&mut context);
        let app = match builder.build(context) {
            Ok(app) => app,
            Err(error) => {
                if testbed_mode() {
                    eprintln!("BiliMusic testbed: profile initialization failed");
                    testbed::release_session();
                    std::process::exit(3);
                }
                panic!("failed to build BiliMusic: {error}");
            }
        };
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            app.run_return(move |app, event| {
                if matches!(event, tauri::RunEvent::Ready) {
                    // Tauri runs setup (including the database) inside run_return.
                    if let Err(code) = testbed::start_minimal(app) {
                        testbed::release_session();
                        std::process::exit(code);
                    }
                    TESTBED_READY.store(true, std::sync::atomic::Ordering::Release);
                    if testbed::is_minimal()
                        && let Err(message) = testbed::mark_ready()
                    {
                        eprintln!("BiliMusic testbed: ready record failed: {message}");
                        #[cfg(target_os = "windows")]
                        testbed::request_exit(4);
                        app.exit(4);
                    }
                }
                on_run_event(app, event);
            })
        }));
        testbed::release_session();
        match outcome {
            Ok(exit_code) => std::process::exit(testbed::final_exit_code(exit_code)),
            Err(_) => {
                let ready = TESTBED_READY.load(std::sync::atomic::Ordering::Acquire);
                std::process::exit(testbed::final_exit_code(if ready { 4 } else { 3 }));
            }
        }
    }
    #[cfg(all(target_os = "android", feature = "plugin-testbed"))]
    {
        let mut context = tauri::generate_context!();
        testbed::apply_tauri_directories(&mut context);
        let app = match builder.build(context) {
            Ok(app) => app,
            Err(error) => {
                if testbed_mode() {
                    eprintln!("BiliMusic testbed: profile initialization failed: {error}");
                    testbed::release_session();
                    testbed::exit_process(3);
                }
                panic!("failed to build BiliMusic: {error}");
            }
        };
        app.run(move |app, event| {
            if matches!(event, tauri::RunEvent::Ready) {
                if let Err(code) = testbed::start_minimal(app) {
                    testbed::release_session();
                    testbed::exit_process(code);
                }
                if testbed::is_minimal()
                    && let Err(message) = testbed::mark_ready()
                {
                    eprintln!("BiliMusic testbed: ready record failed: {message}");
                    testbed::request_exit(4);
                    testbed::release_session();
                    testbed::exit_process(4);
                }
            }
            on_run_event(app, event);
        });
        testbed::release_session();
    }
    #[cfg(not(any(
        all(desktop, feature = "plugin-testbed", target_os = "windows"),
        all(target_os = "android", feature = "plugin-testbed")
    )))]
    {
        // Production builds and non-Windows desktop targets keep the original
        // startup chain unchanged.
        builder
            .build(tauri::generate_context!())
            .expect("failed to build BiliMusic")
            .run(on_run_event);
    }
}
