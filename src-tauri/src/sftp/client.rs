use async_trait::async_trait;
use jiff::Timestamp;
use russh::ChannelStream;
use russh::client::{self, Handle, Handler};
use russh::keys::PublicKeyOrCertificate;
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::load_secret_key;
use russh_sftp::client::SftpSession;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::connection_log::{LogLine, Logs, Role};
use crate::error::{AppError, ErrorDetail, coded, internal};
use crate::models::{
    FileEntry, HostKeyDecision, HostKeyPromptRequest, RemoteFingerprint, SftpConnectConfig,
    SudoCapability,
};
use crate::provider::StorageProvider;
use crate::sftp::agent;
use crate::sftp::host_key::{
    HostCertCheck, HostKeyPromptHandler, HostKeyPromptManager, check_host_certificate,
    is_key_revoked, replace_known_hosts_entry_atomic, validate_ssh_host, validate_ssh_username,
};
use crate::sftp::pacing::PacedStream;
use crate::timestamp::rfc3339_from_secs;
use crate::transfer::{
    LocalFileStamp, ResumePoint, TransferHandle, download_resume_offset, finalize_partial_download,
    open_download_target, partial_download_path,
};

/// Verrou global pour sérialiser les opérations de vérification et d'enregistrement dans ~/.ssh/known_hosts
/// afin d'éviter les conditions de concurrence (race conditions) entre connexions concurrentes.
/// Chunk size used for SFTP reads/writes during transfers. A write request carries slightly less
/// than 32 KiB: each chunk ends with a small request, so short chunks waste pipeline slots.
const TRANSFER_CHUNK_SIZE: usize = 256 * 1024;

/// Data the server may send before waiting for us, shared by the transfers of a connection.
/// It caps downloads at this size per round trip: the 2 MiB of russh gave 10 MiB/s at 100 ms.
const SSH_WINDOW_SIZE: u32 = 16 * 1024 * 1024;

/// Write requests in flight per file: 2 MiB, the window that OpenSSH servers grant.
const MAX_CONCURRENT_WRITES: usize = 64;
const MAX_WRITE_PACKET_LEN: u32 = 32 * 1024;

/// Read requests in flight per file, of up to 256 KiB. More would be faster on distant servers,
/// but on a slow link each request waits behind the data already requested.
const MAX_CONCURRENT_READS: usize = 16;

/// Time allowed for each reply. It includes the data queued before it, which takes a while on a
/// slow link with several transfers.
const REQUEST_TIMEOUT_SECS: u64 = 30;

fn sftp_config() -> russh_sftp::client::Config {
    russh_sftp::client::Config {
        max_concurrent_reads: MAX_CONCURRENT_READS,
        max_concurrent_writes: MAX_CONCURRENT_WRITES,
        max_write_packet_len: MAX_WRITE_PACKET_LEN,
        request_timeout_secs: REQUEST_TIMEOUT_SECS,
        ..Default::default()
    }
}

/// Starts SFTP on a channel. The one of the transfers is paced (see [`PacedStream`]).
async fn start_sftp(
    channel: russh::Channel<client::Msg>,
    transfers: bool,
) -> Result<SftpSession, russh_sftp::client::error::Error> {
    let stream = channel.into_stream();
    if transfers {
        SftpSession::new_with_config(PacedStream::new(stream), sftp_config()).await
    } else {
        SftpSession::new_with_config(stream, sftp_config()).await
    }
}

/// How far back an interrupted upload restarts from the size of its remote temporary file.
/// SFTP writes are pipelined (see [`MAX_CONCURRENT_WRITES`]), so the bytes just below the
/// reported size may not all have been written: re-sending this margin guarantees the resumed
/// file has no hole.
const UPLOAD_RESUME_MARGIN: u64 = 8 * 1024 * 1024;
const _: () = assert!(
    MAX_CONCURRENT_WRITES as u64 * MAX_WRITE_PACKET_LEN as u64 <= UPLOAD_RESUME_MARGIN,
    "a resumed upload could keep a hole"
);

/// Time allowed to open the SFTP channel of the transfers before doing without it.
const TRANSFER_CHANNEL_TIMEOUT: Duration = Duration::from_secs(10);

/// Time allowed for the round trip that checks an SFTP session is still answering.
const HEALTH_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// Offset an interrupted upload resumes from, given the size of its remote temporary file
/// and the number of bytes the previous attempt handed to the SFTP layer.
fn upload_resume_offset(remote_tmp_size: u64, sent: u64) -> u64 {
    remote_tmp_size
        .min(sent)
        .saturating_sub(UPLOAD_RESUME_MARGIN)
}

/// Credentials and method selection for one SSH authentication (target or bastion).
pub(crate) struct AuthRequest<'a> {
    pub username: &'a str,
    /// "password" | "key" | "agent"; `None` infers the method from the other fields.
    pub auth_type: Option<&'a str>,
    pub key_path: Option<&'a str>,
    pub passphrase: Option<&'a str>,
    pub password: Option<&'a str>,
    pub agent_socket: Option<&'a str>,
}

/// Result of an authentication attempt through an SSH agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentAuthOutcome {
    Accepted,
    /// No identity could be offered: nothing was sent to the server.
    Unavailable(agent::AgentLookupFailure),
    /// The agent declined every signature (e.g. Touch ID / 1Password prompt dismissed).
    SigningFailed,
    /// The server refused every offered key.
    Rejected,
}

/// Logs `err` as a failure line and returns it with the logs, for the `Err` of a connection.
fn fail(logs: &mut Logs, role: Option<Role>, err: AppError) -> (AppError, Logs) {
    logs.push(LogLine::error(&err).role_opt(role));
    (err, logs.clone())
}

static KNOWN_HOSTS_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Vérifie si un certificat OpenSSH est validé par une autorité @cert-authority déclarée dans ~/.ssh/known_hosts.
/// Reads `~/.ssh/known_hosts`; a missing or unreadable file reads as empty.
fn read_known_hosts() -> String {
    dirs::home_dir()
        .and_then(|h| std::fs::read_to_string(h.join(".ssh").join("known_hosts")).ok())
        .unwrap_or_default()
}

struct PromptGuard<'a>(&'a AtomicBool);

impl<'a> PromptGuard<'a> {
    fn new(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(flag)
    }
}

impl<'a> Drop for PromptGuard<'a> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub struct SshHandler {
    host: String,
    port: u16,
    key_status: Arc<tokio::sync::Mutex<Option<HostKeyStatus>>>,
    prompt_handler: Option<Arc<dyn HostKeyPromptHandler + Send + Sync>>,
    prompt_active: Arc<AtomicBool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyStatus {
    /// Clé d'hôte trouvée et validée dans ~/.ssh/known_hosts (ou autorité CA @cert-authority).
    Verified,
    /// Clé d'hôte en attente d'enregistrement (différé jusqu'au succès réel de la connexion).
    PendingEnrollment(russh::keys::ssh_key::PublicKey),
    /// Clé d'hôte modifiée en attente de remplacement (différé jusqu'au succès réel de la connexion).
    PendingReplacement {
        pubkey: russh::keys::ssh_key::PublicKey,
        line: usize,
    },
    /// Nouvel hôte : clé acceptée et enregistrée dans ~/.ssh/known_hosts (TOFU).
    Learned,
    /// Clé approuvée pour cette session uniquement (non enregistrée sur le disque).
    AcceptedOnce,
    /// Clé rejetée par l'utilisateur.
    Rejected(String),
    /// Clé d'hôte modifiée ! Potentielle attaque Man-in-the-Middle.
    Changed { line: usize },
    /// Erreur lors de la vérification (fail-closed par sécurité).
    CheckFailed(ErrorDetail),
}

impl SshHandler {
    pub fn new(
        host: String,
        port: u16,
        key_status: Arc<tokio::sync::Mutex<Option<HostKeyStatus>>>,
        prompt_handler: Option<Arc<dyn HostKeyPromptHandler + Send + Sync>>,
    ) -> Self {
        Self::with_prompt_tracker(
            host,
            port,
            key_status,
            prompt_handler,
            Arc::new(AtomicBool::new(false)),
        )
    }

    pub fn with_prompt_tracker(
        host: String,
        port: u16,
        key_status: Arc<tokio::sync::Mutex<Option<HostKeyStatus>>>,
        prompt_handler: Option<Arc<dyn HostKeyPromptHandler + Send + Sync>>,
        prompt_active: Arc<AtomicBool>,
    ) -> Self {
        Self {
            host,
            port,
            key_status,
            prompt_handler,
            prompt_active,
        }
    }
}

impl Handler for SshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let host = self.host.clone();
        let port = self.port;
        let key_status = Arc::clone(&self.key_status);

        // Markers (@cert-authority, @revoked) are read once, outside the async runtime.
        let known_hosts = tokio::task::spawn_blocking(read_known_hosts)
            .await
            .unwrap_or_default();

        // An OpenSSH certificate: signature, host type, validity, principals, revocation, CA.
        let pubkey = match server_public_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => {
                let now_ts = Timestamp::now().as_second().max(0) as u64;
                match check_host_certificate(cert, &host, port, &known_hosts, now_ts) {
                    HostCertCheck::Trusted => {
                        let mut status = key_status.lock().await;
                        *status = Some(HostKeyStatus::Verified);
                        return Ok(true);
                    }
                    HostCertCheck::Invalid(reason) => {
                        let mut status = key_status.lock().await;
                        *status = Some(HostKeyStatus::CheckFailed(reason));
                        return Ok(false);
                    }
                    // No trusted CA: the certified key is checked like a plain host key.
                    HostCertCheck::UnknownAuthority => {
                        russh::keys::ssh_key::PublicKey::from(cert.public_key().clone())
                    }
                }
            }
        };

        // A key listed under @revoked is refused even if it is also in known_hosts.
        if is_key_revoked(&known_hosts, &host, port, pubkey.key_data()) {
            let mut status = key_status.lock().await;
            *status = Some(HostKeyStatus::CheckFailed(
                coded(
                    "ssh.host_key_revoked",
                    format!("the host key of {host} is revoked in known_hosts (@revoked)"),
                )
                .with("host", &host),
            ));
            return Ok(false);
        }

        // Sérialisation des opérations known_hosts pour la vérification (verrou relâché immédiatement après)
        let check_res = {
            let _lock = KNOWN_HOSTS_LOCK.lock().await;
            tokio::task::spawn_blocking({
                let host = host.clone();
                let pubkey = pubkey.clone();
                move || russh::keys::check_known_hosts(&host, port, &pubkey)
            })
            .await
        };

        match check_res {
            Ok(Ok(true)) => {
                let mut status = key_status.lock().await;
                *status = Some(HostKeyStatus::Verified);
                Ok(true)
            }
            Ok(Ok(false)) => {
                // Clé inconnue (nouvel hôte).
                let key_type = pubkey.algorithm().to_string();
                let fingerprint = pubkey
                    .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
                    .to_string();

                if let Some(ref handler) = self.prompt_handler {
                    let req = HostKeyPromptRequest {
                        request_id: HostKeyPromptManager::generate_request_id(),
                        host: host.clone(),
                        port,
                        key_type,
                        fingerprint,
                        is_new: true,
                        changed_line: None,
                    };

                    let _guard = PromptGuard::new(&self.prompt_active);
                    let decision = handler.prompt(req).await;
                    drop(_guard);
                    match decision {
                        HostKeyDecision::AcceptAndRemember => {
                            let mut status = key_status.lock().await;
                            *status = Some(HostKeyStatus::PendingEnrollment(pubkey));
                            Ok(true)
                        }
                        HostKeyDecision::AcceptOnce => {
                            let mut status = key_status.lock().await;
                            *status = Some(HostKeyStatus::AcceptedOnce);
                            Ok(true)
                        }
                        HostKeyDecision::Reject => {
                            let mut status = key_status.lock().await;
                            *status = Some(HostKeyStatus::Rejected(
                                "the host key fingerprint was refused".into(),
                            ));
                            Ok(false)
                        }
                    }
                } else {
                    // Mode sans invite (ex: appel programmatique sans UI) : rejet strict par sécurité
                    let mut status = key_status.lock().await;
                    *status = Some(HostKeyStatus::Rejected(
                        "unknown SSH host key and no approval handler available".into(),
                    ));
                    Ok(false)
                }
            }
            Ok(Err(russh::keys::Error::KeyChanged { line })) => {
                // CRITICAL: Server host key has changed.
                let key_type = pubkey.algorithm().to_string();
                let fingerprint = pubkey
                    .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
                    .to_string();

                if let Some(ref handler) = self.prompt_handler {
                    let req = HostKeyPromptRequest {
                        request_id: HostKeyPromptManager::generate_request_id(),
                        host: host.clone(),
                        port,
                        key_type,
                        fingerprint,
                        is_new: false,
                        changed_line: Some(line),
                    };

                    let _guard = PromptGuard::new(&self.prompt_active);
                    let decision = handler.prompt(req).await;
                    drop(_guard);
                    match decision {
                        HostKeyDecision::AcceptAndRemember => {
                            let mut status = key_status.lock().await;
                            *status = Some(HostKeyStatus::PendingReplacement { pubkey, line });
                            Ok(true)
                        }
                        HostKeyDecision::AcceptOnce => {
                            let mut status = key_status.lock().await;
                            *status = Some(HostKeyStatus::AcceptedOnce);
                            Ok(true)
                        }
                        HostKeyDecision::Reject => {
                            let mut status = key_status.lock().await;
                            *status = Some(HostKeyStatus::Changed { line });
                            Ok(false)
                        }
                    }
                } else {
                    // Mode sans invite : fail-closed immédiat
                    let mut status = key_status.lock().await;
                    *status = Some(HostKeyStatus::Changed { line });
                    Ok(false)
                }
            }
            Ok(Err(e)) => {
                let mut status = key_status.lock().await;
                *status = Some(HostKeyStatus::CheckFailed(internal(e.to_string())));
                // Fail-closed : ne pas autoriser la connexion si la vérification échoue
                Ok(false)
            }
            Err(e) => {
                let mut status = key_status.lock().await;
                *status = Some(HostKeyStatus::CheckFailed(internal(format!(
                    "Task join error: {e}"
                ))));
                // Fail-closed
                Ok(false)
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct UserGroupMaps {
    pub users: HashMap<u32, String>,
    pub groups: HashMap<u32, String>,
    pub current_uid: Option<u32>,
    pub current_gid: Option<u32>,
    pub is_complete: bool,
}

/// Remote temporary file reopened to resume an upload: its path, its handle positioned at the
/// resume offset, and that offset.
type ResumedUpload = (String, russh_sftp::client::fs::File, u64);

/// Whether an SFTP error says the file does not exist.
fn is_no_such_file(err: &impl std::fmt::Display) -> bool {
    err.to_string().to_lowercase().contains("no such file")
}

pub struct SftpProvider {
    /// Navigation and small operations.
    session: SftpSession,
    /// Second SFTP channel of the same SSH connection, opened by the first transfer: a folder
    /// listing does not wait behind all the data queued by the transfers. `None` once the server
    /// refused it (`MaxSessions 1`): the transfers then use `session`.
    transfer_session: tokio::sync::OnceCell<Option<SftpSession>>,
    handle: Handle<SshHandler>,
    _bastion_handle: Option<Handle<SshHandler>>,
    username: String,
    identities: tokio::sync::RwLock<Option<UserGroupMaps>>,
    pub host_key_status: Option<HostKeyStatus>,
    pub is_elevated: bool,
    pub sudo_capability: SudoCapability,
}

/// Maximum number of bytes read from the sudo probe channel. The answer is a single short
/// line; anything beyond this comes from shell start-up noise or a hostile server and is dropped.
const SUDO_PROBE_MAX_OUTPUT: usize = 4096;

/// Returns the capability announced by the first line that is exactly a probe token.
///
/// Only whole lines count: a token embedded in other text (a banner, an `echo` in a shell
/// start-up file, ANSI escape sequences) is ignored.
fn find_sudo_probe_token(text: &str) -> Option<SudoCapability> {
    text.lines().find_map(|line| match line {
        "ORBIT_SUDO:NOPASSWD" => Some(SudoCapability::Passwordless),
        "ORBIT_SUDO:PASSWD" => Some(SudoCapability::PasswordRequired),
        "ORBIT_SUDO:NONE" => Some(SudoCapability::None),
        _ => None,
    })
}

pub fn parse_sudo_probe_output(text: &str) -> SudoCapability {
    find_sudo_probe_token(text).unwrap_or(SudoCapability::None)
}

/// Appends a chunk of probe output, keeping at most `SUDO_PROBE_MAX_OUTPUT` bytes.
/// Returns `true` once reading can stop: a complete token line was received or the cap is hit.
fn push_sudo_probe_output(output: &mut Vec<u8>, data: &[u8]) -> bool {
    let room = SUDO_PROBE_MAX_OUTPUT.saturating_sub(output.len());
    output.extend_from_slice(&data[..data.len().min(room)]);
    if output.len() >= SUDO_PROBE_MAX_OUTPUT {
        return true;
    }
    // Only complete lines are considered, so a token split across two chunks is not misread.
    match output.iter().rposition(|&b| b == b'\n') {
        Some(end) => find_sudo_probe_token(&String::from_utf8_lossy(&output[..=end])).is_some(),
        None => false,
    }
}

pub enum SshStream {
    Tcp(tokio::net::TcpStream),
    Channel(ChannelStream<russh::client::Msg>),
}

impl SshStream {
    /// Sends small packets at once. By default the system holds them until the previous one is
    /// acknowledged, which a server can delay by 40 ms: small files then wait at every step.
    /// The `nodelay` option of russh does nothing here, as we open the connection ourselves.
    fn tcp(stream: tokio::net::TcpStream) -> Self {
        if let Err(e) = stream.set_nodelay(true) {
            log::warn!("Cannot disable the TCP send delay: {e}");
        }
        Self::Tcp(stream)
    }
}

impl tokio::io::AsyncRead for SshStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match *self {
            SshStream::Tcp(ref mut s) => std::pin::Pin::new(s).poll_read(cx, buf),
            SshStream::Channel(ref mut s) => std::pin::Pin::new(s).poll_read(cx, buf),
        }
    }
}

