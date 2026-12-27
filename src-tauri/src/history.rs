//! Opt-in history of user actions (transfers, deletions, renames…) with their outcome.
//!
//! The frontend decides what an action is and when it settles; this module only stores the
//! entries. Nothing is recorded until the user has accepted it (`enabled == Some(true)`), the
//! list is capped at `max_entries`, and the file stays on the machine (`history.json` in the
//! app data directory). Entries never contain secrets: profile names, paths and errors only.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::config_service::{ConfigService, read_json_or_default, write_json};
use crate::error::{AppError, internal};

pub const MIN_ENTRIES: u32 = 10;
pub const MAX_ENTRIES: u32 = 1000;
pub const DEFAULT_ENTRIES: u32 = 100;
/// Failed files kept per entry; the rest are only counted in `failed_omitted`.
pub const MAX_FAILURES_PER_ENTRY: usize = 200;

const SETTINGS_FILE: &str = "history_settings.json";
const HISTORY_FILE: &str = "history.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySettings {
    /// `None` until the user answers the consent prompt.
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default = "default_max_entries")]
    pub max_entries: u32,
}

fn default_max_entries() -> u32 {
    DEFAULT_ENTRIES
}

impl Default for HistorySettings {
    fn default() -> Self {
        Self {
            enabled: None,
            max_entries: DEFAULT_ENTRIES,
        }
    }
}

impl HistorySettings {
    pub fn is_enabled(&self) -> bool {
        self.enabled == Some(true)
    }

    /// Same settings with `max_entries` brought back within the allowed range.
    pub fn normalized(mut self) -> Self {
        self.max_entries = self.max_entries.clamp(MIN_ENTRIES, MAX_ENTRIES);
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    Upload,
    Download,
    Delete,
    Rename,
    Copy,
    Chmod,
    LocalEditSync,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionStatus {
    Running,
    Success,
    /// Some files succeeded and some failed.
    Partial,
    Failed,
    Cancelled,
    /// Still running when the app stopped (crash, forced quit, closed mid-transfer).
    Interrupted,
}

/// An `AppError` as the frontend received it (`{ type, message, code?, params? }`), kept raw so
/// it is translated in the current UI language when displayed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredError {
    #[serde(rename = "type")]
    pub kind: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFailure {
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    pub error: StoredError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub kind: ActionKind,
    pub status: ActionStatus,
    /// Unix time in milliseconds.
    pub started_at: i64,
    #[serde(default)]
    pub finished_at: Option<i64>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub profile_name: Option<String>,
    #[serde(default)]
    pub storage_type: Option<String>,
    pub source: String,
    #[serde(default)]
    pub destination: Option<String>,
    #[serde(default)]
    pub is_folder: bool,
    #[serde(default)]
    pub files_total: u32,
    #[serde(default)]
    pub files_ok: u32,
    #[serde(default)]
    pub files_failed: u32,
    #[serde(default)]
    pub bytes: u64,
    /// Failure of the action as a whole (e.g. the folder could not be listed).
    #[serde(default)]
    pub error: Option<StoredError>,
    #[serde(default)]
    pub failures: Vec<FileFailure>,
    #[serde(default)]
    pub failed_omitted: u32,
}

impl HistoryEntry {
    /// Caps the detailed failures, counting the dropped ones in `failed_omitted`.
    fn cap_failures(&mut self) {
        if self.failures.len() > MAX_FAILURES_PER_ENTRY {
            let dropped = self.failures.len() - MAX_FAILURES_PER_ENTRY;
            self.failures.truncate(MAX_FAILURES_PER_ENTRY);
            self.failed_omitted = self
                .failed_omitted
                .saturating_add(u32::try_from(dropped).unwrap_or(u32::MAX));
        }
    }
}

/// Inserts `entry`, or replaces the entry with the same id (an action is recorded when it starts
/// and updated until it settles). Keeps the list newest first and at most `max` long.
pub fn upsert(entries: &mut Vec<HistoryEntry>, mut entry: HistoryEntry, max: u32) {
    entry.cap_failures();
    match entries.iter_mut().find(|e| e.id == entry.id) {
        Some(existing) => *existing = entry,
        None => entries.push(entry),
    }
    // Stable sort: entries started at the same millisecond keep their relative order.
    entries.sort_by_key(|e| std::cmp::Reverse(e.started_at));
    trim(entries, max);
}

pub fn trim(entries: &mut Vec<HistoryEntry>, max: u32) {
    entries.truncate(max as usize);
}

/// Marks the entries still `Running` as `Interrupted`; returns true when one changed.
pub fn mark_interrupted(entries: &mut [HistoryEntry]) -> bool {
    let mut changed = false;
    for entry in entries.iter_mut() {
        if entry.status == ActionStatus::Running {
            entry.status = ActionStatus::Interrupted;
            changed = true;
        }
    }
    changed
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

/// Reads the history file. An unreadable file is moved aside (`history.json.bak`) and the history
/// starts empty: a damaged history must never break the app.
fn load_entries(path: &Path) -> Vec<HistoryEntry> {
    match read_json_or_default::<Vec<HistoryEntry>>(path) {
        Ok(entries) => entries,
        Err(err) => {
            eprintln!("[Orbit] Unreadable history, starting over: {err}");
            let backup = path.with_extension(format!("json.{}.bak", now_millis()));
            if let Err(e) = fs::rename(path, &backup) {
                eprintln!("[Orbit] Cannot move the damaged history aside: {e}");
            }
            Vec::new()
        }
    }
}

fn save_entries(path: &Path, entries: &[HistoryEntry]) -> Result<(), AppError> {
    write_json(path, &entries)
}

fn remove_file(path: &Path) -> Result<(), AppError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AppError::Io(internal(format!(
            "Cannot delete {}: {e}",
            path.display()
        )))),
    }
}

