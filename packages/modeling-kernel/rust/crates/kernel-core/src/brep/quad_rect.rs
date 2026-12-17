//! Rectilinear planar faces (L, U, T, staircase outlines with straight edges and right-angle corners,
//! no holes) laid out as a tensor quad lattice, matching `@forgeax/engine-modeling`'s `src/brep/quad-rect.ts`.
//!
//! Grid lines run through every outline vertex; each line interval carries a sample count, and every
//! outline edge carries the sum of the counts it spans. Cells inside the outline become strict quad
//! blocks with scaled Jacobian 1 away from the boundary.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::faces::face_loops;
use crate::brep::types::{BrepShape, Coedge, Curve, Surface};
use crate::brep::vec::{add3, cross3, dot3, len3, scale3, sub3, unit3, P2, P3};

/// One outline coedge mapped onto a rectilinear face's `(u, v)` grid lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RectEdge {
    pub edge: usize,
    pub coedge: usize,
    /// `0`: the edge runs along `u`; `1`: along `v`.
    pub axis: u8,
    /// Grid line on the other axis that carries the edge.
    pub line: usize,
    /// Intervals covered along the axis: `lo` inclusive, `hi` exclusive.
    pub lo: usize,
    pub hi: usize,
    /// True when the coedge runs toward increasing `u` (or `v`).
    pub forward: bool,
}

/// Lattice description of a holeless planar rectilinear face with six or more straight edges.
#[derive(Debug, Clone, PartialEq)]
pub struct RectFace {
    pub face: usize,
    pub origin: P3,
    pub e1: P3,
    pub e2: P3,
    pub us: Vec<f64>,
    pub vs: Vec<f64>,
    /// `inside[j][i]`: cell of u-interval `i` and v-interval `j` lies in the outline.
    pub inside: Vec<Vec<bool>>,
    pub edges: Vec<RectEdge>,
}

/// Planned interval subdivision for one [`RectFace`].
#[derive(Debug, Clone, PartialEq)]
pub struct RectPlan {
    pub rect: RectFace,
    pub nu: Vec<usize>,
    pub nv: Vec<usize>,
}

/// Output of [`plan_rects`]: per-face plans and piecewise-uniform edge sample fractions.
#[derive(Debug, Clone, PartialEq)]
pub struct RectPlans {
    pub plans: BTreeMap<usize, RectPlan>,
    pub fractions: BTreeMap<usize, Vec<f64>>,
}

/// Ring whose edge counts must total an even number: the part of a ring constraint [`settle_rect`] reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParityRing {
    pub edges: Vec<usize>,
}

/// Host callbacks and geometry for [`settle_rect`].
pub trait SettleHost {
    /// Counts of one floor vector under the edge classes alone (no parity rings); `None` when unsatisfiable.
    fn solve(&mut self, floor: &[usize]) -> Option<BTreeMap<usize, usize>>;
    fn rects(&self) -> &[RectFace];
    fn size(&self) -> f64;
    /// Rings of the faces outside the lattices; a lattice face with matching sums is even by construction.
    fn rings(&self) -> &[ParityRing];
}

/// Settled floor vector and solved counts returned by [`settle_rect`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settled {
    pub floor: Vec<usize>,
    pub counts: BTreeMap<usize, usize>,
}

/// Host callbacks for emitting quads of a planned rectilinear face in [`rect_quads`].
pub trait RectHost {
    fn shape(&self) -> &BrepShape;
    /// Shared samples of a B-Rep edge in the edge's own direction (with planned fractions applied).
    fn edge_samples(&mut self, edge: usize) -> Result<Vec<i32>, String>;
    fn vertex(&mut self, p: P3) -> i32;
}

const REL_TOL: f64 = 1e-9;
const SETTLE_PASSES: usize = 12;
const SETTLE_REPAIRS: usize = 24;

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

fn unique_sorted(values: &[f64], tol: f64) -> Vec<f64> {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mut out = Vec::new();
    for v in sorted {
        if out.last().is_none_or(|&prev| v - prev > tol) {
            out.push(v);
        }
    }
    out
}

