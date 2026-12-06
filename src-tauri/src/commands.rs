use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;
use tauri::ipc::Channel;

use crate::config_service::ConfigService;
use crate::error::AppError;
use crate::keyring_service::KeyringService;
use crate::local_edit::{LocalEditAction, LocalEditInfo, LocalEditManager};
use crate::models::{
    ConnectionProfile, ConnectionTestResult, DirSize, FileEntry, HostKeyDecision, S3ConnectConfig,
    SftpConnectConfig, TransferProgress,
};
use crate::provider::StorageProvider;
use crate::s3::client::S3Provider;
use crate::session::SessionManager;
use crate::sftp::client::SftpProvider;
use crate::sftp::host_key::{HostKeyPromptManager, TauriHostKeyPromptHandler};
use crate::transfer::{TransferHandle, TransferManager};
use crate::walk::{LocalWalkResult, WalkEntry};

#[tauri::command]
pub async fn respond_host_key_prompt(
    request_id: String,
    decision: HostKeyDecision,
    host_key_mgr: State<'_, Arc<HostKeyPromptManager>>,
) -> Result<bool, AppError> {
    Ok(host_key_mgr.resolve_prompt(&request_id, decision).await)
}

#[tauri::command]
pub async fn get_pending_host_key_prompts(
    host_key_mgr: State<'_, Arc<HostKeyPromptManager>>,
) -> Result<Vec<crate::models::HostKeyPromptRequest>, AppError> {
    Ok(host_key_mgr.get_pending_requests().await)
}

fn resolve_secret_source<'a>(override_id: Option<&'a str>, default_id: &'a str) -> Option<&'a str> {
    match override_id {
        Some("") => None,
        Some(id) => Some(id),
        None => Some(default_id),
    }
}

