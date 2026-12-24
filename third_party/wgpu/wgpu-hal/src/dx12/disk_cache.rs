//! Persistent on-disk DXIL / DXBC shader bytecode cache for the DX12 backend.
//!
//! Caches compiled shader bytecode keyed by a strong SHA-256 hash of the cache format
//! version, compiler identity/version, shader model, shader stage, entry point,
//! compilation flags, and full HLSL source. Writes are atomic via temporary file +
//! rename, and reads validate header magic, format version, payload length, and
//! payload SHA-256 checksum, silently falling back to recompilation on any corruption
//! or I/O error.

use alloc::{format, string::String, vec::Vec};
use core::sync::atomic::{AtomicU64, Ordering};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) const CACHE_FORMAT_VERSION: u32 = 1;
const CACHE_MAGIC: [u8; 8] = *b"FXDXIL01";
const HEADER_LEN: usize = 8 + 4 + 4 + 32; // magic + format_version + payload_len + payload_sha256
const MAX_CACHED_BYTECODE_BYTES: usize = 32 * 1024 * 1024;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Inputs that uniquely determine the compiled DXIL / DXBC shader output.
#[derive(Debug)]
pub(super) struct DiskCacheKeyInput<'a> {
    pub(super) format_version: u32,
    pub(super) compiler_kind: &'a str,
    pub(super) compiler_version: (u32, u32),
    pub(super) shader_model: &'a str,
    pub(super) stage: &'a str,
    pub(super) entry_point: &'a str,
    pub(super) compile_args: &'a [&'a str],
    pub(super) hlsl_source: &'a str,
}

impl<'a> DiskCacheKeyInput<'a> {
    pub(super) fn compute_hash(&self) -> [u8; 32] {
        let mut h = Sha256::new();
        h.update(&CACHE_MAGIC);
        h.update(&self.format_version.to_le_bytes());
        update_len_prefixed(&mut h, self.compiler_kind.as_bytes());
        h.update(&self.compiler_version.0.to_le_bytes());
        h.update(&self.compiler_version.1.to_le_bytes());
        update_len_prefixed(&mut h, self.shader_model.as_bytes());
        update_len_prefixed(&mut h, self.stage.as_bytes());
        update_len_prefixed(&mut h, self.entry_point.as_bytes());
        h.update(&(self.compile_args.len() as u32).to_le_bytes());
        for arg in self.compile_args {
            update_len_prefixed(&mut h, arg.as_bytes());
        }
        update_len_prefixed(&mut h, self.hlsl_source.as_bytes());
        h.finalize()
    }
}

fn update_len_prefixed(h: &mut Sha256, bytes: &[u8]) {
    h.update(&(bytes.len() as u64).to_le_bytes());
    h.update(bytes);
}

/// Persistent disk cache storing validated DXIL / DXBC bytecode entries.
#[derive(Debug)]
pub(super) struct DiskShaderCache {
    root: Option<PathBuf>,
    hits: AtomicU64,
    misses: AtomicU64,
    writes: AtomicU64,
    corrupt_fallbacks: AtomicU64,
}

impl DiskShaderCache {
    /// Creates a disk cache configured from the process environment:
    /// - `FORGEAX_DXIL_CACHE=0` (or `false`/`off`/`no`) disables caching.
    /// - `FORGEAX_DXIL_CACHE_DIR` overrides the cache root directory.
    /// - Otherwise defaults to `%LOCALAPPDATA%/ForgeaX/dxil-cache`.
    pub(super) fn from_env() -> Self {
        let root = resolve_cache_dir_with(
            std::env::var("FORGEAX_DXIL_CACHE").ok().as_deref(),
            std::env::var("FORGEAX_DXIL_CACHE_DIR").ok().as_deref(),
            std::env::var("LOCALAPPDATA").ok().as_deref(),
        );
        Self::new(root)
    }

    pub(super) fn new(root: Option<PathBuf>) -> Self {
        Self {
            root,
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
            writes: AtomicU64::new(0),
            corrupt_fallbacks: AtomicU64::new(0),
        }
    }

    pub(super) fn is_enabled(&self) -> bool {
        self.root.is_some()
    }

