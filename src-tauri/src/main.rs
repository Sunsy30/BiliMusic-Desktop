// Windows release builds are GUI applications; keep the console for development.
#![cfg_attr(
    all(target_os = "windows", not(debug_assertions)),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(desktop)]
    if let Some(code) = bilimusic_lib::plugin_runtime::run_worker_if_requested() {
        std::process::exit(code);
    }
    #[cfg(desktop)]
    if let Some(code) = bilimusic_lib::prepare_testbed_process() {
        std::process::exit(code);
    }
    bilimusic_lib::run();
}
