use std::collections::BTreeMap;
use std::fmt;

use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};
use thiserror::Error;

/// Named values interpolated into the translated message of a coded error.
pub type ErrorParams = BTreeMap<&'static str, String>;

/// Payload of every [`AppError`] variant.
///
/// `code` identifies a user-facing message the frontend translates (key `errors:<code>`)
/// with `params`; `message` is the raw technical text, shown when there is no code or no
/// translation for it. Uncoded errors are built from a plain string (`"…".into()`).
#[derive(Debug, Clone, Default)]
pub struct ErrorDetail {
    pub code: Option<&'static str>,
    pub params: ErrorParams,
    pub message: String,
}

impl ErrorDetail {
    /// A coded error; `message` is the technical fallback (also used in logs).
    pub fn coded(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code),
            params: ErrorParams::new(),
            message: message.into(),
        }
    }

    /// Adds an interpolation parameter for the translated message.
    pub fn with(mut self, key: &'static str, value: impl ToString) -> Self {
        self.params.insert(key, value.to_string());
        self
    }
}

impl fmt::Display for ErrorDetail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for ErrorDetail {
    fn from(message: String) -> Self {
        Self {
            message,
            ..Self::default()
        }
    }
}

impl From<&str> for ErrorDetail {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

/// Shorthand for [`ErrorDetail::coded`].
pub fn coded(code: &'static str, message: impl Into<String>) -> ErrorDetail {
    ErrorDetail::coded(code, message)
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
    pub fn code(&self) -> Option<&'static str> {
        self.detail().code
    }

    /// The technical message, without the variant prefix added by `Display`.
    pub fn message(&self) -> &str {
        &self.detail().message
    }
}

/// Serialized as `{ type, message, code?, params? }`.
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let detail = self.detail();
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("type", self.kind())?;
        map.serialize_entry("message", &detail.message)?;
        if let Some(code) = detail.code {
            map.serialize_entry("code", code)?;
            if !detail.params.is_empty() {
                map.serialize_entry("params", &detail.params)?;
            }
        }
        map.end()
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        AppError::Io(err.to_string().into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn uncoded_error_serializes_type_and_message_only() {
        let err = AppError::Io("disk full".into());
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            json!({ "type": "Io", "message": "disk full" })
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
        assert_eq!(err.code(), Some("x.y"));
    }
}
