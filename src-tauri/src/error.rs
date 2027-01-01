use std::collections::BTreeMap;
use std::fmt;

use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};
use thiserror::Error;

/// Named values interpolated into the translated message of a coded error.
pub type ErrorParams = BTreeMap<&'static str, String>;

/// Payload of every [`AppError`] variant, also used alone for warnings and status notes.
///
/// `code` identifies the user-facing message the frontend translates (key `errors:<code>`)
/// with `params`; `message` is the technical text in English, for logs and as a fallback.
///
/// There is deliberately no conversion from a plain string: a message without a code could not
/// be translated. Use [`coded`], or [`internal`] for failures users are not expected to meet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErrorDetail {
    pub code: &'static str,
    pub params: ErrorParams,
    pub message: String,
    /// Underlying error; the frontend shows its translation as the `detail` parameter.
    pub cause: Option<Box<ErrorDetail>>,
}

impl ErrorDetail {
    /// Adds an interpolation parameter for the translated message.
    pub fn with(mut self, key: &'static str, value: impl ToString) -> Self {
        self.params.insert(key, value.to_string());
        self
    }

    /// Sets the underlying error, whose translation fills the `detail` parameter.
    pub fn with_cause(self, cause: impl Into<ErrorDetail>) -> Self {
        let cause = cause.into();
        let mut detail = self.with("detail", &cause.message);
        detail.message = format!("{}: {}", detail.message, cause.message);
        detail.cause = Some(Box::new(cause));
        detail
    }

    fn serialize_fields<M: SerializeMap>(&self, map: &mut M) -> Result<(), M::Error> {
        map.serialize_entry("message", &self.message)?;
        map.serialize_entry("code", self.code)?;
        if !self.params.is_empty() {
            map.serialize_entry("params", &self.params)?;
        }
        if let Some(cause) = &self.cause {
            map.serialize_entry("cause", cause)?;
        }
        Ok(())
    }
}

/// Serialized as `{ message, code, params?, cause? }`.
impl Serialize for ErrorDetail {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        self.serialize_fields(&mut map)?;
        map.end()
    }
}

impl fmt::Display for ErrorDetail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<&AppError> for ErrorDetail {
    fn from(err: &AppError) -> Self {
        err.detail().clone()
    }
}

impl From<AppError> for ErrorDetail {
    fn from(err: AppError) -> Self {
        err.detail().clone()
    }
}

/// A translated error; `message` is its technical text, in English.
pub fn coded(code: &'static str, message: impl Into<String>) -> ErrorDetail {
    ErrorDetail {
        code,
        params: ErrorParams::new(),
        message: message.into(),
        cause: None,
    }
}

/// A failure users are not expected to meet: shown as "unexpected error" with the English
/// technical `message` as detail.
pub fn internal(message: impl Into<String>) -> ErrorDetail {
    let message = message.into();
    coded("internal.unexpected", message.clone()).with("detail", message)
}

macro_rules! app_error {
    ($($(#[$doc:meta])* $variant:ident => $display:literal),+ $(,)?) => {
        #[derive(Error, Debug, Clone)]
        pub enum AppError {
            $(
                $(#[$doc])*
                #[error($display, .0)]
                $variant(ErrorDetail),
            )+
        }

        impl AppError {
            /// Variant name, sent to the frontend as `type`.
            pub fn kind(&self) -> &'static str {
                match self {
                    $(AppError::$variant(_) => stringify!($variant),)+
                }
            }

            pub fn detail(&self) -> &ErrorDetail {
                match self {
                    $(AppError::$variant(detail) => detail,)+
                }
            }

            /// Same error with its detail changed by `f`.
            pub fn map_detail(self, f: impl FnOnce(ErrorDetail) -> ErrorDetail) -> Self {
                match self {
                    $(AppError::$variant(detail) => AppError::$variant(f(detail)),)+
                }
            }
        }
    };
}

app_error! {
    PermissionDenied => "Permission denied: {}",
    Io => "I/O error: {}",
    Config => "Configuration error: {}",
    Sftp => "SFTP error: {}",
    Ssh => "SSH error: {}",
    Auth => "Authentication error: {}",
    Keyring => "Keyring error: {}",
    NotConnected => "Not connected: {}",
    Cancelled => "Cancelled: {}",
    NotFound => "File not found: {}",
    InvalidPath => "Invalid path: {}",
    Transfer => "Transfer error: {}",
    S3 => "S3 error: {}",
    Kubernetes => "Kubernetes error: {}",
}

impl AppError {
    pub fn code(&self) -> &'static str {
        self.detail().code
    }

    /// The technical message, without the variant prefix added by `Display`.
    pub fn message(&self) -> &str {
        &self.detail().message
    }
}

/// Serialized as `{ type, message, code, params?, cause? }`.
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("type", self.kind())?;
        self.detail().serialize_fields(&mut map)?;
        map.end()
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        AppError::Io(coded("io.failed", err.to_string()).with("detail", err))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn internal_error_has_a_translatable_frame() {
        let err = AppError::Io(internal("disk full"));
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            json!({
                "type": "Io",
                "message": "disk full",
                "code": "internal.unexpected",
                "params": { "detail": "disk full" }
            })
        );
    }

    #[test]
    fn cause_is_serialized_with_its_own_code() {
        let cause = AppError::Config(coded("a.b", "empty host"));
        let detail = coded("x.y", "Host skipped").with_cause(cause);
        assert_eq!(
            serde_json::to_value(&detail).unwrap(),
            json!({
                "message": "Host skipped: empty host",
                "code": "x.y",
                "params": { "detail": "empty host" },
                "cause": { "message": "empty host", "code": "a.b" }
            })
        );
    }

    #[test]
    fn coded_error_serializes_code_and_params() {
        let err = AppError::Auth(
            coded("auth.password_rejected", "bad password").with("target", "srv:22"),
        );
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            json!({
                "type": "Auth",
                "message": "bad password",
                "code": "auth.password_rejected",
                "params": { "target": "srv:22" }
            })
        );
    }

    #[test]
    fn coded_error_without_params_omits_params() {
        let err = AppError::NotConnected(coded("session.not_connected", "no session"));
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            json!({ "type": "NotConnected", "message": "no session", "code": "session.not_connected" })
        );
    }

    #[test]
    fn display_keeps_the_variant_prefix() {
        let err = AppError::Sftp(coded("x.y", "boom"));
        assert_eq!(err.to_string(), "SFTP error: boom");
        assert_eq!(err.message(), "boom");
        assert_eq!(err.kind(), "Sftp");
        assert_eq!(err.code(), "x.y");
    }
}
