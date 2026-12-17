//! Quadric-quadric and torus surface intersection sections (coaxial pairs, parallel cylinders,
//! perpendicular cylinders, and sphere-cylinder), matching `@forgeax/engine-modeling`'s
//! `src/brep/intersect-quadric.ts`.

use crate::brep::intersect_plane::{
    hermite_loop, line_raw, loop_of, nothing, touching, unsupported, IntersectionWindow, RawBranch,
    Section, Touch, PAR,
};
use crate::brep::surfaces::make_frame;
use crate::brep::types::{BrepDetailCode, Curve, Frame, Surface};
use crate::brep::vec::{
    add3, cross3, dot3, len3, madd3, scale3, sub3, unit3, HALF_PI, P3, TWO_PI,
};
use crate::dmath::{atan2, cos, hypot2, sin};
use crate::ops::bevel_full::BevelError;

const COAXIAL_SHARE: f64 = 0.5;
const ARC_SAMPLES: usize = 64;

#[derive(Clone, Copy)]
struct Axis {
    o: P3,
    z: P3,
}

#[inline]
fn rank(s: &Surface) -> Option<u8> {
    match s {
        Surface::Sphere { .. } => Some(0),
        Surface::Cylinder { .. } => Some(1),
        Surface::Cone { .. } => Some(2),
        Surface::Torus { .. } => Some(3),
        Surface::Plane { .. } | Surface::Nurbs(_) => None,
    }
}

#[inline]
fn sgn(x: f64) -> f64 {
    if x < 0.0 {
        -1.0
    } else {
        1.0
    }
}

#[inline]
fn acos_c(c: f64) -> f64 {
    let k = c.clamp(-1.0, 1.0);
    atan2(((1.0 - k) * (1.0 + k)).max(0.0).sqrt(), k)
}

#[inline]
fn is_sphere(s: &Surface) -> bool {
    matches!(s, Surface::Sphere { .. })
}

/// The axis every revolved surface shares, or `None` when the pair is not coaxial within tolerance.
fn shared_axis(p: &Surface, q: &Surface, tol: f64) -> Option<Axis> {
    let pf = p.frame()?;
    let qf = q.frame()?;
    let axis = if !is_sphere(p) {
        Axis { o: pf.o, z: pf.z }
    } else if !is_sphere(q) {
        Axis { o: qf.o, z: qf.z }
    } else {
        let sep = sub3(qf.o, pf.o);
        Axis {
            o: pf.o,
            z: if len3(sep) > PAR { unit3(sep) } else { pf.z },
        }
    };
    let reach = tol * COAXIAL_SHARE;
    for s in [p, q] {
        let sf = s.frame()?;
        let off = len3(cross3(sub3(sf.o, axis.o), axis.z));
        if off > reach {
            return None;
        }
        if !is_sphere(s) && len3(cross3(sf.z, axis.z)) > PAR {
            return None;
        }
    }
    Some(axis)
}

#[derive(Clone, Copy)]
enum Prim {
    Line { a: f64, b: f64, c: f64 },
    Circ { w: f64, r0: f64, rad: f64 },
}

#[derive(Clone, Copy)]
struct Hit {
    w: f64,
    rho: f64,
}

#[derive(Clone, Copy)]
struct TanHit {
    w: f64,
    rho: f64,
    gap: f64,
}

#[derive(Default)]
struct Meet {
    hits: Vec<Hit>,
    tans: Vec<TanHit>,
    coincident: Vec<f64>,
}

