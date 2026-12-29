use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

use crate::error::{AppError, coded, internal};
use crate::models::ConnectionProfile;
use crate::shared_config::{
    self, MergeOutcome, OverridesFile, SharedSourceLoad, SharedSourceStatus, SharedSourcesConfig,
    SharedSourcesStatus,
};

static CONFIG_LOCK: Mutex<()> = Mutex::new(());

pub struct ConfigService;

fn read_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn write_atomic(path: &Path, content: &str) -> Result<(), AppError> {
    // Atomic write through a temporary file so concurrent readers never observe a truncated file
    let tmp_path = path.with_extension("tmp");
    fs::write(&tmp_path, content).map_err(|e| {
        AppError::Io(
            coded(
                "config.write_failed",
                format!("Failed to write {}: {e}", tmp_path.display()),
            )
            .with("path", path.display())
            .with("detail", e),
        )
    })?;
    fs::rename(&tmp_path, path).map_err(|e| {
        AppError::Io(
            coded(
                "config.write_failed",
                format!("Failed to atomically rename to {}: {e}", path.display()),
            )
            .with("path", path.display())
            .with("detail", e),
        )
    })
}

/// Reads a JSON file, returning `T::default()` when it is missing or empty.
pub(crate) fn read_json_or_default<T: serde::de::DeserializeOwned + Default>(
    path: &Path,
) -> Result<T, AppError> {
    if !path.exists() {
        return Ok(T::default());
    }
    let content = fs::read_to_string(path).map_err(|e| {
        AppError::Io(
            coded(
                "config.read_failed",
                format!("Failed to read {}: {e}", path.display()),
            )
            .with("path", path.display())
            .with("detail", e),
        )
    })?;
    if content.trim().is_empty() {
        return Ok(T::default());
    }
    serde_json::from_str(&content).map_err(|e| {
        AppError::Io(
            coded(
                "config.read_failed",
                format!("Failed to parse {}: {e}", path.display()),
            )
            .with("path", path.display())
            .with("detail", e),
        )
    })
}

pub(crate) fn write_json<T: serde::Serialize>(path: &Path, value: &T) -> Result<(), AppError> {
    let json = serde_json::to_string_pretty(value)
        .map_err(|e| AppError::Io(internal(format!("JSON serialization failed: {e}"))))?;
    write_atomic(path, &json)
}

impl ConfigService {
    pub(crate) fn config_file(app: &AppHandle, name: &str) -> Result<PathBuf, AppError> {
        let config_dir = app.path().app_config_dir().map_err(|e| {
            AppError::Io(internal(format!(
                "Cannot resolve the config directory: {e}"
            )))
        })?;

        if !config_dir.exists() {
            fs::create_dir_all(&config_dir).map_err(|e| {
                AppError::Io(internal(format!("Cannot create the config directory: {e}")))
            })?;
        }

        Ok(config_dir.join(name))
    }

    pub fn get_connections_file(app: &AppHandle) -> Result<PathBuf, AppError> {
        Self::config_file(app, "connections.json")
    }

    /// Profiles stored in `connections.json` only (no shared profiles).
    fn load_local_profiles(app: &AppHandle) -> Result<Vec<ConnectionProfile>, AppError> {
        let path = Self::get_connections_file(app)?;
        let mut profiles: Vec<ConnectionProfile> = read_json_or_default(&path)?;
        // Normalize on load too: a hand-edited folder must not block saving the profile.
        profiles.iter_mut().for_each(|p| {
            p.strip_shared_metadata();
            p.normalize_folder();
        });
        Ok(profiles)
    }

    fn save_local_profiles(
        app: &AppHandle,
        profiles: &[ConnectionProfile],
    ) -> Result<(), AppError> {
        let path = Self::get_connections_file(app)?;
        let cleaned: Vec<ConnectionProfile> = profiles
            .iter()
            .cloned()
            .map(|mut p| {
                p.strip_shared_metadata();
                p.normalize_folder();
                p
            })
            .collect();
        write_json(&path, &cleaned)
    }

    // ---- Shared sources & overrides -------------------------------------------------------

