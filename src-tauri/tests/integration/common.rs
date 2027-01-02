//! Connections to the servers of `tests/docker-compose.yml`, and the scenario that every
//! storage must pass.

pub mod proxy;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use orbit_lib::error::AppError;
use orbit_lib::models::{
    HostKeyDecision, HostKeyPromptRequest, S3ConnectConfig, SftpConnectConfig,
};
use orbit_lib::provider::StorageProvider;
use orbit_lib::s3::client::S3Provider;
use orbit_lib::sftp::client::SftpProvider;
use orbit_lib::sftp::host_key::HostKeyPromptHandler;
use orbit_lib::transfer::{ResumePoint, TransferHandle, TransferManager};
use tauri::ipc::Channel;

pub const SFTP_PORT: u16 = 22822;
pub const S3_PORT: u16 = 22833;
pub const RCLONE_PORT: u16 = 22834;
pub const SFTP_HOME: &str = "/home/orbit";
pub const S3_BUCKET: &str = "orbit-tests";

/// Name no other test or run uses: the servers may outlive a run.
pub fn unique_name(prefix: &str) -> String {
    format!("{prefix}-{:016x}", fastrand::u64(..))
}

pub fn random_content(len: usize, seed: u64) -> Vec<u8> {
    let mut content = vec![0u8; len];
    fastrand::Rng::with_seed(seed).fill(&mut content);
    content
}

/// Local directory deleted at the end of the test, even when it fails.
pub struct LocalDir(PathBuf);

impl LocalDir {
    pub fn new() -> Self {
        let path = std::env::temp_dir().join(unique_name("orbit-integration"));
        let mut builder = std::fs::DirBuilder::new();
        // It may hold the kubeconfig of the test cluster: keep other local accounts out.
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path).unwrap();
        Self(path)
    }

    pub fn names(&self) -> Vec<String> {
        std::fs::read_dir(&self.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    pub fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for LocalDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Trusts the test server for one connection: nothing is written to `~/.ssh/known_hosts`.
struct AcceptOnce;

#[async_trait]
impl HostKeyPromptHandler for AcceptOnce {
    async fn prompt(&self, _req: HostKeyPromptRequest) -> HostKeyDecision {
        HostKeyDecision::AcceptOnce
    }
}

pub fn sftp_password_config(password: &str) -> SftpConnectConfig {
    SftpConnectConfig {
        profile_id: "integration-sftp".into(),
        host: "127.0.0.1".into(),
        port: SFTP_PORT,
        username: "orbit".into(),
        auth_type: Some("password".into()),
        password: Some(password.into()),
        key_path: None,
        passphrase: None,
        agent_socket: None,
        use_sudo: false,
        sudo_password: None,
        bastion: None,
        proxy: None,
        secret_profile_id: None,
        bastion_secret_profile_id: None,
        proxy_secret_profile_id: None,
    }
}

pub fn sftp_key_config(key_path: &Path) -> SftpConnectConfig {
    SftpConnectConfig {
        auth_type: Some("key".into()),
        password: None,
        key_path: Some(key_path.to_str().unwrap().into()),
        ..sftp_password_config("")
    }
}

pub async fn connect_sftp(config: SftpConnectConfig) -> Result<SftpProvider, AppError> {
    SftpProvider::connect_with_prompt(config, Some(Arc::new(AcceptOnce))).await
}

pub async fn sftp() -> SftpProvider {
    connect_sftp(sftp_password_config("orbit-password"))
        .await
        .expect("cannot connect to the test SFTP server (is docker compose up?)")
}

pub fn s3_config(secret_key: &str) -> S3ConnectConfig {
    S3ConnectConfig {
        profile_id: "integration-s3".into(),
        endpoint: Some(format!("http://127.0.0.1:{S3_PORT}")),
        bucket: S3_BUCKET.into(),
        all_buckets: false,
        region: Some("us-east-1".into()),
        access_key: "orbit-access".into(),
        secret_key: Some(secret_key.into()),
        force_path_style: None,
        rclone_crypt: false,
        crypt_password: None,
        crypt_salt: None,
        proxy: None,
    }
}

/// Provider pinned to [`S3_BUCKET`], created if needed.
pub async fn s3() -> S3Provider {
    let provider = S3Provider::new(s3_config("orbit-secret")).await.unwrap();
    // Tests run in parallel: another one may create the bucket first.
    let created = provider
        .client()
        .create_bucket()
        .bucket(S3_BUCKET)
        .send()
        .await;
    if let Err(access) = provider.validate_access().await {
        panic!(
            "cannot use the test S3 server (is docker compose up?): {access} (create: {created:?})"
        );
    }
    provider
}

/// Kept from one attempt to the next, as the app does: it names the partial download.
const TRANSFER_ID: &str = "integration";

/// One transfer attempt. Bounded in time: a lost connection must fail, not hang.
pub struct Attempt {
    manager: Arc<TransferManager>,
    handle: TransferHandle,
}

impl Attempt {
    pub async fn new(resume_from: Option<ResumePoint>) -> Self {
        let manager = Arc::new(TransferManager::new());
        let control = manager.register(TRANSFER_ID, None).await.unwrap();
        let mut handle = TransferHandle::new(TRANSFER_ID.into(), control, Channel::new(|_| Ok(())));
        handle.set_resume_from(resume_from);
        Self { manager, handle }
    }

    pub async fn upload(
        &mut self,
        storage: &dyn StorageProvider,
        local: &Path,
        remote: &str,
    ) -> Result<(), AppError> {
        let transfer = storage.upload_file(local.to_path_buf(), remote.into(), &mut self.handle);
        tokio::time::timeout(TRANSFER_TIMEOUT, transfer)
            .await
            .expect("the upload hangs")
    }

    pub async fn download(
        &mut self,
        storage: &dyn StorageProvider,
        remote: &str,
        local: &Path,
    ) -> Result<(), AppError> {
        let transfer = storage.download_file(remote.into(), local.to_path_buf(), &mut self.handle);
        tokio::time::timeout(TRANSFER_TIMEOUT, transfer)
            .await
            .expect("the download hangs")
    }

    /// Cancels the running attempt once `proxy` stalls, then lets the cleanup go through.
    pub fn cancel_when_stalled<'a>(
        &self,
        proxy: &'a proxy::FaultProxy,
    ) -> impl Future<Output = ()> + use<'a> {
        let cancel = self.cancel_once_stalled(proxy);
        async move {
            cancel.await;
            proxy.restore();
        }
    }

    /// Cancels the running attempt once `proxy` stalls, and leaves it stalled.
    pub fn cancel_once_stalled<'a>(
        &self,
        proxy: &'a proxy::FaultProxy,
    ) -> impl Future<Output = ()> + use<'a> {
        let manager = self.manager.clone();
        async move {
            // Without a stall, let the caller report how the attempt ended instead of hanging.
            if tokio::time::timeout(STALL_TIMEOUT, proxy.wait_broken())
                .await
                .is_err()
            {
                return;
            }
            manager.cancel(TRANSFER_ID).await.unwrap();
        }
    }

    pub fn resume_point(&mut self) -> Option<ResumePoint> {
        self.handle.take_saved_resume_point()
    }
}

