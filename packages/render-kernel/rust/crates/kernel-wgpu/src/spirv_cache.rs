//! Unified two-layer Vulkan SPIR-V shader library & persistent cache (`wgpu::Features::PASSTHROUGH_SHADERS`).
//!
//! Architecture:
//! - **Layer 2a (`FSPK` v1 `.spvpack`)**: Read-only build-time AOT shader library archive shipped with
//!   the app bundle / APK / VFS. Uses an explicit versioned capability header (`SpirvTargetProfile`)
//!   and sorted O(log N) binary-search index so one portable SPIR-V 1.3 pack hits across Vulkan 1.1+
//!   GPUs (Adreno, Mali, Desktop) with zero cold-start Naga CPU translation and zero runtime disk writes.
//! - **Layer 2b (`FSPV` v1 `cacheDir/spv_v1/`)**: Writable per-entry device cache fallback using the
//!   exact same `SpirvTargetProfile` and `SpirvCacheKey` contract. Any runtime-compiled shader missed
//!   by Layer 2a is compiled once via Naga into single-entry-point `vs`/`fs` SPIR-V (eliminating
//!   per-PSO `Workarounds::SEPARATE_ENTRY_POINTS` re-translation) and persisted asynchronously.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::JoinHandle;

const FSPV_MAGIC: &[u8; 4] = b"FSPV";
const FSPV_SCHEMA_VERSION: u32 = 1;
const FSPV_HEADER_BYTES: usize = 32;
const FSPV_TRAILER_BYTES: usize = 8;

pub const FSPK_MAGIC: &[u8; 4] = b"FSPK";
pub const FSPK_SCHEMA_VERSION: u32 = 1;
pub const FSPK_HEADER_BYTES: usize = 64;
pub const FSPK_INDEX_ENTRY_BYTES: usize = 32;
pub const FSPK_TRAILER_BYTES: usize = 8;

const SPIRV_MAGIC: u32 = 0x0723_0203;
const MAX_SPIRV_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SPVPACK_FILE_BYTES: u64 = 128 * 1024 * 1024;
#[cfg_attr(
    not(any(target_os = "android", target_os = "linux")),
    allow(dead_code)
)]
const MAX_PENDING_WRITES: usize = 256;

/// Explicit Naga SPIR-V codegen option flags encoded in `SpirvTargetProfile` and `FSPK` headers.
pub const SPV_OPT_FORCE_POINT_SIZE: u32 = 1 << 0;
pub const SPV_OPT_LABEL_VARYINGS: u32 = 1 << 1;
pub const SPV_OPT_BOUNDS_CHECK_RESTRICT: u32 = 1 << 2;
pub const SPV_OPT_ZERO_INIT_WORKGROUP_POLYFILL: u32 = 1 << 3;
pub const SPV_OPT_FORCE_LOOP_BOUNDING: u32 = 1 << 4;
pub const SPV_OPT_INT_DIV_CHECKS: u32 = 1 << 5;
pub const SPV_OPT_SCENE_4BGL: u32 = 1 << 6;

/// Device capability bits required by an AOT `.spvpack` archive.
pub const SPV_CAP_NONE: u64 = 0;
pub const SPV_CAP_FLOAT16: u64 = 1 << 0;
pub const SPV_CAP_SUBGROUP: u64 = 1 << 1;
pub const SPV_CAP_RAY_QUERY: u64 = 1 << 2;
pub const SPV_CAP_INT64: u64 = 1 << 3;
pub const SPV_CAP_MULTIVIEW: u64 = 1 << 4;

static AOT_SPIRV_PACK_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static AOT_SPIRV_PACK_BYTES: OnceLock<Mutex<Vec<Arc<[u8]>>>> = OnceLock::new();

/// Registers or clears a read-only filesystem path to a build-time AOT `.spvpack` shader library.
pub fn set_aot_spirv_pack_path_opt(path: Option<PathBuf>) {
    let lock = AOT_SPIRV_PACK_PATH.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        *guard = path;
    }
}

/// Registers a read-only filesystem path to a build-time AOT `.spvpack` shader library.
pub fn set_aot_spirv_pack_path(path: PathBuf) {
    set_aot_spirv_pack_path_opt(Some(path));
}

/// Registers an in-memory read-only build-time AOT `.spvpack` shader library (e.g. from APK assets / VFS).
pub fn register_aot_spirv_pack_bytes(bytes: Vec<u8>) {
    if bytes.is_empty() {
        return;
    }
    let lock = AOT_SPIRV_PACK_BYTES.get_or_init(|| Mutex::new(Vec::new()));
    if let Ok(mut guard) = lock.lock() {
        guard.push(Arc::from(bytes));
    }
}

/// Clears all registered in-memory AOT `.spvpack` archives and custom path override (primarily for tests).
pub fn clear_aot_spirv_packs() {
    if let Some(lock) = AOT_SPIRV_PACK_PATH.get() {
        if let Ok(mut guard) = lock.lock() {
            *guard = None;
        }
    }
    if let Some(lock) = AOT_SPIRV_PACK_BYTES.get() {
        if let Ok(mut guard) = lock.lock() {
            guard.clear();
        }
    }
}

/// Portable Vulkan SPIR-V target profile shared identically between build-time AOT `.spvpack`
/// baking and runtime `cacheDir` fallback. Contains zero vendor/device IDs so one pre-baked
/// library works across Qualcomm Adreno, ARM Mali, NVIDIA, AMD, and Intel Vulkan 1.1+ drivers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SpirvTargetProfile {
    pub schema_version: u32,
    pub spv_major: u8,
    pub spv_minor: u8,
    pub options_flags: u32,
    pub required_capabilities: u64,
}

impl SpirvTargetProfile {
    /// Canonical vendor-neutral Vulkan 1.1+ / SPIR-V 1.3 profile for explicit 4-BGL scene shaders.
    /// Deliberately omits `SPV_OPT_LABEL_VARYINGS` so the exact same SPIR-V binary is safe on
    /// Qualcomm Adreno, ARM Mali, and desktop Vulkan drivers.
    pub const fn vulkan_portable_v1_3() -> Self {
        Self {
            schema_version: FSPK_SCHEMA_VERSION,
            spv_major: 1,
            spv_minor: 3,
            options_flags: SPV_OPT_FORCE_POINT_SIZE
                | SPV_OPT_BOUNDS_CHECK_RESTRICT
                | SPV_OPT_ZERO_INIT_WORKGROUP_POLYFILL
                | SPV_OPT_FORCE_LOOP_BOUNDING
                | SPV_OPT_INT_DIV_CHECKS
                | SPV_OPT_SCENE_4BGL,
            required_capabilities: SPV_CAP_NONE,
        }
    }

