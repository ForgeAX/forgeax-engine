//! Closed-form and Hermite-fitted plane-vs-analytic surface intersection sections,
//! matching `@forgeax/engine-modeling`'s `src/brep/intersect-plane.ts`.

use crate::brep::surfaces::surface_inverse;
use crate::brep::types::{brep_fail, BrepDetailCode, Curve, Frame, Surface};
use crate::brep::vec::{
    cross3, dot3, len3, madd3, scale3, sub3, unit3, HALF_PI, P3, PI, TWO_PI,
};
use crate::dmath::{atan2, cos, sin};
use crate::nurbs::types::NurbsCurve;
use crate::ops::bevel_full::BevelError;

/// Ball in which unbounded branches are reported: an open branch covers every point of it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IntersectionWindow {
    pub c: P3,
    pub r: f64,
}

/// A curve with its parameter interval before pcurves and receipts are attached.
#[derive(Debug, Clone, PartialEq)]
pub struct RawBranch {
    pub curve: Curve,
    pub t0: f64,
    pub t1: f64,
    pub closed: bool,
}

/// Tangent or coincident contact reported by a surface-surface intersection pair.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Touch {
    /// Either [`BrepDetailCode::SsiTangent`] or [`BrepDetailCode::SsiCoincident`].
    pub code: BrepDetailCode,
    pub gap: Option<f64>,
    pub contact: Option<P3>,
}

/// What one surface pair holds: branches, tangent or coincident contacts, or neither.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Section {
    pub raws: Vec<RawBranch>,
    pub touches: Vec<Touch>,
    pub unsupported: bool,
    /// Axis offset of a near-coaxial pair: its rings then carry a numeric receipt, not closed-form.
    pub offset: Option<f64>,
}

pub const PAR: f64 = 1e-9;
const CONIC_BAND: f64 = 1e-9;
const FD_STEP: f64 = 1e-4;
const CHAIN_START: usize = 24;
const CHAIN_DEPTH: usize = 14;
const CHAIN_PIECES: usize = 4096;

/// Empty section (surfaces do not intersect).
#[inline]
pub fn nothing() -> Section {
    Section {
        raws: Vec::new(),
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    }
}

/// Unsupported pair marker.
#[inline]
pub fn unsupported() -> Section {
    Section {
        raws: Vec::new(),
        touches: Vec::new(),
        unsupported: true,
        offset: None,
    }
}

/// Tangent contact section with optional signed gap and contact point.
#[inline]
pub fn touching(gap: Option<f64>, contact: P3) -> Section {
    Section {
        raws: Vec::new(),
        touches: vec![Touch {
            code: BrepDetailCode::SsiTangent,
            gap,
            contact: Some(contact),
        }],
        unsupported: false,
        offset: None,
    }
}

/// Wrap a periodic closed curve (`[0, 2*pi]`) as a raw branch.
#[inline]
pub fn loop_of(curve: Curve) -> RawBranch {
    RawBranch {
        curve,
        t0: 0.0,
        t1: TWO_PI,
        closed: true,
    }
}

#[inline]
fn circle_in(f: &Frame, c: P3, radius: f64) -> Curve {
    Curve::Circle {
        frame: Frame {
            o: c,
            x: f.x,
            y: f.y,
            z: f.z,
        },
        radius,
    }
}

#[inline]
fn frame_of(o: P3, x: P3, y: P3) -> Frame {
    Frame {
        o,
        x,
        y,
        z: cross3(x, y),
    }
}

fn need_window<T>() -> Result<T, BevelError> {
    brep_fail(
        BrepDetailCode::BadArgument,
        "a window for an unbounded branch",
        Some("\"reason\":\"window\""),
    )
}

