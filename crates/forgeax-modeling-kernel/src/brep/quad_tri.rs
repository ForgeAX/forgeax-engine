//! Structured multi-patch planar quad layouts: triangles (3-patch centre split), convex hexagons
//! (1-patch run split or 3-patch centre split), and rounded rectangles (core + 4 strips + 4 corner
//! splits), matching `@forgeax/engine-modeling`'s `src/brep/quad-tri.ts`.

use std::collections::BTreeMap;

use crate::brep::faces::face_loops;
use crate::brep::quad_rect::analyze_rect;
use crate::brep::types::{BrepShape, Curve, Surface};
use crate::brep::vec::{add3, cross3, dist3, dot3, len3, scale3, sub3, unit3, P3};

/// Minimal vertex query and creation host used by [`sample_line`], [`patch_quads`],
/// and [`split_triangle`].
pub trait PatchHost {
    fn position(&self, id: i32) -> P3;
    fn vertex(&mut self, p: P3) -> i32;
}

/// Host for triangle and hexagon structured planar layouts ([`tri_quads`], [`hex_quads`]).
pub trait TriHost: PatchHost {
    fn shape(&self) -> &BrepShape;
    fn edge_samples(&mut self, edge: usize) -> Result<Vec<i32>, String>;
}

/// Host for rounded-rectangle structured planar layouts ([`round_rect_quads`]).
pub trait RoundHost: TriHost {
    fn size(&self) -> f64;
}

/// Four straight sides and four corners (chamfered or circular-arc) of a planar rounded rectangle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoundRect {
    pub sides: [Vec<usize>; 4],
    pub corners: [Vec<usize>; 4],
}

const AXIS_TOL: f64 = 1e-9;
const STRAIGHT_TOL: f64 = 1e-6;
const MAX_WIDTH: usize = 160;

#[inline]
fn js_round(x: f64) -> f64 {
    if x >= 0.0 {
        x.round()
    } else if x.fract() == -0.5 {
        x.ceil()
    } else {
        x.round()
    }
}

#[inline]
fn coedge_endpoints(shape: &BrepShape, c: usize) -> (P3, P3) {
    let co = &shape.coedges[c];
    let e = &shape.edges[co.edge];
    (
        shape.vertices[if co.reversed { e.v1 } else { e.v0 }].p,
        shape.vertices[if co.reversed { e.v0 } else { e.v1 }].p,
    )
}

#[inline]
fn is_line_coedge(shape: &BrepShape, c: usize) -> bool {
    let co = &shape.coedges[c];
    shape
        .edges
        .get(co.edge)
        .and_then(|e| e.curve_index())
        .and_then(|ci| shape.curves.get(ci))
        .is_some_and(|curve| matches!(curve, Curve::Line { .. }))
}

fn sample_loop_edges<H: TriHost>(host: &mut H, outer: &[usize]) -> Result<Vec<Vec<i32>>, String> {
    let mut seq = Vec::with_capacity(outer.len());
    for &c in outer {
        let (edge, reversed) = {
            let co = &host.shape().coedges[c];
            (co.edge, co.reversed)
        };
        let mut sampled = host.edge_samples(edge)?;
        if reversed {
            sampled.reverse();
        }
        seq.push(sampled);
    }
    Ok(seq)
}

/// Sample ids of the straight run from sample `a` to sample `b` in `m` steps, minting new vertices between.
pub fn sample_line<H: PatchHost>(host: &mut H, a: i32, b: i32, m: usize) -> Vec<i32> {
    let pa = host.position(a);
    let pb = host.position(b);
    let mut out = Vec::with_capacity(m + 1);
    out.push(a);
    for k in 1..m {
        out.push(host.vertex(add3(
            pa,
            scale3(sub3(pb, pa), (k as f64) / (m as f64)),
        )));
    }
    out.push(b);
    out
}

/// Emit a rectangular lattice in column order, keeping only the last column of vertex ids.
pub fn quad_lattice<F: FnMut(usize, usize) -> i32>(
    nu: usize,
    nv: usize,
    mut vertex: F,
) -> Vec<[i32; 4]> {
    let mut quads = Vec::with_capacity(nu * nv);
    let mut column = Vec::with_capacity(nv + 1);
    for j in 0..=nv {
        column.push(vertex(0, j));
    }
    for i in 1..=nu {
        let mut left = column[0];
        let mut right = vertex(i, 0);
        column[0] = right;
        for j in 1..=nv {
            let next_left = column[j];
            let next_right = vertex(i, j);
            quads.push([left, right, next_right, next_left]);
            column[j] = next_right;
            left = next_left;
            right = next_right;
        }
    }
    quads
}

