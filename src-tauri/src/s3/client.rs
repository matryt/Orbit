use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;

use async_trait::async_trait;
use aws_config::Region;
use aws_sdk_s3::Client;
use aws_sdk_s3::config::{Credentials, SharedHttpClient};
use aws_sdk_s3::error::ProvideErrorMetadata;
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::types::{CompletedMultipartUpload, CompletedPart};
use tokio::io::AsyncWriteExt;
use tokio::sync::RwLock;

use crate::connection_log::{LogLine, Logs};
use crate::error::{AppError, ErrorDetail, coded, internal};
use crate::models::{DirSize, FileEntry, ProxyConfig, RemoteFingerprint, S3ConnectConfig};
use crate::provider::StorageProvider;
use crate::s3::crypt::{self, Cipher, Decryptor};
use crate::timestamp::rfc3339_from_millis;
use crate::transfer::{
    LocalFileStamp, ResumePoint, TransferHandle, create_partial_download_file,
    finalize_partial_download, partial_download_path, reopen_partial_download_file,
};
use crate::walk::{
    MAX_WALK_ENTRIES, WalkEntry, is_safe_relative_path, is_same_or_inside, too_many_entries,
};

/// Largest object copied with a single `CopyObject` call. S3 documents the limit as "5 GB";
/// the decimal value stays below it whichever unit is meant. Bigger objects use a multipart copy.
const MAX_SINGLE_COPY_BYTES: u64 = 5_000_000_000;
/// Part size used by multipart copies (well within S3's 5 MiB..5 GiB and 10 000 parts limits).
const MULTIPART_COPY_PART_BYTES: u64 = 512 * 1024 * 1024;
/// Longest validity accepted by SigV4 presigned URLs (7 days).
pub const MAX_PRESIGN_EXPIRY_SECS: u64 = 7 * 24 * 60 * 60;

/// Host names of cloud instance metadata services. Requests signed with the user's keys must
/// never reach them (SSRF), whatever the origin of the endpoint (typed, imported, synced).
const METADATA_HOSTNAMES: &[&str] = &[
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
    "instance-data.ec2.internal",
];

/// True when `host` (a URL host, IPv6 in brackets or not) points at a metadata service:
/// the IPv4 link-local range (AWS, Azure, GCP, ECS...), Alibaba's `100.100.100.200`, AWS IMDS
/// over IPv6 and their IPv4-mapped IPv6 forms.
pub fn is_metadata_host(host: &str) -> bool {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if METADATA_HOSTNAMES.contains(&host.as_str()) {
        return true;
    }
    let is_bad_v4 = |v4: Ipv4Addr| v4.is_link_local() || v4 == Ipv4Addr::new(100, 100, 100, 200);
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => is_bad_v4(v4),
        Ok(IpAddr::V6(v6)) => {
            v6 == Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254)
                || v6.to_ipv4_mapped().is_some_and(is_bad_v4)
        }
        Err(_) => false,
    }
}

/// Checks a custom S3 endpoint (already prefixed with a scheme) before any signed request.
pub fn validate_s3_endpoint(endpoint_url: &str) -> Result<(), AppError> {
    let url = reqwest::Url::parse(endpoint_url).map_err(|e| {
        AppError::Config(
            coded(
                "s3.endpoint_invalid",
                format!("Invalid S3 endpoint ({endpoint_url}): {e}"),
            )
            .with("endpoint", endpoint_url)
            .with("detail", e),
        )
    })?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(AppError::Config(coded(
            "s3.endpoint_scheme",
            "The S3 endpoint protocol must be http or https",
        )));
    }
    // The URL parser normalises numeric hosts (`http://2852039166/` -> `169.254.169.254`).
    let host = url.host_str().ok_or_else(|| {
        AppError::Config(coded("s3.endpoint_no_host", "The S3 endpoint has no host"))
    })?;
    if is_metadata_host(host) {
        return Err(AppError::Config(
            coded(
                "s3.endpoint_metadata_host",
                format!(
                    "The S3 endpoint targets an instance metadata service ({host}): refused (SSRF)"
                ),
            )
            .with("host", host),
        ));
    }
    Ok(())
}

pub struct S3Provider {
    /// Client bound to the configured region.
    client: Client,
    /// Bucket the connection is pinned to; `None` browses every bucket the credentials can list.
    bucket: Option<String>,
    endpoint: Option<String>,
    region: String,
    credentials: Credentials,
    /// Normalised custom endpoint, `None` for AWS S3.
    endpoint_url: Option<String>,
    /// AWS clients for buckets living outside the configured region, keyed by region.
    regional_clients: RwLock<HashMap<String, Client>>,
    /// Region of each bucket seen so far (AWS only).
    bucket_regions: RwLock<HashMap<String, String>>,
    /// HTTP client going through the configured proxy; `None` connects directly.
    http_client: Option<SharedHttpClient>,
}

/// Where an explorer path lives: its bucket, the client reaching it and the path inside it.
struct Location {
    client: Client,
    bucket: String,
    /// Path inside the bucket, in the explorer's format (`/` at the bucket root).
    path: String,
    /// Explorer path of the bucket root: empty for a pinned bucket, `/<bucket>` otherwise.
    root: String,
}

impl Location {
    /// Explorer path of the object or prefix `key` of this bucket.
    fn explorer_path(&self, key: &str) -> String {
        format!("{}/{}", self.root, key)
    }

    fn copy_source(&self, key: &str) -> String {
        format!("{}/{}", self.bucket, urlencoding::encode(key))
    }
}

/// Splits an all-buckets explorer path (`/<bucket>/<path>`) into the bucket name and the path
/// inside it. Returns `None` for the connection root, which holds the buckets themselves.
fn split_bucket_path(path: &str) -> Option<(&str, String)> {
    let trimmed = path.trim_start_matches('/');
    let (bucket, rest) = trimmed.split_once('/').unwrap_or((trimmed, ""));
    if bucket.is_empty() {
        None
    } else {
        Some((bucket, format!("/{rest}")))
    }
}

/// Normalises a custom endpoint (adds `https://`, drops the trailing slash); `None` for AWS.
pub(crate) fn normalize_endpoint(endpoint: Option<&str>) -> Option<String> {
    let trimmed = endpoint?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    Some(url.trim_end_matches('/').to_string())
}

/// HTTP client sending the S3 requests through `proxy` (HTTP CONNECT; the AWS SDK has no
/// SOCKS support).
fn proxied_http_client(proxy: &ProxyConfig) -> Result<SharedHttpClient, AppError> {
    use aws_smithy_http_client::{Builder, Connector, proxy::ProxyConfig as SdkProxy, tls};

    if proxy.proxy_type.as_deref() == Some("socks5") {
        return Err(AppError::Config(coded(
            "proxy.s3_socks_unsupported",
            "S3 connections cannot go through a SOCKS5 proxy: use an HTTP proxy, or add the endpoint to the proxy bypass list",
        )));
    }
    let host = proxy
        .host
        .as_deref()
        .filter(|h| !h.trim().is_empty())
        .ok_or_else(|| AppError::Io(coded("proxy.host_missing", "Proxy host is missing")))?;
    let uri = format!(
        "http://{}",
        crate::sftp::proxy::format_host_port(host, proxy.port.unwrap_or(8080))
    );
    let mut sdk_proxy = SdkProxy::all(uri.as_str()).map_err(|e| {
        AppError::Config(
            coded(
                "network.proxy_host_invalid",
                format!("Invalid proxy address {uri}: {e}"),
            )
            .with("detail", e),
        )
    })?;
    if let Some(user) = proxy.username.as_deref().filter(|u| !u.trim().is_empty()) {
        sdk_proxy = sdk_proxy.with_basic_auth(user, proxy.password.clone().unwrap_or_default());
    }
    Ok(
        Builder::new().build_with_connector_fn(move |settings, components| {
            let mut builder = Connector::builder().proxy_config(sdk_proxy.clone());
            builder.set_connector_settings(settings.cloned());
            if let Some(components) = components {
                builder.set_sleep_impl(components.sleep_impl());
            }
            builder
                .tls_provider(tls::Provider::Rustls(
                    tls::rustls_provider::CryptoMode::AwsLc,
                ))
                .build()
        }),
    )
}

fn build_client(
    credentials: &Credentials,
    region: &str,
    endpoint_url: Option<&str>,
    http_client: Option<&SharedHttpClient>,
) -> Client {
    let mut conf_builder = aws_sdk_s3::config::Builder::new()
        .behavior_version_latest()
        .credentials_provider(credentials.clone())
        .region(Region::new(region.to_string()));
    if let Some(http_client) = http_client {
        conf_builder = conf_builder.http_client(http_client.clone());
    }
    if let Some(endpoint_url) = endpoint_url {
        // Most S3-compatible providers (MinIO, R2, Scaleway, Wasabi) require path-style addressing
        conf_builder = conf_builder
            .endpoint_url(endpoint_url)
            .force_path_style(true);
    }
    Client::from_conf(conf_builder.build())
}

/// S3 failure on `path`: `what` names the operation, the SDK error is added as detail.
fn s3_failed<E: ProvideErrorMetadata + std::fmt::Display>(
    what: ErrorDetail,
    path: &str,
    err: &E,
) -> AppError {
    let detail = sdk_error_text(err);
    let message = format!("{} '{path}': {detail}", what.message);
    AppError::S3(
        ErrorDetail { message, ..what }
            .with("path", path)
            .with("detail", detail),
    )
}

/// The object at `path` cannot be a file encrypted by rclone.
fn not_rclone_encrypted(path: &str) -> AppError {
    AppError::Config(
        coded(
            "crypt.not_encrypted",
            format!("'{path}' is not a file encrypted by rclone"),
        )
        .with("path", path),
    )
}

