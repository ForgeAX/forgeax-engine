//! Constrained Delaunay triangulation and anisotropic metric refinement of trimmed curved faces,
//! matching `@forgeax/engine-modeling`'s `src/brep/tessellate-trimmed.ts`.

use std::collections::BTreeMap;

use crate::brep::cdt::{triangulate_rings, Cdt, CdtFailure, CDT_FIRST_VERTEX};
use crate::brep::surfaces::{surface_derivatives, surface_normal, surface_point};
use crate::brep::types::{json_quote, Surface};
use crate::brep::vec::{clamp, dist3, dot3, len3, P2, P3, PI};
use crate::dmath::atan2;

/// One closed boundary ring of a trimmed face: parameter samples and the mesh vertex each one is.
#[derive(Debug, Clone, PartialEq)]
pub struct TrimRing {
    pub uv: Vec<P2>,
    pub ids: Vec<i32>,
}

/// Refinement controls for [`triangulate_trimmed`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrimmedOptions {
    /// Largest normal turn across an interior triangle edge, in radians.
    pub angle: f64,
    /// Largest distance between a triangle and the surface, in metres (`None` when absent).
    pub chord: Option<f64>,
    /// Upper bound on boundary plus interior points.
    pub max_points: usize,
    /// Minimum interior angle in radians; triangles below it are refined. `None` = no angle criterion.
    pub min_angle: Option<f64>,
    /// Opt-in cap on the interior edge length in metres (default: a quarter of the face extent).
    pub spacing: Option<f64>,
}

/// Interior parameter points to add (in order) and counter-clockwise triangles over boundary + interior points.
#[derive(Debug, Clone, PartialEq)]
pub struct TrimmedTriangulation {
    pub interior: Vec<P2>,
    pub triangles: Vec<[usize; 3]>,
}

/// Structured failure reason returned by [`triangulate_trimmed`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrimmedFailure {
    Cdt { reason: CdtFailure, point: usize },
    NonFiniteMetric,
    EmptyRegion,
}

impl TrimmedFailure {
    /// Exact kebab-case reason string matching `TrimmedFailure` in `src/brep/tessellate-trimmed.ts`.
    pub const fn reason_str(self) -> &'static str {
        match self {
            Self::Cdt { reason, .. } => reason.as_str(),
            Self::NonFiniteMetric => "non-finite-metric",
            Self::EmptyRegion => "empty-region",
        }
    }

    /// Format JSON detail fields (`"reason":...` and optional `"point":...`).
    pub fn detail_json_fields(self) -> String {
        match self {
            Self::Cdt { reason, point } => {
                format!("\"reason\":{},\"point\":{point}", json_quote(reason.as_str()))
            }
            Self::NonFiniteMetric => "\"reason\":\"non-finite-metric\"".to_string(),
            Self::EmptyRegion => "\"reason\":\"empty-region\"".to_string(),
        }
    }
}

pub type TrimmedResult = Result<TrimmedTriangulation, TrimmedFailure>;

const METRIC_SAMPLES: usize = 5;
/// Coarsest interior spacing as a fraction of the face's larger physical extent.
const COARSEST: f64 = 0.25;
/// Smallest circumradius refined, in metric units; with empty circumcircles this bounds the point count.
const MIN_RADIUS: f64 = 1.0 / 16.0;
/// A fallback edge midpoint must stay this far (metric units) from the edge's four local vertices.
const MIN_GAP: f64 = 0.25;
/// Ruppert quality bound: a triangle with a smaller minimum angle is refined (radians).
pub const MIN_ANGLE: f64 = (25.0 * PI) / 180.0;

fn unit_normal(surface: &Surface, u: f64, v: f64) -> Option<P3> {
    let n = surface_normal(surface, u, v);
    let l = len3(n);
    if l > 0.0 && l.is_finite() {
        Some([n[0] / l, n[1] / l, n[2] / l])
    } else {
        None
    }
}

