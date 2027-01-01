//! Decryption of the rclone `crypt` format (<https://rclone.org/crypt/#file-formats>).
//!
//! Supports rclone's default settings: `filename_encryption = standard`,
//! `directory_name_encryption = true` and `filename_encoding = base32`.
//!
//! - keys: scrypt of the password, salted with `password2` or a constant of rclone;
//! - names: each path segment is PKCS#7 padded, encrypted with AES-256-EME and written in
//!   lowercase base32hex without padding;
//! - contents: a header (magic and 24-byte nonce), then blocks of 64 KiB sealed with NaCl
//!   secretbox (XSalsa20-Poly1305), the nonce being incremented after each block.

use aes::Aes256;
use aes::cipher::{BlockCipherDecrypt, BlockCipherEncrypt, KeyInit};
use data_encoding::BASE32HEX_NOPAD;
use poly1305::Poly1305;
use salsa20::XSalsa20;
use salsa20::cipher::{KeyIvInit, StreamCipher};

use crate::error::{AppError, coded, internal};

const MAGIC: &[u8; 8] = b"RCLONE\0\0";
const NONCE_SIZE: usize = 24;
/// Magic and nonce at the start of every encrypted file.
pub const HEADER_SIZE: usize = MAGIC.len() + NONCE_SIZE;
const TAG_SIZE: usize = 16;
/// Plaintext bytes per block; only the last block of a file may be shorter.
pub const BLOCK_DATA_SIZE: usize = 64 * 1024;
const BLOCK_SIZE: usize = TAG_SIZE + BLOCK_DATA_SIZE;
const AES_BLOCK: usize = 16;
/// EME is defined for at most 128 AES blocks.
const MAX_NAME_BYTES: usize = 128 * AES_BLOCK;

/// Salt rclone uses when no `password2` is set.
const DEFAULT_SALT: [u8; 16] = [
    0xA8, 0x0D, 0xF4, 0x3A, 0x8F, 0xBD, 0x03, 0x08, 0xA7, 0xCA, 0xB8, 0x3E, 0x58, 0x1F, 0x86, 0xB1,
];

pub type Nonce = [u8; NONCE_SIZE];

/// Size of the decrypted content of an encrypted file of `encrypted` bytes, `None` when no
/// encrypted file can have that size.
pub fn decrypted_size(encrypted: u64) -> Option<u64> {
    let body = encrypted.checked_sub(HEADER_SIZE as u64)?;
    let blocks = body / BLOCK_SIZE as u64;
    let rest = match body % BLOCK_SIZE as u64 {
        0 => 0,
        rest => rest.checked_sub(TAG_SIZE as u64).filter(|n| *n > 0)?,
    };
    Some(blocks * BLOCK_DATA_SIZE as u64 + rest)
}

/// Bytes to read from the start of a file to decrypt at least `plain` bytes of it.
pub fn encrypted_prefix_len(plain: usize) -> usize {
    HEADER_SIZE + plain.div_ceil(BLOCK_DATA_SIZE) * BLOCK_SIZE
}

/// Position in the encrypted file of the block starting at `plain_offset`, `None` when the
/// offset is not at the start of a block.
pub fn encrypted_offset(plain_offset: u64) -> Option<u64> {
    plain_offset
        .is_multiple_of(BLOCK_DATA_SIZE as u64)
        .then(|| HEADER_SIZE as u64 + plain_offset / BLOCK_DATA_SIZE as u64 * BLOCK_SIZE as u64)
}

/// Reads the nonce in the header of an encrypted file.
pub fn parse_header(header: &[u8]) -> Result<Nonce, AppError> {
    header
        .strip_prefix(MAGIC)
        .and_then(|rest| rest.first_chunk::<NONCE_SIZE>())
        .copied()
        .ok_or_else(|| {
            AppError::Config(coded(
                "crypt.not_encrypted",
                "Not a file encrypted by rclone (missing header)",
            ))
        })
}

fn corrupted() -> AppError {
    // Not `AppError::S3`, which transfers retry as a network failure.
    AppError::Config(coded(
        "crypt.decrypt_failed",
        "Cannot decrypt the content: wrong password, or damaged or truncated file",
    ))
}

/// Keys derived from the passwords of an rclone `crypt` remote.
pub struct Cipher {
    data_key: [u8; 32],
    name_cipher: Aes256,
    name_tweak: [u8; AES_BLOCK],
}