/// History stored in a directory; separated from [`HistoryManager`] so it can be tested without
/// a Tauri app.
struct HistoryFiles {
    settings: PathBuf,
    history: PathBuf,
}

impl HistoryFiles {
    fn settings(&self) -> HistorySettings {
        read_json_or_default::<HistorySettings>(&self.settings)
            .unwrap_or_default()
            .normalized()
    }

    fn set_settings(
        &self,
        settings: HistorySettings,
        clear_existing: bool,
    ) -> Result<HistorySettings, AppError> {
        let settings = settings.normalized();
        // Clear first: if it fails, the settings stay unchanged. A failed trim below leaves the
        // new settings applied; the frontend reloads them on error and the next record trims.
        if clear_existing {
            remove_file(&self.history)?;
        }
        write_json(&self.settings, &settings)?;
        if !clear_existing && self.history.exists() {
            // A lower limit applies right away.
            let mut entries = load_entries(&self.history);
            if entries.len() > settings.max_entries as usize {
                trim(&mut entries, settings.max_entries);
                save_entries(&self.history, &entries)?;
            }
        }
        Ok(settings)
    }

    fn record(&self, entry: HistoryEntry) -> Result<(), AppError> {
        let settings = self.settings();
        if !settings.is_enabled() {
            return Ok(());
        }
        let mut entries = load_entries(&self.history);
        upsert(&mut entries, entry, settings.max_entries);
        save_entries(&self.history, &entries)
    }

    fn list(&self) -> Vec<HistoryEntry> {
        load_entries(&self.history)
    }

    fn clear(&self) -> Result<(), AppError> {
        remove_file(&self.history)
    }

    fn mark_interrupted(&self) -> Result<(), AppError> {
        if !self.history.exists() {
            return Ok(());
        }
        let mut entries = load_entries(&self.history);
        if mark_interrupted(&mut entries) {
            save_entries(&self.history, &entries)?;
        }
        Ok(())
    }
}

/// Serializes access to the history files: several actions can settle at the same time.
#[derive(Default)]
pub struct HistoryManager {
    lock: Mutex<()>,
}

