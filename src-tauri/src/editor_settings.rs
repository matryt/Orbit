//! Text editor used by "Edit locally": the system one by default, or a program chosen in the
//! settings, stored as an absolute path in `editor.json` (config directory).
//!
//! The chosen program receives remote files as arguments, so only an application bundle
//! (macOS), an `.exe` (Windows) or an executable file (Linux) is accepted, never a command
//! line: nothing is split nor interpreted by a shell.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::config_service::{ConfigService, read_json_or_default, write_json};
use crate::error::{AppError, coded};

const SETTINGS_FILE: &str = "editor.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EditorSettings {
    /// Absolute path of the chosen editor; `None` uses the system text editor.
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DetectedEditor {
    pub name: String,
    pub path: String,
}

/// What the settings dialog shows.
#[derive(Debug, Clone, Serialize)]
pub struct EditorSettingsState {
    pub path: Option<String>,
    /// The chosen editor is no longer installed at `path`.
    pub missing: bool,
    /// The saved choice could not be read: `path` is unknown, not "system editor".
    pub unreadable: bool,
    /// Known editors found on this computer.
    pub detected: Vec<DetectedEditor>,
}

/// True when `path` is a program that can be used as an editor on this system.
fn is_editor_program(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        has_extension(path, "app") && path.is_dir()
    }
    #[cfg(target_os = "windows")]
    {
        // No `.bat` / `.cmd`: their arguments go through the command interpreter.
        has_extension(path, "exe") && path.is_file()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn has_extension(path: &Path, expected: &str) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(expected))
}

