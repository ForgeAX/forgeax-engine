//! Face loop decomposition, rectangular `(u, v)` grid detection, 8-point composite
//! Gauss-Legendre quadrature, and Green's theorem signed loop area,
//! matching `@forgeax/engine-modeling`'s `src/brep/faces.ts`.

use crate::brep::curves::{pcurve_point, pcurve_tangent};
use crate::brep::ops::bump_quadrature_evals;
use crate::brep::types::{brep_fail, json_quote, BrepDetailCode, BrepShape, Coedge, Edge, PCurve};
use crate::brep::vec::P2;
use crate::ops::bevel_full::BevelError;

/// Tolerance for comparing parameters that come from different closed-form pcurves.
pub const UV_TOL: f64 = 1e-9;

/// Default maximum quadrature subinterval length (`pi / 4`).
pub const DEFAULT_QUAD_PIECE: f64 = std::f64::consts::FRAC_PI_4;

const GL_X: [f64; 4] = [
    0.1834346424956498,
    0.525532409916329,
    0.7966664774136267,
    0.9602898564975363,
];
const GL_W: [f64; 4] = [
    0.362683783378362,
    0.3137066458778873,
    0.2223810344533745,
    0.1012285362903763,
];

/// True when the coedge references a degenerate edge (`edge.curve < 0`).
#[inline]
pub fn is_degenerate(shape: &BrepShape, coedge: &Coedge) -> bool {
    shape.edges[coedge.edge].curve < 0
}

/// The `(u, v)` endpoints of a coedge in loop traversal order.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CoedgeEnds {
    pub start: P2,
    pub end: P2,
}

/// The `(u, v)` at the start and end of a coedge in loop traversal order.
pub fn coedge_ends(e: &Edge, coedge: &Coedge) -> CoedgeEnds {
    let a = pcurve_point(&coedge.pcurve, if coedge.reversed { e.t1 } else { e.t0 });
    let b = pcurve_point(&coedge.pcurve, if coedge.reversed { e.t0 } else { e.t1 });
    CoedgeEnds { start: a, end: b }
}

fn ends_of(shape: &BrepShape, c: usize) -> CoedgeEnds {
    let co = &shape.coedges[c];
    coedge_ends(&shape.edges[co.edge], co)
}

/// Coedge index lists of a face's outer loop and inner hole loops.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FaceLoops {
    pub outer: Vec<usize>,
    pub holes: Vec<Vec<usize>>,
}

/// The coedge indices of face `f`'s loops: `outer` first, then `holes`.
pub fn face_loops(shape: &BrepShape, f: usize) -> FaceLoops {
    let face = &shape.faces[f];
    let mut outer: Vec<usize> = Vec::new();
    let mut holes: Vec<Vec<usize>> = Vec::new();
    for &l in &face.loops {
        let lp = &shape.loops[l];
        if lp.outer && outer.is_empty() {
            outer.extend_from_slice(&lp.coedges);
        } else {
            holes.push(lp.coedges.clone());
        }
    }
    FaceLoops { outer, holes }
}

/// A side of a grid face: consecutive coedges along one iso-line of `(u, v)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GridSide {
    pub coedges: Vec<usize>,
    pub degenerate: bool,
}

/// A face whose single outer loop is an axis-aligned rectangle in `(u, v)`:
/// bottom (`+u` at `v0`), right (`+v` at `u1`), top (`-u` at `v1`), left (`-v` at `u0`).
/// A side that maps to a point (a pole or apex) is `degenerate`.
#[derive(Debug, Clone, PartialEq)]
pub struct GridFace {
    pub u0: f64,
    pub u1: f64,
    pub v0: f64,
    pub v1: f64,
    pub bottom: GridSide,
    pub right: GridSide,
    pub top: GridSide,
    pub left: GridSide,
}

fn unsupported(f: usize, why: &str, kind: Option<&str>) -> Result<GridFace, BevelError> {
    let mut extra = format!("\"face\":{f},\"reason\":{}", json_quote(why));
    if let Some(k) = kind {
        extra.push_str(&format!(",\"surface\":{}", json_quote(k)));
    }
    brep_fail(
        BrepDetailCode::FaceUnsupported,
        format!("a rectangular (u, v) outer loop ({why})"),
        Some(&extra),
    )
}