impl tokio::io::AsyncWrite for SshStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<Result<usize, std::io::Error>> {
        match *self {
            SshStream::Tcp(ref mut s) => std::pin::Pin::new(s).poll_write(cx, buf),
            SshStream::Channel(ref mut s) => std::pin::Pin::new(s).poll_write(cx, buf),
        }
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), std::io::Error>> {
        match *self {
            SshStream::Tcp(ref mut s) => std::pin::Pin::new(s).poll_flush(cx),
            SshStream::Channel(ref mut s) => std::pin::Pin::new(s).poll_flush(cx),
        }
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), std::io::Error>> {
        match *self {
            SshStream::Tcp(ref mut s) => std::pin::Pin::new(s).poll_shutdown(cx),
            SshStream::Channel(ref mut s) => std::pin::Pin::new(s).poll_shutdown(cx),
        }
    }
}

impl SftpProvider {
    pub async fn connect(config: SftpConnectConfig) -> Result<Self, AppError> {
        Self::connect_with_prompt(config, None).await
    }

    pub async fn connect_with_prompt(
        config: SftpConnectConfig,
        prompt_handler: Option<Arc<dyn HostKeyPromptHandler + Send + Sync>>,
    ) -> Result<Self, AppError> {
        let (provider, logs) = Self::connect_with_logs_and_prompt(config, prompt_handler)
            .await
            .map_err(|(e, logs)| {
                Self::write_logs(&logs);
                e
            })?;
        Self::write_logs(&logs);
        Ok(provider)
    }

    fn write_logs(logs: &Logs) {
        for line in logs {
            log::info!("{}", line.log_text());
        }
    }

    async fn probe_sudo_capability(handle: &Handle<SshHandler>) -> SudoCapability {
        let channel_fut = handle.channel_open_session();
        let mut channel = match tokio::time::timeout(Duration::from_secs(3), channel_fut).await {
            Ok(Ok(c)) => c,
            _ => return SudoCapability::None,
        };

        let probe_cmd = "if sudo -n true 2>/dev/null; then echo ORBIT_SUDO:NOPASSWD; elif [ -x \"$(command -v sudo)\" ]; then if id -Gn 2>/dev/null | grep -Eq '\\b(sudo|wheel|admin)\\b'; then echo ORBIT_SUDO:PASSWD; else echo ORBIT_SUDO:NONE; fi; else echo ORBIT_SUDO:NONE; fi";

        if tokio::time::timeout(Duration::from_secs(3), channel.exec(true, probe_cmd))
            .await
            .map_or(true, |r| r.is_err())
        {
            return SudoCapability::None;
        }

        let mut output = Vec::new();
        let read_fut = async {
            while let Some(msg) = channel.wait().await {
                if let russh::ChannelMsg::Data { ref data } = msg {
                    if push_sudo_probe_output(&mut output, data) {
                        break;
                    }
                }
            }
        };

        let _ = tokio::time::timeout(Duration::from_secs(3), read_fut).await;

        let text = String::from_utf8_lossy(&output);
        parse_sudo_probe_output(&text)
    }

    pub async fn connect_with_logs(
        config: SftpConnectConfig,
    ) -> Result<(Self, Logs), (AppError, Logs)> {
        Self::connect_with_logs_and_prompt(config, None).await
    }

    async fn connect_ssh_over_stream(
        stream: SshStream,
        host: &str,
        port: u16,
        ssh_config: Arc<client::Config>,
        prompt_handler: Option<Arc<dyn HostKeyPromptHandler + Send + Sync>>,
        role: Role,
        logs: &mut Logs,
    ) -> Result<
        (
            Handle<SshHandler>,
            Arc<tokio::sync::Mutex<Option<HostKeyStatus>>>,
        ),
        (AppError, Logs),
    > {
        let addr = format!("{host}:{port}");
        let key_status = Arc::new(tokio::sync::Mutex::new(None));
        let prompt_active = Arc::new(AtomicBool::new(false));
        let handler = SshHandler::with_prompt_tracker(
            host.to_string(),
            port,
            Arc::clone(&key_status),
            prompt_handler,
            Arc::clone(&prompt_active),
        );

        let connect_fut = client::connect_stream(ssh_config, stream, handler);
        tokio::pin!(connect_fut);

        let mut network_elapsed = Duration::ZERO;
        let step = Duration::from_millis(200);
        let timeout_limit = Duration::from_secs(15);

        let connect_res = loop {
            tokio::select! {
                res = &mut connect_fut => {
                    break Ok(res);
                }
                _ = tokio::time::sleep(step) => {
                    if !prompt_active.load(Ordering::SeqCst) {
                        network_elapsed += step;
                        if network_elapsed >= timeout_limit {
                            break Err(());
                        }
                    }
                }
            }
        };

        let handle = match connect_res {
            Ok(Ok(h)) => {
                logs.push(
                    LogLine::ok("ssh.established")
                        .role(role)
                        .with("addr", &addr),
                );
                let recorded_status = key_status.lock().await.clone();
                let status_line = match recorded_status {
                    Some(HostKeyStatus::Verified) => Some(LogLine::ok("host_key.verified")),
                    Some(HostKeyStatus::PendingEnrollment(_)) => {
                        Some(LogLine::info("host_key.approved_pending"))
                    }
                    Some(HostKeyStatus::PendingReplacement { .. }) => {
                        Some(LogLine::info("host_key.replacement_approved"))
                    }
                    Some(HostKeyStatus::AcceptedOnce) => {
                        Some(LogLine::warn("host_key.accepted_once"))
                    }
                    Some(HostKeyStatus::Learned) => Some(LogLine::ok("host_key.learned")),
                    Some(HostKeyStatus::CheckFailed(reason)) => {
                        Some(LogLine::warn("host_key.check_warning").with("detail", reason))
                    }
                    _ => None,
                };
                if let Some(line) = status_line {
                    logs.push(line.role(role));
                }
                h
            }
            Ok(Err(e)) => {
                let recorded_status = key_status.lock().await.clone();
                if let Some(HostKeyStatus::Rejected(ref reason)) = recorded_status {
                    return Err(fail(
                        logs,
                        Some(role),
                        AppError::Ssh(
                            coded(
                                "ssh.host_key_rejected",
                                format!("Connection cancelled: {reason}"),
                            )
                            .with("role", role),
                        ),
                    ));
                }

                if let Some(HostKeyStatus::Changed { line }) = recorded_status {
                    let target_spec = if port == 22 {
                        host.to_string()
                    } else {
                        format!("[{host}]:{port}")
                    };
                    let err = AppError::Ssh(
                        coded(
                            "ssh.host_key_changed",
                            format!(
                                "SECURITY ALERT: the SSH host key of {role} ({addr}) CHANGED (line {line} of ~/.ssh/known_hosts); connection blocked"
                            ),
                        )
                        .with("role", role)
                        .with("addr", &addr)
                        .with("line", line)
                        .with("host", &target_spec),
                    );
                    logs.push(LogLine::error(&err).role(role));
                    logs.push(
                        LogLine::hint("host_key.remove_old_key")
                            .role(role)
                            .with("host", target_spec),
                    );
                    return Err((err, logs.clone()));
                }

                if let Some(HostKeyStatus::CheckFailed(reason)) = recorded_status {
                    return Err(fail(
                        logs,
                        Some(role),
                        AppError::Ssh(
                            coded(
                                "ssh.host_key_check_failed",
                                format!("SSH host key check failed ({role})"),
                            )
                            .with("role", role)
                            .with_cause(reason),
                        ),
                    ));
                }

                return Err(fail(
                    logs,
                    Some(role),
                    AppError::Ssh(
                        coded(
                            "ssh.handshake_failed",
                            format!("SSH connection to {role} ({addr}) failed: {e}"),
                        )
                        .with("role", role)
                        .with("addr", addr)
                        .with("detail", e),
                    ),
                ));
            }
            Err(_) => {
                return Err(fail(
                    logs,
                    Some(role),
                    AppError::Ssh(
                        coded(
                            "ssh.handshake_timeout",
                            format!("Timeout (15s) during SSH negotiation with {role} ({addr})"),
                        )
                        .with("role", role)
                        .with("addr", addr),
                    ),
                ));
            }
        };

        Ok((handle, key_status))
    }

    /// Tries every usable identity of the first suitable SSH agent.
    ///
    /// Every step is logged; failures are not fatal so the caller can fall back to another
    /// method. The outcome tells apart client-side failures (nothing sent to the server) from a
    /// genuine rejection by the server.
    async fn try_agent_auth(
        handle: &mut Handle<SshHandler>,
        username: &str,
        agent_socket: Option<&str>,
        wanted: Option<&russh::keys::PublicKey>,
        role: Role,
        limit_keys: bool,
        logs: &mut Logs,
    ) -> AgentAuthOutcome {
        let method = if wanted.is_some() {
            LogLine::info("agent.method_targeted")
        } else {
            LogLine::info("agent.method")
        };
        logs.push(method.role(role));

        let candidates = agent::default_candidates(agent_socket);
        let mut probe_logs = Logs::new();
        let connected = agent::connect_agent(&candidates, wanted, &mut probe_logs).await;
        logs.extend(probe_logs.into_iter().map(|line| line.role(role)));
        let mut connected = match connected {
            Ok(c) => c,
            Err(failure) => {
                logs.push(LogLine::fail(failure.log_code()).role(role));
                logs.push(LogLine::hint(failure.hint_code()).role(role));
                return AgentAuthOutcome::Unavailable(failure);
            }
        };

        // Resolved lazily: waiting for the server's EXT_INFO costs up to a second.
        let mut rsa_hashes: Option<Vec<Option<russh::keys::HashAlg>>> = None;
        let total_keys = connected.keys.len();
        // When discovering identities automatically without an explicit key filter, bound
        // attempts to 4 so the server's MaxAuthTries budget (default 6) leaves room for default key files.
        // Explicit agent auth does not truncate keys.
        let (keys_to_try, key_count) = if limit_keys && wanted.is_none() && total_keys > 4 {
            logs.push(
                LogLine::info("agent.keys_limited")
                    .role(role)
                    .with("count", total_keys)
                    .with("limit", 4),
            );
            (connected.keys.into_iter().take(4).collect::<Vec<_>>(), 4)
        } else {
            (connected.keys.clone(), total_keys)
        };
        let mut server_rejected = false;

        for key in keys_to_try {
            let fingerprint = key.fingerprint(russh::keys::HashAlg::Sha256);
            let label = if key.comment().is_empty() {
                fingerprint.to_string()
            } else {
                format!("{} ({fingerprint})", key.comment())
            };

            let hashes = if key.algorithm().is_rsa() {
                if rsa_hashes.is_none() {
                    rsa_hashes = Some(match handle.best_supported_rsa_hash().await {
                        Ok(Some(h)) => vec![h],
                        _ => vec![
                            Some(russh::keys::HashAlg::Sha512),
                            Some(russh::keys::HashAlg::Sha256),
                            None,
                        ],
                    });
                }
                rsa_hashes.clone().unwrap_or_default()
            } else {
                vec![None]
            };

            logs.push(
                LogLine::info("agent.trying_key")
                    .role(role)
                    .with("key", &label),
            );
            for hash_alg in hashes {
                match handle
                    .authenticate_publickey_with(
                        username,
                        key.clone(),
                        hash_alg,
                        &mut connected.client,
                    )
                    .await
                {
                    Ok(res) if res.success() => {
                        logs.push(LogLine::ok("agent.accepted").role(role).with("key", &label));
                        return AgentAuthOutcome::Accepted;
                    }
                    Ok(_) => server_rejected = true,
                    Err(e) => {
                        // Typically the user dismissed the 1Password / Touch ID prompt.
                        logs.push(
                            LogLine::warn("agent.sign_failed")
                                .role(role)
                                .with("key", &label)
                                .with("detail", e),
                        );
                        break;
                    }
                }
            }
        }

        if !server_rejected {
            logs.push(
                LogLine::fail("agent.no_signature")
                    .role(role)
                    .with("agent", connected.candidate.describe()),
            );
            return AgentAuthOutcome::SigningFailed;
        }

        logs.push(
            LogLine::fail("agent.keys_rejected")
                .role(role)
                .with("count", key_count)
                .with("agent", connected.candidate.describe()),
        );
        let hint = if wanted.is_none() && key_count > 3 {
            LogLine::hint("agent.hint_specify_key")
        } else {
            LogLine::hint("agent.hint_authorized_keys")
        };
        logs.push(hint.role(role));
        AgentAuthOutcome::Rejected
    }

