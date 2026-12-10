//! Fixed 4-BGL contract and 128-bit integer PSO lookup table.

use std::collections::HashMap;

/// Fixed 4-BindGroupLayout slot assignment matching ForgeAX Standard PBR/Unlit ABI.
pub const BGL_SLOT_VIEW: u32 = 0;
pub const BGL_SLOT_MATERIAL: u32 = 1;
pub const BGL_SLOT_MESH_SCENE: u32 = 2;
pub const BGL_SLOT_INSTANCES: u32 = 3;

/// Explicit fixed 4-BGL scene layout family (`[view, material, scene-objects+lights, instance-rows]`).
pub const LAYOUT_FAMILY_SCENE_4BGL: u16 = 2;

/// Explicit 4-BGL deferred lighting layout family (`[view, deferred-gbuffer, scene-objects+lights, instance-rows]`).
pub const LAYOUT_FAMILY_DEFERRED_LIGHTING: u16 = 3;

/// Explicit 4-BGL forward screen-shadow receiver layout (`[view+screenShadow+skylight+cookie, material, scene+prefilter, instances]`).
pub const LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW: u16 = 10;

/// Explicit 4-BGL position-only depth prepass layout (`[view, material-ubo, objects-only, instances]` — zero texture views).
pub const LAYOUT_FAMILY_DEPTH_POSITION_ONLY: u16 = 11;

/// Explicit 2-BGL forward shadow projection layout (`[view+lights+shadowAtlas+projUniform, sceneDepth]`).
pub const LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT: u16 = 12;

/// Explicit 4-BGL deferred visible-surface layout (`[view, material, scene, instances+prevObjects+temporalView+visibleSurfaceRows]`).
pub const LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE: u16 = 13;

/// Reserved SurfaceId targeting the attached native swapchain surface directly.
pub const SURFACE_SWAPCHAIN_HANDLE: u32 = 0x7FFF_FFFF;

/// Reserved SurfaceId targeting the attached external depth swapchain (e.g. OpenXR
/// `XR_KHR_composition_layer_depth` per-eye depth image) directly.
pub const SURFACE_DEPTH_SWAPCHAIN_HANDLE: u32 = 0x7FFF_FFFE;

/// Canonical View UBO sizing from `packages/render/src/record/view-ubo.ts`.
pub const VIEW_UNIFORM_BYTES: u32 = 1920;
pub const VIEW_UNIFORM_SLOT_STRIDE: u32 = 2048;

/// Pass tag constants (8-bit).
pub const PASS_TAG_FORWARD_OPAQUE: u8 = 0;
pub const PASS_TAG_FORWARD_TRANSPARENT: u8 = 1;
pub const PASS_TAG_SHADOW_DEPTH: u8 = 2;
pub const PASS_TAG_DEPTH_PREPASS: u8 = 3;
pub const PASS_TAG_GBUFFER: u8 = 4;
pub const PASS_TAG_VELOCITY: u8 = 5;
pub const PASS_TAG_CUSTOM: u8 = 16;

/// Render-state bitmask flags decoded by native wgpu PSO compilation.
/// Bits 0..6 are frozen wire bits; bits 7..11 extend depth compare, blend, A2C, and EZPMM metadata.
pub const RENDER_STATE_DEPTH_WRITE: u32 = 1 << 0;
pub const RENDER_STATE_DEPTH_LESS_EQUAL: u32 = 0 << 1;
pub const RENDER_STATE_DEPTH_GREATER_EQUAL: u32 = 1 << 1;
pub const RENDER_STATE_DEPTH_LESS: u32 = 2 << 1;
pub const RENDER_STATE_DEPTH_ALWAYS: u32 = 3 << 1;
pub const RENDER_STATE_CULL_NONE: u32 = 0 << 3;
pub const RENDER_STATE_CULL_BACK: u32 = 1 << 3;
pub const RENDER_STATE_CULL_FRONT: u32 = 2 << 3;
pub const RENDER_STATE_ALPHA_BLEND: u32 = 1 << 5;
pub const RENDER_STATE_ADDITIVE_BLEND: u32 = 1 << 6;
pub const RENDER_STATE_DEPTH_COMPARE_HI: u32 = 1 << 7;
pub const RENDER_STATE_DEPTH_EQUAL: u32 = (0 << 1) | (1 << 7);
pub const RENDER_STATE_DEPTH_GREATER: u32 = (1 << 1) | (1 << 7);
pub const RENDER_STATE_PREMULTIPLIED_BLEND: u32 = 1 << 8;
pub const RENDER_STATE_MULTIPLICATIVE_BLEND: u32 = 1 << 9;
pub const RENDER_STATE_ALPHA_TO_COVERAGE: u32 = 1 << 10;
/// Planner metadata flag on `MaterialMeta::render_state_bits` for EZPMM seeded-depth `Equal`
/// promotion; always stripped before packing into `PsoKey`.
pub const RENDER_STATE_SEEDED_EQUAL: u32 = 1 << 11;
/// Flips triangle winding to clockwise (`wgpu::FrontFace::Cw`) for mirrored/reflected transforms.
pub const RENDER_STATE_FRONT_FACE_CW: u32 = 1 << 12;
/// Planner metadata flag indicating bits `16..=23` carry a per-material stencil reference (`0..=255`).
pub const RENDER_STATE_HAS_STENCIL_REF: u32 = 1 << 13;
pub const RENDER_STATE_STENCIL_REF_SHIFT: u32 = 16;
pub const RENDER_STATE_STENCIL_REF_MASK: u32 = 0xFF << 16;
/// Bitmask of all planner-only metadata bits in `MaterialMeta::render_state_bits` that must be
/// stripped before packing into `PsoKey` so pipeline cache slots never split on planner state.
pub const RENDER_STATE_PLANNER_METADATA_MASK: u32 =
    RENDER_STATE_SEEDED_EQUAL | RENDER_STATE_HAS_STENCIL_REF | RENDER_STATE_STENCIL_REF_MASK;
