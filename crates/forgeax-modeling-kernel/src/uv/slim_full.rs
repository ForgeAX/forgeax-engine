//! Flip-free SLIM symmetric Dirichlet UV refinement & exact 2D triangle overlap detection
//! matching `packages/modeling/src/compute/uv-slim.ts` bit-for-bit.

use std::collections::BTreeSet;

use crate::dmath::{cos, sin};
use crate::mesh::geom::{cross, dot, length, normalize, sub, Vec3};
use crate::mesh::triangulate::orient2;
use crate::ops::bevel_full::BevelError;
use crate::uv::sparse_full::{
    least_squares_cholesky, solve_sparse_full, SolveMethod, SolveParams, TripletBuilder, WorkBudget,
};

pub const MAX_SLIM_ITERATIONS: usize = 24;
const CONVERGED: f64 = 1e-5;
const STEP_MARGIN: f64 = 0.8;
const BACKTRACKS: usize = 30;
const DENSITY_SLACK: f64 = 1e-9;

pub struct SlimIsland<'a> {
    pub points: &'a [Vec3],
    pub triangles: &'a [usize],
    pub disk: Option<&'a [usize]>,
}

#[derive(Debug, Clone)]
pub struct SlimResult {
    pub uv: Vec<f64>,
    pub iterations: usize,
    pub energy: f64,
    pub tutte: bool,
}

#[derive(Debug, Clone)]
pub struct Rest {
    pub area: Vec<f64>,
    pub g: Vec<f64>,
}

#[derive(Debug, Clone, Copy)]
pub struct LayoutFacts {
    pub energy: f64,
    pub flipped: usize,
    pub overlaps: usize,
    pub area_distortion: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefineVerdict {
    Accepted,
    Flipped,
    NoGain,
    Overlap,
    Density,
}

impl RefineVerdict {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Flipped => "flipped",
            Self::NoGain => "no-gain",
            Self::Overlap => "overlap",
            Self::Density => "density",
        }
    }
}

pub fn accept_refinement(before: LayoutFacts, after: LayoutFacts) -> RefineVerdict {
    if after.flipped > 0 {
        return RefineVerdict::Flipped;
    }
    if !(after.energy < before.energy) {
        return RefineVerdict::NoGain;
    }
    if after.overlaps > before.overlaps {
        return RefineVerdict::Overlap;
    }
    if after.area_distortion > before.area_distortion * (1.0 + DENSITY_SLACK) {
        return RefineVerdict::Density;
    }
    RefineVerdict::Accepted
}

pub fn rest_of(island: &SlimIsland<'_>) -> Option<Rest> {
    let tris = island.triangles;
    let count = tris.len() / 3;
    if island.points.is_empty() {
        return None;
    }
    let mut area = vec![0.0; count];
    let mut g = vec![0.0; 6 * count];
    let mut reach = 0.0f64;
    let p_first = island.points[0];
    for &p in island.points {
        reach = reach.max(length(sub(p, p_first)));
    }
    for t in 0..count {
        let p0 = island.points[tris[3 * t]];
        let p1 = island.points[tris[3 * t + 1]];
        let p2 = island.points[tris[3 * t + 2]];
        let e1 = sub(p1, p0);
        let e2 = sub(p2, p0);
        let normal = cross(e1, e2);
        let doubled = length(normal);
        if !(doubled > 1e-12 * reach * reach) {
            return None;
        }
        let x = normalize(e1);
        let y = normalize(cross(normal, x));
        let x1 = length(e1);
        let x2 = dot(e2, x);
        let y2 = dot(e2, y);
        let det = x1 * y2;
        let d00 = y2 / det;
        let d01 = -x2 / det;
        let d10 = 0.0;
        let d11 = x1 / det;
        area[t] = doubled * 0.5;
        let base = 6 * t;
        g[base] = -d00 - d10;
        g[base + 1] = d00;
        g[base + 2] = d10;
        g[base + 3] = -d01 - d11;
        g[base + 4] = d01;
        g[base + 5] = d11;
    }
    Some(Rest { area, g })
}

#[inline]
fn jacobian(rest: &Rest, tris: &[usize], x: &[f64], t: usize) -> [f64; 4] {
    let mut a = 0.0;
    let mut b = 0.0;
    let mut c = 0.0;
    let mut d = 0.0;
    for k in 0..3 {
        let e = tris[3 * t + k];
        let gx = rest.g[6 * t + k];
        let gy = rest.g[6 * t + 3 + k];
        let u = x[2 * e];
        let v = x[2 * e + 1];
        a += u * gx;
        b += u * gy;
        c += v * gx;
        d += v * gy;
    }
    [a, b, c, d]
}