    async fn authenticate_session(
        handle: &mut Handle<SshHandler>,
        req: &AuthRequest<'_>,
        role: Role,
        logs: &mut Logs,
    ) -> Result<(), (AppError, Logs)> {
        let username = req.username;
        let passphrase = req.passphrase;
        logs.push(
            LogLine::info("auth.start")
                .role(role)
                .with("user", username),
        );

        let key_path = req
            .key_path
            .filter(|p| !p.trim().is_empty())
            .map(|kp| agent::expand_home(kp.trim(), dirs::home_dir().as_deref()));
        let wants_agent = req.auth_type == Some("agent")
            || key_path.as_deref().is_some_and(agent::is_public_key_path);

        if wants_agent {
            let wanted = match key_path.clone() {
                Some(p) => tokio::task::spawn_blocking(move || agent::load_wanted_public_key(&p))
                    .await
                    .ok()
                    .flatten(),
                None => None,
            };
            if let (Some(p), None) = (key_path.as_ref(), wanted.as_ref()) {
                return Err(fail(
                    logs,
                    Some(role),
                    AppError::Auth(
                        coded(
                            "auth.agent_public_key_unreadable",
                            format!(
                                "Cannot read public key {} to select the agent identity",
                                p.display()
                            ),
                        )
                        .with("path", p.display()),
                    ),
                ));
            }
            let outcome = Self::try_agent_auth(
                handle,
                username,
                req.agent_socket,
                wanted.as_ref(),
                role,
                false,
                logs,
            )
            .await;
            // Literal codes in each arm, so the frontend error-code test can find them.
            let detail = match outcome {
                AgentAuthOutcome::Accepted => return Ok(()),
                AgentAuthOutcome::Unavailable(failure) => {
                    coded(failure.code(), format!("{} ({role})", failure.message()))
                }
                AgentAuthOutcome::SigningFailed => coded(
                    "auth.agent_signing_failed",
                    format!("The SSH agent did not sign the request ({role})"),
                ),
                AgentAuthOutcome::Rejected => coded(
                    "auth.agent_keys_rejected",
                    format!("The server ({role}) refused the SSH agent keys"),
                ),
            };
            return Err(fail(
                logs,
                Some(role),
                AppError::Auth(detail.with("role", role)),
            ));
        }

        if let Some(expanded_path) = key_path {
            logs.push(
                LogLine::info("key.method")
                    .role(role)
                    .with("path", expanded_path.display()),
            );

            let p_clone = expanded_path.clone();
            let pass_clone = passphrase.map(String::from);
            let secret_key_res = tokio::task::spawn_blocking(move || {
                load_secret_key(&p_clone, pass_clone.as_deref())
            })
            .await
            .map_err(|e| {
                (
                    AppError::Io(internal(format!(
                        "Thread execution error while loading key: {e}"
                    ))),
                    logs.clone(),
                )
            })?;

            let secret_key = match secret_key_res {
                Ok(k) => {
                    logs.push(
                        LogLine::ok("key.loaded")
                            .role(role)
                            .with("algorithm", format!("{:?}", k.algorithm())),
                    );
                    k
                }
                Err(e) => {
                    let err = AppError::Auth(
                        coded(
                            "auth.key_load_failed",
                            format!("Cannot load key {}: {e}", expanded_path.display()),
                        )
                        .with("path", expanded_path.display())
                        .with("detail", e),
                    );
                    logs.push(LogLine::error(&err).role(role));

                    // An encrypted key without passphrase is often loaded in an agent already:
                    // retry through the agent, restricted to this exact key.
                    let p = expanded_path.clone();
                    let wanted =
                        tokio::task::spawn_blocking(move || agent::load_wanted_public_key(&p))
                            .await
                            .ok()
                            .flatten();
                    if let Some(wanted) = wanted {
                        logs.push(LogLine::info("key.retry_with_agent").role(role));
                        if Self::try_agent_auth(
                            handle,
                            username,
                            req.agent_socket,
                            Some(&wanted),
                            role,
                            false,
                            logs,
                        )
                        .await
                            == AgentAuthOutcome::Accepted
                        {
                            return Ok(());
                        }
                    }

                    logs.push(LogLine::hint("key.hint_passphrase").role(role));
                    return Err((err, logs.clone()));
                }
            };

            let key_arc = Arc::new(secret_key);
            let mut authenticated = false;

            let hash_candidates: Vec<(Option<russh::keys::HashAlg>, &str)> =
                if key_arc.algorithm().is_rsa() {
                    vec![
                        (Some(russh::keys::HashAlg::Sha512), "rsa-sha2-512"),
                        (Some(russh::keys::HashAlg::Sha256), "rsa-sha2-256"),
                        (None, "ssh-rsa (legacy)"),
                    ]
                } else {
                    vec![(None, "standard")]
                };

            for (hash_alg, alg_name) in hash_candidates {
                logs.push(
                    LogLine::info("key.trying_algorithm")
                        .role(role)
                        .with("algorithm", alg_name),
                );
                let key_with_alg = PrivateKeyWithHashAlg::new(key_arc.clone(), hash_alg);

                match handle.authenticate_publickey(username, key_with_alg).await {
                    Ok(res) if res.success() => {
                        logs.push(
                            LogLine::ok("key.accepted")
                                .role(role)
                                .with("algorithm", alg_name),
                        );
                        authenticated = true;
                        break;
                    }
                    Ok(_) => {
                        logs.push(
                            LogLine::warn("key.algorithm_rejected")
                                .role(role)
                                .with("algorithm", alg_name),
                        );
                    }
                    Err(e) => {
                        logs.push(
                            LogLine::warn("key.algorithm_error")
                                .role(role)
                                .with("algorithm", alg_name)
                                .with("detail", e),
                        );
                    }
                }
            }

            if !authenticated {
                return Err(fail(
                    logs,
                    Some(role),
                    AppError::Auth(
                        coded(
                            "auth.key_rejected",
                            format!(
                                "The SSH server ({role}) rejected the public key for every algorithm (SSH_MSG_USERAUTH_FAILURE)"
                            ),
                        )
                        .with("role", role),
                    ),
                ));
            }
        } else if let Some(pwd) = req.password.filter(|p| !p.is_empty()) {
            logs.push(LogLine::info("password.method").role(role));
            match handle.authenticate_password(username, pwd).await {
                Ok(res) if res.success() => {
                    logs.push(LogLine::ok("password.accepted").role(role));
                }
                Ok(_) => {
                    return Err(fail(
                        logs,
                        Some(role),
                        AppError::Auth(
                            coded(
                                "auth.password_rejected",
                                format!("Wrong username or password on {role}"),
                            )
                            .with("role", role),
                        ),
                    ));
                }
                Err(e) => {
                    return Err(fail(
                        logs,
                        Some(role),
                        AppError::Auth(
                            coded(
                                "auth.failed",
                                format!("Authentication error on {role}: {e}"),
                            )
                            .with("role", role)
                            .with("detail", e),
                        ),
                    ));
                }
            }
        } else {
            // Same order as OpenSSH: agent identities first, then the default key files.
            if Self::try_agent_auth(handle, username, req.agent_socket, None, role, true, logs)
                .await
                == AgentAuthOutcome::Accepted
            {
                return Ok(());
            }

            logs.push(LogLine::info("default_keys.searching").role(role));
            let mut authenticated = false;
            if let Some(home) = dirs::home_dir() {
                let default_keys = [home.join(".ssh/id_ed25519"), home.join(".ssh/id_rsa")];
                for key_p in default_keys {
                    let p_check = key_p.clone();
                    let exists = tokio::task::spawn_blocking(move || p_check.exists())
                        .await
                        .unwrap_or(false);
                    if exists {
                        logs.push(
                            LogLine::info("default_keys.trying")
                                .role(role)
                                .with("path", key_p.display()),
                        );
                        let p = key_p.clone();
                        let pass = passphrase.map(String::from);
                        let loaded = tokio::task::spawn_blocking(move || {
                            load_secret_key(&p, pass.as_deref())
                        })
                        .await
                        .ok()
                        .and_then(|res| res.ok());

                        if let Some(key) = loaded {
                            let key_arc = Arc::new(key);
                            let hash_candidates: Vec<Option<russh::keys::HashAlg>> =
                                if key_arc.algorithm().is_rsa() {
                                    vec![
                                        Some(russh::keys::HashAlg::Sha512),
                                        Some(russh::keys::HashAlg::Sha256),
                                        None,
                                    ]
                                } else {
                                    vec![None]
                                };

                            for hash_alg in hash_candidates {
                                let key_with_alg =
                                    PrivateKeyWithHashAlg::new(key_arc.clone(), hash_alg);
                                if let Ok(res) =
                                    handle.authenticate_publickey(username, key_with_alg).await
                                {
                                    if res.success() {
                                        logs.push(
                                            LogLine::ok("default_keys.accepted")
                                                .role(role)
                                                .with("path", key_p.display()),
                                        );
                                        authenticated = true;
                                        break;
                                    }
                                }
                            }
                            if authenticated {
                                break;
                            }
                        }
                    }
                }
            }

            if !authenticated {
                return Err(fail(
                    logs,
                    Some(role),
                    AppError::Auth(
                        coded(
                            "auth.no_credentials",
                            format!("No valid password or SSH key provided for {role}"),
                        )
                        .with("role", role),
                    ),
                ));
            }
        }

        Ok(())
    }

    async fn persist_host_key(
        key_status: Arc<tokio::sync::Mutex<Option<HostKeyStatus>>>,
        host: &str,
        port: u16,
        role: Role,
        logs: &mut Logs,
    ) -> Result<(), (AppError, Logs)> {
        let recorded_status = key_status.lock().await.clone();
        // (result of the known_hosts write, line logged on success)
        let (write_res, success_line) = match recorded_status {
            Some(HostKeyStatus::PendingEnrollment(ref pubkey)) => {
                let host_s = host.to_string();
                let pubkey_clone = pubkey.clone();
                let _lock = KNOWN_HOSTS_LOCK.lock().await;
                let res = tokio::task::spawn_blocking(move || {
                    russh::keys::known_hosts::learn_known_hosts(&host_s, port, &pubkey_clone)
                        .map_err(|e| e.to_string())
                })
                .await;
                (res, LogLine::ok("host_key.saved"))
            }
            Some(HostKeyStatus::PendingReplacement { ref pubkey, line }) => {
                let host_s = host.to_string();
                let pubkey_clone = pubkey.clone();
                let _lock = KNOWN_HOSTS_LOCK.lock().await;
                let res = tokio::task::spawn_blocking(move || {
                    replace_known_hosts_entry_atomic(&host_s, port, &pubkey_clone, Some(line))
                        .map_err(|e| e.to_string())
                })
                .await;
                (res, LogLine::ok("host_key.replaced"))
            }
            _ => return Ok(()),
        };

        let detail = match write_res {
            Ok(Ok(())) => {
                *key_status.lock().await = Some(HostKeyStatus::Learned);
                logs.push(success_line.role(role));
                return Ok(());
            }
            Ok(Err(e)) => e,
            Err(e) => format!("task failed: {e}"),
        };
        Err(fail(
            logs,
            Some(role),
            AppError::Io(
                coded(
                    "ssh.known_hosts_write_failed",
                    format!("Cannot write the {role} host key to ~/.ssh/known_hosts: {detail}"),
                )
                .with("role", role)
                .with("detail", detail),
            ),
        ))
    }

