//! Masks personal and secret data in everything written to the log files.
//!
//! Applied once, by the log formatter and the panic hook, so it also covers messages of the
//! interface and of the dependencies. Text patterns find what has a recognisable shape (URLs,
//! paths, hosts, quoted names, credentials); bare words such as a user or bucket name are only
//! found when registered with [`remember`]. When in doubt, too much is masked.

use std::borrow::Cow;
use std::collections::{HashSet, VecDeque};
use std::sync::{LazyLock, RwLock, TryLockError};

use regex::{Captures, Regex};

use crate::error::{AppError, ErrorDetail};
use crate::models::{
    BastionConfig, ConnectionProfile, K8sConnectConfig, ProxyConfig, S3ConnectConfig,
    SftpConnectConfig,
};

const MASK: &str = "<masked>";

/// Shorter values would mask ordinary letters.
const MIN_TERM_CHARS: usize = 2;

/// Paths are only registered around a failure: the last ones are enough.
const MAX_PATHS: usize = 200;

/// Error parameters that never hold user data. `detail` is free text, masked by the patterns.
/// Keep in sync with `SAFE_PARAMS` in `src/lib/logFormat.ts`.
const SAFE_PARAMS: &[&str] = &[
    "algorithm",
    "char",
    "code",
    "count",
    "detail",
    "limit",
    "line",
    "max",
    "method",
    "role",
    "status",
    "type",
];

#[derive(Default)]
struct Known {
    /// Users, hosts, buckets... of the profiles and connections.
    identifiers: HashSet<String>,
    paths: VecDeque<String>,
}

static KNOWN: LazyLock<RwLock<Known>> = LazyLock::new(Default::default);

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("valid pattern")
}

struct Patterns {
    private_key: Regex,
    url: Regex,
    secret: Regex,
    bearer: Regex,
    token: Regex,
    double_quoted: Regex,
    single_quoted: Regex,
    guillemets: Regex,
    path: Regex,
    account: Regex,
    ip: Regex,
    dotted: Regex,
}