struct Run {
    dir: u8,
    coedges: Vec<usize>,
}

/// True when the coedge's pcurve keeps one coordinate constant over its whole span, sampled densely:
/// `v` for a u-direction side (`fixed_v`), `u` for a v-direction side.
fn is_iso_line(shape: &BrepShape, coedge: &Coedge, fixed_v: bool) -> bool {
    let e = &shape.edges[coedge.edge];
    if e.curve < 0 || !matches!(coedge.pcurve, PCurve::Nurbs(_)) {
        return true;
    }
    let axis = if fixed_v { 1 } else { 0 };
    let r = pcurve_point(&coedge.pcurve, e.t0)[axis];
    for k in 1..=16 {
        let t = e.t0 + ((e.t1 - e.t0) * (k as f64)) / 16.0;
        if (pcurve_point(&coedge.pcurve, t)[axis] - r).abs() > UV_TOL {
            return false;
        }
    }
    true
}

fn grid_runs(shape: &BrepShape, f: usize) -> Result<GridFace, String> {
    let loops = face_loops(shape, f);
    if !loops.holes.is_empty() {
        return Err("no holes".to_string());
    }
    let mut runs: Vec<Run> = Vec::new();
    for &c in &loops.outer {
        let co = &shape.coedges[c];
        let ends = coedge_ends(&shape.edges[co.edge], co);
        let du = ends.end[0] - ends.start[0];
        let dv = ends.end[1] - ends.start[1];
        let dir: u8 = if dv.abs() <= UV_TOL && du.abs() > UV_TOL {
            if du > 0.0 {
                0
            } else {
                2
            }
        } else if du.abs() <= UV_TOL && dv.abs() > UV_TOL {
            if dv > 0.0 {
                1
            } else {
                3
            }
        } else {
            return Err("axis-aligned sides".to_string());
        };
        if !is_iso_line(shape, co, dir % 2 == 0) {
            return Err("axis-aligned sides".to_string());
        }
        if let Some(last) = runs.last_mut() {
            if last.dir == dir {
                last.coedges.push(c);
                continue;
            }
        }
        runs.push(Run {
            dir,
            coedges: vec![c],
        });
    }
    if runs.len() > 1 && runs[0].dir == runs[runs.len() - 1].dir {
        let first = runs.remove(0);
        runs.last_mut()
            .expect("runs non-empty")
            .coedges
            .extend(first.coedges);
    }
    if runs.len() != 4 {
        return Err(format!("{} sides", runs.len()));
    }
    let Some(k) = runs.iter().position(|r| r.dir == 0) else {
        return Err("no +u side".to_string());
    };
    runs.rotate_left(k);
    for (i, r) in runs.iter().enumerate() {
        if r.dir as usize != i {
            return Err("counter-clockwise order".to_string());
        }
    }
    let mut iter = runs.into_iter();
    let b = iter.next().expect("bottom");
    let r = iter.next().expect("right");
    let t = iter.next().expect("top");
    let l = iter.next().expect("left");

    let first_of = |run: &Run| ends_of(shape, run.coedges[0]).start;
    let last_of = |run: &Run| ends_of(shape, *run.coedges.last().expect("non-empty run")).end;

    let u0 = first_of(&b)[0];
    let u1 = last_of(&b)[0];
    let v0 = first_of(&b)[1];
    let v1 = last_of(&r)[1];
    let close = (first_of(&r)[0] - u1).abs() <= UV_TOL
        && (first_of(&t)[1] - v1).abs() <= UV_TOL
        && (last_of(&t)[0] - u0).abs() <= UV_TOL
        && (first_of(&l)[0] - u0).abs() <= UV_TOL
        && (last_of(&l)[1] - v0).abs() <= UV_TOL;
    if !close || !(u1 > u0) || !(v1 > v0) {
        return Err("a closed rectangle".to_string());
    }

    let make_side = |run: Run| {
        let degenerate = run
            .coedges
            .iter()
            .all(|&c| is_degenerate(shape, &shape.coedges[c]));
        GridSide {
            coedges: run.coedges,
            degenerate,
        }
    };

    Ok(GridFace {
        u0,
        u1,
        v0,
        v1,
        bottom: make_side(b),
        right: make_side(r),
        top: make_side(t),
        left: make_side(l),
    })
}

