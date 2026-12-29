//! Application-wide network settings: a global proxy used for update checks and downloads
//! and, when the user opts in, for the connections that have no proxy of their own.
//!
//! The settings live in `network.json` (config directory); the proxy password is never written
//! there but kept in the OS keychain.

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::config_service::{ConfigService, read_json_or_default, write_json};
use crate::error::{AppError, ErrorDetail, coded};
use crate::keyring_service::KeyringService;
use crate::models::ProxyConfig;
use crate::sftp::proxy::format_host_port;

const SETTINGS_FILE: &str = "network.json";

/// Keychain account of the global proxy password. Profile IDs are generated identifiers, so
/// this reserved name cannot collide with a profile secret.
const PROXY_SECRET_ID: &str = "__orbit_global_proxy__";

/// Longest bypass list accepted, and longest entry.
const MAX_BYPASS_ENTRIES: usize = 64;
const MAX_BYPASS_ENTRY_LEN: usize = 253;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NetworkSettings {
    /// Global proxy. `password` is always `None` here: it lives in the keychain.
    #[serde(default)]
    pub proxy: ProxyConfig,
    /// Route the update check and the update download through the proxy.
    #[serde(rename = "useForUpdates", default = "default_true")]
    pub use_for_updates: bool,
    /// Route the connections without a proxy of their own (SFTP and S3) through the proxy.
    #[serde(rename = "useForConnections", default)]
    pub use_for_connections: bool,
    /// Hosts reached directly even when `use_for_connections` is set: exact names, or
    /// `.example.com` / `*.example.com` for a domain and its subdomains.
    #[serde(rename = "bypass", default)]
    pub bypass: Vec<String>,
}

impl Default for NetworkSettings {
    fn default() -> Self {
        Self {
            proxy: ProxyConfig::default(),
            use_for_updates: true,
            use_for_connections: false,
            bypass: Vec::new(),
        }
    }
}

/// What the settings dialog shows: the settings plus whether a password is stored.
#[derive(Debug, Clone, Serialize)]
pub struct NetworkSettingsState {
    pub settings: NetworkSettings,
    #[serde(rename = "hasPassword")]
    pub has_password: bool,
}

/// Where a proxy is about to be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyUsage {
    Updates,
    /// A connection whose first network hop is this host.
    Connection,
}

fn invalid(detail: ErrorDetail) -> AppError {
    AppError::Config(detail)
}

impl NetworkSettings {
    /// Trims the fields, drops the password and checks an enabled proxy can be used.
    pub fn normalized(mut self) -> Result<Self, AppError> {
        let proxy = &mut self.proxy;
        proxy.password = None;
        proxy.host = proxy
            .host
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .map(|h| h.trim_start_matches('[').trim_end_matches(']').to_string());
        proxy.username = proxy
            .username
            .as_deref()
            .filter(|u| !u.trim().is_empty())
            .map(str::to_string);
        let proxy_type = proxy
            .proxy_type
            .as_deref()
            .unwrap_or("http")
            .trim()
            .to_ascii_lowercase();
        if !matches!(proxy_type.as_str(), "http" | "socks5") {
            return Err(invalid(coded(
                "network.proxy_type_invalid",
                "Unsupported proxy type; use 'http' or 'socks5'",
            )));
        }
        proxy.proxy_type = Some(proxy_type);
        if proxy.port == Some(0) {
            proxy.port = None;
        }

        if proxy.enabled {
            let Some(host) = proxy.host.as_deref() else {
                return Err(invalid(coded(
                    "network.proxy_host_missing",
                    "The proxy host is required",
                )));
            };
            if !is_valid_host(host) {
                return Err(invalid(coded(
                    "network.proxy_host_invalid",
                    "The proxy host is not a valid host name or IP address",
                )));
            }
        }

        let mut bypass: Vec<String> = Vec::new();
        for entry in &self.bypass {
            let entry = entry.trim().to_ascii_lowercase();
            if entry.is_empty() || bypass.contains(&entry) {
                continue;
            }
            if entry.len() > MAX_BYPASS_ENTRY_LEN
                || !is_valid_host(entry.trim_start_matches("*.").trim_start_matches('.'))
            {
                return Err(invalid(coded(
                    "network.bypass_invalid",
                    "A proxy bypass entry is not a valid host name",
                )));
            }
            bypass.push(entry);
        }
        if bypass.len() > MAX_BYPASS_ENTRIES {
            return Err(invalid(coded(
                "network.bypass_too_long",
                "Too many proxy bypass entries",
            )));
        }
        self.bypass = bypass;
        Ok(self)
    }

