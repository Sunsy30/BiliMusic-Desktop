use super::error::CommandError;
use crate::infrastructure::{
    database::Database,
    playback_queue::{self, Commit},
};
use serde_json::Value;
use tauri::{State, WebviewWindow};

fn main_only(window: &WebviewWindow) -> Result<(), CommandError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(CommandError::validation("MAIN_WINDOW_REQUIRED"))
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playback_queue_read(
    window: WebviewWindow,
    database: State<'_, Database>,
    backup: Option<bool>,
) -> Result<Value, CommandError> {
    main_only(&window)?;
    database
        .read_with_session(|c, session| {
            playback_queue::read_with_session(c, session, backup.unwrap_or(false))
        })
        .map_err(CommandError::database)?
        .map_err(CommandError::database)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playback_queue_commit(
    window: WebviewWindow,
    database: State<'_, Database>,
    session: String,
    change: Commit,
) -> Result<String, CommandError> {
    main_only(&window)?;
    database
        .write_high(|c| playback_queue::commit(c, &session, change))
        .map_err(CommandError::database)?
        .map_err(CommandError::database)?
        .ok_or_else(|| CommandError::new("queue_conflict", "账号或队列已更新", false))
}
