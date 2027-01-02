//! [`StorageProvider`] for the files of Kubernetes containers.
//!
//! Every operation runs one `kubectl exec <pod> -c <container> -- sh -c <script> sh <args>`.
//! Paths reach the remote shell as positional arguments (`$1`, `$2`...), never inside the
//! script text, so no quoting is involved. The scripts only use POSIX `sh` and commands that
//! both GNU coreutils and BusyBox provide (`stat -c`, `head -c`, `cat`, `mv`, `cp -Rp`...), so
//! Debian, Alpine and most base images work. Distroless images have no shell and cannot be
//! browsed.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use async_trait::async_trait;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};

use crate::connection_log::LogLine;
use crate::error::{AppError, coded};
use crate::k8s::kubectl::{Kubectl, KubectlSettings, classify_error, is_network_failure};
use crate::k8s::path::{
    self, ExecTarget, Location, cross_container_error, is_valid_name, virtual_level_error,
};
use crate::models::{DirSize, FileEntry, K8sConnectConfig, RemoteFingerprint};
use crate::provider::{StorageProvider, clamp_preview_len};
use crate::timestamp::rfc3339_from_secs;
use crate::transfer::{
    LocalFileStamp, ResumePoint, TransferHandle, download_resume_offset, finalize_partial_download,
    open_download_target,
};
use crate::walk::WalkEntry;

/// Chunk size of the transfers streamed through `kubectl exec`.
const CHUNK_SIZE: usize = 256 * 1024;

/// Stat format shared by the scripts: type, size, mtime (epoch), mode string, owner, group,
/// name. The name comes last so it may contain `|`.
const STAT_FORMAT: &str = "%F|%s|%Y|%A|%U|%G|%n";

/// Identity of one revision of a file: device, inode, modification and status change times.
/// The times are compared as text, with their fractions of a second where `stat` gives them.
/// The size and the modification time in seconds miss a file rewritten within the second, or
/// the one of a new pod with the same name.
const REVISION_FORMAT: &str = "%d:%i:%y:%z";

/// Separates the stat lines from the names of the symbolic links in [`LIST_SCRIPT`]'s output.
/// It contains `/`, which no entry name can.
const LINKS_MARKER: &str = "//orbit-links//";

/// Lists the directory `$1` (`$ORBIT_FMT` is replaced with [`STAT_FORMAT`] before running).
///
/// - Large directories are listed whole: `xargs` splits the entries into batches that fit
///   the argument size limit (BusyBox `find -exec {} +` does not, and still exits with 0).
///   The exit status of `find` is checked, so a failed listing is an error, not an empty
///   directory. Without `find`/`xargs` (minimal images), `stat` runs once per entry.
/// - A directory holding a name with a line break fails to list (`k8s.newline_name`): one
///   entry per line cannot represent it, and skipping it would let a recursive download or a
///   size computation report success without it.
/// - `stat -L` reports what links point to; its failures (broken links) are ignored. Links
///   are listed again after the marker, which also catches broken ones.
const LIST_SCRIPT: &str = r#"command -v stat >/dev/null 2>&1 || exit 127
if ! cd -- "$1" 2>/dev/null; then
  if [ -d "$1" ]; then echo "$1: Permission denied" >&2; exit 1; fi
  if [ -e "$1" ]; then echo "$1: Not a directory" >&2; exit 20; fi
  exit 3
fi
nl='
'
for f in .[!.]* ..?* *; do
  case $f in *"$nl"*) echo "$1: entry name contains a line break" >&2; exit 1 ;; esac
done
if command -v find >/dev/null 2>&1 && command -v xargs >/dev/null 2>&1; then
  { r=$( { { find . -mindepth 1 -maxdepth 1 ! -name "*$nl*" -print0 3>&- 4>&-; echo $? >&3; } | xargs -0 sh -c 'stat -L -c "$0" -- "$@" 2>/dev/null; exit 0' "$ORBIT_FMT" >&4 3>&-; } 3>&1 ) || exit 1; } 4>&1
  [ "$r" = 0 ] || exit 1
  echo '//orbit-links//'
  find . -mindepth 1 -maxdepth 1 -type l ! -name "*$nl*" || exit 1
else
  for f in .[!.]* ..?* *; do
    case $f in *"$nl"*) continue ;; esac
    if [ -e "$f" ] || [ -h "$f" ]; then stat -L -c "$ORBIT_FMT" -- "$f" 2>/dev/null; fi
  done
  echo '//orbit-links//'
  for f in .[!.]* ..?* *; do
    case $f in *"$nl"*) continue ;; esac
    if [ -h "$f" ]; then printf '%s\n' "$f"; fi
  done
fi
exit 0"#;

