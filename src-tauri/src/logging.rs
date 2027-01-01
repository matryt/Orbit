//! Log files, in the standard log directory of the system. Nothing is ever sent.

use std::io;
use std::path::{Path, PathBuf};

use log::LevelFilter;
use tauri::AppHandle;
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, WEBVIEW_TARGET};
use tauri_plugin_opener::OpenerExt;

use crate::error::{AppError, coded};
use crate::redact::redact;

/// Same as `identifier` in `tauri.conf.json`: the panic hook needs it before Tauri starts.
#[cfg(any(test, not(target_os = "macos")))]
const APP_IDENTIFIER: &str = "com.orbit.app";
const MAX_FILE_SIZE: u128 = 2 * 1024 * 1024;
/// Besides the active file: 5 files in total.
const ARCHIVED_FILES: usize = 4;
const MAX_MESSAGE_BYTES: usize = 8 * 1024;

/// Directory of `orbit.log` and `crash.log`: Tauri's `app_log_dir`, except on macOS, where a
/// directory named after the identifier (`com.orbit.app`) is taken for an application bundle and
/// cannot be opened.
pub fn log_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        dirs::home_dir().map(|home| home.join("Library/Logs/Orbit"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        dirs::data_local_dir().map(|dir| dir.join(APP_IDENTIFIER).join("logs"))
    }
}

/// Creates the log directory, closed to the other accounts of the computer: this protects every
/// file in it, including those the logging plugin creates with default permissions.
pub fn create_private_dir(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Best effort: some file systems have no permissions, and logs are still useful there.
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Whether the other accounts of the computer are kept out of the log directory. Reads the
/// actual permissions: some file systems accept a change without applying it.
pub fn is_dir_private() -> bool {
    log_dir().is_none_or(|dir| is_private(&dir))
}

#[cfg(unix)]
fn is_private(dir: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    let user = unsafe { libc::geteuid() };
    // A missing directory holds nothing to read.
    std::fs::metadata(dir).map_or(true, |m| m.uid() == user && m.mode() & 0o077 == 0)
}

/// On Windows the directory is in the user's profile, closed to other accounts by default.
#[cfg(not(unix))]
fn is_private(_dir: &Path) -> bool {
    true
}

/// Cuts `text` to at most `max` bytes, on a character boundary.
pub fn truncate(text: &mut String, max: usize) {
    if text.len() > max {
        text.truncate(text.floor_char_boundary(max));
        text.push('…');
    }
}

/// Masked message; its continuation lines are indented so they cannot pass for other entries.
pub fn safe_message(message: &str) -> String {
    let mut text = redact(message);
    truncate(&mut text, MAX_MESSAGE_BYTES);
    text.replace("\r\n", "\n").replace(['\n', '\r'], "\n    ")
}

fn builder() -> tauri_plugin_log::Builder {
    let mut targets = Vec::new();
    if let Some(path) = log_dir() {
        targets.push(Target::new(TargetKind::Folder {
            path,
            file_name: Some("orbit".into()),
        }));
    }
    if cfg!(debug_assertions) {
        targets.push(Target::new(TargetKind::Stdout));
    }
    tauri_plugin_log::Builder::new()
        .targets(targets)
        .level(LevelFilter::Warn)
        .level_for("orbit_lib", LevelFilter::Info)
        .level_for(WEBVIEW_TARGET, LevelFilter::Info)
        .max_file_size(MAX_FILE_SIZE)
        .rotation_strategy(RotationStrategy::KeepSome(ARCHIVED_FILES))
        .format(|out, message, record| {
            // The webview appends the URL of the caller to its target.
            let target = record.target().split("::").next().unwrap_or_default();
            let target = if target == WEBVIEW_TARGET {
                target
            } else {
                record.target()
            };
            out.finish(format_args!(
                "{} {} [{}] {}",
                jiff::Timestamp::now().strftime("%Y-%m-%dT%H:%M:%S%.3fZ"),
                record.level(),
                target,
                safe_message(&message.to_string())
            ))
        })
}

/// Starts logging. A failure (read-only disk...) leaves the app running without log files.
pub fn init(app: &AppHandle) {
    if let Some(dir) = log_dir() {
        // The plugin reports the failure when it opens its file.
        let _ = create_private_dir(&dir);
    }
    let started =
        builder()
            .split(app)
            .map_err(|e| e.to_string())
            .and_then(|(plugin, level, logger)| {
                tauri_plugin_log::attach_logger(level, logger).map_err(|e| e.to_string())?;
                app.plugin(plugin).map_err(|e| e.to_string())
            });
    match started {
        Ok(()) => log::info!(
            "Orbit {} started on {} {} ({})",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            tauri_plugin_os::version(),
            std::env::consts::ARCH
        ),
        #[allow(clippy::print_stderr)]
        Err(err) => eprintln!("[Orbit] Cannot write log files: {}", redact(&err)),
    }
}

/// Shows the log directory in the file manager.
pub fn open_dir(app: &AppHandle) -> Result<(), AppError> {
    let failed = |detail: String| {
        AppError::Io(
            coded(
                "logs.open_failed",
                format!("Cannot open the log directory: {detail}"),
            )
            .with("detail", detail),
        )
    };
    let dir = log_dir().ok_or_else(|| failed("no home directory".into()))?;
    create_private_dir(&dir).map_err(|e| failed(e.to_string()))?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| failed(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_matches_the_tauri_configuration() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], APP_IDENTIFIER);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn directory_is_not_taken_for_an_application() {
        assert_ne!(log_dir().unwrap().extension(), Some("app".as_ref()));
    }

    #[test]
    #[cfg(unix)]
    fn detects_a_directory_open_to_other_accounts() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("orbit-logs-{}", fastrand::u64(..)));
        assert!(is_private(&dir), "missing directory");
        create_private_dir(&dir).unwrap();
        assert!(is_private(&dir));
        for mode in [0o755, 0o710, 0o704] {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
            assert!(!is_private(&dir), "{mode:o}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn message_lines_cannot_forge_entries() {
        assert_eq!(safe_message("a\nb\r\nc\rd"), "a\n    b\n    c\n    d");
    }

    #[test]
    fn truncates_on_a_character_boundary() {
        let mut text = "aéé".to_string();
        truncate(&mut text, 2);
        assert_eq!(text, "a…");
    }
}