    pub fn load_shared_sources_config(app: &AppHandle) -> Result<SharedSourcesConfig, AppError> {
        read_json_or_default(&Self::config_file(app, "shared_sources.json")?)
    }

    pub fn set_shared_sources(app: &AppHandle, sources: Vec<String>) -> Result<(), AppError> {
        let _guard = CONFIG_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Reads are lenient (a corrupt file shows as "no source"), so the UI may hold an empty
        // list: never overwrite a file we cannot parse, the user may want to repair it.
        Self::load_shared_sources_config(app).map_err(|e| {
            AppError::Config(
                coded(
                    "config.shared_sources_unreadable",
                    format!(
                        "shared_sources.json is unreadable; fix or delete it before changing sources ({e})"
                    ),
                )
                .with("detail", e.message()),
            )
        })?;
        let mut cleaned: Vec<String> = Vec::new();
        for s in sources {
            let s = s.trim().to_string();
            if !s.is_empty() && !cleaned.contains(&s) {
                cleaned.push(s);
            }
        }
        write_json(
            &Self::config_file(app, "shared_sources.json")?,
            &SharedSourcesConfig { sources: cleaned },
        )
    }

    fn load_overrides(app: &AppHandle) -> Result<OverridesFile, AppError> {
        read_json_or_default(&Self::config_file(app, "overrides.json")?)
    }

    fn save_overrides(app: &AppHandle, overrides: &OverridesFile) -> Result<(), AppError> {
        write_json(&Self::config_file(app, "overrides.json")?, overrides)
    }

    fn read_shared_sources(app: &AppHandle) -> Result<Vec<SharedSourceLoad>, AppError> {
        let config = Self::load_shared_sources_config(app)?;
        let home = dirs::home_dir();
        Ok(config
            .sources
            .into_iter()
            .map(|path| {
                let resolved = crate::sftp::agent::expand_home(&path, home.as_deref());
                let result = fs::read_to_string(&resolved)
                    .map_err(|e| {
                        coded(
                            "shared.file_unreadable",
                            format!("Cannot read the file: {e}"),
                        )
                        .with("detail", e)
                    })
                    .and_then(|c| shared_config::parse_shared_file(&c));
                SharedSourceLoad { path, result }
            })
            .collect())
    }

    fn merged(app: &AppHandle) -> Result<(MergeOutcome, Vec<SharedSourceLoad>), AppError> {
        let local = Self::load_local_profiles(app)?;
        // A broken shared configuration must never hide local profiles: degrade to "no shared
        // profiles" and report it. Writes stay strict so a corrupt file is not overwritten.
        let mut config_warnings = Vec::new();
        let sources = Self::read_shared_sources(app).unwrap_or_else(|e| {
            config_warnings.push(
                coded("shared.file_ignored", "shared_sources.json ignored")
                    .with("file", "shared_sources.json")
                    .with_cause(e),
            );
            Vec::new()
        });
        let overrides = Self::load_overrides(app).unwrap_or_else(|e| {
            config_warnings.push(
                coded("shared.file_ignored", "overrides.json ignored")
                    .with("file", "overrides.json")
                    .with_cause(e),
            );
            OverridesFile::new()
        });
        let mut outcome = shared_config::merge_profiles(local, &sources, &overrides, &read_env);
        config_warnings.append(&mut outcome.warnings);
        outcome.warnings = config_warnings;
        Ok((outcome, sources))
    }

    /// Local profiles, shared profiles (with local overrides applied) and orphan overrides.
    pub fn load_profiles(app: &AppHandle) -> Result<Vec<ConnectionProfile>, AppError> {
        let (outcome, _) = Self::merged(app)?;
        outcome
            .profiles
            .iter()
            .for_each(crate::redact::remember_profile);
        for w in &outcome.warnings {
            log::warn!("Shared configuration: {}", crate::redact::detail_text(w));
        }
        Ok(outcome.profiles)
    }

    pub fn shared_sources_status(app: &AppHandle) -> Result<SharedSourcesStatus, AppError> {
        let (outcome, sources) = Self::merged(app)?;
        Ok(SharedSourcesStatus {
            sources: sources
                .into_iter()
                .map(|s| SharedSourceStatus {
                    path: s.path,
                    profile_count: s.result.as_ref().map(Vec::len).unwrap_or(0),
                    error: s.result.err(),
                })
                .collect(),
            warnings: outcome.warnings,
        })
    }