impl Cipher {
    /// Derives the keys. Takes a noticeable fraction of a second and 16 MiB: do not call it on
    /// an async worker thread.
    pub fn new(password: &str, salt: Option<&str>) -> Result<Self, AppError> {
        let salt = match salt.filter(|s| !s.is_empty()) {
            Some(salt) => salt.as_bytes(),
            None => &DEFAULT_SALT,
        };
        let params = scrypt::Params::new(14, 8, 1)
            .map_err(|e| AppError::Config(internal(format!("Invalid scrypt parameters: {e}"))))?;
        let mut key = [0u8; 80];
        scrypt::scrypt(password.as_bytes(), salt, &params, &mut key)
            .map_err(|e| AppError::Config(internal(format!("Key derivation failed: {e}"))))?;

        let mut data_key = [0u8; 32];
        data_key.copy_from_slice(&key[..32]);
        let mut name_key = [0u8; 32];
        name_key.copy_from_slice(&key[32..64]);
        let mut name_tweak = [0u8; AES_BLOCK];
        name_tweak.copy_from_slice(&key[64..]);
        Ok(Self {
            data_key,
            name_cipher: Aes256::new(&name_key.into()),
            name_tweak,
        })
    }

    /// Encrypts every segment of an explorer path, keeping its slashes.
    pub fn encrypt_path(&self, path: &str) -> Result<String, AppError> {
        let segments: Result<Vec<String>, AppError> = path
            .split('/')
            .map(|segment| {
                if segment.is_empty() {
                    Ok(String::new())
                } else {
                    self.encrypt_segment(segment)
                }
            })
            .collect();
        Ok(segments?.join("/"))
    }

    fn encrypt_segment(&self, name: &str) -> Result<String, AppError> {
        let mut data = name.as_bytes().to_vec();
        let padding = AES_BLOCK - data.len() % AES_BLOCK;
        data.resize(data.len() + padding, padding as u8);
        if data.len() > MAX_NAME_BYTES {
            return Err(AppError::InvalidPath(
                coded("crypt.name_too_long", "Name too long to be encrypted").with("name", name),
            ));
        }
        self.eme(&mut data, false);
        Ok(BASE32HEX_NOPAD.encode(&data).to_ascii_lowercase())
    }

    /// Decrypts one path segment; `None` when it was not encrypted with these keys, or hides a
    /// name that is not a plain file name.
    pub fn decrypt_segment(&self, name: &str) -> Option<String> {
        let mut data = BASE32HEX_NOPAD
            .decode(name.to_ascii_uppercase().as_bytes())
            .ok()?;
        if data.is_empty() || data.len() % AES_BLOCK != 0 || data.len() > MAX_NAME_BYTES {
            return None;
        }
        self.eme(&mut data, true);

        let padding = usize::from(*data.last()?);
        if !(1..=AES_BLOCK).contains(&padding) {
            return None;
        }
        let (text, pad) = data.split_at(data.len() - padding);
        if pad.iter().any(|b| usize::from(*b) != padding) {
            return None;
        }
        let text = std::str::from_utf8(text).ok()?;
        // Names become local paths when downloaded: refuse what could leave the folder.
        let safe = !text.is_empty() && text != "." && text != ".." && !text.contains(['/', '\0']);
        safe.then(|| text.to_string())
    }

    /// Decrypts a whole `/`-separated path; `None` when any segment cannot be decrypted.
    pub fn decrypt_path(&self, path: &str) -> Option<String> {
        let segments: Option<Vec<String>> =
            path.split('/').map(|s| self.decrypt_segment(s)).collect();
        Some(segments?.join("/"))
    }

    /// AES-EME (Halevi and Rogaway) over `data`, whose length is a multiple of 16.
    fn eme(&self, data: &mut [u8], decrypt: bool) {
        let aes = |block: &mut [u8; AES_BLOCK]| {
            let mut state = (*block).into();
            if decrypt {
                self.name_cipher.decrypt_block(&mut state);
            } else {
                self.name_cipher.encrypt_block(&mut state);
            }
            *block = state.into();
        };
        let (blocks, _) = data.as_chunks_mut::<AES_BLOCK>();

        // L masks: doublings of AES(0), always with the forward cipher.
        let mut zero = [0u8; AES_BLOCK].into();
        self.name_cipher.encrypt_block(&mut zero);
        let mut mask: [u8; AES_BLOCK] = zero.into();
        let masks: Vec<[u8; AES_BLOCK]> = blocks
            .iter()
            .map(|_| {
                mask = double(mask);
                mask
            })
            .collect();

        let mut mp = self.name_tweak;
        for (block, mask) in blocks.iter_mut().zip(&masks) {
            xor(block, mask);
            aes(block);
            xor(&mut mp, block);
        }

        let mut mc = mp;
        aes(&mut mc);
        let mut m = mp;
        xor(&mut m, &mc);

        let mut first = mc;
        xor(&mut first, &self.name_tweak);
        for block in blocks.iter_mut().skip(1) {
            m = double(m);
            xor(block, &m);
            xor(&mut first, block);
        }
        if let Some(block) = blocks.first_mut() {
            *block = first;
        }

        for (block, mask) in blocks.iter_mut().zip(&masks) {
            aes(block);
            xor(block, mask);
        }
    }