    pub async fn connect_with_logs_and_prompt(
        config: SftpConnectConfig,
        prompt_handler: Option<Arc<dyn HostKeyPromptHandler + Send + Sync>>,
    ) -> Result<(Self, Logs), (AppError, Logs)> {
        let mut logs = Logs::new();

        logs.push(LogLine::info("sftp.start"));
        logs.push(
            LogLine::info("sftp.final_target")
                .with("addr", format!("{}:{}", config.host, config.port)),
        );
        logs.push(LogLine::info("sftp.ssh_user").with("user", &config.username));

        let ssh_config = Arc::new(client::Config {
            inactivity_timeout: None,
            keepalive_interval: Some(Duration::from_secs(30)),
            keepalive_max: 3,
            window_size: SSH_WINDOW_SIZE,
            ..Default::default()
        });

        let proxy_opt = config.proxy.clone().filter(|p| p.enabled);
        let bastion_opt = config.bastion.clone().filter(|b| b.enabled);

        // Both hosts are written into ~/.ssh/known_hosts once their key is accepted.
        let bastion_host = bastion_opt.as_ref().and_then(|b| b.host.as_deref());
        for (role, host) in [
            (Role::Target, Some(config.host.as_str())),
            (Role::Bastion, bastion_host.filter(|h| !h.trim().is_empty())),
        ] {
            if let Some(host) = host {
                if let Err(err) = validate_ssh_host(host) {
                    return Err(fail(&mut logs, Some(role), err));
                }
            }
        }
        let bastion_user = bastion_opt.as_ref().and_then(|b| b.username.as_deref());
        for (role, user) in [
            (Role::Target, Some(config.username.as_str())),
            (Role::Bastion, bastion_user),
        ] {
            if let Some(user) = user {
                if let Err(err) = validate_ssh_username(user) {
                    return Err(fail(&mut logs, Some(role), err));
                }
            }
        }

        // First network hop: the bastion when enabled, the final target otherwise.
        let (initial_host, initial_port, initial_role) = if let Some(ref bastion) = bastion_opt {
            let Some(b_host) = bastion.host.as_deref().filter(|h| !h.trim().is_empty()) else {
                return Err(fail(
                    &mut logs,
                    None,
                    AppError::Config(coded(
                        "config.bastion_host_required",
                        "The bastion host address is required.",
                    )),
                ));
            };
            let b_port = bastion.port.unwrap_or(22);
            (b_host.to_string(), b_port, Role::Bastion)
        } else {
            (config.host.clone(), config.port, Role::Target)
        };

        // 1. Initial TCP stream (direct or through a proxy)
        let tcp_stream = if let Some(ref proxy) = proxy_opt {
            let p_type = proxy.proxy_type.as_deref().unwrap_or("socks5");
            let p_host = proxy.host.as_deref().unwrap_or("");
            let p_port = proxy
                .port
                .unwrap_or(if p_type == "http" { 8080 } else { 1080 });
            let p_display_addr = crate::sftp::proxy::format_host_port(p_host, p_port);
            let target_display_addr =
                crate::sftp::proxy::format_host_port(&initial_host, initial_port);
            logs.push(
                LogLine::info("proxy.connecting")
                    .with("type", p_type)
                    .with("proxy", &p_display_addr)
                    .with("role", initial_role)
                    .with("addr", &target_display_addr),
            );

            match tokio::time::timeout(
                Duration::from_secs(15),
                crate::sftp::proxy::connect_via_proxy(proxy, &initial_host, initial_port),
            )
            .await
            {
                Ok(Ok(s)) => {
                    logs.push(
                        LogLine::ok("proxy.established")
                            .with("type", p_type)
                            .with("role", initial_role)
                            .with("addr", &target_display_addr),
                    );
                    s
                }
                Ok(Err(e)) => return Err(fail(&mut logs, None, e)),
                Err(_) => {
                    return Err(fail(
                        &mut logs,
                        None,
                        AppError::Io(
                            coded(
                                "proxy.connect_timeout",
                                format!("Timeout (15s) while connecting to proxy {p_display_addr}"),
                            )
                            .with("addr", &p_display_addr),
                        ),
                    ));
                }
            }
        } else {
            let addr = crate::sftp::proxy::format_host_port(&initial_host, initial_port);
            logs.push(
                LogLine::info("tcp.connecting")
                    .with("role", initial_role)
                    .with("addr", &addr),
            );
            match tokio::time::timeout(
                Duration::from_secs(15),
                tokio::net::TcpStream::connect(&addr),
            )
            .await
            {
                Ok(Ok(s)) => {
                    logs.push(LogLine::ok("tcp.connected").with("addr", &addr));
                    s
                }
                Ok(Err(e)) => {
                    return Err(fail(
                        &mut logs,
                        None,
                        AppError::Io(
                            coded(
                                "net.connect_failed",
                                format!("Network connection to {addr} failed: {e}"),
                            )
                            .with("addr", addr)
                            .with("detail", e),
                        ),
                    ));
                }
                Err(_) => {
                    return Err(fail(
                        &mut logs,
                        None,
                        AppError::Io(
                            coded(
                                "net.connect_timeout",
                                format!("Timeout (15s) during network connection to {addr}"),
                            )
                            .with("addr", addr),
                        ),
                    ));
                }
            }
        };

        // 2. SSH hop through the bastion (when enabled)
        let (target_stream, bastion_handle_opt) = if let Some(ref bastion) = bastion_opt {
            logs.push(
                LogLine::info("bastion.negotiating")
                    .with("addr", format!("{initial_host}:{initial_port}")),
            );

            let (mut b_handle, b_key_status) = Self::connect_ssh_over_stream(
                SshStream::tcp(tcp_stream),
                &initial_host,
                initial_port,
                Arc::clone(&ssh_config),
                prompt_handler.clone(),
                Role::Bastion,
                &mut logs,
            )
            .await?;

            let b_username = bastion
                .username
                .as_deref()
                .filter(|u| !u.trim().is_empty())
                .unwrap_or(&config.username);

            Self::authenticate_session(
                &mut b_handle,
                &AuthRequest {
                    username: b_username,
                    auth_type: bastion.auth_type.as_deref(),
                    key_path: bastion.key_path.as_deref(),
                    passphrase: bastion.passphrase.as_deref(),
                    password: bastion.password.as_deref(),
                    agent_socket: bastion.agent_socket.as_deref(),
                },
                Role::Bastion,
                &mut logs,
            )
            .await?;

            Self::persist_host_key(
                b_key_status,
                &initial_host,
                initial_port,
                Role::Bastion,
                &mut logs,
            )
            .await?;

            let target_addr = format!("{}:{}", config.host, config.port);
            logs.push(LogLine::info("bastion.tunnel_opening").with("addr", &target_addr));

            let channel_fut = b_handle.channel_open_direct_tcpip(
                &config.host,
                config.port as u32,
                "127.0.0.1",
                0,
            );
            let direct_channel = match tokio::time::timeout(Duration::from_secs(15), channel_fut)
                .await
            {
                Ok(Ok(c)) => {
                    logs.push(LogLine::ok("bastion.tunnel_opened"));
                    c
                }
                Ok(Err(e)) => {
                    return Err(fail(
                        &mut logs,
                        Some(Role::Bastion),
                        AppError::Ssh(
                            coded(
                                "ssh.bastion_tunnel_refused",
                                format!(
                                    "The bastion refused the direct-tcpip tunnel to {target_addr}: {e}"
                                ),
                            )
                            .with("target", &target_addr)
                            .with("detail", e),
                        ),
                    ));
                }
                Err(_) => {
                    return Err(fail(
                        &mut logs,
                        Some(Role::Bastion),
                        AppError::Io(
                            coded(
                                "ssh.bastion_tunnel_timeout",
                                format!(
                                    "Timeout (15s) while opening the bastion direct-tcpip tunnel to {target_addr}"
                                ),
                            )
                            .with("target", &target_addr),
                        ),
                    ));
                }
            };

            let stream = SshStream::Channel(direct_channel.into_stream());
            (stream, Some(b_handle))
        } else {
            (SshStream::tcp(tcp_stream), None)
        };

        // 3. SSH negotiation with the target server
        logs.push(
            LogLine::info("target.negotiating")
                .with("addr", format!("{}:{}", config.host, config.port)),
        );

        let (mut handle, key_status) = Self::connect_ssh_over_stream(
            target_stream,
            &config.host,
            config.port,
            Arc::clone(&ssh_config),
            prompt_handler,
            Role::Target,
            &mut logs,
        )
        .await?;

        Self::authenticate_session(
            &mut handle,
            &AuthRequest {
                username: &config.username,
                auth_type: config.auth_type.as_deref(),
                key_path: config.key_path.as_deref(),
                passphrase: config.passphrase.as_deref(),
                password: config.password.as_deref(),
                agent_socket: config.agent_socket.as_deref(),
            },
            Role::Target,
            &mut logs,
        )
        .await?;

        // 4. SFTP channel
        let sftp_session =
            Self::open_sftp_session(&handle, config.use_sudo, false, &mut logs).await?;

        // Persist the approved target host key once the session works.
        Self::persist_host_key(
            key_status.clone(),
            &config.host,
            config.port,
            Role::Target,
            &mut logs,
        )
        .await?;

        let sudo_capability = if config.use_sudo {
            SudoCapability::Passwordless
        } else {
            Self::probe_sudo_capability(&handle).await
        };

        let final_status = key_status.lock().await.clone();
        Ok((
            Self {
                session: sftp_session,
                transfer_session: tokio::sync::OnceCell::new(),
                handle,
                _bastion_handle: bastion_handle_opt,
                username: config.username,
                identities: tokio::sync::RwLock::new(None),
                host_key_status: final_status,
                is_elevated: config.use_sudo,
                sudo_capability,
            },
            logs,
        ))
    }

    /// Opens a channel on the SSH connection and starts SFTP on it, through sudo if asked.
    /// `transfers` tells the channel of the transfers from the one of the navigation.
    async fn open_sftp_session(
        handle: &Handle<SshHandler>,
        use_sudo: bool,
        transfers: bool,
        logs: &mut Logs,
    ) -> Result<SftpSession, (AppError, Logs)> {
        logs.push(LogLine::info("sftp.opening_channel"));
        let channel = match handle.channel_open_session().await {
            Ok(c) => c,
            Err(e) => {
                return Err(fail(
                    logs,
                    None,
                    AppError::Sftp(
                        coded(
                            "ssh.channel_open_failed",
                            format!("Cannot open the SSH channel: {e}"),
                        )
                        .with("detail", e),
                    ),
                ));
            }
        };

        if use_sudo {
            logs.push(LogLine::warn("sftp.sudo_mode"));
            let sudo_cmd = "sudo -n sh -c 'for p in /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/sftp-server; do [ -x \"$p\" ] && exec \"$p\"; done; exec sftp-server'";
            match channel.exec(true, sudo_cmd).await {
                Ok(_) => {
                    logs.push(LogLine::ok("sftp.sudo_started"));
                }
                Err(e) => {
                    return Err(fail(
                        logs,
                        None,
                        AppError::Sftp(
                            coded(
                                "sftp.sudo_exec_refused",
                                format!("The SSH server refused to run sudo sftp-server: {e}"),
                            )
                            .with("detail", e),
                        ),
                    ));
                }
            }

            match start_sftp(channel, transfers).await {
                Ok(s) => {
                    logs.push(LogLine::ok("sftp.sudo_ready"));
                    Ok(s)
                }
                Err(e) => {
                    Err(fail(
                        logs,
                        None,
                        AppError::Sftp(
                            coded(
                                "sftp.sudo_init_failed",
                                format!(
                                    "SFTP initialization under sudo failed (check sudo / NOPASSWD rights): {e}"
                                ),
                            )
                            .with("detail", e),
                        ),
                    ))
                }
            }
        } else {
            match channel.request_subsystem(true, "sftp").await {
                Ok(_) => {
                    logs.push(LogLine::ok("sftp.subsystem_accepted"));
                }
                Err(e) => {
                    let err = AppError::Sftp(
                        coded(
                            "sftp.subsystem_refused",
                            format!("The server refused the SFTP subsystem: {e}"),
                        )
                        .with("detail", e),
                    );
                    logs.push(LogLine::error(&err));
                    logs.push(LogLine::hint("sftp.hint_subsystem"));
                    return Err((err, logs.clone()));
                }
            }

            match start_sftp(channel, transfers).await {
                Ok(s) => {
                    logs.push(LogLine::ok("sftp.ready"));
                    Ok(s)
                }
                Err(e) => Err(fail(
                    logs,
                    None,
                    AppError::Sftp(
                        coded(
                            "sftp.init_failed",
                            format!("SFTP protocol initialization failed: {e}"),
                        )
                        .with("detail", e),
                    ),
                )),
            }
        }
    }

    /// Session that carries the data of the transfers: a channel of its own, or the navigation
    /// session when the server does not allow a second channel.
    async fn transfer_session(&self) -> &SftpSession {
        self.transfer_session
            .get_or_init(|| async {
                let mut logs = Logs::new();
                let opening =
                    Self::open_sftp_session(&self.handle, self.is_elevated, true, &mut logs);
                match tokio::time::timeout(TRANSFER_CHANNEL_TIMEOUT, opening).await {
                    Ok(Ok(session)) => Some(session),
                    Ok(Err((err, _))) => {
                        log::info!(
                            "No second SFTP channel, transfers share the navigation one: {}",
                            crate::redact::error_text(&err)
                        );
                        None
                    }
                    Err(_) => {
                        log::info!(
                            "No second SFTP channel (timeout), transfers share the navigation one"
                        );
                        None
                    }
                }
            })
            .await
            .as_ref()
            .unwrap_or(&self.session)
    }

    /// Whether the transfers have their own SFTP channel. `false` before the first transfer.
    pub fn has_transfer_channel(&self) -> bool {
        matches!(self.transfer_session.get(), Some(Some(_)))
    }

    pub async fn get_or_load_identities(&self) -> UserGroupMaps {
        // Fast path: if already cached and complete, return immediately
        {
            let reader = self.identities.read().await;
            if let Some(ref maps) = *reader {
                if maps.is_complete {
                    return maps.clone();
                }
            }
        }

        // Slow path: acquire write lock and reload/retry
        let mut writer = self.identities.write().await;
        if let Some(ref maps) = *writer {
            if maps.is_complete {
                return maps.clone();
            }
        }

        let maps = Self::load_system_identities(&self.session, &self.username).await;
        *writer = Some(maps.clone());
        maps
    }

    pub async fn resolve_identity_str_to_id(
        &self,
        name_or_id: &str,
        is_group: bool,
    ) -> Result<u32, AppError> {
        let trimmed = name_or_id.trim();
        if let Ok(id) = trimmed.parse::<u32>() {
            return Ok(id);
        }

        let identities = self.get_or_load_identities().await;
        if is_group {
            identities
                .groups
                .iter()
                .find(|(_, name)| name.as_str() == trimmed)
                .map(|(gid, _)| *gid)
                .ok_or_else(|| {
                    AppError::NotFound(
                        coded(
                            "remote.group_not_found",
                            format!("Remote group '{trimmed}' not found"),
                        )
                        .with("name", trimmed),
                    )
                })
        } else {
            identities
                .users
                .iter()
                .find(|(_, name)| name.as_str() == trimmed)
                .map(|(uid, _)| *uid)
                .ok_or_else(|| {
                    AppError::NotFound(
                        coded(
                            "remote.user_not_found",
                            format!("Remote user '{trimmed}' not found"),
                        )
                        .with("name", trimmed),
                    )
                })
        }
    }

    async fn load_system_identities(
        session: &SftpSession,
        current_username: &str,
    ) -> UserGroupMaps {
        let mut users = HashMap::new();
        let mut groups = HashMap::new();

        // 0 is root on Unix/Linux systems
        users.insert(0, "root".to_string());
        groups.insert(0, "root".to_string());

        // 1. Try to read /etc/passwd (up to 4MB, 1500ms timeout)
        let passwd_res = tokio::time::timeout(
            Duration::from_millis(1500),
            read_remote_text_file(session, "/etc/passwd", 4 * 1024 * 1024),
        )
        .await;

        let (passwd_opt, passwd_ok) = match passwd_res {
            Ok(Some(res)) if !res.truncated => (Some(res.content), true),
            Ok(Some(res)) => (Some(res.content), false), // truncated
            _ => (None, false),                          // timed out or error
        };

        let mut current_uid = None;
        let mut current_gid = None;

        if let Some(ref content) = passwd_opt {
            let parsed = parse_passwd(content, current_username);
            current_uid = parsed.current_uid;
            current_gid = parsed.current_gid;
            users.extend(parsed.users);
        }

        // 2. Try to read /etc/group (up to 4MB, 1500ms timeout)
        let group_res = tokio::time::timeout(
            Duration::from_millis(1500),
            read_remote_text_file(session, "/etc/group", 4 * 1024 * 1024),
        )
        .await;

        let (group_opt, group_ok) = match group_res {
            Ok(Some(res)) if !res.truncated => (Some(res.content), true),
            Ok(Some(res)) => (Some(res.content), false), // truncated
            _ => (None, false),                          // timed out or error
        };

        if let Some(ref content) = group_opt {
            groups.extend(parse_group(content));
        }

        // Complete if both files were successfully read without truncation
        let is_complete = passwd_ok && group_ok;

        UserGroupMaps {
            users,
            groups,
            current_uid,
            current_gid,
            is_complete,
        }
    }

