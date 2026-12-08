//! Hard-joint pipe network welding (`pipe_weld`) and full-contract BSP union
//! post-processing (`write_output`, `cut_holes`, `merge_planar`, `collapse_slivers`)
//! matching `pipe-weld.ts` and `boolean.ts`.

use std::collections::{BTreeMap, BTreeSet};

use crate::bake::full_cage::json_escape;
use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::dmath::{atan2, cos, sin};
use crate::mesh::geom::{
    add, cross, dot, face_centroid, face_normal, length, normalize, scale, sub, Vec3,
};
use crate::mesh::{EditMesh, NONE};
use crate::ops::assembly::append_mesh;
use crate::ops::bevel_full::{
    bevel_full, BevelError, BevelFullOptions, BevelFullReport, PerEdgeBevel,
};
use crate::ops::boolean_job::BooleanJobOp;
use crate::ops::packet::{json_f64, json_vec3, OpDiagnosticMsg, OpError, OpReportPacket};
use crate::ops::pipe_weld_strip::{ball_strip, BallCylinder, BallStripInput};
use crate::ops::primitives::Attribution;

// ---- Shared error & geometry helpers (used by pipe_network, pipe_bend, pipe_weld) ----------

pub(crate) fn json_obj(fields: &[(&str, String)]) -> String {
    let mut s = String::from("{");
    for (i, (k, v)) in fields.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_escape(k));
        s.push(':');
        s.push_str(v);
    }
    s.push('}');
    s
}

pub(crate) fn invalid(expected: &str, detail_fields: &[(&str, String)]) -> OpError {
    OpError::invalid_argument(expected).with_detail(json_obj(detail_fields))
}

pub(crate) fn refuse(
    expected: &str,
    reason: &str,
    detail_fields: &[(&str, String)],
    hint: Option<&str>,
) -> OpError {
    let mut all = Vec::with_capacity(detail_fields.len() + 1);
    all.push(("reason", json_escape(reason)));
    for (k, v) in detail_fields {
        all.push((*k, v.clone()));
    }
    let mut err = OpError::precondition(expected).with_detail(json_obj(&all));
    if let Some(h) = hint {
        err = err.with_hint(h);
    }
    err
}

pub(crate) fn kernel_err_to_op(err: KernelError) -> OpError {
    let code = match err.code {
        KernelErrorCode::InvalidArgument | KernelErrorCode::InvalidValue => {
            "model-invalid-argument"
        }
        KernelErrorCode::Precondition => "model-precondition",
        KernelErrorCode::Degenerate => "model-degenerate",
        KernelErrorCode::OpNoEffect => "model-op-no-effect",
        KernelErrorCode::WorkBudget => "model-work-budget",
        KernelErrorCode::Cancelled => "model-cancelled",
        KernelErrorCode::SelectionEmpty => "model-selection-empty",
        KernelErrorCode::SelectionCardinality => "model-selection-cardinality",
        _ => "model-internal",
    };
    OpError::new(code, err.reason)
}

