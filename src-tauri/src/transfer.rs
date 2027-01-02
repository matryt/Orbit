//! Control of running transfers: pause, resume, cancellation and progress emission.
//!
//! Every transfer started by the frontend is registered in the [`TransferManager`] under an
//! id supplied by the frontend. The provider receives a [`TransferHandle`] that it polls
//! between chunks (`checkpoint`) and around each network operation (`guard`).
//!
//! When a transfer fails part-way (network loss, dropped SSH session), the provider records a
//! [`ResumePoint`] on its handle and keeps what was already transferred (local `.part` file,
//! remote temporary file or S3 multipart upload). The manager stores it under the transfer id,
//! so the next attempt with the same id (automatic retry or the "Retry" button) carries on
//! from where the previous one stopped instead of starting over.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use tauri::ipc::Channel;
use tokio::sync::{Mutex, watch};

use crate::error::{AppError, coded, internal};
use crate::models::TransferProgress;

const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferSignal {
    Running,
    Paused,
    Cancelled,
}

fn cancelled_error() -> AppError {
    AppError::Cancelled(coded(
        "transfer.cancelled",
        "Transfer cancelled by the user",
    ))
}

/// Consumer side: receives the control signals of a transfer.
pub struct TransferControl {
    rx: watch::Receiver<TransferSignal>,
}

impl TransferControl {
    fn current(&self) -> TransferSignal {
        *self.rx.borrow()
    }

    /// Runs `fut`, aborting it immediately if the transfer is cancelled.
    /// A pause does not interrupt the in-flight operation (it takes effect at the next `checkpoint`).
    pub async fn guard<F, T>(&mut self, fut: F) -> Result<T, AppError>
    where
        F: Future<Output = Result<T, AppError>>,
    {
        if self.current() == TransferSignal::Cancelled {
            return Err(cancelled_error());
        }
        tokio::pin!(fut);
        loop {
            tokio::select! {
                res = &mut fut => return res,
                changed = self.rx.changed() => {
                    if changed.is_err() {
                        // The manager was dropped: just let the in-flight operation finish.
                        return fut.await;
                    }
                    if self.current() == TransferSignal::Cancelled {
                        return Err(cancelled_error());
                    }
                }
            }
        }
    }
}

/// Size and modification time of a local source file, used to tell whether it changed
/// between two attempts of the same upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalFileStamp {
    pub size: u64,
    pub modified: Option<SystemTime>,
}

impl LocalFileStamp {
    pub fn of(meta: &std::fs::Metadata) -> Self {
        Self {
            size: meta.len(),
            modified: meta.modified().ok(),
        }
    }

    /// Whether this stamp can vouch for an unchanged source: without a modification time,
    /// only the size would be compared, which cannot tell two revisions apart.
    pub fn matches(&self, other: &LocalFileStamp) -> bool {
        self.modified.is_some() && self == other
    }
}

/// What an interrupted transfer already achieved, so a later attempt can carry on from there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumePoint {
    /// Download whose first `offset` bytes are already in the local `partial_path` file.
    Download {
        remote_path: String,
        local_path: PathBuf,
        partial_path: PathBuf,
        offset: u64,
        /// Size and version (mtime for SFTP, ETag for S3, inode
        /// and times for Kubernetes) of the remote file when it was read:
        /// if either changed, the partial data belongs to another revision and is dropped.
        remote_size: u64,
        remote_version: Option<String>,
    },
    /// SFTP upload whose first `offset` bytes were sent to the remote temporary file `tmp_path`.
    SftpUpload {
        local_path: PathBuf,
        remote_path: String,
        tmp_path: String,
        offset: u64,
        source: LocalFileStamp,
    },
    /// Kubernetes upload whose first bytes are in the staging file `staging` (a name, in the
    /// directory of the destination). Its size in the container tells how many.
    K8sUpload {
        local_path: PathBuf,
        remote_path: String,
        staging: String,
        source: LocalFileStamp,
    },
    /// S3 multipart upload: `parts` (number, ETag) are stored server-side under `upload_id`.
    S3Multipart {
        local_path: PathBuf,
        remote_path: String,
        upload_id: String,
        part_size: u64,
        parts: Vec<(i32, Option<String>)>,
        source: LocalFileStamp,
    },
}

