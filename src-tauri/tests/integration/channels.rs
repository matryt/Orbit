//! Navigation and transfers on two SFTP channels of one SSH connection, or on a single one when
//! the server does not allow more.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use orbit_lib::error::AppError;
use orbit_lib::models::SftpConnectConfig;
use orbit_lib::provider::StorageProvider;

use crate::common::proxy::{Fault, FaultProxy};
use crate::common::*;

/// Server started with `MaxSessions 1`.
const ONE_CHANNEL_PORT: u16 = 22824;

fn config(port: u16) -> SftpConnectConfig {
    SftpConnectConfig {
        port,
        ..sftp_password_config("orbit-password")
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn transfers_open_a_second_channel() {
    let provider = sftp().await;
    provider.list_dir(SFTP_HOME).await.unwrap();
    assert!(!provider.has_transfer_channel(), "opened by navigation");
    storage_contract(&provider, SFTP_HOME).await;
    assert!(provider.has_transfer_channel());
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn a_server_with_one_channel_passes_the_storage_contract() {
    let provider = connect_sftp(config(ONE_CHANNEL_PORT)).await.unwrap();
    storage_contract(&provider, SFTP_HOME).await;
    assert!(!provider.has_transfer_channel());
    assert!(provider.health_check().await);
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn a_server_with_one_channel_passes_the_storage_contract_with_sudo() {
    let provider = connect_sftp(SftpConnectConfig {
        username: "orbit-admin".into(),
        use_sudo: true,
        ..config(ONE_CHANNEL_PORT)
    })
    .await
    .unwrap();
    storage_contract(&provider, "/root").await;
    assert!(!provider.has_transfer_channel());
}

/// Transfers that start together share one channel, and the listings made meanwhile succeed.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn listings_and_simultaneous_transfers_work_on_one_or_two_channels() {
    for (port, two_channels) in [(SFTP_PORT, true), (ONE_CHANNEL_PORT, false)] {
        let provider = connect_sftp(config(port)).await.unwrap();
        let root = format!("{SFTP_HOME}/{}", unique_name("channels"));
        provider.create_dir(&root).await.unwrap();
        let send = async |seed: u64| {
            // Their own folder: the partial downloads of `Attempt` all have the same name.
            let local = LocalDir::new();
            let content = random_content(20 * 1024 * 1024, seed);
            let remote = format!("{root}/{seed}");
            put(&provider, &local, &remote, &content).await;
            assert_same_content(&get(&provider, &local, &remote).await, &content, &remote);
        };
        let browse = async {
            for _ in 0..20 {
                provider.list_dir(&root).await.unwrap();
            }
        };
        tokio::join!(send(1), send(2), send(3), browse);
        assert_eq!(provider.has_transfer_channel(), two_channels);
        assert_eq!(names(&provider, &root).await, ["1", "2", "3"]);
        provider.delete(&root, true).await.unwrap();
    }
}

/// The transfer manager reconnects when `health_check` fails: it must notice that the server
/// ended the channel of the transfers only.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn the_loss_of_the_transfer_channel_is_noticed() {
    // With sudo, each channel has its own sftp-server process, whereas the SFTP subsystem of
    // Alpine runs inside sshd. No other test starts one on the bastion.
    let provider = connect_sftp(SftpConnectConfig {
        username: "orbit-admin".into(),
        use_sudo: true,
        ..config(22823)
    })
    .await
    .unwrap();
    let local = LocalDir::new();
    let remote = format!("/root/{}", unique_name("lost"));
    put(&provider, &local, &remote, b"x").await;
    assert!(provider.has_transfer_channel());
    assert!(provider.health_check().await);

    let compose = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/docker-compose.yml");
    let killed = Command::new("docker")
        .args(["compose", "-f"])
        .arg(compose)
        .args(["exec", "-T", "bastion", "pkill", "-n", "sftp-server"])
        .status()
        .unwrap();
    assert!(killed.success());

    provider.list_dir(SFTP_HOME).await.unwrap();
    assert!(provider.is_connected());
    assert!(!provider.health_check().await);
}

/// Cancelling must not wait for a channel that the server is slow to open.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn a_transfer_is_cancelled_while_its_channel_opens() {
    let proxy = FaultProxy::start(SFTP_PORT).await;
    let provider = connect_sftp(config(proxy.port)).await.unwrap();
    let local = LocalDir::new();
    let file = local.join("file");
    std::fs::write(&file, b"x").unwrap();
    // The request that opens the channel goes through, nothing after it.
    proxy.break_after(1, Fault::Stall);
    let mut attempt = Attempt::new(None).await;
    let cancel = attempt.cancel_when_stalled(&proxy);
    let remote = format!("{SFTP_HOME}/{}", unique_name("cancelled"));
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(attempt.upload(&provider, &file, &remote), cancel)
    })
    .await
    .expect("the cancellation waits");
    assert!(matches!(result, Err(AppError::Cancelled(_))), "{result:?}");

    // The next transfer opens it again.
    put(&provider, &local, &remote, b"y").await;
    assert!(provider.has_transfer_channel());
    provider.delete(&remote, false).await.unwrap();
}
