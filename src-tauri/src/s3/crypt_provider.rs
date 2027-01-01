//! Read-only view of an S3 bucket holding an rclone `crypt` remote.

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;

use crate::connection_log::{LogLine, Logs};
use crate::error::{AppError, coded, internal};
use crate::models::{DirSize, FileEntry, RemoteFingerprint, S3ConnectConfig};
use crate::provider::{StorageProvider, clamp_preview_len};
use crate::s3::client::S3Provider;
use crate::s3::crypt::{Cipher, Decryptor, decrypted_size, encrypted_prefix_len};
use crate::transfer::TransferHandle;
use crate::walk::WalkEntry;

/// Error of every change requested on an encrypted bucket.
pub fn read_only() -> AppError {
    AppError::PermissionDenied(coded(
        "crypt.read_only",
        "Buckets encrypted by rclone are read-only",
    ))
}

fn wrong_password() -> AppError {
    AppError::Auth(coded(
        "crypt.wrong_password",
        "No name of this folder can be decrypted: wrong password or unsupported crypt settings",
    ))
}

/// Derives the keys of an encrypted connection; `None` when the bucket is not encrypted.
async fn cipher_for(config: &mut S3ConnectConfig) -> Result<Option<Cipher>, AppError> {
    if !config.rclone_crypt {
        return Ok(None);
    }
    if config.all_buckets {
        return Err(AppError::Config(coded(
            "crypt.single_bucket",
            "Decryption needs a single bucket",
        )));
    }
    let password = config
        .crypt_password
        .take()
        .filter(|p| !p.is_empty())
        .ok_or_else(|| {
            AppError::Auth(coded(
                "crypt.password_missing",
                "The rclone encryption password is missing",
            ))
        })?;
    let salt = config.crypt_salt.take();
    tokio::task::spawn_blocking(move || Cipher::new(&password, salt.as_deref()))
        .await
        .map_err(|e| AppError::Config(internal(format!("Key derivation task failed: {e}"))))?
        .map(Some)
}

/// Opens an S3 connection, decrypted when the profile asks for it.
pub async fn connect(mut config: S3ConnectConfig) -> Result<Arc<dyn StorageProvider>, AppError> {
    let cipher = cipher_for(&mut config).await?;
    let inner = S3Provider::new(config).await?;
    inner.validate_access().await?;
    let Some(cipher) = cipher else {
        return Ok(Arc::new(inner));
    };
    let provider = CryptProvider { inner, cipher };
    provider.list_dir("/").await?;
    Ok(Arc::new(provider))
}

/// Tests an S3 connection and, when it is encrypted, its passwords.
pub async fn test_connection(mut config: S3ConnectConfig) -> Result<Logs, (AppError, Logs)> {
    let cipher = match cipher_for(&mut config).await {
        Ok(cipher) => cipher,
        Err(err) => {
            let logs = vec![LogLine::error(&err)];
            return Err((err, logs));
        }
    };
    let (inner, mut logs) = S3Provider::test_connection(config).await?;
    if let Some(cipher) = cipher {
        logs.push(LogLine::info("s3.checking_crypt"));
        match (CryptProvider { inner, cipher }).list_dir("/").await {
            Ok(entries) if entries.is_empty() => logs.push(LogLine::warn("s3.crypt_empty")),
            Ok(_) => logs.push(LogLine::ok("s3.crypt_ok")),
            Err(err) => {
                logs.push(LogLine::error(&err));
                return Err((err, logs));
            }
        }
    }
    Ok(logs)
}

struct CryptProvider {
    inner: S3Provider,
    cipher: Cipher,
}

/// Decrypted size shown for an object, 0 when it is not an encrypted file.
fn shown_size(encrypted: u64) -> u64 {
    decrypted_size(encrypted).unwrap_or(0)
}

/// Shows the decrypted path instead of the one in the bucket in an error.
fn with_plain_path(err: AppError, encrypted: &str, plain: &str) -> AppError {
    // The root is the same in both, and would match every slash of the message.
    if encrypted == plain {
        return err;
    }
    err.map_detail(|mut detail| {
        detail.message = detail.message.replace(encrypted, plain);
        for value in detail.params.values_mut() {
            *value = value.replace(encrypted, plain);
        }
        detail
    })
}

