//! Zero-allocation `CMD_DRAW_RENDERERS` hot loop:
//! filter -> 128-bit PsoKey lookup -> 64-bit SortKey -> in-place sort ->
//! adjacent instancing fold -> state-diffed physical command stream emission + submittedBitmap.

use crate::arena::FrameBumpArena;
use crate::cull::CullRecord;
use crate::handles::INVALID_HANDLE;
use crate::planner::{
    cmd_header, PHYS_DRAW, PHYS_DRAW_INDEXED, PHYS_DRAW_OCCLUDED, PHYS_SET_ROWS_SOURCE, PHYS_SET_BIND_GROUP, PHYS_SET_IB, PHYS_SET_PSO,
    PHYS_SET_VB,
};
use crate::pso::{
    PsoKey, PsoStatus, PsoTable, BGL_SLOT_MATERIAL, BGL_SLOT_VIEW, LAYOUT_FAMILY_SCENE_4BGL,
    PASS_TAG_FORWARD_OPAQUE,
};
use crate::scene::{
    RetainedRenderScene, BATCH_INSTANCE_BIT, OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_GPU_DRIVEN,
    OBJ_FLAG_MASKED, OBJ_FLAG_STATIC,
};

pub const SORT_NONE: u8 = 0;
pub const SORT_FRONT_TO_BACK: u8 = 1;
pub const SORT_BACK_TO_FRONT: u8 = 2;
pub const SORT_MATERIAL_PSO: u8 = 3;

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
    pub submitted_indirect: u32,
    pub pending_pipelines: u32,
    pub first_missing_object_id: u32,
    pub first_missing_submesh: u32,
}

#[derive(Clone, Copy)]
pub(crate) struct DrawItem {
    sort_queue: u16,
    sort_key: u64,
    row: u32,
    pso_slot: u32,
    pso_key: PsoKey,
    mesh_id: u32,
    material_id: u32,
    layout_family_id: u16,
    first_index: u32,
    index_count: u32,
    base_vertex: i32,
    first_vertex: u32,
    vertex_count: u32,
    is_uint32_index: bool,
    batch_count: u32,
    batch_offset: u32,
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
    let mut cached_submesh = (0u32, 0u32, 0i32, 0u32, 0u32, false);

    let has_batches = !scene.instance_batches.is_empty();
    let mut is_sorted = true;
    let mut prev_sort_tuple = (0u16, 0u64);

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

        let (pso_slot, pso_key, layout_family_id, first_index, index_count, base_vertex, first_vertex, vertex_count, is_uint32_index) =
            if mesh_id == cached_mesh_id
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

                let pso_key = PsoKey::pack(
                    shader_id,
                    mesh.vertex_layout_id,
                    args.pass_attachment_id,
                    args.pass_tag,
                    mat.layout_family_id,
                    mat.render_state_bits,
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
                cached_submesh = (fi, ic, bv, fv, vc, mesh.is_uint32_index);

                if !cached_pso_ready {
                    stats.pending_pipelines += 1;
                    if stats.first_missing_object_id == INVALID_HANDLE {
                        stats.first_missing_object_id = scene.object_ids[row];
                        stats.first_missing_submesh = sub_idx as u32;
                    }
                    continue;
                }
                (pso.slot_id, pso_key, mat.layout_family_id, fi, ic, bv, fv, vc, mesh.is_uint32_index)
            };

        let (depth_q, coarse_bucket) = if needs_depth_key {
            let d2 = object_sort_dist_sq(
                scene,
                row,
                cull.camera_pos,
                args.sort_mode == SORT_FRONT_TO_BACK,
            );
            (quantize_dist_sq_u16(d2), quantize_coarse_depth_bucket(d2))
        } else {
            (0u16, 0u8)
        };
        // Bit 63 enforces solid opaque (0) strictly before masked / alpha-test / alpha-hash (1)
        // so Apple Silicon TBDR HSR and hardware Early-Z are never interrupted by `discard` shaders.
        let is_masked: u64 = if (flags & OBJ_FLAG_MASKED) != 0 || queue == 2450 {
            1
        } else {
            0
        };

        let sort_key: u64 = match args.sort_mode {
            SORT_BACK_TO_FRONT => {
                // Farther first (descending depth), stable entity order tie-breaker
                let inv_depth = (0xFFFFu16 - depth_q) as u64;
                (inv_depth << 48)
                    | ((scene.entity_orders[row] as u64) << 32)
                    | ((material_id & 0xFFFF) as u64) << 16
                    | (row as u64 & 0xFFFF)
            }
            SORT_FRONT_TO_BACK => {
                if enable_instancing {
                    // Solid opaque strictly before masked, then 6-bit coarse log-depth bucket
                    // front-to-back, then (pso, material, mesh) contiguous for GPU instancing.
                    (is_masked << 63)
                        | ((coarse_bucket as u64) << 57)
                        | (((pso_slot & 0xFFF) as u64) << 45)
                        | (((material_id & 0xFFF) as u64) << 33)
                        | (((mesh_id & 0xFFF) as u64) << 21)
                        | (((depth_q >> 4) as u64) << 9)
                        | (row as u64 & 0x1FF)
                } else {
                    (is_masked << 63)
                        | ((coarse_bucket as u64) << 57)
                        | (((pso_slot & 0xFFF) as u64) << 45)
                        | (((material_id & 0xFFF) as u64) << 33)
                        | ((depth_q as u64) << 17)
                        | (row as u64 & 0x1_FFFF)
                }
            }
            SORT_MATERIAL_PSO => {
                (is_masked << 63)
                    | (((pso_slot & 0x7FFF) as u64) << 48)
                    | ((layout_family_id as u64) << 32)
                    | (((material_id & 0xFFFF) as u64) << 16)
                    | ((mesh_id & 0xFFFF) as u64)
            }
            _ => row as u64,
        };

        // In opaque forward passes, strictly draw pre-mask queues (< 2000) first, then all
        // opaque-no-discard geometry (uninterrupted TBDR HSR + full Z-buffer population), then
        // discard-capable masked geometry (maximizing hardware Early-Z rejection for cutout foliage).
        let sort_queue = if args.sort_mode == SORT_BACK_TO_FRONT && sort_by_queue {
            queue
        } else if args.pass_tag == PASS_TAG_FORWARD_OPAQUE {
            if queue < 2000 {
                0
            } else if (flags & OBJ_FLAG_MASKED) != 0 {
                2
            } else {
                1
            }
        } else {
            0
        };
        let cur_tuple = (sort_queue, sort_key);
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
            sort_queue,
            sort_key,
            row: row as u32,
            pso_slot,
            pso_key,
            mesh_id,
            material_id,
            layout_family_id,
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
        items.sort_unstable_by_key(|it| (it.sort_queue, it.sort_key));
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
            out_phys_cmds.push(cmd_header(PHYS_DRAW_INDEXED, 6));
            out_phys_cmds.push(item.index_count);
            out_phys_cmds.push(instance_count);
            out_phys_cmds.push(item.first_index);
            out_phys_cmds.push(item.base_vertex as u32);
            out_phys_cmds.push(first_instance);
        } else {
            out_phys_cmds.push(cmd_header(PHYS_DRAW, 5));
            out_phys_cmds.push(item.vertex_count);
            out_phys_cmds.push(instance_count);
            out_phys_cmds.push(item.first_vertex);
            out_phys_cmds.push(first_instance);
        }
        stats.submitted_draws += 1;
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
}