impl ResumePoint {
    /// Local file holding partial data that must be deleted when the point is discarded.
    pub fn local_partial(&self) -> Option<&Path> {
        match self {
            ResumePoint::Download { partial_path, .. } => Some(partial_path),
            _ => None,
        }
    }

    /// Whether the point holds data on the server (temporary file, multipart upload) that only
    /// a working connection can release.
    pub fn has_remote_leftovers(&self) -> bool {
        !matches!(self, ResumePoint::Download { .. })
    }
}

/// Handle passed to providers: combines control and progress emission.
pub struct TransferHandle {
    id: String,
    control: TransferControl,
    progress_tx: Channel<TransferProgress>,
    total_bytes: u64,
    bytes_transferred: u64,
    last_emit: Instant,
    last_emit_bytes: u64,
    /// Point left by a previous attempt, offered to the provider at the start of this one.
    resume_from: Option<ResumePoint>,
    /// Point recorded by the provider when this attempt failed.
    resume_saved: Option<ResumePoint>,
}

impl TransferHandle {
    pub fn new(
        id: String,
        control: TransferControl,
        progress_tx: Channel<TransferProgress>,
    ) -> Self {
        Self {
            id,
            control,
            progress_tx,
            total_bytes: 0,
            bytes_transferred: 0,
            last_emit: Instant::now(),
            last_emit_bytes: 0,
            resume_from: None,
            resume_saved: None,
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn bytes_transferred(&self) -> u64 {
        self.bytes_transferred
    }

    /// Offers the point left by a previous attempt to the next provider call.
    pub fn set_resume_from(&mut self, point: Option<ResumePoint>) {
        self.resume_from = point;
    }

    /// Takes the point left by a previous attempt. The provider validates it (same paths,
    /// unchanged source) and is responsible for discarding it when it cannot be used.
    pub fn take_resume_from(&mut self) -> Option<ResumePoint> {
        self.resume_from.take()
    }

    /// Records how far this attempt got, so a retry can resume from there.
    pub fn save_resume_point(&mut self, point: ResumePoint) {
        self.resume_saved = Some(point);
    }

    pub fn take_saved_resume_point(&mut self) -> Option<ResumePoint> {
        self.resume_saved.take()
    }

    fn emit(&self, status: &str, speed_bps: u64) {
        let _ = self.progress_tx.send(TransferProgress {
            transfer_id: self.id.clone(),
            bytes_transferred: self.bytes_transferred,
            total_bytes: self.total_bytes,
            speed_bps,
            status: status.to_string(),
        });
    }

    fn reset_speed_window(&mut self) {
        self.last_emit = Instant::now();
        self.last_emit_bytes = self.bytes_transferred;
    }

    /// Sets the total size and emits an initial progress event.
    pub fn start(&mut self, total_bytes: u64) {
        self.start_at(total_bytes, 0);
    }

    /// Like [`start`](Self::start) for a transfer resuming with `offset` bytes already done.
    pub fn start_at(&mut self, total_bytes: u64, offset: u64) {
        self.total_bytes = total_bytes;
        self.bytes_transferred = offset;
        self.last_emit_bytes = offset;
        self.reset_speed_window();
        self.emit("transferring", 0);
    }

    /// Tells the frontend the transfer is waiting for the connection to come back.
    pub fn emit_reconnecting(&self) {
        self.emit("reconnecting", 0);
    }

    /// Sleeps for `delay`, returning early with `AppError::Cancelled` if the transfer is cancelled.
    pub async fn wait(&mut self, delay: Duration) -> Result<(), AppError> {
        self.guard(async {
            tokio::time::sleep(delay).await;
            Ok(())
        })
        .await
    }

    /// Records `n` transferred bytes and emits progress at most every 150 ms.
    pub fn advance(&mut self, n: u64) {
        self.bytes_transferred += n;
        let elapsed = self.last_emit.elapsed();
        if elapsed >= PROGRESS_INTERVAL {
            let delta = self.bytes_transferred - self.last_emit_bytes;
            let speed_bps = (delta as f64 / elapsed.as_secs_f64()) as u64;
            self.emit("transferring", speed_bps);
            self.reset_speed_window();
        }
    }

    pub fn complete(&mut self) {
        self.bytes_transferred = self.total_bytes.max(self.bytes_transferred);
        self.emit("completed", 0);
    }

    /// Checkpoint between two chunks: waits while the transfer is paused
    /// and returns `AppError::Cancelled` if it was cancelled.
    pub async fn checkpoint(&mut self) -> Result<(), AppError> {
        match self.control.current() {
            TransferSignal::Running => Ok(()),
            TransferSignal::Cancelled => Err(cancelled_error()),
            TransferSignal::Paused => {
                self.emit("paused", 0);
                loop {
                    if self.control.rx.changed().await.is_err() {
                        return Err(cancelled_error());
                    }
                    match self.control.current() {
                        TransferSignal::Paused => continue,
                        TransferSignal::Cancelled => return Err(cancelled_error()),
                        TransferSignal::Running => break,
                    }
                }
                self.reset_speed_window();
                self.emit("transferring", 0);
                Ok(())
            }
        }
    }

    /// See [`TransferControl::guard`].
    pub async fn guard<F, T>(&mut self, fut: F) -> Result<T, AppError>
    where
        F: Future<Output = Result<T, AppError>>,
    {
        self.control.guard(fut).await
    }
}

/// Max length of the transfer id embedded in a temporary file name.
const PARTIAL_ID_MAX_LEN: usize = 64;

/// Per-transfer temporary path a download is written to before being renamed to its final
/// destination. An interrupted transfer therefore never touches an existing destination file,
/// nor the output of another transfer targeting the same path.
///
/// The name does not embed the destination file name, so its length stays bounded
/// (a long but valid destination name must not exceed the 255-byte file name limit).
pub fn partial_download_path(local_path: &Path, transfer_id: &str) -> PathBuf {
    // The id comes from the frontend: keep only characters that are safe in a file name.
    let safe_id: String = transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(PARTIAL_ID_MAX_LEN)
        .collect();
    local_path.with_file_name(format!(".orbit-{safe_id}.part"))
}

/// Creates a temporary file for download with strict permissions (0600 on Unix)
/// to prevent local users from reading in-flight transferred data before finalization.
/// Rejects pre-existing symlinks to prevent symlink-following attacks.
pub async fn create_partial_download_file(path: &Path) -> Result<tokio::fs::File, AppError> {
    if let Ok(meta) = tokio::fs::symlink_metadata(path).await {
        if meta.file_type().is_symlink() {
            let _ = tokio::fs::remove_file(path).await;
        }
    }

    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        options.mode(0o600);
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path).await.map_err(|e| {
        AppError::Io(
            coded(
                "transfer.partial_file_failed",
                format!("Cannot create partial file {}: {e}", path.display()),
            )
            .with("path", path.display())
            .with("detail", &e),
        )
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) =
            tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await
        {
            let _ = tokio::fs::remove_file(path).await;
            return Err(AppError::Io(internal(format!(
                "Cannot enforce 0600 permissions on partial file {}: {e}",
                path.display()
            ))));
        }
    }

    Ok(file)
}

/// Reopens the partial file of an interrupted download to append to it after `offset` bytes.
/// Returns `None` when the file is missing, is not a regular file or is shorter than `offset`:
/// the caller then starts the download over.
pub async fn reopen_partial_download_file(path: &Path, offset: u64) -> Option<tokio::fs::File> {
    use tokio::io::AsyncSeekExt;

    let meta = tokio::fs::symlink_metadata(path).await.ok()?;
    if !meta.file_type().is_file() || meta.len() < offset {
        return None;
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW);
    let mut file = options.open(path).await.ok()?;
    // Drop anything past the confirmed offset (a write cut short by the failure).
    file.set_len(offset).await.ok()?;
    file.seek(std::io::SeekFrom::Start(offset)).await.ok()?;
    Some(file)
}

/// Opens the local `.part` file of a download: resumes it after `offset` bytes when possible,
/// otherwise creates it empty. Returns the file and the offset the download continues from.
pub async fn open_download_target(
    partial_path: &Path,
    offset: Option<u64>,
) -> Result<(tokio::fs::File, u64), AppError> {
    if let Some(offset) = offset.filter(|o| *o > 0) {
        if let Some(file) = reopen_partial_download_file(partial_path, offset).await {
            return Ok((file, offset));
        }
    }
    Ok((create_partial_download_file(partial_path).await?, 0))
}

/// Byte offset a download can resume from, given the point left by a previous attempt.
///
/// The point is only usable when it targets the same paths and the remote file still has the
/// same size and a known, unchanged version; otherwise its partial file is deleted and `None`
/// is returned. Without a version (no modification time), the size alone cannot tell two
/// revisions apart, so the download starts over.
pub async fn download_resume_offset(
    point: Option<ResumePoint>,
    remote_path: &str,
    local_path: &Path,
    remote_size: u64,
    remote_version: Option<&str>,
) -> Option<u64> {
    let point = point?;
    if let ResumePoint::Download {
        remote_path: rp,
        local_path: lp,
        offset,
        remote_size: size,
        remote_version: version,
        ..
    } = &point
    {
        if rp == remote_path
            && lp == local_path
            && *size == remote_size
            && remote_version.is_some()
            && version.as_deref() == remote_version
            && *offset <= remote_size
        {
            return Some(*offset);
        }
    }
    if let Some(partial) = point.local_partial() {
        let _ = tokio::fs::remove_file(partial).await;
    }
    None
}

/// Replaces `local_path` with the temporary file once the download has finished.
///
/// If `local_path` already exists, its permissions are copied onto the temporary file first:
/// `rename` swaps the inode, so without this an existing private file (e.g. `0600`) would
/// silently become readable with the process default mode (e.g. `0644`).
pub async fn finalize_partial_download(partial: &Path, local_path: &Path) -> Result<(), AppError> {
    let result: Result<(), String> = async {
        if let Ok(existing) = tokio::fs::metadata(local_path).await {
            tokio::fs::set_permissions(partial, existing.permissions())
                .await
                .map_err(|e| format!("cannot preserve permissions: {e}"))?;
        }
        tokio::fs::rename(partial, local_path)
            .await
            .map_err(|e| e.to_string())
    }
    .await;

    if let Err(e) = result {
        let _ = tokio::fs::remove_file(partial).await;
        return Err(AppError::Io(
            coded(
                "transfer.finalize_failed",
                format!(
                    "Cannot finalize the download to {}: {e}",
                    local_path.display()
                ),
            )
            .with("path", local_path.display())
            .with("detail", &e),
        ));
    }
    Ok(())
}

struct TransferEntry {
    profile_id: Option<String>,
    tx: watch::Sender<TransferSignal>,
}

struct ResumeEntry {
    profile_id: Option<String>,
    point: ResumePoint,
}

/// Global registry of active transfers (Tauri state).
#[derive(Default)]
pub struct TransferManager {
    entries: Mutex<HashMap<String, TransferEntry>>,
    /// Resume points of failed transfers, kept until they are retried or discarded.
    resume_points: Mutex<HashMap<String, ResumeEntry>>,
    /// Points of discarded transfers whose remote leftovers could not be released yet
    /// (server unreachable): retried the next time their profile's connection works.
    orphans: Mutex<Vec<ResumeEntry>>,
}

impl TransferManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn register(
        &self,
        transfer_id: &str,
        profile_id: Option<String>,
    ) -> Result<TransferControl, AppError> {
        let mut entries = self.entries.lock().await;
        if entries.contains_key(transfer_id) {
            return Err(AppError::Transfer(internal(format!(
                "A transfer with id {transfer_id} is already running"
            ))));
        }
        let (tx, rx) = watch::channel(TransferSignal::Running);
        entries.insert(transfer_id.to_string(), TransferEntry { profile_id, tx });
        Ok(TransferControl { rx })
    }

