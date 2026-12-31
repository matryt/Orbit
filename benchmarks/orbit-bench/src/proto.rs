//! Prototypes used to estimate the gain of possible improvements. Not Orbit's behaviour.
use std::borrow::Cow;
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::Arc;

use aws_sdk_s3::Client;
use aws_sdk_s3::types::{CompletedMultipartUpload, CompletedPart};
use russh::client;
use russh_sftp::client::SftpSession;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;

use crate::{bucket, env};

const PART: u64 = 8 * 1024 * 1024;

pub async fn s3(client: &Client, upload: bool, local: &Path, remote: &str, in_flight: usize) {
    let key = remote.trim_start_matches('/').to_string();
    let slots = Arc::new(Semaphore::new(in_flight));
    if upload {
        let mut tasks = tokio::task::JoinSet::new();
        let file = Arc::new(std::fs::File::open(local).unwrap());
        let size = file.metadata().unwrap().len();
        let started = client
            .create_multipart_upload()
            .bucket(bucket())
            .key(&key)
            .send()
            .await;
        let id = started.unwrap().upload_id().unwrap().to_string();
        for part in 0..size.div_ceil(PART) {
            let slot = slots.clone().acquire_owned().await.unwrap();
            let (client, key, id, file) = (client.clone(), key.clone(), id.clone(), file.clone());
            tasks.spawn(async move {
                let _slot = slot;
                let offset = part * PART;
                let mut data = vec![0u8; PART.min(size - offset) as usize];
                let data = tokio::task::spawn_blocking(move || {
                    file.read_exact_at(&mut data, offset).unwrap();
                    data
                });
                let number = part as i32 + 1;
                let sent = client
                    .upload_part()
                    .bucket(bucket())
                    .key(key)
                    .upload_id(id)
                    .part_number(number)
                    .body(data.await.unwrap().into())
                    .send()
                    .await
                    .unwrap();
                CompletedPart::builder()
                    .part_number(number)
                    .set_e_tag(sent.e_tag().map(String::from))
                    .build()
            });
        }
        let mut parts = tasks.join_all().await;
        parts.sort_by_key(|p| p.part_number());
        let parts = CompletedMultipartUpload::builder()
            .set_parts(Some(parts))
            .build();
        client
            .complete_multipart_upload()
            .bucket(bucket())
            .key(key)
            .upload_id(id)
            .multipart_upload(parts)
            .send()
            .await
            .unwrap();
    } else {
        let head = client
            .head_object()
            .bucket(bucket())
            .key(&key)
            .send()
            .await
            .unwrap();
        let size = head.content_length().unwrap() as u64;
        let file = Arc::new(std::fs::File::create(local).unwrap());
        let mut tasks = tokio::task::JoinSet::new();
        for part in 0..size.div_ceil(PART) {
            let slot = slots.clone().acquire_owned().await.unwrap();
            let (client, key, file) = (client.clone(), key.clone(), file.clone());
            tasks.spawn(async move {
                let _slot = slot;
                let mut offset = part * PART;
                let range = format!("bytes={offset}-{}", (offset + PART).min(size) - 1);
                let got = client
                    .get_object()
                    .bucket(bucket())
                    .key(key)
                    .range(range)
                    .send()
                    .await;
                let mut body = got.unwrap().body;
                while let Some(chunk) = body.next().await {
                    let chunk = chunk.unwrap();
                    file.write_all_at(&chunk, offset).unwrap();
                    offset += chunk.len() as u64;
                }
            });
        }
        tasks.join_all().await;
    }
}

struct AcceptAll;

impl client::Handler for AcceptAll {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

pub struct Session {
    sftp: SftpSession,
    _ssh: client::Handle<AcceptAll>,
}

pub async fn connect(
    port: u16,
    requests: usize,
    write_kib: usize,
    window_kib: usize,
    cipher: &str,
) -> Session {
    let mut config = client::Config {
        nodelay: true,
        window_size: window_kib as u32 * 1024,
        ..Default::default()
    };
    if cipher == "aes-gcm" {
        config.preferred.cipher = Cow::Borrowed(&[russh::cipher::AES_256_GCM]);
    }
    let mut ssh = client::connect(Arc::new(config), ("127.0.0.1", port), AcceptAll)
        .await
        .unwrap();
    let auth = ssh
        .authenticate_password(env("BENCH_USER"), env("BENCH_PASSWORD"))
        .await;
    assert!(auth.unwrap().success());
    let channel = ssh.channel_open_session().await.unwrap();
    channel.request_subsystem(true, "sftp").await.unwrap();
    let config = russh_sftp::client::Config {
        max_concurrent_reads: requests,
        max_concurrent_writes: requests,
        max_write_packet_len: write_kib as u32 * 1024,
        ..Default::default()
    };
    let sftp = SftpSession::new_with_config(channel.into_stream(), config)
        .await
        .unwrap();
    Session { sftp, _ssh: ssh }
}

/// Same copy loop as Orbit, with a buffer at least as large as one write request.
pub async fn sftp(session: &Session, upload: bool, local: &Path, remote: &str) {
    let mut buffer = vec![0u8; 256 * 1024];
    if upload {
        let mut from = tokio::fs::File::open(local).await.unwrap();
        let mut to = session.sftp.create(remote).await.unwrap();
        loop {
            let n = from.read(&mut buffer).await.unwrap();
            if n == 0 {
                break;
            }
            to.write_all(&buffer[..n]).await.unwrap();
        }
        to.close().await.unwrap();
    } else {
        let mut from = session.sftp.open(remote).await.unwrap();
        let mut to = tokio::fs::File::create(local).await.unwrap();
        loop {
            let n = from.read(&mut buffer).await.unwrap();
            if n == 0 {
                break;
            }
            to.write_all(&buffer[..n]).await.unwrap();
        }
        to.flush().await.unwrap();
    }
}
