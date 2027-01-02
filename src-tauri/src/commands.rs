use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;
use tauri::ipc::Channel;

use crate::config_service::ConfigService;
use crate::connection_log::LogLine;
use crate::editor_settings::{self, EditorSettingsState};
use crate::error::{AppError, ErrorDetail, coded, internal};
use crate::history::{HistoryEntry, HistoryManager, HistorySettings};
use crate::k8s::kubectl::is_network_failure;
use crate::keyring_service::KeyringService;
use crate::local_edit::{LocalEditAction, LocalEditInfo, LocalEditManager};
use crate::models::{
    ConnectionProfile, ConnectionTestResult, DirSize, FileEntry, HostKeyDecision, K8sConnectConfig,
    S3ConnectConfig, SftpConnectConfig, TransferProgress,
};
use crate::network_settings::{self, NetworkSettings, NetworkSettingsState, ProxyUsage};
use crate::provider::StorageProvider;
use crate::redact;
use crate::s3::crypt_provider;
use crate::session::{Reconnector, SessionManager};
use crate::sftp::client::SftpProvider;
use crate::sftp::host_key::{HostKeyPromptManager, TauriHostKeyPromptHandler};
use crate::transfer::{ResumePoint, TransferHandle, TransferManager};
use crate::walk::{LocalWalkResult, WalkEntry};

fn log_connection_failure(err: &AppError) {
    log::error!("Connection failed: {}", redact::error_text(err));
}

/// The profile was disconnected while its connection was being established.
fn connection_cancelled() -> AppError {
    AppError::Cancelled(coded(
        "connection.cancelled",
        "Connection cancelled: the profile was disconnected while connecting",
    ))
}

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
                        AppError::Config(coded(
                            "config.bastion_profile_not_found",
                            format!("Bastion profile '{b_pid}' not found"),
                        ))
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

    // No proxy of its own: use the global one when the user routes connections through it.
    if !config.proxy.as_ref().is_some_and(|p| p.enabled) {
        let first_hop = config
            .bastion
            .as_ref()
            .filter(|b| b.enabled)
            .and_then(|b| b.host.clone())
            .unwrap_or_else(|| config.host.clone());
        if let Some(proxy) =
            network_settings::proxy_for(app, ProxyUsage::Connection, &first_hop).await
        {
            config.proxy = Some(proxy);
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
    redact::remember_sftp(&config);
    let prompt_handler: Arc<dyn crate::sftp::host_key::HostKeyPromptHandler + Send + Sync> =
        Arc::new(TauriHostKeyPromptHandler::new(
            app.clone(),
            Arc::clone(&host_key_mgr),
        ));

    let app_clone = app.clone();
    let test_task = async move {
        if let Err(e) = resolve_sftp_credentials(&app_clone, &mut config).await {
            let logs = vec![LogLine::error(&e)];
            return Err((e, logs));
        }
        SftpProvider::connect_with_logs_and_prompt(config, Some(prompt_handler)).await
    };

    match tokio::time::timeout(std::time::Duration::from_secs(90), test_task).await {
        Ok(Ok((_provider, logs))) => Ok(ConnectionTestResult {
            success: true,
            message: "SFTP connection established: authentication and SFTP subsystem validated."
                .into(),
            logs,
            error: None,
        }),
        Ok(Err((err, logs))) => Ok(ConnectionTestResult {
            success: false,
            message: err.message().to_string(),
            logs,
            error: Some(err),
        }),
        Err(_) => {
            let err = AppError::Ssh(coded(
                "connection.test_timeout",
                "Timeout (90s): no answer from the SSH server, or validation cancelled.",
            ));
            Ok(ConnectionTestResult {
                success: false,
                message: err.message().to_string(),
                logs: vec![
                    LogLine::error(&err),
                    LogLine::hint("connection.hint_timeout"),
                ],
                error: Some(err),
            })
        }
    }
}

/// Rebuilds an SFTP session with the settings it was first opened with. Credentials are
/// resolved again from the keyring on each attempt; only secrets the user typed without
/// saving them are kept in `config`.
fn sftp_reconnector(
    app: tauri::AppHandle,
    host_key_mgr: Arc<HostKeyPromptManager>,
    config: SftpConnectConfig,
) -> Reconnector {
    Arc::new(move || {
        let app = app.clone();
        let host_key_mgr = Arc::clone(&host_key_mgr);
        let mut config = config.clone();
        Box::pin(async move {
            let prompt_handler: Arc<dyn crate::sftp::host_key::HostKeyPromptHandler + Send + Sync> =
                Arc::new(TauriHostKeyPromptHandler::new(app.clone(), host_key_mgr));
            resolve_sftp_credentials(&app, &mut config).await?;
            let provider = SftpProvider::connect_with_prompt(config, Some(prompt_handler)).await?;
            Ok(Arc::new(provider) as Arc<dyn StorageProvider>)
        })
    })
}

#[tauri::command]
pub async fn connect_sftp(
    app: tauri::AppHandle,
    host_key_mgr: State<'_, Arc<HostKeyPromptManager>>,
    mut config: SftpConnectConfig,
    state: State<'_, SessionManager>,
) -> Result<crate::models::SftpSessionInfo, AppError> {
    redact::remember_sftp(&config);
    let profile_id = config.profile_id.clone();
    // Démarre le suivi et le canal d'annulation AVANT toute opération (y compris le trousseau)
    let (generation, mut cancel_rx) = state.start_connecting(&profile_id).await;
    let reconnector = sftp_reconnector(app.clone(), Arc::clone(&host_key_mgr), config.clone());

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
            Err(connection_cancelled())
        }
        res = connect_task => {
            let provider = res.inspect_err(log_connection_failure)?;
            let is_elevated = provider.is_elevated();
            let sudo_capability = provider.sudo_capability();
            if !state
                .complete_connecting(&profile_id, generation, Arc::new(provider), Some(reconnector))
                .await
            {
                return Err(connection_cancelled());
            }
            Ok(crate::models::SftpSessionInfo {
                profile_id,
                is_elevated,
                sudo_capability,
            })
        }
    }
}

