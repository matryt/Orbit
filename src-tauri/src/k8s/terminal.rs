//! `kubectl` commands opened in an external terminal: shell, logs and port forwarding.

use serde::Deserialize;

use crate::error::{AppError, coded};
use crate::k8s::path::Location;

/// Starts a shell in `$1` (when it exists), preferring bash.
///
/// The script holds no double quotes: on Windows it goes through PowerShell, whose older
/// versions drop the double quotes of the arguments given to native programs. Field
/// splitting (`IFS=`) and globbing (`set -f`) are disabled instead, so `$1` is used as is.
const SHELL_SCRIPT: &str = "set -f; IFS=; cd -- $1 2>/dev/null; unset IFS; set +f; \
     if command -v bash >/dev/null 2>&1; then exec bash; fi; exec sh";

/// What to run in the terminal.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TerminalAction {
    /// Interactive shell in the container (in the current folder when inside one).
    Shell,
    /// Follow the logs of a container, or of every container of a pod.
    Logs,
    /// Forward `local_port` on 127.0.0.1 to `remote_port` of the pod.
    #[serde(rename_all = "camelCase")]
    PortForward { local_port: u16, remote_port: u16 },
}

fn invalid_port() -> AppError {
    AppError::InvalidPath(coded(
        "k8s.invalid_port",
        "Ports must be between 1 and 65535.",
    ))
}

/// Builds the `kubectl` arguments (after the global flags) for `action` at `location`.
/// Every action needs a pod: the cluster and namespace levels are refused.
pub fn action_args(
    location: &Location,
    virtual_path: &str,
    action: &TerminalAction,
) -> Result<Vec<String>, AppError> {
    let (namespace, pod, container, fs_path) = match location {
        Location::Pod { namespace, pod } => (namespace, pod, None, None),
        Location::File { target, path } => (
            &target.namespace,
            &target.pod,
            Some(&target.container),
            Some(path),
        ),
        _ => {
            return Err(AppError::InvalidPath(
                coded(
                    "k8s.pod_required",
                    format!("{virtual_path}: open a pod or a container first"),
                )
                .with("path", virtual_path),
            ));
        }
    };
    let s = |v: &str| v.to_string();
    let mut args = Vec::new();
    match action {
        TerminalAction::Shell => {
            args.extend([s("exec"), s("-it"), s("-n"), s(namespace), s(pod)]);
            if let Some(c) = container {
                args.extend([s("-c"), s(c)]);
            }
            args.extend([s("--"), s("sh"), s("-c"), s(SHELL_SCRIPT), s("sh")]);
            args.push(fs_path.cloned().unwrap_or_else(|| "/".to_string()));
        }
        TerminalAction::Logs => {
            args.extend([
                s("logs"),
                s("-f"),
                s("--tail=200"),
                s("-n"),
                s(namespace),
                s(pod),
            ]);
            match container {
                Some(c) => args.extend([s("-c"), s(c)]),
                None => args.extend([s("--all-containers=true"), s("--prefix=true")]),
            }
        }
        TerminalAction::PortForward {
            local_port,
            remote_port,
        } => {
            if *local_port == 0 || *remote_port == 0 {
                return Err(invalid_port());
            }
            args.extend([
                s("port-forward"),
                s("--address=127.0.0.1"),
                s("-n"),
                s(namespace),
                format!("pod/{pod}"),
                format!("{local_port}:{remote_port}"),
            ]);
        }
    }
    Ok(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::k8s::path::parse;

    #[test]
    fn shell_in_container_folder() {
        let loc = parse("/prod/api/app/var/www", None).unwrap();
        let args = action_args(&loc, "/prod/api/app/var/www", &TerminalAction::Shell).unwrap();
        assert_eq!(
            args,
            vec![
                "exec",
                "-it",
                "-n",
                "prod",
                "api",
                "-c",
                "app",
                "--",
                "sh",
                "-c",
                SHELL_SCRIPT,
                "sh",
                "/var/www"
            ]
        );
        assert!(!SHELL_SCRIPT.contains('"'));
    }

    #[test]
    fn shell_at_pod_level_uses_default_container() {
        let loc = parse("/api", Some("prod")).unwrap();
        let args = action_args(&loc, "/api", &TerminalAction::Shell).unwrap();
        assert_eq!(&args[..5], &["exec", "-it", "-n", "prod", "api"]);
        assert_eq!(args[5], "--");
        assert_eq!(args.last().unwrap(), "/");
    }

    #[test]
    fn logs_of_container_or_whole_pod() {
        let loc = parse("/prod/api/app", None).unwrap();
        let args = action_args(&loc, "/prod/api/app", &TerminalAction::Logs).unwrap();
        assert_eq!(
            args,
            vec!["logs", "-f", "--tail=200", "-n", "prod", "api", "-c", "app"]
        );
        let loc = parse("/prod/api", None).unwrap();
        let args = action_args(&loc, "/prod/api", &TerminalAction::Logs).unwrap();
        assert!(args.contains(&"--all-containers=true".to_string()));
    }

    #[test]
    fn port_forward_binds_localhost() {
        let loc = parse("/prod/api", None).unwrap();
        let action = TerminalAction::PortForward {
            local_port: 8080,
            remote_port: 80,
        };
        let args = action_args(&loc, "/prod/api", &action).unwrap();
        assert_eq!(
            args,
            vec![
                "port-forward",
                "--address=127.0.0.1",
                "-n",
                "prod",
                "pod/api",
                "8080:80"
            ]
        );
        let bad = TerminalAction::PortForward {
            local_port: 0,
            remote_port: 80,
        };
        assert!(action_args(&loc, "/prod/api", &bad).is_err());
    }

    #[test]
    fn actions_need_a_pod() {
        let loc = parse("/prod", None).unwrap();
        let err = action_args(&loc, "/prod", &TerminalAction::Logs).unwrap_err();
        assert_eq!(err.code(), Some("k8s.pod_required"));
    }

    #[test]
    fn action_deserializes_from_frontend_json() {
        let a: TerminalAction =
            serde_json::from_str(r#"{"kind":"portForward","localPort":5432,"remotePort":5432}"#)
                .unwrap();
        assert_eq!(
            a,
            TerminalAction::PortForward {
                local_port: 5432,
                remote_port: 5432
            }
        );
        let s: TerminalAction = serde_json::from_str(r#"{"kind":"shell"}"#).unwrap();
        assert_eq!(s, TerminalAction::Shell);
    }
}
