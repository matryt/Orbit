//! Trace of Rust panics. Release builds abort on panic, so `crash.log` is written by the panic
//! hook itself, without the logger, whose lock the panicking thread may hold.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::panic::{self, PanicHookInfo};
use std::path::Path;

use crate::logging::{create_private_dir, log_dir, truncate};
use crate::redact::{redact_without_waiting, warm_up};

const FILE_NAME: &str = "crash.log";
const PREVIOUS_FILE_NAME: &str = "crash.old.log";
/// Beyond it the file becomes `crash.old.log`, replacing the previous one.
const MAX_FILE_BYTES: u64 = 256 * 1024;
const MAX_MESSAGE_BYTES: usize = 4 * 1024;

/// Installs the hook; the default one still prints to stderr afterwards.
pub fn install() {
    let Some(dir) = log_dir() else { return };
    warm_up();
    let default_hook = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        // Nothing can be done about a failed write, and panicking here would hide the crash.
        let _ = append(&dir, &describe(info));
        default_hook(info);
    }));
}

fn describe(info: &PanicHookInfo) -> String {
    let payload = info.payload();
    let message = payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("unknown panic");
    let location = info.location().map_or_else(
        || "unknown".to_string(),
        |l| format!("{}:{}:{}", short_path(l.file()), l.line(), l.column()),
    );
    let thread = std::thread::current();
    entry(message, &location, thread.name().unwrap_or("unnamed"))
}

fn entry(message: &str, location: &str, thread: &str) -> String {
    let mut message = redact_without_waiting(message);
    truncate(&mut message, MAX_MESSAGE_BYTES);
    format!(
        "=== {}\nOrbit {} on {} ({})\nThread: {thread}\nLocation: {location}\n{message}\n\n",
        jiff::Timestamp::now().strftime("%Y-%m-%dT%H:%M:%SZ"),
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

/// Source file without the home directory of the machine that built the app.
fn short_path(file: &str) -> String {
    if !Path::new(file).is_absolute() {
        return file.to_string();
    }
    let parts: Vec<&str> = file.split(['/', '\\']).collect();
    parts[parts.len().saturating_sub(3)..].join("/")
}

fn append(dir: &Path, entry: &str) -> io::Result<()> {
    create_private_dir(dir)?;
    let path = dir.join(FILE_NAME);
    let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if size > 0 && size + entry.len() as u64 > MAX_FILE_BYTES {
        fs::rename(&path, dir.join(PREVIOUS_FILE_NAME))?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // `mode` only applies to a new file. Best effort, as for the directory.
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    file.write_all(entry.as_bytes())?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("orbit-crash-{tag}-{}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn entry_is_masked_and_complete() {
        let text = entry("cannot read /home/bob/x: denied", "src/a.rs:1:2", "main");
        assert!(text.contains(env!("CARGO_PKG_VERSION")));
        assert!(text.contains("Thread: main\nLocation: src/a.rs:1:2\ncannot read <path>: denied"));
        assert!(!text.contains("bob"));
    }

    #[test]
    fn file_size_is_capped() {
        let dir = temp_dir("cap");
        let big = "x".repeat(MAX_FILE_BYTES as usize / 2 + 1);
        for _ in 0..5 {
            append(&dir, &big).unwrap();
        }
        let mut files: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap())
            .inspect(|e| assert!(e.metadata().unwrap().len() <= MAX_FILE_BYTES))
            .map(|e| e.file_name())
            .collect();
        files.sort();
        assert_eq!(files, [FILE_NAME, PREVIOUS_FILE_NAME]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn only_the_owner_can_read_it() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("mode");
        let dir = root.join("logs");
        let file = dir.join(FILE_NAME);
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        append(&dir, "entry").unwrap();
        assert_eq!((mode(&dir), mode(&file)), (0o700, 0o600));

        // Also tightens what already exists.
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        append(&dir, "entry").unwrap();
        assert_eq!((mode(&dir), mode(&file)), (0o700, 0o600));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn an_unusable_directory_is_an_error_not_a_panic() {
        let dir = temp_dir("file");
        let file = dir.join("file");
        fs::write(&file, "x").unwrap();
        assert!(append(&file, "entry").is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn absolute_source_paths_are_shortened() {
        assert_eq!(short_path("src/lib.rs"), "src/lib.rs");
        #[cfg(unix)]
        assert_eq!(
            short_path("/home/ci/.cargo/registry/tokio-1.0/src/task.rs"),
            "tokio-1.0/src/task.rs"
        );
    }
}