/// The half-plane profile `(w, rho)`, `rho >= 0`, of a surface of revolution about `axis`.
fn profile(s: &Surface, axis: Axis) -> Vec<Prim> {
    let Some(sf) = s.frame() else {
        return Vec::new();
    };
    let w0 = dot3(sub3(sf.o, axis.o), axis.z);
    match s {
        Surface::Sphere { radius, .. } => vec![Prim::Circ {
            w: w0,
            r0: 0.0,
            rad: *radius,
        }],
        Surface::Torus { major, minor, .. } => vec![Prim::Circ {
            w: w0,
            r0: *major,
            rad: *minor,
        }],
        Surface::Cylinder { radius, .. } => vec![Prim::Line {
            a: 0.0,
            b: 1.0,
            c: *radius,
        }],
        Surface::Cone {
            radius,
            half_angle,
            ..
        } => {
            let k = (sin(*half_angle) / cos(*half_angle)) * sgn(dot3(sf.z, axis.z));
            let n = (1.0 + k * k).sqrt();
            vec![
                Prim::Line {
                    a: -k / n,
                    b: 1.0 / n,
                    c: (*radius - k * w0) / n,
                },
                Prim::Line {
                    a: k / n,
                    b: 1.0 / n,
                    c: (k * w0 - *radius) / n,
                },
            ]
        }
        Surface::Plane { .. } | Surface::Nurbs(_) => Vec::new(),
    }
}

fn line_line(
    la: f64,
    lb: f64,
    lc: f64,
    ma: f64,
    mb: f64,
    mc: f64,
    tol: f64,
    out: &mut Meet,
) {
    let cross = la * mb - ma * lb;
    if cross.abs() <= PAR {
        let s = sgn(la * ma + lb * mb);
        let off = (lc - s * mc).abs();
        if off <= tol {
            out.coincident.push(off);
        }
        return;
    }
    out.hits.push(Hit {
        w: (lc * mb - mc * lb) / cross,
        rho: (la * mc - ma * lc) / cross,
    });
}

fn line_circle(la: f64, lb: f64, lc: f64, cw: f64, cr0: f64, crad: f64, tol: f64, out: &mut Meet) {
    let dist = la * cw + lb * cr0 - lc;
    let gap = dist.abs() - crad;
    if gap > tol {
        return;
    }
    let foot_w = cw - dist * la;
    let foot_rho = cr0 - dist * lb;
    if gap >= -tol {
        out.tans.push(TanHit {
            w: foot_w,
            rho: foot_rho,
            gap,
        });
        return;
    }
    let h = ((crad - dist.abs()) * (crad + dist.abs())).sqrt();
    out.hits.push(Hit {
        w: foot_w - lb * h,
        rho: foot_rho + la * h,
    });
    out.hits.push(Hit {
        w: foot_w + lb * h,
        rho: foot_rho - la * h,
    });
}

fn circle_circle(
    cw: f64,
    cr0: f64,
    crad: f64,
    ew: f64,
    er0: f64,
    erad: f64,
    tol: f64,
    out: &mut Meet,
) {
    let dw = ew - cw;
    let dr = er0 - cr0;
    let d = hypot2(dw, dr);
    if d <= PAR {
        let off = (crad - erad).abs();
        if off <= tol {
            out.coincident.push(off);
        }
        return;
    }
    let ext = d - (crad + erad);
    let inner = d - (crad - erad).abs();
    let x = (d * d + crad * crad - erad * erad) / (2.0 * d);
    let ux = dw / d;
    let uy = dr / d;
    let base_w = cw + ux * x;
    let base_rho = cr0 + uy * x;
    let near = if ext.abs() <= inner.abs() { ext } else { inner };
    if near.abs() <= tol {
        out.tans.push(TanHit {
            w: base_w,
            rho: base_rho,
            gap: near,
        });
        return;
    }
    if ext > 0.0 || inner < 0.0 {
        return;
    }
    let h = ((crad - x) * (crad + x)).max(0.0).sqrt();
    out.hits.push(Hit {
        w: base_w - uy * h,
        rho: base_rho + ux * h,
    });
    out.hits.push(Hit {
        w: base_w + uy * h,
        rho: base_rho - ux * h,
    });
}