/// Bounded line branch covering `win`; returns `brep-bad-argument` when `win` is `None`.
pub fn line_raw(
    o: P3,
    d: P3,
    win: Option<IntersectionWindow>,
) -> Result<RawBranch, BevelError> {
    let Some(w) = win else {
        return need_window();
    };
    let tc = dot3(sub3(w.c, o), d);
    Ok(RawBranch {
        curve: Curve::Line { o, d },
        t0: tc - w.r,
        t1: tc + w.r,
        closed: false,
    })
}

fn pair(
    a: Result<RawBranch, BevelError>,
    b: Result<RawBranch, BevelError>,
) -> Result<Section, BevelError> {
    let ra = a?;
    let rb = b?;
    Ok(Section {
        raws: vec![ra, rb],
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    })
}

/// Plane-plane intersection: line, coincident contact, or empty.
pub fn plane_plane(
    p: &Surface,
    q: &Surface,
    tol: f64,
    win: Option<IntersectionWindow>,
) -> Result<Section, BevelError> {
    let (Some(pf), Some(qf)) = (p.frame(), q.frame()) else {
        return Ok(unsupported());
    };
    let n1 = pf.z;
    let n2 = qf.z;
    let d = cross3(n1, n2);
    let c1 = dot3(n1, pf.o);
    let c2 = dot3(n2, qf.o);
    if len3(d) <= PAR {
        let sep = dot3(sub3(qf.o, pf.o), n1).abs();
        if sep <= tol {
            return Ok(Section {
                raws: Vec::new(),
                touches: vec![Touch {
                    code: BrepDetailCode::SsiCoincident,
                    gap: Some(sep),
                    contact: None,
                }],
                unsupported: false,
                offset: None,
            });
        }
        return Ok(nothing());
    }
    let dd = dot3(d, d);
    let o = scale3(madd3(scale3(cross3(n2, d), c1), cross3(d, n1), c2), 1.0 / dd);
    let r = line_raw(o, unit3(d), win)?;
    Ok(Section {
        raws: vec![r],
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    })
}

fn plane_sphere(pf: &Frame, sf: &Frame, radius: f64, tol: f64) -> Section {
    let n = pf.z;
    let dsg = dot3(sub3(sf.o, pf.o), n);
    let gap = radius - dsg.abs();
    let foot = madd3(sf.o, n, -dsg);
    if gap < -tol {
        return nothing();
    }
    if gap <= tol {
        return touching(Some(gap), foot);
    }
    Section {
        raws: vec![loop_of(circle_in(
            pf,
            foot,
            (gap * (radius + dsg.abs())).sqrt(),
        ))],
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    }
}

fn plane_cylinder(
    pf: &Frame,
    cf: &Frame,
    radius: f64,
    tol: f64,
    win: Option<IntersectionWindow>,
) -> Result<Section, BevelError> {
    let n = pf.z;
    let z = cf.z;
    let o = cf.o;
    let dsg = dot3(sub3(o, pf.o), n);
    let cs = dot3(z, n);
    if len3(cross3(n, z)) <= PAR {
        return Ok(Section {
            raws: vec![loop_of(circle_in(pf, madd3(o, z, -dsg / cs), radius))],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        });
    }
    let g = unit3(madd3(z, n, -cs));
    if cs.abs() <= PAR {
        let gap = radius - dsg.abs();
        let foot = madd3(o, n, -dsg);
        if gap < -tol {
            return Ok(nothing());
        }
        if gap <= tol {
            return Ok(touching(Some(gap), foot));
        }
        let side = scale3(cross3(n, g), (gap * (radius + dsg.abs())).sqrt());
        return pair(
            line_raw(madd3(foot, side, 1.0), g, win),
            line_raw(madd3(foot, side, -1.0), g, win),
        );
    }
    let curve = Curve::Ellipse {
        frame: frame_of(madd3(o, z, -dsg / cs), g, cross3(n, g)),
        a: radius / cs.abs(),
        b: radius,
    };
    Ok(Section {
        raws: vec![loop_of(curve)],
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    })
}

