//! Measures Orbit's storage providers without the interface.
//!
//!     orbit-bench sftp|s3 PORT up|down LOCAL REMOTE [PARALLEL]
//!     orbit-bench browse|browse2 PORT up|down LOCAL REMOTE
//!     orbit-bench proto-s3 PORT up|down LOCAL REMOTE PARTS_IN_FLIGHT
//!     orbit-bench proto-sftp PORT up|down LOCAL REMOTE REQUESTS WRITE_KIB WINDOW_KIB default|aes-gcm
//!
//! `sftp` / `s3` call the code the application runs. A folder is transferred as the interface
//! does it: listing, folder creation, then PARALLEL (3) files at a time on one session.
//! `browse` lists the parent of REMOTE again and again while the folder is transferred, and
//! prints the time of each listing. `browse2` does it from a second SSH connection.
//! `proto-*` are prototypes of possible improvements: they are NOT what Orbit does today.
//! Prints one JSON line: connection time and transfer time, in seconds.
mod proto;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use orbit_lib::models::{
    HostKeyDecision, HostKeyPromptRequest, S3ConnectConfig, SftpConnectConfig,
};
use orbit_lib::provider::StorageProvider;
use orbit_lib::s3::client::S3Provider;
use orbit_lib::sftp::client::SftpProvider;
use orbit_lib::sftp::host_key::HostKeyPromptHandler;
use orbit_lib::transfer::{TransferHandle, TransferManager};
use tauri::ipc::Channel;
use tokio::sync::Semaphore;

pub fn bucket() -> String {
    env("BENCH_BUCKET")
}

struct AcceptOnce;

#[async_trait]
impl HostKeyPromptHandler for AcceptOnce {
    async fn prompt(&self, _req: HostKeyPromptRequest) -> HostKeyDecision {
        HostKeyDecision::AcceptOnce
    }
}

pub fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"))
}

async fn sftp(port: u16) -> SftpProvider {
    let config = SftpConnectConfig {
        profile_id: "bench".into(),
        host: "127.0.0.1".into(),
        port,
        username: env("BENCH_USER"),
        auth_type: Some("password".into()),
        password: Some(env("BENCH_PASSWORD")),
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
    };
    SftpProvider::connect_with_prompt(config, Some(Arc::new(AcceptOnce)))
        .await
        .expect("SFTP connection")
}

pub async fn s3(port: u16) -> S3Provider {
    let config = S3ConnectConfig {
        profile_id: "bench".into(),
        endpoint: Some(format!("http://127.0.0.1:{port}")),
        bucket: bucket(),
        all_buckets: false,
        region: Some("us-east-1".into()),
        access_key: "orbit-access".into(),
        secret_key: Some("orbit-secret".into()),
        force_path_style: None,
        proxy: None,
    };
    let provider = S3Provider::new(config).await.expect("S3 configuration");
    provider.validate_access().await.expect("S3 connection");
    provider
}