async fn resolve_sftp_credentials(
    app: &tauri::AppHandle,
    config: &mut SftpConnectConfig,
) -> Result<(), AppError> {
    // Orphan shared-profile overrides must not be used to connect.
    ConfigService::ensure_not_orphan(app, &config.profile_id)?;

    // Agent authentication needs no stored secret: skip the keyring lookup entirely.
    let target_uses_agent = config.auth_type.as_deref() == Some("agent");
    if !target_uses_agent && config.password.is_none() && config.passphrase.is_none() {
        if let Some(pid) =
            resolve_secret_source(config.secret_profile_id.as_deref(), &config.profile_id)
        {
            if pid != config.profile_id {
                ConfigService::ensure_not_orphan(app, pid)?;
            }
            let pid = pid.to_string();
            if let Ok(Ok(Some(secret))) =
                tokio::task::spawn_blocking(move || KeyringService::get_secret(&pid)).await
            {
                if config.auth_type.as_deref() == Some("key") || config.key_path.is_some() {
                    config.passphrase = Some(secret);
                } else {
                    config.password = Some(secret);
                }
            }
        }
    }

    if let Some(ref mut bastion) = config.bastion {
        if bastion.enabled {
            if let Some(ref b_pid) = bastion.profile_id {
                let profiles = ConfigService::load_profiles(app)?;
                let b_prof =
                    ConfigService::find_usable_profile(&profiles, b_pid)?.ok_or_else(|| {
                        AppError::Config(format!("Profil de bastion '{b_pid}' introuvable"))
                    })?;

                if bastion.host.is_none() {
                    bastion.host = b_prof.host;
                }
                if bastion.port.is_none() {
                    bastion.port = b_prof.port;
                }
                if bastion.username.is_none() {
                    bastion.username = b_prof.username;
                }
                if bastion.auth_type.is_none() {
                    bastion.auth_type = b_prof.auth_type;
                }
                if bastion.key_path.is_none() {
                    bastion.key_path = b_prof.key_path;
                }
                if bastion.agent_socket.is_none() {
                    bastion.agent_socket = b_prof.agent_socket;
                }

                if bastion.auth_type.as_deref() != Some("agent")
                    && bastion.password.is_none()
                    && bastion.passphrase.is_none()
                {
                    let pid = b_pid.clone();
                    if let Ok(Ok(Some(sec))) =
                        tokio::task::spawn_blocking(move || KeyringService::get_secret(&pid)).await
                    {
                        if bastion.auth_type.as_deref() == Some("password")
                            || (bastion.auth_type.is_none() && bastion.key_path.is_none())
                        {
                            bastion.password = Some(sec);
                        } else {
                            bastion.passphrase = Some(sec);
                        }
                    }
                }
            } else if bastion.auth_type.as_deref() != Some("agent")
                && bastion.password.is_none()
                && bastion.passphrase.is_none()
            {
                if let Some(pid) = resolve_secret_source(
                    config.bastion_secret_profile_id.as_deref(),
                    &config.profile_id,
                ) {
                    if pid != config.profile_id {
                        ConfigService::ensure_not_orphan(app, pid)?;
                    }
                    let key = format!("{pid}:bastion");
                    if let Ok(Ok(Some(sec))) =
                        tokio::task::spawn_blocking(move || KeyringService::get_secret(&key)).await
                    {
                        if bastion.auth_type.as_deref() == Some("password")
                            || (bastion.auth_type.is_none() && bastion.key_path.is_none())
                        {
                            bastion.password = Some(sec);
                        } else {
                            bastion.passphrase = Some(sec);
                        }
                    }
                }
            }
        }
    }

    if let Some(ref mut proxy) = config.proxy {
        if proxy.enabled && proxy.password.is_none() && proxy.username.is_some() {
            if let Some(pid) = resolve_secret_source(
                config.proxy_secret_profile_id.as_deref(),
                &config.profile_id,
            ) {
                if pid != config.profile_id {
                    ConfigService::ensure_not_orphan(app, pid)?;
                }
                let key = format!("{pid}:proxy");
                if let Ok(Ok(Some(sec))) =
                    tokio::task::spawn_blocking(move || KeyringService::get_secret(&key)).await
                {
                    proxy.password = Some(sec);
                }
            }
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn test_sftp_connection(
    app: tauri::AppHandle,
    host_key_mgr: State<'_, Arc<HostKeyPromptManager>>,
    mut config: SftpConnectConfig,
) -> Result<ConnectionTestResult, AppError> {
    let prompt_handler: Arc<dyn crate::sftp::host_key::HostKeyPromptHandler + Send + Sync> =
        Arc::new(TauriHostKeyPromptHandler::new(
            app.clone(),
            Arc::clone(&host_key_mgr),
        ));

    let app_clone = app.clone();
    let test_task = async move {
        if let Err(e) = resolve_sftp_credentials(&app_clone, &mut config).await {
            let err_msg = e.to_string();
            return Err((
                e,
                vec![format!(
                    "[{}] ❌ Erreur de configuration : {err_msg}",
                    chrono::Utc::now().format("%H:%M:%S%.3f")
                )],
            ));
        }
        SftpProvider::connect_with_logs_and_prompt(config, Some(prompt_handler)).await
    };

    match tokio::time::timeout(std::time::Duration::from_secs(90), test_task).await {
        Ok(Ok((_provider, logs))) => Ok(ConnectionTestResult {
            success: true,
            message: "Connexion SFTP établie avec succès ! Authentification et sous-système SFTP validés.".into(),
            logs,
        }),
        Ok(Err((err, logs))) => Ok(ConnectionTestResult {
            success: false,
            message: err.to_string(),
            logs,
        }),
        Err(_) => Ok(ConnectionTestResult {
            success: false,
            message: "Délai d'attente dépassé (90s) : aucune réponse reçue du serveur SSH ou validation annulée.".into(),
            logs: vec![
                format!("[{}] ❌ Timeout : Aucune réponse après 90 secondes.", chrono::Utc::now().format("%H:%M:%S%.3f")),
                "ℹ️ Conseil: Vérifiez l'adresse IP / domaine et le port, ou assurez-vous que le serveur SSH est bien démarré.".into(),
            ],
        }),
    }
}

#[tauri::command]
pub async fn connect_sftp(
    app: tauri::AppHandle,
    host_key_mgr: State<'_, Arc<HostKeyPromptManager>>,
    mut config: SftpConnectConfig,
    state: State<'_, SessionManager>,
) -> Result<crate::models::SftpSessionInfo, AppError> {
    let profile_id = config.profile_id.clone();
    // Démarre le suivi et le canal d'annulation AVANT toute opération (y compris le trousseau)
    let (generation, mut cancel_rx) = state.start_connecting(&profile_id).await;

    let app_clone = app.clone();
    let connect_task = async move {
        let prompt_handler: Arc<dyn crate::sftp::host_key::HostKeyPromptHandler + Send + Sync> =
            Arc::new(TauriHostKeyPromptHandler::new(
                app_clone.clone(),
                Arc::clone(&host_key_mgr),
            ));

        resolve_sftp_credentials(&app_clone, &mut config).await?;
        SftpProvider::connect_with_prompt(config, Some(prompt_handler)).await
    };

    tokio::select! {
        _ = cancel_rx.changed() => {
            Err(AppError::Cancelled(
                "Connexion annulée : le profil a été déconnecté pendant l'établissement.".into(),
            ))
        }
        res = connect_task => {
            let provider = res?;
            let is_elevated = provider.is_elevated();
            let sudo_capability = provider.sudo_capability();
            if !state
                .complete_connecting(&profile_id, generation, Arc::new(provider))
                .await
            {
                return Err(AppError::Cancelled(
                    "Connexion annulée : le profil a été déconnecté pendant l'établissement.".into(),
                ));
            }
            Ok(crate::models::SftpSessionInfo {
                profile_id,
                is_elevated,
                sudo_capability,
            })
        }
    }
}

#[tauri::command]
pub async fn test_s3_connection(
    app: tauri::AppHandle,
    mut config: S3ConnectConfig,
) -> Result<ConnectionTestResult, AppError> {
    ConfigService::ensure_not_orphan(&app, &config.profile_id)?;
    if config.secret_key.is_none() || config.secret_key.as_deref() == Some("") {
        let pid = config.profile_id.clone();
        if let Ok(Ok(Some(secret))) =
            tokio::task::spawn_blocking(move || KeyringService::get_secret(&pid)).await
        {
            config.secret_key = Some(secret);
        }
    }

    match S3Provider::test_connection(config).await {
        Ok((_provider, logs)) => Ok(ConnectionTestResult {
            success: true,
            message: "Connexion S3 établie avec succès !".into(),
            logs,
        }),
        Err((err, logs)) => Ok(ConnectionTestResult {
            success: false,
            message: err.to_string(),
            logs,
        }),
    }
}

#[tauri::command]
pub async fn connect_s3(
    app: tauri::AppHandle,
    mut config: S3ConnectConfig,
    state: State<'_, SessionManager>,
) -> Result<crate::models::SftpSessionInfo, AppError> {
    let profile_id = config.profile_id.clone();
    let (generation, mut cancel_rx) = state.start_connecting(&profile_id).await;

    let connect_task = async move {
        ConfigService::ensure_not_orphan(&app, &config.profile_id)?;
        if config.secret_key.is_none() || config.secret_key.as_deref() == Some("") {
            let pid = config.profile_id.clone();
            if let Ok(Ok(Some(secret))) =
                tokio::task::spawn_blocking(move || KeyringService::get_secret(&pid)).await
            {
                config.secret_key = Some(secret);
            }
        }

        let provider = S3Provider::new(config).await?;
        provider.validate_access().await?;
        Ok::<S3Provider, AppError>(provider)
    };

    tokio::select! {
        _ = cancel_rx.changed() => {
            Err(AppError::Cancelled(
                "Connexion annulée : le profil a été déconnecté pendant l'établissement.".into(),
            ))
        }
        res = connect_task => {
            let provider = res?;
            if !state
                .complete_connecting(&profile_id, generation, Arc::new(provider))
                .await
            {
                return Err(AppError::Cancelled(
                    "Connexion annulée : le profil a été déconnecté pendant l'établissement.".into(),
                ));
            }
            Ok(crate::models::SftpSessionInfo {
                profile_id,
                is_elevated: false,
                sudo_capability: crate::models::SudoCapability::None,
            })
        }
    }
}

#[tauri::command]
pub async fn get_session_info(
    profile_id: Option<String>,
    state: State<'_, SessionManager>,
) -> Result<crate::models::SftpSessionInfo, AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    let active_id = profile_id.unwrap_or_default();
    Ok(crate::models::SftpSessionInfo {
        profile_id: active_id,
        is_elevated: provider.is_elevated(),
        sudo_capability: provider.sudo_capability(),
    })
}

#[tauri::command]
pub async fn disconnect(
    app: tauri::AppHandle,
    profile_id: String,
    state: State<'_, SessionManager>,
    transfers: State<'_, TransferManager>,
    local_edits: State<'_, LocalEditManager>,
) -> Result<(), AppError> {
    local_edits.close_for_profile(&app, &profile_id).await;
    transfers.cancel_for_profile(&profile_id).await;
    state.remove_provider(&profile_id).await;
    Ok(())
}

#[tauri::command]
pub async fn storage_list_dir(
    profile_id: Option<String>,
    path: String,
    state: State<'_, SessionManager>,
) -> Result<Vec<FileEntry>, AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.list_dir(&path).await
}

#[tauri::command]
pub async fn storage_create_dir(
    profile_id: Option<String>,
    path: String,
    state: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.create_dir(&path).await
}

#[tauri::command]
pub async fn storage_delete(
    profile_id: Option<String>,
    path: String,
    is_dir: bool,
    state: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.delete(&path, is_dir).await
}

#[tauri::command]
pub async fn storage_rename(
    profile_id: Option<String>,
    old_path: String,
    new_path: String,
    state: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.rename(&old_path, &new_path).await
}

#[tauri::command]
pub async fn storage_create_file(
    profile_id: Option<String>,
    path: String,
    state: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.create_file(&path).await
}

#[tauri::command]
pub async fn storage_copy(
    profile_id: Option<String>,
    src_path: String,
    dst_path: String,
    is_dir: bool,
    state: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.copy(&src_path, &dst_path, is_dir).await
}

#[tauri::command]
pub async fn storage_dir_size(
    profile_id: Option<String>,
    path: String,
    state: State<'_, SessionManager>,
) -> Result<DirSize, AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.dir_size(&path).await
}