    /// True when the proxy must be used for `usage` towards `host` (ignored for updates).
    pub fn applies_to(&self, usage: ProxyUsage, host: &str) -> bool {
        if !self.proxy.enabled || self.proxy.host.is_none() {
            return false;
        }
        match usage {
            ProxyUsage::Updates => self.use_for_updates,
            ProxyUsage::Connection => self.use_for_connections && !self.bypasses(host),
        }
    }

    /// True when `host` matches an entry of the bypass list.
    pub fn bypasses(&self, host: &str) -> bool {
        let host = host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .trim_end_matches('.')
            .to_ascii_lowercase();
        if host.is_empty() {
            return false;
        }
        self.bypass.iter().any(|entry| {
            if let Some(domain) = entry.strip_prefix("*.").or_else(|| entry.strip_prefix('.')) {
                host == domain || host.ends_with(&format!(".{domain}"))
            } else {
                host == *entry
            }
        })
    }
}

/// Host name or IP literal without scheme, port, path, credentials or whitespace.
fn is_valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && !host.starts_with('-')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
        // A colon is only valid in an IPv6 literal.
        && (!host.contains(':') || host.parse::<std::net::Ipv6Addr>().is_ok())
}

/// Builds the proxy URL given to the HTTP clients. SOCKS5 uses `socks5h` so host names are
/// resolved by the proxy, as the SSH connections do.
pub fn proxy_url(proxy: &ProxyConfig) -> Result<reqwest::Url, AppError> {
    let host = proxy
        .host
        .as_deref()
        .filter(|h| !h.trim().is_empty())
        .ok_or_else(|| {
            invalid(coded(
                "network.proxy_host_missing",
                "The proxy host is required",
            ))
        })?;
    let (scheme, default_port) = match proxy.proxy_type.as_deref().unwrap_or("http") {
        "socks5" => ("socks5h", 1080),
        _ => ("http", 8080),
    };
    let port = proxy.port.filter(|p| *p != 0).unwrap_or(default_port);
    let mut url = reqwest::Url::parse(&format!("{scheme}://{}", format_host_port(host, port)))
        .map_err(|_| {
            invalid(coded(
                "network.proxy_host_invalid",
                "The proxy host is not a valid host name or IP address",
            ))
        })?;
    if let Some(user) = proxy.username.as_deref().filter(|u| !u.is_empty()) {
        // `set_username` / `set_password` percent-encode the credentials.
        let _ = url.set_username(user);
        let _ = url.set_password(proxy.password.as_deref());
    }
    Ok(url)
}

fn settings_file(app: &AppHandle) -> Result<std::path::PathBuf, AppError> {
    ConfigService::config_file(app, SETTINGS_FILE)
}

/// Saved settings; a missing or unreadable file means no proxy.
pub fn load(app: &AppHandle) -> NetworkSettings {
    settings_file(app)
        .and_then(|path| read_json_or_default::<NetworkSettings>(&path))
        .ok()
        .and_then(|s| s.normalized().ok())
        .unwrap_or_default()
}

async fn stored_password() -> Option<String> {
    tokio::task::spawn_blocking(|| KeyringService::get_secret(PROXY_SECRET_ID))
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
}

pub async fn state(app: &AppHandle) -> NetworkSettingsState {
    NetworkSettingsState {
        settings: load(app),
        has_password: stored_password().await.is_some(),
    }
}

/// Saves the settings. `password`: `None` keeps the stored one, `Some("")` deletes it,
/// anything else replaces it. Removing the user name also deletes the password.
pub async fn save(
    app: &AppHandle,
    settings: NetworkSettings,
    password: Option<String>,
) -> Result<NetworkSettingsState, AppError> {
    let settings = settings.normalized()?;
    let password = if settings.proxy.username.is_none() {
        Some(String::new())
    } else {
        password
    };
    if let Some(password) = password {
        tokio::task::spawn_blocking(move || {
            if password.is_empty() {
                KeyringService::delete_secret(PROXY_SECRET_ID)
            } else {
                KeyringService::save_secret(PROXY_SECRET_ID, &password)
            }
        })
        .await
        .map_err(|e| {
            AppError::Keyring(
                coded(
                    "network.keychain_task_failed",
                    format!("Keychain task failed: {e}"),
                )
                .with("detail", e),
            )
        })??;
    }
    write_json(&settings_file(app)?, &settings)?;
    Ok(state(app).await)
}

