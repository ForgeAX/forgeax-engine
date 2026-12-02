//! Circular elbows at degree-two nodes of a pipe network (`pipe_bend`).
//!
//! Direct Rust port of `packages/modeling/src/pipe-bend.ts`, using deterministic
//! `mesh::dmath` transcendentals (`sin`, `cos`, `atan2`) for bit-exact parity.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::mesh::dmath::{atan2, cos, sin};
use crate::mesh::geom::{add, cross, dot, length, normalize, scale, sub, Vec3};
use crate::mesh::EditMesh;
use crate::ops::packet::{json_f64, OpError};
use crate::ops::pipe_weld::{invalid, kernel_err_to_op, refuse};

/// Circular elbows at the degree-two nodes of a pipe network.
#[derive(Debug, Clone)]
pub struct PipeBendOptions {
    /// Centreline bend radius (meters); at least 1.25 times the larger tube radius at the node.
    pub radius: f64,
    /// Cage rows around one elbow (1 to 64); default one row per 15 degrees of turn
    /// (more when a chord sags over 3% of the tube radius), at least two.
    pub segments: Option<f64>,
    /// Degree-two nodes to bend; default every one that turns by more than 2 degrees.
    pub nodes: Option<Vec<f64>>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct BendBranch {
    pub edge: usize,
    pub dir: Vec3,
}

#[derive(Debug, Clone)]
pub(crate) struct BendArc {
    pub node: usize,
    pub a: usize,
    pub b: usize,
    pub end_a: usize,
    pub end_b: usize,
    pub tangent: f64,
    pub angle: f64,
    pub cos: f64,
    pub sin: f64,
    pub axis: Vec3,
    pub t_in: Vec3,
    pub start: Vec3,
    pub to_centre: Vec3,
    pub radius: f64,
    pub rows: usize,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct FrameBasis {
    pub u: Vec3,
    pub e1: Vec3,
    pub e2: Vec3,
}

#[allow(dead_code)]
pub(crate) struct ArcRings {
    pub rings: Vec<Vec<i32>>,
    pub faces: Vec<i32>,
}

const MIN_RATIO: f64 = 1.25;
const MIN_TURN_COS: f64 = 0.99939;
const ROW_ANGLE: f64 = std::f64::consts::PI / 12.0;
const MAX_ROWS: usize = 64;
const MAX_ROW_TURN: f64 = std::f64::consts::PI / 6.0;
const SAG_FRACTION: f64 = 0.03;
const MIN_SIN: f64 = 2e-3;
const LOOP_COS: f64 = 1.0 - 1e-9;
const REACH: usize = 4;

#[inline]
fn rotate(v: Vec3, axis: Vec3, c: f64, s: f64) -> Vec3 {
    add(
        add(scale(v, c), scale(cross(axis, v), s)),
        scale(axis, dot(axis, v) * (1.0 - c)),
    )
}

fn default_rows(angle: f64, radius: f64, tube: f64) -> usize {
    let sag_step = ((8.0 * SAG_FRACTION * tube) / radius).sqrt();
    let step = ROW_ANGLE.min(sag_step);
    let rows = (angle / step - 1e-9).ceil() as isize;
    (rows.max(2) as usize).min(MAX_ROWS)
}

pub(crate) fn read_bend<FEnd, FTube>(
    bend: &PipeBendOptions,
    nodes: &[Vec3],
    branches: &[Vec<BendBranch>],
    end_of: FEnd,
    tube_at: FTube,
) -> Result<BTreeMap<usize, BendArc>, OpError>
where
    FEnd: Fn(usize, usize) -> usize,
    FTube: Fn(usize, usize) -> f64,
{
    if !bend.radius.is_finite() || !(bend.radius > 0.0) {
        return Err(invalid(
            "bend.radius is a finite number greater than 0",
            &[("radius", json_f64(bend.radius))],
        ));
    }
    let rows_option: Option<usize> = match bend.segments {
        None => None,
        Some(s) => {
            if !s.is_finite() || s.fract() != 0.0 || s < 1.0 || s > (MAX_ROWS as f64) {
                return Err(invalid(
                    &format!("bend.segments is an integer from 1 to {MAX_ROWS}"),
                    &[("segments", json_f64(s))],
                ));
            }
            Some(s as usize)
        }
    };
    let wanted: Option<HashSet<usize>> = match &bend.nodes {
        None => None,
        Some(picked) => {
            let mut set = HashSet::with_capacity(picked.len());
            for &nf in picked {
                if !nf.is_finite()
                    || nf.fract() != 0.0
                    || nf < 0.0
                    || (nf as usize) >= nodes.len()
                {
                    return Err(invalid(
                        "bend.nodes lists node indices",
                        &[
                            ("node", json_f64(nf)),
                            ("nodes", nodes.len().to_string()),
                        ],
                    ));
                }
                let n = nf as usize;
                if branches[n].len() != 2 {
                    return Err(invalid(
                        "a bend node joins exactly two struts",
                        &[
                            ("node", n.to_string()),
                            ("degree", branches[n].len().to_string()),
                        ],
                    ));
                }
                set.insert(n);
            }
            Some(set)
        }
    };

    let mut arcs = BTreeMap::new();
    for (n, list) in branches.iter().enumerate() {
        if list.len() != 2 {
            continue;
        }
        if let Some(ref w) = wanted {
            if !w.contains(&n) {
                continue;
            }
        }
        let first = list[0];
        let second = list[1];
        let t_in = scale(first.dir, -1.0);
        let t_out = second.dir;
        let c = dot(t_in, t_out);
        if wanted.is_none() && c > MIN_TURN_COS {
            continue;
        }
        let s = length(cross(t_in, t_out));
        if !(s > MIN_SIN) {
            return Err(refuse(
                "a bend node turns the path",
                "bend-straight",
                &[("node", n.to_string())],
                Some("drop the node from bend.nodes; a straight node has no elbow"),
            ));
        }
        let end_a = end_of(first.edge, n);
        let end_b = end_of(second.edge, n);
        let tube = tube_at(first.edge, end_a).max(tube_at(second.edge, end_b));
        if !(bend.radius >= MIN_RATIO * tube) {
            return Err(refuse(
                "the bend radius is at least 1.25 times the tube radius",
                "bend-radius",
                &[
                    ("node", n.to_string()),
                    ("radius", json_f64(bend.radius)),
                    ("tube", json_f64(tube)),
                    ("minimum", json_f64(MIN_RATIO * tube)),
                ],
                Some(
                    "raise bend.radius or lower the tube radius; the inner wall of a tighter elbow folds",
                ),
            ));
        }
        let angle = atan2(s, c);
        let min_rows = ((angle / MAX_ROW_TURN - 1e-9).ceil() as isize).max(1) as usize;
        if let Some(seg) = rows_option {
            if seg < min_rows {
                return Err(refuse(
                    "bend.segments gives at most 30 degrees of turn per row",
                    "bend-segments",
                    &[
                        ("node", n.to_string()),
                        ("segments", seg.to_string()),
                        ("minimum", min_rows.to_string()),
                    ],
                    Some(&format!(
                        "raise bend.segments to at least {min_rows} or omit it for the default"
                    )),
                ));
            }
        }
        let tangent = (bend.radius * s) / (1.0 + c);
        let inward = normalize(sub(t_out, scale(t_in, c)));
        let start = sub(nodes[n], scale(t_in, tangent));
        arcs.insert(
            n,
            BendArc {
                node: n,
                a: first.edge,
                b: second.edge,
                end_a,
                end_b,
                tangent,
                angle,
                cos: c,
                sin: s,
                axis: normalize(cross(t_in, t_out)),
                t_in,
                start,
                to_centre: inward,
                radius: bend.radius,
                rows: rows_option.unwrap_or_else(|| default_rows(angle, bend.radius, tube)),
            },
        );
    }
    Ok(arcs)
}

/// Carries each strut's section frame across its elbows so both ends of an elbow share one
/// ring correspondence; a closed chain of elbows whose frame does not return is refused.
pub(crate) fn carry_frames(
    frames: &mut [FrameBasis],
    arcs: &BTreeMap<usize, BendArc>,
) -> Result<(), OpError> {
    let mut by_edge: HashMap<usize, Vec<&BendArc>> = HashMap::new();
    for arc in arcs.values() {
        by_edge.entry(arc.a).or_default().push(arc);
        by_edge.entry(arc.b).or_default().push(arc);
    }
    let mut done: HashSet<usize> = HashSet::new();
    for root in 0..frames.len() {
        if done.contains(&root) || !by_edge.contains_key(&root) {
            continue;
        }
        done.insert(root);
        let mut stack = vec![root];
        while let Some(e) = stack.pop() {
            if let Some(list) = by_edge.get(&e) {
                for &arc in list {
                    let forward = arc.a == e;
                    let other = if forward { arc.b } else { arc.a };
                    let from = frames[e];
                    let sgn = if forward { 1.0 } else { -1.0 };
                    let e1 = rotate(from.e1, arc.axis, arc.cos, sgn * arc.sin);
                    let e2 = rotate(from.e2, arc.axis, arc.cos, sgn * arc.sin);
                    if done.contains(&other) {
                        let target = frames[other];
                        if !(dot(e1, target.e1) > LOOP_COS && dot(e2, target.e2) > LOOP_COS) {
                            return Err(refuse(
                                "a closed chain of elbows returns to its starting section frame",
                                "bend-loop",
                                &[
                                    ("node", arc.node.to_string()),
                                    ("edge", other.to_string()),
                                ],
                                Some(
                                    "open the loop at a node that is not bent, or make it planar",
                                ),
                            ));
                        }
                        continue;
                    }
                    frames[other].e1 = e1;
                    frames[other].e2 = e2;
                    done.insert(other);
                    stack.push(other);
                }
            }
        }
    }
    Ok(())
}

#[inline]
pub(crate) fn arc_point(arc: &BendArc, psi: f64) -> Vec3 {
    let centre = add(arc.start, scale(arc.to_centre, arc.radius));
    add(
        centre,
        add(
            scale(arc.to_centre, -arc.radius * cos(psi)),
            scale(arc.t_in, arc.radius * sin(psi)),
        ),
    )
}

#[inline]
pub(crate) fn arc_tangent(arc: &BendArc, psi: f64) -> Vec3 {
    add(scale(arc.t_in, cos(psi)), scale(arc.to_centre, sin(psi)))
}

/// Original-row positions of a row sequence after `levels` cubic B-spline refinements.
fn refine_rows(seq: &[f64], levels: u32) -> Vec<f64> {
    let mut q = seq.to_vec();
    for _ in 0..levels {
        let len = q.len();
        let mut next = Vec::with_capacity(len * 2);
        for j in 0..len {
            let here = q[j];
            let prev = if j > 0 {
                q[j - 1]
            } else {
                2.0 * here - q[j + 1]
            };
            let after = if j + 1 < len {
                q[j + 1]
            } else {
                2.0 * here - prev
            };
            next.push((prev + 6.0 * here + after) / 8.0);
            next.push((here + after) / 2.0);
        }
        next.pop();
        q = next;
    }
    let stride = 1usize << levels;
    (0..seq.len()).map(|j| q[j * stride]).collect()
}

/// Cage rows (end rows included) whose refined original-row positions equal `ideal`.
fn solve_rows(
    ideal: &[Vec3],
    levels: u32,
    before: &[Vec3],
    after: &[Vec3],
) -> Option<Vec<Vec3>> {
    let count = ideal.len();
    if count <= 2 {
        return Some(ideal.to_vec());
    }
    let n = count - 2;
    let total = count + 2 * REACH;
    let mut cols: Vec<Vec<f64>> = Vec::with_capacity(n);
    for j in 1..=n {
        let mut unit = vec![0.0; total];
        unit[REACH + j] = 1.0;
        let refined = refine_rows(&unit, levels);
        cols.push(refined[REACH + 1..REACH + 1 + n].to_vec());
    }
    let mut mat: Vec<Vec<f64>> = Vec::with_capacity(n);
    for i in 0..n {
        let mut row = Vec::with_capacity(2 * n);
        for col in &cols {
            row.push(col[i]);
        }
        for k in 0..n {
            row.push(if k == i { 1.0 } else { 0.0 });
        }
        mat.push(row);
    }
    for c in 0..n {
        let mut pivot = c;
        for r in (c + 1)..n {
            if mat[r][c].abs() > mat[pivot][c].abs() {
                pivot = r;
            }
        }
        let d = mat[pivot][c];
        if !(d.abs() > 1e-9) {
            return None;
        }
        mat.swap(c, pivot);
        for k in 0..(2 * n) {
            mat[c][k] /= d;
        }
        let pivot_row = mat[c].clone();
        for (r, target) in mat.iter_mut().enumerate() {
            if r == c {
                continue;
            }
            let f = target[c];
            for k in 0..(2 * n) {
                target[k] -= f * pivot_row[k];
            }
        }
    }
    let mut rhs = [Vec::with_capacity(n), Vec::with_capacity(n), Vec::with_capacity(n)];
    for d in 0..3 {
        let mut seq = vec![0.0; total];
        for j in 0..REACH {
            seq[j] = before[REACH - 1 - j][d];
            seq[REACH + count + j] = after[j][d];
        }
        seq[REACH] = ideal[0][d];
        seq[REACH + count - 1] = ideal[count - 1][d];
        let fixed = refine_rows(&seq, levels);
        for i in 0..n {
            rhs[d].push(ideal[i + 1][d] - fixed[REACH + 1 + i]);
        }
    }
    let mut out = Vec::with_capacity(count);
    out.push(ideal[0]);
    for i in 0..n {
        let inv = &mat[i][n..2 * n];
        let mut pt = [0.0; 3];
        for d in 0..3 {
            let mut sum = 0.0;
            for (k, &w) in inv.iter().enumerate() {
                sum += w * rhs[d][k];
            }
            pt[d] = sum;
        }
        out.push(pt);
    }
    out.push(ideal[count - 1]);
    Some(out)
}

fn cage_point(
    arc: &BendArc,
    frame: FrameBasis,
    cage_a: f64,
    cage_b: f64,
    i: usize,
    k: usize,
    m: usize,
) -> Vec3 {
    let psi = (arc.angle * (i as f64)) / (arc.rows as f64);
    let c = cos(psi);
    let s = sin(psi);
    let radius = cage_a + ((cage_b - cage_a) * (i as f64)) / (arc.rows as f64);
    let theta = (2.0 * std::f64::consts::PI * (k as f64)) / (m as f64);
    let e1 = rotate(frame.e1, arc.axis, c, s);
    let e2 = rotate(frame.e2, arc.axis, c, s);
    add(
        arc_point(arc, psi),
        add(
            scale(e1, radius * cos(theta)),
            scale(e2, radius * sin(theta)),
        ),
    )
}

/// Quad rows of one elbow between the two end rings. Faces face away from the centreline.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_arc(
    mesh: &mut EditMesh,
    arc: &BendArc,
    ring_a: &[i32],
    ring_b: &[i32],
    frame: FrameBasis,
    cage_a: f64,
    cage_b: f64,
    levels: u32,
    step_a: f64,
    step_b: f64,
    new_vertices: &mut Vec<i32>,
) -> Result<ArcRings, OpError> {
    let m = ring_a.len();
    let t_out = arc_tangent(arc, arc.angle);
    let mut solved: Vec<Vec<Vec3>> = Vec::with_capacity(m);
    for k in 0..m {
        let mut pts = Vec::with_capacity(arc.rows + 1);
        for i in 0..=arc.rows {
            if i == 0 {
                pts.push(mesh.position(ring_a[k]));
            } else if i == arc.rows {
                pts.push(mesh.position(ring_b[k]));
            } else {
                pts.push(cage_point(arc, frame, cage_a, cage_b, i, k, m));
            }
        }
        let first = pts[0];
        let last = pts[arc.rows];
        let before: Vec<Vec3> = (0..REACH)
            .map(|j| sub(first, scale(arc.t_in, step_a * ((REACH - j) as f64))))
            .collect();
        let beyond: Vec<Vec3> = (0..REACH)
            .map(|j| add(last, scale(t_out, step_b * ((j + 1) as f64))))
            .collect();
        let row = solve_rows(&pts, levels, &before, &beyond).unwrap_or(pts);
        solved.push(row);
    }

    let mut rings: Vec<Vec<i32>> = Vec::with_capacity(arc.rows + 1);
    for i in 0..=arc.rows {
        if i == 0 || i == arc.rows {
            let ring = if i == 0 { ring_a } else { ring_b };
            for (k, &vid) in ring.iter().enumerate() {
                let q = solved[k][i];
                mesh.set_position(vid, q[0], q[1], q[2]);
            }
            rings.push(ring.to_vec());
            continue;
        }
        let mut ids = Vec::with_capacity(m);
        for row in solved.iter().take(m) {
            let q = row[i];
            let v = mesh.add_vertex(q[0], q[1], q[2]).map_err(kernel_err_to_op)?;
            new_vertices.push(v);
            ids.push(v);
        }
        rings.push(ids);
    }

    let quad = |i: usize, k: usize| -> [i32; 4] {
        let next = (k + 1) % m;
        [rings[i][k], rings[i][next], rings[i + 1][next], rings[i + 1][k]]
    };
    let probe_ids = quad(0, 0);
    let probe = [
        mesh.position(probe_ids[0]),
        mesh.position(probe_ids[1]),
        mesh.position(probe_ids[2]),
        mesh.position(probe_ids[3]),
    ];
    let normal = cross(sub(probe[1], probe[0]), sub(probe[3], probe[0]));
    let mid = scale(
        add(add(probe[0], probe[1]), add(probe[2], probe[3])),
        0.25,
    );
    let outward = dot(
        normal,
        sub(mid, arc_point(arc, arc.angle / (2.0 * (arc.rows as f64)))),
    ) > 0.0;

    let mut faces = Vec::with_capacity(arc.rows * m);
    for i in 0..arc.rows {
        for k in 0..m {
            let mut lp = quad(i, k);
            if !outward {
                lp.reverse();
            }
            let f = mesh.add_face(&lp, 0).map_err(kernel_err_to_op)?;
            faces.push(f);
        }
    }
    Ok(ArcRings { rings, faces })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_bend_plans_90_degree_elbow_and_rejects_tight_radius() {
        let nodes = vec![[0.0, 0.0, 0.0], [0.5, 0.0, 0.0], [0.5, 0.5, 0.0]];
        let branches = vec![
            vec![BendBranch { edge: 0, dir: [1.0, 0.0, 0.0] }],
            vec![
                BendBranch { edge: 0, dir: [-1.0, 0.0, 0.0] },
                BendBranch { edge: 1, dir: [0.0, 1.0, 0.0] },
            ],
            vec![BendBranch { edge: 1, dir: [0.0, -1.0, 0.0] }],
        ];
        let opts = PipeBendOptions {
            radius: 0.15,
            segments: None,
            nodes: None,
        };
        let arcs = read_bend(&opts, &nodes, &branches, |e, n| usize::from(e != n), |_, _| 0.05)
            .expect("90-degree bend plans cleanly");
        assert_eq!(arcs.len(), 1);
        let arc = &arcs[&1];
        assert_eq!(arc.rows, 6);
        assert!((arc.tangent - 0.15).abs() < 1e-12);

        let tight = PipeBendOptions {
            radius: 0.06,
            segments: None,
            nodes: None,
        };
        let err = read_bend(&tight, &nodes, &branches, |e, n| usize::from(e != n), |_, _| 0.05)
            .unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"reason\":\"bend-radius\""));
    }

    #[test]
    fn carry_frames_rejects_skew_closed_loop() {
        let nodes = vec![
            [0.0, 0.0, 0.0],
            [0.6, 0.0, 0.0],
            [0.6, 0.6, 0.1],
            [0.0, 0.6, 0.45],
        ];
        let edges = [(0usize, 1usize), (1, 2), (2, 3), (3, 0)];
        let mut branches = vec![Vec::new(); 4];
        let mut frames = Vec::new();
        for (e, &(i, j)) in edges.iter().enumerate() {
            let u = normalize(sub(nodes[j], nodes[i]));
            branches[i].push(BendBranch { edge: e, dir: u });
            branches[j].push(BendBranch { edge: e, dir: scale(u, -1.0) });
            let lead = if u[0].abs() <= u[1].abs() && u[0].abs() <= u[2].abs() {
                0
            } else if u[1].abs() <= u[2].abs() {
                1
            } else {
                2
            };
            let mut r = [0.0; 3];
            r[lead] = 1.0;
            let e1 = normalize(cross(u, r));
            frames.push(FrameBasis { u, e1, e2: cross(u, e1) });
        }
        let opts = PipeBendOptions {
            radius: 0.15,
            segments: None,
            nodes: None,
        };
        let arcs = read_bend(
            &opts,
            &nodes,
            &branches,
            |e, n| if edges[e].0 == n { 0 } else { 1 },
            |_, _| 0.05,
        )
        .unwrap();
        let err = carry_frames(&mut frames, &arcs).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"reason\":\"bend-loop\""));
    }
}