/// First existing location of each known editor, in the order of the candidates.
fn detect_from(candidates: Vec<(&str, Vec<PathBuf>)>) -> Vec<DetectedEditor> {
    candidates
        .into_iter()
        .filter_map(|(name, locations)| {
            let path = locations.into_iter().find(|p| is_editor_program(p))?;
            Some(DetectedEditor {
                name: name.to_string(),
                path: path.to_str()?.to_string(),
            })
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn candidates() -> Vec<(&'static str, Vec<PathBuf>)> {
    const APPS: &[&str] = &[
        "Visual Studio Code",
        "VSCodium",
        "Cursor",
        "Windsurf",
        "Antigravity IDE",
        "Zed",
        "Sublime Text",
        "BBEdit",
        "CotEditor",
        "Nova",
        "TextMate",
        "MacVim",
        "IntelliJ IDEA",
        "WebStorm",
        "PyCharm",
        "Xcode",
        "TextEdit",
    ];
    let mut dirs = vec![PathBuf::from("/Applications")];
    dirs.extend(dirs::home_dir().map(|home| home.join("Applications")));
    dirs.push(PathBuf::from("/System/Applications"));
    APPS.iter()
        .map(|&name| {
            let bundle = format!("{name}.app");
            (name, dirs.iter().map(|d| d.join(&bundle)).collect())
        })
        .collect()
}

#[cfg(target_os = "windows")]
fn candidates() -> Vec<(&'static str, Vec<PathBuf>)> {
    // Relative to `%LOCALAPPDATA%\Programs` (user install) or `%ProgramFiles%`.
    const PROGRAMS: &[(&str, &str)] = &[
        ("Visual Studio Code", r"Microsoft VS Code\Code.exe"),
        ("VSCodium", r"VSCodium\VSCodium.exe"),
        ("Cursor", r"cursor\Cursor.exe"),
        ("Windsurf", r"Windsurf\Windsurf.exe"),
        ("Zed", r"Zed\Zed.exe"),
        ("Sublime Text", r"Sublime Text\sublime_text.exe"),
        ("Notepad++", r"Notepad++\notepad++.exe"),
    ];
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join("Programs"));
    }
    for var in ["ProgramFiles", "ProgramFiles(x86)"] {
        dirs.extend(std::env::var_os(var).map(PathBuf::from));
    }
    PROGRAMS
        .iter()
        .map(|&(name, relative)| (name, dirs.iter().map(|d| d.join(relative)).collect()))
        .collect()
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn candidates() -> Vec<(&'static str, Vec<PathBuf>)> {
    // Graphical editors only: a terminal one would have no terminal to run in.
    const COMMANDS: &[(&str, &str)] = &[
        ("Visual Studio Code", "code"),
        ("VSCodium", "codium"),
        ("Cursor", "cursor"),
        ("Windsurf", "windsurf"),
        ("Zed", "zed"),
        ("Sublime Text", "subl"),
        ("GNOME Text Editor", "gnome-text-editor"),
        ("gedit", "gedit"),
        ("Kate", "kate"),
        ("KWrite", "kwrite"),
        ("Xed", "xed"),
        ("Mousepad", "mousepad"),
        ("Pluma", "pluma"),
        ("Leafpad", "leafpad"),
    ];
    let dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    COMMANDS
        .iter()
        .map(|&(name, command)| (name, dirs.iter().map(|d| d.join(command)).collect()))
        .collect()
}

fn settings_file(app: &AppHandle) -> Result<PathBuf, AppError> {
    ConfigService::config_file(app, SETTINGS_FILE)
}

/// Saved settings; a missing file means the system editor, an unreadable one is an error so
/// that a lost choice is not mistaken for the default.
fn read_settings(path: &Path) -> Result<EditorSettings, AppError> {
    read_json_or_default(path).map_err(|e| {
        AppError::Config(coded(
            "local_edit.editor_unreadable",
            format!("Cannot read the chosen editor: {e}"),
        ))
    })
}

fn load(app: &AppHandle) -> Result<EditorSettings, AppError> {
    read_settings(&settings_file(app)?)
}

fn state_of(settings: EditorSettings) -> EditorSettingsState {
    EditorSettingsState {
        missing: settings
            .path
            .as_deref()
            .is_some_and(|p| !is_editor_program(Path::new(p))),
        unreadable: false,
        path: settings.path,
        detected: detect_from(candidates()),
    }
}

pub fn state(app: &AppHandle) -> EditorSettingsState {
    state_from(load(app))
}

/// An unreadable file is reported in the state, not as an error: the dialog must stay usable
/// to choose an editor again, which replaces the file.
fn state_from(loaded: Result<EditorSettings, AppError>) -> EditorSettingsState {
    match loaded {
        Ok(settings) => state_of(settings),
        Err(_) => EditorSettingsState {
            unreadable: true,
            ..state_of(EditorSettings::default())
        },
    }
}

/// Saves the chosen editor; `None` goes back to the system one.
pub fn save(app: &AppHandle, path: Option<String>) -> Result<EditorSettingsState, AppError> {
    if let Some(path) = path.as_deref() {
        if !is_editor_program(Path::new(path)) {
            return Err(AppError::Config(
                coded(
                    "local_edit.editor_invalid",
                    format!("Not an application that can be used as an editor: {path}"),
                )
                .with("path", path),
            ));
        }
    }
    let settings = EditorSettings { path };
    write_json(&settings_file(app)?, &settings)?;
    Ok(state_of(settings))
}

/// The editor to use, `None` for the system one. Fails when the choice cannot be read or
/// the chosen editor is gone, rather than silently opening the file with another program.
pub fn chosen_editor(app: &AppHandle) -> Result<Option<PathBuf>, AppError> {
    check_editor(load(app)?)
}

fn check_editor(settings: EditorSettings) -> Result<Option<PathBuf>, AppError> {
    let Some(path) = settings.path else {
        return Ok(None);
    };
    if !is_editor_program(Path::new(&path)) {
        return Err(AppError::NotFound(
            coded(
                "local_edit.editor_missing",
                format!("The chosen editor was not found: {path}"),
            )
            .with("path", &path),
        ));
    }
    Ok(Some(PathBuf::from(path)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("orbit-editor-{:016x}", fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Creates a program accepted as an editor on the current system.
    fn fake_editor(dir: &Path) -> PathBuf {
        #[cfg(target_os = "macos")]
        {
            let path = dir.join("Fake.app");
            std::fs::create_dir_all(&path).unwrap();
            path
        }
        #[cfg(target_os = "windows")]
        {
            let path = dir.join("fake.exe");
            std::fs::write(&path, b"").unwrap();
            path
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join("fake");
            std::fs::write(&path, b"").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }
    }

    #[test]
    fn missing_fields_mean_the_system_editor() {
        let settings: EditorSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings, EditorSettings::default());
        assert_eq!(check_editor(settings).unwrap(), None);
    }

    #[test]
    fn unreadable_file_is_not_the_system_editor() {
        let dir = temp_dir();
        let file = dir.join(SETTINGS_FILE);
        let loaded = read_settings(&file);
        assert_eq!(loaded.as_ref().unwrap(), &EditorSettings::default());
        assert!(!state_from(loaded).unreadable);

        std::fs::write(&file, b"{\"path\": \"/Appl").unwrap();
        let loaded = read_settings(&file);
        assert_eq!(
            loaded.as_ref().unwrap_err().code(),
            Some("local_edit.editor_unreadable")
        );
        assert!(state_from(loaded).unreadable);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_absolute_programs_are_accepted() {
        let dir = temp_dir();
        let text = dir.join("notes.txt");
        std::fs::write(&text, b"").unwrap();
        assert!(is_editor_program(&fake_editor(&dir)));
        assert!(!is_editor_program(&text));
        assert!(!is_editor_program(&dir));
        assert!(!is_editor_program(Path::new("code")));
        assert!(!is_editor_program(Path::new("")));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn removed_editor_is_reported() {
        let dir = temp_dir();
        let editor = fake_editor(&dir);
        let settings = EditorSettings {
            path: Some(editor.to_str().unwrap().to_string()),
        };
        assert_eq!(check_editor(settings.clone()).unwrap(), Some(editor));
        assert!(!state_of(settings.clone()).missing);

        std::fs::remove_dir_all(dir).unwrap();
        assert!(check_editor(settings.clone()).is_err());
        assert!(state_of(settings).missing);
    }

    #[test]
    fn detection_keeps_the_first_existing_location() {
        let dir = temp_dir();
        let editor = fake_editor(&dir);
        let detected = detect_from(vec![
            ("Absent", vec![dir.join("absent")]),
            ("Fake", vec![dir.join("absent"), editor.clone()]),
        ]);
        assert_eq!(
            detected,
            vec![DetectedEditor {
                name: "Fake".into(),
                path: editor.to_str().unwrap().into(),
            }]
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
