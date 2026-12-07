//! Protocol RPC adapters for full boolean, remesh, bevel, panel-line, and shell jobs.

use std::collections::{BTreeMap, HashSet};

use crate::rpc::pack_rpc_reply;
use crate::wire::{BinReader, BinWriter};
use crate::ProtocolRuntime;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::ops::bevel_full::{bevel_full, BevelFullOptions, PerEdgeBevel};
use forgeax_modeling_kernel::ops::boolean_job::{
    cavity_fault, close_soup, run_boolean_job, split_poly_band, BooleanJobOp, Plane as BspPlane,
    Poly as BspPoly, BOOLEAN_MAX_LOCATIONS,
};
use forgeax_modeling_kernel::ops::panel_full::{
    panel_line_full, PanelLineOptions, PanelProfile, PanelTarget,
};
use forgeax_modeling_kernel::ops::primitives::Attribution;
use forgeax_modeling_kernel::ops::remesh_job::{
    run_remesh_job, RemeshConstraintLevel, RemeshDirectionGuides, RemeshJobConstraints,
    RemeshJobDirection, RemeshJobOp, RemeshJobParams, RemeshQuadricKind,
};
use forgeax_modeling_kernel::ops::remesh_query::{Flow as RemeshFlow, RemeshGuide};
use forgeax_modeling_kernel::ops::shell_full::{
    shell_full, unit_offsets_full, ShellDirection, ShellFoldSpec, ShellFullOptions,
};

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