/// Transfinite Coons four-sided quad patch sharing its corner samples.
pub fn patch_quads<H: PatchHost>(
    host: &mut H,
    bottom: &[i32],
    right: &[i32],
    top: &[i32],
    left: &[i32],
) -> Result<Vec<[i32; 4]>, String> {
    if bottom.is_empty() || right.is_empty() || top.is_empty() || left.is_empty() {
        return Err("tri-patch-mismatch".to_string());
    }
    let nu = bottom.len() - 1;
    let nv = right.len() - 1;
    if top.len() - 1 != nu || left.len() - 1 != nv {
        return Err("tri-patch-mismatch".to_string());
    }
    let corner = [
        host.position(bottom[0]),
        host.position(bottom[nu]),
        host.position(right[nv]),
        host.position(left[nv]),
    ];
    Ok(quad_lattice(nu, nv, |i, j| {
        if j == 0 {
            return bottom[i];
        }
        if j == nv {
            return top[i];
        }
        if i == 0 {
            return left[j];
        }
        if i == nu {
            return right[j];
        }
        let u = (i as f64) / (nu as f64);
        let v = (j as f64) / (nv as f64);
        let blend = add3(
            add3(
                scale3(host.position(bottom[i]), 1.0 - v),
                scale3(host.position(top[i]), v),
            ),
            add3(
                scale3(host.position(left[j]), 1.0 - u),
                scale3(host.position(right[j]), u),
            ),
        );
        let bil = add3(
            add3(
                scale3(corner[0], (1.0 - u) * (1.0 - v)),
                scale3(corner[1], u * (1.0 - v)),
            ),
            add3(
                scale3(corner[2], u * v),
                scale3(corner[3], (1.0 - u) * v),
            ),
        );
        host.vertex(sub3(blend, bil))
    }))
}

// ---- triangles ----------------------------------------------------------------------

fn planar_line_polygon(shape: &BrepShape, f: usize, sides: usize) -> Option<Vec<usize>> {
    let face = shape.faces.get(f)?;
    if !matches!(shape.surfaces.get(face.surface)?, Surface::Plane { .. }) {
        return None;
    }
    let loops = face_loops(shape, f);
    if loops.outer.len() != sides || !loops.holes.is_empty() {
        return None;
    }
    if !loops.outer.iter().all(|&c| is_line_coedge(shape, c)) {
        return None;
    }
    Some(loops.outer.iter().map(|&c| shape.coedges[c].edge).collect())
}

/// Edge floors that give every straight planar triangle counts the centre split can use;
/// empty when all fit.
pub fn tri_raises(
    shape: &BrepShape,
    counts: &BTreeMap<usize, usize>,
) -> BTreeMap<usize, usize> {
    let mut raises = BTreeMap::new();
    for f in 0..shape.faces.len() {
        let Some(edges) = planar_line_polygon(shape, f, 3) else {
            continue;
        };
        let mut n = [0usize; 3];
        for i in 0..3 {
            n[i] = raises
                .get(&edges[i])
                .or_else(|| counts.get(&edges[i]))
                .copied()
                .unwrap_or(0);
        }
        if n.contains(&0) {
            continue;
        }
        for _guard in 0..64 {
            let mut order = [(n[0], 0usize), (n[1], 1), (n[2], 2)];
            order.sort_by_key(|p| p.0);
            let [lo, mid, hi] = order;
            if hi.0 + 2 <= lo.0 + mid.0 {
                break;
            }
            n[lo.1] = lo.0 + 2;
            raises.insert(edges[lo.1], n[lo.1]);
        }
    }
    raises
}

/// Quads of one triangle face wound with its outline, or an error when its counts do not fit the split.
pub fn tri_quads<H: TriHost>(host: &mut H, f: usize) -> Result<Vec<[i32; 4]>, String> {
    if planar_line_polygon(host.shape(), f, 3).is_none() {
        return Err("tri-shape".to_string());
    }
    let outer = face_loops(host.shape(), f).outer;
    let seq = sample_loop_edges(host, &outer)?;
    split_triangle(host, &[&seq[0], &seq[1], &seq[2]])
}

/// Quads of a triangle whose three sides are sample id runs `seq[k]` joined end to start.
pub fn split_triangle<H: PatchHost>(
    host: &mut H,
    seq: &[&[i32]; 3],
) -> Result<Vec<[i32; 4]>, String> {
    if seq[0].is_empty() || seq[1].is_empty() || seq[2].is_empty() {
        return Err("tri-inequality".to_string());
    }
    let n = [seq[0].len() - 1, seq[1].len() - 1, seq[2].len() - 1];
    if (n[0] + n[1] + n[2]) % 2 != 0 {
        return Err("tri-odd".to_string());
    }
    let mut y = [0usize; 3];
    for k in 0..3 {
        let num = (n[(k + 1) % 3] as isize) + (n[(k + 2) % 3] as isize) - (n[k] as isize);
        if num < 2 {
            return Err("tri-inequality".to_string());
        }
        y[k] = (num / 2) as usize;
    }
    let mid = [seq[0][y[2]], seq[1][y[0]], seq[2][y[1]]];
    let centre = host.vertex(scale3(
        add3(
            add3(host.position(mid[0]), host.position(mid[1])),
            host.position(mid[2]),
        ),
        1.0 / 3.0,
    ));
    let spokes = [
        sample_line(host, mid[0], centre, y[0]),
        sample_line(host, mid[1], centre, y[1]),
        sample_line(host, mid[2], centre, y[2]),
    ];
    let mut quads = Vec::new();
    for k in 0..3 {
        let prev = (k + 2) % 3;
        let left_rev: Vec<i32> = seq[prev][y[(prev + 2) % 3]..]
            .iter()
            .copied()
            .rev()
            .collect();
        let patch = patch_quads(
            host,
            &seq[k][..=y[prev]],
            &spokes[k],
            &spokes[prev],
            &left_rev,
        )?;
        quads.extend(patch);
    }
    Ok(quads)
}

