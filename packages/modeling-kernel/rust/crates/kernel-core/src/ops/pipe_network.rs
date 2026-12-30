//! Skeleton-graph pipe network operator (`pipe_network`):
//! convex-hull branching nodes + equal-ring quad struts + leaf caps + Catmull-Clark
//! subdivision + optional circular elbows (`pipe_bend`) + optional hard-joint rolling-ball /
//! bevel welds (`pipe_weld`).
//!
//! Direct Rust port of `packages/modeling/src/pipe-network.ts`.

use std::collections::{BTreeMap, HashSet};

use crate::error::json_escape;
use crate::mesh::dmath::{atan2, cos, hypot2, sin};
use crate::mesh::geom::{add, cross, dot, length, normalize, scale, sub, Vec3};
use crate::mesh::EditMesh;
use crate::ops::cut::bridge_edges_report;
use crate::ops::packet::{
    json_f64, json_vec3, BinReader, OpDiagnosticMsg, OpError, OpPacketResult, OpReportPacket,
};
use crate::ops::pipe_bend::{
    arc_point, arc_tangent, build_arc, carry_frames, read_bend, BendArc, BendBranch, FrameBasis,
    PipeBendOptions,
};
use crate::ops::pipe_weld::{
    invalid, json_obj, kernel_err_to_op, refuse, segment_distance, weld_network, PipeWeldOptions,
    WeldBranch,
};
use crate::ops::primitives::{mark_role, Attribution};
use crate::ops::subdivide::{subdivide_report, SubdivisionBoundary, SubdivisionScheme};

const MIN_ANGLE_COS: f64 = 0.9659258262890683;
const MIN_RING_DISTANCE: f64 = 1.5;
const NODE_MARGIN: f64 = 1.15;
const TIGHT_COS: f64 = 0.766;
const CLEARANCE: f64 = 1.5;
const MAX_RING: usize = 64;
const BEND_STATIONS: [f64; 7] = [0.02, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98];
const ROUND_WARN: f64 = 0.06;

#[derive(Debug, Clone, Copy)]
pub enum EdgeRadiusSpec {
    Single(f64),
    Pair(f64, f64),
    Invalid,
}

#[derive(Debug, Clone)]
pub struct PipeNetworkParams {
    pub tolerance: f64,
    pub face_budget: usize,
    pub work_budget: f64,
    pub radius: f64,
    pub nodes: Vec<Vec3>,
    pub edges: Vec<(f64, f64)>,
    pub node_radius: Option<Vec<f64>>,
    pub edge_radius: Option<Vec<EdgeRadiusSpec>>,
    pub ring_segments: Option<f64>,
    pub strut_segments: Option<f64>,
    pub levels: Option<f64>,
    pub weld: Option<PipeWeldOptions>,
    pub bend: Option<PipeBendOptions>,
}

#[derive(Clone, Copy)]
struct Branch {
    edge: usize,
    other: usize,
    dir: Vec3,
}

fn widest_pair(list: &[Branch]) -> (f64, (Branch, Branch)) {
    let mut widest = -1.0f64;
    let mut pair = (list[0], list[0]);
    for p in 0..list.len() {
        for q in (p + 1)..list.len() {
            let c = dot(list[p].dir, list[q].dir);
            if c > widest {
                widest = c;
                pair = (list[p], list[q]);
            }
        }
    }
    (widest, pair)
}

/// Mean radius of a unit regular `m`-gon after `levels` Catmull-Clark rounds of a straight tube.
fn tube_factor(m: usize, levels: u32) -> f64 {
    let mut ring: Vec<Vec3> = (0..m)
        .map(|k| {
            let a = (2.0 * std::f64::consts::PI * (k as f64)) / (m as f64);
            [cos(a), sin(a), 0.0]
        })
        .collect();
    for _ in 0..levels {
        let n = ring.len();
        let mut next = Vec::with_capacity(n * 2);
        for k in 0..n {
            let p = ring[k];
            let before = ring[(k + n - 1) % n];
            let after = ring[(k + 1) % n];
            next.push(scale(add(add(before, after), scale(p, 6.0)), 1.0 / 8.0));
            next.push(scale(add(p, after), 0.5));
        }
        ring = next;
    }
    let sum: f64 = ring.iter().map(|p| hypot2(p[0], p[1])).sum();
    sum / (ring.len() as f64)
}

#[derive(Clone, Copy)]
struct HullFace {
    a: usize,
    b: usize,
    c: usize,
    n: Vec3,
    d: f64,
    alive: bool,
}

fn hull_face(points: &[Vec3], a: usize, b: usize, c: usize) -> HullFace {
    let pa = points[a];
    let n = normalize(cross(sub(points[b], pa), sub(points[c], pa)));
    HullFace {
        a,
        b,
        c,
        n,
        d: dot(n, pa),
        alive: true,
    }
}