/// The face's constant anisotropic metric: `(u, v)` is scaled per direction so that one unit is
/// the spacing that direction needs. A direction's spacing is the coarsest spacing, tightened by
/// the angle bound (normal turn per metre) and the chord bound (a sagitta `k h^2 / 8` at curvature
/// `k`), from the largest rates sampled over the face box. A cylinder is fine around its axis and
/// coarse along it.
fn face_metric(surface: &Surface, lo: P2, hi: P2, options: &TrimmedOptions) -> Option<P2> {
    if !(lo[0].is_finite() && lo[1].is_finite() && hi[0].is_finite() && hi[1].is_finite()) {
        return None;
    }
    let mut su = 0.0;
    let mut sv = 0.0;
    let mut ku = 0.0_f64;
    let mut kv = 0.0_f64;
    let du = (hi[0] - lo[0]) * 1e-4;
    let dv = (hi[1] - lo[1]) * 1e-4;
    let turn = |a: P2, b: P2, metres: f64| -> f64 {
        let na = unit_normal(surface, a[0], a[1]);
        let nb = unit_normal(surface, b[0], b[1]);
        match (na, nb) {
            (Some(na), Some(nb)) if metres > 0.0 => dist3(na, nb) / metres,
            _ => 0.0,
        }
    };
    for i in 0..METRIC_SAMPLES {
        for j in 0..METRIC_SAMPLES {
            let u = lo[0] + ((hi[0] - lo[0]) * ((i as f64) + 0.5)) / (METRIC_SAMPLES as f64);
            let v = lo[1] + ((hi[1] - lo[1]) * ((j as f64) + 0.5)) / (METRIC_SAMPLES as f64);
            let d = surface_derivatives(surface, u, v);
            let lu = len3(d.du);
            let lv = len3(d.dv);
            su += lu;
            sv += lv;
            if du > 0.0 {
                let t = turn([u - du, v], [u + du, v], 2.0 * du * lu);
                if t > ku {
                    ku = t;
                }
            }
            if dv > 0.0 {
                let t = turn([u, v - dv], [u, v + dv], 2.0 * dv * lv);
                if t > kv {
                    kv = t;
                }
            }
        }
    }
    let n = (METRIC_SAMPLES * METRIC_SAMPLES) as f64;
    su /= n;
    sv /= n;
    let span_u = su * (hi[0] - lo[0]);
    let span_v = sv * (hi[1] - lo[1]);
    let max_span = if span_u.is_nan() || span_v.is_nan() {
        f64::NAN
    } else {
        span_u.max(span_v)
    };
    let coarsest = (COARSEST * max_span).min(options.spacing.unwrap_or(f64::INFINITY));
    let spacing = |k: f64| -> f64 {
        let mut h = coarsest;
        if k > 0.0 {
            h = h.min(options.angle / k);
            if let Some(ch) = options.chord {
                h = h.min(2.0 * ((2.0 * ch) / k).sqrt());
            }
        }
        h
    };
    let m: P2 = [su / spacing(ku), sv / spacing(kv)];
    if m[0].is_finite() && m[1].is_finite() && m[0] > 0.0 && m[1] > 0.0 {
        Some(m)
    } else {
        None
    }
}

/// Circumcentre and squared circumradius; `None` for a (numerically) collinear triple.
fn circumcircle(a: P2, b: P2, c: P2) -> Option<(P2, f64)> {
    let bx = b[0] - a[0];
    let by = b[1] - a[1];
    let cx = c[0] - a[0];
    let cy = c[1] - a[1];
    let d = 2.0 * (bx * cy - by * cx);
    if d == 0.0 {
        return None;
    }
    let b2 = bx * bx + by * by;
    let c2 = cx * cx + cy * cy;
    let ox = (cy * b2 - by * c2) / d;
    let oy = (bx * c2 - cx * b2) / d;
    let p: P2 = [a[0] + ox, a[1] + oy];
    if p[0].is_finite() && p[1].is_finite() {
        Some((p, ox * ox + oy * oy))
    } else {
        None
    }
}

#[inline]
fn gap2(p: P2, q: P2) -> f64 {
    (q[0] - p[0]) * (q[0] - p[0]) + (q[1] - p[1]) * (q[1] - p[1])
}

struct Refiner<'a> {
    surface: &'a Surface,
    scale: P2,
    options: TrimmedOptions,
    at: BTreeMap<usize, P3>,
    normals: BTreeMap<usize, Option<P3>>,
}

impl<'a> Refiner<'a> {
    fn new(surface: &'a Surface, scale: P2, options: TrimmedOptions) -> Self {
        Self {
            surface,
            scale,
            options,
            at: BTreeMap::new(),
            normals: BTreeMap::new(),
        }
    }

    #[inline]
    fn uv(&self, cdt: &Cdt, v: usize) -> P2 {
        let p = cdt.point(v);
        [p[0] / self.scale[0], p[1] / self.scale[1]]
    }