    /// Full profile header fingerprint (includes `required_capabilities` for archive integrity).
    pub fn fingerprint(self) -> u64 {
        let mut fp = self.codegen_fingerprint();
        fnv1a_mix(&mut fp, &self.required_capabilities.to_le_bytes());
        fp
    }

    /// Codegen contract fingerprint used to derive `SpirvCacheKey`. Intentionally excludes
    /// archive-level `required_capabilities` so a capability-extended AOT `.spvpack` (e.g.
    /// `SPV_CAP_FLOAT16`) shares identical lookup keys with runtime `vulkan_portable_v1_3()`.
    pub fn codegen_fingerprint(self) -> u64 {
        let mut fp = 0x5350_565f_5052_4f46u64;
        fnv1a_mix(&mut fp, &self.schema_version.to_le_bytes());
        fnv1a_mix(&mut fp, &[self.spv_major, self.spv_minor]);
        fnv1a_mix(&mut fp, &self.options_flags.to_le_bytes());
        fp
    }

    /// Computes the bitmask of optional SPIR-V capabilities supported by a live `wgpu::Device`.
    pub fn supported_capabilities_for_device(device: &wgpu::Device) -> u64 {
        let feats = device.features();
        let mut caps = SPV_CAP_NONE;
        if feats.contains(wgpu::Features::SHADER_F16) {
            caps |= SPV_CAP_FLOAT16;
        }
        if feats.contains(wgpu::Features::SUBGROUP) {
            caps |= SPV_CAP_SUBGROUP;
        }
        if feats.contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY) {
            caps |= SPV_CAP_RAY_QUERY;
        }
        if feats.contains(wgpu::Features::SHADER_INT64) {
            caps |= SPV_CAP_INT64;
        }
        if feats.contains(wgpu::Features::MULTIVIEW) {
            caps |= SPV_CAP_MULTIVIEW;
        }
        caps
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SpirvCacheKey {
    pub hi: u64,
    pub lo: u64,
}

impl SpirvCacheKey {
    pub fn compute_for_profile(
        profile: SpirvTargetProfile,
        wgsl: &str,
        vs_entry: &str,
        fs_entry: Option<&str>,
    ) -> Self {
        Self::compute(profile.codegen_fingerprint(), wgsl, vs_entry, fs_entry)
    }

    pub fn compute(
        env_fingerprint: u64,
        wgsl: &str,
        vs_entry: &str,
        fs_entry: Option<&str>,
    ) -> Self {
        let mut h1 = 0xcbf2_9ce4_8422_2325u64;
        let mut h2 = 0x8422_2325_cbf2_9ce4u64;
        fnv1a_mix(&mut h1, &FSPV_SCHEMA_VERSION.to_le_bytes());
        fnv1a_mix(&mut h1, &env_fingerprint.to_le_bytes());
        fnv1a_mix(&mut h1, vs_entry.as_bytes());
        fnv1a_mix(&mut h1, &[0u8]);
        if let Some(fs) = fs_entry {
            fnv1a_mix(&mut h1, fs.as_bytes());
        }
        fnv1a_mix(&mut h1, &[0xffu8]);
        fnv1a_mix(&mut h1, wgsl.as_bytes());

        fnv1a_mix(&mut h2, &(wgsl.len() as u64).to_le_bytes());
        fnv1a_mix(&mut h2, &env_fingerprint.rotate_left(17).to_le_bytes());
        if let Some(fs) = fs_entry {
            fnv1a_mix(&mut h2, fs.as_bytes());
        }
        fnv1a_mix(&mut h2, &[0x5au8]);
        fnv1a_mix(&mut h2, vs_entry.as_bytes());
        fnv1a_mix(&mut h2, &[0xa5u8]);
        for chunk in wgsl.as_bytes().rchunks(8) {
            fnv1a_mix(&mut h2, chunk);
        }
        Self { hi: h2, lo: h1 }
    }

