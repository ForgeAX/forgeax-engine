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
/// Remaps sparse 4-BGL Group 2 WGSL bindings (e.g. `@group(2) @binding(14)` `s_light_tree`) to the
/// dense sequential Vulkan descriptor bindings produced by `wgpu-hal`'s Vulkan BGL compaction.
pub const SPV_OPT_COMPACT_4BGL_BINDINGS: u32 = 1 << 7;
/// Indicates that `forward_extras` (`@group(2) @binding(17..=21)`) are absent from `bgl_mesh_scene`
/// (`max_sampled_textures_per_shader_stage < 20`).
pub const SPV_OPT_NO_FORWARD_EXTRAS: u32 = 1 << 8;
/// Indicates that `@group(2) @binding(23) t_shadow_point` (`texture_depth_cube_array`) is absent
/// from `bgl_mesh_scene` (adapter lacks `DownlevelFlags::CUBE_ARRAY_TEXTURES`).
pub const SPV_OPT_NO_POINT_SHADOW: u32 = 1 << 9;
/// Clears `Decoration::Invariant` on Fragment `StorageClass::Input` `BuiltIn::FragCoord` while
/// preserving `Decoration::Invariant` on Vertex `StorageClass::Output` `BuiltIn::Position`
/// (Khronos SPIR-V spec section 3.20 forbids `Invariant` on `Input` variables; Qualcomm Adreno
/// `libllvm-qgl.so` crashes with SIGSEGV in `CreateQGLCShader` if `FragCoord` carries `Invariant`).
pub const SPV_OPT_FRAGMENT_FRAGCOORD_NO_INVARIANT: u32 = 1 << 10;
/// Compacts Group 2 (`bgl_mesh_scene`) WGSL bindings in strictly ascending WGSL binding order
/// (matching `wgpu-core::device::bgl::EntryMap::from_entries`'s `sort_unstable_keys()`).
/// Invalidates stale on-disk `spv_v1/*.fspv` caches and `.spvpack` archives built with the earlier
/// unsorted `[..., 27, 29, 30, 28]` order where `s_instance_payload` (@binding(29)) collided with
/// `s_raw_shadow` (@binding(28) sampler).
pub const SPV_OPT_SORTED_4BGL_BINDINGS: u32 = 1 << 11;
/// Validates across all layout tiers (including compact+extras+point where `extended_lighting` is
/// false) that every Group 2 binding statically referenced by the selected entry points exists in
/// the target tier's BGL, returning `Ok(None)` otherwise so `fake_missing_bindings` can never alias
/// omitted bindings onto compacted slots. Also invalidates any cache/archive emitted prior to this
/// check.
pub const SPV_OPT_STRICT_GROUP2_BINDINGS: u32 = 1 << 12;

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
                | SPV_OPT_SCENE_4BGL
                | SPV_OPT_COMPACT_4BGL_BINDINGS
                | SPV_OPT_FRAGMENT_FRAGCOORD_NO_INVARIANT
                | SPV_OPT_SORTED_4BGL_BINDINGS
                | SPV_OPT_STRICT_GROUP2_BINDINGS,
            required_capabilities: SPV_CAP_NONE,
        }
    }

    pub const fn vulkan_portable_v1_3_for_extended_lighting(extended_lighting: bool) -> Self {
        Self::vulkan_portable_v1_3_for_scene_layout_full(extended_lighting, true, true)
    }

    pub const fn vulkan_portable_v1_3_for_scene_layout(
        extended_lighting: bool,
        forward_extras: bool,
    ) -> Self {
        Self::vulkan_portable_v1_3_for_scene_layout_full(extended_lighting, forward_extras, true)
    }

    pub const fn vulkan_portable_v1_3_for_scene_layout_full(
        extended_lighting: bool,
        forward_extras: bool,
        point_shadow: bool,
    ) -> Self {
        let mut profile = Self::vulkan_portable_v1_3();
        if extended_lighting {
            // Extended lighting adds bindings 8..=13 and 15 to Group 2, making 0..=27 dense
            // (when forward_extras && point_shadow) so WGSL bindings map directly without compaction.
            profile.options_flags &= !SPV_OPT_COMPACT_4BGL_BINDINGS;
        }
        if !forward_extras {
            profile.options_flags |= SPV_OPT_NO_FORWARD_EXTRAS;
        }
        if !point_shadow {
            profile.options_flags |= SPV_OPT_NO_POINT_SHADOW;
        }
        profile
    }

    pub const fn vulkan_portable_v1_3_for_limits(limits: &wgpu::Limits) -> Self {
        Self::vulkan_portable_v1_3_for_caps(None, limits)
    }

    pub const fn vulkan_portable_v1_3_for_caps(
        downlevel_flags: Option<wgpu::DownlevelFlags>,
        limits: &wgpu::Limits,
    ) -> Self {
        let extended_lighting =
            crate::scene_gpu::supports_extended_lighting_for_limits(false, limits);
        let forward_extras = crate::scene_gpu::supports_forward_extras_for_limits(limits);
        let point_shadow = match downlevel_flags {
            Some(flags) => {
                flags.contains(wgpu::DownlevelFlags::CUBE_ARRAY_TEXTURES)
                    && limits.max_texture_array_layers >= 6
            }
            None => limits.max_texture_array_layers >= 6,
        };
        Self::vulkan_portable_v1_3_for_scene_layout_full(
            extended_lighting,
            forward_extras,
            point_shadow,
        )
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
                    crate::platform_log::log_info(
                        "ForgeaxWgpu",
                        &format!(
                            "[kernel-wgpu] loaded AOT SPIR-V pack from VFS/memory: {} entries ({} KiB)",
                            archive.header().entry_count,
                            bytes.len() / 1024
                        ),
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
            crate::platform_log::log_info(
                "ForgeaxWgpu",
                &format!(
                    "[kernel-wgpu] loaded AOT SPIR-V pack from {}: {} entries ({} KiB)",
                    path.display(),
                    archive.header().entry_count,
                    meta.len() / 1024
                ),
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
        let limits = device.limits();
        let downlevel_flags = Some(adapter.get_downlevel_capabilities().flags);
        let profile = SpirvTargetProfile::vulkan_portable_v1_3_for_caps(downlevel_flags, &limits);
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

    let mut module = naga_wgsl::parse_str(wgsl).map_err(|e| e.emit_to_string(wgsl))?;
    // Pipeline-overridable constants require per-PSO specialization; fall back cleanly.
    if !module.overrides.is_empty() {
        return Ok(None);
    }
    let Some(vs_ep_idx) = module
        .entry_points
        .iter()
        .position(|ep| ep.stage == ShaderStage::Vertex && ep.name == vs_entry)
    else {
        return Ok(None);
    };
    let fs_ep_idx = match fs_entry {
        Some(fs_ep) => {
            let Some(idx) = module
                .entry_points
                .iter()
                .position(|ep| ep.stage == ShaderStage::Fragment && ep.name == fs_ep)
            else {
                return Ok(None);
            };
            Some(idx)
        }
        None => None,
    };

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
    // Drive Naga `spv::BindingMap` from the single-source-of-truth Group 2 binding table sorted
    // ascending by WGSL binding index, matching `wgpu-core::device::bgl::EntryMap::from_entries`
    // so Vulkan `PASSTHROUGH_SHADERS` always match `wgpu-hal/vulkan`'s compressed slot indices `0..len`.
    let mut binding_map = spv::BindingMap::new();
    let extended_lighting = (profile.options_flags & SPV_OPT_COMPACT_4BGL_BINDINGS) == 0;
    let forward_extras = (profile.options_flags & SPV_OPT_NO_FORWARD_EXTRAS) == 0;
    let point_shadow = (profile.options_flags & SPV_OPT_NO_POINT_SHADOW) == 0;
    let mut group2_bindings = crate::scene_gpu::mesh_scene_group2_bindings(
        extended_lighting,
        forward_extras,
        point_shadow,
    );
    group2_bindings.sort_unstable();
    // Unconditionally verify across ALL layout tiers (including compact `extended=false,
    // extras=true, point=true` where bindings 8..=13 and 15 are omitted while logical 14 compacts
    // to slot 8) that every `@group(2)` binding statically referenced by the selected entry point(s)
    // exists in `group2_bindings`. Otherwise Naga's `fake_missing_bindings` would preserve the
    // omitted WGSL binding number and alias it onto a compacted slot of a different descriptor type.
    // Unused global declarations are omitted by Naga single-entry-point emission and ignored here.
    let ep_uses_omitted_group2_binding = |ep_idx: usize| -> bool {
        let ep_info = info.get_entry_point(ep_idx);
        module.global_variables.iter().any(|(handle, var)| {
            !ep_info[handle].is_empty()
                && var.binding.is_some_and(|rb| {
                    rb.group == crate::scene_gpu::MESH_SCENE_GROUP_INDEX
                        && !group2_bindings.contains(&rb.binding)
                })
        })
    };
    if ep_uses_omitted_group2_binding(vs_ep_idx)
        || fs_ep_idx.is_some_and(ep_uses_omitted_group2_binding)
    {
        return Ok(None);
    }
    for (dense_idx, &wgsl_binding) in group2_bindings.iter().enumerate() {
        let dense_binding = dense_idx as u32;
        if wgsl_binding != dense_binding {
            binding_map.insert(
                wgpu::naga::ResourceBinding {
                    group: crate::scene_gpu::MESH_SCENE_GROUP_INDEX,
                    binding: wgsl_binding,
                },
                spv::BindingInfo {
                    descriptor_set: crate::scene_gpu::MESH_SCENE_GROUP_INDEX,
                    binding: dense_binding,
                    binding_array_size: None,
                },
            );
        }
    }
    let options = spv::Options {
        lang_version: (profile.spv_major, profile.spv_minor),
        flags,
        binding_map,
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
        let words = if clear_naga_fragment_position_invariant(&mut module) {
            let Ok(words) = spv::write_vec(&module, &info, &options, Some(&fs_pipeline)) else {
                return Ok(None);
            };
            words
        } else if let Some(stripped) = strip_wgsl_invariant_attribute(wgsl) {
            let fs_mod = naga_wgsl::parse_str(&stripped).map_err(|e| e.emit_to_string(&stripped))?;
            let fs_info = Validator::new(ValidationFlags::all(), Capabilities::all())
                .validate(&fs_mod)
                .map_err(|e| e.emit_to_string(&stripped))?;
            let Ok(words) = spv::write_vec(&fs_mod, &fs_info, &options, Some(&fs_pipeline)) else {
                return Ok(None);
            };
            words
        } else {
            let Ok(words) = spv::write_vec(&module, &info, &options, Some(&fs_pipeline)) else {
                return Ok(None);
            };
            words
        };
        Some(words)
    } else {
        None
    };

    Ok(Some(CachedSpirvPair { vs_words, fs_words }))
}

/// Blanks WGSL `@invariant` attributes outside line/block comments with ASCII spaces while
/// preserving line breaks and byte offsets. Used to build fragment-stage `ShaderModule`s on
/// Vulkan and OpenGL ES without emitting illegal `Invariant` on `FragCoord` / `gl_FragCoord`.
pub(crate) fn strip_wgsl_invariant_attribute(wgsl: &str) -> Option<String> {
    if !wgsl.contains("invariant") {
        return None;
    }
    let bytes = wgsl.as_bytes();
    let mut out = bytes.to_vec();
    let len = bytes.len();
    let mut i = 0usize;
    let mut changed = false;

    while i < len {
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i = skip_wgsl_block_comment(bytes, i);
            continue;
        }
        if bytes[i] == b'@' {
            let mut j = i + 1;
            loop {
                while j < len && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j + 1 < len && bytes[j] == b'/' && bytes[j + 1] == b'/' {
                    j += 2;
                    while j < len && bytes[j] != b'\n' {
                        j += 1;
                    }
                } else if j + 1 < len && bytes[j] == b'/' && bytes[j + 1] == b'*' {
                    j = skip_wgsl_block_comment(bytes, j);
                } else {
                    break;
                }
            }
            const KW: &[u8] = b"invariant";
            let end = j + KW.len();
            let boundary_ok =
                end <= len && (end == len || !(bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_'));
            if boundary_ok && &bytes[j..end] == KW {
                for b in &mut out[i..end] {
                    if *b != b'\n' && *b != b'\r' {
                        *b = b' ';
                    }
                }
                changed = true;
                i = end;
                continue;
            }
        }
        i += 1;
    }

    if changed {
        String::from_utf8(out).ok()
    } else {
        None
    }
}

fn skip_wgsl_block_comment(bytes: &[u8], start: usize) -> usize {
    let len = bytes.len();
    let mut i = start + 2;
    let mut depth = 1usize;
    while i < len && depth > 0 {
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            depth += 1;
            i += 2;
        } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
            depth -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

#[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
fn clear_naga_fragment_position_invariant(module: &mut wgpu::naga::Module) -> bool {
    use wgpu::naga::{Binding, BuiltIn, ShaderStage, Type, TypeInner};

    let mut replacements: Vec<(wgpu::naga::Handle<Type>, Type)> = Vec::new();
    for (handle, ty) in module.types.iter() {
        let TypeInner::Struct { ref members, span } = ty.inner else {
            continue;
        };
        let has_inv = members.iter().any(|m| {
            matches!(
                m.binding,
                Some(Binding::BuiltIn(BuiltIn::Position { invariant: true }))
            )
        });
        if !has_inv {
            continue;
        }
        let mut new_members = members.clone();
        for member in &mut new_members {
            if let Some(Binding::BuiltIn(BuiltIn::Position { ref mut invariant })) = member.binding {
                *invariant = false;
            }
        }
        replacements.push((
            handle,
            Type {
                name: ty.name.clone(),
                inner: TypeInner::Struct {
                    members: new_members,
                    span,
                },
            },
        ));
    }

    for (_, ref new_ty) in &replacements {
        if module.types.get(new_ty).is_some() {
            return false;
        }
    }
    for (handle, new_ty) in replacements {
        module.types.replace(handle, new_ty);
    }

    for ep in &mut module.entry_points {
        if ep.stage != ShaderStage::Fragment {
            continue;
        }
        for arg in &mut ep.function.arguments {
            if let Some(Binding::BuiltIn(BuiltIn::Position { ref mut invariant })) = arg.binding {
                *invariant = false;
            }
        }
    }
    true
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

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    #[test]
    fn spirv_group2_bindings_match_wgpu_hal_vulkan_compressed_slots() {
        use std::collections::HashMap;
        // SPIR-V OpDecorate (opcode 71), Decoration::DescriptorSet (34), Decoration::Binding (33).
        const OP_DECORATE: u16 = 71;
        const DEC_BINDING: u32 = 33;
        const DEC_DESCRIPTOR_SET: u32 = 34;

        let wgsl = r#"
struct Dummy { v: vec4<f32> };
struct ProbeTable { data: array<vec4<f32>, 50> };
struct PlanarUniform { vp: mat4x4<f32>, plane: vec4<f32>, params: vec4<f32>, capture: vec4<f32> };
@group(2) @binding(0) var<storage, read> s_objects: array<Dummy>;
@group(2) @binding(1) var<storage, read> s_lights: array<Dummy>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(3) var s_shadow: sampler_comparison;
@group(2) @binding(4) var<storage, read> s_joints: array<Dummy>;
@group(2) @binding(5) var t_env: texture_cube<f32>;
@group(2) @binding(6) var s_env: sampler;
@group(2) @binding(7) var t_backdrop: texture_2d<f32>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<Dummy>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(2) @binding(17) var t_hzb: texture_2d<f32>;
@group(2) @binding(18) var t_ssr_history: texture_2d<f32>;
@group(2) @binding(19) var t_ssao_mask: texture_2d<f32>;
@group(2) @binding(20) var t_probe_pmrem_array: texture_2d_array<f32>;
@group(2) @binding(21) var<uniform> u_probe_table: ProbeTable;
@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;
@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;
@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;
@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;
@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;
@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarUniform;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    let a = s_objects[0].v + s_lights[0].v + s_joints[0].v;
    return vec4<f32>(f32(vid) + a.x, a.y, a.z, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
    let sh = textureSampleCompareLevel(t_shadow_csm, s_shadow, vec2<f32>(0.5, 0.5), 0, 0.5);
    let sp = textureSampleCompareLevel(t_shadow_spot, s_shadow, vec2<f32>(0.5, 0.5), 0, 0.5);
    let pt_sh = textureSampleCompareLevel(t_shadow_point, s_shadow, vec3<f32>(1.0, 0.0, 0.0), 0, 0.5);
    let env = textureSampleLevel(t_env, s_env, vec3<f32>(0.0, 1.0, 0.0), 0.0);
    let bd = textureSampleLevel(t_backdrop, s_env, vec2<f32>(0.5, 0.5), 0.0);
    let lt = s_light_tree[0].v.x;
    let cl = f32(s_cluster_data[0]);
    let hzb = textureLoad(t_hzb, vec2<i32>(0, 0), 0).r;
    let ssr = textureSampleLevel(t_ssr_history, s_env, vec2<f32>(0.5, 0.5), 0.0).r;
    let ao = textureSampleLevel(t_ssao_mask, s_env, vec2<f32>(0.5, 0.5), 0.0).r;
    let pr = textureSampleLevel(t_probe_pmrem_array, s_env, vec2<f32>(0.5, 0.5), 0, 0.0).r;
    let pt = u_probe_table.data[0].x;
    let ltc = textureSampleLevel(t_ltc_lambert, s_env, vec2<f32>(0.5, 0.5), 0.0).r
        + textureSampleLevel(t_ltc_ggx, s_env, vec2<f32>(0.5, 0.5), 0.0).r;
    let pl = textureSampleLevel(t_planar_reflection, s_env, vec2<f32>(0.5, 0.5), 0.0).r
        + u_planar_reflection.capture.x;
    let obj = s_objects[0].v.x + s_lights[0].v.x;
    return vec4<f32>(sh + sp + pt_sh + lt + cl + obj, env.g + hzb + ssr + ltc, bd.b + ao + pr + pt + pl, 1.0);
}
"#;
        let profile = SpirvTargetProfile::vulkan_portable_v1_3_for_extended_lighting(true);
        let compiled = compile_wgsl_to_separate_spirv(wgsl, "vs_main", Some("fs_main"), profile)
            .expect("naga WGSL->SPIR-V compile")
            .expect("expected valid separate SPIR-V pair");

        let collect_group2_bindings = |words: &[u32]| -> Vec<u32> {
            assert_eq!(words.first().copied(), Some(SPIRV_MAGIC));
            let mut desc_sets: HashMap<u32, u32> = HashMap::new();
            let mut bindings: HashMap<u32, u32> = HashMap::new();
            let mut pc = 5usize; // skip 5-word SPIR-V header
            while pc < words.len() {
                let head = words[pc];
                let word_count = (head >> 16) as usize;
                let opcode = (head & 0xFFFF) as u16;
                assert!(word_count >= 1 && pc + word_count <= words.len());
                if opcode == OP_DECORATE && word_count >= 4 {
                    let target_id = words[pc + 1];
                    let decoration = words[pc + 2];
                    let value = words[pc + 3];
                    if decoration == DEC_DESCRIPTOR_SET {
                        desc_sets.insert(target_id, value);
                    } else if decoration == DEC_BINDING {
                        bindings.insert(target_id, value);
                    }
                }
                pc += word_count;
            }
            let mut g2: Vec<u32> = desc_sets
                .into_iter()
                .filter_map(|(id, set)| {
                    if set == crate::scene_gpu::MESH_SCENE_GROUP_INDEX {
                        bindings.get(&id).copied()
                    } else {
                        None
                    }
                })
                .collect();
            g2.sort_unstable();
            g2
        };

        // `wgpu-core::device::bgl::EntryMap::from_entries` sorts all layout entries ascending by
        // WGSL binding before `wgpu-hal/vulkan` assigns dense descriptor indices `0..len`.
        let expected: Vec<u32> = (0..=30).collect();
        assert_eq!(crate::scene_gpu::MESH_SCENE_BGL_BINDINGS, expected);

        let vs_g2 = collect_group2_bindings(&compiled.vs_words);
        assert_eq!(vs_g2, vec![0, 1, 4]);

        let fs_words = compiled.fs_words.as_ref().expect("fragment SPIR-V");
        let fs_g2 = collect_group2_bindings(fs_words);
        assert_eq!(
            fs_g2,
            vec![0, 1, 2, 3, 5, 6, 7, 14, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]
        );
        assert!(
            fs_g2.contains(&crate::scene_gpu::MESH_SCENE_CLUSTER_DATA_BINDING),
            "fragment SPIR-V must decorate s_cluster_data at compressed slot {}",
            crate::scene_gpu::MESH_SCENE_CLUSTER_DATA_BINDING
        );
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_LIGHT_TREE_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_HZB_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_SSR_HISTORY_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_SSAO_MASK_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_PROBE_PMREM_ARRAY_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_PROBE_TABLE_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_SHADOW_SPOT_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_SHADOW_POINT_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_LTC_LAMBERT_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_LTC_GGX_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING));
        assert!(fs_g2.contains(&crate::scene_gpu::MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING));
    }

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    #[test]
    fn naga_aot_compacts_sparse_scene_4bgl_group2_bindings_for_vulkan_passthrough() {
        let wgsl = r#"
struct LightRow { data: vec4<f32> };
struct LightTreeNode { box_min: vec3<f32>, skip: u32, box_max: vec3<f32>, light: u32 };
@group(2) @binding(1) var<storage, read> s_lights: array<LightRow>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
    let idx = s_light_tree[0u].light;
    return s_lights[idx].data;
}
"#;
        let profile = SpirvTargetProfile::vulkan_portable_v1_3();
        assert_ne!(profile.options_flags & SPV_OPT_COMPACT_4BGL_BINDINGS, 0);

        let mut legacy = profile;
        legacy.options_flags &= !SPV_OPT_COMPACT_4BGL_BINDINGS;
        assert_ne!(
            profile.codegen_fingerprint(),
            legacy.codegen_fingerprint(),
            "enabling dense 4-BGL binding compaction must invalidate stale SPIR-V caches"
        );

        let compiled = compile_wgsl_to_separate_spirv(wgsl, "vs_main", Some("fs_main"), profile)
            .expect("naga WGSL->SPIR-V compile")
            .expect("expected valid separate SPIR-V pair");
        let fs_words = compiled.fs_words.as_ref().expect("fragment SPIR-V");

        // Parse OpDecorate (opcode 71): Decoration::Binding = 33, Decoration::DescriptorSet = 34.
        let mut sets: BTreeMap<u32, u32> = BTreeMap::new();
        let mut bindings: BTreeMap<u32, u32> = BTreeMap::new();
        let mut i = 5usize; // skip 5-word SPIR-V header
        while i < fs_words.len() {
            let word0 = fs_words[i];
            let word_count = (word0 >> 16) as usize;
            let opcode = word0 & 0xffff;
            assert!(word_count >= 1 && i + word_count <= fs_words.len());
            if opcode == 71 && word_count >= 4 {
                let target_id = fs_words[i + 1];
                let decoration = fs_words[i + 2];
                let literal = fs_words[i + 3];
                if decoration == 34 {
                    sets.insert(target_id, literal);
                } else if decoration == 33 {
                    bindings.insert(target_id, literal);
                }
            }
            i += word_count;
        }

        let mut group2_bindings: Vec<u32> = sets
            .iter()
            .filter_map(|(&id, &set)| (set == 2).then(|| bindings.get(&id).copied()).flatten())
            .collect();
        group2_bindings.sort_unstable();
        // s_lights stays at Binding 1; sparse @group(2) @binding(14) s_light_tree compacts to 8.
        assert_eq!(group2_bindings, vec![1, 8]);
    }

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    #[test]
    fn spirv_profile_matches_scene_gpu_7_ssbo_and_forward_extras_thresholds() {
        let mut limits = wgpu::Limits::default();
        limits.max_sampled_textures_per_shader_stage = 28;
        limits.max_storage_buffers_per_shader_stage = 7;
        limits.max_texture_array_layers = 64;

        // 7 SSBOs must keep compaction enabled (extended_lighting == false, matching executor.rs >= 8).
        let p_7ssbo = SpirvTargetProfile::vulkan_portable_v1_3_for_limits(&limits);
        assert_ne!(
            p_7ssbo.options_flags & SPV_OPT_COMPACT_4BGL_BINDINGS,
            0,
            "7 SSBOs must compact Group 2 bindings identically to Scene4BglState"
        );
        assert_eq!(p_7ssbo.options_flags & SPV_OPT_NO_FORWARD_EXTRAS, 0);

        // 8 SSBOs enables extended_lighting (dense 0..=27,29, no compaction).
        limits.max_storage_buffers_per_shader_stage = 8;
        let p_8ssbo = SpirvTargetProfile::vulkan_portable_v1_3_for_limits(&limits);
        assert_eq!(p_8ssbo.options_flags & SPV_OPT_COMPACT_4BGL_BINDINGS, 0);
        assert_eq!(p_8ssbo.options_flags & SPV_OPT_NO_FORWARD_EXTRAS, 0);

        // < 20 sampled textures disables forward_extras and sets SPV_OPT_NO_FORWARD_EXTRAS.
        limits.max_sampled_textures_per_shader_stage = 16;
        let p_low_tex = SpirvTargetProfile::vulkan_portable_v1_3_for_limits(&limits);
        assert_ne!(p_low_tex.options_flags & SPV_OPT_COMPACT_4BGL_BINDINGS, 0);
        assert_ne!(p_low_tex.options_flags & SPV_OPT_NO_FORWARD_EXTRAS, 0);
        assert_ne!(p_low_tex.codegen_fingerprint(), p_7ssbo.codegen_fingerprint());

        // Missing CUBE_ARRAY_TEXTURES sets SPV_OPT_NO_POINT_SHADOW and declines shaders referencing @binding(23).
        let p_no_point = SpirvTargetProfile::vulkan_portable_v1_3_for_caps(
            Some(wgpu::DownlevelFlags::empty()),
            &limits,
        );
        assert_ne!(p_no_point.options_flags & SPV_OPT_NO_POINT_SHADOW, 0);
        let wgsl_with_point = r#"
@group(2) @binding(3) var s_shadow: sampler_comparison;
@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
    let v = textureSampleCompareLevel(t_shadow_point, s_shadow, vec3<f32>(1.0, 0.0, 0.0), 0, 0.5);
    return vec4<f32>(v);
}
"#;
        assert!(
            compile_wgsl_to_separate_spirv(wgsl_with_point, "vs_main", Some("fs_main"), p_no_point)
                .expect("point shadow decline")
                .is_none(),
            "passthrough SPIR-V must fall back when shader uses @binding(23) under !point_shadow"
        );

        // Shaders that reference omitted forward_extras bindings (e.g. @group(2) @binding(17))
        // must decline passthrough SPIR-V compilation when SPV_OPT_NO_FORWARD_EXTRAS is active.
        let wgsl_with_hzb = r#"
@group(2) @binding(17) var t_hzb: texture_2d<f32>;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
    return textureLoad(t_hzb, vec2<i32>(0, 0), 0);
}
"#;
        let declined = compile_wgsl_to_separate_spirv(wgsl_with_hzb, "vs_main", Some("fs_main"), p_low_tex)
            .expect("compile_wgsl_to_separate_spirv should return Ok(None)");
        assert!(
            declined.is_none(),
            "passthrough SPIR-V must fall back when shader uses Group 2 bindings omitted by !forward_extras"
        );

        // Base Group 2 shader (bindings 1, 14, 16) still compiles cleanly under !forward_extras.
        let wgsl_base = r#"
struct Row { v: vec4<f32> };
@group(2) @binding(1) var<storage, read> s_lights: array<Row>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<Row>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
    return s_lights[0].v + s_light_tree[0].v + vec4<f32>(f32(s_cluster_data[0]));
}
"#;
        let compiled_base =
            compile_wgsl_to_separate_spirv(wgsl_base, "vs_main", Some("fs_main"), p_low_tex)
                .expect("base shader compile")
                .expect("base shader should compile cleanly with !forward_extras");
        assert!(compiled_base.fs_words.is_some());
    }

    #[test]
    fn strip_wgsl_invariant_preserves_byte_offsets_and_ignores_comments_and_identifiers() {
        let src = r#"
// @invariant in line comment
/* outer /* @invariant */ nested */
struct VsOut {
    @builtin(position) @invariant clip: vec4<f32>,
    @/* c */invariant @location(0) uv: vec2<f32>,
};
fn helper() -> i32 {
    let invariant_count = 3;
    return invariant_count;
}
"#;
        let stripped = strip_wgsl_invariant_attribute(src).expect("must strip live @invariant");
        assert_eq!(stripped.len(), src.len());
        assert_eq!(stripped.lines().count(), src.lines().count());
        assert!(stripped.contains("// @invariant in line comment"));
        assert!(stripped.contains("/* outer /* @invariant */ nested */"));
        assert!(stripped.contains("let invariant_count = 3;"));
        assert!(!stripped.contains("@invariant clip"));
        assert!(!stripped.contains("@/* c */invariant"));
        assert_eq!(strip_wgsl_invariant_attribute("let invariant = 1; // @invariant"), None);
    }

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    #[test]
    fn naga_aot_preserves_vertex_position_invariant_and_strips_fragment_fragcoord_invariant() {
        fn has_spirv_invariant_decoration(words: &[u32]) -> bool {
            // SPIR-V header is 5 words; instructions encode (word_count << 16) | opcode.
            // Official Khronos SPIR-V: OpDecorate = 71, Decoration::Invariant = 18.
            const OP_DECORATE: u32 = 71;
            const DECORATION_INVARIANT: u32 = 18;
            let mut idx = 5usize;
            while idx < words.len() {
                let word0 = words[idx];
                let count = (word0 >> 16) as usize;
                let opcode = word0 & 0xffff;
                if count == 0 || idx + count > words.len() {
                    break;
                }
                if opcode == OP_DECORATE && count >= 3 && words[idx + 2] == DECORATION_INVARIANT {
                    return true;
                }
                idx += count;
            }
            false
        }

        let wgsl = r#"
struct VsOut {
    @builtin(position) @invariant clip: vec4<f32>,
    @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    var out: VsOut;
    out.clip = vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
    out.uv = vec2<f32>(0.5, 0.5);
    return out;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.uv, in.clip.z, 1.0);
}
"#;
        let profile = SpirvTargetProfile::vulkan_portable_v1_3();
        let compiled = compile_wgsl_to_separate_spirv(wgsl, "vs_main", Some("fs_main"), profile)
            .expect("naga WGSL->SPIR-V compile")
            .expect("expected valid separate SPIR-V pair");
        let fs_words = compiled.fs_words.expect("fragment SPIR-V words");
        assert!(
            has_spirv_invariant_decoration(&compiled.vs_words),
            "vertex SPIR-V must retain OpDecorate Position Invariant"
        );
        assert!(
            !has_spirv_invariant_decoration(&fs_words),
            "fragment SPIR-V must not emit illegal OpDecorate FragCoord Invariant"
        );
    }

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    /// Parses SPIR-V `OpVariable` + `OpTypePointer` + `OpTypeSampler`/`OpTypeImage` + `OpDecorate`
    /// to return `(kind, binding)` pairs for all DescriptorSet 2 variables without `OpName`.
    fn collect_group2_descriptors(words: &[u32]) -> Vec<(&'static str, u32)> {
        const OP_TYPE_IMAGE: u32 = 25;
        const OP_TYPE_SAMPLER: u32 = 26;
        const OP_TYPE_POINTER: u32 = 32;
        const OP_VARIABLE: u32 = 59;
        const OP_DECORATE: u32 = 71;
        const STORAGE_CLASS_STORAGE_BUFFER: u32 = 12;
        const DIM_3D: u32 = 2;

        let mut sampler_types = std::collections::HashSet::new();
        let mut image_dims: BTreeMap<u32, u32> = BTreeMap::new();
        let mut ptr_info: BTreeMap<u32, (u32, u32)> = BTreeMap::new();
        let mut vars: BTreeMap<u32, (u32, u32)> = BTreeMap::new();
        let mut sets: BTreeMap<u32, u32> = BTreeMap::new();
        let mut bindings: BTreeMap<u32, u32> = BTreeMap::new();

        let mut i = 5usize;
        while i < words.len() {
            let word0 = words[i];
            let count = (word0 >> 16) as usize;
            let opcode = word0 & 0xffff;
            assert!(count >= 1 && i + count <= words.len());
            match opcode {
                OP_TYPE_SAMPLER if count >= 2 => {
                    sampler_types.insert(words[i + 1]);
                }
                OP_TYPE_IMAGE if count >= 4 => {
                    image_dims.insert(words[i + 1], words[i + 3]);
                }
                OP_TYPE_POINTER if count >= 4 => {
                    ptr_info.insert(words[i + 1], (words[i + 2], words[i + 3]));
                }
                OP_VARIABLE if count >= 4 => {
                    vars.insert(words[i + 2], (words[i + 1], words[i + 3]));
                }
                OP_DECORATE if count >= 4 => {
                    let target_id = words[i + 1];
                    let decoration = words[i + 2];
                    let literal = words[i + 3];
                    if decoration == 34 {
                        sets.insert(target_id, literal);
                    } else if decoration == 33 {
                        bindings.insert(target_id, literal);
                    }
                }
                _ => {}
            }
            i += count;
        }

        let mut out = Vec::new();
        for (&id, &set) in &sets {
            if set != crate::scene_gpu::MESH_SCENE_GROUP_INDEX {
                continue;
            }
            let Some(&binding) = bindings.get(&id) else {
                continue;
            };
            let kind = match vars.get(&id) {
                Some(&(_, STORAGE_CLASS_STORAGE_BUFFER)) => "ssbo",
                Some(&(ptr_ty, _)) => match ptr_info.get(&ptr_ty) {
                    Some(&(_, pointee)) if sampler_types.contains(&pointee) => "sampler",
                    Some(&(_, pointee)) if image_dims.get(&pointee) == Some(&DIM_3D) => "image_3d",
                    Some(&(_, pointee)) if image_dims.contains_key(&pointee) => "image_2d",
                    _ => "other",
                },
                None => "other",
            };
            out.push((kind, binding));
        }
        out.sort_unstable_by_key(|&(_, b)| b);
        out
    }

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    #[test]
    fn naga_aot_sorts_group2_bindings_matching_wgpu_entry_map_for_raw_shadow_and_instance_payload() {
        let wgsl = r#"
@group(2) @binding(0) var<storage, read> s_objects: array<vec4<f32>>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(28) var s_raw_shadow: sampler;
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(2) @binding(30) var t_volumetric_fog: texture_3d<f32>;

@vertex
fn vs_shadow(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    let idx = s_instance_payload[0u] + vid;
    return s_objects[idx];
}

@fragment
fn fs_shadow() -> @location(0) vec4<f32> {
    let d = textureSampleLevel(t_shadow_csm, s_raw_shadow, vec2<f32>(0.5, 0.5), 0, 0);
    let fog = textureSampleLevel(t_volumetric_fog, s_raw_shadow, vec3<f32>(0.5), 0.0);
    return vec4<f32>(d, fog.rgb);
}
"#;

        // 1. Both legacy (pre-bit-11) and R1 (bit-11 without bit-12) profiles must produce
        // distinct fingerprints so stale disk entries and `.spvpack` archives cannot be hit.
        let full = SpirvTargetProfile::vulkan_portable_v1_3_for_scene_layout_full(true, true, true);
        let mut legacy = full;
        legacy.options_flags &= !(SPV_OPT_SORTED_4BGL_BINDINGS | SPV_OPT_STRICT_GROUP2_BINDINGS);
        let mut r1_sorted_only = full;
        r1_sorted_only.options_flags &= !SPV_OPT_STRICT_GROUP2_BINDINGS;
        assert_ne!(full.codegen_fingerprint(), legacy.codegen_fingerprint());
        assert_ne!(full.codegen_fingerprint(), r1_sorted_only.codegen_fingerprint());
        assert_ne!(legacy.codegen_fingerprint(), r1_sorted_only.codegen_fingerprint());

        // 2. Full layout (extended=true, extras=true, point=true): 0..=30 are dense; 28/29/30 keep identity.
        let full_compiled = compile_wgsl_to_separate_spirv(wgsl, "vs_shadow", Some("fs_shadow"), full)
            .expect("full compile")
            .expect("full spirv");
        let full_vs = collect_group2_descriptors(&full_compiled.vs_words);
        let full_fs = collect_group2_descriptors(full_compiled.fs_words.as_ref().unwrap());
        assert_eq!(
            full_vs,
            vec![("ssbo", 0), ("ssbo", 29)],
            "s_instance_payload (@binding(29)) must NOT alias s_raw_shadow (@binding(28))"
        );
        assert_eq!(
            full_fs,
            vec![("image_2d", 2), ("sampler", 28), ("image_3d", 30)]
        );

        // 3. Compact+extras layout (extended=false, extras=true, point=true):
        // sorted bindings = [0..=7, 14, 16, 17..=21, 22, 23, 24..=27, 28, 29, 30]
        // -> 28 maps to 21, 29 maps to 22, 30 maps to 23.
        let compact_extras =
            SpirvTargetProfile::vulkan_portable_v1_3_for_scene_layout_full(false, true, true);
        let ce_compiled =
            compile_wgsl_to_separate_spirv(wgsl, "vs_shadow", Some("fs_shadow"), compact_extras)
                .expect("compact+extras compile")
                .expect("compact+extras spirv");
        let ce_vs = collect_group2_descriptors(&ce_compiled.vs_words);
        let ce_fs = collect_group2_descriptors(ce_compiled.fs_words.as_ref().unwrap());
        assert_eq!(ce_vs, vec![("ssbo", 0), ("ssbo", 22)]);
        assert_eq!(
            ce_fs,
            vec![("image_2d", 2), ("sampler", 21), ("image_3d", 23)]
        );

        // 4. Compact base layout (extended=false, extras=false, point=true, e.g. mobile Mali-G610):
        // sorted bindings = [0..=7, 14, 16, 22, 23, 24..=27, 28, 29] -> 28 maps to 16, 29 maps to 17.
        let wgsl_base = r#"
@group(2) @binding(0) var<storage, read> s_objects: array<vec4<f32>>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(28) var s_raw_shadow: sampler;
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;

@vertex
fn vs_shadow(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    let idx = s_instance_payload[0u] + vid;
    return s_objects[idx];
}

@fragment
fn fs_shadow() -> @location(0) vec4<f32> {
    let d = textureSampleLevel(t_shadow_csm, s_raw_shadow, vec2<f32>(0.5, 0.5), 0, 0);
    return vec4<f32>(d);
}
"#;
        let compact_base =
            SpirvTargetProfile::vulkan_portable_v1_3_for_scene_layout_full(false, false, true);
        let cb_compiled =
            compile_wgsl_to_separate_spirv(wgsl_base, "vs_shadow", Some("fs_shadow"), compact_base)
                .expect("compact base compile")
                .expect("compact base spirv");
        let cb_vs = collect_group2_descriptors(&cb_compiled.vs_words);
        let cb_fs = collect_group2_descriptors(cb_compiled.fs_words.as_ref().unwrap());
        assert_eq!(cb_vs, vec![("ssbo", 0), ("ssbo", 17)]);
        assert_eq!(cb_fs, vec![("image_2d", 2), ("sampler", 16)]);
    }

    #[cfg(any(target_os = "android", target_os = "linux", feature = "aot-spv-bake"))]
    #[test]
    fn compact_extras_point_declines_omitted_group2_bindings_and_compiles_valid_and_unused_declarations() {
        // Reproduce compact tier extended=false, extras=true, point=true (sampled=28, storage=7,
        // array_layers=64, CUBE_ARRAY_TEXTURES): bindings 8..=13 and 15 are absent while logical
        // 14 compacts to slot 8 and logical 22 compacts to slot 15.
        let mut limits = wgpu::Limits::default();
        limits.max_sampled_textures_per_shader_stage = 28;
        limits.max_storage_buffers_per_shader_stage = 7;
        limits.max_texture_array_layers = 64;
        let profile = SpirvTargetProfile::vulkan_portable_v1_3_for_caps(
            Some(wgpu::DownlevelFlags::CUBE_ARRAY_TEXTURES),
            &limits,
        );
        assert_ne!(profile.options_flags & SPV_OPT_COMPACT_4BGL_BINDINGS, 0);
        assert_eq!(profile.options_flags & SPV_OPT_NO_FORWARD_EXTRAS, 0);
        assert_eq!(profile.options_flags & SPV_OPT_NO_POINT_SHADOW, 0);

        // 1. Statically referencing omitted @binding(8) in FS must return Ok(None) so Naga's
        // fake_missing_bindings never maps 8 -> 8 alongside logical 14 -> 8 (storage buffer).
        let wgsl_binding8_fs = r#"
@group(2) @binding(8) var t_light_function_atlas: texture_2d<f32>;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
    return textureLoad(t_light_function_atlas, vec2<i32>(0, 0), 0);
}
"#;
        assert!(
            compile_wgsl_to_separate_spirv(wgsl_binding8_fs, "vs_main", Some("fs_main"), profile)
                .expect("binding 8 decline")
                .is_none(),
            "compact+extras+point must reject shader statically reading omitted @binding(8)"
        );

        // 2. Statically referencing omitted @binding(15) in FS must also return Ok(None) so it
        // never aliases logical 22 -> 15.
        let wgsl_binding15_fs = r#"