    /// Returns the profile, refusing orphan entries (their shared definition is gone).
    pub fn find_usable_profile(
        profiles: &[ConnectionProfile],
        profile_id: &str,
    ) -> Result<Option<ConnectionProfile>, AppError> {
        match profiles.iter().find(|p| p.id == profile_id) {
            Some(p) if p.orphan => {
                let detail = match p.shared_source.as_deref() {
                    Some(source) => coded(
                        "config.profile_orphan_source",
                        format!(
                            "Profile '{}' is orphaned: it no longer exists in shared source {source}",
                            p.name
                        ),
                    )
                    .with("source", source),
                    None => coded(
                        "config.profile_orphan",
                        format!(
                            "Profile '{}' is orphaned: it no longer exists in its shared source",
                            p.name
                        ),
                    ),
                };
                Err(AppError::Config(detail.with("name", &p.name)))
            }
            other => Ok(other.cloned()),
        }
    }

    /// Errors if `profile_id` designates an orphan entry. Unknown ids are accepted (e.g. a
    /// profile being tested before its first save).
    pub fn ensure_not_orphan(app: &AppHandle, profile_id: &str) -> Result<(), AppError> {
        let profiles = Self::load_profiles(app)?;
        Self::find_usable_profile(&profiles, profile_id).map(|_| ())
    }

    // ---- Mutations --------------------------------------------------------------------------

    pub fn save_profile(app: &AppHandle, profile: ConnectionProfile) -> Result<(), AppError> {
        crate::redact::remember_profile(&profile);
        let _guard = CONFIG_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let mut overrides = Self::load_overrides(app)?;
        let mut local = Self::load_local_profiles(app)?;
        let is_local = local.iter().any(|p| p.id == profile.id);

        if !is_local {
            let sources = Self::read_shared_sources(app)?;
            let shared = shared_config::shared_base_profiles(&sources, &read_env);
            if let Some(base) = shared.iter().find(|p| p.id == profile.id) {
                let source = base.shared_source.clone().unwrap_or_default();
                match shared_config::compute_override(base, &profile, &source) {
                    Some(ov) => {
                        overrides.insert(profile.id.clone(), ov);
                    }
                    None => {
                        overrides.remove(&profile.id);
                    }
                }
                return Self::save_overrides(app, &overrides);
            }
            // Profile known as shared but without a current definition: never fall back to
            // saving it as a local profile.
            if let Some(detail) =
                shared_config::stale_shared_save_error(&profile, &overrides, &sources)
            {
                return Err(AppError::Config(detail));
            }
        }

        let mut profile = profile;
        profile.strip_shared_metadata();
        if let Some(pos) = local.iter().position(|p| p.id == profile.id) {
            local[pos] = profile;
        } else {
            local.push(profile);
        }
        Self::save_local_profiles(app, &local)
    }

    /// Moves profiles to `folder` (`None` = top level) in a single write per file, changing only
    /// their folder. Profiles deleted meanwhile are skipped instead of being re-created.
    pub fn set_profiles_folder(
        app: &AppHandle,
        ids: &[String],
        folder: Option<&str>,
    ) -> Result<Vec<shared_config::FolderUpdate>, AppError> {
        let _guard = CONFIG_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let mut local = Self::load_local_profiles(app)?;
        let needs_shared = ids.iter().any(|id| !local.iter().any(|p| &p.id == id));
        let (mut overrides, shared) = if needs_shared {
            let sources = Self::read_shared_sources(app)?;
            (
                Self::load_overrides(app)?,
                shared_config::shared_base_profiles(&sources, &read_env),
            )
        } else {
            (OverridesFile::new(), Vec::new())
        };
        let overrides_before = overrides.clone();

        let updates = shared_config::move_profiles_to_folder(
            &mut local,
            &mut overrides,
            &shared,
            ids,
            folder,
        );

        if updates.iter().any(|u| u.overridden_fields.is_none()) {
            Self::save_local_profiles(app, &local)?;
        }
        if overrides != overrides_before {
            Self::save_overrides(app, &overrides)?;
        }
        Ok(updates)
    }