// ---- convex planar hexagons ---------------------------------------------------------

/// Outline edges of a convex straight-sided hexagon in loop order, or `None`.
pub fn hex_edges(shape: &BrepShape, f: usize) -> Option<Vec<usize>> {
    let edges = planar_line_polygon(shape, f, 6)?;
    let Surface::Plane { frame } = shape.surfaces.get(shape.faces[f].surface)? else {
        return None;
    };
    let normal = unit3(frame.z);
    let outer = face_loops(shape, f).outer;
    let dirs: Vec<P3> = outer
        .iter()
        .map(|&c| {
            let (a, b) = coedge_endpoints(shape, c);
            sub3(b, a)
        })
        .collect();
    for k in 0..6 {
        if !(dot3(cross3(dirs[k], dirs[(k + 1) % 6]), normal) > 0.0) {
            return None;
        }
    }
    if analyze_rect(shape, f).is_none() {
        Some(edges)
    } else {
        None
    }
}

/// Quads of one hexagon face wound with its outline, or an error when no form reaches `floor`.
///
/// The `quality` scorer receives `(&host, quad_ids)` so callers can read positions from `host`
/// without conflicting with the mutable borrow of `host`.
pub fn hex_quads<H: TriHost, F: FnMut(&H, &[i32; 4]) -> f64>(
    host: &mut H,
    f: usize,
    mut quality: F,
    floor: f64,
) -> Result<Vec<[i32; 4]>, String> {
    if hex_edges(host.shape(), f).is_none() {
        return Err("hex-shape".to_string());
    }
    let outer = face_loops(host.shape(), f).outer;
    let seq = sample_loop_edges(host, &outer)?;
    let mut candidates = hex_run_patches(host, &seq);
    candidates.extend(hex_centre_splits(host, &seq));

    let mut best: Option<Vec<[i32; 4]>> = None;
    let mut best_quality = floor;
    for quads in candidates {
        let mut worst = f64::INFINITY;
        for q in &quads {
            let s = quality(&*host, q);
            if s < worst {
                worst = s;
            }
        }
        if worst >= best_quality {
            best = Some(quads);
            best_quality = worst;
        }
    }
    best.ok_or_else(|| "hex-no-layout".to_string())
}

fn hex_run_patches<H: PatchHost>(host: &mut H, seq: &[Vec<i32>]) -> Vec<Vec<[i32; 4]>> {
    let mut out = Vec::new();
    let run = |from: usize, to: usize| -> Vec<i32> {
        let mut ids = Vec::new();
        let mut k = from;
        while k != to {
            let part = &seq[k];
            if ids.is_empty() {
                ids.extend_from_slice(part);
            } else {
                ids.extend_from_slice(&part[1..]);
            }
            k = (k + 1) % 6;
        }
        ids
    };
    for a in 0..6 {
        for b in (a + 1)..6 {
            for c in (b + 1)..6 {
                for d in (c + 1)..6 {
                    let s0 = run(a, b);
                    let s1 = run(b, c);
                    let mut s2 = run(c, d);
                    let mut s3 = run(d, a);
                    if s0.len() != s2.len() || s1.len() != s3.len() {
                        continue;
                    }
                    s2.reverse();
                    s3.reverse();
                    if let Ok(patch) = patch_quads(host, &s0, &s1, &s2, &s3) {
                        out.push(patch);
                    }
                }
            }
        }
    }
    out
}

fn hex_centre_splits<H: PatchHost>(host: &mut H, seq: &[Vec<i32>]) -> Vec<Vec<[i32; 4]>> {
    for k in 0..3 {
        if seq[k].len() != seq[k + 3].len() {
            return Vec::new();
        }
    }
    let mut out = Vec::new();
    for shift in [0usize, 1] {
        let run = |k: usize| -> &[i32] { &seq[(k + shift) % 6] };
        let start = |k: usize| -> i32 { run(k)[0] };
        let centre = host.vertex(scale3(
            add3(
                add3(host.position(start(0)), host.position(start(2))),
                host.position(start(4)),
            ),
            1.0 / 3.0,
        ));
        let spokes = [
            sample_line(host, start(0), centre, run(1).len() - 1),
            sample_line(host, start(2), centre, run(3).len() - 1),
            sample_line(host, start(4), centre, run(5).len() - 1),
        ];
        let mut quads = Vec::new();
        let mut fits = true;
        for k in 0..3 {
            let top_rev: Vec<i32> = spokes[(k + 1) % 3].iter().copied().rev().collect();
            match patch_quads(host, run(2 * k), run(2 * k + 1), &top_rev, &spokes[k]) {
                Ok(patch) => quads.extend(patch),
                Err(_) => {
                    fits = false;
                    break;
                }
            }
        }
        if fits {
            out.push(quads);
        }
    }
    out
}

// ---- rounded rectangles -------------------------------------------------------------

struct Frame4 {
    q: [P3; 4],
    a: [f64; 4],
    b: [f64; 4],
}

#[inline]
fn dir_of(shape: &BrepShape, c: usize) -> P3 {
    let (a, b) = coedge_endpoints(shape, c);
    sub3(b, a)
}