@group(2) @binding(15) var<storage, read> s_omitted_ext: array<vec4<f32>>;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32(vid), 0.0, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
    return s_omitted_ext[0];
}
"#;
        assert!(
            compile_wgsl_to_separate_spirv(wgsl_binding15_fs, "vs_main", Some("fs_main"), profile)
                .expect("binding 15 decline")
                .is_none(),
            "compact+extras+point must reject shader statically reading omitted @binding(15)"
        );

        // 3. Vertex-only shader statically reading omitted @binding(8) must also return Ok(None).
        let wgsl_binding8_vs = r#"
@group(2) @binding(8) var t_light_function_atlas: texture_2d<f32>;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return textureLoad(t_light_function_atlas, vec2<i32>(i32(vid), 0), 0);
}
"#;
        assert!(
            compile_wgsl_to_separate_spirv(wgsl_binding8_vs, "vs_main", None, profile)
                .expect("vs binding 8 decline")
                .is_none(),
            "compact+extras+point must reject vertex-only shader reading omitted @binding(8)"
        );

        // 4. Valid shader referencing 14, 28, 29, 30 — even with an UNUSED @binding(8) global
        // declaration — must compile cleanly via passthrough with exact sorted SPIR-V bindings
        // and omit the unused @binding(8) from SPIR-V entirely.
        let wgsl_valid_with_unused8 = r#"
