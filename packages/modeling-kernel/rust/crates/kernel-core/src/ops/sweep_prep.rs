//! Sweep overlap broadphase + exact triangle crossing check, and loft loop
//! alignment, resampling, and Catmull-Rom row preparation.
//!
//! Matches `packages/modeling/src/sweep.ts` contract-for-contract while invoking
//! `crate::ops::intersect::triangle_contact_exact` directly in-process with zero FFI overhead.

use std::f64::consts::PI;

use crate::dmath::atan2;
use crate::mesh::geom::{add, cross, dot, length, newell, normalize, scale, sub, Vec3};
use crate::ops::intersect::{triangle_contact_exact, Contact};
use crate::ops::remesh_query::orient2d;

/// Fraction distance under which matched profile vertices count as the same position.
pub const MATCH_EPSILON: f64 = 1e-6;

/// Default cap on crossing span pairs collected by `check_tube_overlaps`.
pub const OVERLAP_POINTS: usize = 16;

// ---- Shared Geometry & Error Types --------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OverlapHit {
    pub span_a: usize,
    pub span_b: usize,
    pub point: Vec3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoftMatchMode {
    ArcLength,
    Index,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SweepPrepErrorCode {
    InvalidArgument,
    Degenerate,
    Precondition,
}

impl SweepPrepErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidArgument => "model-invalid-argument",
            Self::Degenerate => "model-degenerate",
            Self::Precondition => "model-precondition",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SweepPrepError {
    pub code: SweepPrepErrorCode,
    pub expected: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl SweepPrepError {
    fn invalid(expected: impl Into<String>, detail_json: String, hint: Option<&str>) -> Self {
        Self {
            code: SweepPrepErrorCode::InvalidArgument,
            expected: expected.into(),
            detail_json,
            hint: hint.map(ToString::to_string),
        }
    }

    fn degenerate(expected: impl Into<String>, detail_json: String, hint: Option<&str>) -> Self {
        Self {
            code: SweepPrepErrorCode::Degenerate,
            expected: expected.into(),
            detail_json,
            hint: hint.map(ToString::to_string),
        }
    }

    fn precondition(expected: impl Into<String>, detail_json: String, hint: Option<&str>) -> Self {
        Self {
            code: SweepPrepErrorCode::Precondition,
            expected: expected.into(),
            detail_json,
            hint: hint.map(ToString::to_string),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CapFrame {
    pub centroid: Vec3,
    pub normal: Vec3,
    pub e1: Vec3,
    pub e2: Vec3,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PreparedLoftRows {
    pub rows: Vec<Vec<Vec3>>,
    pub row_of: Vec<i32>,
    pub closed: bool,
    pub caps: bool,
    pub u: Vec<f64>,
    pub v: Vec<f64>,
    pub turns: Vec<Vec<f64>>,
    pub sharp_columns: Vec<Vec<bool>>,
    pub start_frame: CapFrame,
    pub end_frame: CapFrame,
}

// ---- Loop & Curve Helpers -----------------------------------------------------------------

/// Edge lengths of a closed 3D loop.
pub fn edge_lengths_3d(loop_pts: &[Vec3]) -> Vec<f64> {
    let n = loop_pts.len();
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let p = loop_pts[i];
        let q = loop_pts[(i + 1) % n];
        let dx = q[0] - p[0];
        let dy = q[1] - p[1];
        let dz = q[2] - p[2];
        out.push((dx * dx + dy * dy + dz * dz).sqrt());
    }
    out
}

/// Cumulative arc-length fractions in `[0, 1)` and total perimeter of a closed 3D loop.
pub fn fractions_3d(loop_pts: &[Vec3]) -> (Vec<f64>, f64) {
    let lengths = edge_lengths_3d(loop_pts);
    let perimeter: f64 = lengths.iter().copied().sum();
    let mut at = Vec::with_capacity(lengths.len());
    let mut run = 0.0;
    for l in lengths {
        at.push(run / perimeter);
        run += l;
    }
    (at, perimeter)
}

/// Evaluate a closed 3D loop at arc-length fraction `u` in `[0, 1)`.
pub fn point_at_3d(loop_pts: &[Vec3], at: &[f64], u: f64) -> Vec3 {
    let mut nearest: Option<usize> = None;
    for (k, &f) in at.iter().enumerate() {
        if (f - u).abs() <= MATCH_EPSILON {
            nearest = Some(k);
        }
    }
    if let Some(idx) = nearest {
        return loop_pts[idx];
    }
    let mut k = 0usize;
    while k + 1 < at.len() && at[k + 1] <= u {
        k += 1;
    }
    let f0 = at[k];
    let f1 = if k + 1 < at.len() { at[k + 1] } else { 1.0 };
    let w = (u - f0) / (f1 - f0);
    let a = loop_pts[k];
    let b = loop_pts[(k + 1) % loop_pts.len()];
    [
        a[0] + (b[0] - a[0]) * w,
        a[1] + (b[1] - a[1]) * w,
        a[2] + (b[2] - a[2]) * w,
    ]
}

/// Resample closed 3D loops onto one shared vertex count at the merged union of
/// all loops' arc-length fractions, preserving every corner of every loop.
pub fn match_loops_3d(loops: &[Vec<Vec3>]) -> Vec<Vec<Vec3>> {
    if loops.is_empty() {
        return Vec::new();
    }
    let all: Vec<(Vec<f64>, f64)> = loops.iter().map(|l| fractions_3d(l)).collect();
    let mut union: Vec<f64> = all.iter().flat_map(|(at, _)| at.iter().copied()).collect();
    union.sort_by(|a, b| a.total_cmp(b));
    let mut merged: Vec<f64> = Vec::with_capacity(union.len());
    for u in union {
        if merged.is_empty() || u - *merged.last().unwrap() > MATCH_EPSILON {
            merged.push(u);
        }
    }
    loops
        .iter()
        .enumerate()
        .map(|(i, loop_pts)| {
            let at = &all[i].0;
            merged.iter().map(|&u| point_at_3d(loop_pts, at, u)).collect()
        })
        .collect()
}

/// Turning angle (radians) at each vertex of a closed 3D loop.
pub fn turn_angles_3d(loop_pts: &[Vec3]) -> Vec<f64> {
    let n = loop_pts.len();
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let a = loop_pts[(i + n - 1) % n];
        let b = loop_pts[i];
        let c = loop_pts[(i + 1) % n];
        let d1 = sub(b, a);
        let d2 = sub(c, b);
        out.push(atan2(length(cross(d1, d2)), dot(d1, d2)));
    }
    out
}

/// Exact 2D closed-segment intersection test matching `primitives.ts::segmentsCross`.
pub fn segments_cross_2d(a: [f64; 2], b: [f64; 2], c: [f64; 2], d: [f64; 2]) -> bool {
    if a[0].max(b[0]) < c[0].min(d[0])
        || c[0].max(d[0]) < a[0].min(b[0])
        || a[1].max(b[1]) < c[1].min(d[1])
        || c[1].max(d[1]) < a[1].min(b[1])
    {
        return false;
    }
    let d1 = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
    let d2 = orient2d(a[0], a[1], b[0], b[1], d[0], d[1]);
    let d3 = orient2d(c[0], c[1], d[0], d[1], a[0], a[1]);
    let d4 = orient2d(c[0], c[1], d[0], d[1], b[0], b[1]);
    if d1 * d2 < 0.0 && d3 * d4 < 0.0 {
        return true;
    }
    let within = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| -> bool {
        p[0].min(q[0]) <= r[0]
            && r[0] <= p[0].max(q[0])
            && p[1].min(q[1]) <= r[1]
            && r[1] <= p[1].max(q[1])
    };
    (d1 == 0.0 && within(a, b, c))
        || (d2 == 0.0 && within(a, b, d))
        || (d3 == 0.0 && within(c, d, a))
        || (d4 == 0.0 && within(c, d, b))
}

/// First pair of non-adjacent edges of a closed 2D polygon that cross or touch.
pub fn crossing_edges_2d(points: &[[f64; 2]]) -> Option<(usize, usize)> {
    let n = points.len();
    for i in 0..n {
        for j in (i + 2)..n {
            if i == 0 && j == n - 1 {
                continue;
            }
            if segments_cross_2d(points[i], points[i + 1], points[j], points[(j + 1) % n]) {
                return Some((i, j));
            }
        }
    }
    None
}

/// Keep the first vertex and reverse the winding of a closed loop.
pub fn reversed_loop<T: Clone>(loop_pts: &[T]) -> Vec<T> {
    if loop_pts.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(loop_pts.len());
    out.push(loop_pts[0].clone());
    for item in loop_pts[1..].iter().rev() {
        out.push(item.clone());
    }
    out
}

/// Rotate/restart `next_points` at the arc-length offset that best follows `prev_points`
/// (relative to their centroids), matching `sweep.ts::alignedTo` (64-sample rotational search).
pub fn aligned_to(
    prev_points: &[Vec3],
    prev_centroid: Vec3,
    next_points: &[Vec3],
    next_centroid: Vec3,
) -> Vec<Vec3> {
    const SAMPLES: usize = 64;
    let (ref_at, _) = fractions_3d(prev_points);
    let (own_at, _) = fractions_3d(next_points);
    let mut at = [0.0f64; SAMPLES];
    let mut reference = [[0.0f64; 3]; SAMPLES];
    for k in 0..SAMPLES {
        let u = (k as f64) / (SAMPLES as f64);
        at[k] = u;
        reference[k] = sub(point_at_3d(prev_points, &ref_at, u), prev_centroid);
    }

    let cost = |offset: f64| -> f64 {
        let mut sum = 0.0;
        for m in 0..SAMPLES {
            let p = point_at_3d(next_points, &own_at, (offset + at[m]) % 1.0);
            let d = sub(sub(p, next_centroid), reference[m]);
            sum += dot(d, d);
        }
        sum
    };

    let mut best = 0.0f64;
    let mut best_cost = f64::INFINITY;
    for &offset in own_at.iter().chain(at.iter()) {
        let c = cost(offset);
        if c < best_cost - 1e-12 {
            best_cost = c;
            best = offset;
        }
    }

    let n = next_points.len();
    let snap = 0.25 / (SAMPLES as f64);
    if let Some(vertex) = own_at.iter().position(|&f| (f - best).abs() <= snap) {
        let mut out = Vec::with_capacity(n);
        out.extend_from_slice(&next_points[vertex..]);
        out.extend_from_slice(&next_points[..vertex]);
        return out;
    }
    let k = own_at.iter().position(|&f| f > best).unwrap_or(n);
    let start = point_at_3d(next_points, &own_at, best);
    let mut out = Vec::with_capacity(n + 1);
    out.push(start);
    out.extend_from_slice(&next_points[k..]);
    out.extend_from_slice(&next_points[..k]);
    out
}

/// Explicit Catmull-Rom knot parametrization strategy.
///
/// - `Uniform`: classic evenly spaced knots (`alpha = 0`); fast, may overshoot or form cusps on
///   non-uniform control point spacing.
/// - `Centripetal`: Barry-Goldman centripetal knots (`alpha = 0.5`); guarantees no cusps or
///   self-loops within a span on non-uniform control point spacing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatmullRomParametrization {
    Uniform,
    Centripetal,
}

/// Uniform Catmull-Rom interpolation between `p1` and `p2` using neighbours `p0` and `p3`.
#[inline]
pub fn catmull_rom_row(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: f64) -> Vec3 {
    let t2 = t * t;
    let t3 = t2 * t;
    let m1 = scale(sub(p2, p0), 0.5);
    let m2 = scale(sub(p3, p1), 0.5);
    add(
        add(
            scale(p1, 2.0 * t3 - 3.0 * t2 + 1.0),
            scale(m1, t3 - 2.0 * t2 + t),
        ),
        add(scale(p2, -2.0 * t3 + 3.0 * t2), scale(m2, t3 - t2)),
    )
}

/// Evaluate a Catmull-Rom span `[p1, p2]` at `t` in `[0, 1]` using an explicit parametrization.
pub fn catmull_rom_point(
    p0: Vec3,
    p1: Vec3,
    p2: Vec3,
    p3: Vec3,
    t: f64,
    parametrization: CatmullRomParametrization,
) -> Result<Vec3, SweepPrepError> {
    if !t.is_finite() {
        return Err(SweepPrepError::invalid(
            "Catmull-Rom parameter t must be finite",
            format!("{{\"t\":{t}}}"),
            None,
        ));
    }
    match parametrization {
        CatmullRomParametrization::Uniform => Ok(catmull_rom_row(p0, p1, p2, p3, t)),
        CatmullRomParametrization::Centripetal => {
            let t1 = length(sub(p1, p0)).sqrt();
            let t2 = t1 + length(sub(p2, p1)).sqrt();
            let t3 = t2 + length(sub(p3, p2)).sqrt();
            if t1 == 0.0 || t2 == t1 || t3 == t2 {
                return Err(SweepPrepError::degenerate(
                    "consecutive Catmull-Rom control points must differ",
                    "{}".to_string(),
                    None,
                ));
            }
            if t <= 0.0 {
                return Ok(p1);
            }
            if t >= 1.0 {
                return Ok(p2);
            }
            let lerp = |a: Vec3, b: Vec3, ta: f64, tb: f64, u: f64| -> Vec3 {
                add(scale(a, (tb - u) / (tb - ta)), scale(b, (u - ta) / (tb - ta)))
            };
            let u = t1 + (t2 - t1) * t;
            let a1 = lerp(p0, p1, 0.0, t1, u);
            let a2 = lerp(p1, p2, t1, t2, u);
            let a3 = lerp(p2, p3, t2, t3, u);
            let b1 = lerp(a1, a2, 0.0, t2, u);
            let b2 = lerp(a2, a3, t1, t3, u);
            Ok(lerp(b1, b2, t1, t2, u))
        }
    }
}

/// Sample an open or closed 3D Catmull-Rom spline with `segments` samples per control span
/// using an explicit parametrization strategy.
pub fn sample_catmull_rom_points(
    points: &[Vec3],
    closed: bool,
    segments: usize,
    parametrization: CatmullRomParametrization,
) -> Result<Vec<Vec3>, SweepPrepError> {
    let n = points.len();
    let min_pts = if closed { 3 } else { 2 };
    if n < min_pts {
        return Err(SweepPrepError::invalid(
            format!("Catmull-Rom requires at least {min_pts} points"),
            format!("{{\"count\":{n}}}"),
            None,
        ));
    }
    if segments < 1 {
        return Err(SweepPrepError::invalid(
            "segments must be >= 1",
            format!("{{\"segments\":{segments}}}"),
            None,
        ));
    }
    let spans = if closed { n } else { n - 1 };
    let control = |i: isize| -> Vec3 {
        if closed {
            let idx = ((i % (n as isize)) + (n as isize)) as usize % n;
            return points[idx];
        }
        if i < 0 {
            return sub(scale(points[0], 2.0), points[1]);
        }
        if i >= n as isize {
            return sub(scale(points[n - 1], 2.0), points[n - 2]);
        }
        points[i as usize]
    };
    let mut out = Vec::with_capacity(spans * segments + usize::from(!closed));
    for i in 0..spans {
        let p0 = control(i as isize - 1);
        let p1 = control(i as isize);
        let p2 = control(i as isize + 1);
        let p3 = control(i as isize + 2);
        let last = if !closed && i + 1 == spans {
            segments
        } else {
            segments - 1
        };
        for k in 0..=last {
            let u = (k as f64) / (segments as f64);
            out.push(catmull_rom_point(p0, p1, p2, p3, u, parametrization)?);
        }
    }
    Ok(out)
}

/// Resample closed 2D profiles onto one shared vertex count preserving every corner,
/// reusing [`match_loops_3d`].
pub fn match_profiles_2d(profiles: &[Vec<[f64; 2]>]) -> Vec<Vec<[f64; 2]>> {
    let lifted: Vec<Vec<Vec3>> = profiles
        .iter()
        .map(|loop_pts| loop_pts.iter().map(|&[x, y]| [x, y, 0.0]).collect())
        .collect();
    match_loops_3d(&lifted)
        .into_iter()
        .map(|loop_pts| loop_pts.into_iter().map(|p| [p[0], p[1]]).collect())
        .collect()
}

/// Signed volume of the surface joining `loops` index by index (with fan caps when open).
pub fn loft_volume(loops: &[Vec<Vec3>], closed: bool) -> f64 {
    if loops.is_empty() || loops[0].is_empty() {
        return 0.0;
    }
    let pivot = loops[0][0];
    let mut six = 0.0;
    let mut tri = |a: Vec3, b: Vec3, c: Vec3| {
        six += dot(sub(a, pivot), cross(sub(b, pivot), sub(c, pivot)));
    };
    let spans = if closed { loops.len() } else { loops.len() - 1 };
    for i in 0..spans {
        let a = &loops[i];
        let b = &loops[(i + 1) % loops.len()];
        let m = a.len();
        for j in 0..m {
            let k = (j + 1) % m;
            tri(a[j], a[k], b[k]);
            tri(a[j], b[k], b[j]);
        }
    }
    if !closed {
        for (loop_pts, sign) in [(&loops[0], -1i32), (&loops[loops.len() - 1], 1i32)] {
            let c = row_centroid(loop_pts);
            let m = loop_pts.len();
            for j in 0..m {
                let p = loop_pts[j];
                let q = loop_pts[(j + 1) % m];
                if sign > 0 {
                    tri(c, p, q);
                } else {
                    tri(c, q, p);
                }
            }
        }
    }
    six / 6.0
}

/// Squared closest distance between 3D line segments `ab` and `cd`.
pub fn segment_distance_sq(a: Vec3, b: Vec3, c: Vec3, d: Vec3) -> f64 {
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

#[inline]
fn row_centroid(points: &[Vec3]) -> Vec3 {
    let mut sum = [0.0f64; 3];
    for &p in points {
        sum[0] += p[0];
        sum[1] += p[1];
        sum[2] += p[2];
    }
    scale(sum, 1.0 / (points.len() as f64))
}

// ---- Tube Overlap Broadphase + Exact Triangle Crossing ------------------------------------

#[derive(Debug, Clone, Copy)]
struct Aabb {
    lo: [f64; 3],
    hi: [f64; 3],
}

impl Aabb {
    fn from_slice(points: &[Vec3]) -> Self {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for &p in points {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
        }
        Self { lo, hi }
    }

    fn from_two_slices(a: &[Vec3], b: &[Vec3]) -> Self {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for &p in a.iter().chain(b.iter()) {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
            }
        }
        Self { lo, hi }
    }

    #[inline]
    fn apart(&self, other: &Self, tolerance: f64) -> bool {
        self.lo[0] > other.hi[0] + tolerance
            || other.lo[0] > self.hi[0] + tolerance
            || self.lo[1] > other.hi[1] + tolerance
            || other.lo[1] > self.hi[1] + tolerance
            || self.lo[2] > other.hi[2] + tolerance
            || other.lo[2] > self.hi[2] + tolerance
    }
}

/// Triangles a non-planar side quad splits into (along its shorter diagonal),
/// or `None` when the quad is planar within `tolerance * 10`.
pub fn side_split(points: &[Vec3; 4], tolerance: f64) -> Option<[[usize; 3]; 2]> {
    let normal = normalize(newell(points));
    let origin = points[0];
    let mut deviation = 0.0f64;
    for &p in points {
        deviation = deviation.max(dot(sub(p, origin), normal).abs());
    }
    if deviation <= tolerance * 10.0 {
        return None;
    }
    let ac = length(sub(points[2], points[0]));
    let bd = length(sub(points[3], points[1]));
    if bd < ac {
        Some([[0, 1, 3], [1, 2, 3]])
    } else {
        Some([[0, 1, 2], [0, 2, 3]])
    }
}

#[inline]
fn quad_triangles(q: &[Vec3; 4], tolerance: f64) -> [[Vec3; 3]; 2] {
    let idx = side_split(q, tolerance).unwrap_or([[0, 1, 2], [0, 2, 3]]);
    [
        [q[idx[0][0]], q[idx[0][1]], q[idx[0][2]]],
        [q[idx[1][0]], q[idx[1][1]], q[idx[1][2]]],
    ]
}

fn derive_arc_params(
    rows: &[Vec<Vec3>],
    closed: bool,
    station_s: Option<&[f64]>,
    total_length: Option<f64>,
    radius: Option<f64>,
) -> (Vec<f64>, f64, f64) {
    let n = rows.len();
    let centroids: Vec<Vec3> = rows.iter().map(|r| row_centroid(r)).collect();

    let s_vals: Vec<f64> = if let Some(s) = station_s {
        s.to_vec()
    } else {
        let mut s = Vec::with_capacity(n);
        s.push(0.0);
        for i in 1..n {
            let d = length(sub(centroids[i], centroids[i - 1]));
            s.push(s[i - 1] + d);
        }
        s
    };

    let total = total_length.unwrap_or_else(|| {
        let last = *s_vals.last().unwrap_or(&0.0);
        if closed && n > 1 {
            last + length(sub(centroids[0], centroids[n - 1]))
        } else {
            last
        }
    });

    let rad = radius.unwrap_or_else(|| {
        let mut r = 0.0f64;
        for (row, &c) in rows.iter().zip(centroids.iter()) {
            for &p in row {
                r = r.max(length(sub(p, c)));
            }
        }
        r
    });

    (s_vals, total, rad)
}

/// Sweep-and-prune broadphase along the longest tube axis followed by exact
/// `triangle_contact_exact` side-wall comparison, matching `sweep.ts::overlapError`.
///
/// Collects up to `max_hits` crossing span pairs (`max_hits == 0` uses `OVERLAP_POINTS = 16`).
pub fn check_tube_overlaps(
    rows: &[Vec<Vec3>],
    closed: bool,
    tolerance: f64,
    station_s: Option<&[f64]>,
    total_length: Option<f64>,
    radius: Option<f64>,
    max_hits: usize,
) -> Vec<OverlapHit> {
    let n = rows.len();
    if n < 2 {
        return Vec::new();
    }
    let sides = rows[0].len();
    if sides < 3 || rows.iter().any(|r| r.len() != sides) {
        return Vec::new();
    }
    let spans = if closed { n } else { n - 1 };
    if spans < 2 {
        return Vec::new();
    }
    let limit = if max_hits == 0 {
        OVERLAP_POINTS
    } else {
        max_hits
    };

    let (s_vals, total, rad) = derive_arc_params(rows, closed, station_s, total_length, radius);
    if s_vals.len() != n {
        return Vec::new();
    }

    let boxes: Vec<Aabb> = (0..spans)
        .map(|i| Aabb::from_two_slices(&rows[i], &rows[(i + 1) % n]))
        .collect();

    let mut extent_lo = [f64::INFINITY; 3];
    let mut extent_hi = [f64::NEG_INFINITY; 3];
    for row in rows {
        for &p in row {
            for k in 0..3 {
                extent_lo[k] = extent_lo[k].min(p[k]);
                extent_hi[k] = extent_hi[k].max(p[k]);
            }
        }
    }
    let mut axis = 0usize;
    for k in 1..3 {
        if extent_hi[k] - extent_lo[k] > extent_hi[axis] - extent_lo[axis] {
            axis = k;
        }
    }

    let mut order: Vec<usize> = (0..spans).collect();
    order.sort_by(|&a, &b| {
        boxes[a].lo[axis]
            .total_cmp(&boxes[b].lo[axis])
            .then_with(|| a.cmp(&b))
    });

    let reach = PI * rad;
    let start_of = |i: usize| s_vals[i];
    let end_of = |i: usize| if i + 1 < n { s_vals[i + 1] } else { total };
    let quad_of = |i: usize, j: usize| -> [Vec3; 4] {
        let r0 = &rows[i % n];
        let r1 = &rows[(i + 1) % n];
        let j1 = (j + 1) % sides;
        [r0[j], r0[j1], r1[j1], r1[j]]
    };

    let mut hits: Vec<OverlapHit> = Vec::new();
    for x in 0..order.len() {
        if hits.len() >= limit {
            break;
        }
        let i = order[x];
        let bi = boxes[i];
        for &k in &order[(x + 1)..] {
            if hits.len() >= limit {
                break;
            }
            let bk = boxes[k];
            if bk.lo[axis] > bi.hi[axis] + tolerance {
                break;
            }
            if bi.apart(&bk, tolerance) {
                continue;
            }
            let (a, b) = if i < k { (i, k) } else { (k, i) };
            let mut gap = start_of(b) - end_of(a);
            if closed {
                gap = gap.min(total - end_of(b) + start_of(a));
            }
            if gap <= reach {
                continue;
            }
            let box_b = boxes[b];
            let mut hit: Option<Vec3> = None;
            'quad_pair: for j in 0..sides {
                let qa = quad_of(a, j);
                let ba = Aabb::from_slice(&qa);
                if ba.apart(&box_b, tolerance) {
                    continue;
                }
                let tris_a = quad_triangles(&qa, tolerance);
                for m in 0..sides {
                    let qb = quad_of(b, m);
                    if ba.apart(&Aabb::from_slice(&qb), tolerance) {
                        continue;
                    }
                    let tris_b = quad_triangles(&qb, tolerance);
                    for ta in &tris_a {
                        if tris_b
                            .iter()
                            .any(|tb| triangle_contact_exact(ta, tb, tolerance) == Contact::Cross)
                        {
                            hit = Some(scale(add(add(qa[0], qa[2]), add(qb[0], qb[2])), 0.25));
                            break 'quad_pair;
                        }
                    }
                }
            }
            if let Some(point) = hit {
                hits.push(OverlapHit {
                    span_a: a,
                    span_b: b,
                    point,
                });
            }
        }
    }
    hits
}

/// Return the first distant tube self-overlap crossing, if any.
pub fn check_tube_overlap(
    rows: &[Vec<Vec3>],
    closed: bool,
    tolerance: f64,
    station_s: Option<&[f64]>,
    total_length: Option<f64>,
    radius: Option<f64>,
) -> Option<OverlapHit> {
    check_tube_overlaps(rows, closed, tolerance, station_s, total_length, radius, 1)
        .into_iter()
        .next()
}

// ---- Loft Row Preparation -----------------------------------------------------------------

struct PlanarSection {
    points: Vec<Vec3>,
    normal: Vec3,
    centroid: Vec3,
}

fn read_loft_section(
    index: usize,
    raw: &[Vec3],
    tolerance: f64,
    require_planar: bool,
) -> Result<PlanarSection, SweepPrepError> {
    let name = format!("profiles[{index}]");
    for p in raw {
        for &c in p {
            if !c.is_finite() {
                return Err(SweepPrepError::invalid(
                    format!("{name} is a finite number"),
                    format!("{{\"{name}\":null}}"),
                    None,
                ));
            }
        }
    }
    let mut points = raw.to_vec();
    if points.len() > 3 && points[0] == *points.last().unwrap() {
        points.pop();
    }
    if points.len() < 3 {
        return Err(SweepPrepError::invalid(
            format!("{name} has at least 3 distinct points"),
            format!("{{\"count\":{}}}", points.len()),
            None,
        ));
    }
    for i in 0..points.len() {
        let d = length(sub(points[(i + 1) % points.len()], points[i]));
        if d <= tolerance {
            return Err(SweepPrepError::degenerate(
                format!("consecutive {name} points differ"),
                format!("{{\"index\":{i},\"distance\":{d}}}"),
                None,
            ));
        }
    }
    let area_vec = newell(&points);
    let area = length(area_vec) / 2.0;
    if area <= tolerance * tolerance {
        return Err(SweepPrepError::degenerate(
            format!("{name} encloses a non-zero area (its points are not colinear)"),
            format!("{{\"area\":{area}}}"),
            None,
        ));
    }
    let normal = normalize(area_vec);
    let centroid = row_centroid(&points);
    if require_planar {
        let mut deviation = 0.0f64;
        for &p in &points {
            deviation = deviation.max(dot(sub(p, centroid), normal).abs());
        }
        if deviation > tolerance * 10.0 {
            return Err(SweepPrepError::precondition(
                format!("{name} is planar"),
                format!(
                    "{{\"deviation\":{deviation},\"tolerance\":{}}}",
                    tolerance * 10.0
                ),
                Some("flatten the section or split it into planar sections"),
            ));
        }
        let e1 = normalize(sub(points[0], centroid));
        let e2 = cross(normal, e1);
        let flat: Vec<[f64; 2]> = points
            .iter()
            .map(|&p| {
                let d = sub(p, centroid);
                [dot(d, e1), dot(d, e2)]
            })
            .collect();
        if let Some((ea, eb)) = crossing_edges_2d(&flat) {
            return Err(SweepPrepError::invalid(
                format!("{name} does not cross itself"),
                format!("{{\"edges\":[{ea},{eb}]}}"),
                None,
            ));
        }
    }
    Ok(PlanarSection {
        points,
        normal,
        centroid,
    })
}

/// Full loft section validation, rotational alignment, arc-length resampling,
/// Catmull-Rom interpolation, UV coordinates, sharp column flags, and cap frames,
/// matching `sweep.ts::prepareLoft`.
pub fn prepare_loft_rows(
    profiles: &[Vec<Vec3>],
    closed: bool,
    caps: bool,
    match_mode: LoftMatchMode,
    segments: usize,
    sharp_angle_deg: f64,
    tolerance: f64,
) -> Result<PreparedLoftRows, SweepPrepError> {
    let count = profiles.len();
    let min_count = if closed { 3 } else { 2 };
    if count < min_count {
        return Err(SweepPrepError::invalid(
            format!(
                "a {} loft has at least {} profiles",
                if closed { "closed" } else { "open" },
                min_count
            ),
            format!("{{\"count\":{count}}}"),
            None,
        ));
    }
    if closed && caps {
        return Err(SweepPrepError::invalid(
            "a closed loft has no caps (caps: false or omitted)",
            "{}".to_string(),
            None,
        ));
    }
    if segments < 1 {
        return Err(SweepPrepError::invalid(
            "segments is an integer >= 1",
            format!("{{\"segments\":{segments}}}"),
            None,
        ));
    }
    if !sharp_angle_deg.is_finite() || !(0.0..=180.0).contains(&sharp_angle_deg) {
        return Err(SweepPrepError::invalid(
            "sharpAngle is in degrees, within [0, 180]",
            format!("{{\"sharpAngle\":{sharp_angle_deg}}}"),
            None,
        ));
    }

    let mut sections: Vec<PlanarSection> = Vec::with_capacity(count);
    for (i, raw) in profiles.iter().enumerate() {
        sections.push(read_loft_section(
            i,
            raw,
            tolerance,
            match_mode != LoftMatchMode::Index,
        )?);
    }

    let spans_count = if closed { count } else { count - 1 };
    for i in 0..spans_count {
        let next_i = (i + 1) % count;
        let d = length(sub(sections[next_i].centroid, sections[i].centroid));
        if d <= tolerance {
            return Err(SweepPrepError::degenerate(
                "consecutive profiles have distinct centroids",
                format!("{{\"profiles\":[{i},{next_i}],\"distance\":{d}}}"),
                None,
            ));
        }
    }

    if match_mode != LoftMatchMode::Index {
        let centroids: Vec<Vec3> = sections.iter().map(|s| s.centroid).collect();
        for i in 0..count {
            let prev_idx = if closed {
                (i + count - 1) % count
            } else {
                i.saturating_sub(1)
            };
            let next_idx = if closed {
                (i + 1) % count
            } else {
                (i + 1).min(count - 1)
            };
            let direction = normalize(sub(centroids[next_idx], centroids[prev_idx]));
            if dot(sections[i].normal, direction) < 0.0 {
                sections[i].points = reversed_loop(&sections[i].points);
                sections[i].normal = scale(sections[i].normal, -1.0);
            }
        }
    }

    for i in 0..count {
        let prev_idx = if closed {
            (i + count - 1) % count
        } else {
            i.saturating_sub(1)
        };
        let next_idx = if closed {
            (i + 1) % count
        } else {
            (i + 1).min(count - 1)
        };
        let direction = normalize(sub(sections[next_idx].centroid, sections[prev_idx].centroid));
        if dot(sections[i].normal, direction).abs() <= 1e-6 {
            return Err(SweepPrepError::degenerate(
                "each profile plane crosses the loft direction",
                format!("{{\"profile\":{i}}}"),
                Some("turn the profile to face along the path between its neighbours"),
            ));
        }
    }

    let mut loops: Vec<Vec<Vec3>> = if match_mode == LoftMatchMode::Index {
        let first_len = sections[0].points.len();
        if sections.iter().any(|s| s.points.len() != first_len) {
            let counts: Vec<String> = sections.iter().map(|s| s.points.len().to_string()).collect();
            return Err(SweepPrepError::invalid(
                "match 'index' joins profiles with equal vertex counts",
                format!("{{\"counts\":[{}]}}", counts.join(",")),
                Some("use match: 'arclength' to resample profiles with different counts"),
            ));
        }
        let mut raw_loops: Vec<Vec<Vec3>> = sections.iter().map(|s| s.points.clone()).collect();
        if loft_volume(&raw_loops, closed) < 0.0 {
            raw_loops = raw_loops.iter().map(|l| reversed_loop(l)).collect();
        }
        raw_loops
    } else {
        for i in 1..count {
            let aligned = aligned_to(
                &sections[i - 1].points,
                sections[i - 1].centroid,
                &sections[i].points,
                sections[i].centroid,
            );
            sections[i].points = aligned;
        }
        let raw_loops: Vec<Vec<Vec3>> = sections.iter().map(|s| s.points.clone()).collect();
        match_loops_3d(&raw_loops)
    };

    // Guard against degenerate empty output (impossible after checks above).
    if loops.is_empty() {
        loops.push(Vec::new());
    }

    let loop_at = |i: isize| -> Vec<Vec3> {
        if closed {
            let idx = ((i % (count as isize)) + (count as isize)) as usize % count;
            return loops[idx].clone();
        }
        if i < 0 {
            return loops[0]
                .iter()
                .zip(loops[1].iter())
                .map(|(&p, &q)| sub(scale(p, 2.0), q))
                .collect();
        }
        if (i as usize) >= count {
            return loops[count - 1]
                .iter()
                .zip(loops[count - 2].iter())
                .map(|(&p, &q)| sub(scale(p, 2.0), q))
                .collect();
        }
        loops[i as usize].clone()
    };

    let mut rows: Vec<Vec<Vec3>> = Vec::with_capacity(spans_count * segments + usize::from(!closed));
    let mut row_of: Vec<i32> = Vec::with_capacity(spans_count * segments + usize::from(!closed));
    for i in 0..spans_count {
        for k in 0..segments {
            if k == 0 {
                rows.push(loops[i].clone());
                row_of.push(i as i32);
                continue;
            }
            let a = loop_at(i as isize - 1);
            let b = loop_at(i as isize);
            let c = loop_at(i as isize + 1);
            let d = loop_at(i as isize + 2);
            let t = (k as f64) / (segments as f64);
            let interp: Vec<Vec3> = (0..b.len())
                .map(|j| catmull_rom_row(a[j], b[j], c[j], d[j], t))
                .collect();
            rows.push(interp);
            row_of.push(-1);
        }
    }
    if !closed {
        rows.push(loops[count - 1].clone());
        row_of.push((count - 1) as i32);
    }

    let row_count = rows.len();
    let v_steps = if closed { row_count } else { row_count - 1 };
    let mut v = Vec::with_capacity(v_steps + 1);
    v.push(0.0);
    for i in 1..=v_steps {
        let prev = row_centroid(&rows[i - 1]);
        let curr = row_centroid(&rows[i % row_count]);
        v.push(*v.last().unwrap() + length(sub(curr, prev)));
    }

    let (base_at, base_perim) = fractions_3d(&loops[0]);
    let mut u = Vec::with_capacity(base_at.len() + 1);
    for f in base_at {
        u.push(f * base_perim);
    }
    u.push(base_perim);

    let threshold = (sharp_angle_deg * PI) / 180.0;
    let turns: Vec<Vec<f64>> = loops.iter().map(|l| turn_angles_3d(l)).collect();
    let ring_len = loops[0].len();
    let total_spans = if closed { row_count } else { row_count - 1 };
    let mut sharp_columns = Vec::with_capacity(total_spans);
    for span in 0..total_spans {
        let sec = span / segments;
        let next_sec = (sec + 1) % count;
        let mut row_flags = Vec::with_capacity(ring_len);
        for j in 0..ring_len {
            row_flags.push(turns[sec % count][j] > threshold || turns[next_sec][j] > threshold);
        }
        sharp_columns.push(row_flags);
    }

    let make_cap_frame = |row_idx: usize| -> CapFrame {
        let sec_idx = row_of[row_idx].max(0) as usize;
        let section = &sections[sec_idx];
        let e1 = normalize(sub(rows[row_idx][0], section.centroid));
        let e2 = cross(section.normal, e1);
        CapFrame {
            centroid: section.centroid,
            normal: section.normal,
            e1,
            e2,
        }
    };
    let start_frame = make_cap_frame(0);
    let end_frame = make_cap_frame(row_count - 1);

    Ok(PreparedLoftRows {
        rows,
        row_of,
        closed,
        caps,
        u,
        v,
        turns,
        sharp_columns,
        start_frame,
        end_frame,
    })
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dmath::{cos, sin};

    /// Build a circular-section helical tube with given major radius, pitch, turns,
    /// station count, and tube cross-section radius.
    fn build_helix_tube(
        major_r: f64,
        pitch: f64,
        turns: f64,
        stations: usize,
        tube_r: f64,
        sides: usize,
    ) -> (Vec<Vec<Vec3>>, Vec<f64>, f64) {
        let mut rows = Vec::with_capacity(stations);
        let mut s_vals = Vec::with_capacity(stations);
        let mut centers = Vec::with_capacity(stations);
        for i in 0..stations {
            let t = (i as f64) / ((stations - 1) as f64);
            let theta = t * turns * 2.0 * PI;
            let c = [major_r * cos(theta), pitch * t * turns, major_r * sin(theta)];
            centers.push(c);
            let radial = [cos(theta), 0.0, sin(theta)];
            let tangent = normalize([
                -major_r * sin(theta) * 2.0 * PI,
                pitch,
                major_r * cos(theta) * 2.0 * PI,
            ]);
            let binormal = normalize(cross(tangent, radial));
            let mut ring = Vec::with_capacity(sides);
            for j in 0..sides {
                let phi = (j as f64) * 2.0 * PI / (sides as f64);
                let offset = add(scale(radial, tube_r * cos(phi)), scale(binormal, tube_r * sin(phi)));
                ring.push(add(c, offset));
            }
            rows.push(ring);
            if i == 0 {
                s_vals.push(0.0);
            } else {
                let d = length(sub(centers[i], centers[i - 1]));
                s_vals.push(s_vals[i - 1] + d);
            }
        }
        let total = *s_vals.last().unwrap();
        (rows, s_vals, total)
    }

    #[test]
    fn helix_overlap_distinguishes_clean_from_self_intersecting() {
        // Clean helix: pitch 1.0 > diameter 0.4 -> zero overlaps
        let (clean_rows, clean_s, clean_total) = build_helix_tube(1.0, 1.0, 2.0, 48, 0.2, 8);
        assert!(
            check_tube_overlap(
                &clean_rows,
                false,
                1e-6,
                Some(&clean_s),
                Some(clean_total),
                Some(0.2),
            )
            .is_none()
        );

        // Folded/crushed helix: pitch 0.25 < diameter 0.6 -> coils collide
        let (bad_rows, bad_s, bad_total) = build_helix_tube(1.0, 0.25, 2.0, 48, 0.3, 8);
        let hits = check_tube_overlaps(
            &bad_rows,
            false,
            1e-6,
            Some(&bad_s),
            Some(bad_total),
            Some(0.3),
            OVERLAP_POINTS,
        );
        assert!(!hits.is_empty(), "expected self-intersecting helix overlap");
        assert!(hits.len() <= OVERLAP_POINTS);
        for hit in &hits {
            assert!(hit.span_a < hit.span_b);
            assert!(hit.point.iter().all(|c| c.is_finite()));
        }
        let first = check_tube_overlap(
            &bad_rows,
            false,
            1e-6,
            Some(&bad_s),
            Some(bad_total),
            Some(0.3),
        )
        .unwrap();
        assert_eq!(first, hits[0]);
    }

    #[test]
    fn closed_torus_has_no_overlap_while_figure_eight_crosses() {
        // Clean torus
        let n = 24;
        let sides = 8;
        let major_r = 2.0;
        let tube_r = 0.25;
        let mut torus = Vec::with_capacity(n);
        for i in 0..n {
            let th = (i as f64) * 2.0 * PI / (n as f64);
            let center = [major_r * cos(th), 0.0, major_r * sin(th)];
            let rad = [cos(th), 0.0, sin(th)];
            let up = [0.0, 1.0, 0.0];
            let ring = (0..sides)
                .map(|j| {
                    let ph = (j as f64) * 2.0 * PI / (sides as f64);
                    add(
                        center,
                        add(scale(rad, tube_r * cos(ph)), scale(up, tube_r * sin(ph))),
                    )
                })
                .collect();
            torus.push(ring);
        }
        assert!(check_tube_overlap(&torus, true, 1e-6, None, None, None).is_none());

        // Figure-eight closed tube crossing itself at the origin in XZ
        let mut fig8 = Vec::with_capacity(40);
        for i in 0..40 {
            let t = (i as f64) * 2.0 * PI / 40.0;
            let cx = 2.0 * sin(t);
            let cz = 2.0 * sin(t) * cos(t);
            let tx = 2.0 * cos(t);
            let tz = 2.0 * (cos(t) * cos(t) - sin(t) * sin(t));
            let tan = normalize([tx, 0.0, tz]);
            let side = cross([0.0, 1.0, 0.0], tan);
            let ring = (0..6)
                .map(|j| {
                    let ph = (j as f64) * 2.0 * PI / 6.0;
                    add(
                        [cx, 0.0, cz],
                        add(scale(side, 0.15 * cos(ph)), scale([0.0, 1.0, 0.0], 0.15 * sin(ph))),
                    )
                })
                .collect();
            fig8.push(ring);
        }
        let hit = check_tube_overlap(&fig8, true, 1e-6, None, None, None);
        assert!(hit.is_some(), "expected figure-eight crossing near origin");
        let p = hit.unwrap().point;
        assert!(length(p) < 0.5, "crossing point should be near origin, got {p:?}");
    }

    #[test]
    fn side_split_planar_vs_warped_chooses_shorter_diagonal() {
        let planar = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ];
        assert!(side_split(&planar, 1e-6).is_none());

        // Make diagonal BD shorter than AC and non-planar
        let warped = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.5],
            [2.0, 2.0, 0.0],
            [0.5, 1.0, 0.5],
        ];
        let split = side_split(&warped, 1e-6).unwrap();
        assert_eq!(split, [[0, 1, 3], [1, 2, 3]]);
    }

    #[test]
    fn loft_helpers_match_align_catmull_volume_and_prepare() {
        let sq = vec![
            [-1.0, -1.0, 0.0],
            [1.0, -1.0, 0.0],
            [1.0, 1.0, 0.0],
            [-1.0, 1.0, 0.0],
        ];
        let tri = vec![[0.0, -1.0, 2.0], [1.0, 1.0, 2.0], [-1.0, 1.0, 2.0]];

        // Turning angles of a square are all pi/2
        for angle in turn_angles_3d(&sq) {
            assert!((angle - PI * 0.5).abs() < 1e-9);
        }

        // match_loops_3d preserves corners of both square (4) and triangle (3)
        let matched = match_loops_3d(&[sq.clone(), tri.clone()]);
        assert_eq!(matched[0].len(), matched[1].len());
        assert!(matched[0].len() >= 5 && matched[0].len() <= 7);

        // aligned_to unwinds a rotated square back to vertex 0
        let sq_rot = vec![
            [1.0, 1.0, 1.0],
            [-1.0, 1.0, 1.0],
            [-1.0, -1.0, 1.0],
            [1.0, -1.0, 1.0],
        ];
        let aligned = aligned_to(&sq, [0.0, 0.0, 0.0], &sq_rot, [0.0, 0.0, 1.0]);
        assert_eq!(aligned[0], [-1.0, -1.0, 1.0]);

        // loft_volume of 2x2x2 cube = 8.0
        let sq_top: Vec<Vec3> = sq.iter().map(|&[x, y, _]| [x, y, 2.0]).collect();
        let vol = loft_volume(&[sq.clone(), sq_top.clone()], false);
        assert!((vol - 8.0).abs() < 1e-9);

        // crossing_edges_2d catches bowtie
        let bowtie = [[0.0, 0.0], [1.0, 1.0], [1.0, 0.0], [0.0, 1.0]];
        assert!(crossing_edges_2d(&bowtie).is_some());
        let simple = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        assert!(crossing_edges_2d(&simple).is_none());

        // prepare_loft_rows with arclength matching and Catmull-Rom segments=2
        let prep = prepare_loft_rows(
            &[sq.clone(), sq_rot.clone(), tri],
            false,
            true,
            LoftMatchMode::ArcLength,
            2,
            40.0,
            1e-6,
        )
        .unwrap();
        assert_eq!(prep.rows.len(), 5); // 2 spans * 2 segments + 1
        assert_eq!(prep.u.len(), prep.rows[0].len() + 1);
        assert_eq!(prep.v.len(), prep.rows.len());
        assert_eq!(prep.sharp_columns.len(), 4);

        // prepare_loft_rows with index mode auto-flips negative volume
        let rev_bot = reversed_loop(&sq);
        let rev_top = reversed_loop(&sq_top);
        let idx_prep = prepare_loft_rows(
            &[rev_bot, rev_top],
            false,
            true,
            LoftMatchMode::Index,
            1,
            40.0,
            1e-6,
        )
        .unwrap();
        assert!(loft_volume(&idx_prep.rows, false) > 0.0);
    }
}
