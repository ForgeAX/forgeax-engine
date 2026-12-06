//! NURBS and analytic face wrappers (seams, C0 kink lines, signed 1-Lipschitz implicit functions),
//! matching `src/brep/ssi/side.ts`.

use crate::brep::ssi::types::ParamBox;
use crate::brep::surfaces::surface_inverse;
use crate::brep::types::{Frame, Surface};
use crate::brep::vec::{cross3, dist3, dot3, len3, scale3, sub3, HALF_PI, P2, P3, TWO_PI};
use crate::dmath::{cos, hypot2, hypot3, sin};
use crate::nurbs::basis::surface_domain as nurbs_domain;
use crate::nurbs::eval::{surface_derivatives, surface_point};
use crate::nurbs::types::NurbsSurface;

const SEAM_SAMPLES: usize = 7;
const KINK_SAMPLES: usize = 5;
const KINK_SINE: f64 = 1e-6;

/// Point and first partials of a parametric face at one `(u, v)`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Jet {
    pub p: P3,
    pub du: P3,
    pub dv: P3,
}

/// Interior knot line or boundary exit on one parametric direction (`dir == 0` is `u`, `dir == 1` is `v`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SideKink {
    pub dir: usize,
    pub value: f64,
}

/// A NURBS face marched in unwrapped parameters: a closed direction (the two parameter ends are one
/// seam in space and the face spans the whole domain) has a period and no boundary there.
#[derive(Debug, Clone)]
pub struct NurbsSide {
    pub surface: NurbsSurface,
    pub box_: ParamBox,
    pub period: [f64; 2],
    /// Interior knot lines inside the box where the surface normal jumps: `dir == 0` is a `u = value` line.
    pub kinks: Vec<SideKink>,
    eps_u: f64,
    eps_v: f64,
}

#[inline]
fn wrap_into(x: f64, lo: f64, period: f64) -> f64 {
    if period == 0.0 {
        return x;
    }
    let k = ((x - lo) / period).floor();
    x - k * period
}

/// Scale of the control net: the largest coordinate magnitude, at least `1.0`.
fn net_scale(s: &NurbsSurface) -> f64 {
    let mut m = 1.0_f64;
    for &p in &s.points {
        m = m.max(p[0].abs()).max(p[1].abs()).max(p[2].abs());
    }
    m
}

fn seam_period(s: &NurbsSurface, box_: ParamBox, dir: usize) -> f64 {
    let ((u0, u1), (v0, v1)) = nurbs_domain(s);
    let full = if dir == 0 {
        box_[0][0] == u0 && box_[0][1] == u1
    } else {
        box_[1][0] == v0 && box_[1][1] == v1
    };
    if !full {
        return 0.0;
    }
    let tol = 1e-10 * net_scale(s);
    for k in 0..SEAM_SAMPLES {
        let f = (k as f64) / ((SEAM_SAMPLES - 1) as f64);
        let (a, b) = if dir == 0 {
            let v = v0 + (v1 - v0) * f;
            (surface_point(s, u0, v), surface_point(s, u1, v))
        } else {
            let u = u0 + (u1 - u0) * f;
            (surface_point(s, u, v0), surface_point(s, u, v1))
        };
        if dist3(a, b) > tol {
            return 0.0;
        }
    }
    if dir == 0 {
        u1 - u0
    } else {
        v1 - v0
    }
}

fn unit_normal(s: &NurbsSurface, u: f64, v: f64) -> Option<P3> {
    let d = surface_derivatives(s, u, v, 1);
    let n = cross3(d[1][0], d[0][1]);
    let l = len3(n);
    if l > 0.0 {
        Some(scale3(n, 1.0 / l))
    } else {
        None
    }
}

/// Knot lines of full multiplicity inside the box across which the unit normal jumps.
fn kink_lines(s: &NurbsSurface, box_: ParamBox) -> Vec<SideKink> {
    let mut out = Vec::new();
    for dir in [0usize, 1usize] {
        let knots = if dir == 0 { &s.knots_u } else { &s.knots_v };
        let p = if dir == 0 { s.degree_u } else { s.degree_v };
        let [lo, hi] = box_[dir];
        let [olo, ohi] = box_[1 - dir];
        let delta = 1e-7 * (hi - lo);
        let mut i = 0;
        while i < knots.len() {
            let k = knots[i];
            let mut j = i;
            while j < knots.len() && knots[j] == k {
                j += 1;
            }
            if j - i >= p && k > lo && k < hi {
                let mut kink = false;
                for m in 0..KINK_SAMPLES {
                    if kink {
                        break;
                    }
                    let o = olo + ((ohi - olo) * (m as f64 + 0.5)) / (KINK_SAMPLES as f64);
                    let (a, b) = if dir == 0 {
                        (unit_normal(s, k - delta, o), unit_normal(s, k + delta, o))
                    } else {
                        (unit_normal(s, o, k - delta), unit_normal(s, o, k + delta))
                    };
                    if let (Some(na), Some(nb)) = (a, b) {
                        if len3(cross3(na, nb)) > KINK_SINE {
                            kink = true;
                        }
                    }
                }
                if kink {
                    out.push(SideKink { dir, value: k });
                }
            }
            i = j;
        }
    }
    out
}