    /// Opens one sealed block (tag then ciphertext) and appends its plaintext to `out`.
    fn open_block(&self, nonce: &Nonce, sealed: &[u8], out: &mut Vec<u8>) -> Result<(), AppError> {
        let Some((tag, ciphertext)) = sealed
            .split_first_chunk::<TAG_SIZE>()
            .filter(|(_, ciphertext)| !ciphertext.is_empty())
        else {
            return Err(corrupted());
        };
        let mut stream = XSalsa20::new(&self.data_key.into(), &(*nonce).into());
        // The first 32 bytes of the key stream are the one-time Poly1305 key.
        let mut mac_key = [0u8; 32];
        stream.apply_keystream(&mut mac_key);
        let expected = Poly1305::new(&mac_key.into()).compute_unpadded(ciphertext);
        let difference = expected
            .iter()
            .zip(tag)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b));
        if difference != 0 {
            return Err(corrupted());
        }
        let start = out.len();
        out.extend_from_slice(ciphertext);
        stream.apply_keystream(&mut out[start..]);
        Ok(())
    }
}

/// Multiplication by 2 in GF(2^128), with EME's little-endian convention.
fn double(block: [u8; AES_BLOCK]) -> [u8; AES_BLOCK] {
    let value = u128::from_le_bytes(block);
    let reduction = if value >> 127 == 1 { 0x87 } else { 0 };
    ((value << 1) ^ reduction).to_le_bytes()
}

fn xor(target: &mut [u8; AES_BLOCK], other: &[u8; AES_BLOCK]) {
    for (t, o) in target.iter_mut().zip(other) {
        *t ^= o;
    }
}

/// Adds `n` to a nonce, a little-endian number.
fn advance_nonce(nonce: &mut Nonce, n: u64) {
    let mut carry = u128::from(n);
    for byte in nonce.iter_mut() {
        carry += u128::from(*byte);
        *byte = carry as u8;
        carry >>= 8;
    }
}

/// Decrypts the content of a file received in chunks of any size. Only authenticated
/// plaintext is ever returned.
pub struct Decryptor<'a> {
    cipher: &'a Cipher,
    /// Nonce of the next block; `None` until the header is received.
    nonce: Option<Nonce>,
    pending: Vec<u8>,
}

impl<'a> Decryptor<'a> {
    /// Decrypts a file from its first byte.
    pub fn new(cipher: &'a Cipher) -> Self {
        Self {
            cipher,
            nonce: None,
            pending: Vec::new(),
        }
    }

    /// Decrypts from the block at `plain_offset` (see [`encrypted_offset`]) of a file whose
    /// header holds `nonce`.
    pub fn resume(cipher: &'a Cipher, mut nonce: Nonce, plain_offset: u64) -> Self {
        advance_nonce(&mut nonce, plain_offset / BLOCK_DATA_SIZE as u64);
        Self {
            cipher,
            nonce: Some(nonce),
            pending: Vec::new(),
        }
    }

