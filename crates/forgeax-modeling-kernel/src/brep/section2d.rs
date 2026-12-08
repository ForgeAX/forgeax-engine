//! 2D blend section solver: line/arc elements, offsets, intersections, rolling-ball fillet corners,
//! and equal-setback chamfer corners, matching `@forgeax/engine-modeling`'s `src/brep/section.ts`.

use crate::brep::types::{brep_fail, json_quote, BrepDetailCode};
use crate::brep::vec::P2;
use crate::dmath::{atan2, cos, hypot2, sin};
use crate::ops::bevel_full::BevelError;

/// One face of a blend seen in a 2D section plane: a straight `Line` through `p` with unit outward
/// normal `n`, or an `Arc` of circle `c`, `r` whose outward normal is `sign * (q - c) / r`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Element2 {
    Line { p: P2, n: P2 },
    Arc { c: P2, r: f64, sign: i8 },
}

/// The rolling-ball (fillet) or equal-setback (chamfer) solution at one corner of a section.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Corner2 {
    /// The material angle at the corner is below pi; a convex corner loses material, a concave one gains it.
    pub convex: bool,
    /// Fillet: the ball center. Chamfer: the corner point itself.
    pub center: P2,
    pub a: P2,
    pub b: P2,
}

/// Below this, two section normals count as parallel and the faces as tangent.
const TANGENT: f64 = 1e-9;

#[inline]
pub(crate) fn fmt_json_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

/// Build a structured `brep-face-unsupported` (`model-partial`) error carrying `"reason"` and
/// optional additional JSON fields.
pub fn partial<T>(
    reason: &str,
    expected: impl Into<String>,
    extra_json: Option<&str>,
) -> Result<T, BevelError> {
    let extra = extra_json.map(str::trim).unwrap_or("");
    let detail = if extra.is_empty() {
        format!("\"reason\":{}", json_quote(reason))
    } else {
        format!("\"reason\":{},{extra}", json_quote(reason))
    };
    brep_fail(BrepDetailCode::FaceUnsupported, expected, Some(&detail))
}

#[inline]
fn dot(a: P2, b: P2) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

#[inline]
fn sub(a: P2, b: P2) -> P2 {
    [a[0] - b[0], a[1] - b[1]]
}

#[inline]
fn madd(a: P2, b: P2, s: f64) -> P2 {
    [a[0] + b[0] * s, a[1] + b[1] * s]
}

#[inline]
fn cross(a: P2, b: P2) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}

#[inline]
fn unit(a: P2) -> P2 {
    let l = hypot2(a[0], a[1]);
    if l == 0.0 {
        a
    } else {
        [a[0] / l, a[1] / l]
    }
}

/// Outward unit normal of `e` at point `q`.
pub fn normal_at(e: &Element2, q: P2) -> P2 {
    match *e {
        Element2::Line { n, .. } => n,
        Element2::Arc { c, sign, .. } => {
            let d = unit(sub(q, c));
            let s = sign as f64;
            [s * d[0], s * d[1]]
        }
    }
}

/// The element moved by `delta` along its outward normal, or `None` when an arc collapses.
pub fn offset_element(e: &Element2, delta: f64) -> Option<Element2> {
    match *e {
        Element2::Line { p, n } => Some(Element2::Line {
            p: madd(p, n, delta),
            n,
        }),
        Element2::Arc { c, r, sign } => {
            let nr = r + (sign as f64) * delta;
            if nr > TANGENT * r.max(1.0) {
                Some(Element2::Arc { c, r: nr, sign })
            } else {
                None
            }
        }
    }
}

/// Closest point of the element's full line or circle to `q`.
pub fn foot_of(e: &Element2, q: P2) -> P2 {
    match *e {
        Element2::Line { p, n } => madd(q, n, -dot(sub(q, p), n)),
        Element2::Arc { c, r, .. } => madd(c, unit(sub(q, c)), r),
    }
}

fn line_circle(p: P2, d: P2, c: P2, r: f64) -> Vec<P2> {
    let t0 = dot(sub(c, p), d);
    let foot = madd(p, d, t0);
    let df = sub(c, foot);
    let h2 = r * r - dot(df, df);
    if h2 < 0.0 {
        return Vec::new();
    }
    let h = h2.sqrt();
    vec![madd(foot, d, -h), madd(foot, d, h)]
}