pub fn energy_of(rest: &Rest, tris: &[usize], x: &[f64]) -> f64 {
    let mut total = 0.0;
    for t in 0..rest.area.len() {
        let [a, b, c, d] = jacobian(rest, tris, x, t);
        let det = a * d - b * c;
        if !(det > 0.0) {
            return f64::INFINITY;
        }
        let f = a * a + b * b + c * c + d * d;
        total += rest.area[t] * (f + f / (det * det));
    }
    total
}

fn area_scale(rest: &Rest, tris: &[usize], x: &[f64]) -> Option<f64> {
    let mut area3d = 0.0;
    let mut area_uv = 0.0;
    for t in 0..rest.area.len() {
        let [a, b, c, d] = jacobian(rest, tris, x, t);
        area3d += rest.area[t];
        area_uv += rest.area[t] * (a * d - b * c);
    }
    if area_uv > 0.0 {
        Some((area3d / area_uv).sqrt())
    } else {
        None
    }
}

pub fn slim_energy(island: &SlimIsland<'_>, uv: &[f64]) -> f64 {
    let Some(rest) = rest_of(island) else {
        return f64::INFINITY;
    };
    let Some(k) = area_scale(&rest, island.triangles, uv) else {
        return f64::INFINITY;
    };
    let scaled: Vec<f64> = uv.iter().map(|&v| v * k).collect();
    let area3d: f64 = rest.area.iter().sum();
    energy_of(&rest, island.triangles, &scaled) / area3d
}

pub fn flip_free_step(rest: &Rest, tris: &[usize], x: &[f64], dir: &[f64]) -> f64 {
    let mut step = f64::INFINITY;
    for t in 0..rest.area.len() {
        let [a, b, c, d] = jacobian(rest, tris, x, t);
        let [p, q, r, s] = jacobian(rest, tris, dir, t);
        let c0 = a * d - b * c;
        let c1 = a * s + p * d - b * r - q * c;
        let c2 = p * s - q * r;
        let mut root = f64::INFINITY;
        if c2.abs() <= 1e-14 * (c1.abs() + c0.abs()) {
            if c1 < 0.0 {
                root = -c0 / c1;
            }
        } else {
            let disc = c1 * c1 - 4.0 * c2 * c0;
            if disc >= 0.0 {
                let sgn = if c1 == 0.0 { 1.0 } else { c1.signum() };
                let h = -(c1 + sgn * disc.sqrt()) * 0.5;
                for candidate in [h / c2, c0 / h] {
                    if candidate > 0.0 && candidate < root {
                        root = candidate;
                    }
                }
            }
        }
        step = step.min(root);
    }
    step
}

pub fn line_search(
    rest: &Rest,
    tris: &[usize],
    x: &[f64],
    dir: &[f64],
    energy: f64,
) -> Option<(Vec<f64>, f64)> {
    let mut step = 1.0f64.min(STEP_MARGIN * flip_free_step(rest, tris, x, dir));
    for _ in 0..BACKTRACKS {
        if !(step > 0.0) {
            break;
        }
        let candidate: Vec<f64> = x
            .iter()
            .zip(dir.iter())
            .map(|(&xi, &di)| xi + step * di)
            .collect();
        let value = energy_of(rest, tris, &candidate);
        if value < energy {
            return Some((candidate, value));
        }
        step *= 0.5;
    }
    None
}

fn solve_least_squares(
    system: &TripletBuilder,
    rhs: &[f64],
    work: &mut WorkBudget,
    initial: &[f64],
) -> Result<Option<Vec<f64>>, BevelError> {
    let matrix = system.to_csr();
    if let Some(direct) = least_squares_cholesky(&matrix, rhs, work)? {
        return Ok(Some(direct.x));
    }
    let params = SolveParams {
        method: SolveMethod::Cgls,
        tolerance: Some(1e-10),
        max_iterations: None,
        jacobi_precondition: true,
    };
    match solve_sparse_full(&matrix, rhs, &params, work, Some(initial)) {
        Ok(solved) => Ok(Some(solved.x)),
        Err(e) => {
            if work.failed.is_some() {
                Err(e)
            } else {
                Ok(None)
            }
        }
    }
}

