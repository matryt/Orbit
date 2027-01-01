//! SFTP through an SSH bastion. The target is named `sshd`, which only resolves inside the
//! Docker network: reaching it proves that the connection goes through the bastion.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use orbit_lib::error::AppError;
use orbit_lib::models::{BastionConfig, HostKeyDecision, HostKeyPromptRequest, SftpConnectConfig};
use orbit_lib::provider::StorageProvider;
use orbit_lib::sftp::client::SftpProvider;
use orbit_lib::sftp::host_key::HostKeyPromptHandler;

use crate::common::proxy::{Fault, FaultProxy};
use crate::common::*;

const BASTION_PORT: u16 = 22823;

/// Connects as `orbit-wheel` to the bastion on `port`, then as `orbit` to the target.
fn config_through(port: u16) -> SftpConnectConfig {
    SftpConnectConfig {
        host: "sshd".into(),
        port: 22,
        bastion: Some(BastionConfig {
            enabled: true,
            profile_id: None,
            host: Some("127.0.0.1".into()),
            port: Some(port),
            username: Some("orbit-wheel".into()),
            auth_type: Some("password".into()),
            key_path: None,
            agent_socket: None,
            password: Some("orbit-password".into()),
            passphrase: None,
        }),
        ..sftp_password_config("orbit-password")
    }
}

/// Records the hosts whose key is submitted, and refuses the one of `refused`.
struct Recorder {
    refused: &'static str,
    hosts: Mutex<Vec<(String, u16)>>,
}

#[async_trait]
impl HostKeyPromptHandler for Recorder {
    async fn prompt(&self, req: HostKeyPromptRequest) -> HostKeyDecision {
        let refused = req.host == self.refused;
        self.hosts.lock().unwrap().push((req.host, req.port));
        if refused {
            HostKeyDecision::Reject
        } else {
            HostKeyDecision::AcceptOnce
        }
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn storage_contract_through_a_bastion() {
    let provider = connect_sftp(config_through(BASTION_PORT)).await.unwrap();
    storage_contract(&provider, SFTP_HOME).await;
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn host_keys_of_both_servers_are_checked() {
    let bastion = ("127.0.0.1".to_string(), BASTION_PORT);
    let target = ("sshd".to_string(), 22);
    for (refused, expected) in [
        ("127.0.0.1", vec![bastion.clone()]),
        ("sshd", vec![bastion, target]),
    ] {
        let recorder = Arc::new(Recorder {
            refused,
            hosts: Mutex::default(),
        });
        let config = config_through(BASTION_PORT);
        let result = SftpProvider::connect_with_prompt(config, Some(recorder.clone())).await;
        assert!(result.is_err(), "the key of {refused} was refused");
        assert_eq!(*recorder.hosts.lock().unwrap(), expected);
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn wrong_password_on_either_server_is_an_auth_error() {
    let mut wrong_bastion = config_through(BASTION_PORT);
    wrong_bastion.bastion.as_mut().unwrap().password = Some("wrong".into());
    let mut wrong_target = config_through(BASTION_PORT);
    wrong_target.password = Some("wrong".into());
    for (server, config) in [("bastion", wrong_bastion), ("target", wrong_target)] {
        let err = connect_sftp(config).await.err().expect(server);
        assert!(matches!(err, AppError::Auth(_)), "{server}: {err:?}");
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn refused_tunnel_is_reported() {
    // Used as a bastion, the target server accepts the login but not the tunnel.
    let err = connect_sftp(config_through(SFTP_PORT))
        .await
        .err()
        .expect("the tunnel must be refused");
    assert_eq!(err.code(), "ssh.bastion_tunnel_refused", "{err:?}");
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn session_notices_a_lost_bastion() {
    let proxy = FaultProxy::start(BASTION_PORT).await;
    let provider = connect_sftp(config_through(proxy.port)).await.unwrap();
    assert!(provider.health_check().await);
    proxy.break_after(1, Fault::Cut);
    assert!(!provider.health_check().await);
    assert!(!provider.is_connected());
}