#[tauri::command]
pub async fn storage_presigned_url(
    profile_id: Option<String>,
    path: String,
    expires_in_secs: u64,
    state: State<'_, SessionManager>,
) -> Result<String, AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.presigned_url(&path, expires_in_secs).await
}

#[tauri::command]
pub async fn storage_read_preview(
    profile_id: Option<String>,
    path: String,
    max_bytes: usize,
    state: State<'_, SessionManager>,
) -> Result<Vec<u8>, AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.read_preview(&path, max_bytes).await
}

#[tauri::command]
pub async fn storage_upload_file(
    profile_id: Option<String>,
    transfer_id: String,
    local_path: String,
    remote_path: String,
    progress_tx: Channel<TransferProgress>,
    state: State<'_, SessionManager>,
    transfers: State<'_, TransferManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    let control = transfers.register(&transfer_id, profile_id).await?;
    let mut handle = TransferHandle::new(transfer_id.clone(), control, progress_tx);
    let result = provider
        .upload_file(PathBuf::from(local_path), remote_path, &mut handle)
        .await;
    transfers.unregister(&transfer_id).await;
    result
}

#[tauri::command]
pub async fn storage_download_file(
    profile_id: Option<String>,
    transfer_id: String,
    remote_path: String,
    local_path: String,
    progress_tx: Channel<TransferProgress>,
    state: State<'_, SessionManager>,
    transfers: State<'_, TransferManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    let control = transfers.register(&transfer_id, profile_id).await?;
    let mut handle = TransferHandle::new(transfer_id.clone(), control, progress_tx);
    let result = provider
        .download_file(remote_path, PathBuf::from(local_path), &mut handle)
        .await;
    transfers.unregister(&transfer_id).await;
    result
}