const TRANSFER_TIMEOUT: Duration = Duration::from_secs(90);
const STALL_TIMEOUT: Duration = Duration::from_secs(20);

pub async fn upload(
    storage: &dyn StorageProvider,
    local: &Path,
    remote: &str,
) -> Result<(), AppError> {
    Attempt::new(None)
        .await
        .upload(storage, local, remote)
        .await
}

pub async fn download(
    storage: &dyn StorageProvider,
    remote: &str,
    local: &Path,
) -> Result<(), AppError> {
    Attempt::new(None)
        .await
        .download(storage, remote, local)
        .await
}

pub async fn put(storage: &dyn StorageProvider, dir: &LocalDir, remote: &str, content: &[u8]) {
    let local = dir.join(&unique_name("up"));
    std::fs::write(&local, content).unwrap();
    upload(storage, &local, remote)
        .await
        .unwrap_or_else(|e| panic!("upload of {remote:?}: {e}"));
}

pub async fn get(storage: &dyn StorageProvider, dir: &LocalDir, remote: &str) -> Vec<u8> {
    let local = dir.join(&unique_name("down"));
    download(storage, remote, &local)
        .await
        .unwrap_or_else(|e| panic!("download of {remote:?}: {e}"));
    std::fs::read(&local).unwrap()
}

/// Sorted names in `path`, folders with a trailing `/`.
pub async fn names(storage: &dyn StorageProvider, path: &str) -> Vec<String> {
    let mut names: Vec<String> = storage
        .list_dir(path)
        .await
        .unwrap_or_else(|e| panic!("listing of {path:?}: {e}"))
        .into_iter()
        .map(|e| {
            if e.is_dir {
                format!("{}/", e.name)
            } else {
                e.name
            }
        })
        .collect();
    names.sort();
    names
}

/// Compares contents without printing them whole on failure.
#[track_caller]
pub fn assert_same_content(actual: &[u8], expected: &[u8], what: &str) {
    assert_eq!(actual.len(), expected.len(), "{what}: length");
    assert!(actual == expected, "{what}: same length, different bytes");
}