static PATTERNS: LazyLock<Patterns> = LazyLock::new(|| Patterns {
    private_key: pattern(r"(?s)-----BEGIN .*?(?:-----END [^-]*-----|$)"),
    url: pattern(r#"[A-Za-z][A-Za-z0-9+.-]*://[^\s"'<>]+"#),
    secret: pattern(
        r#"(?i)((?:password|passwd|pwd|passphrase|secret|token|authorization|api[_-]?key|access[_-]?key|credentials?|signature|x-amz-[a-z-]+)[a-z_-]*"?\s*[=:]\s*)("[^"]*"|(?:bearer|basic)\s+\S+|\S+)"#,
    ),
    bearer: pattern(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9+/=._~-]{8,}"),
    token: pattern(r"\b(?:(?:AKIA|ASIA)[A-Z0-9]{12,}|eyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?)"),
    double_quoted: pattern(r#""[^"\n]+""#),
    // The opening quote cannot follow a letter: French apostrophes are not quotes.
    single_quoted: pattern(r"(^|[^\p{L}\p{N}])'[^'\n]+'"),
    guillemets: pattern(r"\u{AB}[^\u{BB}\n]+\u{BB}|“[^”\n]+”"),
    // Up to `: `, a quote or the end of the line, because names may contain spaces.
    path: pattern(
        r#"(^|[\s"'(\[{=,;:>])(?:~?/|\\\\|[A-Za-z]:[\\/])(?:<[a-z]+>|[^\s"<>|:]|:[^\s])(?:<[a-z]+>|[^\n"<>|:]|:[^\s])*"#,
    ),
    account: pattern(r#"[^\s@"'<>(=]+@[^\s@"'<>)]+"#),
    ip: pattern(
        r"(?i)\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9a-f]{1,4}:){3,}[0-9a-f:]*|\b[0-9a-f]{1,4}::[0-9a-f:]+\b",
    ),
    // Hosts and file names. Error codes (`code=a.b`) and source locations are kept.
    dotted: pattern(
        r"(\bcode=)?[\p{L}\p{N}_$-]+(?:\.[\p{L}\p{N}_$-]+)*\.\p{L}[\p{L}\p{N}_-]+(:\d+:\d+)?",
    ),
});

/// Compiles the patterns now, so that the panic hook has nothing left to initialise.
pub fn warm_up() {
    LazyLock::force(&PATTERNS);
    LazyLock::force(&KNOWN);
}

/// Text safe to write to disk.
pub fn redact(text: &str) -> String {
    redact_with(text, &KNOWN.read().unwrap_or_else(|e| e.into_inner()))
}

/// Same as [`redact`] for the panic hook, which must not wait for a lock that the panicking
/// thread may hold: when the registered words cannot be read, the whole text is masked.
pub fn redact_without_waiting(text: &str) -> String {
    redact_unless_busy(text, &KNOWN)
}

fn redact_unless_busy(text: &str, known: &RwLock<Known>) -> String {
    match known.try_read() {
        Ok(known) => redact_with(text, &known),
        Err(TryLockError::Poisoned(e)) => redact_with(text, &e.into_inner()),
        Err(TryLockError::WouldBlock) => MASK.to_string(),
    }
}

fn redact_with(text: &str, known: &Known) -> String {
    let p = &*PATTERNS;
    let mut out = p.private_key.replace_all(text, "<key>").into_owned();
    let mut apply = |re: &Regex, by: &str| {
        if let Cow::Owned(replaced) = re.replace_all(&out, by) {
            out = replaced;
        }
    };
    apply(&p.url, "<url>");
    apply(&p.secret, "${1}<secret>");
    apply(&p.bearer, "${1} <secret>");
    apply(&p.token, "<secret>");

    // Before the other patterns: a known name with spaces would only be masked in part.
    let terms = known.identifiers.iter().chain(&known.paths);
    out = mask_terms(out, terms.map(String::as_str));

    let mut apply = |re: &Regex, by: &str| {
        if let Cow::Owned(replaced) = re.replace_all(&out, by) {
            out = replaced;
        }
    };
    apply(&p.double_quoted, "\"<masked>\"");
    apply(&p.single_quoted, "${1}'<masked>'");
    apply(&p.guillemets, "\u{AB}<masked>\u{BB}");
    apply(&p.path, "${1}<path>");
    apply(&p.account, "<user>@<host>");
    apply(&p.ip, "<ip>");
    p.dotted
        .replace_all(&out, |c: &Captures| {
            if c.get(1).is_some() || (c.get(2).is_some() && is_source_location(&c[0])) {
                c[0].to_string()
            } else {
                "<name>".to_string()
            }
        })
        .into_owned()
}

/// `App-1a2b.js:10:5`, as found in the stack traces of the interface.
fn is_source_location(text: &str) -> bool {
    let file = text.split(':').next().unwrap_or_default();
    [".js", ".mjs", ".jsx", ".ts", ".tsx", ".rs"]
        .iter()
        .any(|ext| file.ends_with(ext))
}

/// Replaces whole-word occurrences of `terms`, longest first.
fn mask_terms<'a>(mut text: String, terms: impl Iterator<Item = &'a str>) -> String {
    let mut present: Vec<&str> = terms
        .filter(|t| t.chars().count() >= MIN_TERM_CHARS && text.contains(t))
        .collect();
    present.sort_by_key(|t| std::cmp::Reverse(t.len()));
    for term in present {
        text = mask_term(&text, term);
    }
    text
}

fn mask_term(text: &str, term: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for (start, found) in text.match_indices(term) {
        let end = start + found.len();
        let glued = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
        if glued(text[..start].chars().next_back()) || glued(text[end..].chars().next()) {
            continue;
        }
        out.push_str(&text[copied..start]);
        out.push_str(MASK);
        copied = end;
    }
    out.push_str(&text[copied..]);
    out
}

/// Registers values to mask wherever they appear, for the lifetime of the process.
pub fn remember<'a>(values: impl IntoIterator<Item = Option<&'a str>>) {
    let mut known = KNOWN.write().unwrap_or_else(|e| e.into_inner());
    for value in values.into_iter().flatten().map(str::trim) {
        if value.chars().count() >= MIN_TERM_CHARS && !known.identifiers.contains(value) {
            known.identifiers.insert(value.to_string());
        }
    }
}

/// Registers a path about to appear in messages: whole, without its first component (the bucket
/// of an S3 path, whose key is reported alone) and as a bare file name.
pub fn remember_path(path: &str) {
    let trimmed = path.trim_matches(['/', '\\']);
    let key = trimmed.split_once('/').map(|(_, key)| key);
    let name = trimmed.rsplit(['/', '\\']).next();
    let mut known = KNOWN.write().unwrap_or_else(|e| e.into_inner());
    for value in [Some(path), Some(trimmed), key, name].into_iter().flatten() {
        if value.chars().count() >= MIN_TERM_CHARS && !known.paths.iter().any(|p| p == value) {
            known.paths.push_back(value.to_string());
        }
    }
    while known.paths.len() > MAX_PATHS {
        known.paths.pop_front();
    }
}

fn remember_proxy(proxy: Option<&ProxyConfig>) {
    if let Some(p) = proxy {
        remember([p.host.as_deref(), p.username.as_deref()]);
    }
}

fn remember_bastion(bastion: Option<&BastionConfig>) {
    if let Some(b) = bastion {
        remember([
            b.host.as_deref(),
            b.username.as_deref(),
            b.key_path.as_deref(),
            b.agent_socket.as_deref(),
        ]);
    }
}

pub fn remember_profile(p: &ConnectionProfile) {
    remember([
        Some(p.name.as_str()),
        p.endpoint.as_deref(),
        p.bucket.as_deref(),
        p.access_key.as_deref(),
        p.host.as_deref(),
        p.username.as_deref(),
        p.key_path.as_deref(),
        p.agent_socket.as_deref(),
        p.kube_context.as_deref(),
        p.namespace.as_deref(),
        p.kubeconfig_path.as_deref(),
        p.kubectl_path.as_deref(),
        p.folder.as_deref(),
        p.shared_source.as_deref(),
    ]);
    remember_bastion(p.bastion.as_ref());
    remember_proxy(p.proxy.as_ref());
}

pub fn remember_sftp(c: &SftpConnectConfig) {
    remember([
        Some(c.host.as_str()),
        Some(c.username.as_str()),
        c.key_path.as_deref(),
        c.agent_socket.as_deref(),
    ]);
    remember_bastion(c.bastion.as_ref());
    remember_proxy(c.proxy.as_ref());
}

pub fn remember_s3(c: &S3ConnectConfig) {
    remember([
        c.endpoint.as_deref(),
        Some(c.bucket.as_str()),
        Some(c.access_key.as_str()),
    ]);
    remember_proxy(c.proxy.as_ref());
}

pub fn remember_k8s(c: &K8sConnectConfig) {
    remember([
        c.context.as_deref(),
        c.namespace.as_deref(),
        c.kubeconfig_path.as_deref(),
        c.kubectl_path.as_deref(),
    ]);
}

/// Log text of an error: its type and code, then its message without the parameter values.
pub fn error_text(err: &AppError) -> String {
    format!("{} {}", err.kind(), detail_text(err.detail()))
}

/// Same as [`error_text`] for a warning, which has no type.
pub fn detail_text(detail: &ErrorDetail) -> String {
    // The message includes the one of its cause, whose parameters are only listed there.
    let sensitive = std::iter::successors(Some(detail), |d| d.cause.as_deref())
        .flat_map(|d| &d.params)
        .filter(|(key, _)| !SAFE_PARAMS.contains(key))
        .map(|(_, value)| value.as_str());
    let message = mask_terms(detail.message.clone(), sensitive);
    format!("code={} {message}", detail.code)
}

/// Whether the value of an error or log parameter can be written as is.
pub fn is_safe_param(key: &str) -> bool {
    SAFE_PARAMS.contains(&key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::{coded, internal};

    /// Asserts that nothing of `leaks` is left, and returns the text.
    fn check(text: &str, leaks: &[&str]) -> String {
        let out = redact(text);
        for leak in leaks {
            assert!(!out.contains(leak), "{leak:?} left in {out:?}");
        }
        out
    }

    #[test]
    fn masks_urls_and_presigned_urls() {
        let out = check(
            "GET https://acme.s3.amazonaws.com/a/b.pdf?X-Amz-Credential=AKIAABCDEFGHIJKLMNOP&X-Amz-Signature=deadbeef failed",
            &["acme", "b.pdf", "AKIA", "deadbeef"],
        );
        assert_eq!(out, "GET <url> failed");
    }

    #[test]
    fn masks_credentials() {
        check("password=hunter2 next", &["hunter2"]);
        check("{\"secretKey\": \"abc def\"}", &["abc", "def"]);
        check("Authorization: Bearer abcdef123456", &["abcdef123456"]);
        check("sent bearer abcdef123456", &["abcdef123456"]);
        check("X-Amz-Signature=deadbeef", &["deadbeef"]);
        check("id AKIAABCDEFGHIJKLMNOP unknown", &["AKIAABCDEFGHIJKLMNOP"]);
        check(
            "jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
            &["eyJhbGciOi", "c2lnbmF0dXJl"],
        );
        check(
            "bad key -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1r\n-----END OPENSSH PRIVATE KEY-----",
            &["b3BlbnNzaC1r"],
        );
        check(
            "bad key -----BEGIN RSA PRIVATE KEY-----\nb3BlbnNzaC1r",
            &["b3BlbnNzaC1r"],
        );
    }

    #[test]
    fn masks_paths_with_spaces_and_keeps_the_reason() {
        assert_eq!(
            check(
                "Cannot open /home/bob/My Documents/plan v2.pdf: No such file",
                &["bob", "Documents", "plan", "v2"]
            ),
            "Cannot open <path>: No such file"
        );
        check(r"Cannot open C:\Users\bob\a b.txt: denied", &["bob", "a b"]);
        check(r"Cannot open \\nas\share\x: denied", &["nas", "share"]);
        check("read ~/.ssh/id_rsa", &["ssh", "id_rsa"]);
        check("path=/srv/data", &["srv"]);
    }

    #[test]
    fn masks_hosts_accounts_names_and_quotes() {
        check(
            "connect to srv1.example.com:22 refused",
            &["srv1", "example"],
        );
        check("login bob@bastion refused", &["bob", "bastion"]);
        check("connect 10.0.12.7:22", &["10.0.12.7"]);
        check("connect [2001:db8:0:1::5]:22", &["2001", "db8"]);
        check("connect fe80::1ff", &["fe80", "1ff"]);
        check("Could not remove report-2024.pdf", &["report"]);
        check("no 'client a' in \"client b\" « client c »", &["client"]);
    }

    #[test]
    fn keeps_ordinary_text() {
        for text in [
            "Erreur d'envoi de la part 3 : l'accès est refusé (AccessDenied)",
            "SFTP code=ssh.host_key_rejected refused",
            "render (App-bNaXbXFg.js:10:523)",
            "Orbit 0.7.0 started at 12:00:00",
            "called `Option::unwrap()` on a `None` value",
            "read/write error, 1.5 MB sent",
        ] {
            assert_eq!(redact(text), text);
        }
    }

    #[test]
    fn masks_remembered_words_only_when_whole() {
        remember([Some("zorglub"), Some(" "), Some("x"), None]);
        assert_eq!(
            redact("user zorglub, zorglubs, x"),
            "user <masked>, zorglubs, x"
        );
    }

    #[test]
    fn masks_everything_when_the_registry_is_busy() {
        let known = RwLock::new(Known::default());
        known.write().unwrap().identifiers.insert("zorglub".into());
        assert_eq!(
            redact_unless_busy("zorglub unavailable", &known),
            "<masked> unavailable"
        );
        let _writing = known.write().unwrap();
        assert_eq!(redact_unless_busy("zorglub unavailable", &known), MASK);
    }

    #[test]
    fn masks_remembered_paths_and_their_parts() {
        remember_path("/quxbucket/dossier dupont/bilan annuel");
        check(
            "key dossier dupont/bilan annuel missing",
            &["dupont", "bilan"],
        );
        check("bilan annuel missing", &["bilan"]);
        for i in 0..MAX_PATHS {
            remember_path(&format!("/quxfill/{i}/{i}f"));
        }
        assert!(KNOWN.read().unwrap().paths.len() <= MAX_PATHS);
    }

    #[test]
    fn error_text_masks_parameters_but_keeps_the_diagnosis() {
        let err = AppError::Auth(
            coded("auth.password_rejected", "target refused wilfrid: 3 left")
                .with("user", "wilfrid")
                .with("role", "target"),
        );
        assert_eq!(
            redact(&error_text(&err)),
            "Auth code=auth.password_rejected target refused <masked>: 3 left"
        );
        assert_eq!(
            error_text(&AppError::Io(internal("disk full"))),
            "Io code=internal.unexpected disk full"
        );
    }

    #[test]
    fn detail_text_masks_the_parameters_of_the_causes() {
        let cause = coded("auth.password_rejected", "wilfrid refused").with("user", "wilfrid");
        let detail = coded("ssh_config.host_skipped", "Host bastion1 skipped")
            .with("name", "bastion1")
            .with_cause(cause);
        assert_eq!(
            detail_text(&detail),
            "code=ssh_config.host_skipped Host <masked> skipped: <masked> refused"
        );
    }
}