@group(2) @binding(8) var t_unused_cloud: texture_2d<f32>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<vec4<f32>>;
@group(2) @binding(28) var s_raw_shadow: sampler;
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(2) @binding(30) var t_volumetric_fog: texture_3d<f32>;

@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    let idx = s_instance_payload[0u] + vid;
    return vec4<f32>(f32(idx), 0.0, 0.0, 1.0);
}

@fragment fn fs_main() -> @location(0) vec4<f32> {
    let fog = textureSampleLevel(t_volumetric_fog, s_raw_shadow, vec3<f32>(0.5), 0.0);
    return s_light_tree[0] + fog;
}
"#;
        let compiled = compile_wgsl_to_separate_spirv(
            wgsl_valid_with_unused8,
            "vs_main",
            Some("fs_main"),
            profile,
        )
        .expect("valid compact+extras+point compile")
        .expect("valid shader with unused @binding(8) must still use passthrough");
        assert_eq!(collect_group2_descriptors(&compiled.vs_words), vec![("ssbo", 22)]);
        assert_eq!(
            collect_group2_descriptors(compiled.fs_words.as_ref().unwrap()),
            vec![("ssbo", 8), ("sampler", 21), ("image_3d", 23)]
        );

        // 5. Out-of-range Group 2 binding (@binding(31)) is also rejected on full layout.
        let full = SpirvTargetProfile::vulkan_portable_v1_3_for_scene_layout_full(true, true, true);
        let wgsl_oob = r#"