    pub async fn unregister(&self, transfer_id: &str) {
        self.entries.lock().await.remove(transfer_id);
    }

    async fn signal(&self, transfer_id: &str, signal: TransferSignal) -> Result<(), AppError> {
        let entries = self.entries.lock().await;
        let entry = entries.get(transfer_id).ok_or_else(|| {
            AppError::NotFound(
                coded(
                    "transfer.not_found",
                    format!("Transfer not found: {transfer_id}"),
                )
                .with("id", transfer_id),
            )
        })?;
        // Cancellation is final: never move out of the cancelled state.
        entry.tx.send_if_modified(|current| {
            if *current == TransferSignal::Cancelled || *current == signal {
                false
            } else {
                *current = signal;
                true
            }
        });
        Ok(())
    }

    pub async fn pause(&self, transfer_id: &str) -> Result<(), AppError> {
        self.signal(transfer_id, TransferSignal::Paused).await
    }

    pub async fn resume(&self, transfer_id: &str) -> Result<(), AppError> {
        self.signal(transfer_id, TransferSignal::Running).await
    }

    pub async fn cancel(&self, transfer_id: &str) -> Result<(), AppError> {
        self.signal(transfer_id, TransferSignal::Cancelled).await
    }

    /// Keeps the resume point of a failed transfer until it is retried or discarded.
    pub async fn store_resume_point(
        &self,
        transfer_id: &str,
        profile_id: Option<String>,
        point: ResumePoint,
    ) {
        self.resume_points
            .lock()
            .await
            .insert(transfer_id.to_string(), ResumeEntry { profile_id, point });
    }