    fn point_at(&mut self, cdt: &Cdt, v: usize) -> P3 {
        if let Some(&p) = self.at.get(&v) {
            return p;
        }
        let q = self.uv(cdt, v);
        let p = surface_point(self.surface, q[0], q[1]);
        self.at.insert(v, p);
        p
    }

    fn normal_at(&mut self, cdt: &Cdt, v: usize) -> Option<P3> {
        if let Some(&n) = self.normals.get(&v) {
            return n;
        }
        let q = self.uv(cdt, v);
        let n = unit_normal(self.surface, q[0], q[1]);
        self.normals.insert(v, n);
        n
    }

    fn sagitta(&mut self, cdt: &Cdt, a: usize, b: usize) -> f64 {
        let p = self.uv(cdt, a);
        let q = self.uv(cdt, b);
        let m = surface_point(self.surface, (p[0] + q[0]) * 0.5, (p[1] + q[1]) * 0.5);
        let pa = self.point_at(cdt, a);
        let pb = self.point_at(cdt, b);
        dist3(
            m,
            [
                (pa[0] + pb[0]) * 0.5,
                (pa[1] + pb[1]) * 0.5,
                (pa[2] + pb[2]) * 0.5,
            ],
        )
    }

    /// Smallest interior angle of the triangle, in the metric `(u, v)` plane where the CDT lives.
    fn min_angle_of(&self, cdt: &Cdt, v: [usize; 3]) -> f64 {
        let p = [cdt.point(v[0]), cdt.point(v[1]), cdt.point(v[2])];
        let mut min = PI;
        for k in 0..3 {
            let a = p[k];
            let b = p[(k + 1) % 3];
            let c = p[(k + 2) % 3];
            let ux = b[0] - a[0];
            let uy = b[1] - a[1];
            let wx = c[0] - a[0];
            let wy = c[1] - a[1];
            let lu = (ux * ux + uy * uy).sqrt();
            let lw = (wx * wx + wy * wy).sqrt();
            if lu == 0.0 || lw == 0.0 {
                return 0.0;
            }
            let cos_v = clamp((ux * wx + uy * wy) / (lu * lw), -1.0, 1.0);
            let ang = atan2((1.0 - cos_v * cos_v).sqrt(), cos_v);
            if ang < min {
                min = ang;
            }
        }
        min
    }

    /// Whether a triangle needs a point: an interior edge longer than one metric unit, a normal
    /// turn past the angle, or a sag past the chord. Constrained (boundary) edges are fixed, so
    /// their own length and sagitta raise the thresholds: refinement never chases an error that
    /// only the shared edge samples could remove.
    fn bad(&mut self, cdt: &Cdt, t: usize) -> bool {
        let v = [cdt.vertex_of(t, 0), cdt.vertex_of(t, 1), cdt.vertex_of(t, 2)];
        let mut size = 1.0_f64;
        let mut sag = self.options.chord.unwrap_or(f64::INFINITY);
        let mut longest = 0.0_f64;
        let mut turn = 0.0_f64;
        for k in 0..3 {
            let a = v[k];
            let b = v[(k + 1) % 3];
            let length = gap2(cdt.point(a), cdt.point(b)).sqrt();
            if cdt.is_constrained(t, k) {
                if length > size {
                    size = length;
                }
                if sag.is_finite() {
                    let s = self.sagitta(cdt, a, b);
                    if s > sag {
                        sag = s;
                    }
                }
                continue;
            }
            if length > longest {
                longest = length;
            }
            let na = self.normal_at(cdt, a);
            let nb = self.normal_at(cdt, b);
            if let (Some(na), Some(nb)) = (na, nb) {
                let d = clamp(dot3(na, nb), -1.0, 1.0);
                let ang = atan2((1.0 - d * d).sqrt(), d);
                if ang > turn {
                    turn = ang;
                }
            }
        }
        if longest > size || turn > self.options.angle {
            return true;
        }
        if let Some(min_ang) = self.options.min_angle {
            if self.min_angle_of(cdt, v) < min_ang {
                return true;
            }
        }
        if !sag.is_finite() {
            return false;
        }
        let q = [
            self.uv(cdt, v[0]),
            self.uv(cdt, v[1]),
            self.uv(cdt, v[2]),
        ];
        let m = surface_point(
            self.surface,
            (q[0][0] + q[1][0] + q[2][0]) / 3.0,
            (q[0][1] + q[1][1] + q[2][1]) / 3.0,
        );
        let pa = self.point_at(cdt, v[0]);
        let pb = self.point_at(cdt, v[1]);
        let pc = self.point_at(cdt, v[2]);
        let flat: P3 = [
            (pa[0] + pb[0] + pc[0]) / 3.0,
            (pa[1] + pb[1] + pc[1]) / 3.0,
            (pa[2] + pb[2] + pc[2]) / 3.0,
        ];
        dist3(m, flat) > sag
    }
}