/// Bitmask covering the 3-bit depth-compare encoding (bits 1..=2 and bit 7).
pub const RENDER_STATE_DEPTH_COMPARE_MASK: u32 = (0x3 << 1) | RENDER_STATE_DEPTH_COMPARE_HI;

/// Packs an 8-bit per-material stencil reference into `MaterialMeta::render_state_bits` metadata.
#[inline]
pub const fn pack_render_state_stencil_ref(stencil_ref: u8) -> u32 {
    RENDER_STATE_HAS_STENCIL_REF | ((stencil_ref as u32) << RENDER_STATE_STENCIL_REF_SHIFT)
}

/// Extracts an optional per-material stencil reference from `MaterialMeta::render_state_bits`.
#[inline]
pub const fn unpack_render_state_stencil_ref(render_state_bits: u32) -> Option<u8> {
    if (render_state_bits & RENDER_STATE_HAS_STENCIL_REF) != 0 {
        Some(((render_state_bits & RENDER_STATE_STENCIL_REF_MASK) >> RENDER_STATE_STENCIL_REF_SHIFT) as u8)
    } else {
        None
    }
}

/// 128-bit integer PSO lookup key: zero strings, zero heap allocations.
///
/// `lo = shader_program_id:32 << 32 | vertex_layout_id:8 << 24 | pass_attachment_id:16 << 8 |
/// pass_tag:8`. The shader field holds the whole handle, generation included, so a program
/// in a reused slot is never mistaken for the one that held the slot before.
#[repr(C)]
#[derive(Debug, Copy, Clone, Eq, PartialEq, Hash, Default)]
pub struct PsoKey {
    pub lo: u64,
    pub hi: u64,
}

impl PsoKey {
    #[inline]
    #[allow(clippy::too_many_arguments)]
    pub const fn pack(
        shader_program_id: u32,
        vertex_layout_id: u16,
        pass_attachment_id: u16,
        pass_tag: u8,
        layout_family_id: u16,
        render_state_bits: u32,
        variant_flags: u16,
    ) -> Self {
        let lo = ((shader_program_id as u64) << 32)
            | (((vertex_layout_id & 0xFF) as u64) << 24)
            | ((pass_attachment_id as u64) << 8)
            | (pass_tag as u64);
        let hi = ((layout_family_id as u64) << 48)
            | ((render_state_bits as u64) << 16)
            | (variant_flags as u64);
        Self { lo, hi }
    }

    /// The shader program handle packed into key words `[w0, w1, w2, w3]`.
    #[inline]
    pub const fn shader_program_id(words: [u32; 4]) -> u32 {
        words[1]
    }

    /// The 32-bit `render_state_bits` field unpacked from key words `[w0, w1, w2, w3]`.
    #[inline]
    pub const fn render_state_bits(words: [u32; 4]) -> u32 {
        (words[2] >> 16) | ((words[3] & 0xFFFF) << 16)
    }

    #[inline]
    pub const fn to_u32x4(self) -> [u32; 4] {
        [
            self.lo as u32,
            (self.lo >> 32) as u32,
            self.hi as u32,
            (self.hi >> 32) as u32,
        ]
    }

    #[inline]
    pub const fn from_u32x4(words: [u32; 4]) -> Self {
        let lo = (words[0] as u64) | ((words[1] as u64) << 32);
        let hi = (words[2] as u64) | ((words[3] as u64) << 32);
        Self { lo, hi }
    }
}

#[derive(Debug, Copy, Clone, Eq, PartialEq)]
pub enum PsoStatus {
    Ready = 0,
    Compiling = 1,
    Failed = 2,
}

#[derive(Debug, Copy, Clone)]
pub struct PsoEntry {
    pub slot_id: u32,
    pub status: PsoStatus,
    pub key: PsoKey,
}

/// Fast deterministic integer PSO cache (FNV-1a/Wyhash-style hasher avoids SipHash overhead).
#[derive(Default)]
pub struct FastU64Hasher(u64);