fn index_of(lines: &[f64], x: f64, tol: f64) -> Option<usize> {
    lines.iter().position(|&v| (v - x).abs() <= tol)
}

fn point_inside(poly: &[P2], u: f64, v: f64) -> bool {
    let mut inside = false;
    let n = poly.len();
    for k in 0..n {
        let a = poly[k];
        let b = poly[(k + 1) % n];
        if (a[1] > v) != (b[1] > v)
            && u < a[0] + ((v - a[1]) * (b[0] - a[0])) / (b[1] - a[1])
        {
            inside = !inside;
        }
    }
    inside
}

/// The lattice description of a holeless planar face whose outline is rectilinear with six or more line edges.
pub fn analyze_rect(shape: &BrepShape, f: usize) -> Option<RectFace> {
    let face = shape.faces.get(f)?;
    let Surface::Plane { frame } = shape.surfaces.get(face.surface)? else {
        return None;
    };
    let loops = face_loops(shape, f);
    let n = loops.outer.len();
    if !loops.holes.is_empty() || n < 6 || n % 2 != 0 {
        return None;
    }

    let mut starts = Vec::with_capacity(n);
    let mut ends = Vec::with_capacity(n);
    for &c in &loops.outer {
        let co = shape.coedges.get(c)?;
        let edge = shape.edges.get(co.edge)?;
        let ci = edge.curve_index()?;
        if !matches!(shape.curves.get(ci)?, Curve::Line { .. }) {
            return None;
        }
        starts.push(if co.reversed { edge.v1 } else { edge.v0 });
        ends.push(if co.reversed { edge.v0 } else { edge.v1 });
    }
    for k in 0..n {
        if ends[k] != starts[(k + 1) % n] {
            return None;
        }
    }

    let points: Vec<P3> = starts.iter().map(|&v| shape.vertices[v].p).collect();
    let origin = points[0];
    let first = sub3(points[1], origin);
    if len3(first) == 0.0 {
        return None;
    }
    let e1 = unit3(first);
    let e2 = cross3(unit3(frame.z), e1);
    if len3(e2) == 0.0 {
        return None;
    }

    let mut uv: Vec<P2> = Vec::with_capacity(n);
    let mut span = 0.0_f64;
    for &p in &points {
        let d = sub3(p, origin);
        let u = dot3(d, e1);
        let v = dot3(d, e2);
        let m = u.abs().max(v.abs());
        if m > span {
            span = m;
        }
        uv.push([u, v]);
    }
    let tol = REL_TOL * span.max(1e-12);

    let mut area = 0.0_f64;
    let mut axes: Vec<u8> = Vec::with_capacity(n);
    for k in 0..n {
        let a = uv[k];
        let b = uv[(k + 1) % n];
        area += a[0] * b[1] - b[0] * a[1];
        let du = (b[0] - a[0]).abs();
        let dv = (b[1] - a[1]).abs();
        if (du <= tol) == (dv <= tol) {
            return None;
        }
        axes.push(if du > tol { 0 } else { 1 });
    }
    if !(area > 0.0) {
        return None;
    }
    for k in 0..n {
        if axes[k] == axes[(k + 1) % n] {
            return None;
        }
    }

    let u_vals: Vec<f64> = uv.iter().map(|p| p[0]).collect();
    let v_vals: Vec<f64> = uv.iter().map(|p| p[1]).collect();
    let us = unique_sorted(&u_vals, tol);
    let vs = unique_sorted(&v_vals, tol);

    let mut inside = Vec::with_capacity(vs.len().saturating_sub(1));
    for j in 0..vs.len().saturating_sub(1) {
        let mut row = Vec::with_capacity(us.len().saturating_sub(1));
        for i in 0..us.len().saturating_sub(1) {
            row.push(point_inside(
                &uv,
                (us[i] + us[i + 1]) / 2.0,
                (vs[j] + vs[j + 1]) / 2.0,
            ));
        }
        inside.push(row);
    }

    let mut edges = Vec::with_capacity(n);
    let mut spanned = 0usize;
    for k in 0..n {
        let a = uv[k];
        let b = uv[(k + 1) % n];
        let axis = axes[k];
        let (lines, across) = if axis == 0 { (&us, &vs) } else { (&vs, &us) };
        let from = index_of(lines, a[axis as usize], tol)?;
        let to = index_of(lines, b[axis as usize], tol)?;
        let line = index_of(across, a[if axis == 0 { 1 } else { 0 }], tol)?;
        let co = &shape.coedges[loops.outer[k]];
        edges.push(RectEdge {
            edge: co.edge,
            coedge: loops.outer[k],
            axis,
            line,
            lo: from.min(to),
            hi: from.max(to),
            forward: to > from,
        });
        spanned += from.abs_diff(to);
    }

    let cell = |j: isize, i: isize| -> bool {
        if j < 0 || i < 0 {
            return false;
        }
        inside
            .get(j as usize)
            .and_then(|row| row.get(i as usize))
            .copied()
            .unwrap_or(false)
    };
    let mut boundary = 0usize;
    for j in 0..vs.len() {
        for i in 0..us.len().saturating_sub(1) {
            if cell(j as isize - 1, i as isize) != cell(j as isize, i as isize) {
                boundary += 1;
            }
        }
    }
    for i in 0..us.len() {
        for j in 0..vs.len().saturating_sub(1) {
            if cell(j as isize, i as isize - 1) != cell(j as isize, i as isize) {
                boundary += 1;
            }
        }
    }
    if boundary != spanned {
        return None;
    }

    Some(RectFace {
        face: f,
        origin,
        e1,
        e2,
        us,
        vs,
        inside,
        edges,
    })
}