/// Reads at most `len` bytes of `body`, with a hard cap: a server ignoring `Range` must not
/// make us buffer the object.
async fn read_body_head(
    mut body: ByteStream,
    len: usize,
    failure: ErrorDetail,
    path: &str,
) -> Result<Vec<u8>, AppError> {
    let mut data = Vec::new();
    while data.len() < len {
        let Some(chunk) = body.next().await else {
            break;
        };
        let chunk = chunk.map_err(|e| {
            let message = format!("{} '{path}': {e}", failure.message);
            AppError::S3(
                ErrorDetail {
                    message,
                    ..failure.clone()
                }
                .with("path", path)
                .with("detail", e),
            )
        })?;
        let remaining = len - data.len();
        data.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
    }
    Ok(data)
}

fn already_exists(path: &str) -> AppError {
    AppError::InvalidPath(
        coded("fs.already_exists", format!("'{path}' already exists")).with("path", path),
    )
}

fn is_directory(path: &str) -> AppError {
    AppError::InvalidPath(
        coded("remote.is_directory", format!("'{path}' is a folder")).with("path", path),
    )
}

fn invalid_destination(path: &str) -> AppError {
    AppError::InvalidPath(
        coded(
            "fs.invalid_destination",
            format!("Invalid destination: '{path}'"),
        )
        .with("path", path),
    )
}

fn bucket_root_action() -> AppError {
    AppError::InvalidPath(coded(
        "s3.bucket_root_action",
        "This action is not possible on the root of a bucket",
    ))
}