    /// Removes and returns the resume point of a transfer, if any.
    pub async fn take_resume_point(&self, transfer_id: &str) -> Option<ResumePoint> {
        self.resume_points
            .lock()
            .await
            .remove(transfer_id)
            .map(|e| e.point)
    }

    /// Like [`take_resume_point`](Self::take_resume_point), also returning the profile.
    pub async fn take_resume_entry(
        &self,
        transfer_id: &str,
    ) -> Option<(Option<String>, ResumePoint)> {
        self.resume_points
            .lock()
            .await
            .remove(transfer_id)
            .map(|e| (e.profile_id, e.point))
    }

    /// Keeps a discarded point whose remote leftovers could not be released yet.
    pub async fn park_orphan(&self, profile_id: Option<String>, point: ResumePoint) {
        self.orphans
            .lock()
            .await
            .push(ResumeEntry { profile_id, point });
    }

    /// Removes and returns the parked points of `profile_id`.
    pub async fn take_orphans(&self, profile_id: Option<&str>) -> Vec<ResumePoint> {
        let mut orphans = self.orphans.lock().await;
        let (mine, others) = std::mem::take(&mut *orphans)
            .into_iter()
            .partition(|e| e.profile_id.as_deref() == profile_id);
        *orphans = others;
        mine.into_iter().map(|e: ResumeEntry| e.point).collect()
    }

