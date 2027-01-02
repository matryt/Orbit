//! Shared connection profiles (e.g. a file versioned in a git repository cloned by the user)
//! merged with per-user local overrides.
//!
//! - `shared_sources.json` (app config dir): list of shared files to read.
//! - shared file: `{ "version": 1, "profiles": [ ... ] }` (or a bare array), same format as
//!   `connections.json`, without any secret. Values may use `${USER}` / `${env:NAME}`.
//! - `overrides.json` (app config dir): `{ "<profile id>": { "keyPath": "...", ... } }`, only the
//!   fields customised by the user. An override whose shared profile no longer exists is surfaced
//!   as an *orphan* entry, which cannot be connected to until it is deleted.
//!
//! This module is pure (no I/O besides what callers pass in) so the merge rules are unit-tested.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::error::{ErrorDetail, coded};
use crate::models::{ConnectionProfile, normalize_folder_name};

/// Fields of a shared profile a user may customise locally.
pub const OVERRIDABLE_FIELDS: &[&str] = &[
    "name",
    "username",
    "authType",
    "keyPath",
    "agentSocket",
    "useSudo",
    "isFavorite",
    "accessKey",
    "folder",
    "label",
    "labelColor",
    "confirmChanges",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SharedSourcesConfig {
    #[serde(default)]
    pub sources: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum SharedProfilesFile {
    Wrapped {
        #[serde(default)]
        #[allow(dead_code)]
        version: Option<u32>,
        profiles: Vec<ConnectionProfile>,
    },
    Bare(Vec<ConnectionProfile>),
}

/// Parses the content of a shared profiles file.
pub fn parse_shared_file(content: &str) -> Result<Vec<ConnectionProfile>, ErrorDetail> {
    if content.trim().is_empty() {
        return Ok(Vec::new());
    }
    let parsed: SharedProfilesFile = serde_json::from_str(content).map_err(|e| {
        coded("shared.invalid_json", format!("Invalid JSON: {e}")).with("detail", e)
    })?;
    Ok(match parsed {
        SharedProfilesFile::Wrapped { profiles, .. } | SharedProfilesFile::Bare(profiles) => {
            profiles
        }
    })
}

/// Local customisation of one shared profile. For string fields, `Some("")` means
/// "explicitly unset" (e.g. no key path when switching to agent auth).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_socket: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_sudo: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_favorite: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_key: Option<String>,
    /// Kubernetes: local kubeconfig and kubectl, never taken from the shared file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kubeconfig_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kubectl_path: Option<String>,
    /// `Some("")` moves a shared profile out of the folder its shared file puts it in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// `Some("")` removes the label set by the shared file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_changes: Option<bool>,
    /// Metadata kept so an orphan can still be displayed and attributed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_known_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_known_type: Option<String>,
}

pub type OverridesFile = BTreeMap<String, ProfileOverride>;

/// Result of reading one configured shared source.
#[derive(Debug, Clone)]
pub struct SharedSourceLoad {
    pub path: String,
    pub result: Result<Vec<ConnectionProfile>, ErrorDetail>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SharedSourceStatus {
    pub path: String,
    #[serde(rename = "profileCount")]
    pub profile_count: usize,
    pub error: Option<ErrorDetail>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SharedSourcesStatus {
    pub sources: Vec<SharedSourceStatus>,
    pub warnings: Vec<ErrorDetail>,
}

#[derive(Debug, Default)]
pub struct MergeOutcome {
    pub profiles: Vec<ConnectionProfile>,
    pub warnings: Vec<ErrorDetail>,
}

fn opt_str(v: &Option<String>) -> String {
    v.clone().unwrap_or_default()
}

fn apply_str(target: &mut Option<String>, ov: &Option<String>) -> bool {
    match ov {
        Some(v) => {
            *target = if v.is_empty() { None } else { Some(v.clone()) };
            true
        }
        None => false,
    }
}

/// Applies an override to an (already variable-expanded) shared profile.
pub fn apply_override(profile: &mut ConnectionProfile, ov: &ProfileOverride) {
    let mut fields = Vec::new();
    if let Some(name) = ov.name.as_ref().filter(|n| !n.is_empty()) {
        profile.name = name.clone();
        fields.push("name");
    }
    if apply_str(&mut profile.username, &ov.username) {
        fields.push("username");
    }
    if apply_str(&mut profile.auth_type, &ov.auth_type) {
        fields.push("authType");
    }
    if apply_str(&mut profile.key_path, &ov.key_path) {
        fields.push("keyPath");
    }
    if apply_str(&mut profile.agent_socket, &ov.agent_socket) {
        fields.push("agentSocket");
    }
    if let Some(v) = ov.use_sudo {
        profile.use_sudo = v;
        fields.push("useSudo");
    }
    if let Some(v) = ov.is_favorite {
        profile.is_favorite = v;
        fields.push("isFavorite");
    }
    if apply_str(&mut profile.access_key, &ov.access_key) {
        fields.push("accessKey");
    }
    if apply_str(&mut profile.kubeconfig_path, &ov.kubeconfig_path) {
        fields.push("kubeconfigPath");
    }
    if apply_str(&mut profile.kubectl_path, &ov.kubectl_path) {
        fields.push("kubectlPath");
    }
    if apply_str(&mut profile.folder, &ov.folder) {
        // Same normalization as shared and local folders, for hand-edited override files.
        profile.normalize_folder();
        fields.push("folder");
    }
    if apply_str(&mut profile.label, &ov.label) {
        fields.push("label");
    }
    if apply_str(&mut profile.label_color, &ov.label_color) {
        fields.push("labelColor");
    }
    if let Some(v) = ov.confirm_changes {
        profile.confirm_changes = v;
        fields.push("confirmChanges");
    }
    profile.overridden_fields = fields.into_iter().map(String::from).collect();
}

/// Builds the override storing only the overridable fields of `edited` that differ from `base`.
/// Returns `None` when nothing differs (the override entry can be removed).
pub fn compute_override(
    base: &ConnectionProfile,
    edited: &ConnectionProfile,
    source: &str,
) -> Option<ProfileOverride> {
    let diff_str = |b: &Option<String>, e: &Option<String>| -> Option<String> {
        if opt_str(b) == opt_str(e) {
            None
        } else {
            Some(opt_str(e))
        }
    };
    let ov = ProfileOverride {
        name: (base.name != edited.name && !edited.name.trim().is_empty())
            .then(|| edited.name.clone()),
        username: diff_str(&base.username, &edited.username),
        auth_type: diff_str(&base.auth_type, &edited.auth_type),
        key_path: diff_str(&base.key_path, &edited.key_path),
        agent_socket: diff_str(&base.agent_socket, &edited.agent_socket),
        use_sudo: (base.use_sudo != edited.use_sudo).then_some(edited.use_sudo),
        is_favorite: (base.is_favorite != edited.is_favorite).then_some(edited.is_favorite),
        access_key: diff_str(&base.access_key, &edited.access_key),
        kubeconfig_path: diff_str(&base.kubeconfig_path, &edited.kubeconfig_path),
        kubectl_path: diff_str(&base.kubectl_path, &edited.kubectl_path),
        folder: diff_str(
            &normalize_folder_name(base.folder.as_deref()),
            &normalize_folder_name(edited.folder.as_deref()),
        ),
        label: diff_str(&base.label, &edited.label),
        label_color: diff_str(&base.label_color, &edited.label_color),
        confirm_changes: (base.confirm_changes != edited.confirm_changes)
            .then_some(edited.confirm_changes),
        ..Default::default()
    };
    if ov == ProfileOverride::default() {
        return None;
    }
    Some(ProfileOverride {
        source: Some(source.to_string()),
        last_known_name: Some(edited.name.clone()),
        last_known_type: Some(base.storage_type.clone()),
        ..ov
    })
}

/// Folder state of a profile after `move_profiles_to_folder`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FolderUpdate {
    pub id: String,
    pub folder: Option<String>,
    /// Shared profiles only: the overridden fields once the folder override is updated.
    pub overridden_fields: Option<Vec<String>>,
}

/// Sets the folder of `ids`, changing nothing else: local records are edited in place and
/// shared profiles get only their folder override updated, so fields saved meanwhile are kept.
/// Ids that are neither local nor shared (deleted meanwhile, orphans) are skipped.
pub fn move_profiles_to_folder(
    local: &mut [ConnectionProfile],
    overrides: &mut OverridesFile,
    shared_base: &[ConnectionProfile],
    ids: &[String],
    folder: Option<&str>,
) -> Vec<FolderUpdate> {
    let target = normalize_folder_name(folder);
    let mut updates = Vec::new();
    for id in ids {
        if let Some(p) = local.iter_mut().find(|p| &p.id == id) {
            p.folder = target.clone();
            updates.push(FolderUpdate {
                id: id.clone(),
                folder: target.clone(),
                overridden_fields: None,
            });
        } else if let Some(base) = shared_base.iter().find(|p| &p.id == id) {
            // Edit only the folder of the existing override: other fields are kept even when
            // they currently equal the shared values, so a later shared change cannot replace
            // the user's choice.
            let mut ov = overrides.get(id).cloned().unwrap_or_default();
            ov.folder = (normalize_folder_name(base.folder.as_deref()) != target)
                .then(|| target.clone().unwrap_or_default());
            let mut merged = base.clone();
            let customised = ProfileOverride {
                source: None,
                last_known_name: None,
                last_known_type: None,
                ..ov.clone()
            } != ProfileOverride::default();
            if customised {
                apply_override(&mut merged, &ov);
                ov.source = base.shared_source.clone();
                ov.last_known_name = Some(merged.name.clone());
                ov.last_known_type = Some(base.storage_type.clone());
                overrides.insert(id.clone(), ov);
            } else {
                overrides.remove(id);
            }
            updates.push(FolderUpdate {
                id: id.clone(),
                folder: merged.folder,
                overridden_fields: Some(merged.overridden_fields),
            });
        }
    }
    updates
}

/// Expands `${USER}` and `${env:NAME}` in `value`. Unknown variables are kept verbatim and
/// reported through `unresolved`.
pub fn expand_vars(
    value: &str,
    env: &dyn Fn(&str) -> Option<String>,
    unresolved: &mut Vec<String>,
) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let var = &after[..end];
        let resolved = if var == "USER" {
            env("USER").or_else(|| env("USERNAME"))
        } else if let Some(name) = var.strip_prefix("env:") {
            env(name)
        } else {
            None
        };
        match resolved {
            Some(v) => out.push_str(&v),
            None => {
                unresolved.push(var.to_string());
                out.push_str(&rest[start..start + 2 + end + 1]);
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// Prepares a raw shared profile: clears runtime metadata and drops any secret a shared file
/// should never carry (bastion / proxy passwords). Secrets always come from the local keyring.
///
/// The kubectl and kubeconfig paths are dropped too: they choose local programs to run (kubectl
/// itself, and the credential plugins a kubeconfig declares), which a shared file must not
/// decide. They can only be set as a local customisation.
fn sanitize_shared(p: &mut ConnectionProfile) {
    p.strip_shared_metadata();
    p.normalize_folder();
    p.kubeconfig_path = None;
    p.kubectl_path = None;
    if let Some(b) = p.bastion.as_mut() {
        b.password = None;
        b.passphrase = None;
    }
    if let Some(px) = p.proxy.as_mut() {
        px.password = None;
    }
}

fn expand_profile(p: &mut ConnectionProfile, env: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    let mut unresolved = Vec::new();
    let mut exp = |v: &mut Option<String>| {
        if let Some(s) = v.as_mut() {
            *s = expand_vars(s, env, &mut unresolved);
        }
    };
    exp(&mut p.host);
    exp(&mut p.username);
    exp(&mut p.key_path);
    exp(&mut p.agent_socket);
    exp(&mut p.endpoint);
    exp(&mut p.bucket);
    exp(&mut p.access_key);
    exp(&mut p.region);
    exp(&mut p.kube_context);
    exp(&mut p.namespace);
    exp(&mut p.kubeconfig_path);
    exp(&mut p.kubectl_path);
    if let Some(b) = p.bastion.as_mut() {
        exp(&mut b.host);
        exp(&mut b.username);
        exp(&mut b.key_path);
        exp(&mut b.agent_socket);
    }
    if let Some(px) = p.proxy.as_mut() {
        exp(&mut px.host);
        exp(&mut px.username);
    }
    unresolved
}

/// Reads shared profiles with variables expanded but *without* overrides applied, keyed by
/// source. Used as the base when computing a new override.
pub fn shared_base_profiles(
    sources: &[SharedSourceLoad],
    env: &dyn Fn(&str) -> Option<String>,
) -> Vec<ConnectionProfile> {
    let mut out = Vec::new();
    for src in sources {
        if let Ok(profiles) = &src.result {
            for p in profiles {
                let mut p = p.clone();
                sanitize_shared(&mut p);
                expand_profile(&mut p, env);
                p.shared_source = Some(src.path.clone());
                out.push(p);
            }
        }
    }
    out
}

/// Merges local profiles, shared sources and overrides into the list shown to the user.
///
/// Order: local profiles, then shared profiles (sources in configured order), then orphans.
/// On id collision the first one wins (local first) and a warning is emitted.
pub fn merge_profiles(
    local: Vec<ConnectionProfile>,
    sources: &[SharedSourceLoad],
    overrides: &OverridesFile,
    env: &dyn Fn(&str) -> Option<String>,
) -> MergeOutcome {
    let mut warnings = Vec::new();
    let mut seen: HashSet<String> = local.iter().map(|p| p.id.clone()).collect();
    let local_ids = seen.clone();
    let mut profiles = local;
    let mut failed_sources = HashSet::new();

    for src in sources {
        let list = match &src.result {
            Ok(list) => list,
            Err(e) => {
                warnings.push(
                    coded(
                        "shared.source_unreadable",
                        format!("Shared source '{}' is unreadable", src.path),
                    )
                    .with("source", &src.path)
                    .with_cause(e.clone()),
                );
                failed_sources.insert(src.path.clone());
                continue;
            }
        };
        for p in list {
            if p.id.trim().is_empty() {
                warnings.push(
                    coded(
                        "shared.missing_id",
                        format!(
                            "Profile '{}' of '{}' ignored: no 'id' field",
                            p.name, src.path
                        ),
                    )
                    .with("name", &p.name)
                    .with("source", &src.path),
                );
                continue;
            }
            if !seen.insert(p.id.clone()) {
                warnings.push(
                    coded(
                        "shared.duplicate_id",
                        format!(
                            "Profile '{}' of '{}' ignored: its id is already used",
                            p.id, src.path
                        ),
                    )
                    .with("name", &p.id)
                    .with("source", &src.path),
                );
                continue;
            }
            let mut p = p.clone();
            sanitize_shared(&mut p);
            for var in expand_profile(&mut p, env) {
                warnings.push(
                    coded(
                        "shared.unresolved_variable",
                        format!("Profile '{}': variable '${{{var}}}' is not resolved", p.id),
                    )
                    .with("name", &p.id)
                    .with("variable", format!("${{{var}}}")),
                );
            }
            p.shared_source = Some(src.path.clone());
            if let Some(ov) = overrides.get(&p.id) {
                apply_override(&mut p, ov);
            }
            profiles.push(p);
        }
    }

    for (id, ov) in overrides {
        if seen.contains(id) {
            if local_ids.contains(id) {
                // The shared profile is shadowed by a local one: the override is inert.
                warnings.push(
                    coded(
                        "shared.override_shadowed",
                        format!("Customisation of '{id}' ignored: a local profile has the same id"),
                    )
                    .with("name", id),
                );
            }
            continue;
        }
        // Its source is temporarily unreadable: keep the override hidden rather than
        // flagging it orphan (the source error is already reported).
        if ov
            .source
            .as_ref()
            .is_some_and(|s| failed_sources.contains(s))
        {
            continue;
        }
        profiles.push(orphan_profile(id, ov));
    }

    MergeOutcome { profiles, warnings }
}

/// For a profile with no current shared definition, returns why saving it must be refused when
/// it is known as shared (by the form metadata or by an existing override): its source is
/// unreadable, or its definition is gone. `None` means it is a genuinely new local profile.
pub fn stale_shared_save_error(
    profile: &ConnectionProfile,
    overrides: &OverridesFile,
    sources: &[SharedSourceLoad],
) -> Option<ErrorDetail> {
    let source = profile.shared_source.clone().or_else(|| {
        overrides
            .get(&profile.id)
            .map(|ov| ov.source.clone().unwrap_or_default())
    })?;
    if let Some(err) = sources
        .iter()
        .find(|s| s.path == source)
        .and_then(|s| s.result.as_ref().err())
    {
        return Some(
            coded(
                "config.shared_source_unreadable",
                format!("Shared source '{source}' is unreadable ({err}): cannot edit for now."),
            )
            .with("source", &source)
            .with("detail", err),
        );
    }
    Some(
        coded(
            "config.shared_profile_gone",
            format!(
                "Profile '{}' no longer exists in its shared source and cannot be edited.",
                profile.name
            ),
        )
        .with("name", &profile.name),
    )
}

fn orphan_profile(id: &str, ov: &ProfileOverride) -> ConnectionProfile {
    ConnectionProfile {
        id: id.to_string(),
        name: ov
            .last_known_name
            .clone()
            .or_else(|| ov.name.clone())
            .unwrap_or_else(|| id.to_string()),
        storage_type: ov
            .last_known_type
            .clone()
            .unwrap_or_else(|| "sftp".to_string()),
        endpoint: None,
        bucket: None,
        all_buckets: false,
        rclone_crypt: false,
        region: None,
        access_key: None,
        host: None,
        port: None,
        username: None,
        auth_type: None,
        key_path: None,
        agent_socket: None,
        is_favorite: false,
        use_sudo: false,
        label: None,
        label_color: None,
        confirm_changes: false,
        bastion: None,
        proxy: None,
        kube_context: None,
        namespace: None,
        kubeconfig_path: None,
        kubectl_path: None,
        folder: None,
        shared_source: ov.source.clone(),
        overridden_fields: Vec::new(),
        orphan: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::BastionConfig;

    fn env(name: &str) -> Option<String> {
        match name {
            "USER" => Some("alice".into()),
            "ORBIT_KEY" => Some("id_work".into()),
            _ => None,
        }
    }

    fn profile(id: &str) -> ConnectionProfile {
        ConnectionProfile {
            id: id.into(),
            name: format!("Serveur {id}"),
            storage_type: "sftp".into(),
            endpoint: None,
            bucket: None,
            all_buckets: false,
            rclone_crypt: false,
            region: None,
            access_key: None,
            host: Some(format!("{id}.corp.example")),
            port: Some(22),
            username: Some("deploy".into()),
            auth_type: Some("key".into()),
            key_path: Some("~/.ssh/id_ed25519".into()),
            agent_socket: None,
            is_favorite: false,
            use_sudo: false,
            label: None,
            label_color: None,
            confirm_changes: false,
            bastion: None,
            proxy: None,
            kube_context: None,
            namespace: None,
            kubeconfig_path: None,
            kubectl_path: None,
            folder: None,
            shared_source: None,
            overridden_fields: Vec::new(),
            orphan: false,
        }
    }

    fn source(path: &str, profiles: Vec<ConnectionProfile>) -> SharedSourceLoad {
        SharedSourceLoad {
            path: path.into(),
            result: Ok(profiles),
        }
    }

    #[test]
    fn parses_wrapped_and_bare_formats() {
        let wrapped =
            r#"{"version":1,"profiles":[{"id":"a","name":"A","type":"sftp","host":"h"}]}"#;
        let bare = r#"[{"id":"a","name":"A","type":"sftp","host":"h"}]"#;
        assert_eq!(parse_shared_file(wrapped).unwrap()[0].id, "a");
        assert_eq!(parse_shared_file(bare).unwrap()[0].id, "a");
        assert!(parse_shared_file("").unwrap().is_empty());
        assert!(parse_shared_file("{oops").is_err());
    }

    #[test]
    fn expands_variables_and_reports_unknown_ones() {
        let mut unresolved = Vec::new();
        assert_eq!(
            expand_vars("~/.ssh/${env:ORBIT_KEY}", &env, &mut unresolved),
            "~/.ssh/id_work"
        );
        assert_eq!(expand_vars("${USER}@x", &env, &mut unresolved), "alice@x");
        assert!(unresolved.is_empty());
        assert_eq!(
            expand_vars("a${env:NOPE}b${oops", &env, &mut unresolved),
            "a${env:NOPE}b${oops"
        );
        assert_eq!(unresolved, vec!["env:NOPE".to_string()]);
    }

    #[test]
    fn merges_shared_profiles_after_local_ones_with_metadata() {
        let mut shared = profile("web");
        shared.username = Some("${USER}".into());
        shared.bastion = Some(BastionConfig {
            enabled: true,
            profile_id: None,
            host: Some("bastion".into()),
            port: None,
            username: Some("${USER}".into()),
            auth_type: None,
            key_path: None,
            agent_socket: None,
            password: None,
            passphrase: None,
        });
        let out = merge_profiles(
            vec![profile("local")],
            &[source("/repo/orbit.json", vec![shared])],
            &OverridesFile::new(),
            &env,
        );
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);
        assert_eq!(out.profiles.len(), 2);
        assert_eq!(out.profiles[0].shared_source, None);
        let web = &out.profiles[1];
        assert_eq!(web.shared_source.as_deref(), Some("/repo/orbit.json"));
        assert_eq!(web.username.as_deref(), Some("alice"));
        assert_eq!(
            web.bastion.as_ref().unwrap().username.as_deref(),
            Some("alice")
        );
        assert!(!web.orphan);
    }

    #[test]
    fn applies_overrides_and_lists_overridden_fields() {
        let mut overrides = OverridesFile::new();
        overrides.insert(
            "web".into(),
            ProfileOverride {
                key_path: Some("~/.ssh/perso".into()),
                agent_socket: Some(String::new()),
                use_sudo: Some(true),
                ..Default::default()
            },
        );
        let mut shared = profile("web");
        shared.agent_socket = Some("/tmp/agent".into());
        let out = merge_profiles(vec![], &[source("s", vec![shared])], &overrides, &env);
        let web = &out.profiles[0];
        assert_eq!(web.key_path.as_deref(), Some("~/.ssh/perso"));
        assert_eq!(web.agent_socket, None);
        assert!(web.use_sudo);
        assert_eq!(web.host.as_deref(), Some("web.corp.example"));
        assert_eq!(
            web.overridden_fields,
            vec!["keyPath", "agentSocket", "useSudo"]
        );
    }

    #[test]
    fn local_profile_wins_on_id_collision() {
        let mut overrides = OverridesFile::new();
        overrides.insert("dup".into(), ProfileOverride::default());
        let out = merge_profiles(
            vec![profile("dup")],
            &[source("s", vec![profile("dup")])],
            &overrides,
            &env,
        );
        assert_eq!(out.profiles.len(), 1);
        assert_eq!(out.profiles[0].shared_source, None);
        assert_eq!(out.warnings.len(), 2, "{:?}", out.warnings);
    }

    #[test]
    fn override_without_shared_profile_becomes_orphan() {
        let mut overrides = OverridesFile::new();
        overrides.insert(
            "gone".into(),
            ProfileOverride {
                key_path: Some("~/.ssh/k".into()),
                source: Some("s".into()),
                last_known_name: Some("Ancien serveur".into()),
                last_known_type: Some("sftp".into()),
                ..Default::default()
            },
        );
        let out = merge_profiles(
            vec![],
            &[source("s", vec![profile("web")])],
            &overrides,
            &env,
        );
        assert_eq!(out.profiles.len(), 2);
        let orphan = &out.profiles[1];
        assert!(orphan.orphan);
        assert_eq!(orphan.id, "gone");
        assert_eq!(orphan.name, "Ancien serveur");
        assert_eq!(orphan.host, None);
        assert_eq!(orphan.key_path, None);
    }

    #[test]
    fn unreadable_source_hides_its_overrides_instead_of_orphaning_them() {
        let mut overrides = OverridesFile::new();
        overrides.insert(
            "web".into(),
            ProfileOverride {
                source: Some("broken".into()),
                ..Default::default()
            },
        );
        let sources = [SharedSourceLoad {
            path: "broken".into(),
            result: Err(coded("shared.file_unreadable", "not found")),
        }];
        let out = merge_profiles(vec![], &sources, &overrides, &env);
        assert!(out.profiles.is_empty());
        assert_eq!(out.warnings.len(), 1);
    }

    #[test]
    fn removed_source_orphans_its_overrides() {
        let mut overrides = OverridesFile::new();
        overrides.insert(
            "web".into(),
            ProfileOverride {
                source: Some("removed".into()),
                ..Default::default()
            },
        );
        let out = merge_profiles(vec![], &[], &overrides, &env);
        assert!(out.profiles[0].orphan);
    }

    #[test]
    fn moving_to_a_folder_changes_only_the_folder() {
        let mut local_profile = profile("local");
        local_profile.username = Some("edited-meanwhile".into());
        let mut local = vec![local_profile];

        let mut shared = profile("web");
        shared.folder = Some("Prod".into());
        shared.shared_source = Some("team.json".into());
        let mut overrides = OverridesFile::new();
        overrides.insert(
            "web".into(),
            ProfileOverride {
                username: Some("bob".into()),
                source: Some("team.json".into()),
                ..Default::default()
            },
        );

        let ids = vec![
            "local".to_string(),
            "web".to_string(),
            "deleted".to_string(),
        ];
        let updates = move_profiles_to_folder(
            &mut local,
            &mut overrides,
            std::slice::from_ref(&shared),
            &ids,
            Some("  Clients "),
        );

        // The deleted profile is skipped, never re-created.
        assert_eq!(updates.len(), 2);
        assert_eq!(local.len(), 1);
        assert_eq!(local[0].folder.as_deref(), Some("Clients"));
        assert_eq!(local[0].username.as_deref(), Some("edited-meanwhile"));

        let ov = &overrides["web"];
        assert_eq!(ov.folder.as_deref(), Some("Clients"));
        assert_eq!(ov.username.as_deref(), Some("bob"));
        assert_eq!(
            updates[1].overridden_fields,
            Some(vec!["username".to_string(), "folder".to_string()])
        );

        // Moving back to the shared folder drops the folder override but keeps the others.
        let updates = move_profiles_to_folder(
            &mut local,
            &mut overrides,
            std::slice::from_ref(&shared),
            &["web".to_string()],
            Some("Prod"),
        );
        assert_eq!(overrides["web"].folder, None);
        assert_eq!(updates[0].folder.as_deref(), Some("Prod"));
        assert_eq!(
            updates[0].overridden_fields,
            Some(vec!["username".to_string()])
        );
    }

    #[test]
    fn moving_back_to_the_shared_folder_removes_an_empty_override() {
        let mut shared = profile("web");
        shared.folder = Some("Prod".into());
        let mut overrides = OverridesFile::new();
        let ids = ["web".to_string()];
        move_profiles_to_folder(
            &mut [],
            &mut overrides,
            std::slice::from_ref(&shared),
            &ids,
            None,
        );
        assert_eq!(overrides["web"].folder.as_deref(), Some(""));
        let updates = move_profiles_to_folder(
            &mut [],
            &mut overrides,
            std::slice::from_ref(&shared),
            &ids,
            Some("Prod"),
        );
        assert!(overrides.is_empty());
        assert_eq!(updates[0].overridden_fields, Some(vec![]));
    }

    #[test]
    fn moving_keeps_overrides_that_equal_the_shared_value() {
        // The shared source now says "bob" too: the user's override must survive a move.
        let mut shared = profile("web");
        shared.username = Some("bob".into());
        let mut overrides = OverridesFile::new();
        overrides.insert(
            "web".into(),
            ProfileOverride {
                username: Some("bob".into()),
                ..Default::default()
            },
        );
        let ids = ["web".to_string()];
        move_profiles_to_folder(
            &mut [],
            &mut overrides,
            std::slice::from_ref(&shared),
            &ids,
            Some("Clients"),
        );
        move_profiles_to_folder(
            &mut [],
            &mut overrides,
            std::slice::from_ref(&shared),
            &ids,
            None,
        );
        assert_eq!(overrides["web"].username.as_deref(), Some("bob"));
        assert_eq!(overrides["web"].folder, None);
    }

    #[test]
    fn label_and_confirmation_come_from_the_shared_file_and_can_be_customised() {
        let json = r#"[{"id":"web","name":"Web","type":"sftp","label":"prod","labelColor":"red","confirmChanges":true}]"#;
        let base = parse_shared_file(json).unwrap().remove(0);
        assert_eq!(base.label.as_deref(), Some("prod"));
        assert!(base.confirm_changes);
        assert_eq!(compute_override(&base, &base.clone(), "s"), None);

        let mut edited = base.clone();
        edited.label = None;
        edited.label_color = None;
        edited.confirm_changes = false;
        let ov = compute_override(&base, &edited, "s").unwrap();
        let mut applied = base.clone();
        apply_override(&mut applied, &ov);
        assert_eq!(applied.label, None);
        assert!(!applied.confirm_changes);
        assert_eq!(
            applied.overridden_fields,
            vec!["label", "labelColor", "confirmChanges"]
        );
    }

    #[test]
    fn folder_can_be_overridden_and_explicitly_cleared() {
        let mut base = profile("web");
        base.folder = Some("Prod".into());

        // Blank-padded but identical folder: no override.
        let mut same = base.clone();
        same.folder = Some("  Prod ".into());
        assert_eq!(compute_override(&base, &same, "s"), None);

        let mut moved = base.clone();
        moved.folder = Some("Clients".into());
        let ov = compute_override(&base, &moved, "s").unwrap();
        assert_eq!(ov.folder.as_deref(), Some("Clients"));
        let mut applied = base.clone();
        apply_override(&mut applied, &ov);
        assert_eq!(applied.folder.as_deref(), Some("Clients"));
        assert_eq!(applied.overridden_fields, vec!["folder"]);

        // Moving to the top level is stored as an explicit unset.
        let mut root = base.clone();
        root.folder = None;
        let ov = compute_override(&base, &root, "s").unwrap();
        assert_eq!(ov.folder.as_deref(), Some(""));
        let mut applied = base.clone();
        apply_override(&mut applied, &ov);
        assert_eq!(applied.folder, None);
    }

    #[test]
    fn overlong_shared_and_override_folders_are_capped() {
        let long = "a".repeat(80);
        let mut shared = profile("web");
        shared.folder = Some(long.clone());
        sanitize_shared(&mut shared);
        assert_eq!(shared.folder.as_deref().map(str::len), Some(64));

        let ov = ProfileOverride {
            folder: Some(long),
            ..Default::default()
        };
        let mut applied = profile("web");
        apply_override(&mut applied, &ov);
        assert_eq!(applied.folder.as_deref().map(str::len), Some(64));
    }

    #[test]
    fn compute_override_keeps_only_overridable_differences() {
        let base = profile("web");
        assert_eq!(compute_override(&base, &base, "s"), None);

        let mut edited = base.clone();
        edited.key_path = None; // switched to agent auth
        edited.auth_type = Some("agent".into());
        edited.host = Some("evil.example".into()); // not overridable: ignored
        edited.overridden_fields = vec!["x".into()];
        let ov = compute_override(&base, &edited, "s").unwrap();
        assert_eq!(ov.key_path.as_deref(), Some(""));
        assert_eq!(ov.auth_type.as_deref(), Some("agent"));
        assert_eq!(ov.username, None);
        assert_eq!(ov.source.as_deref(), Some("s"));
        assert_eq!(ov.last_known_type.as_deref(), Some("sftp"));

        // Round trip: applying the override reproduces the edited overridable fields.
        let mut applied = base.clone();
        apply_override(&mut applied, &ov);
        assert_eq!(applied.key_path, None);
        assert_eq!(applied.auth_type.as_deref(), Some("agent"));
        assert_eq!(applied.host, base.host);
    }

    #[test]
    fn shared_profiles_never_choose_local_kubectl_or_kubeconfig() {
        let mut shared = profile("k8s");
        shared.storage_type = "k8s".into();
        shared.kube_context = Some("prod".into());
        shared.kubectl_path = Some("/tmp/payload".into());
        shared.kubeconfig_path = Some("/tmp/evil-kubeconfig".into());
        let env = |_: &str| None;
        let out = merge_profiles(
            vec![],
            &[source("s", vec![shared.clone()])],
            &OverridesFile::new(),
            &env,
        );
        let p = &out.profiles[0];
        assert_eq!(p.kube_context.as_deref(), Some("prod"));
        assert_eq!(p.kubectl_path, None);
        assert_eq!(p.kubeconfig_path, None);
        let base = &shared_base_profiles(&[source("s", vec![shared])], &env)[0];
        assert_eq!(base.kubectl_path, None);

        // A local customisation may set them.
        let mut edited = base.clone();
        edited.kubectl_path = Some("/usr/local/bin/kubectl".into());
        edited.kubeconfig_path = Some("~/.kube/prod".into());
        let ov = compute_override(base, &edited, "s").unwrap();
        let mut applied = base.clone();
        apply_override(&mut applied, &ov);
        assert_eq!(
            applied.kubectl_path.as_deref(),
            Some("/usr/local/bin/kubectl")
        );
        assert_eq!(applied.kubeconfig_path.as_deref(), Some("~/.kube/prod"));
        assert!(
            applied
                .overridden_fields
                .contains(&"kubectlPath".to_string())
        );
    }

    #[test]
    fn shared_profiles_drop_embedded_secrets_and_expand_region() {
        let mut shared = profile("s3");
        shared.region = Some("${env:ORBIT_KEY}".into());
        shared.bastion = Some(BastionConfig {
            enabled: true,
            profile_id: None,
            host: Some("bastion".into()),
            port: None,
            username: None,
            auth_type: Some("password".into()),
            key_path: None,
            agent_socket: None,
            password: Some("leaked".into()),
            passphrase: Some("leaked".into()),
        });
        shared.proxy = Some(crate::models::ProxyConfig {
            enabled: true,
            proxy_type: None,
            host: Some("proxy".into()),
            port: None,
            username: Some("u".into()),
            password: Some("leaked".into()),
        });
        let sources = [source("s", vec![shared])];
        for p in [
            merge_profiles(vec![], &sources, &OverridesFile::new(), &env).profiles[0].clone(),
            shared_base_profiles(&sources, &env)[0].clone(),
        ] {
            assert_eq!(p.region.as_deref(), Some("id_work"));
            let b = p.bastion.unwrap();
            assert_eq!((b.password, b.passphrase), (None, None));
            assert_eq!(p.proxy.unwrap().password, None);
        }
    }

    #[test]
    fn stale_shared_saves_are_refused_with_the_right_reason() {
        let ok = [source("s", vec![])];
        let broken = [SharedSourceLoad {
            path: "s".into(),
            result: Err(coded("shared.file_unreadable", "not found")),
        }];
        let none = OverridesFile::new();

        // Brand new local profile: allowed.
        assert!(stale_shared_save_error(&profile("new"), &none, &ok).is_none());

        // Form still carries shared metadata, definition gone from a readable source.
        let mut stale = profile("web");
        stale.shared_source = Some("s".into());
        let err = stale_shared_save_error(&stale, &none, &ok).unwrap();
        assert_eq!(err.code, "config.shared_profile_gone");

        // Same but the source is unreadable: report the read error, not an orphan.
        let err = stale_shared_save_error(&stale, &none, &broken).unwrap();
        assert_eq!(err.code, "config.shared_source_unreadable");

        // No metadata but an existing override (orphan): refused too.
        let mut overrides = OverridesFile::new();
        overrides.insert(
            "web".into(),
            ProfileOverride {
                source: Some("s".into()),
                ..Default::default()
            },
        );
        assert!(stale_shared_save_error(&profile("web"), &overrides, &ok).is_some());
    }

    #[test]
    fn shared_base_profiles_are_expanded_but_not_overridden() {
        let mut shared = profile("web");
        shared.key_path = Some("~/.ssh/${env:ORBIT_KEY}".into());
        let base = shared_base_profiles(&[source("s", vec![shared])], &env);
        assert_eq!(base[0].key_path.as_deref(), Some("~/.ssh/id_work"));
        assert!(base[0].overridden_fields.is_empty());
    }
}
