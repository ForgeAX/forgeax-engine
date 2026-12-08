//! E1b step 1: cut an intersection branch where it leaves the principal parameter domain of either
//! surface (periodic `u`/`v` seam crossings, sphere poles, and cone apex), matching
//! `@forgeax/engine-modeling`'s `src/brep/trim-span.ts`.

use crate::brep::curves::curve_point;
use crate::brep::intersect::{branch_pcurve_point, BranchPCurve, IntersectionBranch};
use crate::brep::surfaces::{surface_domain, surface_inverse};
use crate::brep::types::{Frame, Surface};
use crate::brep::vec::{dist3, dot3, madd3, sub3, P2, P3};
use crate::dmath::{cos, hypot2, sin};

/// Kind of parameter-domain crossing or singularity that ends a span.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SpanCutKind {
    USeam,
    VSeam,
    Pole,
    Apex,
}

impl SpanCutKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::USeam => "u-seam",
            Self::VSeam => "v-seam",
            Self::Pole => "pole",
            Self::Apex => "apex",
        }
    }
}

/// Which surface of the pair owns a [`SpanCut`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SpanSide {
    A,
    B,
}

impl SpanSide {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::A => "a",
            Self::B => "b",
        }
    }
}

/// One seam crossing, pole passage, or apex passage detected on a branch.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SpanCut {
    pub t: f64,
    pub on: SpanSide,
    pub kind: SpanCutKind,
    pub p: P3,
}

/// A piece of a branch inside one sheet of both surfaces; `shift_a`/`shift_b` move its pcurve there.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BranchSpan {
    pub t0: f64,
    pub t1: f64,
    pub shift_a: P2,
    pub shift_b: P2,
}

/// All cuts and resulting principal-sheet spans of one [`IntersectionBranch`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct BranchSpans {
    pub cuts: Vec<SpanCut>,
    pub spans: Vec<BranchSpan>,
}

/// Samples along a branch: enough that two seam crossings never share one sample interval in the corpus.
pub const SPAN_SAMPLES: usize = 1024;
const BISECT: usize = 80;
const GOLDEN: f64 = 0.6180339887498949;

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

#[derive(Clone, Copy)]
struct SideVal {
    s: f64,
    ok: bool,
}

#[derive(Clone, Copy)]
enum Seam {
    USeam {
        frame: Frame,
    },
    ConeUSeam {
        frame: Frame,
        radius: f64,
        sa: f64,
        ca: f64,
    },
    TorusVSeam {
        frame: Frame,
        major: f64,
    },
}

impl Seam {
    const fn kind(&self) -> SpanCutKind {
        match self {
            Self::USeam { .. } | Self::ConeUSeam { .. } => SpanCutKind::USeam,
            Self::TorusVSeam { .. } => SpanCutKind::VSeam,
        }
    }

    fn side(&self, p: P3) -> SideVal {
        match *self {
            Self::USeam { frame } => {
                let d = sub3(p, frame.o);
                let lx = dot3(d, frame.x);
                let ly = dot3(d, frame.y);
                SideVal { s: ly, ok: lx > 0.0 }
            }
            Self::ConeUSeam {
                frame,
                radius,
                sa,
                ca,
            } => {
                let d = sub3(p, frame.o);
                let lx = dot3(d, frame.x);
                let ly = dot3(d, frame.y);
                let lz = dot3(d, frame.z);
                let lower = lz * sa + radius * ca < 0.0;
                SideVal {
                    s: ly,
                    ok: if lower { lx < 0.0 } else { lx > 0.0 },
                }
            }
            Self::TorusVSeam { frame, major } => {
                let d = sub3(p, frame.o);
                let lx = dot3(d, frame.x);
                let ly = dot3(d, frame.y);
                let lz = dot3(d, frame.z);
                let rho = hypot2(lx, ly);
                SideVal {
                    s: lz,
                    ok: rho > major,
                }
            }
        }
    }
}

/// The seam half-planes of a surface, each as a signed function and the side on which it is the seam.
fn seams(s: &Surface) -> Vec<Seam> {
    match *s {
        Surface::Plane { .. } | Surface::Nurbs(_) => Vec::new(),
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => {
            // Below the apex the signed radius is negative, so `u = 0` is the opposite half-plane.
            vec![Seam::ConeUSeam {
                frame,
                radius,
                sa: sin(half_angle),
                ca: cos(half_angle),
            }]
        }
        Surface::Cylinder { frame, .. } | Surface::Sphere { frame, .. } => {
            vec![Seam::USeam { frame }]
        }
        Surface::Torus { frame, major, .. } => {
            vec![Seam::USeam { frame }, Seam::TorusVSeam { frame, major }]
        }
    }
}

