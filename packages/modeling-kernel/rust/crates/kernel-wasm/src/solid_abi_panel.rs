//! Panel line, plane cut, hole, layer, and knife C-ABI over `KernelRuntime`.

use super::{
    bevel_err, fmt_json_f64, plain_err, read_optional_slot_name, rich_err, solid_produce,
    DEFAULT_WORK_BUDGET, FLAG_CONSUME, RichError,
};
use crate::ffi::input_slice;
use forgeax_modeling_kernel::error::{json_escape, KernelError};
use forgeax_modeling_kernel::ops::cut::{plane_cut_with_keep, PlaneCutKeep};
use forgeax_modeling_kernel::ops::hole::{hole_op, HoleShape, ThreadSpec};
use forgeax_modeling_kernel::ops::knife::{knife, KnifeOptions};
use forgeax_modeling_kernel::ops::layer::{exec_layer, LayerOptions};
use forgeax_modeling_kernel::ops::packet::OpError;
use forgeax_modeling_kernel::ops::panel_full::{
    panel_line_full_with_mode, PanelClampMode, PanelLineOptions, PanelLineReport, PanelProfile,
    PanelTarget,
};
use forgeax_modeling_kernel::ops::primitives::Attribution;

fn op_err(field: &str, err: OpError) -> RichError {
    RichError::from_domain(field, err.code, err.expected, err.detail_json, err.hint)
}

fn read_i32_slice(ptr: u32, len: u32) -> Vec<i32> {
    if ptr == 0 || len == 0 {
        Vec::new()
    } else {
        unsafe { input_slice::<i32>(ptr, len as usize) }.to_vec()
    }
}

fn read_plane(ptr: u32) -> Result<([f64; 3], [f64; 3]), KernelError> {
    if ptr == 0 {
        return Err(KernelError::invalid_value("plane", "plane pointer must be non-null"));
    }
    let s = unsafe { input_slice::<f64>(ptr, 6) };
    Ok(([s[0], s[1], s[2]], [s[3], s[4], s[5]]))
}

fn resolve_slot_index(mesh: &mut forgeax_modeling_kernel::mesh::EditMesh, name: Option<&str>) -> Option<i32> {
    let slot = name?;
    if let Some(idx) = mesh.material_names.iter().position(|n| n == slot) {
        Some(idx as i32)
    } else {
        let idx = mesh.material_names.len() as i32;
        mesh.material_names.push(slot.to_string());
        Some(idx)
    }
}

