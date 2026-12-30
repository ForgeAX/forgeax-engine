//! Curves, named torus, plane/polygon3, beveled extrude, modulated revolve, and multi-profile/rail sweep C-ABI.

use super::{fmt_json_f64, plain_err, read_optional_slot_name, solid_produce};
use crate::ffi::input_slice;
use forgeax_modeling_kernel::error::{json_escape, KernelError};
use forgeax_modeling_kernel::mesh::EditMesh;
use forgeax_modeling_kernel::ops::primitives::{
    append_plane, append_revolve_modulated, append_torus_named, Attribution,
    RevolveModulationSpec, TorusSpec,
};
use forgeax_modeling_kernel::ops::shapes::{append_cone_ext, append_polygon3};
use forgeax_modeling_kernel::ops::solid_shapes::{append_extrude_profile_beveled, ExtrudeBevelSpec};
use forgeax_modeling_kernel::ops::sweep::{sweep_with_spec, SweepFrameMode, SweepSpec};

fn init_mesh_with_slot(slot: Option<String>) -> EditMesh {
    let mut mesh = EditMesh::new();
    if let Some(name) = slot {
        mesh.material_names = vec![name];
    }
    mesh
}

fn read_vec2_loops(
    pts_ptr: u32,
    lens_ptr: u32,
    loop_count: u32,
) -> Result<(Vec<[f64; 2]>, Vec<usize>), KernelError> {
    if pts_ptr == 0 || lens_ptr == 0 || loop_count == 0 {
        return Err(KernelError::invalid_value("loops", "at least one 2D loop is required"));
    }
    let lens_u32 = unsafe { input_slice::<u32>(lens_ptr, loop_count as usize) };
    let mut loop_lens = Vec::with_capacity(lens_u32.len());
    let mut total = 0usize;
    for &l in lens_u32 {
        total = total
            .checked_add(l as usize)
            .ok_or_else(|| KernelError::invalid_value("loops", "loop vertex count overflow"))?;
        loop_lens.push(l as usize);
    }
    let raw = unsafe { input_slice::<f64>(pts_ptr, total * 2) };
    let pts = raw.chunks_exact(2).map(|p| [p[0], p[1]]).collect();
    Ok((pts, loop_lens))
}

fn read_vec3_slice(ptr: u32, count: u32) -> Vec<[f64; 3]> {
    if ptr == 0 || count == 0 {
        return Vec::new();
    }
    unsafe { input_slice::<f64>(ptr, count as usize * 3) }
        .chunks_exact(3)
        .map(|p| [p[0], p[1], p[2]])
        .collect()
}

