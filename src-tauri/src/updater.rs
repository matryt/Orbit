use crate::error::{AppError, coded, internal};
use crate::models::ProxyConfig;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubAsset {
    pub name: String,
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubRelease {
    pub tag_name: String,
    pub name: Option<String>,
    pub html_url: String,
    pub body: Option<String>,
    pub published_at: Option<String>,
    #[serde(default)]
    pub assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    pub published_at: Option<String>,
    pub release_url: String,
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedVersion {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub is_prerelease: bool,
}

/// Parses a SemVer-like version string into (major, minor, patch, is_prerelease).
/// Strips leading 'v' / 'V' and identifies prerelease tags for SemVer comparison.
pub fn parse_version(v: &str) -> Option<ParsedVersion> {
    let cleaned = v.trim().trim_start_matches(['v', 'V']);
    let is_prerelease = cleaned.contains('-') || cleaned.contains('+');
    let core = cleaned.split(['-', '+']).next()?;
    let mut parts = core.split('.');

    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;

    Some(ParsedVersion {
        major,
        minor,
        patch,
        is_prerelease,
    })
}

/// Returns true if `latest` is strictly greater than `current`.
/// Follows SemVer precedence: higher (major, minor, patch) wins;
/// when equal, stable releases have higher precedence than prereleases.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let c = match parse_version(current) {
        Some(v) => v,
        None => return false,
    };
    let l = match parse_version(latest) {
        Some(v) => v,
        None => return false,
    };

    if (l.major, l.minor, l.patch) > (c.major, c.minor, c.patch) {
        return true;
    }

    if (l.major, l.minor, l.patch) == (c.major, c.minor, c.patch) {
        return c.is_prerelease && !l.is_prerelease;
    }

    false
}

/// Selects the best download asset for the current operating system and architecture.
pub fn find_os_asset(assets: &[GitHubAsset]) -> Option<(String, String)> {
    if std::env::consts::OS == "linux" {
        return find_linux_asset(
            assets,
            std::env::consts::ARCH,
            linux_package_preference(tauri::utils::platform::bundle_type()),
        );
    }
    find_os_asset_for(assets, std::env::consts::OS, std::env::consts::ARCH)
}

/// Linux package extensions, AppImage first: it runs on any distribution.
const LINUX_PACKAGES_APPIMAGE_FIRST: &[&str] = &[".appimage", ".deb", ".rpm"];
const LINUX_PACKAGES_DEB_FIRST: &[&str] = &[".deb", ".appimage", ".rpm"];
const LINUX_PACKAGES_RPM_FIRST: &[&str] = &[".rpm", ".appimage", ".deb"];

/// Package formats to offer, best first: the format Orbit was installed with comes first, so a
/// `.deb` install is not pointed to an AppImage it would end up running next to.
pub fn linux_package_preference(
    installed: Option<tauri::utils::config::BundleType>,
) -> &'static [&'static str] {
    use tauri::utils::config::BundleType;
    match installed {
        Some(BundleType::Deb) => LINUX_PACKAGES_DEB_FIRST,
        Some(BundleType::Rpm) => LINUX_PACKAGES_RPM_FIRST,
        _ => LINUX_PACKAGES_APPIMAGE_FIRST,
    }
}

/// Picks the Linux package built for `target_arch`, trying the extensions of `preferred` in
/// order. Tauri names Linux bundles `_amd64` / `.x86_64` and `_aarch64` / `_arm64`.
pub fn find_linux_asset(
    assets: &[GitHubAsset],
    target_arch: &str,
    preferred: &[&str],
) -> Option<(String, String)> {
    let arch_tokens: &[&str] = match target_arch {
        "x86_64" => &["amd64", "x86_64"],
        "aarch64" => &["aarch64", "arm64"],
        _ => return None,
    };
    preferred.iter().find_map(|ext| {
        assets
            .iter()
            .find(|a| {
                let name = a.name.to_lowercase();
                name.ends_with(ext) && arch_tokens.iter().any(|t| name.contains(t))
            })
            .map(|a| (a.browser_download_url.clone(), a.name.clone()))
    })
}