/// Global proxy for an S3 connection, when the user routes connections through it.
async fn s3_proxy(
    app: &tauri::AppHandle,
    config: &S3ConnectConfig,
) -> Option<crate::models::ProxyConfig> {
    let endpoint = crate::s3::client::normalize_endpoint(config.endpoint.as_deref());
    let host = endpoint
        .as_deref()
        .and_then(|e| reqwest::Url::parse(e).ok())
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| "s3.amazonaws.com".to_string());
    network_settings::proxy_for(app, ProxyUsage::Connection, &host).await
}

/// Reads the rclone `crypt` passwords from the keyring when the user did not type them.
/// `password2` belongs to the password it was saved with: a typed password is used alone.
async fn resolve_crypt_secrets(config: &mut S3ConnectConfig) -> Result<(), AppError> {
    let typed = |secret: &Option<String>| secret.as_deref().is_some_and(|s| !s.is_empty());
    if !config.rclone_crypt || typed(&config.crypt_password) {
        return Ok(());
    }
    let pid = config.profile_id.clone();
    let (password, salt) = tokio::task::spawn_blocking(move || {
        Ok::<_, AppError>((
            KeyringService::get_secret(&format!("{pid}:crypt"))?,
            KeyringService::get_secret(&format!("{pid}:crypt-salt"))?,
        ))
    })
    .await
    .map_err(|e| AppError::Keyring(internal(format!("Keyring task failed: {e}"))))??;
    config.crypt_password = password;
    if !typed(&config.crypt_salt) {
        config.crypt_salt = salt;
    }
    Ok(())
}

#[tauri::command]
pub async fn test_s3_connection(
    app: tauri::AppHandle,
    mut config: S3ConnectConfig,
) -> Result<ConnectionTestResult, AppError> {
    redact::remember_s3(&config);
    ConfigService::ensure_not_orphan(&app, &config.profile_id)?;
    if config.secret_key.is_none() || config.secret_key.as_deref() == Some("") {
        let pid = config.profile_id.clone();
        if let Ok(Ok(Some(secret))) =
            tokio::task::spawn_blocking(move || KeyringService::get_secret(&pid)).await
        {
            config.secret_key = Some(secret);
        }
    }

    config.proxy = s3_proxy(&app, &config).await;
    let tested = match resolve_crypt_secrets(&mut config).await {
        Ok(()) => crypt_provider::test_connection(config).await,
        Err(err) => {
            let logs = vec![LogLine::error(&err)];
            Err((err, logs))
        }
    };
    match tested {
        Ok(logs) => Ok(ConnectionTestResult {
            success: true,
            message: "S3 connection established.".into(),
            logs,
            error: None,
        }),
        Err((err, logs)) => Ok(ConnectionTestResult {
            success: false,
            message: err.message().to_string(),
            logs,
            error: Some(err),
        }),
    }
}