    pub(crate) fn tmp_upload_path(remote_path: &str, transfer_id: &str) -> String {
        Self::tmp_upload_path_with_nonce(remote_path, transfer_id, fastrand::u64(..))
    }

    pub(crate) fn tmp_upload_path_with_nonce(
        remote_path: &str,
        transfer_id: &str,
        nonce: u64,
    ) -> String {
        let safe_id: String = transfer_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(24)
            .collect();
        let id = if safe_id.is_empty() {
            "tmp".to_string()
        } else {
            safe_id
        };
        let tmp_name = format!(".orbit-tmp-{id}-{nonce:016x}");
        match remote_path.rfind('/') {
            Some(idx) => {
                let parent = &remote_path[..idx];
                if parent.is_empty() {
                    format!("/{tmp_name}")
                } else {
                    format!("{parent}/{tmp_name}")
                }
            }
            None => tmp_name,
        }
    }

    /// Reopens the remote temporary file left by an interrupted upload.
    ///
    /// Returns the temporary path, its handle positioned at the resume offset and that offset,
    /// or `None` when the point cannot be used (other paths, local file modified, temporary
    /// file gone): the upload then starts over. An error means the server could not be
    /// reached; the point is then kept on the handle for the next attempt.
    async fn resume_upload(
        &self,
        session: &SftpSession,
        point: ResumePoint,
        local_path: &std::path::Path,
        remote_path: &str,
        source: &LocalFileStamp,
        transfer: &mut TransferHandle,
    ) -> Result<Option<ResumedUpload>, AppError> {
        let ResumePoint::SftpUpload {
            local_path: lp,
            remote_path: rp,
            tmp_path,
            offset: sent,
            source: src,
        } = &point
        else {
            return Ok(None);
        };
        if lp.as_path() != local_path || rp != remote_path || !src.matches(source) {
            let _ = session.remove_file(tmp_path).await;
            return Ok(None);
        }

        let tmp_meta = match session.metadata(tmp_path.as_str()).await {
            Ok(meta) if meta.is_regular() => meta,
            Ok(_) => return Ok(None),
            Err(e) if is_no_such_file(&e) => return Ok(None),
            Err(e) => {
                let err = sftp_err("Cannot stat temporary file", tmp_path, e);
                transfer.save_resume_point(point);
                return Err(err);
            }
        };
        let offset = upload_resume_offset(tmp_meta.size.unwrap_or(0), *sent);

        let opened = session
            .open_with_flags(tmp_path.as_str(), russh_sftp::protocol::OpenFlags::WRITE)
            .await;
        let mut remote_file = match opened {
            Ok(file) => file,
            Err(e) if is_no_such_file(&e) => return Ok(None),
            Err(e) => {
                let tmp_path = tmp_path.clone();
                let cause =
                    ErrorDetail::from(sftp_err("Cannot reopen temporary file", &tmp_path, e));
                return self
                    .reject_resume_tmp(session, point, &tmp_path, transfer, cause)
                    .await;
            }
        };
        if let Err(e) = remote_file.seek(std::io::SeekFrom::Start(offset)).await {
            drop(remote_file);
            let tmp_path = tmp_path.clone();
            let cause = ErrorDetail::from(sftp_err("Cannot seek temporary file", &tmp_path, e));
            return self
                .reject_resume_tmp(session, point, &tmp_path, transfer, cause)
                .await;
        }
        Ok(Some((tmp_path.clone(), remote_file, offset)))
    }

    /// Handles a temporary file that could not be reopened for resuming. While the server
    /// still answers, the file is unusable: it is deleted and the upload starts over. When the
    /// connection is lost, the point is kept on the handle for the next attempt.
    async fn reject_resume_tmp(
        &self,
        session: &SftpSession,
        point: ResumePoint,
        tmp_path: &str,
        transfer: &mut TransferHandle,
        cause: ErrorDetail,
    ) -> Result<Option<ResumedUpload>, AppError> {
        if self.health_check().await {
            let _ = session.remove_file(tmp_path).await;
            return Ok(None);
        }
        transfer.save_resume_point(point);
        Err(AppError::Sftp(cause))
    }

    async fn stream_upload(
        &self,
        local_file: &mut tokio::fs::File,
        mut remote_file: russh_sftp::client::fs::File,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        let mut buffer = vec![0u8; TRANSFER_CHUNK_SIZE];
        loop {
            transfer.checkpoint().await?;

            let n = local_file.read(&mut buffer).await.map_err(|e| {
                AppError::Io(
                    coded(
                        "transfer.stream_failed",
                        format!("Error reading local file: {e}"),
                    )
                    .with("detail", e),
                )
            })?;
            if n == 0 {
                break;
            }

            transfer
                .guard(async {
                    remote_file.write_all(&buffer[..n]).await.map_err(|e| {
                        AppError::Sftp(
                            coded(
                                "transfer.stream_failed",
                                format!("Error writing to SFTP: {e}"),
                            )
                            .with("detail", e),
                        )
                    })
                })
                .await?;

            transfer.advance(n as u64);
        }

        transfer
            .guard(async {
                remote_file.close().await.map_err(|e| {
                    AppError::Sftp(
                        coded(
                            "transfer.stream_failed",
                            format!("Error closing remote file: {e}"),
                        )
                        .with("detail", e),
                    )
                })
            })
            .await
    }
}

struct RemoteTextResult {
    content: String,
    truncated: bool,
}

async fn read_remote_text_file(
    session: &SftpSession,
    path: &str,
    max_bytes: usize,
) -> Option<RemoteTextResult> {
    let mut file = session.open(path).await.ok()?;
    let mut content = Vec::new();
    let mut buf = [0u8; 8192];
    let mut truncated = false;

    loop {
        match file.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                if content.len() + n > max_bytes {
                    let remaining = max_bytes.saturating_sub(content.len());
                    content.extend_from_slice(&buf[..remaining]);
                    truncated = true;
                    break;
                } else {
                    content.extend_from_slice(&buf[..n]);
                }
            }
            Err(_) => return None,
        }
    }

    let text = String::from_utf8_lossy(&content).into_owned();
    Some(RemoteTextResult {
        content: text,
        truncated,
    })
}

#[derive(Debug, Clone, Default)]
pub struct PasswdInfo {
    pub users: HashMap<u32, String>,
    pub current_uid: Option<u32>,
    pub current_gid: Option<u32>,
}

pub fn parse_passwd(content: &str, current_username: &str) -> PasswdInfo {
    let mut users = HashMap::new();
    let mut current_uid = None;
    let mut current_gid = None;

    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = line.split(':').collect();
        if parts.len() >= 3 {
            let name = parts[0].trim();
            if let Ok(uid) = parts[2].trim().parse::<u32>() {
                if name == current_username {
                    current_uid = Some(uid);
                    if parts.len() >= 4 {
                        if let Ok(gid) = parts[3].trim().parse::<u32>() {
                            current_gid = Some(gid);
                        }
                    }
                }
                users.insert(uid, name.to_string());
            }
        }
    }

    PasswdInfo {
        users,
        current_uid,
        current_gid,
    }
}

pub fn parse_group(content: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = line.split(':').collect();
        if parts.len() >= 3 {
            let name = parts[0].trim();
            if let Ok(gid) = parts[2].trim().parse::<u32>() {
                map.insert(gid, name.to_string());
            }
        }
    }
    map
}

pub fn resolve_identity(
    id: Option<u32>,
    cache: &HashMap<u32, String>,
    current_id: Option<u32>,
    current_name: &str,
) -> Option<String> {
    id.map(|val| {
        if let Some(name) = cache.get(&val) {
            name.clone()
        } else if Some(val) == current_id {
            current_name.to_string()
        } else {
            val.to_string()
        }
    })
}

fn format_permissions(mode: Option<u32>, is_dir: bool) -> String {
    if let Some(m) = mode {
        let r_usr = if m & 0o400 != 0 { 'r' } else { '-' };
        let w_usr = if m & 0o200 != 0 { 'w' } else { '-' };
        let x_usr = if m & 0o4000 != 0 {
            if m & 0o100 != 0 { 's' } else { 'S' }
        } else if m & 0o100 != 0 {
            'x'
        } else {
            '-'
        };
        let r_grp = if m & 0o040 != 0 { 'r' } else { '-' };
        let w_grp = if m & 0o020 != 0 { 'w' } else { '-' };
        let x_grp = if m & 0o2000 != 0 {
            if m & 0o010 != 0 { 's' } else { 'S' }
        } else if m & 0o010 != 0 {
            'x'
        } else {
            '-'
        };
        let r_oth = if m & 0o004 != 0 { 'r' } else { '-' };
        let w_oth = if m & 0o002 != 0 { 'w' } else { '-' };
        let x_oth = if m & 0o1000 != 0 {
            if m & 0o001 != 0 { 't' } else { 'T' }
        } else if m & 0o001 != 0 {
            'x'
        } else {
            '-'
        };
        format!(
            "{}{}{}{}{}{}{}{}{}",
            r_usr, w_usr, x_usr, r_grp, w_grp, x_grp, r_oth, w_oth, x_oth
        )
    } else if is_dir {
        "rwxr-xr-x".to_string()
    } else {
        "rw-r--r--".to_string()
    }
}

fn format_mtime(mtime: Option<u32>) -> String {
    // Unknown mtime: let the UI show a placeholder instead of a fake "now".
    mtime
        .map(|t| rfc3339_from_secs(i64::from(t)))
        .unwrap_or_default()
}

/// Valide qu'un chemin distant SFTP est sécurisé (protection anti-Directory-Traversal).
/// Rejette les octets nuls et tout composant '..' qui tenterait de s'échapper de l'arborescence autorisée.
pub fn validate_path_safety(path: &str) -> Result<(), AppError> {
    if path.contains('\0') {
        return Err(AppError::InvalidPath(
            coded(
                "fs.unsafe_path",
                format!("Unsafe path (null byte): {path:?}"),
            )
            .with("path", path.replace('\0', "\\0")),
        ));
    }

    let normalized = path.replace('\\', "/");
    for segment in normalized.split('/') {
        if segment == ".." {
            return Err(AppError::InvalidPath(
                coded(
                    "fs.unsafe_path",
                    format!("Unsafe path ('..' component): {path}"),
                )
                .with("path", path),
            ));
        }
    }

    Ok(())
}

/// Valide qu'un chemin de fichier local ne contient aucun composant de type ParentDir ('..').
pub fn validate_local_path_safety(path: &std::path::Path) -> Result<(), AppError> {
    for component in path.components() {
        if let std::path::Component::ParentDir = component {
            return Err(AppError::InvalidPath(
                coded(
                    "fs.unsafe_path",
                    format!("Unsafe local path ('..' component): {}", path.display()),
                )
                .with("path", path.display()),
            ));
        }
    }
    Ok(())
}

async fn remove_dir_all_sftp(session: &SftpSession, path: &str) -> Result<(), AppError> {
    validate_path_safety(path)?;
    let read_dir = session
        .read_dir(path)
        .await
        .map_err(|e| sftp_err("Failed to read directory for deletion", path, e))?;

    for entry in read_dir {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        validate_path_safety(&name)?;

        let child_path = if path.ends_with('/') {
            format!("{path}{name}")
        } else {
            format!("{path}/{name}")
        };

        let file_type = entry.file_type();
        if file_type.is_symlink() {
            // Never follow symlinks when deleting! A symlink (even to a directory) is removed with remove_file.
            session
                .remove_file(&child_path)
                .await
                .map_err(|e| sftp_err("Failed to remove symlink", &child_path, e))?;
        } else if file_type.is_dir() {
            Box::pin(remove_dir_all_sftp(session, &child_path)).await?;
        } else {
            session
                .remove_file(&child_path)
                .await
                .map_err(|e| sftp_err("Failed to remove file", &child_path, e))?;
        }
    }

    session
        .remove_dir(path)
        .await
        .map_err(|e| sftp_err("Failed to remove directory", path, e))?;

    Ok(())
}

fn sftp_err(action: &str, path: &str, e: impl std::fmt::Display) -> AppError {
    let msg = e.to_string();
    if msg.to_lowercase().contains("permission denied") {
        AppError::PermissionDenied(
            coded(
                "sftp.permission_denied",
                format!("Permission denied: {action} '{path}'"),
            )
            .with("path", path),
        )
    } else {
        AppError::Sftp(
            coded("sftp.operation_failed", format!("{action} '{path}': {msg}"))
                .with("path", path)
                .with("detail", msg),
        )
    }
}

/// Copies one regular file through the SFTP channel (the protocol has no server-side copy).
/// The destination is created exclusively and receives the source permissions.
async fn copy_file_sftp(session: &SftpSession, src: &str, dst: &str) -> Result<(), AppError> {
    let mode = session
        .metadata(src)
        .await
        .map_err(|e| sftp_err("Cannot read the metadata of", src, e))?
        .permissions
        .map(|m| m & 0o7777);
    let mut reader = session
        .open(src)
        .await
        .map_err(|e| sftp_err("Cannot open", src, e))?;
    // Create the destination with the source mode right away: the server's umask can only
    // remove bits, so the copy is never more accessible than its source, even transiently.
    let mut create_attrs = russh_sftp::protocol::FileAttributes::empty();
    create_attrs.permissions = mode;
    let mut writer = session
        .open_with_flags_and_attributes(
            dst,
            russh_sftp::protocol::OpenFlags::CREATE
                | russh_sftp::protocol::OpenFlags::EXCLUDE
                | russh_sftp::protocol::OpenFlags::WRITE,
            create_attrs,
        )
        .await
        .map_err(|e| sftp_err("Cannot create", dst, e))?;

    let mut buffer = vec![0u8; TRANSFER_CHUNK_SIZE];
    loop {
        let n = reader
            .read(&mut buffer)
            .await
            .map_err(|e| sftp_err("Cannot read", src, e))?;
        if n == 0 {
            break;
        }
        writer
            .write_all(&buffer[..n])
            .await
            .map_err(|e| sftp_err("Cannot write", dst, e))?;
    }
    writer
        .shutdown()
        .await
        .map_err(|e| sftp_err("Cannot close", dst, e))?;

    if let Some(mode) = mode {
        // Restore bits the umask may have removed. Failing here is harmless: the file can
        // only be more restrictive than its source.
        let mut attrs = russh_sftp::protocol::FileAttributes::empty();
        attrs.permissions = Some(mode);
        let _ = session.set_metadata(dst, attrs).await;
    }
    Ok(())
}