    /// Reads and validates a cached bytecode entry. Returns `None` on miss, I/O error,
    /// or integrity mismatch (silently removing any corrupt entry).
    pub(super) fn get(&self, key_hash: &[u8; 32]) -> Option<Vec<u8>> {
        let root = self.root.as_ref()?;
        let path = entry_path(root, key_hash);
        let raw = match fs::read(&path) {
            Ok(data) => data,
            Err(_) => {
                self.misses.fetch_add(1, Ordering::Relaxed);
                return None;
            }
        };
        match decode_and_verify(&raw) {
            Some(payload) => {
                self.hits.fetch_add(1, Ordering::Relaxed);
                Some(payload)
            }
            None => {
                self.corrupt_fallbacks.fetch_add(1, Ordering::Relaxed);
                self.misses.fetch_add(1, Ordering::Relaxed);
                let _ = fs::remove_file(&path);
                None
            }
        }
    }

    /// Atomically writes a compiled bytecode entry to disk. Any I/O errors are ignored
    /// so caching never breaks shader compilation.
    pub(super) fn put(&self, key_hash: &[u8; 32], bytecode: &[u8]) {
        let Some(root) = self.root.as_ref() else {
            return;
        };
        if bytecode.is_empty() || bytecode.len() > MAX_CACHED_BYTECODE_BYTES {
            return;
        }
        let final_path = entry_path(root, key_hash);
        let Some(parent) = final_path.parent() else {
            return;
        };
        if fs::create_dir_all(parent).is_err() {
            return;
        }
        let encoded = encode_entry(bytecode);
        let pid = std::process::id();
        let tid = current_thread_tag();
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let hex = encode_hex(key_hash);
        let tmp_path = parent.join(format!("{hex}.tmp.{pid}.{tid}.{seq}"));
        if fs::write(&tmp_path, &encoded).is_err() {
            let _ = fs::remove_file(&tmp_path);
            return;
        }
        match fs::rename(&tmp_path, &final_path) {
            Ok(()) => {
                self.writes.fetch_add(1, Ordering::Relaxed);
            }
            Err(_) => {
                // On Windows, `rename` fails if another process/thread concurrently
                // materialized the exact same entry. Clean up our temp file cleanly.
                let _ = fs::remove_file(&tmp_path);
            }
        }
    }

    #[allow(dead_code)]
    pub(super) fn stats(&self) -> (u64, u64, u64, u64) {
        (
            self.hits.load(Ordering::Relaxed),
            self.misses.load(Ordering::Relaxed),
            self.writes.load(Ordering::Relaxed),
            self.corrupt_fallbacks.load(Ordering::Relaxed),
        )
    }
}

fn resolve_cache_dir_with(
    toggle: Option<&str>,
    dir_override: Option<&str>,
    local_app_data: Option<&str>,
) -> Option<PathBuf> {
    if let Some(val) = toggle {
        let trimmed = val.trim();
        if trimmed.eq_ignore_ascii_case("0")
            || trimmed.eq_ignore_ascii_case("false")
            || trimmed.eq_ignore_ascii_case("off")
            || trimmed.eq_ignore_ascii_case("no")
        {
            return None;
        }
    }
    if let Some(dir) = dir_override {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Some(base) = local_app_data {
        let trimmed = base.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("ForgeaX").join("dxil-cache"));
        }
    }
    None
}

fn entry_path(root: &Path, key_hash: &[u8; 32]) -> PathBuf {
    let hex = encode_hex(key_hash);
    let shard = &hex[0..2];
    root.join(shard).join(format!("{hex}.dxil"))
}

fn encode_entry(bytecode: &[u8]) -> Vec<u8> {
    let digest = Sha256::digest(bytecode);
    let mut out = Vec::with_capacity(HEADER_LEN + bytecode.len());
    out.extend_from_slice(&CACHE_MAGIC);
    out.extend_from_slice(&CACHE_FORMAT_VERSION.to_le_bytes());
    out.extend_from_slice(&(bytecode.len() as u32).to_le_bytes());
    out.extend_from_slice(&digest);
    out.extend_from_slice(bytecode);
    out
}

