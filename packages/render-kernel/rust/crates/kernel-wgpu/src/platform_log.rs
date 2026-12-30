//! Platform diagnostic logging helper.
//!
//! On Android, standard `stderr` (`eprintln!`) is redirected to `/dev/null` by the OS,
//! silently swallowing Rust / `wgpu` validation and device-loss diagnostics. This module
//! routes diagnostic lines directly to Android `logcat` via `__android_log_write` while
//! preserving `eprintln!` on desktop, iOS, and WebAssembly targets.

/// Log severity mapped to Android `android_LogPriority` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

impl LogLevel {
    #[inline]
    pub const fn android_priority(self) -> i32 {
        match self {
            Self::Info => 4,  // ANDROID_LOG_INFO
            Self::Warn => 5,  // ANDROID_LOG_WARN
            Self::Error => 6, // ANDROID_LOG_ERROR
        }
    }
}

/// Conservative per-entry payload budget well below Android logd's 4068-byte ceiling.
pub const ANDROID_LOG_MAX_CHUNK_BYTES: usize = 3500;

/// Sanitizes NUL bytes and splits `message` into UTF-8-safe chunks of at most `max_bytes` bytes,
/// preferring newline boundaries so multi-line `wgpu` / `naga` diagnostics remain readable.
pub fn split_log_chunks(message: &str, max_bytes: usize) -> Vec<String> {
    let limit = max_bytes.max(1);
    let sanitized = if message.contains('\0') {
        message.replace('\0', " ")
    } else {
        message.to_owned()
    };
    if sanitized.is_empty() {
        return Vec::new();
    }
    if sanitized.len() <= limit {
        return vec![sanitized];
    }

    let mut chunks = Vec::new();
    let mut rest = sanitized.as_str();
    while !rest.is_empty() {
        if rest.len() <= limit {
            chunks.push(rest.to_owned());
            break;
        }
        let mut split_at = limit;
        while split_at > 0 && !rest.is_char_boundary(split_at) {
            split_at -= 1;
        }
        if split_at == 0 {
            // Single scalar value exceeds `limit`; emit it intact to avoid an infinite loop.
            split_at = rest.chars().next().map_or(rest.len(), char::len_utf8);
        }
        if let Some(nl) = rest[..split_at].rfind('\n') {
            if nl > 0 {
                chunks.push(rest[..nl].to_owned());
                rest = &rest[nl + 1..];
                continue;
            }
        }
        chunks.push(rest[..split_at].to_owned());
        rest = &rest[split_at..];
    }
    chunks
}

#[cfg(target_os = "android")]
mod android_imp {
    use super::{split_log_chunks, LogLevel, ANDROID_LOG_MAX_CHUNK_BYTES};
    use std::ffi::{c_char, c_int, CString};

    #[link(name = "log")]
    extern "C" {
        fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }

    pub fn emit(level: LogLevel, tag: &str, message: &str) {
        let clean_tag = if tag.is_empty() {
            "ForgeaxWgpu".to_owned()
        } else {
            tag.replace('\0', "")
        };
        let c_tag = CString::new(clean_tag).unwrap_or_else(|_| CString::new("ForgeaxWgpu").unwrap());
        let prio = level.android_priority() as c_int;
        for chunk in split_log_chunks(message, ANDROID_LOG_MAX_CHUNK_BYTES) {
            if let Ok(c_msg) = CString::new(chunk) {
                unsafe {
                    __android_log_write(prio, c_tag.as_ptr(), c_msg.as_ptr());
                }
            }
        }
    }
}

/// Emits a diagnostic line to Android `logcat` on Android targets, or to `stderr` elsewhere.
pub fn log_message(level: LogLevel, tag: &str, message: &str) {
    #[cfg(target_os = "android")]
    {
        android_imp::emit(level, tag, message);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (level, tag);
        eprintln!("{message}");
    }
}

#[inline]
pub fn log_info(tag: &str, message: &str) {
    log_message(LogLevel::Info, tag, message);
}

#[inline]
pub fn log_warn(tag: &str, message: &str) {
    log_message(LogLevel::Warn, tag, message);
}

#[inline]
pub fn log_error(tag: &str, message: &str) {
    log_message(LogLevel::Error, tag, message);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_priorities_match_ndk_log_constants() {
        assert_eq!(LogLevel::Info.android_priority(), 4);
        assert_eq!(LogLevel::Warn.android_priority(), 5);
        assert_eq!(LogLevel::Error.android_priority(), 6);
    }

    #[test]
    fn split_log_chunks_handles_empty_and_nul_sanitization() {
        assert!(split_log_chunks("", 64).is_empty());
        assert_eq!(
            split_log_chunks("wgpu\0error\0line", 64),
            vec!["wgpu error line".to_owned()]
        );
    }

    #[test]
    fn split_log_chunks_prefers_newline_boundaries_and_preserves_utf8() {
        let msg = "line1: ok\nline2: 错误信息\nline3: tail";
        let chunks = split_log_chunks(msg, 18);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(chunk.len() <= 18, "chunk exceeded limit: {chunk:?}");
            assert!(!chunk.contains('\0'));
        }
        assert_eq!(chunks[0], "line1: ok");

        // Tight limit across 3-byte UTF-8 CJK characters must never panic or corrupt UTF-8.
        let cjk = "阴影编译失败诊断";
        let cjk_chunks = split_log_chunks(cjk, 5);
        assert_eq!(cjk_chunks.concat(), cjk);
        assert!(cjk_chunks.iter().all(|c| c.len() <= 5));
    }
}
