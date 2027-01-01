//! Tests against real servers, started with Docker:
//!
//! ```sh
//! docker compose -f src-tauri/tests/docker-compose.yml up -d --build --wait
//! cargo test --manifest-path src-tauri/Cargo.toml --test integration -- --ignored
//! docker compose -f src-tauri/tests/docker-compose.yml down -v
//! ```
//!
//! They are `#[ignore]`d so that a plain `cargo test` needs no Docker.

mod bastion;
mod channels;
mod common;
mod k8s;
mod resume;
mod s3_crypt;
mod s3_objects;
mod sudo;

use common::*;
use orbit_lib::error::AppError;
use orbit_lib::provider::StorageProvider;
use orbit_lib::s3::client::S3Provider;
use orbit_lib::sftp::client::SftpProvider;

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sftp_storage_contract() {
    storage_contract(&sftp().await, SFTP_HOME).await;
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sftp_key_authentication() {
    let local = LocalDir::new();
    let key = local.join("id_ed25519");
    download(&sftp().await, &format!("{SFTP_HOME}/.ssh/id_ed25519"), &key)
        .await
        .unwrap();

    let provider = connect_sftp(sftp_key_config(&key)).await.unwrap();
    assert!(provider.health_check().await);
    provider.list_dir(SFTP_HOME).await.unwrap();
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sftp_wrong_password_is_an_auth_error() {
    let err = connect_sftp(sftp_password_config("wrong"))
        .await
        .err()
        .expect("a wrong password must be refused");
    assert!(matches!(err, AppError::Auth(_)), "{err:?}");
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sftp_unknown_host_key_is_refused_without_a_prompt() {
    // The right password: only the host key can make this fail.
    let result = SftpProvider::connect(sftp_password_config("orbit-password")).await;
    let err = result.err().expect("an unknown host key must be refused");
    assert!(!matches!(err, AppError::Auth(_)), "{err:?}");
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sftp_forbidden_folder_is_a_permission_error() {
    let err = sftp().await.list_dir("/root").await.unwrap_err();
    assert!(matches!(err, AppError::PermissionDenied(_)), "{err:?}");
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sftp_replaced_file_keeps_its_permissions() {
    let (provider, local) = (sftp().await, LocalDir::new());
    let root = format!("{SFTP_HOME}/{}", unique_name("replace"));
    provider.create_dir(&root).await.unwrap();
    let file = format!("{root}/file");
    put(&provider, &local, &file, b"old").await;
    provider
        .set_permissions(&file, Some(0o640), None, None, false)
        .await
        .unwrap();
    let before = provider.list_dir(&root).await.unwrap();

    put(&provider, &local, &file, b"new").await;

    let after = provider.list_dir(&root).await.unwrap();
    assert_eq!(after.len(), 1, "no temporary file left");
    assert!(before[0].permissions.is_some());
    assert_eq!(after[0].permissions, before[0].permissions);
    assert_same_content(&get(&provider, &local, &file).await, b"new", &file);

    // Without that, a new file gets the default permissions.
    put(&provider, &local, &format!("{root}/other"), b"new").await;
    let all = provider.list_dir(&root).await.unwrap();
    assert!(all.iter().any(|f| f.permissions != before[0].permissions));
    provider.delete(&root, true).await.unwrap();
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn s3_storage_contract() {
    storage_contract(&s3().await, "/").await;
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn s3_storage_contract_across_all_buckets() {
    s3().await; // creates the bucket
    let mut config = s3_config("orbit-secret");
    config.bucket = String::new();
    config.all_buckets = true;
    let provider = S3Provider::new(config).await.unwrap();

    let buckets = provider.list_dir("/").await.unwrap();
    assert!(buckets.iter().any(|b| b.name == S3_BUCKET && b.is_dir));
    storage_contract(&provider, &format!("/{S3_BUCKET}")).await;
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn s3_wrong_secret_is_refused() {
    s3().await; // creates the bucket: a missing one would fail too
    let provider = S3Provider::new(s3_config("wrong")).await.unwrap();
    assert!(provider.validate_access().await.is_err());
}