/// Interval counts for the solved edge counts: each starts at the rounded interval length over the
/// element size, then the widest-spaced interval under any edge is raised until its span sum
/// reaches the edge count.
pub fn rect_intervals(
    rect: &RectFace,
    size: f64,
    mut count_of: impl FnMut(usize) -> usize,
    short_first: bool,
) -> (Vec<usize>, Vec<usize>) {
    let mut nu: Vec<usize> = (0..rect.us.len().saturating_sub(1))
        .map(|i| js_round((rect.us[i + 1] - rect.us[i]) / size).max(1.0) as usize)
        .collect();
    let mut nv: Vec<usize> = (0..rect.vs.len().saturating_sub(1))
        .map(|j| js_round((rect.vs[j + 1] - rect.vs[j]) / size).max(1.0) as usize)
        .collect();

    // A long edge raised before the short edges it spans can overshoot them forever; `short_first`
    // raises the short edges first, so a long edge only adds the shortfall that remains.
    let mut indices: Vec<usize> = (0..rect.edges.len()).collect();
    if short_first {
        indices.sort_by_key(|&idx| rect.edges[idx].hi - rect.edges[idx].lo);
    }

    for idx in indices {
        let e = &rect.edges[idx];
        let (counts, lines): (&mut Vec<usize>, &[f64]) = if e.axis == 0 {
            (&mut nu, &rect.us)
        } else {
            (&mut nv, &rect.vs)
        };
        let want = count_of(e.edge);
        loop {
            let sum: usize = counts[e.lo..e.hi].iter().copied().sum();
            if sum >= want {
                break;
            }
            let mut best = e.lo;
            let mut best_spacing = -1.0_f64;
            for i in e.lo..e.hi {
                let spacing = (lines[i + 1] - lines[i]) / (counts[i] as f64);
                if spacing > best_spacing {
                    best_spacing = spacing;
                    best = i;
                }
            }
            counts[best] += 1;
        }
    }

    (nu, nv)
}