fn decode_and_verify(raw: &[u8]) -> Option<Vec<u8>> {
    if raw.len() < HEADER_LEN {
        return None;
    }
    if raw[0..8] != CACHE_MAGIC {
        return None;
    }
    let version = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]);
    if version != CACHE_FORMAT_VERSION {
        return None;
    }
    let payload_len = u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]) as usize;
    if payload_len == 0 || payload_len > MAX_CACHED_BYTECODE_BYTES {
        return None;
    }
    if raw.len() != HEADER_LEN.checked_add(payload_len)? {
        return None;
    }
    let expected_digest = &raw[16..48];
    let payload = &raw[48..];
    let actual_digest = Sha256::digest(payload);
    if actual_digest.as_slice() != expected_digest {
        return None;
    }
    Some(payload.to_vec())
}

fn current_thread_tag() -> u64 {
    use core::hash::{Hash as _, Hasher as _};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::thread::current().id().hash(&mut hasher);
    hasher.finish()
}

fn encode_hex(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(64);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

/// Compact, zero-dependency RFC 6234 SHA-256 implementation.
struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buffer_len: usize,
    total_bits: u64,
}

impl Sha256 {
    const H0: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: Self::H0,
            buffer: [0u8; 64],
            buffer_len: 0,
            total_bits: 0,
        }
    }

    fn digest(data: &[u8]) -> [u8; 32] {
        let mut h = Self::new();
        h.update(data);
        h.finalize()
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bits = self.total_bits.wrapping_add((data.len() as u64) << 3);
        if self.buffer_len > 0 {
            let take = (64 - self.buffer_len).min(data.len());
            self.buffer[self.buffer_len..self.buffer_len + take].copy_from_slice(&data[..take]);
            self.buffer_len += take;
            data = &data[take..];
            if self.buffer_len == 64 {
                let block = self.buffer;
                self.compress(&block);
                self.buffer_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buffer_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let total_bits = self.total_bits;
        self.buffer[self.buffer_len] = 0x80;
        self.buffer_len += 1;
        if self.buffer_len > 56 {
            for b in &mut self.buffer[self.buffer_len..64] {
                *b = 0;
            }
            let block = self.buffer;
            self.compress(&block);
            self.buffer_len = 0;
        }
        for b in &mut self.buffer[self.buffer_len..56] {
            *b = 0;
        }
        self.buffer[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buffer;
        self.compress(&block);

        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for (i, &word) in w.iter().enumerate() {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(word);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_cache_dir(tag: &str) -> PathBuf {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "wgpu-dxil-cache-test-{tag}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn sample_key<'a>(source: &'a str, compile_args: &'a [&'a str]) -> DiskCacheKeyInput<'a> {
        DiskCacheKeyInput {
            format_version: CACHE_FORMAT_VERSION,
            compiler_kind: "dxc-dynamic",
            compiler_version: (1, 8),
            shader_model: "6_7",
            stage: "ps",
            entry_point: "fs_main",
            compile_args,
            hlsl_source: source,
        }
    }

    #[test]
    fn sha256_matches_nist_abc_vector() {
        let digest = Sha256::digest(b"abc");
        assert_eq!(
            encode_hex(&digest),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn disk_cache_miss_put_hit_roundtrip() {
        let dir = temp_cache_dir("roundtrip");
        let cache = DiskShaderCache::new(Some(dir.clone()));
        assert!(cache.is_enabled());

        let args = ["-HV", "2018", "-no-warnings", "-Ges"];
        let key = sample_key("float4 fs_main() : SV_Target { return 1.0; }", &args).compute_hash();
        let payload = b"DXBC\x01\x02\x03\x04fake-dxil-bytecode-payload";

        assert!(cache.get(&key).is_none());
        cache.put(&key, payload);
        let loaded = cache.get(&key).expect("cached entry should hit");
        assert_eq!(loaded.as_slice(), payload);
        assert_eq!(cache.stats(), (1, 1, 1, 0));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_cache_corrupted_entries_fall_back_silently() {
        let dir = temp_cache_dir("corrupt");
        let cache = DiskShaderCache::new(Some(dir.clone()));
        let args = ["-HV", "2018"];
        let key = sample_key("float4 fs_main() : SV_Target { return 0.5; }", &args).compute_hash();
        let payload = b"DXBC-valid-payload-1234567890";

        // 1. Flip a byte in payload -> checksum mismatch -> None + auto-cleanup
        cache.put(&key, payload);
        let path = entry_path(&dir, &key);
        let mut raw = fs::read(&path).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xFF;
        fs::write(&path, &raw).unwrap();
        assert!(cache.get(&key).is_none());
        assert!(!path.exists(), "corrupt cache entry should be removed");

        // 2. Corrupt magic header -> None
        cache.put(&key, payload);
        let mut raw = fs::read(&path).unwrap();
        raw[0] = b'X';
        fs::write(&path, &raw).unwrap();
        assert!(cache.get(&key).is_none());

        // 3. Wrong format version -> None
        cache.put(&key, payload);
        let mut raw = fs::read(&path).unwrap();
        raw[8..12].copy_from_slice(&(CACHE_FORMAT_VERSION + 99).to_le_bytes());
        fs::write(&path, &raw).unwrap();
        assert!(cache.get(&key).is_none());

        // 4. Truncated payload -> None
        cache.put(&key, payload);
        let mut raw = fs::read(&path).unwrap();
        raw.truncate(raw.len() - 4);
        fs::write(&path, &raw).unwrap();
        assert!(cache.get(&key).is_none());

        // 5. Re-populating after corruption succeeds cleanly
        cache.put(&key, payload);
        assert_eq!(cache.get(&key).as_deref(), Some(payload.as_slice()));
        assert_eq!(cache.stats().3, 4);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_cache_key_invalidates_on_any_input_change() {
        let args_a = ["-HV", "2018", "-no-warnings"];
        let args_b = ["-HV", "2018", "-no-warnings", "-enable-16bit-types"];
        let base = sample_key("float4 fs_main() : SV_Target { return 1.0; }", &args_a);
        let base_hash = base.compute_hash();

        let mut changed_ver = sample_key(base.hlsl_source, &args_a);
        changed_ver.format_version = CACHE_FORMAT_VERSION + 1;
        assert_ne!(base_hash, changed_ver.compute_hash());

        let mut changed_kind = sample_key(base.hlsl_source, &args_a);
        changed_kind.compiler_kind = "fxc";
        assert_ne!(base_hash, changed_kind.compute_hash());

        let mut changed_cver = sample_key(base.hlsl_source, &args_a);
        changed_cver.compiler_version = (1, 9);
        assert_ne!(base_hash, changed_cver.compute_hash());

        let mut changed_sm = sample_key(base.hlsl_source, &args_a);
        changed_sm.shader_model = "6_6";
        assert_ne!(base_hash, changed_sm.compute_hash());

        let mut changed_stage = sample_key(base.hlsl_source, &args_a);
        changed_stage.stage = "vs";
        assert_ne!(base_hash, changed_stage.compute_hash());

        let mut changed_ep = sample_key(base.hlsl_source, &args_a);
        changed_ep.entry_point = "ps_main";
        assert_ne!(base_hash, changed_ep.compute_hash());

        let changed_args = sample_key(base.hlsl_source, &args_b);
        assert_ne!(base_hash, changed_args.compute_hash());

        let changed_src = sample_key("float4 fs_main() : SV_Target { return 0.0; }", &args_a);
        assert_ne!(base_hash, changed_src.compute_hash());
    }

    #[test]
    fn env_resolution_supports_disable_override_and_localappdata() {
        assert_eq!(
            resolve_cache_dir_with(Some("0"), Some("D:\\custom"), Some("C:\\Local")),
            None
        );
        assert_eq!(
            resolve_cache_dir_with(Some("false"), Some("D:\\custom"), Some("C:\\Local")),
            None
        );
        assert_eq!(
            resolve_cache_dir_with(None, Some("D:\\custom-cache"), Some("C:\\Local")),
            Some(PathBuf::from("D:\\custom-cache"))
        );
        assert_eq!(
            resolve_cache_dir_with(Some("1"), None, Some("C:\\LocalAppData")),
            Some(
                PathBuf::from("C:\\LocalAppData")
                    .join("ForgeaX")
                    .join("dxil-cache")
            )
        );
        assert_eq!(resolve_cache_dir_with(None, None, None), None);
    }
}
