use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub storage_type: String, // "s3" | "sftp" | "k8s"
    pub endpoint: Option<String>,
    pub bucket: Option<String>,
    /// S3 only: browse every accessible bucket instead of `bucket`.
    #[serde(
        rename = "allBuckets",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub all_buckets: bool,
    /// S3 only: the bucket holds an rclone `crypt` remote, browsed decrypted and read-only.
    #[serde(
        rename = "rcloneCrypt",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub rclone_crypt: bool,
    pub region: Option<String>,
    #[serde(rename = "accessKey", default)]
    pub access_key: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    #[serde(rename = "authType")]
    pub auth_type: Option<String>,
    #[serde(rename = "keyPath")]
    pub key_path: Option<String>,
    /// Optional SSH agent socket (or Windows named pipe) used when `auth_type` is "agent".
    #[serde(
        rename = "agentSocket",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub agent_socket: Option<String>,
    #[serde(rename = "isFavorite", default)]
    pub is_favorite: bool,
    #[serde(rename = "useSudo", default)]
    pub use_sudo: bool,
    /// Short text shown next to the connection, e.g. "prod".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Color name of `label`; the frontend shows an unknown one in gray.
    #[serde(
        rename = "labelColor",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub label_color: Option<String>,
    /// The frontend asks before changing files on this connection.
    #[serde(
        rename = "confirmChanges",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub confirm_changes: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion: Option<BastionConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<ProxyConfig>,
    /// Kubernetes only: kubeconfig context (`None` = its current context).
    #[serde(
        rename = "kubeContext",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub kube_context: Option<String>,
    /// Kubernetes only: namespace to browse (`None` = list every namespace).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// Kubernetes only: kubeconfig file (`None` = kubectl's default).
    #[serde(
        rename = "kubeconfigPath",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub kubeconfig_path: Option<String>,
    /// Kubernetes only: kubectl binary (`None` = looked up in the PATH).
    #[serde(
        rename = "kubectlPath",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub kubectl_path: Option<String>,
    /// Sidebar folder the profile is grouped under (`None` = top level). Flat, no nesting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// Runtime only: path of the shared file this profile comes from (`None` for local profiles).
    /// Never persisted in `connections.json`.
    #[serde(
        rename = "sharedSource",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub shared_source: Option<String>,
    /// Runtime only: fields of a shared profile customised by a local override.
    #[serde(
        rename = "overriddenFields",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub overridden_fields: Vec<String>,
    /// Runtime only: local override whose shared profile no longer exists. Unusable.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub orphan: bool,
}

impl ConnectionProfile {
    /// Clears the runtime-only metadata so the profile can be persisted locally.
    pub fn strip_shared_metadata(&mut self) {
        self.shared_source = None;
        self.overridden_fields.clear();
        self.orphan = false;
    }

    /// Trims the folder name and maps a blank one to "no folder".
    pub fn normalize_folder(&mut self) {
        self.folder = normalize_folder_name(self.folder.as_deref());
    }
}

/// Longest folder name, in UTF-16 code units to match the frontend's `String.length` check.
pub const MAX_FOLDER_NAME_LENGTH: usize = 64;

/// Trimmed folder name capped at `MAX_FOLDER_NAME_LENGTH`, or `None` when blank.
pub fn normalize_folder_name(folder: Option<&str>) -> Option<String> {
    let trimmed = folder.map(str::trim).filter(|f| !f.is_empty())?;
    let mut units = 0;
    let capped: String = trimmed
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= MAX_FOLDER_NAME_LENGTH
        })
        .collect();
    Some(capped.trim_end().to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    #[serde(default)]
    pub is_symlink: bool,
    pub size: u64,
    /// RFC 3339 timestamp, or an empty string when the backend does not know it
    /// (S3 virtual folders, servers that omit `mtime`).
    pub modified_at: String,
    pub permissions: Option<String>,
    pub owner: Option<String>,
    pub group: Option<String>,
    pub etag: Option<String>,
}

/// Recursive size of a directory. Symbolic links are counted as entries but never followed.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct DirSize {
    pub total_bytes: u64,
    pub file_count: u64,
    pub dir_count: u64,
    /// Entries (subdirectories or files) that could not be read or stat'ed: the totals are then
    /// a lower bound.
    pub skipped_entries: u64,
}