fn format_panel_report(rep: &PanelLineReport) -> Vec<u8> {
    let limited = rep
        .limited_faces
        .iter()
        .take(64)
        .map(|f| f.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let reason = match rep.limit_reason {
        Some(r) => json_escape(r),
        None => "null".to_string(),
    };
    let severity = if rep.clamped { "warn" } else { "info" };
    let msg = if rep.clamped {
        format!(
            "panel line depth clamped from {} to {} ({} face(s) limited)",
            rep.requested_depth,
            rep.applied_depth,
            rep.limited_faces.len()
        )
    } else {
        format!("panel line applied at depth {}", rep.applied_depth)
    };
    format!(
        "[{{\"severity\":{},\"message\":{},\"detail\":{{\"requestedDepth\":{},\"appliedDepth\":{},\"clamped\":{},\"limitedFaces\":[{}],\"limitReason\":{},\"offDepthFaces\":{},\"bentEndFaces\":{}}}}}]",
        json_escape(severity),
        json_escape(&msg),
        fmt_json_f64(rep.requested_depth),
        fmt_json_f64(rep.applied_depth),
        rep.clamped,
        limited,
        reason,
        rep.off_depth_faces,
        rep.bent_end_faces,
    )
    .into_bytes()
}

/// Carve a square, V, or U panel groove along edge IDs (`target_kind = 0`) or a plane cut
/// (`target_kind = 1`, `plane_ptr` = 6 `f64` `[px,py,pz,nx,ny,nz]`, optional face IDs).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_panel_line(
    h: u64,
    target_kind: u8,
    sel_ptr: u32,
    sel_len: u32,
    plane_ptr: u32,
    width: f64,
    depth: f64,
    profile_code: u8,
    strict: u32,
    slot_ptr: u32,
    slot_len: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let profile = match profile_code {
            0 => PanelProfile::Square,
            1 => PanelProfile::V,
            2 => PanelProfile::U,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "profile",
                    "expected 0 (square), 1 (v), or 2 (u)",
                )));
            }
        };
        let slot_name = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let ids = read_i32_slice(sel_ptr, sel_len);
        let target = match target_kind {
            0 => PanelTarget::Edges(ids),
            1 => {
                let (point, normal) = read_plane(plane_ptr).map_err(plain_err)?;
                let faces = if ids.is_empty() { work.faces() } else { ids };
                PanelTarget::Plane {
                    faces,
                    point,
                    normal,
                }
            }
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "targetKind",
                    "expected 0 (edges) or 1 (plane)",
                )));
            }
        };
        let material = resolve_slot_index(&mut work, slot_name.as_deref());
        let opts = PanelLineOptions {
            width,
            depth,
            profile,
            material,
            tolerance: tol,
        };
        let clamp_mode = if strict != 0 {
            PanelClampMode::Strict
        } else {
            PanelClampMode::Clamp
        };
        let report =
            panel_line_full_with_mode(&mut work, target, &opts, clamp_mode, Attribution::default())
                .map_err(|e| rich_err(bevel_err("panelLine", e)))?;
        rt.set_op_report(format_panel_report(&report));
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Slice a solid across plane `(point, normal)`, keeping `0` (both), `1` (positive), or `2` (negative).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_plane_cut(
    h: u64,
    plane_ptr: u32,
    keep_mode: u8,
    fill_caps: u32,
    tol: f64,
    slot_ptr: u32,
    slot_len: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let keep = match keep_mode {
            0 => PlaneCutKeep::Both,
            1 => PlaneCutKeep::Positive,
            2 => PlaneCutKeep::Negative,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "keep",
                    "expected 0 (both), 1 (positive), or 2 (negative)",
                )));
            }
        };
        let (point, normal) = read_plane(plane_ptr).map_err(plain_err)?;
        let slot_name = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let material = resolve_slot_index(&mut work, slot_name.as_deref());
        let rep = plane_cut_with_keep(
            &mut work,
            point,
            normal,
            keep,
            fill_caps != 0,
            tol,
            material,
            Attribution::default(),
        )
        .map_err(plain_err)?;
        let msg = format!(
            "plane cut split {} face(s), removed {}, capped {}",
            rep.split_faces, rep.removed, rep.caps
        );
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"splitEdges\":{},\"splitFaces\":{},\"removed\":{},\"caps\":{},\"nonplanarCaps\":{}}}}}]",
                json_escape(&msg),
                rep.split_edges,
                rep.split_faces,
                rep.removed,
                rep.caps,
                rep.nonplanar_caps,
            )
            .into_bytes(),
        );
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

fn decode_hole_shape(kind: u8, dims_ptr: u32) -> Result<HoleShape, KernelError> {
    if dims_ptr == 0 {
        return Err(KernelError::invalid_value("dims", "hole dimensions pointer must be non-null"));
    }
    match kind {
        0 => {
            let d = unsafe { input_slice::<f64>(dims_ptr, 1) };
            Ok(HoleShape::Simple { diameter: d[0] })
        }
        1 => {
            let d = unsafe { input_slice::<f64>(dims_ptr, 3) };
            Ok(HoleShape::Counterbore {
                diameter: d[0],
                cb_diameter: d[1],
                cb_depth: d[2],
            })
        }
        2 => {
            let d = unsafe { input_slice::<f64>(dims_ptr, 3) };
            Ok(HoleShape::Countersink {
                diameter: d[0],
                cs_diameter: d[1],
                cs_angle: d[2].is_finite().then_some(d[2]),
            })
        }
        3 => {
            let d = unsafe { input_slice::<f64>(dims_ptr, 5) };
            Ok(HoleShape::Tapped {
                spec: ThreadSpec {
                    major: d[0],
                    pitch: d[1],
                    tap_drill: d[2],
                    flank_angle: d[3],
                },
                modeled: d[4] != 0.0,
            })
        }
        _ => Err(KernelError::invalid_value(
            "shape",
            "expected 0 (simple), 1 (counterbore), 2 (countersink), or 3 (tapped)",
        )),
    }
}