    /// Deletes the local partial files of every pending resume point (used on exit: a retry
    /// cannot outlive the app, so they would only be left behind).
    pub fn purge_local_partials_blocking(&self) {
        let Ok(mut points) = self.resume_points.try_lock() else {
            return;
        };
        for (_, entry) in points.drain() {
            if let Some(partial) = entry.point.local_partial() {
                let _ = std::fs::remove_file(partial);
            }
        }
    }

    /// Cancels every transfer bound to a profile (used on disconnect).
    pub async fn cancel_for_profile(&self, profile_id: &str) {
        let entries = self.entries.lock().await;
        for entry in entries.values() {
            if entry.profile_id.as_deref() == Some(profile_id) {
                let _ = entry.tx.send(TransferSignal::Cancelled);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn guard_aborts_pending_future_on_cancel() {
        let manager = TransferManager::new();
        let mut control = manager.register("t1", None).await.unwrap();

        let cancel = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            manager.cancel("t1").await.unwrap();
        };
        let guarded = control.guard(std::future::pending::<Result<(), AppError>>());

        let (res, _) = tokio::join!(guarded, cancel);
        assert!(matches!(res, Err(AppError::Cancelled(_))));
    }

    #[tokio::test]
    async fn guard_ignores_pause_and_completes() {
        let manager = TransferManager::new();
        let mut control = manager.register("t1", None).await.unwrap();
        manager.pause("t1").await.unwrap();

        let res = control
            .guard(async {
                tokio::time::sleep(Duration::from_millis(10)).await;
                Ok::<_, AppError>(42)
            })
            .await;
        assert_eq!(res.unwrap(), 42);
    }

    #[tokio::test]
    async fn cancel_is_final() {
        let manager = TransferManager::new();
        let control = manager.register("t1", None).await.unwrap();
        manager.cancel("t1").await.unwrap();
        manager.resume("t1").await.unwrap();
        assert_eq!(control.current(), TransferSignal::Cancelled);
    }

    #[tokio::test]
    async fn duplicate_id_is_rejected() {
        let manager = TransferManager::new();
        let _c = manager.register("t1", None).await.unwrap();
        assert!(manager.register("t1", None).await.is_err());
        manager.unregister("t1").await;
        assert!(manager.register("t1", None).await.is_ok());
    }

    #[tokio::test]
    async fn cancel_for_profile_only_targets_that_profile() {
        let manager = TransferManager::new();
        let a = manager.register("a", Some("p1".into())).await.unwrap();
        let b = manager.register("b", Some("p2".into())).await.unwrap();
        manager.cancel_for_profile("p1").await;
        assert_eq!(a.current(), TransferSignal::Cancelled);
        assert_eq!(b.current(), TransferSignal::Running);
    }

    fn test_handle(manager_control: TransferControl) -> TransferHandle {
        let channel: Channel<TransferProgress> = Channel::new(|_| Ok(()));
        TransferHandle::new("t1".into(), manager_control, channel)
    }

    #[tokio::test]
    async fn checkpoint_waits_while_paused_then_resumes() {
        let manager = TransferManager::new();
        let mut handle = test_handle(manager.register("t1", None).await.unwrap());
        manager.pause("t1").await.unwrap();

        // Still blocked while the transfer is paused.
        let blocked = tokio::time::timeout(Duration::from_millis(30), handle.checkpoint()).await;
        assert!(blocked.is_err());

        let resume = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            manager.resume("t1").await.unwrap();
        };
        let (res, _) = tokio::join!(handle.checkpoint(), resume);
        assert!(res.is_ok());
    }

    #[tokio::test]
    async fn checkpoint_returns_cancelled_when_cancelled_during_pause() {
        let manager = TransferManager::new();
        let mut handle = test_handle(manager.register("t1", None).await.unwrap());
        manager.pause("t1").await.unwrap();

        let cancel = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            manager.cancel("t1").await.unwrap();
        };
        let (res, _) = tokio::join!(handle.checkpoint(), cancel);
        assert!(matches!(res, Err(AppError::Cancelled(_))));
    }