/// Detect whether face `f` has a single axis-aligned rectangular `(u, v)` outer loop.
pub fn grid_of(shape: &BrepShape, f: usize) -> Result<GridFace, BevelError> {
    let kind = shape
        .surfaces
        .get(shape.faces[f].surface)
        .map(|s| s.kind_str());
    match grid_runs(shape, f) {
        Ok(grid) => Ok(grid),
        Err(why) => unsupported(f, &why, kind),
    }
}

/// True when a [`grid_of`] failure only says the outer loop is not an axis-aligned rectangle:
/// a hole, a side that is not an iso-line, or a side count other than four.
pub fn is_trim_eligible_grid_failure(error: &BevelError) -> bool {
    let marker = "\"reason\":\"";
    let Some(start) = error.detail_json.find(marker) else {
        return false;
    };
    let rest = &error.detail_json[start + marker.len()..];
    let Some(end) = rest.find('"') else {
        return false;
    };
    let reason = &rest[..end];
    if reason == "no holes" || reason == "axis-aligned sides" {
        return true;
    }
    if let Some(prefix) = reason.strip_suffix(" sides") {
        return !prefix.is_empty() && prefix.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

/// Composite 8-point Gauss-Legendre quadrature over `[a, b]` with pieces of at most `piece`
/// (default [`DEFAULT_QUAD_PIECE`] = `pi / 4`; pass `f64::INFINITY` for a single 8-point panel).
pub fn integrate<F: FnMut(f64) -> f64>(mut f: F, a: f64, b: f64, piece: f64) -> f64 {
    let n = (((b - a).abs() / piece).ceil() as usize).max(1);
    let h = (b - a) / (n as f64);
    bump_quadrature_evals((8 * n) as u64);
    let mut total = 0.0;
    for i in 0..n {
        let mid = a + ((i as f64) + 0.5) * h;
        let mut s = 0.0;
        for k in 0..4 {
            let dx = 0.5 * h * GL_X[k];
            s += GL_W[k] * (f(mid - dx) + f(mid + dx));
        }
        total += 0.5 * h * s;
    }
    total
}

/// Composite 8-point Gauss-Legendre quadrature with default piece `pi / 4`.
#[inline]
pub fn integrate_default<F: FnMut(f64) -> f64>(f: F, a: f64, b: f64) -> f64 {
    integrate(f, a, b, DEFAULT_QUAD_PIECE)
}

/// Green's integral of `(u dv - v du) / 2` along a coedge in its traversal direction.
pub fn coedge_green(e: &Edge, coedge: &Coedge) -> f64 {
    let ta = if coedge.reversed { e.t1 } else { e.t0 };
    let tb = if coedge.reversed { e.t0 } else { e.t1 };
    match &coedge.pcurve {
        PCurve::Line { o, d } => 0.5 * (o[0] * d[1] - o[1] * d[0]) * (tb - ta),
        p => integrate(
            |t| {
                let q = pcurve_point(p, t);
                let d = pcurve_tangent(p, t);
                0.5 * (q[0] * d[1] - q[1] * d[0])
            },
            ta,
            tb,
            DEFAULT_QUAD_PIECE,
        ),
    }
}

/// Signed area enclosed by a closed `(u, v)` coedge loop via Green's theorem.
pub fn loop_signed_area(shape: &BrepShape, coedges: &[usize]) -> f64 {
    let mut a = 0.0;
    for &c in coedges {
        let co = &shape.coedges[c];
        a += coedge_green(&shape.edges[co.edge], co);
    }
    a
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::ops::count_ops;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::{Curve, Face, Loop, Shell, Surface, Vertex};
    use crate::brep::vec::{PI, TWO_PI};
    use crate::dmath::sin;

    fn rect_face_shape(u0: f64, u1: f64, v0: f64, v1: f64) -> BrepShape {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let pts = [
            [u0, v0, 0.0],
            [u1, v0, 0.0],
            [u1, v1, 0.0],
            [u0, v1, 0.0],
        ];
        let vertices = pts.iter().map(|&p| Vertex { p, tol: 1e-6 }).collect();
        let curves = vec![
            Curve::Line { o: pts[0], d: [1.0, 0.0, 0.0] },
            Curve::Line { o: pts[1], d: [0.0, 1.0, 0.0] },
            Curve::Line { o: pts[2], d: [-1.0, 0.0, 0.0] },
            Curve::Line { o: pts[3], d: [0.0, -1.0, 0.0] },
        ];
        let du = u1 - u0;
        let dv = v1 - v0;
        let edges = vec![
            Edge { curve: 0, t0: 0.0, t1: du, v0: 0, v1: 1, tol: 1e-6 },
            Edge { curve: 1, t0: 0.0, t1: dv, v0: 1, v1: 2, tol: 1e-6 },
            Edge { curve: 2, t0: 0.0, t1: du, v0: 2, v1: 3, tol: 1e-6 },
            Edge { curve: 3, t0: 0.0, t1: dv, v0: 3, v1: 0, tol: 1e-6 },
        ];
        let coedges = vec![
            Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [u0, v0], d: [1.0, 0.0] } },
            Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [u1, v0], d: [0.0, 1.0] } },
            Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [u1, v1], d: [-1.0, 0.0] } },
            Coedge { edge: 3, reversed: false, pcurve: PCurve::Line { o: [u0, v1], d: [0.0, -1.0] } },
        ];
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![Surface::Plane { frame }],
            edges,
            coedges,
            loops: vec![Loop { coedges: vec![0, 1, 2, 3], outer: true }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "rect".to_string(),
                role: "wall".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    #[test]
    fn grid_of_and_loop_signed_area_on_rectangle() {
        let shape = rect_face_shape(1.0, 4.0, 2.0, 7.0);
        let grid = grid_of(&shape, 0).expect("rectangular grid");
        assert_eq!((grid.u0, grid.u1, grid.v0, grid.v1), (1.0, 4.0, 2.0, 7.0));
        assert_eq!(grid.bottom.coedges, vec![0]);
        assert_eq!(grid.right.coedges, vec![1]);
        assert_eq!(grid.top.coedges, vec![2]);
        assert_eq!(grid.left.coedges, vec![3]);
        assert!(!grid.bottom.degenerate);

        let area = loop_signed_area(&shape, &shape.loops[0].coedges);
        assert!((area - 15.0).abs() < 1e-13);
    }

    #[test]
    fn integrate_exact_for_polynomials_and_trig_and_circle_green() {
        // Degree 15 polynomial exact with single 8-pt GL panel
        let (poly, counts) = count_ops(|| integrate(|x| x.powi(14), 0.0, 1.0, f64::INFINITY));
        assert_eq!(counts.quadrature_evals, 8);
        assert!((poly - 1.0 / 15.0).abs() < 1e-14);

        // Trig integral with default pi/4 pieces
        let (s, counts) = count_ops(|| integrate_default(sin, 0.0, PI));
        assert_eq!(counts.quadrature_evals, 32); // 4 pieces * 8 points
        assert!((s - 2.0).abs() < 1e-14);

        // Circle Green area = pi * r^2
        let e = Edge { curve: 0, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol: 1e-6 };
        let co = Coedge {
            edge: 0,
            reversed: false,
            pcurve: PCurve::Circle { c: [1.5, -2.0], r: 2.5, phase: 0.3, dir: 1 },
        };
        let area = coedge_green(&e, &co);
        assert!((area - PI * 6.25).abs() < 1e-12);
    }

    #[test]
    fn grid_failure_classification() {
        let mut shape = rect_face_shape(0.0, 1.0, 0.0, 1.0);
        // Add a hole loop
        shape.loops.push(Loop { coedges: vec![], outer: false });
        shape.faces[0].loops.push(1);
        let err = grid_of(&shape, 0).unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"surface\":\"plane\""));
        assert!(is_trim_eligible_grid_failure(&err));
    }
}