/// Count each rectilinear edge must reach so it equals the sum of the intervals it spans;
/// absent from the returned map when already equal.
pub fn rect_floors(
    rects: &[RectFace],
    size: f64,
    counts: &BTreeMap<usize, usize>,
    short_first: bool,
) -> BTreeMap<usize, usize> {
    let mut floors = BTreeMap::new();
    for rect in rects {
        let (nu, nv) = rect_intervals(
            rect,
            size,
            |e| counts.get(&e).copied().unwrap_or(0),
            short_first,
        );
        for e in &rect.edges {
            let per = if e.axis == 0 { &nu } else { &nv };
            let sum: usize = per[e.lo..e.hi].iter().copied().sum();
            let cur = counts.get(&e.edge).copied().unwrap_or(0);
            if sum != cur {
                floors
                    .entry(e.edge)
                    .and_modify(|prev: &mut usize| {
                        if sum > *prev {
                            *prev = sum;
                        }
                    })
                    .or_insert(sum);
            }
        }
    }
    floors
}

#[inline]
fn ring_is_odd(ring: &ParityRing, counts: &BTreeMap<usize, usize>) -> bool {
    let sum: usize = ring
        .edges
        .iter()
        .map(|e| counts.get(e).copied().unwrap_or(0))
        .sum();
    sum % 2 != 0
}

fn odd_rings(rings: &[ParityRing], counts: &BTreeMap<usize, usize>) -> usize {
    rings.iter().filter(|r| ring_is_odd(r, counts)).count()
}

fn converge_rect<H: SettleHost>(
    host: &mut H,
    from: &[usize],
    short_first: bool,
) -> Option<Settled> {
    let mut floor = from.to_vec();
    for _pass in 0..SETTLE_PASSES {
        let counts = host.solve(&floor)?;
        let floors = rect_floors(host.rects(), host.size(), &counts, short_first);
        for (&e, &n) in &counts {
            if n > floor[e] {
                floor[e] = n;
            }
        }
        if floors.is_empty() {
            return Some(Settled { floor, counts });
        }
        for (&e, &n) in &floors {
            if n > floor[e] {
                floor[e] = n;
            }
        }
    }
    None
}

/// Floor vector whose solved counts equal every lattice sum and make every other ring even, or `None`.
///
/// Floors rise to the sums until they hold; a remaining odd ring tries each of its edges raised by
/// one (the lattices absorb the raise and move other edges with it) and keeps the trial that leaves
/// the fewest odd rings, then the fewest samples.
pub fn settle_rect<H: SettleHost>(
    host: &mut H,
    start: &[usize],
    short_first: bool,
) -> Option<Settled> {
    let mut state = converge_rect(host, start, short_first)?;
    for _repair in 0..SETTLE_REPAIRS {
        let odd = odd_rings(host.rings(), &state.counts);
        if odd == 0 {
            return Some(state);
        }
        let edges: BTreeSet<usize> = host
            .rings()
            .iter()
            .find(|r| ring_is_odd(r, &state.counts))
            .map(|r| r.edges.iter().copied().collect())
            .unwrap_or_default();

        let mut best: Option<Settled> = None;
        let mut best_odd = odd;
        let mut best_sum = usize::MAX;
        for e in edges {
            let mut trial = state.floor.clone();
            trial[e] = state.counts.get(&e).copied().unwrap_or(0) + 1;
            let Some(next) = converge_rect(host, &trial, short_first) else {
                continue;
            };
            let next_odd = odd_rings(host.rings(), &next.counts);
            let sum: usize = next.counts.values().copied().sum();
            if next_odd < best_odd || (next_odd == best_odd && best.is_some() && sum < best_sum) {
                best = Some(next);
                best_odd = next_odd;
                best_sum = sum;
            }
        }
        state = best?;
    }
    if odd_rings(host.rings(), &state.counts) == 0 {
        Some(state)
    } else {
        None
    }
}