impl HistoryManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn files(app: &AppHandle) -> Result<HistoryFiles, AppError> {
        let data_dir = app.path().app_data_dir().map_err(|e| {
            AppError::Io(internal(format!("Cannot resolve the data directory: {e}")))
        })?;
        fs::create_dir_all(&data_dir).map_err(|e| {
            AppError::Io(internal(format!("Cannot create the data directory: {e}")))
        })?;
        Ok(HistoryFiles {
            settings: ConfigService::config_file(app, SETTINGS_FILE)?,
            history: data_dir.join(HISTORY_FILE),
        })
    }

    fn with_files<T>(
        &self,
        app: &AppHandle,
        f: impl FnOnce(&HistoryFiles) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let files = Self::files(app)?;
        // A panic while holding the lock leaves the files consistent (atomic writes).
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        f(&files)
    }

    pub fn settings(&self, app: &AppHandle) -> Result<HistorySettings, AppError> {
        self.with_files(app, |files| Ok(files.settings()))
    }

    pub fn set_settings(
        &self,
        app: &AppHandle,
        settings: HistorySettings,
        clear_existing: bool,
    ) -> Result<HistorySettings, AppError> {
        self.with_files(app, |files| files.set_settings(settings, clear_existing))
    }

    /// No-op unless the user enabled the history.
    pub fn record(&self, app: &AppHandle, entry: HistoryEntry) -> Result<(), AppError> {
        self.with_files(app, |files| files.record(entry))
    }

    pub fn list(&self, app: &AppHandle) -> Result<Vec<HistoryEntry>, AppError> {
        self.with_files(app, |files| Ok(files.list()))
    }

    pub fn clear(&self, app: &AppHandle) -> Result<(), AppError> {
        self.with_files(app, HistoryFiles::clear)
    }

    /// Called at startup: actions left `Running` by the previous run did not finish.
    pub fn mark_interrupted(&self, app: &AppHandle) -> Result<(), AppError> {
        self.with_files(app, HistoryFiles::mark_interrupted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, started_at: i64) -> HistoryEntry {
        HistoryEntry {
            id: id.to_string(),
            kind: ActionKind::Upload,
            status: ActionStatus::Success,
            started_at,
            finished_at: Some(started_at + 10),
            profile_id: Some("p".into()),
            profile_name: Some("Prod".into()),
            storage_type: Some("sftp".into()),
            source: "/tmp/a".into(),
            destination: Some("/srv/a".into()),
            is_folder: false,
            files_total: 1,
            files_ok: 1,
            files_failed: 0,
            bytes: 42,
            error: None,
            failures: Vec::new(),
            failed_omitted: 0,
        }
    }

    fn failure(i: usize) -> FileFailure {
        FileFailure {
            source: format!("/tmp/{i}"),
            destination: None,
            error: StoredError {
                kind: "PermissionDenied".into(),
                message: "denied".into(),
                code: None,
                params: None,
            },
        }
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orbit-history-{name}-{}-{}",
                std::process::id(),
                now_millis()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn files(&self) -> HistoryFiles {
            HistoryFiles {
                settings: self.0.join(SETTINGS_FILE),
                history: self.0.join(HISTORY_FILE),
            }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn enabled(max_entries: u32) -> HistorySettings {
        HistorySettings {
            enabled: Some(true),
            max_entries,
        }
    }

    #[test]
    fn settings_are_clamped() {
        assert_eq!(enabled(0).normalized().max_entries, MIN_ENTRIES);
        assert_eq!(enabled(5000).normalized().max_entries, MAX_ENTRIES);
        assert_eq!(enabled(250).normalized().max_entries, 250);
    }

    #[test]
    fn default_settings_wait_for_consent() {
        let settings = HistorySettings::default();
        assert_eq!(settings.enabled, None);
        assert!(!settings.is_enabled());
        assert_eq!(settings.max_entries, DEFAULT_ENTRIES);
    }

    #[test]
    fn upsert_keeps_newest_first_and_trims() {
        let mut entries = Vec::new();
        for i in 0..15 {
            upsert(&mut entries, entry(&format!("e{i}"), i), 10);
        }
        assert_eq!(entries.len(), 10);
        assert_eq!(entries[0].id, "e14");
        assert_eq!(entries[9].id, "e5");
    }

    #[test]
    fn upsert_replaces_an_entry_with_the_same_id() {
        let mut entries = vec![entry("a", 1), entry("b", 2)];
        let mut updated = entry("a", 1);
        updated.status = ActionStatus::Failed;
        upsert(&mut entries, updated, 10);
        assert_eq!(entries.len(), 2);
        let a = entries.iter().find(|e| e.id == "a").unwrap();
        assert_eq!(a.status, ActionStatus::Failed);
    }

    #[test]
    fn failures_are_capped_and_counted() {
        let mut e = entry("a", 1);
        e.failures = (0..MAX_FAILURES_PER_ENTRY + 25).map(failure).collect();
        e.failed_omitted = 3;
        let mut entries = Vec::new();
        upsert(&mut entries, e, 10);
        assert_eq!(entries[0].failures.len(), MAX_FAILURES_PER_ENTRY);
        assert_eq!(entries[0].failed_omitted, 28);
    }

    #[test]
    fn running_entries_become_interrupted() {
        let mut entries = vec![entry("a", 1), entry("b", 2)];
        entries[1].status = ActionStatus::Running;
        assert!(mark_interrupted(&mut entries));
        assert_eq!(entries[1].status, ActionStatus::Interrupted);
        assert_eq!(entries[0].status, ActionStatus::Success);
        assert!(!mark_interrupted(&mut entries));
    }

    #[test]
    fn nothing_is_recorded_without_consent() {
        let dir = TempDir::new("consent");
        let files = dir.files();
        files.record(entry("a", 1)).unwrap();
        assert!(files.list().is_empty());

        files
            .set_settings(
                HistorySettings {
                    enabled: Some(false),
                    max_entries: 100,
                },
                false,
            )
            .unwrap();
        files.record(entry("a", 1)).unwrap();
        assert!(files.list().is_empty());

        files.set_settings(enabled(100), false).unwrap();
        files.record(entry("a", 1)).unwrap();
        assert_eq!(files.list().len(), 1);
    }

    #[test]
    fn lowering_the_limit_trims_right_away() {
        let dir = TempDir::new("trim");
        let files = dir.files();
        files.set_settings(enabled(100), false).unwrap();
        for i in 0..30 {
            files.record(entry(&format!("e{i}"), i)).unwrap();
        }
        files.set_settings(enabled(10), false).unwrap();
        let entries = files.list();
        assert_eq!(entries.len(), 10);
        assert_eq!(entries[0].id, "e29");
    }

    #[test]
    fn disabling_can_clear_or_keep_the_history() {
        let dir = TempDir::new("disable");
        let files = dir.files();
        files.set_settings(enabled(100), false).unwrap();
        files.record(entry("a", 1)).unwrap();

        let off = HistorySettings {
            enabled: Some(false),
            max_entries: 100,
        };
        files.set_settings(off.clone(), false).unwrap();
        assert_eq!(files.list().len(), 1);

        files.set_settings(off, true).unwrap();
        assert!(files.list().is_empty());
    }

    #[test]
    fn startup_marks_running_entries_on_disk() {
        let dir = TempDir::new("startup");
        let files = dir.files();
        files.set_settings(enabled(100), false).unwrap();
        let mut running = entry("a", 1);
        running.status = ActionStatus::Running;
        files.record(running).unwrap();

        files.mark_interrupted().unwrap();
        assert_eq!(files.list()[0].status, ActionStatus::Interrupted);
    }

    #[test]
    fn a_damaged_file_is_moved_aside() {
        let dir = TempDir::new("damaged");
        let files = dir.files();
        fs::write(&files.history, "{ not json").unwrap();
        assert!(files.list().is_empty());
        assert!(!files.history.exists());
        let backups = fs::read_dir(&dir.0)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".bak")
            })
            .count();
        assert_eq!(backups, 1);
    }

    #[test]
    fn entries_use_the_frontend_field_names() {
        let mut e = entry("a", 1);
        e.failures = vec![failure(0)];
        let json = serde_json::to_value(&e).unwrap();
        assert_eq!(json["kind"], "upload");
        assert_eq!(json["startedAt"], 1);
        assert_eq!(json["filesOk"], 1);
        assert_eq!(json["failures"][0]["error"]["type"], "PermissionDenied");
        let back: HistoryEntry = serde_json::from_value(json).unwrap();
        assert_eq!(back, e);
    }
}
