pub(crate) mod atomic_file;
pub(crate) mod audio_tags;
pub(crate) mod bmmcp;
pub mod database;
pub mod diagnostics;
pub mod feedback;
pub(crate) mod file_identity;
mod fragmented_mp4;
mod legacy_avc;
pub(crate) mod lyric_sidecar;
pub mod media_proxy;
pub mod migrations;
pub mod music_lexicon;
pub(crate) mod offline_media;
pub(crate) mod offline_subtitles;
pub mod operation_timeline;
pub mod playback_cache;
pub mod plugins;
pub mod providers;
pub mod recommendation_store;
pub mod repositories;
pub mod updates;

pub mod flac_export;

pub mod update_install;

pub mod playback_queue;
pub mod startup_recovery;
pub(crate) mod storage_governance;