/// Fractions (`0..1`) of the edge's arc along its own direction for each sample, piecewise uniform per interval.
fn edge_fractions(rect: &RectFace, e: &RectEdge, per: &[usize], coedge: &Coedge) -> Vec<f64> {
    let lines = if e.axis == 0 { &rect.us } else { &rect.vs };
    let width = lines[e.hi] - lines[e.lo];
    let mut along = vec![0.0_f64];
    let mut order: Vec<usize> = (e.lo..e.hi).collect();
    if !e.forward {
        order.reverse();
    }
    for i in order {
        let w = (lines[i + 1] - lines[i]) / width;
        let last = *along.last().expect("along non-empty");
        let m = per[i];
        for k in 1..=m {
            along.push(last + (w * (k as f64)) / (m as f64));
        }
    }
    *along.last_mut().expect("along non-empty") = 1.0;
    if coedge.reversed {
        along.into_iter().rev().map(|x| 1.0 - x).collect()
    } else {
        along
    }
}

/// Plans for every rectilinear face whose edges all carry counts equal to their interval sums and
/// whose shared edges agree on sample positions; the others stay with the generic route.
pub fn plan_rects(
    shape: &BrepShape,
    size: f64,
    counts: &BTreeMap<usize, usize>,
    short_first: bool,
) -> RectPlans {
    let mut plans = BTreeMap::new();
    let mut fractions = BTreeMap::new();
    for f in 0..shape.faces.len() {
        let Some(rect) = analyze_rect(shape, f) else {
            continue;
        };
        let (nu, nv) = rect_intervals(
            &rect,
            size,
            |e| counts.get(&e).copied().unwrap_or(0),
            short_first,
        );
        let mut proposed = BTreeMap::new();
        let mut usable = true;
        for e in &rect.edges {
            let per = if e.axis == 0 { &nu } else { &nv };
            let sum: usize = per[e.lo..e.hi].iter().copied().sum();
            if counts.get(&e.edge).copied() != Some(sum) {
                usable = false;
            }
            proposed.insert(
                e.edge,
                edge_fractions(&rect, e, per, &shape.coedges[e.coedge]),
            );
        }
        if !usable {
            continue;
        }
        // A shared edge keeps the samples its first face registered (same count, positions of the first lattice).
        for (edge, fr) in proposed {
            fractions.entry(edge).or_insert(fr);
        }
        plans.insert(f, RectPlan { rect, nu, nv });
    }
    RectPlans { plans, fractions }
}