#[tauri::command]
pub async fn storage_walk(
    profile_id: Option<String>,
    path: String,
    state: State<'_, SessionManager>,
) -> Result<Vec<WalkEntry>, AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.walk(&path).await
}

#[tauri::command]
pub async fn storage_ensure_dir(
    profile_id: Option<String>,
    path: String,
    state: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    provider.ensure_dir(&path).await
}

/// True when `path` is a directory (symlinks are followed, like a Finder/Explorer drop).
#[tauri::command]
pub async fn local_is_dir(path: String) -> Result<bool, AppError> {
    Ok(tokio::fs::metadata(&path).await?.is_dir())
}

#[tauri::command]
pub async fn local_walk(path: String) -> Result<LocalWalkResult, AppError> {
    tokio::task::spawn_blocking(move || crate::walk::walk_local(std::path::Path::new(&path)))
        .await
        .map_err(|e| AppError::Io(format!("Local walk task failed: {e}")))?
}

#[tauri::command]
pub async fn transfer_pause(
    transfer_id: String,
    transfers: State<'_, TransferManager>,
) -> Result<(), AppError> {
    transfers.pause(&transfer_id).await
}

#[tauri::command]
pub async fn transfer_resume(
    transfer_id: String,
    transfers: State<'_, TransferManager>,
) -> Result<(), AppError> {
    transfers.resume(&transfer_id).await
}

