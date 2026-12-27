//! Private sidecar credential store. This module is never exposed as a WebView command.
//! The one-time importer handles older application formats through the original
//! runtime's safeStorage API. Only the versioned DPAPI format is accepted here.
use std::path::Path;

#[cfg(windows)]
mod windows {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::{ffi::c_void, ptr, slice};

    const ERROR: &str = "Windows 无法保护或恢复 Kude 凭据，请使用原本的 Windows 登录账号。";
    const PREFIX: &str = "dpapi:";
    const NO_UI: u32 = 0x1;
    const CONTEXT: &[u8] = b"AgentWorkspace.v1.local-credential";

    #[repr(C)]
    struct Blob {
        size: u32,
        bytes: *mut u8,
    }

    #[link(name = "Crypt32")]
    extern "system" {
        fn CryptProtectData(
            input: *const Blob,
            description: *const u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *const c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
        fn CryptUnprotectData(
            input: *const Blob,
            description: *mut *mut u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *const c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
    }

    #[link(name = "Kernel32")]
    extern "system" {
        fn LocalFree(handle: *mut c_void) -> *mut c_void;
    }

    fn transform(bytes: &[u8], protect: bool) -> Result<Vec<u8>, String> {
        if bytes.is_empty() || bytes.len() > 16384 {
            return Err(ERROR.into());
        }
        let input = Blob {
            size: bytes.len() as u32,
            bytes: bytes.as_ptr().cast_mut(),
        };
        let entropy = Blob {
            size: CONTEXT.len() as u32,
            bytes: CONTEXT.as_ptr().cast_mut(),
        };
        let mut output = Blob {
            size: 0,
            bytes: ptr::null_mut(),
        };
        // SAFETY: the two input buffers outlive the synchronous Win32 calls. The
        // OS owns the result until LocalFree. Never use LOCAL_MACHINE scope.
        unsafe {
            let ok = if protect {
                CryptProtectData(
                    &input,
                    ptr::null(),
                    &entropy,
                    ptr::null_mut(),
                    ptr::null(),
                    NO_UI,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    ptr::null_mut(),
                    &entropy,
                    ptr::null_mut(),
                    ptr::null(),
                    NO_UI,
                    &mut output,
                )
            };
            if ok == 0 || output.bytes.is_null() {
                return Err(ERROR.into());
            }
            let view = slice::from_raw_parts_mut(output.bytes, output.size as usize);
            let result = view.to_vec();
            for byte in view {
                ptr::write_volatile(byte, 0);
            }
            LocalFree(output.bytes.cast());
            Ok(result)
        }
    }

    pub(super) fn protect(text: &str) -> Result<String, String> {
        let bytes = transform(text.as_bytes(), true)?;
        Ok(format!("{}{}", PREFIX, STANDARD.encode(bytes)))
    }

    pub(super) fn recover(value: &str) -> Result<String, String> {
        if value.len() > 32768 {
            return Err(ERROR.into());
        }
        let encoded = value.strip_prefix(PREFIX).ok_or(ERROR)?;
        let sealed = STANDARD.decode(encoded).map_err(|_| ERROR)?;
        String::from_utf8(transform(&sealed, false)?).map_err(|_| ERROR.into())
    }
}

pub fn seal(value: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        windows::protect(value)
    }
    #[cfg(not(windows))]
    {
        let _ = value;
        Err("当前平台没有可用的系统凭据保护。".into())
    }
}

pub fn open(value: &str, _legacy_dir: &Path) -> Result<String, String> {
    #[cfg(windows)]
    {
        windows::recover(value)
    }
    #[cfg(not(windows))]
    {
        let _ = value;
        Err("当前平台没有可用的系统凭据保护。".into())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn protected_strings_round_trip_without_plaintext_fallback() {
        let sample = "隔离验证 - local credential";
        let protected = seal(sample).unwrap();
        assert!(protected.starts_with("dpapi:"));
        assert!(!protected.contains(sample));
        assert!(open(sample, Path::new(".")).is_err());
        assert!(open("dpapi:ZmFrZQ==", Path::new(".")).is_err());
        assert_eq!(open(&protected, Path::new(".")).unwrap(), sample);
    }
}
