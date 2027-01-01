use crate::error::{AppError, coded};
use crate::models::{DirSize, FileEntry, RemoteFingerprint, SudoCapability};
use crate::transfer::{ResumePoint, TransferHandle};
use crate::walk::WalkEntry;
use async_trait::async_trait;
use std::path::PathBuf;

/// Largest preview the webview may request (the UI asks for 2 MiB of text, or a whole image). The size comes from the
/// IPC caller: unbounded, a huge value would allocate gigabytes or abort the app.
pub const MAX_PREVIEW_BYTES: usize = 32 * 1024 * 1024;

/// Deletes the local partial file a resume point holds, if any.
pub async fn discard_local_partial(point: &ResumePoint) {
    if let Some(partial) = point.local_partial() {
        let _ = tokio::fs::remove_file(partial).await;
    }
}

/// Bounds a preview size requested over IPC to `MAX_PREVIEW_BYTES`.
pub fn clamp_preview_len(max_bytes: usize) -> usize {
    max_bytes.min(MAX_PREVIEW_BYTES)
}

#[async_trait]
pub trait StorageProvider: Send + Sync {
    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, AppError>;
    async fn create_dir(&self, path: &str) -> Result<(), AppError>;
    async fn delete(&self, path: &str, is_dir: bool) -> Result<(), AppError>;
    async fn rename(&self, old_path: &str, new_path: &str) -> Result<(), AppError>;
    /// Creates an empty regular file. Fails when `path` already exists.
    async fn create_file(&self, path: &str) -> Result<(), AppError>;
    /// Copies `src` to `dst` within this storage (recursively for directories).
    /// Fails when `dst` already exists or lies inside `src`. S3 copies server-side; SFTP has
    /// no copy operation, so its implementation streams the data through the client.
    async fn copy(&self, src: &str, dst: &str, is_dir: bool) -> Result<(), AppError>;
    /// Reads at most `max_bytes` (clamped to `MAX_PREVIEW_BYTES`) from the start of `path`.
    async fn read_preview(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, AppError>;
    async fn upload_file(
        &self,
        local_path: PathBuf,
        remote_path: String,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError>;
    async fn download_file(
        &self,
        remote_path: String,
        local_path: PathBuf,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError>;
    async fn set_permissions(
        &self,
        path: &str,
        mode: Option<u32>,
        owner: Option<&str>,
        group: Option<&str>,
        recursive: bool,
    ) -> Result<(), AppError>;

    async fn list_identities(&self) -> Result<(Vec<String>, Vec<String>), AppError> {
        Ok((Vec::new(), Vec::new()))
    }

    /// Recursively lists `root`. Paths are relative to `root` and `/`-separated.
    async fn walk(&self, root: &str) -> Result<Vec<WalkEntry>, AppError> {
        crate::walk::walk_remote(self, root).await
    }

    /// Recursive size of the directory at `path`.
    async fn dir_size(&self, path: &str) -> Result<DirSize, AppError> {
        crate::walk::dir_size_remote(self, path).await
    }

    /// Creates `path` if needed; succeeds when it already exists as a directory.
    async fn ensure_dir(&self, path: &str) -> Result<(), AppError> {
        match self.create_dir(path).await {
            Ok(()) => Ok(()),
            Err(err) => match self.list_dir(path).await {
                Ok(_) => Ok(()),
                Err(_) => Err(err),
            },
        }
    }

    /// Returns the fingerprint of the regular file at `path`.
    ///
    /// The default implementation lists the parent directory; providers override it with a
    /// single metadata request.
    async fn fingerprint(&self, path: &str) -> Result<RemoteFingerprint, AppError> {
        let trimmed = path.trim_end_matches('/');
        let parent = match trimmed.rfind('/') {
            Some(0) | None => "/",
            Some(idx) => &trimmed[..idx],
        };
        let entry = self
            .list_dir(parent)
            .await?
            .into_iter()
            .find(|e| e.path == trimmed)
            .ok_or_else(|| {
                AppError::NotFound(
                    coded("remote.not_found", format!("Remote file not found: {path}"))
                        .with("path", path),
                )
            })?;
        if entry.is_dir {
            return Err(AppError::InvalidPath(
                coded("remote.is_directory", format!("{path} is a directory")).with("path", path),
            ));
        }
        Ok(RemoteFingerprint {
            size: entry.size,
            modified: Some(entry.modified_at).filter(|m| !m.is_empty()),
            etag: entry.etag,
        })
    }

    /// Returns a time-limited URL granting anonymous read access to the file at `path`.
    /// Only object storages support it; the default implementation rejects the request.
    async fn presigned_url(&self, path: &str, expires_in_secs: u64) -> Result<String, AppError> {
        let _ = (path, expires_in_secs);
        Err(AppError::Config(coded(
            "share.s3_only",
            "Share links are only available for S3 connections",
        )))
    }

    fn is_elevated(&self) -> bool {
        false
    }

    /// Whether every change to this storage is refused.
    fn is_read_only(&self) -> bool {
        false
    }

    /// The Kubernetes provider behind this session, for the actions specific to it (shell,
    /// logs, port-forward), which must target the cluster this session browses.
    fn as_kubernetes(&self) -> Option<&crate::k8s::client::K8sProvider> {
        None
    }

    /// Cheap check that the underlying connection is still open. Providers without a
    /// long-lived session (S3) are always connected.
    fn is_connected(&self) -> bool {
        true
    }

    /// Round trip (bounded in time) checking that the connection still answers.
    async fn health_check(&self) -> bool {
        self.is_connected()
    }

    /// Releases what an abandoned resume point holds: local partial file, remote temporary
    /// file or pending multipart upload. The local partial is always deleted; returns whether
    /// the server-side leftovers are gone (`false` when the server could not be reached).
    async fn discard_resume_point(&self, point: ResumePoint) -> bool {
        discard_local_partial(&point).await;
        true
    }

    fn sudo_capability(&self) -> SudoCapability {
        SudoCapability::None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_clamp_preview_len() {
        assert_eq!(clamp_preview_len(0), 0);
        assert_eq!(clamp_preview_len(2 * 1024 * 1024), 2 * 1024 * 1024);
        assert_eq!(clamp_preview_len(MAX_PREVIEW_BYTES + 1), MAX_PREVIEW_BYTES);
        assert_eq!(clamp_preview_len(usize::MAX), MAX_PREVIEW_BYTES);
    }
}