/// Shell prelude of the upload scripts, which get the staging file name as `$1` and the
/// destination as `$2`. Sets `d` to the destination, resolved when it is a link (an upload
/// writes through links, like an editor saving the file a link points to), and `t` to the
/// staging file, in the same directory as `d`: the final `mv` is then a rename within one file
/// system, never a copy that could leave a half-written file.
///
/// `readlink`'s output gets a sentinel `/` so that the command substitution keeps a trailing
/// line break of the target's name; the sentinel and `readlink`'s own line break are removed.
macro_rules! resolve_upload_paths {
    () => {
        r#"nl='
'
d=$2
if [ -h "$d" ]; then
  d=$(readlink -f -- "$d" && echo /) || exit 1
  d=${d%/}; d=${d%"$nl"}
fi
t=${d%/*}/$1
"#
    };
}

/// Line written on stderr by a script that stops reading the upload, see [`stop_upload`].
const UPLOAD_STOPPED: &str = "//orbit-upload-stopped//";

/// Shell function of the scripts that read an upload, to fail with the exit code `$1`.
///
/// Ending while data is still coming blocks `kubectl`, or makes it report a lost connection
/// that hides the real error (disk full...). The rest is read until Orbit, told by
/// [`UPLOAD_STOPPED`], stops sending.
macro_rules! stop_upload {
    () => {
        r#"stop() { echo '//orbit-upload-stopped//' >&2; cat > /dev/null; exit "$1"; }
"#
    };
}

/// Streams stdin into the staging file, private from creation: it may sit in a directory
/// others can read.
///
/// The shell must outlive `cat`: when `cat` replaces it, some clusters (seen with k3s 1.36)
/// cut stdin after a few tens of KiB. The final `exit` also prevents BusyBox `sh` from doing
/// that replacement by itself for the last command.
const SEND_UPLOAD_SCRIPT: &str = concat!(
    resolve_upload_paths!(),
    stop_upload!(),
    r#"umask 077
cat > "$t" || stop $?
exit 0"#
);

/// Block size of `dd` in [`RESUME_UPLOAD_SCRIPT`]: uploads resume on a multiple of it.
const RESUME_BLOCK: u64 = 64 * 1024;

/// Prints the size of the staging file of an interrupted upload, or exits with
/// [`EXIT_NOT_FOUND`](crate::k8s::kubectl::EXIT_NOT_FOUND).
const STAGING_SIZE_SCRIPT: &str = concat!(
    resolve_upload_paths!(),
    r#"if [ -h "$t" ] || [ ! -f "$t" ]; then exit 3; fi
exec stat -c %s -- "$t""#
);

/// Streams stdin into the staging file from block `$3` (of [`RESUME_BLOCK`] bytes) on.
///
/// The command of the interrupted attempt may still run in the container: the cluster does not
/// always end it when the connection drops. Writing at a fixed position, rather than
/// appending, makes that harmless: it can only write the same bytes at the same place.
///
/// The name of the staging file is no longer a secret at this point. It is checked once open:
/// whoever can write to the directory could have replaced it with a link to another file.
///
/// The shell must outlive `dd`, see [`SEND_UPLOAD_SCRIPT`].
const RESUME_UPLOAD_SCRIPT: &str = concat!(
    resolve_upload_paths!(),
    stop_upload!(),
    r#"if [ -h "$t" ] || [ ! -f "$t" ]; then stop 3; fi
exec 3<>"$t" || exit 1
a=$(stat -L -c %h:%d:%i /proc/self/fd/3) || stop 1
b=$(stat -c %h:%d:%i -- "$t") || stop 1
case $a in 1:*) ;; *) a= ;; esac
if [ "$a" != "$b" ]; then echo "the temporary file was replaced" >&2; stop 1; fi
dd bs=65536 seek="$3" conv=notrunc >&3 || stop $?
exit 0"#
);

/// Removes the staging file of a failed or cancelled upload.
const REMOVE_STAGING_SCRIPT: &str = concat!(resolve_upload_paths!(), r#"exec rm -f -- "$t""#);

/// Replaces the destination with the staging file once it holds the `$3` bytes sent.
///
/// - A directory destination is refused (exit 21): `mv` would move the file into it.
/// - The mode of the replaced file is kept; a new file gets the default mode (0666 minus the
///   umask). If the mode cannot be read or applied, the destination is left untouched.
const FINALIZE_UPLOAD_SCRIPT: &str = concat!(
    resolve_upload_paths!(),
    r#"if [ -d "$d" ]; then echo "$2: Is a directory" >&2; exit 21; fi
s=$(stat -c %s -- "$t") || exit 1
if [ "$s" != "$3" ]; then echo "incomplete upload ($s of $3 bytes)" >&2; exit 5; fi
if [ -e "$d" ]; then
  m=$(stat -c %a -- "$d") || exit 1
else
  u=$(umask) || exit 1
  m=$(printf '%o' $(( 0666 & ~0$u ))) || exit 1
fi
chmod "$m" "$t" || exit 1
exec mv -f -- "$t" "$d""#
);

/// Upper bound for the cleanup after a failed or cancelled upload.
const CLEANUP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Fails with [`EXIT_EXISTS`] when `$2` exists (even as a broken link), else runs the rest.
const IF_ABSENT: &str = r#"if [ -e "$2" ] || [ -h "$2" ]; then exit 17; fi; "#;

fn not_a_directory(path: &str) -> AppError {
    AppError::InvalidPath(
        coded("remote.is_directory", format!("{path} is a directory")).with("path", path),
    )
}

/// One parsed line of `stat -c STAT_FORMAT`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct StatLine {
    is_dir: bool,
    size: u64,
    mtime: i64,
    /// Mode string without the type letter, e.g. `rwxr-xr-x`.
    permissions: String,
    owner: String,
    group: String,
    name: String,
}

fn parse_stat_line(line: &str) -> Option<StatLine> {
    let mut parts = line.splitn(7, '|');
    let kind = parts.next()?;
    let size = parts.next()?.parse().ok()?;
    let mtime = parts.next()?.parse().ok()?;
    let mode = parts.next()?;
    let owner = parts.next()?;
    let group = parts.next()?;
    let name = parts.next()?;
    if name.is_empty() {
        return None;
    }
    Some(StatLine {
        is_dir: kind.starts_with("directory"),
        size,
        mtime,
        permissions: mode.chars().skip(1).collect(),
        owner: owner.to_string(),
        group: group.to_string(),
        name: name.to_string(),
    })
}

/// Turns the output of [`LIST_SCRIPT`] into entries of the directory `virtual_dir`.
/// Lines that cannot be parsed (a name holding a line break) are skipped.
fn parse_listing(output: &str, virtual_dir: &str) -> Vec<FileEntry> {
    let (stats, links) = output.split_once(LINKS_MARKER).unwrap_or((output, ""));
    // `find .` prints `./name`.
    let links: Vec<&str> = links
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| l.strip_prefix("./").unwrap_or(l))
        .collect();
    let mut entries: Vec<FileEntry> = stats
        .lines()
        .filter_map(parse_stat_line)
        .map(|mut s| {
            if let Some(name) = s.name.strip_prefix("./") {
                s.name = name.to_string();
            }
            s
        })
        .filter(|s| s.name != "." && s.name != ".." && !s.name.contains('/'))
        .map(|s| FileEntry {
            path: path::join(virtual_dir, &s.name),
            is_symlink: links.contains(&s.name.as_str()),
            size: if s.is_dir { 0 } else { s.size },
            is_dir: s.is_dir,
            modified_at: rfc3339_from_secs(s.mtime),
            permissions: Some(s.permissions),
            owner: Some(s.owner),
            group: Some(s.group),
            etag: None,
            name: s.name,
        })
        .collect();
    // Broken links: `stat -L` failed on them, show them as empty files.
    for link in links {
        if link.contains('/') || entries.iter().any(|e| e.name == link) {
            continue;
        }
        entries.push(FileEntry {
            name: link.to_string(),
            path: path::join(virtual_dir, link),
            is_dir: false,
            is_symlink: true,
            size: 0,
            modified_at: String::new(),
            permissions: None,
            owner: None,
            group: None,
            etag: None,
        });
    }
    entries
}

fn virtual_dir_entry(name: &str, virtual_dir: &str, created: Option<&str>) -> FileEntry {
    FileEntry {
        name: name.to_string(),
        path: path::join(virtual_dir, name),
        is_dir: true,
        is_symlink: false,
        size: 0,
        modified_at: created.unwrap_or_default().to_string(),
        permissions: None,
        owner: None,
        group: None,
        etag: None,
    }
}

/// Entries for the `items` of a `kubectl get ... -o json` list (namespaces, pods).
fn parse_object_list(json: &Value, virtual_dir: &str) -> Vec<FileEntry> {
    json["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let name = item["metadata"]["name"].as_str()?;
            is_valid_name(name).then(|| {
                virtual_dir_entry(
                    name,
                    virtual_dir,
                    item["metadata"]["creationTimestamp"].as_str(),
                )
            })
        })
        .collect()
}

/// Entries for the containers of a `kubectl get pod -o json` object, with the time each one
/// started when it is running.
fn parse_containers(pod: &Value, virtual_dir: &str) -> Vec<FileEntry> {
    let statuses = pod["status"]["containerStatuses"].as_array();
    pod["spec"]["containers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let name = c["name"].as_str()?;
            let started = statuses
                .into_iter()
                .flatten()
                .find(|s| s["name"].as_str() == Some(name))
                .and_then(|s| s["state"]["running"]["startedAt"].as_str());
            is_valid_name(name).then(|| virtual_dir_entry(name, virtual_dir, started))
        })
        .collect()
}

/// Validates an owner or group name passed to `chown` / `chgrp`.
fn check_account_name(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name.starts_with('-')
        || name
            .chars()
            .any(|c| c.is_whitespace() || c == ':' || c.is_control())
    {
        return Err(AppError::InvalidPath(
            coded(
                "k8s.invalid_account",
                format!("Invalid owner or group: {name}"),
            )
            .with("name", name),
        ));
    }
    Ok(())
}

pub struct K8sProvider {
    kubectl: Kubectl,
    /// Namespace set in the profile: the namespace level is then left out of the paths.
    namespace: Option<String>,
}

/// A standard stream of `kubectl`, always present since it is spawned with pipes.
fn piped<T>(stream: Option<T>) -> Result<T, AppError> {
    stream.ok_or_else(|| {
        AppError::Kubernetes(crate::error::internal("kubectl was started without pipes"))
    })
}

impl K8sProvider {
    pub fn new(config: &K8sConnectConfig) -> Result<Self, AppError> {
        let namespace = config
            .namespace
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(ns) = &namespace {
            if !is_valid_name(ns) {
                return Err(AppError::Config(
                    coded("k8s.invalid_namespace", format!("Invalid namespace: {ns}"))
                        .with("namespace", ns),
                ));
            }
        }
        let settings = KubectlSettings {
            kubectl_path: config.kubectl_path.clone(),
            kubeconfig: config.kubeconfig_path.clone(),
            context: config.context.clone(),
            inherited_kubeconfig: None,
        };
        Ok(Self {
            kubectl: Kubectl::new(&settings)?,
            namespace,
        })
    }

    pub fn kubectl(&self) -> &Kubectl {
        &self.kubectl
    }

    /// See [`Kubectl::pin_current_context`]. Called once when connecting.
    pub async fn pin_context(&mut self) -> Result<String, AppError> {
        self.kubectl.pin_current_context().await
    }

    pub fn locate(&self, path: &str) -> Result<Location, AppError> {
        path::parse(path, self.namespace.as_deref())
    }

    /// Checks that the cluster answers and that the root level can be listed.
    pub async fn validate_access(&self) -> Result<usize, AppError> {
        match &self.namespace {
            Some(ns) => {
                let pods = self.kubectl.get_json(&["pods", "-n", ns]).await?;
                Ok(parse_object_list(&pods, "/").len())
            }
            None => match self.kubectl.get_json(&["namespaces"]).await {
                Ok(list) => Ok(parse_object_list(&list, "/").len()),
                Err(AppError::PermissionDenied(d)) => Err(AppError::PermissionDenied(
                    coded(
                        "k8s.namespaces_forbidden",
                        "Your account cannot list namespaces: set a namespace in the connection.",
                    )
                    .with(
                        "detail",
                        d.params.get("detail").cloned().unwrap_or_default(),
                    ),
                )),
                Err(e) => Err(e),
            },
        }
    }

    /// Connects and returns the log of each step, for the "Test" button of the form.
    pub async fn test_connection(
        config: &K8sConnectConfig,
    ) -> Result<Vec<LogLine>, (AppError, Vec<LogLine>)> {
        let mut logs = Vec::new();
        let mut provider = match Self::new(config) {
            Ok(p) => p,
            Err(e) => {
                logs.push(LogLine::error(&e));
                return Err((e, logs));
            }
        };
        logs.push(
            LogLine::info("k8s.kubectl_found").with("path", provider.kubectl.program().display()),
        );
        let explicit = provider.kubectl.context().is_some();
        match provider.kubectl.pin_current_context().await {
            Ok(ctx) if explicit => logs.push(LogLine::info("k8s.context").with("context", ctx)),
            Ok(ctx) => logs.push(LogLine::info("k8s.current_context").with("context", ctx)),
            Err(e) => {
                logs.push(LogLine::error(&e));
                return Err((e, logs));
            }
        }
        match provider.validate_access().await {
            Ok(count) => {
                logs.push(match &provider.namespace {
                    Some(ns) => LogLine::ok("k8s.pods_listed")
                        .with("namespace", ns)
                        .with("count", count),
                    None => LogLine::ok("k8s.namespaces_listed").with("count", count),
                });
                Ok(logs)
            }
            Err(e) => {
                logs.push(LogLine::error(&e));
                match e.code() {
                    "k8s.namespaces_forbidden" => {
                        logs.push(LogLine::hint("k8s.set_namespace_hint"));
                    }
                    "k8s.teleport_login_required" => {
                        logs.push(LogLine::hint("k8s.teleport_login_hint"));
                    }
                    _ => {}
                }
                Err((e, logs))
            }
        }
    }

    /// Arguments of `kubectl exec` running `script` with `args` as `$1`, `$2`...
    /// `$ORBIT_FMT` in the script is replaced with [`STAT_FORMAT`].
    fn exec_args(
        target: &ExecTarget,
        interactive: bool,
        script: &str,
        args: &[&str],
    ) -> Vec<String> {
        let mut full = vec!["exec".to_string()];
        if interactive {
            full.push("-i".to_string());
        }
        full.extend([
            "-n".to_string(),
            target.namespace.clone(),
            target.pod.clone(),
            "-c".to_string(),
            target.container.clone(),
            "--".to_string(),
            "sh".to_string(),
            "-c".to_string(),
            script.replace("$ORBIT_FMT", STAT_FORMAT),
            "sh".to_string(),
        ]);
        full.extend(args.iter().map(|a| a.to_string()));
        full
    }

    /// Runs a short script in the container; fails unless it exits with 0.
    async fn exec(
        &self,
        target: &ExecTarget,
        script: &str,
        args: &[&str],
    ) -> Result<Vec<u8>, AppError> {
        let out = self
            .kubectl
            .run(&Self::exec_args(target, false, script, args))
            .await?;
        if !out.success() {
            return Err(classify_error(&out.stderr, out.code));
        }
        Ok(out.stdout)
    }

    /// Like `locate`, but only accepts a path inside a container.
    fn locate_file(&self, path: &str) -> Result<(ExecTarget, String), AppError> {
        match self.locate(path)? {
            Location::File { target, path } => Ok((target, path)),
            _ => Err(virtual_level_error(path)),
        }
    }

    async fn stat(&self, target: &ExecTarget, path: &str) -> Result<StatLine, AppError> {
        let out = self
            .exec(target, r#"exec stat -L -c "$ORBIT_FMT" -- "$1""#, &[path])
            .await?;
        let text = String::from_utf8_lossy(&out);
        text.lines().find_map(parse_stat_line).ok_or_else(|| {
            AppError::Kubernetes(coded(
                "k8s.bad_output",
                format!("Unexpected stat output: {}", text.trim()),
            ))
        })
    }

    /// Like `stat`, with what tells this revision of the file from another one (see
    /// [`REVISION_FORMAT`]).
    async fn stat_revision(
        &self,
        target: &ExecTarget,
        path: &str,
    ) -> Result<(StatLine, String), AppError> {
        let script = r#"exec stat -L -c "$2
$ORBIT_FMT" -- "$1""#;
        let out = self.exec(target, script, &[path, REVISION_FORMAT]).await?;
        let text = String::from_utf8_lossy(&out);
        text.split_once('\n')
            .and_then(|(revision, rest)| {
                let info = rest.lines().find_map(parse_stat_line)?;
                Some((info, revision.to_string()))
            })
            .ok_or_else(|| {
                AppError::Kubernetes(
                    coded(
                        "k8s.bad_output",
                        format!("Unexpected stat output: {}", text.trim()),
                    )
                    .with("detail", text.trim()),
                )
            })
    }

    /// Two paths that must lie in the same container.
    fn locate_pair(&self, src: &str, dst: &str) -> Result<(ExecTarget, String, String), AppError> {
        let (src_target, src_path) = self.locate_file(src)?;
        let (dst_target, dst_path) = self.locate_file(dst)?;
        if src_target != dst_target {
            return Err(cross_container_error());
        }
        if src_path == "/" {
            return Err(virtual_level_error(src));
        }
        Ok((src_target, src_path, dst_path))
    }

    async fn list_virtual(
        &self,
        location: &Location,
        path: &str,
    ) -> Result<Vec<FileEntry>, AppError> {
        match location {
            Location::Cluster => {
                let list = self.kubectl.get_json(&["namespaces"]).await?;
                Ok(parse_object_list(&list, path))
            }
            Location::Namespace { namespace } => {
                let list = self.kubectl.get_json(&["pods", "-n", namespace]).await?;
                Ok(parse_object_list(&list, path))
            }
            Location::Pod { namespace, pod } => {
                let object = self
                    .kubectl
                    .get_json(&["pod", pod, "-n", namespace])
                    .await?;
                Ok(parse_containers(&object, path))
            }
            Location::File { .. } => Err(AppError::Kubernetes(crate::error::internal(
                "Not a virtual folder",
            ))),
        }
    }

    /// Offset an interrupted upload resumes from, given its point: what its staging file holds,
    /// rounded down to a whole block. `None` when the upload must start over (other paths, local
    /// file modified, staging file gone); an abandoned staging file is then removed.
    ///
    /// On an error, nothing is known about the staging file: the caller keeps the point.
    async fn upload_resume_offset(
        &self,
        target: &ExecTarget,
        point: &ResumePoint,
        local_path: &Path,
        remote_path: &str,
        dst: &str,
        source: &LocalFileStamp,
    ) -> Result<Option<u64>, AppError> {
        let ResumePoint::K8sUpload {
            local_path: lp,
            remote_path: rp,
            staging,
            source: src,
        } = point
        else {
            return Ok(None);
        };
        if lp != local_path || rp != remote_path || !src.matches(source) {
            let (old_target, old_dst) = self.locate_file(rp)?;
            self.remove_staging(&old_target, staging, &old_dst).await?;
            return Ok(None);
        }
        let out = match self
            .exec(target, STAGING_SIZE_SCRIPT, &[staging, dst])
            .await
        {
            Ok(out) => out,
            Err(AppError::NotFound(_)) => return Ok(None),
            Err(e) => return Err(e),
        };
        let size = String::from_utf8_lossy(&out).trim().parse::<u64>();
        match size {
            Ok(size) if size <= source.size => Ok(Some(size / RESUME_BLOCK * RESUME_BLOCK)),
            _ => {
                self.remove_staging(target, staging, dst).await?;
                Ok(None)
            }
        }
    }

    /// Streams the local file, from `offset` on, into the staging file `tmp` (a name, see
    /// [`SEND_UPLOAD_SCRIPT`]) for the destination `dst`. `offset` is a multiple of
    /// [`RESUME_BLOCK`]. Returns the size the staging file must have.
    async fn send_file(
        &self,
        mut file: tokio::fs::File,
        offset: u64,
        target: &ExecTarget,
        tmp: &str,
        dst: &str,
        transfer: &mut TransferHandle,
    ) -> Result<u64, AppError> {
        let total = file.metadata().await.map(|m| m.len()).unwrap_or(0);
        file.seek(std::io::SeekFrom::Start(offset)).await?;
        transfer.start_at(total, offset);

        let block = (offset / RESUME_BLOCK).to_string();
        let args = if offset > 0 {
            Self::exec_args(target, true, RESUME_UPLOAD_SCRIPT, &[tmp, dst, &block])
        } else {
            Self::exec_args(target, true, SEND_UPLOAD_SCRIPT, &[tmp, dst])
        };
        let mut cmd = self.kubectl.command(&args);
        cmd.stdin(Stdio::piped()).stdout(Stdio::null());
        let mut child = cmd.spawn().map_err(|e| self.kubectl.spawn_error(e))?;
        let mut stdin = piped(child.stdin.take())?;
        let stderr = piped(child.stderr.take())?;
        let (stopped_tx, mut stopped) = tokio::sync::oneshot::channel::<()>();
        let stderr_task = tokio::spawn(async move {
            let mut stopped_tx = Some(stopped_tx);
            let mut lines = BufReader::new(stderr).split(b'\n');
            let mut text = String::new();
            while let Ok(Some(line)) = lines.next_segment().await {
                let line = String::from_utf8_lossy(&line);
                if line.trim_end() == UPLOAD_STOPPED {
                    stopped_tx.take().map(|tx| tx.send(()));
                } else {
                    text.push_str(&line);
                    text.push('\n');
                }
            }
            text
        });

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut sent = offset;
        let streamed: Result<(), AppError> = async {
            loop {
                transfer.checkpoint().await?;
                let n = file.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                let chunk = &buf[..n];
                let written = transfer
                    .guard(async {
                        tokio::select! {
                            biased;
                            // Also when kubectl ended.
                            _ = &mut stopped => Ok(false),
                            res = stdin.write_all(chunk) => Ok(res.is_ok()),
                        }
                    })
                    .await?;
                if !written {
                    // The remote side stopped: its error is on stderr.
                    break;
                }
                sent += n as u64;
                transfer.advance(n as u64);
            }
            Ok(())
        }
        .await;
        drop(stdin);
        streamed?;

        let status = transfer
            .guard(async { child.wait().await.map_err(AppError::from) })
            .await?;
        let stderr = stderr_task.await.unwrap_or_default();
        if !status.success() || sent < total {
            return Err(classify_error(&stderr, status.code()));
        }
        Ok(sent)
    }

    /// Removes an upload's staging file, bounded in time so that cancelling a stalled upload
    /// does not wait for another slow command.
    ///
    /// Fails only when the cluster could not be reached: the removal is then worth another try.
    /// A cluster that answers but refuses (pod gone, read-only volume...) would do so again.
    async fn remove_staging(
        &self,
        target: &ExecTarget,
        tmp: &str,
        dst: &str,
    ) -> Result<(), AppError> {
        let args = [tmp, dst];
        let removal = self.exec(target, REMOVE_STAGING_SCRIPT, &args);
        match tokio::time::timeout(CLEANUP_TIMEOUT, removal).await {
            Ok(Err(e)) if is_network_failure(&e) => Err(e),
            Ok(_) => Ok(()),
            Err(_) => Err(AppError::NotConnected(coded(
                "k8s.timeout",
                "kubectl did not answer in time.",
            ))),
        }
    }

    /// Streams `path` from the container, from `offset` on, into the local `.part` file.
    /// Returns the bytes read.
    async fn receive_from(
        &self,
        target: &ExecTarget,
        path: &str,
        offset: u64,
        out: &mut tokio::fs::File,
        transfer: &mut TransferHandle,
    ) -> Result<u64, AppError> {
        // `tail` counts from 1.
        let start = format!("+{}", offset + 1);
        let args = if offset > 0 {
            Self::exec_args(
                target,
                false,
                r#"exec tail -c "$2" -- "$1""#,
                &[path, &start],
            )
        } else {
            Self::exec_args(target, false, r#"exec cat -- "$1""#, &[path])
        };
        let mut child = self
            .kubectl
            .command(&args)
            .spawn()
            .map_err(|e| self.kubectl.spawn_error(e))?;
        let mut stdout = piped(child.stdout.take())?;
        let mut stderr = piped(child.stderr.take())?;
        let stderr_task = tokio::spawn(async move {
            let mut buf = String::new();
            let _ = stderr.read_to_string(&mut buf).await;
            buf
        });

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut received = 0u64;
        loop {
            transfer.checkpoint().await?;
            let n = transfer
                .guard(async { stdout.read(&mut buf).await.map_err(AppError::from) })
                .await?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n]).await?;
            received += n as u64;
            transfer.advance(n as u64);
        }
        out.flush().await?;

        let status = transfer
            .guard(async { child.wait().await.map_err(AppError::from) })
            .await?;
        let stderr = stderr_task.await.unwrap_or_default();
        if !status.success() {
            return Err(classify_error(&stderr, status.code()));
        }
        Ok(received)
    }

    /// Receives the whole file, `size` bytes long when it was examined, from `offset` on.
    ///
    /// A short output is not trusted even when `kubectl` reports a success: the rest is asked
    /// for until nothing more comes. The file really ends there when it was truncated
    /// meanwhile, or when its size is not the one of its content (`/sys`).
    async fn receive_file(
        &self,
        target: &ExecTarget,
        path: &str,
        mut offset: u64,
        size: u64,
        out: &mut tokio::fs::File,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        loop {
            let received = self
                .receive_from(target, path, offset, out, transfer)
                .await?;
            offset += received;
            if offset >= size || received == 0 {
                return Ok(());
            }
        }
    }
}

#[async_trait]
impl StorageProvider for K8sProvider {
    fn as_kubernetes(&self) -> Option<&K8sProvider> {
        Some(self)
    }

    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, AppError> {
        let location = self.locate(path)?;
        let Location::File {
            target,
            path: fs_path,
        } = &location
        else {
            return self.list_virtual(&location, path).await;
        };
        let out = self.exec(target, LIST_SCRIPT, &[fs_path]).await?;
        Ok(parse_listing(&String::from_utf8_lossy(&out), path))
    }

    async fn create_dir(&self, path: &str) -> Result<(), AppError> {
        let (target, fs_path) = self.locate_file(path)?;
        self.exec(&target, r#"exec mkdir -- "$1""#, &[&fs_path])
            .await
            .map(drop)
    }

    async fn ensure_dir(&self, path: &str) -> Result<(), AppError> {
        let (target, fs_path) = self.locate_file(path)?;
        self.exec(&target, r#"exec mkdir -p -- "$1""#, &[&fs_path])
            .await
            .map(drop)
    }

    async fn delete(&self, path: &str, is_dir: bool) -> Result<(), AppError> {
        let (target, fs_path) = self.locate_file(path)?;
        if fs_path == "/" {
            return Err(virtual_level_error(path));
        }
        let script = if is_dir {
            r#"exec rm -rf -- "$1""#
        } else {
            r#"exec rm -f -- "$1""#
        };
        self.exec(&target, script, &[&fs_path]).await.map(drop)
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<(), AppError> {
        let (target, src, dst) = self.locate_pair(old_path, new_path)?;
        let script = format!(r#"{IF_ABSENT}exec mv -- "$1" "$2""#);
        self.exec(&target, &script, &[&src, &dst]).await.map(drop)
    }

    async fn create_file(&self, path: &str) -> Result<(), AppError> {
        let (target, fs_path) = self.locate_file(path)?;
        // `$2` = `$1` so IF_ABSENT checks the path itself.
        let script = format!(r#"{IF_ABSENT}: > "$1""#);
        self.exec(&target, &script, &[&fs_path, &fs_path])
            .await
            .map(drop)
    }

    async fn copy(&self, src: &str, dst: &str, is_dir: bool) -> Result<(), AppError> {
        let (target, src_path, dst_path) = self.locate_pair(src, dst)?;
        if is_dir && crate::walk::is_same_or_inside(&src_path, &dst_path) {
            return Err(AppError::InvalidPath(coded(
                "k8s.copy_into_itself",
                "A folder cannot be copied into itself.",
            )));
        }
        let script = format!(r#"{IF_ABSENT}exec cp -Rp -- "$1" "$2""#);
        self.exec(&target, &script, &[&src_path, &dst_path])
            .await
            .map(drop)
    }

    async fn read_preview(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, AppError> {
        let (target, fs_path) = self.locate_file(path)?;
        let len = clamp_preview_len(max_bytes).to_string();
        let mut out = self
            .exec(&target, r#"exec head -c "$2" -- "$1""#, &[&fs_path, &len])
            .await?;
        out.truncate(clamp_preview_len(max_bytes));
        Ok(out)
    }

    async fn upload_file(
        &self,
        local_path: PathBuf,
        remote_path: String,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        let previous = transfer.take_resume_from();
        let (target, dst) = self.locate_file(&remote_path)?;
        if dst == "/" {
            return Err(virtual_level_error(&remote_path));
        }
        let read_error = |e: std::io::Error| {
            AppError::Io(
                coded(
                    "transfer.local_read_failed",
                    format!("Cannot read {}: {e}", local_path.display()),
                )
                .with("path", local_path.display())
                .with("detail", &e),
            )
        };
        let opened = async {
            let file = tokio::fs::File::open(&local_path).await?;
            let meta = file.metadata().await?;
            Ok((file, LocalFileStamp::of(&meta)))
        };
        let (file, source) = match opened.await {
            Ok(opened) => opened,
            Err(e) => {
                if let Some(point) = previous {
                    transfer.save_resume_point(point);
                }
                return Err(read_error(e));
            }
        };

        let mut offset = None;
        if let Some(point) = &previous {
            let found = transfer
                .guard(self.upload_resume_offset(
                    &target,
                    point,
                    &local_path,
                    &remote_path,
                    &dst,
                    &source,
                ))
                .await;
            match found {
                Ok(found) => offset = found,
                Err(e) => {
                    transfer.save_resume_point(point.clone());
                    return Err(e);
                }
            }
        }
        // Written next to the (resolved) destination, then renamed: a failed or cancelled
        // upload never leaves a truncated destination behind.
        let (tmp, offset) = match (previous, offset) {
            (Some(ResumePoint::K8sUpload { staging, .. }), Some(offset)) => (staging, offset),
            _ => (format!(".orbit-{}.part", fastrand::u64(..)), 0),
        };

        let result = async {
            let sent = self
                .send_file(file, offset, &target, &tmp, &dst, transfer)
                .await?
                .to_string();
            // Cancellable: if the cluster stops answering here, cancelling does not wait for the
            // command timeout. A cancellation that comes after the rename ran is not rolled back.
            transfer
                .guard(self.exec(&target, FINALIZE_UPLOAD_SCRIPT, &[&tmp, &dst, &sent]))
                .await
        }
        .await;
        if let Err(e) = result {
            // After a lost connection, a retry carries on from the staging file. Otherwise it is
            // removed; if that fails, the point lets the transfer manager do it later.
            if is_network_failure(&e) || self.remove_staging(&target, &tmp, &dst).await.is_err() {
                transfer.save_resume_point(ResumePoint::K8sUpload {
                    local_path,
                    remote_path,
                    staging: tmp,
                    source,
                });
            }
            return Err(e);
        }
        transfer.complete();
        Ok(())
    }

    async fn download_file(
        &self,
        remote_path: String,
        local_path: PathBuf,
        transfer: &mut TransferHandle,
    ) -> Result<(), AppError> {
        let previous = transfer.take_resume_from();
        let (target, fs_path) = self.locate_file(&remote_path)?;
        let stat = self.stat_revision(&target, &fs_path);
        let (info, revision) = match transfer.guard(stat).await {
            Ok(found) => found,
            Err(e) => {
                // Keep the previous attempt's data for the next retry.
                if let Some(point) = previous {
                    transfer.save_resume_point(point);
                }
                return Err(e);
            }
        };
        if info.is_dir {
            if let Some(point) = &previous {
                crate::provider::discard_local_partial(point).await;
            }
            return Err(not_a_directory(&remote_path));
        }
        let remote_version = Some(revision);

        let partial_path = crate::transfer::partial_download_path(&local_path, transfer.id());
        let offset = download_resume_offset(
            previous,
            &remote_path,
            &local_path,
            info.size,
            remote_version.as_deref(),
        )
        .await;
        let (mut file, offset) = open_download_target(&partial_path, offset).await?;
        transfer.start_at(info.size, offset);

        let result = self
            .receive_file(&target, &fs_path, offset, info.size, &mut file, transfer)
            .await;
        if let Err(e) = result {
            let received = transfer.bytes_transferred();
            let kept =
                !matches!(e, AppError::Cancelled(_)) && received > 0 && file.flush().await.is_ok();
            drop(file);
            if kept {
                transfer.save_resume_point(ResumePoint::Download {
                    remote_path,
                    local_path,
                    partial_path,
                    offset: received,
                    remote_size: info.size,
                    remote_version,
                });
            } else {
                let _ = tokio::fs::remove_file(&partial_path).await;
            }
            return Err(e);
        }
        drop(file);
        finalize_partial_download(&partial_path, &local_path).await?;
        transfer.complete();
        Ok(())
    }

    async fn discard_resume_point(&self, point: ResumePoint) -> bool {
        crate::provider::discard_local_partial(&point).await;
        let ResumePoint::K8sUpload {
            remote_path,
            staging,
            ..
        } = &point
        else {
            return true;
        };
        let Ok((target, dst)) = self.locate_file(remote_path) else {
            return true;
        };
        self.remove_staging(&target, staging, &dst).await.is_ok()
    }

    async fn set_permissions(
        &self,
        path: &str,
        mode: Option<u32>,
        owner: Option<&str>,
        group: Option<&str>,
        recursive: bool,
    ) -> Result<(), AppError> {
        let (target, fs_path) = self.locate_file(path)?;
        if let Some(o) = owner {
            check_account_name(o)?;
        }
        if let Some(g) = group {
            check_account_name(g)?;
        }
        // Container paths are absolute, so they cannot be read as options.
        let script = r#"r=; [ "$2" = 1 ] && r=-R
if [ -n "$3" ]; then chmod $r "$3" "$1" || exit $?; fi
if [ -n "$4" ]; then chown $r "$4" "$1" || exit $?; fi
if [ -n "$5" ]; then chgrp $r "$5" "$1" || exit $?; fi
exit 0"#;
        let mode = mode
            .map(|m| format!("{:o}", m & 0o7777))
            .unwrap_or_default();
        let recursive = if recursive { "1" } else { "0" };
        self.exec(
            &target,
            script,
            &[
                &fs_path,
                recursive,
                &mode,
                owner.unwrap_or_default(),
                group.unwrap_or_default(),
            ],
        )
        .await
        .map(drop)
    }

    async fn walk(&self, root: &str) -> Result<Vec<WalkEntry>, AppError> {
        // A walk from a virtual level would go through every container of the cluster.
        self.locate_file(root)?;
        crate::walk::walk_remote(self, root).await
    }

    async fn dir_size(&self, path: &str) -> Result<DirSize, AppError> {
        self.locate_file(path)?;
        crate::walk::dir_size_remote(self, path).await
    }

    async fn fingerprint(&self, path: &str) -> Result<RemoteFingerprint, AppError> {
        let (target, fs_path) = self.locate_file(path)?;
        let info = self.stat(&target, &fs_path).await?;
        if info.is_dir {
            return Err(not_a_directory(path));
        }
        Ok(RemoteFingerprint {
            size: info.size,
            modified: Some(rfc3339_from_secs(info.mtime)).filter(|m| !m.is_empty()),
            etag: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::k8s::kubectl::EXIT_EXISTS;
    use serde_json::json;

    #[test]
    fn parse_stat_line_fields() {
        let line = "regular file|1234|1700000000|-rw-r--r--|root|staff|my|file.txt";
        let s = parse_stat_line(line).unwrap();
        assert!(!s.is_dir);
        assert_eq!(s.size, 1234);
        assert_eq!(s.mtime, 1_700_000_000);
        assert_eq!(s.permissions, "rw-r--r--");
        assert_eq!(s.owner, "root");
        assert_eq!(s.group, "staff");
        assert_eq!(s.name, "my|file.txt");

        let dir = parse_stat_line("directory|4096|0|drwxr-xr-x|app|app|etc").unwrap();
        assert!(dir.is_dir);
        assert!(parse_stat_line("garbage").is_none());
        assert!(parse_stat_line("regular file|x|0|-rw-r--r--|a|b|n").is_none());
    }

    #[test]
    fn parse_listing_marks_links_and_keeps_broken_ones() {
        let out = "directory|4096|1700000000|drwxr-xr-x|root|root|etc\n\
                   regular file|10|1700000000|-rw-r--r--|root|root|.env\n\
                   directory|4096|1700000000|drwxr-xr-x|root|root|current\n\
                   //orbit-links//\n\
                   current\n\
                   dangling\n";
        let entries = parse_listing(out, "/prod/api/app/srv");
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["etc", ".env", "current", "dangling"]);

        let etc = &entries[0];
        assert!(etc.is_dir && !etc.is_symlink);
        assert_eq!(etc.path, "/prod/api/app/srv/etc");
        assert_eq!(etc.size, 0);
        assert_eq!(etc.permissions.as_deref(), Some("rwxr-xr-x"));

        assert_eq!(entries[1].size, 10);
        assert!(entries[2].is_dir && entries[2].is_symlink);
        assert!(!entries[3].is_dir && entries[3].is_symlink);
    }

    #[test]
    fn parse_listing_of_find_output() {
        let out = "regular file|3|1700000000|-rw-r--r--|root|root|./a|b\n\
            directory|4096|1700000000|drwxr-xr-x|root|root|./.cache\n\
            //orbit-links//\n./a|b\n";
        let entries = parse_listing(out, "/prod/api/app/srv");
        let link = entries.iter().find(|e| e.name == "a|b").unwrap();
        assert_eq!(link.path, "/prod/api/app/srv/a|b");
        assert!(link.is_symlink);
        let dir = entries.iter().find(|e| e.name == ".cache").unwrap();
        assert!(dir.is_dir && !dir.is_symlink);
        assert_eq!(entries.len(), 2);
    }

    #[test]
    fn parse_listing_of_root_and_empty_dir() {
        let entries = parse_listing(
            "directory|4096|0|drwxr-xr-x|root|root|bin\n//orbit-links//\n",
            "/prod/api/app",
        );
        assert_eq!(entries[0].path, "/prod/api/app/bin");
        assert!(parse_listing("//orbit-links//\n", "/x/y/z").is_empty());
    }

    #[test]
    fn parse_object_list_skips_invalid_names() {
        let json = json!({
            "items": [
                {"metadata": {"name": "default", "creationTimestamp": "2024-01-01T00:00:00Z"}},
                {"metadata": {"name": "Bad Name"}},
                {"metadata": {}}
            ]
        });
        let entries = parse_object_list(&json, "/");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "/default");
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].modified_at, "2024-01-01T00:00:00Z");
    }

    #[test]
    fn parse_containers_with_start_time() {
        let pod = json!({
            "spec": {"containers": [{"name": "app"}, {"name": "sidecar"}]},
            "status": {"containerStatuses": [
                {"name": "app", "state": {"running": {"startedAt": "2024-02-02T10:00:00Z"}}},
                {"name": "sidecar", "state": {"waiting": {"reason": "CrashLoopBackOff"}}}
            ]}
        });
        let entries = parse_containers(&pod, "/prod/api");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "/prod/api/app");
        assert_eq!(entries[0].modified_at, "2024-02-02T10:00:00Z");
        assert_eq!(entries[1].modified_at, "");
    }

    #[test]
    fn exec_args_pass_paths_as_positional_arguments() {
        let target = ExecTarget {
            namespace: "prod".into(),
            pod: "api".into(),
            container: "app".into(),
        };
        let args = K8sProvider::exec_args(&target, true, "exec cat -- \"$1\"", &["/a b; rm -rf /"]);
        assert_eq!(
            args,
            vec![
                "exec",
                "-i",
                "-n",
                "prod",
                "api",
                "-c",
                "app",
                "--",
                "sh",
                "-c",
                "exec cat -- \"$1\"",
                "sh",
                "/a b; rm -rf /",
            ]
        );
    }

    #[test]
    fn account_names() {
        assert!(check_account_name("www-data").is_ok());
        assert!(check_account_name("1000").is_ok());
        assert!(check_account_name("-R").is_err());
        assert!(check_account_name("a:b").is_err());
        assert!(check_account_name("a b").is_err());
        assert!(check_account_name("").is_err());
    }

    #[test]
    fn exists_exit_code_matches_script() {
        assert!(IF_ABSENT.contains(&format!("exit {EXIT_EXISTS}")));
    }
}