#[tauri::command]
pub async fn connect_s3(
    app: tauri::AppHandle,
    mut config: S3ConnectConfig,
    state: State<'_, SessionManager>,
) -> Result<crate::models::SftpSessionInfo, AppError> {
    redact::remember_s3(&config);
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

        config.proxy = s3_proxy(&app, &config).await;
        resolve_crypt_secrets(&mut config).await?;
        crypt_provider::connect(config).await
    };

    tokio::select! {
        _ = cancel_rx.changed() => {
            Err(connection_cancelled())
        }
        res = connect_task => {
            let provider = res.inspect_err(log_connection_failure)?;
            if !state
                .complete_connecting(&profile_id, generation, provider, None)
                .await
            {
                return Err(connection_cancelled());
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
pub async fn test_k8s_connection(
    app: tauri::AppHandle,
    config: K8sConnectConfig,
) -> Result<ConnectionTestResult, AppError> {
    redact::remember_k8s(&config);
    ConfigService::ensure_not_orphan(&app, &config.profile_id)?;
    match crate::k8s::client::K8sProvider::test_connection(&config).await {
        Ok(logs) => Ok(ConnectionTestResult {
            success: true,
            message: "Kubernetes cluster reached.".into(),
            logs,
            error: None,
        }),
        Err((err, logs)) => Ok(ConnectionTestResult {
            success: false,
            message: err.message().to_string(),
            logs,
            error: Some(err),
        }),
    }
}

#[tauri::command]
pub async fn connect_k8s(
    app: tauri::AppHandle,
    config: K8sConnectConfig,
    state: State<'_, SessionManager>,
) -> Result<crate::models::SftpSessionInfo, AppError> {
    redact::remember_k8s(&config);
    let profile_id = config.profile_id.clone();
    let (generation, mut cancel_rx) = state.start_connecting(&profile_id).await;

    let connect_task = async move {
        ConfigService::ensure_not_orphan(&app, &config.profile_id)?;
        let mut provider = crate::k8s::client::K8sProvider::new(&config)?;
        provider.pin_context().await?;
        provider.validate_access().await?;
        Ok::<_, AppError>(provider)
    };

    tokio::select! {
        _ = cancel_rx.changed() => {
            Err(connection_cancelled())
        }
        res = connect_task => {
            let provider = res.inspect_err(log_connection_failure)?;
            // No long-lived session: nothing to rebuild when the network drops.
            if !state
                .complete_connecting(&profile_id, generation, Arc::new(provider), None)
                .await
            {
                return Err(connection_cancelled());
            }
            Ok(crate::models::SftpSessionInfo {
                profile_id,
                is_elevated: false,
                sudo_capability: crate::models::SudoCapability::None,
            })
        }
    }
}

/// Opens a `kubectl` shell, log stream or port forward for the pod or container at
/// `remote_path` in an external terminal. It uses the open session of `profile_id`, so it
/// targets the cluster (kubeconfig, pinned context, namespace) that listed `remote_path`, even
/// if the saved profile changed since.
#[tauri::command]
pub async fn k8s_open_terminal(
    profile_id: String,
    remote_path: String,
    action: crate::k8s::terminal::TerminalAction,
    exit_hint: String,
    state: State<'_, SessionManager>,
) -> Result<(), AppError> {
    let provider = state.get_provider(Some(&profile_id)).await?;
    let k8s = provider.as_kubernetes().ok_or_else(|| {
        AppError::Config(coded(
            "k8s.not_a_k8s_profile",
            "This action is only available for Kubernetes connections.",
        ))
    })?;
    let kubectl = k8s.kubectl();
    let location = k8s.locate(&remote_path)?;
    let mut args = kubectl.global_args().to_vec();
    args.extend(crate::k8s::terminal::action_args(
        &location,
        &remote_path,
        &action,
    )?);
    crate::terminal::launch_command(
        kubectl.program(),
        &args,
        Some(kubectl.path_env()),
        &exit_hint,
    )
    .map_err(AppError::Io)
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

/// Answers with raw bytes: as JSON, an image would be several times larger and slow to parse.
#[tauri::command]
pub async fn storage_read_preview(
    profile_id: Option<String>,
    path: String,
    max_bytes: usize,
    state: State<'_, SessionManager>,
) -> Result<tauri::ipc::Response, AppError> {
    let provider = state.get_provider(profile_id.as_deref()).await?;
    let data = provider.read_preview(&path, max_bytes).await?;
    Ok(tauri::ipc::Response::new(data))
}

/// Consecutive failed attempts (without progress) after which a transfer gives up.
const MAX_AUTO_RETRIES: u32 = 5;

/// Wait before the `attempt`-th automatic retry: 2, 4, 8, 16 then 30 seconds.
fn retry_delay(attempt: u32) -> std::time::Duration {
    std::time::Duration::from_secs((2u64 << attempt.min(4)).min(30))
}

/// Errors that may come from a lost connection rather than from the request itself.
fn is_network_error(err: &AppError) -> bool {
    matches!(
        err,
        AppError::Sftp(_) | AppError::Ssh(_) | AppError::S3(_) | AppError::Transfer(_)
    )
}

enum TransferJob {
    Upload { local: PathBuf, remote: String },
    Download { remote: String, local: PathBuf },
}

async fn run_once(
    provider: &Arc<dyn StorageProvider>,
    job: &TransferJob,
    handle: &mut TransferHandle,
) -> Result<(), AppError> {
    match job {
        TransferJob::Upload { local, remote } => {
            provider
                .upload_file(local.clone(), remote.clone(), handle)
                .await
        }
        TransferJob::Download { remote, local } => {
            provider
                .download_file(remote.clone(), local.clone(), handle)
                .await
        }
    }
}

/// Time allowed to release a resume point, so an unreachable server cannot keep a cancelled
/// transfer (and its destination) busy.
const DISCARD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Releases a resume point that will not be used (transfer cancelled or cleared).
///
/// The local partial file is deleted in every case. Remote leftovers (temporary file,
/// multipart upload) that cannot be removed now, because no working connection is available,
/// are parked in the manager and released the next time the profile's connection works.
async fn release_point(
    transfers: &TransferManager,
    profile_id: Option<&str>,
    point: Option<ResumePoint>,
    provider: Option<&Arc<dyn StorageProvider>>,
) {
    let Some(point) = point else { return };
    crate::provider::discard_local_partial(&point).await;
    if !point.has_remote_leftovers() {
        return;
    }
    let released = match provider {
        Some(provider) => tokio::time::timeout(
            DISCARD_TIMEOUT,
            provider.discard_resume_point(point.clone()),
        )
        .await
        .unwrap_or(false),
        None => false,
    };
    if !released {
        transfers
            .park_orphan(profile_id.map(String::from), point)
            .await;
    }
}

/// Retries releasing the remote leftovers parked for `profile_id`, now that `provider` works.
async fn release_orphans(
    transfers: &TransferManager,
    profile_id: Option<&str>,
    provider: &Arc<dyn StorageProvider>,
) {
    for point in transfers.take_orphans(profile_id).await {
        release_point(transfers, profile_id, Some(point), Some(provider)).await;
    }
}

/// Releases a resume point after a cancellation that happened while no live provider was at
/// hand (waiting to retry, or reconnecting).
///
/// The provider of the failed attempt may be dead: remote leftovers are removed through the
/// live connection, rebuilt if needed.
async fn discard_after_cancel(
    state: &SessionManager,
    transfers: &TransferManager,
    profile_id: Option<&str>,
    point: Option<ResumePoint>,
    stale: Option<&Arc<dyn StorageProvider>>,
) {
    let Some(point) = point else { return };
    let provider = if point.has_remote_leftovers() {
        tokio::time::timeout(DISCARD_TIMEOUT, async {
            match stale {
                Some(dead) => state.force_reconnect(profile_id, dead).await,
                None => state.get_provider(profile_id).await,
            }
        })
        .await
        .ok()
        .and_then(Result::ok)
    } else {
        None
    };
    release_point(transfers, profile_id, Some(point), provider.as_ref()).await;
}

/// Runs a transfer, resuming it from a previous attempt when possible, and retrying it
/// automatically (with reconnection) when the connection drops mid-way.
async fn run_transfer(
    state: &SessionManager,
    transfers: &TransferManager,
    profile_id: Option<String>,
    transfer_id: String,
    progress_tx: Channel<TransferProgress>,
    job: TransferJob,
) -> Result<(), AppError> {
    let control = transfers.register(&transfer_id, profile_id.clone()).await?;
    let mut handle = TransferHandle::new(transfer_id.clone(), control, progress_tx);
    handle.set_resume_from(transfers.take_resume_point(&transfer_id).await);

    let (TransferJob::Upload { local, remote } | TransferJob::Download { remote, local }) = &job;
    redact::remember_path(remote);
    redact::remember_path(&local.to_string_lossy());

    let pid = profile_id.as_deref();
    let mut failures = 0u32;
    // Provider whose connection is known to be dead: rebuilt before the next attempt.
    let mut stale: Option<Arc<dyn StorageProvider>> = None;
    let result = loop {
        let bytes_before = handle.bytes_transferred();
        // Guarded: a reconnection can take up to a minute and a half, and a cancellation must
        // not wait for it.
        let acquired = handle
            .guard(async {
                match stale.as_ref() {
                    Some(dead) => state.force_reconnect(pid, dead).await,
                    None => state.get_provider(pid).await,
                }
            })
            .await;
        let (err, provider) = match acquired {
            Ok(provider) => {
                stale = None;
                match run_once(&provider, &job, &mut handle).await {
                    Ok(()) => break Ok(provider),
                    Err(err) => (err, Some(provider)),
                }
            }
            Err(err) => (err, None),
        };

        // What this attempt achieved, or the point it was given and could not use.
        let point = handle
            .take_saved_resume_point()
            .or_else(|| handle.take_resume_from());
        if matches!(err, AppError::Cancelled(_)) {
            match &provider {
                Some(provider) => release_point(transfers, pid, point, Some(provider)).await,
                None => discard_after_cancel(state, transfers, pid, point, stale.as_ref()).await,
            }
            break Err(err);
        }

        let retry = failures < MAX_AUTO_RETRIES
            && match &provider {
                // `kubectl` connects for each command and says when the network failed. Whether the
                // cluster answers now proves nothing: the network may just have come back.
                Some(_) if is_network_failure(&err) => true,
                // The attempt reached the server: retry when the connection is gone, or when it
                // failed mid-stream (a transient glitch) rather than on its first request.
                Some(provider) if is_network_error(&err) => {
                    if !provider.health_check().await {
                        stale = Some(Arc::clone(provider));
                        true
                    } else {
                        handle.bytes_transferred() > bytes_before
                    }
                }
                Some(_) => false,
                // Reconnection failed: keep trying while the server is unreachable, not when
                // the profile was disconnected or the credentials were refused.
                None => matches!(err, AppError::Ssh(_) | AppError::Io(_)),
            };
        if !retry {
            if let Some(point) = point {
                transfers
                    .store_resume_point(&transfer_id, profile_id.clone(), point)
                    .await;
            }
            break Err(err);
        }

        failures = if handle.bytes_transferred() > bytes_before {
            0
        } else {
            failures + 1
        };
        log::warn!(
            "Transfer {transfer_id} interrupted, retrying: {}",
            redact::error_text(&err)
        );
        handle.set_resume_from(point);
        handle.emit_reconnecting();
        // `failures` already counts this attempt: the first retry without progress waits as
        // long as a retry after progress.
        let delay = retry_delay(failures.saturating_sub(1));
        if let Err(cancelled) = handle.wait(delay).await {
            let point = handle.take_resume_from();
            discard_after_cancel(state, transfers, pid, point, stale.as_ref()).await;
            break Err(cancelled);
        }
    };

    transfers.unregister(&transfer_id).await;
    let provider = result.inspect_err(|err| {
        if !matches!(err, AppError::Cancelled(_)) {
            log::error!("Transfer {transfer_id} failed: {}", redact::error_text(err));
        }
    })?;
    release_orphans(transfers, pid, &provider).await;
    Ok(())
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
    let job = TransferJob::Upload {
        local: PathBuf::from(local_path),
        remote: remote_path,
    };
    run_transfer(
        &state,
        &transfers,
        profile_id,
        transfer_id,
        progress_tx,
        job,
    )
    .await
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
    let job = TransferJob::Download {
        remote: remote_path,
        local: PathBuf::from(local_path),
    };
    run_transfer(
        &state,
        &transfers,
        profile_id,
        transfer_id,
        progress_tx,
        job,
    )
    .await
}

/// Drops what a failed transfer kept for a retry (partial file, remote temporary file,
/// multipart upload). Called when the user clears the transfer instead of retrying it.
#[tauri::command]
pub async fn transfer_discard(
    transfer_id: String,
    state: State<'_, SessionManager>,
    transfers: State<'_, TransferManager>,
) -> Result<(), AppError> {
    let Some((profile_id, point)) = transfers.take_resume_entry(&transfer_id).await else {
        return Ok(());
    };
    let pid = profile_id.as_deref();
    // Remote leftovers need the session; when it is unavailable they are parked and released
    // later, and local ones are deleted right away.
    let provider = match pid {
        Some(pid) if point.has_remote_leftovers() => {
            tokio::time::timeout(DISCARD_TIMEOUT, state.get_provider(Some(pid)))
                .await
                .ok()
                .and_then(Result::ok)
        }
        _ => None,
    };
    release_point(&transfers, pid, Some(point), provider.as_ref()).await;
    if let Some(provider) = &provider {
        release_orphans(&transfers, pid, provider).await;
    }
    Ok(())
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
        .map_err(|e| AppError::Io(internal(format!("Local walk task failed: {e}"))))?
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
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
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
    .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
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
    for suffix in ["crypt", "crypt-salt"] {
        if let Err(e) = KeyringService::delete_secret(&format!("{profile_id}:{suffix}")) {
            err.get_or_insert(e);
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
    .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
}

#[tauri::command]
pub async fn local_read_preview(
    path: String,
    max_bytes: usize,
) -> Result<tauri::ipc::Response, AppError> {
    let data =
        tokio::task::spawn_blocking(move || crate::local_fs::read_local_preview(&path, max_bytes))
            .await
            .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))??;
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
pub async fn local_create_dir(path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::create_local_directory(&path))
        .await
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
}

#[tauri::command]
pub async fn local_delete(path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::delete_local_item(&path))
        .await
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
}

#[tauri::command]
pub async fn local_create_file(path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::create_local_file(&path))
        .await
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
}

#[tauri::command]
pub async fn local_copy(src_path: String, dst_path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::copy_local_item(&src_path, &dst_path))
        .await
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
}

#[tauri::command]
pub async fn local_dir_size(path: String) -> Result<DirSize, AppError> {
    tokio::task::spawn_blocking(move || crate::walk::dir_size_local(std::path::Path::new(&path)))
        .await
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
}

#[tauri::command]
pub async fn local_rename(old_path: String, new_path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || crate::local_fs::rename_local_item(&old_path, &new_path))
        .await
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
}