/// Every intersection point of two elements' full lines or circles (tangent pairs give none or two equal points).
pub fn intersect2(a: &Element2, b: &Element2) -> Vec<P2> {
    match (*a, *b) {
        (Element2::Line { p: ap, n: an }, Element2::Line { p: bp, n: bn }) => {
            let da: P2 = [-an[1], an[0]];
            let db: P2 = [-bn[1], bn[0]];
            let den = cross(da, db);
            if den.abs() < TANGENT {
                return Vec::new();
            }
            vec![madd(ap, da, cross(sub(bp, ap), db) / den)]
        }
        (Element2::Line { p: ap, n: an }, Element2::Arc { c: bc, r: br, .. }) => {
            line_circle(ap, [-an[1], an[0]], bc, br)
        }
        (Element2::Arc { c: ac, r: ar, .. }, Element2::Line { p: bp, n: bn }) => {
            line_circle(bp, [-bn[1], bn[0]], ac, ar)
        }
        (Element2::Arc { c: ac, r: ar, .. }, Element2::Arc { c: bc, r: br, .. }) => {
            let d = sub(bc, ac);
            let l = hypot2(d[0], d[1]);
            if l < TANGENT {
                return Vec::new();
            }
            let x = (l * l + ar * ar - br * br) / (2.0 * l);
            let h2 = ar * ar - x * x;
            if h2 < 0.0 {
                return Vec::new();
            }
            let e = unit(d);
            let m = madd(ac, e, x);
            let h = h2.sqrt();
            vec![madd(m, [-e[1], e[0]], h), madd(m, [-e[1], e[0]], -h)]
        }
    }
}

/// True when `q` lies on the face side of the corner `at`: along `t` from it, measured along the element.
fn on_side(e: &Element2, at: P2, t: P2, q: P2, tol: f64) -> bool {
    match *e {
        Element2::Line { .. } => dot(sub(q, at), t) > tol,
        Element2::Arc { c, r, .. } => {
            let ra = sub(at, c);
            let rq = sub(q, c);
            let turn = atan2(cross(ra, rq), dot(ra, rq));
            let ccw = if cross(ra, t) > 0.0 { 1.0 } else { -1.0 };
            ccw * turn * r > tol
        }
    }
}

/// The fillet of radius `r` at the corner `at` between elements `a` and `b`; `ta`, `tb` are the unit
/// tangents pointing from the corner into each face.
pub fn fillet_corner(
    a: &Element2,
    ta: P2,
    b: &Element2,
    tb: P2,
    at: P2,
    r: f64,
    tol: f64,
) -> Result<Corner2, BevelError> {
    let na = normal_at(a, at);
    let nb = normal_at(b, at);
    if cross(na, nb).abs() < TANGENT && dot(na, nb) > 0.0 {
        return partial(
            "blend-tangent",
            "faces meeting at an angle (tangent faces need no blend)",
            None,
        );
    }
    let convex = dot(nb, ta) < 0.0;
    let delta = if convex { -r } else { r };
    let (Some(oa), Some(ob)) = (offset_element(a, delta), offset_element(b, delta)) else {
        return partial(
            "blend-collapse",
            "a fillet radius below the curvature radius of both faces",
            Some(&format!("\"radius\":{}", fmt_json_f64(r))),
        );
    };
    let mut best: Option<Corner2> = None;
    let mut best_distance = f64::INFINITY;
    for c in intersect2(&oa, &ob) {
        let pa = foot_of(a, c);
        let pb = foot_of(b, c);
        if !on_side(a, at, ta, pa, -tol) || !on_side(b, at, tb, pb, -tol) {
            continue;
        }
        let d = hypot2(c[0] - at[0], c[1] - at[1]);
        if d < best_distance {
            best_distance = d;
            best = Some(Corner2 {
                convex,
                center: c,
                a: pa,
                b: pb,
            });
        }
    }
    match best {
        Some(corner) => Ok(corner),
        None => partial(
            "blend-no-contact",
            "a ball of this radius touching both faces near the edge",
            Some(&format!("\"radius\":{}", fmt_json_f64(r))),
        ),
    }
}

/// The point at distance `d` from `at` along the element in direction `t` (chord distance on an arc).
fn setback(e: &Element2, at: P2, t: P2, d: f64) -> Option<P2> {
    match *e {
        Element2::Line { .. } => Some(madd(at, t, d)),
        Element2::Arc { c, r, .. } => {
            let half = d / (2.0 * r);
            if !(half < 1.0) {
                return None;
            }
            let cs = 1.0 - 2.0 * half * half;
            let sn = (1.0 - cs * cs).sqrt();
            let ra = sub(at, c);
            let dir = if cross(ra, t) > 0.0 { 1.0 } else { -1.0 };
            let angle = dir * atan2(sn, cs);
            let ca = cos(angle);
            let sa = sin(angle);
            Some([c[0] + ra[0] * ca - ra[1] * sa, c[1] + ra[0] * sa + ra[1] * ca])
        }
    }
}