#[derive(Clone, Copy)]
struct SingularPoint {
    kind: SpanCutKind,
    p: P3,
}

/// Points of a surface where `u` is undefined: sphere poles and the cone apex.
fn singular(s: &Surface) -> Vec<SingularPoint> {
    match *s {
        Surface::Sphere { frame, radius } => vec![
            SingularPoint {
                kind: SpanCutKind::Pole,
                p: madd3(frame.o, frame.z, radius),
            },
            SingularPoint {
                kind: SpanCutKind::Pole,
                p: madd3(frame.o, frame.z, -radius),
            },
        ],
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => vec![SingularPoint {
            kind: SpanCutKind::Apex,
            p: madd3(
                frame.o,
                frame.z,
                (-radius * cos(half_angle)) / sin(half_angle),
            ),
        }],
        _ => Vec::new(),
    }
}

/// Scale below which a seam-function sample counts as exactly on the seam plane.
fn zero_band(s: &Surface) -> f64 {
    match *s {
        Surface::Plane { .. } | Surface::Nurbs(_) => 0.0,
        Surface::Torus { major, minor, .. } => 1e-12 * (major + minor),
        Surface::Cylinder { radius, .. }
        | Surface::Sphere { radius, .. }
        | Surface::Cone { radius, .. } => 1e-12 * radius.max(1.0),
    }
}