const QUADRATIC_KNOTS: [f64; 6] = [0.0, 0.0, 0.0, 1.0, 1.0, 1.0];

fn conic_arc(pts: [P3; 3], weights: [f64; 3]) -> RawBranch {
    let curve = NurbsCurve {
        degree: 2,
        points: pts.to_vec(),
        weights: Some(weights.to_vec()),
        knots: QUADRATIC_KNOTS.to_vec(),
    };
    RawBranch {
        curve: Curve::Nurbs(curve),
        t0: 0.0,
        t1: 1.0,
        closed: false,
    }
}

fn plane_cone(
    pf: &Frame,
    kf: &Frame,
    radius: f64,
    half_angle: f64,
    tol: f64,
    win: Option<IntersectionWindow>,
) -> Result<Section, BevelError> {
    let z = kf.z;
    let sa = sin(half_angle);
    let c = cos(half_angle);
    let apex = madd3(kf.o, z, (-radius * c) / sa);
    let n = pf.z;
    let e = dot3(sub3(pf.o, apex), n);
    let b = dot3(n, z);
    let a = (1.0 - b * b).max(0.0).sqrt();
    let origin = madd3(apex, n, e);
    if e.abs() <= tol {
        let ratio = if a > PAR { c / a } else { f64::INFINITY };
        if ratio >= 1.0 {
            return Ok(touching(if ratio == 1.0 { Some(0.0) } else { None }, origin));
        }
        let sn = (1.0 - ratio * ratio).sqrt();
        if sn <= tol {
            return Ok(touching(Some(sn), origin));
        }
        let g = unit3(madd3(z, n, -b));
        let m = cross3(n, g);
        return pair(
            line_raw(origin, madd3(scale3(g, ratio), m, sn), win),
            line_raw(origin, madd3(scale3(g, ratio), m, -sn), win),
        );
    }
    if a <= PAR {
        return Ok(Section {
            raws: vec![loop_of(circle_in(
                pf,
                origin,
                (sa.abs() / c) * e.abs(),
            ))],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        });
    }
    let g = unit3(madd3(z, n, -b));
    let m = cross3(n, g);
    let dd = b * b - sa * sa;
    let at = |s: f64, t: f64| -> P3 { madd3(madd3(origin, g, s), m, t) };
    let centre = (a * b * e) / dd;
    if dd > CONIC_BAND {
        let curve = Curve::Ellipse {
            frame: frame_of(at(centre, 0.0), g, m),
            a: ((e * sa).abs() * c) / dd,
            b: (e * sa).abs() / dd.sqrt(),
        };
        return Ok(Section {
            raws: vec![loop_of(curve)],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        });
    }
    let Some(w) = win else {
        return need_window();
    };
    let t0 = dot3(sub3(w.c, origin), m) - w.r;
    let t1 = t0 + 2.0 * w.r;
    if dd >= -CONIC_BAND {
        let al = (c * c) / (2.0 * a * b * e);
        let be = (e * (c * c - b * b)) / (2.0 * a * b);
        let x = |t: f64| -> P3 { at(al * t * t + be, t) };
        let mid = at(al * t0 * t1 + be, (t0 + t1) / 2.0);
        return Ok(Section {
            raws: vec![conic_arc([x(t0), mid, x(t1)], [1.0, 1.0, 1.0])],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        });
    }
    let dm = -dd;
    let ah = ((e * sa).abs() * c) / dm;
    let bh = (e * sa).abs() / dm.sqrt();
    let s0 = t0 / bh;
    let s1 = t1 / bh;
    let c0 = (1.0 + s0 * s0).sqrt();
    let c1 = (1.0 + s1 * s1).sqrt();
    let cd = c1 * c0 - s1 * s0;
    let ch = ((cd + 1.0) / 2.0).sqrt();
    let sh = ((cd - 1.0) / 2.0).max(0.0).sqrt();
    let sm = s0 * ch + c0 * sh;
    let cm = c0 * ch + s0 * sh;
    let arc = |sg: f64| -> RawBranch {
        let map = |x: f64, y: f64| -> P3 {
            at(centre + sg * ah * (cm * x + sm * y), bh * (sm * x + cm * y))
        };
        conic_arc([map(ch, -sh), map(1.0 / ch, 0.0), map(ch, sh)], [1.0, ch, 1.0])
    };
    Ok(Section {
        raws: vec![arc(1.0), arc(-1.0)],
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    })
}