#[tauri::command]
pub async fn check_app_update(
    app: tauri::AppHandle,
) -> Result<crate::updater::UpdateCheckResult, AppError> {
    let proxy = network_settings::proxy_for(&app, ProxyUsage::Updates, "").await;
    crate::updater::check_for_updates(proxy).await
}

/// Downloads and installs the available update (through the global proxy when configured).
#[tauri::command]
pub async fn install_app_update(
    app: tauri::AppHandle,
    on_event: Channel<crate::updater::InstallProgress>,
) -> Result<Option<String>, AppError> {
    #[cfg(desktop)]
    {
        let proxy = network_settings::proxy_for(&app, ProxyUsage::Updates, "").await;
        crate::updater::download_and_install(&app, proxy, on_event).await
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, on_event);
        Ok(None)
    }
}

#[tauri::command]
pub async fn network_get_settings(app: tauri::AppHandle) -> Result<NetworkSettingsState, AppError> {
    Ok(network_settings::state(&app).await)
}

/// `password`: absent keeps the stored proxy password, `""` deletes it.
#[tauri::command]
pub async fn network_set_settings(
    app: tauri::AppHandle,
    settings: NetworkSettings,
    password: Option<String>,
) -> Result<NetworkSettingsState, AppError> {
    network_settings::save(&app, settings, password).await
}