fn meet(p: Prim, q: Prim, tol: f64, out: &mut Meet) {
    match (p, q) {
        (
            Prim::Line {
                a: la,
                b: lb,
                c: lc,
            },
            Prim::Line {
                a: ma,
                b: mb,
                c: mc,
            },
        ) => line_line(la, lb, lc, ma, mb, mc, tol, out),
        (
            Prim::Line {
                a: la,
                b: lb,
                c: lc,
            },
            Prim::Circ { w, r0, rad },
        ) => line_circle(la, lb, lc, w, r0, rad, tol, out),
        (
            Prim::Circ { w, r0, rad },
            Prim::Line {
                a: la,
                b: lb,
                c: lc,
            },
        ) => line_circle(la, lb, lc, w, r0, rad, tol, out),
        (
            Prim::Circ {
                w: cw,
                r0: cr0,
                rad: crad,
            },
            Prim::Circ {
                w: ew,
                r0: er0,
                rad: erad,
            },
        ) => circle_circle(cw, cr0, crad, ew, er0, erad, tol, out),
    }
}

fn axis_offset(p: &Surface, q: &Surface, axis: Axis) -> f64 {
    let gap = |s: &Surface| -> f64 {
        let Some(sf) = s.frame() else {
            return 0.0;
        };
        len3(cross3(sub3(sf.o, axis.o), axis.z))
    };
    gap(p).max(gap(q))
}

fn with_offset(mut section: Section, offset: f64) -> Section {
    if offset > PAR {
        section.offset = Some(offset);
    }
    section
}

/// Coaxial pairs: the profile curves meet in points; each point with `rho > 0` is a circle about the axis.
fn coaxial(p: &Surface, q: &Surface, axis: Axis, tol: f64) -> Section {
    let mut out = Meet::default();
    let prof_p = profile(p, axis);
    let prof_q = profile(q, axis);
    for &a in &prof_p {
        for &b in &prof_q {
            meet(a, b, tol, &mut out);
        }
    }
    let hint = if !is_sphere(p) {
        p.frame().expect("quadric frame").x
    } else if !is_sphere(q) {
        q.frame().expect("quadric frame").x
    } else {
        p.frame().expect("quadric frame").x
    };
    let at = |w: f64| -> P3 { madd3(axis.o, axis.z, w) };
    let rim = |w: f64, rho: f64| -> P3 {
        let f = make_frame(at(w), axis.z, Some(hint));
        madd3(f.o, f.x, rho)
    };
    let mut positive_hits: Vec<Hit> = out.hits.iter().copied().filter(|h| h.rho > tol).collect();
    positive_hits.sort_by(|a, b| {
        a.w.total_cmp(&b.w).then_with(|| a.rho.total_cmp(&b.rho))
    });
    let rings: Vec<RawBranch> = positive_hits
        .into_iter()
        .map(|h| {
            loop_of(Curve::Circle {
                frame: make_frame(at(h.w), axis.z, Some(hint)),
                radius: h.rho,
            })
        })
        .collect();

    let mut touches: Vec<Touch> = Vec::new();
    if !out.coincident.is_empty() {
        let gap = out
            .coincident
            .iter()
            .copied()
            .fold(f64::INFINITY, f64::min);
        touches.push(Touch {
            code: BrepDetailCode::SsiCoincident,
            gap: Some(gap),
            contact: None,
        });
    }
    let mut seen: Vec<f64> = Vec::new();
    let mut push_touch = |w: f64, gap: f64, contact: P3| {
        if seen.iter().any(|&x| (x - w).abs() <= tol) {
            return;
        }
        seen.push(w);
        touches.push(Touch {
            code: BrepDetailCode::SsiTangent,
            gap: Some(gap),
            contact: Some(contact),
        });
    };
    for h in out.hits.iter().filter(|x| x.rho.abs() <= tol) {
        push_touch(h.w, 0.0, at(h.w));
    }
    for t in out.tans.iter().filter(|x| x.rho >= -tol) {
        push_touch(t.w, t.gap, rim(t.w, t.rho.max(0.0)));
    }
    Section {
        raws: rings,
        touches,
        unsupported: false,
        offset: None,
    }
}