fn derivative<F: Fn(f64) -> P3>(f: &F, t: f64, h: f64) -> P3 {
    let a = f(t + 2.0 * h);
    let b = f(t + h);
    let c = f(t - h);
    let d = f(t - 2.0 * h);
    let k = 1.0 / (12.0 * h);
    [
        (-a[0] + 8.0 * b[0] - 8.0 * c[0] + d[0]) * k,
        (-a[1] + 8.0 * b[1] - 8.0 * c[1] + d[1]) * k,
        (-a[2] + 8.0 * b[2] - 8.0 * c[2] + d[2]) * k,
    ]
}

struct HermitePiece {
    t1: f64,
    ctrl: [P3; 4],
}

fn refine_hermite<F: Fn(f64) -> P3>(
    f: &F,
    a: &Surface,
    b: &Surface,
    eps: f64,
    t0: f64,
    t1: f64,
    depth: usize,
    out: &mut Vec<HermitePiece>,
) {
    let h = (t1 - t0) / 3.0;
    let p0 = f(t0);
    let p3 = f(t1);
    let piece = HermitePiece {
        t1,
        ctrl: [
            p0,
            madd3(p0, derivative(f, t0, FD_STEP), h),
            madd3(p3, derivative(f, t1, FD_STEP), -h),
            p3,
        ],
    };
    let mut strayed = false;
    if depth < CHAIN_DEPTH && out.len() < CHAIN_PIECES {
        let [q0, q1, q2, q3] = piece.ctrl;
        for i in 1..8 {
            let u = (i as f64) / 8.0;
            let w = 1.0 - u;
            let k0 = w * w * w;
            let k1 = 3.0 * w * w * u;
            let k2 = 3.0 * w * u * u;
            let k3 = u * u * u;
            let x: P3 = [
                k0 * q0[0] + k1 * q1[0] + k2 * q2[0] + k3 * q3[0],
                k0 * q0[1] + k1 * q1[1] + k2 * q2[1] + k3 * q3[1],
                k0 * q0[2] + k1 * q1[2] + k2 * q2[2] + k3 * q3[2],
            ];
            let near = surface_inverse(a, x).dist <= eps && surface_inverse(b, x).dist <= eps;
            if !near || len3(sub3(x, f(t0 + u * (piece.t1 - t0)))) > eps {
                strayed = true;
                break;
            }
        }
    }
    if strayed {
        let mid = (t0 + t1) / 2.0;
        refine_hermite(f, a, b, eps, t0, mid, depth + 1, out);
        refine_hermite(f, a, b, eps, mid, t1, depth + 1, out);
    } else {
        out.push(piece);
    }
}