pub fn nurbs_side(surface: &NurbsSurface, bounds: Option<ParamBox>) -> NurbsSide {
    let ((u0, u1), (v0, v1)) = nurbs_domain(surface);
    let box_ = bounds.unwrap_or([[u0, u1], [v0, v1]]);
    let period = [
        seam_period(surface, box_, 0),
        seam_period(surface, box_, 1),
    ];
    let eps_u = 1e-12 * (box_[0][1] - box_[0][0]);
    let eps_v = 1e-12 * (box_[1][1] - box_[1][0]);
    let kinks = kink_lines(surface, box_);
    NurbsSide {
        surface: surface.clone(),
        box_,
        period,
        kinks,
        eps_u,
        eps_v,
    }
}

impl NurbsSide {
    pub fn jet(&self, u: f64, v: f64) -> Jet {
        let wu = wrap_into(u, self.box_[0][0], self.period[0]);
        let wv = wrap_into(v, self.box_[1][0], self.period[1]);
        let d = surface_derivatives(&self.surface, wu, wv, 1);
        Jet {
            p: d[0][0],
            du: d[1][0],
            dv: d[0][1],
        }
    }

    pub fn inside(&self, u: f64, v: f64) -> bool {
        (self.period[0] > 0.0 || (u >= self.box_[0][0] - self.eps_u && u <= self.box_[0][1] + self.eps_u))
            && (self.period[1] > 0.0
                || (v >= self.box_[1][0] - self.eps_v && v <= self.box_[1][1] + self.eps_v))
    }

    /// The first parameter outside a bounded direction, and the bound it crossed.
    pub fn exit(&self, u: f64, v: f64) -> Option<SideKink> {
        for (dir, x, eps) in [(0usize, u, self.eps_u), (1usize, v, self.eps_v)] {
            if self.period[dir] > 0.0 {
                continue;
            }
            let [lo, hi] = self.box_[dir];
            if x < lo - eps {
                return Some(SideKink { dir, value: lo });
            }
            if x > hi + eps {
                return Some(SideKink { dir, value: hi });
            }
        }
        None
    }
}

/// An analytic face seen as a signed, 1-Lipschitz implicit function (zero on the surface, gradient of
/// unit length away from its axis) plus the parameter rectangle it is bounded to.
#[derive(Debug, Clone)]
pub struct AnalyticSide {
    pub surface: Surface,
    pub box_: ParamBox,
    pub period: [f64; 2],
    /// Linear in space (a plane): the sign over a convex hull is decided at its vertices.
    pub linear: bool,
    periodic: [bool; 2],
    sin_half_angle: f64,
    cos_half_angle: f64,
}

#[inline]
fn local_coords(frame: &Frame, p: P3) -> P3 {
    let d = sub3(p, frame.o);
    [dot3(d, frame.x), dot3(d, frame.y), dot3(d, frame.z)]
}

#[inline]
fn world_vec(frame: &Frame, a: f64, b: f64, c: f64) -> P3 {
    [
        frame.x[0] * a + frame.y[0] * b + frame.z[0] * c,
        frame.x[1] * a + frame.y[1] * b + frame.z[1] * c,
        frame.x[2] * a + frame.y[2] * b + frame.z[2] * c,
    ]
}

#[inline]
fn radial_dir(l: P3) -> (f64, f64, f64) {
    let rho = hypot2(l[0], l[1]);
    if rho == 0.0 {
        (0.0, 0.0, 0.0)
    } else {
        (l[0] / rho, l[1] / rho, rho)
    }
}

#[inline]
fn range_eps(r: [f64; 2]) -> f64 {
    1e-12 * 1.0_f64.max(r[0].abs()).max(r[1].abs())
}

#[inline]
fn within_range(x: f64, r: [f64; 2], period: f64, wrap: bool) -> bool {
    if period > 0.0 {
        return true;
    }
    let e = range_eps(r);
    let y = if wrap {
        wrap_into(x, r[0] - e, TWO_PI)
    } else {
        x
    };
    y >= r[0] - e && y <= r[1] + e
}