fn parallel_cylinders(
    pf: &Frame,
    pr: f64,
    qf: &Frame,
    qr: f64,
    tol: f64,
    win: Option<IntersectionWindow>,
) -> Result<Section, BevelError> {
    let z = pf.z;
    let off = sub3(qf.o, pf.o);
    let dv = madd3(off, z, -dot3(off, z));
    let d = len3(dv);
    let ex = scale3(dv, 1.0 / d);
    let ey = cross3(z, ex);
    let ext = d - (pr + qr);
    let inner = d - (pr - qr).abs();
    let near = if ext.abs() <= inner.abs() { ext } else { inner };
    if near.abs() <= tol {
        let way = if ext.abs() <= inner.abs() || pr >= qr {
            1.0
        } else {
            -1.0
        };
        return Ok(touching(Some(near), madd3(pf.o, ex, way * pr)));
    }
    if ext > 0.0 || inner < 0.0 {
        return Ok(nothing());
    }
    let x = (d * d + pr * pr - qr * qr) / (2.0 * d);
    let y = ((pr - x) * (pr + x)).sqrt();
    let a = line_raw(add3(madd3(pf.o, ex, x), scale3(ey, y)), z, win)?;
    let b = line_raw(madd3(madd3(pf.o, ex, x), ey, -y), z, win)?;
    Ok(Section {
        raws: vec![a, b],
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    })
}

struct Graph<G> {
    o: P3,
    x: P3,
    y: P3,
    z: P3,
    r: f64,
    z0: f64,
    g: G,
    lo: f64,
    hi: f64,
    d: f64,
    ra: f64,
    rb: f64,
}

#[inline]
fn on_base<G>(m: &Graph<G>, theta: f64, z: f64) -> P3 {
    let c = madd3(m.o, m.x, m.r * cos(theta));
    madd3(madd3(c, m.y, m.r * sin(theta)), m.z, z)
}

/// Two surfaces over a base cylinder: `z = z0 +- sqrt(g(theta))`.
fn graph_section<G: Fn(f64) -> f64>(
    m: &Graph<G>,
    a: &Surface,
    b: &Surface,
    tol: f64,
) -> Section {
    let ext = m.d - (m.ra + m.rb);
    let inner = m.d - (m.ra - m.rb).abs();
    if ext.abs().min(inner.abs()) <= tol {
        return unsupported();
    }
    let lo = m.lo;
    let hi = m.hi;
    if hi <= -1.0 || lo >= 1.0 {
        return nothing();
    }
    let eps = tol / 8.0;
    let sheet = |s: f64| -> RawBranch {
        hermite_loop(
            |tau| {
                let th = TWO_PI * tau;
                on_base(m, th, m.z0 + s * (m.g)(th).max(0.0).sqrt())
            },
            a,
            b,
            eps,
        )
    };
    if lo < -1.0 && hi > 1.0 {
        return Section {
            raws: vec![sheet(1.0), sheet(-1.0)],
            touches: Vec::new(),
            unsupported: false,
            offset: None,
        };
    }
    let arcs: Vec<(f64, f64)> = if lo >= -1.0 && hi > 1.0 {
        vec![(-acos_c(lo), acos_c(lo))]
    } else if lo < -1.0 {
        vec![(acos_c(hi), TWO_PI - acos_c(hi))]
    } else {
        vec![
            (acos_c(hi), acos_c(lo)),
            (-acos_c(lo), -acos_c(hi)),
        ]
    };
    for &(t0, t1) in &arcs {
        if m.r * (t1 - t0) <= tol {
            return unsupported();
        }
        let mut top = 0.0_f64;
        for i in 0..=ARC_SAMPLES {
            let v = (m.g)(t0 + ((t1 - t0) * (i as f64)) / (ARC_SAMPLES as f64));
            if v > top {
                top = v;
            }
        }
        if top.sqrt() <= tol {
            return unsupported();
        }
    }
    let raws = arcs
        .into_iter()
        .map(|(t0, t1)| {
            let mid = (t0 + t1) / 2.0;
            let half = (t1 - t0) / 2.0;
            hermite_loop(
                |tau| {
                    let phi = -HALF_PI + TWO_PI * tau;
                    let th = mid + half * sin(phi);
                    on_base(m, th, m.z0 + sgn(cos(phi)) * (m.g)(th).max(0.0).sqrt())
                },
                a,
                b,
                eps,
            )
        })
        .collect();
    Section {
        raws,
        touches: Vec::new(),
        unsupported: false,
        offset: None,
    }
}