/// Identity of a remote file revision, used to detect changes made by someone else.
///
/// Two fingerprints are equal when the remote file was (very likely) not modified in between.
/// SFTP only offers a one-second `mtime` resolution, so a same-size change within the same
/// second goes unnoticed; S3 adds the ETag, which changes with the content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteFingerprint {
    pub size: u64,
    pub modified: Option<String>,
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferProgress {
    pub transfer_id: String,
    pub bytes_transferred: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct BastionConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(rename = "profileId", default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(rename = "authType", default, skip_serializing_if = "Option::is_none")]
    pub auth_type: Option<String>,
    #[serde(rename = "keyPath", default, skip_serializing_if = "Option::is_none")]
    pub key_path: Option<String>,
    #[serde(
        rename = "agentSocket",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub agent_socket: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ProxyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(rename = "proxyType", default, skip_serializing_if = "Option::is_none")]
    pub proxy_type: Option<String>, // "socks5" | "http"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpConnectConfig {
    pub profile_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// "password" | "key" | "agent"; `None` keeps the legacy inference from the other fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_type: Option<String>,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub passphrase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_socket: Option<String>,
    #[serde(default)]
    pub use_sudo: bool,
    pub sudo_password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion: Option<BastionConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<ProxyConfig>,
    /// Optional profile ID override for resolving the target secret (`Some("")` skips keyring).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_profile_id: Option<String>,
    /// Optional profile ID override for resolving the custom bastion secret (`Some("")` skips keyring).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bastion_secret_profile_id: Option<String>,
    /// Optional profile ID override for resolving the proxy secret (`Some("")` skips keyring).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_secret_profile_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct S3ConnectConfig {
    pub profile_id: String,
    pub endpoint: Option<String>,
    /// Ignored when `all_buckets` is set.
    #[serde(default)]
    pub bucket: String,
    /// Browse every bucket the credentials can list instead of a single one.
    #[serde(rename = "allBuckets", default)]
    pub all_buckets: bool,
    pub region: Option<String>,
    #[serde(rename = "accessKey")]
    pub access_key: String,
    #[serde(rename = "secretKey")]
    pub secret_key: Option<String>,
    #[serde(rename = "forcePathStyle", default)]
    pub force_path_style: Option<bool>,
    /// Decrypt the bucket as an rclone `crypt` remote.
    #[serde(rename = "rcloneCrypt", default)]
    pub rclone_crypt: bool,
    /// rclone's `password`, and its optional `password2`. Read from the keyring when absent.
    #[serde(rename = "cryptPassword", default, skip_serializing)]
    pub crypt_password: Option<String>,
    #[serde(rename = "cryptSalt", default, skip_serializing)]
    pub crypt_salt: Option<String>,
    /// HTTP proxy for the S3 requests. Filled in by the backend from the global network
    /// settings, never taken from the frontend.
    #[serde(skip)]
    pub proxy: Option<ProxyConfig>,
}

/// Settings of a Kubernetes connection, sent by the frontend to test or open it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct K8sConnectConfig {
    pub profile_id: String,
    #[serde(rename = "kubeContext", default)]
    pub context: Option<String>,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(rename = "kubeconfigPath", default)]
    pub kubeconfig_path: Option<String>,
    #[serde(rename = "kubectlPath", default)]
    pub kubectl_path: Option<String>,
}