impl std::hash::Hasher for FastU64Hasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0 ^ 0x9E37_79B9_7F4A_7C15;
        for &b in bytes {
            h = (h ^ b as u64).wrapping_mul(0x100000001B3);
        }
        self.0 = h;
    }

    #[inline]
    fn write_u64(&mut self, i: u64) {
        self.0 = (self.0 ^ i).wrapping_mul(0x517C_C1B7_2722_0A95);
    }

    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
}

#[derive(Default, Clone)]
pub struct FastBuildHasher;

impl std::hash::BuildHasher for FastBuildHasher {
    type Hasher = FastU64Hasher;
    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        FastU64Hasher(0)
    }
}

pub struct PsoTable {
    map: HashMap<PsoKey, PsoEntry, FastBuildHasher>,
    next_slot: u32,
}

impl Default for PsoTable {
    fn default() -> Self {
        Self::new()
    }
}

impl PsoTable {
    pub fn new() -> Self {
        Self {
            map: HashMap::with_capacity_and_hasher(256, FastBuildHasher),
            next_slot: 1,
        }
    }

    #[inline]
    pub fn get(&self, key: PsoKey) -> Option<&PsoEntry> {
        self.map.get(&key)
    }

    pub fn get_or_admit(&mut self, key: PsoKey, initial_status: PsoStatus) -> PsoEntry {
        if let Some(&entry) = self.map.get(&key) {
            return entry;
        }
        let slot_id = self.next_slot;
        self.next_slot = self.next_slot.wrapping_add(1);
        let entry = PsoEntry {
            slot_id,
            status: initial_status,
            key,
        };
        self.map.insert(key, entry);
        entry
    }

    pub fn set_status(&mut self, key: PsoKey, status: PsoStatus) {
        if let Some(entry) = self.map.get_mut(&key) {
            entry.status = status;
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.map.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn clear(&mut self) {
        self.map.clear();
        self.next_slot = 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_state_bits_constants_preserve_legacy_bits_and_extend_cleanly() {
        assert_eq!(RENDER_STATE_DEPTH_WRITE, 1 << 0);
        assert_eq!(RENDER_STATE_DEPTH_LESS_EQUAL, 0 << 1);
        assert_eq!(RENDER_STATE_DEPTH_GREATER_EQUAL, 1 << 1);
        assert_eq!(RENDER_STATE_DEPTH_LESS, 2 << 1);
        assert_eq!(RENDER_STATE_DEPTH_ALWAYS, 3 << 1);
        assert_eq!(RENDER_STATE_CULL_NONE, 0 << 3);
        assert_eq!(RENDER_STATE_CULL_BACK, 1 << 3);
        assert_eq!(RENDER_STATE_CULL_FRONT, 2 << 3);
        assert_eq!(RENDER_STATE_ALPHA_BLEND, 1 << 5);
        assert_eq!(RENDER_STATE_ADDITIVE_BLEND, 1 << 6);
        assert_eq!(RENDER_STATE_DEPTH_COMPARE_HI, 1 << 7);
        assert_eq!(RENDER_STATE_DEPTH_EQUAL, (0 << 1) | (1 << 7));
        assert_eq!(RENDER_STATE_DEPTH_GREATER, (1 << 1) | (1 << 7));
        assert_eq!(RENDER_STATE_PREMULTIPLIED_BLEND, 1 << 8);
        assert_eq!(RENDER_STATE_MULTIPLICATIVE_BLEND, 1 << 9);
        assert_eq!(RENDER_STATE_ALPHA_TO_COVERAGE, 1 << 10);
        assert_eq!(RENDER_STATE_SEEDED_EQUAL, 1 << 11);
        assert_eq!(RENDER_STATE_FRONT_FACE_CW, 1 << 12);
        assert_eq!(RENDER_STATE_HAS_STENCIL_REF, 1 << 13);
        assert_eq!(unpack_render_state_stencil_ref(0), None);
        let packed_ref = pack_render_state_stencil_ref(42);
        assert_eq!(unpack_render_state_stencil_ref(packed_ref), Some(42));
        assert_eq!(packed_ref & !RENDER_STATE_PLANNER_METADATA_MASK, 0);

        let bits = RENDER_STATE_DEPTH_EQUAL
            | RENDER_STATE_CULL_BACK
            | RENDER_STATE_PREMULTIPLIED_BLEND
            | RENDER_STATE_ALPHA_TO_COVERAGE
            | RENDER_STATE_FRONT_FACE_CW;
        let key = PsoKey::pack(42, 3, 7, PASS_TAG_FORWARD_OPAQUE, LAYOUT_FAMILY_SCENE_4BGL, bits, 5);
        let words = key.to_u32x4();
        assert_eq!(PsoKey::shader_program_id(words), 42);
        assert_eq!(PsoKey::render_state_bits(words), bits);
        assert_eq!(PsoKey::from_u32x4(words), key);
    }
}
