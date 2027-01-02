//! Locating and running the `kubectl` binary.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::error::{AppError, ErrorDetail, coded};

/// Upper bound for a short command (listing, stat, mkdir...). Transfers have no bound.
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

/// Passed to `kubectl get` so an unreachable API server fails fast.
const REQUEST_TIMEOUT_ARG: &str = "--request-timeout=20s";

/// How Orbit reaches a cluster: which `kubectl`, kubeconfig and context.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KubectlSettings {
    /// Explicit `kubectl` binary; looked up in the `PATH` when absent.
    pub kubectl_path: Option<String>,
    /// Explicit kubeconfig file; `kubectl`'s default (`$KUBECONFIG`, `~/.kube/config`) otherwise.
    pub kubeconfig: Option<String>,
    /// Context of the kubeconfig; its current context otherwise.
    pub context: Option<String>,
    /// Default kubeconfig found in the environment (see [`default_kubeconfig`]), used when
    /// `kubeconfig` is blank. Set by [`Kubectl::new`]; kept apart because it is not trimmed.
    pub inherited_kubeconfig: Option<String>,
}

fn non_blank(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

impl KubectlSettings {
    /// Global flags put before every subcommand. `--flag=value` keeps a value starting with
    /// `-` from being read as another option.
    pub fn global_args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(path) = non_blank(&self.kubeconfig) {
            args.push(format!(
                "--kubeconfig={}",
                crate::terminal::resolve_home_path(path)
            ));
        } else if let Some(path) = &self.inherited_kubeconfig {
            // A file name taken from the environment is used as is, never trimmed.
            args.push(format!("--kubeconfig={path}"));
        }
        if let Some(context) = non_blank(&self.context) {
            args.push(format!("--context={context}"));
        }
        args
    }
}

/// Directories where `kubectl` and the credential plugins it runs (`aws`,
/// `gke-gcloud-auth-plugin`, `kubelogin`...) are usually installed. An app started from the
/// Finder or a desktop launcher does not get the `PATH` of the user's shell, so these are
/// appended to it.
fn extra_bin_dirs() -> Vec<PathBuf> {
    if cfg!(windows) {
        return Vec::new();
    }
    let mut dirs: Vec<PathBuf> = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/opt/local/bin",
        "/usr/bin",
        "/bin",
        "/snap/bin",
        "/opt/homebrew/share/google-cloud-sdk/bin",
        "/usr/local/share/google-cloud-sdk/bin",
        "/Applications/Docker.app/Contents/Resources/bin",
    ]
    .iter()
    .map(PathBuf::from)
    .collect();
    if let Some(home) = dirs::home_dir() {
        for rel in [
            ".local/bin",
            "bin",
            ".rd/bin",
            ".krew/bin",
            ".docker/bin",
            "google-cloud-sdk/bin",
        ] {
            dirs.push(home.join(rel));
        }
    }
    dirs
}