/// The midpoint of `t`'s longest unconstrained edge when that edge is long and the midpoint keeps
/// `MIN_GAP` from the four vertices of the edge's two triangles; otherwise `None`.
fn edge_midpoint(cdt: &Cdt, t: usize) -> Option<P2> {
    let mut best: Option<usize> = None;
    let mut length2 = 1.0_f64;
    for k in 0..3 {
        if cdt.is_constrained(t, k) {
            continue;
        }
        let l = gap2(
            cdt.point(cdt.vertex_of(t, k)),
            cdt.point(cdt.vertex_of(t, k + 1)),
        );
        if l > length2 {
            length2 = l;
            best = Some(k);
        }
    }
    let best_k = best?;
    let a = cdt.point(cdt.vertex_of(t, best_k));
    let b = cdt.point(cdt.vertex_of(t, best_k + 1));
    let m: P2 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
    let n = cdt.neighbour(t, best_k);
    let mut near = Vec::with_capacity(4);
    near.push(cdt.vertex_of(t, best_k + 2));
    if n >= 0 {
        let nu = n as usize;
        for k in 0..3 {
            near.push(cdt.vertex_of(nu, k));
        }
    }
    for v in near {
        if gap2(m, cdt.point(v)) < MIN_GAP * MIN_GAP {
            return None;
        }
    }
    Some(m)
}

