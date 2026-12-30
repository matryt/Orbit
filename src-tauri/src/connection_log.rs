//! Structured connection-test logs.
//!
//! Each line carries a translation code (key `connection:logs.<code>` on the frontend) and its
//! parameters instead of a pre-rendered sentence, so the log console follows the UI language.
//! Failure lines embed the [`AppError`] itself and are translated like any other error.

use std::fmt;

use jiff::Timestamp;
use serde::Serialize;

use crate::error::{AppError, ErrorParams};
use crate::redact;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Ok,
    Warn,
    Error,
    /// Actionable advice for the user.
    Hint,
}

/// Host of the connection chain a line refers to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Target,
    Bastion,
}

impl Role {
    /// Identifier sent to the frontend, which translates it (`connection:roles.<id>`).
    pub fn id(self) -> &'static str {
        match self {
            Role::Target => "target",
            Role::Bastion => "bastion",
        }
    }
}

impl fmt::Display for Role {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.id())
    }
}

/// One line of a connection-test log, serialized as
/// `{ time, level, role?, code?, params?, error? }`.
#[derive(Debug, Clone, Serialize)]
pub struct LogLine {
    /// UTC time, `HH:MM:SS.mmm`.
    pub time: String,
    pub level: LogLevel,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<Role>,
    /// Translation key under `connection:logs`; absent on failure lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
    #[serde(skip_serializing_if = "ErrorParams::is_empty")]
    pub params: ErrorParams,
    /// The failure this line reports, translated through the `errors` namespace.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<AppError>,
}

impl LogLine {
    fn at(level: LogLevel, code: Option<&'static str>) -> Self {
        Self {
            time: Timestamp::now().strftime("%H:%M:%S%.3f").to_string(),
            level,
            role: None,
            code,
            params: ErrorParams::new(),
            error: None,
        }
    }

    pub fn info(code: &'static str) -> Self {
        Self::at(LogLevel::Info, Some(code))
    }

    pub fn ok(code: &'static str) -> Self {
        Self::at(LogLevel::Ok, Some(code))
    }

    pub fn warn(code: &'static str) -> Self {
        Self::at(LogLevel::Warn, Some(code))
    }

    pub fn hint(code: &'static str) -> Self {
        Self::at(LogLevel::Hint, Some(code))
    }

    /// A line that is not a failure by itself but reads as one (e.g. a rejected attempt).
    pub fn fail(code: &'static str) -> Self {
        Self::at(LogLevel::Error, Some(code))
    }

    /// A failure line reporting `err`.
    pub fn error(err: &AppError) -> Self {
        Self {
            error: Some(err.clone()),
            ..Self::at(LogLevel::Error, None)
        }
    }

    /// Adds an interpolation parameter.
    pub fn with(mut self, key: &'static str, value: impl ToString) -> Self {
        self.params.insert(key, value.to_string());
        self
    }

    pub fn role(mut self, role: Role) -> Self {
        self.role = Some(role);
        self
    }

    pub fn role_opt(mut self, role: Option<Role>) -> Self {
        self.role = role;
        self
    }
}

impl LogLine {
    /// Rendering for the log files: the values that identify a server or a user are left out.
    pub fn log_text(&self) -> String {
        let mut parts = Vec::new();
        if let Some(role) = self.role {
            parts.push(format!("[{role}]"));
        }
        if let Some(code) = self.code {
            parts.push(format!("code={code}"));
        }
        if let Some(err) = &self.error {
            parts.push(redact::error_text(err));
        }
        for (key, value) in &self.params {
            if redact::is_safe_param(key) {
                parts.push(format!("{key}={value}"));
            }
        }
        parts.join(" ")
    }
}

/// Untranslated rendering: `[time] [role] code {k=v, …}` or the error text.
impl fmt::Display for LogLine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}]", self.time)?;
        if let Some(role) = self.role {
            write!(f, " [{role}]")?;
        }
        if let Some(err) = &self.error {
            write!(f, " {err}")?;
        }
        if let Some(code) = self.code {
            write!(f, " {code}")?;
        }
        if !self.params.is_empty() {
            let params: Vec<String> = self
                .params
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect();
            write!(f, " {{{}}}", params.join(", "))?;
        }
        Ok(())
    }
}

/// Connection logs accumulated while a connection is being established.
pub type Logs = Vec<LogLine>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::coded;
    use crate::error::internal;
    use serde_json::json;

    #[test]
    fn coded_line_serializes_level_role_code_and_params() {
        let line = LogLine::ok("auth.password_accepted")
            .role(Role::Bastion)
            .with("user", "bob");
        let mut value = serde_json::to_value(&line).unwrap();
        assert!(value["time"].as_str().is_some_and(|t| t.len() == 12));
        value.as_object_mut().unwrap().remove("time");
        assert_eq!(
            value,
            json!({
                "level": "ok",
                "role": "bastion",
                "code": "auth.password_accepted",
                "params": { "user": "bob" }
            })
        );
    }

    #[test]
    fn error_line_embeds_the_structured_error() {
        let err = AppError::Auth(coded("auth.password_rejected", "bad").with("role", "target"));
        let mut value = serde_json::to_value(LogLine::error(&err)).unwrap();
        value.as_object_mut().unwrap().remove("time");
        assert_eq!(
            value,
            json!({
                "level": "error",
                "error": {
                    "type": "Auth",
                    "message": "bad",
                    "code": "auth.password_rejected",
                    "params": { "role": "target" }
                }
            })
        );
    }

    #[test]
    fn display_is_a_readable_technical_line() {
        let mut line = LogLine::info("tcp.connecting")
            .role(Role::Target)
            .with("addr", "h:22");
        line.time = "12:00:00.000".into();
        assert_eq!(
            line.to_string(),
            "[12:00:00.000] [target] tcp.connecting {addr=h:22}"
        );

        let mut line = LogLine::error(&AppError::Io(internal("boom")));
        line.time = "12:00:00.000".into();
        assert_eq!(line.to_string(), "[12:00:00.000] I/O error: boom");
    }

    #[test]
    fn log_text_leaves_identifying_values_out() {
        let line = LogLine::info("sftp.ssh_user")
            .role(Role::Bastion)
            .with("user", "bob")
            .with("count", 2);
        assert_eq!(line.log_text(), "[bastion] code=sftp.ssh_user count=2");
    }
}