    pub fn filename(self) -> String {
        format!("{:016x}{:016x}.fspv", self.lo, self.hi)
    }
}

#[inline]
fn fnv1a_mix(state: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *state ^= b as u64;
        *state = state.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

fn compute_checksum(bytes: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    fnv1a_mix(&mut h, bytes);
    h
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CachedSpirvPair {
    pub vs_words: Vec<u32>,
    pub fs_words: Option<Vec<u32>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpirvPackHeader {
    pub profile: SpirvTargetProfile,
    pub profile_fingerprint: u64,
    pub entry_count: u32,
    pub index_offset: u32,
    pub data_offset: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SpirvPackError {
    Truncated,
    InvalidMagic,
    UnsupportedSchemaVersion(u32),
    HeaderChecksumMismatch,
    PayloadChecksumMismatch,
    ProfileMismatch,
    UnsupportedCapabilities { required: u64, supported: u64 },
    InvalidLayout,
}

/// Offline / build-time `.spvpack` (`FSPK` v1) archive builder.
/// Produces deterministic, sorted, checksummed read-only shader libraries directly consumed by
/// `SpirvPackArchive::from_bytes` at runtime without re-encoding or format conversion.
pub struct SpirvPackBuilder {
    profile: SpirvTargetProfile,
    entries: BTreeMap<SpirvCacheKey, CachedSpirvPair>,
}

impl SpirvPackBuilder {
    pub fn new(profile: SpirvTargetProfile) -> Self {
        Self {
            profile,
            entries: BTreeMap::new(),
        }
    }

    pub fn insert(
        &mut self,
        wgsl: &str,
        vs_entry: &str,
        fs_entry: Option<&str>,
        pair: CachedSpirvPair,
    ) -> SpirvCacheKey {
        let key = SpirvCacheKey::compute_for_profile(self.profile, wgsl, vs_entry, fs_entry);
        self.insert_keyed(key, pair);
        key
    }

    pub fn insert_keyed(&mut self, key: SpirvCacheKey, pair: CachedSpirvPair) {
        self.entries.insert(key, pair);
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn finish(self) -> Result<Vec<u8>, SpirvPackError> {
        let entry_count = u32::try_from(self.entries.len()).map_err(|_| SpirvPackError::InvalidLayout)?;
        let index_bytes = (entry_count as u64)
            .checked_mul(FSPK_INDEX_ENTRY_BYTES as u64)
            .ok_or(SpirvPackError::InvalidLayout)?;
        let data_offset = (FSPK_HEADER_BYTES as u64)
            .checked_add(index_bytes)
            .ok_or(SpirvPackError::InvalidLayout)?;

        let mut payload_bytes = 0u64;
        for pair in self.entries.values() {
            if pair.vs_words.len() < 5 || pair.vs_words[0] != SPIRV_MAGIC {
                return Err(SpirvPackError::InvalidLayout);
            }
            if let Some(ref fs) = pair.fs_words {
                if fs.len() < 5 || fs[0] != SPIRV_MAGIC {
                    return Err(SpirvPackError::InvalidLayout);
                }
            }
            let words = (pair.vs_words.len() as u64)
                .checked_add(pair.fs_words.as_ref().map_or(0, Vec::len) as u64)
                .ok_or(SpirvPackError::InvalidLayout)?;
            let entry_payload = words.checked_mul(4).ok_or(SpirvPackError::InvalidLayout)?;
            payload_bytes = payload_bytes
                .checked_add(entry_payload)
                .ok_or(SpirvPackError::InvalidLayout)?;
        }

        let total_bytes = data_offset
            .checked_add(payload_bytes)
            .and_then(|v| v.checked_add(FSPK_TRAILER_BYTES as u64))
            .ok_or(SpirvPackError::InvalidLayout)?;
        if total_bytes > MAX_SPVPACK_FILE_BYTES {
            return Err(SpirvPackError::InvalidLayout);
        }

        let mut out = Vec::with_capacity(total_bytes as usize);
        let fp = self.profile.fingerprint();
        out.extend_from_slice(FSPK_MAGIC);
        out.extend_from_slice(&self.profile.schema_version.to_le_bytes());
        out.push(self.profile.spv_major);
        out.push(self.profile.spv_minor);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&self.profile.options_flags.to_le_bytes());
        out.extend_from_slice(&self.profile.required_capabilities.to_le_bytes());
        out.extend_from_slice(&fp.to_le_bytes());
        out.extend_from_slice(&entry_count.to_le_bytes());
        out.extend_from_slice(&(FSPK_HEADER_BYTES as u32).to_le_bytes());
        out.extend_from_slice(&data_offset.to_le_bytes());
        out.extend_from_slice(&total_bytes.to_le_bytes());
        let header_checksum = compute_checksum(&out[..56]);
        out.extend_from_slice(&header_checksum.to_le_bytes());
        debug_assert_eq!(out.len(), FSPK_HEADER_BYTES);

        // Emit sorted index table (BTreeMap iterates in ascending (hi, lo) order).
        let mut cursor = data_offset;
        for (&key, pair) in &self.entries {
            let vs_len = pair.vs_words.len() as u32;
            let fs_len = pair.fs_words.as_ref().map_or(0, Vec::len) as u32;
            out.extend_from_slice(&key.lo.to_le_bytes());
            out.extend_from_slice(&key.hi.to_le_bytes());
            out.extend_from_slice(&cursor.to_le_bytes());
            out.extend_from_slice(&vs_len.to_le_bytes());
            out.extend_from_slice(&fs_len.to_le_bytes());
            cursor += (u64::from(vs_len) + u64::from(fs_len)) * 4;
        }
        debug_assert_eq!(out.len() as u64, data_offset);

        // Emit SPIR-V payloads.
        for pair in self.entries.values() {
            for &word in &pair.vs_words {
                out.extend_from_slice(&word.to_le_bytes());
            }
            if let Some(ref fs_words) = pair.fs_words {
                for &word in fs_words {
                    out.extend_from_slice(&word.to_le_bytes());
                }
            }
        }
        let payload_checksum = compute_checksum(&out);
        out.extend_from_slice(&payload_checksum.to_le_bytes());
        debug_assert_eq!(out.len() as u64, total_bytes);
        Ok(out)
    }
}

/// Read-only validated `.spvpack` (`FSPK` v1) archive backed by a single contiguous byte buffer.
/// Performs O(log N) binary search over the sorted index with zero per-entry load allocations.
pub struct SpirvPackArchive {
    bytes: Arc<[u8]>,
    header: SpirvPackHeader,
}

impl SpirvPackArchive {
    pub fn parse_header(bytes: &[u8]) -> Result<SpirvPackHeader, SpirvPackError> {
        if bytes.len() < FSPK_HEADER_BYTES + FSPK_TRAILER_BYTES {
            return Err(SpirvPackError::Truncated);
        }
        if &bytes[0..4] != FSPK_MAGIC {
            return Err(SpirvPackError::InvalidMagic);
        }
        let schema_version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        if schema_version != FSPK_SCHEMA_VERSION {
            return Err(SpirvPackError::UnsupportedSchemaVersion(schema_version));
        }
        let stored_header_checksum = u64::from_le_bytes(bytes[56..64].try_into().unwrap());
        if compute_checksum(&bytes[..56]) != stored_header_checksum {
            return Err(SpirvPackError::HeaderChecksumMismatch);
        }
        let spv_major = bytes[8];
        let spv_minor = bytes[9];
        let options_flags = u32::from_le_bytes(bytes[12..16].try_into().unwrap());
        let required_capabilities = u64::from_le_bytes(bytes[16..24].try_into().unwrap());
        let profile_fingerprint = u64::from_le_bytes(bytes[24..32].try_into().unwrap());
        let entry_count = u32::from_le_bytes(bytes[32..36].try_into().unwrap());
        let index_offset = u32::from_le_bytes(bytes[36..40].try_into().unwrap());
        let data_offset = u64::from_le_bytes(bytes[40..48].try_into().unwrap());
        let total_bytes = u64::from_le_bytes(bytes[48..56].try_into().unwrap());

        let profile = SpirvTargetProfile {
            schema_version,
            spv_major,
            spv_minor,
            options_flags,
            required_capabilities,
        };
        if profile.fingerprint() != profile_fingerprint {
            return Err(SpirvPackError::ProfileMismatch);
        }
        if index_offset as usize != FSPK_HEADER_BYTES {
            return Err(SpirvPackError::InvalidLayout);
        }
        let expected_data_offset = (FSPK_HEADER_BYTES as u64)
            .checked_add((entry_count as u64).checked_mul(FSPK_INDEX_ENTRY_BYTES as u64).ok_or(SpirvPackError::InvalidLayout)?)
            .ok_or(SpirvPackError::InvalidLayout)?;
        if data_offset != expected_data_offset || total_bytes != bytes.len() as u64 {
            return Err(SpirvPackError::InvalidLayout);
        }
        if data_offset + FSPK_TRAILER_BYTES as u64 > total_bytes {
            return Err(SpirvPackError::InvalidLayout);
        }

        Ok(SpirvPackHeader {
            profile,
            profile_fingerprint,
            entry_count,
            index_offset,
            data_offset,
            total_bytes,
        })
    }

    pub fn from_bytes(
        bytes: Arc<[u8]>,
        expected_profile: SpirvTargetProfile,
        supported_capabilities: u64,
    ) -> Result<Self, SpirvPackError> {
        let header = Self::parse_header(&bytes)?;
        if header.profile.spv_major != expected_profile.spv_major
            || header.profile.spv_minor != expected_profile.spv_minor
            || header.profile.options_flags != expected_profile.options_flags
        {
            return Err(SpirvPackError::ProfileMismatch);
        }
        if (header.profile.required_capabilities & !supported_capabilities) != 0 {
            return Err(SpirvPackError::UnsupportedCapabilities {
                required: header.profile.required_capabilities,
                supported: supported_capabilities,
            });
        }
        let payload_end = (header.total_bytes as usize) - FSPK_TRAILER_BYTES;
        let stored_payload_checksum =
            u64::from_le_bytes(bytes[payload_end..].try_into().unwrap());
        if compute_checksum(&bytes[..payload_end]) != stored_payload_checksum {
            return Err(SpirvPackError::PayloadChecksumMismatch);
        }

        // Validate sorted index order and payload bounds once on mount.
        let mut prev_key: Option<SpirvCacheKey> = None;
        for idx in 0..header.entry_count as usize {
            let (key, offset, vs_len, fs_len) = Self::read_index_entry(&bytes, idx);
            if let Some(prev) = prev_key {
                if key <= prev {
                    return Err(SpirvPackError::InvalidLayout);
                }
            }
            prev_key = Some(key);
            if vs_len < 5 || (fs_len > 0 && fs_len < 5) || offset < header.data_offset || (offset & 3) != 0 {
                return Err(SpirvPackError::InvalidLayout);
            }
            let entry_bytes = (u64::from(vs_len) + u64::from(fs_len)) * 4;
            let entry_end = offset.checked_add(entry_bytes).ok_or(SpirvPackError::InvalidLayout)?;
            if entry_end > payload_end as u64 {
                return Err(SpirvPackError::InvalidLayout);
            }
        }

        Ok(Self { bytes, header })
    }

    pub fn header(&self) -> SpirvPackHeader {
        self.header
    }

    #[inline]
    fn read_index_entry(bytes: &[u8], idx: usize) -> (SpirvCacheKey, u64, u32, u32) {
        let base = FSPK_HEADER_BYTES + idx * FSPK_INDEX_ENTRY_BYTES;
        let lo = u64::from_le_bytes(bytes[base..base + 8].try_into().unwrap());
        let hi = u64::from_le_bytes(bytes[base + 8..base + 16].try_into().unwrap());
        let offset = u64::from_le_bytes(bytes[base + 16..base + 24].try_into().unwrap());
        let vs_len = u32::from_le_bytes(bytes[base + 24..base + 28].try_into().unwrap());
        let fs_len = u32::from_le_bytes(bytes[base + 28..base + 32].try_into().unwrap());
        (SpirvCacheKey { hi, lo }, offset, vs_len, fs_len)
    }

    pub fn lookup(&self, target: SpirvCacheKey) -> Option<CachedSpirvPair> {
        let mut lo_idx = 0usize;
        let mut hi_idx = self.header.entry_count as usize;
        while lo_idx < hi_idx {
            let mid = lo_idx + (hi_idx - lo_idx) / 2;
            let (key, offset, vs_len, fs_len) = Self::read_index_entry(&self.bytes, mid);
            match key.cmp(&target) {
                std::cmp::Ordering::Less => lo_idx = mid + 1,
                std::cmp::Ordering::Greater => hi_idx = mid,
                std::cmp::Ordering::Equal => {
                    return self.decode_entry(offset as usize, vs_len as usize, fs_len as usize);
                }
            }
        }
        None
    }

    fn decode_entry(&self, mut offset: usize, vs_len: usize, fs_len: usize) -> Option<CachedSpirvPair> {
        let mut vs_words = Vec::with_capacity(vs_len);
        for _ in 0..vs_len {
            vs_words.push(u32::from_le_bytes(
                self.bytes[offset..offset + 4].try_into().ok()?,
            ));
            offset += 4;
        }
        if vs_words.first().copied() != Some(SPIRV_MAGIC) {
            return None;
        }
        let fs_words = if fs_len > 0 {
            let mut words = Vec::with_capacity(fs_len);
            for _ in 0..fs_len {
                words.push(u32::from_le_bytes(
                    self.bytes[offset..offset + 4].try_into().ok()?,
                ));
                offset += 4;
            }
            if words.first().copied() != Some(SPIRV_MAGIC) {
                return None;
            }
            Some(words)
        } else {
            None
        };
        Some(CachedSpirvPair { vs_words, fs_words })
    }
}

pub fn encode_spirv_pair(key: SpirvCacheKey, pair: &CachedSpirvPair) -> Vec<u8> {
    let vs_len = pair.vs_words.len();
    let fs_len = pair.fs_words.as_ref().map_or(0, Vec::len);
    let total = FSPV_HEADER_BYTES + (vs_len + fs_len) * 4 + FSPV_TRAILER_BYTES;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(FSPV_MAGIC);
    out.extend_from_slice(&FSPV_SCHEMA_VERSION.to_le_bytes());
    out.extend_from_slice(&key.lo.to_le_bytes());
    out.extend_from_slice(&key.hi.to_le_bytes());
    out.extend_from_slice(&(vs_len as u32).to_le_bytes());
    out.extend_from_slice(&(fs_len as u32).to_le_bytes());
    for &word in &pair.vs_words {
        out.extend_from_slice(&word.to_le_bytes());
    }
    if let Some(ref fs_words) = pair.fs_words {
        for &word in fs_words {
            out.extend_from_slice(&word.to_le_bytes());
        }
    }
    let checksum = compute_checksum(&out);
    out.extend_from_slice(&checksum.to_le_bytes());
    out
}

pub fn decode_spirv_pair(expected_key: SpirvCacheKey, bytes: &[u8]) -> Option<CachedSpirvPair> {
    if bytes.len() < FSPV_HEADER_BYTES + FSPV_TRAILER_BYTES {
        return None;
    }
    if &bytes[0..4] != FSPV_MAGIC {
        return None;
    }
    let version = u32::from_le_bytes(bytes[4..8].try_into().ok()?);
    if version != FSPV_SCHEMA_VERSION {
        return None;
    }
    let lo = u64::from_le_bytes(bytes[8..16].try_into().ok()?);
    let hi = u64::from_le_bytes(bytes[16..24].try_into().ok()?);
    if lo != expected_key.lo || hi != expected_key.hi {
        return None;
    }
    let vs_len = u32::from_le_bytes(bytes[24..28].try_into().ok()?) as usize;
    let fs_len = u32::from_le_bytes(bytes[28..32].try_into().ok()?) as usize;
    let payload_end = FSPV_HEADER_BYTES.checked_add(vs_len.checked_add(fs_len)?.checked_mul(4)?)?;
    if payload_end + FSPV_TRAILER_BYTES != bytes.len() || vs_len < 5 {
        return None;
    }
    if fs_len > 0 && fs_len < 5 {
        return None;
    }
    let stored_checksum = u64::from_le_bytes(bytes[payload_end..].try_into().ok()?);
    if compute_checksum(&bytes[..payload_end]) != stored_checksum {
        return None;
    }
    let mut vs_words = Vec::with_capacity(vs_len);
    let mut offset = FSPV_HEADER_BYTES;
    for _ in 0..vs_len {
        vs_words.push(u32::from_le_bytes(bytes[offset..offset + 4].try_into().ok()?));
        offset += 4;
    }
    if vs_words[0] != SPIRV_MAGIC {
        return None;
    }
    let fs_words = if fs_len > 0 {
        let mut words = Vec::with_capacity(fs_len);
        for _ in 0..fs_len {
            words.push(u32::from_le_bytes(bytes[offset..offset + 4].try_into().ok()?));
            offset += 4;
        }
        if words[0] != SPIRV_MAGIC {
            return None;
        }
        Some(words)
    } else {
        None
    };
    Some(CachedSpirvPair { vs_words, fs_words })
}

#[cfg_attr(
    not(any(target_os = "android", target_os = "linux")),
    allow(dead_code)
)]
fn write_file_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if bytes.is_empty() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let pid = std::process::id();
    let tmp_name = format!(
        "{}.{pid}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("shader.fspv")
    );
    let tmp_path = path.with_file_name(tmp_name);
    if let Err(err) = std::fs::write(&tmp_path, bytes) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SpirvCacheStats {
    pub pack_hits: u64,
    pub disk_hits: u64,
    pub misses: u64,
}

fn load_default_aot_packs(
    cache_dir: Option<&Path>,
    profile: SpirvTargetProfile,
    supported_capabilities: u64,
) -> Vec<SpirvPackArchive> {
    let mut archives = Vec::new();

    // 1. In-memory packs registered by host (APK AssetManager / VFS / bundle).
    if let Some(lock) = AOT_SPIRV_PACK_BYTES.get() {
        if let Ok(guard) = lock.lock() {
            for bytes in guard.iter() {
                if let Ok(archive) =
                    SpirvPackArchive::from_bytes(Arc::clone(bytes), profile, supported_capabilities)
                {
                    eprintln!(
                        "[kernel-wgpu] loaded AOT SPIR-V pack from VFS/memory: {} entries ({} KiB)",
                        archive.header().entry_count,
                        bytes.len() / 1024
                    );
                    archives.push(archive);
                }
            }
        }
    }

    // 2. Host path / sibling default `shaders.spvpack`.
    let mut candidate_paths = Vec::new();
    if let Some(lock) = AOT_SPIRV_PACK_PATH.get() {
        if let Ok(guard) = lock.lock() {
            if let Some(ref path) = *guard {
                candidate_paths.push(path.clone());
            }
        }
    }
    if let Some(dir) = cache_dir {
        if let Some(parent) = dir.parent() {
            candidate_paths.push(parent.join("shaders.spvpack"));
        }
    }

    for path in candidate_paths {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.len() == 0 || meta.len() > MAX_SPVPACK_FILE_BYTES {
            continue;
        }
        let Ok(raw) = std::fs::read(&path) else {
            continue;
        };
        if let Ok(archive) =
            SpirvPackArchive::from_bytes(Arc::from(raw), profile, supported_capabilities)
        {
            eprintln!(
                "[kernel-wgpu] loaded AOT SPIR-V pack from {}: {} entries ({} KiB)",
                path.display(),
                archive.header().entry_count,
                meta.len() / 1024
            );
            archives.push(archive);
        }
    }
    archives
}

pub(crate) struct PersistentSpirvCache {
    #[cfg_attr(
        not(any(target_os = "android", target_os = "linux")),
        allow(dead_code)
    )]
    profile: SpirvTargetProfile,
    env_fingerprint: u64,
    aot_packs: Vec<SpirvPackArchive>,
    dir: Option<PathBuf>,
    writer_tx: Option<mpsc::SyncSender<(PathBuf, Vec<u8>)>>,
    writer_handle: Option<JoinHandle<()>>,
    pack_hits: AtomicU64,
    disk_hits: AtomicU64,
    misses: AtomicU64,
}

impl PersistentSpirvCache {
    pub(crate) fn new_for_adapter(adapter: &wgpu::Adapter, device: &wgpu::Device) -> Option<Self> {
        let info = adapter.get_info();
        if info.backend != wgpu::Backend::Vulkan
            || !device.features().contains(wgpu::Features::PASSTHROUGH_SHADERS)
        {
            return None;
        }
        let profile = SpirvTargetProfile::vulkan_portable_v1_3();
        let supported_caps = SpirvTargetProfile::supported_capabilities_for_device(device);
        let dir = crate::pipeline_cache::resolve_pipeline_cache_dir().map(|d| d.join("spv_v1"));
        let aot_packs = load_default_aot_packs(dir.as_deref(), profile, supported_caps);
        Some(Self::with_layers(profile, aot_packs, dir))
    }