fn serialize_bevel_report(
    rep: &forgeax_modeling_kernel::ops::bevel_full::BevelFullReport,
) -> String {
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
    let crossing_points: Vec<String> = rep.crossing_points.iter().map(|&p| json_vec3(p)).collect();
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

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "boolean_job" => {
            let mut r = BinReader::new(payload);
            let handle_a = r.read_u64()?;
            let handle_b = r.read_u64()?;
            let out_handle_0 = r.read_u64()?;
            let out_handle_1 = r.read_u64()?;
            let operation = r.read_u8()?;
            let tolerance = r.read_f64()?;
            let work_budget = r.read_f64()?;
            let Some(op) = BooleanJobOp::from_u8(operation) else {
                return Err(KernelError::invalid_value(
                    "operation",
                    "invalid boolean op",
                ));
            };
            let rep = {
                let ma = rt.mesh(handle_a)?;
                let mb = rt.mesh(handle_b)?;
                run_boolean_job(ma, mb, op, tolerance, work_budget)?
            };
            let mut prov: Vec<i32> = Vec::new();
            let mut locs: Vec<(u8, u8, [f64; 3])> = Vec::new();
            let mut f = vec![0.0f64; 1 + BOOLEAN_MAX_LOCATIONS * 3];
            let mut iv = vec![0i32; 24 + BOOLEAN_MAX_LOCATIONS * 2];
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
                *rt.mesh_mut(out_handles[k])? = out_m.mesh;
            }
            iv[3] = locs.len() as i32;
            for (i, (reason, output, pos)) in locs.into_iter().enumerate() {
                iv[24 + i * 2] = reason as i32;
                iv[24 + i * 2 + 1] = output as i32;
                f[1 + i * 3] = pos[0];
                f[1 + i * 3 + 1] = pos[1];
                f[1 + i * 3 + 2] = pos[2];
            }
            let mut w = BinWriter::with_capacity(f.len() * 8 + iv.len() * 4 + 4 + prov.len() * 4);
            w.push_f64_slice(&f);
            w.push_i32_slice(&iv);
            w.push_u32(prov.len() as u32);
            w.push_i32_slice(&prov);
            Ok(w.finish())
        }
        "boolean_cavity_fault" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let eps = r.read_f64()?;
            let work_budget = r.read_f64()?;
            let fault = cavity_fault(rt.mesh(handle)?, eps, work_budget)?;
            let mut w = BinWriter::with_capacity(16);
            match fault {
                None => w.push_i32_slice(&[0, 0, 0, 0]),
                Some(f) => {
                    w.push_i32_slice(&[1, f.kind as i32, f.component as i32, f.polygons as i32])
                }
            }
            Ok(w.finish())
        }
        "boolean_close_soup" => {
            let mut r = BinReader::new(payload);
            let loop_count = r.read_u32()? as usize;
            let pos_count = r.read_u32()? as usize;
            let eps = r.read_f64()?;
            let lens = r.read_u32_vec(loop_count)?;
            let total_ids: usize = lens.iter().map(|&x| x as usize).sum();
            let flat = r.read_i32_vec(total_ids)?;
            let srcs_raw = r.read_i32_vec(loop_count)?;
            let pos_raw = r.read_f64_vec(pos_count * 3)?;
            let mut ids = Vec::with_capacity(loop_count);
            let mut off = 0usize;
            for &l in &lens {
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
            let mut packed = Vec::new();
            for (lp, src) in &res.loops {
                packed.push(*src as i32);
                packed.push(lp.len() as i32);
                for &v in lp {
                    packed.push(v as i32);
                }
            }
            let mut w = BinWriter::with_capacity(20 + packed.len() * 4);
            w.push_i32_slice(&[
                res.loops.len() as i32,
                res.slivers as i32,
                res.inserted as i32,
                res.collapsed as i32,
            ]);
            w.push_u32(packed.len() as u32);
            w.push_i32_slice(&packed);
            Ok(w.finish())
        }
        "bsp_split_poly" => {
            let mut r = BinReader::new(payload);
            let pl = r.read_f64_vec(4)?;
            let ppl = r.read_f64_vec(4)?;
            let pt_count = r.read_u32()? as usize;
            let settle = r.read_u8()? != 0;
            let eps = r.read_f64()?;
            let pts_raw = r.read_f64_vec(pt_count * 3)?;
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
            let sp = split_poly_band(plane, poly, eps, settle);
            let fl = sp.front.as_ref().map_or(0, |p| p.points.len());
            let bl = sp.back.as_ref().map_or(0, |p| p.points.len());
            let cl = sp.coplanar.as_ref().map_or(0, |p| p.points.len());
            let mut w = BinWriter::with_capacity(16 + (fl + bl + cl) * 24);
            w.push_i32_slice(&[fl as i32, bl as i32, cl as i32, i32::from(sp.aligned)]);
            for opt in [&sp.front, &sp.back, &sp.coplanar] {
                if let Some(p) = opt {
                    for pt in &p.points {
                        w.push_f64(pt[0]);
                        w.push_f64(pt[1]);
                        w.push_f64(pt[2]);
                    }
                }
            }
            Ok(w.finish())
        }
        "remesh_job" => {
            let mut r = BinReader::new(payload);
            let in_handle = r.read_u64()?;
            let out_handle = r.read_u64()?;
            let op_kind = r.read_u8()?;
            let quadric_kind = r.read_u8()?;
            let dir_mode = r.read_u8()?;
            let constraints_bits = r.read_u32()?;
            let faces_len = r.read_u32()?;
            let faces = if faces_len == u32::MAX {
                None
            } else {
                Some(r.read_i32_vec(faces_len as usize)?)
            };
            let sc = r.read_f64_vec(12)?;
            let eyes_count = r.read_u32()? as usize;
            let eyes_raw = r.read_f64_vec(eyes_count * 3)?;
            let constrain_len = r.read_u32()? as usize;
            let constrain_vec = r.read_i32_vec(constrain_len)?;
            let guide_count = r.read_u32()? as usize;
            let guide_meta = r.read_i32_vec(guide_count * 5)?;
            let guide_faces_total = r.read_u32()? as usize;
            let gfaces = r.read_i32_vec(guide_faces_total)?;
            let guide_f64_total = r.read_u32()? as usize;
            let gf64 = r.read_f64_vec(guide_f64_total)?;
            let work_budget = r.read_f64()?;

            let Some(operation) = RemeshJobOp::from_u8(op_kind) else {
                return Err(KernelError::invalid_value(
                    "operation",
                    "invalid remesh job op",
                ));
            };
            let constraints = RemeshJobConstraints {
                boundary: RemeshConstraintLevel::from_u8((constraints_bits & 3) as u8),
                sharp: RemeshConstraintLevel::from_u8(((constraints_bits >> 2) & 3) as u8),
                seam: RemeshConstraintLevel::from_u8(((constraints_bits >> 4) & 3) as u8),
                material: RemeshConstraintLevel::from_u8(((constraints_bits >> 6) & 3) as u8),
                label: RemeshConstraintLevel::from_u8(((constraints_bits >> 8) & 3) as u8),
            };
            let opt_f = |x: f64| if x.is_nan() { None } else { Some(x) };
            let opt_u = |x: f64| {
                if x.is_nan() {
                    None
                } else {
                    Some(x.max(0.0) as usize)
                }
            };
            let eyes: Vec<[f64; 3]> = eyes_raw
                .chunks_exact(3)
                .map(|c| [c[0], c[1], c[2]])
                .collect();
            let adaptive = match (opt_f(sc[7]), opt_f(sc[8])) {
                (Some(e), Some(m)) => Some((e, m)),
                _ => None,
            };
            let direction = if dir_mode == 0 {
                None
            } else {
                let anisotropy = opt_f(sc[11]).unwrap_or(1.5);
                let guides = if dir_mode == 1 {
                    RemeshDirectionGuides::Principal
                } else {
                    let curve_base = guide_count * 7;
                    let mut list = Vec::with_capacity(guide_count);
                    for g in 0..guide_count {
                        let flow_kind = guide_meta[g * 5];
                        let f_off = guide_meta[g * 5 + 1] as usize;
                        let f_len = guide_meta[g * 5 + 2];
                        let c_off = guide_meta[g * 5 + 3] as usize;
                        let c_len = guide_meta[g * 5 + 4] as usize;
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
                            1 => RemeshFlow::Around {
                                axis: v0,
                                center: v1,
                            },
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
                    constrain: constrain_vec,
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
            let rep = run_remesh_job(rt.mesh(in_handle)?, &params, work_budget)?;
            *rt.mesh_mut(out_handle)? = rep.mesh;

            let mut mv = [0.0f64; 27];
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
            mv[8] = m
                .stopped_by_max_error
                .map_or(f64::NAN, |b| if b { 1.0 } else { 0.0 });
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

            let mut w = BinWriter::with_capacity(
                27 * 8 + 8 + rep.provenance.len() * 4 + rep.locations.len() * 24,
            );
            w.push_f64_slice(&mv);
            w.push_u32(rep.provenance.len() as u32);
            w.push_i32_slice(&rep.provenance);
            w.push_u32(rep.locations.len() as u32);
            for loc in &rep.locations {
                w.push_f64(loc[0]);
                w.push_f64(loc[1]);
                w.push_f64(loc[2]);
            }
            Ok(w.finish())
        }
        "bevel_full" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let width = r.read_f64()?;
            let segments = r.read_u32()? as usize;
            let has_material = r.read_u8()? != 0;
            let material = r.read_i32()?;
            let tolerance = r.read_f64()?;
            let label = r.read_i32()?;
            let tag = r.read_i32()?;
            let edge_count = r.read_u32()? as usize;
            let edges = r.read_i32_vec(edge_count)?;
            let per_edge_count = r.read_u32()? as usize;
            let pe_ids = r.read_i32_vec(per_edge_count)?;
            let pe_widths = r.read_f64_vec(per_edge_count)?;
            let roles_bytes = r.read_blob()?;
            let roles_raw = if roles_bytes.is_empty() {
                ""
            } else {
                std::str::from_utf8(roles_bytes).unwrap_or("")
            };
            let roles_vec: Vec<&str> = if per_edge_count > 0 {
                roles_raw.split('\0').collect()
            } else {
                Vec::new()
            };
            let mut per_edge = BTreeMap::new();
            for i in 0..per_edge_count {
                let role_str = roles_vec.get(i).copied().unwrap_or("");
                per_edge.insert(
                    pe_ids[i],
                    PerEdgeBevel {
                        width: pe_widths[i],
                        role: if role_str.is_empty() {
                            None
                        } else {
                            Some(role_str.to_string())
                        },
                    },
                );
            }
            let opts = BevelFullOptions {
                width,
                segments,
                material: if has_material { Some(material) } else { None },
                tolerance,
                per_edge,
            };
            let attr = Attribution {
                label,
                material: if has_material { material } else { 0 },
                tag,
            };
            let m = rt.mesh_mut(handle)?;
            match bevel_full(m, &edges, &opts, attr) {
                Ok(rep) => Ok(pack_rpc_reply(0, serialize_bevel_report(&rep).into_bytes())),
                Err(be) => Ok(pack_rpc_reply(1, serialize_bevel_error(&be).into_bytes())),
            }
        }
        "panel_line_full" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let target_kind = r.read_u32()?;
            let id_count = r.read_u32()? as usize;
            let ids = r.read_i32_vec(id_count)?;
            let px = r.read_f64()?;
            let py = r.read_f64()?;
            let pz = r.read_f64()?;
            let nx = r.read_f64()?;
            let ny = r.read_f64()?;
            let nz = r.read_f64()?;
            let width = r.read_f64()?;
            let depth = r.read_f64()?;
            let profile_code = r.read_u32()?;
            let has_material = r.read_u8()? != 0;
            let material = r.read_i32()?;
            let tolerance = r.read_f64()?;
            let label = r.read_i32()?;
            let tag = r.read_i32()?;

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
                material: if has_material { Some(material) } else { None },
                tolerance,
            };
            let attr = Attribution {
                label,
                material: if has_material { material } else { 0 },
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
                    Ok(pack_rpc_reply(0, json.into_bytes()))
                }
                Err(be) => Ok(pack_rpc_reply(1, serialize_bevel_error(&be).into_bytes())),
            }
        }
        "unit_offsets_full" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let face_count = r.read_u32()? as usize;
            let faces = r.read_i32_vec(face_count)?;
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
                    Ok(pack_rpc_reply(0, json.into_bytes()))
                }
                Err(be) => Ok(pack_rpc_reply(1, serialize_bevel_error(&be).into_bytes())),
            }
        }
        "shell_full" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let face_count = r.read_u32()? as usize;
            let faces = r.read_i32_vec(face_count)?;
            let open_count = r.read_u32()? as usize;
            let open = r.read_i32_vec(open_count)?;
            let thickness = r.read_f64()?;
            let direction_code = r.read_u32()?;
            let clamp = r.read_u8()? != 0;
            let has_taper = r.read_u8()? != 0;
            let taper = r.read_f64()?;
            let label = r.read_i32()?;
            let tolerance = r.read_f64()?;
            let fold_count = r.read_u32()? as usize;
            let folds_f64 = r.read_f64_vec(fold_count * 4)?;
            let fold_spans = r.read_i32_vec(fold_count * 2)?;
            let fold_at_faces_count = r.read_u32()? as usize;
            let fold_faces = r.read_i32_vec(fold_at_faces_count)?;

            let mut folds = Vec::with_capacity(fold_count);
            for i in 0..fold_count {
                let start = fold_spans[i * 2];
                let len = fold_spans[i * 2 + 1];
                let at = if start < 0 {
                    None
                } else {
                    let s = start as usize;
                    let e = s + (len.max(0) as usize);
                    Some(
                        fold_faces[s..e.min(fold_faces.len())]
                            .iter()
                            .copied()
                            .collect::<HashSet<i32>>(),
                    )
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
                clamp,
                taper: if has_taper { Some(taper) } else { None },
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
                    Ok(pack_rpc_reply(0, json.into_bytes()))
                }
                Err(be) => Ok(pack_rpc_reply(1, serialize_bevel_error(&be).into_bytes())),
            }
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown ops_ext_jobs RPC method 'rpc.ops_job.{submethod}'"),
        )),
    }
}
