//! Non-destructive budgeted deformers, smoothing, subdivision, and limit-surface C-ABI.

use std::collections::HashSet;

use super::{plain_err, rich_err, solid_produce, DEFAULT_WORK_BUDGET, FLAG_CONSUME, RichError};
use crate::ffi::input_slice;
use forgeax_modeling_kernel::error::{json_escape, KernelError};
use forgeax_modeling_kernel::ops::deform::{
    apply_draft_copy, bend_copy, implicit_smooth_copy, taper_copy, taubin_smooth_copy, twist_copy,
    BendOptions, DraftOptions, ImplicitSmoothOptions, TaperOptions, TaubinSmoothOptions,
    TwistOptions,
};
use forgeax_modeling_kernel::ops::soft::{spherize_copy, OpBudget, SpherizeOptions};
use forgeax_modeling_kernel::ops::subd_limit::{snap_to_limit_copy, LimitBoundary, SubdLimitOptions};
use forgeax_modeling_kernel::ops::subdivide::{
    subdivide_copy, SubdivisionBoundary, SubdivisionScheme, SubdivideOptions,
};

fn default_budget<'a>() -> OpBudget<'a> {
    OpBudget {
        face_budget: None,
        work_budget: DEFAULT_WORK_BUDGET,
        cancel: None,
    }
}

fn read_opt_range(min_v: f64, max_v: f64) -> Option<[f64; 2]> {
    (min_v.is_finite() && max_v.is_finite()).then_some([min_v, max_v])
}

fn read_opt_vec3(ptr: u32) -> Option<[f64; 3]> {
    if ptr == 0 {
        None
    } else {
        let s = unsafe { input_slice::<f64>(ptr, 3) };
        Some([s[0], s[1], s[2]])
    }
}

fn read_i32_slice(ptr: u32, len: u32) -> Vec<i32> {
    if ptr == 0 || len == 0 {
        Vec::new()
    } else {
        unsafe { input_slice::<i32>(ptr, len as usize) }.to_vec()
    }
}

fn commit_copy(
    rt: &mut super::KernelRuntime,
    h: u64,
    out: forgeax_modeling_kernel::mesh::EditMesh,
    flags: u32,
) -> u64 {
    if (flags & FLAG_CONSUME) != 0 {
        let _ = rt.remove_solid(h);
    }
    rt.insert_solid(out)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_bend(
    h: u64,
    axis: u8,
    toward: u8,
    angle_deg: f64,
    range_min: f64,
    range_max: f64,
    origin_ptr: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = BendOptions {
            axis: axis as usize,
            toward,
            angle_deg,
            range: read_opt_range(range_min, range_max),
            origin: read_opt_vec3(origin_ptr),
            tolerance: tol,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let verts = src.vertices();
        let (out, _rep, _radius) = bend_copy(src, &verts, &opts, &default_budget()).map_err(plain_err)?;
        Ok(commit_copy(rt, h, out, flags))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_twist(
    h: u64,
    axis: u8,
    angle_deg: f64,
    range_min: f64,
    range_max: f64,
    origin_ptr: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = TwistOptions {
            axis: axis as usize,
            angle_deg,
            range: read_opt_range(range_min, range_max),
            origin: read_opt_vec3(origin_ptr),
            tolerance: tol,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let verts = src.vertices();
        let (out, _rep) = twist_copy(src, &verts, &opts, &default_budget()).map_err(plain_err)?;
        Ok(commit_copy(rt, h, out, flags))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_taper(
    h: u64,
    axis: u8,
    factor: f64,
    axes_mask: u8,
    range_min: f64,
    range_max: f64,
    origin_ptr: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = TaperOptions {
            axis: axis as usize,
            factor,
            axes_mask,
            range: read_opt_range(range_min, range_max),
            origin: read_opt_vec3(origin_ptr),
            tolerance: tol,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let verts = src.vertices();
        let (out, _rep) = taper_copy(src, &verts, &opts, &default_budget()).map_err(plain_err)?;
        Ok(commit_copy(rt, h, out, flags))
    })
}

#[no_mangle]
pub extern "C" fn mk_solid_spherize(
    h: u64,
    factor: f64,
    center_ptr: u32,
    radii_ptr: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = SpherizeOptions {
            factor,
            center: read_opt_vec3(center_ptr),
            radii: read_opt_vec3(radii_ptr),
            falloff: None,
            tolerance: tol,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let verts = src.vertices();
        let (out, _rep) = spherize_copy(src, &verts, &opts, &default_budget()).map_err(plain_err)?;
        Ok(commit_copy(rt, h, out, flags))
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_draft(
    h: u64,
    faces_ptr: u32,
    faces_len: u32,
    neutral_ptr: u32,
    neutral_len: u32,
    dir_ptr: u32,
    angle_deg: f64,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let Some(direction) = read_opt_vec3(dir_ptr) else {
            return Err(plain_err(KernelError::invalid_value(
                "direction",
                "draft direction pointer must be non-null",
            )));
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let faces_in = read_i32_slice(faces_ptr, faces_len);
        let neutral = read_i32_slice(neutral_ptr, neutral_len);
        let src = rt.mesh(h).map_err(plain_err)?;
        let faces = if faces_in.is_empty() { src.faces() } else { faces_in };
        let opts = DraftOptions {
            direction,
            angle_deg,
            tolerance: tol,
        };
        let (out, _rep) =
            apply_draft_copy(src, &faces, &neutral, &opts, &default_budget()).map_err(plain_err)?;
        Ok(commit_copy(rt, h, out, flags))
    })
}

/// Taubin volume-preserving smooth (`pin_flags`: bit 0 boundary, bit 1 sharp).
#[no_mangle]
pub extern "C" fn mk_solid_smooth(
    h: u64,
    iterations: u32,
    lambda: f64,
    mu: f64,
    pin_flags: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = TaubinSmoothOptions {
            iterations: iterations as usize,
            lambda,
            mu,
            pin_boundary: (pin_flags & 1) != 0,
            pin_sharp: (pin_flags & 2) != 0,
            tolerance: tol,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let verts = src.vertices();
        let (out, _rep, pinned, before, after) =
            taubin_smooth_copy(src, &verts, &opts, &default_budget()).map_err(plain_err)?;
        let msg = format!("taubin smooth complete ({pinned} pinned)");
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"pinned\":{},\"curvVarBefore\":{},\"curvVarAfter\":{}}}}}]",
                json_escape(&msg),
                pinned,
                before,
                after,
            )
            .into_bytes(),
        );
        Ok(commit_copy(rt, h, out, flags))
    })
}

/// Implicit fair smoothing (`pin_flags`: bit 0 boundary, bit 1 sharp, bit 2 preserve_volume).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solid_smooth_implicit(
    h: u64,
    iterations: u32,
    lambda: f64,
    pin_flags: u32,
    solver_tol: f64,
    solver_max_iter: u32,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = ImplicitSmoothOptions {
            lambda,
            iterations: iterations as usize,
            extra_pins: HashSet::new(),
            pin_boundary: (pin_flags & 1) != 0,
            pin_sharp: (pin_flags & 2) != 0,
            preserve_volume: (pin_flags & 4) != 0,
            solver_tol,
            solver_max_iter: (solver_max_iter > 0).then_some(solver_max_iter as usize),
            tolerance: tol,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let verts = src.vertices();
        let (out, rep) =
            implicit_smooth_copy(src, &verts, &opts, &default_budget()).map_err(plain_err)?;
        let msg = format!("implicit smooth solved {} iteration(s)", rep.solver_iterations);
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"pinned\":{},\"solves\":{},\"solverIterations\":{},\"maxResidual\":{}}}}}]",
                json_escape(&msg),
                rep.pinned,
                rep.solves,
                rep.solver_iterations,
                rep.max_residual,
            )
            .into_bytes(),
        );
        Ok(commit_copy(rt, h, out, flags))
    })
}

