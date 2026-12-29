//! Kubernetes containers, reached with the machine's `kubectl` and the test cluster's own
//! kubeconfig.

use std::process::Command;

use orbit_lib::error::AppError;
use orbit_lib::k8s::client::K8sProvider;
use orbit_lib::models::K8sConnectConfig;
use orbit_lib::provider::StorageProvider;

use crate::common::proxy::{Fault, FaultProxy};
use crate::common::*;

const K8S_PORT: u16 = 22864;
const NAMESPACE: &str = "orbit-tests";
/// Containers with a shell: GNU coreutils, then BusyBox.
const CONTAINERS: [&str; 2] = ["debian", "alpine"];

struct Cluster {
    provider: K8sProvider,
    local: LocalDir,
}

impl Cluster {
    async fn connect() -> Self {
        Self::with_kubeconfig(Some(NAMESPACE), |config| config).await
    }

    async fn through(proxy: &FaultProxy) -> Self {
        Self::with_kubeconfig(Some(NAMESPACE), |config| {
            config.replace(&format!(":{K8S_PORT}"), &format!(":{}", proxy.port))
        })
        .await
    }

    async fn as_limited_user(namespace: Option<&str>) -> Self {
        Self::with_kubeconfig(namespace, |config| {
            config.replace(
                "    client-certificate-data:",
                "    as: limited\n    client-certificate-data:",
            )
        })
        .await
    }