/// Squared closest distance between segments `ab` and `cd`, matching `sweep.ts::segmentDistance`.
pub(crate) fn segment_distance(a: Vec3, b: Vec3, c: Vec3, d: Vec3) -> f64 {
    let d1 = sub(b, a);
    let d2 = sub(d, c);
    let r = sub(a, c);
    let aa = dot(d1, d1);
    let ee = dot(d2, d2);
    let f = dot(d2, r);
    let cc = dot(d1, r);
    let bb = dot(d1, d2);
    let denominator = aa * ee - bb * bb;
    let mut s = if denominator > 1e-18 {
        ((bb * f - cc * ee) / denominator).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let mut t = (bb * s + f) / ee;
    if t < 0.0 {
        t = 0.0;
        s = (-cc / aa).clamp(0.0, 1.0);
    } else if t > 1.0 {
        t = 1.0;
        s = ((bb - cc) / aa).clamp(0.0, 1.0);
    }
    let p = add(a, scale(d1, s));
    let q = add(c, scale(d2, t));
    let gap = sub(p, q);
    dot(gap, gap)
}

fn fmt_precision_2(v: f64) -> String {
    if !v.is_finite() || v == 0.0 {
        return format!("{v}");
    }
    let av = v.abs();
    let mut e = av.log10().floor() as i32;
    let mut scaled = (av / 10f64.powi(e - 1)).round();
    if scaled >= 100.0 {
        scaled /= 10.0;
        e += 1;
    }
    let rounded = scaled * 10f64.powi(e - 1);
    let signed = if v < 0.0 { -rounded } else { rounded };
    if !(-6..2).contains(&e) {
        let mantissa = if v < 0.0 { -scaled / 10.0 } else { scaled / 10.0 };
        format!("{mantissa:.1}e{e:+}")
    } else if e == 1 {
        format!("{signed:.0}")
    } else {
        let dec = (1 - e) as usize;
        format!("{signed:.dec$}")
    }
}

fn weld_union(
    target: &mut EditMesh,
    operand: &EditMesh,
    tolerance: f64,
    work_budget: f64,
) -> Result<(), OpError> {
    let mut diags = Vec::new();
    crate::ops::hole::boolean_op_full(
        target,
        BooleanJobOp::Union,
        operand,
        None,
        crate::ops::primitives::Attribution::default(),
        tolerance,
        work_budget,
        &mut diags,
    )
}

// ============================================================================================
// Section 5: Hard-joint pipe network welding (`pipe-weld.ts`)
// ============================================================================================

#[derive(Debug, Clone)]
pub struct PipeWeldOptions {
    pub radius: f64,
    pub segments: Option<f64>,
    pub end: Option<String>,
    pub strip_snap: bool,
}

#[derive(Debug, Clone, Copy)]
#[allow(dead_code)]
pub(crate) struct WeldBranch {
    pub edge: usize,
    pub other: usize,
    pub dir: Vec3,
}

const THROUGH_COS: f64 = -0.9962;
const HUB_SCALE: f64 = 1.25;
const MAX_FILLET_COS: f64 = 0.9998;
const MAX_SEGMENTS: usize = 16;
const PHASE: f64 = 0.5;
const MAX_PIECES: usize = 16;

#[derive(Clone, Copy)]
struct Link {
    edge: usize,
}

struct Segment {
    edge: usize,
    from: usize,
    to: usize,
    u: Vec3,
    length: f64,
    rs: f64,
    re: f64,
}

fn frame_of(u: Vec3) -> (Vec3, Vec3) {
    let lead = if u[0].abs() <= u[1].abs() && u[0].abs() <= u[2].abs() {
        0
    } else if u[1].abs() <= u[2].abs() {
        1
    } else {
        2
    };
    let mut reference = [0.0; 3];
    reference[lead] = 1.0;
    let e1 = normalize(cross(u, reference));
    (e1, cross(u, e1))
}

#[inline]
fn reflect(v: Vec3, n: Vec3) -> Vec3 {
    sub(v, scale(n, 2.0 * dot(v, n)))
}

fn add_hub_sphere(
    mesh: &mut EditMesh,
    centre: Vec3,
    radius: f64,
    m: usize,
    name: &str,
) -> Result<(), OpError> {
    let bands = m / 2;
    let north = mesh
        .add_vertex(centre[0], centre[1], centre[2] + radius)
        .map_err(kernel_err_to_op)?;
    let mut rings: Vec<Vec<i32>> = Vec::with_capacity(bands.saturating_sub(1));
    for i in 1..bands {
        let polar = (std::f64::consts::PI * (i as f64)) / (bands as f64);
        let mut ring = Vec::with_capacity(m);
        for k in 0..m {
            let a = (2.0 * std::f64::consts::PI * (k as f64)) / (m as f64);
            let v = mesh
                .add_vertex(
                    centre[0] + radius * sin(polar) * cos(a),
                    centre[1] + radius * sin(polar) * sin(a),
                    centre[2] + radius * cos(polar),
                )
                .map_err(kernel_err_to_op)?;
            ring.push(v);
        }
        rings.push(ring);
    }
    let south = mesh
        .add_vertex(centre[0], centre[1], centre[2] - radius)
        .map_err(kernel_err_to_op)?;
    let mut faces: Vec<Vec<i32>> = Vec::new();
    let first = &rings[0];
    let last = &rings[rings.len() - 1];
    for k in 0..m {
        let k1 = (k + 1) % m;
        faces.push(vec![north, first[k], first[k1]]);
        faces.push(vec![south, last[k1], last[k]]);
    }
    for i in 0..(rings.len() - 1) {
        let up = &rings[i];
        let low = &rings[i + 1];
        for k in 0..m {
            let k1 = (k + 1) % m;
            faces.push(vec![up[k], low[k], low[k1], up[k1]]);
        }
    }
    let tag = mesh.name_index_label(name);
    let role = mesh.name_index_role("node");
    for lp in faces {
        let f = mesh.add_face(&lp, 0).map_err(kernel_err_to_op)?;
        mesh.f_label[f as usize] = tag;
        mesh.f_role[f as usize] = role;
    }
    Ok(())
}

struct StripJoint {
    node: usize,
    host: [usize; 2],
    host_cylinder: BallCylinder,
    branches: Vec<(usize, BallCylinder)>,
}

fn bevel_err_to_op(e: BevelError) -> OpError {
    let mut err = OpError::new(e.code, e.message).with_detail(e.detail_json);
    if let Some(h) = e.hint {
        err = err.with_hint(h);
    }
    err
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn weld_network<FEnd>(
    mesh: &mut EditMesh,
    weld: &PipeWeldOptions,
    nodes: &[Vec3],
    edges: &[(usize, usize)],
    branches: &[Vec<WeldBranch>],
    ring_segments: usize,
    strut_segments: usize,
    end_radius: FEnd,
    tolerance: f64,
    work_budget: f64,
) -> Result<OpReportPacket, OpError>
where
    FEnd: Fn(usize, usize) -> f64,
{
    let rho = weld.radius;
    if !rho.is_finite() || !(rho > 0.0) {
        return Err(invalid(
            "weld.radius is a positive finite number",
            &[("radius", json_f64(rho))],
        ));
    }
    if rho < 10.0 * tolerance {
        return Err(refuse(
            "weld.radius is at least ten times the model tolerance",
            "weld-radius-small",
            &[
                ("radius", json_f64(rho)),
                ("tolerance", json_f64(tolerance)),
            ],
            Some("raise weld.radius; a fillet this small is below what the model resolves"),
        ));
    }
    let segments: usize = match weld.segments {
        None => 4,
        Some(s) => {
            if !s.is_finite() || s.fract() != 0.0 || s < 1.0 || s > (MAX_SEGMENTS as f64) {
                return Err(invalid(
                    &format!("weld.segments is an integer from 1 to {MAX_SEGMENTS}"),
                    &[("segments", json_f64(s))],
                ));
            }
            s as usize
        }
    };
    let end_str = weld.end.as_deref().unwrap_or("miter");
    if end_str != "miter" && end_str != "cope" {
        return Err(invalid(
            "weld.end is 'miter' or 'cope'",
            &[("end", json_escape(end_str))],
        ));
    }

    let node_end = |e: usize, n: usize| -> usize { usize::from(edges[e].0 != n) };

    for (n, list) in branches.iter().enumerate() {
        let smallest = list
            .iter()
            .map(|b| end_radius(b.edge, node_end(b.edge, n)))
            .fold(f64::INFINITY, f64::min);
        if rho > smallest {
            return Err(refuse(
                "the weld radius is at most the smallest tube radius at its node",
                "weld-radius",
                &[
                    ("node", n.to_string()),
                    ("radius", json_f64(rho)),
                    ("tubeRadius", json_f64(smallest)),
                ],
                Some("lower weld.radius or thicken the tubes; a fillet larger than the pipe cannot roll between them"),
            ));
        }
    }

    let mut links: Vec<[Option<Link>; 2]> = vec![[None, None]; edges.len()];
    let mut hub: BTreeSet<usize> = BTreeSet::new();
    for (n, list) in branches.iter().enumerate() {
        if list.len() < 2 {
            continue;
        }
        let mut widest = -1.0f64;
        for p in 0..list.len() {
            for q in (p + 1)..list.len() {
                widest = widest.max(dot(list[p].dir, list[q].dir));
            }
        }
        if widest > 0.9659258262890683 {
            let mut a = list[0];
            let mut b = list[1];
            let mut best = -2.0f64;
            for p in 0..list.len() {
                for q in (p + 1)..list.len() {
                    let c = dot(list[p].dir, list[q].dir);
                    if c > best {
                        best = c;
                        a = list[p];
                        b = list[q];
                    }
                }
            }
            let degrees = (atan2(length(cross(a.dir, b.dir)), best) * 180.0) / std::f64::consts::PI;
            return Err(refuse(
                "branches at a node are at least 15 degrees apart",
                "branch-angle",
                &[
                    ("node", n.to_string()),
                    ("edges", format!("[{},{}]", a.edge, b.edge)),
                    ("degrees", json_f64(degrees)),
                ],
                Some("split the node or spread the branches; closer branches would fuse their tubes"),
            ));
        }

        let mut pair: Option<(usize, usize)> = None;
        let mut best_cos = 2.0f64;
        for p in 0..list.len() {
            for q in (p + 1)..list.len() {
                let a = list[p];
                let b = list[q];
                let c = dot(a.dir, b.dir);
                let equal = end_radius(a.edge, node_end(a.edge, n))
                    == end_radius(b.edge, node_end(b.edge, n));
                let through = c < THROUGH_COS;
                let bend = list.len() == 2 && end_str == "miter";
                if (through || bend) && equal && c < best_cos {
                    best_cos = c;
                    pair = Some((p, q));
                }
            }
        }
        let host_r = pair.map_or(0.0, |(p, _)| {
            end_radius(list[p].edge, node_end(list[p].edge, n))
        });
        let crowded = pair.is_some_and(|(p, q)| {
            list.iter().enumerate().any(|(idx, b)| {
                idx != p && idx != q && end_radius(b.edge, node_end(b.edge, n)) >= host_r * 0.98
            })
        });
        if pair.is_none() || crowded || (end_str == "cope" && best_cos > THROUGH_COS) {
            hub.insert(n);
            continue;
        }
        let (p, q) = pair.unwrap();
        let ea = list[p].edge;
        let eb = list[q].edge;
        links[ea][node_end(ea, n)] = Some(Link { edge: eb });
        links[eb][node_end(eb, n)] = Some(Link { edge: ea });
    }

    let hub_radius = |n: usize| -> f64 {
        HUB_SCALE
            * branches[n]
                .iter()
                .map(|b| end_radius(b.edge, node_end(b.edge, n)))
                .fold(0.0f64, f64::max)
    };
    let reach = |n: usize| -> f64 {
        if hub.contains(&n) {
            hub_radius(n)
        } else {
            branches[n]
                .iter()
                .map(|b| end_radius(b.edge, node_end(b.edge, n)))
                .fold(0.0f64, f64::max)
        }
    };
    for (e, &(i, j)) in edges.iter().enumerate() {
        let len = length(sub(nodes[j], nodes[i]));
        let needed = reach(i) + reach(j) + 2.0 * rho;
        if len < needed {
            return Err(refuse(
                "a strut is longer than the reach of its two joints plus two weld radii",
                "edge-short",
                &[
                    ("edge", e.to_string()),
                    ("length", json_f64(len)),
                    ("needed", json_f64(needed)),
                ],
                Some("lengthen the strut or lower the radius"),
            ));
        }
        let gap = end_radius(e, 0).max(end_radius(e, 1));
        for (f, &(k, l)) in edges.iter().enumerate().skip(e + 1) {
            if k == i || k == j || l == i || l == j {
                continue;
            }
            let other = end_radius(f, 0).max(end_radius(f, 1));
            let d = segment_distance(nodes[i], nodes[j], nodes[k], nodes[l]).sqrt();
            if d < 2.0 * (gap + other) + 2.0 * rho {
                return Err(refuse(
                    "struts without a shared node stay clear of each other by their radii and the fillet",
                    "strut-collision",
                    &[
                        ("edges", format!("[{e},{f}]")),
                        ("distance", json_f64(d)),
                    ],
                    Some("move the skeleton nodes apart or join the struts at a node"),
                ));
            }
        }
    }

    let mut chains: Vec<Vec<Segment>> = Vec::new();
    let mut visited = vec![false; edges.len()];
    let segment_of = |edge: usize, from: usize| -> Segment {
        let (i, j) = edges[edge];
        let to = if from == i { j } else { i };
        let span = sub(nodes[to], nodes[from]);
        let len = length(span);
        Segment {
            edge,
            from,
            to,
            u: scale(span, 1.0 / len),
            length: len,
            rs: end_radius(edge, node_end(edge, from)),
            re: end_radius(edge, node_end(edge, to)),
        }
    };
    for e in 0..edges.len() {
        if visited[e] {
            continue;
        }
        let (i, j) = edges[e];
        let start_node = if links[e][0].is_none() {
            Some(i)
        } else if links[e][1].is_none() {
            Some(j)
        } else {
            None
        };
        if let Some(mut at) = start_node {
            let mut chain = Vec::new();
            let mut cur = e;
            loop {
                visited[cur] = true;
                let seg = segment_of(cur, at);
                let to = seg.to;
                chain.push(seg);
                let Some(next) = links[cur][node_end(cur, to)] else {
                    break;
                };
                cur = next.edge;
                at = to;
                if visited[cur] {
                    break;
                }
            }
            chains.push(chain);
        }
    }
    for (e, &v) in visited.iter().enumerate() {
        if !v {
            return Err(refuse(
                "struts joined end to end form an open chain",
                "weld-loop",
                &[("edge", e.to_string())],
                Some("break the closed loop with one node that is a hub (end: cope) or split the loop"),
            ));
        }
    }

    let mut pieces: Vec<EditMesh> = Vec::with_capacity(chains.len() + hub.len());
    for chain in &chains {
        let mut piece = EditMesh::new();
        let (mut e1, mut e2) = frame_of(chain[0].u);
        let mut frames = Vec::with_capacity(chain.len());
        for s in 0..chain.len() {
            frames.push((e1, e2));
            if s + 1 < chain.len() {
                let n = normalize(add(chain[s].u, chain[s + 1].u));
                e1 = reflect(e1, n);
                e2 = reflect(e2, n);
            }
        }
        let mut rings: Vec<Vec<i32>> = Vec::with_capacity(chain.len() + 1);
        let ring_at =
            |piece: &mut EditMesh, s: usize, plane_node: usize, n: Vec3| -> Result<Vec<i32>, OpError> {
                let seg = &chain[s];
                let (fe1, fe2) = frames[s];
                let origin = nodes[seg.from];
                let taper = (seg.re - seg.rs) / seg.length;
                let mut ids = Vec::with_capacity(ring_segments);
                for k in 0..ring_segments {
                    let a = (2.0 * std::f64::consts::PI * ((k as f64) + PHASE))
                        / (ring_segments as f64);
                    let d = add(scale(fe1, cos(a)), scale(fe2, sin(a)));
                    let base = dot(sub(origin, nodes[plane_node]), n) + seg.rs * dot(d, n);
                    let slope = dot(seg.u, n) + taper * dot(d, n);
                    let tau = -base / slope;
                    let p = add(
                        add(origin, scale(seg.u, tau)),
                        scale(d, seg.rs + taper * tau),
                    );
                    ids.push(piece.add_vertex(p[0], p[1], p[2]).map_err(kernel_err_to_op)?);
                }
                Ok(ids)
            };
        rings.push(ring_at(&mut piece, 0, chain[0].from, chain[0].u)?);
        for s in 0..chain.len() {
            let seg = &chain[s];
            let n = if s + 1 < chain.len() {
                normalize(add(seg.u, chain[s + 1].u))
            } else {
                seg.u
            };
            rings.push(ring_at(&mut piece, s, seg.to, n)?);
        }
        for (s, seg) in chain.iter().enumerate() {
            let lo = &rings[s];
            let hi = &rings[s + 1];
            let mut rows: Vec<Vec<i32>> = Vec::with_capacity(strut_segments + 1);
            rows.push(lo.clone());
            for r in 1..strut_segments {
                let t = (r as f64) / (strut_segments as f64);
                let mut row = Vec::with_capacity(ring_segments);
                for k in 0..ring_segments {
                    let a = piece.position(lo[k]);
                    let b = piece.position(hi[k]);
                    let v = piece
                        .add_vertex(
                            a[0] + (b[0] - a[0]) * t,
                            a[1] + (b[1] - a[1]) * t,
                            a[2] + (b[2] - a[2]) * t,
                        )
                        .map_err(kernel_err_to_op)?;
                    row.push(v);
                }
                rows.push(row);
            }
            rows.push(hi.clone());
            let tag = piece.name_index_label(&format!("strut:{}", seg.edge));
            let role = piece.name_index_role("strut");
            for r in 0..(rows.len() - 1) {
                let a = &rows[r];
                let b = &rows[r + 1];
                for k in 0..ring_segments {
                    let k1 = (k + 1) % ring_segments;
                    let f = piece
                        .add_face(&[a[k], a[k1], b[k1], b[k]], 0)
                        .map_err(kernel_err_to_op)?;
                    piece.f_label[f as usize] = tag;
                    piece.f_role[f as usize] = role;
                }
            }
        }
        let end_caps = [
            (chain[0].from, &rings[0], true, chain[0].edge),
            (
                chain[chain.len() - 1].to,
                &rings[rings.len() - 1],
                false,
                chain[chain.len() - 1].edge,
            ),
        ];
        for (n, ids, reversed, last_edge) in end_caps {
            if links[last_edge][node_end(last_edge, n)].is_some() {
                continue;
            }
            let lp: Vec<i32> = if reversed {
                ids.iter().rev().copied().collect()
            } else {
                ids.clone()
            };
            let f = piece.add_face(&lp, 0).map_err(kernel_err_to_op)?;
            piece.f_label[f as usize] = piece.name_index_label(&format!("node:{n}"));
            piece.f_role[f as usize] = piece.name_index_role("cap");
        }
        pieces.push(piece);
    }

    for &n in &hub {
        let mut piece = EditMesh::new();
        add_hub_sphere(&mut piece, nodes[n], hub_radius(n), ring_segments, &format!("node:{n}"))?;
        pieces.push(piece);
    }

    if pieces.len() > MAX_PIECES {
        return Err(refuse(
            "a weld joins at most a bounded number of tubes and hubs",
            "weld-size",
            &[
                ("pieces", pieces.len().to_string()),
                ("limit", MAX_PIECES.to_string()),
            ],
            Some("the sequential exact union grows super-linearly; weld the joints in separate pipeNetwork calls or use the soft joint for large networks"),
        ));
    }

    let mut scratch = pieces.remove(0);
    for (idx, piece) in pieces.iter().enumerate() {
        let p = idx + 1;
        if let Err(err) = weld_union(&mut scratch, piece, tolerance, work_budget) {
            return Err(OpError::new(err.code, err.expected)
                .with_detail(json_obj(&[
                    ("reason", json_escape("weld-union")),
                    ("piece", p.to_string()),
                ]))
                .with_hint(
                    "the tube union failed; spread the nodes or change the radii so no two surfaces graze",
                ));
        }
    }

    let apothem = cos(std::f64::consts::PI / (ring_segments as f64));
    let strip_joints = || -> Result<Vec<StripJoint>, String> {
        if !hub.is_empty() {
            return Err("hub".to_string());
        }
        let mut joints = Vec::new();
        for (n, list) in branches.iter().enumerate() {
            if list.len() == 1 {
                continue;
            }
            if list.len() == 2 {
                return Err("bend".to_string());
            }
            if !list.iter().all(|b| end_radius(b.edge, 0) == end_radius(b.edge, 1)) {
                return Err("tapered".to_string());
            }
            let r_at = |b: &WeldBranch| end_radius(b.edge, node_end(b.edge, n));
            let mut pair: Option<(usize, usize)> = None;
            'find_pair: for p in 0..list.len() {
                for q in (p + 1)..list.len() {
                    if dot(list[p].dir, list[q].dir) < -0.99999 && r_at(&list[p]) == r_at(&list[q])
                    {
                        pair = Some((p, q));
                        break 'find_pair;
                    }
                }
            }
            let Some((p, q)) = pair else {
                return Err("no-through-pair".to_string());
            };
            let origin = nodes[n];
            let ra = r_at(&list[p]);
            let mut others = Vec::new();
            for (idx, b) in list.iter().enumerate() {
                if idx == p || idx == q {
                    continue;
                }
                if !(r_at(b) < ra * 0.98) {
                    return Err("branch-thick".to_string());
                }
                others.push((
                    b.edge,
                    BallCylinder {
                        origin,
                        axis: b.dir,
                        radius: r_at(b) * apothem,
                    },
                ));
            }
            joints.push(StripJoint {
                node: n,
                host: [list[p].edge, list[q].edge],
                host_cylinder: BallCylinder {
                    origin,
                    axis: normalize(sub(list[p].dir, list[q].dir)),
                    radius: ra * apothem,
                },
                branches: others,
            });
        }
        if joints.is_empty() {
            Err("no-junction".to_string())
        } else {
            Ok(joints)
        }
    };

    let hubs_json = {
        let items: Vec<String> = hub.iter().map(|n| n.to_string()).collect();
        format!("[{}]", items.join(","))
    };
    let mut diagnostics: Vec<OpDiagnosticMsg> = Vec::new();

    let finish = |mesh: &mut EditMesh,
                  scratch: &EditMesh,
                  welds: usize,
                  edge_count: usize,
                  path_fields: &[(&str, String)],
                  mut diags: Vec<OpDiagnosticMsg>|
     -> Result<OpReportPacket, OpError> {
        let mut detail = vec![
            ("radius", json_f64(rho)),
            ("edges", edge_count.to_string()),
            ("faces", welds.to_string()),
            ("hubs", hubs_json.clone()),
        ];
        for (k, v) in path_fields {
            detail.push((*k, v.clone()));
        }
        diags.push(
            OpDiagnosticMsg::info(format!(
                "weld fillet radius {rho} on {edge_count} edges, {welds} fillet faces"
            ))
            .with_detail(json_obj(&detail)),
        );
        let added = append_mesh(mesh, scratch, [0.0; 3], Attribution::default())
            .map_err(kernel_err_to_op)?;
        let mut report = OpReportPacket::new();
        report.add_role("part", added as u32);
        report.add_role("weld", welds as u32);
        for d in diags {
            report.push_diag(d);
        }
        Ok(report)
    };

    let fallback: String = match strip_joints() {
        Ok(joints) => {
            let mut trial = scratch.clone();
            let mut faces = 0usize;
            let mut deviation = 0.0f64;
            let mut shift = 0.0f64;
            let mut failed_why: Option<String> = None;
            'strip_all: for joint in &joints {
                let host_labels: BTreeSet<i32> = joint
                    .host
                    .iter()
                    .map(|&e| trial.name_index_label(&format!("strut:{e}")))
                    .collect();
                let weld_label = trial.name_index_label(&format!("weld:{}", joint.node));
                let weld_role = trial.name_index_role("weld");
                for (b_edge, b_cyl) in &joint.branches {
                    let branch_label = trial.name_index_label(&format!("strut:{b_edge}"));
                    match ball_strip(
                        &mut trial,
                        &BallStripInput {
                            host: &joint.host_cylinder,
                            branch: b_cyl,
                            host_labels: &host_labels,
                            branch_label,
                            weld_label,
                            weld_role,
                            rho,
                            segments,
                            snap: weld.strip_snap,
                        },
                    ) {
                        Ok(res) => {
                            faces += res.faces;
                            deviation = deviation.max(res.deviation);
                            shift = shift.max(res.shift);
                        }
                        Err((why, _)) => {
                            failed_why = Some(why);
                            break 'strip_all;
                        }
                    }
                }
            }
            if let Some(why) = failed_why {
                diagnostics.push(
                    OpDiagnosticMsg::warn(format!(
                        "weld rolling-ball strip did not fit ({why}); the bevel fillet is used"
                    ))
                    .with_detail(json_obj(&[
                        ("path", json_escape("bevel")),
                        ("fallback", json_escape(&why)),
                    ])),
                );
                why
            } else {
                scratch = trial;
                return finish(
                    mesh,
                    &scratch,
                    faces,
                    0,
                    &[
                        ("path", json_escape("ball")),
                        ("deviation", json_f64(deviation)),
                        ("shift", json_f64(shift)),
                    ],
                    diagnostics,
                );
            }
        }
        Err(reason) => reason,
    };

    // Fallback bevel path
    let node_of = |m: &EditMesh, a: i32, b: i32| -> Option<usize> {
        let la = m.label_names[m.f_label[a as usize] as usize].as_str();
        let lb = m.label_names[m.f_label[b as usize] as usize].as_str();
        let hub_of = |l: &str| l.strip_prefix("node:").and_then(|s| s.parse::<usize>().ok());
        let strut_of = |l: &str| l.strip_prefix("strut:").and_then(|s| s.parse::<usize>().ok());
        if let Some(n) = hub_of(la).or_else(|| hub_of(lb)) {
            return Some(n);
        }
        let ea = strut_of(la)?;
        let eb = strut_of(lb)?;
        if ea == eb {
            return None;
        }
        let (i, j) = edges[ea];
        let (k, l) = edges[eb];
        if i == k || i == l {
            Some(i)
        } else if j == k || j == l {
            Some(j)
        } else {
            None
        }
    };

    let seam = |m: &EditMesh, radius: f64| -> (BTreeMap<i32, PerEdgeBevel>, f64) {
        let mut per_edge = BTreeMap::new();
        let mut widest = 0.0f64;
        for e in m.edges() {
            let a = m.h_face[(e * 2) as usize];
            let b = m.h_face[(e * 2 + 1) as usize];
            if a == NONE || b == NONE {
                continue;
            }
            let p = m.position(m.h_vert[(e * 2 + 1) as usize]);
            let q = m.position(m.h_vert[(e * 2) as usize]);
            let inward = cross(face_normal(m, b), normalize(sub(q, p)));
            let na = face_normal(m, a);
            if !(dot(na, inward) > 1e-9) {
                continue;
            }
            let c = dot(na, face_normal(m, b)).clamp(-0.999999, 1.0);
            if c > MAX_FILLET_COS {
                continue;
            }
            let width = radius * ((1.0 - c) / (1.0 + c)).sqrt();
            widest = widest.max(width);
            let role = match node_of(m, a, b) {
                Some(owner) => format!("weld:{owner}"),
                None => "weld".to_string(),
            };
            per_edge.insert(
                e,
                PerEdgeBevel {
                    width,
                    role: Some(role),
                },
            );
        }
        (per_edge, widest)
    };

    let run_bevel =
        |target: &mut EditMesh, radius: f64, tag: i32| -> Result<(BevelFullReport, usize), BevelError> {
            let (per_edge, widest) = seam(target, radius);
            let edge_ids: Vec<i32> = per_edge.keys().copied().collect();
            let count = edge_ids.len();
            let opts = BevelFullOptions {
                width: widest,
                segments,
                material: None,
                tolerance,
                per_edge,
            };
            let rep = bevel_full(
                target,
                &edge_ids,
                &opts,
                Attribution {
                    label: tag,
                    material: 0,
                    tag: -1,
                },
            )?;
            Ok((rep, count))
        };

    let (found_map, _) = seam(&scratch, rho);
    if found_map.is_empty() {
        return Err(refuse(
            "the tubes meet along an intersection curve to fillet",
            "weld-none",
            &[("nodes", nodes.len().to_string())],
            None,
        ));
    }
    let temp = scratch.name_index_label("weld");
    let mut trial = scratch.clone();
    let (bevel_rep, edge_count) = run_bevel(&mut trial, rho, temp).map_err(bevel_err_to_op)?;
    if bevel_rep.clamped_count > 0 {
        let mut lo = 0.0f64;
        let mut hi = rho;
        for _ in 0..7 {
            let mid = (lo + hi) * 0.5;
            let mut probe = scratch.clone();
            let bad = match run_bevel(&mut probe, mid, temp) {
                Ok((rep, _)) => rep.clamped_count > 0,
                Err(_) => true,
            };
            if bad {
                hi = mid;
            } else {
                lo = mid;
            }
        }
        let edges_json: Vec<String> = bevel_rep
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
        let hint = if lo > 0.0 {
            format!(
                "lower weld.radius to about {} or below: the intersection leaves less room than the fillet needs (a finer ringSegments shortens the seam edges and lowers this limit; a coarser one raises it)",
                fmt_precision_2(lo)
            )
        } else {
            "this joint admits no fillet at any radius that fits; thicken the struts, widen the branch angle or use end: cope".to_string()
        };
        return Err(refuse(
            "the weld fillet keeps its radius (no clamp)",
            "weld-clamp",
            &[
                ("clamped", bevel_rep.clamped_count.to_string()),
                ("total", bevel_rep.total_edges.to_string()),
                ("requested", json_f64(bevel_rep.requested)),
                ("minWidth", json_f64(bevel_rep.min_width)),
                ("edges", format!("[{}]", edges_json.join(","))),
                ("radius", json_f64(rho)),
                ("maxRadius", json_f64(lo)),
                ("path", json_escape("bevel")),
                ("fallback", json_escape(&fallback)),
            ],
            Some(&hint),
        ));
    }

    scratch = trial;
    let weld_role = scratch.name_index_role("weld");
    let mut welds = 0usize;
    for f in scratch.faces() {
        if scratch.f_label[f as usize] != temp {
            continue;
        }
        let role_name = scratch.role_names[scratch.f_role[f as usize] as usize].clone();
        let owner = if let Some(rest) = role_name.strip_prefix("weld:") {
            rest.parse::<usize>().ok()
        } else {
            None
        };
        let owner = match owner {
            Some(o) => o,
            None => {
                let c = face_centroid(&scratch, f);
                let mut best = f64::INFINITY;
                let mut best_n = 0usize;
                for (n, &pt) in nodes.iter().enumerate() {
                    let d = length(sub(c, pt));
                    if d < best {
                        best = d;
                        best_n = n;
                    }
                }
                best_n
            }
        };
        scratch.f_label[f as usize] = scratch.name_index_label(&format!("weld:{owner}"));
        if role_name.starts_with("weld:") {
            scratch.f_role[f as usize] = weld_role;
        }
        welds += 1;
    }

    finish(
        mesh,
        &scratch,
        welds,
        edge_count,
        &[
            ("path", json_escape("bevel")),
            ("fallback", json_escape(&fallback)),
        ],
        diagnostics,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::is_closed;

    #[test]
    fn weld_network_builds_watertight_tee_on_ball_path() {
        let mut mesh = EditMesh::new();
        let nodes = vec![
            [-1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
        ];
        let edges = vec![(0, 1), (1, 2), (1, 3)];
        let mut branches = vec![Vec::new(); nodes.len()];
        for (e, &(i, j)) in edges.iter().enumerate() {
            let dir = normalize(sub(nodes[j], nodes[i]));
            branches[i].push(WeldBranch { edge: e, other: j, dir });
            branches[j].push(WeldBranch {
                edge: e,
                other: i,
                dir: scale(dir, -1.0),
            });
        }
        let radii = [0.1, 0.1, 0.07];
        let opts = PipeWeldOptions {
            radius: 0.01,
            segments: Some(4.0),
            end: None,
            strip_snap: true,
        };
        let rep = weld_network(
            &mut mesh,
            &opts,
            &nodes,
            &edges,
            &branches,
            16,
            1,
            |e, _| radii[e],
            1e-5,
            200_000_000.0,
        )
        .expect("tee weld succeeds");
        assert!(is_closed(&mesh));
        assert!(rep.roles.iter().any(|(k, v)| k == "weld" && *v > 0));
        assert!(rep
            .diagnostics
            .iter()
            .any(|d| d.detail_json.as_deref().is_some_and(|j| j.contains("\"path\":\"ball\""))));
    }

    #[test]
    fn fmt_precision_2_matches_js() {
        assert_eq!(fmt_precision_2(0.01453), "0.015");
        assert_eq!(fmt_precision_2(0.00523), "0.0052");
        assert_eq!(fmt_precision_2(0.123), "0.12");
        assert_eq!(fmt_precision_2(1.23), "1.2");
        assert_eq!(fmt_precision_2(12.3), "12");
    }
}
