//! Bucket encrypted by rclone itself (`servers/rclone/entrypoint.sh`).

use std::sync::Arc;

use orbit_lib::error::AppError;
use orbit_lib::models::S3ConnectConfig;
use orbit_lib::provider::StorageProvider;
use orbit_lib::s3::crypt_provider;

use crate::common::proxy::{Fault, FaultProxy};
use crate::common::*;

const BIG: &str = "/été 2024/sub folder/big.txt";

fn config(port: u16) -> S3ConnectConfig {
    let mut config = s3_config("orbit-secret");
    config.endpoint = Some(format!("http://127.0.0.1:{port}"));
    config.bucket = "orbit-crypt".into();
    config.rclone_crypt = true;
    config.crypt_password = Some("correct horse".into());
    config.crypt_salt = Some("sel de mer".into());
    config
}

async fn connect(port: u16) -> Arc<dyn StorageProvider> {
    crypt_provider::connect(config(port)).await.unwrap()
}

fn big_content() -> Vec<u8> {
    (1..=3_000_000)
        .map(|i| format!("{i}\n"))
        .collect::<String>()
        .into_bytes()
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn crypt_bucket_is_browsed_decrypted() {
    let storage = connect(RCLONE_PORT).await;
    let storage = &*storage;
    // `stray.txt`, which is not encrypted, is hidden.
    assert_eq!(
        names(storage, "/").await,
        ["hello.txt", "sizes/", "strays/", "été 2024/"]
    );
    // Not taken for a wrong password below the root.
    assert!(names(storage, "/strays").await.is_empty());
    assert_eq!(names(storage, "/été 2024/sub folder").await, ["big.txt"]);

    let hello = storage.fingerprint("/hello.txt").await.unwrap();
    assert_eq!(hello.size, 16);
    let preview = storage.read_preview("/hello.txt", 1000).await.unwrap();
    assert_eq!(preview, b"Bonjour Orbit !\n");
    let preview = storage.read_preview(BIG, 100_000).await.unwrap();
    assert_same_content(&preview, &big_content()[..100_000], "preview");

    let walked = storage.walk("/été 2024").await.unwrap();
    let paths: Vec<&str> = walked.iter().map(|e| e.relative_path.as_str()).collect();
    assert_eq!(paths, ["sub folder", "sub folder/big.txt"]);
    let size = storage.dir_size("/été 2024").await.unwrap();
    assert_eq!(size.total_bytes, big_content().len() as u64);

    // Hidden files are not counted.
    let size = storage.dir_size("/strays").await.unwrap();
    assert_eq!((size.file_count, size.total_bytes), (0, 0));
    let walked = storage.walk("/").await.unwrap();
    let files = walked.iter().filter(|e| !e.is_dir);
    let size = storage.dir_size("/").await.unwrap();
    assert_eq!(size.file_count, files.clone().count() as u64);
    assert_eq!(size.total_bytes, files.map(|e| e.size).sum::<u64>());

    let err = storage.fingerprint("/missing").await.unwrap_err();
    assert!(err.message().contains("/missing"), "{err:?}");
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn crypt_sizes_and_contents_are_exact() {
    let (storage, local) = (connect(RCLONE_PORT).await, LocalDir::new());
    for entry in storage.list_dir("/sizes").await.unwrap() {
        let size: usize = entry.name.parse().unwrap();
        assert_eq!(entry.size, size as u64, "{}", entry.name);
        let content = get(&*storage, &local, &entry.path).await;
        assert_same_content(&content, &vec![0; size], &entry.name);
    }
    assert_same_content(&get(&*storage, &local, BIG).await, &big_content(), BIG);
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn crypt_download_resumes_after_a_lost_connection() {
    const BREAK_AT: u64 = 12_000_000;
    let (proxy, local) = (FaultProxy::start(RCLONE_PORT).await, LocalDir::new());
    let target = local.join("big.txt");
    let storage = connect(proxy.port).await;
    proxy.break_after(BREAK_AT, Fault::Cut);
    let mut attempt = Attempt::new(None).await;
    attempt.download(&*storage, BIG, &target).await.unwrap_err();
    let point = attempt.resume_point().expect("must be resumable");
    proxy.restore();

    let storage = connect(proxy.port).await;
    let before = proxy.forwarded();
    Attempt::new(Some(point))
        .await
        .download(&*storage, BIG, &target)
        .await
        .unwrap();
    let expected = big_content();
    let transferred = proxy.forwarded() - before;
    assert!(
        transferred < expected.len() as u64 - BREAK_AT / 2,
        "started over: {transferred} bytes"
    );
    assert_same_content(&std::fs::read(&target).unwrap(), &expected, "resumed");
    assert_eq!(local.names(), ["big.txt"]);
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn crypt_wrong_passwords_are_refused() {
    let mut wrong_password = config(RCLONE_PORT);
    wrong_password.crypt_password = Some("wrong".into());
    let mut missing_salt = config(RCLONE_PORT);
    missing_salt.crypt_salt = None;
    for config in [wrong_password, missing_salt] {
        let err = crypt_provider::connect(config).await.err().unwrap();
        assert!(matches!(err, AppError::Auth(_)), "{err:?}");
        assert_eq!(err.code(), "crypt.wrong_password");
    }
    let mut missing = config(RCLONE_PORT);
    missing.crypt_password = None;
    let (err, _) = crypt_provider::test_connection(missing).await.unwrap_err();
    assert_eq!(err.code(), "crypt.password_missing");
    crypt_provider::test_connection(config(RCLONE_PORT))
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn crypt_bucket_is_read_only() {
    let (storage, local) = (connect(RCLONE_PORT).await, LocalDir::new());
    std::fs::write(local.join("new"), b"new").unwrap();
    assert!(storage.is_read_only());
    for result in [
        storage.create_dir("/new").await,
        storage.ensure_dir("/new").await,
        storage.create_file("/new").await,
        storage.delete("/hello.txt", false).await,
        storage.rename("/hello.txt", "/new").await,
        storage.copy("/hello.txt", "/new", false).await,
        upload(&*storage, &local.join("new"), "/new").await,
    ] {
        assert_eq!(result.unwrap_err().code(), "crypt.read_only");
    }
    assert!(storage.presigned_url("/hello.txt", 60).await.is_err());
}