fn tutte(
    island: &SlimIsland<'_>,
    loop_els: &[usize],
    rest: &Rest,
    work: &mut WorkBudget,
) -> Result<Option<Vec<f64>>, BevelError> {
    let n = island.points.len();
    let tris = island.triangles;
    let mut x = vec![0.0; 2 * n];
    let mut fixed = vec![0u8; n];
    let mut steps = Vec::with_capacity(loop_els.len());
    let mut perimeter = 0.0;
    for (i, &e) in loop_els.iter().enumerate() {
        let next = loop_els[(i + 1) % loop_els.len()];
        let d = length(sub(island.points[next], island.points[e]));
        steps.push(d);
        perimeter += d;
    }
    if !(perimeter > 0.0) {
        return Ok(None);
    }
    let mut run = 0.0;
    for (i, &e) in loop_els.iter().enumerate() {
        let angle = (2.0 * std::f64::consts::PI * run) / perimeter;
        x[2 * e] = cos(angle);
        x[2 * e + 1] = sin(angle);
        fixed[e] = 1;
        run += steps[i];
    }
    // Preserve deterministic neighbor insertion order (matching JS Set insertion order in triangle walk)
    let mut neighbors: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut neighbor_sets: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); n];
    for t in (0..tris.len()).step_by(3) {
        for j in 0..3 {
            let a = tris[t + j];
            let b = tris[t + ((j + 1) % 3)];
            if neighbor_sets[a].insert(b) {
                neighbors[a].push(b);
            }
            if neighbor_sets[b].insert(a) {
                neighbors[b].push(a);
            }
        }
    }
    let mut column = vec![-1i32; n];
    let mut free = 0usize;
    for e in 0..n {
        if fixed[e] == 0 {
            column[e] = free as i32;
            free += 1;
        }
    }
    if free > 0 {
        work.spend((tris.len() * 4) as f64)?;
        let mut system = TripletBuilder::new(2 * free, 2 * free);
        let mut rhs = vec![0.0; 2 * free];
        for e in 0..n {
            let c = column[e];
            if c < 0 {
                continue;
            }
            let cu = c as usize;
            let deg = neighbors[e].len() as f64;
            system.add(2 * cu, 2 * cu, deg);
            system.add(2 * cu + 1, 2 * cu + 1, deg);
            for &o in &neighbors[e] {
                let k = column[o];
                if k < 0 {
                    rhs[2 * cu] += x[2 * o];
                    rhs[2 * cu + 1] += x[2 * o + 1];
                } else {
                    let ku = k as usize;
                    system.add(2 * cu, 2 * ku, -1.0);
                    system.add(2 * cu + 1, 2 * ku + 1, -1.0);
                }
            }
        }
        let init = vec![0.0; 2 * free];
        let Some(solved) = solve_least_squares(&system, &rhs, work, &init)? else {
            return Ok(None);
        };
        for e in 0..n {
            let c = column[e];
            if c < 0 {
                continue;
            }
            let cu = c as usize;
            x[2 * e] = solved[2 * cu];
            x[2 * e + 1] = solved[2 * cu + 1];
        }
    }
    if energy_of(rest, tris, &x).is_infinite() {
        for e in 0..n {
            x[2 * e + 1] = -x[2 * e + 1];
        }
        if energy_of(rest, tris, &x).is_infinite() {
            return Ok(None);
        }
    }
    Ok(Some(x))
}

#[inline]
fn slim_weight(s: f64) -> f64 {
    (((s + 1.0) * (s * s + 1.0)) / (s * s * s)).sqrt()
}

