//! Face trim loops, winding classification, and UV/3D boundary distance,
//! matching `@forgeax/engine-modeling`'s `src/brep/trim.ts` and `src/brep/trim-face.ts`.

use std::collections::BTreeMap;

use crate::brep::curves::{curve_point, pcurve_point};
use crate::brep::surfaces::{surface_domain, surface_inverse};
use crate::brep::types::{BrepShape, Coedge, Edge, PCurve, Surface};
use crate::brep::vec::{dist3, P2, P3};
use crate::dmath::hypot2;

// ---- 2D polyline winding & periodic cover (src/brep/trim.ts) --------------------------------

/// Signed contribution of one directed edge to the horizontal ray through `p`.
#[inline]
pub fn winding_crossing(a: P2, b: P2, p: P2) -> i32 {
    if (a[1] <= p[1]) == (b[1] <= p[1]) {
        return 0;
    }
    let side = (b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1]);
    if a[1] <= p[1] {
        i32::from(side > 0.0)
    } else {
        -i32::from(side < 0.0)
    }
}

/// Winding number of the closed polyline `poly` around `p` (signed crossing count; D. Sunday's
/// rule, which counts upward and downward crossings of the ray through `p`).
pub fn winding_number(poly: &[P2], p: P2) -> i32 {
    let mut w = 0;
    let n = poly.len();
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        w += winding_crossing(a, b, p);
    }
    w
}

/// One closed trim loop in `(u, v)`, in the periodic cover; `outer` loops bound, holes exclude.
#[derive(Debug, Clone, PartialEq)]
pub struct TrimLoop {
    pub points: Vec<P2>,
    pub outer: bool,
}

/// Whole periods of the surface (`0.0` = not periodic), as in [`crate::brep::surfaces::SurfaceDomain`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrimPeriods {
    pub u: f64,
    pub v: f64,
}

fn shift_range(x: f64, lo: f64, hi: f64, period: f64) -> Vec<f64> {
    if period <= 0.0 {
        return vec![0.0];
    }
    let mut ks = Vec::new();
    let mut k = ((lo - x) / period).ceil();
    while k.is_finite() && x + k * period <= hi {
        ks.push(k);
        k += 1.0;
    }
    ks
}

/// Classify each periodic image that meets the known bounds of the trim loops.
pub fn in_trim_cover<F>(
    p: P2,
    periods: TrimPeriods,
    lo: P2,
    hi: P2,
    mut contains: F,
) -> bool
where
    F: FnMut(P2) -> bool,
{
    let kus = shift_range(p[0], lo[0], hi[0], periods.u);
    let kvs = shift_range(p[1], lo[1], hi[1], periods.v);
    for &ku in &kus {
        for &kv in &kvs {
            let q: P2 = [p[0] + ku * periods.u, p[1] + kv * periods.v];
            if contains(q) {
                return true;
            }
        }
    }
    false
}

/// Point-in-trim classification over the periodic cover. A point is inside when some integer
/// shift of it by the periods lies inside an outer loop (nonzero winding) and inside no hole.
/// Only shifts that can meet the loops' bounding box are tested.
pub fn in_trim(loops: &[TrimLoop], p: P2, periods: TrimPeriods) -> bool {
    let mut min_u = f64::INFINITY;
    let mut max_u = f64::NEG_INFINITY;
    let mut min_v = f64::INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    for l in loops {
        for &q in &l.points {
            if q[0] < min_u {
                min_u = q[0];
            }
            if q[0] > max_u {
                max_u = q[0];
            }
            if q[1] < min_v {
                min_v = q[1];
            }
            if q[1] > max_v {
                max_v = q[1];
            }
        }
    }
    in_trim_cover(p, periods, [min_u, min_v], [max_u, max_v], |q| {
        let mut outer = false;
        for loop_item in loops {
            if winding_number(&loop_item.points, q) == 0 {
                continue;
            }
            if !loop_item.outer {
                return false;
            }
            outer = true;
        }
        outer
    })
}

// ---- Exact face-trim classification (src/brep/trim-face.ts) ---------------------------------

/// Classification of a 3D point against the trimmed domain of one face.
///
/// A point is `In` or `Out`; it is `On` when it lies within `band` (3D) of a true boundary edge,
/// which is never guessed as either side. Seam edges (one edge used twice by the face) and
/// degenerate pole/apex edges are not boundary: crossing them stays inside the face.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrimClass {
    In,
    Out,
    On,
}