/// Drill simple, counterbore, countersink, or tapped holes on selected faces.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_hole(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    shape_kind: u8,
    dims_ptr: u32,
    centers_ptr: u32,
    centers_len: u32,
    through: u32,
    depth: f64,
    segments: f64,
    chord_tol: f64,
    slot_ptr: u32,
    slot_len: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let shape = decode_hole_shape(shape_kind, dims_ptr).map_err(plain_err)?;
        let faces = read_i32_slice(faces_ptr, faces_len);
        let centers: Vec<[f64; 2]> = if centers_ptr == 0 || centers_len == 0 {
            Vec::new()
        } else {
            let s = unsafe { input_slice::<f64>(centers_ptr, centers_len as usize * 2) };
            s.chunks_exact(2).map(|c| [c[0], c[1]]).collect()
        };
        let slot_name = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        hole_op(
            &mut work,
            &faces,
            shape,
            through != 0,
            depth,
            &centers,
            segments.is_finite().then_some(segments),
            chord_tol.is_finite().then_some(chord_tol),
            None,
            None,
            slot_name.as_deref(),
            tol,
            DEFAULT_WORK_BUDGET,
        )
        .map_err(|e| rich_err(op_err("hole", e)))?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Offset and optionally thicken a conformal armor/panel layer from selected faces.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_layer(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    offset: f64,
    thickness: f64,
    conform: u32,
    clamp: u32,
    taper: f64,
    slot_ptr: u32,
    slot_len: u32,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let faces = read_i32_slice(faces_ptr, faces_len);
        let slot_name = read_optional_slot_name(slot_ptr, slot_len).map_err(plain_err)?;
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let material = resolve_slot_index(&mut work, slot_name.as_deref());
        let opts = LayerOptions {
            offset,
            thickness,
            rim: None,
            conform: conform != 0,
            clamp: clamp != 0,
            taper: taper.is_finite().then_some(taper),
            label: 0,
            tag: 0,
            material,
            tolerance: 1e-6,
        };
        exec_layer(&mut work, &faces, &opts).map_err(|e| rich_err(op_err("layer", e)))?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}

/// Cut a polyline path across selected faces (`knife_flags`: bit 0 closed, bit 1 through, bit 2 sharp, bit 3 seam).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_knife(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    pts_ptr: u32,
    pts_count: u32,
    dir_ptr: u32,
    snap: f64,
    knife_flags: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if pts_ptr == 0 || pts_count < 2 {
            return Err(plain_err(KernelError::invalid_value(
                "points",
                "knife requires at least 2 points",
            )));
        }
        let faces = read_i32_slice(faces_ptr, faces_len);
        let pts_raw = unsafe { input_slice::<f64>(pts_ptr, pts_count as usize * 3) };
        let points: Vec<[f64; 3]> = pts_raw.chunks_exact(3).map(|p| [p[0], p[1], p[2]]).collect();
        let direction = if dir_ptr != 0 {
            let d = unsafe { input_slice::<f64>(dir_ptr, 3) };
            Some([d[0], d[1], d[2]])
        } else {
            None
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let mut work = rt.mesh(h).map_err(plain_err)?.clone();
        let scope = if faces.is_empty() { work.faces() } else { faces };
        let opts = KnifeOptions {
            points,
            direction,
            closed: (knife_flags & 1) != 0,
            through: (knife_flags & 2) != 0,
            snap: snap.is_finite().then_some(snap),
            sharp: (knife_flags & 4) != 0,
            seam: (knife_flags & 8) != 0,
        };
        knife(&mut work, &scope, &opts, 0, 0, tol).map_err(|e| rich_err(op_err("knife", e)))?;
        if (flags & FLAG_CONSUME) != 0 {
            let _ = rt.remove_solid(h);
        }
        Ok(rt.insert_solid(work))
    })
}