async fn run(
    storage: Arc<dyn StorageProvider>,
    upload: bool,
    local: &Path,
    remote: &str,
    parallel: usize,
) {
    let mut jobs: Vec<(PathBuf, String)> = Vec::new();
    let is_dir = if upload {
        local.is_dir()
    } else {
        remote.ends_with('/')
    };
    let remote = remote.trim_end_matches('/');
    if !is_dir {
        jobs.push((local.into(), remote.into()));
    } else if upload {
        storage.ensure_dir(remote).await.unwrap();
        for entry in orbit_lib::walk::walk_local(local).unwrap().entries {
            let target = format!("{remote}/{}", entry.relative_path);
            if entry.is_dir {
                storage.ensure_dir(&target).await.unwrap();
            } else {
                jobs.push((local.join(&entry.relative_path), target));
            }
        }
    } else {
        std::fs::create_dir_all(local).unwrap();
        for entry in storage.walk(remote).await.unwrap() {
            let target = local.join(&entry.relative_path);
            if entry.is_dir {
                std::fs::create_dir_all(target).unwrap();
            } else {
                jobs.push((target, format!("{remote}/{}", entry.relative_path)));
            }
        }
    }
    let manager = Arc::new(TransferManager::new());
    let slots = Arc::new(Semaphore::new(parallel));
    let mut tasks = tokio::task::JoinSet::new();
    for (i, (local, remote)) in jobs.into_iter().enumerate() {
        let slot = slots.clone().acquire_owned().await.unwrap();
        let (storage, manager) = (storage.clone(), manager.clone());
        tasks.spawn(async move {
            let _slot = slot;
            let id = format!("bench-{i}");
            let control = manager.register(&id, None).await.unwrap();
            let mut handle = TransferHandle::new(id.clone(), control, Channel::new(|_| Ok(())));
            let result = if upload {
                storage.upload_file(local, remote, &mut handle).await
            } else {
                storage.download_file(remote, local, &mut handle).await
            };
            result.unwrap_or_else(|e| panic!("{id}: {e}"));
            manager.unregister(&id).await;
        });
    }
    while let Some(done) = tasks.join_next().await {
        done.unwrap();
    }
}

/// Seconds taken by each listing made while `transfers` runs. The first seconds are left out:
/// the queues are still filling up.
async fn list_during(
    storage: Arc<dyn StorageProvider>,
    dir: &str,
    transfers: impl Future<Output = ()>,
) -> Vec<f64> {
    // Reads the user names, kept afterwards, as the application does when it connects.
    storage.list_dir(dir).await.unwrap();
    let mut times = Vec::new();
    let listings = async {
        tokio::time::sleep(Duration::from_secs(5)).await;
        loop {
            let begin = Instant::now();
            storage.list_dir(dir).await.unwrap();
            times.push(begin.elapsed().as_secs_f64());
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    };
    tokio::select! {
        () = transfers => {}
        () = listings => {}
    }
    times
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let port: u16 = args[1].parse().unwrap();
    let upload = args[2] == "up";
    let (local, remote) = (Path::new(&args[3]), args[4].as_str());
    let number = |i: usize| args[i].parse::<usize>().unwrap();

    let begin = Instant::now();
    let connected;
    let mut listings = Vec::new();
    match args[0].as_str() {
        kind @ ("sftp" | "s3") => {
            let storage: Arc<dyn StorageProvider> = match kind {
                "sftp" => Arc::new(sftp(port).await),
                _ => Arc::new(s3(port).await),
            };
            connected = begin.elapsed();
            let parallel = if args.len() > 5 { number(5) } else { 3 };
            run(storage, upload, local, remote, parallel).await;
        }
        kind @ ("browse" | "browse2") => {
            let storage: Arc<dyn StorageProvider> = Arc::new(sftp(port).await);
            let browsed = match kind {
                "browse" => storage.clone(),
                _ => Arc::new(sftp(port).await),
            };
            connected = begin.elapsed();
            let (dir, _) = remote.trim_end_matches('/').rsplit_once('/').unwrap();
            let parallel = if args.len() > 5 { number(5) } else { 3 };
            let transfers = run(storage, upload, local, remote, parallel);
            listings = list_during(browsed, dir, transfers).await;
        }
        "proto-s3" => {
            let storage = s3(port).await;
            connected = begin.elapsed();
            proto::s3(storage.client(), upload, local, remote, number(5)).await;
        }
        "proto-sftp" => {
            let session = proto::connect(port, number(5), number(6), number(7), &args[8]).await;
            connected = begin.elapsed();
            proto::sftp(&session, upload, local, remote).await;
        }
        other => panic!("unknown mode {other}"),
    }
    let total = begin.elapsed();
    println!(
        "{{\"connect_s\":{:.4},\"transfer_s\":{:.4},\"listings_s\":{listings:.3?}}}",
        connected.as_secs_f64(),
        (total - connected).as_secs_f64()
    );
}
