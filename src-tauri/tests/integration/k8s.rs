//! Kubernetes containers, reached with the machine's `kubectl` and the test cluster's own
//! kubeconfig.

use std::process::Command;

use orbit_lib::error::AppError;
use orbit_lib::k8s::client::K8sProvider;
use orbit_lib::models::K8sConnectConfig;
use orbit_lib::provider::StorageProvider;
use orbit_lib::transfer::ResumePoint;

use crate::common::proxy::{Fault, FaultProxy};
use crate::common::*;

pub const K8S_PORT: u16 = 22864;
const NAMESPACE: &str = "orbit-tests";
/// Containers with a shell: GNU coreutils, then BusyBox.
const CONTAINERS: [&str; 2] = ["debian", "alpine"];

pub struct Cluster {
    pub provider: K8sProvider,
    /// Holds the kubeconfig the provider reads at each command.
    pub local: LocalDir,
}

impl Cluster {
    pub async fn connect() -> Self {
        Self::with_kubeconfig(Some(NAMESPACE), |config| config).await
    }

    pub async fn through(proxy: &FaultProxy) -> Self {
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

/// Files of `/sys` announce 4096 bytes and hold a few: they end where they end.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn file_shorter_than_its_size_is_downloaded() {
    let cluster = Cluster::connect().await;
    for container in CONTAINERS {
        let inside = "/sys/kernel/mm/transparent_hugepage/enabled";
        let expected = cluster.sh(container, &format!("cat {inside}")).await;
        let remote = format!("/files/{container}{inside}");
        let received = get(&cluster.provider, &cluster.local, &remote).await;
        assert_eq!(String::from_utf8(received).unwrap(), expected);
    }
}

/// Uploads `big.bin` to `remote` until the connection is lost. Returns where to resume and the
/// name of the staging file.
async fn lose_upload(cluster: &Cluster, proxy: &FaultProxy, remote: &str) -> (ResumePoint, String) {
    let local = cluster.local.join("big.bin");
    std::fs::write(&local, random_content(SIZE, 1)).unwrap();
    proxy.break_after(BREAK_AT, Fault::Cut);
    let mut attempt = Attempt::new(None).await;
    attempt
        .upload(&cluster.provider, &local, remote)
        .await
        .unwrap_err();
    proxy.restore();
    let point = attempt.resume_point().unwrap();
    let ResumePoint::K8sUpload { staging, .. } = &point else {
        panic!("{point:?}");
    };
    let staging = staging.clone();
    (point, staging)
}

/// Someone else with access to the folder puts another file in place of the staging file.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn resumed_upload_never_writes_to_another_file() {
    let direct = Cluster::connect().await;
    for container in CONTAINERS {
        for link in ["ln -s", "ln"] {
            let proxy = FaultProxy::start(K8S_PORT).await;
            let proxied = Cluster::through(&proxy).await;
            let (path, inside) = direct.folder(container).await;
            let remote = format!("{path}/big.bin");
            let (point, staging) = lose_upload(&proxied, &proxy, &remote).await;
            let sum = format!("cd {inside} && md5sum victim");
            let setup = format!(
                "cd {inside} && head -c 1000000 /dev/zero > victim && {link} -f victim {staging}"
            );
            direct.sh(container, &setup).await;
            let before = direct.sh(container, &sum).await;

            let local = proxied.local.join("big.bin");
            let result = Attempt::new(Some(point))
                .await
                .upload(&proxied.provider, &local, &remote)
                .await;
            // A symbolic link is seen at once: the upload starts over in a new file.
            assert_eq!(result.is_ok(), link == "ln -s", "{result:?}");
            assert_eq!(direct.sh(container, &sum).await, before, "{link}");
            direct.provider.delete(&path, true).await.unwrap();
        }
    }
}

/// Cancelling while the cluster is out of reach: the staging file is removed later.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn staging_file_that_cannot_be_removed_is_remembered() {
    let direct = Cluster::connect().await;
    let proxy = FaultProxy::start(K8S_PORT).await;
    let proxied = Cluster::through(&proxy).await;
    let (path, _) = direct.folder("debian").await;
    let remote = format!("{path}/big.bin");
    let local = proxied.local.join("big.bin");
    std::fs::write(&local, random_content(SIZE, 1)).unwrap();

    proxy.break_after(BREAK_AT, Fault::Stall);
    let mut attempt = Attempt::new(None).await;
    let cancel = attempt.cancel_once_stalled(&proxy);
    let (result, ()) = tokio::join!(attempt.upload(&proxied.provider, &local, &remote), cancel);
    assert!(matches!(result, Err(AppError::Cancelled(_))), "{result:?}");
    let point = attempt.resume_point().expect("the cleanup must be kept");
    assert_eq!(names(&direct.provider, &path).await.len(), 1);
    assert!(!proxied.provider.discard_resume_point(point.clone()).await);
    assert!(direct.provider.discard_resume_point(point).await);
    assert!(names(&direct.provider, &path).await.is_empty());
    direct.provider.delete(&path, true).await.unwrap();
}

/// Same size, same modification time: only the identity of the file tells.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn download_restarts_when_only_the_revision_differs() {
    let direct = Cluster::connect().await;
    for container in CONTAINERS {
        let proxy = FaultProxy::start(K8S_PORT).await;
        let proxied = Cluster::through(&proxy).await;
        let (path, inside) = direct.folder(container).await;
        let remote = format!("{path}/big.bin");
        let same_time = format!("touch -d @1700000000 {inside}/big.bin");
        put(
            &direct.provider,
            &direct.local,
            &remote,
            &random_content(SIZE, 1),
        )
        .await;
        direct.sh(container, &same_time).await;

        let local = proxied.local.join("down.bin");
        proxy.break_after(BREAK_AT, Fault::Cut);
        let mut attempt = Attempt::new(None).await;
        let result = attempt.download(&proxied.provider, &remote, &local).await;
        assert!(result.is_err());
        proxy.restore();
        let point = attempt.resume_point().unwrap();

        let changed = random_content(SIZE, 2);
        put(&direct.provider, &direct.local, &remote, &changed).await;
        direct.sh(container, &same_time).await;
        Attempt::new(Some(point))
            .await
            .download(&proxied.provider, &remote, &local)
            .await
            .unwrap();
        assert_same_content(&std::fs::read(&local).unwrap(), &changed, container);
        direct.provider.delete(&path, true).await.unwrap();
    }
}

/// The error of the container is reported at once, not as a lost connection to retry.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn full_disk_is_reported_and_leaves_nothing() {
    let cluster = Cluster::connect().await;
    let local = cluster.local.join("big.bin");
    // `/dev/shm` holds 64 MiB.
    std::fs::write(&local, random_content(100 * 1024 * 1024, 1)).unwrap();
    for container in CONTAINERS {
        let folder = format!("/files/{container}/dev/shm/{}", unique_name("full"));
        cluster.provider.create_dir(&folder).await.unwrap();
        let mut attempt = Attempt::new(None).await;
        let started = std::time::Instant::now();
        let err = attempt
            .upload(&cluster.provider, &local, &format!("{folder}/big.bin"))
            .await
            .unwrap_err();
        assert!(started.elapsed().as_secs() < 20, "{:?}", started.elapsed());
        assert_eq!(err.code(), "k8s.command_failed", "{err:?}");
        assert!(err.message().contains("No space left"), "{err:?}");
        assert_eq!(attempt.resume_point(), None);
        assert!(names(&cluster.provider, &folder).await.is_empty());
        cluster.provider.delete(&folder, true).await.unwrap();
    }
}