impl K8sConnectConfig {
    /// The settings stored in a Kubernetes profile.
    pub fn from_profile(profile: &ConnectionProfile) -> Self {
        Self {
            profile_id: profile.id.clone(),
            context: profile.kube_context.clone(),
            namespace: profile.namespace.clone(),
            kubeconfig_path: profile.kubeconfig_path.clone(),
            kubectl_path: profile.kubectl_path.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SshConfigImportResult {
    pub profiles: Vec<ConnectionProfile>,
    pub warnings: Vec<crate::error::ErrorDetail>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SudoCapability {
    None,
    Passwordless,
    PasswordRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpSessionInfo {
    pub profile_id: String,
    pub is_elevated: bool,
    pub sudo_capability: SudoCapability,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConnectionTestResult {
    pub success: bool,
    pub message: String,
    pub logs: Vec<crate::connection_log::LogLine>,
    /// Structured failure, translated by the frontend; `message` stays the raw text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<crate::error::AppError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostKeyPromptRequest {
    pub request_id: String,
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint: String,
    pub is_new: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub changed_line: Option<usize>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HostKeyDecision {
    AcceptAndRemember,
    AcceptOnce,
    Reject,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_connection_profile_use_sudo_serde() {
        let json = r#"{
            "id": "prof-1",
            "name": "Production Server",
            "type": "sftp",
            "host": "example.com",
            "port": 22,
            "username": "admin",
            "isFavorite": true,
            "useSudo": true
        }"#;

        let profile: ConnectionProfile = serde_json::from_str(json).unwrap();
        assert!(profile.use_sudo);

        let serialized = serde_json::to_string(&profile).unwrap();
        assert!(serialized.contains(r#""useSudo":true"#));

        // Default to false when omitted
        let json_omitted = r#"{
            "id": "prof-2",
            "name": "Local Server",
            "type": "sftp"
        }"#;
        let profile_omitted: ConnectionProfile = serde_json::from_str(json_omitted).unwrap();
        assert!(!profile_omitted.use_sudo);
    }

    #[test]
    fn test_connection_profile_folder_serde_and_normalization() {
        let json = r#"{"id": "p", "name": "P", "type": "sftp", "folder": "  Clients  "}"#;
        let mut profile: ConnectionProfile = serde_json::from_str(json).unwrap();
        profile.normalize_folder();
        assert_eq!(profile.folder.as_deref(), Some("Clients"));

        profile.folder = Some("   ".into());
        profile.normalize_folder();
        assert_eq!(profile.folder, None);
        // No folder: the key is omitted so older files stay unchanged.
        let serialized = serde_json::to_string(&profile).unwrap();
        assert!(!serialized.contains("folder"));
    }

    #[test]
    fn folder_names_are_capped_in_utf16_units() {
        let long = "a".repeat(80);
        assert_eq!(normalize_folder_name(Some(&long)).unwrap().len(), 64);
        // An emoji (2 UTF-16 units) straddling the limit is dropped whole, never split.
        let straddling = format!("{}😀", "a".repeat(63));
        assert_eq!(
            normalize_folder_name(Some(&straddling)).as_deref(),
            Some("a".repeat(63).as_str())
        );
        // Spaces exposed by the cut are trimmed.
        let spaced = format!("{} b", "a".repeat(63));
        assert_eq!(
            normalize_folder_name(Some(&spaced)).as_deref(),
            Some("a".repeat(63).as_str())
        );
    }

    #[test]
    fn test_connection_profile_bastion_and_proxy_serde() {
        let json = r#"{
            "id": "prof-with-jump",
            "name": "Jump Server",
            "type": "sftp",
            "host": "internal.lan",
            "port": 22,
            "username": "deploy",
            "bastion": {
                "enabled": true,
                "profileId": "prof-bastion-1"
            },
            "proxy": {
                "enabled": true,
                "proxyType": "socks5",
                "host": "127.0.0.1",
                "port": 1080
            }
        }"#;

        let profile: ConnectionProfile = serde_json::from_str(json).unwrap();
        assert!(profile.bastion.is_some());
        let bastion = profile.bastion.as_ref().unwrap();
        assert!(bastion.enabled);
        assert_eq!(bastion.profile_id.as_deref(), Some("prof-bastion-1"));

        assert!(profile.proxy.is_some());
        let proxy = profile.proxy.as_ref().unwrap();
        assert!(proxy.enabled);
        assert_eq!(proxy.proxy_type.as_deref(), Some("socks5"));
        assert_eq!(proxy.host.as_deref(), Some("127.0.0.1"));
        assert_eq!(proxy.port, Some(1080));

        let serialized = serde_json::to_string(&profile).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(parsed["bastion"]["profileId"], "prof-bastion-1");
        assert_eq!(parsed["bastion"]["enabled"], true);
        assert_eq!(parsed["proxy"]["proxyType"], "socks5");
        assert_eq!(parsed["proxy"]["port"], 1080);
    }

    #[test]
    fn test_sftp_connect_config_secret_source_overrides_default_to_none() {
        let json = r#"{
            "profile_id": "test-1",
            "host": "example.com",
            "port": 22,
            "username": "deploy"
        }"#;
        let cfg: SftpConnectConfig = serde_json::from_str(json).unwrap();
        assert_eq!(cfg.secret_profile_id, None);
        assert_eq!(cfg.bastion_secret_profile_id, None);
        assert_eq!(cfg.proxy_secret_profile_id, None);

        let with_overrides = r#"{
            "profile_id": "test-1",
            "host": "example.com",
            "port": 22,
            "username": "deploy",
            "secret_profile_id": "",
            "bastion_secret_profile_id": "prof-source",
            "proxy_secret_profile_id": "prof-source"
        }"#;
        let cfg2: SftpConnectConfig = serde_json::from_str(with_overrides).unwrap();
        assert_eq!(cfg2.secret_profile_id.as_deref(), Some(""));
        assert_eq!(
            cfg2.bastion_secret_profile_id.as_deref(),
            Some("prof-source")
        );
        assert_eq!(cfg2.proxy_secret_profile_id.as_deref(), Some("prof-source"));
    }
}