/// The four sides and corners of a holeless planar face that is a rounded rectangle, or `None`.
pub fn round_rect_of(shape: &BrepShape, f: usize) -> Option<RoundRect> {
    let face = shape.faces.get(f)?;
    let Surface::Plane { frame } = shape.surfaces.get(face.surface)? else {
        return None;
    };
    let loops = face_loops(shape, f);
    let outer = &loops.outer;
    let n = outer.len();
    if !loops.holes.is_empty() || n < 8 {
        return None;
    }
    let normal = unit3(frame.z);
    let dirs: Vec<P3> = outer.iter().map(|&c| dir_of(shape, c)).collect();

    let mut longest: Option<usize> = None;
    let mut best = 0.0_f64;
    for (i, &c) in outer.iter().enumerate() {
        let l = len3(dirs[i]);
        if is_line_coedge(shape, c) && l > best {
            best = l;
            longest = Some(i);
        }
    }
    let longest_idx = longest?;
    let d0 = unit3(dirs[longest_idx]);
    let perp = cross3(normal, d0);
    let arcs = outer.iter().any(|&c| !is_line_coedge(shape, c));

    let cls: Vec<i8> = outer
        .iter()
        .enumerate()
        .map(|(i, &c)| {
            let d = dirs[i];
            let l = len3(d);
            if !is_line_coedge(shape, c) || l == 0.0 {
                return -1;
            }
            if arcs {
                return 0;
            }
            let x = dot3(d, d0) / l;
            let y = dot3(d, perp) / l;
            if y.abs() <= AXIS_TOL {
                if x > 0.0 {
                    0
                } else {
                    2
                }
            } else if x.abs() <= AXIS_TOL {
                if y > 0.0 {
                    1
                } else {
                    3
                }
            } else {
                -1
            }
        })
        .collect();

    let first = (0..n).find(|&i| cls[i] >= 0 && cls[(i + n - 1) % n] != cls[i])?;
    let mut sides: Vec<Vec<usize>> = Vec::new();
    let mut corners: Vec<Vec<usize>> = Vec::new();
    let mut classes: Vec<i8> = Vec::new();
    let mut i = 0usize;
    while i < n {
        let c = cls[(first + i) % n];
        let mut run = Vec::new();
        if c >= 0 {
            while i < n && cls[(first + i) % n] == c {
                run.push(outer[(first + i) % n]);
                i += 1;
            }
            if sides.len() > corners.len() {
                return None;
            }
            sides.push(run);
            classes.push(c);
        } else {
            while i < n && cls[(first + i) % n] == -1 {
                run.push(outer[(first + i) % n]);
                i += 1;
            }
            if corners.len() >= sides.len() {
                return None;
            }
            corners.push(run);
        }
    }
    if sides.len() != 4 || corners.len() != 4 {
        return None;
    }
    if !arcs
        && classes
            .iter()
            .enumerate()
            .any(|(k, &c)| c != (classes[0] + (k as i8)) % 4)
    {
        return None;
    }
    if arcs && !straight_sides(shape, &sides, outer) {
        return None;
    }
    let result = RoundRect {
        sides: sides.try_into().ok()?,
        corners: corners.try_into().ok()?,
    };
    corner_frames(shape, &result, normal)?;
    Some(result)
}

fn straight_sides(shape: &BrepShape, sides: &[Vec<usize>], outer: &[usize]) -> bool {
    for run in sides {
        let d0 = unit3(dir_of(shape, run[0]));
        for &c in run {
            let d = dir_of(shape, c);
            if len3(cross3(unit3(d), d0)) > STRAIGHT_TOL || !(dot3(d, d0) > 0.0) {
                return false;
            }
        }
    }
    outer.iter().all(|&c| {
        if is_line_coedge(shape, c) {
            return true;
        }
        let e = &shape.edges[shape.coedges[c].edge];
        e.curve_index()
            .and_then(|ci| shape.curves.get(ci))
            .is_some_and(|curve| matches!(curve, Curve::Circle { .. }))
    })
}

fn corner_frames(shape: &BrepShape, rr: &RoundRect, normal: P3) -> Option<Frame4> {
    let mut start = [[0.0; 3]; 4];
    let mut end = [[0.0; 3]; 4];
    let mut u = [[0.0; 3]; 4];
    for k in 0..4 {
        start[k] = coedge_endpoints(shape, rr.sides[k][0]).0;
        end[k] = coedge_endpoints(shape, *rr.sides[k].last()?).1;
        u[k] = unit3(sub3(end[k], start[k]));
    }
    let mut q = [[0.0; 3]; 4];
    let mut a = [0.0; 4];
    let mut b = [0.0; 4];
    let arcs = rr
        .corners
        .iter()
        .any(|run| run.iter().any(|&c| !is_line_coedge(shape, c)));

    for k in 0..4 {
        let next = (k + 1) % 4;
        let uk = u[k];
        let un = u[next];
        if !(dot3(cross3(uk, un), normal) > 0.0) {
            return None;
        }
        if arcs {
            let nk = cross3(normal, uk);
            let nn = cross3(normal, un);
            let dn = sub3(nk, nn);
            let radius = dot3(sub3(start[next], end[k]), dn) / dot3(dn, dn);
            let centre = add3(end[k], scale3(nk, radius));
            if !(radius > 0.0)
                || dist3(centre, add3(start[next], scale3(nn, radius))) > STRAIGHT_TOL
            {
                return None;
            }
            q[k] = centre;
            a[next] = radius;
            b[k] = radius;
        } else {
            let gap = sub3(start[next], end[k]);
            let along = dot3(gap, uk);
            let inward = dot3(gap, un);
            if !(along > 0.0) || !(inward > 0.0) {
                return None;
            }
            q[k] = add3(end[k], scale3(un, inward));
            a[next] = along;
            b[k] = inward;
        }
    }
    Some(Frame4 { q, a, b })
}