    #[test]
    fn partial_download_path_stays_in_destination_dir_and_is_unique() {
        let dest = Path::new("/tmp/dir/report.pdf");
        let a = partial_download_path(dest, "tx-1");
        let b = partial_download_path(dest, "tx-2");
        assert_eq!(a.parent(), dest.parent());
        assert_ne!(a, b);
        assert_ne!(a, dest);
    }

    #[test]
    fn partial_download_path_sanitizes_transfer_id() {
        let dest = Path::new("/tmp/dir/report.pdf");
        let p = partial_download_path(dest, "../../etc/passwd");
        assert_eq!(p.parent(), dest.parent());
        assert_eq!(p.file_name().unwrap(), ".orbit-etcpasswd.part");
    }

    #[test]
    fn partial_download_path_length_is_bounded() {
        let long_name = "a".repeat(250);
        let dest = PathBuf::from("/tmp/dir").join(&long_name);
        let p = partial_download_path(&dest, &"x".repeat(500));
        assert!(p.file_name().unwrap().len() <= 255);
    }

    fn scratch_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("orbit-transfer-test-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn finalize_replaces_destination_content() {
        let dir = scratch_dir("replace");
        let dest = dir.join("file.txt");
        let partial = partial_download_path(&dest, "t1");
        std::fs::write(&dest, b"old").unwrap();
        std::fs::write(&partial, b"new").unwrap();

        finalize_partial_download(&partial, &dest).await.unwrap();

        assert_eq!(std::fs::read(&dest).unwrap(), b"new");
        assert!(!partial.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn finalize_preserves_existing_destination_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = scratch_dir("perms");
        let dest = dir.join("secret.env");
        let partial = partial_download_path(&dest, "t1");
        std::fs::write(&dest, b"old").unwrap();
        std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::write(&partial, b"new").unwrap();
        std::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o644)).unwrap();

        finalize_partial_download(&partial, &dest).await.unwrap();