#[tauri::command]
pub async fn editor_get_settings(app: tauri::AppHandle) -> Result<EditorSettingsState, AppError> {
    Ok(editor_settings::state(&app))
}

/// `path`: absolute path of the editor used by local edits, absent for the system one.
#[tauri::command]
pub async fn editor_set_settings(
    app: tauri::AppHandle,
    path: Option<String>,
) -> Result<EditorSettingsState, AppError> {
    editor_settings::save(&app, path)
}

#[tauri::command]
pub async fn open_in_external_terminal(
    app: tauri::AppHandle,
    profile_id: String,
    remote_path: Option<String>,
    exit_hint: String,
) -> Result<(), AppError> {
    let profiles = ConfigService::load_profiles(&app)?;
    let profile = ConfigService::find_usable_profile(&profiles, &profile_id)?.ok_or_else(|| {
        AppError::Config(coded(
            "config.profile_not_found",
            format!("Profile not found: {profile_id}"),
        ))
    })?;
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
        return Err(AppError::Config(coded(
            "terminal.sftp_only",
            "Only SFTP profiles can be opened in a terminal",
        )));
    }

    let passphrase_for =
        |secret_id: &str| KeyringService::get_secret(secret_id).map_err(ErrorDetail::from);
    crate::terminal::launch_terminal(
        profile,
        &profiles,
        remote_path.as_deref(),
        &passphrase_for,
        &exit_hint,
    )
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
    .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?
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
        .map_err(|e| AppError::Io(internal(format!("Task execution failed: {e}"))))?;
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