impl TrimClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::In => "in",
            Self::Out => "out",
            Self::On => "on",
        }
    }
}

/// Parameter-space bounding box of a face's trim rings (inflated by chord deviation lenses).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrimBox {
    pub u0: f64,
    pub u1: f64,
    pub v0: f64,
    pub v1: f64,
}

#[derive(Debug, Clone, Copy)]
struct Seg<'a> {
    a: P2,
    b: P2,
    ta: f64,
    tb: f64,
    coedge: &'a Coedge,
    dev: f64,
}

#[derive(Debug, Clone)]
struct Ring<'a> {
    outer: bool,
    segs: Vec<Seg<'a>>,
}

#[derive(Debug, Clone, Copy)]
struct BoundaryEdge<'a> {
    edge_idx: usize,
    edge: &'a Edge,
    lo: P3,
    hi: P3,
}

/// Precomputed trim classifier for one face of a [`BrepShape`].
#[derive(Debug, Clone)]
pub struct FaceTrim<'a> {
    pub shape: &'a BrepShape,
    pub face: usize,
    pub surface: &'a Surface,
    pub periods: TrimPeriods,
    pub band: f64,
    pub uv_box: TrimBox,
    rings: Vec<Ring<'a>>,
    boundary: Vec<BoundaryEdge<'a>>,
}

pub const CURVED_SEGMENTS: usize = 32;
pub const LENS_SAFETY: f64 = 2.0;
pub const MAX_REFINE: usize = 40;
pub const EDGE_SAMPLES: usize = 64;
pub const GOLDEN: f64 = 0.6180339887498949;
pub const SEARCH: usize = 60;

/// Ray-height tolerance for the half-open crossing rule. The same closing vertex of a periodic
/// circle can evaluate to `y = 7e-17` at `t = 2pi` and `y = 0` at `t = 0`; comparing exactly
/// would count its crossing on one side only, so heights within this band count as equal to the ray.
pub const RAY_HEIGHT_EPS: f64 = 1e-11;

#[inline]
fn chord_distance(p: P2, a: P2, b: P2) -> f64 {
    let ex = b[0] - a[0];
    let ey = b[1] - a[1];
    let l2 = ex * ex + ey * ey;
    let t = if l2 == 0.0 {
        0.0
    } else {
        (((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / l2).clamp(0.0, 1.0)
    };
    let dx = p[0] - a[0] - t * ex;
    let dy = p[1] - a[1] - t * ey;
    hypot2(dx, dy)
}

fn make_seg<'a>(coedge: &'a Coedge, ta: f64, tb: f64) -> Seg<'a> {
    let a = pcurve_point(&coedge.pcurve, ta);
    let b = pcurve_point(&coedge.pcurve, tb);
    if matches!(coedge.pcurve, PCurve::Line { .. }) {
        return Seg {
            a,
            b,
            ta,
            tb,
            coedge,
            dev: 0.0,
        };
    }
    let mut dev = 0.0_f64;
    for s in [0.25, 0.5, 0.75] {
        let d = chord_distance(pcurve_point(&coedge.pcurve, ta + (tb - ta) * s), a, b);
        if d > dev {
            dev = d;
        }
    }
    let scale = a[0]
        .abs()
        .max(a[1].abs())
        .max(b[0].abs())
        .max(b[1].abs())
        .max(1.0);
    Seg {
        a,
        b,
        ta,
        tb,
        coedge,
        dev: LENS_SAFETY * dev + 1e-14 * scale,
    }
}

