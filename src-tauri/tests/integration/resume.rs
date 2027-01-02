//! Transfers interrupted by a lost connection, then resumed, restarted, discarded or cancelled.

use std::sync::Mutex;

use orbit_lib::error::AppError;
use orbit_lib::provider::StorageProvider;
use orbit_lib::s3::client::S3Provider;
use orbit_lib::sftp::client::SftpProvider;
use orbit_lib::transfer::ResumePoint;

use crate::common::proxy::{Fault, FaultProxy};
use crate::common::*;
use crate::k8s::{Cluster, K8S_PORT};

const MIB: usize = 1024 * 1024;

/// Above the 32 MiB from which S3 uploads are sent in 8 MiB parts.
const SIZE: usize = 41 * MIB;
/// Where the connection breaks: two whole parts are sent, the third is not.
const BREAK_AT: usize = 20 * MIB;

#[derive(Clone, Copy)]
enum Kind {
    Sftp,
    S3,
    /// In this container of the test pod.
    K8s(&'static str),
}

/// A storage reached through a proxy, and a direct connection to check the server's state.
struct Setup {
    kind: Kind,
    proxy: FaultProxy,
    direct: Box<dyn StorageProvider>,
    local: LocalDir,
    /// Remote folder of this test.
    root: String,
    /// Kubeconfigs of the Kubernetes connections, read at each command.
    kubeconfigs: Mutex<Vec<LocalDir>>,
}

impl Setup {
    async fn new(kind: Kind) -> Self {
        let mut kubeconfigs = Vec::new();
        let (port, direct, parent): (_, Box<dyn StorageProvider>, _) = match kind {
            Kind::Sftp => (SFTP_PORT, Box::new(sftp().await), SFTP_HOME.into()),
            Kind::S3 => (S3_PORT, Box::new(s3().await), String::new()),
            Kind::K8s(container) => {
                let cluster = Cluster::connect().await;
                kubeconfigs.push(cluster.local);
                (
                    K8S_PORT,
                    Box::new(cluster.provider),
                    format!("/files/{container}/tmp"),
                )
            }
        };
        let root = format!("{parent}/{}", unique_name("resume"));
        direct.create_dir(&root).await.unwrap();
        Self {
            kind,
            proxy: FaultProxy::start(port).await,
            direct,
            local: LocalDir::new(),
            root,
            kubeconfigs: Mutex::new(kubeconfigs),
        }
    }

    async fn connect(&self) -> Box<dyn StorageProvider> {
        match self.kind {
            Kind::Sftp => {
                let mut config = sftp_password_config("orbit-password");
                config.port = self.proxy.port;
                Box::new(connect_sftp(config).await.unwrap())
            }
            Kind::S3 => {
                let mut config = s3_config("orbit-secret");
                config.endpoint = Some(format!("http://127.0.0.1:{}", self.proxy.port));
                Box::new(S3Provider::new(config).await.unwrap())
            }
            Kind::K8s(_) => {
                let cluster = Cluster::through(&self.proxy).await;
                self.kubeconfigs.lock().unwrap().push(cluster.local);
                Box::new(cluster.provider)
            }
        }
    }

    fn remote(&self) -> String {
        format!("{}/big.bin", self.root)
    }

    /// Uploads `big.bin` until the connection is lost. Returns where to resume.
    async fn interrupted_upload(&self, content: &[u8]) -> ResumePoint {
        std::fs::write(self.local.join("big.bin"), content).unwrap();
        let storage = self.connect().await;
        self.proxy.break_after(BREAK_AT as u64, Fault::Cut);
        let mut attempt = Attempt::new(None).await;
        let err = attempt
            .upload(&*storage, &self.local.join("big.bin"), &self.remote())
            .await
            .unwrap_err();
        assert!(!matches!(err, AppError::Cancelled(_)), "{err:?}");
        self.proxy.restore();
        attempt
            .resume_point()
            .expect("the upload must be resumable")
    }

    /// Downloads `big.bin` as `down.bin` until the connection is lost.
    async fn interrupted_download(&self) -> ResumePoint {
        let storage = self.connect().await;
        self.proxy.break_after(BREAK_AT as u64, Fault::Cut);
        let mut attempt = Attempt::new(None).await;
        let err = attempt
            .download(&*storage, &self.remote(), &self.local.join("down.bin"))
            .await
            .unwrap_err();
        assert!(!matches!(err, AppError::Cancelled(_)), "{err:?}");
        assert!(!self.local.join("down.bin").exists());
        self.proxy.restore();
        attempt
            .resume_point()
            .expect("the download must be resumable")
    }