fn seam_cuts<F: Fn(f64) -> P3>(
    s: &Surface,
    on: SpanSide,
    at: &F,
    ts: &[f64],
    closed: bool,
) -> Vec<SpanCut> {
    let mut cuts = Vec::new();
    let band = zero_band(s);
    if ts.len() < 2 {
        return cuts;
    }
    let t_first = ts[0];
    let t_last = ts[ts.len() - 1];
    let span = t_last - t_first;
    let wrap_t = |t: f64| -> f64 {
        if t > t_last {
            t - span
        } else {
            t
        }
    };
    for seam in seams(s) {
        let side: Vec<SideVal> = ts.iter().map(|&t| seam.side(at(t))).collect();
        // A sample on the seam plane is not a side: compare the nearest nonzero neighbours.
        let mut idx = Vec::with_capacity(ts.len());
        for (i, sv) in side.iter().enumerate() {
            if sv.s.abs() > band {
                idx.push(i);
            }
        }
        let mut pairs: Vec<(usize, usize)> = Vec::with_capacity(idx.len());
        for k in 0..idx.len().saturating_sub(1) {
            pairs.push((idx[k], idx[k + 1]));
        }
        if closed && idx.len() > 1 {
            pairs.push((idx[idx.len() - 1], idx[0]));
        }
        for (i, j) in pairs {
            let p = side[i];
            let q = side[j];
            if (p.s < 0.0) == (q.s < 0.0) || !p.ok || !q.ok {
                continue;
            }
            let mut lo = ts[i];
            let mut hi = if j > i { ts[j] } else { ts[j] + span };
            let neg = p.s < 0.0;
            for _ in 0..BISECT {
                let mid = 0.5 * (lo + hi);
                if mid == lo || mid == hi {
                    break;
                }
                if (seam.side(at(wrap_t(mid))).s < 0.0) == neg {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            let t = wrap_t(0.5 * (lo + hi));
            cuts.push(SpanCut {
                t,
                on,
                kind: seam.kind(),
                p: at(t),
            });
        }
    }
    cuts
}

fn pole_cuts<F: Fn(f64) -> P3>(
    s: &Surface,
    on: SpanSide,
    at: &F,
    ts: &[f64],
    closed: bool,
    tol: f64,
) -> Vec<SpanCut> {
    let mut cuts = Vec::new();
    let n = ts.len();
    if n == 0 {
        return cuts;
    }
    for pole in singular(s) {
        let d: Vec<f64> = ts.iter().map(|&t| dist3(at(t), pole.p)).collect();
        for i in 0..n {
            let prev: Option<usize> = if i > 0 {
                Some(i - 1)
            } else if closed && n >= 2 {
                Some(n - 2)
            } else {
                None
            };
            let next: Option<usize> = if i + 1 < n {
                Some(i + 1)
            } else if closed && n > 1 {
                Some(1)
            } else {
                None
            };
            if closed && i == n - 1 {
                continue;
            }
            let di = d[i];
            if let Some(p) = prev {
                if d[p] < di {
                    continue;
                }
            }
            if let Some(nx) = next {
                if d[nx] <= di {
                    continue;
                }
            }
            // Golden-section search for the closest approach on the neighbouring sample intervals.
            let mut lo = match prev {
                Some(p) if p < i => ts[p],
                _ => ts[i],
            };
            let mut hi = match next {
                Some(nx) if nx > i => ts[nx],
                _ => ts[i],
            };
            let mut x1 = hi - GOLDEN * (hi - lo);
            let mut x2 = lo + GOLDEN * (hi - lo);
            let mut f1 = dist3(at(x1), pole.p);
            let mut f2 = dist3(at(x2), pole.p);
            for _ in 0..BISECT {
                if hi - lo <= 0.0 {
                    break;
                }
                if f1 < f2 {
                    hi = x2;
                    x2 = x1;
                    f2 = f1;
                    x1 = hi - GOLDEN * (hi - lo);
                    f1 = dist3(at(x1), pole.p);
                } else {
                    lo = x1;
                    x1 = x2;
                    f1 = f2;
                    x2 = lo + GOLDEN * (hi - lo);
                    f2 = dist3(at(x2), pole.p);
                }
            }
            let t = if f1 < f2 { x1 } else { x2 };
            let best = f1.min(f2).min(di);
            if best <= tol {
                cuts.push(SpanCut {
                    t: if best == di { ts[i] } else { t },
                    on,
                    kind: pole.kind,
                    p: pole.p,
                });
            }
        }
    }
    cuts
}

/// Whole-period shift that maps the pcurve point at `t` into the principal domain of `s`.
fn shift_at(s: &Surface, pc: &BranchPCurve, p: P3, t: f64) -> P2 {
    let dom = surface_domain(s);
    if dom.u_period == 0.0 && dom.v_period == 0.0 {
        return [0.0, 0.0];
    }
    let uv = branch_pcurve_point(pc, t);
    let inv = surface_inverse(s, p);
    let du = if dom.u_period > 0.0 {
        js_round((inv.u - uv[0]) / dom.u_period) * dom.u_period
    } else {
        0.0
    };
    let dv = if dom.v_period > 0.0 {
        js_round((inv.v - uv[1]) / dom.v_period) * dom.v_period
    } else {
        0.0
    };
    [du, dv]
}

/// Cut `branch` (an intersection of `a` and `b`) at every seam crossing, pole and apex of either
/// surface using the default [`SPAN_SAMPLES`] sample grid.
pub fn cut_branch(
    a: &Surface,
    b: &Surface,
    branch: &IntersectionBranch,
    tol: f64,
) -> BranchSpans {
    cut_branch_with_samples(a, b, branch, tol, SPAN_SAMPLES)
}

/// Cut `branch` (an intersection of `a` and `b`) at every seam crossing, pole and apex of either
/// surface using an explicit sample count. A closed branch with cuts starts its first span at its
/// own start, so a span never wraps past `t1`; the start is then a break, not a cut. Cuts within
/// one part in `1e12` of an end are dropped from the span break list.
pub fn cut_branch_with_samples(
    a: &Surface,
    b: &Surface,
    branch: &IntersectionBranch,
    tol: f64,
    samples: usize,
) -> BranchSpans {
    let at = |t: f64| -> P3 { curve_point(&branch.curve, t) };
    let n = samples.max(1);
    let mut ts = Vec::with_capacity(n + 1);
    for i in 0..=n {
        ts.push(branch.t0 + ((branch.t1 - branch.t0) * (i as f64)) / (n as f64));
    }
    let mut cuts: Vec<SpanCut> = Vec::new();
    for (s, on) in [(a, SpanSide::A), (b, SpanSide::B)] {
        // A seam sign change at a pole or apex is that passage itself (the axis flips `u` by a
        // half turn there), so it is reported once, as the singular cut.
        let points: Vec<P3> = singular(s).into_iter().map(|q| q.p).collect();
        for c in seam_cuts(s, on, &at, &ts, branch.closed) {
            if points.iter().all(|&q| dist3(q, c.p) > tol) {
                cuts.push(c);
            }
        }
        cuts.extend(pole_cuts(s, on, &at, &ts, branch.closed, tol));
    }
    cuts.sort_by(|x, y| x.t.total_cmp(&y.t));
    let eps = 1e-12 * (branch.t1 - branch.t0).abs().max(1.0);
    let mut breaks = vec![branch.t0];
    for c in &cuts {
        if c.t - *breaks.last().unwrap() > eps && branch.t1 - c.t > eps {
            breaks.push(c.t);
        }
    }
    breaks.push(branch.t1);
    let mut spans = Vec::with_capacity(breaks.len() - 1);
    for i in 0..breaks.len() - 1 {
        let t0 = breaks[i];
        let t1 = breaks[i + 1];
        let tm = 0.5 * (t0 + t1);
        let p = at(tm);
        spans.push(BranchSpan {
            t0,
            t1,
            shift_a: shift_at(a, &branch.on_a, p, tm),
            shift_b: shift_at(b, &branch.on_b, p, tm),
        });
    }
    BranchSpans { cuts, spans }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::intersect::{intersect_surfaces, IntersectOptions, IntersectionWindow};
    use crate::brep::surfaces::{make_frame, surface_point};
    use crate::brep::vec::{PI, TWO_PI};

    const TOL: f64 = 1e-6;

    fn verify_spans_in_principal_domain(
        a: &Surface,
        b: &Surface,
        br: &IntersectionBranch,
        out: &BranchSpans,
        tol: f64,
    ) {
        assert!(!out.spans.is_empty());
        assert!((out.spans.first().unwrap().t0 - br.t0).abs() <= 1e-15);
        assert!((out.spans.last().unwrap().t1 - br.t1).abs() <= 1e-15);
        for w in out.spans.windows(2) {
            assert_eq!(w[0].t1, w[1].t0);
        }
        let dom_a = surface_domain(a);
        let dom_b = surface_domain(b);
        for sp in &out.spans {
            assert!(sp.t1 > sp.t0);
            for k in 1..16 {
                let t = sp.t0 + ((sp.t1 - sp.t0) * (k as f64)) / 16.0;
                let p = curve_point(&br.curve, t);
                let uva = branch_pcurve_point(&br.on_a, t);
                let uvb = branch_pcurve_point(&br.on_b, t);
                let sa_uv = [uva[0] + sp.shift_a[0], uva[1] + sp.shift_a[1]];
                let sb_uv = [uvb[0] + sp.shift_b[0], uvb[1] + sp.shift_b[1]];
                assert!(dist3(surface_point(a, sa_uv[0], sa_uv[1]), p) <= tol);
                assert!(dist3(surface_point(b, sb_uv[0], sb_uv[1]), p) <= tol);
                if dom_a.u_period > 0.0 {
                    assert!(
                        sa_uv[0] >= -1e-6 && sa_uv[0] <= TWO_PI + 1e-6,
                        "u_a out of principal domain: {}",
                        sa_uv[0]
                    );
                }
                if dom_b.u_period > 0.0 {
                    assert!(
                        sb_uv[0] >= -1e-6 && sb_uv[0] <= TWO_PI + 1e-6,
                        "u_b out of principal domain: {}",
                        sb_uv[0]
                    );
                }
            }
        }
    }

    #[test]
    fn open_plane_plane_has_zero_cuts_and_one_span() {
        let p1 = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        let p2 = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], Some([1.0, 0.0, 0.0])),
        };
        let opts = IntersectOptions {
            window: Some(IntersectionWindow {
                c: [0.0, 0.0, 0.0],
                r: 3.0,
            }),
            ids: None,
        };
        let sec = intersect_surfaces(&p1, &p2, TOL, Some(&opts)).unwrap();
        let out = cut_branch(&p1, &p2, &sec.branches[0], TOL);
        assert!(out.cuts.is_empty());
        assert_eq!(out.spans.len(), 1);
        assert_eq!(out.spans[0].shift_a, [0.0, 0.0]);
        assert_eq!(out.spans[0].shift_b, [0.0, 0.0]);
        verify_spans_in_principal_domain(&p1, &p2, &sec.branches[0], &out, TOL);
    }

    #[test]
    fn closed_plane_cylinder_cuts_u_seam_and_handles_start_on_seam() {
        // Oblique plane x cylinder whose start is NOT on the u=0 seam: plane frame x along Y
        let plane = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.6, 0.8], Some([1.0, 0.0, 0.0])),
        };
        let cyl = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let sec = intersect_surfaces(&plane, &cyl, TOL, None).unwrap();
        assert_eq!(sec.branches.len(), 1);
        let out = cut_branch(&plane, &cyl, &sec.branches[0], TOL);
        assert_eq!(out.cuts.len(), 1);
        assert_eq!(out.cuts[0].on, SpanSide::B);
        assert_eq!(out.cuts[0].kind, SpanCutKind::USeam);
        assert!(out.cuts[0].p[0] > 0.0 && out.cuts[0].p[1].abs() <= 1e-9);
        assert_eq!(out.spans.len(), 2);
        verify_spans_in_principal_domain(&plane, &cyl, &sec.branches[0], &out, TOL);

        // Horizontal plane whose x matches cylinder's x: seam crossing is right at t0 = 0 / t1 = 2*pi,
        // so cut is detected once at the endpoint and dropped from interior breaks -> 1 span!
        let hplane = Surface::Plane {
            frame: make_frame([0.0, 0.0, 1.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        let sec_h = intersect_surfaces(&hplane, &cyl, TOL, None).unwrap();
        let out_h = cut_branch(&hplane, &cyl, &sec_h.branches[0], TOL);
        assert_eq!(out_h.cuts.len(), 1);
        assert_eq!(out_h.cuts[0].kind, SpanCutKind::USeam);
        assert_eq!(out_h.spans.len(), 1);
        verify_spans_in_principal_domain(&hplane, &cyl, &sec_h.branches[0], &out_h, TOL);
    }

    #[test]
    fn great_circle_through_sphere_poles_reports_pole_cuts_not_u_seam() {
        // Plane y = 0 cuts the unit sphere through both north (0,0,1) and south (0,0,-1) poles!
        let plane = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], Some([0.0, 0.0, 1.0])),
        };
        let sphere = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
        };
        let sec = intersect_surfaces(&plane, &sphere, TOL, None).unwrap();
        assert_eq!(sec.branches.len(), 1);
        let out = cut_branch(&plane, &sphere, &sec.branches[0], TOL);
        let pole_count = out
            .cuts
            .iter()
            .filter(|c| c.kind == SpanCutKind::Pole && c.on == SpanSide::B)
            .count();
        let seam_count = out
            .cuts
            .iter()
            .filter(|c| c.kind == SpanCutKind::USeam && c.on == SpanSide::B)
            .count();
        assert_eq!(pole_count, 2, "expected north and south pole cuts, got {:?}", out.cuts);
        assert_eq!(seam_count, 0, "pole passages must not be double-counted as u-seam cuts");
        verify_spans_in_principal_domain(&plane, &sphere, &sec.branches[0], &out, TOL);

        // Rotated great circle whose start t = 0 is at the equator (1, 0, 0), so both poles lie in the interior!
        let plane_rot = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], Some([1.0, 0.0, 0.0])),
        };
        let sec_rot = intersect_surfaces(&plane_rot, &sphere, TOL, None).unwrap();
        let out_rot = cut_branch(&plane_rot, &sphere, &sec_rot.branches[0], TOL);
        let pole_rot = out_rot
            .cuts
            .iter()
            .filter(|c| c.kind == SpanCutKind::Pole && c.on == SpanSide::B)
            .count();
        assert_eq!(pole_rot, 2);
        assert_eq!(out_rot.spans.len(), 3);
        verify_spans_in_principal_domain(&plane_rot, &sphere, &sec_rot.branches[0], &out_rot, TOL);
    }

    #[test]
    fn perpendicular_cylinders_cut_seams_and_shift_both_surfaces() {
        let c1 = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
        };
        let c2 = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], Some([0.0, 0.0, 1.0])),
            radius: 2.0,
        };
        let sec = intersect_surfaces(&c1, &c2, 1e-5, None).unwrap();
        assert_eq!(sec.branches.len(), 2);
        for br in &sec.branches {
            let out = cut_branch(&c1, &c2, br, 1e-5);
            // Cuts must be sorted by parameter t
            for w in out.cuts.windows(2) {
                assert!(w[0].t <= w[1].t);
            }
            verify_spans_in_principal_domain(&c1, &c2, br, &out, 1e-5);
        }
    }

    #[test]
    fn cone_apex_and_lower_nappe_u_seam() {
        let cone = Surface::Cone {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
            half_angle: PI / 4.0,
        };
        // Vertical plane x = 0 passes through the cone apex at (0, 0, -1) -> two generatrix lines!
        let apex_plane = Surface::Plane {
            frame: make_frame([0.0, 0.0, -1.0], [0.0, 1.0, 0.0], Some([1.0, 0.0, 0.0])),
        };
        let opts = IntersectOptions {
            window: Some(IntersectionWindow {
                c: [0.0, 0.0, -1.0],
                r: 3.0,
            }),
            ids: None,
        };
        let sec = intersect_surfaces(&apex_plane, &cone, TOL, Some(&opts)).unwrap();
        assert_eq!(sec.branches.len(), 2);
        for br in &sec.branches {
            let out = cut_branch(&apex_plane, &cone, br, TOL);
            let apex_cuts: Vec<_> = out
                .cuts
                .iter()
                .filter(|c| c.kind == SpanCutKind::Apex && c.on == SpanSide::B)
                .collect();
            assert_eq!(apex_cuts.len(), 1);
            assert!(dist3(apex_cuts[0].p, [0.0, 0.0, -1.0]) <= 1e-12);
            assert_eq!(out.spans.len(), 2);
            verify_spans_in_principal_domain(&apex_plane, &cone, br, &out, TOL);
        }

        // Vertical plane x = 0.5 cuts both upper and lower nappes in hyperbolas.
        // Only the upper nappe crosses (lx > 0, ly = 0); lower nappe has lx > 0 which is NOT its u-seam (lx < 0).
        let hyp_plane = Surface::Plane {
            frame: make_frame([0.5, 0.0, 0.0], [1.0, 0.0, 0.0], Some([0.0, 1.0, 0.0])),
        };
        let sec_h = intersect_surfaces(&hyp_plane, &cone, TOL, Some(&opts)).unwrap();
        assert_eq!(sec_h.branches.len(), 2);
        let total_u_seams: usize = sec_h
            .branches
            .iter()
            .map(|br| {
                let out = cut_branch(&hyp_plane, &cone, br, TOL);
                verify_spans_in_principal_domain(&hyp_plane, &cone, br, &out, TOL);
                out.cuts
                    .iter()
                    .filter(|c| c.kind == SpanCutKind::USeam && c.on == SpanSide::B)
                    .count()
            })
            .sum();
        assert_eq!(total_u_seams, 1);
    }

    #[test]
    fn torus_meridian_cuts_v_seam() {
        // Plane y = 0 through the torus axis produces two meridian circles on x = +R and x = -R.
        // Each circle crosses the outer equator z = 0, rho = R + r > R -> one v-seam cut per circle!
        let plane = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], Some([1.0, 0.0, 0.0])),
        };
        let torus = Surface::Torus {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            major: 2.0,
            minor: 0.5,
        };
        let sec = intersect_surfaces(&plane, &torus, TOL, None).unwrap();
        assert_eq!(sec.branches.len(), 2);
        for br in &sec.branches {
            let out = cut_branch(&plane, &torus, br, TOL);
            let v_seams: Vec<_> = out
                .cuts
                .iter()
                .filter(|c| c.kind == SpanCutKind::VSeam && c.on == SpanSide::B)
                .collect();
            assert_eq!(v_seams.len(), 1);
            assert!(v_seams[0].p[2].abs() <= 1e-9);
            assert!(hypot2(v_seams[0].p[0], v_seams[0].p[1]) > 2.0);
            verify_spans_in_principal_domain(&plane, &torus, br, &out, TOL);
        }
    }

    #[test]
    fn tangent_touch_to_seam_half_plane_does_not_produce_spurious_cut() {
        // Circle in plane z = 0 on the y >= 0 side of a cylinder's u = 0 half-plane does not cross ly = 0.
        // More simply: sphere centered at (0, 2, 0) with radius 1 intersects plane z = 0 in a circle
        // strictly in y > 0; cylinder centered at (0, 0, 0) radius 2 does not cross u=0 seam when we
        // test a parallel cylinder pair whose lines are both at y != 0.
        let c1 = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let c2 = Surface::Cylinder {
            frame: make_frame([2.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let opts = IntersectOptions {
            window: Some(IntersectionWindow {
                c: [1.0, 0.0, 0.0],
                r: 3.0,
            }),
            ids: None,
        };
        let sec = intersect_surfaces(&c1, &c2, TOL, Some(&opts)).unwrap();
        assert_eq!(sec.branches.len(), 2);
        for br in &sec.branches {
            let out = cut_branch(&c1, &c2, br, TOL);
            assert!(out.cuts.is_empty());
            assert_eq!(out.spans.len(), 1);
            verify_spans_in_principal_domain(&c1, &c2, br, &out, TOL);
        }
    }
}