/// Constrained Delaunay triangulation of a trimmed face in its metric-scaled `(u, v)`, refined
/// until every triangle meets the angle / chord / size bounds or cannot be split without touching
/// the boundary. Boundary points are the shared edge samples and are never moved or split, so the
/// face meets its neighbours exactly. A refinement point is a circumcentre (an empty circle of
/// radius at least `MIN_RADIUS`, so points never crowd) or, when that would leave the region or
/// encroach a boundary segment, the midpoint of a long interior edge. Fails closed on degenerate
/// input or at the point cap.
pub fn triangulate_trimmed(
    surface: &Surface,
    rings: &[TrimRing],
    options: TrimmedOptions,
) -> TrimmedResult {
    let mut points: Vec<P2> = Vec::new();
    let mut indices: Vec<Vec<usize>> = Vec::with_capacity(rings.len());
    let mut lo: P2 = [f64::INFINITY, f64::INFINITY];
    let mut hi: P2 = [f64::NEG_INFINITY, f64::NEG_INFINITY];
    for ring in rings {
        let mut index = Vec::with_capacity(ring.uv.len());
        for &p in &ring.uv {
            index.push(points.len());
            points.push(p);
            lo = [lo[0].min(p[0]), lo[1].min(p[1])];
            hi = [hi[0].max(p[0]), hi[1].max(p[1])];
        }
        indices.push(index);
    }
    let Some(scale) = face_metric(surface, lo, hi, &options) else {
        return Err(TrimmedFailure::NonFiniteMetric);
    };
    let scaled: Vec<P2> = points
        .iter()
        .map(|&p| [p[0] * scale[0], p[1] * scale[1]])
        .collect();
    let mut cdt = triangulate_rings(&scaled, &indices).map_err(|err| TrimmedFailure::Cdt {
        reason: err.reason,
        point: err.at,
    })?;
    let mut refiner = Refiner::new(surface, scale, options);
    let mut queue: Vec<usize> = (0..cdt.triangle_count())
        .filter(|&t| cdt.is_inside(t))
        .collect();
    while let Some(t) = queue.pop() {
        if !cdt.is_inside(t) || !refiner.bad(&cdt, t) {
            continue;
        }
        if cdt.vertex_count() - CDT_FIRST_VERTEX >= options.max_points {
            return Err(TrimmedFailure::Cdt {
                reason: CdtFailure::PointCap,
                point: options.max_points,
            });
        }
        let a = cdt.point(cdt.vertex_of(t, 0));
        let b = cdt.point(cdt.vertex_of(t, 1));
        let c = cdt.point(cdt.vertex_of(t, 2));
        let mut inserted = match circumcircle(a, b, c) {
            Some((p, r2)) if r2 >= MIN_RADIUS * MIN_RADIUS => cdt.insert_inside(p, Some(t)).ok(),
            _ => None,
        };
        if inserted.is_none() {
            if let Some(m) = edge_midpoint(&cdt, t) {
                inserted = cdt.insert_inside(m, Some(t)).ok();
            }
        }
        if inserted.is_none() {
            continue;
        }
        queue.extend_from_slice(&cdt.touched);
    }
    let triangles = cdt.triangles();
    if triangles.is_empty() {
        return Err(TrimmedFailure::EmptyRegion);
    }
    let mut interior = Vec::with_capacity(cdt.vertex_count() - (CDT_FIRST_VERTEX + points.len()));
    for v in (CDT_FIRST_VERTEX + points.len())..cdt.vertex_count() {
        interior.push(refiner.uv(&cdt, v));
    }
    Ok(TrimmedTriangulation {
        interior,
        triangles,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::make_frame;
    use crate::brep::vec::{acos, TWO_PI};
    use crate::dmath::{cos, hypot2, sin};
    use crate::nurbs::types::NurbsSurface;

    fn circle_ring(r: f64, n: usize, ccw: bool, id_base: i32) -> TrimRing {
        let mut uv = Vec::with_capacity(n);
        let mut ids = Vec::with_capacity(n);
        for i in 0..n {
            let k = if ccw { i } else { n - i };
            let a = ((k as f64) / (n as f64)) * TWO_PI;
            uv.push([r * cos(a), r * sin(a)]);
            ids.push(id_base + i as i32);
        }
        TrimRing { uv, ids }
    }

    fn rect_ring(u0: f64, u1: f64, v0: f64, v1: f64, nu: usize, nv: usize, ccw: bool) -> TrimRing {
        let mut uv = Vec::new();
        for i in 0..nu {
            uv.push([u0 + (u1 - u0) * (i as f64) / (nu as f64), v0]);
        }
        for j in 0..nv {
            uv.push([u1, v0 + (v1 - v0) * (j as f64) / (nv as f64)]);
        }
        for i in 0..nu {
            uv.push([u1 - (u1 - u0) * (i as f64) / (nu as f64), v1]);
        }
        for j in 0..nv {
            uv.push([u0, v1 - (v1 - v0) * (j as f64) / (nv as f64)]);
        }
        if !ccw {
            uv.reverse();
        }
        let ids = (0..uv.len() as i32).collect();
        TrimRing { uv, ids }
    }

    fn min_angle_of_mesh(points: &[P2], tris: &[[usize; 3]]) -> f64 {
        let mut min = PI;
        for &[a, b, c] in tris {
            let p = [points[a], points[b], points[c]];
            for k in 0..3 {
                let v = p[k];
                let u = p[(k + 1) % 3];
                let w = p[(k + 2) % 3];
                let ux = u[0] - v[0];
                let uy = u[1] - v[1];
                let wx = w[0] - v[0];
                let wy = w[1] - v[1];
                let c_val = clamp(
                    (ux * wx + uy * wy) / (hypot2(ux, uy) * hypot2(wx, wy)),
                    -1.0,
                    1.0,
                );
                let ang = acos(c_val);
                if ang < min {
                    min = ang;
                }
            }
        }
        min
    }

    #[test]
    fn planar_annulus_respects_min_angle_and_preserves_boundary() {
        let plane = Surface::Plane {
            frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        let rings = vec![circle_ring(1.0, 16, true, 0), circle_ring(0.3, 8, false, 100)];
        let boundary: Vec<P2> = rings.iter().flat_map(|r| r.uv.iter().copied()).collect();

        let off = triangulate_trimmed(
            &plane,
            &rings,
            TrimmedOptions {
                angle: 0.6,
                chord: None,
                max_points: 4000,
                min_angle: None,
                spacing: None,
            },
        )
        .unwrap();
        let on = triangulate_trimmed(
            &plane,
            &rings,
            TrimmedOptions {
                angle: 0.6,
                chord: None,
                max_points: 4000,
                min_angle: Some(MIN_ANGLE),
                spacing: None,
            },
        )
        .unwrap();
        assert!(!on.interior.is_empty());
        let mut all_off = boundary.clone();
        all_off.extend_from_slice(&off.interior);
        let mut all_on = boundary.clone();
        all_on.extend_from_slice(&on.interior);

        let min_off = min_angle_of_mesh(&all_off, &off.triangles);
        let min_on = min_angle_of_mesh(&all_on, &on.triangles);
        assert!(min_on >= MIN_ANGLE - 1e-9, "min_on={min_on}");
        assert!(min_on > min_off, "min_on={min_on} <= min_off={min_off}");
    }

    #[test]
    fn cylinder_sphere_and_nurbs_faces_with_holes_refine_cleanly() {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));

        // Cylinder patch [0, pi] x [0, 2] with circular hole centered at (pi/2, 1)
        let cyl = Surface::Cylinder { frame, radius: 1.0 };
        let outer = rect_ring(0.0, PI, 0.0, 2.0, 12, 6, true);
        let mut hole = circle_ring(0.3, 10, false, 100);
        for p in &mut hole.uv {
            p[0] += PI * 0.5;
            p[1] += 1.0;
        }
        let r_cyl = triangulate_trimmed(
            &cyl,
            &[outer, hole],
            TrimmedOptions {
                angle: PI / 12.0,
                chord: Some(0.02),
                max_points: 4096,
                min_angle: None,
                spacing: None,
            },
        )
        .unwrap();
        assert!(!r_cyl.interior.is_empty());
        assert!(r_cyl.triangles.len() > 20);

        // Sphere patch [0, pi] x [-0.8, 0.8] with hole
        let sph = Surface::Sphere { frame, radius: 1.5 };
        let s_outer = rect_ring(0.0, PI, -0.8, 0.8, 12, 8, true);
        let mut s_hole = circle_ring(0.25, 10, false, 200);
        for p in &mut s_hole.uv {
            p[0] += PI * 0.5;
        }
        let r_sph = triangulate_trimmed(
            &sph,
            &[s_outer, s_hole],
            TrimmedOptions {
                angle: PI / 10.0,
                chord: Some(0.03),
                max_points: 4096,
                min_angle: None,
                spacing: None,
            },
        )
        .unwrap();
        assert!(!r_sph.interior.is_empty());
        assert!(r_sph.triangles.len() > 20);

        // Bicubic-like domed quadratic NURBS surface [0, 1] x [0, 1] with hole
        let nurbs = Surface::Nurbs(NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.3],
                [0.0, 2.0, 0.0],
                [1.0, 0.0, 0.3],
                [1.0, 1.0, 0.9],
                [1.0, 2.0, 0.3],
                [2.0, 0.0, 0.0],
                [2.0, 1.0, 0.3],
                [2.0, 2.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        });
        let n_outer = rect_ring(0.0, 1.0, 0.0, 1.0, 8, 8, true);
        let mut n_hole = circle_ring(0.15, 8, false, 300);
        for p in &mut n_hole.uv {
            p[0] += 0.5;
            p[1] += 0.5;
        }
        let r_nurbs = triangulate_trimmed(
            &nurbs,
            &[n_outer, n_hole],
            TrimmedOptions {
                angle: PI / 12.0,
                chord: Some(0.01),
                max_points: 4096,
                min_angle: None,
                spacing: None,
            },
        )
        .unwrap();
        assert!(!r_nurbs.interior.is_empty());
        assert!(r_nurbs.triangles.len() > 20);
    }

    #[test]
    fn fails_closed_on_empty_or_point_cap() {
        let plane = Surface::Plane {
            frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        assert_eq!(
            triangulate_trimmed(
                &plane,
                &[],
                TrimmedOptions {
                    angle: 0.5,
                    chord: None,
                    max_points: 100,
                    min_angle: None,
                    spacing: None,
                },
            ),
            Err(TrimmedFailure::NonFiniteMetric)
        );

        let rings = vec![circle_ring(1.0, 16, true, 0), circle_ring(0.3, 8, false, 100)];
        let err = triangulate_trimmed(
            &plane,
            &rings,
            TrimmedOptions {
                angle: 0.1,
                chord: None,
                max_points: 25,
                min_angle: Some(MIN_ANGLE),
                spacing: Some(0.05),
            },
        )
        .unwrap_err();
        assert_eq!(
            err,
            TrimmedFailure::Cdt {
                reason: CdtFailure::PointCap,
                point: 25,
            }
        );
    }
}