/// Triangles of the 3D convex hull, counter-clockwise from outside; `None` when points are flat.
fn convex_hull(points: &[Vec3]) -> Option<Vec<[usize; 3]>> {
    let count = points.len();
    if count < 4 {
        return None;
    }
    let mut i0 = 0usize;
    for i in 1..count {
        if points[i][0] < points[i0][0] {
            i0 = i;
        }
    }
    let farthest = |score: &dyn Fn(usize) -> f64| -> (usize, f64) {
        let mut best = 0usize;
        let mut best_score = -1.0f64;
        for i in 0..count {
            let s = score(i);
            if s > best_score {
                best = i;
                best_score = s;
            }
        }
        (best, best_score)
    };
    let (i1, score1) = farthest(&|i| length(sub(points[i], points[i0])));
    let line = sub(points[i1], points[i0]);
    let (i2, score2) = farthest(&|i| length(cross(line, sub(points[i], points[i0]))));
    let normal = normalize(cross(line, sub(points[i2], points[i0])));
    let (i3, score3) = farthest(&|i| dot(normal, sub(points[i], points[i0])).abs());
    if score1 < 1e-9 || score2 < 1e-12 || score3 < 1e-9 {
        return None;
    }

    let mut faces: Vec<HullFace> = Vec::new();
    let mut seed = |a: usize, b: usize, c: usize, opposite: usize| {
        let f = hull_face(points, a, b, c);
        if dot(f.n, points[opposite]) - f.d > 0.0 {
            faces.push(hull_face(points, a, c, b));
        } else {
            faces.push(f);
        }
    };
    seed(i0, i1, i2, i3);
    seed(i0, i1, i3, i2);
    seed(i0, i2, i3, i1);
    seed(i1, i2, i3, i0);

    for i in 0..count {
        if i == i0 || i == i1 || i == i2 || i == i3 {
            continue;
        }
        let p = points[i];
        let visible: Vec<usize> = faces
            .iter()
            .enumerate()
            .filter_map(|(idx, f)| (f.alive && dot(f.n, p) - f.d > 1e-13).then_some(idx))
            .collect();
        if visible.is_empty() {
            continue;
        }
        let mut directed: HashSet<usize> = HashSet::with_capacity(visible.len() * 3);
        for &idx in &visible {
            let f = faces[idx];
            directed.insert(f.a * count + f.b);
            directed.insert(f.b * count + f.c);
            directed.insert(f.c * count + f.a);
        }
        let mut to_add = Vec::new();
        for &idx in &visible {
            faces[idx].alive = false;
            let f = faces[idx];
            for (a, b) in [(f.a, f.b), (f.b, f.c), (f.c, f.a)] {
                if !directed.contains(&(b * count + a)) {
                    to_add.push(hull_face(points, a, b, i));
                }
            }
        }
        faces.extend(to_add);
    }

    Some(
        faces
            .into_iter()
            .filter(|f| f.alive)
            .map(|f| [f.a, f.b, f.c])
            .collect(),
    )
}

#[inline]
fn jitter(i: usize, k: usize) -> f64 {
    let x = ((i * 3 + k + 1) as u32).wrapping_mul(2_654_435_761u32);
    ((x >> 8) as f64) / 16_777_216.0 - 0.5
}

/// Distances from the axis through `at` of the mesh's edge crossings with the plane normal to it.
fn section_radii(
    mesh: &EditMesh,
    faces: &[i32],
    at: Vec3,
    axis: Vec3,
    reach: f64,
) -> Vec<f64> {
    let mut radii = Vec::new();
    let signed = |v: i32| dot(sub(mesh.position(v), at), axis);
    for &f in faces {
        let lp = mesh.face_vertices(f);
        let n = lp.len();
        for i in 0..n {
            let a = lp[i];
            let b = lp[(i + 1) % n];
            let da = signed(a);
            let db = signed(b);
            if !((da <= 0.0 && db > 0.0) || (da > 0.0 && db <= 0.0)) {
                continue;
            }
            let pa = mesh.position(a);
            let p = add(pa, scale(sub(mesh.position(b), pa), da / (da - db)));
            let rel = sub(p, at);
            let radial = sub(rel, scale(axis, dot(rel, axis)));
            let r = length(radial);
            if r < reach {
                radii.push(r);
            }
        }
    }
    radii
}

#[inline]
fn is_positive(x: f64) -> bool {
    x.is_finite() && x > 0.0
}

#[inline]
fn is_int(x: f64) -> bool {
    x.is_finite() && x.fract() == 0.0
}

pub fn pipe_network(mesh: &mut EditMesh, params: &PipeNetworkParams) -> OpPacketResult {
    pipe_network_with_cancel(mesh, params, None)
}

/// Non-destructive `pipe_network` constructing a fresh mesh with optional cooperative cancel.
pub fn pipe_network_copy(
    params: &PipeNetworkParams,
    cancel: Option<&dyn Fn() -> bool>,
) -> Result<(EditMesh, OpReportPacket), OpError> {
    let mut out = EditMesh::new();
    let report = pipe_network_with_cancel(&mut out, params, cancel)?;
    Ok((out, report))
}