        let mode = std::fs::metadata(&dest).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_partial_download_file_sets_strict_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = scratch_dir("strict-perms");
        let dest = dir.join("file.txt");
        let partial = partial_download_path(&dest, "t1");

        let file = create_partial_download_file(&partial).await.unwrap();
        drop(file);

        let mode = std::fs::metadata(&partial).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(
            mode & 0o077,
            0,
            "Group and others must not have any permissions"
        );
        assert_eq!(
            mode & 0o600,
            0o600,
            "Owner must have read and write permissions"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_partial_download_file_truncates_and_hardens_preexisting_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = scratch_dir("preexisting-hardening");
        let dest = dir.join("file.txt");
        let partial = partial_download_path(&dest, "t1");

        // Simulate a pre-existing insecure partial file (e.g. 0666 with stale content)
        std::fs::write(&partial, b"stale sensitive data").unwrap();
        std::fs::set_permissions(&partial, std::fs::Permissions::from_mode(0o666)).unwrap();

        let file = create_partial_download_file(&partial).await.unwrap();
        drop(file);

        let meta = std::fs::metadata(&partial).unwrap();
        let mode = meta.permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(mode & 0o077, 0, "Group and others must have no access");
        assert_eq!(meta.len(), 0, "File must be truncated on open");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_partial_download_file_removes_planted_symlink_without_modifying_target() {
        let dir = scratch_dir("symlink-defense");
        let target_file = dir.join("important_target.txt");
        let dest = dir.join("file.txt");
        let partial = partial_download_path(&dest, "t1");

        // Plant target file and symlink pointing to it at the partial path
        std::fs::write(&target_file, b"original secret content").unwrap();
        std::os::unix::fs::symlink(&target_file, &partial).unwrap();

        let file = create_partial_download_file(&partial).await.unwrap();
        drop(file);

        // The target file must remain unmodified and NOT truncated
        assert_eq!(
            std::fs::read(&target_file).unwrap(),
            b"original secret content"
        );
        // The partial path is now a real regular file, not a symlink
        assert!(
            !std::fs::symlink_metadata(&partial)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn download_point(partial: &Path, offset: u64) -> ResumePoint {
        ResumePoint::Download {
            remote_path: "/srv/big.iso".into(),
            local_path: partial.with_file_name("big.iso"),
            partial_path: partial.to_path_buf(),
            offset,
            remote_size: 100,
            remote_version: Some("v1".into()),
        }
    }

    #[tokio::test]
    async fn download_resume_offset_accepts_unchanged_remote_file() {
        let dir = scratch_dir("resume-ok");
        let partial = dir.join(".orbit-t1.part");
        std::fs::write(&partial, vec![0u8; 40]).unwrap();
        let point = download_point(&partial, 40);

        let offset = download_resume_offset(
            Some(point),
            "/srv/big.iso",
            &dir.join("big.iso"),
            100,
            Some("v1"),
        )
        .await;
        assert_eq!(offset, Some(40));
        assert!(partial.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn download_resume_offset_drops_partial_when_remote_changed() {
        let dir = scratch_dir("resume-changed");
        let partial = dir.join(".orbit-t1.part");
        std::fs::write(&partial, vec![0u8; 40]).unwrap();

        let offset = download_resume_offset(
            Some(download_point(&partial, 40)),
            "/srv/big.iso",
            &dir.join("big.iso"),
            100,
            Some("v2"),
        )
        .await;
        assert_eq!(offset, None);
        assert!(!partial.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn open_download_target_resumes_and_truncates_to_offset() {
        let dir = scratch_dir("resume-reopen");
        let partial = dir.join(".orbit-t1.part");
        // 50 bytes on disk but only 40 confirmed: the tail must be dropped.
        std::fs::write(&partial, vec![7u8; 50]).unwrap();

        let (mut file, offset) = open_download_target(&partial, Some(40)).await.unwrap();
        assert_eq!(offset, 40);
        use tokio::io::AsyncWriteExt;
        file.write_all(b"abc").await.unwrap();
        file.flush().await.unwrap();
        drop(file);

        let content = std::fs::read(&partial).unwrap();
        assert_eq!(content.len(), 43);
        assert_eq!(&content[40..], b"abc");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn open_download_target_starts_over_when_partial_is_short() {
        let dir = scratch_dir("resume-short");
        let partial = dir.join(".orbit-t1.part");
        std::fs::write(&partial, vec![7u8; 10]).unwrap();

        let (_file, offset) = open_download_target(&partial, Some(40)).await.unwrap();
        assert_eq!(offset, 0);
        assert_eq!(std::fs::metadata(&partial).unwrap().len(), 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn download_resume_offset_needs_a_remote_version() {
        let dir = scratch_dir("resume-no-version");
        let partial = dir.join(".orbit-t1.part");
        std::fs::write(&partial, vec![0u8; 40]).unwrap();
        let mut point = download_point(&partial, 40);
        if let ResumePoint::Download { remote_version, .. } = &mut point {
            *remote_version = None;
        }

        // Same size and both versions unknown: the size alone proves nothing.
        let offset =
            download_resume_offset(Some(point), "/srv/big.iso", &dir.join("big.iso"), 100, None)
                .await;
        assert_eq!(offset, None);
        assert!(!partial.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn local_stamp_without_mtime_never_matches() {
        let at = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000);
        let dated = LocalFileStamp {
            size: 10,
            modified: Some(at),
        };
        let undated = LocalFileStamp {
            size: 10,
            modified: None,
        };
        assert!(dated.matches(&dated.clone()));
        assert!(!undated.matches(&undated.clone()));
        assert!(!dated.matches(&LocalFileStamp {
            size: 11,
            ..dated.clone()
        }));
    }

    #[tokio::test]
    async fn orphans_are_taken_per_profile() {
        let manager = TransferManager::new();
        let upload = |tmp: &str| ResumePoint::SftpUpload {
            local_path: PathBuf::from("/tmp/a"),
            remote_path: "/srv/a".into(),
            tmp_path: tmp.into(),
            offset: 1,
            source: LocalFileStamp {
                size: 2,
                modified: None,
            },
        };
        assert!(upload("x").has_remote_leftovers());

        manager.park_orphan(Some("p1".into()), upload("one")).await;
        manager.park_orphan(Some("p2".into()), upload("two")).await;
        manager
            .park_orphan(Some("p1".into()), upload("three"))
            .await;

        assert_eq!(manager.take_orphans(Some("p1")).await.len(), 2);
        assert!(manager.take_orphans(Some("p1")).await.is_empty());
        assert_eq!(manager.take_orphans(Some("p2")).await, vec![upload("two")]);
    }

    #[tokio::test]
    async fn resume_points_are_taken_once_and_purged_on_exit() {
        let dir = scratch_dir("resume-store");
        let partial = dir.join(".orbit-t1.part");
        std::fs::write(&partial, b"data").unwrap();
        let manager = TransferManager::new();

        manager
            .store_resume_point("t1", Some("p1".into()), download_point(&partial, 4))
            .await;
        assert!(manager.take_resume_point("t1").await.is_some());
        assert!(manager.take_resume_point("t1").await.is_none());

        manager
            .store_resume_point("t1", None, download_point(&partial, 4))
            .await;
        manager.purge_local_partials_blocking();
        assert!(!partial.exists());
        assert!(manager.take_resume_point("t1").await.is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn start_at_reports_resumed_offset() {
        let manager = TransferManager::new();
        let mut handle = test_handle(manager.register("t1", None).await.unwrap());
        handle.start_at(100, 40);
        assert_eq!(handle.bytes_transferred(), 40);
        handle.advance(10);
        assert_eq!(handle.bytes_transferred(), 50);
    }

    #[tokio::test]
    async fn wait_is_interrupted_by_cancel() {
        let manager = TransferManager::new();
        let mut handle = test_handle(manager.register("t1", None).await.unwrap());
        let cancel = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            manager.cancel("t1").await.unwrap();
        };
        let (res, _) = tokio::join!(handle.wait(Duration::from_secs(30)), cancel);
        assert!(matches!(res, Err(AppError::Cancelled(_))));
    }

    #[tokio::test]
    async fn unknown_transfer_returns_not_found() {
        let manager = TransferManager::new();
        assert!(matches!(
            manager.cancel("nope").await,
            Err(AppError::NotFound(_))
        ));
    }
}
