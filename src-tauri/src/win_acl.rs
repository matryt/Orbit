//! Droits d'accès des fichiers sous Windows.

use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT, SET_ACCESS, SetEntriesInAclW,
    SetNamedSecurityInfoW, TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, GetTokenInformation, NO_INHERITANCE,
    PROTECTED_DACL_SECURITY_INFORMATION, SUB_CONTAINERS_AND_OBJECTS_INHERIT, TOKEN_QUERY,
    TOKEN_USER, TokenUser,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const GENERIC_ALL: u32 = 0x1000_0000;

/// Remplace la DACL de `path` par une seule entrée « contrôle total » pour l'utilisateur
/// courant, sans hériter de celles du dossier parent.
///
/// OpenSSH pour Windows refuse une clé privée que d'autres comptes peuvent lire : hériter des
/// ACL du profil ne suffit pas quand celles-ci accordent l'accès à un administrateur nommé
/// (postes gérés). `inherit` propage l'entrée aux fichiers créés ensuite dans un dossier.
pub fn restrict_to_current_user(path: &Path, inherit: bool) -> std::io::Result<()> {
    let user = current_user_token_info()?;
    // SAFETY: `user` est un tampon `TOKEN_USER` rempli par `GetTokenInformation` et aligné.
    let sid = unsafe { (*(user.as_ptr() as *const TOKEN_USER)).User.Sid };

    let access = EXPLICIT_ACCESS_W {
        grfAccessPermissions: GENERIC_ALL,
        grfAccessMode: SET_ACCESS,
        grfInheritance: if inherit {
            SUB_CONTAINERS_AND_OBJECTS_INHERIT
        } else {
            NO_INHERITANCE
        },
        Trustee: TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: sid as *mut u16,
        },
    };
    let mut acl: *mut ACL = std::ptr::null_mut();
    // SAFETY: une entrée valide, pas d'ACL de départ ; `acl` reçoit une ACL à libérer par
    // `LocalFree`.
    let status = unsafe { SetEntriesInAclW(1, &access, std::ptr::null(), &mut acl) };
    if status != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(status as i32));
    }

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: chemin terminé par un zéro ; `acl` est valide jusqu'au `LocalFree` qui suit.
    let status = unsafe {
        SetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            acl,
            std::ptr::null(),
        )
    };
    // SAFETY: `acl` a été alloué par `SetEntriesInAclW`.
    unsafe { LocalFree(acl as _) };
    if status != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(status as i32));
    }
    Ok(())
}

/// Lit le `TOKEN_USER` du processus courant, dans un tampon aligné sur 8 octets.
fn current_user_token_info() -> std::io::Result<Vec<u64>> {
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: `GetCurrentProcess` renvoie un pseudo-handle ; `token` reçoit un handle à fermer.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let result = (|| {
        let mut len = 0u32;
        // SAFETY: premier appel sans tampon pour obtenir la taille nécessaire.
        unsafe { GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len) };
        if len == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut buf = vec![0u64; (len as usize).div_ceil(8)];
        // SAFETY: `buf` fait au moins `len` octets.
        if unsafe { GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len) }
            == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(buf)
    })();
    // SAFETY: `token` a été ouvert par `OpenProcessToken`.
    unsafe { CloseHandle(token) };
    result
}