fn sphere_cylinder(s: &Surface, c: &Surface, tol: f64) -> Section {
    let (
        Surface::Sphere {
            frame: sf,
            radius: cap_r,
        },
        Surface::Cylinder {
            frame: cf,
            radius: r,
        },
    ) = (s, c)
    else {
        return unsupported();
    };
    let cap_r = *cap_r;
    let r = *r;
    let rel = sub3(sf.o, cf.o);
    let h = dot3(rel, cf.z);
    let perp = madd3(rel, cf.z, -h);
    let e = len3(perp);
    let x = scale3(perp, 1.0 / e);
    let graph = Graph {
        o: cf.o,
        x,
        y: cross3(cf.z, x),
        z: cf.z,
        r,
        z0: h,
        g: |th| cap_r * cap_r - r * r - e * e + 2.0 * e * r * cos(th),
        lo: (r * r + e * e - cap_r * cap_r) / (2.0 * e * r),
        hi: f64::INFINITY,
        d: cap_r,
        ra: e,
        rb: r,
    };
    graph_section(&graph, s, c, tol)
}

fn perpendicular_cylinders(p: &Surface, q: &Surface, tol: f64) -> Section {
    let (
        Surface::Cylinder {
            frame: pf,
            radius: r1,
        },
        Surface::Cylinder {
            frame: qf,
            radius: r2,
        },
    ) = (p, q)
    else {
        return unsupported();
    };
    let r1 = *r1;
    let r2 = *r2;
    let rel = sub3(qf.o, pf.o);
    let y = qf.z;
    let mut x = cross3(y, pf.z);
    let mut px = dot3(rel, x);
    if px < 0.0 {
        x = scale3(x, -1.0);
        px = -px;
    }
    if px <= tol && (r1 - r2).abs() <= tol {
        return touching(Some(r1 - r2), madd3(pf.o, x, r1));
    }
    let graph = Graph {
        o: pf.o,
        x,
        y,
        z: pf.z,
        r: r1,
        z0: dot3(rel, pf.z),
        g: |th| {
            let u = r1 * cos(th) - px;
            (r2 - u) * (r2 + u)
        },
        lo: (px - r2) / r1,
        hi: (px + r2) / r1,
        d: px,
        ra: r1,
        rb: r2,
    };
    graph_section(&graph, p, q, tol)
}