/// Helper selecting download asset for specific target OS and architecture.
pub fn find_os_asset_for(
    assets: &[GitHubAsset],
    target_os: &str,
    target_arch: &str,
) -> Option<(String, String)> {
    for asset in assets {
        let name_lower = asset.name.to_lowercase();
        let matches = match target_os {
            "macos" => {
                if !name_lower.ends_with(".dmg") {
                    false
                } else if target_arch == "x86_64" {
                    // Intel Mac: only accept x86_64 or universal DMG
                    name_lower.contains("universal")
                        || name_lower.contains("x86_64")
                        || name_lower.contains("intel")
                } else {
                    // Apple Silicon (aarch64): accept aarch64, arm64, universal, or generic .dmg
                    name_lower.contains("aarch64")
                        || name_lower.contains("arm64")
                        || name_lower.contains("universal")
                        || (!name_lower.contains("x86_64") && !name_lower.contains("intel"))
                }
            }
            "windows" => name_lower.ends_with(".exe") || name_lower.ends_with(".msi"),
            "linux" => {
                return find_linux_asset(assets, target_arch, LINUX_PACKAGES_APPIMAGE_FIRST);
            }
            _ => false,
        };
        if matches {
            return Some((asset.browser_download_url.clone(), asset.name.clone()));
        }
    }

    None
}

/// Every link shown by the update dialog must stay on the project's GitHub release pages.
const RELEASES_PAGE_PREFIX: &str = "https://github.com/matryt/Orbit/releases/";

/// True when `url` is an HTTPS link under the Orbit release pages on github.com.
/// The URL is parsed (not just prefix-matched) so `https://github.com@evil.com/...`,
/// `https://github.com.evil.com/...` or `..` segments cannot slip through.
pub fn is_trusted_release_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed.host_str() == Some("github.com")
        && parsed.port().is_none()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.as_str().starts_with(RELEASES_PAGE_PREFIX)
}

/// Builds the update check result from a GitHub release, dropping any link outside the
/// Orbit release pages (the UI opens them with the system browser).
pub fn build_update_result(
    release: GitHubRelease,
    current_version: &str,
) -> Result<UpdateCheckResult, AppError> {
    if !is_trusted_release_url(&release.html_url) {
        return Err(AppError::Io(
            coded(
                "update.untrusted_link",
                format!(
                    "GitHub response rejected: unexpected release link ({})",
                    release.html_url
                ),
            )
            .with("url", &release.html_url),
        ));
    }
    let trusted_assets: Vec<GitHubAsset> = release
        .assets
        .into_iter()
        .filter(|a| is_trusted_release_url(&a.browser_download_url))
        .collect();

    let (download_url, asset_name) = match find_os_asset(&trusted_assets) {
        Some((url, name)) => (Some(url), Some(name)),
        None => (Some(release.html_url.clone()), None),
    };

    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        latest_version: release.tag_name.clone(),
        // An unparsable tag is never an update; neither is an older or equal version.
        has_update: is_newer_version(current_version, &release.tag_name),
        release_name: release.name.unwrap_or(release.tag_name),
        release_notes: release.body.unwrap_or_default(),
        published_at: release.published_at,
        release_url: release.html_url,
        download_url,
        asset_name,
    })
}

/// Checks GitHub for the latest release of Orbit, through `proxy` when one is given.
pub async fn check_for_updates(proxy: Option<ProxyConfig>) -> Result<UpdateCheckResult, AppError> {
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(6));
    if let Some(proxy) = proxy {
        let url = crate::network_settings::proxy_url(&proxy)?;
        let proxy = reqwest::Proxy::all(url).map_err(|e| {
            AppError::Config(
                coded(
                    "network.proxy_invalid",
                    format!("Invalid proxy configuration: {e}"),
                )
                .with("detail", e),
            )
        })?;
        builder = builder.proxy(proxy);
    }
    let client = builder
        .build()
        .map_err(|e| AppError::Io(internal(format!("Failed to build HTTP client: {e}"))))?;

    let url = "https://api.github.com/repos/matryt/Orbit/releases/latest";
    let resp = client
        .get(url)
        .header("User-Agent", "Orbit-Desktop-App")
        .header("Accept", "application/vnd.github.v3+json")
        .send()
        .await
        .map_err(|e| {
            AppError::Io(
                coded(
                    "update.network_error",
                    format!("Network error while checking for updates: {e}"),
                )
                .with("detail", &e),
            )
        })?;

    if !resp.status().is_success() {
        return Err(AppError::Io(
            coded(
                "update.http_status",
                format!("GitHub API error: status {}", resp.status()),
            )
            .with("status", resp.status()),
        ));
    }

    let release = resp.json::<GitHubRelease>().await.map_err(|e| {
        AppError::Io(
            coded(
                "update.invalid_response",
                format!("Invalid GitHub response format: {e}"),
            )
            .with("detail", &e),
        )
    })?;

    build_update_result(release, env!("CARGO_PKG_VERSION"))
}