    /// Retries on a new connection; returns how many bytes went through it.
    async fn retry_upload(&self, point: ResumePoint) -> u64 {
        let storage = self.connect().await;
        let before = self.proxy.forwarded();
        Attempt::new(Some(point))
            .await
            .upload(&*storage, &self.local.join("big.bin"), &self.remote())
            .await
            .unwrap();
        self.proxy.forwarded() - before
    }

    async fn retry_download(&self, point: ResumePoint) -> u64 {
        let storage = self.connect().await;
        let before = self.proxy.forwarded();
        Attempt::new(Some(point))
            .await
            .download(&*storage, &self.remote(), &self.local.join("down.bin"))
            .await
            .unwrap();
        let mut left = self.local.names();
        left.retain(|name| name.contains("part"));
        assert_eq!(left, Vec::<String>::new(), "partial files left");
        self.proxy.forwarded() - before
    }

    /// The folder holds exactly `expected`: no temporary file, no pending multipart upload.
    async fn assert_remote_is(&self, expected: &[&str]) {
        assert_eq!(names(&*self.direct, &self.root).await, expected);
        if let Kind::S3 = self.kind {
            assert_eq!(pending_uploads(&self.root).await, Vec::<String>::new());
        }
    }
}

async fn pending_uploads(root: &str) -> Vec<String> {
    s3().await
        .client()
        .list_multipart_uploads()
        .bucket(S3_BUCKET)
        .prefix(root.trim_start_matches('/'))
        .send()
        .await
        .unwrap()
        .uploads()
        .iter()
        .filter_map(|u| u.key().map(String::from))
        .collect()
}

/// A retry that only sends what is missing moves clearly less than the whole file.
fn assert_resumed(moved: u64) {
    let missing = (SIZE - BREAK_AT) as u64;
    // S3 sends the interrupted 8 MiB part again. SFTP steps back 8 MiB for safety, from what the
    // server wrote: up to 2 MiB more were on their way when the connection broke.
    let most = missing + 11 * MIB as u64;
    assert!(moved < most, "{moved} bytes moved, at most {most} expected");
}

async fn upload_resumes(kind: Kind) {
    let setup = Setup::new(kind).await;
    let content = random_content(SIZE, 1);
    let point = setup.interrupted_upload(&content).await;
    if let Kind::S3 = kind {
        assert_eq!(pending_uploads(&setup.root).await.len(), 1);
    }
    assert_resumed(setup.retry_upload(point).await);
    setup.assert_remote_is(&["big.bin"]).await;
    let sent = get(&*setup.direct, &setup.local, &setup.remote()).await;
    assert_same_content(&sent, &content, "resumed upload");
}

async fn upload_restarts_when_the_local_file_changed(kind: Kind) {
    let setup = Setup::new(kind).await;
    let point = setup.interrupted_upload(&random_content(SIZE, 1)).await;
    let changed = random_content(SIZE + 1, 2);
    std::fs::write(setup.local.join("big.bin"), &changed).unwrap();
    setup.retry_upload(point).await;
    setup.assert_remote_is(&["big.bin"]).await;
    let sent = get(&*setup.direct, &setup.local, &setup.remote()).await;
    assert_same_content(&sent, &changed, "restarted upload");
}

async fn discarded_upload_leaves_nothing(kind: Kind) {
    let setup = Setup::new(kind).await;
    let point = setup.interrupted_upload(&random_content(SIZE, 1)).await;
    assert!(setup.connect().await.discard_resume_point(point).await);
    setup.assert_remote_is(&[]).await;
}

async fn cancelled_upload_leaves_nothing(kind: Kind) {
    let setup = Setup::new(kind).await;
    let local = setup.local.join("big.bin");
    std::fs::write(&local, random_content(SIZE, 1)).unwrap();
    let storage = setup.connect().await;
    setup.proxy.break_after(BREAK_AT as u64, Fault::Stall);
    let mut attempt = Attempt::new(None).await;
    let cancel = attempt.cancel_when_stalled(&setup.proxy);
    let remote = setup.remote();
    let (result, ()) = tokio::join!(attempt.upload(&*storage, &local, &remote), cancel);
    assert!(matches!(result, Err(AppError::Cancelled(_))), "{result:?}");
    assert_eq!(attempt.resume_point(), None);
    setup.assert_remote_is(&[]).await;
}

async fn download_resumes(kind: Kind) {
    let setup = Setup::new(kind).await;
    let content = random_content(SIZE, 1);
    put(&*setup.direct, &setup.local, &setup.remote(), &content).await;
    let point = setup.interrupted_download().await;
    assert_resumed(setup.retry_download(point).await);
    let received = std::fs::read(setup.local.join("down.bin")).unwrap();
    assert_same_content(&received, &content, "resumed download");
}

async fn download_restarts_when_the_remote_file_changed(kind: Kind) {
    let setup = Setup::new(kind).await;
    let remote = setup.remote();
    put(
        &*setup.direct,
        &setup.local,
        &remote,
        &random_content(SIZE, 1),
    )
    .await;
    let point = setup.interrupted_download().await;
    // Same size: only the modification time (one-second resolution on SFTP and Kubernetes) or ETag differs.
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    let changed = random_content(SIZE, 2);
    put(&*setup.direct, &setup.local, &remote, &changed).await;
    setup.retry_download(point).await;
    let received = std::fs::read(setup.local.join("down.bin")).unwrap();
    assert_same_content(&received, &changed, "restarted download");
}

async fn cancelled_download_leaves_nothing(kind: Kind) {
    let setup = Setup::new(kind).await;
    let remote = setup.remote();
    put(
        &*setup.direct,
        &setup.local,
        &remote,
        &random_content(SIZE, 1),
    )
    .await;
    let storage = setup.connect().await;
    let target = LocalDir::new();
    setup.proxy.break_after(BREAK_AT as u64, Fault::Stall);
    let mut attempt = Attempt::new(None).await;
    let cancel = attempt.cancel_when_stalled(&setup.proxy);
    let local = target.join("down.bin");
    let (result, ()) = tokio::join!(attempt.download(&*storage, &remote, &local), cancel);
    assert!(matches!(result, Err(AppError::Cancelled(_))), "{result:?}");
    assert_eq!(attempt.resume_point(), None);
    assert_eq!(target.names(), Vec::<String>::new());
}

/// Runs each scenario on every storage.
macro_rules! on_all {
    ($($scenario:ident),+ $(,)?) => {
        mod over_sftp {
            $(
                #[tokio::test]
                #[ignore = "needs the servers of tests/docker-compose.yml"]
                async fn $scenario() {
                    super::$scenario(super::Kind::Sftp).await;
                }
            )+
        }
        mod over_s3 {
            $(
                #[tokio::test]
                #[ignore = "needs the servers of tests/docker-compose.yml"]
                async fn $scenario() {
                    super::$scenario(super::Kind::S3).await;
                }
            )+
        }
        mod over_k8s_gnu {
            $(
                #[tokio::test]
                #[ignore = "needs the servers of tests/docker-compose.yml"]
                async fn $scenario() {
                    super::$scenario(super::Kind::K8s("debian")).await;
                }
            )+
        }
        mod over_k8s_busybox {
            $(
                #[tokio::test]
                #[ignore = "needs the servers of tests/docker-compose.yml"]
                async fn $scenario() {
                    super::$scenario(super::Kind::K8s("alpine")).await;
                }
            )+
        }
    };
}

on_all!(
    upload_resumes,
    upload_restarts_when_the_local_file_changed,
    discarded_upload_leaves_nothing,
    cancelled_upload_leaves_nothing,
    download_resumes,
    download_restarts_when_the_remote_file_changed,
    cancelled_download_leaves_nothing,
);

/// The transfer manager reconnects when the session reports itself as closed.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sftp_session_notices_a_lost_connection() {
    let proxy = FaultProxy::start(SFTP_PORT).await;
    let mut config = sftp_password_config("orbit-password");
    config.port = proxy.port;
    let provider: SftpProvider = connect_sftp(config).await.unwrap();
    assert!(provider.health_check().await);
    proxy.break_after(1, Fault::Cut);
    assert!(!provider.health_check().await);
    assert!(!provider.is_connected());
}