/// What the explorer relies on, whatever the storage. `parent` must exist; everything is
/// created in a new folder inside it, deleted at the end.
pub async fn storage_contract(storage: &dyn StorageProvider, parent: &str) {
    let local = LocalDir::new();
    let root_name = unique_name("contract");
    let root = format!("{}/{root_name}", parent.trim_end_matches('/'));

    // Folders
    storage.create_dir(&root).await.unwrap();
    storage.ensure_dir(&root).await.unwrap();
    assert!(
        names(storage, parent)
            .await
            .contains(&format!("{root_name}/"))
    );
    assert!(names(storage, &root).await.is_empty());

    // Round trip of a file larger than one SFTP packet
    let content = random_content(700_000, 7);
    let file = format!("{root}/data.bin");
    put(storage, &local, &file, &content).await;
    // Also checks that no temporary file is left behind.
    assert_eq!(names(storage, &root).await, ["data.bin"]);
    assert_same_content(&get(storage, &local, &file).await, &content, "download");

    // Metadata
    let listed = storage.list_dir(&root).await.unwrap().remove(0);
    assert_eq!(listed.path, file);
    assert_eq!(listed.size, content.len() as u64);
    assert!(!listed.modified_at.is_empty());
    let before = storage.fingerprint(&file).await.unwrap();
    assert_eq!(before.size, content.len() as u64);
    assert_eq!(storage.fingerprint(&file).await.unwrap(), before);

    // Previews: cut at the requested size, or the whole file when it is smaller
    let preview = storage.read_preview(&file, 1000).await.unwrap();
    assert_same_content(&preview, &content[..1000], "short preview");
    let preview = storage.read_preview(&file, 2 * 1024 * 1024).await.unwrap();
    assert_same_content(&preview, &content, "whole preview");

    // Overwriting
    put(storage, &local, &file, b"second version").await;
    assert_eq!(names(storage, &root).await, ["data.bin"]);
    assert_eq!(get(storage, &local, &file).await, b"second version");
    assert_ne!(storage.fingerprint(&file).await.unwrap(), before);

    // Creation and copy never replace an existing file
    let empty = format!("{root}/empty.txt");
    storage.create_file(&empty).await.unwrap();
    assert!(get(storage, &local, &empty).await.is_empty());
    assert!(storage.create_file(&file).await.is_err());
    assert!(storage.copy(&empty, &file, false).await.is_err());
    assert_eq!(get(storage, &local, &file).await, b"second version");

    // Copy and rename of a file
    let copy = format!("{root}/copy.bin");
    storage.copy(&file, &copy, false).await.unwrap();
    assert_eq!(get(storage, &local, &copy).await, b"second version");
    let renamed = format!("{root}/renamed.bin");
    storage.rename(&copy, &renamed).await.unwrap();
    assert_eq!(get(storage, &local, &renamed).await, b"second version");
    assert_eq!(
        names(storage, &root).await,
        ["data.bin", "empty.txt", "renamed.bin"]
    );

    // Names that need escaping in a URL, a shell or a header
    let odd = format!("{root}/odd names");
    storage.create_dir(&odd).await.unwrap();
    let mut odd_names = [
        "two  spaces.txt",
        "été à Noël.txt",
        "l'apostrophe.txt",
        "\"quotes\".txt",
        "a+b&c=d.txt",
        "100%20#?.txt",
        "日本 🛸.txt",
        "$(id);`id`.txt",
    ];
    for name in odd_names {
        let path = format!("{odd}/{name}");
        put(storage, &local, &path, name.as_bytes()).await;
        assert_eq!(get(storage, &local, &path).await, name.as_bytes());
        // S3 sends the source of a copy in a header, encoded separately.
        let moved = format!("{path}.moved");
        storage
            .rename(&path, &moved)
            .await
            .unwrap_or_else(|e| panic!("rename of {path:?}: {e}"));
        storage.rename(&moved, &path).await.unwrap();
    }
    odd_names.sort();
    assert_eq!(names(storage, &odd).await, odd_names);

    // Whole folders
    let tree = format!("{root}/tree");
    storage.create_dir(&tree).await.unwrap();
    storage.create_dir(&format!("{tree}/sub")).await.unwrap();
    put(storage, &local, &format!("{tree}/a.txt"), b"aaa").await;
    put(storage, &local, &format!("{tree}/sub/b.txt"), b"bbbbb").await;
    let tree_copy = format!("{root}/tree-copy");
    storage.copy(&tree, &tree_copy, true).await.unwrap();
    let tree_moved = format!("{root}/tree-moved");
    storage.rename(&tree_copy, &tree_moved).await.unwrap();
    for dir in [&tree, &tree_moved] {
        let mut walked: Vec<(String, bool, u64)> = storage
            .walk(dir)
            .await
            .unwrap()
            .into_iter()
            .map(|e| {
                let size = if e.is_dir { 0 } else { e.size };
                (e.relative_path, e.is_dir, size)
            })
            .collect();
        walked.sort();
        assert_eq!(
            walked,
            [
                ("a.txt".into(), false, 3),
                ("sub".into(), true, 0),
                ("sub/b.txt".into(), false, 5),
            ],
            "walk of {dir}"
        );
        let size = storage.dir_size(dir).await.unwrap();
        assert_eq!(
            (size.total_bytes, size.file_count, size.dir_count),
            (8, 2, 1),
            "size of {dir}"
        );
    }
    assert!(!names(storage, &root).await.contains(&"tree-copy/".into()));
    assert!(
        storage
            .copy(&tree, &format!("{tree}/sub/x"), true)
            .await
            .is_err()
    );

    // Deletion
    storage.delete(&renamed, false).await.unwrap();
    assert!(matches!(
        storage.fingerprint(&renamed).await,
        Err(AppError::NotFound(_))
    ));
    assert!(
        download(storage, &renamed, &local.join("missing"))
            .await
            .is_err()
    );
    assert!(!local.join("missing").exists());
    storage.delete(&root, true).await.unwrap();
    assert!(
        !names(storage, parent)
            .await
            .contains(&format!("{root_name}/"))
    );
}
