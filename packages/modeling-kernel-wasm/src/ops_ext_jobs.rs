//! Extended C-ABI WASM exports for full boolean, remesh, bevel, panel-line, and shell jobs.

use std::collections::HashSet;

use forgeax_modeling_kernel::arena::Handle;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::ops::boolean_job::{
    cavity_fault, close_soup, run_boolean_job, split_poly_band, BooleanJobOp, Plane as BspPlane,
    Poly as BspPoly, BOOLEAN_MAX_LOCATIONS,
};
use forgeax_modeling_kernel::ops::primitives::Attribution;
use forgeax_modeling_kernel::ops::remesh_job::{
    run_remesh_job, RemeshConstraintLevel, RemeshDirectionGuides, RemeshJobConstraints,
    RemeshJobDirection, RemeshJobOp, RemeshJobParams, RemeshQuadricKind,
};
use forgeax_modeling_kernel::ops::remesh_query::{Flow as RemeshFlow, RemeshGuide};

use super::{kernel_status, read_i32_slice};

#[inline]
unsafe fn read_f64_slice<'a>(ptr: u32, count: u32) -> &'a [f64] {
    if count == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f64, count as usize)
    }
}

#[inline]
unsafe fn read_u32_slice<'a>(ptr: u32, count: u32) -> &'a [u32] {
    if count == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u32, count as usize)
    }
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_boolean_job(
    handle_a: u64,
    handle_b: u64,
    operation: u8,
    tolerance: f64,
    work_budget: f64,
    out_handle_0: u64,
    out_handle_1: u64,
    out_f64_ptr: u32,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let Some(op) = BooleanJobOp::from_u8(operation) else {
            return Err(KernelError::invalid_value("operation", "invalid boolean op"));
        };
        let rep = {
            let Some(ma) = rt.meshes.get(Handle(handle_a)) else {
                return Err(KernelError::invalid_handle());
            };
            let Some(mb) = rt.meshes.get(Handle(handle_b)) else {
                return Err(KernelError::invalid_handle());
            };
            run_boolean_job(ma, mb, op, tolerance, work_budget)?
        };
        let mut prov: Vec<i32> = Vec::new();
        let mut locs: Vec<(u8, u8, [f64; 3])> = Vec::new();
        let f = unsafe {
            std::slice::from_raw_parts_mut(out_f64_ptr as *mut f64, 1 + BOOLEAN_MAX_LOCATIONS * 3)
        };
        let iv = unsafe {
            std::slice::from_raw_parts_mut(out_i32_ptr as *mut i32, 24 + BOOLEAN_MAX_LOCATIONS * 2)
        };
        f[0] = rep.work_spent;
        iv[0] = rep.input_triangles as i32;
        iv[1] = rep.tool_components as i32;
        iv[2] = rep.outputs.len() as i32;
        let out_handles = [out_handle_0, out_handle_1];
        for (k, out_m) in rep.outputs.into_iter().enumerate() {
            let base = 4 + k * 10;
            iv[base] = out_m.metrics.tree_nodes as i32;
            iv[base + 1] = out_m.metrics.fragments as i32;
            iv[base + 2] = out_m.metrics.faces as i32;
            iv[base + 3] = out_m.metrics.welded as i32;
            iv[base + 4] = out_m.metrics.slivers as i32;
            iv[base + 5] = out_m.metrics.collapsed as i32;
            iv[base + 6] = out_m.metrics.t_junctions as i32;
            iv[base + 7] = out_m.metrics.non_manifold as i32;
            iv[base + 8] = out_m.metrics.open_edges as i32;
            iv[base + 9] = out_m.metrics.attempts as i32;
            prov.push(out_m.provenance.len() as i32);
            for (op_i, face_i, tri_i) in out_m.provenance {
                prov.push(op_i as i32);
                prov.push(face_i);
                prov.push(tri_i);
            }
            for loc in out_m.locations {
                if locs.len() < BOOLEAN_MAX_LOCATIONS {
                    locs.push((loc.reason, loc.output, loc.position));
                }
            }
            let Some(dst) = rt.meshes.get_mut(Handle(out_handles[k])) else {
                return Err(KernelError::invalid_handle());
            };
            *dst = out_m.mesh;
        }
        iv[3] = locs.len() as i32;
        for (i, (reason, output, pos)) in locs.into_iter().enumerate() {
            iv[24 + i * 2] = reason as i32;
            iv[24 + i * 2 + 1] = output as i32;
            f[1 + i * 3] = pos[0];
            f[1 + i * 3 + 1] = pos[1];
            f[1 + i * 3 + 2] = pos[2];
        }
        rt.last_i32s = prov;
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_boolean_cavity_fault(
    handle: u64,
    eps: f64,
    work_budget: f64,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let fault = {
            let Some(m) = rt.meshes.get(Handle(handle)) else {
                return Err(KernelError::invalid_handle());
            };
            cavity_fault(m, eps, work_budget)?
        };
        let iv = unsafe { std::slice::from_raw_parts_mut(out_i32_ptr as *mut i32, 4) };
        match fault {
            None => {
                iv[0] = 0;
                iv[1] = 0;
                iv[2] = 0;
                iv[3] = 0;
            }
            Some(f) => {
                iv[0] = 1;
                iv[1] = f.kind as i32;
                iv[2] = f.component as i32;
                iv[3] = f.polygons as i32;
            }
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_boolean_close_soup(
    loops_flat_ptr: u32,
    loop_lens_ptr: u32,
    sources_ptr: u32,
    loop_count: u32,
    pos_ptr: u32,
    pos_count: u32,
    eps: f64,
    out_i32_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let lens = unsafe { read_u32_slice(loop_lens_ptr, loop_count) };
        let total_ids: u32 = lens.iter().sum();
        let flat = unsafe { read_i32_slice(loops_flat_ptr, total_ids) };
        let srcs_raw = unsafe { read_i32_slice(sources_ptr, loop_count) };
        let pos_raw = unsafe { read_f64_slice(pos_ptr, pos_count * 3) };
        let mut ids = Vec::with_capacity(loop_count as usize);
        let mut off = 0usize;
        for &l in lens {
            let len = l as usize;
            ids.push(flat[off..off + len].iter().map(|&v| v as usize).collect());
            off += len;
        }
        let sources: Vec<usize> = srcs_raw.iter().map(|&s| s as usize).collect();
        let positions: Vec<[f64; 3]> = pos_raw
            .chunks_exact(3)
            .map(|c| [c[0], c[1], c[2]])
            .collect();
        let res = close_soup(&ids, &sources, &positions, eps);
        let iv = unsafe { std::slice::from_raw_parts_mut(out_i32_ptr as *mut i32, 4) };
        iv[0] = res.loops.len() as i32;
        iv[1] = res.slivers as i32;
        iv[2] = res.inserted as i32;
        iv[3] = res.collapsed as i32;
        let mut packed = Vec::new();
        for (lp, src) in res.loops {
            packed.push(src as i32);
            packed.push(lp.len() as i32);
            for v in lp {
                packed.push(v as i32);
            }
        }
        rt.last_i32s = packed;
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_bsp_split_poly(
    plane_ptr: u32,     // [nx, ny, nz, w]
    poly_plane_ptr: u32, // [nx, ny, nz, w]
    pts_ptr: u32,
    pt_count: u32,
    eps: f64,
    settle: u8,
    out_i32_ptr: u32, // [front_len, back_len, coplanar_len, aligned]
    out_f64_ptr: u32, // front_pts, back_pts, coplanar_pts (max 3 * (pt_count + 2) * 3)
) -> i32 {
    kernel_status(|_rt| {
        let pl = unsafe { read_f64_slice(plane_ptr, 4) };
        let ppl = unsafe { read_f64_slice(poly_plane_ptr, 4) };
        let pts_raw = unsafe { read_f64_slice(pts_ptr, pt_count * 3) };
        let plane = BspPlane {
            n: [pl[0], pl[1], pl[2]],
            w: pl[3],
        };
        let poly = BspPoly {
            points: pts_raw
                .chunks_exact(3)
                .map(|c| [c[0], c[1], c[2]])
                .collect(),
            plane: BspPlane {
                n: [ppl[0], ppl[1], ppl[2]],
                w: ppl[3],
            },
            source: 0,
        };
        let sp = split_poly_band(plane, poly, eps, settle != 0);
        let iv = unsafe { std::slice::from_raw_parts_mut(out_i32_ptr as *mut i32, 4) };
        let fl = sp.front.as_ref().map_or(0, |p| p.points.len());
        let bl = sp.back.as_ref().map_or(0, |p| p.points.len());
        let cl = sp.coplanar.as_ref().map_or(0, |p| p.points.len());
        iv[0] = fl as i32;
        iv[1] = bl as i32;
        iv[2] = cl as i32;
        iv[3] = i32::from(sp.aligned);
        let total = (fl + bl + cl) * 3;
        if total > 0 {
            let out = unsafe { std::slice::from_raw_parts_mut(out_f64_ptr as *mut f64, total) };
            let mut k = 0usize;
            for opt in [&sp.front, &sp.back, &sp.coplanar] {
                if let Some(p) = opt {
                    for pt in &p.points {
                        out[k] = pt[0];
                        out[k + 1] = pt[1];
                        out[k + 2] = pt[2];
                        k += 3;
                    }
                }
            }
        }
        Ok(0)
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_remesh_job(
    in_handle: u64,
    out_handle: u64,
    op_kind: u8,
    quadric_kind: u8,
    constraints_bits: u32,
    faces_ptr: u32,
    faces_len: u32,
    scalars_ptr: u32,
    eyes_ptr: u32,
    eyes_count: u32,
    dir_mode: u8,
    constrain_ptr: u32,
    constrain_len: u32,
    guide_count: u32,
    guide_meta_ptr: u32,
    guide_faces_ptr: u32,
    guide_faces_total: u32,
    guide_f64_ptr: u32,
    guide_f64_total: u32,
    work_budget: f64,
    out_metrics_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        let Some(operation) = RemeshJobOp::from_u8(op_kind) else {
            return Err(KernelError::invalid_value("operation", "invalid remesh job op"));
        };
        let constraints = RemeshJobConstraints {
            boundary: RemeshConstraintLevel::from_u8((constraints_bits & 3) as u8),
            sharp: RemeshConstraintLevel::from_u8(((constraints_bits >> 2) & 3) as u8),
            seam: RemeshConstraintLevel::from_u8(((constraints_bits >> 4) & 3) as u8),
            material: RemeshConstraintLevel::from_u8(((constraints_bits >> 6) & 3) as u8),
            label: RemeshConstraintLevel::from_u8(((constraints_bits >> 8) & 3) as u8),
        };
        let faces = if faces_len == u32::MAX {
            None
        } else {
            let raw = unsafe { read_i32_slice(faces_ptr, faces_len) };
            Some(raw.to_vec())
        };
        let sc = unsafe { read_f64_slice(scalars_ptr, 12) };
        let opt_f = |x: f64| if x.is_nan() { None } else { Some(x) };
        let opt_u = |x: f64| if x.is_nan() { None } else { Some(x.max(0.0) as usize) };
        let eyes = if eyes_count > 0 {
            let raw = unsafe { read_f64_slice(eyes_ptr, eyes_count * 3) };
            raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect()
        } else {
            Vec::new()
        };
        let adaptive = match (opt_f(sc[7]), opt_f(sc[8])) {
            (Some(e), Some(m)) => Some((e, m)),
            _ => None,
        };
        let direction = if dir_mode == 0 {
            None
        } else {
            let constrain = if constrain_len > 0 {
                unsafe { read_i32_slice(constrain_ptr, constrain_len) }.to_vec()
            } else {
                Vec::new()
            };
            let anisotropy = opt_f(sc[11]).unwrap_or(1.5);
            let guides = if dir_mode == 1 {
                RemeshDirectionGuides::Principal
            } else {
                let meta = unsafe { read_i32_slice(guide_meta_ptr, guide_count * 5) };
                let gfaces = if guide_faces_total > 0 {
                    unsafe { read_i32_slice(guide_faces_ptr, guide_faces_total) }
                } else {
                    &[]
                };
                let gf64 = if guide_f64_total > 0 {
                    unsafe { read_f64_slice(guide_f64_ptr, guide_f64_total) }
                } else {
                    &[]
                };
                let curve_base = (guide_count as usize) * 7;
                let mut list = Vec::with_capacity(guide_count as usize);
                for g in 0..(guide_count as usize) {
                    let flow_kind = meta[g * 5];
                    let f_off = meta[g * 5 + 1] as usize;
                    let f_len = meta[g * 5 + 2];
                    let c_off = meta[g * 5 + 3] as usize;
                    let c_len = meta[g * 5 + 4] as usize;
                    let face_set = if f_len < 0 {
                        None
                    } else {
                        Some(
                            gfaces[f_off..f_off + (f_len as usize)]
                                .iter()
                                .copied()
                                .collect::<HashSet<i32>>(),
                        )
                    };
                    let ga = opt_f(gf64[g * 7]);
                    let v0 = [gf64[g * 7 + 1], gf64[g * 7 + 2], gf64[g * 7 + 3]];
                    let v1 = [gf64[g * 7 + 4], gf64[g * 7 + 5], gf64[g * 7 + 6]];
                    let flow = match flow_kind {
                        0 => RemeshFlow::Along(v0),
                        1 => RemeshFlow::Around { axis: v0, center: v1 },
                        2 => RemeshFlow::From(v0),
                        _ => {
                            let start = curve_base + c_off * 3;
                            let pts = gf64[start..start + c_len * 3]
                                .chunks_exact(3)
                                .map(|c| [c[0], c[1], c[2]])
                                .collect();
                            RemeshFlow::Curve(pts)
                        }
                    };
                    list.push(RemeshGuide {
                        faces: face_set,
                        flow,
                        anisotropy: ga,
                    });
                }
                RemeshDirectionGuides::Guides(list)
            };
            Some(RemeshJobDirection {
                guides,
                anisotropy,
                constrain,
            })
        };
        let params = RemeshJobParams {
            operation,
            faces,
            constraints,
            quadric: RemeshQuadricKind::from_u8(quadric_kind),
            target_faces: opt_u(sc[0]),
            max_error: opt_f(sc[1]),
            clearance: opt_f(sc[2]),
            max_aspect: opt_f(sc[3]),
            max_valence: opt_u(sc[4]),
            silhouette_eyes: eyes,
            silhouette_weight: opt_f(sc[5]),
            target_edge_length: opt_f(sc[6]),
            adaptive,
            iterations: opt_u(sc[9]),
            smoothing: opt_f(sc[10]),
            direction,
        };
        let rep = {
            let Some(m) = rt.meshes.get(Handle(in_handle)) else {
                return Err(KernelError::invalid_handle());
            };
            run_remesh_job(m, &params, work_budget)?
        };
        if let Some(dst) = rt.meshes.get_mut(Handle(out_handle)) {
            *dst = rep.mesh;
        } else {
            return Err(KernelError::invalid_handle());
        }
        rt.last_i32s = rep.provenance;
        let mut blob = Vec::with_capacity(4 + rep.locations.len() * 24);
        blob.extend_from_slice(&(rep.locations.len() as u32).to_le_bytes());
        for loc in &rep.locations {
            blob.extend_from_slice(&loc[0].to_le_bytes());
            blob.extend_from_slice(&loc[1].to_le_bytes());
            blob.extend_from_slice(&loc[2].to_le_bytes());
        }
        rt.last_blob = blob;

        let mv = unsafe { std::slice::from_raw_parts_mut(out_metrics_ptr as *mut f64, 27) };
        let m = &rep.metrics;
        let opt_u_f = |o: Option<usize>| o.map_or(f64::NAN, |v| v as f64);
        let opt_f_f = |o: Option<f64>| o.unwrap_or(f64::NAN);
        mv[0] = if rep.locations.is_empty() { 0.0 } else { 1.0 };
        mv[1] = rep.work_spent;
        mv[2] = m.triangles_before as f64;
        mv[3] = m.triangles_after as f64;
        mv[4] = opt_u_f(m.collapses);
        mv[5] = opt_u_f(m.blocked_collapses);
        mv[6] = opt_u_f(m.clearance_blocked);
        mv[7] = opt_f_f(m.last_collapse_error);
        mv[8] = m.stopped_by_max_error.map_or(f64::NAN, |b| if b { 1.0 } else { 0.0 });
        mv[9] = opt_u_f(m.splits);
        mv[10] = opt_u_f(m.flips);
        mv[11] = opt_u_f(m.iterations);
        mv[12] = opt_u_f(m.normal_flips_prevented);
        mv[13] = opt_u_f(m.passes);
        mv[14] = opt_u_f(m.prevented);
        mv[15] = opt_u_f(m.field_constrained);
        mv[16] = opt_f_f(m.field_roughness);
        mv[17] = m.hausdorff;
        mv[18] = m.hausdorff_mean;
        mv[19] = m.hausdorff_relative;
        mv[20] = opt_f_f(m.volume_before);
        mv[21] = opt_f_f(m.volume_after);
        mv[22] = opt_f_f(m.volume_change);
        mv[23] = opt_f_f(m.edge_length_mean);
        mv[24] = opt_f_f(m.edge_length_min);
        mv[25] = opt_f_f(m.edge_length_max);
        mv[26] = opt_f_f(m.edges_in_range);
        Ok(0)
    })
}

fn json_escape_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn json_vec3(v: [f64; 3]) -> String {
    format!("[{},{},{}]", json_f64(v[0]), json_f64(v[1]), json_f64(v[2]))
}

fn serialize_bevel_error(err: &forgeax_modeling_kernel::ops::bevel_full::BevelError) -> String {
    let hint = match &err.hint {
        Some(h) => json_escape_str(h),
        None => "null".to_string(),
    };
    format!(
        "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
        json_escape_str(err.code),
        json_escape_str(&err.message),
        err.detail_json,
        hint
    )
}

fn serialize_bevel_report(rep: &forgeax_modeling_kernel::ops::bevel_full::BevelFullReport) -> String {
    let counts: Vec<String> = rep
        .counts
        .iter()
        .map(|(k, v)| format!("{}:{}", json_escape_str(k), v))
        .collect();
    let created: Vec<String> = rep
        .created
        .iter()
        .map(|(k, fs)| {
            let ids: Vec<String> = fs.iter().map(|f| f.to_string()).collect();
            format!("{}:[{}]", json_escape_str(k), ids.join(","))
        })
        .collect();
    let clamped_edges: Vec<String> = rep
        .clamped_edges
        .iter()
        .map(|ce| {
            format!(
                "{{\"from\":{},\"to\":{},\"width\":{}}}",
                json_vec3(ce.from),
                json_vec3(ce.to),
                json_f64(ce.width)
            )
        })
        .collect();
    let crossing_pairs: Vec<String> = rep
        .crossing_pairs
        .iter()
        .map(|&[a, b]| format!("[{a},{b}]"))
        .collect();
    let crossing_points: Vec<String> = rep
        .crossing_points
        .iter()
        .map(|&p| json_vec3(p))
        .collect();
    let channels: Vec<String> = rep.channels.iter().map(|c| json_escape_str(c)).collect();
    format!(
        "{{\"counts\":{{{}}},\"created\":{{{}}},\"requested\":{},\"totalEdges\":{},\"clampedCount\":{},\"minWidth\":{},\"clampedEdges\":[{}],\"crossingTotal\":{},\"crossingPairs\":[{}],\"crossingPoints\":[{}],\"planarizedFaces\":{},\"channels\":[{}]}}",
        counts.join(","),
        created.join(","),
        json_f64(rep.requested),
        rep.total_edges,
        rep.clamped_count,
        json_f64(rep.min_width),
        clamped_edges.join(","),
        rep.crossing_total,
        crossing_pairs.join(","),
        crossing_points.join(","),
        rep.planarized_faces,
        channels.join(",")
    )
}

/// Full-contract manifold bevel (`bevel_full`).
/// Returns `0` on ok (report JSON in `last_blob`), `1` on structured modeling error (error JSON in `last_blob`),
/// or `< 0` on kernel error.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_bevel_full(
    handle: u64,
    edges_ptr: u32,
    edge_count: u32,
    width: f64,
    segments: u32,
    has_material: u32,
    material: i32,
    tolerance: f64,
    label: i32,
    tag: i32,
    per_edge_ids_ptr: u32,
    per_edge_widths_ptr: u32,
    per_edge_count: u32,
    per_edge_roles_ptr: u32,
    per_edge_roles_len: u32,
) -> i32 {
    use forgeax_modeling_kernel::ops::bevel_full::{bevel_full, BevelFullOptions, PerEdgeBevel};
    use std::collections::BTreeMap;

    kernel_status(|rt| {
        let edges = unsafe { read_i32_slice(edges_ptr, edge_count) }.to_vec();
        let pe_ids = unsafe { read_i32_slice(per_edge_ids_ptr, per_edge_count) };
        let pe_widths = unsafe { read_f64_slice(per_edge_widths_ptr, per_edge_count) };
        let roles_raw = if per_edge_roles_len > 0 {
            let bytes = unsafe {
                std::slice::from_raw_parts(per_edge_roles_ptr as *const u8, per_edge_roles_len as usize)
            };
            std::str::from_utf8(bytes).unwrap_or("")
        } else {
            ""
        };
        let roles_vec: Vec<&str> = if per_edge_count > 0 {
            roles_raw.split('\0').collect()
        } else {
            Vec::new()
        };
        let mut per_edge = BTreeMap::new();
        for i in 0..per_edge_count as usize {
            let r = roles_vec.get(i).copied().unwrap_or("");
            per_edge.insert(
                pe_ids[i],
                PerEdgeBevel {
                    width: pe_widths[i],
                    role: if r.is_empty() { None } else { Some(r.to_string()) },
                },
            );
        }
        let opts = BevelFullOptions {
            width,
            segments: segments as usize,
            material: if has_material != 0 { Some(material) } else { None },
            tolerance,
            per_edge,
        };
        let attr = Attribution {
            label,
            material: if has_material != 0 { material } else { 0 },
            tag,
        };
        let m = rt.mesh_mut(handle)?;
        match bevel_full(m, &edges, &opts, attr) {
            Ok(rep) => {
                rt.last_blob = serialize_bevel_report(&rep).into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_error(&be).into_bytes();
                Ok(1)
            }
        }
    })
}

/// Full-contract `panel_line_full` (`target_kind`: 0 = edges, 1 = plane; `profile`: 0 = square, 1 = v, 2 = u).
/// Returns `0` on ok (report JSON in `last_blob`), `1` on structured modeling error (error JSON in `last_blob`),
/// or `< 0` on kernel error.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_panel_line_full(
    handle: u64,
    target_kind: u32,
    ids_ptr: u32,
    id_count: u32,
    px: f64,
    py: f64,
    pz: f64,
    nx: f64,
    ny: f64,
    nz: f64,
    width: f64,
    depth: f64,
    profile_code: u32,
    has_material: u32,
    material: i32,
    tolerance: f64,
    label: i32,
    tag: i32,
) -> i32 {
    use forgeax_modeling_kernel::ops::panel_full::{
        panel_line_full, PanelLineOptions, PanelProfile, PanelTarget,
    };

    kernel_status(|rt| {
        let ids = unsafe { read_i32_slice(ids_ptr, id_count) }.to_vec();
        let target = if target_kind == 0 {
            PanelTarget::Edges(ids)
        } else {
            PanelTarget::Plane {
                faces: ids,
                point: [px, py, pz],
                normal: [nx, ny, nz],
            }
        };
        let profile = match profile_code {
            1 => PanelProfile::V,
            2 => PanelProfile::U,
            _ => PanelProfile::Square,
        };
        let opts = PanelLineOptions {
            width,
            depth,
            profile,
            material: if has_material != 0 { Some(material) } else { None },
            tolerance,
        };
        let attr = Attribution {
            label,
            material: if has_material != 0 { material } else { 0 },
            tag,
        };
        let m = rt.mesh_mut(handle)?;
        match panel_line_full(m, target, &opts, attr) {
            Ok(rep) => {
                let counts: Vec<String> = rep
                    .counts
                    .iter()
                    .map(|(k, v)| format!("{}:{}", json_escape_str(k), v))
                    .collect();
                let bevel_json = match &rep.bevel_report {
                    Some(b) => serialize_bevel_report(b),
                    None => "null".to_string(),
                };
                let vol_warn = match rep.volume_change_warn {
                    Some(v) => json_f64(v),
                    None => "null".to_string(),
                };
                let json = format!(
                    "{{\"counts\":{{{}}},\"bevel\":{},\"offDepthFaces\":{},\"bentEndFaces\":{},\"volumeChangeWarn\":{}}}",
                    counts.join(","),
                    bevel_json,
                    rep.off_depth_faces,
                    rep.bent_end_faces,
                    vol_warn
                );
                rt.last_blob = json.into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_error(&be).into_bytes();
                Ok(1)
            }
        }
    })
}

/// Full-contract `unit_offsets_full` (for `layer` and `shell` planning).
/// Returns `0` on ok (report JSON in `last_blob`), `1` on structured modeling error, or `< 0` on kernel error.
#[no_mangle]
pub extern "C" fn mk_unit_offsets_full(handle: u64, faces_ptr: u32, face_count: u32) -> i32 {
    use forgeax_modeling_kernel::ops::shell_full::unit_offsets_full;

    kernel_status(|rt| {
        let faces = unsafe { read_i32_slice(faces_ptr, face_count) }.to_vec();
        let m = rt.mesh(handle)?;
        match unit_offsets_full(m, &faces) {
            Ok(rep) => {
                let unit: Vec<String> = rep
                    .unit
                    .iter()
                    .map(|(&v, u)| {
                        format!(
                            "[{},{},{},{}]",
                            v,
                            json_f64(u[0]),
                            json_f64(u[1]),
                            json_f64(u[2])
                        )
                    })
                    .collect();
                let mitered: Vec<String> = rep.mitered.iter().map(|v| v.to_string()).collect();
                let json = format!(
                    "{{\"unit\":[{}],\"mitered\":[{}]}}",
                    unit.join(","),
                    mitered.join(",")
                );
                rt.last_blob = json.into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_error(&be).into_bytes();
                Ok(1)
            }
        }
    })
}

/// Full-contract `shell_full` (`direction`: 0 = in, 1 = out, 2 = both).
/// `folds_f64_ptr` has `fold_count * 4` f64s: `[reach, depth, radius, round]`.
/// `fold_at_spans_ptr` has `fold_count * 2` i32s: `[start, len]` where `start < 0` means `at: None`.
/// `fold_at_faces_ptr` holds concatenated face IDs referenced by `fold_at_spans`.
/// Returns `0` on ok (report JSON in `last_blob`), `1` on structured modeling error, or `< 0` on kernel error.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_shell_full(
    handle: u64,
    faces_ptr: u32,
    face_count: u32,
    open_ptr: u32,
    open_count: u32,
    thickness: f64,
    direction_code: u32,
    clamp: u32,
    has_taper: u32,
    taper: f64,
    label: i32,
    tolerance: f64,
    fold_count: u32,
    folds_f64_ptr: u32,
    fold_at_spans_ptr: u32,
    fold_at_faces_ptr: u32,
    fold_at_faces_count: u32,
) -> i32 {
    use forgeax_modeling_kernel::ops::shell_full::{
        shell_full, ShellDirection, ShellFoldSpec, ShellFullOptions,
    };
    use std::collections::HashSet;

    kernel_status(|rt| {
        let faces = unsafe { read_i32_slice(faces_ptr, face_count) }.to_vec();
        let open = unsafe { read_i32_slice(open_ptr, open_count) }.to_vec();
        let f_count = fold_count as usize;
        let folds_f64 = unsafe { read_f64_slice(folds_f64_ptr, fold_count * 4) };
        let fold_spans = unsafe { read_i32_slice(fold_at_spans_ptr, fold_count * 2) };
        let fold_faces = unsafe { read_i32_slice(fold_at_faces_ptr, fold_at_faces_count) };
        let mut folds = Vec::with_capacity(f_count);
        for i in 0..f_count {
            let start = fold_spans[i * 2];
            let len = fold_spans[i * 2 + 1];
            let at = if start < 0 {
                None
            } else {
                let s = start as usize;
                let e = s + (len.max(0) as usize);
                Some(fold_faces[s..e.min(fold_faces.len())].iter().copied().collect::<HashSet<i32>>())
            };
            folds.push(ShellFoldSpec {
                reach: folds_f64[i * 4],
                depth: folds_f64[i * 4 + 1],
                radius: folds_f64[i * 4 + 2],
                round: folds_f64[i * 4 + 3],
                at,
            });
        }
        let direction = match direction_code {
            1 => ShellDirection::Out,
            2 => ShellDirection::Both,
            _ => ShellDirection::In,
        };
        let opts = ShellFullOptions {
            thickness,
            direction,
            clamp: clamp != 0,
            taper: if has_taper != 0 { Some(taper) } else { None },
            folds,
            label,
            tolerance,
        };
        let m = rt.mesh_mut(handle)?;
        match shell_full(m, &faces, &open, &opts) {
            Ok(rep) => {
                let counts: Vec<String> = rep
                    .counts
                    .iter()
                    .map(|(k, v)| format!("{}:{}", json_escape_str(k), v))
                    .collect();
                let inner: Vec<String> = rep.inner.iter().map(|v| v.to_string()).collect();
                let rims: Vec<String> = rep.rims.iter().map(|v| v.to_string()).collect();
                let diags: Vec<String> = rep
                    .diagnostics
                    .iter()
                    .map(|d| {
                        format!(
                            "{{\"severity\":{},\"message\":{},\"detail\":{}}}",
                            json_escape_str(d.severity),
                            json_escape_str(&d.message),
                            d.detail_json
                        )
                    })
                    .collect();
                let bevel_json = match &rep.bevel_report {
                    Some(b) => serialize_bevel_report(b),
                    None => "null".to_string(),
                };
                let json = format!(
                    "{{\"counts\":{{{}}},\"inner\":[{}],\"rims\":[{}],\"diagnostics\":[{}],\"bevel\":{}}}",
                    counts.join(","),
                    inner.join(","),
                    rims.join(","),
                    diags.join(","),
                    bevel_json
                );
                rt.last_blob = json.into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_bevel_error(&be).into_bytes();
                Ok(1)
            }
        }
    })
}
