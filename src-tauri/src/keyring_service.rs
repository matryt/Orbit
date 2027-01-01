use crate::error::{AppError, coded, internal};
use keyring::Entry;

const SERVICE_NAME: &str = "com.orbit.app";

/// Longest keyring account name accepted (profile IDs are short generated identifiers).
const MAX_SECRET_ID_LEN: usize = 128;

/// Suffixes of the secondary secrets stored next to a profile's main secret.
const SECRET_SUFFIXES: [&str; 4] = [":bastion", ":proxy", ":crypt", ":crypt-salt"];

/// Checks a keyring account name received over IPC: `<profile id>` or `<profile id>:bastion` /
/// `<profile id>:proxy` / `<profile id>:crypt` / `<profile id>:crypt-salt`, where the profile ID has no `:` (so `a:bastion` can never be confused
/// with the bastion secret of profile `a`) and no control characters.
pub fn validate_secret_id(secret_id: &str) -> Result<(), AppError> {
    let profile_id = SECRET_SUFFIXES
        .iter()
        .find_map(|suffix| secret_id.strip_suffix(suffix))
        .unwrap_or(secret_id);
    let valid = !profile_id.trim().is_empty()
        && secret_id.len() <= MAX_SECRET_ID_LEN
        && !profile_id.contains(':')
        && !secret_id.chars().any(char::is_control);
    if valid {
        Ok(())
    } else {
        Err(AppError::Keyring(internal(format!(
            "Invalid secret id: {secret_id:?}"
        ))))
    }
}

/// OS keychain failure: translated generically, the raw error is kept as detail.
fn keyring_error(e: keyring::Error) -> AppError {
    let detail = e.to_string();
    // Linux has no built-in keychain: secrets go through the Secret Service D-Bus API, which
    // needs a running provider (GNOME Keyring, KWallet, KeePassXC...). Say so when it fails.
    #[cfg(target_os = "linux")]
    let message = coded("keyring.unavailable_linux", detail.clone());
    #[cfg(not(target_os = "linux"))]
    let message = coded("keyring.unavailable", detail.clone());
    AppError::Keyring(message.with("detail", detail))
}

pub struct KeyringService;

impl KeyringService {
    fn entry(secret_id: &str) -> Result<Entry, AppError> {
        validate_secret_id(secret_id)?;
        Entry::new(SERVICE_NAME, secret_id).map_err(keyring_error)
    }

    pub fn save_secret(profile_id: &str, secret: &str) -> Result<(), AppError> {
        Self::entry(profile_id)?
            .set_password(secret)
            .map_err(keyring_error)?;
        Ok(())
    }

    pub fn get_secret(profile_id: &str) -> Result<Option<String>, AppError> {
        match Self::entry(profile_id)?.get_password() {
            Ok(pwd) => Ok(Some(pwd)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keyring_error(e)),
        }
    }

    pub fn delete_secret(profile_id: &str) -> Result<(), AppError> {
        match Self::entry(profile_id)?.delete_credential() {
            Ok(_) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(keyring_error(e)),
        }
    }

    /// Copies a secret from `from_id` to `to_id` inside the OS keyring without exposing it to the
    /// webview. Returns `true` if a secret existed and was copied.
    pub fn copy_secret(from_id: &str, to_id: &str) -> Result<bool, AppError> {
        validate_secret_id(from_id)?;
        validate_secret_id(to_id)?;
        if from_id == to_id {
            return Ok(Self::get_secret(from_id)?.is_some());
        }
        match Self::get_secret(from_id)? {
            Some(secret) => {
                Self::save_secret(to_id, &secret)?;
                Ok(true)
            }
            None => Ok(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The OS keyring itself is not exercised here (no mock store in `keyring` v4 and no
    // keychain on CI runners): these tests cover what reaches it.

    #[test]
    fn test_validate_secret_id_accepts_orbit_ids() {
        for id in [
            "prof-1733000000000",
            "prof-1733000000000:bastion",
            "prof-1733000000000:proxy",
            "prof-1733000000000:crypt",
            "prof-1733000000000:crypt-salt",
            "ssh_web-01",
            "test-1733000000000",
            "legacy id with spaces",
        ] {
            assert!(validate_secret_id(id).is_ok(), "{id:?} should be accepted");
        }
    }

    #[test]
    fn test_validate_secret_id_rejects_ambiguous_or_malformed_ids() {
        let too_long = "p".repeat(MAX_SECRET_ID_LEN + 1);
        for id in [
            "",
            "   ",
            ":bastion",
            ":proxy",
            "prod:bastion:bastion",
            "prod:x",
            "a:b:proxy",
            "prof\n1",
            "prof\u{0}",
            too_long.as_str(),
        ] {
            assert!(validate_secret_id(id).is_err(), "{id:?} should be rejected");
        }
    }

    #[test]
    fn test_keyring_service_refuses_invalid_ids_before_touching_the_keyring() {
        assert!(matches!(
            KeyringService::get_secret("a:b:bastion"),
            Err(AppError::Keyring(_))
        ));
        assert!(KeyringService::save_secret("", "secret").is_err());
        assert!(KeyringService::delete_secret("x:y").is_err());
        assert!(KeyringService::copy_secret("a:b:bastion", "prof-2").is_err());
        assert!(KeyringService::copy_secret("prof-1", "a:b:proxy").is_err());
    }
}
