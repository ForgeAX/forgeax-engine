//! Zero-allocation `CMD_DRAW_RENDERERS` hot loop:
//! filter -> 128-bit PsoKey lookup -> 64-bit SortKey -> in-place sort ->
//! adjacent instancing fold -> state-diffed physical command stream emission + submittedBitmap.

use crate::arena::FrameBumpArena;
use crate::cull::CullRecord;
use crate::handles::INVALID_HANDLE;
use crate::planner::{
    cmd_header, PHYS_DRAW, PHYS_DRAW_INDEXED, PHYS_DRAW_OCCLUDED, PHYS_SET_BIND_GROUP, PHYS_SET_IB,
    PHYS_SET_PSO, PHYS_SET_ROWS_SOURCE, PHYS_SET_STENCIL_REF, PHYS_SET_VB,
};
use crate::pso::{
    unpack_render_state_stencil_ref, PsoKey, PsoStatus, PsoTable, BGL_SLOT_MATERIAL, BGL_SLOT_VIEW,
    LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_SHADOW_DEPTH, RENDER_STATE_DEPTH_COMPARE_MASK,
    RENDER_STATE_DEPTH_EQUAL, RENDER_STATE_DEPTH_GREATER_EQUAL, RENDER_STATE_DEPTH_WRITE,
    RENDER_STATE_PLANNER_METADATA_MASK, RENDER_STATE_SEEDED_EQUAL, RENDER_STATE_PASS_VARIANT,
    PASS_TAG_FORWARD_OPAQUE, PSO_PASS_VARIANT_SHIFT, PSO_PASS_VARIANT_MASK,
};
use crate::scene::{
    RetainedRenderScene, BATCH_INSTANCE_BIT, OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_GPU_DRIVEN,
    OBJ_FLAG_MASKED, OBJ_FLAG_STATIC,
};

pub const SORT_NONE: u8 = 0;
pub const SORT_FRONT_TO_BACK: u8 = 1;
pub const SORT_BACK_TO_FRONT: u8 = 2;
pub const SORT_MATERIAL_PSO: u8 = 3;

/// Pre-deletion `TransparentSortConfig` mode constants (`9f09ae2490~1:transparent-sort-config.ts`).
pub const TRANSPARENT_SORT_MODE_LAYER_Z: u8 = 0;
pub const TRANSPARENT_SORT_MODE_LAYER_Y: u8 = 1;
pub const TRANSPARENT_SORT_MODE_LAYER_YZ: u8 = 2;
pub const TRANSPARENT_SORT_MODE_DISTANCE: u8 = 3;

const SORT_CONFIG_MODE_MASK: u32 = 0x7;
const SORT_CONFIG_HAS_YZ_ALPHA: u32 = 1 << 3;
/// When set in `sort_config_bits` (or in any layered 2D mode `layer-z`/`layer-y`/`layer-yz`),
/// `entity_orders[row]` (`RenderOrder` / sorting layer) takes strict precedence over depth / sort value.
/// Legacy callers passing `sort_config_bits = 0` (which populate `entityOrder` with arbitrary entity IDs)
/// keep distance-first ordering with `entity_orders` as the equal-depth tie-breaker.
pub const SORT_CONFIG_ENTITY_ORDER_FIRST: u32 = 1 << 4;
const SORT_CONFIG_YZ_ALPHA_SCALE: f32 = 1024.0;

/// Encodes `(mode, yz_alpha)` into the FXK1 `SceneDelta` header `sort_config_bits` word,
/// enabling `SORT_CONFIG_ENTITY_ORDER_FIRST` so ECS `RenderOrder` overrides depth / sort value.
/// Note: `0` is reserved as the legacy default (`TRANSPARENT_SORT_MODE_DISTANCE`, `yz_alpha = 1.0`,
/// depth-before-entity-id tie-breaker) so existing 3D scenes passing `sortConfigBits = 0` preserve
/// back-to-front distance sorting.
#[inline]
pub fn pack_transparent_sort_config_bits(mode: u8, yz_alpha: f32) -> u32 {
    pack_transparent_sort_config_bits_ex(mode, yz_alpha, true)
}

/// Encodes `(mode, yz_alpha, entity_order_first)` into the FXK1 `sort_config_bits` word.
#[inline]
pub fn pack_transparent_sort_config_bits_ex(
    mode: u8,
    yz_alpha: f32,
    entity_order_first: bool,
) -> u32 {
    let code: u32 = match mode {
        TRANSPARENT_SORT_MODE_LAYER_Z => 1,
        TRANSPARENT_SORT_MODE_LAYER_Y => 2,
        TRANSPARENT_SORT_MODE_LAYER_YZ => 3,
        TRANSPARENT_SORT_MODE_DISTANCE => 4,
        _ => 0,
    };
    let alpha = if yz_alpha.is_finite() {
        yz_alpha.clamp(-31.999, 31.999)
    } else {
        1.0
    };
    let q = (alpha * SORT_CONFIG_YZ_ALPHA_SCALE).round() as i16 as u16;
    let order_bit = if entity_order_first || mode != TRANSPARENT_SORT_MODE_DISTANCE {
        SORT_CONFIG_ENTITY_ORDER_FIRST
    } else {
        0
    };
    code | SORT_CONFIG_HAS_YZ_ALPHA | order_bit | ((q as u32) << 16)
}

/// Decodes FXK1 `sort_config_bits` into `(TRANSPARENT_SORT_MODE_*, yz_alpha, entity_order_first)`.
#[inline]
pub fn decode_transparent_sort_config(sort_config_bits: u32) -> (u8, f32, bool) {
    let mode = match sort_config_bits & SORT_CONFIG_MODE_MASK {
        1 => TRANSPARENT_SORT_MODE_LAYER_Z,
        2 => TRANSPARENT_SORT_MODE_LAYER_Y,
        3 => TRANSPARENT_SORT_MODE_LAYER_YZ,
        0 | 4 => TRANSPARENT_SORT_MODE_DISTANCE,
        _ => TRANSPARENT_SORT_MODE_DISTANCE,
    };
    let yz_alpha = if (sort_config_bits & SORT_CONFIG_HAS_YZ_ALPHA) != 0 {
        ((sort_config_bits >> 16) as u16 as i16) as f32 / SORT_CONFIG_YZ_ALPHA_SCALE
    } else {
        1.0
    };
    let entity_order_first = (sort_config_bits & SORT_CONFIG_ENTITY_ORDER_FIRST) != 0
        || mode != TRANSPARENT_SORT_MODE_DISTANCE;
    (mode, yz_alpha, entity_order_first)
}

pub const DRAW_FLAG_INSTANCING: u16 = 1 << 0;
pub const DRAW_FLAG_GPU_DRIVEN: u16 = 1 << 1;
pub const DRAW_FLAG_SHADOW_CASTER_ONLY: u16 = 1 << 2;
pub const DRAW_FLAG_SORT_BY_QUEUE: u16 = 1 << 3;
pub const DRAW_FLAG_STATIC_ONLY: u16 = 1 << 4;
pub const DRAW_FLAG_DYNAMIC_ONLY: u16 = 1 << 5;
/// The list's instance-row slots are published as the frame's occlusion candidates.
pub const DRAW_FLAG_OCCLUSION_CANDIDATES: u16 = 1 << 6;
/// With `DRAW_FLAG_OCCLUSION_CANDIDATES`: the list's indexed single-object draws are emitted as
/// `PHYS_DRAW_OCCLUDED`, whose instance counts a GPU pass fills in.
pub const DRAW_FLAG_OCCLUSION_INDIRECT: u16 = 1 << 7;
/// Depth buffer is already prepass-seeded: disables depth writes for depth-writing materials,
/// promotes EZPMM (`RENDER_STATE_SEEDED_EQUAL`) materials to `RENDER_STATE_DEPTH_EQUAL`, and
/// preserves non-`Always` compare modes.
pub const DRAW_FLAG_SEEDED_DEPTH: u16 = 1 << 8;
/// Bits 9..15 of an opaque draw, with zero selecting the shader default.
pub const DRAW_PASS_VARIANT_SHIFT: u32 = 9;

