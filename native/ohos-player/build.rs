fn main() {
    tauri_plugin::Builder::new(&["export_local_backup_to_directory", "pick_local_backup_from_directory", "lyrics", "play", "control", "snapshot", "observe", "observe_system_theme", "queue"]).build();
}