@group(2) @binding(31) var<storage, read> s_future: array<vec4<f32>>;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    return s_future[vid];
}
"#;
        assert!(
            compile_wgsl_to_separate_spirv(wgsl_oob, "vs_main", None, full)
                .expect("oob binding decline")
                .is_none(),
            "full layout must reject statically referenced out-of-range Group 2 binding 31"
        );

        // 6. Both legacy (pre-bit-11) and R1 (bit-11 without bit-12) archives and disk entries
        // containing an incompatible @binding(8) shader must fail to mount / fail to hit.
        for stale_mask in [
            SPV_OPT_SORTED_4BGL_BINDINGS | SPV_OPT_STRICT_GROUP2_BINDINGS,
            SPV_OPT_STRICT_GROUP2_BINDINGS,
        ] {
            let mut stale_profile = profile;
            stale_profile.options_flags &= !stale_mask;
            let mut builder = SpirvPackBuilder::new(stale_profile);
            builder.insert(wgsl_binding8_fs, "vs_main", Some("fs_main"), sample_pair(77));
            let pack_bytes: Arc<[u8]> = Arc::from(builder.finish().unwrap());
            assert!(
                matches!(
                    SpirvPackArchive::from_bytes(pack_bytes, profile, SPV_CAP_NONE),
                    Err(SpirvPackError::ProfileMismatch { .. })
                ),
                "stale archive (mask={stale_mask:#x}) must fail to mount under strict profile"
            );

            let dir = std::env::temp_dir().join(format!(
                "forgeax-spv-stale-mask-{}-{stale_mask:x}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::create_dir_all(&dir);
            let stale_key = SpirvCacheKey::compute_for_profile(
                stale_profile,
                wgsl_binding8_fs,
                "vs_main",
                Some("fs_main"),
            );
            std::fs::write(
                dir.join(stale_key.filename()),
                encode_spirv_pair(stale_key, &sample_pair(77)),
            )
            .unwrap();
            let cache = PersistentSpirvCache::with_layers(profile, Vec::new(), Some(dir.clone()));
            let current_key = cache.key_for(wgsl_binding8_fs, "vs_main", Some("fs_main"));
            assert_ne!(current_key, stale_key);
            assert_eq!(
                cache.load(current_key),
                None,
                "stale disk entry (mask={stale_mask:#x}) must not hit under strict profile"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