/// Build the exact trim classifier for face `f` of `shape`; `band` defaults to `shape.tol`.
pub fn face_trim<'a>(shape: &'a BrepShape, f: usize, band: Option<f64>) -> FaceTrim<'a> {
    let band = band.unwrap_or(shape.tol);
    let face = &shape.faces[f];
    let surface = &shape.surfaces[face.surface];
    let dom = surface_domain(surface);

    let mut uses: BTreeMap<usize, usize> = BTreeMap::new();
    for &l in &face.loops {
        for &c in &shape.loops[l].coedges {
            let e = shape.coedges[c].edge;
            *uses.entry(e).or_insert(0) += 1;
        }
    }

    let mut rings: Vec<Ring<'a>> = Vec::with_capacity(face.loops.len());
    let mut boundary: Vec<BoundaryEdge<'a>> = Vec::new();
    let mut uv_box = TrimBox {
        u0: f64::INFINITY,
        u1: f64::NEG_INFINITY,
        v0: f64::INFINITY,
        v1: f64::NEG_INFINITY,
    };

    for &l in &face.loops {
        let lp = &shape.loops[l];
        let mut segs: Vec<Seg<'a>> = Vec::new();
        for &c in &lp.coedges {
            let co = &shape.coedges[c];
            let e = &shape.edges[co.edge];
            let ta = if co.reversed { e.t1 } else { e.t0 };
            let tb = if co.reversed { e.t0 } else { e.t1 };
            let n = if matches!(co.pcurve, PCurve::Line { .. }) {
                1
            } else {
                CURVED_SEGMENTS
            };
            for k in 0..n {
                let t_start = ta + ((tb - ta) * (k as f64)) / (n as f64);
                let t_end = ta + ((tb - ta) * ((k + 1) as f64)) / (n as f64);
                let s = make_seg(co, t_start, t_end);
                for q in [s.a, s.b] {
                    uv_box.u0 = uv_box.u0.min(q[0] - s.dev);
                    uv_box.u1 = uv_box.u1.max(q[0] + s.dev);
                    uv_box.v0 = uv_box.v0.min(q[1] - s.dev);
                    uv_box.v1 = uv_box.v1.max(q[1] + s.dev);
                }
                segs.push(s);
            }
            if e.curve >= 0
                && uses.get(&co.edge).copied() == Some(1)
                && !boundary.iter().any(|b| b.edge_idx == co.edge)
            {
                let curve = &shape.curves[e.curve as usize];
                let mut lo = [f64::INFINITY; 3];
                let mut hi = [f64::NEG_INFINITY; 3];
                for k in 0..=EDGE_SAMPLES {
                    let t = e.t0 + ((e.t1 - e.t0) * (k as f64)) / (EDGE_SAMPLES as f64);
                    let p = curve_point(curve, t);
                    for i in 0..3 {
                        if p[i] < lo[i] {
                            lo[i] = p[i];
                        }
                        if p[i] > hi[i] {
                            hi[i] = p[i];
                        }
                    }
                }
                boundary.push(BoundaryEdge {
                    edge_idx: co.edge,
                    edge: e,
                    lo,
                    hi,
                });
            }
        }
        rings.push(Ring {
            outer: lp.outer,
            segs,
        });
    }

    FaceTrim {
        shape,
        face: f,
        surface,
        periods: TrimPeriods {
            u: dom.u_period,
            v: dom.v_period,
        },
        band,
        uv_box,
        rings,
        boundary,
    }
}

/// Sunday's crossing contribution of one directed segment to the winding number around `p`.
#[inline]
fn crossing(a: P2, b: P2, p: P2) -> i32 {
    let py = p[1] + RAY_HEIGHT_EPS;
    let side = (b[0] - a[0]) * (py - a[1]) - (p[0] - a[0]) * (b[1] - a[1]);
    if a[1] <= py {
        if b[1] > py && side > 0.0 {
            1
        } else {
            0
        }
    } else if b[1] <= py && side < 0.0 {
        -1
    } else {
        0
    }
}

/// Winding contribution of the true pcurve piece `s`, refined wherever `p` lies in its lens.
fn seg_winding(s: Seg<'_>, p: P2, depth: usize) -> i32 {
    if s.dev == 0.0 || depth >= MAX_REFINE || chord_distance(p, s.a, s.b) > s.dev {
        return crossing(s.a, s.b, p);
    }
    let tm = 0.5 * (s.ta + s.tb);
    seg_winding(make_seg(s.coedge, s.ta, tm), p, depth + 1)
        + seg_winding(make_seg(s.coedge, tm, s.tb), p, depth + 1)
}

/// Whether `(u, v)`, on the periodic cover, lies inside the face's loops.
pub fn in_face_uv(trim: &FaceTrim<'_>, uv: P2) -> bool {
    let uv_box = trim.uv_box;
    let periods = trim.periods;
    let kus = shift_range(uv[0], uv_box.u0, uv_box.u1, periods.u);
    let kvs = shift_range(uv[1], uv_box.v0, uv_box.v1, periods.v);
    for &ku in &kus {
        for &kv in &kvs {
            let q: P2 = [uv[0] + ku * periods.u, uv[1] + kv * periods.v];
            let mut outer = false;
            let mut hole = false;
            for r in &trim.rings {
                let mut w = 0;
                for &s in &r.segs {
                    w += seg_winding(s, q, 0);
                }
                if w == 0 {
                    continue;
                }
                if r.outer {
                    outer = true;
                } else {
                    hole = true;
                }
            }
            if outer && !hole {
                return true;
            }
        }
    }
    false
}