/// Recreates the symlink `src` at `dst` without following it.
async fn copy_symlink_sftp(session: &SftpSession, src: &str, dst: &str) -> Result<(), AppError> {
    let target = session
        .read_link(src)
        .await
        .map_err(|e| sftp_err("Cannot read the link", src, e))?;
    // OpenSSH's sftp-server expects (target, link) — the reverse of the draft spec.
    session
        .symlink(&target, dst)
        .await
        .map_err(|e| sftp_err("Cannot create the link", dst, e))?;
    Ok(())
}

/// Recursive copy of a directory tree. Symlinks are recreated, never followed.
async fn copy_dir_sftp(session: &SftpSession, src: &str, dst: &str) -> Result<(), AppError> {
    let mode = session
        .metadata(src)
        .await
        .map_err(|e| sftp_err("Cannot read the metadata of", src, e))?
        .permissions
        .map(|m| m & 0o7777);
    session
        .create_dir(dst)
        .await
        .map_err(|e| sftp_err("Cannot create the folder", dst, e))?;
    if let Some(mode) = mode {
        // Apply the source mode before filling the folder (plus owner rwx so the children can
        // be written). `create_dir` takes no attributes, so a failure here would leave the
        // server's default mode, possibly wider than the source: report it.
        let mut attrs = russh_sftp::protocol::FileAttributes::empty();
        attrs.permissions = Some(mode | 0o700);
        session
            .set_metadata(dst, attrs)
            .await
            .map_err(|e| sftp_err("Cannot set the permissions of", dst, e))?;
    }

    let read_dir = session
        .read_dir(src)
        .await
        .map_err(|e| sftp_err("Cannot read the folder", src, e))?;
    for entry in read_dir {
        let name = entry.file_name();
        if name == "." || name == ".." || validate_path_safety(&name).is_err() || name.contains('/')
        {
            continue;
        }
        let child_src = crate::walk::join_remote(src, &name);
        let child_dst = crate::walk::join_remote(dst, &name);
        let file_type = entry.file_type();
        if file_type.is_symlink() {
            copy_symlink_sftp(session, &child_src, &child_dst).await?;
        } else if file_type.is_dir() {
            Box::pin(copy_dir_sftp(session, &child_src, &child_dst)).await?;
        } else {
            copy_file_sftp(session, &child_src, &child_dst).await?;
        }
    }

    if let Some(mode) = mode.filter(|m| m & 0o700 != 0o700) {
        // Drop the temporary owner bits; the folder is already no wider than its source.
        let mut attrs = russh_sftp::protocol::FileAttributes::empty();
        attrs.permissions = Some(mode);
        let _ = session.set_metadata(dst, attrs).await;
    }
    Ok(())
}

#[async_trait]
impl StorageProvider for SftpProvider {
    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, AppError> {
        validate_path_safety(path)?;
        let dir_path = if path.is_empty() { "/" } else { path };
        let read_dir = self.session.read_dir(dir_path).await.map_err(|e| {
            let err_str = e.to_string();
            if err_str.to_lowercase().contains("permission denied") {
                AppError::PermissionDenied(
                    coded(
                        "sftp.permission_denied",
                        format!("Permission denied: cannot access \'{dir_path}\'"),
                    )
                    .with("path", dir_path),
                )
            } else {
                sftp_err("Failed to list directory", dir_path, e)
            }
        })?;

        let identities = self.get_or_load_identities().await;

        let mut entries = Vec::new();
        for entry in read_dir {
            let name = entry.file_name();
            // Ignorer les pseudo-répertoires '.' et '..' et séparateurs
            if name == "." || name == ".." || name.contains('/') {
                continue;
            }
            // Prévenir les attaques de Directory Traversal dans les noms retournés
            if validate_path_safety(&name).is_err() {
                continue;
            }

            let is_dir = entry.file_type().is_dir();
            let meta = entry.metadata();
            let size = meta.size.unwrap_or(0);
            let permissions = format_permissions(meta.permissions, is_dir);
            let modified_at = format_mtime(meta.mtime);

            let owner = resolve_identity(
                meta.uid,
                &identities.users,
                identities.current_uid,
                &self.username,
            );
            let group = resolve_identity(
                meta.gid,
                &identities.groups,
                identities.current_gid,
                &self.username,
            );

            entries.push(FileEntry {
                name,
                path: entry.path(),
                is_dir,
                is_symlink: entry.file_type().is_symlink(),
                size,
                modified_at,
                permissions: Some(permissions),
                owner,
                group,
                etag: None,
            });
        }

        // Sort: directories first, then alphabetical
        entries.sort_by(|a, b| {
            if a.is_dir == b.is_dir {
                a.name.to_lowercase().cmp(&b.name.to_lowercase())
            } else if a.is_dir {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            }
        });

        Ok(entries)
    }

    async fn create_dir(&self, path: &str) -> Result<(), AppError> {
        validate_path_safety(path)?;
        self.session
            .create_dir(path)
            .await
            .map_err(|e| sftp_err("Failed to create directory", path, e))?;
        Ok(())
    }

