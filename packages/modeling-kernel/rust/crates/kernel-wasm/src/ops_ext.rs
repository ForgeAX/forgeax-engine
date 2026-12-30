//! Extended C-ABI WASM exports for all modeling, atlas, high-to-low bake,
//! cleanup, simplify, remesh, voxel, lowpoly, cut, shell, deform, UV, skin, and query ops.

use crate::ffi::{input_slice, output_slice};
use std::collections::{HashMap, HashSet};

use forgeax_modeling_kernel::arena::Handle;
#[cfg(feature = "bake")]
use forgeax_modeling_kernel::bake::cage::{resolve_indexed_cage, BakeDirection, CageSpec};
#[cfg(feature = "bake")]
use forgeax_modeling_kernel::bake::correspond::{
    bake_correspond, BakeCorrespondInput, BakeGroupConfig, DetailMeshData,
};
#[cfg(feature = "bake")]
use forgeax_modeling_kernel::bake::eval::{
    evaluate_bake_maps, BakeEvalOptions, BakeMapKind, BakeSlotSpec,
};
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::mesh::geom::Vec3;
use forgeax_modeling_kernel::mesh::CornerChannelKind;
use forgeax_modeling_kernel::ops::assembly::{
    array_faces_placements, array_mesh_placements, fill_holes_report,
};
use forgeax_modeling_kernel::ops::cleanup::{
    cleanup_planar, cleanup_quads, cleanup_quads_report, cleanup_slivers, cleanup_slivers_report,
    dissolve_edges, dissolve_edges_report, mark_crease, mark_float, mark_part_role, orient_faces,
    orient_faces_report, resolve_t_junctions, resolve_t_junctions_report, split_edges,
    split_edges_report, triangulate_faces, triangulate_faces_report, EditIntent, PartRole,
    MAX_REPAIR_SITES,
};
use forgeax_modeling_kernel::ops::cut::{
    bridge_edges, bridge_edges_report, disconnect_faces, duplicate_faces, hole_cut, loop_cut,
    loop_cut_report, plane_cut_report, shell_faces, slice_or_plane_cut,
};
use forgeax_modeling_kernel::ops::deform::{
    apply_draft, apply_draft_prism, arap_deform, arap_report, bend_report, bend_vertices,
    curve_deform_report, curve_deform_vertices, implicit_smooth, implicit_smooth_report,
    lattice_deform, lattice_report, shrinkwrap_report, shrinkwrap_vertices, spherize_vertices,
    taper_report, taubin_smooth, taubin_smooth_report, twist_report, twist_vertices,
};
use forgeax_modeling_kernel::ops::lowpoly::{lowpoly_faces, LowpolyOptions};
use forgeax_modeling_kernel::ops::primitives::{revolve_surface_full, Attribution};
use forgeax_modeling_kernel::ops::region::{extrude_report, RegionMode};
use forgeax_modeling_kernel::ops::remesh::{
    cleanup_tiling, isotropic_remesh, qem_simplify, ConstraintLevel, PreserveConstraints,
    RemeshOptions, SimplifyOptions,
};
use forgeax_modeling_kernel::ops::shapes::{
    append_cone, append_extrude_polygon, append_extrude_polygon_full, append_loft,
    append_pipe_network, append_polygon, append_polygon3, append_tube, lift_mesh_asset,
    lift_triangle_soup, TubePlan,
};
use forgeax_modeling_kernel::ops::soft::{
    soft_transform_vertices, spherize_vertices_full, transform_vertices_plain, DeformReport,
    FalloffCurve, FalloffDistance, FalloffSpec, WeightedTransform,
};
use forgeax_modeling_kernel::ops::subdivide::{
    subdivide_report, SubdivisionBoundary, SubdivisionScheme,
};
use forgeax_modeling_kernel::ops::voxel::{
    build_voxel_field, surface_nets_full, voxel_fill_holes, voxel_offset, SdfGrid,
    VoxelFieldOptions, VoxelSign, VoxelSurfaceOptions,
};
use forgeax_modeling_kernel::ops::wave2::{offset_report, weld_report};
use forgeax_modeling_kernel::query::{hausdorff_distance, mesh_quality_metrics};
use forgeax_modeling_kernel::skin::{
    bind_skin_geodesic, bind_skin_geodesic_report, SkinBindParams, SkinBone, SKIN_MAX_LOCATIONS,
};
use forgeax_modeling_kernel::surface::atlas::{
    atlas_bleed_report, dilate_atlas, AtlasBufferMut, AtlasGrid,
};
use forgeax_modeling_kernel::uv::ops::{
    lightmap_uv, plan_seams, straighten_uv, swatch_uv, trim_uv, uv_overlap_pairs,
};

use super::{attribution, kernel_status, with_mesh_selection, RT};
use forgeax_modeling_kernel::uv::{ProjectionMode, UvProjection};

fn constraint_from_u8(v: u8) -> ConstraintLevel {
    match v {
        0 => ConstraintLevel::Free,
        2 => ConstraintLevel::Pin,
        _ => ConstraintLevel::Keep,
    }
}

pub(super) fn parse_constraints(bits: u32) -> PreserveConstraints {
    PreserveConstraints {
        boundary: constraint_from_u8((bits & 3) as u8),
        sharp: constraint_from_u8(((bits >> 2) & 3) as u8),
        seam: constraint_from_u8(((bits >> 4) & 3) as u8),
        material: constraint_from_u8(((bits >> 6) & 3) as u8),
        label: constraint_from_u8(((bits >> 8) & 3) as u8),
    }
}

// =========================================================================
// 1. Atlas & High-to-Low Bake Atomic C-ABI
// =========================================================================

/// Batch chart-aware atlas dilation over `buf_count` packed RGBA f32 planes (`buf_count * width * height * 4`).
/// `out_meta_ptr` receives `[protect_mip, protected_bleed, pass, level_count, levels...]`.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_project_uv_loops(
    points_ptr: u32,
    corners: u32,
    ends_ptr: u32,
    faces: u32,
    output: u32,
    mode: u8,
    axis: u8,
    scale: f64,
    tolerance: f64,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let mode = ProjectionMode::from_u8(mode)
            .ok_or_else(|| KernelError::invalid_value("mode", "invalid UV projection mode"))?;
        let projection = UvProjection::new(mode, axis, scale)?;
        let points = unsafe { input_slice::<Vec3>(points_ptr, corners as usize) };
        let ends = unsafe { input_slice::<u32>(ends_ptr, faces as usize) };
        let uvs = unsafe { output_slice::<[f32; 2]>(output, corners as usize) };
        let mut start = 0;
        let mut flat = 0;
        for &end in ends {
            let end = end as usize;
            if !(start + 3..=points.len()).contains(&end) {
                return Err(KernelError::invalid_value(
                    "faces",
                    "each face has at least three corners",
                ));
            }
            if projection.project_loop(&points[start..end], Some(tolerance), |i, uv| {
                uvs[start + i] = uv
            }) {
                flat += 1;
            }
            start = end;
        }
        if start != points.len() {
            return Err(KernelError::invalid_value(
                "faces",
                "the face offsets consume every corner",
            ));
        }
        Ok(flat)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_uv_project_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    mode: u8,
    axis: u8,
    scale: f64,
    channel: u8,
    tolerance: f64,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |mesh, faces| {
        let mode = ProjectionMode::from_u8(mode)
            .ok_or_else(|| KernelError::invalid_value("mode", "invalid UV projection mode"))?;
        let projection = UvProjection::new(mode, axis, scale)?;
        let channel = CornerChannelKind::ALL
            .get(channel as usize)
            .copied()
            .ok_or_else(|| {
                KernelError::invalid_value("channel", "invalid UV projection channel")
            })?;
        Ok(projection.project_mesh(mesh, faces, channel, Some(tolerance)) as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_atlas_dilate(
    width: u32,
    height: u32,
    wrap_u: u32,
    wrap_v: u32,
    gutter: u32,
    protect_mip: i32,
    buf_count: u32,
    rgba_ptr: u32,
    categorical_ptr: u32,
    covered_ptr: u32,
    owner_ptr: u32,
    frame_ptr: u32,
    out_meta_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let texels = (width as usize) * (height as usize);
        let n_bufs = buf_count as usize;
        if texels == 0 || n_bufs == 0 {
            return Err(KernelError::invalid_value(
                "atlas",
                "requires non-empty grid and buffers",
            ));
        }
        let rgba = unsafe { output_slice::<f32>(rgba_ptr, n_bufs * texels * 4) };
        let cat = unsafe { input_slice::<u8>(categorical_ptr, buf_count as usize) };
        let covered = unsafe { output_slice::<u8>(covered_ptr, texels) };
        let owner = unsafe { output_slice::<i32>(owner_ptr, texels) };
        let frame = unsafe { input_slice::<i32>(frame_ptr, texels as u32 as usize) };
        let chart_mask = covered.to_vec();

        let grid = AtlasGrid {
            width,
            height,
            wrap_u: wrap_u != 0,
            wrap_v: wrap_v != 0,
        };
        let mut bufs: Vec<AtlasBufferMut<'_>> = Vec::with_capacity(n_bufs);
        for (i, chunk) in rgba.chunks_exact_mut(texels * 4).enumerate() {
            bufs.push(AtlasBufferMut {
                data: chunk,
                categorical: cat.get(i).copied().unwrap_or(0) != 0,
            });
        }
        dilate_atlas(&mut bufs, covered, owner, frame, grid, gutter);
        let pm = if protect_mip < 0 {
            None
        } else {
            Some(protect_mip as u32)
        };
        let rep = atlas_bleed_report(owner, &chart_mask, grid, pm);
        let out = unsafe { output_slice::<u32>(out_meta_ptr, 4 + rep.levels.len().min(16)) };
        out[0] = rep.protect_mip;
        out[1] = rep.protected_bleed;
        out[2] = if rep.pass { 1 } else { 0 };
        out[3] = rep.levels.len() as u32;
        for (i, &lv) in rep.levels.iter().take(16).enumerate() {
            out[4 + i] = lv;
        }
        Ok(0)
    })
}

/// Resolve cage `(offset, max_ray, diagonal, steep_fraction)` for a single group from triangle soups.
/// `out_f64_ptr` points to `[offset, max_ray, diagonal, steep_fraction]` (4 f64s).
#[cfg(feature = "bake")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_bake_resolve_cage(
    base_pos_ptr: u32,
    base_vert_count: u32,
    base_nrm_ptr: u32,
    base_idx_ptr: u32,
    base_tri_count: u32,
    detail_pos_ptr: u32,
    detail_vert_count: u32,
    detail_idx_ptr: u32,
    detail_tri_count: u32,
    offset_in: f64,
    max_ray_in: f64,
    dir_mode: u8,
    blend_dist: f64,
    out_f64_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let b_pos = unsafe { input_slice::<f64>(base_pos_ptr, (base_vert_count * 3) as usize) };
        let b_nrm = unsafe { input_slice::<f64>(base_nrm_ptr, (base_vert_count * 3) as usize) };
        let b_idx = unsafe { input_slice::<u32>(base_idx_ptr, (base_tri_count * 3) as usize) };
        let d_pos = unsafe { input_slice::<f64>(detail_pos_ptr, (detail_vert_count * 3) as usize) };
        let d_idx = unsafe { input_slice::<u32>(detail_idx_ptr, (detail_tri_count * 3) as usize) };
        let direction = match dir_mode {
            1 => BakeDirection::Shading,
            2 => BakeDirection::Face,
            3 => BakeDirection::Blend {
                distance: blend_dist,
            },
            _ => BakeDirection::Averaged,
        };
        let cage_spec = CageSpec {
            offset: if offset_in.is_finite() && offset_in >= 0.0 {
                Some(offset_in)
            } else {
                None
            },
            max_ray: if max_ray_in.is_finite() && max_ray_in > 0.0 {
                Some(max_ray_in)
            } else {
                None
            },
        };
        let res = resolve_indexed_cage(cage_spec, b_pos, b_nrm, b_idx, d_pos, d_idx, direction)?;
        let out = unsafe { output_slice::<f64>(out_f64_ptr, 4) };
        out[0] = res.offset;
        out[1] = res.max_ray;
        out[2] = res.diagonal;
        out[3] = res.steep_fraction;
        Ok(0)
    })
}

#[cfg(feature = "bake")]
#[no_mangle]
pub extern "C" fn mk_live_correspondences() -> u32 {
    RT.with(|rt| rt.borrow().correspondences.live_count() as u32)
}

