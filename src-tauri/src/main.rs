// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "linux")]
    configure_webkitgtk();

    orbit_lib::run()
}

/// WebKitGTK's DMA-BUF renderer shows a blank or white window with the proprietary NVIDIA
/// driver. Disable it there unless the user already chose a value.
#[cfg(target_os = "linux")]
fn configure_webkitgtk() {
    const VAR: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
    if std::env::var_os(VAR).is_none() && std::path::Path::new("/proc/driver/nvidia").exists() {
        // SAFETY: called first thing in `main`, before any other thread is spawned.
        unsafe { std::env::set_var(VAR, "1") };
    }
}