#[async_trait]
impl StorageProvider for CryptProvider {
    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, AppError> {
        let encrypted = self.cipher.encrypt_path(path)?;
        let entries = self
            .inner
            .list_dir(&encrypted)
            .await
            .map_err(|e| with_plain_path(e, &encrypted, path))?;
        let total = entries.len();
        let parent = path.trim_end_matches('/');
        let decrypted: Vec<FileEntry> = entries
            .into_iter()
            .filter_map(|entry| {
                let name = self.cipher.decrypt_segment(&entry.name)?;
                Some(FileEntry {
                    path: format!("{parent}/{name}"),
                    name,
                    size: if entry.is_dir {
                        0
                    } else {
                        shown_size(entry.size)
                    },
                    ..entry
                })
            })
            .collect();
        // rclone hides the names it cannot decrypt, so a wrong password looks like an empty
        // bucket. Here it is an error when nothing can be read at the root. Further down, the
        // password is right: the encrypted path of the folder would not exist otherwise.
        if parent.is_empty() && decrypted.is_empty() && total > 0 {
            return Err(wrong_password());
        }
        if decrypted.len() < total {
            log::warn!(
                "{} entries hidden: their name is not encrypted with this password",
                total - decrypted.len()
            );
        }
        Ok(decrypted)
    }

    async fn walk(&self, root: &str) -> Result<Vec<WalkEntry>, AppError> {
        let encrypted = self.cipher.encrypt_path(root)?;
        let entries = self
            .inner
            .walk(&encrypted)
            .await
            .map_err(|e| with_plain_path(e, &encrypted, root))?;
        Ok(entries
            .into_iter()
            .filter_map(|entry| {
                let relative_path = self.cipher.decrypt_path(&entry.relative_path)?;
                crate::walk::is_safe_relative_path(&relative_path).then(|| WalkEntry {
                    relative_path,
                    size: if entry.is_dir {
                        0
                    } else {
                        shown_size(entry.size)
                    },
                    ..entry
                })
            })
            .collect())
    }

    async fn dir_size(&self, path: &str) -> Result<DirSize, AppError> {
        let encrypted = self.cipher.encrypt_path(path)?;
        // Like the listing, leaves out what cannot be decrypted.
        self.inner
            .measure(&encrypted, |relative, size| {
                self.cipher.decrypt_path(relative).map(|_| shown_size(size))
            })
            .await
            .map_err(|e| with_plain_path(e, &encrypted, path))
    }

    async fn fingerprint(&self, path: &str) -> Result<RemoteFingerprint, AppError> {
        let encrypted = self.cipher.encrypt_path(path)?;
        let fingerprint = self
            .inner
            .fingerprint(&encrypted)
            .await
            .map_err(|e| with_plain_path(e, &encrypted, path))?;
        Ok(RemoteFingerprint {
            size: shown_size(fingerprint.size),
            ..fingerprint
        })
    }

    async fn read_preview(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, AppError> {
        let max_bytes = clamp_preview_len(max_bytes);
        if max_bytes == 0 {
            return Ok(Vec::new());
        }
        let encrypted = self.cipher.encrypt_path(path)?;
        // Whole blocks: a shorter last block is then really the end of the file.
        let head = self
            .inner
            .read_head(&encrypted, encrypted_prefix_len(max_bytes))
            .await
            .map_err(|e| with_plain_path(e, &encrypted, path))?;
        let mut decryptor = Decryptor::new(&self.cipher);
        let mut data = decryptor.push(&head)?;
        data.extend(decryptor.finish()?);
        data.truncate(max_bytes);
        Ok(data)
    }

    async fn download_file(
        &self,
        remote_path: String,
        local_path: PathBuf,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        let encrypted = self.cipher.encrypt_path(&remote_path)?;
        self.inner
            .download(
                &encrypted,
                remote_path,
                local_path,
                transfer,
                Some(&self.cipher),
            )
            .await
    }

    async fn presigned_url(&self, _path: &str, _expires_in_secs: u64) -> Result<String, AppError> {
        Err(AppError::Config(coded(
            "crypt.share_unsupported",
            "A share link would give access to the encrypted content",
        )))
    }

    fn is_read_only(&self) -> bool {
        true
    }

    async fn create_dir(&self, _path: &str) -> Result<(), AppError> {
        Err(read_only())
    }

    // The default one takes the empty listing of a missing S3 folder for an existing folder.
    async fn ensure_dir(&self, _path: &str) -> Result<(), AppError> {
        Err(read_only())
    }

    async fn delete(&self, _path: &str, _is_dir: bool) -> Result<(), AppError> {
        Err(read_only())
    }

    async fn rename(&self, _old_path: &str, _new_path: &str) -> Result<(), AppError> {
        Err(read_only())
    }

    async fn create_file(&self, _path: &str) -> Result<(), AppError> {
        Err(read_only())
    }

    async fn copy(&self, _src: &str, _dst: &str, _is_dir: bool) -> Result<(), AppError> {
        Err(read_only())
    }

    async fn upload_file(
        &self,
        _local_path: PathBuf,
        _remote_path: String,
        _transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        Err(read_only())
    }

    async fn set_permissions(
        &self,
        _path: &str,
        _mode: Option<u32>,
        _owner: Option<&str>,
        _group: Option<&str>,
        _recursive: bool,
    ) -> Result<(), AppError> {
        Err(read_only())
    }
}