/// A closed cubic Hermite chain through `f` on `[0, 1]`, split in halves until every interior
/// sample of a piece lies within `eps` of both surfaces. One clamped cubic NURBS with interior
/// knots of multiplicity 3.
pub fn hermite_loop<F>(f: F, a: &Surface, b: &Surface, eps: f64) -> RawBranch
where
    F: Fn(f64) -> P3,
{
    let mut out: Vec<HermitePiece> = Vec::with_capacity(CHAIN_START);
    for i in 0..CHAIN_START {
        refine_hermite(
            &f,
            a,
            b,
            eps,
            (i as f64) / (CHAIN_START as f64),
            ((i + 1) as f64) / (CHAIN_START as f64),
            0,
            &mut out,
        );
    }
    let mut points: Vec<P3> = Vec::with_capacity(1 + 3 * out.len());
    points.push(out[0].ctrl[0]);
    let mut knots: Vec<f64> = Vec::with_capacity(4 + 3 * out.len() + 1);
    knots.extend_from_slice(&[0.0, 0.0, 0.0, 0.0]);
    for piece in &out {
        points.push(piece.ctrl[1]);
        points.push(piece.ctrl[2]);
        points.push(piece.ctrl[3]);
        knots.push(piece.t1);
        knots.push(piece.t1);
        knots.push(piece.t1);
    }
    knots.truncate(knots.len() - 3);
    knots.extend_from_slice(&[1.0, 1.0, 1.0, 1.0]);
    let first_pt = points[0];
    if let Some(last) = points.last_mut() {
        *last = first_pt;
    }
    let curve = NurbsCurve {
        degree: 3,
        points,
        weights: None,
        knots,
    };
    RawBranch {
        curve: Curve::Nurbs(curve),
        t0: 0.0,
        t1: 1.0,
        closed: true,
    }
}

#[inline]
fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-4 {
        1.0 - (x * x) / 6.0
    } else {
        sin(x) / x
    }
}

fn plane_torus(p: &Surface, t: &Surface, tol: f64) -> Section {
    let (
        Some(pf),
        Surface::Torus {
            frame: tf,
            major: cap_r,
            minor: r,
        },
    ) = (p.frame(), t)
    else {
        return unsupported();
    };
    let cap_r = *cap_r;
    let r = *r;
    if !(cap_r - r > tol) {
        return unsupported();
    }
    let n = pf.z;
    let z = tf.z;
    let o = tf.o;
    if len3(cross3(n, z)) <= PAR {
        let h = dot3(sub3(pf.o, o), z);
        let gap = r - h.abs();
        let c = madd3(o, z, h);
        if gap < -tol {
            return nothing();
        }
        if gap <= tol {
            return touching(Some(gap), madd3(c, tf.x, cap_r));
        }
        let rho = (gap * (r + h.abs())).sqrt();
        return Section {
            raws: vec![
                loop_of(circle_in(pf, c, cap_r + rho)),
                loop_of(circle_in(pf, c, cap_r - rho)),
            ],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        };
    }
    if dot3(n, z).abs() > PAR {
        return unsupported();
    }
    let ds = dot3(sub3(pf.o, o), n);
    let d = ds.abs();
    let ey = cross3(z, n);
    let base = madd3(o, n, ds);
    if d <= tol / 2.0 {
        let meridian = |sg: f64| -> RawBranch {
            loop_of(Curve::Circle {
                frame: Frame {
                    o: madd3(base, ey, sg * cap_r),
                    x: ey,
                    y: z,
                    z: n,
                },
                radius: r,
            })
        };
        return Section {
            raws: vec![meridian(1.0), meridian(-1.0)],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        };
    }
    if (d - (cap_r - r)).abs() <= tol {
        return touching(Some(d - (cap_r - r)), base);
    }
    if (d - (cap_r + r)).abs() <= tol {
        return touching(Some(d - (cap_r + r)), madd3(base, n, 0.0));
    }
    if d > cap_r + r {
        return nothing();
    }
    let eps = tol / 8.0;
    if d < cap_r - r {
        let lobe = |sg: f64| -> RawBranch {
            hermite_loop(
                |tau| {
                    let v = -PI + TWO_PI * tau;
                    let rho = cap_r + r * cos(v);
                    let y = sg * ((rho - d) * (rho + d)).sqrt();
                    madd3(madd3(base, ey, y), z, r * sin(v))
                },
                p,
                t,
                eps,
            )
        };
        return Section {
            raws: vec![lobe(1.0), lobe(-1.0)],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        };
    }
    let cvm = (d - cap_r) / r;
    let vm = atan2(((1.0 - cvm) * (1.0 + cvm)).max(0.0).sqrt(), cvm);
    let lp = hermite_loop(
        |tau| {
            let phi = -HALF_PI + TWO_PI * tau;
            let v = vm * sin(phi);
            let rho = cap_r + r * cos(v);
            let y = vm
                * cos(phi)
                * ((r * (rho + d) * sinc((vm - v) / 2.0) * sinc((vm + v) / 2.0)) / 2.0).sqrt();
            madd3(madd3(base, ey, y), z, r * sin(v))
        },
        p,
        t,
        eps,
    );
    Section {
        raws: vec![lp],
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    }
}