/// Opposite straight sides that are single edges must share their sample count.
pub fn round_rect_pairs(shape: &BrepShape) -> Vec<(usize, usize)> {
    let mut pairs = Vec::new();
    for f in 0..shape.faces.len() {
        let Some(rr) = round_rect_of(shape, f) else {
            continue;
        };
        for k in [0usize, 1] {
            let s0 = &rr.sides[k];
            let s1 = &rr.sides[k + 2];
            if s0.len() != 1 || s1.len() != 1 {
                continue;
            }
            let e0 = shape.coedges[s0[0]].edge;
            let e1 = shape.coedges[s1[0]].edge;
            if e0 != e1 {
                pairs.push((e0, e1));
            }
        }
    }
    pairs
}

/// Corner arc edges of arc-cornered faces: a one-sample arc cannot close a centre-split triangle.
pub fn round_rect_arc_edges(shape: &BrepShape) -> Vec<usize> {
    let mut out = Vec::new();
    for f in 0..shape.faces.len() {
        let Some(rr) = round_rect_of(shape, f) else {
            continue;
        };
        for run in &rr.corners {
            for &c in run {
                if !is_line_coedge(shape, c) {
                    out.push(shape.coedges[c].edge);
                }
            }
        }
    }
    out
}

#[inline]
fn feasible_width(arc: usize, w0: usize, w1: usize) -> bool {
    arc >= 2 && (arc + w0 + w1) % 2 == 0 && w0 + w1 >= arc + 2 && w0.abs_diff(w1) <= arc - 2
}