/// Distance from `p` to the nearest boundary edge whose box is within `limit`; `limit` when none is nearer.
pub fn boundary_distance(trim: &FaceTrim<'_>, p: P3, limit: f64) -> f64 {
    let mut best = limit;
    for b in &trim.boundary {
        let mut outside = 0.0_f64;
        for i in 0..3 {
            let d = (b.lo[i] - p[i]).max(p[i] - b.hi[i]).max(0.0);
            if d > outside {
                outside = d;
            }
        }
        if outside >= best {
            continue;
        }
        let curve = &trim.shape.curves[b.edge.curve as usize];
        let at = |t: f64| dist3(curve_point(curve, t), p);
        let t0 = b.edge.t0;
        let t1 = b.edge.t1;
        let mut k0 = 0usize;
        let mut dk = f64::INFINITY;
        for k in 0..=EDGE_SAMPLES {
            let d = at(t0 + ((t1 - t0) * (k as f64)) / (EDGE_SAMPLES as f64));
            if d < dk {
                dk = d;
                k0 = k;
            }
        }
        let mut lo = t0 + ((t1 - t0) * (k0.saturating_sub(1) as f64)) / (EDGE_SAMPLES as f64);
        let mut hi = t0 + ((t1 - t0) * ((k0 + 1).min(EDGE_SAMPLES) as f64)) / (EDGE_SAMPLES as f64);
        let mut x1 = hi - GOLDEN * (hi - lo);
        let mut x2 = lo + GOLDEN * (hi - lo);
        let mut f1 = at(x1);
        let mut f2 = at(x2);
        for _ in 0..SEARCH {
            if f1 < f2 {
                hi = x2;
                x2 = x1;
                f2 = f1;
                x1 = hi - GOLDEN * (hi - lo);
                f1 = at(x1);
            } else {
                lo = x1;
                x1 = x2;
                f1 = f2;
                x2 = lo + GOLDEN * (hi - lo);
                f2 = at(x2);
            }
        }
        best = best.min(dk).min(f1).min(f2);
    }
    best
}