/// Bounded analytic face, or the name of the direction (`"u"` or `"v"`) a caller must bound.
pub fn analytic_side(s: &Surface, bounds: Option<ParamBox>) -> Result<AnalyticSide, &'static str> {
    debug_assert!(!matches!(s, Surface::Nurbs(_)));
    let periodic = [
        !matches!(s, Surface::Plane { .. }),
        matches!(s, Surface::Torus { .. }),
    ];
    let fallback_u = if periodic[0] {
        Some([0.0, TWO_PI])
    } else {
        None
    };
    let fallback_v = match s {
        Surface::Torus { .. } => Some([0.0, TWO_PI]),
        Surface::Sphere { .. } => Some([-HALF_PI, HALF_PI]),
        _ => None,
    };
    let bu = bounds.map(|b| b[0]).or(fallback_u).ok_or("u")?;
    let bv = bounds.map(|b| b[1]).or(fallback_v).ok_or("v")?;
    let box_ = [bu, bv];
    let is_full = |r: [f64; 2]| r[1] - r[0] >= TWO_PI * (1.0 - 1e-12);
    let period = [
        if periodic[0] && is_full(bu) {
            TWO_PI
        } else {
            0.0
        },
        if periodic[1] && is_full(bv) {
            TWO_PI
        } else {
            0.0
        },
    ];
    let (sin_half_angle, cos_half_angle) = match s {
        Surface::Cone { half_angle, .. } => (sin(*half_angle), cos(*half_angle)),
        _ => (0.0, 1.0),
    };
    Ok(AnalyticSide {
        surface: s.clone(),
        box_,
        period,
        linear: matches!(s, Surface::Plane { .. }),
        periodic,
        sin_half_angle,
        cos_half_angle,
    })
}

impl AnalyticSide {
    /// Signed 1-Lipschitz implicit distance function (zero on the surface).
    pub fn f(&self, p: P3) -> f64 {
        match &self.surface {
            Surface::Plane { frame } => local_coords(frame, p)[2],
            Surface::Cylinder { frame, radius } => {
                let l = local_coords(frame, p);
                hypot2(l[0], l[1]) - *radius
            }
            Surface::Sphere { frame, radius } => {
                let l = local_coords(frame, p);
                hypot3(l[0], l[1], l[2]) - *radius
            }
            Surface::Cone { frame, radius, .. } => {
                let l = local_coords(frame, p);
                (hypot2(l[0], l[1]) - *radius) * self.cos_half_angle - l[2] * self.sin_half_angle
            }
            Surface::Torus {
                frame,
                major,
                minor,
            } => {
                let l = local_coords(frame, p);
                hypot2(hypot2(l[0], l[1]) - *major, l[2]) - *minor
            }
            Surface::Nurbs(_) => unreachable!("AnalyticSide never wraps NURBS"),
        }
    }

    /// Unit gradient of `f`; the zero vector on an axis where it is undefined.
    pub fn grad(&self, p: P3) -> P3 {
        match &self.surface {
            Surface::Plane { frame } => frame.z,
            Surface::Cylinder { frame, .. } => {
                let (cx, cy, _) = radial_dir(local_coords(frame, p));
                world_vec(frame, cx, cy, 0.0)
            }
            Surface::Sphere { frame, .. } => {
                let l = local_coords(frame, p);
                let r = hypot3(l[0], l[1], l[2]);
                if r == 0.0 {
                    [0.0, 0.0, 0.0]
                } else {
                    world_vec(frame, l[0] / r, l[1] / r, l[2] / r)
                }
            }
            Surface::Cone { frame, .. } => {
                let (cx, cy, rho) = radial_dir(local_coords(frame, p));
                if rho == 0.0 {
                    [0.0, 0.0, 0.0]
                } else {
                    world_vec(
                        frame,
                        cx * self.cos_half_angle,
                        cy * self.cos_half_angle,
                        -self.sin_half_angle,
                    )
                }
            }
            Surface::Torus { frame, major, .. } => {
                let l = local_coords(frame, p);
                let (cx, cy, rho) = radial_dir(l);
                let a = rho - *major;
                let r = hypot2(a, l[2]);
                if r == 0.0 || rho == 0.0 {
                    [0.0, 0.0, 0.0]
                } else {
                    world_vec(frame, (cx * a) / r, (cy * a) / r, l[2] / r)
                }
            }
            Surface::Nurbs(_) => unreachable!("AnalyticSide never wraps NURBS"),
        }
    }

    pub fn uv(&self, p: P3) -> P2 {
        let inv = surface_inverse(&self.surface, p);
        [inv.u, inv.v]
    }

    pub fn inside(&self, p: P3) -> bool {
        let [u, v] = self.uv(p);
        within_range(u, self.box_[0], self.period[0], self.periodic[0])
            && within_range(v, self.box_[1], self.period[1], self.periodic[1])
    }
}