/// The plane `p` against any quadric or torus `q`; a pair this route does not trace is `unsupported`.
pub fn plane_section(
    p: &Surface,
    q: &Surface,
    tol: f64,
    win: Option<IntersectionWindow>,
) -> Result<Section, BevelError> {
    let Some(pf) = p.frame() else {
        return Ok(unsupported());
    };
    match q {
        Surface::Plane { .. } => plane_plane(p, q, tol, win),
        Surface::Sphere { frame, radius } => Ok(plane_sphere(pf, frame, *radius, tol)),
        Surface::Cylinder { frame, radius } => plane_cylinder(pf, frame, *radius, tol, win),
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => plane_cone(pf, frame, *radius, *half_angle, tol, win),
        Surface::Torus { .. } => Ok(plane_torus(p, q, tol)),
        Surface::Nurbs(_) => Ok(unsupported()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::curves::curve_point;
    use crate::brep::surfaces::{make_frame, surface_inverse};
    use crate::brep::vec::dist3;

    fn world_plane(z: f64) -> Surface {
        Surface::Plane {
            frame: make_frame([0.0, 0.0, z], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        }
    }

    fn verify_on_both(sec: &Section, a: &Surface, b: &Surface, tol: f64) {
        assert!(!sec.unsupported);
        assert!(!sec.raws.is_empty());
        for raw in &sec.raws {
            for i in 0..=64 {
                let t = raw.t0 + (raw.t1 - raw.t0) * (i as f64) / 64.0;
                let pt = curve_point(&raw.curve, t);
                assert!(
                    surface_inverse(a, pt).dist <= tol,
                    "point off a: dist={}",
                    surface_inverse(a, pt).dist
                );
                assert!(
                    surface_inverse(b, pt).dist <= tol,
                    "point off b: dist={}",
                    surface_inverse(b, pt).dist
                );
            }
            if raw.closed {
                assert!(dist3(curve_point(&raw.curve, raw.t0), curve_point(&raw.curve, raw.t1)) <= tol);
            }
        }
    }

    #[test]
    fn plane_plane_transverse_parallel_and_coincident() {
        let p1 = world_plane(0.0);
        let p2 = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], Some([1.0, 0.0, 0.0])),
        };
        // Missing window rejected
        let err = plane_section(&p1, &p2, 1e-6, None).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
        assert!(err.detail_json.contains("\"reason\":\"window\""));

        let win = Some(IntersectionWindow {
            c: [0.0, 0.0, 0.0],
            r: 5.0,
        });
        let sec = plane_section(&p1, &p2, 1e-6, win).unwrap();
        assert_eq!(sec.raws.len(), 1);
        assert!(!sec.raws[0].closed);
        verify_on_both(&sec, &p1, &p2, 1e-9);

        // Parallel separated
        let p3 = world_plane(2.0);
        let sec_par = plane_section(&p1, &p3, 1e-6, win).unwrap();
        assert!(sec_par.raws.is_empty() && sec_par.touches.is_empty());

        // Coincident
        let p4 = world_plane(1e-8);
        let sec_coin = plane_section(&p1, &p4, 1e-6, win).unwrap();
        assert!(sec_coin.raws.is_empty());
        assert_eq!(sec_coin.touches.len(), 1);
        assert_eq!(sec_coin.touches[0].code, BrepDetailCode::SsiCoincident);
    }

    #[test]
    fn plane_sphere_circle_tangent_and_miss() {
        let s = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 5.0,
        };
        let sec = plane_section(&world_plane(3.0), &s, 1e-6, None).unwrap();
        assert_eq!(sec.raws.len(), 1);
        match &sec.raws[0].curve {
            Curve::Circle { radius, .. } => assert!((*radius - 4.0).abs() < 1e-12),
            other => panic!("expected circle, got {other:?}"),
        }
        verify_on_both(&sec, &world_plane(3.0), &s, 1e-9);

        let tan = plane_section(&world_plane(5.0), &s, 1e-6, None).unwrap();
        assert!(tan.raws.is_empty());
        assert_eq!(tan.touches[0].code, BrepDetailCode::SsiTangent);

        let miss = plane_section(&world_plane(6.0), &s, 1e-6, None).unwrap();
        assert!(miss.raws.is_empty() && miss.touches.is_empty());
    }

    #[test]
    fn plane_cylinder_circle_ellipse_and_parallel_lines() {
        let cyl = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let win = Some(IntersectionWindow {
            c: [0.0, 0.0, 0.0],
            r: 5.0,
        });

        // Perpendicular -> circle
        let p_perp = world_plane(1.5);
        let sec_circ = plane_section(&p_perp, &cyl, 1e-6, win).unwrap();
        assert!(matches!(sec_circ.raws[0].curve, Curve::Circle { .. }));
        verify_on_both(&sec_circ, &p_perp, &cyl, 1e-9);

        // Oblique -> ellipse
        let p_ob = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.6, 0.8], Some([1.0, 0.0, 0.0])),
        };
        let sec_el = plane_section(&p_ob, &cyl, 1e-6, win).unwrap();
        match &sec_el.raws[0].curve {
            Curve::Ellipse { a, b, .. } => {
                assert!((*a - 2.5).abs() < 1e-12);
                assert!((*b - 2.0).abs() < 1e-12);
            }
            other => panic!("expected ellipse, got {other:?}"),
        }
        verify_on_both(&sec_el, &p_ob, &cyl, 1e-9);

        // Parallel to axis -> two lines
        let p_par = Surface::Plane {
            frame: make_frame([1.0, 0.0, 0.0], [1.0, 0.0, 0.0], Some([0.0, 1.0, 0.0])),
        };
        let sec_lines = plane_section(&p_par, &cyl, 1e-6, win).unwrap();
        assert_eq!(sec_lines.raws.len(), 2);
        verify_on_both(&sec_lines, &p_par, &cyl, 1e-9);

        // Tangent to cylinder
        let p_tan = Surface::Plane {
            frame: make_frame([2.0, 0.0, 0.0], [1.0, 0.0, 0.0], Some([0.0, 1.0, 0.0])),
        };
        let sec_tan = plane_section(&p_tan, &cyl, 1e-6, win).unwrap();
        assert_eq!(sec_tan.touches[0].code, BrepDetailCode::SsiTangent);
    }

    #[test]
    fn plane_cone_circle_ellipse_parabola_hyperbola_and_apex_lines() {
        let ha = PI / 6.0; // 30 degrees, sin = 0.5, cos = sqrt(3)/2
        let cone = Surface::Cone {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
            half_angle: ha,
        };
        let win = Some(IntersectionWindow {
            c: [0.0, 0.0, 1.0],
            r: 3.0,
        });

        // Circle
        let p_circ = world_plane(1.0);
        let s_circ = plane_section(&p_circ, &cone, 1e-6, win).unwrap();
        assert!(matches!(s_circ.raws[0].curve, Curve::Circle { .. }));
        verify_on_both(&s_circ, &p_circ, &cone, 1e-9);

        // Ellipse (angle of normal to z < 60 deg, i.e. |b| > sin(30)=0.5)
        let p_el = Surface::Plane {
            frame: make_frame([0.0, 0.0, 1.0], [0.0, 0.2, 0.9797958971132712], None),
        };
        let s_el = plane_section(&p_el, &cone, 1e-6, win).unwrap();
        assert!(matches!(s_el.raws[0].curve, Curve::Ellipse { .. }));
        verify_on_both(&s_el, &p_el, &cone, 1e-9);

        // Parabola (|b| == sin(ha) == 0.5)
        let p_para = Surface::Plane {
            frame: make_frame([0.0, 0.0, 1.0], [0.0, cos(ha), sin(ha)], None),
        };
        let s_para = plane_section(&p_para, &cone, 1e-6, win).unwrap();
        assert_eq!(s_para.raws.len(), 1);
        assert!(matches!(s_para.raws[0].curve, Curve::Nurbs(_)));
        verify_on_both(&s_para, &p_para, &cone, 1e-9);

        // Hyperbola (|b| < sin(ha), e.g. parallel to z axis)
        let p_hyp = Surface::Plane {
            frame: make_frame([1.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
        };
        let s_hyp = plane_section(&p_hyp, &cone, 1e-6, win).unwrap();
        assert_eq!(s_hyp.raws.len(), 2);
        verify_on_both(&s_hyp, &p_hyp, &cone, 1e-9);

        // Through apex with two generatrices
        let apex_z = -cos(ha) / sin(ha);
        let p_apex = Surface::Plane {
            frame: make_frame([0.0, 0.0, apex_z], [1.0, 0.0, 0.0], None),
        };
        let s_apex = plane_section(&p_apex, &cone, 1e-6, win).unwrap();
        assert_eq!(s_apex.raws.len(), 2);
        verify_on_both(&s_apex, &p_apex, &cone, 1e-9);
    }

    #[test]
    fn plane_torus_horizontal_meridian_two_lobes_and_single_loop() {
        let torus = Surface::Torus {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            major: 3.0,
            minor: 1.0,
        };
        let tol = 1e-6;

        // Horizontal plane -> 2 concentric circles
        let p_hor = world_plane(0.5);
        let s_hor = plane_section(&p_hor, &torus, tol, None).unwrap();
        assert_eq!(s_hor.raws.len(), 2);
        verify_on_both(&s_hor, &p_hor, &torus, tol);

        // Meridian plane through axis -> 2 circles
        let p_mer = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
        };
        let s_mer = plane_section(&p_mer, &torus, tol, None).unwrap();
        assert_eq!(s_mer.raws.len(), 2);
        verify_on_both(&s_mer, &p_mer, &torus, tol);

        // Vertical offset plane d < R - r -> 2 Cassini-like Hermite lobes
        let p_two = Surface::Plane {
            frame: make_frame([1.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
        };
        let s_two = plane_section(&p_two, &torus, tol, None).unwrap();
        assert_eq!(s_two.raws.len(), 2);
        verify_on_both(&s_two, &p_two, &torus, tol);

        // Vertical offset plane R - r < d < R + r -> 1 Hermite loop
        let p_one = Surface::Plane {
            frame: make_frame([3.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
        };
        let s_one = plane_section(&p_one, &torus, tol, None).unwrap();
        assert_eq!(s_one.raws.len(), 1);
        verify_on_both(&s_one, &p_one, &torus, tol);

        // Tangent at inner waist d = R - r
        let p_waist = Surface::Plane {
            frame: make_frame([2.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
        };
        let s_waist = plane_section(&p_waist, &torus, tol, None).unwrap();
        assert_eq!(s_waist.touches[0].code, BrepDetailCode::SsiTangent);

        // Oblique plane -> unsupported
        let p_obl = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.6, 0.8], None),
        };
        let s_obl = plane_section(&p_obl, &torus, tol, None).unwrap();
        assert!(s_obl.unsupported);
    }
}