/// The equal-setback chamfer of distance `d` at the corner `at`: one point on each face, `d` from the corner.
pub fn chamfer_corner(
    a: &Element2,
    ta: P2,
    b: &Element2,
    tb: P2,
    at: P2,
    d: f64,
) -> Result<Corner2, BevelError> {
    let na = normal_at(a, at);
    let nb = normal_at(b, at);
    if cross(na, nb).abs() < TANGENT && dot(na, nb) > 0.0 {
        return partial(
            "blend-tangent",
            "faces meeting at an angle (tangent faces need no chamfer)",
            None,
        );
    }
    let (Some(pa), Some(pb)) = (setback(a, at, ta, d), setback(b, at, tb, d)) else {
        return partial(
            "chamfer-too-long",
            "a chamfer distance below the diameter of a curved face",
            Some(&format!("\"distance\":{}", fmt_json_f64(d))),
        );
    };
    Ok(Corner2 {
        convex: dot(nb, ta) < 0.0,
        center: at,
        a: pa,
        b: pb,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fillet_and_chamfer_right_angle_convex_and_concave() {
        let a = Element2::Line {
            p: [0.0, 0.0],
            n: [0.0, 1.0],
        };
        let b = Element2::Line {
            p: [0.0, 0.0],
            n: [1.0, 0.0],
        };
        // Convex corner at origin: material is x <= 0, y <= 0
        let f = fillet_corner(&a, [-1.0, 0.0], &b, [0.0, -1.0], [0.0, 0.0], 2.0, 1e-6).unwrap();
        assert!(f.convex);
        assert!((f.center[0] + 2.0).abs() < 1e-12);
        assert!((f.center[1] + 2.0).abs() < 1e-12);
        assert!((f.a[0] + 2.0).abs() < 1e-12 && f.a[1].abs() < 1e-12);
        assert!(f.b[0].abs() < 1e-12 && (f.b[1] + 2.0).abs() < 1e-12);

        // Concave corner at origin: material is x <= 0 or y <= 0 (outer normals point into +x, +y)
        let fc = fillet_corner(&a, [1.0, 0.0], &b, [0.0, 1.0], [0.0, 0.0], 2.0, 1e-6).unwrap();
        assert!(!fc.convex);
        assert!((fc.center[0] - 2.0).abs() < 1e-12);
        assert!((fc.center[1] - 2.0).abs() < 1e-12);

        let ch = chamfer_corner(&a, [-1.0, 0.0], &b, [0.0, -1.0], [0.0, 0.0], 1.5).unwrap();
        assert!(ch.convex);
        assert_eq!(ch.center, [0.0, 0.0]);
        assert!((ch.a[0] + 1.5).abs() < 1e-12 && ch.a[1].abs() < 1e-12);
        assert!(ch.b[0].abs() < 1e-12 && (ch.b[1] + 1.5).abs() < 1e-12);
    }

    #[test]
    fn line_arc_fillet_chamfer_and_error_cases() {
        let arc = Element2::Arc {
            c: [0.0, 0.0],
            r: 5.0,
            sign: 1,
        };
        let line = Element2::Line {
            p: [5.0, 0.0],
            n: [0.0, -1.0],
        };
        // Corner at (5, 0): arc goes up (+y), line goes left (-x)
        let f = fillet_corner(&arc, [0.0, 1.0], &line, [-1.0, 0.0], [5.0, 0.0], 1.0, 1e-6).unwrap();
        assert!(f.convex);
        assert!((hypot2(f.center[0], f.center[1]) - 4.0).abs() < 1e-12);
        assert!((f.center[1] - 1.0).abs() < 1e-12);

        // Collapse when radius >= arc radius
        let err = fillet_corner(&arc, [0.0, 1.0], &line, [-1.0, 0.0], [5.0, 0.0], 5.0, 1e-6)
            .unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"blend-collapse\""));

        // Chamfer chord distance
        let ch = chamfer_corner(&arc, [0.0, 1.0], &line, [-1.0, 0.0], [5.0, 0.0], 2.0).unwrap();
        assert!((hypot2(ch.a[0] - 5.0, ch.a[1]) - 2.0).abs() < 1e-12);
        assert!((hypot2(ch.a[0], ch.a[1]) - 5.0).abs() < 1e-12);

        // Chamfer too long (>= diameter 10)
        let err_ch =
            chamfer_corner(&arc, [0.0, 1.0], &line, [-1.0, 0.0], [5.0, 0.0], 10.0).unwrap_err();
        assert!(err_ch.detail_json.contains("\"reason\":\"chamfer-too-long\""));

        // Tangent faces rejected
        let l1 = Element2::Line {
            p: [0.0, 0.0],
            n: [0.0, 1.0],
        };
        let err_tan = fillet_corner(&l1, [1.0, 0.0], &l1, [-1.0, 0.0], [0.0, 0.0], 1.0, 1e-6)
            .unwrap_err();
        assert!(err_tan.detail_json.contains("\"reason\":\"blend-tangent\""));
    }
}
