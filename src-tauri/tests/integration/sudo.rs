//! SFTP sessions elevated with sudo. The accounts are created in `servers/sshd/Dockerfile`.

use std::time::Duration;

use orbit_lib::models::{SftpConnectConfig, SudoCapability};
use orbit_lib::provider::StorageProvider;

use crate::common::*;

fn account(username: &str, use_sudo: bool) -> SftpConnectConfig {
    SftpConnectConfig {
        username: username.into(),
        use_sudo,
        ..sftp_password_config("orbit-password")
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn sudo_rights_are_detected() {
    for (username, expected) in [
        ("orbit", SudoCapability::None),
        ("orbit-admin", SudoCapability::Passwordless),
        ("orbit-wheel", SudoCapability::PasswordRequired),
    ] {
        let provider = connect_sftp(account(username, false)).await.unwrap();
        assert_eq!(provider.sudo_capability(), expected, "{username}");
        assert!(!provider.is_elevated());
        assert!(provider.list_dir("/root").await.is_err(), "{username}");
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn elevated_session_passes_the_storage_contract_as_root() {
    let provider = connect_sftp(account("orbit-admin", true)).await.unwrap();
    assert!(provider.is_elevated());
    storage_contract(&provider, "/root").await;
    // The channel of the transfers is elevated too.
    assert!(provider.has_transfer_channel());
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn elevated_session_changes_owner_and_mode_recursively() {
    let provider = connect_sftp(account("orbit-admin", true)).await.unwrap();
    let local = LocalDir::new();
    let root = format!("/root/{}", unique_name("chown"));
    let sub = format!("{root}/sub");
    provider.create_dir(&root).await.unwrap();
    provider.create_dir(&sub).await.unwrap();
    put(&provider, &local, &format!("{sub}/file"), b"x").await;

    provider
        .set_permissions(&root, Some(0o750), Some("orbit"), Some("orbit"), true)
        .await
        .unwrap();
    for (dir, permissions) in [(&root, "rwxr-x---"), (&sub, "rwxr-x---")] {
        let entry = provider.list_dir(dir).await.unwrap().remove(0);
        assert_eq!(entry.permissions.as_deref(), Some(permissions), "in {dir}");
        assert_eq!(entry.owner.as_deref(), Some("orbit"), "in {dir}");
        assert_eq!(entry.group.as_deref(), Some("orbit"), "in {dir}");
    }
    provider.delete(&root, true).await.unwrap();
}

/// `sudo -n` fails for both: the connection must report it, not wait for a password.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn elevation_without_passwordless_sudo_fails_quickly() {
    for username in ["orbit", "orbit-wheel"] {
        let connection = connect_sftp(account(username, true));
        let result = tokio::time::timeout(Duration::from_secs(5), connection)
            .await
            .unwrap_or_else(|_| panic!("{username}: the connection hangs"));
        let err = result.err().expect("sudo must be refused");
        assert_eq!(err.detail().code, "sftp.sudo_init_failed", "{err:?}");
    }
}