/// Class of a 3D point on (or within tolerance of) the face's surface. `uv`, when given, is the
/// point's parameter on any sheet of the cover; otherwise the closest-point inverse supplies it.
pub fn classify_on_face(trim: &FaceTrim<'_>, p: P3, uv: Option<P2>) -> TrimClass {
    if boundary_distance(trim, p, 2.0 * trim.band) <= trim.band {
        return TrimClass::On;
    }
    let q = match uv {
        Some(q) => q,
        None => {
            let inv = surface_inverse(trim.surface, p);
            [inv.u, inv.v]
        }
    };
    if in_face_uv(trim, q) {
        TrimClass::In
    } else {
        TrimClass::Out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::{Curve, Face, Loop, Shell, Vertex};
    use crate::brep::vec::TWO_PI;

    #[test]
    fn winding_and_periodic_in_trim_handle_holes_and_shifts() {
        let outer = TrimLoop {
            points: vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]],
            outer: true,
        };
        let hole = TrimLoop {
            points: vec![[1.0, 1.0], [1.0, 3.0], [3.0, 3.0], [3.0, 1.0]],
            outer: false,
        };
        assert_eq!(winding_number(&outer.points, [2.0, 2.0]), 1);
        assert_eq!(winding_number(&hole.points, [2.0, 2.0]), -1);
        assert_eq!(winding_number(&outer.points, [5.0, 2.0]), 0);

        let loops = vec![outer, hole];
        let non_periodic = TrimPeriods { u: 0.0, v: 0.0 };
        assert!(in_trim(&loops, [0.5, 0.5], non_periodic));
        assert!(!in_trim(&loops, [2.0, 2.0], non_periodic));
        assert!(!in_trim(&loops, [-1.0, 2.0], non_periodic));

        let periodic_u = TrimPeriods { u: TWO_PI, v: 0.0 };
        assert!(in_trim(&loops, [0.5 + TWO_PI, 0.5], periodic_u));
        assert!(in_trim(&loops, [0.5 - 2.0 * TWO_PI, 0.5], periodic_u));
        assert!(!in_trim(&loops, [2.0 + TWO_PI, 2.0], periodic_u));
    }

    fn disk_with_hole_shape() -> BrepShape {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [2.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [1.0, 0.0, 0.0], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Circle { frame, radius: 2.0 },
                Curve::Circle { frame, radius: 1.0 },
            ],
            surfaces: vec![Surface::Plane { frame }],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: TWO_PI, v0: 1, v1: 1, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge {
                    edge: 0,
                    reversed: false,
                    pcurve: PCurve::Circle { c: [0.0, 0.0], r: 2.0, phase: 0.0, dir: 1 },
                },
                Coedge {
                    edge: 1,
                    reversed: true,
                    pcurve: PCurve::Circle { c: [0.0, 0.0], r: 1.0, phase: 0.0, dir: 1 },
                },
            ],
            loops: vec![
                Loop { coedges: vec![0], outer: true },
                Loop { coedges: vec![1], outer: false },
            ],
            faces: vec![Face {
                surface: 0,
                loops: vec![0, 1],
                reversed: false,
                label: "annulus".to_string(),
                role: "cap".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    #[test]
    fn face_trim_classifies_curved_annulus_including_lens_refinement() {
        let shape = disk_with_hole_shape();
        let trim = face_trim(&shape, 0, None);

        // Interior point
        assert_eq!(classify_on_face(&trim, [1.5, 0.0, 0.0], None), TrimClass::In);
        // Inside hole
        assert_eq!(classify_on_face(&trim, [0.5, 0.0, 0.0], None), TrimClass::Out);
        // Outside outer circle
        assert_eq!(classify_on_face(&trim, [2.5, 0.0, 0.0], None), TrimClass::Out);
        // On outer boundary
        assert_eq!(classify_on_face(&trim, [2.0, 0.0, 0.0], None), TrimClass::On);
        // On hole boundary
        assert_eq!(classify_on_face(&trim, [0.0, 1.0, 0.0], None), TrimClass::On);
        // Just inside outer circle within chord deviation lens (chord sagitta for r=2, 32 segs is ~0.0096)
        assert_eq!(classify_on_face(&trim, [1.9999, 0.0, 0.0], None), TrimClass::In);
        // Just outside outer circle within lens
        assert_eq!(classify_on_face(&trim, [2.0001, 0.0, 0.0], None), TrimClass::Out);
        // Distance to outer circle from [3.0, 0.0, 0.0] is 1.0
        assert!((boundary_distance(&trim, [3.0, 0.0, 0.0], 5.0) - 1.0).abs() < 1e-11);
    }

    #[test]
    fn face_trim_ignores_seam_edge_as_boundary() {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let cyl = Surface::Cylinder { frame, radius: 1.0 };
        let shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [1.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [1.0, 0.0, 2.0], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Circle { frame, radius: 1.0 },
                Curve::Line { o: [1.0, 0.0, 0.0], d: [0.0, 0.0, 1.0] },
                Curve::Circle {
                    frame: make_frame([0.0, 0.0, 2.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
                    radius: 1.0,
                },
            ],
            surfaces: vec![cyl],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: 2.0, v0: 0, v1: 1, tol: 1e-6 }, // seam edge
                Edge { curve: 2, t0: 0.0, t1: TWO_PI, v0: 1, v1: 1, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [TWO_PI, 0.0], d: [0.0, 1.0] } },
                Coedge { edge: 2, reversed: true, pcurve: PCurve::Line { o: [0.0, 2.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: true, pcurve: PCurve::Line { o: [0.0, 0.0], d: [0.0, 1.0] } },
            ],
            loops: vec![Loop { coedges: vec![0, 1, 2, 3], outer: true }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "cyl".to_string(),
                role: "wall".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };
        let trim = face_trim(&shape, 0, None);
        // Point directly on seam (u = 0, v = 1) must be In, not On!
        assert_eq!(classify_on_face(&trim, [1.0, 0.0, 1.0], None), TrimClass::In);
        // Point on bottom circle (v = 0) must be On!
        assert_eq!(classify_on_face(&trim, [0.0, 1.0, 0.0], None), TrimClass::On);
    }
}