    async fn delete(&self, path: &str, is_dir: bool) -> Result<(), AppError> {
        validate_path_safety(path)?;
        if is_dir {
            remove_dir_all_sftp(&self.session, path).await
        } else {
            self.session
                .remove_file(path)
                .await
                .map_err(|e| sftp_err("Failed to remove file", path, e))?;
            Ok(())
        }
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<(), AppError> {
        validate_path_safety(old_path)?;
        validate_path_safety(new_path)?;
        self.session
            .rename(old_path, new_path)
            .await
            .map_err(|e| sftp_err("Failed to rename", old_path, e))?;
        Ok(())
    }

    async fn create_file(&self, path: &str) -> Result<(), AppError> {
        validate_path_safety(path)?;
        let mut file = self
            .session
            .open_with_flags(
                path,
                russh_sftp::protocol::OpenFlags::CREATE
                    | russh_sftp::protocol::OpenFlags::EXCLUDE
                    | russh_sftp::protocol::OpenFlags::WRITE,
            )
            .await
            .map_err(|e| sftp_err("Cannot create the file", path, e))?;
        file.shutdown()
            .await
            .map_err(|e| sftp_err("Cannot close", path, e))?;
        Ok(())
    }

    async fn copy(&self, src: &str, dst: &str, is_dir: bool) -> Result<(), AppError> {
        validate_path_safety(src)?;
        validate_path_safety(dst)?;
        // The data goes through this computer, like a download and an upload.
        let session = self.transfer_session().await;
        if session.symlink_metadata(dst).await.is_ok() {
            return Err(AppError::InvalidPath(
                coded("fs.already_exists", format!("'{dst}' already exists")).with("path", dst),
            ));
        }
        let is_symlink = session
            .symlink_metadata(src)
            .await
            .map_err(|e| sftp_err("Cannot read the metadata of", src, e))?
            .is_symlink();
        if is_symlink {
            // Selected links are copied as links, like links found inside a folder.
            copy_symlink_sftp(session, src, dst).await
        } else if is_dir {
            if crate::walk::is_same_or_inside(src, dst) {
                return Err(AppError::InvalidPath(coded(
                    "fs.copy_into_itself",
                    "Cannot copy a folder into itself",
                )));
            }
            copy_dir_sftp(session, src, dst).await
        } else {
            copy_file_sftp(session, src, dst).await
        }
    }

    async fn read_preview(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, AppError> {
        validate_path_safety(path)?;
        let mut file = self
            .session
            .open(path)
            .await
            .map_err(|e| sftp_err("Failed to open file", path, e))?;

        // One read returns at most one SFTP packet (about 255 KiB): loop until the end.
        let mut buffer = vec![0u8; crate::provider::clamp_preview_len(max_bytes)];
        let mut filled = 0;
        while filled < buffer.len() {
            let n = file
                .read(&mut buffer[filled..])
                .await
                .map_err(|e| sftp_err("Failed to preview", path, e))?;
            if n == 0 {
                break;
            }
            filled += n;
        }

        buffer.truncate(filled);
        Ok(buffer)
    }

    async fn upload_file(
        &self,
        local_path: PathBuf,
        remote_path: String,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        validate_local_path_safety(&local_path)?;
        validate_path_safety(&remote_path)?;

        let mut local_file = tokio::fs::File::open(&local_path).await.map_err(|e| {
            AppError::Io(
                coded(
                    "transfer.local_read_failed",
                    format!("Cannot read the local file {}: {e}", local_path.display()),
                )
                .with("path", local_path.display())
                .with("detail", e),
            )
        })?;

        let local_meta = local_file.metadata().await.map_err(|e| {
            AppError::Io(
                coded(
                    "transfer.local_read_failed",
                    format!("Cannot read the local file {}: {e}", local_path.display()),
                )
                .with("path", local_path.display())
                .with("detail", e),
            )
        })?;
        let total_bytes = local_meta.len();
        let source = LocalFileStamp::of(&local_meta);

        let session = transfer
            .guard(async { Ok(self.transfer_session().await) })
            .await?;

        // Carry on in the temporary file of an interrupted attempt when possible.
        let resumed = match transfer.take_resume_from() {
            Some(point) => {
                self.resume_upload(session, point, &local_path, &remote_path, &source, transfer)
                    .await?
            }
            None => None,
        };

        // Check pre-existing destination metadata to preserve permissions upon atomic replace
        let dest_meta = session.metadata(&remote_path);

        let (existing_dest_meta, tmp_path, open_res, offset) = match resumed {
            Some((tmp_path, remote_file, offset)) => {
                (dest_meta.await.ok(), tmp_path, Ok(remote_file), offset)
            }
            None => {
                let tmp_path = Self::tmp_upload_path(&remote_path, transfer.id());
                // Attempt atomic upload via an unpredictable temporary file with exclusive open
                // (CREATE | EXCLUDE) to prevent symlink and pre-creation attacks.
                let open = session.open_with_flags(
                    &tmp_path,
                    russh_sftp::protocol::OpenFlags::CREATE
                        | russh_sftp::protocol::OpenFlags::EXCLUDE
                        | russh_sftp::protocol::OpenFlags::WRITE,
                );
                // Sent together: small files take one round trip less.
                let (dest_meta, open_res) = tokio::join!(dest_meta, open);
                (dest_meta.ok(), tmp_path, open_res, 0)
            }
        };

        if offset > 0 {
            local_file
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| {
                    AppError::Io(
                        coded(
                            "transfer.local_read_failed",
                            format!("Cannot read the local file {}: {e}", local_path.display()),
                        )
                        .with("path", local_path.display())
                        .with("detail", e),
                    )
                })?;
        }
        transfer.start_at(total_bytes, offset);

        match open_res {
            Ok(remote_file) => {
                let copy_result = self
                    .stream_upload(&mut local_file, remote_file, transfer)
                    .await;

                if let Err(err) = copy_result {
                    // The original target file is untouched. After a cancellation the temporary
                    // file is deleted; after a failure it is kept so a retry can resume it.
                    let sent = transfer.bytes_transferred();
                    if matches!(err, AppError::Cancelled(_)) || sent == 0 {
                        let _ = session.remove_file(&tmp_path).await;
                    } else {
                        transfer.save_resume_point(ResumePoint::SftpUpload {
                            local_path,
                            remote_path,
                            tmp_path,
                            offset: sent,
                            source,
                        });
                    }
                    return Err(err);
                }

                // Verify cancellation signal before promoting the temporary file
                if let Err(cancel_err) = transfer.checkpoint().await {
                    let _ = session.remove_file(&tmp_path).await;
                    return Err(cancel_err);
                }

                // Preserve existing destination permissions if destination is being overwritten
                if let Some(ref dest_meta) = existing_dest_meta {
                    let mut attrs = russh_sftp::protocol::FileAttributes::empty();
                    attrs.permissions = dest_meta.permissions;
                    let _ = session.set_metadata(&tmp_path, attrs).await;
                }

                // Atomically rename temporary file to target path
                let mut rename_result = session.rename(&tmp_path, &remote_path).await;
                if rename_result.is_err() && existing_dest_meta.is_some() {
                    // Some SFTP servers (draft-02 strict) reject rename if target exists.
                    // Safely move target to a backup path before renaming, restoring it if rename fails.
                    let backup_path = Self::tmp_upload_path(&remote_path, "bak");
                    if session.rename(&remote_path, &backup_path).await.is_ok() {
                        rename_result = session.rename(&tmp_path, &remote_path).await;
                        if rename_result.is_ok() {
                            let _ = session.remove_file(&backup_path).await;
                        } else {
                            // Restore original destination on failure
                            let _ = session.rename(&backup_path, &remote_path).await;
                        }
                    }
                }

                match rename_result {
                    Ok(_) => {
                        transfer.complete();
                        return Ok(());
                    }
                    Err(rename_err) => {
                        log::warn!(
                            "SFTP server refused the rename, falling back to a direct upload: {rename_err}"
                        );
                        let _ = session.remove_file(&tmp_path).await;
                        if let Err(seek_err) = local_file.rewind().await {
                            return Err(AppError::Io(
                                coded(
                                    "transfer.local_read_failed",
                                    format!(
                                        "Cannot read the local file {}: {seek_err}",
                                        local_path.display()
                                    ),
                                )
                                .with("path", local_path.display())
                                .with("detail", seek_err),
                            ));
                        }
                        transfer.start(total_bytes);
                    }
                }
            }
            Err(create_err) => {
                log::warn!(
                    "Cannot create the SFTP temporary file, falling back to a direct upload: {create_err}"
                );
            }
        }

        // Direct upload fallback (if temp file or rename is forbidden by server)
        let remote_file = session
            .create(&remote_path)
            .await
            .map_err(|e| sftp_err("Cannot create remote file", &remote_path, e))?;

        let copy_result = self
            .stream_upload(&mut local_file, remote_file, transfer)
            .await;

        if let Err(err) = copy_result {
            if let Err(rm_err) = session.remove_file(&remote_path).await {
                log::warn!("Cannot remove the partial SFTP file: {rm_err}");
            }
            return Err(err);
        }

        transfer.complete();
        Ok(())
    }

    async fn download_file(
        &self,
        remote_path: String,
        local_path: PathBuf,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        validate_path_safety(&remote_path)?;
        validate_local_path_safety(&local_path)?;

        let session = transfer
            .guard(async { Ok(self.transfer_session().await) })
            .await?;
        let resume = transfer.take_resume_from();

        let mut remote_file = match transfer
            .guard(async {
                session
                    .open(&remote_path)
                    .await
                    .map_err(|e| sftp_err("Cannot open remote file", &remote_path, e))
            })
            .await
        {
            Ok(file) => file,
            Err(err) => {
                // Keep the previous attempt's data for the next retry.
                if let Some(point) = resume {
                    transfer.save_resume_point(point);
                }
                return Err(err);
            }
        };

        let meta = match transfer
            .guard(async {
                remote_file
                    .metadata()
                    .await
                    .map_err(|e| sftp_err("Cannot read the metadata of", &remote_path, e))
            })
            .await
        {
            Ok(meta) => meta,
            Err(err) => {
                if let Some(point) = resume {
                    transfer.save_resume_point(point);
                }
                return Err(err);
            }
        };
        let total_bytes = meta.size.unwrap_or(0);
        let remote_version = meta.mtime.map(|t| t.to_string());

        let partial_path = partial_download_path(&local_path, transfer.id());
        let resume_offset = download_resume_offset(
            resume,
            &remote_path,
            &local_path,
            total_bytes,
            remote_version.as_deref(),
        )
        .await;
        let (mut local_file, mut offset) =
            open_download_target(&partial_path, resume_offset).await?;
        if offset > 0
            && remote_file
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .is_err()
        {
            drop(local_file);
            (local_file, offset) = open_download_target(&partial_path, None).await?;
        }

        transfer.start_at(total_bytes, offset);

        let mut written = offset;
        let copy_result: Result<(), AppError> = async {
            let mut buffer = vec![0u8; TRANSFER_CHUNK_SIZE];
            loop {
                transfer.checkpoint().await?;

                let n = transfer
                    .guard(async {
                        remote_file.read(&mut buffer).await.map_err(|e| {
                            AppError::Sftp(
                                coded(
                                    "transfer.stream_failed",
                                    format!("Error reading from SFTP: {e}"),
                                )
                                .with("detail", e),
                            )
                        })
                    })
                    .await?;
                if n == 0 {
                    break;
                }

                local_file.write_all(&buffer[..n]).await.map_err(|e| {
                    AppError::Io(
                        coded(
                            "transfer.stream_failed",
                            format!("Error writing to local file: {e}"),
                        )
                        .with("detail", e),
                    )
                })?;
                written += n as u64;

                transfer.advance(n as u64);
            }

            local_file.flush().await.map_err(|e| {
                AppError::Io(
                    coded(
                        "transfer.stream_failed",
                        format!("Error flushing local file: {e}"),
                    )
                    .with("detail", e),
                )
            })
        }
        .await;

        if let Err(err) = copy_result {
            let kept = !matches!(err, AppError::Cancelled(_))
                && written > 0
                && local_file.flush().await.is_ok();
            drop(local_file);
            if kept {
                transfer.save_resume_point(ResumePoint::Download {
                    remote_path,
                    local_path,
                    partial_path,
                    offset: written,
                    remote_size: total_bytes,
                    remote_version,
                });
            } else {
                let _ = tokio::fs::remove_file(&partial_path).await;
            }
            return Err(err);
        }
        drop(local_file);
        finalize_partial_download(&partial_path, &local_path).await?;

        transfer.complete();
        Ok(())
    }

    async fn set_permissions(
        &self,
        path: &str,
        mode: Option<u32>,
        owner: Option<&str>,
        group: Option<&str>,
        recursive: bool,
    ) -> Result<(), AppError> {
        validate_path_safety(path)?;

        let resolved_uid = if let Some(u) = owner {
            if u.trim().is_empty() {
                None
            } else {
                Some(self.resolve_identity_str_to_id(u, false).await?)
            }
        } else {
            None
        };

        let resolved_gid = if let Some(g) = group {
            if g.trim().is_empty() {
                None
            } else {
                Some(self.resolve_identity_str_to_id(g, true).await?)
            }
        } else {
            None
        };

        let change_ownership = resolved_uid.is_some() || resolved_gid.is_some();

        if recursive {
            let entries = self.walk(path).await?;
            for child_path in crate::walk::recursive_attribute_targets(path, &entries) {
                validate_path_safety(&child_path)?;

                let mut child_attrs = russh_sftp::protocol::FileAttributes::empty();
                if let Some(m) = mode {
                    child_attrs.permissions = Some(m);
                }
                if change_ownership {
                    let mut c_uid = resolved_uid;
                    let mut c_gid = resolved_gid;
                    if c_uid.is_none() || c_gid.is_none() {
                        let meta =
                            self.session.metadata(&child_path).await.map_err(|e| {
                                sftp_err("Cannot read the metadata of", &child_path, e)
                            })?;
                        if c_uid.is_none() {
                            c_uid = meta.uid;
                        }
                        if c_gid.is_none() {
                            c_gid = meta.gid;
                        }
                    }
                    if let Some(u) = c_uid {
                        child_attrs.uid = Some(u);
                    }
                    if let Some(g) = c_gid {
                        child_attrs.gid = Some(g);
                    }
                }
                self.session
                    .set_metadata(&child_path, child_attrs)
                    .await
                    .map_err(|e| sftp_err("Cannot change the attributes of", &child_path, e))?;
            }
        }

        let mut root_attrs = russh_sftp::protocol::FileAttributes::empty();
        if let Some(m) = mode {
            root_attrs.permissions = Some(m);
        }
        if change_ownership {
            let mut r_uid = resolved_uid;
            let mut r_gid = resolved_gid;
            if r_uid.is_none() || r_gid.is_none() {
                let meta = self
                    .session
                    .metadata(path)
                    .await
                    .map_err(|e| sftp_err("Cannot read the metadata of", path, e))?;
                if r_uid.is_none() {
                    r_uid = meta.uid;
                }
                if r_gid.is_none() {
                    r_gid = meta.gid;
                }
            }
            if let Some(u) = r_uid {
                root_attrs.uid = Some(u);
            }
            if let Some(g) = r_gid {
                root_attrs.gid = Some(g);
            }
        }

        self.session
            .set_metadata(path, root_attrs)
            .await
            .map_err(|e| {
                let err_str = e.to_string();
                if err_str.to_lowercase().contains("permission denied") {
                    let detail = if change_ownership {
                        coded(
                            "permissions.chown_denied",
                            format!("Permission denied: changing the owner of '{path}' requires administrator / sudo rights"),
                        )
                    } else {
                        coded(
                            "permissions.update_denied",
                            format!("Permission denied: cannot change the attributes of '{path}'"),
                        )
                    };
                    AppError::PermissionDenied(detail.with("path", path))
                } else {
                    sftp_err("Cannot change the attributes of", path, e)
                }
            })?;

        Ok(())
    }

    async fn fingerprint(&self, path: &str) -> Result<RemoteFingerprint, AppError> {
        validate_path_safety(path)?;
        let meta = self.session.metadata(path).await.map_err(|e| {
            let msg = e.to_string();
            if msg.to_lowercase().contains("no such file") {
                AppError::NotFound(
                    coded("remote.not_found", format!("Remote file not found: {path}"))
                        .with("path", path),
                )
            } else {
                sftp_err("Cannot stat", path, e)
            }
        })?;
        if meta.is_dir() {
            return Err(AppError::InvalidPath(
                coded("remote.is_directory", format!("'{path}' is a folder")).with("path", path),
            ));
        }
        if !meta.is_regular() {
            return Err(AppError::InvalidPath(
                coded(
                    "remote.not_a_regular_file",
                    format!("'{path}' is not a regular file"),
                )
                .with("path", path),
            ));
        }
        Ok(RemoteFingerprint {
            size: meta.size.unwrap_or(0),
            modified: meta.mtime.map(|t| t.to_string()),
            etag: None,
        })
    }

    fn is_elevated(&self) -> bool {
        self.is_elevated
    }

    fn is_connected(&self) -> bool {
        !self.handle.is_closed()
            && self
                ._bastion_handle
                .as_ref()
                .is_none_or(|bastion| !bastion.is_closed())
    }

    async fn health_check(&self) -> bool {
        async fn answers(session: &SftpSession) -> bool {
            matches!(
                tokio::time::timeout(HEALTH_CHECK_TIMEOUT, session.canonicalize(".")).await,
                Ok(Ok(_))
            )
        }
        // The server can end one of the channels only.
        let transfers = async {
            match self.transfer_session.get() {
                Some(Some(session)) => answers(session).await,
                _ => true,
            }
        };
        self.is_connected() && {
            let (navigation, transfers) = tokio::join!(answers(&self.session), transfers);
            navigation && transfers
        }
    }

    async fn discard_resume_point(&self, point: ResumePoint) -> bool {
        match point {
            ResumePoint::SftpUpload { tmp_path, .. } => {
                match self.transfer_session().await.remove_file(tmp_path).await {
                    Ok(()) => true,
                    // Already gone, or refused by a server that still answers: nothing a later
                    // attempt could do better.
                    Err(e) => is_no_such_file(&e) || self.health_check().await,
                }
            }
            other => {
                crate::provider::discard_local_partial(&other).await;
                true
            }
        }
    }

    fn sudo_capability(&self) -> SudoCapability {
        self.sudo_capability
    }

    async fn list_identities(&self) -> Result<(Vec<String>, Vec<String>), AppError> {
        let maps = self.get_or_load_identities().await;
        let mut users: Vec<String> = maps.users.into_values().collect();
        let mut groups: Vec<String> = maps.groups.into_values().collect();
        users.sort();
        users.dedup();
        groups.sort();
        groups.dedup();
        Ok((users, groups))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn test_parse_passwd() {
        let passwd = r#"
# Standard Linux passwd file
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin
ubuntu:x:1000:1000:Ubuntu:/home/ubuntu:/bin/bash
mathieu:x:1001:1001:Mathieu Cuvelier:/home/mathieu:/bin/zsh
alice:x:1002:1002:Alice:/home/alice:/bin/bash
"#;
        let parsed = parse_passwd(passwd, "mathieu");
        assert_eq!(parsed.users.get(&0).unwrap(), "root");
        assert_eq!(parsed.users.get(&1).unwrap(), "daemon");
        assert_eq!(parsed.users.get(&33).unwrap(), "www-data");
        assert_eq!(parsed.users.get(&1000).unwrap(), "ubuntu");
        assert_eq!(parsed.users.get(&1001).unwrap(), "mathieu");
        assert_eq!(parsed.users.get(&1002).unwrap(), "alice");
        assert_eq!(parsed.users.get(&9999), None);
        assert_eq!(parsed.current_uid, Some(1001));
        assert_eq!(parsed.current_gid, Some(1001));
    }

    #[test]
    fn test_parse_passwd_lossy_utf8() {
        // Simulates Latin-1 accented bytes in GECOS comment
        let raw_bytes: &[u8] = b"mathieu:x:1001:1001:Mathieu \xe9l\xe8ve:/home/mathieu:/bin/bash\n";
        let text = String::from_utf8_lossy(raw_bytes).into_owned();
        let parsed = parse_passwd(&text, "mathieu");
        assert_eq!(parsed.users.get(&1001).unwrap(), "mathieu");
        assert_eq!(parsed.current_uid, Some(1001));
        assert_eq!(parsed.current_gid, Some(1001));
    }

    #[test]
    fn test_parse_group() {
        let group = r#"
root:x:0:
daemon:x:1:
www-data:x:33:
ubuntu:x:1000:
mathieu:x:1001:
docker:x:999:ubuntu,mathieu
"#;
        let map = parse_group(group);
        assert_eq!(map.get(&0).unwrap(), "root");
        assert_eq!(map.get(&1).unwrap(), "daemon");
        assert_eq!(map.get(&33).unwrap(), "www-data");
        assert_eq!(map.get(&1000).unwrap(), "ubuntu");
        assert_eq!(map.get(&1001).unwrap(), "mathieu");
        assert_eq!(map.get(&999).unwrap(), "docker");
    }

    #[test]
    fn test_resolve_identity() {
        let mut users = HashMap::new();
        users.insert(0, "root".to_string());
        users.insert(1000, "ubuntu".to_string());
        users.insert(1001, "mathieu".to_string());

        let current_username = "mathieu";
        let current_uid = Some(1001);

        // 1. Root
        assert_eq!(
            resolve_identity(Some(0), &users, current_uid, current_username),
            Some("root".to_string())
        );
        // 2. User 1000 is ubuntu (not mathieu!)
        assert_eq!(
            resolve_identity(Some(1000), &users, current_uid, current_username),
            Some("ubuntu".to_string())
        );
        // 3. User 1001 is mathieu
        assert_eq!(
            resolve_identity(Some(1001), &users, current_uid, current_username),
            Some("mathieu".to_string())
        );
        // 4. Unknown UID displays as string
        assert_eq!(
            resolve_identity(Some(1050), &users, current_uid, current_username),
            Some("1050".to_string())
        );
        // 5. None returns None
        assert_eq!(
            resolve_identity(None, &users, current_uid, current_username),
            None
        );

        // 6. Chroot fallback test where cache only has root, but current_uid is known
        let mut fallback_users = HashMap::new();
        fallback_users.insert(0, "root".to_string());
        assert_eq!(
            resolve_identity(Some(1001), &fallback_users, Some(1001), current_username),
            Some("mathieu".to_string())
        );
        assert_eq!(
            resolve_identity(Some(1000), &fallback_users, Some(1001), current_username),
            Some("1000".to_string())
        );
    }

    #[test]
    fn test_validate_path_safety_valid_paths() {
        assert!(validate_path_safety("/").is_ok());
        assert!(validate_path_safety("").is_ok());
        assert!(validate_path_safety(".").is_ok());
        assert!(validate_path_safety("/home/ubuntu/file.txt").is_ok());
        assert!(validate_path_safety("documents/work/invoice.pdf").is_ok());
        assert!(validate_path_safety(".hidden").is_ok());
        assert!(validate_path_safety("/var/www/.env").is_ok());
        // Double dots inside a single segment name are legitimate file names
        assert!(validate_path_safety("archive..tar.gz").is_ok());
        assert!(validate_path_safety("/backups/file..2026.bak").is_ok());
    }

    #[test]
    fn test_validate_path_safety_traversal_attacks() {
        assert!(validate_path_safety("..").is_err());
        assert!(validate_path_safety("../etc/passwd").is_err());
        assert!(validate_path_safety("/var/www/../../etc/shadow").is_err());
        assert!(validate_path_safety("foo/bar/../..").is_err());
        assert!(validate_path_safety("foo/../bar").is_err());
        // Windows-style backslashes
        assert!(validate_path_safety("..\\windows\\win.ini").is_err());
        assert!(validate_path_safety("C:\\Users\\..\\secret").is_err());
        assert!(validate_path_safety("subdir\\..\\parent").is_err());
    }

    #[test]
    fn test_validate_path_safety_null_bytes() {
        assert!(validate_path_safety("file\0.txt").is_err());
        assert!(validate_path_safety("/home/user/\0/exploit").is_err());
    }

    #[test]
    fn test_validate_local_path_safety() {
        assert!(validate_local_path_safety(Path::new("/home/user/downloads/file.txt")).is_ok());
        assert!(validate_local_path_safety(Path::new("downloads/file.txt")).is_ok());
        assert!(validate_local_path_safety(Path::new(".gitignore")).is_ok());
        assert!(validate_local_path_safety(Path::new("archive..tar.gz")).is_ok());

        assert!(validate_local_path_safety(Path::new("../file.txt")).is_err());
        assert!(validate_local_path_safety(Path::new("/var/www/../../etc/passwd")).is_err());
        assert!(validate_local_path_safety(Path::new("foo/../bar")).is_err());
    }

    #[test]
    fn test_host_key_status_variants() {
        let v = HostKeyStatus::Verified;
        let l = HostKeyStatus::Learned;
        let c = HostKeyStatus::Changed { line: 42 };
        let f = HostKeyStatus::CheckFailed(internal("error"));
        let a = HostKeyStatus::AcceptedOnce;
        let r = HostKeyStatus::Rejected("user rejected".into());

        assert_eq!(v, HostKeyStatus::Verified);
        assert_eq!(l, HostKeyStatus::Learned);
        assert_eq!(c, HostKeyStatus::Changed { line: 42 });
        assert_eq!(a, HostKeyStatus::AcceptedOnce);
        assert_eq!(r, HostKeyStatus::Rejected("user rejected".into()));
        assert_ne!(v, l);
        assert_ne!(c, HostKeyStatus::Changed { line: 12 });
        assert_eq!(f, HostKeyStatus::CheckFailed(internal("error")));
    }

    #[test]
    fn test_fingerprint() {
        let raw =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGt12r2S6bBv3VpXq5L6yUe0Vv4D3KjWv3m6v2y5Qz12 test";
        let pk = russh::keys::ssh_key::PublicKey::from_openssh(raw).unwrap();
        let fp = pk.fingerprint(russh::keys::ssh_key::HashAlg::Sha256);
        assert_eq!(
            fp.to_string(),
            "SHA256:25r5wEeMp/gWr7FE0QJPZ0n7PMhhmR7lBSi2IvcExK4"
        );
    }

    struct MockPromptHandler {
        decision: HostKeyDecision,
    }

    #[async_trait]
    impl HostKeyPromptHandler for MockPromptHandler {
        async fn prompt(&self, req: HostKeyPromptRequest) -> HostKeyDecision {
            assert_eq!(req.host, "test-prompt-host.invalid");
            assert_eq!(req.port, 2222);
            assert!(req.is_new);
            assert_eq!(
                req.fingerprint,
                "SHA256:25r5wEeMp/gWr7FE0QJPZ0n7PMhhmR7lBSi2IvcExK4"
            );
            self.decision
        }
    }

    #[tokio::test]
    async fn test_ssh_handler_check_server_key_prompt_accept_and_remember() {
        let raw =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGt12r2S6bBv3VpXq5L6yUe0Vv4D3KjWv3m6v2y5Qz12 test";
        let pk = russh::keys::ssh_key::PublicKey::from_openssh(raw).unwrap();
        let status = Arc::new(tokio::sync::Mutex::new(None));
        let mock_handler = Arc::new(MockPromptHandler {
            decision: HostKeyDecision::AcceptAndRemember,
        });

        let mut handler = SshHandler::new(
            "test-prompt-host.invalid".to_string(),
            2222,
            Arc::clone(&status),
            Some(mock_handler),
        );

        let server_key = PublicKeyOrCertificate::PublicKey {
            key: pk.clone(),
            hash_alg: None,
        };

        let res = handler.check_server_key(&server_key).await.unwrap();
        assert!(res);
        let current_status = status.lock().await.clone();
        assert_eq!(current_status, Some(HostKeyStatus::PendingEnrollment(pk)));
    }

    #[tokio::test]
    async fn test_ssh_handler_check_server_key_prompt_accept_once() {
        let raw =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGt12r2S6bBv3VpXq5L6yUe0Vv4D3KjWv3m6v2y5Qz12 test";
        let pk = russh::keys::ssh_key::PublicKey::from_openssh(raw).unwrap();
        let status = Arc::new(tokio::sync::Mutex::new(None));
        let mock_handler = Arc::new(MockPromptHandler {
            decision: HostKeyDecision::AcceptOnce,
        });

        let mut handler = SshHandler::new(
            "test-prompt-host.invalid".to_string(),
            2222,
            Arc::clone(&status),
            Some(mock_handler),
        );

        let server_key = PublicKeyOrCertificate::PublicKey {
            key: pk,
            hash_alg: None,
        };

        let res = handler.check_server_key(&server_key).await.unwrap();
        assert!(res);
        let current_status = status.lock().await.clone();
        assert_eq!(current_status, Some(HostKeyStatus::AcceptedOnce));
    }

    #[tokio::test]
    async fn test_ssh_handler_check_server_key_prompt_reject() {
        let raw =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGt12r2S6bBv3VpXq5L6yUe0Vv4D3KjWv3m6v2y5Qz12 test";
        let pk = russh::keys::ssh_key::PublicKey::from_openssh(raw).unwrap();
        let status = Arc::new(tokio::sync::Mutex::new(None));
        let mock_handler = Arc::new(MockPromptHandler {
            decision: HostKeyDecision::Reject,
        });

        let mut handler = SshHandler::new(
            "test-prompt-host.invalid".to_string(),
            2222,
            Arc::clone(&status),
            Some(mock_handler),
        );

        let server_key = PublicKeyOrCertificate::PublicKey {
            key: pk,
            hash_alg: None,
        };

        let res = handler.check_server_key(&server_key).await.unwrap();
        assert!(!res);
        let current_status = status.lock().await.clone();
        assert!(matches!(current_status, Some(HostKeyStatus::Rejected(_))));
    }

    #[tokio::test]
    async fn test_ssh_handler_no_prompt_handler_rejects_unknown_host() {
        let raw =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGt12r2S6bBv3VpXq5L6yUe0Vv4D3KjWv3m6v2y5Qz12 test";
        let pk = russh::keys::ssh_key::PublicKey::from_openssh(raw).unwrap();
        let status = Arc::new(tokio::sync::Mutex::new(None));

        // When prompt_handler is None, unknown keys must be rejected (fail-closed)
        let mut handler = SshHandler::new(
            "test-prompt-host.invalid".to_string(),
            2222,
            Arc::clone(&status),
            None,
        );

        let server_key = PublicKeyOrCertificate::PublicKey {
            key: pk,
            hash_alg: None,
        };

        let res = handler.check_server_key(&server_key).await.unwrap();
        assert!(!res);
        let current_status = status.lock().await.clone();
        assert!(matches!(current_status, Some(HostKeyStatus::Rejected(_))));
    }

    #[tokio::test]
    async fn ssh_connections_send_small_packets_at_once() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = tokio::net::TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        assert!(!stream.nodelay().unwrap());
        let SshStream::Tcp(stream) = SshStream::tcp(stream) else {
            unreachable!()
        };
        assert!(stream.nodelay().unwrap());
    }

    #[test]
    fn test_parse_sudo_probe_output() {
        assert_eq!(
            parse_sudo_probe_output("prefix\nORBIT_SUDO:NOPASSWD\n"),
            SudoCapability::Passwordless
        );
        assert_eq!(
            parse_sudo_probe_output("ORBIT_SUDO:PASSWD\n"),
            SudoCapability::PasswordRequired
        );
        assert_eq!(
            parse_sudo_probe_output("ORBIT_SUDO:NONE\n"),
            SudoCapability::None
        );
        assert_eq!(
            parse_sudo_probe_output("sudo: a password is required"),
            SudoCapability::None
        );
        assert_eq!(
            parse_sudo_probe_output("ORBIT_SUDO:PASSWD\r\n"),
            SudoCapability::PasswordRequired
        );
    }

    #[test]
    fn test_parse_sudo_probe_ignores_embedded_tokens() {
        // Banners or shell start-up output mentioning a token must not be mistaken for it.
        for text in [
            "MOTD: ORBIT_SUDO:NOPASSWD is disabled\n",
            "echo \"ORBIT_SUDO:NOPASSWD\"\n",
            " ORBIT_SUDO:NOPASSWD\n",
            "ORBIT_SUDO:NOPASSWD trailing\n",
            "\x1b[2J\x1b[31mORBIT_SUDO:NOPASSWD\x1b[0m\n",
            "ORBIT_SUDO:NOPASSWD\0\n",
            "orbit_sudo:nopasswd\n",
        ] {
            assert_eq!(
                parse_sudo_probe_output(text),
                SudoCapability::None,
                "{text:?} should not be detected"
            );
        }
        // The real answer still wins when it comes after noise.
        assert_eq!(
            parse_sudo_probe_output("\x1b[2Jwelcome ORBIT_SUDO:NOPASSWD\nORBIT_SUDO:PASSWD\n"),
            SudoCapability::PasswordRequired
        );
    }

    #[test]
    fn test_sudo_probe_output_is_bounded() {
        let mut output = Vec::new();
        let chunk = vec![b'A'; 64 * 1024];
        let mut chunks = 0;
        while !push_sudo_probe_output(&mut output, &chunk) {
            chunks += 1;
            assert!(chunks < 10, "a flood must stop the read loop");
        }
        assert_eq!(output.len(), SUDO_PROBE_MAX_OUTPUT);
        assert_eq!(
            parse_sudo_probe_output(&String::from_utf8_lossy(&output)),
            SudoCapability::None
        );
    }

    #[test]
    fn test_sudo_probe_output_stops_on_complete_token_line() {
        let mut output = Vec::new();
        assert!(!push_sudo_probe_output(&mut output, b"noise\n"));
        // Split across chunks: not complete until the newline arrives.
        assert!(!push_sudo_probe_output(&mut output, b"ORBIT_SUDO:PASS"));
        assert!(!push_sudo_probe_output(&mut output, b"WD"));
        assert!(push_sudo_probe_output(&mut output, b"\n"));
        assert_eq!(
            parse_sudo_probe_output(&String::from_utf8_lossy(&output)),
            SudoCapability::PasswordRequired
        );
    }

    #[test]
    fn test_sudo_probe_output_stops_on_crlf_token_line() {
        let mut output = Vec::new();
        assert!(push_sudo_probe_output(
            &mut output,
            b"ORBIT_SUDO:NOPASSWD\r\n"
        ));
        assert_eq!(
            parse_sudo_probe_output(&String::from_utf8_lossy(&output)),
            SudoCapability::Passwordless
        );
    }

    #[test]
    fn test_sudo_probe_token_after_cap_is_ignored() {
        let mut output = Vec::new();
        let noise = vec![b'x'; SUDO_PROBE_MAX_OUTPUT];
        assert!(push_sudo_probe_output(&mut output, &noise));
        push_sudo_probe_output(&mut output, b"\nORBIT_SUDO:NOPASSWD\n");
        assert_eq!(output.len(), SUDO_PROBE_MAX_OUTPUT);
        assert_eq!(
            parse_sudo_probe_output(&String::from_utf8_lossy(&output)),
            SudoCapability::None
        );
    }

    #[test]
    fn test_prompt_guard_lifecycle() {
        let flag = AtomicBool::new(false);
        assert!(!flag.load(Ordering::SeqCst));
        {
            let _guard = PromptGuard::new(&flag);
            assert!(flag.load(Ordering::SeqCst));
        }
        assert!(!flag.load(Ordering::SeqCst));
    }

    #[test]
    fn upload_resume_offset_rewinds_by_margin() {
        const MIB: u64 = 1024 * 1024;
        // Never past what was sent, nor past what the server holds.
        assert_eq!(upload_resume_offset(100 * MIB, 50 * MIB), 42 * MIB);
        assert_eq!(upload_resume_offset(30 * MIB, 50 * MIB), 22 * MIB);
        // Small files restart from zero.
        assert_eq!(upload_resume_offset(3 * MIB, 3 * MIB), 0);
    }

    #[test]
    fn test_tmp_upload_path() {
        assert_eq!(
            SftpProvider::tmp_upload_path_with_nonce("/var/log/app.log", "tx-1234", 0x42),
            "/var/log/.orbit-tmp-tx-1234-0000000000000042"
        );
        assert_eq!(
            SftpProvider::tmp_upload_path_with_nonce("/file.txt", "tx-99", 0x99),
            "/.orbit-tmp-tx-99-0000000000000099"
        );
        assert_eq!(
            SftpProvider::tmp_upload_path_with_nonce("relative_file.txt", "abc", 1),
            ".orbit-tmp-abc-0000000000000001"
        );
        assert_eq!(
            SftpProvider::tmp_upload_path_with_nonce(
                "/deep/nested/path/to/target.bin",
                "tx!@#special-42",
                0xabc
            ),
            "/deep/nested/path/to/.orbit-tmp-txspecial-42-0000000000000abc"
        );
    }

    #[test]
    fn test_tmp_upload_path_security_sanitization() {
        // Path traversal payload in transfer_id must be stripped
        let path1 = SftpProvider::tmp_upload_path_with_nonce(
            "/var/data/file.txt",
            "../../../../etc/shadow",
            0,
        );
        assert_eq!(path1, "/var/data/.orbit-tmp-etcshadow-0000000000000000");
        assert!(!path1.contains(".."));

        // Backslash traversal attempt
        let path2 =
            SftpProvider::tmp_upload_path_with_nonce("/srv/data.bin", "..\\..\\sensitive", 0);
        assert_eq!(path2, "/srv/.orbit-tmp-sensitive-0000000000000000");
        assert!(!path2.contains('\\'));

        // Null byte injection attempt
        let path3 = SftpProvider::tmp_upload_path_with_nonce("/srv/data.bin", "tx\0injected", 0);
        assert_eq!(path3, "/srv/.orbit-tmp-txinjected-0000000000000000");
        assert!(!path3.contains('\0'));

        // All-special-characters payload falls back safely without escaping parent
        let path4 = SftpProvider::tmp_upload_path_with_nonce("/dir/test.txt", "!@#$%^&*()/?<>", 0);
        assert_eq!(path4, "/dir/.orbit-tmp-tmp-0000000000000000");

        // Length bounding to 24 safe characters
        let long_id = "a".repeat(100);
        let path5 = SftpProvider::tmp_upload_path_with_nonce("/file.txt", &long_id, 0);
        assert_eq!(
            path5,
            format!("/.orbit-tmp-{}-0000000000000000", "a".repeat(24))
        );
    }
}