/// Catmull-Clark (`scheme = 0`) or simple (`scheme = 1`) subdivision.
#[no_mangle]
pub extern "C" fn mk_solid_subdivide(
    h: u64,
    levels: u32,
    scheme_code: u8,
    boundary_code: u8,
    crease_sharpness: f64,
    tol: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let scheme = match scheme_code {
            0 => SubdivisionScheme::CatmullClark,
            1 => SubdivisionScheme::Simple,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "scheme",
                    "expected 0 (catmullClark) or 1 (simple)",
                )));
            }
        };
        let boundary = match boundary_code {
            0 => SubdivisionBoundary::EdgeOnly,
            1 => SubdivisionBoundary::EdgeAndCorner,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "boundary",
                    "expected 0 (edgeOnly) or 1 (edgeAndCorner)",
                )));
            }
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = SubdivideOptions {
            levels,
            scheme,
            boundary,
            crease_sharpness,
            tolerance: tol,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let faces = src.faces();
        let (out, rep) = subdivide_copy(src, &faces, &opts, &default_budget()).map_err(plain_err)?;
        let msg = format!("subdivided to {} face(s), {} vertex(es)", rep.out_faces, rep.out_vertices);
        rt.set_op_report(
            format!(
                "[{{\"severity\":\"info\",\"message\":{},\"detail\":{{\"refinedFaces\":{},\"outFaces\":{},\"outVertices\":{},\"foldedCount\":{}}}}}]",
                json_escape(&msg),
                rep.refined_faces,
                rep.out_faces,
                rep.out_vertices,
                rep.folded_count,
            )
            .into_bytes(),
        );
        Ok(commit_copy(rt, h, out, flags))
    })
}

/// Project vertices onto the Catmull-Clark limit surface.
#[no_mangle]
pub extern "C" fn mk_solid_snap_to_limit(
    h: u64,
    boundary_code: u8,
    crease_sharpness: f64,
    flags: u32,
) -> u64 {
    solid_produce(|rt| {
        let boundary = match boundary_code {
            0 => LimitBoundary::EdgeOnly,
            1 => LimitBoundary::EdgeAndCorner,
            _ => {
                return Err(plain_err(KernelError::invalid_value(
                    "boundary",
                    "expected 0 (edgeOnly) or 1 (edgeAndCorner)",
                )));
            }
        };
        if (flags & FLAG_CONSUME) != 0 {
            rt.check_can_consume_solid(h).map_err(plain_err)?;
        }
        let opts = SubdLimitOptions {
            vertices: None,
            boundary,
            crease_sharpness,
        };
        let src = rt.mesh(h).map_err(plain_err)?;
        let (out, _surf) = snap_to_limit_copy(src, &opts, &default_budget()).map_err(|e| {
            rich_err(RichError::from_domain(
                "snapToLimit",
                e.code,
                e.expected,
                e.detail_json,
                e.hint,
            ))
        })?;
        Ok(commit_copy(rt, h, out, flags))
    })
}