/// Computes the effective PSO `render_state_bits` for a material in a draw list.
/// Always strips planner-only metadata (`RENDER_STATE_SEEDED_EQUAL`, stencil reference bits)
/// so PSO cache slots never split on EZPMM eligibility or per-material stencil references.
#[inline]
pub const fn resolve_effective_render_state_bits(
    render_state_bits: u32,
    draw_flags: u16,
    pass_tag: u8,
) -> u32 {
    let mut bits = render_state_bits;
    if (draw_flags & DRAW_FLAG_SEEDED_DEPTH) != 0 && (bits & RENDER_STATE_DEPTH_WRITE) != 0 {
        let cmp = ((bits >> 1) & 0x3) | (((bits >> 7) & 0x1) << 2);
        if cmp != 3 {
            if (bits & RENDER_STATE_SEEDED_EQUAL) != 0 {
                bits = (bits & !(RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_COMPARE_MASK))
                    | RENDER_STATE_DEPTH_EQUAL;
            } else {
                let was_legacy_write_only =
                    (bits & !RENDER_STATE_PLANNER_METADATA_MASK) == RENDER_STATE_DEPTH_WRITE;
                bits &= !RENDER_STATE_DEPTH_WRITE;
                if was_legacy_write_only && pass_tag != PASS_TAG_SHADOW_DEPTH {
                    bits |= RENDER_STATE_DEPTH_GREATER_EQUAL;
                }
            }
        }
    }
    if bits & RENDER_STATE_PASS_VARIANT != 0 && pass_tag == PASS_TAG_FORWARD_OPAQUE {
        bits |= (((draw_flags >> DRAW_PASS_VARIANT_SHIFT) as u32) << PSO_PASS_VARIANT_SHIFT)
            & PSO_PASS_VARIANT_MASK;
    }
    bits & !RENDER_STATE_PLANNER_METADATA_MASK
}

/// Sentinel in `OcclusionDraws::slot_draw`: the slot belongs to no occluded draw.
pub const OCCLUSION_SLOT_NO_DRAW: u32 = u32::MAX;
/// Words of one indirect argument record: index count, instance count, first index, base
/// vertex, first instance.
pub const OCCLUSION_ARG_WORDS: usize = 5;

/// What a frame's occluded draws need on the device besides the instance rows.
#[derive(Default)]
pub struct OcclusionDraws {
    /// `OCCLUSION_ARG_WORDS` per draw, instance count 0: a GPU pass counts the visible rows.
    /// One more record follows the draws and is never drawn: its instance count takes the
    /// number of rows a test rejected.
    pub args: Vec<u32>,
    /// For each candidate slot, in slot order from the list's base: its draw, or
    /// `OCCLUSION_SLOT_NO_DRAW`.
    pub slot_draw: Vec<u32>,
}

impl OcclusionDraws {
    pub fn clear(&mut self) {
        self.args.clear();
        self.slot_draw.clear();
    }
}