pub fn slim(
    island: &SlimIsland<'_>,
    start: &[f64],
    work: &mut WorkBudget,
    fixed: Option<&[u8]>,
    max_iters: Option<usize>,
) -> Result<Option<SlimResult>, BevelError> {
    let Some(rest) = rest_of(island) else {
        return Ok(None);
    };
    let cap = MAX_SLIM_ITERATIONS.min(max_iters.unwrap_or(MAX_SLIM_ITERATIONS));
    let tris = island.triangles;
    let n = island.points.len();
    let mut x = start.to_vec();
    let mut used_tutte = false;
    if energy_of(&rest, tris, &x).is_infinite() {
        let Some(disk) = island.disk else {
            return Ok(None);
        };
        if fixed.is_some() {
            return Ok(None);
        }
        let Some(embedded) = tutte(island, disk, &rest, work)? else {
            return Ok(None);
        };
        x = embedded;
        used_tutte = true;
    }
    let area3d: f64 = rest.area.iter().sum();
    let Some(k) = area_scale(&rest, tris, &x) else {
        return Ok(None);
    };
    if fixed.is_none() {
        for v in &mut x {
            *v *= k;
        }
    }
    let pin: i32 = if fixed.is_none() {
        tris[0] as i32
    } else {
        -1
    };
    let mut column = vec![-1i32; n];
    let mut free = 0usize;
    for e in 0..n {
        let is_fixed = fixed.is_some_and(|f| f[e] == 1);
        if e as i32 != pin && !is_fixed {
            column[e] = free as i32;
            free += 1;
        }
    }
    let mut energy = energy_of(&rest, tris, &x);
    let mut iterations = 0usize;
    while free > 0 && iterations < cap {
        work.spend((rest.area.len() * 48) as f64)?;
        iterations += 1;
        let mut system = TripletBuilder::new(4 * rest.area.len(), 2 * free);
        let mut rhs = vec![0.0; 4 * rest.area.len()];
        for t in 0..rest.area.len() {
            let [a, b, c, d] = jacobian(&rest, tris, &x, t);
            let e = (a + d) * 0.5;
            let h = (c - b) * 0.5;
            let f = (a - d) * 0.5;
            let gg = (c + b) * 0.5;
            let q = (e * e + h * h).sqrt();
            let r = (f * f + gg * gg).sqrt();
            let s1 = q + r;
            let s2 = q - r;
            let rot = [e / q, -h / q, h / q, e / q];
            let m = [a * a + b * b, a * c + b * d, a * c + b * d, c * c + d * d];
            let w1 = slim_weight(s1);
            let w2 = slim_weight(s2);
            let l1 = s1 * s1;
            let l2 = s2 * s2;
            let w_mat = if l1 - l2 > 1e-12 * l1 {
                let denom = l1 - l2;
                [
                    (w1 * (m[0] - l2) - w2 * (m[0] - l1)) / denom,
                    (w1 * m[1] - w2 * m[1]) / denom,
                    (w1 * m[2] - w2 * m[2]) / denom,
                    (w1 * (m[3] - l2) - w2 * (m[3] - l1)) / denom,
                ]
            } else {
                [w1, 0.0, 0.0, w1]
            };
            let root = rest.area[t].sqrt();
            for i in 0..2 {
                for j in 0..2 {
                    let row = 4 * t + 2 * i + j;
                    let wi0 = w_mat[2 * i] * root;
                    let wi1 = w_mat[2 * i + 1] * root;
                    let mut target = wi0 * rot[j] + wi1 * rot[2 + j];
                    for k3 in 0..3 {
                        let el = tris[3 * t + k3];
                        let gj = rest.g[6 * t + 3 * j + k3];
                        let col = column[el];
                        if col < 0 {
                            target -= wi0 * gj * x[2 * el] + wi1 * gj * x[2 * el + 1];
                            continue;
                        }
                        let cu = col as usize;
                        system.add(row, 2 * cu, wi0 * gj);
                        system.add(row, 2 * cu + 1, wi1 * gj);
                    }
                    rhs[row] = target;
                }
            }
        }
        let mut initial = vec![0.0; 2 * free];
        for el in 0..n {
            let col = column[el];
            if col < 0 {
                continue;
            }
            let cu = col as usize;
            initial[2 * cu] = x[2 * el];
            initial[2 * cu + 1] = x[2 * el + 1];
        }
        let Some(solved) = solve_least_squares(&system, &rhs, work, &initial)? else {
            break;
        };
        let mut dir = vec![0.0; 2 * n];
        for el in 0..n {
            let col = column[el];
            if col < 0 {
                continue;
            }
            let cu = col as usize;
            dir[2 * el] = solved[2 * cu] - x[2 * el];
            dir[2 * el + 1] = solved[2 * cu + 1] - x[2 * el + 1];
        }
        let Some((next_x, next_energy)) = line_search(&rest, tris, &x, &dir, energy) else {
            break;
        };
        let gain = (energy - next_energy) / energy;
        x = next_x;
        energy = next_energy;
        if gain < CONVERGED {
            break;
        }
    }
    if fixed.is_some() {
        return Ok(Some(SlimResult {
            uv: x,
            iterations,
            energy: energy / area3d,
            tutte: false,
        }));
    }
    let Some(final_scale) = area_scale(&rest, tris, &x) else {
        return Ok(None);
    };
    let uv: Vec<f64> = x.iter().map(|&v| v * final_scale).collect();
    let final_e = energy_of(&rest, tris, &uv) / area3d;
    Ok(Some(SlimResult {
        uv,
        iterations,
        energy: final_e,
        tutte: used_tutte,
    }))
}