#[cfg(test)]
mod retry_tests {
    use super::*;

    #[test]
    fn retry_delay_grows_then_caps() {
        let secs: Vec<u64> = (0..7).map(|a| retry_delay(a).as_secs()).collect();
        assert_eq!(secs, vec![2, 4, 8, 16, 30, 30, 30]);
    }

    /// Runs a download failing once with `error`, before any byte, on a healthy connection.
    async fn download_failing_once(error: AppError) -> Result<(), AppError> {
        let provider = crate::session::tests::FakeProvider::new(true);
        provider.download_errors.lock().unwrap().push(error);
        let sessions = SessionManager::new();
        let (generation, _cancel) = sessions.start_connecting("p").await;
        assert!(
            sessions
                .complete_connecting("p", generation, provider, None)
                .await
        );
        let job = TransferJob::Download {
            remote: "/f".into(),
            local: PathBuf::from("f"),
        };
        run_transfer(
            &sessions,
            &TransferManager::new(),
            Some("p".into()),
            "t".into(),
            Channel::new(|_| Ok(())),
            job,
        )
        .await
    }

    /// The network may come back between the failure and any check of the connection.
    #[tokio::test]
    async fn kubernetes_network_failures_are_retried_without_progress() {
        let lost = AppError::NotConnected(coded("k8s.connection_lost", "x"));
        assert!(download_failing_once(lost).await.is_ok());
        let refused = AppError::Kubernetes(coded("k8s.command_failed", "x"));
        assert!(download_failing_once(refused).await.is_err());
    }