pub struct DrawRenderersArgs {
    pub pass_tag: u8,
    pub sort_mode: u8,
    pub draw_flags: u16,
    pub queue_min: u16,
    pub queue_max: u16,
    pub layer_mask: u32,
    pub view_uniform_off: u32,
    pub view_uniform_len: u32,
    pub extra_bindings: u32,
    pub override_shader: u32,
    pub view_slot_mode: u32,
    pub pass_attachment_id: u16,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct DrawListStats {
    pub submitted_draws: u32,
    pub submitted_scene_draws: u32,
    pub submitted_triangles: u64,
    pub submitted_indirect: u32,
    pub pending_pipelines: u32,
    pub first_missing_object_id: u32,
    pub first_missing_submesh: u32,
}

#[inline]
pub(crate) fn draw_primitive_triangles(topology: u8, elem_count: u32, instance_count: u32) -> u64 {
    let tris_per_instance = match topology {
        0 => (elem_count / 3) as u64,
        3 => elem_count.saturating_sub(2) as u64,
        _ => 0,
    };
    tris_per_instance.saturating_mul(instance_count as u64)
}

#[derive(Clone, Copy)]
pub(crate) struct DrawItem {
    sort_band: u32,
    sort_primary: u64,
    sort_secondary: u64,
    sort_tertiary: u64,
    row: u32,
    pso_slot: u32,
    pso_key: PsoKey,
    mesh_id: u32,
    material_id: u32,
    layout_family_id: u16,
    /// Per-material stencil reference (`0..=255`), or `u16::MAX` to inherit pass stencil ref.
    stencil_ref: u16,
    mesh_topology: u8,
    first_index: u32,
    index_count: u32,
    base_vertex: i32,
    first_vertex: u32,
    vertex_count: u32,
    is_uint32_index: bool,
    batch_count: u32,
    batch_offset: u32,
}

/// Order-preserving IEEE-754 f32 -> u32 bijection for ascending total-order sorting.
#[inline]
fn f32_to_sortable_u32(v: f32) -> u32 {
    let clean = if !v.is_finite() || v == 0.0 { 0.0f32 } else { v };
    let bits = clean.to_bits();
    let mask = (((bits as i32) >> 31) as u32) | 0x8000_0000;
    bits ^ mask
}

/// Foot-Y coordinate used by 2D/isometric `layer-y` and `layer-yz` transparent sorting.
/// Uses the world AABB bottom when non-degenerate (preserving arbitrary sprite pivots),
/// falling back to `posY - 0.5 * sizeY` (matching default `pivot.y = 0.5`).
#[inline]
fn object_foot_y(scene: &RetainedRenderScene, row: usize) -> f32 {
    let wmin = scene.world_aabb_min[row];
    let wmax = scene.world_aabb_max[row];
    if wmin[1].is_finite() && wmax[1].is_finite() && wmax[1] > wmin[1] {
        return wmin[1];
    }
    let t = &scene.transforms[row];
    let size_y = (t[4] * t[4] + t[5] * t[5] + t[6] * t[6]).sqrt();
    t[13] - 0.5 * size_y
}

/// Evaluates the ascending transparent sort value matching `9f09ae2490~1:transparent-dispatch.ts`.
#[inline]
fn object_transparent_sort_value(
    scene: &RetainedRenderScene,
    row: usize,
    camera_pos: [f32; 3],
    mode: u8,
    yz_alpha: f32,
) -> f32 {
    match mode {
        TRANSPARENT_SORT_MODE_LAYER_Z => scene.transforms[row][14],
        TRANSPARENT_SORT_MODE_LAYER_Y => -object_foot_y(scene, row),
        TRANSPARENT_SORT_MODE_LAYER_YZ => {
            object_foot_y(scene, row) + yz_alpha * scene.transforms[row][14]
        }
        _ => -object_sort_dist_sq(scene, row, camera_pos, false),
    }
}

#[inline]
fn quantize_dist_sq_u16(d2: f32) -> u16 {
    // Monotonic IEEE-754 positive float top 16 bits (fast log-precision depth key)
    let bits = if d2.is_finite() && d2 > 0.0 {
        d2.to_bits()
    } else {
        0
    };
    ((bits >> 15) & 0xFFFF) as u16
}

/// 6-bit monotonic coarse log-depth bucket (`0..=63`) from squared distance.
/// Each bucket spans ~1.19x distance (half a binary exponent of `d^2`), covering
/// `~0.35m` to `~23km` so front-to-back Early-Z / TBDR HSR stays effective across
/// materials while identical `(pso, material, mesh)` draws in the same depth band
/// remain contiguous for GPU instancing.
#[inline]
pub(crate) fn quantize_coarse_depth_bucket(d2: f32) -> u8 {
    if !d2.is_finite() || d2 <= 0.0 {
        return 0;
    }
    let half_exp = d2.to_bits() >> 22;
    half_exp.saturating_sub(248).min(63) as u8
}

#[inline]
fn object_sort_dist_sq(scene: &RetainedRenderScene, row: usize, camera_pos: [f32; 3], use_aabb: bool) -> f32 {
    if use_aabb {
        let wmin = scene.world_aabb_min[row];
        let wmax = scene.world_aabb_max[row];
        if wmin[0].is_finite()
            && wmin[1].is_finite()
            && wmin[2].is_finite()
            && wmax[0].is_finite()
            && wmax[1].is_finite()
            && wmax[2].is_finite()
            && wmax[0] >= wmin[0]
            && wmax[1] >= wmin[1]
            && wmax[2] >= wmin[2]
        {
            let cx = 0.5 * (wmin[0] + wmax[0]) - camera_pos[0];
            let cy = 0.5 * (wmin[1] + wmax[1]) - camera_pos[1];
            let cz = 0.5 * (wmin[2] + wmax[2]) - camera_pos[2];
            return cx * cx + cy * cy + cz * cz;
        }
    }
    let t = &scene.transforms[row];
    let dx = t[12] - camera_pos[0];
    let dy = t[13] - camera_pos[1];
    let dz = t[14] - camera_pos[2];
    dx * dx + dy * dy + dz * dz
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_draw_renderers(
    scene: &RetainedRenderScene,
    cull: &CullRecord,
    args: &DrawRenderersArgs,
    pso_table: &mut PsoTable,
    arena: &mut FrameBumpArena,
    items: &mut Vec<DrawItem>,
    out_phys_cmds: &mut Vec<u32>,
    out_submitted_bitmap: &mut [u32],
    out_instance_rows: &mut Vec<u32>,
    mut occlusion: Option<&mut OcclusionDraws>,
    stats: &mut DrawListStats,
) {
    let visible_start = cull.visible_rows_start;
    let visible_end = visible_start + cull.visible_rows_len;
    if visible_start >= visible_end {
        return;
    }
    let shadow_only = (args.draw_flags & DRAW_FLAG_SHADOW_CASTER_ONLY) != 0;
    if shadow_only && cull.visible_shadow_caster_count == 0 {
        return;
    }
    let enable_instancing = (args.draw_flags & DRAW_FLAG_INSTANCING) != 0;
    let sort_by_queue = (args.draw_flags & DRAW_FLAG_SORT_BY_QUEUE) != 0;
    let static_only = (args.draw_flags & DRAW_FLAG_STATIC_ONLY) != 0;
    let dynamic_only = (args.draw_flags & DRAW_FLAG_DYNAMIC_ONLY) != 0;
    let needs_depth_key =
        args.sort_mode == SORT_BACK_TO_FRONT || args.sort_mode == SORT_FRONT_TO_BACK;

    items.clear();
    items.reserve(cull.visible_rows_len);

    // 1-element register cache for contiguous instanced/shared runs (avoids repeated SlotTable + PsoTable hashing).
    let mut cached_mesh_id = INVALID_HANDLE;
    let mut cached_mat_id = INVALID_HANDLE;
    let mut cached_variant = u16::MAX;
    let mut cached_sub_idx = usize::MAX;
    let mut cached_pso_slot = 0u32;
    let mut cached_pso_key = PsoKey { lo: 0, hi: 0 };
    let mut cached_pso_ready = false;
    let mut cached_layout_family = 0u16;
    let mut cached_stencil_ref = u16::MAX;
    let mut cached_topology = 0u8;
    let mut cached_submesh = (0u32, 0u32, 0i32, 0u32, 0u32, false);

    let has_batches = !scene.instance_batches.is_empty();
    let (transparent_sort_mode, transparent_yz_alpha, transparent_entity_order_first) =
        decode_transparent_sort_config(scene.sort_config_bits);
    let mut is_sorted = true;
    let mut prev_sort_tuple = (0u32, 0u64, 0u64, 0u64);

    for idx in visible_start..visible_end {
        let row = arena.u32_words[idx] as usize;
        if (scene.layer_masks[row] & args.layer_mask) == 0 {
            continue;
        }
        let queue = scene.queues[row];
        if queue < args.queue_min || queue > args.queue_max {
            continue;
        }
        let flags = scene.obj_flags[row];
        if shadow_only && (flags & OBJ_FLAG_CAST_SHADOW) == 0 {
            continue;
        }
        if static_only && (flags & OBJ_FLAG_STATIC) == 0 {
            continue;
        }
        if dynamic_only && (flags & OBJ_FLAG_STATIC) != 0 {
            continue;
        }

        let mesh_id = scene.mesh_ids[row];
        let material_id = scene.material_ids[row];
        let sub_idx = scene.submesh_start[row] as usize;
        let gpu_driven_bit: u16 =
            if (flags & OBJ_FLAG_GPU_DRIVEN) != 0 && (args.draw_flags & DRAW_FLAG_GPU_DRIVEN) != 0 {
                0x0001
            } else {
                0
            };

        let (
            pso_slot,
            pso_key,
            layout_family_id,
            stencil_ref,
            mesh_topology,
            first_index,
            index_count,
            base_vertex,
            first_vertex,
            vertex_count,
            is_uint32_index,
        ) = if mesh_id == cached_mesh_id
            && material_id == cached_mat_id
            && gpu_driven_bit == cached_variant
            && sub_idx == cached_sub_idx
        {
            if !cached_pso_ready {
                stats.pending_pipelines += 1;
                if stats.first_missing_object_id == INVALID_HANDLE {
                    stats.first_missing_object_id = scene.object_ids[row];
                    stats.first_missing_submesh = sub_idx as u32;
                }
                continue;
            }
            (
                cached_pso_slot,
                cached_pso_key,
                cached_layout_family,
                cached_stencil_ref,
                cached_topology,
                cached_submesh.0,
                cached_submesh.1,
                cached_submesh.2,
                cached_submesh.3,
                cached_submesh.4,
                cached_submesh.5,
            )
        } else {
            let (Ok(mesh), Ok(mat)) =
                (scene.meshes.get(mesh_id), scene.materials.get(material_id))
            else {
                if stats.first_missing_object_id == INVALID_HANDLE {
                    stats.first_missing_object_id = scene.object_ids[row];
                    stats.first_missing_submesh = sub_idx as u32;
                }
                continue;
            };

            let shader_id = if args.override_shader != INVALID_HANDLE {
                args.override_shader
            } else {
                mat.shader_program_id
            };
            let variant_flags = mat.variant_flags | gpu_driven_bit;
            let stencil_ref = unpack_render_state_stencil_ref(mat.render_state_bits)
                .map_or(u16::MAX, u16::from);
            // A pass override owns its shader interface, independently of the material.
            let material_state = if args.override_shader == INVALID_HANDLE {
                mat.render_state_bits
            } else {
                mat.render_state_bits & !RENDER_STATE_PASS_VARIANT
            };
            let effective_render_state_bits = resolve_effective_render_state_bits(
                material_state,
                args.draw_flags,
                args.pass_tag,
            );

            let pso_key = PsoKey::pack(
                shader_id,
                mesh.vertex_layout_id,
                args.pass_attachment_id,
                args.pass_tag,
                mat.layout_family_id,
                effective_render_state_bits,
                variant_flags,
            );
            let pso = pso_table.get_or_admit(pso_key, PsoStatus::Ready);
            let (fi, ic, bv, fv, vc) = if let Some(sub) = mesh.submeshes.get(sub_idx) {
                (
                    sub.first_index,
                    sub.index_count,
                    sub.base_vertex,
                    sub.first_vertex,
                    sub.vertex_count,
                )
            } else {
                (0, mesh.index_count, 0, 0, mesh.vertex_count)
            };

            cached_mesh_id = mesh_id;
            cached_mat_id = material_id;
            cached_variant = gpu_driven_bit;
            cached_sub_idx = sub_idx;
            cached_pso_slot = pso.slot_id;
            cached_pso_key = pso_key;
            cached_pso_ready = pso.status == PsoStatus::Ready;
            cached_layout_family = mat.layout_family_id;
            cached_stencil_ref = stencil_ref;
            cached_topology = mesh.topology;
            cached_submesh = (fi, ic, bv, fv, vc, mesh.is_uint32_index);

            if !cached_pso_ready {
                stats.pending_pipelines += 1;
                if stats.first_missing_object_id == INVALID_HANDLE {
                    stats.first_missing_object_id = scene.object_ids[row];
                    stats.first_missing_submesh = sub_idx as u32;
                }
                continue;
            }
            (
                pso.slot_id,
                pso_key,
                mat.layout_family_id,
                stencil_ref,
                mesh.topology,
                fi,
                ic,
                bv,
                fv,
                vc,
                mesh.is_uint32_index,
            )
        };

        let (depth_q, coarse_bucket) = if needs_depth_key && args.sort_mode == SORT_FRONT_TO_BACK {
            let d2 = object_sort_dist_sq(scene, row, cull.camera_pos, true);
            (quantize_dist_sq_u16(d2), quantize_coarse_depth_bucket(d2))
        } else {
            (0u16, 0u8)
        };
        // Enforce solid opaque (0) strictly before masked / alpha-test / alpha-hash (1) across
        // the full masked queue band (2450..=2499, including 2490 skinned masked) so TBDR HSR and
        // hardware Early-Z are never interrupted by `discard` shaders.
        let is_masked = (flags & OBJ_FLAG_MASKED) != 0 || (2450..=2499).contains(&queue);

        let (sort_band, sort_primary, sort_secondary, sort_tertiary) = match args.sort_mode {
            SORT_BACK_TO_FRONT => {
                // Queue (when sort_by_queue) > [RenderOrder > sort_val when entity_order_first,
                // else legacy depth > entity_order tie-breaker] > queue (multi-pass tie-breaker at
                // equal depth/order, immune to generational material_id reuse) > material_id > row.
                let sort_val = object_transparent_sort_value(
                    scene,
                    row,
                    cull.camera_pos,
                    transparent_sort_mode,
                    transparent_yz_alpha,
                );
                let val_key = f32_to_sortable_u32(sort_val) as u64;
                let band = if sort_by_queue { queue as u32 } else { 0 };
                let primary = if transparent_entity_order_first {
                    ((scene.entity_orders[row] as u64) << 32) | val_key
                } else {
                    (val_key << 32) | (scene.entity_orders[row] as u64)
                };
                let secondary = ((queue as u64) << 32) | (material_id as u64);
                let tertiary = row as u64;
                (band, primary, secondary, tertiary)
            }
            SORT_FRONT_TO_BACK => {
                // Solid opaque strictly before masked, preserving opaque queue order, then
                // coarse log-depth bucket front-to-back, then full 32-bit (pso, material, mesh)
                // with zero 12-bit truncation so >4095 handles never alias or break instancing.
                let band = (u32::from(is_masked) << 16) | (queue as u32);
                let primary = ((coarse_bucket as u64) << 32) | (pso_slot as u64);
                if enable_instancing {
                    let secondary = ((material_id as u64) << 32) | (mesh_id as u64);
                    let tertiary = ((depth_q as u64) << 32) | (row as u64);
                    (band, primary, secondary, tertiary)
                } else {
                    let secondary = ((material_id as u64) << 32) | (depth_q as u64);
                    (band, primary, secondary, row as u64)
                }
            }
            SORT_MATERIAL_PSO => {
                let band = (u32::from(is_masked) << 16) | (queue as u32);
                let primary = ((pso_slot as u64) << 16) | (layout_family_id as u64);
                let secondary = ((material_id as u64) << 32) | (mesh_id as u64);
                (band, primary, secondary, row as u64)
            }
            _ => (0u32, row as u64, 0u64, 0u64),
        };
        let cur_tuple = (sort_band, sort_primary, sort_secondary, sort_tertiary);
        if !items.is_empty() && cur_tuple < prev_sort_tuple {
            is_sorted = false;
        }
        prev_sort_tuple = cur_tuple;

        let (batch_count, batch_offset) = if has_batches {
            match scene.instance_batches.get(&scene.object_ids[row]) {
                Some(b) if b.count > 0 => (b.count, b.batch_row_offset),
                _ => (0, 0),
            }
        } else {
            (0, 0)
        };

        items.push(DrawItem {
            sort_band,
            sort_primary,
            sort_secondary,
            sort_tertiary,
            row: row as u32,
            pso_slot,
            pso_key,
            mesh_id,
            material_id,
            layout_family_id,
            stencil_ref,
            mesh_topology,
            first_index,
            index_count,
            base_vertex,
            first_vertex,
            vertex_count,
            is_uint32_index,
            batch_count,
            batch_offset,
        });

        let word_idx = row >> 5;
        if word_idx < out_submitted_bitmap.len() {
            out_submitted_bitmap[word_idx] |= 1u32 << (row & 31);
        }
    }

    if items.is_empty() {
        return;
    }

    if args.sort_mode != SORT_NONE && !is_sorted {
        items.sort_unstable_by_key(|it| {
            (it.sort_band, it.sort_primary, it.sort_secondary, it.sort_tertiary)
        });
    }

    // Bind Group 0 (View UBO + optional extraBindings) once for the draw list
    out_phys_cmds.push(cmd_header(PHYS_SET_BIND_GROUP, 6));
    out_phys_cmds.push(BGL_SLOT_VIEW);
    out_phys_cmds.push(args.extra_bindings);
    out_phys_cmds.push(2); // dynamic offsets: [view_uniform_off, view_slot_mode]
    out_phys_cmds.push(args.view_uniform_off);
    out_phys_cmds.push(args.view_slot_mode);

    // State-diffed draw emission with adjacent instancing folding
    let mut cur_pso = u32::MAX;
    let mut cur_mat = u32::MAX;
    let mut cur_stencil_ref = u16::MAX;
    let mut cur_mesh = u32::MAX;
    let mut cur_ib_mesh = u32::MAX;
    // Which row buffer group 3 names: 0 the frame's instance rows, 1 the compacted visible
    // rows. Unknown after a pipeline change, which may rebind the scene groups.
    let mut cur_rows_source = 0u32;

    let mut i = 0usize;
    while i < items.len() {
        let item = items[i];
        let (instance_count, items_consumed, first_instance) = if item.batch_count > 0 {
            let fi = if item.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL {
                BATCH_INSTANCE_BIT | item.batch_offset
            } else {
                item.row
            };
            (item.batch_count, 1usize, fi)
        } else {
            let mut folded = 1u32;
            if enable_instancing && args.sort_mode != SORT_BACK_TO_FRONT {
                while i + (folded as usize) < items.len() {
                    let next = items[i + folded as usize];
                    if next.batch_count == 0
                        && next.pso_slot == item.pso_slot
                        && next.material_id == item.material_id
                        && next.mesh_id == item.mesh_id
                        && next.first_index == item.first_index
                        && next.index_count == item.index_count
                        && next.base_vertex == item.base_vertex
                        && next.first_vertex == item.first_vertex
                        && next.vertex_count == item.vertex_count
                    {
                        folded += 1;
                    } else {
                        break;
                    }
                }
            }
            let fi = if item.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL {
                let base = out_instance_rows.len() as u32;
                for k in 0..folded as usize {
                    out_instance_rows.push(items[i + k].row);
                }
                if let Some(occlusion) = occlusion.as_deref_mut() {
                    let draw = if item.index_count > 0 {
                        (occlusion.args.len() / OCCLUSION_ARG_WORDS) as u32
                    } else {
                        OCCLUSION_SLOT_NO_DRAW
                    };
                    for _ in 0..folded {
                        occlusion.slot_draw.push(draw);
                    }
                }
                base
            } else {
                item.row
            };
            (folded, folded as usize, fi)
        };

        if item.pso_slot != cur_pso {
            cur_pso = item.pso_slot;
            let w = item.pso_key.to_u32x4();
            out_phys_cmds.push(cmd_header(PHYS_SET_PSO, 6));
            out_phys_cmds.extend_from_slice(&w);
            out_phys_cmds.push(item.pso_slot);
            if occlusion.is_some() {
                cur_rows_source = u32::MAX;
            }
        }

        if item.material_id != cur_mat {
            cur_mat = item.material_id;
            out_phys_cmds.push(cmd_header(PHYS_SET_BIND_GROUP, 4));
            out_phys_cmds.push(BGL_SLOT_MATERIAL);
            out_phys_cmds.push(item.material_id);
            out_phys_cmds.push(0);
        }

        if item.stencil_ref != u16::MAX && item.stencil_ref != cur_stencil_ref {
            cur_stencil_ref = item.stencil_ref;
            out_phys_cmds.push(cmd_header(PHYS_SET_STENCIL_REF, 2));
            out_phys_cmds.push(item.stencil_ref as u32);
        }

        if item.mesh_id != cur_mesh {
            cur_mesh = item.mesh_id;
            cur_ib_mesh = u32::MAX;
            out_phys_cmds.push(cmd_header(PHYS_SET_VB, 4));
            out_phys_cmds.push(0);
            out_phys_cmds.push(item.mesh_id);
            out_phys_cmds.push(0);
        }
        if item.index_count > 0 && item.mesh_id != cur_ib_mesh {
            cur_ib_mesh = item.mesh_id;
            out_phys_cmds.push(cmd_header(PHYS_SET_IB, 4));
            out_phys_cmds.push(item.mesh_id);
            out_phys_cmds.push(u32::from(item.is_uint32_index));
            out_phys_cmds.push(0);
        }

        let occluded = item.batch_count == 0
            && item.index_count > 0
            && item.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL;
        if let Some(occlusion) = occlusion.as_deref_mut() {
            let source = u32::from(occluded);
            if cur_rows_source != source {
                cur_rows_source = source;
                out_phys_cmds.push(cmd_header(PHYS_SET_ROWS_SOURCE, 2));
                out_phys_cmds.push(source);
            }
            if occluded {
                out_phys_cmds.push(cmd_header(PHYS_DRAW_OCCLUDED, 3));
                out_phys_cmds.push((occlusion.args.len() / OCCLUSION_ARG_WORDS) as u32);
                out_phys_cmds.push(0);
                occlusion.args.extend_from_slice(&[
                    item.index_count,
                    0,
                    item.first_index,
                    item.base_vertex as u32,
                    first_instance,
                ]);
                stats.submitted_draws += 1;
                i += items_consumed;
                continue;
            }
        }

        if item.index_count > 0 {
            // Keep the six-word direct prefix for executors without indirect first-instance.
            let bounds = if item.batch_count > 0
                && first_instance & BATCH_INSTANCE_BIT != 0
                && matches!(args.pass_tag, PASS_TAG_FORWARD_OPAQUE | PASS_TAG_SHADOW_DEPTH
                    | crate::pso::PASS_TAG_DEPTH_PREPASS | crate::pso::PASS_TAG_GBUFFER)
                && scene.obj_flags[item.row as usize]
                    & (crate::scene::OBJ_FLAG_FRUSTUM_CULLED | crate::scene::OBJ_FLAG_TRANSPARENT)
                    == crate::scene::OBJ_FLAG_FRUSTUM_CULLED
            {
                scene.instance_batches.get(&scene.object_ids[item.row as usize])
                    .and_then(|batch| batch.member_bounds)
            } else {
                None
            };
            let words = if bounds.is_some() { crate::planner::INDEXED_BATCH_VIEW_WORDS } else { 6 };
            out_phys_cmds.push(cmd_header(PHYS_DRAW_INDEXED, words));
            out_phys_cmds.push(item.index_count);
            out_phys_cmds.push(instance_count);
            out_phys_cmds.push(item.first_index);
            out_phys_cmds.push(item.base_vertex as u32);
            out_phys_cmds.push(first_instance);
            if let Some(bounds) = bounds {
                out_phys_cmds.extend(bounds.map(f32::to_bits));
                for plane in cull.planes {
                    out_phys_cmds.extend(plane.map(f32::to_bits));
                }
            }
            stats.submitted_triangles += draw_primitive_triangles(
                item.mesh_topology,
                item.index_count,
                instance_count,
            );
        } else {
            out_phys_cmds.push(cmd_header(PHYS_DRAW, 5));
            out_phys_cmds.push(item.vertex_count);
            out_phys_cmds.push(instance_count);
            out_phys_cmds.push(item.first_vertex);
            out_phys_cmds.push(first_instance);
            stats.submitted_triangles += draw_primitive_triangles(
                item.mesh_topology,
                item.vertex_count,
                instance_count,
            );
        }
        stats.submitted_draws += 1;
        stats.submitted_scene_draws += 1;
        i += items_consumed;
    }
    if let Some(occlusion) = occlusion {
        occlusion.args.extend_from_slice(&[0; OCCLUSION_ARG_WORDS]);
        // Later lists of the pass expect the frame's instance rows.
        if cur_rows_source != 0 {
            out_phys_cmds.push(cmd_header(PHYS_SET_ROWS_SOURCE, 2));
            out_phys_cmds.push(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::arena::FrameBumpArena;
    use crate::cull::CullRecord;
    use crate::pso::{PsoTable, LAYOUT_FAMILY_SCENE_4BGL};
    use crate::scene::{
        MaterialMeta, MeshMeta, RetainedRenderScene, OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_MASKED,
        OBJ_FLAG_STATIC, OBJ_FLAG_VISIBLE,
    };

    fn make_mat(shader_id: u32, queue: u16) -> MaterialMeta {
        MaterialMeta {
            shader_program_id: shader_id,
            layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
            render_state_bits: 0,
            variant_flags: 0,
            queue,
            param_bytes: Vec::new(),
            param_dirty: false,
            dynamic_tex_refs: Vec::new(),
            bind_group_generation: 1,
        }
    }

    fn make_mesh() -> MeshMeta {
        MeshMeta {
            vertex_layout_id: 1,
            index_count: 36,
            vertex_count: 24,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
        }
    }

    fn push_obj(
        scene: &mut RetainedRenderScene,
        object_id: u32,
        mesh_id: u32,
        material_id: u32,
        flags: u32,
        queue: u16,
        z: f32,
    ) -> u32 {
        let row = scene.object_ids.len() as u32;
        scene.object_ids.push(object_id);
        scene.mesh_ids.push(mesh_id);
        scene.submesh_start.push(0);
        scene.submesh_count.push(1);
        scene.material_ids.push(material_id);
        scene.layer_masks.push(0xFFFF_FFFF);
        scene.obj_flags.push(flags);
        scene.skin_slots.push(0);
        scene.queues.push(queue);
        scene.entity_orders.push(object_id as u16);
        scene.local_aabb_min.push([-0.5, -0.5, -0.5]);
        scene.local_aabb_max.push([0.5, 0.5, 0.5]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, z, 1.0,
        ]);
        scene.world_aabb_min.push([-0.5, -0.5, z - 0.5]);
        scene.world_aabb_max.push([0.5, 0.5, z + 0.5]);
        scene.draw_params.push([0.0; 8]);
        scene.object_to_row.insert(object_id, row as usize);
        row
    }

    fn run_draw_list(
        scene: &RetainedRenderScene,
        rows: &[u32],
        sort_mode: u8,
        draw_flags: u16,
    ) -> (Vec<u32>, DrawListStats) {
        let mut arena = FrameBumpArena::with_capacity(64, 16, 16, 64);
        let visible_start = arena.u32_words.len();
        arena.u32_words.extend_from_slice(rows);
        let cull = CullRecord {
            planes: [[0.0; 4]; 6],
            cull_id: 1,
            camera_pos: [0.0, 0.0, 0.0],
            candidate_count: rows.len() as u32,
            visible_opaque_count: rows.len() as u32,
            visible_masked_count: 0,
            visible_transparent_count: 0,
            visible_shadow_caster_count: rows.len() as u32,
            visible_bounds_min: [-100.0, -100.0, -100.0],
            visible_bounds_max: [100.0, 100.0, 100.0],
            visible_rows_start: visible_start,
            visible_rows_len: rows.len(),
            visible_lights: Vec::new(),
        };
        let args = DrawRenderersArgs {
            pass_tag: 0,
            sort_mode,
            draw_flags,
            queue_min: 0,
            queue_max: 5000,
            layer_mask: 0xFFFF_FFFF,
            view_uniform_off: 0,
            view_uniform_len: 256,
            extra_bindings: 0,
            override_shader: INVALID_HANDLE,
            view_slot_mode: 0,
            pass_attachment_id: 1,
        };
        let mut pso_table = PsoTable::new();
        let mut items = Vec::new();
        let mut phys_cmds = Vec::new();
        let mut bitmap = vec![0u32; 4];
        let mut instance_rows = Vec::new();
        let mut stats = DrawListStats::default();
        emit_draw_renderers(
            scene,
            &cull,
            &args,
            &mut pso_table,
            &mut arena,
            &mut items,
            &mut phys_cmds,
            &mut bitmap,
            &mut instance_rows,
            None,
            &mut stats,
        );
        (instance_rows, stats)
    }

    #[test]
    fn forward_pass_constant_is_per_draw_and_only_splits_opted_in_programs() {
        use crate::pso::RENDER_STATE_CULL_BACK;
        let state = RENDER_STATE_DEPTH_WRITE | RENDER_STATE_CULL_BACK;
        // Reserved planner input bit 14 and draw bits 9..15. No material identity in the key.
        let render = |bits, variant: u16, pass, shader| {
            let draw = DRAW_FLAG_INSTANCING | (variant << DRAW_PASS_VARIANT_SHIFT);
            let bits = resolve_effective_render_state_bits(bits, draw, pass);
            PsoKey::pack(shader, 1, 1, pass, LAYOUT_FAMILY_SCENE_4BGL, bits, 1)
        };
        let opted = state | RENDER_STATE_PASS_VARIANT;
        let plain = render(state, 0, PASS_TAG_FORWARD_OPAQUE, 10);
        assert_eq!(render(opted, 0, PASS_TAG_FORWARD_OPAQUE, 10), plain);
        for variant in 1..=127 {
            let key = render(opted, variant, PASS_TAG_FORWARD_OPAQUE, 10);
            assert_eq!(
                PsoKey::render_state_bits(key.to_u32x4()),
                state | (u32::from(variant) << PSO_PASS_VARIANT_SHIFT)
            );
            assert_eq!(render(state, variant, PASS_TAG_FORWARD_OPAQUE, 10), plain);
            assert_eq!(
                render(opted, variant, PASS_TAG_SHADOW_DEPTH, 5),
                render(state, 0, PASS_TAG_SHADOW_DEPTH, 5)
            );
        }
    }

    #[test]
    fn coarse_depth_bucket_is_monotonic_and_bounded() {
        let distances = [0.0f32, 0.1, 0.5, 1.0, 2.0, 5.0, 16.0, 64.0, 256.0, 1024.0, 30000.0];
        let mut prev = 0u8;
        for &d in &distances {
            let b = quantize_coarse_depth_bucket(d * d);
            assert!(b <= 63);
            assert!(b >= prev, "bucket decreased at d={d}: {b} < {prev}");
            prev = b;
        }
        assert!(quantize_coarse_depth_bucket(4.0) < quantize_coarse_depth_bucket(100.0));
        assert_eq!(quantize_coarse_depth_bucket(f32::NAN), 0);
        assert_eq!(quantize_coarse_depth_bucket(f32::INFINITY), 0);
    }

    #[test]
    fn opaque_always_renders_before_masked_in_front_to_back_and_material_pso() {
        let mut scene = RetainedRenderScene::new();
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mat_masked_low = scene.materials.insert(make_mat(1, 2450)).unwrap();
        let mat_solid_high = scene.materials.insert(make_mat(2, 2000)).unwrap();
        let mat_masked_flag = scene.materials.insert(make_mat(1, 2000)).unwrap();

        // Masked objects are much closer to camera (z=1, z=2) than solid opaque (z=50),
        // AND use lower shader/material IDs. Solid MUST still render strictly first!
        let r_masked_q = push_obj(&mut scene, 1, mesh, mat_masked_low, OBJ_FLAG_VISIBLE, 2450, 1.0);
        let r_masked_f = push_obj(
            &mut scene,
            2,
            mesh,
            mat_masked_flag,
            OBJ_FLAG_VISIBLE | OBJ_FLAG_MASKED,
            2000,
            2.0,
        );
        let r_solid = push_obj(&mut scene, 3, mesh, mat_solid_high, OBJ_FLAG_VISIBLE, 2000, 50.0);

        for mode in [SORT_FRONT_TO_BACK, SORT_MATERIAL_PSO] {
            let (rows, _) = run_draw_list(&scene, &[r_masked_q, r_masked_f, r_solid], mode, DRAW_FLAG_INSTANCING);
            assert_eq!(rows.len(), 3);
            assert_eq!(rows[0], r_solid, "mode={mode}: solid opaque must precede masked");
        }
    }

    #[test]
    fn front_to_back_orders_coarse_buckets_across_materials_and_preserves_instancing() {
        let mut scene = RetainedRenderScene::new();
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mat_a = scene.materials.insert(make_mat(1, 2000)).unwrap();
        let mat_b = scene.materials.insert(make_mat(2, 2000)).unwrap();

        // Far object has lower PSO/mat (mat_a, z=80); near objects have higher PSO/mat (mat_b, z=4.0 & z=4.1)
        let r_far = push_obj(&mut scene, 1, mesh, mat_a, OBJ_FLAG_VISIBLE, 2000, 80.0);
        let r_near1 = push_obj(&mut scene, 2, mesh, mat_b, OBJ_FLAG_VISIBLE, 2000, 4.0);
        let r_near2 = push_obj(&mut scene, 3, mesh, mat_b, OBJ_FLAG_VISIBLE, 2000, 4.1);

        let (rows, stats) = run_draw_list(
            &scene,
            &[r_far, r_near1, r_near2],
            SORT_FRONT_TO_BACK,
            DRAW_FLAG_INSTANCING,
        );
        assert_eq!(rows, vec![r_near1, r_near2, r_far]);
        // r_near1 and r_near2 fall in the same coarse bucket with same (pso, mat, mesh) -> folded into 1 draw!
        assert_eq!(stats.submitted_draws, 2);
    }

    #[test]
    fn static_and_dynamic_draw_flags_filter_casters_cleanly() {
        let mut scene = RetainedRenderScene::new();
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mat = scene.materials.insert(make_mat(1, 2000)).unwrap();

        let r_static = push_obj(
            &mut scene,
            1,
            mesh,
            mat,
            OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_STATIC,
            2000,
            10.0,
        );
        let r_dynamic = push_obj(
            &mut scene,
            2,
            mesh,
            mat,
            OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
            2000,
            12.0,
        );

        let (static_rows, _) = run_draw_list(
            &scene,
            &[r_static, r_dynamic],
            SORT_MATERIAL_PSO,
            DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY | DRAW_FLAG_STATIC_ONLY,
        );
        assert_eq!(static_rows, vec![r_static]);

        let (dynamic_rows, _) = run_draw_list(
            &scene,
            &[r_static, r_dynamic],
            SORT_MATERIAL_PSO,
            DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY | DRAW_FLAG_DYNAMIC_ONLY,
        );
        assert_eq!(dynamic_rows, vec![r_dynamic]);
    }

    #[test]
    fn seeded_depth_rewrites_opaque_and_ezpmm_and_strips_seeded_equal_metadata() {
        use crate::pso::{
            PASS_TAG_FORWARD_OPAQUE, RENDER_STATE_ALPHA_BLEND, RENDER_STATE_CULL_BACK,
            RENDER_STATE_DEPTH_ALWAYS, RENDER_STATE_DEPTH_EQUAL, RENDER_STATE_DEPTH_GREATER_EQUAL,
            RENDER_STATE_DEPTH_WRITE, RENDER_STATE_SEEDED_EQUAL,
        };

        // 1. Opaque Reverse-Z material: seeded clears DEPTH_WRITE, preserves GreaterEqual & CullBack.
        let opaque_bits =
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_BACK;
        assert_eq!(
            resolve_effective_render_state_bits(opaque_bits, DRAW_FLAG_SEEDED_DEPTH, PASS_TAG_FORWARD_OPAQUE),
            RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_BACK
        );

        // 2. Alpha-masked EZPMM material: seeded clears DEPTH_WRITE, promotes to Equal, strips SEEDED_EQUAL.
        let masked_bits =
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_SEEDED_EQUAL;
        let seeded_masked = resolve_effective_render_state_bits(
            masked_bits,
            DRAW_FLAG_SEEDED_DEPTH,
            PASS_TAG_FORWARD_OPAQUE,
        );
        assert_eq!(seeded_masked, RENDER_STATE_DEPTH_EQUAL);
        assert_eq!(seeded_masked & RENDER_STATE_SEEDED_EQUAL, 0);

        // 3. Unseeded draw strips RENDER_STATE_SEEDED_EQUAL so PSO slots never split on planner metadata.
        let unseeded_masked = resolve_effective_render_state_bits(
            masked_bits,
            DRAW_FLAG_INSTANCING,
            PASS_TAG_FORWARD_OPAQUE,
        );
        let unseeded_opaque = resolve_effective_render_state_bits(
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL,
            DRAW_FLAG_INSTANCING,
            PASS_TAG_FORWARD_OPAQUE,
        );
        assert_eq!(unseeded_masked, unseeded_opaque);
        assert_eq!(unseeded_masked & RENDER_STATE_SEEDED_EQUAL, 0);

        // 4. Depth Always (depthTest=false, depthWrite=true) is preserved unchanged except metadata strip.
        let always_bits =
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_ALWAYS | RENDER_STATE_SEEDED_EQUAL;
        assert_eq!(
            resolve_effective_render_state_bits(always_bits, DRAW_FLAG_SEEDED_DEPTH, PASS_TAG_FORWARD_OPAQUE),
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_ALWAYS
        );

        // 5. Transparent (depthWrite=false) is untouched.
        let transp_bits = RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_ALPHA_BLEND;
        assert_eq!(
            resolve_effective_render_state_bits(transp_bits, DRAW_FLAG_SEEDED_DEPTH, PASS_TAG_FORWARD_OPAQUE),
            transp_bits
        );

        // 6. Legacy 0x1 (DEPTH_WRITE only, compare=0) avoids collapsing to 0 on forward passes.
        let legacy_seeded = resolve_effective_render_state_bits(
            RENDER_STATE_DEPTH_WRITE,
            DRAW_FLAG_SEEDED_DEPTH,
            PASS_TAG_FORWARD_OPAQUE,
        );
        assert_ne!(legacy_seeded, 0);
        assert_eq!(legacy_seeded, RENDER_STATE_DEPTH_GREATER_EQUAL);

        // 7. End-to-end emit_draw_renderers PSO key verification.
        let mut scene = RetainedRenderScene::new();
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mut mat_opaque = make_mat(10, 2000);
        mat_opaque.render_state_bits = opaque_bits;
        let mut mat_masked = make_mat(10, 2450);
        mat_masked.render_state_bits = masked_bits;
        let mat_opaque_id = scene.materials.insert(mat_opaque).unwrap();
        let mat_masked_id = scene.materials.insert(mat_masked).unwrap();
        let r_opaque = push_obj(&mut scene, 1, mesh, mat_opaque_id, OBJ_FLAG_VISIBLE, 2000, 5.0);
        let r_masked = push_obj(
            &mut scene,
            2,
            mesh,
            mat_masked_id,
            OBJ_FLAG_VISIBLE | OBJ_FLAG_MASKED,
            2450,
            6.0,
        );

        let mut arena = FrameBumpArena::with_capacity(64, 16, 16, 64);
        arena.u32_words.extend_from_slice(&[r_opaque, r_masked]);
        let cull = CullRecord {
            planes: [[0.0; 4]; 6],
            cull_id: 1,
            camera_pos: [0.0, 0.0, 0.0],
            candidate_count: 2,
            visible_opaque_count: 1,
            visible_masked_count: 1,
            visible_transparent_count: 0,
            visible_shadow_caster_count: 2,
            visible_bounds_min: [-10.0; 3],
            visible_bounds_max: [10.0; 3],
            visible_rows_start: 0,
            visible_rows_len: 2,
            visible_lights: Vec::new(),
        };
        let args = DrawRenderersArgs {
            pass_tag: PASS_TAG_FORWARD_OPAQUE,
            sort_mode: SORT_MATERIAL_PSO,
            draw_flags: DRAW_FLAG_INSTANCING | DRAW_FLAG_SEEDED_DEPTH,
            queue_min: 0,
            queue_max: 2500,
            layer_mask: 0xFFFF_FFFF,
            view_uniform_off: 0,
            view_uniform_len: 256,
            extra_bindings: 0,
            override_shader: INVALID_HANDLE,
            view_slot_mode: 0,
            pass_attachment_id: 1,
        };
        let mut pso_table = PsoTable::new();
        let mut items = Vec::new();
        let mut phys_cmds = Vec::new();
        let mut bitmap = vec![0u32; 4];
        let mut instance_rows = Vec::new();
        let mut stats = DrawListStats::default();
        emit_draw_renderers(
            &scene,
            &cull,
            &args,
            &mut pso_table,
            &mut arena,
            &mut items,
            &mut phys_cmds,
            &mut bitmap,
            &mut instance_rows,
            None,
            &mut stats,
        );

        let mut emitted_state_bits = Vec::new();
        let mut c = 0usize;
        while c < phys_cmds.len() {
            let hdr = phys_cmds[c];
            let op = (hdr & 0xFFFF) as u16;
            let len = (hdr >> 16) as usize;
            if op == PHYS_SET_PSO {
                let words = [
                    phys_cmds[c + 1],
                    phys_cmds[c + 2],
                    phys_cmds[c + 3],
                    phys_cmds[c + 4],
                ];
                emitted_state_bits.push(PsoKey::render_state_bits(words));
            }
            c += len;
        }
        assert_eq!(
            emitted_state_bits,
            vec![
                RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_BACK,
                RENDER_STATE_DEPTH_EQUAL,
            ]
        );
    }

    #[test]
    fn front_face_cw_survives_seeded_depth_and_per_material_stencil_ref_emits_without_pso_split() {
        use crate::pso::{
            pack_render_state_stencil_ref, PASS_TAG_FORWARD_OPAQUE, RENDER_STATE_CULL_BACK,
            RENDER_STATE_DEPTH_GREATER_EQUAL, RENDER_STATE_DEPTH_WRITE, RENDER_STATE_FRONT_FACE_CW,
        };

        let mirrored_bits = RENDER_STATE_DEPTH_WRITE
            | RENDER_STATE_DEPTH_GREATER_EQUAL
            | RENDER_STATE_CULL_BACK
            | RENDER_STATE_FRONT_FACE_CW;
        assert_eq!(
            resolve_effective_render_state_bits(
                mirrored_bits,
                DRAW_FLAG_SEEDED_DEPTH,
                PASS_TAG_FORWARD_OPAQUE
            ),
            RENDER_STATE_DEPTH_GREATER_EQUAL | RENDER_STATE_CULL_BACK | RENDER_STATE_FRONT_FACE_CW
        );

        let mut scene = RetainedRenderScene::new();
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mut mat_ref1 = make_mat(20, 2000);
        mat_ref1.render_state_bits =
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL | pack_render_state_stencil_ref(1);
        let mut mat_ref2 = make_mat(20, 2000);
        mat_ref2.render_state_bits =
            RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL | pack_render_state_stencil_ref(7);
        let m1 = scene.materials.insert(mat_ref1).unwrap();
        let m2 = scene.materials.insert(mat_ref2).unwrap();
        let r1 = push_obj(&mut scene, 1, mesh, m1, OBJ_FLAG_VISIBLE, 2000, 3.0);
        let r2 = push_obj(&mut scene, 2, mesh, m2, OBJ_FLAG_VISIBLE, 2000, 4.0);

        let mut arena = FrameBumpArena::with_capacity(64, 16, 16, 64);
        arena.u32_words.extend_from_slice(&[r1, r2]);
        let cull = CullRecord {
            planes: [[0.0; 4]; 6],
            cull_id: 1,
            camera_pos: [0.0; 3],
            candidate_count: 2,
            visible_opaque_count: 2,
            visible_masked_count: 0,
            visible_transparent_count: 0,
            visible_shadow_caster_count: 2,
            visible_bounds_min: [-10.0; 3],
            visible_bounds_max: [10.0; 3],
            visible_rows_start: 0,
            visible_rows_len: 2,
            visible_lights: Vec::new(),
        };
        let args = DrawRenderersArgs {
            pass_tag: PASS_TAG_FORWARD_OPAQUE,
            sort_mode: SORT_MATERIAL_PSO,
            draw_flags: DRAW_FLAG_INSTANCING,
            queue_min: 0,
            queue_max: 2500,
            layer_mask: 0xFFFF_FFFF,
            view_uniform_off: 0,
            view_uniform_len: 256,
            extra_bindings: 0,
            override_shader: INVALID_HANDLE,
            view_slot_mode: 0,
            pass_attachment_id: 1,
        };
        let mut pso_table = PsoTable::new();
        let mut items = Vec::new();
        let mut phys_cmds = Vec::new();
        let mut bitmap = vec![0u32; 4];
        let mut instance_rows = Vec::new();
        let mut stats = DrawListStats::default();
        emit_draw_renderers(
            &scene,
            &cull,
            &args,
            &mut pso_table,
            &mut arena,
            &mut items,
            &mut phys_cmds,
            &mut bitmap,
            &mut instance_rows,
            None,
            &mut stats,
        );

        // Both materials must share 1 PSO slot (no split on stencil_ref) while emitting distinct
        // per-draw PHYS_SET_STENCIL_REF commands.
        assert_eq!(pso_table.len(), 1);
        let mut stencil_refs = Vec::new();
        let mut c = 0usize;
        while c < phys_cmds.len() {
            let hdr = phys_cmds[c];
            let op = (hdr & 0xFFFF) as u16;
            let len = (hdr >> 16) as usize;
            if op == PHYS_SET_STENCIL_REF {
                stencil_refs.push(phys_cmds[c + 1]);
            }
            c += len;
        }
        assert_eq!(stencil_refs, vec![1, 7]);
    }

    #[test]
    fn transparent_sort_config_modes_layer_z_y_yz_and_distance() {
        let mut scene = RetainedRenderScene::new();
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mat = scene.materials.insert(make_mat(1, 3000)).unwrap();

        let push_pos = |scene: &mut RetainedRenderScene, id: u32, x: f32, y: f32, z: f32| -> u32 {
            let row = push_obj(scene, id, mesh, mat, OBJ_FLAG_VISIBLE, 3000, z);
            scene.entity_orders[row as usize] = 0;
            scene.transforms[row as usize][12] = x;
            scene.transforms[row as usize][13] = y;
            scene.transforms[row as usize][14] = z;
            scene.world_aabb_min[row as usize] = [x - 0.5, y - 0.5, z];
            scene.world_aabb_max[row as usize] = [x + 0.5, y + 0.5, z];
            row
        };

        // 3 sprites with distinct (y, z) and camera distances:
        // a: y=10, z=2   (footY=9.5, d^2=104)
        // b: y=2,  z=-5  (footY=1.5, d^2=29)
        // c: y=5,  z=1   (footY=4.5, d^2=26)
        let ra = push_pos(&mut scene, 1, 0.0, 10.0, 2.0);
        let rb = push_pos(&mut scene, 2, 0.0, 2.0, -5.0);
        let rc = push_pos(&mut scene, 3, 0.0, 5.0, 1.0);
        let all = [ra, rb, rc];

        // Default sort_config_bits = 0 => distance back-to-front (d^2: ra=104, rb=29, rc=26).
        scene.sort_config_bits = 0;
        let (rows_default, _) = run_draw_list(&scene, &all, SORT_BACK_TO_FRONT, 0);
        assert_eq!(rows_default, vec![ra, rb, rc]);

        // Mode 0: layer-z (ascending posZ: rb=-5, rc=1, ra=2).
        scene.sort_config_bits = pack_transparent_sort_config_bits(TRANSPARENT_SORT_MODE_LAYER_Z, 1.0);
        let (rows_z, _) = run_draw_list(&scene, &all, SORT_BACK_TO_FRONT, 0);
        assert_eq!(rows_z, vec![rb, rc, ra]);

        // Mode 1: layer-y (ascending -footY => higher footY drawn first: ra=9.5, rc=4.5, rb=1.5).
        scene.sort_config_bits = pack_transparent_sort_config_bits(TRANSPARENT_SORT_MODE_LAYER_Y, 1.0);
        let (rows_y, _) = run_draw_list(&scene, &all, SORT_BACK_TO_FRONT, 0);
        assert_eq!(rows_y, vec![ra, rc, rb]);

        // Mode 2: layer-yz with alpha=0.5 (ascending footY + 0.5 * posZ):
        //   rb: 1.5 + 0.5*(-5) = -1.0
        //   rc: 4.5 + 0.5*(1)  =  5.0
        //   ra: 9.5 + 0.5*(2)  = 10.5
        scene.sort_config_bits =
            pack_transparent_sort_config_bits(TRANSPARENT_SORT_MODE_LAYER_YZ, 0.5);
        let (rows_yz, _) = run_draw_list(&scene, &all, SORT_BACK_TO_FRONT, 0);
        assert_eq!(rows_yz, vec![rb, rc, ra]);

        // Explicit distance mode round-trip.
        scene.sort_config_bits =
            pack_transparent_sort_config_bits(TRANSPARENT_SORT_MODE_DISTANCE, 0.5);
        let (rows_dist, _) = run_draw_list(&scene, &all, SORT_BACK_TO_FRONT, 0);
        assert_eq!(rows_dist, vec![ra, rb, rc]);
        assert_eq!(
            decode_transparent_sort_config(scene.sort_config_bits),
            (TRANSPARENT_SORT_MODE_DISTANCE, 0.5, true)
        );
    }

    #[test]
    fn sort_back_to_front_entity_order_overrides_depth() {
        let mut scene = RetainedRenderScene::new();
        scene.sort_config_bits =
            pack_transparent_sort_config_bits(TRANSPARENT_SORT_MODE_DISTANCE, 1.0);
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mat = scene.materials.insert(make_mat(1, 3000)).unwrap();

        // Near object has lower entity_order (1); far object has higher entity_order (10).
        let r_near_first = push_obj(&mut scene, 1, mesh, mat, OBJ_FLAG_VISIBLE, 3000, 1.0);
        let r_far_second = push_obj(&mut scene, 2, mesh, mat, OBJ_FLAG_VISIBLE, 3000, 50.0);
        scene.entity_orders[r_near_first as usize] = 1;
        scene.entity_orders[r_far_second as usize] = 10;

        let (rows, _) = run_draw_list(&scene, &[r_far_second, r_near_first], SORT_BACK_TO_FRONT, 0);
        assert_eq!(
            rows,
            vec![r_near_first, r_far_second],
            "ECS entity_orders (RenderOrder) must override depth in SORT_BACK_TO_FRONT"
        );
    }

    #[test]
    fn sort_back_to_front_breaks_equal_depth_ties_by_queue_across_generations() {
        let mut scene = RetainedRenderScene::new();
        scene.sort_config_bits =
            pack_transparent_sort_config_bits(TRANSPARENT_SORT_MODE_DISTANCE, 1.0);
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        // Force a reused slot (generation 2, numerically higher u32 handle) for pass 0 (`queue 4000`)
        // and a fresh slot (generation 1, numerically lower u32 handle) for pass 1 (`queue 4001`).
        let doomed = scene.materials.insert(make_mat(1, 3000)).unwrap();
        let _ = scene.materials.remove(doomed);
        let mat_filter = scene.materials.insert(make_mat(1, 4000)).unwrap();
        let mat_radiance = scene.materials.insert(make_mat(2, 4001)).unwrap();
        assert!(
            mat_filter > mat_radiance,
            "reused slot handle ({mat_filter:#x}) must exceed fresh handle ({mat_radiance:#x})"
        );

        // Two stacked multi-pass panes at distinct depths (`z = 10` far, `z = 4` near),
        // with identical entity_order so back-to-front depth governs between panes while
        // ascending queue governs within each pane.
        let r_far_rad = push_obj(&mut scene, 1, mesh, mat_radiance, OBJ_FLAG_VISIBLE, 4001, 10.0);
        let r_far_flt = push_obj(&mut scene, 2, mesh, mat_filter, OBJ_FLAG_VISIBLE, 4000, 10.0);
        let r_near_rad = push_obj(&mut scene, 3, mesh, mat_radiance, OBJ_FLAG_VISIBLE, 4001, 4.0);
        let r_near_flt = push_obj(&mut scene, 4, mesh, mat_filter, OBJ_FLAG_VISIBLE, 4000, 4.0);
        for row in [r_far_rad, r_far_flt, r_near_rad, r_near_flt] {
            scene.entity_orders[row as usize] = 32768;
        }

        let (rows, _) = run_draw_list(
            &scene,
            &[r_near_rad, r_far_rad, r_near_flt, r_far_flt],
            SORT_BACK_TO_FRONT,
            0,
        );
        assert_eq!(
            rows,
            vec![r_far_flt, r_far_rad, r_near_flt, r_near_rad],
            "each pane must draw pass 0 (4000) before pass 1 (4001) without interleaving panes"
        );
    }

    #[test]
    fn opaque_sort_preserves_queue_ordering_and_covers_masked_2450_to_2499() {
        let mut scene = RetainedRenderScene::new();
        let mesh = scene.meshes.insert(make_mesh()).unwrap();
        let mat_q1000 = scene.materials.insert(make_mat(1, 1000)).unwrap();
        let mat_q2000 = scene.materials.insert(make_mat(1, 2000)).unwrap();
        let mat_q2100 = scene.materials.insert(make_mat(1, 2100)).unwrap();
        let mat_q2450 = scene.materials.insert(make_mat(1, 2450)).unwrap();
        let mat_q2490 = scene.materials.insert(make_mat(1, 2490)).unwrap();

        // Deliberately assign closer depths to later queues so only queue/masked ordering wins.
        let r_q1000 = push_obj(&mut scene, 1, mesh, mat_q1000, OBJ_FLAG_VISIBLE, 1000, 80.0);
        let r_q2000 = push_obj(&mut scene, 2, mesh, mat_q2000, OBJ_FLAG_VISIBLE, 2000, 40.0);
        let r_q2100 = push_obj(&mut scene, 3, mesh, mat_q2100, OBJ_FLAG_VISIBLE, 2100, 20.0);
        let r_q2450 = push_obj(&mut scene, 4, mesh, mat_q2450, OBJ_FLAG_VISIBLE, 2450, 5.0);
        let r_q2490 = push_obj(&mut scene, 5, mesh, mat_q2490, OBJ_FLAG_VISIBLE, 2490, 1.0);

        for mode in [SORT_FRONT_TO_BACK, SORT_MATERIAL_PSO] {
            let (rows, _) = run_draw_list(
                &scene,
                &[r_q2490, r_q2450, r_q2100, r_q2000, r_q1000],
                mode,
                DRAW_FLAG_INSTANCING,
            );
            assert_eq!(
                rows,
                vec![r_q1000, r_q2000, r_q2100, r_q2450, r_q2490],
                "mode={mode}: solid opaque queues must sort ascending before masked 2450..=2499"
            );
        }
    }

    #[test]
    fn front_to_back_preserves_handles_above_4095_without_aliasing() {
        let mut scene = RetainedRenderScene::new();
        // Allocate > 4096 meshes and materials so handles collide modulo 4096 (0xFFF).
        let mut mesh_low = 0u32;
        let mut mesh_high = 0u32;
        let mut mat_low = 0u32;
        let mut mat_high = 0u32;
        for i in 0..4100u32 {
            let m = scene.meshes.insert(make_mesh()).unwrap();
            let mt = scene.materials.insert(make_mat(1, 2000)).unwrap();
            if i == 1 {
                mesh_low = m;
                mat_low = mt;
            }
            if i == 4097 {
                mesh_high = m;
                mat_high = mt;
            }
        }
        assert_eq!(mesh_low & 0xFFF, mesh_high & 0xFFF);
        assert_eq!(mat_low & 0xFFF, mat_high & 0xFFF);

        // Interleave low and high handles at the same coarse depth band; without 12-bit truncation,
        // identical (pso, mat, mesh) pairs MUST group contiguously and fold into exactly 2 draws.
        let r_a1 = push_obj(&mut scene, 1, mesh_low, mat_low, OBJ_FLAG_VISIBLE, 2000, 10.0);
        let r_b1 = push_obj(&mut scene, 2, mesh_high, mat_high, OBJ_FLAG_VISIBLE, 2000, 10.1);
        let r_a2 = push_obj(&mut scene, 3, mesh_low, mat_low, OBJ_FLAG_VISIBLE, 2000, 10.2);
        let r_b2 = push_obj(&mut scene, 4, mesh_high, mat_high, OBJ_FLAG_VISIBLE, 2000, 10.3);

        let (rows, stats) = run_draw_list(
            &scene,
            &[r_a1, r_b1, r_a2, r_b2],
            SORT_FRONT_TO_BACK,
            DRAW_FLAG_INSTANCING,
        );
        assert_eq!(rows, vec![r_a1, r_a2, r_b1, r_b2]);
        assert_eq!(
            stats.submitted_draws, 2,
            "handles > 4095 must not alias mod 4096 and must fold into 2 instanced draws"
        );
    }
}