/// The global proxy, with its password, when it must be used for `usage` towards `host`.
pub async fn proxy_for(app: &AppHandle, usage: ProxyUsage, host: &str) -> Option<ProxyConfig> {
    let settings = load(app);
    if !settings.applies_to(usage, host) {
        return None;
    }
    let mut proxy = settings.proxy;
    crate::redact::remember([proxy.host.as_deref(), proxy.username.as_deref()]);
    if proxy.username.is_some() {
        proxy.password = stored_password().await;
    }
    Some(proxy)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proxy(proxy_type: &str, host: &str) -> ProxyConfig {
        ProxyConfig {
            enabled: true,
            proxy_type: Some(proxy_type.into()),
            host: Some(host.into()),
            port: None,
            username: None,
            password: None,
        }
    }

    fn settings(bypass: &[&str]) -> NetworkSettings {
        NetworkSettings {
            proxy: proxy("http", "proxy.corp"),
            use_for_updates: true,
            use_for_connections: true,
            bypass: bypass.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn missing_fields_default_to_updates_only() {
        let s: NetworkSettings = serde_json::from_str("{}").unwrap();
        assert!(!s.proxy.enabled);
        assert!(s.use_for_updates);
        assert!(!s.use_for_connections);
        assert!(!s.applies_to(ProxyUsage::Updates, ""));
    }

    #[test]
    fn normalization_drops_password_and_checks_host() {
        let mut s = settings(&[" Intranet.Corp ", "", "intranet.corp"]);
        s.proxy.password = Some("secret".into());
        s.proxy.username = Some("  ".into());
        s.proxy.host = Some(" [::1] ".into());
        let s = s.normalized().unwrap();
        assert_eq!(s.proxy.password, None);
        assert_eq!(s.proxy.username, None);
        assert_eq!(s.proxy.host.as_deref(), Some("::1"));
        assert_eq!(s.bypass, vec!["intranet.corp"]);

        for host in [
            "",
            "http://proxy",
            "proxy:8080",
            "user@proxy",
            "pro xy",
            "-oProxyCommand",
        ] {
            let mut s = settings(&[]);
            s.proxy.host = Some(host.into());
            assert!(s.normalized().is_err(), "{host:?} must be rejected");
        }
        let mut s = settings(&[]);
        s.proxy.proxy_type = Some("https".into());
        assert!(s.normalized().is_err());
        assert!(settings(&["bad host"]).normalized().is_err());

        // A disabled proxy may be saved half filled in.
        let mut s = settings(&[]);
        s.proxy.enabled = false;
        s.proxy.host = None;
        assert!(s.normalized().is_ok());
    }

    #[test]
    fn usage_flags_and_bypass_list() {
        let s = settings(&["localhost", ".corp.local", "*.lan"]);
        assert!(s.applies_to(ProxyUsage::Updates, ""));
        assert!(s.applies_to(ProxyUsage::Connection, "s3.amazonaws.com"));
        for host in [
            "localhost",
            "corp.local",
            "db.corp.local",
            "NAS.LAN",
            "nas.lan.",
        ] {
            assert!(!s.applies_to(ProxyUsage::Connection, host), "{host}");
        }
        assert!(s.applies_to(ProxyUsage::Connection, "notcorp.local"));

        let mut s = settings(&[]);
        s.use_for_connections = false;
        assert!(!s.applies_to(ProxyUsage::Connection, "example.com"));
        s.use_for_updates = false;
        assert!(!s.applies_to(ProxyUsage::Updates, ""));
        let mut s = settings(&[]);
        s.proxy.enabled = false;
        assert!(!s.applies_to(ProxyUsage::Updates, ""));
    }

    #[test]
    fn proxy_urls() {
        assert_eq!(
            proxy_url(&proxy("http", "proxy.corp")).unwrap().as_str(),
            "http://proxy.corp:8080/"
        );
        assert_eq!(
            proxy_url(&proxy("socks5", "::1")).unwrap().as_str(),
            "socks5h://[::1]:1080"
        );
        let mut p = proxy("http", "10.0.0.1");
        p.port = Some(3128);
        p.username = Some("dom\\user".into());
        p.password = Some("p@ss:/#".into());
        let url = proxy_url(&p).unwrap();
        assert_eq!(url.host_str(), Some("10.0.0.1"));
        assert_eq!(url.port(), Some(3128));
        assert_eq!(url.username(), "dom%5Cuser");
        assert_eq!(url.password(), Some("p%40ss%3A%2F%23"));
        assert!(proxy_url(&proxy("http", "")).is_err());
    }
}