    #[test]
    fn only_remote_errors_are_retried() {
        assert!(is_network_error(&AppError::Sftp(internal("x"))));
        assert!(is_network_error(&AppError::S3(internal("x"))));
        assert!(!is_network_error(&AppError::Io(internal("disk full"))));
        assert!(!is_network_error(&AppError::PermissionDenied(internal(
            "x"
        ))));
        assert!(!is_network_error(&AppError::Cancelled(internal("x"))));
    }
}

#[tauri::command]
pub async fn history_get_settings(
    app: tauri::AppHandle,
    history: State<'_, HistoryManager>,
) -> Result<HistorySettings, AppError> {
    history.settings(&app)
}

#[tauri::command]
pub async fn history_set_settings(
    app: tauri::AppHandle,
    history: State<'_, HistoryManager>,
    settings: HistorySettings,
    clear_existing: bool,
) -> Result<HistorySettings, AppError> {
    history.set_settings(&app, settings, clear_existing)
}

#[tauri::command]
pub async fn history_record(
    app: tauri::AppHandle,
    history: State<'_, HistoryManager>,
    entry: HistoryEntry,
) -> Result<(), AppError> {
    history.record(&app, entry)
}

#[tauri::command]
pub async fn history_list(
    app: tauri::AppHandle,
    history: State<'_, HistoryManager>,
) -> Result<Vec<HistoryEntry>, AppError> {
    history.list(&app)
}

#[tauri::command]
pub async fn history_clear(
    app: tauri::AppHandle,
    history: State<'_, HistoryManager>,
) -> Result<(), AppError> {
    history.clear(&app)
}

/// Shows the directory of the log files in the file manager.
#[tauri::command]
pub async fn open_logs_dir(app: tauri::AppHandle) -> Result<(), AppError> {
    crate::logging::open_dir(&app)
}

/// False when other accounts of the computer may read the log files.
#[tauri::command]
pub async fn logs_dir_is_private() -> bool {
    crate::logging::is_dir_private()
}