#[inline]
fn sign_orient2(p: [f64; 2], q: [f64; 2], r: [f64; 2]) -> i32 {
    let v = orient2(p, q, r);
    if v > 0.0 {
        1
    } else if v < 0.0 {
        -1
    } else {
        0
    }
}

#[inline]
fn strictly_inside_2d(p: [f64; 2], t: &[[f64; 2]; 3]) -> bool {
    sign_orient2(t[0], t[1], p) > 0
        && sign_orient2(t[1], t[2], p) > 0
        && sign_orient2(t[2], t[0], p) > 0
}

/// Exact 2D positive-area triangle overlap check matching `predicates.ts::trianglesOverlap2d`.
pub fn triangles_overlap_2d_exact(a: &[[f64; 2]; 3], b: &[[f64; 2]; 3]) -> bool {
    let ca = [
        (a[0][0] + a[1][0] + a[2][0]) / 3.0,
        (a[0][1] + a[1][1] + a[2][1]) / 3.0,
    ];
    let cb = [
        (b[0][0] + b[1][0] + b[2][0]) / 3.0,
        (b[0][1] + b[1][1] + b[2][1]) / 3.0,
    ];
    if strictly_inside_2d(ca, b) || strictly_inside_2d(cb, a) {
        return true;
    }
    for k in 0..3 {
        if strictly_inside_2d(a[k], b) || strictly_inside_2d(b[k], a) {
            return true;
        }
        let p = a[k];
        let q = a[(k + 1) % 3];
        for l in 0..3 {
            let r = b[l];
            let t = b[(l + 1) % 3];
            if sign_orient2(p, q, r) * sign_orient2(p, q, t) < 0
                && sign_orient2(r, t, p) * sign_orient2(r, t, q) < 0
            {
                return true;
            }
        }
    }
    false
}

/// Exact overlapping triangle pair count matching `uv-slim.ts::overlapPairs`.
pub fn overlap_pairs(triangles: &[usize], uv: &[f64]) -> usize {
    struct TriBox {
        lo: f64,
        hi: f64,
        ylo: f64,
        yhi: f64,
        p: [[f64; 2]; 3],
    }
    let mut boxes = Vec::with_capacity(triangles.len() / 3);
    for t in (0..triangles.len()).step_by(3) {
        let e0 = triangles[t];
        let e1 = triangles[t + 1];
        let e2 = triangles[t + 2];
        let a = [uv[2 * e0], uv[2 * e0 + 1]];
        let b = [uv[2 * e1], uv[2 * e1 + 1]];
        let c = [uv[2 * e2], uv[2 * e2 + 1]];
        let turn = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
        if turn == 0.0 || turn.is_nan() {
            continue;
        }
        let ccw = if turn > 0.0 { [a, b, c] } else { [a, c, b] };
        let lo = ccw[0][0].min(ccw[1][0]).min(ccw[2][0]);
        let hi = ccw[0][0].max(ccw[1][0]).max(ccw[2][0]);
        let ylo = ccw[0][1].min(ccw[1][1]).min(ccw[2][1]);
        let yhi = ccw[0][1].max(ccw[1][1]).max(ccw[2][1]);
        boxes.push(TriBox {
            lo,
            hi,
            ylo,
            yhi,
            p: ccw,
        });
    }
    boxes.sort_by(|a, b| a.lo.total_cmp(&b.lo));
    let mut pairs = 0usize;
    for i in 0..boxes.len() {
        let a = &boxes[i];
        for b in &boxes[i + 1..] {
            if b.lo >= a.hi {
                break;
            }
            if b.ylo >= a.yhi || a.ylo >= b.yhi {
                continue;
            }
            if triangles_overlap_2d_exact(&a.p, &b.p) {
                pairs += 1;
            }
        }
    }
    pairs
}