#[cfg(feature = "bake")]
#[no_mangle]
pub extern "C" fn mk_bake_correspond_dispose(handle: u64) -> i32 {
    RT.with(|rt| {
        if rt
            .borrow_mut()
            .correspondences
            .remove(Handle(handle))
            .is_some()
        {
            0
        } else {
            -1
        }
    })
}

/// High-to-low surface correspondence pass: returns opaque correspondence handle (0 on error).
#[cfg(feature = "bake")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_bake_correspond(
    width: u32,
    height: u32,
    samples_per_axis: u32,
    base_pos_ptr: u32,
    base_vert_count: u32,
    base_nrm_ptr: u32,
    base_tan_ptr: u32,
    base_uv_ptr: u32,
    base_idx_ptr: u32,
    base_tri_count: u32,
    base_tri_group_ptr: u32,
    base_tri_island_ptr: u32,
    detail_pos_ptr: u32,
    detail_vert_count: u32,
    detail_nrm_ptr: u32,
    detail_idx_ptr: u32,
    detail_tri_count: u32,
    detail_tri_group_ptr: u32,
    detail_tri_slot_ptr: u32,
    detail_floater_ptr: u32,
    group_count: u32,
    group_params_f64_ptr: u32, // per group: [offset, max_ray, diagonal, dir_mode, clip] (5 f64s)
    out_counters_ptr: u32, // [ray_hits, primary, rescued, extended, nearest, missed, clipped, covered_texels] (8 u32s)
) -> u64 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        let bv = base_vert_count as usize;
        let bt = base_tri_count as usize;
        let dv = detail_vert_count as usize;
        let dt = detail_tri_count as usize;
        let ng = (group_count as usize).max(1);

        let b_pos = unsafe { input_slice::<f64>(base_pos_ptr, (bv * 3) as u32 as usize) }.to_vec();
        let b_nrm = unsafe { input_slice::<f64>(base_nrm_ptr, (bv * 3) as u32 as usize) }.to_vec();
        let b_tan = unsafe { input_slice::<f32>(base_tan_ptr, (bv * 4) as u32 as usize) }.to_vec();
        let b_uv = unsafe { input_slice::<f32>(base_uv_ptr, (bv * 2) as u32 as usize) }.to_vec();
        let b_idx = unsafe { input_slice::<u32>(base_idx_ptr, (bt * 3) as u32 as usize) }.to_vec();
        let b_grp = if base_tri_group_ptr == 0 {
            vec![0i32; bt]
        } else {
            unsafe { input_slice::<i32>(base_tri_group_ptr, bt as u32 as usize) }.to_vec()
        };
        let b_isl = if base_tri_island_ptr == 0 {
            vec![0i32; bt]
        } else {
            unsafe { input_slice::<i32>(base_tri_island_ptr, bt as u32 as usize) }.to_vec()
        };

        let d_pos =
            unsafe { input_slice::<f64>(detail_pos_ptr, (dv * 3) as u32 as usize) }.to_vec();
        let d_nrm = if detail_nrm_ptr == 0 {
            Vec::new()
        } else {
            unsafe { input_slice::<f64>(detail_nrm_ptr, (dv * 3) as u32 as usize) }.to_vec()
        };
        let d_idx =
            unsafe { input_slice::<u32>(detail_idx_ptr, (dt * 3) as u32 as usize) }.to_vec();
        let d_grp = if detail_tri_group_ptr == 0 {
            vec![0i32; dt]
        } else {
            unsafe { input_slice::<i32>(detail_tri_group_ptr, dt as u32 as usize) }.to_vec()
        };
        let d_slot = if detail_tri_slot_ptr == 0 {
            vec![0i32; dt]
        } else {
            unsafe { input_slice::<i32>(detail_tri_slot_ptr, dt as u32 as usize) }.to_vec()
        };
        let d_float = if detail_floater_ptr == 0 {
            vec![0u8; dt]
        } else {
            unsafe { input_slice::<u8>(detail_floater_ptr, dt as u32 as usize) }.to_vec()
        };
        let gp = unsafe { input_slice::<f64>(group_params_f64_ptr, (ng * 5) as u32 as usize) };
        let mut groups = Vec::with_capacity(ng);
        for g in 0..ng {
            let off = gp.get(g * 5).copied().unwrap_or(0.05);
            let mr = gp.get(g * 5 + 1).copied().unwrap_or(0.15);
            let diag = gp.get(g * 5 + 2).copied().unwrap_or(1.0);
            let dm = gp.get(g * 5 + 3).copied().unwrap_or(0.0) as u8;
            let clip = gp.get(g * 5 + 4).copied().unwrap_or(1.0) != 0.0;
            let direction = match dm {
                1 => BakeDirection::Shading,
                2 => BakeDirection::Face,
                _ => BakeDirection::Averaged,
            };
            groups.push(BakeGroupConfig {
                offset: off,
                max_ray: mr,
                diagonal: diag,
                direction,
                clip_check: clip,
            });
        }

        let input = BakeCorrespondInput {
            width,
            height,
            samples_per_axis,
            base_positions: b_pos,
            base_normals: b_nrm,
            base_tangents: b_tan,
            base_uvs: b_uv,
            base_indices: b_idx,
            base_tri_face: (0..bt as i32).collect(),
            base_tri_group: b_grp,
            base_tri_island: b_isl,
            base_tri_tagged: vec![0u8; bt],
            detail: DetailMeshData {
                positions: d_pos,
                corner_normals: d_nrm,
                face_normals: Vec::new(),
                indices: d_idx,
                tri_group: d_grp,
                tri_slot: d_slot,
                floater: d_float,
                vert_curvature: Vec::new(),
                corner_colors: Vec::new(),
                has_corner_colors: false,
            },
            groups,
        };

        match bake_correspond(input) {
            Ok(data) => {
                if out_counters_ptr != 0 {
                    let out = unsafe { output_slice::<u32>(out_counters_ptr, 8) };
                    out[0] = data.counters.ray_hits;
                    out[1] = data.counters.primary;
                    out[2] = data.counters.rescued;
                    out[3] = data.counters.extended;
                    out[4] = data.counters.nearest;
                    out[5] = data.counters.missed;
                    out[6] = data.counters.clipped;
                    out[7] = data.counters.covered_texels;
                }
                rt.correspondences.insert(data).0
            }
            Err(e) => {
                rt.set_error(e);
                0
            }
        }
    })
}

/// Evaluate requested `BakeMapKind`s from an active correspondence handle into `RT.images`.
/// `out_img_handles_ptr`: `map_count` u64s; `out_ranges_f32_ptr`: 9 floats (`curvRange`, `hMin`, `hMax`, `pMin[3]`, `pMax[3]`).
#[cfg(feature = "bake")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_bake_correspond_eval(
    corr_handle: u64,
    maps_ptr: u32,
    map_count: u32,
    slots_f32_ptr: u32, // per slot: 9 f32s [r,g,b,a, rough, metal, er, eg, eb]
    slot_count: u32,
    gutter: u32,
    ao_samples: u32,
    ao_cone: f64,
    ao_distance: f64,
    ao_bias: f64,
    out_img_handles_ptr: u32,
    out_ranges_f32_ptr: u32,
) -> i32 {
    bake_correspond_eval(
        corr_handle,
        maps_ptr,
        map_count,
        slots_f32_ptr,
        slot_count,
        gutter,
        ao_samples,
        ao_cone,
        ao_distance,
        ao_bias,
        out_img_handles_ptr,
        out_ranges_f32_ptr,
        0,
        0,
    )
}

#[cfg(feature = "bake")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_bake_correspond_eval_with_encoding(
    corr_handle: u64,
    maps_ptr: u32,
    map_count: u32,
    slots_f32_ptr: u32, // per slot: 9 f32s [r,g,b,a, rough, metal, er, eg, eb]
    slot_count: u32,
    gutter: u32,
    ao_samples: u32,
    ao_cone: f64,
    ao_distance: f64,
    ao_bias: f64,
    out_img_handles_ptr: u32,
    out_ranges_f32_ptr: u32,
    encoding_ptr: u32,
) -> i32 {
    bake_correspond_eval(
        corr_handle,
        maps_ptr,
        map_count,
        slots_f32_ptr,
        slot_count,
        gutter,
        ao_samples,
        ao_cone,
        ao_distance,
        ao_bias,
        out_img_handles_ptr,
        out_ranges_f32_ptr,
        encoding_ptr,
        0,
    )
}

#[cfg(feature = "bake")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_bake_correspond_eval_with_sampling(
    corr_handle: u64,
    maps_ptr: u32,
    map_count: u32,
    slots_f32_ptr: u32, // per slot: 9 f32s [r,g,b,a, rough, metal, er, eg, eb]
    slot_count: u32,
    gutter: u32,
    ao_samples: u32,
    ao_cone: f64,
    ao_distance: f64,
    ao_bias: f64,
    out_img_handles_ptr: u32,
    out_ranges_f32_ptr: u32,
    encoding_ptr: u32,
    sampling: u32,
) -> i32 {
    bake_correspond_eval(
        corr_handle,
        maps_ptr,
        map_count,
        slots_f32_ptr,
        slot_count,
        gutter,
        ao_samples,
        ao_cone,
        ao_distance,
        ao_bias,
        out_img_handles_ptr,
        out_ranges_f32_ptr,
        encoding_ptr,
        sampling,
    )
}

#[cfg(feature = "bake")]
#[allow(clippy::too_many_arguments)]
fn bake_correspond_eval(
    corr_handle: u64,
    maps_ptr: u32,
    map_count: u32,
    slots_f32_ptr: u32, // per slot: 9 f32s [r,g,b,a, rough, metal, er, eg, eb]
    slot_count: u32,
    gutter: u32,
    ao_samples: u32,
    ao_cone: f64,
    ao_distance: f64,
    ao_bias: f64,
    out_img_handles_ptr: u32,
    out_ranges_f32_ptr: u32,
    encoding_ptr: u32,
    sampling: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let map_ids = unsafe { input_slice::<u8>(maps_ptr, map_count as usize) };
        let mut maps = Vec::with_capacity(map_ids.len());
        for &id in map_ids {
            let Some(kind) = BakeMapKind::from_u8(id) else {
                return Err(KernelError::invalid_value("maps", "unknown BakeMapKind"));
            };
            maps.push(kind);
        }
        let stride = if encoding_ptr == 0 { 9 } else { 12 };
        let slots_raw =
            unsafe { input_slice::<f32>(slots_f32_ptr, (slot_count * stride) as usize) };
        let mut slots = Vec::with_capacity(slot_count as usize);
        for ch in slots_raw.chunks_exact(stride as usize) {
            slots.push(BakeSlotSpec {
                base_color: [ch[0], ch[1], ch[2], ch[3]],
                roughness: ch[4],
                metallic: ch[5],
                emissive: [ch[6], ch[7], ch[8]],
                material_id: (stride == 12 && ch[9].is_finite()).then(|| [ch[9], ch[10], ch[11]]),
            });
        }
        let mut settings = BakeEvalOptions {
            spline_filter: sampling & 1 != 0,
            ao_linear_attenuation: sampling & 2 != 0,
            ..BakeEvalOptions::default()
        };
        if encoding_ptr != 0 {
            let e = unsafe { input_slice::<f32>(encoding_ptr, 14 as usize) };
            settings.height_range = e[0].is_finite().then_some([e[0], e[1]]);
            settings.position_bounds = e[2]
                .is_finite()
                .then_some(([e[2], e[3], e[4]], [e[5], e[6], e[7]]));
            if e[8] > 0.0 {
                settings.thickness_samples = (e[8] as u32).min(4096);
            }
            settings.thickness_distance = (e[9] > 0.0).then_some(e[9] as f64);
            if e[10].is_finite() {
                settings.edge_wear_range = [e[10], e[11]];
            }
            if e[12].is_finite() {
                settings.cavity_range = [e[12], e[13]];
            }
        }

        let eval_res = {
            let Some(corr) = rt.correspondences.get(Handle(corr_handle)) else {
                return Err(KernelError::invalid_handle());
            };
            evaluate_bake_maps(
                corr,
                &BakeEvalOptions {
                    maps,
                    slots,
                    gutter,
                    ao_samples,
                    ao_cone,
                    ao_distance: if ao_distance.is_finite() && ao_distance > 0.0 {
                        Some(ao_distance)
                    } else {
                        None
                    },
                    ao_bias: if ao_bias > 0.0 { ao_bias } else { 1e-4 },
                    ..settings
                },
            )
        };
        let res = eval_res?;
        let out_h = unsafe { output_slice::<u64>(out_img_handles_ptr, res.buffers.len()) };
        for (i, (_, img)) in res.buffers.into_iter().enumerate() {
            out_h[i] = rt.images.insert(img).0;
        }
        if out_ranges_f32_ptr != 0 {
            let r = unsafe { output_slice::<f32>(out_ranges_f32_ptr, 9) };
            r[0] = res.curvature_range;
            r[1] = res.height_range[0];
            r[2] = res.height_range[1];
            r[3] = res.position_min[0];
            r[4] = res.position_min[1];
            r[5] = res.position_min[2];
            r[6] = res.position_max[0];
            r[7] = res.position_max[1];
            r[8] = res.position_max[2];
        }
        Ok(0)
    })
}

