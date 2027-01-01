#![allow(clippy::collapsible_if)]
// Use the `log` macros: stderr is lost in an installed app.
#![warn(clippy::print_stderr, clippy::print_stdout)]

pub mod commands;
pub mod config_service;
pub mod connection_log;
pub mod crash_log;
pub mod editor_settings;
pub mod error;
pub mod history;
pub mod k8s;
pub mod keyring_service;
pub mod local_edit;
pub mod local_fs;
pub mod logging;
pub mod models;
pub mod network_settings;
pub mod provider;
pub mod redact;
pub mod s3;
pub mod session;
pub mod sftp;
pub mod shared_config;
pub mod terminal;
pub mod timestamp;
pub mod transfer;
pub mod updater;
pub mod walk;
#[cfg(windows)]
pub mod win_acl;

use std::sync::Arc;

use session::SessionManager;
use sftp::host_key::HostKeyPromptManager;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First: a panic during the startup must leave a trace too.
    crash_log::install();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .manage(SessionManager::new())
        .manage(transfer::TransferManager::new())
        .manage(local_edit::LocalEditManager::new())
        .manage(history::HistoryManager::new())
        .manage(Arc::new(HostKeyPromptManager::new()))
        .setup(|_app| {
            logging::init(_app.handle());
            // Sessions do not survive a restart: drop copies left by a crash or forced quit.
            local_edit::purge_root(_app.handle());
            // Actions still running when the previous run stopped never finished.
            if let Err(err) = _app
                .state::<history::HistoryManager>()
                .mark_interrupted(_app.handle())
            {
                log::error!("Cannot update the action history: {err}");
            }

            #[cfg(desktop)]
            _app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            #[cfg(any(target_os = "macos", target_os = "windows"))]
            if let Some(window) = _app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                {
                    use window_vibrancy::{NSVisualEffectMaterial, apply_vibrancy};
                    let _ = apply_vibrancy(&window, NSVisualEffectMaterial::Sidebar, None, None);
                }

                #[cfg(target_os = "windows")]
                {
                    use window_vibrancy::apply_mica;
                    let _ = apply_mica(&window, None);
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::test_sftp_connection,
            commands::connect_sftp,
            commands::test_s3_connection,
            commands::connect_s3,
            commands::test_k8s_connection,
            commands::connect_k8s,
            commands::k8s_open_terminal,
            commands::get_session_info,
            commands::respond_host_key_prompt,
            commands::get_pending_host_key_prompts,
            commands::disconnect,
            commands::storage_list_dir,
            commands::storage_create_dir,
            commands::storage_delete,
            commands::storage_rename,
            commands::storage_create_file,
            commands::storage_copy,
            commands::storage_dir_size,
            commands::storage_presigned_url,
            commands::storage_read_preview,
            commands::storage_upload_file,
            commands::storage_download_file,
            commands::transfer_pause,
            commands::storage_walk,
            commands::storage_ensure_dir,
            commands::local_walk,
            commands::local_is_dir,
            commands::transfer_resume,
            commands::transfer_cancel,
            commands::save_secret,
            commands::has_secret,
            commands::copy_secret,
            commands::delete_secret,
            commands::load_profiles,
            commands::save_profile,
            commands::set_profiles_folder,
            commands::import_profiles,
            commands::read_ssh_config,
            commands::get_shared_sources,
            commands::set_shared_sources,
            commands::reset_profile_override,
            commands::delete_profile,
            commands::local_list_dir,
            commands::local_read_preview,
            commands::local_create_dir,
            commands::local_delete,
            commands::local_rename,
            commands::local_create_file,
            commands::local_copy,
            commands::local_dir_size,
            commands::check_app_update,
            commands::install_app_update,
            commands::network_get_settings,
            commands::network_set_settings,
            commands::editor_get_settings,
            commands::editor_set_settings,
            commands::open_in_external_terminal,
            commands::storage_set_permissions,
            commands::local_set_permissions,
            commands::storage_list_identities,
            commands::local_list_identities,
            commands::local_edit_open,
            commands::local_edit_list,
            commands::local_edit_resolve,
            commands::local_edit_close,
            commands::transfer_discard,
            commands::history_get_settings,
            commands::history_set_settings,
            commands::history_record,
            commands::history_list,
            commands::history_clear,
            commands::open_logs_dir,
            commands::logs_dir_is_private,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                local_edit::purge_root(app);
                app.state::<transfer::TransferManager>()
                    .purge_local_partials_blocking();
            }
        });
}
