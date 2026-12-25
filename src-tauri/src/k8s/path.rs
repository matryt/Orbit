//! Virtual paths of a Kubernetes connection.
//!
//! Without a namespace in the profile: `/` lists the namespaces, `/<ns>` its pods,
//! `/<ns>/<pod>` its containers and `/<ns>/<pod>/<container>/<path>` is `<path>` in that
//! container. With a namespace in the profile, the namespace level is left out:
//! `/` lists its pods and `/<pod>/<container>/<path>` is a file.

use crate::error::{AppError, coded};

/// A container of a pod, the target of `kubectl exec`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecTarget {
    pub namespace: String,
    pub pod: String,
    pub container: String,
}

/// What a virtual path designates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Location {
    /// The cluster: lists its namespaces.
    Cluster,
    /// A namespace: lists its pods.
    Namespace { namespace: String },
    /// A pod: lists its containers.
    Pod { namespace: String, pod: String },
    /// A path in a container's file system; `path` is absolute (`/` for its root).
    File { target: ExecTarget, path: String },
}

impl Location {
    /// True for the levels Orbit generates (cluster, namespace, pod): they can be listed but
    /// not created, renamed or deleted.
    pub fn is_virtual(&self) -> bool {
        !matches!(self, Location::File { .. })
    }
}

/// Longest name Kubernetes accepts for a namespace, a pod or a container.
const MAX_NAME_LEN: usize = 253;

/// Checks that `name` is a valid Kubernetes object name (DNS-1123 subdomain: lowercase
/// letters, digits, `-` and `.`, starting and ending with a letter or digit). Names reach
/// `kubectl` as arguments: this also keeps them from being read as options.
pub fn is_valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_NAME_LEN
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'.')
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
}

fn invalid_path(path: &str) -> AppError {
    AppError::InvalidPath(
        coded(
            "k8s.invalid_path",
            format!("Invalid Kubernetes path: {path}"),
        )
        .with("path", path),
    )
}

/// Parses a virtual path. `fixed_namespace` is the namespace set in the profile, if any.
pub fn parse(path: &str, fixed_namespace: Option<&str>) -> Result<Location, AppError> {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.iter().any(|s| *s == "." || *s == "..") {
        return Err(invalid_path(path));
    }

    let (namespace, rest): (String, &[&str]) = match fixed_namespace {
        Some(ns) => (ns.to_string(), &segments[..]),
        None => match segments.split_first() {
            None => return Ok(Location::Cluster),
            Some((ns, rest)) => (ns.to_string(), rest),
        },
    };
    if !is_valid_name(&namespace) {
        return Err(invalid_path(path));
    }

    let Some((pod, rest)) = rest.split_first() else {
        return Ok(Location::Namespace { namespace });
    };
    if !is_valid_name(pod) {
        return Err(invalid_path(path));
    }

    let Some((container, rest)) = rest.split_first() else {
        return Ok(Location::Pod {
            namespace,
            pod: pod.to_string(),
        });
    };
    if !is_valid_name(container) {
        return Err(invalid_path(path));
    }

    Ok(Location::File {
        target: ExecTarget {
            namespace,
            pod: pod.to_string(),
            container: container.to_string(),
        },
        path: format!("/{}", rest.join("/")),
    })
}

/// Joins a directory path and an entry name with a single `/`.
pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// Error for an operation that only works on files, attempted on a virtual level.
pub fn virtual_level_error(path: &str) -> AppError {
    AppError::InvalidPath(
        coded(
            "k8s.virtual_level",
            format!(
                "{path} is a namespace, pod or container: Orbit cannot create, rename or delete it"
            ),
        )
        .with("path", path),
    )
}

/// Error for an operation spanning two containers (rename, copy).
pub fn cross_container_error() -> AppError {
    AppError::InvalidPath(coded(
        "k8s.cross_container",
        "Both paths must be in the same container.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(ns: &str, pod: &str, ctr: &str, path: &str) -> Location {
        Location::File {
            target: ExecTarget {
                namespace: ns.into(),
                pod: pod.into(),
                container: ctr.into(),
            },
            path: path.into(),
        }
    }

    #[test]
    fn parse_levels_without_fixed_namespace() {
        assert_eq!(parse("/", None).unwrap(), Location::Cluster);
        assert_eq!(parse("", None).unwrap(), Location::Cluster);
        assert_eq!(
            parse("/prod", None).unwrap(),
            Location::Namespace {
                namespace: "prod".into()
            }
        );
        assert_eq!(
            parse("/prod/api-7f9c", None).unwrap(),
            Location::Pod {
                namespace: "prod".into(),
                pod: "api-7f9c".into()
            }
        );
        assert_eq!(
            parse("/prod/api-7f9c/app", None).unwrap(),
            file("prod", "api-7f9c", "app", "/")
        );
        assert_eq!(
            parse("/prod/api-7f9c/app/etc/my file.conf", None).unwrap(),
            file("prod", "api-7f9c", "app", "/etc/my file.conf")
        );
    }

    #[test]
    fn parse_levels_with_fixed_namespace() {
        assert_eq!(
            parse("/", Some("prod")).unwrap(),
            Location::Namespace {
                namespace: "prod".into()
            }
        );
        assert_eq!(
            parse("/api/app/var//log/", Some("prod")).unwrap(),
            file("prod", "api", "app", "/var/log")
        );
    }

    #[test]
    fn parse_rejects_dot_segments_and_bad_names() {
        assert!(parse("/prod/api/app/../../etc", None).is_err());
        assert!(parse("/prod/./api", None).is_err());
        assert!(parse("/Prod", None).is_err());
        assert!(parse("/prod/-rf", None).is_err());
        assert!(parse("/prod/api/--privileged", None).is_err());
        assert!(parse("/", Some("bad ns")).is_err());
    }

    #[test]
    fn valid_names() {
        assert!(is_valid_name("kube-system"));
        assert!(is_valid_name("web-0"));
        assert!(is_valid_name("a.b.c"));
        assert!(!is_valid_name(""));
        assert!(!is_valid_name("-a"));
        assert!(!is_valid_name("a-"));
        assert!(!is_valid_name("A"));
        assert!(!is_valid_name("a_b"));
        assert!(!is_valid_name(&"a".repeat(254)));
    }

    #[test]
    fn virtual_levels() {
        assert!(Location::Cluster.is_virtual());
        assert!(!file("a", "b", "c", "/").is_virtual());
    }

    #[test]
    fn join_paths() {
        assert_eq!(join("/", "prod"), "/prod");
        assert_eq!(join("/prod", "api"), "/prod/api");
        assert_eq!(join("/prod/", "api"), "/prod/api");
    }
}