// =========================================================================
// 2. Flags, Cleanup, Repair & Attributes on EditMesh
// =========================================================================

/// Edit intent carried in an authoring mesh's flag bytes without copying its topology.
#[no_mangle]
pub extern "C" fn mk_edit_intent(flags_ptr: u32, count: u32, kind: u32, value: f64) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let edit = match kind {
            0 => match value {
                0.0 => EditIntent::Role(PartRole::Form),
                1.0 => EditIntent::Role(PartRole::Detail),
                2.0 => EditIntent::Role(PartRole::Tool),
                _ => return Err(KernelError::invalid_value("role", "unknown part role")),
            },
            1 => EditIntent::Float(value != 0.0),
            2 => EditIntent::Seam(value != 0.0),
            3 => EditIntent::crease(value)?,
            _ => return Err(KernelError::invalid_value("intent", "unknown intent edit")),
        };
        let flags = unsafe { output_slice::<u8>(flags_ptr, count as usize) };
        for flag in flags {
            *flag = edit.apply(*flag);
        }
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_mark_part_role(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    role_id: u8,
) -> i32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        rt.clear_error();
        let Some(role) = PartRole::from_u8(role_id) else {
            rt.set_error(KernelError::invalid_value("role", "invalid part role"));
            return -1;
        };
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let Some(m) = rt.protocol.meshes.get_mut(Handle(handle)) else {
            rt.set_error(KernelError::invalid_handle());
            return -1;
        };
        mark_part_role(m, &faces, role) as i32
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_mark_float(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    floating: u32,
) -> i32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let Some(m) = rt.protocol.meshes.get_mut(Handle(handle)) else {
            rt.set_error(KernelError::invalid_handle());
            return -1;
        };
        mark_float(m, &faces, floating != 0) as i32
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_mark_crease(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    sharpness: f64,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let (m, edges) = rt.mesh_selection(handle, edges_ptr, edge_count)?;
        Ok(mark_crease(m, &edges, sharpness)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_orient(handle: u64, faces_ptr: u32, face_count: u32) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(orient_faces(m, faces)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_orient_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    open_components: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |mesh, faces| {
        let report = orient_faces_report(mesh, faces)?;
        unsafe { *(open_components as *mut u32) = report.open_components as u32 };
        Ok(report.flipped as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_triangulate_loop(points: u32, corners: u32, output: u32) -> i32 {
    let points = unsafe { input_slice::<Vec3>(points, corners as usize) };
    let Some(indices) = forgeax_modeling_kernel::mesh::rewrite::triangulate_loop(points) else {
        return 0;
    };
    let result = unsafe { output_slice::<u32>(output, indices.len()) };
    for (slot, index) in result.iter_mut().zip(indices) {
        *slot = index as u32;
    }
    result.len() as i32
}

#[no_mangle]
pub extern "C" fn mk_mesh_triangulate_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    output: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |mesh, faces| {
        let mut invalid_face = -1;
        let result = triangulate_faces_report(mesh, faces, &mut invalid_face);
        let out = unsafe { output_slice::<i32>(output, 2) };
        out[1] = invalid_face;
        let (count, triangles) = result?;
        out[0] = count as i32;
        Ok(triangles as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_triangulate(handle: u64, faces_ptr: u32, face_count: u32) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(triangulate_faces(m, faces)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_dissolve(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    out_counts_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        let (d, mg) = dissolve_edges(m, edges)?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 2) };
        out[0] = d as u32;
        out[1] = mg as u32;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_dissolve_report(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    tolerance: f64,
    out_counts_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        let report = dissolve_edges_report(m, edges, tolerance)?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 5) };
        out[0] = report.dissolved_edges as u32;
        out[1] = report.merged as u32;
        out[2] = report.swept as u32;
        out[3] = report.swept_sharp as u32;
        out[4] = report.bent as u32;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_split_edges(handle: u64, edges_ptr: u32, edge_count: u32) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        Ok(split_edges(m, edges)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_split_edges_report(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    out_counts_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        let (split_vertices, joined) = split_edges_report(m, edges)?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 2) };
        out[0] = split_vertices as u32;
        out[1] = joined as u32;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_weld_report(
    handle: u64,
    distance: f64,
    out_counts_ptr: u32,
    out_sites_f64_ptr: u32,
    max_sites: u32,
) -> i32 {
    with_mesh_selection(handle, 0, 0, |m, _| {
        let report = weld_report(m, distance)?;
        let cap = (max_sites as usize).min(report.sites.len());
        let counts = unsafe { output_slice::<u32>(out_counts_ptr, 3) };
        counts[0] = report.merged as u32;
        counts[1] = report.collapsed as u32;
        counts[2] = cap as u32;
        if cap > 0 {
            let sites = unsafe { output_slice::<f64>(out_sites_f64_ptr, cap * 4) };
            for (i, (at, dev)) in report.sites.iter().take(cap).enumerate() {
                sites[i * 4] = at[0];
                sites[i * 4 + 1] = at[1];
                sites[i * 4 + 2] = at[2];
                sites[i * 4 + 3] = *dev;
            }
        }
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_cleanup_planar(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    tolerance: f64,
    out_counts_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        let (mg, rv) = cleanup_planar(m, faces, tolerance)?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 2) };
        out[0] = mg as u32;
        out[1] = rv as u32;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_cleanup_quads(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    max_angle_deg: f64,
    max_planarity: f64,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(cleanup_quads(m, faces, max_angle_deg, max_planarity)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_cleanup_slivers(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    width: f64,
    tolerance: f64,
    out_counts_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        let (rem, kept) = cleanup_slivers(m, faces, width, tolerance)?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 2) };
        out[0] = rem as u32;
        out[1] = kept as u32;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_resolve_t_junctions(handle: u64, distance: f64) -> i32 {
    kernel_status(|rt| {
        let m = rt.mesh_mut(handle)?;
        Ok(resolve_t_junctions(m, distance)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_cleanup_quads_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    max_angle_deg: f64,
    max_planarity: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        let rep = cleanup_quads_report(m, faces, max_angle_deg, max_planarity)?;
        let f = unsafe { output_slice::<f64>(out_f64_ptr, 3) };
        let iv = unsafe { output_slice::<i32>(out_i32_ptr, 5) };
        f[0] = rep.quad_area_ratio;
        f[1] = rep.planarity_p99;
        f[2] = rep.regular_valence;
        iv[0] = rep.paired as i32;
        iv[1] = rep.quads as i32;
        iv[2] = rep.triangles as i32;
        iv[3] = rep.polygons as i32;
        iv[4] = rep.high_valence as i32;
        Ok(rep.paired as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_cleanup_slivers_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    width: f64,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        let rep = cleanup_slivers_report(m, faces, width, tolerance)?;
        let f = unsafe { output_slice::<f64>(out_f64_ptr, MAX_REPAIR_SITES * 7) };
        let iv = unsafe { output_slice::<i32>(out_i32_ptr, 5 + MAX_REPAIR_SITES) };
        iv[0] = rep.found as i32;
        iv[1] = rep.changed as i32;
        iv[2] = rep.kept_count as i32;
        iv[3] = rep.sites.len() as i32;
        iv[4] = rep.kept_faces.len() as i32;
        for (i, &fid) in rep.kept_faces.iter().enumerate().take(MAX_REPAIR_SITES) {
            iv[5 + i] = fid;
        }
        for (i, s) in rep.sites.iter().enumerate().take(MAX_REPAIR_SITES) {
            f[i * 4] = s.at[0];
            f[i * 4 + 1] = s.at[1];
            f[i * 4 + 2] = s.at[2];
            f[i * 4 + 3] = s.deviation;
        }
        let kept_base = MAX_REPAIR_SITES * 4;
        for (i, p) in rep.kept_at.iter().enumerate().take(MAX_REPAIR_SITES) {
            f[kept_base + i * 3] = p[0];
            f[kept_base + i * 3 + 1] = p[1];
            f[kept_base + i * 3 + 2] = p[2];
        }
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_resolve_t_junctions_report(
    handle: u64,
    distance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let m = rt.mesh_mut(handle)?;
        let rep = resolve_t_junctions_report(m, distance)?;
        let f = unsafe { output_slice::<f64>(out_f64_ptr, MAX_REPAIR_SITES * 4) };
        let iv = unsafe { output_slice::<i32>(out_i32_ptr, 3) };
        iv[0] = rep.changed as i32;
        iv[1] = rep.boundary_edges as i32;
        iv[2] = rep.sites.len() as i32;
        for (i, s) in rep.sites.iter().enumerate().take(MAX_REPAIR_SITES) {
            f[i * 4] = s.at[0];
            f[i * 4 + 1] = s.at[1];
            f[i * 4 + 2] = s.at[2];
            f[i * 4 + 3] = s.deviation;
        }
        Ok(0)
    })
}

// =========================================================================
// 3. Simplify, Remesh, Voxel, Lowpoly
// =========================================================================

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_simplify(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    target_faces: i32,
    max_error: f64,
    constraint_bits: u32,
    silhouette_eyes_ptr: u32,
    silhouette_eye_count: u32,
    silhouette_weight: f64,
    out_err_ptr: u32,
) -> i32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let eyes_raw =
            unsafe { input_slice::<f64>(silhouette_eyes_ptr, (silhouette_eye_count * 3) as usize) };
        let eyes: Vec<Vec3> = eyes_raw
            .chunks_exact(3)
            .map(|c| [c[0], c[1], c[2]])
            .collect();
        let Some(m) = rt.protocol.meshes.get_mut(Handle(handle)) else {
            rt.set_error(KernelError::invalid_handle());
            return -1;
        };
        let opts = SimplifyOptions {
            target_faces: if target_faces >= 0 {
                Some(target_faces as usize)
            } else {
                None
            },
            max_error: if max_error.is_finite() && max_error > 0.0 {
                Some(max_error)
            } else {
                None
            },
            volume_preserving: true,
            max_aspect: None,
            max_valence: None,
            constraints: parse_constraints(constraint_bits),
            silhouette_weight,
        };
        match qem_simplify(m, &faces, &opts, &eyes) {
            Ok((tris, max_e)) => {
                if out_err_ptr != 0 {
                    let out = unsafe { output_slice::<f64>(out_err_ptr, 1) };
                    out[0] = max_e;
                }
                tris as i32
            }
            Err(e) => {
                rt.set_error(e);
                -1
            }
        }
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_remesh(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    target_edge_length: f64,
    iterations: u32,
    smooth_weight: f64,
    constraint_bits: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(isotropic_remesh(
            m,
            faces,
            &RemeshOptions {
                target_edge_length,
                iterations: iterations as usize,
                smooth_weight,
                constraints: parse_constraints(constraint_bits),
            },
        )? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_cleanup_tiling(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    max_aspect: f64,
    max_error: f64,
    iterations: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(cleanup_tiling(m, faces, max_aspect, max_error, iterations as usize)? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_lowpoly(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    target_faces: u32,
    hard_angle_deg: f64,
    max_error: f64,
    roles_form_only: u32,
    auto_uv_flag: u32,
    uv_resolution: u32,
    uv_padding: f64,
    preserve_groups: u32,
    prefix_ptr: u32,
    prefix_len: u32,
    tolerance: f64,
    out_counts_ptr: u32, // [triangles, quads, components, charts, used_voxel]
) -> i32 {
    kernel_status(|rt| {
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let group_prefix = if prefix_ptr != 0 && prefix_len > 0 {
            let bs = unsafe { input_slice::<u8>(prefix_ptr, prefix_len as usize) };
            String::from_utf8_lossy(bs).to_string()
        } else {
            "part_".to_string()
        };
        let m = rt.mesh_mut(handle)?;
        let rep = lowpoly_faces(
            m,
            &faces,
            &LowpolyOptions {
                target_faces: target_faces as usize,
                hard_angle_deg,
                max_error: if max_error.is_finite() && max_error > 0.0 {
                    Some(max_error)
                } else {
                    None
                },
                roles_form_only: roles_form_only != 0,
                auto_uv: auto_uv_flag != 0,
                uv_resolution: uv_resolution.max(64),
                uv_padding_texels: uv_padding,
                group_prefix,
                preserve_groups: preserve_groups != 0,
                tolerance,
                ..Default::default()
            },
        )?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 5) };
        out[0] = rep.triangles as u32;
        out[1] = rep.quads as u32;
        out[2] = rep.components as u32;
        out[3] = rep.charts as u32;
        out[4] = if rep.used_voxel_fallback { 1 } else { 0 };
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_voxel_remesh(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    mode: u8, // 0 = fill_holes / union, 1 = offset
    distance: f64,
    voxel_size: f64,
    band: u32,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    RT.with(|rt| {
        let mut rt = rt.borrow_mut();
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let Some(m) = rt.protocol.meshes.get_mut(Handle(handle)) else {
            rt.set_error(KernelError::invalid_handle());
            return -1;
        };
        let attr = attribution(label, material, tag);
        let res = if mode == 1 {
            voxel_offset(m, &faces, distance, voxel_size, band, attr)
        } else {
            voxel_fill_holes(m, &faces, voxel_size, band, attr)
        };
        match res {
            Ok(next_m) => {
                let n = next_m.face_count();
                *m = next_m;
                n as i32
            }
            Err(e) => {
                rt.set_error(e);
                -1
            }
        }
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_voxel_build_field(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    voxel_size: f64,
    band: u32,
    sign_mode: u8,
    is_union: u8,
    radius: f64,
    margin: f64,
    work_budget: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let sign = if sign_mode == 1 {
            VoxelSign::Parity
        } else {
            VoxelSign::Winding
        };
        let opts = VoxelFieldOptions {
            voxel_size,
            band,
            sign,
            is_union: is_union != 0,
            radius,
            margin,
            work_budget,
        };
        let rep = {
            let Some(m) = rt.protocol.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            build_voxel_field(m, &faces, &opts)?
        };
        let bytes = rep.grid.encode();
        rt.last_blob = bytes;
        let f = unsafe { output_slice::<f64>(out_f64_ptr, 1) };
        let iv = unsafe { output_slice::<i32>(out_i32_ptr, 5) };
        f[0] = rep.work_spent;
        iv[0] = rep.parts as i32;
        iv[1] = rep.inside_samples as i32;
        iv[2] = rep.grid.dims[0] as i32;
        iv[3] = rep.grid.dims[1] as i32;
        iv[4] = rep.grid.dims[2] as i32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_voxel_surface_nets(
    fxsd_ptr: u32,
    fxsd_len: u32,
    source_handle: u64,
    source_faces_ptr: u32,
    source_face_count: u32,
    out_mesh_handle: u64,
    iso: f64,
    smooth: u32,
    sharp: u8,
    work_budget: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let fxsd_bytes = unsafe { input_slice::<u8>(fxsd_ptr, fxsd_len as usize) };
        let grid = SdfGrid::decode(fxsd_bytes)?;
        let src_faces = if source_handle != 0 && source_face_count > 0 && source_faces_ptr != 0 {
            unsafe { input_slice::<i32>(source_faces_ptr, source_face_count as usize) }.to_vec()
        } else {
            Vec::new()
        };
        let opts = VoxelSurfaceOptions {
            iso,
            smooth: smooth as usize,
            sharp: sharp != 0,
            work_budget,
        };
        let rep = {
            let hermite = if source_handle != 0 && !src_faces.is_empty() {
                let Some(sm) = rt.protocol.meshes.get(Handle(source_handle)) else {
                    return Err(KernelError::invalid_handle());
                };
                Some((sm, src_faces.as_slice()))
            } else {
                None
            };
            surface_nets_full(&grid, hermite, &opts, attribution(0, 0, -1))?
        };
        let Some(dst) = rt.protocol.meshes.get_mut(Handle(out_mesh_handle)) else {
            return Err(KernelError::invalid_handle());
        };
        *dst = rep.mesh;
        rt.last_i32s = rep.source_faces;
        let f = unsafe { output_slice::<f64>(out_f64_ptr, 2) };
        let iv = unsafe { output_slice::<i32>(out_i32_ptr, 1) };
        f[0] = rep.volume;
        f[1] = rep.work_spent;
        iv[0] = rep.features as i32;
        Ok(0)
    })
}

// =========================================================================
// 4. Cut, Shell, Shapes, Deformers
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_mesh_duplicate(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    label: i32,
    tag: i32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(duplicate_faces(
            m,
            faces,
            Attribution {
                label,
                material: 0,
                tag,
            },
        )?
        .len() as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_disconnect(handle: u64, faces_ptr: u32, face_count: u32) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(disconnect_faces(m, faces)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_bridge(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    segments: u32,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        Ok(bridge_edges(
            m,
            edges,
            segments as usize,
            attribution(label, material, tag),
        )? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_loop_cut(handle: u64, edges_ptr: u32, edge_count: u32, cuts: u32) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        Ok(loop_cut(m, edges, cuts as usize)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_loop_cut_report(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    cuts: u32,
    output: u32,
) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |mesh, edges| {
        let mut diagnostic = 0;
        let result = loop_cut_report(mesh, edges, cuts as usize, &mut diagnostic);
        let counts = unsafe { output_slice::<u32>(output, 2) };
        counts[0] = diagnostic;
        let report = result?;
        counts[0] = report.rings as u32;
        counts[1] = report.crossed as u32;
        Ok(report.rewritten as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_plane_cut(
    handle: u64,
    px: f64,
    py: f64,
    pz: f64,
    nx: f64,
    ny: f64,
    nz: f64,
    positive_only: u32,
    fill_holes_cap: u32,
    tolerance: f64,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let m = rt.mesh_mut(handle)?;
        Ok(slice_or_plane_cut(
            m,
            [px, py, pz],
            [nx, ny, nz],
            positive_only != 0,
            fill_holes_cap != 0,
            tolerance,
            attribution(label, material, tag),
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_shell(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    thickness: f64,
    direction: i8,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(shell_faces(
            m,
            faces,
            thickness,
            direction,
            attribution(label, material, tag),
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_hole(
    handle: u64,
    face: i32,
    centers_ptr: u32,
    center_count: u32,
    diameter: f64,
    depth: f64,
    segments: u32,
    label: i32,
    material: i32,
    tag: i32,
    tolerance: f64,
) -> i32 {
    kernel_status(|rt| {
        let c_raw = unsafe { input_slice::<f64>(centers_ptr, (center_count * 2) as usize) };
        let centers: Vec<[f64; 2]> = c_raw.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let m = rt.mesh_mut(handle)?;
        Ok(hole_cut(
            m,
            face,
            &centers,
            diameter,
            depth,
            segments,
            attribution(label, material, tag),
            tolerance,
        )? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_polygon(
    handle: u64,
    pts_ptr: u32,
    pt_count: u32,
    flip: u32,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { input_slice::<f64>(pts_ptr, (pt_count * 2) as usize) };
        let pts: Vec<[f64; 2]> = raw.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let m = rt.mesh_mut(handle)?;
        Ok(append_polygon(m, &pts, flip != 0, attribution(label, material, tag))?.len() as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_polygon3(
    handle: u64,
    pts_ptr: u32,
    pt_count: u32,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let components = pt_count.checked_mul(3).ok_or_else(|| {
            KernelError::work_budget("points", "the polygon exceeds the input capacity")
        })?;
        let raw = unsafe { input_slice::<f64>(pts_ptr, components as usize) };
        let pts: Vec<Vec3> = raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
        let mesh = rt.mesh_mut(handle)?;
        Ok(append_polygon3(mesh, &pts, false, attribution(label, material, tag))?.len() as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_revolve_surface(
    handle: u64,
    pts_ptr: u32,
    pt_count: u32,
    segments: u32,
    angle_deg: f64,
    start_angle_deg: f64,
    flags: u32,
    cx: f64,
    cy: f64,
    cz: f64,
    label: i32,
    material: i32,
    tag: i32,
    out_counts_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let components = pt_count.checked_mul(2).ok_or_else(|| {
            KernelError::work_budget("points", "revolve profile exceeds input capacity")
        })?;
        let raw = unsafe { input_slice::<f64>(pts_ptr, components as usize) };
        let pts: Vec<[f64; 2]> = raw.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let metric_uv = (flags & 1) != 0;
        let rotate_y_to_z = (flags & 2) != 0;
        let face_role = (flags & 4) != 0;
        let (side_role, start_role, end_role) = if face_role {
            ("face", "face", "face")
        } else {
            ("side", "bottom", "top")
        };
        let mesh = rt.mesh_mut(handle)?;
        let report = revolve_surface_full(
            mesh,
            &pts,
            segments,
            angle_deg,
            start_angle_deg,
            metric_uv,
            side_role,
            start_role,
            end_role,
            attribution(label, material, tag),
            |x, y, z| {
                if rotate_y_to_z {
                    [x + cx, -z + cy, y + cz]
                } else {
                    [x + cx, y + cy, z + cz]
                }
            },
        )?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 3) };
        out[0] = report.side as u32;
        out[1] = report.start_cap as u32;
        out[2] = report.end_cap as u32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_extrude_polygon_full(
    handle: u64,
    pts_ptr: u32,
    pt_count: u32,
    loop_lens_ptr: u32,
    loop_count: u32,
    cap_lens_ptr: u32,
    cap_count: u32,
    cap_indices_ptr: u32,
    cap_index_count: u32,
    depth: f64,
    steps: u32,
    metric_uv: u32,
    label: i32,
    material: i32,
    tag: i32,
    out_counts_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let components = pt_count.checked_mul(2).ok_or_else(|| {
            KernelError::work_budget("points", "extrude polygon exceeds input capacity")
        })?;
        let raw_pts = unsafe { input_slice::<f64>(pts_ptr, components as usize) };
        let pts: Vec<[f64; 2]> = raw_pts.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let raw_loops = unsafe { input_slice::<i32>(loop_lens_ptr, loop_count as usize) };
        let loop_lens: Vec<usize> = raw_loops.iter().map(|&v| v.max(0) as usize).collect();
        let raw_cap_lens = unsafe { input_slice::<i32>(cap_lens_ptr, cap_count as usize) };
        let raw_cap_idx = unsafe { input_slice::<i32>(cap_indices_ptr, cap_index_count as usize) };
        let cap_idx_usize: Vec<usize> = raw_cap_idx.iter().map(|&v| v.max(0) as usize).collect();
        let mut caps: Vec<&[usize]> = Vec::with_capacity(raw_cap_lens.len());
        let mut off = 0usize;
        for &len_i32 in raw_cap_lens {
            let len = len_i32.max(0) as usize;
            if off + len > cap_idx_usize.len() {
                return Err(KernelError::invalid_value(
                    "caps",
                    "cap lengths exceed cap index buffer",
                ));
            }
            caps.push(&cap_idx_usize[off..off + len]);
            off += len;
        }
        let mesh = rt.mesh_mut(handle)?;
        let report = append_extrude_polygon_full(
            mesh,
            &pts,
            &loop_lens,
            &caps,
            depth,
            steps as usize,
            metric_uv != 0,
            attribution(label, material, tag),
        )?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 4) };
        out[0] = report.side as u32;
        out[1] = report.hole as u32;
        out[2] = report.top as u32;
        out[3] = report.bottom as u32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_cone(
    handle: u64,
    radius: f64,
    height: f64,
    radial_segments: u32,
    open_ended: u32,
    cx: f64,
    cy: f64,
    cz: f64,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let m = rt.mesh_mut(handle)?;
        Ok(append_cone(
            m,
            radius,
            height,
            radial_segments,
            open_ended != 0,
            [cx, cy, cz],
            attribution(label, material, tag),
        )?
        .len() as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_extrude_polygon(
    handle: u64,
    pts_ptr: u32,
    pt_count: u32,
    depth: f64,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { input_slice::<f64>(pts_ptr, (pt_count * 2) as usize) };
        let pts: Vec<[f64; 2]> = raw.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let m = rt.mesh_mut(handle)?;
        Ok(append_extrude_polygon(m, &pts, depth, attribution(label, material, tag))?.len() as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_loft(
    handle: u64,
    pts_ptr: u32,
    ring_lens_ptr: u32,
    ring_count: u32,
    capped: u32,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let lens = unsafe { input_slice::<u32>(ring_lens_ptr, ring_count as usize) };
        let total_pts: u32 = lens.iter().sum();
        let raw = unsafe { input_slice::<f64>(pts_ptr, (total_pts * 3) as usize) };
        let mut sections = Vec::with_capacity(ring_count as usize);
        let mut off = 0usize;
        for &len in lens {
            let l = len as usize;
            let ring = (0..l)
                .map(|i| {
                    [
                        raw[(off + i) * 3],
                        raw[(off + i) * 3 + 1],
                        raw[(off + i) * 3 + 2],
                    ]
                })
                .collect();
            sections.push(ring);
            off += l;
        }
        let m = rt.mesh_mut(handle)?;
        Ok(append_loft(m, &sections, capped != 0, attribution(label, material, tag))?.len() as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_build_tube(
    handle: u64,
    data_ptr: u32,
    flags_ptr: u32,
    rows: u32,
    columns: u32,
    closed: u32,
    capped: u32,
    tolerance: f64,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let closed = closed != 0;
        let capped = capped != 0;
        if rows < (if closed { 3 } else { 2 }) || columns < 3 || (closed && capped) {
            return Err(KernelError::invalid_value(
                "tube",
                "invalid tube dimensions",
            ));
        }
        let spans = if closed { rows } else { rows - 1 };
        let caps_len = if capped { columns * 4 } else { 0 };
        let positions_len = rows * columns * 3;
        let coord_count = columns + 1 + spans + 1;
        let data = unsafe {
            input_slice::<f64>(data_ptr, (positions_len + coord_count + caps_len) as usize)
        };
        let flags = unsafe { input_slice::<u8>(flags_ptr, (spans * columns + rows) as usize) };
        let (positions, rest) = data.split_at(positions_len as usize);
        let (u, rest) = rest.split_at(columns as usize + 1);
        let (v, rest) = rest.split_at(spans as usize + 1);
        let positions = unsafe {
            std::slice::from_raw_parts(
                positions.as_ptr().cast::<[f64; 3]>(),
                (positions_len / 3) as usize,
            )
        };
        let caps = capped.then(|| unsafe {
            std::slice::from_raw_parts(rest.as_ptr().cast::<[f64; 2]>(), (caps_len / 2) as usize)
        });
        let (sharp_columns, sharp_rows) = flags.split_at((spans * columns) as usize);
        let plan = TubePlan {
            rows: positions,
            columns: columns as usize,
            u,
            v,
            sharp_columns,
            sharp_rows,
            caps,
            closed,
        };
        Ok(append_tube(
            rt.mesh_mut(handle)?,
            plan,
            tolerance,
            attribution(label, material, tag),
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_pipe_network(
    handle: u64,
    nodes_ptr: u32,
    node_count: u32,
    edges_ptr: u32,
    edge_count: u32,
    radius: f64,
    segments: u32,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let n_raw = unsafe { input_slice::<f64>(nodes_ptr, (node_count * 3) as usize) };
        let e_raw = unsafe { input_slice::<u32>(edges_ptr, (edge_count * 2) as usize) };
        let nodes: Vec<Vec3> = n_raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
        let edges: Vec<(usize, usize)> = e_raw
            .chunks_exact(2)
            .map(|c| (c[0] as usize, c[1] as usize))
            .collect();
        let m = rt.mesh_mut(handle)?;
        Ok(append_pipe_network(
            m,
            &nodes,
            &edges,
            radius,
            segments,
            attribution(label, material, tag),
        )?
        .len() as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_lift(
    handle: u64,
    pos_ptr: u32,
    vert_count: u32,
    idx_ptr: u32,
    idx_count: u32,
    uv_ptr: u32,
    crease_angle_deg: f64,
    label: i32,
    material: i32,
    tag: i32,
) -> i32 {
    kernel_status(|rt| {
        let pos = unsafe { input_slice::<f32>(pos_ptr, (vert_count * 3) as usize) }.to_vec();
        let idx = unsafe { input_slice::<u32>(idx_ptr, idx_count as usize) }.to_vec();
        let uvs = if uv_ptr == 0 {
            None
        } else {
            Some(unsafe { input_slice::<f32>(uv_ptr, (vert_count * 2) as usize) }.to_vec())
        };
        let m = rt.mesh_mut(handle)?;
        Ok(lift_triangle_soup(
            m,
            &pos,
            &idx,
            uvs.as_deref(),
            crease_angle_deg,
            attribution(label, material, tag),
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_bend(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    axis: u32,
    toward: u8,
    angle_deg: f64,
    has_range: u32,
    r0: f64,
    r1: f64,
    has_orig: u32,
    ox: f64,
    oy: f64,
    oz: f64,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        Ok(bend_vertices(
            m,
            verts,
            axis as usize,
            toward,
            angle_deg,
            if has_range != 0 { Some([r0, r1]) } else { None },
            if has_orig != 0 {
                Some([ox, oy, oz])
            } else {
                None
            },
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_twist(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    axis: u32,
    angle_deg: f64,
    has_range: u32,
    r0: f64,
    r1: f64,
    has_orig: u32,
    ox: f64,
    oy: f64,
    oz: f64,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        Ok(twist_vertices(
            m,
            verts,
            axis as usize,
            angle_deg,
            if has_range != 0 { Some([r0, r1]) } else { None },
            if has_orig != 0 {
                Some([ox, oy, oz])
            } else {
                None
            },
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_lattice(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    nx: u32,
    ny: u32,
    nz: u32,
    off_idx_ptr: u32, // [i,j,k] per entry
    off_vec_ptr: u32, // [dx,dy,dz] per entry
    off_count: u32,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let idx_raw = unsafe { input_slice::<u32>(off_idx_ptr, (off_count * 3) as usize) };
        let vec_raw = unsafe { input_slice::<f64>(off_vec_ptr, (off_count * 3) as usize) };
        let offsets: Vec<([usize; 3], Vec3)> = (0..off_count as usize)
            .map(|i| {
                (
                    [
                        idx_raw[i * 3] as usize,
                        idx_raw[i * 3 + 1] as usize,
                        idx_raw[i * 3 + 2] as usize,
                    ],
                    [vec_raw[i * 3], vec_raw[i * 3 + 1], vec_raw[i * 3 + 2]],
                )
            })
            .collect();
        let m = rt.mesh_mut(handle)?;
        Ok(lattice_deform(
            m,
            &verts,
            [nx as usize, ny as usize, nz as usize],
            None,
            &offsets,
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_apply_draft(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    px: f64,
    py: f64,
    pz: f64,
    nx: f64,
    ny: f64,
    nz: f64,
    angle_deg: f64,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(apply_draft(m, faces, [nx, ny, nz], [px, py, pz], angle_deg)? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_spherize(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    factor: f64,
    radius: f64,
    has_center: u32,
    cx: f64,
    cy: f64,
    cz: f64,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        Ok(spherize_vertices(
            m,
            verts,
            factor,
            if radius > 0.0 { Some(radius) } else { None },
            if has_center != 0 {
                Some([cx, cy, cz])
            } else {
                None
            },
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_curve_deform(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    path_ptr: u32,
    path_count: u32,
    axis: u32,
    has_origin: u32,
    ox: f64,
    oy: f64,
    oz: f64,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let p_raw = unsafe { input_slice::<f64>(path_ptr, (path_count * 3) as usize) };
        let path: Vec<Vec3> = p_raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
        let m = rt.mesh_mut(handle)?;
        Ok(curve_deform_vertices(
            m,
            &verts,
            &path,
            axis as usize,
            if has_origin != 0 {
                Some([ox, oy, oz])
            } else {
                None
            },
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_smooth(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    lambda: f64,
    mu: f64,
    iterations: u32,
    pin_boundary: u32,
    pin_sharp: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        Ok(taubin_smooth(
            m,
            verts,
            lambda,
            mu,
            iterations as usize,
            pin_boundary != 0,
            pin_sharp != 0,
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_implicit_smooth(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    lambda: f64,
    iterations: u32,
    pins_ptr: u32,
    pin_count: u32,
    pin_boundary: u32,
    pin_sharp: u32,
    preserve_volume: u32,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let extra_pins: HashSet<i32> = unsafe { input_slice::<i32>(pins_ptr, pin_count as usize) }
            .iter()
            .copied()
            .collect();
        let m = rt.mesh_mut(handle)?;
        Ok(implicit_smooth(
            m,
            &verts,
            lambda,
            iterations as usize,
            &extra_pins,
            pin_boundary != 0,
            pin_sharp != 0,
            preserve_volume != 0,
        )? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_arap(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    constraint_ids_ptr: u32,
    constraint_pos_ptr: u32,
    constraint_count: u32,
    iterations: u32,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let ids = unsafe { input_slice::<i32>(constraint_ids_ptr, constraint_count as usize) };
        let pos =
            unsafe { input_slice::<f64>(constraint_pos_ptr, (constraint_count * 3) as usize) };
        let mut constraints: HashMap<i32, Vec3> = HashMap::with_capacity(constraint_count as usize);
        for i in 0..constraint_count as usize {
            constraints.insert(ids[i], [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);
        }
        let m = rt.mesh_mut(handle)?;
        Ok(arap_deform(m, &verts, &constraints, iterations as usize)? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_shrinkwrap(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    target_pos_ptr: u32,
    target_vert_count: u32,
    target_idx_ptr: u32,
    target_tri_count: u32,
    has_dir: u32,
    dx: f64,
    dy: f64,
    dz: f64,
    offset: f64,
    max_distance: f64,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let t_pos = unsafe { input_slice::<f64>(target_pos_ptr, (target_vert_count * 3) as usize) }
            .to_vec();
        let t_idx =
            unsafe { input_slice::<u32>(target_idx_ptr, (target_tri_count * 3) as usize) }.to_vec();
        let m = rt.mesh_mut(handle)?;
        Ok(shrinkwrap_vertices(
            m,
            &verts,
            &t_pos,
            &t_idx,
            if has_dir != 0 {
                Some([dx, dy, dz])
            } else {
                None
            },
            offset,
            if max_distance.is_finite() && max_distance > 0.0 {
                Some(max_distance)
            } else {
                None
            },
        )? as i32)
    })
}

// =========================================================================
// 5. Extended UV, Skin, Query
// =========================================================================

#[no_mangle]
pub extern "C" fn mk_mesh_uv_plan_seams(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    max_angle_deg: f64,
    respect_sharp: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        Ok(plan_seams(m, faces, max_angle_deg, respect_sharp != 0)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_uv_straighten(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    channel_id: u8,
    max_angle_deg: f64,
) -> i32 {
    kernel_status(|rt| {
        let Some(ch) = CornerChannelKind::from_id(channel_id) else {
            return Err(KernelError::invalid_value("channel", "invalid channel"));
        };
        let (m, faces) = rt.mesh_selection(handle, faces_ptr, face_count)?;
        Ok(straighten_uv(m, &faces, ch, max_angle_deg)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_uv_lightmap(
    handle: u64,
    resolution: u32,
    padding_texels: f64,
    channel_id: u8,
) -> i32 {
    kernel_status(|rt| {
        let Some(ch) = CornerChannelKind::from_id(channel_id) else {
            return Err(KernelError::invalid_value("channel", "invalid channel"));
        };
        let m = rt.mesh_mut(handle)?;
        Ok(lightmap_uv(m, resolution, padding_texels, ch)? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_uv_trim(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    u0: f64,
    u1: f64,
    v0: f64,
    v1: f64,
    tile_u: u32,
    channel_id: u8,
) -> i32 {
    kernel_status(|rt| {
        let Some(ch) = CornerChannelKind::from_id(channel_id) else {
            return Err(KernelError::invalid_value("channel", "invalid channel"));
        };
        let (m, faces) = rt.mesh_selection(handle, faces_ptr, face_count)?;
        Ok(trim_uv(m, &faces, [u0, u1], [v0, v1], tile_u != 0, ch)? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_uv_swatch(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    u0: f64,
    u1: f64,
    v0: f64,
    v1: f64,
    channel_id: u8,
) -> i32 {
    kernel_status(|rt| {
        let Some(ch) = CornerChannelKind::from_id(channel_id) else {
            return Err(KernelError::invalid_value("channel", "invalid channel"));
        };
        let (m, faces) = rt.mesh_selection(handle, faces_ptr, face_count)?;
        Ok(swatch_uv(m, &faces, [u0, u1], [v0, v1], ch)? as i32)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_uv_overlaps(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    channel_id: u8,
) -> i32 {
    kernel_status(|rt| {
        let Some(ch) = CornerChannelKind::from_id(channel_id) else {
            return Err(KernelError::invalid_value("channel", "invalid channel"));
        };
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) };
        let m = rt.mesh(handle)?;
        let pairs = uv_overlap_pairs(m, faces, ch);
        let count = pairs.len();
        let byte_len = count * 8;
        if rt.scratch.len() < byte_len {
            rt.scratch.resize(byte_len.next_power_of_two(), 0);
        }
        for (i, &[a, b]) in pairs.iter().enumerate() {
            rt.scratch[i * 8..i * 8 + 4].copy_from_slice(&a.to_le_bytes());
            rt.scratch[i * 8 + 4..i * 8 + 8].copy_from_slice(&b.to_le_bytes());
        }
        Ok(count as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_skin_bind(
    handle: u64,
    roots_ptr: u32,      // 3 f64s per bone
    tips_ptr: u32,       // 3 f64s per tip
    tip_counts_ptr: u32, // u32 per bone
    bone_count: u32,
    falloff: f64,
    grid_res: u32,
    out_joints_ptr: u32,  // 4 u16s per vertHighWater
    out_weights_ptr: u32, // 4 f32s per vertHighWater
) -> i32 {
    kernel_status(|rt| {
        let nb = bone_count as usize;
        let roots = unsafe { input_slice::<f64>(roots_ptr, (nb * 3) as u32 as usize) };
        let tip_counts = unsafe { input_slice::<u32>(tip_counts_ptr, bone_count as usize) };
        let total_tips: u32 = tip_counts.iter().sum();
        let tips_raw = unsafe { input_slice::<f64>(tips_ptr, (total_tips * 3) as usize) };
        let mut bones = Vec::with_capacity(nb);
        let mut t_off = 0usize;
        for b in 0..nb {
            let tc = tip_counts[b] as usize;
            let tips = (0..tc)
                .map(|i| {
                    [
                        tips_raw[(t_off + i) * 3],
                        tips_raw[(t_off + i) * 3 + 1],
                        tips_raw[(t_off + i) * 3 + 2],
                    ]
                })
                .collect();
            bones.push(SkinBone {
                root: [roots[b * 3], roots[b * 3 + 1], roots[b * 3 + 2]],
                tips,
            });
            t_off += tc;
        }
        let res = {
            let Some(m) = rt.protocol.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            bind_skin_geodesic(m, &bones, falloff, grid_res as usize)
        };
        let sw = res?;
        let oj = unsafe { output_slice::<u16>(out_joints_ptr, sw.joints.len()) };
        let ow = unsafe { output_slice::<f32>(out_weights_ptr, sw.weights.len()) };
        oj.copy_from_slice(&sw.joints);
        ow.copy_from_slice(&sw.weights);
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_skin_bind_report(
    handle: u64,
    roots_ptr: u32,
    tips_ptr: u32,
    tip_counts_ptr: u32,
    bone_count: u32,
    pins_ptr: u32,
    pin_pair_count: u32,
    resolution: u32,
    stiffness: f64,
    smoothing: u32,
    smoothing_strength: f64,
    max_influences: u32,
    prune: f64,
    work_budget: f64,
    out_joints_ptr: u32,
    out_weights_ptr: u32,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let nb = bone_count as usize;
        let roots = unsafe { input_slice::<f64>(roots_ptr, (nb * 3) as u32 as usize) };
        let tip_counts = unsafe { input_slice::<u32>(tip_counts_ptr, bone_count as usize) };
        let total_tips: u32 = tip_counts.iter().sum();
        let tips_raw = unsafe { input_slice::<f64>(tips_ptr, (total_tips * 3) as usize) };
        let mut bones = Vec::with_capacity(nb);
        let mut t_off = 0usize;
        for b in 0..nb {
            let tc = tip_counts[b] as usize;
            let tips = (0..tc)
                .map(|i| {
                    [
                        tips_raw[(t_off + i) * 3],
                        tips_raw[(t_off + i) * 3 + 1],
                        tips_raw[(t_off + i) * 3 + 2],
                    ]
                })
                .collect();
            bones.push(SkinBone {
                root: [roots[b * 3], roots[b * 3 + 1], roots[b * 3 + 2]],
                tips,
            });
            t_off += tc;
        }
        let pins_raw = if pin_pair_count > 0 && pins_ptr != 0 {
            unsafe { input_slice::<i32>(pins_ptr, (pin_pair_count * 2) as usize) }
        } else {
            &[]
        };
        let mut pins = Vec::with_capacity(pin_pair_count as usize);
        for pair in pins_raw.chunks_exact(2) {
            pins.push((pair[0].max(0) as usize, pair[1].max(0) as usize));
        }
        let params = SkinBindParams {
            resolution: resolution as usize,
            stiffness,
            smoothing: smoothing as usize,
            smoothing_strength,
            max_influences: max_influences as usize,
            prune,
            work_budget,
        };
        let rep = {
            let Some(m) = rt.protocol.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            bind_skin_geodesic_report(m, &bones, &pins, &params)?
        };
        let oj = unsafe { output_slice::<u16>(out_joints_ptr, rep.joints.len()) };
        let ow = unsafe { output_slice::<f32>(out_weights_ptr, rep.weights.len()) };
        oj.copy_from_slice(&rep.joints);
        ow.copy_from_slice(&rep.weights);
        let f = unsafe { output_slice::<f64>(out_f64_ptr, 2 + SKIN_MAX_LOCATIONS * 3) };
        let iv = unsafe { output_slice::<i32>(out_i32_ptr, 7 + SKIN_MAX_LOCATIONS) };
        f[0] = rep.cell_size;
        f[1] = rep.mean_influences;
        for (i, p) in rep
            .unreached_pos
            .iter()
            .enumerate()
            .take(SKIN_MAX_LOCATIONS)
        {
            f[2 + i * 3] = p[0];
            f[2 + i * 3 + 1] = p[1];
            f[2 + i * 3 + 2] = p[2];
        }
        iv[0] = rep.vertex_count as i32;
        iv[1] = rep.cells as i32;
        iv[2] = rep.domain_cells as i32;
        iv[3] = rep.unreached as i32;
        iv[4] = rep.max_influences as i32;
        iv[5] = rep.pruned as i32;
        iv[6] = rep.unreached_verts.len() as i32;
        for (i, &v) in rep
            .unreached_verts
            .iter()
            .enumerate()
            .take(SKIN_MAX_LOCATIONS)
        {
            iv[7 + i] = v;
        }
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_hausdorff(
    handle_a: u64,
    faces_a_ptr: u32,
    face_count_a: u32,
    handle_b: u64,
    faces_b_ptr: u32,
    face_count_b: u32,
    out_f64_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let fa = unsafe { input_slice::<i32>(faces_a_ptr, face_count_a as usize) };
        let fb = unsafe { input_slice::<i32>(faces_b_ptr, face_count_b as usize) };
        let Some(ma) = rt.protocol.meshes.get(Handle(handle_a)) else {
            return Err(KernelError::invalid_handle());
        };
        let Some(mb) = rt.protocol.meshes.get(Handle(handle_b)) else {
            return Err(KernelError::invalid_handle());
        };
        let rep = hausdorff_distance(ma, fa, mb, fb);
        let out = unsafe { output_slice::<f64>(out_f64_ptr, 2) };
        out[0] = rep.max;
        out[1] = rep.mean;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_mesh_quality(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    out_f64_ptr: u32, // [verts, faces, boundaryEdges, nonManifoldEdges, degenerateFaces, minEdge, maxEdge, maxAspect]
) -> i32 {
    kernel_status(|rt| {
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) };
        let m = rt.mesh(handle)?;
        let q = mesh_quality_metrics(m, faces);
        let out = unsafe { output_slice::<f64>(out_f64_ptr, 8) };
        out[0] = q.vertices as f64;
        out[1] = q.faces as f64;
        out[2] = q.boundary_edges as f64;
        out[3] = q.non_manifold_edges as f64;
        out[4] = q.degenerate_faces as f64;
        out[5] = q.min_edge;
        out[6] = q.max_edge;
        out[7] = q.max_aspect;
        Ok(0)
    })
}

fn decode_falloff(
    has_falloff: u32,
    radius: f64,
    curve: u32,
    distance: u32,
) -> Result<Option<FalloffSpec>, KernelError> {
    if has_falloff == 0 {
        return Ok(None);
    }
    if !radius.is_finite() || radius <= 0.0 {
        return Err(KernelError::invalid_value(
            "radius",
            "falloff.radius is a finite length > 0",
        ));
    }
    let curve = FalloffCurve::from_u8(curve as u8).ok_or_else(|| {
        KernelError::invalid_value("curve", "falloff.curve is smooth/linear/sharp/constant")
    })?;
    let distance = FalloffDistance::from_u8(distance as u8).ok_or_else(|| {
        KernelError::invalid_value("distance", "falloff.distance is euclidean/connected")
    })?;
    Ok(Some(FalloffSpec {
        radius,
        curve,
        distance,
    }))
}

fn decode_weighted_transform(
    kind: u32,
    p0: f64,
    p1: f64,
    p2: f64,
    px: f64,
    py: f64,
    pz: f64,
) -> Result<WeightedTransform, KernelError> {
    match kind {
        0 => Ok(WeightedTransform::Translate {
            offset: [p0, p1, p2],
        }),
        1 => Ok(WeightedTransform::Scale {
            factor: [p0, p1, p2],
            pivot: [px, py, pz],
        }),
        2 => Ok(WeightedTransform::Rotate {
            axis: p0 as u8,
            degrees: p1,
            pivot: [px, py, pz],
        }),
        3 => {
            let ptr = p0 as u32;
            let raw = unsafe { input_slice::<f64>(ptr, 16) };
            let mut matrix = [0.0f64; 12];
            matrix.copy_from_slice(&raw[..12]);
            let explicit_pivot = if raw[12] != 0.0 {
                Some([raw[13], raw[14], raw[15]])
            } else {
                None
            };
            WeightedTransform::from_matrix(matrix, explicit_pivot)
        }
        _ => Err(KernelError::invalid_value("kind", "unknown transform kind")),
    }
}

unsafe fn write_deform_report(report: &DeformReport, out_f64_ptr: u32, out_i32_ptr: u32) {
    let f64s = output_slice::<f64>(out_f64_ptr, 204);
    let i32s = output_slice::<i32>(out_i32_ptr, 139);
    f64s[0] = report.max_displacement;
    f64s[1] = report.max_at[0];
    f64s[2] = report.max_at[1];
    f64s[3] = report.max_at[2];
    f64s[4] = report.volume_before;
    f64s[5] = report.volume_after;
    for (i, at) in report.flagged_at.iter().take(32).enumerate() {
        f64s[12 + i * 3] = at[0];
        f64s[12 + i * 3 + 1] = at[1];
        f64s[12 + i * 3 + 2] = at[2];
    }
    i32s[0] = report.moved_vertices as i32;
    i32s[1] = report.touched_faces as i32;
    i32s[2] = i32::from(report.closed);
    i32s[3] = report.inverted.len() as i32;
    i32s[4] = report.collapsed.len() as i32;
    i32s[5] = report.folded.len() as i32;
    i32s[6] = report.flagged_at.len() as i32;
    for (i, &f) in report.inverted.iter().take(32).enumerate() {
        i32s[11 + i] = f;
    }
    for (i, &f) in report.collapsed.iter().take(32).enumerate() {
        i32s[43 + i] = f;
    }
    for (i, &f) in report.folded.iter().take(32).enumerate() {
        i32s[75 + i] = f;
    }
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_transform_verts(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    kind: u32,
    p0: f64,
    p1: f64,
    p2: f64,
    px: f64,
    py: f64,
    pz: f64,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let transform = decode_weighted_transform(kind, p0, p1, p2, px, py, pz)?;
        Ok(transform_vertices_plain(m, verts, transform)? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_soft_transform(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    kind: u32,
    p0: f64,
    p1: f64,
    p2: f64,
    px: f64,
    py: f64,
    pz: f64,
    has_falloff: u32,
    radius: f64,
    curve: u32,
    distance: u32,
    symmetry_x: u32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let transform = decode_weighted_transform(kind, p0, p1, p2, px, py, pz)?;
        let falloff = decode_falloff(has_falloff, radius, curve, distance)?;
        let report =
            soft_transform_vertices(m, verts, transform, falloff, symmetry_x != 0, tolerance)?;
        unsafe {
            write_deform_report(&report.deform, out_f64_ptr, out_i32_ptr);
            let f64s = output_slice::<f64>(out_f64_ptr, 204);
            let i32s = output_slice::<i32>(out_i32_ptr, 139);
            i32s[7] = report.weighted as i32;
            i32s[8] = report.mirrored as i32;
            i32s[9] = report.unmatched_count as i32;
            i32s[10] = report.unmatched_verts.len() as i32;
            for (i, &v) in report.unmatched_verts.iter().take(32).enumerate() {
                i32s[107 + i] = v;
            }
            for (i, at) in report.unmatched_at.iter().take(32).enumerate() {
                f64s[108 + i * 3] = at[0];
                f64s[108 + i * 3 + 1] = at[1];
                f64s[108 + i * 3 + 2] = at[2];
            }
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_spherize_full(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    factor: f64,
    has_center: u32,
    cx: f64,
    cy: f64,
    cz: f64,
    has_radii: u32,
    rx: f64,
    ry: f64,
    rz: f64,
    has_falloff: u32,
    radius: f64,
    curve: u32,
    distance: u32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let falloff = decode_falloff(has_falloff, radius, curve, distance)?;
        let center = if has_center != 0 {
            Some([cx, cy, cz])
        } else {
            None
        };
        let radii = if has_radii != 0 {
            Some([rx, ry, rz])
        } else {
            None
        };
        let report = spherize_vertices_full(m, verts, factor, center, radii, falloff, tolerance)?;
        unsafe {
            write_deform_report(&report.deform, out_f64_ptr, out_i32_ptr);
            let f64s = output_slice::<f64>(out_f64_ptr, 204);
            let i32s = output_slice::<i32>(out_i32_ptr, 139);
            f64s[6] = report.center[0];
            f64s[7] = report.center[1];
            f64s[8] = report.center[2];
            f64s[9] = report.radii[0];
            f64s[10] = report.radii[1];
            f64s[11] = report.radii[2];
            i32s[7] = report.weighted as i32;
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_fill_holes_report(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    material: i32,
    tolerance: f64,
    label: i32,
    tag: i32,
    out_counts_ptr: u32,
    out_sites_f64_ptr: u32,
    max_sites: u32,
) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        let mat = if material < 0 { None } else { Some(material) };
        let report = fill_holes_report(
            m,
            edges,
            mat,
            tolerance,
            attribution(label, material.max(0), tag),
        )?;
        let cap = (max_sites as usize).min(report.sites.len());
        let counts = unsafe { output_slice::<u32>(out_counts_ptr, 4) };
        counts[0] = report.caps as u32;
        counts[1] = report.largest_loop as u32;
        counts[2] = report.nonplanar as u32;
        counts[3] = cap as u32;
        if cap > 0 {
            let sites = unsafe { output_slice::<f64>(out_sites_f64_ptr, cap * 4) };
            for (i, (at, dev)) in report.sites.iter().take(cap).enumerate() {
                sites[i * 4] = at[0];
                sites[i * 4 + 1] = at[1];
                sites[i * 4 + 2] = at[2];
                sites[i * 4 + 3] = *dev;
            }
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_bridge_report(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    segments: u32,
    material: i32,
    label: i32,
    tag: i32,
    out_counts_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, edges_ptr, edge_count, |m, edges| {
        let out = unsafe { output_slice::<i32>(out_counts_ptr, 5) };
        let mut loop_count = 0i32;
        let mat = if material < 0 { None } else { Some(material) };
        let res = bridge_edges_report(
            m,
            edges,
            segments as usize,
            mat,
            attribution(label, material.max(0), tag),
            &mut loop_count,
        );
        out[4] = loop_count;
        let report = res?;
        out[0] = report.sides as i32;
        out[1] = report.before_count as i32;
        out[2] = report.target_count as i32;
        out[3] = report.inserted as i32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_plane_cut_report(
    handle: u64,
    px: f64,
    py: f64,
    pz: f64,
    nx: f64,
    ny: f64,
    nz: f64,
    positive_only: u32,
    fill_holes_cap: u32,
    tolerance: f64,
    label: i32,
    material: i32,
    tag: i32,
    out_counts_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, 0, 0, |m, _| {
        let mat = if material < 0 { None } else { Some(material) };
        let report = plane_cut_report(
            m,
            [px, py, pz],
            [nx, ny, nz],
            positive_only != 0,
            fill_holes_cap != 0,
            tolerance,
            mat,
            attribution(label, material.max(0), tag),
        )?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 5) };
        out[0] = report.split_edges as u32;
        out[1] = report.split_faces as u32;
        out[2] = report.removed as u32;
        out[3] = report.caps as u32;
        out[4] = report.nonplanar_caps as u32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_lift_asset(
    handle: u64,
    pos_ptr: u32,
    vert_count: u32,
    tri_idx_ptr: u32,
    tri_mat_ptr: u32,
    tri_count: u32,
    norm_ptr: u32,
    chan_kinds_ptr: u32,
    chan_count: u32,
    chan_data_ptr: u32,
    chan_data_len: u32,
    label: i32,
    tag: i32,
    out_counts_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let pos = unsafe { input_slice::<f32>(pos_ptr, (vert_count * 3) as usize) }.to_vec();
        let tri_idx = unsafe { input_slice::<u32>(tri_idx_ptr, (tri_count * 3) as usize) }.to_vec();
        let tri_mat = unsafe { input_slice::<i32>(tri_mat_ptr, tri_count as usize) }.to_vec();
        let normals = if norm_ptr == 0 {
            None
        } else {
            Some(unsafe { input_slice::<f32>(norm_ptr, (vert_count * 3) as usize) }.to_vec())
        };
        let raw_kinds = unsafe { input_slice::<u8>(chan_kinds_ptr, chan_count as usize) };
        let mut kinds = Vec::with_capacity(raw_kinds.len());
        for &kid in raw_kinds {
            let Some(ch) = CornerChannelKind::from_id(kid) else {
                return Err(KernelError::invalid_value(
                    "channel",
                    "unknown corner channel id",
                ));
            };
            kinds.push(ch);
        }
        let chan_data =
            unsafe { input_slice::<f32>(chan_data_ptr, chan_data_len as usize) }.to_vec();
        let m = rt.mesh_mut(handle)?;
        let report = lift_mesh_asset(
            m,
            &pos,
            &tri_idx,
            &tri_mat,
            normals.as_deref(),
            &kinds,
            &chan_data,
            attribution(label, 0, tag),
        )?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 6) };
        out[0] = report.faces as u32;
        out[1] = report.sharp_edges as u32;
        out[2] = report.vertices as u32;
        out[3] = report.split_vertices as u32;
        out[4] = report.detached as u32;
        out[5] = report.collapsed as u32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_array_faces_placements(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    placements_ptr: u32,
    placement_count: u32,
    prefix_ptr: u32,
    prefix_len: u32,
    label: i32,
    tag: i32,
    out_counts_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let placements =
            unsafe { input_slice::<f64>(placements_ptr, (placement_count * 12) as usize) }.to_vec();
        let prefix_bytes = unsafe { input_slice::<u8>(prefix_ptr, prefix_len as usize) };
        let prefix = std::str::from_utf8(prefix_bytes)
            .map_err(|_| KernelError::invalid_value("prefix", "invalid utf-8 prefix"))?
            .to_string();
        let m = rt.mesh_mut(handle)?;
        let report =
            array_faces_placements(m, &faces, &placements, &prefix, attribution(label, 0, tag))?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 2) };
        out[0] = report.moved as u32;
        out[1] = report.copy as u32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_array_mesh_placements(
    dst_handle: u64,
    src_handle: u64,
    placements_ptr: u32,
    placement_count: u32,
    prefix_ptr: u32,
    prefix_len: u32,
    label: i32,
    tag: i32,
    out_counts_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        if dst_handle == src_handle {
            return Err(KernelError::invalid_value(
                "source",
                "the operand is another session",
            ));
        }
        let placements =
            unsafe { input_slice::<f64>(placements_ptr, (placement_count * 12) as usize) }.to_vec();
        let prefix_bytes = unsafe { input_slice::<u8>(prefix_ptr, prefix_len as usize) };
        let prefix = std::str::from_utf8(prefix_bytes)
            .map_err(|_| KernelError::invalid_value("prefix", "invalid utf-8 prefix"))?
            .to_string();
        let Some(src_clone) = rt.protocol.meshes.get(Handle(src_handle)).cloned() else {
            return Err(KernelError::invalid_handle());
        };
        let Some(dst) = rt.protocol.meshes.get_mut(Handle(dst_handle)) else {
            return Err(KernelError::invalid_handle());
        };
        let report = array_mesh_placements(
            dst,
            &src_clone,
            &placements,
            &prefix,
            attribution(label, 0, tag),
        )?;
        let out = unsafe { output_slice::<u32>(out_counts_ptr, 2) };
        out[0] = report.moved as u32;
        out[1] = report.copy as u32;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_extrude_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    distance: f64,
    region_mode: u32,
    label: i32,
    tolerance: f64,
    out_u32_ptr: u32,
    out_f64_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        let Some(mode) = RegionMode::from_u8(region_mode as u8) else {
            return Err(KernelError::invalid_value("region", "invalid region mode"));
        };
        let report = extrude_report(m, faces, distance, mode, label, tolerance)?;
        const MAX_DISPLACED: usize = 32;
        let out_u = unsafe { output_slice::<u32>(out_u32_ptr, 4 + MAX_DISPLACED) };
        let out_f = unsafe { output_slice::<f64>(out_f64_ptr, 1 + MAX_DISPLACED) };
        out_u[0] = report.top as u32;
        out_u[1] = report.side as u32;
        out_u[2] = report.displaced_groups.len() as u32;
        out_u[3] = if report.volume_warn { 1 } else { 0 };
        out_f[0] = report.volume_change;
        for (i, &(group_faces, moved)) in report
            .displaced_groups
            .iter()
            .take(MAX_DISPLACED)
            .enumerate()
        {
            out_u[4 + i] = group_faces as u32;
            out_f[1 + i] = moved;
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_offset_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    distance: f64,
    region_mode: u32,
    label: i32,
    tolerance: f64,
    out_u32_ptr: u32,
    out_f64_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        let Some(mode) = RegionMode::from_u8(region_mode as u8) else {
            return Err(KernelError::invalid_value("region", "invalid region mode"));
        };
        let report = offset_report(m, faces, distance, mode, label, tolerance)?;
        let out_u = unsafe { output_slice::<u32>(out_u32_ptr, 4) };
        let out_f = unsafe { output_slice::<f64>(out_f64_ptr, 2) };
        out_u[0] = report.top as u32;
        out_u[1] = report.side as u32;
        out_u[2] = report.off_faces as u32;
        out_u[3] = report.clamped_faces as u32;
        out_f[0] = report.min_moved;
        out_f[1] = report.max_moved;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_subdivide_report(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    levels: u32,
    scheme_id: u32,
    boundary_id: u32,
    crease_sharpness: f64,
    face_budget: u32,
    tolerance: f64,
    out_u32_ptr: u32,
    out_f64_ptr: u32,
    out_origin_ptr: u32,
    out_origin_cap: u32,
) -> i32 {
    with_mesh_selection(handle, faces_ptr, face_count, |m, faces| {
        let Some(scheme) = SubdivisionScheme::from_u8(scheme_id as u8) else {
            return Err(KernelError::invalid_value(
                "scheme",
                "invalid subdivision scheme",
            ));
        };
        let Some(boundary) = SubdivisionBoundary::from_u8(boundary_id as u8) else {
            return Err(KernelError::invalid_value(
                "boundary",
                "invalid subdivision boundary rule",
            ));
        };
        let budget = if face_budget == 0 {
            usize::MAX
        } else {
            face_budget as usize
        };
        let report = subdivide_report(
            m,
            faces,
            levels,
            scheme,
            boundary,
            crease_sharpness,
            budget,
            tolerance,
        )?;
        let out_u = unsafe { output_slice::<u32>(out_u32_ptr, 8) };
        out_u[0] = report.refined_faces as u32;
        out_u[1] = report.out_faces as u32;
        out_u[2] = report.out_vertices as u32;
        out_u[3] = if report.closed { 1 } else { 0 };
        out_u[4] = report.outside_axes_mask as u32;
        out_u[5] = report.volume_warn_kind as u32;
        out_u[6] = report.folded_count as u32;
        out_u[7] = report.folded_sites.len() as u32;
        let out_f = unsafe { output_slice::<f64>(out_f64_ptr, 2 + 32 * 3) };
        out_f[0] = report.volume_before;
        out_f[1] = report.volume_after;
        for (i, site) in report.folded_sites.iter().enumerate() {
            out_f[2 + i * 3] = site[0];
            out_f[2 + i * 3 + 1] = site[1];
            out_f[2 + i * 3 + 2] = site[2];
        }
        if out_origin_ptr != 0 && (out_origin_cap as usize) >= report.origin.len() {
            let dst = unsafe { output_slice::<i32>(out_origin_ptr, report.origin.len()) };
            dst.copy_from_slice(&report.origin);
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_bend_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    axis: u32,
    toward: u32,
    angle_deg: f64,
    has_range: u32,
    r0: f64,
    r1: f64,
    has_origin: u32,
    ox: f64,
    oy: f64,
    oz: f64,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let range = if has_range != 0 { Some([r0, r1]) } else { None };
        let origin = if has_origin != 0 {
            Some([ox, oy, oz])
        } else {
            None
        };
        let (report, radius) = bend_report(
            m,
            verts,
            axis as usize,
            toward as u8,
            angle_deg,
            range,
            origin,
            tolerance,
        )?;
        unsafe {
            write_deform_report(&report, out_f64_ptr, out_i32_ptr);
            *(out_f64_ptr as *mut f64).add(6) = radius;
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_twist_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    axis: u32,
    angle_deg: f64,
    has_range: u32,
    r0: f64,
    r1: f64,
    has_origin: u32,
    ox: f64,
    oy: f64,
    oz: f64,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let range = if has_range != 0 { Some([r0, r1]) } else { None };
        let origin = if has_origin != 0 {
            Some([ox, oy, oz])
        } else {
            None
        };
        let report = twist_report(m, verts, axis as usize, angle_deg, range, origin, tolerance)?;
        unsafe { write_deform_report(&report, out_f64_ptr, out_i32_ptr) };
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_taper_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    axis: u32,
    factor: f64,
    axes_mask: u32,
    has_range: u32,
    r0: f64,
    r1: f64,
    has_origin: u32,
    ox: f64,
    oy: f64,
    oz: f64,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let range = if has_range != 0 { Some([r0, r1]) } else { None };
        let origin = if has_origin != 0 {
            Some([ox, oy, oz])
        } else {
            None
        };
        let report = taper_report(
            m,
            verts,
            axis as usize,
            factor,
            axes_mask as u8,
            range,
            origin,
            tolerance,
        )?;
        unsafe { write_deform_report(&report, out_f64_ptr, out_i32_ptr) };
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_lattice_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    nx: u32,
    ny: u32,
    nz: u32,
    has_bounds: u32,
    bounds_ptr: u32,
    off_idx_ptr: u32,
    off_val_ptr: u32,
    off_count: u32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let bounds = if has_bounds != 0 {
            let b = unsafe { input_slice::<f64>(bounds_ptr, 6 as usize) };
            Some(([b[0], b[1], b[2]], [b[3], b[4], b[5]]))
        } else {
            None
        };
        let raw_idx = unsafe { input_slice::<u32>(off_idx_ptr, (off_count * 3) as usize) };
        let raw_val = unsafe { input_slice::<f64>(off_val_ptr, (off_count * 3) as usize) };
        let mut offsets = Vec::with_capacity(off_count as usize);
        for i in 0..(off_count as usize) {
            offsets.push((
                [
                    raw_idx[i * 3] as usize,
                    raw_idx[i * 3 + 1] as usize,
                    raw_idx[i * 3 + 2] as usize,
                ],
                [raw_val[i * 3], raw_val[i * 3 + 1], raw_val[i * 3 + 2]],
            ));
        }
        let (report, outside) = lattice_report(
            m,
            verts,
            [nx as usize, ny as usize, nz as usize],
            bounds,
            &offsets,
            tolerance,
        )?;
        unsafe {
            write_deform_report(&report, out_f64_ptr, out_i32_ptr);
            *(out_i32_ptr as *mut i32).add(7) = outside as i32;
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_curve_deform_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    stations_ptr: u32,
    station_count: u32,
    axis: u32,
    has_origin: u32,
    ox: f64,
    oy: f64,
    oz: f64,
    stretch: u32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let stations =
            unsafe { input_slice::<f64>(stations_ptr, (station_count * 13) as usize) }.to_vec();
        let origin = if has_origin != 0 {
            Some([ox, oy, oz])
        } else {
            None
        };
        let (report, total, stretch_val) = curve_deform_report(
            m,
            verts,
            &stations,
            axis as usize,
            origin,
            stretch != 0,
            tolerance,
        )?;
        unsafe {
            write_deform_report(&report, out_f64_ptr, out_i32_ptr);
            *(out_f64_ptr as *mut f64).add(6) = total;
            *(out_f64_ptr as *mut f64).add(7) = stretch_val;
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_smooth_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    iterations: u32,
    lambda: f64,
    mu: f64,
    pin_boundary: u32,
    pin_sharp: u32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    with_mesh_selection(handle, verts_ptr, vert_count, |m, verts| {
        let (report, pinned, rough_before, rough_after) = taubin_smooth_report(
            m,
            verts,
            iterations as usize,
            lambda,
            mu,
            pin_boundary != 0,
            pin_sharp != 0,
            tolerance,
        )?;
        unsafe {
            write_deform_report(&report, out_f64_ptr, out_i32_ptr);
            *(out_i32_ptr as *mut i32).add(7) = pinned as i32;
            *(out_f64_ptr as *mut f64).add(6) = rough_before;
            *(out_f64_ptr as *mut f64).add(7) = rough_after;
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_apply_draft_prism(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    neutral_ptr: u32,
    neutral_count: u32,
    dx: f64,
    dy: f64,
    dz: f64,
    angle_deg: f64,
    tolerance: f64,
) -> i32 {
    kernel_status(|rt| {
        let faces = unsafe { input_slice::<i32>(faces_ptr, face_count as usize) }.to_vec();
        let neutral = unsafe { input_slice::<i32>(neutral_ptr, neutral_count as usize) }.to_vec();
        let m = rt.mesh_mut(handle)?;
        Ok(apply_draft_prism(m, &faces, &neutral, [dx, dy, dz], angle_deg, tolerance)? as i32)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_shrinkwrap_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    target_pos_ptr: u32,
    target_pos_len: u32,
    target_idx_ptr: u32,
    target_idx_len: u32,
    same_faces_ptr: u32,
    same_face_count: u32,
    mode: u32,
    dx: f64,
    dy: f64,
    dz: f64,
    offset: f64,
    max_distance: f64,
    has_falloff: u32,
    falloff_radius: f64,
    falloff_curve: u32,
    falloff_distance: u32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let target_pos =
            unsafe { input_slice::<f64>(target_pos_ptr, target_pos_len as usize) }.to_vec();
        let target_idx =
            unsafe { input_slice::<u32>(target_idx_ptr, target_idx_len as usize) }.to_vec();
        let same_faces = if same_faces_ptr == 0 {
            None
        } else {
            Some(unsafe { input_slice::<i32>(same_faces_ptr, same_face_count as usize) }.to_vec())
        };
        let falloff = if has_falloff != 0 {
            Some(FalloffSpec {
                radius: falloff_radius,
                curve: match falloff_curve {
                    1 => FalloffCurve::Linear,
                    2 => FalloffCurve::Sharp,
                    3 => FalloffCurve::Constant,
                    _ => FalloffCurve::Smooth,
                },
                distance: if falloff_distance == 1 {
                    FalloffDistance::Connected
                } else {
                    FalloffDistance::Euclidean
                },
            })
        } else {
            None
        };
        let m = rt.mesh_mut(handle)?;
        let report = shrinkwrap_report(
            m,
            &verts,
            &target_pos,
            &target_idx,
            same_faces.as_deref(),
            mode as u8,
            [dx, dy, dz],
            offset,
            max_distance,
            falloff,
            tolerance,
        )?;
        unsafe {
            write_deform_report(&report.deform, out_f64_ptr, out_i32_ptr);
            let f64s = output_slice::<f64>(out_f64_ptr, 204);
            let i32s = output_slice::<i32>(out_i32_ptr, 139);
            f64s[6] = report.farthest;
            for (i, at) in report.missed_at.iter().take(32).enumerate() {
                f64s[108 + i * 3] = at[0];
                f64s[108 + i * 3 + 1] = at[1];
                f64s[108 + i * 3 + 2] = at[2];
            }
            i32s[7] = report.wrapped as i32;
            i32s[8] = report.missed_count as i32;
            i32s[9] = report.blended as i32;
            i32s[10] = report.missed_verts.len() as i32;
            for (i, &v) in report.missed_verts.iter().take(32).enumerate() {
                i32s[107 + i] = v;
            }
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_implicit_smooth_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    pins_ptr: u32,
    pin_count: u32,
    lambda: f64,
    iterations: u32,
    pin_boundary: u32,
    pin_sharp: u32,
    preserve_volume: u32,
    solver_tol: f64,
    solver_max_iter: i32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let extra_pins: HashSet<i32> = if pins_ptr == 0 || pin_count == 0 {
            HashSet::new()
        } else {
            unsafe { input_slice::<i32>(pins_ptr, pin_count as usize) }
                .iter()
                .copied()
                .collect()
        };
        let max_iter = if solver_max_iter > 0 {
            Some(solver_max_iter as usize)
        } else {
            None
        };
        let m = rt.mesh_mut(handle)?;
        let report = implicit_smooth_report(
            m,
            &verts,
            lambda,
            iterations as usize,
            &extra_pins,
            pin_boundary != 0,
            pin_sharp != 0,
            preserve_volume != 0,
            solver_tol,
            max_iter,
            tolerance,
        )?;
        unsafe {
            write_deform_report(&report.deform, out_f64_ptr, out_i32_ptr);
            let f64s = output_slice::<f64>(out_f64_ptr, 204);
            let i32s = output_slice::<i32>(out_i32_ptr, 139);
            f64s[6] = report.max_residual;
            f64s[7] = report.curv_var_before;
            f64s[8] = report.curv_var_after;
            f64s[9] = report.volume_target;
            i32s[7] = report.pinned as i32;
            i32s[8] = report.solves as i32;
            i32s[9] = report.solver_iterations as i32;
            i32s[10] = report.clamped_weights as i32;
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_mesh_arap_report(
    handle: u64,
    verts_ptr: u32,
    vert_count: u32,
    handle_verts_ptr: u32,
    handle_data_ptr: u32,
    handle_count: u32,
    pins_ptr: u32,
    pin_count: u32,
    pin_boundary: u32,
    pin_sharp: u32,
    iterations: u32,
    solver_tol: f64,
    solver_max_iter: i32,
    tolerance: f64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
    out_energies_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let verts = unsafe { input_slice::<i32>(verts_ptr, vert_count as usize) }.to_vec();
        let h_verts = unsafe { input_slice::<i32>(handle_verts_ptr, handle_count as usize) };
        let h_data = unsafe { input_slice::<f64>(handle_data_ptr, (handle_count * 12) as usize) };
        let mut handle_targets = Vec::with_capacity(handle_count as usize);
        for i in 0..(handle_count as usize) {
            let b = i * 12;
            handle_targets.push((
                h_verts[i],
                [h_data[b], h_data[b + 1], h_data[b + 2]],
                [
                    h_data[b + 3],
                    h_data[b + 4],
                    h_data[b + 5],
                    h_data[b + 6],
                    h_data[b + 7],
                    h_data[b + 8],
                    h_data[b + 9],
                    h_data[b + 10],
                    h_data[b + 11],
                ],
            ));
        }
        let extra_pins: HashSet<i32> = if pins_ptr == 0 || pin_count == 0 {
            HashSet::new()
        } else {
            unsafe { input_slice::<i32>(pins_ptr, pin_count as usize) }
                .iter()
                .copied()
                .collect()
        };
        let max_iter = if solver_max_iter > 0 {
            Some(solver_max_iter as usize)
        } else {
            None
        };
        let m = rt.mesh_mut(handle)?;
        let report = arap_report(
            m,
            &verts,
            &handle_targets,
            &extra_pins,
            pin_boundary != 0,
            pin_sharp != 0,
            iterations as usize,
            solver_tol,
            max_iter,
            tolerance,
        )?;
        unsafe {
            write_deform_report(&report.deform, out_f64_ptr, out_i32_ptr);
            let f64s = output_slice::<f64>(out_f64_ptr, 204);
            let i32s = output_slice::<i32>(out_i32_ptr, 139);
            f64s[6] = report.max_residual;
            f64s[7] = report.max_edge_strain;
            f64s[8] = report.mean_edge_strain;
            i32s[7] = report.free_count as i32;
            i32s[8] = report.pinned_count as i32;
            i32s[9] = report.rows as i32;
            i32s[10] = report.nnz as i32;
            i32s[107] = report.solves as i32;
            i32s[108] = report.solver_iterations as i32;
            i32s[109] = report.clamped_weights as i32;
            if out_energies_ptr != 0 {
                let dst = output_slice::<f64>(out_energies_ptr, report.energies.len());
                dst.copy_from_slice(&report.energies);
            }
        }
        Ok(0)
    })
}