/// Budgeted, cancellable `pipe_network` entrypoint with upfront pre-allocation checks.
pub fn pipe_network_with_cancel(
    mesh: &mut EditMesh,
    params: &PipeNetworkParams,
    cancel: Option<&dyn Fn() -> bool>,
) -> OpPacketResult {
    let check_cancel = || -> Result<(), OpError> {
        if cancel.is_some_and(|f| f()) {
            return Err(OpError::new("model-cancelled", "operation cancelled"));
        }
        Ok(())
    };
    check_cancel()?;
    if params.work_budget.is_nan() || params.work_budget <= 0.0 {
        return Err(invalid(
            "workBudget is > 0 (finite or Infinity)",
            &[("workBudget", json_f64(params.work_budget))],
        ));
    }
    if params.face_budget == 0 {
        return Err(OpError::new(
            "model-work-budget",
            "faceBudget must be > 0",
        ));
    }
    if !params.radius.is_finite() {
        return Err(invalid(
            "radius is a finite number",
            &[("radius", json_f64(params.radius))],
        ));
    }
    if !(params.radius > 0.0) {
        return Err(invalid(
            "radius is greater than 0",
            &[("radius", json_f64(params.radius))],
        ));
    }
    if params.radius < 10.0 * params.tolerance {
        return Err(refuse(
            "radius is at least ten times the model tolerance",
            "radius-small",
            &[
                ("radius", json_f64(params.radius)),
                ("tolerance", json_f64(params.tolerance)),
            ],
            Some("raise radius or build the network at a larger scale"),
        ));
    }

    let ring_f = params
        .ring_segments
        .unwrap_or(if params.weld.is_none() { 8.0 } else { 16.0 });
    if !is_int(ring_f) || ring_f < 4.0 || ring_f > (MAX_RING as f64) || (ring_f as i64) % 2 != 0 {
        return Err(invalid(
            &format!("ringSegments is an even integer from 4 to {MAX_RING}"),
            &[("ringSegments", json_f64(ring_f))],
        ));
    }
    let ring_segments = ring_f as usize;

    let strut_f = params
        .strut_segments
        .unwrap_or(if params.weld.is_none() { 4.0 } else { 1.0 });
    if !is_int(strut_f) || strut_f < 1.0 || strut_f > 64.0 {
        return Err(invalid(
            "strutSegments is an integer from 1 to 64",
            &[("strutSegments", json_f64(strut_f))],
        ));
    }
    let strut_segments = strut_f as usize;

    if params.weld.is_some() && params.bend.is_some() {
        return Err(invalid(
            "bend belongs to the soft joint; a weld miters its own bends",
            &[],
        ));
    }
    if params.weld.is_some() && params.levels.is_some() {
        return Err(invalid(
            "levels belongs to the soft joint; a weld has no subdivision",
            &[("levels", json_f64(params.levels.unwrap()))],
        ));
    }
    let requested_f = params.levels.unwrap_or(1.0);
    if !is_int(requested_f) || requested_f < 1.0 || requested_f > 3.0 {
        return Err(invalid(
            "levels is an integer from 1 to 3",
            &[("levels", json_f64(requested_f))],
        ));
    }
    let requested = requested_f as u32;

    let nodes = &params.nodes;
    let raw_edges = &params.edges;
    if nodes.is_empty() || raw_edges.is_empty() {
        return Err(invalid(
            "nodes and edges are non-empty lists",
            &[
                ("nodes", nodes.len().to_string()),
                ("edges", raw_edges.len().to_string()),
            ],
        ));
    }
    // Pre-allocation face budget guard before constructing rings, hulls, or subdivision cages.
    let mut est_faces = raw_edges
        .len()
        .saturating_mul(ring_segments)
        .saturating_mul(strut_segments)
        .saturating_add(nodes.len().saturating_mul(ring_segments));
    if params.weld.is_none() {
        for _ in 0..requested {
            est_faces = est_faces.saturating_mul(4);
            if est_faces > params.face_budget {
                return Err(OpError::new(
                    "model-work-budget",
                    format!("predicted pipe network faces ({est_faces}) exceed faceBudget ({})", params.face_budget),
                ));
            }
        }
    }
    if est_faces > params.face_budget {
        return Err(OpError::new(
            "model-work-budget",
            format!("predicted pipe network faces ({est_faces}) exceed faceBudget ({})", params.face_budget),
        ));
    }
    check_cancel()?;
    for (i, p) in nodes.iter().enumerate() {
        if !p[0].is_finite() || !p[1].is_finite() || !p[2].is_finite() {
            return Err(invalid(
                "every node is three finite coordinates",
                &[("node", i.to_string())],
            ));
        }
    }
    if let Some(ref nr) = params.node_radius {
        if nr.len() != nodes.len() || !nr.iter().copied().all(is_positive) {
            return Err(invalid(
                "nodeRadius lists one positive radius per node",
                &[
                    ("nodeRadius", nr.len().to_string()),
                    ("nodes", nodes.len().to_string()),
                ],
            ));
        }
    }
    if let Some(ref er) = params.edge_radius {
        let good = |v: EdgeRadiusSpec| match v {
            EdgeRadiusSpec::Single(r) => is_positive(r),
            EdgeRadiusSpec::Pair(r0, r1) => is_positive(r0) && is_positive(r1),
            EdgeRadiusSpec::Invalid => false,
        };
        if er.len() != raw_edges.len() || !er.iter().copied().all(good) {
            return Err(invalid(
                "edgeRadius lists a positive radius or a positive pair per edge",
                &[
                    ("edgeRadius", er.len().to_string()),
                    ("edges", raw_edges.len().to_string()),
                ],
            ));
        }
    }

    let mut edges: Vec<(usize, usize)> = Vec::with_capacity(raw_edges.len());
    let mut seen: HashSet<usize> = HashSet::with_capacity(raw_edges.len());
    for (e, &(fi, fj)) in raw_edges.iter().enumerate() {
        if !is_int(fi)
            || !is_int(fj)
            || fi < 0.0
            || fj < 0.0
            || (fi as usize) >= nodes.len()
            || (fj as usize) >= nodes.len()
        {
            return Err(invalid(
                "every edge joins two node indices",
                &[
                    ("edge", e.to_string()),
                    ("nodes", nodes.len().to_string()),
                ],
            ));
        }
        let i = fi as usize;
        let j = fj as usize;
        if i == j {
            return Err(invalid(
                "an edge joins two different nodes",
                &[("edge", e.to_string()), ("node", i.to_string())],
            ));
        }
        let key = i.min(j) * nodes.len() + i.max(j);
        if !seen.insert(key) {
            return Err(invalid(
                "every node pair has at most one edge",
                &[("edge", e.to_string()), ("nodes", format!("[{i},{j}]"))],
            ));
        }
        edges.push((i, j));
    }

    let mut branches: Vec<Vec<Branch>> = vec![Vec::new(); nodes.len()];
    for (e, &(i, j)) in edges.iter().enumerate() {
        let span = sub(nodes[j], nodes[i]);
        let len = length(span);
        if !(len > 0.0) {
            return Err(refuse(
                "strut ends are distinct points",
                "edge-short",
                &[("edge", e.to_string()), ("length", json_f64(len))],
                None,
            ));
        }
        let dir = scale(span, 1.0 / len);
        branches[i].push(Branch {
            edge: e,
            other: j,
            dir,
        });
        branches[j].push(Branch {
            edge: e,
            other: i,
            dir: scale(dir, -1.0),
        });
    }
    for (n, list) in branches.iter().enumerate() {
        if list.is_empty() {
            return Err(invalid(
                "every node belongs to an edge",
                &[("node", n.to_string())],
            ));
        }
    }

    let end_radius = |edge: usize, end: usize| -> f64 {
        if let Some(ref er) = params.edge_radius {
            return match er[edge] {
                EdgeRadiusSpec::Single(r) => r,
                EdgeRadiusSpec::Pair(r0, r1) => {
                    if end == 0 {
                        r0
                    } else {
                        r1
                    }
                }
                EdgeRadiusSpec::Invalid => params.radius,
            };
        }
        let node = if end == 0 { edges[edge].0 } else { edges[edge].1 };
        params
            .node_radius
            .as_ref()
            .map_or(params.radius, |nr| nr[node])
    };

    if let Some(ref weld_opts) = params.weld {
        let weld_branches: Vec<Vec<WeldBranch>> = branches
            .iter()
            .map(|list| {
                list.iter()
                    .map(|b| WeldBranch {
                        edge: b.edge,
                        other: b.other,
                        dir: b.dir,
                    })
                    .collect()
            })
            .collect();
        return weld_network(
            mesh,
            weld_opts,
            nodes,
            &edges,
            &weld_branches,
            ring_segments,
            strut_segments,
            end_radius,
            params.tolerance,
            params.work_budget,
        );
    }

    let end_of = |edge: usize, node: usize| -> usize { usize::from(edges[edge].0 != node) };
    for (n, list) in branches.iter().enumerate() {
        let (widest, (a, b)) = widest_pair(list);
        if widest > MIN_ANGLE_COS {
            let degrees =
                (atan2(length(cross(a.dir, b.dir)), widest) * 180.0) / std::f64::consts::PI;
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
    }

    let arcs: BTreeMap<usize, BendArc> = match &params.bend {
        None => BTreeMap::new(),
        Some(bend_opts) => {
            let bend_branches: Vec<Vec<BendBranch>> = branches
                .iter()
                .map(|list| {
                    list.iter()
                        .map(|b| BendBranch {
                            edge: b.edge,
                            dir: b.dir,
                        })
                        .collect()
                })
                .collect();
            read_bend(bend_opts, nodes, &bend_branches, end_of, end_radius)?
        }
    };

    let tight = branches.iter().enumerate().any(|(n, list)| {
        !arcs.contains_key(&n)
            && (0..list.len()).any(|p| {
                ((p + 1)..list.len()).any(|q| dot(list[p].dir, list[q].dir) > TIGHT_COS)
            })
    });
    let levels = if tight { requested.max(2) } else { requested };
    let factor = tube_factor(ring_segments, levels);
    let cage_at = |edge: usize, end: usize| -> f64 { end_radius(edge, end) / factor };
    let widest_cage: Vec<f64> = (0..nodes.len())
        .map(|n| {
            branches[n]
                .iter()
                .map(|b| cage_at(b.edge, end_of(b.edge, n)))
                .fold(0.0f64, f64::max)
        })
        .collect();

    let mut openings: Vec<f64> = Vec::with_capacity(nodes.len());
    for (n, list) in branches.iter().enumerate() {
        let (widest, _) = widest_pair(list);
        let cage = widest_cage[n];
        if let Some(arc) = arcs.get(&n) {
            openings.push(arc.tangent);
        } else if list.len() == 1 {
            openings.push(0.0);
        } else if widest <= 0.0 {
            openings.push(cage * MIN_RING_DISTANCE);
        } else {
            let reach = (NODE_MARGIN * (1.0 + widest)) / (1.0 - widest * widest).sqrt();
            openings.push(cage * MIN_RING_DISTANCE.max(reach));
        }
    }

    let step_of = |e: usize| -> f64 {
        let (i, j) = edges[e];
        let room = length(sub(nodes[j], nodes[i])) - openings[i] - openings[j];
        room / (strut_segments as f64)
    };
    let strut_radius: Vec<f64> = (0..edges.len())
        .map(|e| end_radius(e, 0).max(end_radius(e, 1)))
        .collect();

    for (e, &(i, j)) in edges.iter().enumerate() {
        let len = length(sub(nodes[j], nodes[i]));
        let room = len - openings[i] - openings[j];
        let gap = strut_radius[e] * CLEARANCE;
        let stub_cage = cage_at(e, 0).max(cage_at(e, 1));
        if room < 3.0 * stub_cage {
            let needed = openings[i] + openings[j] + 3.0 * stub_cage;
            return Err(refuse(
                "a strut is longer than its two node openings plus three radii",
                "edge-short",
                &[
                    ("edge", e.to_string()),
                    ("length", json_f64(len)),
                    ("needed", json_f64(needed)),
                ],
                Some(&format!(
                    "lengthen the strut to at least needed ({needed}) or lower the radius"
                )),
            ));
        }
        for (f, &(k, l)) in edges.iter().enumerate().skip(e + 1) {
            if k == i || k == j || l == i || l == j {
                continue;
            }
            let d = segment_distance(nodes[i], nodes[j], nodes[k], nodes[l]).sqrt();
            if d < gap + strut_radius[f] * CLEARANCE {
                return Err(refuse(
                    "struts without a shared node stay 3 radii apart",
                    "strut-collision",
                    &[
                        ("edges", format!("[{e},{f}]")),
                        ("distance", json_f64(d)),
                    ],
                    Some("move the skeleton nodes apart or join the struts at a node"),
                ));
            }
        }
        for (n, &pn) in nodes.iter().enumerate() {
            if n == i || n == j {
                continue;
            }
            let d = segment_distance(nodes[i], nodes[j], pn, pn).sqrt();
            if d < openings[n] + gap {
                return Err(refuse(
                    "a strut keeps clear of foreign nodes",
                    "strut-collision",
                    &[
                        ("edge", e.to_string()),
                        ("node", n.to_string()),
                        ("distance", json_f64(d)),
                    ],
                    Some("move the skeleton nodes apart or join the strut at that node"),
                ));
            }
        }
    }

    let mut frames: Vec<FrameBasis> = edges
        .iter()
        .map(|&(i, j)| {
            let u = normalize(sub(nodes[j], nodes[i]));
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
            FrameBasis {
                u,
                e1,
                e2: cross(u, e1),
            }
        })
        .collect();
    carry_frames(&mut frames, &arcs)?;

    // Snapshot for atomic rollback on any build/subdivide error
    let backup = mesh.clone();
    let existing: HashSet<i32> = mesh.faces().into_iter().collect();

    let build_result: Result<OpReportPacket, OpError> = (|| {
        let mut rings: Vec<Vec<i32>> = vec![Vec::new(); edges.len() * 2];
        for (e, &(i, j)) in edges.iter().enumerate() {
            let frame = frames[e];
            for end in 0..2usize {
                let node = if end == 0 { i } else { j };
                let cage_r = cage_at(e, end);
                let dir_sign = if end == 0 { 1.0 } else { -1.0 };
                let centre = add(nodes[node], scale(frame.u, dir_sign * openings[node]));
                let mut ids = Vec::with_capacity(ring_segments);
                for k in 0..ring_segments {
                    let angle = (2.0 * std::f64::consts::PI * (k as f64)) / (ring_segments as f64);
                    let pt = add(
                        centre,
                        add(
                            scale(frame.e1, cage_r * cos(angle)),
                            scale(frame.e2, cage_r * sin(angle)),
                        ),
                    );
                    ids.push(mesh.add_vertex(pt[0], pt[1], pt[2]).map_err(kernel_err_to_op)?);
                }
                rings[e * 2 + end] = ids;
            }
        }

        // Preserve insertion order of (label, role) groups matching TS Map
        let mut role_groups: Vec<((i32, &'static str), Vec<i32>)> = Vec::new();
        let mut remember = |label: i32, role: &'static str, face: i32| {
            if let Some((_, list)) = role_groups
                .iter_mut()
                .find(|((l, r), _)| *l == label && *r == role)
            {
                list.push(face);
            } else {
                role_groups.push(((label, role), vec![face]));
            }
        };
        let mut extra: Vec<i32> = Vec::new();

        for (n, list) in branches.iter().enumerate() {
            check_cancel()?;
            let label = mesh.name_index_label(&format!("node:{n}"));
            let ends: Vec<usize> = list.iter().map(|b| end_of(b.edge, n)).collect();
            if list.len() == 1 {
                let ids = &rings[list[0].edge * 2 + ends[0]];
                let frame = frames[list[0].edge];
                let right = dot(cross(frame.e1, frame.e2), frame.u) > 0.0;
                let lp: Vec<i32> = if (ends[0] == 0) == right {
                    ids.iter().rev().copied().collect()
                } else {
                    ids.clone()
                };
                let cap = mesh.add_face(&lp, 0).map_err(kernel_err_to_op)?;
                remember(label, "cap", cap);
                continue;
            }
            if let Some(arc) = arcs.get(&n) {
                let ring_a = rings[arc.a * 2 + arc.end_a].clone();
                let ring_b = rings[arc.b * 2 + arc.end_b].clone();
                let spun = build_arc(
                    mesh,
                    arc,
                    &ring_a,
                    &ring_b,
                    frames[arc.a],
                    cage_at(arc.a, arc.end_a),
                    cage_at(arc.b, arc.end_b),
                    levels,
                    step_of(arc.a),
                    step_of(arc.b),
                    &mut extra,
                )?;
                for f in spun.faces {
                    remember(label, "bend", f);
                }
                continue;
            }

            let mut hull_points: Vec<Vec3> = Vec::with_capacity(list.len() * ring_segments);
            let mut vertex_of: Vec<i32> = Vec::with_capacity(list.len() * ring_segments);
            let mut ring_of: Vec<usize> = Vec::with_capacity(list.len() * ring_segments);
            let scale_of = widest_cage[n];
            for (slot, b) in list.iter().enumerate() {
                let ids = &rings[b.edge * 2 + ends[slot]];
                for &v in ids {
                    let p = mesh.position(v);
                    let idx = hull_points.len();
                    hull_points.push([
                        p[0] + jitter(idx, 0) * 1e-7 * scale_of,
                        p[1] + jitter(idx, 1) * 1e-7 * scale_of,
                        p[2] + jitter(idx, 2) * 1e-7 * scale_of,
                    ]);
                    vertex_of.push(v);
                    ring_of.push(slot);
                }
            }
            let Some(hull) = convex_hull(&hull_points) else {
                return Err(refuse(
                    "a node opening set spans a solid",
                    "node-hull",
                    &[("node", n.to_string())],
                    None,
                ));
            };
            let mut cap_triangles = vec![0usize; list.len()];
            let mut solid = Vec::with_capacity(hull.len());
            let mut used: HashSet<usize> = HashSet::with_capacity(hull_points.len());
            for &[a, b, c] in &hull {
                used.insert(a);
                used.insert(b);
                used.insert(c);
                let slot = ring_of[a];
                if slot == ring_of[b] && slot == ring_of[c] {
                    cap_triangles[slot] += 1;
                } else {
                    solid.push([a, b, c]);
                }
            }
            if used.len() != hull_points.len()
                || cap_triangles.iter().any(|&t| t != ring_segments - 2)
            {
                let edge_list: Vec<String> = list.iter().map(|b| b.edge.to_string()).collect();
                return Err(refuse(
                    "every branch opening is a face of its node polyhedron",
                    "node-hull",
                    &[
                        ("node", n.to_string()),
                        ("edges", format!("[{}]", edge_list.join(","))),
                    ],
                    Some("spread the branches or lengthen the node opening"),
                ));
            }
            for [a, b, c] in solid {
                let face = mesh
                    .add_face(&[vertex_of[a], vertex_of[b], vertex_of[c]], 0)
                    .map_err(kernel_err_to_op)?;
                remember(label, "node", face);
            }
        }

        for ((label, role), faces) in &role_groups {
            mark_role(mesh, faces, *label, role);
        }

        let mut strut_role: HashSet<i32> = HashSet::with_capacity(edges.len());
        let mut diagnostics: Vec<OpDiagnosticMsg> = Vec::new();
        for e in 0..edges.len() {
            check_cancel()?;
            let label = mesh.name_index_label(&format!("strut:{e}"));
            let loop_a = &rings[e * 2];
            let loop_b = &rings[e * 2 + 1];
            let mut selected = Vec::with_capacity(ring_segments * 2);
            for lp in [loop_a, loop_b] {
                for k in 0..lp.len() {
                    let h = mesh.find_half(lp[k], lp[(k + 1) % lp.len()]);
                    selected.push(h >> 1);
                }
            }
            let mut loop_count = 0i32;
            let br = bridge_edges_report(
                mesh,
                &selected,
                strut_segments,
                None,
                Attribution {
                    label,
                    material: 0,
                    tag: -1,
                },
                &mut loop_count,
            )
            .map_err(kernel_err_to_op)?;
            if br.inserted > 0 {
                diagnostics.push(
                    OpDiagnosticMsg::info(format!(
                        "bridge split {} edge(s) of the shorter loop to match {} vertices",
                        br.inserted, br.target_count
                    ))
                    .with_detail(json_obj(&[
                        ("counts", format!("[{},{}]", br.before_count, br.target_count)),
                        ("inserted", br.inserted.to_string()),
                    ])),
                );
            }
            strut_role.insert(label);
        }

        let input_faces = mesh.faces();
        let cage: Vec<i32> = input_faces
            .iter()
            .copied()
            .filter(|f| !existing.contains(f))
            .collect();
        let strut_role_idx = mesh.name_index_role("strut");
        for &f in &cage {
            if strut_role.contains(&mesh.f_label[f as usize]) {
                mesh.f_role[f as usize] = strut_role_idx;
            }
        }

        check_cancel()?;
        let sub_rep = subdivide_report(
            mesh,
            &cage,
            levels,
            SubdivisionScheme::CatmullClark,
            SubdivisionBoundary::EdgeAndCorner,
            f64::INFINITY,
            params.face_budget,
            params.tolerance,
        )
        .map_err(kernel_err_to_op)?;

        if sub_rep.outside_axes_mask != 0 {
            let mut axes = Vec::new();
            for (k, ch) in ['x', 'y', 'z'].iter().enumerate() {
                if (sub_rep.outside_axes_mask & (1u8 << k)) != 0 {
                    axes.push(format!("\"{ch}\""));
                }
            }
            diagnostics.push(
                OpDiagnosticMsg::warn(
                    "the subdivided surface leaves the bounds of its control cage",
                )
                .with_detail(json_obj(&[("axes", format!("[{}]", axes.join(",")))])),
            );
        }
        if sub_rep.volume_warn_kind == 1 {
            diagnostics.push(
                OpDiagnosticMsg::warn(
                    "Catmull-Clark changed no volume: every refined vertex is creased, pinned or on a boundary corner (the result equals a Simple subdivision)",
                )
                .with_detail(json_obj(&[
                    ("volumeBefore", json_f64(sub_rep.volume_before)),
                    ("volumeAfter", json_f64(sub_rep.volume_after)),
                ])),
            );
        }
        if sub_rep.folded_count > 0 {
            let sites: Vec<String> = sub_rep.folded_sites.iter().map(|&p| json_vec3(p)).collect();
            diagnostics.push(
                OpDiagnosticMsg::warn(format!(
                    "{} subdivided face(s) fold over themselves (export would reject them); add support creases where a thin smooth band meets a crease",
                    sub_rep.folded_count
                ))
                .with_detail(json_obj(&[
                    ("foldedFaces", sub_rep.folded_count.to_string()),
                    ("at", format!("[{}]", sites.join(","))),
                ])),
            );
        }
        diagnostics.push(
            OpDiagnosticMsg::info("subdivide ran on the native backend (exact)").with_detail(
                json_obj(&[
                    ("scheme", json_escape("catmullClark")),
                    ("boundary", json_escape("edgeAndCorner")),
                    ("levels", levels.to_string()),
                    ("backend", json_escape("native")),
                    ("quality", json_escape("exact")),
                ]),
            ),
        );

        let all_out = mesh.faces();
        // Canonicalize each output face's starting half-edge to its lexicographically smallest
        // vertex position, matching the compacted-snapshot contract of `subdivide.ts`.
        for &f in &all_out {
            if !existing.is_empty() && existing.contains(&f) {
                continue;
            }
            let start = mesh.f_half[f as usize];
            if start < 0 {
                continue;
            }
            let mut best = start;
            let mut best_p = mesh.position(mesh.h_vert[start as usize]);
            let mut h = mesh.h_next[start as usize];
            while h != start && h >= 0 {
                let p = mesh.position(mesh.h_vert[h as usize]);
                if p[0] < best_p[0]
                    || (p[0] == best_p[0] && (p[1] < best_p[1] || (p[1] == best_p[1] && p[2] < best_p[2])))
                {
                    best = h;
                    best_p = p;
                }
                h = mesh.h_next[h as usize];
            }
            mesh.f_half[f as usize] = best;
        }
        let output: Vec<i32> = if existing.is_empty() {
            all_out
        } else {
            all_out
                .into_iter()
                .zip(sub_rep.origin.iter().copied())
                .filter_map(|(f, orig)| {
                    let src_f = input_faces.get(orig as usize).copied();
                    src_f.is_none_or(|sf| !existing.contains(&sf)).then_some(f)
                })
                .collect()
        };

        let mut worst = 0.0f64;
        let mut stations_json: Vec<String> = Vec::new();
        for (e, &(i, j)) in edges.iter().enumerate() {
            let frame = frames[e];
            let len = length(sub(nodes[j], nodes[i]));
            let start_open = openings[i];
            let end_open = openings[j];
            let span = len - start_open - end_open;
            let from = if branches[i].len() > 1 {
                start_open + widest_cage[i]
            } else {
                3.0 * cage_at(e, 0)
            };
            let to = len
                - if branches[j].len() > 1 {
                    end_open + widest_cage[j]
                } else {
                    3.0 * cage_at(e, 1)
                };
            let mut samples = vec![from, (from + to) * 0.5, to];
            if arcs.contains_key(&i) {
                samples.push(start_open);
            }
            if arcs.contains_key(&j) {
                samples.push(len - end_open);
            }
            for s in samples {
                let t = ((s - start_open) / span).clamp(0.0, 1.0);
                let expected = end_radius(e, 0) + (end_radius(e, 1) - end_radius(e, 0)) * t;
                let radii = section_radii(
                    mesh,
                    &output,
                    add(nodes[i], scale(frame.u, s)),
                    frame.u,
                    1.6 * expected,
                );
                if radii.is_empty() {
                    continue;
                }
                let dev = radii
                    .iter()
                    .map(|&r| (r - expected).abs() / expected)
                    .fold(0.0f64, f64::max);
                worst = worst.max(dev);
                stations_json.push(json_obj(&[
                    ("edge", e.to_string()),
                    ("at", json_f64(s)),
                    ("expected", json_f64(expected)),
                    ("deviation", json_f64(dev)),
                ]));
            }
        }

        let mut worst_round = 0.0f64;
        let mut bends_json: Vec<String> = Vec::new();
        for arc in arcs.values() {
            let from_r = end_radius(arc.a, arc.end_a);
            let to_r = end_radius(arc.b, arc.end_b);
            for t in BEND_STATIONS {
                let psi = arc.angle * t;
                let expected = from_r + (to_r - from_r) * t;
                let radii = section_radii(
                    mesh,
                    &output,
                    arc_point(arc, psi),
                    arc_tangent(arc, psi),
                    1.6 * expected,
                );
                if radii.is_empty() {
                    continue;
                }
                let mean = radii.iter().sum::<f64>() / (radii.len() as f64);
                let dev = radii
                    .iter()
                    .map(|&r| (r - expected).abs() / expected)
                    .fold(0.0f64, f64::max);
                let r_min = radii.iter().copied().fold(f64::INFINITY, f64::min);
                let r_max = radii.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                let roundness = (r_max - r_min) / mean;
                worst = worst.max(dev);
                worst_round = worst_round.max(roundness);
                bends_json.push(json_obj(&[
                    ("node", arc.node.to_string()),
                    ("at", json_f64(t)),
                    ("expected", json_f64(expected)),
                    ("deviation", json_f64(dev)),
                    ("roundness", json_f64(roundness)),
                ]));
            }
        }

        let msg = format!(
            "section radius deviation at {} strut stations{}, max {:.2} %",
            stations_json.len(),
            if arcs.is_empty() {
                String::new()
            } else {
                format!(" and {} bend stations", bends_json.len())
            },
            worst * 100.0
        );
        let mut detail_fields = vec![
            ("maxDeviation", json_f64(worst)),
            ("radius", json_f64(params.radius)),
            ("stations", format!("[{}]", stations_json.join(","))),
        ];
        if !arcs.is_empty() {
            detail_fields.insert(1, ("maxRoundness", json_f64(worst_round)));
            detail_fields.push(("bends", format!("[{}]", bends_json.join(","))));
        }
        let diag = if worst <= 0.03 && worst_round <= ROUND_WARN {
            OpDiagnosticMsg::info(msg)
        } else {
            OpDiagnosticMsg::warn(msg)
        }
        .with_detail(json_obj(&detail_fields));
        diagnostics.push(diag);

        let mut report = OpReportPacket::new().with_role("subdivided", sub_rep.refined_faces as u32);
        for d in diagnostics {
            report.push_diag(d);
        }
        Ok(report)
    })();

    if build_result.is_err() {
        *mesh = backup;
    }
    build_result
}

/// Binary-packet entrypoint for `pipeNetwork`.
pub fn exec_pipe_network_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let tolerance = reader.f64()?;
    let face_budget = reader.u32()? as usize;
    let work_budget = reader.f64()?;
    let radius = reader.f64()?;

    let nodes_len = reader.u32()? as usize;
    let mut nodes = Vec::with_capacity(nodes_len);
    for _ in 0..nodes_len {
        nodes.push(reader.vec3()?);
    }

    let edges_len = reader.u32()? as usize;
    let mut edges = Vec::with_capacity(edges_len);
    for _ in 0..edges_len {
        let a = reader.f64()?;
        let b = reader.f64()?;
        edges.push((a, b));
    }

    let node_radius = if reader.bool()? {
        Some(reader.vec_f64()?)
    } else {
        None
    };

    let edge_radius = if reader.bool()? {
        let len = reader.u32()? as usize;
        let mut list = Vec::with_capacity(len);
        for _ in 0..len {
            let kind = reader.u8()?;
            match kind {
                0 => list.push(EdgeRadiusSpec::Single(reader.f64()?)),
                1 => {
                    let r0 = reader.f64()?;
                    let r1 = reader.f64()?;
                    list.push(EdgeRadiusSpec::Pair(r0, r1));
                }
                _ => list.push(EdgeRadiusSpec::Invalid),
            }
        }
        Some(list)
    } else {
        None
    };

    let ring_segments = reader.opt_f64()?;
    let strut_segments = reader.opt_f64()?;
    let levels = reader.opt_f64()?;

    let weld = if reader.bool()? {
        let weld_radius = reader.f64()?;
        let weld_segments = reader.opt_f64()?;
        let weld_end = reader.opt_string()?;
        let strip_snap = reader.bool()?;
        Some(PipeWeldOptions {
            radius: weld_radius,
            segments: weld_segments,
            end: weld_end,
            strip_snap,
        })
    } else {
        None
    };

    let bend = if reader.bool()? {
        let bend_radius = reader.f64()?;
        let bend_segments = reader.opt_f64()?;
        let bend_nodes = if reader.bool()? {
            Some(reader.vec_f64()?)
        } else {
            None
        };
        Some(PipeBendOptions {
            radius: bend_radius,
            segments: bend_segments,
            nodes: bend_nodes,
        })
    } else {
        None
    };

    let params = PipeNetworkParams {
        tolerance,
        face_budget,
        work_budget,
        radius,
        nodes,
        edges,
        node_radius,
        edge_radius,
        ring_segments,
        strut_segments,
        levels,
        weld,
        bend,
    };
    pipe_network(mesh, &params)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::{is_closed, volume_about};

    fn tee_params() -> PipeNetworkParams {
        PipeNetworkParams {
            tolerance: 1e-5,
            face_budget: 100_000,
            work_budget: 200_000_000.0,
            radius: 0.05,
            nodes: vec![
                [0.0, 0.0, 0.0],
                [0.5, 0.0, 0.0],
                [-0.5, 0.0, 0.0],
                [0.0, 0.5, 0.0],
            ],
            edges: vec![(0.0, 1.0), (0.0, 2.0), (0.0, 3.0)],
            node_radius: None,
            edge_radius: None,
            ring_segments: None,
            strut_segments: None,
            levels: None,
            weld: None,
            bend: None,
        }
    }

    #[test]
    fn soft_tee_is_all_quad_watertight_with_labels_and_roles() {
        let mut mesh = EditMesh::new();
        let rep = pipe_network(&mut mesh, &tee_params()).expect("tee builds");
        assert!(is_closed(&mesh));
        assert!(volume_about(&mesh, [0.0; 3]) > 0.0);
        assert!(mesh
            .faces()
            .into_iter()
            .all(|f| mesh.f_len[f as usize] == 4));
        let roles: HashSet<&str> = mesh
            .faces()
            .into_iter()
            .map(|f| mesh.role_names[mesh.f_role[f as usize] as usize].as_str())
            .collect();
        assert_eq!(roles, HashSet::from(["node", "strut", "cap"]));
        assert!(rep.roles.iter().any(|(k, v)| k == "subdivided" && *v > 0));
    }

    #[test]
    fn bend_90_elbow_labels_bend_role_and_builds_watertight() {
        let mut mesh = EditMesh::new();
        let params = PipeNetworkParams {
            tolerance: 1e-5,
            face_budget: 100_000,
            work_budget: 200_000_000.0,
            radius: 0.05,
            nodes: vec![[0.0, 0.0, 0.0], [0.5, 0.0, 0.0], [0.5, 0.5, 0.0]],
            edges: vec![(0.0, 1.0), (1.0, 2.0)],
            node_radius: None,
            edge_radius: None,
            ring_segments: None,
            strut_segments: None,
            levels: None,
            weld: None,
            bend: Some(PipeBendOptions {
                radius: 0.15,
                segments: None,
                nodes: None,
            }),
        };
        let rep = pipe_network(&mut mesh, &params).expect("90-deg elbow builds");
        assert!(is_closed(&mesh));
        let bend_faces = mesh
            .faces()
            .into_iter()
            .filter(|&f| mesh.role_names[mesh.f_role[f as usize] as usize] == "bend")
            .count();
        assert_eq!(bend_faces, 6 * 8 * 4);
        assert!(rep
            .diagnostics
            .iter()
            .any(|d| d.message.contains("bend stations")));
    }

    #[test]
    fn refuses_narrow_branch_angle_and_leaves_mesh_empty() {
        let mut mesh = EditMesh::new();
        let params = PipeNetworkParams {
            tolerance: 1e-5,
            face_budget: 100_000,
            work_budget: 200_000_000.0,
            radius: 0.05,
            nodes: vec![[0.0, 0.0, 0.0], [0.5, 0.0, 0.0], [0.5, 0.1, 0.0]],
            edges: vec![(0.0, 1.0), (0.0, 2.0)],
            node_radius: None,
            edge_radius: None,
            ring_segments: None,
            strut_segments: None,
            levels: None,
            weld: None,
            bend: None,
        };
        let err = pipe_network(&mut mesh, &params).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"reason\":\"branch-angle\""));
        assert_eq!(mesh.face_count(), 0);
    }

    #[test]
    fn packet_round_trip_decodes_and_builds_tee() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&1e-5f64.to_le_bytes());
        buf.extend_from_slice(&100_000u32.to_le_bytes());
        buf.extend_from_slice(&200_000_000.0f64.to_le_bytes());
        buf.extend_from_slice(&0.05f64.to_le_bytes());
        let nodes = [
            [0.0f64, 0.0, 0.0],
            [0.5, 0.0, 0.0],
            [-0.5, 0.0, 0.0],
            [0.0, 0.5, 0.0],
        ];
        buf.extend_from_slice(&(nodes.len() as u32).to_le_bytes());
        for p in nodes {
            for c in p {
                buf.extend_from_slice(&c.to_le_bytes());
            }
        }
        let edges = [(0.0f64, 1.0f64), (0.0, 2.0), (0.0, 3.0)];
        buf.extend_from_slice(&(edges.len() as u32).to_le_bytes());
        for (a, b) in edges {
            buf.extend_from_slice(&a.to_le_bytes());
            buf.extend_from_slice(&b.to_le_bytes());
        }
        buf.push(0); // has_node_radius = false
        buf.push(0); // has_edge_radius = false
        buf.push(0); // ring_segments = None
        buf.push(0); // strut_segments = None
        buf.push(0); // levels = None
        buf.push(0); // has_weld = false
        buf.push(0); // has_bend = false

        let mut mesh = EditMesh::new();
        let mut reader = BinReader::new(&buf);
        let rep = exec_pipe_network_packet(&mut mesh, &mut reader).expect("packet builds tee");
        assert_eq!(reader.remaining(), 0);
        assert!(is_closed(&mesh));
        assert!(rep.roles.iter().any(|(k, v)| k == "subdivided" && *v > 0));
    }
}