    pub fn import_profiles(
        app: &AppHandle,
        new_profiles: Vec<ConnectionProfile>,
    ) -> Result<usize, AppError> {
        let _guard = CONFIG_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut profiles = Self::load_local_profiles(app)?;
        let count = new_profiles.len();
        for p in new_profiles {
            crate::redact::remember_profile(&p);
            if let Some(pos) = profiles.iter().position(|existing| existing.id == p.id) {
                profiles[pos] = p;
            } else {
                profiles.push(p);
            }
        }
        Self::save_local_profiles(app, &profiles)?;
        Ok(count)
    }

    /// Deletes a local profile or an orphan override. Shared profiles cannot be deleted here.
    pub fn delete_profile(app: &AppHandle, profile_id: &str) -> Result<(), AppError> {
        let _guard = CONFIG_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut profiles = Self::load_local_profiles(app)?;
        if profiles.iter().any(|p| p.id == profile_id) {
            profiles.retain(|p| p.id != profile_id);
            return Self::save_local_profiles(app, &profiles);
        }

        let sources = Self::read_shared_sources(app)?;
        let shared = shared_config::shared_base_profiles(&sources, &read_env);
        if shared.iter().any(|p| p.id == profile_id) {
            return Err(AppError::Config(coded(
                "config.shared_profile_delete",
                "Shared profiles cannot be deleted; remove it from the shared file or reset the local customisations",
            )));
        }

        let mut overrides = Self::load_overrides(app)?;
        if overrides.remove(profile_id).is_some() {
            Self::save_overrides(app, &overrides)?;
        }
        Ok(())
    }

    /// Drops the local customisations of a shared profile.
    pub fn reset_profile_override(app: &AppHandle, profile_id: &str) -> Result<(), AppError> {
        let _guard = CONFIG_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut overrides = Self::load_overrides(app)?;
        if overrides.remove(profile_id).is_some() {
            Self::save_overrides(app, &overrides)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn orphan() -> ConnectionProfile {
        let mut p: ConnectionProfile =
            serde_json::from_str(r#"{"id":"o","name":"Old","type":"sftp"}"#).unwrap();
        p.orphan = true;
        p.shared_source = Some("/repo/orbit.json".into());
        p
    }

    #[test]
    fn strict_read_rejects_corrupt_sources_file_but_accepts_missing_or_empty() {
        // `set_shared_sources` relies on this strict read to never overwrite a corrupt file.
        let dir = std::env::temp_dir().join(format!("orbit-cfg-test-{}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shared_sources.json");

        let missing: Result<SharedSourcesConfig, _> = read_json_or_default(&path);
        assert_eq!(missing.unwrap(), SharedSourcesConfig::default());

        fs::write(&path, "  ").unwrap();
        let empty: Result<SharedSourcesConfig, _> = read_json_or_default(&path);
        assert_eq!(empty.unwrap(), SharedSourcesConfig::default());

        fs::write(&path, r#"{"sources": ["/a.json""#).unwrap();
        let corrupt: Result<SharedSourcesConfig, _> = read_json_or_default(&path);
        assert!(corrupt.is_err());

        fs::write(&path, r#"{"sources": ["/a.json"]}"#).unwrap();
        let ok: SharedSourcesConfig = read_json_or_default(&path).unwrap();
        assert_eq!(ok.sources, vec!["/a.json".to_string()]);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn find_usable_profile_rejects_orphans() {
        let local: ConnectionProfile =
            serde_json::from_str(r#"{"id":"l","name":"Local","type":"sftp"}"#).unwrap();
        let profiles = vec![local, orphan()];
        assert!(
            ConfigService::find_usable_profile(&profiles, "l")
                .unwrap()
                .is_some()
        );
        assert!(
            ConfigService::find_usable_profile(&profiles, "missing")
                .unwrap()
                .is_none()
        );
        let err = ConfigService::find_usable_profile(&profiles, "o").unwrap_err();
        assert_eq!(err.code(), "config.profile_orphan_source");
    }
}