    pub(crate) fn with_layers(
        profile: SpirvTargetProfile,
        aot_packs: Vec<SpirvPackArchive>,
        dir: Option<PathBuf>,
    ) -> Self {
        Self {
            profile,
            env_fingerprint: profile.codegen_fingerprint(),
            aot_packs,
            dir,
            writer_tx: None,
            writer_handle: None,
            pack_hits: AtomicU64::new(0),
            disk_hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        }
    }

    #[allow(dead_code)]
    pub(crate) fn with_dir(dir: Option<PathBuf>) -> Self {
        Self::with_layers(SpirvTargetProfile::vulkan_portable_v1_3(), Vec::new(), dir)
    }

    pub(crate) fn key_for(&self, wgsl: &str, vs_entry: &str, fs_entry: Option<&str>) -> SpirvCacheKey {
        SpirvCacheKey::compute(self.env_fingerprint, wgsl, vs_entry, fs_entry)
    }

    /// Two-layer read: Layer 2a read-only AOT `.spvpack` first, then Layer 2b writable `cacheDir`.
    pub(crate) fn load(&self, key: SpirvCacheKey) -> Option<CachedSpirvPair> {
        for pack in &self.aot_packs {
            if let Some(hit) = pack.lookup(key) {
                self.pack_hits.fetch_add(1, Ordering::Relaxed);
                return Some(hit);
            }
        }
        let dir = self.dir.as_ref()?;
        let path = dir.join(key.filename());
        let meta = std::fs::metadata(&path).ok()?;
        if meta.len() == 0 || meta.len() > MAX_SPIRV_FILE_BYTES {
            return None;
        }
        let raw = std::fs::read(&path).ok()?;
        let decoded = decode_spirv_pair(key, &raw);
        if decoded.is_some() {
            self.disk_hits.fetch_add(1, Ordering::Relaxed);
        }
        decoded
    }