/// The process `PATH` followed by [`extra_bin_dirs`] (without duplicates).
pub fn augmented_path() -> OsString {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for dir in extra_bin_dirs() {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

fn binary_name() -> &'static str {
    if cfg!(windows) {
        "kubectl.exe"
    } else {
        "kubectl"
    }
}

fn not_found_error() -> AppError {
    AppError::Config(coded(
        "k8s.kubectl_not_found",
        "kubectl was not found. Install it or set its path in the connection settings.",
    ))
}

/// Resolves the `kubectl` binary: the configured path, or the first match in
/// [`augmented_path`].
pub fn locate_kubectl(settings: &KubectlSettings) -> Result<PathBuf, AppError> {
    if let Some(explicit) = non_blank(&settings.kubectl_path) {
        let path = PathBuf::from(crate::terminal::resolve_home_path(explicit));
        if path.is_file() {
            return Ok(path);
        }
        return Err(AppError::Config(
            coded(
                "k8s.kubectl_path_invalid",
                format!("kubectl not found at {}", path.display()),
            )
            .with("path", path.display()),
        ));
    }
    std::env::split_paths(&augmented_path())
        .map(|dir| dir.join(binary_name()))
        .find(|candidate| candidate.is_file())
        .ok_or_else(not_found_error)
}

/// Output of a finished `kubectl` command.
#[derive(Debug)]
pub struct CommandOutput {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

impl CommandOutput {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }
}

/// The kubeconfig kubectl would use by default (`$KUBECONFIG` when it names a single file,
/// else `~/.kube/config` when it exists), passed explicitly with `--kubeconfig`: commands run
/// in an external terminal, whose shell may define another `KUBECONFIG`, then read the same
/// file as Orbit. `None` (kubectl's own default) when `$KUBECONFIG` lists several files, which
/// `--kubeconfig` cannot express.
fn default_kubeconfig(env: Option<&std::ffi::OsStr>, home: Option<&Path>) -> Option<String> {
    if let Some(value) = env.filter(|v| !v.is_empty()) {
        let files: Vec<PathBuf> = std::env::split_paths(value)
            .filter(|p| !p.as_os_str().is_empty())
            .collect();
        return match files.as_slice() {
            [single] => Some(single.to_string_lossy().into_owned()),
            _ => None,
        };
    }
    let path = home?.join(".kube").join("config");
    path.is_file().then(|| path.to_string_lossy().into_owned())
}

/// A resolved `kubectl` with its global flags, ready to run commands.
#[derive(Debug, Clone)]
pub struct Kubectl {
    program: PathBuf,
    global_args: Vec<String>,
    path_env: OsString,
    /// Context passed with `--context`; `None` while kubectl uses the kubeconfig's current one.
    context: Option<String>,
}

impl Kubectl {
    pub fn new(settings: &KubectlSettings) -> Result<Self, AppError> {
        let mut settings = settings.clone();
        if non_blank(&settings.kubeconfig).is_none() {
            settings.inherited_kubeconfig = default_kubeconfig(
                std::env::var_os("KUBECONFIG").as_deref(),
                dirs::home_dir().as_deref(),
            );
        }
        Ok(Self {
            program: locate_kubectl(&settings)?,
            global_args: settings.global_args(),
            path_env: augmented_path(),
            context: non_blank(&settings.context).map(str::to_string),
        })
    }

    pub fn context(&self) -> Option<&str> {
        self.context.as_deref()
    }

    /// Without an explicit context, reads the kubeconfig's current context once and passes it
    /// explicitly from then on: running `kubectl config use-context` elsewhere then cannot send
    /// the following operations of this session to another cluster. Returns the context used.
    pub async fn pin_current_context(&mut self) -> Result<String, AppError> {
        if let Some(ctx) = &self.context {
            return Ok(ctx.clone());
        }
        let out = self.run(&["config", "current-context"]).await?;
        let ctx = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !out.success() || ctx.is_empty() {
            return Err(AppError::Config(with_stderr(
                coded(
                    "k8s.no_current_context",
                    "The kubeconfig has no current context: choose a context in the connection.",
                ),
                &out.stderr,
            )));
        }
        self.global_args.push(format!("--context={ctx}"));
        self.context = Some(ctx.clone());
        Ok(ctx)
    }

    pub fn program(&self) -> &Path {
        &self.program
    }

    pub fn global_args(&self) -> &[String] {
        &self.global_args
    }

    pub fn path_env(&self) -> &OsString {
        &self.path_env
    }

    /// A command with the global flags, `PATH` and stdio set up. Killed when dropped, so an
    /// abandoned operation (timeout, cancelled transfer) never leaves a `kubectl` behind.
    pub fn command<S: AsRef<str>>(&self, args: &[S]) -> Command {
        let mut cmd = Command::new(&self.program);
        cmd.args(&self.global_args)
            .args(args.iter().map(AsRef::as_ref))
            .env("PATH", &self.path_env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: no console window flashes for each command.
            cmd.creation_flags(0x0800_0000);
        }
        cmd
    }

    /// Runs a short command to completion (bounded by [`COMMAND_TIMEOUT`]).
    pub async fn run<S: AsRef<str>>(&self, args: &[S]) -> Result<CommandOutput, AppError> {
        let mut cmd = self.command(args);
        let output = match tokio::time::timeout(COMMAND_TIMEOUT, cmd.output()).await {
            Ok(res) => res.map_err(|e| self.spawn_error(e))?,
            Err(_) => {
                return Err(AppError::NotConnected(coded(
                    "k8s.timeout",
                    "kubectl did not answer in time.",
                )));
            }
        };
        Ok(CommandOutput {
            code: output.status.code(),
            stdout: output.stdout,
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }

    /// Runs `kubectl get <args> -o json` and parses its output.
    pub async fn get_json(&self, args: &[&str]) -> Result<serde_json::Value, AppError> {
        let mut full: Vec<&str> = vec!["get"];
        full.extend_from_slice(args);
        full.extend_from_slice(&["-o", "json", REQUEST_TIMEOUT_ARG]);
        let out = self.run(&full).await?;
        if !out.success() {
            return Err(classify_error(&out.stderr, out.code));
        }
        serde_json::from_slice(&out.stdout).map_err(|e| {
            AppError::Kubernetes(
                coded("k8s.bad_output", format!("Unexpected kubectl output: {e}"))
                    .with("detail", e),
            )
        })
    }

    pub fn spawn_error(&self, err: std::io::Error) -> AppError {
        if err.kind() == std::io::ErrorKind::NotFound {
            return not_found_error();
        }
        AppError::Io(
            coded(
                "k8s.spawn_failed",
                format!("Cannot run {}: {err}", self.program.display()),
            )
            .with("detail", err),
        )
    }
}

/// Exit code the remote scripts use for "the path does not exist".
pub const EXIT_NOT_FOUND: i32 = 3;
/// Exit code the remote scripts use for "the destination already exists".
pub const EXIT_EXISTS: i32 = 17;
/// Exit code of a shell for a missing command.
pub const EXIT_MISSING_TOOL: i32 = 127;

/// Last line of `stderr`, but not kubectl's "command terminated with exit code N" when the
/// command run in the container said more.
fn last_line(stderr: &str) -> String {
    let lines = || stderr.lines().map(str::trim).filter(|l| !l.is_empty());
    lines()
        .rfind(|l| !l.starts_with("command terminated with exit code"))
        .or_else(|| lines().next_back())
        .unwrap_or("")
        .to_string()
}

/// Adds the last line of `stderr` to `detail` (shown in the translated message).
fn with_stderr(detail: ErrorDetail, stderr: &str) -> ErrorDetail {
    detail.with("detail", last_line(stderr))
}

/// True for a line written by kubectl or a credential plugin rather than by the command run
/// in the container: kubectl's `error: ...` / `Error from server ...` / `Unable to connect
/// ...`, klog lines (`E1224 10:00:00.000000 ...`), container runtime messages, and `tsh`'s
/// `ERROR: ...`.
fn is_kubectl_line(line: &str) -> bool {
    let l = line.trim_start().to_lowercase();
    const PREFIXES: [&str; 6] = [
        "error:",
        "error from server",
        "unable to connect to the server",
        "the connection to the server",
        "oci runtime exec failed",
        "command terminated with exit code",
    ];
    if PREFIXES.iter().any(|p| l.starts_with(p)) {
        return true;
    }
    let b = l.as_bytes();
    b.len() > 6
        && matches!(b[0], b'i' | b'w' | b'e' | b'f')
        && b[1..5].iter().all(u8::is_ascii_digit)
        && b[5] == b' '
}

/// True when kubectl lost the stream of a running command. `client` holds its own lowercased
/// lines. Once the exit code of the remote command is known, that command failed by itself: a
/// stream error is then only a consequence (stdin closed early).
fn is_connection_lost(client: &str) -> bool {
    !client.contains("command terminated with exit code")
        && [
            "error reading from error stream",
            "unexpected eof",
            "connection reset by peer",
            "broken pipe",
            "close 1006",
            "connection lost",
            "lost connection",
            "use of closed network connection",
        ]
        .iter()
        .any(|n| client.contains(n))
}

/// True when the command may have failed because of the network: trying again later can work.
pub fn is_network_failure(err: &AppError) -> bool {
    matches!(
        err.code(),
        "k8s.unreachable" | "k8s.connection_lost" | "k8s.timeout" | "k8s.teleport_unreachable"
    )
}

/// True when the failing credential plugin is Teleport's `tsh` (`tsh kube credentials`,
/// written in the kubeconfig by `tsh kube login`). `lower` is the lowercased stderr.
fn is_teleport_failure(lower: &str) -> bool {
    lower.contains("executable tsh")
        || lower.contains("/tsh ")
        || lower.contains("\\tsh")
        || lower.contains("tsh.exe")
        || lower.contains("tsh login")
        || lower.contains("teleport")
}

/// The error line printed by `tsh` itself (`ERROR: ...`), else the last line of `stderr`.
fn tsh_error_line(stderr: &str) -> String {
    stderr
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("ERROR:"))
        .map(|l| l.trim_start_matches("ERROR:").trim().to_string())
        .unwrap_or_else(|| last_line(stderr))
}

/// Error for a failed `tsh kube credentials`: the Teleport proxy is unreachable, or (most
/// often) there is no valid `tsh` session and the user must log in again.
fn teleport_error(stderr: &str, lower: &str) -> AppError {
    let detail = tsh_error_line(stderr);
    let network = [
        "connection refused",
        "no such host",
        "i/o timeout",
        "network is unreachable",
    ]
    .iter()
    .any(|n| lower.contains(n));
    if network {
        return AppError::NotConnected(
            coded(
                "k8s.teleport_unreachable",
                format!("The Teleport proxy cannot be reached: {detail}"),
            )
            .with("detail", detail),
        );
    }
    AppError::Auth(
        coded(
            "k8s.teleport_login_required",
            format!("No valid Teleport session: run `tsh login` in a terminal, then reconnect ({detail})"),
        )
        .with("detail", detail),
    )
}

/// Maps a failed `kubectl` command (its stderr and exit code) to an [`AppError`].
///
/// `kubectl exec` exits with the code of the remote command, so the codes of Orbit's own
/// scripts ([`EXIT_NOT_FOUND`], [`EXIT_EXISTS`]) come through unchanged.
pub fn classify_error(stderr: &str, code: Option<i32>) -> AppError {
    let lower = stderr.to_lowercase();
    // Cluster diagnostics are only searched in the lines written by kubectl (and its
    // credential plugins), filesystem ones only in the lines of the commands run in the
    // container: those quote paths, and a file named `unauthorized.log` must not turn a
    // missing file into an authentication error.
    let (client, remote): (Vec<&str>, Vec<&str>) = stderr.lines().partition(|l| is_kubectl_line(l));
    let client = client.join("\n").to_lowercase();
    let remote = remote.join("\n").to_lowercase();
    let has = |needle: &str| client.contains(needle);
    let remote_has = |needle: &str| remote.contains(needle);

    // The container has no `sh` (distroless image): nothing can be browsed.
    if has("executable file not found")
        || has("exec: \"sh\"")
        || has("no such file or directory: unknown")
    {
        return AppError::Kubernetes(with_stderr(
            coded(
                "k8s.no_shell",
                "This container has no shell (sh): its files cannot be browsed.",
            ),
            stderr,
        ));
    }
    // A credential plugin (`users[].user.exec` in the kubeconfig) failed. kubectl reports it
    // as "Unable to connect to the server: getting credentials: ...", so this comes before the
    // network checks: the server itself was never contacted.
    if has("getting credentials") {
        if is_teleport_failure(&lower) {
            return teleport_error(stderr, &lower);
        }
        return AppError::Auth(with_stderr(
            coded(
                "k8s.unauthorized",
                "The cluster rejected the credentials of the kubeconfig.",
            ),
            stderr,
        ));
    }
    if has("unable to connect to the server")
        || has("connection refused")
        || has("no such host")
        || has("i/o timeout")
        || has("context deadline exceeded")
        || has("tls handshake timeout")
        || has("the connection to the server")
        || has("network is unreachable")
        || has("no route to host")
        || has("error dialing backend")
    {
        return AppError::NotConnected(with_stderr(
            coded(
                "k8s.unreachable",
                "The Kubernetes API server cannot be reached.",
            ),
            stderr,
        ));
    }
    if is_connection_lost(&client) {
        return AppError::NotConnected(with_stderr(
            coded(
                "k8s.connection_lost",
                "The connection to the cluster was lost.",
            ),
            stderr,
        ));
    }
    if has("context was not found") || (has("context") && has("does not exist")) {
        return AppError::Config(with_stderr(
            coded(
                "k8s.context_not_found",
                "This context does not exist in the kubeconfig.",
            ),
            stderr,
        ));
    }
    if has("(unauthorized)")
        || has("must be logged in")
        || has("invalid_grant")
        || has("token has expired")
    {
        return AppError::Auth(with_stderr(
            coded(
                "k8s.unauthorized",
                "The cluster rejected the credentials of the kubeconfig.",
            ),
            stderr,
        ));
    }
    if has("(forbidden)") || has(" is forbidden") {
        return AppError::PermissionDenied(with_stderr(
            coded(
                "k8s.forbidden",
                "Your Kubernetes account is not allowed to do this.",
            ),
            stderr,
        ));
    }
    if has("container not found") || has("is not valid for pod") {
        return AppError::NotFound(with_stderr(
            coded(
                "k8s.container_not_found",
                "This container does not exist (anymore).",
            ),
            stderr,
        ));
    }
    if has("cannot exec into a container in a completed pod")
        || has("container not running")
        || has("is waiting to start")
        || has("unable to upgrade connection: container")
    {
        return AppError::Kubernetes(with_stderr(
            coded(
                "k8s.container_not_running",
                "This container is not running: its files cannot be reached.",
            ),
            stderr,
        ));
    }
    if has("(notfound)") {
        return AppError::NotFound(with_stderr(
            coded(
                "k8s.not_found",
                "This Kubernetes resource does not exist (anymore).",
            ),
            stderr,
        ));
    }
    if remote_has("entry name contains a line break") {
        return AppError::Kubernetes(with_stderr(
            coded(
                "k8s.newline_name",
                "This folder holds a file name with a line break, which Orbit cannot handle.",
            ),
            stderr,
        ));
    }
    if remote_has("file exists") {
        return AppError::Kubernetes(coded(
            "k8s.already_exists",
            "The destination already exists.",
        ));
    }
    if remote_has("read-only file system") {
        return AppError::PermissionDenied(with_stderr(
            coded(
                "k8s.read_only",
                "This location is on a read-only file system.",
            ),
            stderr,
        ));
    }
    if remote_has("permission denied") || remote_has("operation not permitted") {
        return AppError::PermissionDenied(with_stderr(
            coded(
                "k8s.permission_denied",
                "Permission denied in the container.",
            ),
            stderr,
        ));
    }
    match code {
        Some(EXIT_EXISTS) => {
            return AppError::Kubernetes(coded(
                "k8s.already_exists",
                "The destination already exists.",
            ));
        }
        Some(EXIT_NOT_FOUND) => {
            return AppError::NotFound(coded(
                "k8s.path_not_found",
                "This path does not exist in the container.",
            ));
        }
        Some(EXIT_MISSING_TOOL) => {
            return AppError::Kubernetes(with_stderr(
                coded(
                    "k8s.missing_tools",
                    "This container lacks the basic commands Orbit needs (find, stat, cat...).",
                ),
                stderr,
            ));
        }
        _ => {}
    }
    if remote_has("no such file or directory") {
        return AppError::NotFound(with_stderr(
            coded(
                "k8s.path_not_found",
                "This path does not exist in the container.",
            ),
            stderr,
        ));
    }
    let line = last_line(stderr);
    AppError::Kubernetes(
        coded("k8s.command_failed", format!("kubectl failed: {line}")).with("detail", line),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_args_use_equals_form() {
        let settings = KubectlSettings {
            kubectl_path: None,
            kubeconfig: Some("/etc/kube.yaml".into()),
            context: Some("-prod".into()),
            inherited_kubeconfig: None,
        };
        assert_eq!(
            settings.global_args(),
            vec!["--kubeconfig=/etc/kube.yaml", "--context=-prod"]
        );
    }

    #[test]
    fn global_args_skip_blank_values() {
        let settings = KubectlSettings {
            kubectl_path: None,
            kubeconfig: Some("  ".into()),
            context: None,
            inherited_kubeconfig: None,
        };
        assert!(settings.global_args().is_empty());
    }

    #[test]
    fn inherited_kubeconfig_is_not_trimmed_and_yields_to_the_profile() {
        let mut settings = KubectlSettings {
            inherited_kubeconfig: Some("/tmp/cluster.yaml ".into()),
            ..Default::default()
        };
        assert_eq!(
            settings.global_args(),
            vec!["--kubeconfig=/tmp/cluster.yaml "]
        );
        settings.kubeconfig = Some("/etc/kube.yaml".into());
        assert_eq!(settings.global_args(), vec!["--kubeconfig=/etc/kube.yaml"]);
    }

    #[test]
    fn explicit_kubectl_path_must_exist() {
        let settings = KubectlSettings {
            kubectl_path: Some("/definitely/not/here/kubectl".into()),
            ..Default::default()
        };
        let err = locate_kubectl(&settings).unwrap_err();
        assert_eq!(err.code(), "k8s.kubectl_path_invalid");
    }

    #[test]
    fn augmented_path_keeps_process_path_first() {
        let path = augmented_path();
        let first = std::env::split_paths(&path).next();
        let process_first = std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).next());
        if process_first.is_some() {
            assert_eq!(first, process_first);
        }
    }

    #[test]
    fn classify_known_errors() {
        let cases: &[(&str, Option<i32>, &str)] = &[
            (
                "OCI runtime exec failed: exec failed: unable to start container process: exec: \"sh\": executable file not found in $PATH: unknown",
                Some(126),
                "k8s.no_shell",
            ),
            (
                "Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout",
                Some(1),
                "k8s.unreachable",
            ),
            (
                "error: context was not found for specified context: nope",
                Some(1),
                "k8s.context_not_found",
            ),
            (
                "error: You must be logged in to the server (Unauthorized)",
                Some(1),
                "k8s.unauthorized",
            ),
            (
                "Error from server (Forbidden): pods is forbidden: User \"bob\" cannot list resource",
                Some(1),
                "k8s.forbidden",
            ),
            (
                "Error from server (NotFound): pods \"api-1\" not found",
                Some(1),
                "k8s.not_found",
            ),
            (
                "error: cannot exec into a container in a completed pod; current phase is Succeeded",
                Some(1),
                "k8s.container_not_running",
            ),
            (
                "rm: can't remove 'x': Read-only file system",
                Some(1),
                "k8s.read_only",
            ),
            (
                "mkdir: can't create directory 'x': Permission denied",
                Some(1),
                "k8s.permission_denied",
            ),
            ("", Some(EXIT_EXISTS), "k8s.already_exists"),
            (
                "mkdir: can't create directory 'x': File exists",
                Some(1),
                "k8s.already_exists",
            ),
            ("", Some(EXIT_NOT_FOUND), "k8s.path_not_found"),
            (
                "sh: stat: not found",
                Some(EXIT_MISSING_TOOL),
                "k8s.missing_tools",
            ),
            ("something odd\n", Some(2), "k8s.command_failed"),
            (
                "The connection to the server 127.0.0.1:6443 was refused - did you specify the right host or port?",
                Some(1),
                "k8s.unreachable",
            ),
            (
                "E0102 12:43:12.427677   20164 v2.go:168] \"Copying stderr failed\" err=\"next reader: unexpected EOF\"\n\
                 error: error reading from error stream: next reader: unexpected EOF",
                Some(1),
                "k8s.connection_lost",
            ),
            // The remote command failed: its stdin was closed, the network is fine.
            (
                "dd: error writing 't': No space left on device\n\
                 E0102 12:43:14.189346   20239 v2.go:105] \"Copying stdin failed\" err=\"write: broken pipe\"\n\
                 command terminated with exit code 1",
                Some(1),
                "k8s.command_failed",
            ),
            (
                "cat: /srv/unexpected EOF: Input/output error",
                Some(1),
                "k8s.command_failed",
            ),
        ];
        for (stderr, code, expected) in cases {
            assert_eq!(
                classify_error(stderr, *code).code(),
                *expected,
                "stderr: {stderr}"
            );
        }
    }

    #[test]
    fn classify_ignores_cluster_words_in_remote_paths() {
        let missing = "stat: cannot statx '/var/log/unauthorized.log': No such file or directory\n\
            command terminated with exit code 1";
        assert_eq!(
            classify_error(missing, Some(1)).code(),
            "k8s.path_not_found"
        );
        let denied = "rm: cannot remove '/srv/forbidden/context does not exist': Permission denied";
        assert_eq!(
            classify_error(denied, Some(1)).code(),
            "k8s.permission_denied"
        );
        // kubectl's own lines may name a pod, not a remote path.
        let pod = "Error from server (NotFound): pods \"forbidden-api\" not found";
        assert_eq!(classify_error(pod, Some(1)).code(), "k8s.not_found");
    }

    #[test]
    fn default_kubeconfig_choice() {
        use std::ffi::OsStr;
        let sep = if cfg!(windows) { ";" } else { ":" };
        assert_eq!(
            default_kubeconfig(Some(OsStr::new("/tmp/one")), None).as_deref(),
            Some("/tmp/one")
        );
        let several = format!("/tmp/a{sep}/tmp/b");
        assert_eq!(default_kubeconfig(Some(OsStr::new(&several)), None), None);

        let home = std::env::temp_dir().join(format!("orbit-kube-{}", fastrand::u64(..)));
        assert_eq!(default_kubeconfig(None, Some(&home)), None);
        std::fs::create_dir_all(home.join(".kube")).unwrap();
        std::fs::write(home.join(".kube").join("config"), "").unwrap();
        let found = default_kubeconfig(Some(OsStr::new("")), Some(&home)).unwrap();
        assert!(found.ends_with("config"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn classify_newline_names() {
        let err = classify_error(
            "/srv/data: entry name contains a line break\ncommand terminated with exit code 1",
            Some(1),
        );
        assert_eq!(err.code(), "k8s.newline_name");
    }

    #[test]
    fn kubectl_lines() {
        assert!(is_kubectl_line(
            "error: You must be logged in to the server (Unauthorized)"
        ));
        assert!(is_kubectl_line(
            "Error from server (Forbidden): pods is forbidden"
        ));
        assert!(is_kubectl_line(
            "E1224 10:00:00.000000   12345 memcache.go:265] couldn't get current server API group list"
        ));
        assert!(is_kubectl_line("ERROR: Your credentials have expired"));
        assert!(!is_kubectl_line("rm: cannot remove 'x': Permission denied"));
        assert!(!is_kubectl_line("/data/E1234 x: No such file or directory"));
    }

    #[test]
    fn classify_teleport_credential_failures() {
        let expired = "ERROR: Your credentials have expired, please login using `tsh login`\n\
            Unable to connect to the server: getting credentials: exec: executable /usr/local/bin/tsh failed with exit code 1\n";
        let err = classify_error(expired, Some(1));
        assert_eq!(err.code(), "k8s.teleport_login_required");
        assert_eq!(err.kind(), "Auth");
        assert_eq!(
            err.detail().params.get("detail").map(String::as_str),
            Some("Your credentials have expired, please login using `tsh login`")
        );

        let windows = "Unable to connect to the server: getting credentials: exec: executable C:\\Program Files\\Teleport\\tsh.exe failed with exit code 1";
        assert_eq!(
            classify_error(windows, Some(1)).code(),
            "k8s.teleport_login_required"
        );

        let offline = "ERROR: dial tcp: lookup teleport.example.com: no such host\n\
            Unable to connect to the server: getting credentials: exec: executable tsh failed with exit code 1";
        assert_eq!(
            classify_error(offline, Some(1)).code(),
            "k8s.teleport_unreachable"
        );
    }

    #[test]
    fn classify_other_credential_plugins_as_unauthorized() {
        // Before the network checks, although kubectl says "Unable to connect to the server".
        let aws = "Unable to connect to the server: getting credentials: exec: executable aws failed with exit code 255";
        assert_eq!(classify_error(aws, Some(1)).code(), "k8s.unauthorized");
    }

    #[test]
    fn last_line_prefers_the_error_of_the_container() {
        let full =
            "cat: write error: No space left on device\ncommand terminated with exit code 1\n";
        assert_eq!(last_line(full), "cat: write error: No space left on device");
        let only = "command terminated with exit code 1\n";
        assert_eq!(last_line(only), "command terminated with exit code 1");
    }

    #[test]
    fn classify_keeps_last_stderr_line_as_detail() {
        let err = classify_error("warning: x\nboom happened\n\n", Some(2));
        assert_eq!(
            err.detail().params.get("detail").map(String::as_str),
            Some("boom happened")
        );
    }
}
