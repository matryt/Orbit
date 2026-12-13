//! Recursive directory walks used by folder transfers.
//!
//! A walk returns a flat list of entries relative to the walked root, with `/` as separator
//! on every platform. Symbolic links to directories are never followed, so a walk always
//! terminates.

use std::collections::VecDeque;
use std::path::Path;

use serde::Serialize;

use crate::error::{AppError, coded};
use crate::models::DirSize;
use crate::provider::StorageProvider;

/// Upper bound on the number of entries a single walk may return.
pub const MAX_WALK_ENTRIES: usize = 100_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WalkEntry {
    /// Path relative to the walked root, `/`-separated (e.g. `photos/2024/a.jpg`).
    pub relative_path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalWalkResult {
    /// False when the walked path is a file: `entries` is then empty.
    pub is_dir: bool,
    pub entries: Vec<WalkEntry>,
}

pub(crate) fn too_many_entries() -> AppError {
    AppError::InvalidPath(
        coded(
            "transfer.too_many_entries",
            format!("Folder contains more than {MAX_WALK_ENTRIES} entries, transfer refused"),
        )
        .with("max", MAX_WALK_ENTRIES),
    )
}

/// True when every `/`-separated segment is a plain name. Remote names come from the server
/// and end up in local paths on download: `..`, `.`, empty segments and backslashes (a
/// separator on Windows) would let an entry escape the destination directory.
pub fn is_safe_relative_path(relative: &str) -> bool {
    !relative.is_empty()
        && !relative.contains('\\')
        && relative
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn join_relative(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

pub fn join_remote(root: &str, relative: &str) -> String {
    if relative.is_empty() {
        root.to_string()
    } else if root.ends_with('/') {
        format!("{root}{relative}")
    } else {
        format!("{root}/{relative}")
    }
}

/// Generic remote walk: breadth-first traversal built on `list_dir`.
pub async fn walk_remote<P: StorageProvider + ?Sized>(
    provider: &P,
    root: &str,
) -> Result<Vec<WalkEntry>, AppError> {
    let mut entries = Vec::new();
    let mut pending = VecDeque::from([String::new()]);

    while let Some(relative_dir) = pending.pop_front() {
        let listing = provider.list_dir(&join_remote(root, &relative_dir)).await?;
        for item in listing {
            let relative_path = join_relative(&relative_dir, &item.name);
            if !is_safe_relative_path(&relative_path) {
                continue;
            }
            // Never descend through a link: its target may lie outside `root`.
            if item.is_dir && !item.is_symlink {
                pending.push_back(relative_path.clone());
            }
            entries.push(WalkEntry {
                relative_path,
                is_dir: item.is_dir,
                is_symlink: item.is_symlink,
                size: if item.is_dir { 0 } else { item.size },
            });
            if entries.len() > MAX_WALK_ENTRIES {
                return Err(too_many_entries());
            }
        }
    }
    Ok(entries)
}

/// Paths below `root` whose attributes a recursive chmod/chown changes, deepest first.
///
/// Symbolic links are skipped: SFTP `setstat` follows them, so a link to `/etc` inside the
/// tree would change the permissions of the target outside it. Unsafe relative paths
/// (`..`, absolute, backslashes) are dropped as well.
pub fn recursive_attribute_targets(root: &str, entries: &[WalkEntry]) -> Vec<String> {
    let mut kept: Vec<&WalkEntry> = entries
        .iter()
        .filter(|e| !e.is_symlink && is_safe_relative_path(&e.relative_path))
        .collect();
    kept.sort_by_key(|e| std::cmp::Reverse(e.relative_path.len()));
    kept.iter()
        .map(|e| join_remote(root, &e.relative_path))
        .collect()
}

/// True when `dst` is `src` itself or lies below it (`/`-separated remote paths).
/// Copying a directory there would recurse into its own output.
pub fn is_same_or_inside(src: &str, dst: &str) -> bool {
    let src = src.trim_end_matches('/');
    let dst = dst.trim_end_matches('/');
    if src.is_empty() {
        return true;
    }
    dst == src
        || dst
            .strip_prefix(src)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Generic recursive size: breadth-first traversal built on `list_dir`.
/// Symbolic links are counted as files with their own size and never followed.
pub async fn dir_size_remote<P: StorageProvider + ?Sized>(
    provider: &P,
    root: &str,
) -> Result<DirSize, AppError> {
    let mut total = DirSize::default();
    let mut pending = VecDeque::from([root.to_string()]);
    while let Some(dir) = pending.pop_front() {
        let listing = match provider.list_dir(&dir).await {
            Ok(listing) => listing,
            // The root must be readable; an unreadable subdirectory only makes the total partial.
            Err(_) if dir != root => {
                total.skipped_entries += 1;
                continue;
            }
            Err(e) => return Err(e),
        };
        for item in listing {
            // Remote (POSIX) names may legitimately contain a backslash; only reject what
            // could escape the walked directory.
            if item.name.is_empty()
                || item.name == "."
                || item.name == ".."
                || item.name.contains('/')
            {
                continue;
            }
            if item.is_dir && !item.is_symlink {
                total.dir_count += 1;
                pending.push_back(join_remote(&dir, &item.name));
            } else {
                total.file_count += 1;
                total.total_bytes += item.size;
            }
        }
    }
    Ok(total)
}

/// Recursive size of a local directory. Symbolic links are never followed.
pub fn dir_size_local(root: &Path) -> Result<DirSize, AppError> {
    let mut total = DirSize::default();
    let mut pending = VecDeque::from([root.to_path_buf()]);
    while let Some(dir) = pending.pop_front() {
        let read_dir = match std::fs::read_dir(&dir) {
            Ok(read_dir) => read_dir,
            Err(_) if dir != root => {
                total.skipped_entries += 1;
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        for item in read_dir {
            let Ok(item) = item else {
                total.skipped_entries += 1;
                continue;
            };
            let Ok(file_type) = item.file_type() else {
                total.skipped_entries += 1;
                continue;
            };
            if file_type.is_dir() {
                total.dir_count += 1;
                pending.push_back(item.path());
            } else {
                total.file_count += 1;
                match std::fs::symlink_metadata(item.path()) {
                    Ok(meta) => total.total_bytes += meta.len(),
                    Err(_) => total.skipped_entries += 1,
                }
            }
        }
    }
    Ok(total)
}

/// Walks a local path. Symlinked directories are skipped; symlinked files are included.
pub fn walk_local(root: &Path) -> Result<LocalWalkResult, AppError> {
    let meta = std::fs::metadata(root).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppError::NotFound(
                coded(
                    "fs.not_found",
                    format!("Path not found: {}", root.display()),
                )
                .with("path", root.display()),
            )
        } else {
            AppError::from(e)
        }
    })?;
    if !meta.is_dir() {
        return Ok(LocalWalkResult {
            is_dir: false,
            entries: Vec::new(),
        });
    }

    let mut entries = Vec::new();
    let mut pending = VecDeque::from([String::new()]);

    while let Some(relative_dir) = pending.pop_front() {
        let dir = if relative_dir.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&relative_dir)
        };
        for item in std::fs::read_dir(&dir)? {
            let item = item?;
            let name = item.file_name().to_string_lossy().into_owned();
            let file_type = item.file_type()?;
            let relative_path = join_relative(&relative_dir, &name);

            let is_symlink = file_type.is_symlink();
            let (is_dir, size) = if is_symlink {
                match std::fs::metadata(item.path()) {
                    Ok(target) if target.is_file() => (false, target.len()),
                    // Symlinked directories (possible loops) and special files are skipped.
                    Ok(_) => continue,
                    // Dangling link: there is nothing to transfer.
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    // Any other error (e.g. permission denied on the target) would make the
                    // upload silently incomplete: report it instead.
                    Err(e) => {
                        return Err(AppError::Io(
                            coded(
                                "fs.symlink_unreadable",
                                format!("Unreadable symbolic link '{relative_path}': {e}"),
                            )
                            .with("path", &relative_path)
                            .with("detail", &e),
                        ));
                    }
                }
            } else if file_type.is_dir() {
                (true, 0)
            } else if file_type.is_file() {
                (false, item.metadata()?.len())
            } else {
                // Sockets, FIFOs, devices: not transferable.
                continue;
            };

            if is_dir {
                pending.push_back(relative_path.clone());
            }
            entries.push(WalkEntry {
                relative_path,
                is_dir,
                is_symlink,
                size,
            });
            if entries.len() > MAX_WALK_ENTRIES {
                return Err(too_many_entries());
            }
        }
    }
    Ok(LocalWalkResult {
        is_dir: true,
        entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn scratch_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("orbit-walk-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sorted(mut entries: Vec<WalkEntry>) -> Vec<WalkEntry> {
        entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        entries
    }

    #[test]
    fn walks_nested_directories_with_relative_paths() {
        let root = scratch_dir("nested");
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::create_dir_all(root.join("empty")).unwrap();
        std::fs::write(root.join("top.txt"), b"12345").unwrap();
        std::fs::write(root.join("a/b/deep.txt"), b"xy").unwrap();

        let result = walk_local(&root).unwrap();
        assert!(result.is_dir);
        assert_eq!(
            sorted(result.entries),
            vec![
                WalkEntry {
                    relative_path: "a".into(),
                    is_dir: true,
                    is_symlink: false,
                    size: 0
                },
                WalkEntry {
                    relative_path: "a/b".into(),
                    is_dir: true,
                    is_symlink: false,
                    size: 0
                },
                WalkEntry {
                    relative_path: "a/b/deep.txt".into(),
                    is_dir: false,
                    is_symlink: false,
                    size: 2
                },
                WalkEntry {
                    relative_path: "empty".into(),
                    is_dir: true,
                    is_symlink: false,
                    size: 0
                },
                WalkEntry {
                    relative_path: "top.txt".into(),
                    is_dir: false,
                    is_symlink: false,
                    size: 5
                },
            ]
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn reports_files_as_not_directories() {
        let root = scratch_dir("file");
        let file = root.join("f.txt");
        std::fs::write(&file, b"x").unwrap();
        let result = walk_local(&file).unwrap();
        assert!(!result.is_dir);
        assert!(result.entries.is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_symlinked_directories() {
        let root = scratch_dir("symlink");
        std::fs::create_dir_all(root.join("real")).unwrap();
        std::fs::write(root.join("real/f.txt"), b"x").unwrap();
        // A loop back to the root must not be followed.
        std::os::unix::fs::symlink(&root, root.join("real/loop")).unwrap();

        let result = walk_local(&root).unwrap();
        let paths: Vec<_> = sorted(result.entries)
            .into_iter()
            .map(|e| e.relative_path)
            .collect();
        assert_eq!(paths, vec!["real", "real/f.txt"]);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn skips_dangling_symlinks() {
        let root = scratch_dir("dangling");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("f.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(root.join("missing"), root.join("broken")).unwrap();

        let result = walk_local(&root).unwrap();
        let paths: Vec<_> = result
            .entries
            .into_iter()
            .map(|e| e.relative_path)
            .collect();
        assert_eq!(paths, vec!["f.txt"]);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn reports_symlinks_whose_target_cannot_be_read() {
        use std::os::unix::fs::PermissionsExt;
        let root = scratch_dir("unreadable-link");
        std::fs::create_dir_all(root.join("locked")).unwrap();
        std::fs::write(root.join("locked/secret.txt"), b"x").unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::os::unix::fs::symlink(root.join("locked/secret.txt"), root.join("src/link")).unwrap();
        // Without search permission on `locked`, stat on the link target fails with EACCES.
        std::fs::set_permissions(root.join("locked"), std::fs::Permissions::from_mode(0o000))
            .unwrap();

        let result = walk_local(&root.join("src"));
        std::fs::set_permissions(root.join("locked"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        // Root (effective uid 0) ignores permission bits: the target is then readable and the walk succeeds.
        let is_root = unsafe { libc::geteuid() == 0 };
        if !is_root {
            assert!(result.is_err());
        }
    }

    #[test]
    fn rejects_unsafe_relative_paths() {
        for bad in ["", "..", "a/../b", "./a", "a//b", "a\\b", "a/"] {
            assert!(!is_safe_relative_path(bad), "{bad:?} should be rejected");
        }
        for ok in [
            "a",
            "a/b.txt",
            ".env",
            "dir/.hidden",
            "a b/c (1).txt",
            "logs/12:00.log",
        ] {
            assert!(is_safe_relative_path(ok), "{ok:?} should be accepted");
        }
    }

    #[test]
    fn same_or_inside_detects_nested_targets() {
        assert!(is_same_or_inside("/a/b", "/a/b"));
        assert!(is_same_or_inside("/a/b", "/a/b/c"));
        assert!(is_same_or_inside("/a/b/", "/a/b/c/d"));
        assert!(!is_same_or_inside("/a/b", "/a/bc"));
        assert!(!is_same_or_inside("/a/b", "/a"));
        assert!(is_same_or_inside("/", "/x"));
    }

    #[test]
    fn dir_size_local_sums_nested_files_without_following_symlinks() {
        let root = scratch_dir("dirsize");
        std::fs::create_dir_all(root.join("sub/deeper")).unwrap();
        std::fs::write(root.join("a.txt"), b"12345").unwrap();
        std::fs::write(root.join("sub/b.bin"), vec![0u8; 100]).unwrap();
        std::fs::write(root.join("sub/deeper/c"), b"").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("sub"), root.join("loop")).unwrap();

        let size = dir_size_local(&root).unwrap();
        assert_eq!(size.dir_count, 2);
        assert_eq!(size.skipped_entries, 0);
        // The symlink counts with its own (lstat) size, never with its target's.
        #[cfg(unix)]
        {
            let link_len = std::fs::symlink_metadata(root.join("loop")).unwrap().len();
            assert_eq!(size.file_count, 4);
            assert_eq!(size.total_bytes, 105 + link_len);
        }
        #[cfg(not(unix))]
        assert_eq!(size.total_bytes, 105);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn join_remote_handles_root_and_trailing_slash() {
        assert_eq!(join_remote("/", "a"), "/a");
        assert_eq!(join_remote("/srv", "a/b"), "/srv/a/b");
        assert_eq!(join_remote("/srv", ""), "/srv");
    }

    fn entry(path: &str, is_dir: bool, is_symlink: bool) -> WalkEntry {
        WalkEntry {
            relative_path: path.to_string(),
            is_dir,
            is_symlink,
            size: 0,
        }
    }

    #[test]
    fn recursive_attribute_targets_skip_symlinks_and_unsafe_paths() {
        let entries = vec![
            entry("a", true, false),
            entry("a/file.txt", false, false),
            entry("etc-link", true, true),
            entry("a/shadow-link", false, true),
            entry("../escape", false, false),
            entry("/abs", false, false),
            entry("a\\b", false, false),
        ];
        let targets = recursive_attribute_targets("/srv/www", &entries);
        assert_eq!(targets, vec!["/srv/www/a/file.txt", "/srv/www/a"]);
    }

    /// Minimal remote tree: `root/` holds `dir/` and `link` (a symlink reported as a directory,
    /// as a server resolving links would do); listing `root/link` would expose `/etc`.
    struct LinkTree;

    fn file_entry(name: &str, is_dir: bool, is_symlink: bool) -> crate::models::FileEntry {
        crate::models::FileEntry {
            name: name.into(),
            path: name.into(),
            is_dir,
            is_symlink,
            size: 1,
            modified_at: String::new(),
            permissions: None,
            owner: None,
            group: None,
            etag: None,
        }
    }

    #[async_trait::async_trait]
    impl StorageProvider for LinkTree {
        async fn list_dir(&self, path: &str) -> Result<Vec<crate::models::FileEntry>, AppError> {
            Ok(match path {
                "/root" => vec![
                    file_entry("dir", true, false),
                    file_entry("link", true, true),
                ],
                "/root/dir" => vec![file_entry("f.txt", false, false)],
                "/root/link" => vec![file_entry("shadow", false, false)],
                other => panic!("unexpected listing of {other}"),
            })
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn delete(&self, _: &str, _: bool) -> Result<(), AppError> {
            unreachable!()
        }
        async fn rename(&self, _: &str, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn create_file(&self, _: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn copy(&self, _: &str, _: &str, _: bool) -> Result<(), AppError> {
            unreachable!()
        }
        async fn read_preview(&self, _: &str, _: usize) -> Result<Vec<u8>, AppError> {
            unreachable!()
        }
        async fn upload_file(
            &self,
            _: PathBuf,
            _: String,
            _: &mut crate::transfer::TransferHandle,
        ) -> Result<(), AppError> {
            unreachable!()
        }
        async fn download_file(
            &self,
            _: String,
            _: PathBuf,
            _: &mut crate::transfer::TransferHandle,
        ) -> Result<(), AppError> {
            unreachable!()
        }
        async fn set_permissions(
            &self,
            _: &str,
            _: Option<u32>,
            _: Option<&str>,
            _: Option<&str>,
            _: bool,
        ) -> Result<(), AppError> {
            unreachable!()
        }
    }

    #[tokio::test]
    async fn walk_remote_never_descends_through_symlinks() {
        let entries = walk_remote(&LinkTree, "/root").await.unwrap();
        let paths: Vec<&str> = entries.iter().map(|e| e.relative_path.as_str()).collect();
        assert_eq!(paths, vec!["dir", "link", "dir/f.txt"]);
        // The link itself is reported but excluded from a recursive chmod/chown.
        let targets = recursive_attribute_targets("/root", &entries);
        assert_eq!(targets, vec!["/root/dir/f.txt", "/root/dir"]);
    }
}