/// Quads of one planned rectilinear face, wound with its outline; fails closed when the shared
/// samples do not fit the lattice.
pub fn rect_quads<H: RectHost>(plan: &RectPlan, host: &mut H) -> Result<Vec<[i32; 4]>, String> {
    let rect = &plan.rect;
    let nu = &plan.nu;
    let nv = &plan.nv;

    let lat = |per: &[usize]| -> Vec<usize> {
        let mut out = Vec::with_capacity(per.len() + 1);
        out.push(0);
        for &m in per {
            out.push(*out.last().expect("lat non-empty") + m);
        }
        out
    };
    let lu = lat(nu);
    let lv = lat(nv);
    let nu_total = *lu.last().expect("lu non-empty");
    let nv_total = *lv.last().expect("lv non-empty");
    let key = |u: usize, v: usize| -> usize { u * (nv_total + 1) + v };

    let mut ids: BTreeMap<usize, i32> = BTreeMap::new();
    for e in &rect.edges {
        let reversed = host.shape().coedges[e.coedge].reversed;
        let mut seq = host.edge_samples(e.edge)?;
        if reversed {
            seq.reverse();
        }
        let (per, along): (&[usize], &[usize]) = if e.axis == 0 { (nu, &lu) } else { (nv, &lv) };
        let sum: usize = per[e.lo..e.hi].iter().copied().sum();
        if seq.is_empty() || seq.len() - 1 != sum {
            return Err("rect-count-mismatch".to_string());
        }
        let start_at = if e.forward { along[e.lo] } else { along[e.hi] } as isize;
        let step: isize = if e.forward { 1 } else { -1 };
        for (j, &vid) in seq.iter().enumerate() {
            let at = (start_at + step * (j as isize)) as usize;
            let k = if e.axis == 0 {
                key(at, lv[e.line])
            } else {
                key(lu[e.line], at)
            };
            if let Some(&known) = ids.get(&k) {
                if known != vid {
                    return Err("rect-node-conflict".to_string());
                }
            } else {
                ids.insert(k, vid);
            }
        }
    }

    let unit_cell = |u: isize, v: isize| -> bool {
        if u < 0 || v < 0 {
            return false;
        }
        let u = u as usize;
        let v = v as usize;
        if u >= nu_total || v >= nv_total {
            return false;
        }
        let mut i = 0usize;
        while i + 1 < nu.len() && u >= lu[i + 1] {
            i += 1;
        }
        let mut j = 0usize;
        while j + 1 < nv.len() && v >= lv[j + 1] {
            j += 1;
        }
        rect.inside
            .get(j)
            .and_then(|row| row.get(i))
            .copied()
            .unwrap_or(false)
    };

    let mut cells: Vec<(usize, usize)> = Vec::new();
    let mut missing_seen: BTreeSet<usize> = BTreeSet::new();
    let mut missing: Vec<(usize, (usize, usize))> = Vec::new();
    for v in 0..nv_total {
        for u in 0..nu_total {
            if !unit_cell(u as isize, v as isize) {
                continue;
            }
            cells.push((u, v));
            for (du, dv) in [(0, 0), (1, 0), (1, 1), (0, 1)] {
                let k = key(u + du, v + dv);
                if !ids.contains_key(&k) && missing_seen.insert(k) {
                    missing.push((k, (u + du, v + dv)));
                }
            }
        }
    }

    for &(_, (u, v)) in &missing {
        let ui = u as isize;
        let vi = v as isize;
        if !(unit_cell(ui - 1, vi - 1)
            && unit_cell(ui, vi - 1)
            && unit_cell(ui - 1, vi)
            && unit_cell(ui, vi))
        {
            return Err("rect-boundary-node-missing".to_string());
        }
    }

    let place = |lines: &[f64], per: &[usize], lt: &[usize], at: usize| -> f64 {
        let mut i = 0usize;
        while i + 2 < lt.len() && at > lt[i + 1] {
            i += 1;
        }
        let t = ((at - lt[i]) as f64) / (per[i] as f64);
        lines[i] + (lines[i + 1] - lines[i]) * t
    };
    for (k, (u, v)) in missing {
        let uu = place(&rect.us, nu, &lu, u);
        let vv = place(&rect.vs, nv, &lv, v);
        let p = add3(rect.origin, add3(scale3(rect.e1, uu), scale3(rect.e2, vv)));
        let vid = host.vertex(p);
        ids.insert(k, vid);
    }

    let quads = cells
        .into_iter()
        .map(|(u, v)| {
            [
                ids[&key(u, v)],
                ids[&key(u + 1, v)],
                ids[&key(u + 1, v + 1)],
                ids[&key(u, v + 1)],
            ]
        })
        .collect();
    Ok(quads)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_extrude, ExtrudeOptions};
    use crate::brep::curves::curve_point;
    use crate::brep::quad_counts::{opposing_edge_pairs, solve_row_counts, CountSolveOptions};
    use crate::brep::vec::dist3;

    fn l_prism() -> BrepShape {
        // L-shaped extrusion: 6-edge rectilinear top & bottom faces, 6 rectangular side faces.
        build_extrude(&ExtrudeOptions {
            profile: vec![
                [0.0, 0.0],
                [4.0, 0.0],
                [4.0, 2.0],
                [2.0, 2.0],
                [2.0, 4.0],
                [0.0, 4.0],
            ],
            depth: 2.0,
            ..Default::default()
        })
        .expect("L-prism")
    }

    fn t_prism() -> BrepShape {
        // T-shaped extrusion: 8-edge rectilinear top & bottom faces.
        build_extrude(&ExtrudeOptions {
            profile: vec![
                [1.0, 0.0],
                [3.0, 0.0],
                [3.0, 2.0],
                [4.0, 2.0],
                [4.0, 3.0],
                [0.0, 3.0],
                [0.0, 2.0],
                [1.0, 2.0],
            ],
            depth: 1.0,
            ..Default::default()
        })
        .expect("T-prism")
    }

    struct MockRectHost<'a> {
        shape: &'a BrepShape,
        counts: &'a BTreeMap<usize, usize>,
        fractions: &'a BTreeMap<usize, Vec<f64>>,
        verts: Vec<P3>,
        v_map: BTreeMap<usize, i32>,
        e_map: BTreeMap<usize, Vec<i32>>,
    }

    impl<'a> MockRectHost<'a> {
        fn new(
            shape: &'a BrepShape,
            counts: &'a BTreeMap<usize, usize>,
            fractions: &'a BTreeMap<usize, Vec<f64>>,
        ) -> Self {
            Self {
                shape,
                counts,
                fractions,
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

    impl RectHost for MockRectHost<'_> {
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
            if let Some(fr) = self.fractions.get(&edge) {
                for &f in &fr[1..fr.len() - 1] {
                    let t = e.t0 + (e.t1 - e.t0) * f;
                    ids.push(self.vertex(curve_point(curve, t)));
                }
            } else {
                for k in 1..n {
                    let t = e.t0 + (e.t1 - e.t0) * (k as f64 / n as f64);
                    ids.push(self.vertex(curve_point(curve, t)));
                }
            }
            ids.push(v1);
            self.e_map.insert(edge, ids.clone());
            Ok(ids)
        }

        fn vertex(&mut self, p: P3) -> i32 {
            let id = self.verts.len() as i32;
            self.verts.push(p);
            id
        }
    }

    struct MockSettleHost<'a> {
        pairs: &'a [(usize, usize)],
        rects: Vec<RectFace>,
        size: f64,
        rings: Vec<ParityRing>,
    }

    impl SettleHost for MockSettleHost<'_> {
        fn solve(&mut self, floor: &[usize]) -> Option<BTreeMap<usize, usize>> {
            solve_row_counts(floor, self.pairs, &[], &CountSolveOptions::default())
                .ok()
                .map(|r| r.row_counts)
        }

        fn rects(&self) -> &[RectFace] {
            &self.rects
        }

        fn size(&self) -> f64 {
            self.size
        }

        fn rings(&self) -> &[ParityRing] {
            &self.rings
        }
    }

    #[test]
    fn analyze_rect_recognizes_l_and_t_and_rejects_rectangles() {
        let l = l_prism();
        let l_rects: Vec<_> = (0..l.faces.len())
            .filter_map(|f| analyze_rect(&l, f))
            .collect();
        // Top and bottom faces are 6-edge L outlines; the 6 sides are 4-edge rectangles (rejected)
        assert_eq!(l_rects.len(), 2);
        for r in &l_rects {
            assert_eq!(r.edges.len(), 6);
            assert_eq!(r.us.len(), 3);
            assert_eq!(r.vs.len(), 3);
            let inside_cells: usize = r
                .inside
                .iter()
                .flatten()
                .filter(|&&b| b)
                .count();
            assert_eq!(inside_cells, 3); // 2x2 grid minus 1 cutout = 3 cells
        }

        let t = t_prism();
        let t_rects: Vec<_> = (0..t.faces.len())
            .filter_map(|f| analyze_rect(&t, f))
            .collect();
        assert_eq!(t_rects.len(), 2);
        for r in &t_rects {
            assert_eq!(r.edges.len(), 8);
        }
    }

    #[test]
    fn settle_plan_and_emit_all_unit_square_quads_on_l_prism() {
        let shape = l_prism();
        let size = 1.0;
        let forced: Vec<usize> = shape
            .edges
            .iter()
            .map(|e| {
                let len = dist3(shape.vertices[e.v0].p, shape.vertices[e.v1].p);
                (len / size).round().max(1.0) as usize
            })
            .collect();
        let pairs = opposing_edge_pairs(&shape);
        let rects: Vec<RectFace> = (0..shape.faces.len())
            .filter_map(|f| analyze_rect(&shape, f))
            .collect();
        let mut shost = MockSettleHost {
            pairs: &pairs,
            rects,
            size,
            rings: Vec::new(),
        };
        let settled = settle_rect(&mut shost, &forced, false).expect("L-prism settles");
        let planned = plan_rects(&shape, size, &settled.counts, false);
        assert_eq!(planned.plans.len(), 2);

        let mut rhost = MockRectHost::new(&shape, &settled.counts, &planned.fractions);
        for plan in planned.plans.values() {
            let quads = rect_quads(plan, &mut rhost).expect("rect quads emitted");
            // Area of L is 4*4 - 2*2 = 12 unit squares
            assert_eq!(quads.len(), 12);
            for q in &quads {
                let p = q.map(|id| rhost.verts[id as usize]);
                // Each quad is a 1x1 square
                assert!((dist3(p[0], p[1]) - 1.0).abs() < 1e-9);
                assert!((dist3(p[1], p[2]) - 1.0).abs() < 1e-9);
                assert!((dist3(p[2], p[3]) - 1.0).abs() < 1e-9);
                assert!((dist3(p[3], p[0]) - 1.0).abs() < 1e-9);
            }
        }
    }

    #[test]
    fn rect_quads_fails_closed_on_sample_count_mismatch() {
        let shape = l_prism();
        let size = 1.0;
        let mut counts: BTreeMap<usize, usize> = shape
            .edges
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let len = dist3(shape.vertices[e.v0].p, shape.vertices[e.v1].p);
                (i, (len / size).round().max(1.0) as usize)
            })
            .collect();
        let planned = plan_rects(&shape, size, &counts, false);
        let first_plan = planned.plans.values().next().expect("has plan");
        // Corrupt one edge count so host returns wrong number of samples
        let target_edge = first_plan.rect.edges[0].edge;
        *counts.get_mut(&target_edge).unwrap() += 1;
        let empty_fr = BTreeMap::new();
        let mut rhost = MockRectHost::new(&shape, &counts, &empty_fr);
        let err = rect_quads(first_plan, &mut rhost).unwrap_err();
        assert_eq!(err, "rect-count-mismatch");
    }

    #[test]
    fn settle_rect_repairs_external_odd_parity_ring_and_supports_short_first() {
        let shape = t_prism();
        let size = 1.0;
        let forced: Vec<usize> = shape
            .edges
            .iter()
            .map(|e| {
                let len = dist3(shape.vertices[e.v0].p, shape.vertices[e.v1].p);
                (len / size).round().max(1.0) as usize
            })
            .collect();
        let pairs = opposing_edge_pairs(&shape);
        let rects: Vec<RectFace> = (0..shape.faces.len())
            .filter_map(|f| analyze_rect(&shape, f))
            .collect();
        // Add a synthetic external odd parity ring on three edges whose forced counts sum odd
        let sample_edges = [0usize, 1, 2];
        let initial_sum: usize = sample_edges.iter().map(|&e| forced[e]).sum();
        let ring_edges = if initial_sum % 2 == 1 {
            sample_edges.to_vec()
        } else {
            // Find any subset of 1 edge with an odd forced count
            let odd_e = forced
                .iter()
                .position(|&c| c % 2 == 1)
                .expect("T-prism has length-1 edges");
            vec![odd_e]
        };
        let mut shost = MockSettleHost {
            pairs: &pairs,
            rects,
            size,
            rings: vec![ParityRing {
                edges: ring_edges.clone(),
            }],
        };
        let settled = settle_rect(&mut shost, &forced, true).expect("settles with odd ring repair");
        let ring_sum: usize = ring_edges.iter().map(|e| settled.counts[e]).sum();
        assert_eq!(ring_sum % 2, 0);
        // Settled counts match every lattice interval sum
        assert!(rect_floors(shost.rects(), size, &settled.counts, true).is_empty());
    }
}