/// Two quadrics or tori with no plane. Supported: coaxial pairs (circles), cylinders with parallel
/// axes (lines), a sphere against an off-axis cylinder, and cylinders with perpendicular axes
/// (closed loops). Every other position is unsupported.
pub fn quadric_section(
    a: &Surface,
    b: &Surface,
    tol: f64,
    win: Option<IntersectionWindow>,
) -> Result<Section, BevelError> {
    let (Some(ra), Some(rb)) = (rank(a), rank(b)) else {
        return Ok(unsupported());
    };
    let (p, q) = if rb < ra { (b, a) } else { (a, b) };
    if matches!(p, Surface::Torus { major, minor, .. } if *major - *minor <= tol)
        || matches!(q, Surface::Torus { major, minor, .. } if *major - *minor <= tol)
    {
        return Ok(unsupported());
    }
    if let Some(axis) = shared_axis(p, q, tol) {
        return Ok(with_offset(coaxial(p, q, axis, tol), axis_offset(p, q, axis)));
    }
    if let (
        Surface::Cylinder {
            frame: pf,
            radius: pr,
        },
        Surface::Cylinder {
            frame: qf,
            radius: qr,
        },
    ) = (p, q)
    {
        let turn = len3(cross3(pf.z, qf.z));
        if turn <= PAR {
            return parallel_cylinders(pf, *pr, qf, *qr, tol, win);
        }
        if dot3(pf.z, qf.z).abs() <= PAR {
            return Ok(perpendicular_cylinders(p, q, tol));
        }
        return Ok(unsupported());
    }
    if matches!(p, Surface::Sphere { .. }) && matches!(q, Surface::Cylinder { .. }) {
        return Ok(sphere_cylinder(p, q, tol));
    }
    Ok(unsupported())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::curves::curve_point;
    use crate::brep::surfaces::surface_inverse;
    use crate::brep::vec::{dist3, PI};

    fn verify_on_both(sec: &Section, a: &Surface, b: &Surface, tol: f64) {
        assert!(!sec.unsupported);
        assert!(!sec.raws.is_empty());
        for raw in &sec.raws {
            for i in 0..=64 {
                let t = raw.t0 + (raw.t1 - raw.t0) * (i as f64) / 64.0;
                let pt = curve_point(&raw.curve, t);
                assert!(
                    surface_inverse(a, pt).dist <= tol,
                    "point off a: {}",
                    surface_inverse(a, pt).dist
                );
                assert!(
                    surface_inverse(b, pt).dist <= tol,
                    "point off b: {}",
                    surface_inverse(b, pt).dist
                );
            }
            if raw.closed {
                assert!(
                    dist3(curve_point(&raw.curve, raw.t0), curve_point(&raw.curve, raw.t1)) <= tol
                );
            }
        }
    }

    #[test]
    fn sphere_sphere_circle_tangent_and_coincident() {
        let s1 = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 5.0,
        };
        let s2 = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 6.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 5.0,
        };
        let sec = quadric_section(&s1, &s2, 1e-6, None).unwrap();
        assert_eq!(sec.raws.len(), 1);
        match &sec.raws[0].curve {
            Curve::Circle { radius, frame } => {
                assert!((*radius - 4.0).abs() < 1e-12);
                assert!((frame.o[2] - 3.0).abs() < 1e-12);
            }
            other => panic!("expected circle, got {other:?}"),
        }
        verify_on_both(&sec, &s1, &s2, 1e-9);

        // External tangency
        let s3 = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 10.0], [0.0, 0.0, 1.0], None),
            radius: 5.0,
        };
        let tan = quadric_section(&s1, &s3, 1e-6, None).unwrap();
        assert!(tan.raws.is_empty());
        assert_eq!(tan.touches[0].code, BrepDetailCode::SsiTangent);

        // Coincident spheres
        let coin = quadric_section(&s1, &s1, 1e-6, None).unwrap();
        assert!(coin.raws.is_empty());
        assert_eq!(coin.touches[0].code, BrepDetailCode::SsiCoincident);
    }

    #[test]
    fn coaxial_cylinder_cone_and_torus() {
        let z = make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let cyl = Surface::Cylinder { frame: z, radius: 2.0 };
        let cone = Surface::Cone {
            frame: z,
            radius: 1.0,
            half_angle: PI / 4.0,
        };
        let sec = quadric_section(&cyl, &cone, 1e-6, None).unwrap();
        assert_eq!(sec.raws.len(), 2);
        verify_on_both(&sec, &cyl, &cone, 1e-9);

        let torus = Surface::Torus {
            frame: z,
            major: 3.0,
            minor: 1.5,
        };
        let sec_tc = quadric_section(&cyl, &torus, 1e-6, None).unwrap();
        assert_eq!(sec_tc.raws.len(), 2);
        verify_on_both(&sec_tc, &cyl, &torus, 1e-9);
    }

    #[test]
    fn parallel_and_perpendicular_cylinders() {
        let win = Some(IntersectionWindow {
            c: [0.0, 0.0, 0.0],
            r: 5.0,
        });
        let c1 = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let c2 = Surface::Cylinder {
            frame: make_frame([2.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let sec_par = quadric_section(&c1, &c2, 1e-6, win).unwrap();
        assert_eq!(sec_par.raws.len(), 2);
        verify_on_both(&sec_par, &c1, &c2, 1e-9);

        // Tangent parallel cylinders
        let c_tan = Surface::Cylinder {
            frame: make_frame([4.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 2.0,
        };
        let tan = quadric_section(&c1, &c_tan, 1e-6, win).unwrap();
        assert_eq!(tan.touches[0].code, BrepDetailCode::SsiTangent);

        // Perpendicular cylinders: small passes through large -> 2 closed loops
        let c_small = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 1.0,
        };
        let c_large = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
            radius: 2.5,
        };
        let sec_perp = quadric_section(&c_small, &c_large, 1e-6, None).unwrap();
        assert_eq!(sec_perp.raws.len(), 2);
        verify_on_both(&sec_perp, &c_small, &c_large, 1e-6);

        // Equal radii perpendicular cylinders with 0 offset -> tangent
        let c_eq = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
            radius: 2.0,
        };
        let sec_eq = quadric_section(&c1, &c_eq, 1e-6, None).unwrap();
        assert_eq!(sec_eq.touches[0].code, BrepDetailCode::SsiTangent);

        // Skew non-perpendicular cylinders -> unsupported
        let c_skew = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.6, 0.8], None),
            radius: 1.5,
        };
        let sec_skew = quadric_section(&c1, &c_skew, 1e-6, None).unwrap();
        assert!(sec_skew.unsupported);
    }

    #[test]
    fn off_axis_sphere_cylinder_two_loops_and_single_loop() {
        let cyl = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
        };
        // Sphere encloses cylinder -> 2 loops
        let sp_big = Surface::Sphere {
            frame: make_frame([0.5, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 3.0,
        };
        let sec2 = quadric_section(&sp_big, &cyl, 1e-6, None).unwrap();
        assert_eq!(sec2.raws.len(), 2);
        verify_on_both(&sec2, &sp_big, &cyl, 1e-6);

        // Sphere partially intersects cylinder -> 1 loop
        let sp_side = Surface::Sphere {
            frame: make_frame([2.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 2.0,
        };
        let sec1 = quadric_section(&cyl, &sp_side, 1e-6, None).unwrap();
        assert_eq!(sec1.raws.len(), 1);
        verify_on_both(&sec1, &cyl, &sp_side, 1e-6);

        // Near-coaxial offset within tol * 0.5 sets section.offset
        let c_a = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let sp_near = Surface::Sphere {
            frame: make_frame([1e-5, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 3.0,
        };
        let sec_near = quadric_section(&c_a, &sp_near, 1e-4, None).unwrap();
        assert_eq!(sec_near.raws.len(), 2);
        assert!(sec_near.offset.is_some_and(|off| (off - 1e-5).abs() < 1e-12));

        // Offset perpendicular cylinders (px = 1.5, r1 = 2.0, r2 = 1.0 -> lo = 0.25, hi = 1.25 -> 1 loop)
        let p_cyl = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 2.0,
        };
        let q_cyl = Surface::Cylinder {
            frame: make_frame([0.0, 1.5, 0.0], [1.0, 0.0, 0.0], None),
            radius: 1.0,
        };
        let sec_off_perp = quadric_section(&p_cyl, &q_cyl, 1e-6, None).unwrap();
        assert_eq!(sec_off_perp.raws.len(), 1);
        verify_on_both(&sec_off_perp, &p_cyl, &q_cyl, 1e-6);
    }
}