impl S3Provider {
    pub async fn new(config: S3ConnectConfig) -> Result<Self, AppError> {
        let region_str = config.region.unwrap_or_else(|| "auto".to_string());
        let credentials = Credentials::new(
            config.access_key,
            config.secret_key.unwrap_or_default(),
            None,
            None,
            "orbit",
        );
        let endpoint_url = normalize_endpoint(config.endpoint.as_deref());
        if let Some(ref ep) = endpoint_url {
            validate_s3_endpoint(ep)?;
        }
        let http_client = config.proxy.as_ref().map(proxied_http_client).transpose()?;
        let client = build_client(
            &credentials,
            &region_str,
            endpoint_url.as_deref(),
            http_client.as_ref(),
        );

        let bucket = if config.all_buckets {
            None
        } else {
            let bucket = config.bucket.trim().to_string();
            if bucket.is_empty() {
                return Err(AppError::Config(coded(
                    "s3.bucket_required",
                    "A bucket is required unless all buckets are browsed",
                )));
            }
            Some(bucket)
        };

        Ok(Self {
            client,
            bucket,
            endpoint: config.endpoint,
            region: region_str,
            credentials,
            endpoint_url,
            regional_clients: RwLock::new(HashMap::new()),
            bucket_regions: RwLock::new(HashMap::new()),
            http_client,
        })
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    /// Bucket the connection is pinned to, `None` in all-buckets mode.
    pub fn bucket(&self) -> Option<&str> {
        self.bucket.as_deref()
    }

    pub fn endpoint(&self) -> Option<&str> {
        self.endpoint.as_deref()
    }

    pub fn region(&self) -> &str {
        &self.region
    }

    pub async fn validate_access(&self) -> Result<(), AppError> {
        let Some(bucket) = &self.bucket else {
            self.list_buckets().await?;
            return Ok(());
        };
        self.client
            .list_objects_v2()
            .bucket(bucket)
            .max_keys(1)
            .send()
            .await
            .map_err(|e| {
                let detail = sdk_error_text(&e);
                AppError::S3(
                    coded(
                        "s3.bucket_access_failed",
                        format!("Cannot access bucket '{bucket}': {detail}"),
                    )
                    .with("bucket", bucket)
                    .with("detail", detail),
                )
            })?;
        Ok(())
    }

    pub async fn test_connection(
        config: S3ConnectConfig,
    ) -> Result<(Self, Logs), (AppError, Logs)> {
        let mut logs = Logs::new();

        logs.push(LogLine::info("s3.init"));
        if config.all_buckets {
            logs.push(LogLine::info("s3.all_buckets_mode"));
        } else {
            logs.push(LogLine::info("s3.target_bucket").with("bucket", &config.bucket));
        }
        logs.push(
            LogLine::info("s3.region").with("region", config.region.as_deref().unwrap_or("auto")),
        );
        if let Some(ref ep) = config.endpoint {
            if ep.starts_with("http://") {
                let is_loopback =
                    ep.contains("localhost") || ep.contains("127.0.0.1") || ep.contains("[::1]");
                if !is_loopback {
                    logs.push(LogLine::warn("s3.plain_http").with("endpoint", ep));
                }
            }
            logs.push(LogLine::info("s3.custom_endpoint").with("endpoint", ep));
        } else {
            logs.push(LogLine::info("s3.default_endpoint"));
        }

        let provider = match Self::new(config).await {
            Ok(p) => p,
            Err(e) => {
                logs.push(LogLine::error(&e));
                return Err((e, logs));
            }
        };

        let Some(bucket) = provider.bucket.clone() else {
            logs.push(LogLine::info("s3.checking_buckets"));
            return match provider.list_buckets().await {
                Ok(buckets) => {
                    logs.push(
                        LogLine::ok("s3.buckets_listed")
                            .with("count", buckets.len())
                            .with(
                                "buckets",
                                buckets
                                    .iter()
                                    .map(|b| b.name.as_str())
                                    .collect::<Vec<_>>()
                                    .join(", "),
                            ),
                    );
                    Ok((provider, logs))
                }
                Err(e) => {
                    logs.push(LogLine::error(&e));
                    Err((e, logs))
                }
            };
        };

        logs.push(LogLine::info("s3.checking_bucket"));

        // Test listing with max_keys=1 to verify access
        match provider.validate_access().await {
            Ok(_) => {
                logs.push(LogLine::ok("s3.bucket_ok").with("bucket", bucket));
                Ok((provider, logs))
            }
            Err(e) => {
                logs.push(LogLine::error(&e));
                Err((e, logs))
            }
        }
    }

    /// Lists every bucket the credentials can see, as explorer directories (`/<bucket>`).
    async fn list_buckets(&self) -> Result<Vec<FileEntry>, AppError> {
        let mut entries = Vec::new();
        let mut discovered_regions = Vec::new();
        let mut continuation_token: Option<String> = None;
        loop {
            let resp = self
                .client
                .list_buckets()
                .max_buckets(1000)
                .set_continuation_token(continuation_token.take())
                .send()
                .await
                .map_err(|e| {
                    let detail = sdk_error_text(&e);
                    AppError::S3(
                        coded(
                            "s3.list_buckets_failed",
                            format!("Cannot list buckets (s3:ListAllMyBuckets permission required): {detail}"),
                        )
                        .with("detail", detail),
                    )
                })?;
            for bucket in resp.buckets() {
                let Some(name) = bucket.name() else { continue };
                if let Some(region) = bucket.bucket_region() {
                    discovered_regions.push((name.to_string(), region.to_string()));
                }
                entries.push(FileEntry {
                    name: name.to_string(),
                    path: format!("/{name}"),
                    is_dir: true,
                    is_symlink: false,
                    size: 0,
                    modified_at: bucket
                        .creation_date()
                        .and_then(|dt| dt.to_millis().ok())
                        .map(rfc3339_from_millis)
                        .unwrap_or_default(),
                    permissions: Some("drwxr-xr-x".into()),
                    owner: None,
                    group: None,
                    etag: None,
                });
            }
            match resp.continuation_token() {
                Some(token) if !token.is_empty() => continuation_token = Some(token.to_string()),
                _ => break,
            }
        }
        if self.endpoint_url.is_none() && !discovered_regions.is_empty() {
            self.bucket_regions.write().await.extend(discovered_regions);
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    /// Resolves an explorer path to its bucket, client and path inside the bucket.
    async fn locate(&self, path: &str) -> Result<Location, AppError> {
        if let Some(bucket) = &self.bucket {
            return Ok(Location {
                client: self.client.clone(),
                bucket: bucket.clone(),
                path: path.to_string(),
                root: String::new(),
            });
        }
        let (bucket, inner) = split_bucket_path(path).ok_or_else(|| {
            AppError::InvalidPath(coded(
                "s3.root_action",
                "Open a bucket first: this action is not possible at the root of the connection",
            ))
        })?;
        Ok(Location {
            client: self.client_for_bucket(bucket).await,
            bucket: bucket.to_string(),
            path: inner,
            root: format!("/{bucket}"),
        })
    }

    /// Client able to reach `bucket`. On AWS each bucket lives in one region and requests sent
    /// to another one are rejected, so the bucket's region is discovered once and cached.
    async fn client_for_bucket(&self, bucket: &str) -> Client {
        if self.endpoint_url.is_some() {
            return self.client.clone();
        }
        let cached = self.bucket_regions.read().await.get(bucket).cloned();
        let region = match cached {
            Some(region) => region,
            // Not cached on failure, so a transient error does not pin the wrong region.
            None => match self.discover_bucket_region(bucket).await {
                Some(region) => {
                    self.bucket_regions
                        .write()
                        .await
                        .insert(bucket.to_string(), region.clone());
                    region
                }
                None => self.region.clone(),
            },
        };
        if region == self.region {
            return self.client.clone();
        }
        if let Some(client) = self.regional_clients.read().await.get(&region) {
            return client.clone();
        }
        self.regional_clients
            .write()
            .await
            .entry(region.clone())
            .or_insert_with(|| {
                build_client(&self.credentials, &region, None, self.http_client.as_ref())
            })
            .clone()
    }

    /// Region of an AWS bucket, read from the `x-amz-bucket-region` header that HeadBucket
    /// returns even when the request reaches the wrong region (301) or is denied (403).
    async fn discover_bucket_region(&self, bucket: &str) -> Option<String> {
        match self.client.head_bucket().bucket(bucket).send().await {
            Ok(resp) => resp.bucket_region().map(String::from),
            Err(e) => e
                .raw_response()
                .and_then(|r| r.headers().get("x-amz-bucket-region"))
                .map(String::from),
        }
        .filter(|region| !region.is_empty())
    }

    /// Carries on a download interrupted by a previous attempt with a ranged `GetObject`.
    ///
    /// Returns the reopened partial file, the resume offset, the object size, its ETag and the
    /// body of the remaining bytes; `None` when the download must start over (no usable point,
    /// object replaced). An error means S3 could not be reached: the point is then kept on the
    /// handle for the next attempt.
    ///
    /// Offset and size count the bytes of the local file. With a `cipher`, they are those of the
    /// decrypted content, while the body holds encrypted blocks.
    #[allow(clippy::type_complexity)]
    async fn resume_download(
        loc: &Location,
        key: &str,
        remote_path: &str,
        local_path: &std::path::Path,
        partial_path: &std::path::Path,
        transfer: &mut TransferHandle,
        cipher: Option<&Cipher>,
    ) -> Result<Option<(tokio::fs::File, u64, u64, Option<String>, ByteStream)>, AppError> {
        let Some(point) = transfer.take_resume_from() else {
            return Ok(None);
        };
        let usable = match &point {
            ResumePoint::Download {
                remote_path: rp,
                local_path: lp,
                offset,
                remote_size,
                remote_version: Some(etag),
                ..
            } if rp == remote_path && lp == local_path && *offset > 0 && offset < remote_size => {
                Some((*offset, *remote_size, etag.clone()))
            }
            _ => None,
        };
        // Encrypted content can only be read from the start of a block.
        let usable = usable.and_then(|(offset, size, etag)| {
            let start = match cipher {
                Some(_) => crypt::encrypted_offset(offset)?,
                None => offset,
            };
            Some((offset, start, size, etag))
        });
        let Some((offset, start, size, etag)) = usable else {
            crate::provider::discard_local_partial(&point).await;
            return Ok(None);
        };
        let Some(file) = reopen_partial_download_file(partial_path, offset).await else {
            crate::provider::discard_local_partial(&point).await;
            return Ok(None);
        };

        // `If-Match` guarantees the object has not been replaced since the first attempt.
        let ranged = transfer
            .guard(async {
                Ok(loc
                    .client
                    .get_object()
                    .bucket(&loc.bucket)
                    .key(key)
                    .range(format!("bytes={start}-"))
                    .if_match(&etag)
                    .send()
                    .await)
            })
            .await;
        match ranged {
            Ok(Ok(resp)) => Ok(Some((file, offset, size, Some(etag), resp.body))),
            Ok(Err(e)) => {
                let status = e.raw_response().map(|r| r.status().as_u16());
                if matches!(status, Some(412) | Some(416)) {
                    // The object changed (412) or shrank (416): start over.
                    drop(file);
                    crate::provider::discard_local_partial(&point).await;
                    Ok(None)
                } else {
                    transfer.save_resume_point(point);
                    Err(s3_failed(
                        coded("s3.download_failed", "Cannot download"),
                        remote_path,
                        &e,
                    ))
                }
            }
            Err(err) => {
                drop(file);
                crate::provider::discard_local_partial(&point).await;
                Err(err)
            }
        }
    }

    fn normalize_key(path: &str) -> String {
        path.trim_start_matches('/').to_string()
    }

    /// Size of the object at `key`, or `None` when it does not exist.
    async fn object_size(loc: &Location, key: &str) -> Result<Option<u64>, AppError> {
        match loc
            .client
            .head_object()
            .bucket(&loc.bucket)
            .key(key)
            .send()
            .await
        {
            Ok(resp) => Ok(Some(resp.content_length().unwrap_or(0).max(0) as u64)),
            Err(e) if e.as_service_error().is_some_and(|se| se.is_not_found()) => Ok(None),
            Err(e) => Err(s3_failed(
                coded("s3.metadata_failed", "Cannot read the metadata of"),
                key,
                &e,
            )),
        }
    }

    /// True when at least one object lives under `prefix`.
    async fn prefix_exists(loc: &Location, prefix: &str) -> Result<bool, AppError> {
        let resp = loc
            .client
            .list_objects_v2()
            .bucket(&loc.bucket)
            .prefix(prefix)
            .max_keys(1)
            .send()
            .await
            .map_err(|e| s3_failed(coded("s3.list_failed", "Cannot list"), prefix, &e))?;
        Ok(!resp.contents().is_empty())
    }

    async fn delete_key(loc: &Location, key: &str, failure: ErrorDetail) -> Result<(), AppError> {
        loc.client
            .delete_object()
            .bucket(&loc.bucket)
            .key(key)
            .send()
            .await
            .map_err(|e| s3_failed(failure, key, &e))?;
        Ok(())
    }

    /// Server-side copy of one object, switching to a multipart copy above 5 GiB.
    async fn copy_object_key(
        src: &Location,
        src_key: &str,
        dst: &Location,
        dst_key: &str,
        size: u64,
    ) -> Result<(), AppError> {
        if size <= MAX_SINGLE_COPY_BYTES {
            let copied = dst
                .client
                .copy_object()
                .bucket(&dst.bucket)
                .copy_source(src.copy_source(src_key))
                .key(dst_key)
                .send()
                .await;
            return match copied {
                Ok(_) => Ok(()),
                // SeaweedFS lists folder markers but cannot copy them: create the new one.
                Err(e)
                    if size == 0
                        && src_key.ends_with('/')
                        && dst_key.ends_with('/')
                        && e.code() == Some("NoSuchKey") =>
                {
                    dst.client
                        .put_object()
                        .bucket(&dst.bucket)
                        .key(dst_key)
                        .content_length(0)
                        .body(ByteStream::from(Vec::new()))
                        .send()
                        .await
                        .map_err(|e| {
                            s3_failed(coded("s3.copy_failed", "Cannot copy"), src_key, &e)
                        })?;
                    Ok(())
                }
                Err(e) => Err(s3_failed(
                    coded("s3.copy_failed", "Cannot copy"),
                    src_key,
                    &e,
                )),
            };
        }

        // Unlike CopyObject, a multipart upload does not inherit the source's headers and
        // metadata: carry them over, and pin the source revision through its ETag so every
        // part reads the same version.
        let source = src
            .client
            .head_object()
            .bucket(&src.bucket)
            .key(src_key)
            .send()
            .await
            .map_err(|e| {
                s3_failed(
                    coded("s3.metadata_failed", "Cannot read the metadata of"),
                    src_key,
                    &e,
                )
            })?;
        let size = source
            .content_length()
            .map(|len| len.max(0) as u64)
            .unwrap_or(size);
        let source_etag = source.e_tag().map(String::from);

        let upload = dst
            .client
            .create_multipart_upload()
            .bucket(&dst.bucket)
            .key(dst_key)
            .set_content_type(source.content_type().map(String::from))
            .set_content_encoding(source.content_encoding().map(String::from))
            .set_content_disposition(source.content_disposition().map(String::from))
            .set_content_language(source.content_language().map(String::from))
            .set_cache_control(source.cache_control().map(String::from))
            .set_metadata(source.metadata().cloned())
            .send()
            .await
            .map_err(|e| {
                s3_failed(
                    coded("s3.copy_failed", "Cannot start the multipart copy of"),
                    src_key,
                    &e,
                )
            })?;
        let upload_id = upload
            .upload_id()
            .ok_or_else(|| AppError::S3(internal("Multipart copy started without an upload ID")))?
            .to_string();

        let result = async {
            let mut parts = Vec::new();
            let mut offset = 0u64;
            let mut part_number = 1i32;
            while offset < size {
                let end = (offset + MULTIPART_COPY_PART_BYTES).min(size) - 1;
                let resp = dst
                    .client
                    .upload_part_copy()
                    .bucket(&dst.bucket)
                    .key(dst_key)
                    .upload_id(&upload_id)
                    .part_number(part_number)
                    .copy_source(src.copy_source(src_key))
                    .set_copy_source_if_match(source_etag.clone())
                    .copy_source_range(format!("bytes={offset}-{end}"))
                    .send()
                    .await
                    .map_err(|e| {
                        s3_failed(
                            coded("s3.copy_failed", "Cannot copy a part of"),
                            src_key,
                            &e,
                        )
                    })?;
                let etag = resp
                    .copy_part_result()
                    .and_then(|r| r.e_tag())
                    .map(String::from);
                parts.push(
                    CompletedPart::builder()
                        .set_e_tag(etag)
                        .part_number(part_number)
                        .build(),
                );
                offset = end + 1;
                part_number += 1;
            }
            dst.client
                .complete_multipart_upload()
                .bucket(&dst.bucket)
                .key(dst_key)
                .upload_id(&upload_id)
                .multipart_upload(
                    CompletedMultipartUpload::builder()
                        .set_parts(Some(parts))
                        .build(),
                )
                .send()
                .await
                .map_err(|e| {
                    s3_failed(
                        coded("s3.copy_failed", "Cannot complete the multipart copy of"),
                        src_key,
                        &e,
                    )
                })?;
            Ok::<(), AppError>(())
        }
        .await;

        if result.is_err() {
            let _ = dst
                .client
                .abort_multipart_upload()
                .bucket(&dst.bucket)
                .key(dst_key)
                .upload_id(&upload_id)
                .send()
                .await;
        }
        result
    }

    fn normalize_prefix(path: &str) -> String {
        let trimmed = path.trim_start_matches('/').trim_end_matches('/');
        if trimmed.is_empty() {
            String::new()
        } else {
            format!("{}/", trimmed)
        }
    }

    /// Recursive size of the folder at `path`. `size_of` gets the path of each object in that
    /// folder and its size: it returns the size to count, or `None` to leave the object out.
    pub(super) async fn measure(
        &self,
        path: &str,
        size_of: impl Fn(&str, u64) -> Option<u64> + Send + Sync,
    ) -> Result<DirSize, AppError> {
        let loc = self.locate(path).await?;
        let prefix = Self::normalize_prefix(&loc.path);
        let mut total = DirSize::default();
        let mut dirs = HashSet::new();
        let mut continuation_token = None;
        loop {
            let mut req = loc
                .client
                .list_objects_v2()
                .bucket(&loc.bucket)
                .prefix(&prefix);
            if let Some(token) = continuation_token {
                req = req.continuation_token(token);
            }
            let resp = req.send().await.map_err(|e| {
                s3_failed(
                    coded("s3.list_failed", "Cannot compute the size of"),
                    path,
                    &e,
                )
            })?;
            for obj in resp.contents() {
                let Some(relative) = obj.key().and_then(|k| k.strip_prefix(prefix.as_str())) else {
                    continue;
                };
                if relative.is_empty() {
                    continue;
                }
                let trimmed = relative.trim_end_matches('/');
                let size = obj.size().unwrap_or(0).max(0) as u64;
                let Some(size) = size_of(trimmed, size) else {
                    continue;
                };
                let segments: Vec<&str> = trimmed.split('/').collect();
                for depth in 1..segments.len() {
                    dirs.insert(segments[..depth].join("/"));
                }
                if relative.ends_with('/') {
                    dirs.insert(trimmed.to_string());
                } else {
                    total.file_count += 1;
                    total.total_bytes += size;
                }
            }
            match resp.next_continuation_token() {
                Some(token) if resp.is_truncated() == Some(true) => {
                    continuation_token = Some(token.to_string());
                }
                _ => break,
            }
        }
        total.dir_count = dirs.len() as u64;
        Ok(total)
    }

    /// Nonce stored in the header of the rclone-encrypted object `key`.
    async fn read_crypt_nonce(
        loc: &Location,
        key: &str,
        remote_path: &str,
        etag: Option<&str>,
    ) -> Result<crypt::Nonce, AppError> {
        let failed = || coded("s3.download_failed", "Cannot download");
        let resp = loc
            .client
            .get_object()
            .bucket(&loc.bucket)
            .key(key)
            .range(format!("bytes=0-{}", crypt::HEADER_SIZE - 1))
            .set_if_match(etag.map(String::from))
            .send()
            .await
            .map_err(|e| s3_failed(failed(), remote_path, &e))?;
        let header = read_body_head(resp.body, crypt::HEADER_SIZE, failed(), remote_path).await?;
        crypt::parse_header(&header)
    }

    /// Reads at most the first `len` bytes (at least 1) of the object at `path`.
    pub(super) async fn read_head(&self, path: &str, len: usize) -> Result<Vec<u8>, AppError> {
        let loc = self.locate(path).await?;
        let key = Self::normalize_key(&loc.path);
        let failed = || coded("s3.preview_failed", "Cannot preview");
        let resp = loc
            .client
            .get_object()
            .bucket(&loc.bucket)
            .key(key)
            .range(format!("bytes=0-{}", len - 1))
            .send()
            .await
            .map_err(|e| s3_failed(failed(), path, &e))?;
        read_body_head(resp.body, len, failed(), path).await
    }

    /// Downloads the object at `storage_path`, decrypting it when a `cipher` is given.
    /// `remote_path` is the path shown to the user, which differs when names are encrypted.
    pub(super) async fn download(
        &self,
        storage_path: &str,
        remote_path: String,
        local_path: PathBuf,
        transfer: &mut TransferHandle,
        cipher: Option<&Cipher>,
    ) -> Result<(), AppError> {
        let loc = self.locate(storage_path).await?;
        let key = Self::normalize_key(&loc.path);
        if key.is_empty() || key.ends_with('/') {
            return Err(is_directory(&remote_path));
        }

        if let Some(parent) = local_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let partial_path = partial_download_path(&local_path, transfer.id());

        let resumed = Self::resume_download(
            &loc,
            &key,
            &remote_path,
            &local_path,
            &partial_path,
            transfer,
            cipher,
        )
        .await?;
        let (mut file, offset, total_bytes, etag, mut body) = match resumed {
            Some(resumed) => resumed,
            None => {
                let resp = transfer
                    .guard(async {
                        loc.client
                            .get_object()
                            .bucket(&loc.bucket)
                            .key(&key)
                            .send()
                            .await
                            .map_err(|e| {
                                s3_failed(
                                    coded("s3.download_failed", "Cannot download"),
                                    &remote_path,
                                    &e,
                                )
                            })
                    })
                    .await?;
                let object_bytes = resp.content_length().unwrap_or(0) as u64;
                let total_bytes = match cipher {
                    Some(_) => crypt::decrypted_size(object_bytes)
                        .ok_or_else(|| not_rclone_encrypted(&remote_path))?,
                    None => object_bytes,
                };
                let etag = resp.e_tag().map(String::from);
                let file = create_partial_download_file(&partial_path).await?;
                (file, 0, total_bytes, etag, resp.body)
            }
        };

        transfer.start_at(total_bytes, offset);

        let mut written = offset;
        let mut decryptor = match cipher {
            Some(cipher) if offset > 0 => {
                // The nonce is in the header, before the range being resumed.
                match transfer
                    .guard(Self::read_crypt_nonce(
                        &loc,
                        &key,
                        &remote_path,
                        etag.as_deref(),
                    ))
                    .await
                {
                    Ok(nonce) => Some(Decryptor::resume(cipher, nonce, offset)),
                    Err(err) => {
                        drop(file);
                        if matches!(err, AppError::S3(_)) {
                            transfer.save_resume_point(ResumePoint::Download {
                                remote_path,
                                local_path,
                                partial_path,
                                offset,
                                remote_size: total_bytes,
                                remote_version: etag,
                            });
                        } else {
                            let _ = tokio::fs::remove_file(&partial_path).await;
                        }
                        return Err(err);
                    }
                }
            }
            Some(cipher) => Some(Decryptor::new(cipher)),
            None => None,
        };
        let copy_result: Result<(), AppError> = async {
            loop {
                transfer.checkpoint().await?;

                let next = transfer
                    .guard(async {
                        body.next().await.transpose().map_err(|e| {
                            AppError::S3(
                                coded(
                                    "s3.download_failed",
                                    format!("Cannot download '{remote_path}': {e}"),
                                )
                                .with("path", &remote_path)
                                .with("detail", e),
                            )
                        })
                    })
                    .await?;
                let Some(chunk) = next else { break };
                let chunk = match decryptor.as_mut() {
                    Some(decryptor) => decryptor.push(&chunk)?.into(),
                    None => chunk,
                };

                file.write_all(&chunk).await?;
                written += chunk.len() as u64;
                transfer.advance(chunk.len() as u64);
            }
            if let Some(decryptor) = decryptor.take() {
                let last = decryptor.finish()?;
                file.write_all(&last).await?;
                written += last.len() as u64;
                transfer.advance(last.len() as u64);
                if written != total_bytes {
                    return Err(AppError::S3(
                        coded(
                            "s3.download_failed",
                            format!("Cannot download '{remote_path}': incomplete object"),
                        )
                        .with("path", &remote_path)
                        .with("detail", format!("{written}/{total_bytes}")),
                    ));
                }
            }
            file.flush().await?;
            Ok(())
        }
        .await;

        if let Err(err) = copy_result {
            // Without an ETag a resumed request could not be pinned to this revision of the
            // object, so the partial data is only kept when there is one.
            // Content that cannot be decrypted will not be on the next attempt either.
            let kept = !matches!(err, AppError::Cancelled(_) | AppError::Config(_))
                && written > 0
                && etag.is_some()
                && file.flush().await.is_ok();
            drop(file);
            if kept {
                transfer.save_resume_point(ResumePoint::Download {
                    remote_path,
                    local_path,
                    partial_path,
                    offset: written,
                    remote_size: total_bytes,
                    remote_version: etag,
                });
            } else {
                let _ = tokio::fs::remove_file(&partial_path).await;
            }
            return Err(err);
        }
        drop(file);
        finalize_partial_download(&partial_path, &local_path).await?;

        transfer.complete();
        Ok(())
    }
}

const NO_SUCH_UPLOAD: &str = "NoSuchUpload";

/// Whether S3 reported that a multipart upload no longer exists (aborted, completed, expired).
fn is_no_such_upload<E: ProvideErrorMetadata>(err: &E) -> bool {
    err.code() == Some(NO_SUCH_UPLOAD)
}

/// Text of an SDK error with its S3 code: the bare `Display` of a service error only says
/// "service error", which neither the user nor callers matching on the code can use.
fn sdk_error_text<E: ProvideErrorMetadata + std::fmt::Display>(err: &E) -> String {
    match err.code() {
        Some(code) => format!("{err} ({code})"),
        None => err.to_string(),
    }
}

/// Whether the multipart ETag `etag` (`"<md5>-<parts>"`) is consistent with `part_count` parts.
/// ETags without a part suffix (some S3-compatible servers) are accepted.
fn multipart_etag_matches(etag: Option<&str>, part_count: usize) -> bool {
    match etag
        .map(|e| e.trim_matches('"'))
        .and_then(|e| e.rsplit_once('-'))
    {
        Some((_, parts)) => parts == part_count.to_string(),
        None => true,
    }
}

/// Whether the object `key` looks like the result of completing our multipart upload:
/// same size and an ETag built from the same number of parts.
async fn multipart_landed(loc: &Location, key: &str, total_bytes: u64, part_count: usize) -> bool {
    match loc
        .client
        .head_object()
        .bucket(&loc.bucket)
        .key(key)
        .send()
        .await
    {
        Ok(head) => {
            head.content_length() == Some(total_bytes as i64)
                && multipart_etag_matches(head.e_tag(), part_count)
        }
        Err(_) => false,
    }
}

#[async_trait]
impl StorageProvider for S3Provider {
    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, AppError> {
        if self.bucket.is_none() && split_bucket_path(path).is_none() {
            return self.list_buckets().await;
        }
        let loc = self.locate(path).await?;
        let prefix = Self::normalize_prefix(&loc.path);

        let mut entries = Vec::new();
        let mut seen_dirs = HashSet::new();
        let mut continuation_token = None;

        loop {
            let mut req = loc
                .client
                .list_objects_v2()
                .bucket(&loc.bucket)
                .prefix(&prefix)
                .delimiter("/");

            if let Some(token) = continuation_token {
                req = req.continuation_token(token);
            }

            let resp = req
                .send()
                .await
                .map_err(|e| s3_failed(coded("s3.list_failed", "Cannot list"), path, &e))?;

            // 1. Common prefixes (folders)
            for cp in resp.common_prefixes() {
                if let Some(prefix_str) = cp.prefix() {
                    let clean = prefix_str.trim_end_matches('/');
                    let name = clean.split('/').next_back().unwrap_or(clean).to_string();
                    let full_path = loc.explorer_path(clean);

                    if seen_dirs.insert(full_path.clone()) {
                        entries.push(FileEntry {
                            name,
                            path: full_path,
                            is_dir: true,
                            is_symlink: false,
                            size: 0,
                            // Virtual folders carry no timestamp in S3.
                            modified_at: String::new(),
                            permissions: Some("drwxr-xr-x".into()),
                            owner: None,
                            group: None,
                            etag: None,
                        });
                    }
                }
            }

            // 2. Objects (files & directory placeholders)
            for obj in resp.contents() {
                if let Some(key) = obj.key() {
                    // Ignore folder placeholder objects matching the current prefix itself
                    if key == prefix {
                        continue;
                    }

                    if key.ends_with('/') {
                        let clean = key.trim_end_matches('/');
                        let name = clean.split('/').next_back().unwrap_or(clean).to_string();
                        let full_path = loc.explorer_path(clean);

                        if seen_dirs.insert(full_path.clone()) {
                            let modified_at = obj
                                .last_modified()
                                .and_then(|dt| dt.to_millis().ok())
                                .map(rfc3339_from_millis)
                                .unwrap_or_default();

                            entries.push(FileEntry {
                                name,
                                path: full_path,
                                is_dir: true,
                                is_symlink: false,
                                size: 0,
                                modified_at,
                                permissions: Some("drwxr-xr-x".into()),
                                owner: None,
                                group: None,
                                etag: None,
                            });
                        }
                        continue;
                    }

                    let name = key.split('/').next_back().unwrap_or(key).to_string();
                    let full_path = loc.explorer_path(key);
                    let size = obj.size().unwrap_or(0) as u64;

                    let modified_at = obj
                        .last_modified()
                        .and_then(|dt| dt.to_millis().ok())
                        .map(rfc3339_from_millis)
                        .unwrap_or_default();

                    let etag = obj.e_tag().map(|e| e.trim_matches('"').to_string());

                    entries.push(FileEntry {
                        name,
                        path: full_path,
                        is_dir: false,
                        is_symlink: false,
                        size,
                        modified_at,
                        permissions: Some("-rw-r--r--".into()),
                        owner: None,
                        group: None,
                        etag,
                    });
                }
            }

            if resp.is_truncated().unwrap_or(false) && resp.next_continuation_token().is_some() {
                continuation_token = resp.next_continuation_token().map(String::from);
            } else {
                break;
            }
        }

        Ok(entries)
    }

    async fn create_dir(&self, path: &str) -> Result<(), AppError> {
        let loc = self.locate(path).await?;
        let key = Self::normalize_prefix(&loc.path);
        if key.is_empty() {
            if !loc.root.is_empty() {
                return Err(AppError::InvalidPath(coded(
                    "s3.bucket_creation_unsupported",
                    "Buckets cannot be created from here",
                )));
            }
            return Ok(());
        }

        loc.client
            .put_object()
            .bucket(&loc.bucket)
            .key(&key)
            .content_length(0)
            .body(ByteStream::from(Vec::new()))
            .send()
            .await
            .map_err(|e| {
                s3_failed(
                    coded("s3.create_failed", "Cannot create the folder"),
                    path,
                    &e,
                )
            })?;

        Ok(())
    }

    async fn delete(&self, path: &str, is_dir: bool) -> Result<(), AppError> {
        let loc = self.locate(path).await?;
        if !is_dir {
            let key = Self::normalize_key(&loc.path);
            if key.is_empty() {
                return Err(bucket_root_action());
            }
            loc.client
                .delete_object()
                .bucket(&loc.bucket)
                .key(key)
                .send()
                .await
                .map_err(|e| s3_failed(coded("s3.delete_failed", "Cannot delete"), path, &e))?;
            return Ok(());
        }

        // For directories, delete all objects recursively matching the prefix
        let prefix = Self::normalize_prefix(&loc.path);
        if prefix.is_empty() {
            return Err(bucket_root_action());
        }

        // Folder markers go last, deepest first: SeaweedFS keeps showing a folder whose marker
        // was deleted before its content.
        let mut markers = Vec::new();
        let mut continuation_token = None;
        loop {
            let mut req = loc
                .client
                .list_objects_v2()
                .bucket(&loc.bucket)
                .prefix(&prefix);

            if let Some(token) = continuation_token {
                req = req.continuation_token(token);
            }

            let resp = req.send().await.map_err(|e| {
                s3_failed(
                    coded("s3.list_failed", "Cannot list for deletion"),
                    path,
                    &e,
                )
            })?;

            for obj in resp.contents() {
                if let Some(key) = obj.key() {
                    if key.ends_with('/') {
                        markers.push(key.to_string());
                        continue;
                    }
                    Self::delete_key(&loc, key, coded("s3.delete_failed", "Cannot delete")).await?;
                }
            }

            if resp.is_truncated().unwrap_or(false) {
                continuation_token = resp.next_continuation_token().map(|s| s.to_string());
            } else {
                break;
            }
        }
        for key in markers.iter().rev() {
            Self::delete_key(&loc, key, coded("s3.delete_failed", "Cannot delete")).await?;
        }

        Ok(())
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<(), AppError> {
        let src = self.locate(old_path).await?;
        let dst = self.locate(new_path).await?;
        let old_key = Self::normalize_key(&src.path);
        let new_key = Self::normalize_key(&dst.path);

        if old_key.is_empty() || new_key.is_empty() {
            return Err(invalid_destination(new_path));
        }

        let file_size = if old_path.ends_with('/') || new_path.ends_with('/') {
            None
        } else {
            src.client
                .head_object()
                .bucket(&src.bucket)
                .key(&old_key)
                .send()
                .await
                .ok()
                .map(|head| head.content_length().unwrap_or(0).max(0) as u64)
        };

        if let Some(size) = file_size {
            // S3 rename = copy + delete
            Self::copy_object_key(&src, &old_key, &dst, &new_key, size).await?;

            src.client
                .delete_object()
                .bucket(&src.bucket)
                .key(&old_key)
                .send()
                .await
                .map_err(|e| {
                    s3_failed(
                        coded(
                            "s3.rename_cleanup_failed",
                            "Copied, but cannot delete the original",
                        ),
                        old_path,
                        &e,
                    )
                })?;

            return Ok(());
        }

        // Directory rename
        let old_prefix = Self::normalize_prefix(&src.path);
        let new_prefix = Self::normalize_prefix(&dst.path);

        if src.bucket == dst.bucket && new_prefix.starts_with(&old_prefix) {
            return Err(AppError::InvalidPath(coded(
                "fs.move_into_itself",
                "Cannot move a folder into itself",
            )));
        }

        let cleanup_failure = || {
            coded(
                "s3.rename_cleanup_failed",
                "Copied, but cannot delete the original",
            )
        };
        // Deleted last, deepest first, as in `delete`.
        let mut markers = Vec::new();
        let mut continuation_token = None;
        loop {
            let mut req = src
                .client
                .list_objects_v2()
                .bucket(&src.bucket)
                .prefix(&old_prefix);

            if let Some(token) = continuation_token {
                req = req.continuation_token(token);
            }

            let resp = req.send().await.map_err(|e| {
                s3_failed(
                    coded("s3.list_failed", "Cannot list for renaming"),
                    old_path,
                    &e,
                )
            })?;

            for obj in resp.contents() {
                if let Some(key) = obj.key() {
                    let relative = key.strip_prefix(&old_prefix).unwrap_or(key);
                    let target_key = format!("{}{}", new_prefix, relative);
                    let size = obj.size().unwrap_or(0).max(0) as u64;

                    Self::copy_object_key(&src, key, &dst, &target_key, size).await?;

                    if key.ends_with('/') {
                        markers.push(key.to_string());
                        continue;
                    }
                    Self::delete_key(&src, key, cleanup_failure()).await?;
                }
            }

            if resp.is_truncated().unwrap_or(false) {
                continuation_token = resp.next_continuation_token().map(|s| s.to_string());
            } else {
                break;
            }
        }
        for key in markers.iter().rev() {
            Self::delete_key(&src, key, cleanup_failure()).await?;
        }

        Ok(())
    }

    async fn create_file(&self, path: &str) -> Result<(), AppError> {
        let loc = self.locate(path).await?;
        let key = Self::normalize_key(&loc.path);
        if key.is_empty() || key.ends_with('/') {
            return Err(AppError::InvalidPath(
                coded("fs.invalid_name", format!("Invalid name: '{path}'")).with("name", path),
            ));
        }
        if Self::object_size(&loc, &key).await?.is_some()
            || Self::prefix_exists(&loc, &format!("{key}/")).await?
        {
            return Err(already_exists(path));
        }
        loc.client
            .put_object()
            .bucket(&loc.bucket)
            .key(&key)
            .content_length(0)
            .body(ByteStream::from(Vec::new()))
            .send()
            .await
            .map_err(|e| s3_failed(coded("s3.create_failed", "Cannot create"), path, &e))?;
        Ok(())
    }

    async fn copy(&self, src: &str, dst: &str, is_dir: bool) -> Result<(), AppError> {
        let src_loc = self.locate(src).await?;
        let dst_loc = self.locate(dst).await?;
        if !is_dir {
            let src_key = Self::normalize_key(&src_loc.path);
            let dst_key = Self::normalize_key(&dst_loc.path);
            if src_key.is_empty() || dst_key.is_empty() || dst_key.ends_with('/') {
                return Err(invalid_destination(dst));
            }
            let size = Self::object_size(&src_loc, &src_key)
                .await?
                .ok_or_else(|| {
                    AppError::NotFound(
                        coded("remote.not_found", format!("Object not found: {src}"))
                            .with("path", src),
                    )
                })?;
            // A visible name is taken by an object or by a folder prefix.
            if Self::object_size(&dst_loc, &dst_key).await?.is_some()
                || Self::prefix_exists(&dst_loc, &format!("{dst_key}/")).await?
            {
                return Err(already_exists(dst));
            }
            return Self::copy_object_key(&src_loc, &src_key, &dst_loc, &dst_key, size).await;
        }

        let src_prefix = Self::normalize_prefix(&src_loc.path);
        let dst_prefix = Self::normalize_prefix(&dst_loc.path);
        if src_prefix.is_empty() || dst_prefix.is_empty() {
            return Err(bucket_root_action());
        }
        if src_loc.bucket == dst_loc.bucket && is_same_or_inside(&src_prefix, &dst_prefix) {
            return Err(AppError::InvalidPath(coded(
                "fs.copy_into_itself",
                "Cannot copy a folder into itself",
            )));
        }
        if Self::prefix_exists(&dst_loc, &dst_prefix).await?
            || Self::object_size(&dst_loc, dst_prefix.trim_end_matches('/'))
                .await?
                .is_some()
        {
            return Err(already_exists(dst));
        }

        // Snapshot the listing first so objects created by the copy itself are never revisited.
        let mut objects = Vec::new();
        let mut continuation_token = None;
        loop {
            let mut req = src_loc
                .client
                .list_objects_v2()
                .bucket(&src_loc.bucket)
                .prefix(&src_prefix);
            if let Some(token) = continuation_token {
                req = req.continuation_token(token);
            }
            let resp = req.send().await.map_err(|e| {
                s3_failed(coded("s3.list_failed", "Cannot list for copying"), src, &e)
            })?;
            for obj in resp.contents() {
                if let Some(key) = obj.key() {
                    objects.push((key.to_string(), obj.size().unwrap_or(0).max(0) as u64));
                }
            }
            match resp.next_continuation_token() {
                Some(token) if resp.is_truncated() == Some(true) => {
                    continuation_token = Some(token.to_string());
                }
                _ => break,
            }
        }

        if objects.is_empty() {
            // Empty virtual folder: materialise the destination marker.
            return self.create_dir(dst).await;
        }
        for (key, size) in objects {
            let relative = key.strip_prefix(&src_prefix).unwrap_or(&key);
            let target_key = format!("{dst_prefix}{relative}");
            Self::copy_object_key(&src_loc, &key, &dst_loc, &target_key, size).await?;
        }
        Ok(())
    }

    async fn dir_size(&self, path: &str) -> Result<DirSize, AppError> {
        self.measure(path, |_, size| Some(size)).await
    }

    async fn fingerprint(&self, path: &str) -> Result<RemoteFingerprint, AppError> {
        let loc = self.locate(path).await?;
        let key = Self::normalize_key(&loc.path);
        if key.is_empty() || key.ends_with('/') {
            return Err(is_directory(path));
        }
        let resp = loc
            .client
            .head_object()
            .bucket(&loc.bucket)
            .key(&key)
            .send()
            .await
            .map_err(|e| {
                if e.as_service_error().is_some_and(|se| se.is_not_found()) {
                    AppError::NotFound(
                        coded("remote.not_found", format!("Object not found: {path}"))
                            .with("path", path),
                    )
                } else {
                    s3_failed(
                        coded("s3.metadata_failed", "Cannot read the metadata of"),
                        path,
                        &e,
                    )
                }
            })?;
        Ok(RemoteFingerprint {
            size: resp.content_length().unwrap_or(0).max(0) as u64,
            modified: resp
                .last_modified()
                .and_then(|dt| dt.to_millis().ok())
                .map(|ms| ms.to_string()),
            etag: resp.e_tag().map(|e| e.trim_matches('"').to_string()),
        })
    }

    async fn read_preview(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, AppError> {
        let max_bytes = crate::provider::clamp_preview_len(max_bytes);
        if max_bytes == 0 {
            return Ok(Vec::new());
        }
        self.read_head(path, max_bytes).await
    }

    async fn discard_resume_point(&self, point: ResumePoint) -> bool {
        match point {
            ResumePoint::S3Multipart {
                remote_path,
                upload_id,
                ..
            } => {
                let Ok(loc) = self.locate(&remote_path).await else {
                    return false;
                };
                match loc
                    .client
                    .abort_multipart_upload()
                    .bucket(&loc.bucket)
                    .key(Self::normalize_key(&loc.path))
                    .upload_id(upload_id)
                    .send()
                    .await
                {
                    Ok(_) => true,
                    // The server answered (upload already gone, or refused): retrying later
                    // would not do better. Only an unreachable server is worth another try.
                    Err(e) => matches!(e, aws_sdk_s3::error::SdkError::ServiceError(_)),
                }
            }
            other => {
                crate::provider::discard_local_partial(&other).await;
                true
            }
        }
    }

    async fn presigned_url(&self, path: &str, expires_in_secs: u64) -> Result<String, AppError> {
        if expires_in_secs == 0 || expires_in_secs > MAX_PRESIGN_EXPIRY_SECS {
            return Err(AppError::Config(coded(
                "share.invalid_duration",
                format!(
                    "The validity must be between 1 second and 7 days (got {expires_in_secs} s)"
                ),
            )));
        }
        let loc = self.locate(path).await?;
        let key = Self::normalize_key(&loc.path);
        if key.is_empty() || key.ends_with('/') {
            return Err(AppError::InvalidPath(
                coded(
                    "share.folder",
                    format!("'{path}' is a folder: only files can be shared"),
                )
                .with("path", path),
            ));
        }
        let presigning = PresigningConfig::expires_in(Duration::from_secs(expires_in_secs))
            .map_err(|e| AppError::Config(internal(format!("Invalid presigning duration: {e}"))))?;
        let request = loc
            .client
            .get_object()
            .bucket(&loc.bucket)
            .key(&key)
            .presigned(presigning)
            .await
            .map_err(|e| {
                s3_failed(
                    coded("s3.share_link_failed", "Cannot create a share link for"),
                    path,
                    &e,
                )
            })?;
        Ok(request.uri().to_string())
    }

    async fn walk(&self, root: &str) -> Result<Vec<WalkEntry>, AppError> {
        let loc = self.locate(root).await?;
        let prefix = Self::normalize_prefix(&loc.path);
        let mut files = Vec::new();
        let mut dirs = BTreeSet::new();
        let mut continuation_token = None;

        loop {
            let mut req = loc
                .client
                .list_objects_v2()
                .bucket(&loc.bucket)
                .prefix(&prefix);
            if let Some(token) = continuation_token {
                req = req.continuation_token(token);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| s3_failed(coded("s3.list_failed", "Cannot list"), root, &e))?;

            for obj in resp.contents() {
                let Some(key) = obj.key() else { continue };
                let Some(relative) = key.strip_prefix(prefix.as_str()) else {
                    continue;
                };
                if relative.is_empty() {
                    continue; // marker of the root itself
                }
                if !is_safe_relative_path(relative.trim_end_matches('/')) {
                    continue;
                }
                // Every intermediate prefix is a (virtual) directory.
                let segments: Vec<&str> = relative.trim_end_matches('/').split('/').collect();
                for depth in 1..segments.len() {
                    dirs.insert(segments[..depth].join("/"));
                }
                if relative.ends_with('/') {
                    dirs.insert(relative.trim_end_matches('/').to_string());
                } else {
                    files.push(WalkEntry {
                        relative_path: relative.to_string(),
                        is_dir: false,
                        is_symlink: false,
                        size: obj.size().unwrap_or(0).max(0) as u64,
                    });
                }
                if files.len() + dirs.len() > MAX_WALK_ENTRIES {
                    return Err(too_many_entries());
                }
            }

            match resp.next_continuation_token() {
                Some(token) if resp.is_truncated() == Some(true) => {
                    continuation_token = Some(token.to_string());
                }
                _ => break,
            }
        }

        let mut entries: Vec<WalkEntry> = dirs
            .into_iter()
            .map(|relative_path| WalkEntry {
                relative_path,
                is_dir: true,
                is_symlink: false,
                size: 0,
            })
            .collect();
        entries.extend(files);
        Ok(entries)
    }

    async fn download_file(
        &self,
        remote_path: String,
        local_path: PathBuf,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        let storage_path = remote_path.clone();
        self.download(&storage_path, remote_path, local_path, transfer, None)
            .await
    }

    async fn upload_file(
        &self,
        local_path: PathBuf,
        remote_path: String,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        let loc = self.locate(&remote_path).await?;
        let key = Self::normalize_key(&loc.path);
        if key.is_empty() || key.ends_with('/') {
            return Err(invalid_destination(&remote_path));
        }

        let metadata = tokio::fs::metadata(&local_path).await?;
        let total_bytes = metadata.len();
        let source = LocalFileStamp::of(&metadata);

        transfer.start(total_bytes);

        const MULTIPART_THRESHOLD: u64 = 32 * 1024 * 1024; // 32 MB
        const CHUNK_SIZE: usize = 8 * 1024 * 1024; // 8 MB

        // Multipart upload left by an interrupted attempt: its parts are still on S3.
        let mut resumed: Option<(String, Vec<(i32, Option<String>)>)> = None;
        if let Some(point) = transfer.take_resume_from() {
            match point {
                ResumePoint::S3Multipart {
                    local_path: ref lp,
                    remote_path: ref rp,
                    ref upload_id,
                    part_size,
                    ref parts,
                    source: ref src,
                } if lp == &local_path
                    && rp == &remote_path
                    && src.matches(&source)
                    && part_size == CHUNK_SIZE as u64
                    && total_bytes > MULTIPART_THRESHOLD =>
                {
                    resumed = Some((upload_id.clone(), parts.clone()));
                }
                other => {
                    self.discard_resume_point(other).await;
                }
            }
        }

        if total_bytes > MULTIPART_THRESHOLD {
            let resumed_upload_id = resumed.as_ref().map(|(id, _)| id.clone());
            let multipart = match resumed_upload_id {
                Some(id) => Ok(id),
                None => transfer
                    .guard(async {
                        loc.client
                            .create_multipart_upload()
                            .bucket(&loc.bucket)
                            .key(&key)
                            .send()
                            .await
                            .map_err(|e| {
                                log::error!("S3 multipart init failed: {}", sdk_error_text(&e));
                                s3_failed(
                                    coded(
                                        "s3.upload_failed",
                                        "Cannot start the multipart upload of",
                                    ),
                                    &remote_path,
                                    &e,
                                )
                            })
                    })
                    .await
                    .and_then(|multipart| {
                        multipart.upload_id().map(String::from).ok_or_else(|| {
                            AppError::S3(internal("Multipart upload started without an upload ID"))
                        })
                    }),
            };
            let upload_id_owned = multipart?;
            let upload_id = upload_id_owned.as_str();

            let previous_parts = resumed.map(|(_, parts)| parts).unwrap_or_default();
            let mut uploaded: Vec<(i32, Option<String>)> = previous_parts.clone();

            let upload_result: Result<(), AppError> = async {
                use tokio::io::{AsyncReadExt, AsyncSeekExt};

                let mut file = tokio::fs::File::open(&local_path).await.map_err(|e| {
                    AppError::Io(
                        coded(
                            "transfer.local_read_failed",
                            format!("Cannot read the local file {}: {e}", local_path.display()),
                        )
                        .with("path", local_path.display())
                        .with("detail", e),
                    )
                })?;

                let offset = previous_parts.len() as u64 * CHUNK_SIZE as u64;
                if offset > 0 {
                    file.seek(std::io::SeekFrom::Start(offset))
                        .await
                        .map_err(|e| {
                            AppError::Io(
                                coded(
                                    "transfer.local_read_failed",
                                    format!(
                                        "Cannot read the local file {}: {e}",
                                        local_path.display()
                                    ),
                                )
                                .with("path", local_path.display())
                                .with("detail", e),
                            )
                        })?;
                    transfer.start_at(total_bytes, offset);
                }

                let mut part_number = previous_parts.len() as i32 + 1;
                let mut completed_parts: Vec<CompletedPart> = previous_parts
                    .iter()
                    .map(|(number, etag)| {
                        CompletedPart::builder()
                            .part_number(*number)
                            .set_e_tag(etag.clone())
                            .build()
                    })
                    .collect();

                loop {
                    transfer.checkpoint().await?;

                    // A new buffer for each part: the SDK takes it over, to send it again after a
                    // network failure. Reusing one would mean keeping a second copy of the part.
                    let mut buffer = vec![0u8; CHUNK_SIZE];
                    let mut bytes_read_total = 0;
                    while bytes_read_total < CHUNK_SIZE {
                        let n = file
                            .read(&mut buffer[bytes_read_total..])
                            .await
                            .map_err(|e| {
                                AppError::Io(
                                    coded(
                                        "transfer.local_read_failed",
                                        format!(
                                            "Cannot read the local file {}: {e}",
                                            local_path.display()
                                        ),
                                    )
                                    .with("path", local_path.display())
                                    .with("detail", e),
                                )
                            })?;
                        if n == 0 {
                            break;
                        }
                        bytes_read_total += n;
                    }

                    if bytes_read_total == 0 {
                        break;
                    }

                    buffer.truncate(bytes_read_total);
                    let part_body = ByteStream::from(buffer);
                    let part_resp = transfer
                        .guard(async {
                            loc.client
                                .upload_part()
                                .bucket(&loc.bucket)
                                .key(&key)
                                .upload_id(upload_id)
                                .part_number(part_number)
                                .body(part_body)
                                .send()
                                .await
                                .map_err(|e| {
                                    log::error!(
                                        "S3 upload of part {part_number} failed: {}",
                                        sdk_error_text(&e)
                                    );
                                    s3_failed(
                                        coded("s3.upload_failed", "Cannot upload a part of"),
                                        &remote_path,
                                        &e,
                                    )
                                })
                        })
                        .await?;

                    let etag = part_resp.e_tag().map(String::from);
                    uploaded.push((part_number, etag.clone()));
                    completed_parts.push(
                        CompletedPart::builder()
                            .part_number(part_number)
                            .set_e_tag(etag)
                            .build(),
                    );

                    part_number += 1;
                    transfer.advance(bytes_read_total as u64);
                }

                transfer.checkpoint().await?;

                let part_count = completed_parts.len();
                let completed_upload = CompletedMultipartUpload::builder()
                    .set_parts(Some(completed_parts))
                    .build();

                transfer
                    .guard(async {
                        let completed = loc
                            .client
                            .complete_multipart_upload()
                            .bucket(&loc.bucket)
                            .key(&key)
                            .upload_id(upload_id)
                            .multipart_upload(completed_upload)
                            .send()
                            .await;
                        match completed {
                            Ok(_) => Ok(()),
                            // A previous completion may have succeeded with its response lost:
                            // the upload ID is then gone but the object is in place.
                            Err(e)
                                if is_no_such_upload(&e)
                                    && multipart_landed(&loc, &key, total_bytes, part_count)
                                        .await =>
                            {
                                Ok(())
                            }
                            Err(e) => {
                                log::error!(
                                    "S3 multipart completion failed: {}",
                                    sdk_error_text(&e)
                                );
                                Err(s3_failed(
                                    coded("s3.upload_failed", "Cannot complete the upload of"),
                                    &remote_path,
                                    &e,
                                ))
                            }
                        }
                    })
                    .await?;
                Ok(())
            }
            .await;

            if let Err(err) = upload_result {
                // After a failure the parts already sent are kept for a retry; the manager
                // aborts the upload if the transfer is discarded instead.
                // An upload aborted or expired server-side (NoSuchUpload) cannot be resumed.
                if !matches!(err, AppError::Cancelled(_))
                    && !uploaded.is_empty()
                    && !err.to_string().contains(NO_SUCH_UPLOAD)
                {
                    transfer.save_resume_point(ResumePoint::S3Multipart {
                        local_path,
                        remote_path,
                        upload_id: upload_id_owned,
                        part_size: CHUNK_SIZE as u64,
                        parts: uploaded,
                        source,
                    });
                    return Err(err);
                }
                // Release already-uploaded parts (otherwise the provider keeps billing for them).
                let _ = loc
                    .client
                    .abort_multipart_upload()
                    .bucket(&loc.bucket)
                    .key(&key)
                    .upload_id(upload_id)
                    .send()
                    .await;
                return Err(err);
            }
        } else {
            let data = tokio::fs::read(&local_path).await.map_err(|e| {
                AppError::Io(
                    coded(
                        "transfer.local_read_failed",
                        format!("Cannot read the local file {}: {e}", local_path.display()),
                    )
                    .with("path", local_path.display())
                    .with("detail", e),
                )
            })?;
            let body = ByteStream::from(data);

            transfer.checkpoint().await?;
            transfer
                .guard(async {
                    loc.client
                        .put_object()
                        .bucket(&loc.bucket)
                        .key(&key)
                        .content_length(total_bytes as i64)
                        .body(body)
                        .send()
                        .await
                        .map_err(|e| {
                            log::error!("S3 put_object failed: {}", sdk_error_text(&e));
                            s3_failed(coded("s3.upload_failed", "Cannot upload"), &remote_path, &e)
                        })
                })
                .await?;
        }

        transfer.complete();
        Ok(())
    }

    async fn set_permissions(
        &self,
        _path: &str,
        _mode: Option<u32>,
        _owner: Option<&str>,
        _group: Option<&str>,
        _recursive: bool,
    ) -> Result<(), AppError> {
        Err(AppError::Config(coded(
            "s3.permissions_unsupported",
            "S3 storage has no POSIX permissions or owners",
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multipart_etag_must_match_part_count() {
        assert!(multipart_etag_matches(Some("\"abc-3\""), 3));
        assert!(!multipart_etag_matches(Some("\"abc-2\""), 3));
        // Servers that do not suffix multipart ETags cannot be checked on that.
        assert!(multipart_etag_matches(Some("\"abc\""), 3));
        assert!(multipart_etag_matches(None, 3));
    }

    #[test]
    fn test_normalize_key() {
        assert_eq!(S3Provider::normalize_key("file.txt"), "file.txt");
        assert_eq!(S3Provider::normalize_key("/file.txt"), "file.txt");
        assert_eq!(
            S3Provider::normalize_key("///deep/folder/doc.pdf"),
            "deep/folder/doc.pdf"
        );
        assert_eq!(
            S3Provider::normalize_key("\\windows\\path.txt"),
            "\\windows\\path.txt"
        );
    }

    #[test]
    fn test_normalize_prefix() {
        assert_eq!(S3Provider::normalize_prefix(""), "");
        assert_eq!(S3Provider::normalize_prefix("/"), "");
        assert_eq!(S3Provider::normalize_prefix("folder"), "folder/");
        assert_eq!(S3Provider::normalize_prefix("/folder/"), "folder/");
        assert_eq!(
            S3Provider::normalize_prefix("nested/folder/sub"),
            "nested/folder/sub/"
        );
        assert_eq!(
            S3Provider::normalize_prefix("///nested/folder/"),
            "nested/folder/"
        );
    }

    #[tokio::test]
    async fn test_s3_fingerprint_rejects_directories_and_empty() {
        let provider = S3Provider::new(S3ConnectConfig {
            profile_id: "test-profile".into(),
            bucket: "my-bucket".into(),
            all_buckets: false,
            endpoint: None,
            region: Some("us-east-1".into()),
            access_key: "dummy".into(),
            secret_key: Some("dummy".into()),
            force_path_style: None,
            rclone_crypt: false,
            crypt_password: None,
            crypt_salt: None,
            proxy: None,
        })
        .await
        .unwrap();

        let err_root = provider.fingerprint("/").await.unwrap_err();
        assert!(matches!(err_root, AppError::InvalidPath(_)));

        let err_dir = provider.fingerprint("folder/").await.unwrap_err();
        assert!(matches!(err_dir, AppError::InvalidPath(_)));

        let err_empty = provider.fingerprint("").await.unwrap_err();
        assert!(matches!(err_empty, AppError::InvalidPath(_)));
    }

    #[test]
    fn test_metadata_endpoints_are_rejected() {
        for ep in [
            "http://169.254.169.254/latest/meta-data/",
            "http://169.254.170.2/v2/credentials",
            "http://2852039166/",
            "http://0xA9FEA9FE/",
            "http://[fd00:ec2::254]/",
            "http://[::ffff:169.254.169.254]/",
            "http://METADATA.GOOGLE.INTERNAL./",
            "http://100.100.100.200/",
            "ftp://s3.example.com",
        ] {
            assert!(validate_s3_endpoint(ep).is_err(), "{ep} must be rejected");
        }
        for ep in [
            "https://s3.eu-west-1.amazonaws.com",
            "http://127.0.0.1:9000",
            "http://[::1]:9000",
            "http://minio.local:9000",
            "https://169.254.example.com",
        ] {
            assert!(validate_s3_endpoint(ep).is_ok(), "{ep} must be accepted");
        }
    }

    #[tokio::test]
    async fn test_provider_refuses_metadata_endpoint() {
        let res = S3Provider::new(S3ConnectConfig {
            profile_id: "p".into(),
            endpoint: Some("169.254.169.254".into()),
            bucket: "b".into(),
            all_buckets: false,
            region: None,
            access_key: "AK".into(),
            secret_key: Some("SK".into()),
            force_path_style: None,
            rclone_crypt: false,
            crypt_password: None,
            crypt_salt: None,
            proxy: None,
        })
        .await;
        assert!(res.is_err());
    }

    async fn test_provider(endpoint: Option<&str>) -> S3Provider {
        S3Provider::new(S3ConnectConfig {
            profile_id: "test-profile".into(),
            bucket: "my-bucket".into(),
            all_buckets: false,
            endpoint: endpoint.map(Into::into),
            region: Some("us-east-1".into()),
            access_key: "AKIDEXAMPLE".into(),
            secret_key: Some("secret".into()),
            force_path_style: None,
            rclone_crypt: false,
            crypt_password: None,
            crypt_salt: None,
            proxy: None,
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn test_presigned_url_contains_key_and_expiry() {
        let provider = test_provider(Some("https://minio.example.com")).await;
        let url = provider
            .presigned_url("/docs/report final.pdf", 3600)
            .await
            .unwrap();
        assert!(url.starts_with("https://minio.example.com/my-bucket/docs/report%20final.pdf?"));
        assert!(url.contains("X-Amz-Expires=3600"));
        assert!(url.contains("X-Amz-Signature="));
        assert!(url.contains("X-Amz-Credential=AKIDEXAMPLE"));
    }

    #[tokio::test]
    async fn test_presigned_url_rejects_invalid_requests() {
        let provider = test_provider(None).await;
        for (path, secs) in [
            ("file.txt", 0),
            ("file.txt", MAX_PRESIGN_EXPIRY_SECS + 1),
            ("folder/", 60),
            ("/", 60),
        ] {
            assert!(provider.presigned_url(path, secs).await.is_err());
        }
        assert!(
            provider
                .presigned_url("file.txt", MAX_PRESIGN_EXPIRY_SECS)
                .await
                .is_ok()
        );
    }

    async fn all_buckets_provider() -> S3Provider {
        S3Provider::new(S3ConnectConfig {
            profile_id: "test-profile".into(),
            bucket: String::new(),
            all_buckets: true,
            endpoint: Some("https://minio.example.com".into()),
            region: Some("us-east-1".into()),
            access_key: "AKIDEXAMPLE".into(),
            secret_key: Some("secret".into()),
            force_path_style: None,
            rclone_crypt: false,
            crypt_password: None,
            crypt_salt: None,
            proxy: None,
        })
        .await
        .unwrap()
    }

    #[test]
    fn test_split_bucket_path() {
        assert_eq!(split_bucket_path("/"), None);
        assert_eq!(split_bucket_path(""), None);
        assert_eq!(split_bucket_path("//"), None);
        assert_eq!(
            split_bucket_path("/media"),
            Some(("media", "/".to_string()))
        );
        assert_eq!(
            split_bucket_path("/media/"),
            Some(("media", "/".to_string()))
        );
        assert_eq!(
            split_bucket_path("/media/photos/a.jpg"),
            Some(("media", "/photos/a.jpg".to_string()))
        );
        assert_eq!(
            split_bucket_path("media/photos/"),
            Some(("media", "/photos/".to_string()))
        );
    }

    #[test]
    fn test_normalize_endpoint() {
        assert_eq!(normalize_endpoint(None), None);
        assert_eq!(normalize_endpoint(Some("  ")), None);
        assert_eq!(
            normalize_endpoint(Some("minio.local:9000/")).as_deref(),
            Some("https://minio.local:9000")
        );
        assert_eq!(
            normalize_endpoint(Some("http://localhost:9000")).as_deref(),
            Some("http://localhost:9000")
        );
    }

    #[tokio::test]
    async fn test_pinned_bucket_is_required_unless_all_buckets() {
        let result = S3Provider::new(S3ConnectConfig {
            profile_id: "test-profile".into(),
            bucket: "  ".into(),
            all_buckets: false,
            endpoint: None,
            region: Some("us-east-1".into()),
            access_key: "dummy".into(),
            secret_key: Some("dummy".into()),
            force_path_style: None,
            rclone_crypt: false,
            crypt_password: None,
            crypt_salt: None,
            proxy: None,
        })
        .await;
        assert!(matches!(result, Err(AppError::Config(_))));

        let provider = all_buckets_provider().await;
        assert_eq!(provider.bucket(), None);
    }

    #[tokio::test]
    async fn test_all_buckets_locate_and_explorer_paths() {
        let provider = all_buckets_provider().await;
        let loc = provider.locate("/media/photos/a.jpg").await.unwrap();
        assert_eq!(loc.bucket, "media");
        assert_eq!(loc.path, "/photos/a.jpg");
        assert_eq!(loc.explorer_path("photos/b.jpg"), "/media/photos/b.jpg");
        assert_eq!(
            loc.copy_source("photos/a b.jpg"),
            "media/photos%2Fa%20b.jpg"
        );

        let pinned = test_provider(None).await;
        let loc = pinned.locate("/photos/a.jpg").await.unwrap();
        assert_eq!(loc.bucket, "my-bucket");
        assert_eq!(loc.path, "/photos/a.jpg");
        assert_eq!(loc.explorer_path("photos/b.jpg"), "/photos/b.jpg");
    }

    #[tokio::test]
    async fn test_all_buckets_root_rejects_object_operations() {
        let provider = all_buckets_provider().await;
        assert!(matches!(
            provider.create_file("/").await,
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            provider.presigned_url("/", 60).await,
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            provider.walk("/").await,
            Err(AppError::InvalidPath(_))
        ));
        // Creating, deleting or sharing a bucket itself is refused without any request.
        assert!(matches!(
            provider.create_dir("/new-bucket").await,
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            provider.delete("/media", false).await,
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            provider.delete("/media", true).await,
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            provider.presigned_url("/media", 60).await,
            Err(AppError::InvalidPath(_))
        ));
    }

    #[tokio::test]
    async fn test_all_buckets_presigned_url_targets_the_bucket_in_the_path() {
        let provider = all_buckets_provider().await;
        let url = provider
            .presigned_url("/media/docs/report.pdf", 600)
            .await
            .unwrap();
        assert!(url.starts_with("https://minio.example.com/media/docs/report.pdf?"));
    }
}