    async fn with_kubeconfig(
        namespace: Option<&str>,
        change: impl FnOnce(String) -> String,
    ) -> Self {
        let compose_file = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/docker-compose.yml");
        let output = Command::new("docker")
            .args(["compose", "-f", compose_file, "exec", "-T", "k3s"])
            .args(["cat", "/etc/rancher/k3s/k3s.yaml"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "cannot read the test kubeconfig (is docker compose up?): {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let original = String::from_utf8(output.stdout).unwrap();
        assert!(original.contains(&format!("https://127.0.0.1:{K8S_PORT}")));

        let local = LocalDir::new();
        let kubeconfig = local.join("kubeconfig");
        std::fs::write(&kubeconfig, change(original)).unwrap();
        // Explicit file and context: never the cluster the developer is working on.
        let provider = K8sProvider::new(&K8sConnectConfig {
            profile_id: "integration-k8s".into(),
            context: Some("default".into()),
            namespace: namespace.map(Into::into),
            kubeconfig_path: Some(kubeconfig.to_str().unwrap().into()),
            kubectl_path: None,
        })
        .unwrap();
        Self { provider, local }
    }

    /// Creates a folder in `container`: returns its path for Orbit and in the container.
    async fn folder(&self, container: &str) -> (String, String) {
        let inside = format!("/tmp/{}", unique_name("k8s"));
        let path = format!("/files/{container}{inside}");
        self.provider.create_dir(&path).await.unwrap();
        (path, inside)
    }

    /// Runs `script` in `container`, without going through the provider's own scripts.
    async fn sh(&self, container: &str, script: &str) -> String {
        let out = self
            .provider
            .kubectl()
            .run(&[
                "exec", "-n", NAMESPACE, "files", "-c", container, "--", "sh", "-c", script,
            ])
            .await
            .unwrap();
        assert!(out.success(), "{script}: {}", out.stderr);
        String::from_utf8(out.stdout).unwrap()
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn storage_contract_with_gnu_tools() {
    storage_contract(&Cluster::connect().await.provider, "/files/debian/tmp").await;
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn storage_contract_with_busybox() {
    storage_contract(&Cluster::connect().await.provider, "/files/alpine/tmp").await;
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn cluster_is_browsed_as_folders() {
    let whole = Cluster::with_kubeconfig(None, |config| config).await;
    let namespaces = names(&whole.provider, "/").await;
    assert!(
        namespaces.contains(&format!("{NAMESPACE}/")),
        "{namespaces:?}"
    );
    let pod = format!("/{NAMESPACE}/files");
    assert_eq!(
        names(&whole.provider, &pod).await,
        ["alpine/", "debian/", "no-shell/"]
    );
    assert!(
        names(&whole.provider, &format!("{pod}/debian"))
            .await
            .contains(&"etc/".into())
    );

    let pinned = Cluster::connect().await;
    assert_eq!(names(&pinned.provider, "/").await, ["files/"]);
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn limited_account_needs_a_namespace() {
    let err = Cluster::as_limited_user(None)
        .await
        .provider
        .validate_access()
        .await
        .unwrap_err();
    assert_eq!(err.code(), "k8s.namespaces_forbidden", "{err:?}");

    let pinned = Cluster::as_limited_user(Some(NAMESPACE)).await;
    assert_eq!(pinned.provider.validate_access().await.unwrap(), 1);
    pinned.provider.list_dir("/files/debian/").await.unwrap();
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn failures_are_told_apart() {
    let cluster = Cluster::connect().await;
    for (path, code) in [
        ("/files/no-shell/", "k8s.no_shell"),
        ("/files/missing/", "k8s.container_not_found"),
        ("/missing/debian/", "k8s.not_found"),
        ("/files/debian/missing", "k8s.path_not_found"),
        ("/files/alpine/missing", "k8s.path_not_found"),
    ] {
        let err = cluster.provider.list_dir(path).await.unwrap_err();
        assert_eq!(err.code(), code, "{path}: {err:?}");
    }

    let proxy = FaultProxy::start(K8S_PORT).await;
    let cut_off = Cluster::through(&proxy).await;
    drop(proxy); // closes the port
    let err = cut_off.provider.list_dir("/").await.unwrap_err();
    assert_eq!(err.code(), "k8s.unreachable", "{err:?}");
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn links_and_unusual_folders_are_listed() {
    let cluster = Cluster::connect().await;
    for container in CONTAINERS {
        let (path, inside) = cluster.folder(container).await;
        cluster
            .sh(
                container,
                &format!(
                    "cd {inside} && mkdir dir many && echo data > file && touch .hidden -- -rf \
                     && ln -s dir to-dir && ln -s file to-file && ln -s nowhere broken \
                     && cd many && seq 1 3000 | sed 's/^/a-rather-long-file-name-to-fill-the-arguments-/' | xargs touch"
                ),
            )
            .await;

        let mut entries: Vec<_> = cluster
            .provider
            .list_dir(&path)
            .await
            .unwrap()
            .into_iter()
            .map(|e| (e.name, e.is_dir, e.is_symlink))
            .collect();
        entries.sort();
        let expected = [
            ("-rf", false, false),
            (".hidden", false, false),
            ("broken", false, true),
            ("dir", true, false),
            ("file", false, false),
            ("many", true, false),
            ("to-dir", true, true),
            ("to-file", false, true),
        ]
        .map(|(name, is_dir, is_link)| (name.to_string(), is_dir, is_link));
        assert_eq!(entries, expected, "{container}");

        let many = names(&cluster.provider, &format!("{path}/many")).await;
        assert_eq!(many.len(), 3000, "{container}");

        // Listing it without the odd entry would make a recursive download incomplete.
        cluster
            .sh(container, &format!("touch \"{inside}/dir/a\nb\""))
            .await;
        let err = cluster
            .provider
            .list_dir(&format!("{path}/dir"))
            .await
            .unwrap_err();
        assert_eq!(err.code(), "k8s.newline_name", "{container}: {err:?}");
        cluster.provider.delete(&path, true).await.unwrap();
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn upload_keeps_links_and_modes() {
    let cluster = Cluster::connect().await;
    for container in CONTAINERS {
        let (path, inside) = cluster.folder(container).await;
        cluster
            .sh(
                container,
                &format!(
                    "cd {inside} && mkdir dir && echo old > dir/target && chmod 640 dir/target \
                     && ln -s dir/target link"
                ),
            )
            .await;

        put(
            &cluster.provider,
            &cluster.local,
            &format!("{path}/link"),
            b"new",
        )
        .await;
        put(
            &cluster.provider,
            &cluster.local,
            &format!("{path}/fresh"),
            b"x",
        )
        .await;
        let state = cluster
            .sh(
                container,
                &format!(
                    "cd {inside} && readlink link && cat dir/target && echo \
                     && stat -c %a dir/target fresh && ls -A dir"
                ),
            )
            .await;
        assert_eq!(state, "dir/target\nnew\n640\n644\ntarget\n", "{container}");

        let local = cluster.local.join("file");
        std::fs::write(&local, b"x").unwrap();
        assert!(
            upload(&cluster.provider, &local, &format!("{path}/dir"))
                .await
                .is_err(),
            "{container}: a folder must not be replaced"
        );
        assert_eq!(
            names(&cluster.provider, &format!("{path}/dir")).await,
            ["target"]
        );
        cluster.provider.delete(&path, true).await.unwrap();
    }
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn permissions_change_recursively() {
    let cluster = Cluster::connect().await;
    for container in CONTAINERS {
        let (path, inside) = cluster.folder(container).await;
        cluster
            .sh(
                container,
                &format!("mkdir {inside}/sub && touch {inside}/sub/file"),
            )
            .await;
        cluster
            .provider
            .set_permissions(&path, Some(0o750), Some("nobody"), Some("daemon"), true)
            .await
            .unwrap();
        let modes = cluster
            .sh(
                container,
                &format!("cd {inside} && stat -c '%a %U %G' . sub sub/file"),
            )
            .await;
        assert_eq!(modes, "750 nobody daemon\n".repeat(3), "{container}");
        cluster.provider.delete(&path, true).await.unwrap();
    }
}

const SIZE: usize = 20 * 1024 * 1024;
const BREAK_AT: u64 = 5 * 1024 * 1024;

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn interrupted_upload_keeps_the_previous_file() {
    let direct = Cluster::connect().await;
    let proxy = FaultProxy::start(K8S_PORT).await;
    let proxied = Cluster::through(&proxy).await;
    let (path, _) = direct.folder("debian").await;
    let remote = format!("{path}/big.bin");
    put(&direct.provider, &direct.local, &remote, b"previous").await;
    let local = proxied.local.join("big.bin");
    std::fs::write(&local, random_content(SIZE, 1)).unwrap();

    // Lost connection. The staging file may stay: nothing can reach the server to remove it.
    proxy.break_after(BREAK_AT, Fault::Cut);
    let result = upload(&proxied.provider, &local, &remote).await;
    assert!(result.is_err());
    proxy.restore();
    assert_eq!(
        get(&direct.provider, &direct.local, &remote).await,
        b"previous"
    );
    direct.provider.delete(&path, true).await.unwrap();

    // Cancellation
    let (path, _) = direct.folder("debian").await;
    let remote = format!("{path}/big.bin");
    put(&direct.provider, &direct.local, &remote, b"previous").await;
    proxy.break_after(BREAK_AT, Fault::Stall);
    let mut attempt = Attempt::new(None).await;
    let cancel = attempt.cancel_when_stalled(&proxy);
    let (result, ()) = tokio::join!(attempt.upload(&proxied.provider, &local, &remote), cancel);
    assert!(matches!(result, Err(AppError::Cancelled(_))), "{result:?}");
    assert_eq!(names(&direct.provider, &path).await, ["big.bin"]);
    assert_eq!(
        get(&direct.provider, &direct.local, &remote).await,
        b"previous"
    );
    direct.provider.delete(&path, true).await.unwrap();
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn interrupted_download_leaves_nothing() {
    let direct = Cluster::connect().await;
    let proxy = FaultProxy::start(K8S_PORT).await;
    let proxied = Cluster::through(&proxy).await;
    let (path, _) = direct.folder("debian").await;
    let remote = format!("{path}/big.bin");
    put(
        &direct.provider,
        &direct.local,
        &remote,
        &random_content(SIZE, 1),
    )
    .await;
    let target = LocalDir::new();
    let local = target.join("down.bin");

    // A truncated file must never look like a finished download.
    proxy.break_after(BREAK_AT, Fault::Cut);
    let result = download(&proxied.provider, &remote, &local).await;
    assert!(result.is_err(), "a cut download must fail");
    assert_eq!(target.names(), Vec::<String>::new());
    proxy.restore();

    proxy.break_after(BREAK_AT, Fault::Stall);
    let mut attempt = Attempt::new(None).await;
    let cancel = attempt.cancel_when_stalled(&proxy);
    let (result, ()) = tokio::join!(attempt.download(&proxied.provider, &remote, &local), cancel);
    assert!(matches!(result, Err(AppError::Cancelled(_))), "{result:?}");
    assert_eq!(target.names(), Vec::<String>::new());
    direct.provider.delete(&path, true).await.unwrap();
}