/// Download progress of an in-app update; same shape as the updater plugin's JS events.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum InstallProgress {
    Started {
        #[serde(rename = "contentLength")]
        content_length: Option<u64>,
    },
    Progress {
        #[serde(rename = "chunkLength")]
        chunk_length: usize,
    },
    Finished,
}

/// The whole check + download; a slow proxy or link must not stall the dialog forever.
#[cfg(desktop)]
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[cfg(desktop)]
fn install_error(e: tauri_plugin_updater::Error) -> AppError {
    AppError::Io(
        coded(
            "update.install_failed",
            format!("The update could not be installed: {e}"),
        )
        .with("detail", &e),
    )
}

/// Downloads and installs the signed update through the updater plugin, using `proxy` when
/// one is given. Returns the installed version, or `None` when the release has no signed
/// updater manifest yet.
#[cfg(desktop)]
pub async fn download_and_install(
    app: &tauri::AppHandle,
    proxy: Option<ProxyConfig>,
    on_event: tauri::ipc::Channel<InstallProgress>,
) -> Result<Option<String>, AppError> {
    use tauri_plugin_updater::UpdaterExt;

    let mut builder = app.updater_builder().timeout(INSTALL_TIMEOUT);
    if let Some(proxy) = proxy {
        builder = builder.proxy(crate::network_settings::proxy_url(&proxy)?);
    }
    let updater = builder.build().map_err(install_error)?;
    let Some(update) = updater.check().await.map_err(install_error)? else {
        return Ok(None);
    };

    let mut started = false;
    update
        .download_and_install(
            |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = on_event.send(InstallProgress::Started { content_length });
                }
                let _ = on_event.send(InstallProgress::Progress { chunk_length });
            },
            || {
                let _ = on_event.send(InstallProgress::Finished);
            },
        )
        .await
        .map_err(install_error)?;
    Ok(Some(update.version.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_version() {
        assert_eq!(
            parse_version("0.1.2"),
            Some(ParsedVersion {
                major: 0,
                minor: 1,
                patch: 2,
                is_prerelease: false,
            })
        );
        assert_eq!(
            parse_version("v0.1.2"),
            Some(ParsedVersion {
                major: 0,
                minor: 1,
                patch: 2,
                is_prerelease: false,
            })
        );
        assert_eq!(
            parse_version("V1.0.0"),
            Some(ParsedVersion {
                major: 1,
                minor: 0,
                patch: 0,
                is_prerelease: false,
            })
        );
        assert_eq!(
            parse_version("v0.2.0-beta.1"),
            Some(ParsedVersion {
                major: 0,
                minor: 2,
                patch: 0,
                is_prerelease: true,
            })
        );
        assert_eq!(parse_version("invalid"), None);
    }

    #[test]
    fn test_is_newer_version() {
        // Newer versions
        assert!(is_newer_version("0.1.2", "0.1.3"));
        assert!(is_newer_version("0.1.2", "v0.2.0"));
        assert!(is_newer_version("0.1.2", "1.0.0"));
        assert!(is_newer_version("v0.1.2", "v0.2.0"));

        // Prerelease -> Stable upgrade
        assert!(is_newer_version("0.2.0-beta.1", "0.2.0"));
        assert!(is_newer_version("v0.2.0-rc1", "v0.2.0"));

        // Equal or older
        assert!(!is_newer_version("0.1.2", "0.1.2"));
        assert!(!is_newer_version("v0.1.2", "0.1.2"));
        assert!(!is_newer_version("0.2.0", "0.1.2"));
        assert!(!is_newer_version("1.0.0", "0.9.9"));
        assert!(!is_newer_version("0.2.0", "0.2.0-beta.1"));
        assert!(!is_newer_version("0.1.2", "invalid"));
    }

    #[test]
    fn test_find_os_asset() {
        let assets = vec![
            GitHubAsset {
                name: "Orbit_0.2.0_universal.dmg".to_string(),
                browser_download_url: "https://example.com/Orbit.dmg".to_string(),
                size: 1000,
            },
            GitHubAsset {
                name: "Orbit_0.2.0_x64-setup.exe".to_string(),
                browser_download_url: "https://example.com/Orbit.exe".to_string(),
                size: 2000,
            },
            GitHubAsset {
                name: "Orbit_0.2.0_amd64.AppImage".to_string(),
                browser_download_url: "https://example.com/Orbit.AppImage".to_string(),
                size: 3000,
            },
        ];

        let found = find_os_asset(&assets);
        assert!(found.is_some());
        let (url, name) = found.unwrap();
        #[cfg(target_os = "macos")]
        {
            assert!(name.ends_with(".dmg"));
            assert_eq!(url, "https://example.com/Orbit.dmg");
        }
        #[cfg(target_os = "windows")]
        {
            assert!(name.ends_with(".exe"));
            assert_eq!(url, "https://example.com/Orbit.exe");
        }
        #[cfg(target_os = "linux")]
        {
            assert!(name.ends_with(".AppImage"));
            assert_eq!(url, "https://example.com/Orbit.AppImage");
        }
    }

    #[test]
    fn test_find_os_asset_arch_separation() {
        let arm_only_assets = vec![GitHubAsset {
            name: "Orbit_0.1.3_aarch64.dmg".to_string(),
            browser_download_url: "https://example.com/Orbit_aarch64.dmg".to_string(),
            size: 1000,
        }];

        // Apple Silicon Mac should select aarch64 dmg
        let arm_found = find_os_asset_for(&arm_only_assets, "macos", "aarch64");
        assert!(arm_found.is_some());
        assert_eq!(arm_found.unwrap().1, "Orbit_0.1.3_aarch64.dmg");

        // Intel Mac should reject aarch64-only dmg
        let intel_found = find_os_asset_for(&arm_only_assets, "macos", "x86_64");
        assert!(intel_found.is_none());

        // Universal dmg accepted by both
        let universal_assets = vec![GitHubAsset {
            name: "Orbit_0.1.3_universal.dmg".to_string(),
            browser_download_url: "https://example.com/Orbit_universal.dmg".to_string(),
            size: 1000,
        }];
        assert!(find_os_asset_for(&universal_assets, "macos", "x86_64").is_some());
        assert!(find_os_asset_for(&universal_assets, "macos", "aarch64").is_some());
    }

    #[test]
    fn test_find_linux_asset_prefers_installed_format_and_arch() {
        let asset = |name: &str| GitHubAsset {
            name: name.to_string(),
            browser_download_url: format!("https://example.com/{name}"),
            size: 1,
        };
        let assets = vec![
            asset("Orbit_0.7.0_amd64.AppImage.sig"),
            asset("Orbit-0.7.0-1.x86_64.rpm"),
            asset("Orbit_0.7.0_amd64.deb"),
            asset("Orbit_0.7.0_amd64.AppImage"),
            asset("Orbit_0.7.0_aarch64.AppImage"),
        ];
        let name = |prefs| find_linux_asset(&assets, "x86_64", prefs).map(|(_, n)| n);

        assert_eq!(
            name(LINUX_PACKAGES_APPIMAGE_FIRST).as_deref(),
            Some("Orbit_0.7.0_amd64.AppImage")
        );
        assert_eq!(
            name(LINUX_PACKAGES_DEB_FIRST).as_deref(),
            Some("Orbit_0.7.0_amd64.deb")
        );
        assert_eq!(
            name(LINUX_PACKAGES_RPM_FIRST).as_deref(),
            Some("Orbit-0.7.0-1.x86_64.rpm")
        );
        assert_eq!(
            find_linux_asset(&assets, "aarch64", LINUX_PACKAGES_DEB_FIRST).map(|(_, n)| n),
            Some("Orbit_0.7.0_aarch64.AppImage".to_string())
        );
        // No package for this architecture: fall back to the release page.
        assert!(find_linux_asset(&assets[..4], "aarch64", LINUX_PACKAGES_APPIMAGE_FIRST).is_none());
        assert!(find_linux_asset(&assets, "riscv64", LINUX_PACKAGES_APPIMAGE_FIRST).is_none());
    }

    #[test]
    fn test_linux_package_preference_follows_install_format() {
        use tauri::utils::config::BundleType;
        assert_eq!(linux_package_preference(Some(BundleType::Deb))[0], ".deb");
        assert_eq!(linux_package_preference(Some(BundleType::Rpm))[0], ".rpm");
        assert_eq!(
            linux_package_preference(Some(BundleType::AppImage))[0],
            ".appimage"
        );
        assert_eq!(linux_package_preference(None)[0], ".appimage");
    }

    fn release_json(tag: &str, html_url: &str, asset_url: &str) -> String {
        format!(
            r#"{{"tag_name":"{tag}","name":null,"html_url":"{html_url}","body":null,
               "published_at":null,"assets":[{{"name":"Orbit_universal.dmg",
               "browser_download_url":"{asset_url}","size":1}}]}}"#
        )
    }

    const PAGE: &str = "https://github.com/matryt/Orbit/releases/tag/v9.0.0";
    const ASSET: &str =
        "https://github.com/matryt/Orbit/releases/download/v9.0.0/Orbit_universal.dmg";

    #[test]
    fn test_trusted_release_urls() {
        assert!(is_trusted_release_url(PAGE));
        assert!(is_trusted_release_url(ASSET));
        for url in [
            "http://github.com/matryt/Orbit/releases/tag/v1",
            "https://github.com.evil.com/matryt/Orbit/releases/tag/v1",
            "https://github.com@evil.com/matryt/Orbit/releases/tag/v1",
            "https://user@github.com/matryt/Orbit/releases/tag/v1",
            "https://github.com:8443/matryt/Orbit/releases/tag/v1",
            "https://github.com/attacker/Orbit/releases/tag/v1",
            "https://github.com/matryt/Orbit/releases/../../../attacker/x",
            "https://evil.com/matryt/Orbit/releases/",
            "file:///Applications/Calculator.app",
            "javascript:alert(1)",
            "",
        ] {
            assert!(!is_trusted_release_url(url), "{url:?} must be rejected");
        }
    }

    #[test]
    fn test_hostile_release_links_are_dropped() {
        let release: GitHubRelease =
            serde_json::from_str(&release_json("v9.0.0", PAGE, "https://evil.com/Orbit.dmg"))
                .unwrap();
        let res = build_update_result(release, "0.5.0").unwrap();
        // The foreign asset is ignored: the user is sent to the release page instead.
        assert_eq!(res.download_url.as_deref(), Some(PAGE));
        assert!(res.asset_name.is_none());

        let release: GitHubRelease =
            serde_json::from_str(&release_json("v9.0.0", "https://evil.com/", ASSET)).unwrap();
        assert!(build_update_result(release, "0.5.0").is_err());
    }

    #[test]
    fn test_downgrade_and_malformed_tags_are_not_updates() {
        for tag in [
            "v0.4.9",
            "0.5.0",
            "v0.5.0-rc.1",
            "latest",
            "",
            "v-1.0.0",
            "1.x.0",
        ] {
            let release: GitHubRelease =
                serde_json::from_str(&release_json(tag, PAGE, ASSET)).unwrap();
            let res = build_update_result(release, "0.5.0").unwrap();
            assert!(!res.has_update, "{tag:?} must not be offered as an update");
        }
        let release: GitHubRelease =
            serde_json::from_str(&release_json("v0.5.1", PAGE, ASSET)).unwrap();
        assert!(build_update_result(release, "0.5.0").unwrap().has_update);
    }

    #[test]
    fn test_malformed_release_json_is_rejected() {
        for body in [
            "",
            "null",
            "[]",
            "{}",
            r#"{"tag_name":"v1.0.0"}"#,
            r#"{"tag_name":1,"html_url":"x"}"#,
            "<html>rate limited</html>",
        ] {
            assert!(
                serde_json::from_str::<GitHubRelease>(body).is_err(),
                "{body:?} must not parse"
            );
        }
    }
}