#[tauri::command]
pub async fn transfer_cancel(
    transfer_id: String,
    transfers: State<'_, TransferManager>,
) -> Result<(), AppError> {
    transfers.cancel(&transfer_id).await
}

#[tauri::command]
pub async fn save_secret(profile_id: String, secret: String) -> Result<(), AppError> {
    KeyringService::save_secret(&profile_id, &secret)
}

/// Tells the UI whether a secret is stored, without ever handing the secret to the webview:
/// connections resolve secrets from the keyring on the Rust side (`resolve_sftp_credentials`).
#[tauri::command]
pub async fn has_secret(profile_id: String) -> Result<bool, AppError> {
    tokio::task::spawn_blocking(move || KeyringService::get_secret(&profile_id))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
        .map(|secret| secret.is_some())
}

#[tauri::command]
pub async fn delete_secret(profile_id: String) -> Result<(), AppError> {
    KeyringService::delete_secret(&profile_id)
}

/// Copies a stored secret from `from_profile_id` to `to_profile_id` inside the OS keyring
/// without exposing the secret value to the webview.
#[tauri::command]
pub async fn copy_secret(from_profile_id: String, to_profile_id: String) -> Result<bool, AppError> {
    tokio::task::spawn_blocking(move || {
        KeyringService::copy_secret(&from_profile_id, &to_profile_id)
    })
    .await
    .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn load_profiles(app: tauri::AppHandle) -> Result<Vec<ConnectionProfile>, AppError> {
    ConfigService::load_profiles(&app)
}

#[tauri::command]
pub async fn save_profile(
    profile: ConnectionProfile,
    app: tauri::AppHandle,
) -> Result<(), AppError> {
    ConfigService::save_profile(&app, profile)
}

#[tauri::command]
pub async fn set_profiles_folder(
    ids: Vec<String>,
    folder: Option<String>,
    app: tauri::AppHandle,
) -> Result<Vec<crate::shared_config::FolderUpdate>, AppError> {
    ConfigService::set_profiles_folder(&app, &ids, folder.as_deref())
}

#[tauri::command]
pub async fn import_profiles(
    profiles: Vec<ConnectionProfile>,
    app: tauri::AppHandle,
) -> Result<usize, AppError> {
    ConfigService::import_profiles(&app, profiles)
}

#[tauri::command]
pub async fn get_shared_sources(
    app: tauri::AppHandle,
) -> Result<crate::shared_config::SharedSourcesStatus, AppError> {
    ConfigService::shared_sources_status(&app)
}

#[tauri::command]
pub async fn set_shared_sources(
    sources: Vec<String>,
    app: tauri::AppHandle,
) -> Result<crate::shared_config::SharedSourcesStatus, AppError> {
    ConfigService::set_shared_sources(&app, sources)?;
    ConfigService::shared_sources_status(&app)
}

#[tauri::command]
pub async fn reset_profile_override(
    profile_id: String,
    app: tauri::AppHandle,
) -> Result<(), AppError> {
    ConfigService::reset_profile_override(&app, &profile_id)
}

#[tauri::command]
pub async fn read_ssh_config(
    path: Option<String>,
    app: tauri::AppHandle,
) -> Result<crate::models::SshConfigImportResult, AppError> {
    let existing_profiles = ConfigService::load_profiles(&app).unwrap_or_default();
    crate::sftp::ssh_config::load_and_parse_ssh_config(path.as_deref(), &existing_profiles)
}

#[tauri::command]
pub async fn delete_profile(profile_id: String, app: tauri::AppHandle) -> Result<(), AppError> {
    ConfigService::delete_profile(&app, &profile_id)?;
    let mut err = None;
    if let Err(e) = KeyringService::delete_secret(&profile_id) {
        err = Some(e);
    }
    if let Err(e) = KeyringService::delete_secret(&format!("{profile_id}:bastion")) {
        if err.is_none() {
            err = Some(e);
        }
    }
    if let Err(e) = KeyringService::delete_secret(&format!("{profile_id}:proxy")) {
        if err.is_none() {
            err = Some(e);
        }
    }
    if let Some(e) = err {
        return Err(e);
    }
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct LocalDirResult {
    pub current_path: String,
    pub entries: Vec<FileEntry>,
}

#[tauri::command]
pub async fn local_list_dir(path: Option<String>) -> Result<LocalDirResult, AppError> {
    tokio::task::spawn_blocking(move || {
        let (current_path, entries) = crate::local_fs::list_local_directory(path.as_deref())?;
        Ok(LocalDirResult {
            current_path,
            entries,
        })
    })
    .await
    .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn local_read_preview(path: String, max_bytes: usize) -> Result<Vec<u8>, AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::read_local_preview(&path, max_bytes))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn local_create_dir(path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::create_local_directory(&path))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn local_delete(path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::delete_local_item(&path))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn local_create_file(path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::create_local_file(&path))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn local_copy(src_path: String, dst_path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::copy_local_item(&src_path, &dst_path))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn local_dir_size(path: String) -> Result<DirSize, AppError> {
    tokio::task::spawn_blocking(move || crate::walk::dir_size_local(std::path::Path::new(&path)))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn local_rename(old_path: String, new_path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::rename_local_item(&old_path, &new_path))
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[tauri::command]
pub async fn check_app_update() -> Result<crate::updater::UpdateCheckResult, AppError> {
    crate::updater::check_for_updates().await
}

#[tauri::command]
pub async fn open_in_external_terminal(
    app: tauri::AppHandle,
    profile_id: String,
    remote_path: Option<String>,
) -> Result<(), AppError> {
    let profiles = ConfigService::load_profiles(&app)?;
    let profile = ConfigService::find_usable_profile(&profiles, &profile_id)?
        .ok_or_else(|| AppError::Config(format!("Profil introuvable: {profile_id}")))?;
    let profile = &profile;
    // The external terminal resolves bastions itself: refuse orphan ones here.
    if let Some(b_pid) = profile
        .bastion
        .as_ref()
        .filter(|b| b.enabled)
        .and_then(|b| b.profile_id.as_deref())
    {
        ConfigService::find_usable_profile(&profiles, b_pid)?;
    }

    if profile.storage_type != "sftp" {
        return Err(AppError::Config(
            "L'ouverture dans un terminal externe n'est disponible que pour les profils SFTP."
                .to_string(),
        ));
    }

    let passphrase_for = |secret_id: &str| {
        KeyringService::get_secret(secret_id)
            .map_err(|e| format!("Impossible de lire la passphrase dans le trousseau : {e}"))
    };
    crate::terminal::launch_terminal(profile, &profiles, remote_path.as_deref(), &passphrase_for)
        .map_err(AppError::Io)
}

#[tauri::command]
pub async fn storage_set_permissions(
    profile_id: Option<String>,
    path: String,
    mode: Option<u32>,
    owner: Option<String>,
    group: Option<String>,
    recursive: bool,
    sessions: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = sessions.get_provider(profile_id.as_deref()).await?;
    provider
        .set_permissions(&path, mode, owner.as_deref(), group.as_deref(), recursive)
        .await
}

#[tauri::command]
pub async fn local_set_permissions(
    path: String,
    mode: Option<u32>,
    owner: Option<String>,
    group: Option<String>,
    recursive: bool,
) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || {
        crate::local_fs::set_local_permissions(
            &path,
            mode,
            owner.as_deref(),
            group.as_deref(),
            recursive,
        )
    })
    .await
    .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?
}

#[derive(serde::Serialize)]
pub struct SystemIdentities {
    pub users: Vec<String>,
    pub groups: Vec<String>,
}

#[tauri::command]
pub async fn storage_list_identities(
    profile_id: Option<String>,
    sessions: State<'_, SessionManager>,
) -> Result<SystemIdentities, AppError> {
    let provider = sessions.get_provider(profile_id.as_deref()).await?;
    let (users, groups) = provider.list_identities().await?;
    Ok(SystemIdentities { users, groups })
}

#[tauri::command]
pub async fn local_list_identities() -> Result<SystemIdentities, AppError> {
    let (users, groups) = tokio::task::spawn_blocking(crate::local_fs::list_local_identities)
        .await
        .map_err(|e| AppError::Io(format!("Task execution failed: {e}")))?;
    Ok(SystemIdentities { users, groups })
}

/// Opens a remote file in a local text editor; every save is uploaded back.
#[tauri::command]
pub async fn local_edit_open(
    app: tauri::AppHandle,
    profile_id: String,
    remote_path: String,
    local_edits: State<'_, LocalEditManager>,
) -> Result<LocalEditInfo, AppError> {
    local_edits.open(&app, &profile_id, &remote_path).await
}

#[tauri::command]
pub async fn local_edit_list(
    local_edits: State<'_, LocalEditManager>,
) -> Result<Vec<LocalEditInfo>, AppError> {
    Ok(local_edits.list().await)
}

#[tauri::command]
pub async fn local_edit_resolve(
    id: String,
    action: LocalEditAction,
    local_edits: State<'_, LocalEditManager>,
) -> Result<(), AppError> {
    local_edits.send(&id, action).await
}

/// Stops syncing a file and deletes its local copy.
#[tauri::command]
pub async fn local_edit_close(
    app: tauri::AppHandle,
    id: String,
    local_edits: State<'_, LocalEditManager>,
) -> Result<(), AppError> {
    local_edits.close(&app, &id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::resolve_secret_source;

    #[test]
    fn resolve_secret_source_handles_default_skip_and_override() {
        assert_eq!(resolve_secret_source(None, "p1"), Some("p1"));
        assert_eq!(resolve_secret_source(Some(""), "p1"), None);
        assert_eq!(resolve_secret_source(Some("src"), "p1"), Some("src"));
    }
}