/// Create a subdivided XY plane centered at the origin.
#[no_mangle]
pub extern "C" fn mk_solid_plane(
    width: f64,
    height: f64,
    nx: u32,
    ny: u32,
    slot_ptr: u32,
    slot_len: u32,
) -> u64 {
    solid_produce(|rt| {
        let slot = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        let mut mesh = init_mesh_with_slot(slot);
        append_plane(&mut mesh, width, height, nx, ny, [0.0; 3], Attribution::default())
            .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

/// Create a single planar 3D polygon face from `count` finite 3D vertices.
#[no_mangle]
pub extern "C" fn mk_solid_polygon3(
    pts_ptr: u32,
    count: u32,
    flip: u32,
    slot_ptr: u32,
    slot_len: u32,
) -> u64 {
    solid_produce(|rt| {
        if pts_ptr == 0 || count < 3 {
            return Err(plain_err(KernelError::invalid_value(
                "points",
                "polygon3 requires at least 3 vertices",
            )));
        }
        let slot = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        let pts = read_vec3_slice(pts_ptr, count);
        let mut mesh = init_mesh_with_slot(slot);
        append_polygon3(&mut mesh, &pts, flip != 0, Attribution::default()).map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

/// Create a torus with unambiguous `ring_segs` (major path) and `section_segs` (minor tube).
#[no_mangle]
pub extern "C" fn mk_solid_torus_named(
    major_r: f64,
    minor_r: f64,
    ring_segs: u32,
    section_segs: u32,
    angle_deg: f64,
    slot_ptr: u32,
    slot_len: u32,
) -> u64 {
    solid_produce(|rt| {
        let slot = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        let mut mesh = init_mesh_with_slot(slot);
        let spec = TorusSpec {
            major_radius: major_r,
            minor_radius: minor_r,
            ring_segments: ring_segs,
            section_segments: section_segs,
            angle_deg,
            center: [0.0; 3],
        };
        append_torus_named(&mut mesh, spec, Attribution::default()).map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

/// Create a cone supporting `height_segs` and `open_ended`.
#[no_mangle]
pub extern "C" fn mk_solid_cone_ext(
    radius: f64,
    height: f64,
    radial_segs: u32,
    height_segs: u32,
    open_ended: u32,
    slot_ptr: u32,
    slot_len: u32,
) -> u64 {
    solid_produce(|rt| {
        let slot = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        let mut mesh = init_mesh_with_slot(slot);
        append_cone_ext(
            &mut mesh,
            radius,
            height,
            radial_segs,
            height_segs,
            open_ended != 0,
            [0.0; 3],
            Attribution::default(),
        )
        .map_err(plain_err)?;
        Ok(rt.insert_solid(mesh))
    })
}

/// Extrude a 2D contour (outer loop followed by optional hole loops) with optional cap bevels.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_extrude2d_beveled(
    pts_ptr: u32,
    loop_lens_ptr: u32,
    loop_count: u32,
    depth: f64,
    steps: u32,
    bevel_size: f64,
    bevel_thickness: f64,
    outset: u32,
    bevel_segs: u32,
    crease_rad: f64,
    uv_u: f64,
    uv_v: f64,
    slot_ptr: u32,
    slot_len: u32,
) -> u64 {
    solid_produce(|rt| {
        let (points, loop_lens) =
            read_vec2_loops(pts_ptr, loop_lens_ptr, loop_count).map_err(plain_err)?;
        let slot = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        let mut mesh = init_mesh_with_slot(slot);
        let spec = ExtrudeBevelSpec {
            points: &points,
            loop_lens: &loop_lens,
            depth,
            steps: steps as usize,
            bevel_size,
            bevel_thickness,
            outset: outset != 0,
            bevel_segments: bevel_segs,
            crease_angle_rad: crease_rad.is_finite().then_some(crease_rad),
            uv_scale: [uv_u, uv_v],
            side_material: None,
            hole_material: None,
            top_material: None,
            bottom_material: None,
            bevel_material: None,
        };
        let rep = append_extrude_profile_beveled(&mut mesh, &spec, Attribution::default())
            .map_err(plain_err)?;
        let msg = format!("extruded {} face(s) ({} bevel)", rep.faces.len(), rep.bevel);
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"side\":{},\"hole\":{},\"top\":{},\"bottom\":{},\"bevel\":{}}}}}]",
                json_escape(&msg),
                rep.side,
                rep.hole,
                rep.top,
                rep.bottom,
                rep.bevel,
            )
            .into_bytes(),
        );
        Ok(rt.insert_solid(mesh))
    })
}

/// Revolve a 2D meridian profile with an optional pre-sampled `[radius_scale, height_offset]` table.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_revolve2d_table(
    pts_ptr: u32,
    pts_count: u32,
    segs: u32,
    angle_deg: f64,
    start_angle_deg: f64,
    mod_ptr: u32,
    mod_count: u32,
    outward_winding: u32,
    crease_rad: f64,
    uv_u: f64,
    uv_v: f64,
    slot_ptr: u32,
    slot_len: u32,
) -> u64 {
    solid_produce(|rt| {
        if pts_ptr == 0 || pts_count < 2 {
            return Err(plain_err(KernelError::invalid_value(
                "points",
                "revolve2d requires at least 2 profile points",
            )));
        }
        let points: Vec<[f64; 2]> = unsafe { input_slice::<f64>(pts_ptr, pts_count as usize * 2) }
            .chunks_exact(2)
            .map(|p| [p[0], p[1]])
            .collect();
        let mod_table: Option<Vec<[f64; 2]>> = if mod_ptr != 0 && mod_count > 0 {
            Some(
                unsafe { input_slice::<f64>(mod_ptr, mod_count as usize * 2) }
                    .chunks_exact(2)
                    .map(|p| [p[0], p[1]])
                    .collect(),
            )
        } else {
            None
        };
        let slot = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        let mut mesh = init_mesh_with_slot(slot);
        let spec = RevolveModulationSpec {
            points: &points,
            segments: segs,
            angle_deg,
            start_angle_deg,
            modulation: mod_table.as_deref(),
            outward_winding: outward_winding != 0,
            crease_angle_rad: crease_rad.is_finite().then_some(crease_rad),
            uv_scale: [uv_u, uv_v],
            center: [0.0; 3],
        };
        let rep = append_revolve_modulated(&mut mesh, spec, Attribution::default())
            .map_err(plain_err)?;
        let msg = format!("revolved {} face(s)", rep.faces.len());
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"side\":{},\"startCap\":{},\"endCap\":{}}}}}]",
                json_escape(&msg),
                rep.side,
                rep.start_cap,
                rep.end_cap,
            )
            .into_bytes(),
        );
        Ok(rt.insert_solid(mesh))
    })
}

/// Multi-profile, optional guide-rail sweep (`scalars_ptr`: 10 `f64`
/// `[up_x, up_y, up_z, scale_start, scale_end, twist_start_deg, twist_end_deg, sharp_angle_deg, uv_u, uv_v]`;
/// `sweep_flags`: bit 0 closed, bit 1 caps, bit 2 normalized_uv, bit 3 check_overlap).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_sweep_ext(
    pts_ptr: u32,
    prof_lens_ptr: u32,
    prof_count: u32,
    path_ptr: u32,
    path_len: u32,
    rail_ptr: u32,
    rail_len: u32,
    frame_mode: u8,
    scalars_ptr: u32,
    sweep_flags: u32,
    tol: f64,
    slot_ptr: u32,
    slot_len: u32,
) -> u64 {
    solid_produce(|rt| {
        if scalars_ptr == 0 {
            return Err(plain_err(KernelError::invalid_value(
                "scalars",
                "sweep scalar array pointer must be non-null",
            )));
        }
        let sc = unsafe { input_slice::<f64>(scalars_ptr, 10) };
        let fm = match frame_mode {
            0 => SweepFrameMode::Rmf,
            1 => SweepFrameMode::Up,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "frameMode",
                    "expected 0 (rmf) or 1 (up)",
                )));
            }
        };
        let (all_pts, prof_lens) =
            read_vec2_loops(pts_ptr, prof_lens_ptr, prof_count).map_err(plain_err)?;
        let mut profiles: Vec<Vec<[f64; 2]>> = Vec::with_capacity(prof_lens.len());
        let mut off = 0usize;
        for len in prof_lens {
            profiles.push(all_pts[off..off + len].to_vec());
            off += len;
        }
        let path = read_vec3_slice(path_ptr, path_len);
        let rail_vec = read_vec3_slice(rail_ptr, rail_len);
        let slot = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        let mut mesh = init_mesh_with_slot(slot);
        let spec = SweepSpec {
            profiles: &profiles,
            path: &path,
            rail: (!rail_vec.is_empty()).then_some(rail_vec.as_slice()),
            frame_mode: fm,
            up: [sc[0], sc[1], sc[2]],
            closed: (sweep_flags & 1) != 0,
            caps: (sweep_flags & 2) != 0,
            sharp_angle_deg: sc[7],
            scale_start: sc[3],
            scale_end: sc[4],
            twist_start_deg: sc[5],
            twist_end_deg: sc[6],
            uv_scale: [sc[8], sc[9]],
            normalized_uv: (sweep_flags & 4) != 0,
            station_scale: None,
            station_cross_scale: None,
            radial_modulation: None,
            check_overlap: (sweep_flags & 8) != 0,
        };
        let rep = sweep_with_spec(&mut mesh, &spec, tol, Attribution::default()).map_err(plain_err)?;
        let msg = format!(
            "swept {}x{} surface (length {})",
            rep.rows, rep.columns, rep.total_length
        );
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"rows\":{},\"columns\":{},\"splitQuads\":{},\"holonomyRad\":{},\"totalLength\":{}}}}}]",
                json_escape(&msg),
                rep.rows,
                rep.columns,
                rep.split_quads,
                fmt_json_f64(rep.holonomy_rad),
                fmt_json_f64(rep.total_length),
            )
            .into_bytes(),
        );
        Ok(rt.insert_solid(mesh))
    })
}