    #[cfg_attr(
        not(any(target_os = "android", target_os = "linux")),
        allow(dead_code)
    )]
    pub(crate) fn store_async(&mut self, key: SpirvCacheKey, pair: &CachedSpirvPair) {
        let Some(ref dir) = self.dir else {
            return;
        };
        let path = dir.join(key.filename());
        let encoded = encode_spirv_pair(key, pair);
        let tx = self.ensure_writer_thread();
        let _ = tx.try_send((path, encoded));
    }

    #[cfg_attr(
        not(any(target_os = "android", target_os = "linux")),
        allow(dead_code)
    )]
    fn ensure_writer_thread(&mut self) -> &mpsc::SyncSender<(PathBuf, Vec<u8>)> {
        if self.writer_tx.is_none() {
            let (tx, rx) = mpsc::sync_channel::<(PathBuf, Vec<u8>)>(MAX_PENDING_WRITES);
            let handle = std::thread::Builder::new()
                .name("forgeax-spv-cache".to_owned())
                .spawn(move || {
                    while let Ok((path, bytes)) = rx.recv() {
                        let _ = write_file_atomic(&path, &bytes);
                    }
                })
                .ok();
            self.writer_tx = Some(tx);
            self.writer_handle = handle;
        }
        self.writer_tx.as_ref().unwrap()
    }

    /// Loads validated single-entry-point SPIR-V from Layer 2a (`.spvpack`) or Layer 2b (`cacheDir`),
    /// or compiles WGSL once via Naga (eliminating per-PSO `SEPARATE_ENTRY_POINTS` re-translation)
    /// and persists asynchronously to Layer 2b. Returns `Ok(None)` when the shader should fall back
    /// to standard `wgpu` WGSL compilation (overrides, unsupported capabilities, or non-Vulkan target).
    #[cfg(any(target_os = "android", target_os = "linux"))]
    pub(crate) fn get_or_compile(
        &mut self,
        wgsl: &str,
        vs_entry: &str,
        fs_entry: Option<&str>,
    ) -> Result<Option<CachedSpirvPair>, String> {
        let key = self.key_for(wgsl, vs_entry, fs_entry);
        if let Some(hit) = self.load(key) {
            return Ok(Some(hit));
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let compiled = compile_wgsl_to_separate_spirv(wgsl, vs_entry, fs_entry, self.profile)?;
        if let Some(ref pair) = compiled {
            self.store_async(key, pair);
        }
        Ok(compiled)
    }

    #[cfg(not(any(target_os = "android", target_os = "linux")))]
    pub(crate) fn get_or_compile(
        &mut self,
        wgsl: &str,
        vs_entry: &str,
        fs_entry: Option<&str>,
    ) -> Result<Option<CachedSpirvPair>, String> {
        let key = self.key_for(wgsl, vs_entry, fs_entry);
        if let Some(hit) = self.load(key) {
            return Ok(Some(hit));
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        Ok(None)
    }

    #[allow(dead_code)]
    pub(crate) fn stats(&self) -> SpirvCacheStats {
        SpirvCacheStats {
            pack_hits: self.pack_hits.load(Ordering::Relaxed),
            disk_hits: self.disk_hits.load(Ordering::Relaxed),
            misses: self.misses.load(Ordering::Relaxed),
        }
    }
}

impl Drop for PersistentSpirvCache {
    fn drop(&mut self) {
        // Close channel first so background writer drains queued files and exits cleanly.
        self.writer_tx.take();
        if let Some(handle) = self.writer_handle.take() {
            let _ = handle.join();
        }
    }
}

/// Compiles WGSL once via Naga into separate single-entry-point `vs` / optional `fs` SPIR-V modules
/// matching `profile`. Shared identically by runtime cache misses and offline build-time AOT baking.
#[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
pub fn compile_wgsl_to_separate_spirv(
    wgsl: &str,
    vs_entry: &str,
    fs_entry: Option<&str>,
    profile: SpirvTargetProfile,
) -> Result<Option<CachedSpirvPair>, String> {
    use wgpu::naga::back::spv;
    use wgpu::naga::front::wgsl as naga_wgsl;
    use wgpu::naga::proc::{BoundsCheckPolicies, BoundsCheckPolicy};
    use wgpu::naga::valid::{Capabilities, ValidationFlags, Validator};
    use wgpu::naga::ShaderStage;

    let module = naga_wgsl::parse_str(wgsl).map_err(|e| e.emit_to_string(wgsl))?;
    // Pipeline-overridable constants require per-PSO specialization; fall back cleanly.
    if !module.overrides.is_empty() {
        return Ok(None);
    }
    let has_vs = module
        .entry_points
        .iter()
        .any(|ep| ep.stage == ShaderStage::Vertex && ep.name == vs_entry);
    if !has_vs {
        return Ok(None);
    }
    if let Some(fs_ep) = fs_entry {
        let has_fs = module
            .entry_points
            .iter()
            .any(|ep| ep.stage == ShaderStage::Fragment && ep.name == fs_ep);
        if !has_fs {
            return Ok(None);
        }
    }

    let info = Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&module)
        .map_err(|e| e.emit_to_string(wgsl))?;

    let mut flags = spv::WriterFlags::empty();
    if (profile.options_flags & SPV_OPT_FORCE_POINT_SIZE) != 0 {
        flags |= spv::WriterFlags::FORCE_POINT_SIZE;
    }
    if (profile.options_flags & SPV_OPT_LABEL_VARYINGS) != 0 {
        flags |= spv::WriterFlags::LABEL_VARYINGS;
    }
    let bounds_policy = if (profile.options_flags & SPV_OPT_BOUNDS_CHECK_RESTRICT) != 0 {
        BoundsCheckPolicy::Restrict
    } else {
        BoundsCheckPolicy::Unchecked
    };
    let options = spv::Options {
        lang_version: (profile.spv_major, profile.spv_minor),
        flags,
        bounds_check_policies: BoundsCheckPolicies {
            index: bounds_policy,
            buffer: bounds_policy,
            image_load: bounds_policy,
            binding_array: BoundsCheckPolicy::Unchecked,
        },
        zero_initialize_workgroup_memory:
            if (profile.options_flags & SPV_OPT_ZERO_INIT_WORKGROUP_POLYFILL) != 0 {
                spv::ZeroInitializeWorkgroupMemoryMode::Polyfill
            } else {
                spv::ZeroInitializeWorkgroupMemoryMode::None
            },
        force_loop_bounding: (profile.options_flags & SPV_OPT_FORCE_LOOP_BOUNDING) != 0,
        emit_int_div_checks: (profile.options_flags & SPV_OPT_INT_DIV_CHECKS) != 0,
        ..spv::Options::default()
    };

    let vs_pipeline = spv::PipelineOptions {
        shader_stage: ShaderStage::Vertex,
        entry_point: vs_entry.to_owned(),
    };
    let Ok(vs_words) = spv::write_vec(&module, &info, &options, Some(&vs_pipeline)) else {
        return Ok(None);
    };
    let fs_words = if let Some(fs_ep) = fs_entry {
        let fs_pipeline = spv::PipelineOptions {
            shader_stage: ShaderStage::Fragment,
            entry_point: fs_ep.to_owned(),
        };
        let Ok(words) = spv::write_vec(&module, &info, &options, Some(&fs_pipeline)) else {
            return Ok(None);
        };
        Some(words)
    } else {
        None
    };

    Ok(Some(CachedSpirvPair { vs_words, fs_words }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_pair(tag: u32) -> CachedSpirvPair {
        CachedSpirvPair {
            vs_words: vec![SPIRV_MAGIC, 0x0001_0300, tag, 12, 0, 0x0005_0011],
            fs_words: Some(vec![SPIRV_MAGIC, 0x0001_0300, tag + 1, 16, 0, 0x0005_0011]),
        }
    }

    #[test]
    fn spirv_envelope_roundtrip_and_corruption_rejection() {
        let key = SpirvCacheKey::compute(42, "@vertex fn vs_main() {}", "vs_main", Some("fs_main"));
        let pair = sample_pair(1);
        let bytes = encode_spirv_pair(key, &pair);
        assert_eq!(decode_spirv_pair(key, &bytes), Some(pair.clone()));

        let wrong_key =
            SpirvCacheKey::compute(42, "@vertex fn other() {}", "vs_main", Some("fs_main"));
        assert_eq!(decode_spirv_pair(wrong_key, &bytes), None);

        let mut corrupted = bytes.clone();
        corrupted[40] ^= 0x01;
        assert_eq!(decode_spirv_pair(key, &corrupted), None);

        assert_eq!(decode_spirv_pair(key, &bytes[..bytes.len() - 4]), None);

        let mut bad_pair = pair;
        bad_pair.vs_words[0] = 0xdead_beef;
        let bad_bytes = encode_spirv_pair(key, &bad_pair);
        assert_eq!(decode_spirv_pair(key, &bad_bytes), None);
    }

    #[test]
    fn spvpack_builder_archive_roundtrip_and_header_validation() {
        let profile = SpirvTargetProfile::vulkan_portable_v1_3();
        let mut builder = SpirvPackBuilder::new(profile);
        let k1 = builder.insert("shader_a", "vs_main", Some("fs_main"), sample_pair(10));
        let k2 = builder.insert(
            "shader_b",
            "vs_depth",
            None,
            CachedSpirvPair {
                vs_words: vec![SPIRV_MAGIC, 0x0001_0300, 20, 12, 0],
                fs_words: None,
            },
        );
        let k3 = builder.insert("shader_c", "vs_main", Some("fs_main"), sample_pair(30));
        assert_eq!(builder.len(), 3);
        let bytes: Arc<[u8]> = Arc::from(builder.finish().unwrap());

        let archive = SpirvPackArchive::from_bytes(Arc::clone(&bytes), profile, SPV_CAP_NONE)
            .expect("valid archive must mount");
        assert_eq!(archive.header().entry_count, 3);
        assert_eq!(archive.lookup(k1), Some(sample_pair(10)));
        assert_eq!(
            archive.lookup(k2),
            Some(CachedSpirvPair {
                vs_words: vec![SPIRV_MAGIC, 0x0001_0300, 20, 12, 0],
                fs_words: None,
            })
        );
        assert_eq!(archive.lookup(k3), Some(sample_pair(30)));
        assert_eq!(
            archive.lookup(SpirvCacheKey::compute_for_profile(
                profile,
                "missing",
                "vs_main",
                None
            )),
            None
        );

        // Capability gating: pack requiring FLOAT16 must fail on device without FLOAT16, pass with it.
        let mut f16_profile = profile;
        f16_profile.required_capabilities = SPV_CAP_FLOAT16;
        let mut f16_builder = SpirvPackBuilder::new(f16_profile);
        f16_builder.insert("f16_shader", "vs_main", Some("fs_main"), sample_pair(40));
        let f16_bytes: Arc<[u8]> = Arc::from(f16_builder.finish().unwrap());
        assert_eq!(
            SpirvPackArchive::from_bytes(Arc::clone(&f16_bytes), f16_profile, SPV_CAP_NONE).err(),
            Some(SpirvPackError::UnsupportedCapabilities {
                required: SPV_CAP_FLOAT16,
                supported: SPV_CAP_NONE,
            })
        );
        let f16_archive =
            SpirvPackArchive::from_bytes(f16_bytes, profile, SPV_CAP_FLOAT16).unwrap();
        let runtime_key =
            SpirvCacheKey::compute_for_profile(profile, "f16_shader", "vs_main", Some("fs_main"));
        assert_eq!(f16_archive.lookup(runtime_key), Some(sample_pair(40)));

        // Corrupted header or payload must reject.
        let mut bad_hdr = bytes.to_vec();
        bad_hdr[12] ^= 0x01;
        assert_eq!(
            SpirvPackArchive::from_bytes(Arc::from(bad_hdr), profile, SPV_CAP_NONE).err(),
            Some(SpirvPackError::HeaderChecksumMismatch)
        );
        let mut bad_payload = bytes.to_vec();
        let last_payload = bad_payload.len() - FSPK_TRAILER_BYTES - 1;
        bad_payload[last_payload] ^= 0x80;
        assert_eq!(
            SpirvPackArchive::from_bytes(Arc::from(bad_payload), profile, SPV_CAP_NONE).err(),
            Some(SpirvPackError::PayloadChecksumMismatch)
        );
    }

    #[test]
    fn two_layer_cache_prefers_readonly_spvpack_and_falls_back_to_writable_cachedir() {
        let profile = SpirvTargetProfile::vulkan_portable_v1_3();
        let dir =
            std::env::temp_dir().join(format!("forgeax-spv-two-layer-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        // Build Layer 2a AOT pack containing `shader_aot`.
        let mut builder = SpirvPackBuilder::new(profile);
        let aot_pair = sample_pair(100);
        builder.insert("shader_aot", "vs_main", Some("fs_main"), aot_pair.clone());
        let pack_bytes: Arc<[u8]> = Arc::from(builder.finish().unwrap());
        let archive = SpirvPackArchive::from_bytes(pack_bytes, profile, SPV_CAP_NONE).unwrap();

        // Populate Layer 2b writable cacheDir with `shader_runtime`.
        let rt_pair = sample_pair(200);
        {
            let mut writer_cache = PersistentSpirvCache::with_dir(Some(dir.clone()));
            let rt_key = writer_cache.key_for("shader_runtime", "vs_main", Some("fs_main"));
            writer_cache.store_async(rt_key, &rt_pair);
        }

        // Mount both layers together.
        let cache = PersistentSpirvCache::with_layers(profile, vec![archive], Some(dir.clone()));
        let aot_key = cache.key_for("shader_aot", "vs_main", Some("fs_main"));
        let rt_key = cache.key_for("shader_runtime", "vs_main", Some("fs_main"));
        let miss_key = cache.key_for("shader_miss", "vs_main", None);

        assert_eq!(cache.load(aot_key), Some(aot_pair));
        assert_eq!(cache.load(rt_key), Some(rt_pair));
        assert_eq!(cache.load(miss_key), None);
        assert_eq!(
            cache.stats(),
            SpirvCacheStats {
                pack_hits: 1,
                disk_hits: 1,
                misses: 0,
            }
        );
        // Layer 2a hit must not write any duplicate `.fspv` file into Layer 2b cacheDir.
        let entries: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0], rt_key.filename());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spirv_profile_keys_separate_options_and_entry_points() {
        let p_portable = SpirvTargetProfile::vulkan_portable_v1_3();
        let mut p_labeled = p_portable;
        p_labeled.options_flags |= SPV_OPT_LABEL_VARYINGS;
        let k1 = SpirvCacheKey::compute_for_profile(p_portable, "code", "vs_main", Some("fs_main"));
        let k2 = SpirvCacheKey::compute_for_profile(p_labeled, "code", "vs_main", Some("fs_main"));
        let k3 = SpirvCacheKey::compute_for_profile(p_portable, "code", "vs_main", None);
        assert_ne!(k1, k2);
        assert_ne!(k1, k3);
    }

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    #[test]
    fn naga_aot_compile_roundtrips_through_spvpack_archive_and_persistent_cache() {
        let wgsl = r#"
@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.25, 0.5, 0.75, 1.0);
}
"#;
        let profile = SpirvTargetProfile::vulkan_portable_v1_3();
        let compiled = compile_wgsl_to_separate_spirv(wgsl, "vs_main", Some("fs_main"), profile)
            .expect("naga WGSL->SPIR-V compile")
            .expect("expected valid separate SPIR-V pair");
        assert_eq!(compiled.vs_words.first().copied(), Some(SPIRV_MAGIC));
        assert_eq!(
            compiled.fs_words.as_ref().and_then(|w| w.first().copied()),
            Some(SPIRV_MAGIC)
        );

        let mut builder = SpirvPackBuilder::new(profile);
        builder.insert(wgsl, "vs_main", Some("fs_main"), compiled.clone());
        let pack_bytes = builder.finish().expect("spvpack finish");

        let archive = SpirvPackArchive::from_bytes(Arc::from(pack_bytes), profile, SPV_CAP_NONE)
            .expect("spvpack archive validate");
        assert_eq!(archive.header().entry_count, 1);
        let key = SpirvCacheKey::compute_for_profile(profile, wgsl, "vs_main", Some("fs_main"));
        assert_eq!(archive.lookup(key), Some(compiled));
    }
}