fn strip_widths(arcs: [usize; 4], ideal: [usize; 4]) -> Option<[usize; 4]> {
    let max_arc = arcs.into_iter().max().unwrap_or(0);
    let top = MAX_WIDTH.min(max_arc + 6);
    let mut best_cost = f64::INFINITY;
    let mut best: Option<[usize; 4]> = None;

    for w0 in 1..=top {
        let mut cost = vec![f64::INFINITY; top + 1];
        let d0 = (w0 as f64) - (ideal[0] as f64);
        cost[w0] = d0 * d0;
        let mut from: [Vec<usize>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        for k in 1..4 {
            let mut next = vec![f64::INFINITY; top + 1];
            let mut back = vec![0usize; top + 1];
            for w in 1..=top {
                let dk = (w as f64) - (ideal[k] as f64);
                let sq = dk * dk;
                for p in 1..=top {
                    if !cost[p].is_finite() || !feasible_width(arcs[k - 1], p, w) {
                        continue;
                    }
                    let c = cost[p] + sq;
                    if c < next[w] {
                        next[w] = c;
                        back[w] = p;
                    }
                }
            }
            cost = next;
            from[k] = back;
        }
        for w in 1..=top {
            if !cost[w].is_finite() || !feasible_width(arcs[3], w, w0) {
                continue;
            }
            if cost[w] < best_cost {
                best_cost = cost[w];
                let p3 = w;
                let p2 = from[3][p3];
                let p1 = from[2][p2];
                let p0 = from[1][p1];
                best = Some([p0, p1, p2, p3]);
            }
        }
    }
    best
}

/// Quads of one rounded-rectangle face wound with its outline, or an error when its counts do not fit.
pub fn round_rect_quads<H: RoundHost>(host: &mut H, f: usize) -> Result<Vec<[i32; 4]>, String> {
    let (rr, frame) = {
        let shape = host.shape();
        let Some(rr) = round_rect_of(shape, f) else {
            return Err("rrect-shape".to_string());
        };
        let Surface::Plane { frame: sframe } = &shape.surfaces[shape.faces[f].surface] else {
            return Err("rrect-shape".to_string());
        };
        let Some(frame) = corner_frames(shape, &rr, unit3(sframe.z)) else {
            return Err("rrect-shape".to_string());
        };
        (rr, frame)
    };

    let run_of = |host: &mut H, cs: &[usize]| -> Result<Vec<i32>, String> {
        let seq = sample_loop_edges(host, cs)?;
        let mut ids = Vec::new();
        for part in seq {
            if ids.is_empty() {
                ids.extend_from_slice(&part);
            } else {
                ids.extend_from_slice(&part[1..]);
            }
        }
        Ok(ids)
    };

    let mut sides: [Vec<i32>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut arcs: [Vec<i32>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for k in 0..4 {
        sides[k] = run_of(host, &rr.sides[k])?;
        arcs[k] = run_of(host, &rr.corners[k])?;
    }

    let n = [
        sides[0].len() - 1,
        sides[1].len() - 1,
        sides[2].len() - 1,
        sides[3].len() - 1,
    ];
    if n[0] != n[2] || n[1] != n[3] {
        return Err("rrect-opposite-counts".to_string());
    }

    let size = host.size();
    let ideal = [
        js_round((frame.b[0] + frame.a[0]) / 2.0 / size).max(1.0) as usize,
        js_round((frame.b[1] + frame.a[1]) / 2.0 / size).max(1.0) as usize,
        js_round((frame.b[2] + frame.a[2]) / 2.0 / size).max(1.0) as usize,
        js_round((frame.b[3] + frame.a[3]) / 2.0 / size).max(1.0) as usize,
    ];
    let arc_counts = [
        arcs[0].len() - 1,
        arcs[1].len() - 1,
        arcs[2].len() - 1,
        arcs[3].len() - 1,
    ];
    let Some(w) = strip_widths(arc_counts, ideal) else {
        return Err("rrect-strip-widths".to_string());
    };

    let q = [
        host.vertex(frame.q[0]),
        host.vertex(frame.q[1]),
        host.vertex(frame.q[2]),
        host.vertex(frame.q[3]),
    ];
    let a_line = [
        sample_line(host, sides[0][0], q[3], w[0]),
        sample_line(host, sides[1][0], q[0], w[1]),
        sample_line(host, sides[2][0], q[1], w[2]),
        sample_line(host, sides[3][0], q[2], w[3]),
    ];
    let e_line = [
        sample_line(host, *sides[0].last().expect("side non-empty"), q[0], w[0]),
        sample_line(host, *sides[1].last().expect("side non-empty"), q[1], w[1]),
        sample_line(host, *sides[2].last().expect("side non-empty"), q[2], w[2]),
        sample_line(host, *sides[3].last().expect("side non-empty"), q[3], w[3]),
    ];
    let inner = [
        sample_line(host, q[3], q[0], n[0]),
        sample_line(host, q[0], q[1], n[1]),
        sample_line(host, q[1], q[2], n[2]),
        sample_line(host, q[2], q[3], n[3]),
    ];

    let mut quads = Vec::new();
    for k in 0..4 {
        let strip = patch_quads(host, &sides[k], &e_line[k], &inner[k], &a_line[k])?;
        quads.extend(strip);
        let e_rev: Vec<i32> = e_line[k].iter().copied().rev().collect();
        let corner = split_triangle(host, &[&arcs[k], &a_line[(k + 1) % 4], &e_rev])?;
        quads.extend(corner);
    }
    let inner2_rev: Vec<i32> = inner[2].iter().copied().rev().collect();
    let inner3_rev: Vec<i32> = inner[3].iter().copied().rev().collect();
    let core = patch_quads(host, &inner[0], &inner[1], &inner2_rev, &inner3_rev)?;
    quads.extend(core);
    Ok(quads)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_extrude, ExtrudeOptions};
    use crate::brep::curves::curve_point;
    use crate::brep::fillet::{fillet_prism, FilletPrismOptions};
    use crate::brep::vec::TWO_PI;
    use crate::dmath::{cos, sin};

    struct MockTriHost<'a> {
        shape: &'a BrepShape,
        counts: BTreeMap<usize, usize>,
        size: f64,
        verts: Vec<P3>,
        v_map: BTreeMap<usize, i32>,
        e_map: BTreeMap<usize, Vec<i32>>,
    }

    impl<'a> MockTriHost<'a> {
        fn new(shape: &'a BrepShape, counts: BTreeMap<usize, usize>, size: f64) -> Self {
            Self {
                shape,
                counts,
                size,
                verts: Vec::new(),
                v_map: BTreeMap::new(),
                e_map: BTreeMap::new(),
            }
        }

        fn brep_vertex(&mut self, v: usize) -> i32 {
            if let Some(&id) = self.v_map.get(&v) {
                return id;
            }
            let id = self.verts.len() as i32;
            self.verts.push(self.shape.vertices[v].p);
            self.v_map.insert(v, id);
            id
        }
    }

    impl PatchHost for MockTriHost<'_> {
        fn position(&self, id: i32) -> P3 {
            self.verts[id as usize]
        }

        fn vertex(&mut self, p: P3) -> i32 {
            let id = self.verts.len() as i32;
            self.verts.push(p);
            id
        }
    }

    impl TriHost for MockTriHost<'_> {
        fn shape(&self) -> &BrepShape {
            self.shape
        }

        fn edge_samples(&mut self, edge: usize) -> Result<Vec<i32>, String> {
            if let Some(cached) = self.e_map.get(&edge) {
                return Ok(cached.clone());
            }
            let e = self.shape.edges[edge];
            let curve = &self.shape.curves[e.curve as usize];
            let n = self.counts[&edge];
            let v0 = self.brep_vertex(e.v0);
            let v1 = self.brep_vertex(e.v1);
            let mut ids = vec![v0];
            for k in 1..n {
                let t = e.t0 + (e.t1 - e.t0) * ((k as f64) / (n as f64));
                ids.push(self.vertex(curve_point(curve, t)));
            }
            ids.push(v1);
            self.e_map.insert(edge, ids.clone());
            Ok(ids)
        }
    }

    impl RoundHost for MockTriHost<'_> {
        fn size(&self) -> f64 {
            self.size
        }
    }

    /// Simple scaled-Jacobian-like minimum corner sine on a planar quad about `+z` or `-z`.
    fn quad_min_sine(p: [P3; 4]) -> f64 {
        let mut worst = f64::INFINITY;
        for k in 0..4 {
            let prev = sub3(p[(k + 3) % 4], p[k]);
            let next = sub3(p[(k + 1) % 4], p[k]);
            let denom = len3(prev) * len3(next);
            if denom == 0.0 {
                return 0.0;
            }
            let s = len3(cross3(next, prev)) / denom;
            if s < worst {
                worst = s;
            }
        }
        worst
    }

    #[test]
    fn tri_raises_and_tri_quads_produce_expected_three_patch_layout() {
        let shape = build_extrude(&ExtrudeOptions {
            profile: vec![[0.0, 0.0], [4.0, 0.0], [2.0, 3.5]],
            depth: 1.0,
            ..Default::default()
        })
        .expect("triangular prism");

        // Top face (face 1) has 3 edges
        let top_edges: Vec<usize> = face_loops(&shape, 1)
            .outer
            .iter()
            .map(|&c| shape.coedges[c].edge)
            .collect();
        assert_eq!(top_edges.len(), 3);

        // Violate triangle inequality: (4, 3, 1) breaks 4 <= 3 + 1 - 2
        let mut bad_counts = BTreeMap::new();
        bad_counts.insert(top_edges[0], 4);
        bad_counts.insert(top_edges[1], 3);
        bad_counts.insert(top_edges[2], 1);
        let raises = tri_raises(&shape, &bad_counts);
        assert_eq!(raises.get(&top_edges[2]), Some(&3));
        assert!(!raises.contains_key(&top_edges[0]));

        // Balanced counts (4, 4, 4): y = (2, 2, 2), so 3 patches of 2x2 = 12 quads
        let mut good_counts: BTreeMap<usize, usize> =
            (0..shape.edges.len()).map(|e| (e, 4)).collect();
        let mut host = MockTriHost::new(&shape, good_counts.clone(), 1.0);
        let quads = tri_quads(&mut host, 1).expect("tri quads");
        assert_eq!(quads.len(), 12);
        for q in &quads {
            let pts = q.map(|id| host.position(id));
            assert!(quad_min_sine(pts) > 0.4);
        }

        // Odd perimeter fails closed with tri-odd
        good_counts.insert(top_edges[0], 3);
        let mut odd_host = MockTriHost::new(&shape, good_counts, 1.0);
        assert_eq!(tri_quads(&mut odd_host, 1).unwrap_err(), "tri-odd");
    }

    #[test]
    fn hex_edges_and_hex_quads_on_regular_hexagon() {
        let hex_profile: Vec<[f64; 2]> = (0..6)
            .map(|k| {
                let a = (k as f64) * TWO_PI / 6.0;
                [2.0 * cos(a), 2.0 * sin(a)]
            })
            .collect();
        let shape = build_extrude(&ExtrudeOptions {
            profile: hex_profile,
            depth: 1.0,
            ..Default::default()
        })
        .expect("hex prism");

        // Both top and bottom faces are convex hexagons; 6 side faces are rectangles
        let hex_faces: Vec<usize> = (0..shape.faces.len())
            .filter(|&f| hex_edges(&shape, f).is_some())
            .collect();
        assert_eq!(hex_faces.len(), 2);

        // Rectilinear L-shape (6 edges, non-convex) must NOT be accepted by hex_edges
        let l_shape = build_extrude(&ExtrudeOptions {
            profile: vec![
                [0.0, 0.0],
                [4.0, 0.0],
                [4.0, 2.0],
                [2.0, 2.0],
                [2.0, 4.0],
                [0.0, 4.0],
            ],
            depth: 1.0,
            ..Default::default()
        })
        .expect("L prism");
        assert!(
            (0..l_shape.faces.len()).all(|f| hex_edges(&l_shape, f).is_none()),
            "L-shape must not match hex_edges"
        );

        let counts: BTreeMap<usize, usize> = (0..shape.edges.len()).map(|e| (e, 2)).collect();
        let mut host = MockTriHost::new(&shape, counts, 1.0);
        let quads = hex_quads(
            &mut host,
            hex_faces[1],
            |h, ids| quad_min_sine(ids.map(|id| h.position(id))),
            0.15,
        )
        .expect("hex quads");
        // Centre split with n = 2 per side produces 3 patches of 2x2 = 12 quads
        assert_eq!(quads.len(), 12);
        for q in &quads {
            assert!(quad_min_sine(q.map(|id| host.position(id))) > 0.5);
        }
    }

    #[test]
    fn round_rect_detection_and_quads_for_chamfered_and_arc_rectangles() {
        // 1) Chamfered rectangle (8 straight edges, no arcs)
        let chamfered = build_extrude(&ExtrudeOptions {
            profile: vec![
                [1.0, 0.0],
                [5.0, 0.0],
                [6.0, 1.0],
                [6.0, 3.0],
                [5.0, 4.0],
                [1.0, 4.0],
                [0.0, 3.0],
                [0.0, 1.0],
            ],
            depth: 1.0,
            ..Default::default()
        })
        .expect("chamfered rect");
        let rr_faces: Vec<usize> = (0..chamfered.faces.len())
            .filter(|&f| round_rect_of(&chamfered, f).is_some())
            .collect();
        assert_eq!(rr_faces.len(), 2);
        assert_eq!(round_rect_pairs(&chamfered).len(), 4); // 2 faces * 2 opposing pairs
        assert!(round_rect_arc_edges(&chamfered).is_empty());

        let counts: BTreeMap<usize, usize> = (0..chamfered.edges.len()).map(|e| (e, 4)).collect();
        let mut host = MockTriHost::new(&chamfered, counts, 0.5);
        let quads = round_rect_quads(&mut host, rr_faces[1]).expect("chamfered rrect quads");
        assert!(!quads.is_empty());
        for q in &quads {
            assert!(quad_min_sine(q.map(|id| host.position(id))) > 0.25);
        }

        // 2) Arc-cornered rounded rectangle via fillet_prism
        let filleted = fillet_prism(&FilletPrismOptions {
            profile: vec![[0.0, 0.0], [6.0, 0.0], [6.0, 4.0], [0.0, 4.0]],
            height: 1.0,
            radii: vec![1.0, 1.0, 1.0, 1.0],
            ..Default::default()
        })
        .expect("filleted rect");
        let arc_faces: Vec<usize> = (0..filleted.faces.len())
            .filter(|&f| round_rect_of(&filleted, f).is_some())
            .collect();
        assert_eq!(arc_faces.len(), 2);
        // 2 planar cap faces * 4 corner arcs = 8 arc edges
        assert_eq!(round_rect_arc_edges(&filleted).len(), 8);
        assert_eq!(round_rect_pairs(&filleted).len(), 4);

        let arc_counts: BTreeMap<usize, usize> =
            (0..filleted.edges.len()).map(|e| (e, 4)).collect();
        let mut arc_host = MockTriHost::new(&filleted, arc_counts, 0.5);
        let arc_quads =
            round_rect_quads(&mut arc_host, arc_faces[1]).expect("arc rrect quads");
        assert!(!arc_quads.is_empty());
        for q in &arc_quads {
            assert!(quad_min_sine(q.map(|id| arc_host.position(id))) > 0.25);
        }

        // Fail-closed error checks on round_rect_quads:
        // 1) rrect-strip-widths when corner arcs only have 1 segment
        let one_counts: BTreeMap<usize, usize> =
            (0..filleted.edges.len()).map(|e| (e, 1)).collect();
        let mut one_host = MockTriHost::new(&filleted, one_counts, 0.5);
        assert_eq!(
            round_rect_quads(&mut one_host, arc_faces[1]).unwrap_err(),
            "rrect-strip-widths"
        );

        // 2) rrect-opposite-counts when opposite straight sides disagree
        let rr = round_rect_of(&filleted, arc_faces[1]).expect("round rect");
        let mut uneven_counts: BTreeMap<usize, usize> =
            (0..filleted.edges.len()).map(|e| (e, 4)).collect();
        let side0_edge = filleted.coedges[rr.sides[0][0]].edge;
        uneven_counts.insert(side0_edge, 6);
        let mut uneven_host = MockTriHost::new(&filleted, uneven_counts, 0.5);
        assert_eq!(
            round_rect_quads(&mut uneven_host, arc_faces[1]).unwrap_err(),
            "rrect-opposite-counts"
        );
    }

    #[test]
    fn hex_quads_supports_run_patch_when_opposite_sides_differ() {
        let hex_profile: Vec<[f64; 2]> = (0..6)
            .map(|k| {
                let a = (k as f64) * TWO_PI / 6.0;
                [2.0 * cos(a), 2.0 * sin(a)]
            })
            .collect();
        let shape = build_extrude(&ExtrudeOptions {
            profile: hex_profile,
            depth: 1.0,
            ..Default::default()
        })
        .expect("hex prism");
        let hex_face = (0..shape.faces.len())
            .find(|&f| hex_edges(&shape, f).is_some())
            .expect("hex face");
        let edges = hex_edges(&shape, hex_face).expect("hex edges");
        // Counts [2, 1, 1, 2, 1, 1]? That has equal opposites. Instead use [2, 2, 4, 2, 2, 4]?
        // To disable centre split (requires n[k] == n[k+3]), pick runs summing to opposite equal:
        // s0 = e0 (3), s1 = e1+e2 (1+2=3), s2 = e3 (3), s3 = e4+e5 (2+1=3):
        // n = [3, 1, 2, 3, 2, 1] -> n[1] != n[4], so centre split returns empty and run-patch wins!
        let mut counts: BTreeMap<usize, usize> = (0..shape.edges.len()).map(|e| (e, 2)).collect();
        for (i, &c) in [3usize, 1, 2, 3, 2, 1].iter().enumerate() {
            counts.insert(edges[i], c);
        }
        let mut host = MockTriHost::new(&shape, counts, 1.0);
        let quads = hex_quads(
            &mut host,
            hex_face,
            |h, ids| quad_min_sine(ids.map(|id| h.position(id))),
            0.15,
        )
        .expect("run-patch hex quads");
        // 3 x 3 single patch = 9 quads
        assert_eq!(quads.len(), 9);
    }
}