    /// Takes the next encrypted bytes and returns the plaintext of the blocks they complete.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<u8>, AppError> {
        self.pending.extend_from_slice(chunk);
        let mut consumed = 0;
        let mut nonce = match self.nonce {
            Some(nonce) => nonce,
            None if self.pending.len() < HEADER_SIZE => return Ok(Vec::new()),
            None => {
                consumed = HEADER_SIZE;
                parse_header(&self.pending)?
            }
        };
        let mut out = Vec::new();
        while let Some(sealed) = self.pending.get(consumed..consumed + BLOCK_SIZE) {
            self.cipher.open_block(&nonce, sealed, &mut out)?;
            advance_nonce(&mut nonce, 1);
            consumed += BLOCK_SIZE;
        }
        self.nonce = Some(nonce);
        self.pending.drain(..consumed);
        Ok(out)
    }

    /// Returns the plaintext of the last, shorter block once every byte was pushed.
    pub fn finish(self) -> Result<Vec<u8>, AppError> {
        let Some(nonce) = self.nonce else {
            parse_header(&self.pending)?;
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        if !self.pending.is_empty() {
            self.cipher.open_block(&nonce, &self.pending, &mut out)?;
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWORD: &str = "correct horse";
    const SALT: &str = "sel de mer";
    /// `printf 'Bonjour Orbit !\n' | rclone rcat`, without and with a `password2`.
    const HELLO: &str =
        "UkNMT05FAAAmLmWwtlxt1+0rEINVcKxLbH75y96OOH/OQA8Go5hPIc+/9Ie48Bg6suRd7YKgBUwaI9YRdwaLOQ==";
    const HELLO_SALTED: &str =
        "UkNMT05FAABG4HtiaS6zdLQ9ax8ajFLfx34Cu4xXvyxlO0Aa67pHEw8OygaMp+83gUh+ncQlguveVreA8cDc5w==";

    fn base64(text: &str) -> Vec<u8> {
        data_encoding::BASE64.decode(text.as_bytes()).unwrap()
    }

    /// Encrypts like rclone, for content too large to be a fixture.
    fn seal(cipher: &Cipher, mut nonce: Nonce, plain: &[u8]) -> Vec<u8> {
        let mut out = [MAGIC.as_slice(), nonce.as_slice()].concat();
        for block in plain.chunks(BLOCK_DATA_SIZE) {
            let mut stream = XSalsa20::new(&cipher.data_key.into(), &nonce.into());
            let mut mac_key = [0u8; 32];
            stream.apply_keystream(&mut mac_key);
            let mut data = block.to_vec();
            stream.apply_keystream(&mut data);
            out.extend_from_slice(&Poly1305::new(&mac_key.into()).compute_unpadded(&data));
            out.extend_from_slice(&data);
            advance_nonce(&mut nonce, 1);
        }
        out
    }

    fn open(mut decryptor: Decryptor, chunks: &[&[u8]]) -> Result<Vec<u8>, AppError> {
        let mut out = Vec::new();
        for chunk in chunks {
            out.extend(decryptor.push(chunk)?);
        }
        out.extend(decryptor.finish()?);
        Ok(out)
    }

    /// Names given by `rclone cryptdecode --reverse`.
    #[test]
    fn names_match_rclone() {
        let long = "a-name-long-enough-to-need-several-aes-blocks-in-eme-mode-0123456789.txt";
        for (salt, names) in [
            (
                None,
                [
                    (
                        "/upload/hello.txt",
                        "/imjecb6aulhuoeg3ktcmq1u4f0/csqompq3f0md781c3ngsvbh2ko",
                    ),
                    ("été 2024", "sl1bb4fkaedgucgpmg165r4gt0"),
                    (
                        "0123456789abcdef",
                        "vi5tuu66d9gcrbike3asef0togmifk1fngsqu38goaursbq67pp0",
                    ),
                    (
                        long,
                        "2v4u8oqklm86c5fg74nmv5fofh8bfllhqecjtbuaif4cnj166g9m4v45jtkhih8lka42gju4qot92ggbo3m7g1d31v1s1ee2mpoqbha06s7tshnq5g0cdk0atrqqr948",
                    ),
                ],
            ),
            (
                Some(SALT),
                [
                    (
                        "/upload/hello.txt",
                        "/g4cr5p7t1qo8v1lv8n65hprvcg/rg4aeod0cistd561n6p9hongi0",
                    ),
                    ("été 2024", "6kbodmi4fuh5r7uebtge7tgqhs"),
                    (
                        "0123456789abcdef",
                        "mscthrshul7q41f34osn7m6kvl57tbbhuvu21l0uuhof5uf3oju0",
                    ),
                    (
                        long,
                        "86gnicr4iaa01gr2tubp185orc7lecb0tgdbkegoog2tl9opambgborplp0jpcer55ka6cpf7aqg9npmveo903cclqgd7ag9su9s9g082mp05jb47ug830a4bv98ibio",
                    ),
                ],
            ),
        ] {
            let cipher = Cipher::new(PASSWORD, salt).unwrap();
            for (plain, encrypted) in names {
                assert_eq!(cipher.encrypt_path(plain).unwrap(), encrypted);
                let relative = encrypted.trim_start_matches('/');
                assert_eq!(
                    cipher.decrypt_path(relative).as_deref(),
                    Some(plain.trim_start_matches('/'))
                );
            }
        }
    }

    #[test]
    fn names_from_elsewhere_are_not_decrypted() {
        let cipher = Cipher::new(PASSWORD, None).unwrap();
        // Encrypted with other keys, not encrypted, empty, not whole AES blocks.
        for name in ["6kbodmi4fuh5r7uebtge7tgqhs", "stray.txt", "", "00"] {
            assert_eq!(cipher.decrypt_segment(name), None, "{name}");
        }
        // A download must not be able to leave its folder.
        for name in ["..", "."] {
            let encrypted = cipher.encrypt_segment(name).unwrap();
            assert_eq!(cipher.decrypt_segment(&encrypted), None, "{name}");
        }
        assert!(cipher.encrypt_path(&"x".repeat(MAX_NAME_BYTES)).is_err());
    }

    #[test]
    fn contents_match_rclone() {
        for (salt, file) in [(None, HELLO), (Some(SALT), HELLO_SALTED)] {
            let cipher = Cipher::new(PASSWORD, salt).unwrap();
            let plain = open(Decryptor::new(&cipher), &[&base64(file)]).unwrap();
            assert_eq!(plain, b"Bonjour Orbit !\n");
        }
        let other = Cipher::new(PASSWORD, None).unwrap();
        let err = open(Decryptor::new(&other), &[&base64(HELLO_SALTED)]).unwrap_err();
        assert_eq!(err.code(), "crypt.decrypt_failed");
    }

    #[test]
    fn blocks_are_decrypted_from_any_chunks_and_any_block() {
        let cipher = Cipher::new(PASSWORD, None).unwrap();
        // The nonce overflows into its next bytes at the second block.
        let mut nonce = [0xFF; NONCE_SIZE];
        nonce[3] = 0;
        let plain: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let sealed = seal(&cipher, nonce, &plain);
        assert_eq!(decrypted_size(sealed.len() as u64), Some(200_000));

        for size in [1000, 65_552, 70_001, sealed.len()] {
            let chunks: Vec<&[u8]> = sealed.chunks(size).collect();
            assert!(open(Decryptor::new(&cipher), &chunks).unwrap() == plain);
        }

        let offset = 2 * BLOCK_DATA_SIZE as u64;
        let start = encrypted_offset(offset).unwrap() as usize;
        let header = parse_header(&sealed).unwrap();
        let rest = open(
            Decryptor::resume(&cipher, header, offset),
            &[&sealed[start..]],
        );
        assert!(rest.unwrap() == plain[offset as usize..]);
    }

    #[test]
    fn altered_or_truncated_content_is_refused() {
        let cipher = Cipher::new(PASSWORD, None).unwrap();
        let sealed = seal(&cipher, [7; NONCE_SIZE], &[1; 70_000]);
        for position in [HEADER_SIZE, HEADER_SIZE + 500, sealed.len() - 1] {
            let mut altered = sealed.clone();
            altered[position] ^= 1;
            let err = open(Decryptor::new(&cipher), &[&altered]).unwrap_err();
            assert_eq!(err.code(), "crypt.decrypt_failed");
        }
        assert!(open(Decryptor::new(&cipher), &[&sealed[..sealed.len() - 1]]).is_err());
        for not_encrypted in [
            &b"plain text that is long enough to hold a header"[..],
            b"",
            b"RCLONE",
        ] {
            let err = open(Decryptor::new(&cipher), &[not_encrypted]).unwrap_err();
            assert_eq!(err.code(), "crypt.not_encrypted");
        }
    }

    #[test]
    fn sizes_follow_the_blocks() {
        for (encrypted, plain) in [
            (32, Some(0)),
            (49, Some(1)),
            (65_584, Some(65_536)),
            (65_601, Some(65_537)),
            (31, None),
            (48, None),
            (65_585, None),
        ] {
            assert_eq!(decrypted_size(encrypted), plain, "{encrypted}");
        }
        assert_eq!(encrypted_prefix_len(1), 65_584);
        assert_eq!(encrypted_prefix_len(65_536), 65_584);
        assert_eq!(encrypted_offset(65_536), Some(65_584));
        assert_eq!(encrypted_offset(65_537), None);
    }
}
