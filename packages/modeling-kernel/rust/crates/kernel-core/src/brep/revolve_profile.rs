//! General profile revolution builder (`revolve_profile`, `nurbs_segment`) supporting line,
//! circular arc (sphere/torus), and free-form NURBS profile segments with full or partial turn
//! sweep, matching `@forgeax/engine-modeling`'s `src/brep/revolve-profile.ts` verbatim.

use std::collections::BTreeMap;

use crate::brep::assembler::{LoopEdge, ShapeAssembler};
use crate::brep::profile::{area2, ring_defect};
use crate::brep::ring_fit::{
    ring_trim_curve, RING_CIRCLE_KNOTS, RING_CIRCLE_POINTS, RING_CIRCLE_WEIGHTS,
};
use crate::brep::surfaces::frame_defect;
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Frame, PCurve, Surface,
};
use crate::brep::vec::{cross3, dist3, madd3, scale3, P2, P3, TWO_PI};
use crate::dmath::{atan2, cos, hypot2, sin};
use crate::nurbs::basis::{check_curve, check_surface, domain};
use crate::nurbs::construct::interpolate;
use crate::nurbs::eval::curve_point;
use crate::nurbs::types::{InterpolateOptions, NurbsCurve, NurbsSurface};
use crate::ops::bevel_full::BevelError;

const ARC_SAMPLES: usize = 16;
const NURBS_SAMPLES: usize = 32;
const WORLD: Frame = Frame {
    o: [0.0, 0.0, 0.0],
    x: [1.0, 0.0, 0.0],
    y: [0.0, 1.0, 0.0],
    z: [0.0, 0.0, 1.0],
};
const ANGLE_EPS: f64 = 1e-12;

/// One profile edge in the `(radius, z)` plane, from the previous point to `to`.
#[derive(Debug, Clone, PartialEq)]
pub enum ProfileSegment {
    Line {
        to: P2,
    },
    Arc {
        to: P2,
        /// Centre of the circle in the `(radius, z)` plane; on the axis it makes a sphere, off it
        /// a torus.
        center: P2,
        /// Direction about `center` (default `true`: counter-clockwise in the `(radius, z)` plane).
        ccw: Option<bool>,
    },
    /// Free-form profile: `curve` has control points `[radius, z, 0]` and clamped end points at
    /// the previous profile point and `to`. Requires a full-turn revolve; the surface is exact
    /// and rational.
    Nurbs {
        to: P2,
        curve: NurbsCurve,
    },
}

/// Options for [`revolve_profile`].
#[derive(Debug, Clone, PartialEq)]
pub struct RevolveProfileOptions {
    pub start: P2,
    /// Counter-clockwise in the `(radius, z)` plane. An open profile starts and ends on the axis
    /// (`radius == 0`); a closed one returns to `start` and keeps every radius positive.
    pub segments: Vec<ProfileSegment>,
    /// Sweep about the frame z through the frame origin, in `(0, 2*pi]`; default a full turn.
    pub angle: Option<f64>,
    pub frame: Option<Frame>,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    /// Face labels are `<label>.s<i>`, `<label>.cap0`, and `<label>.cap1`.
    pub label: Option<String>,
    pub role: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct ArcInfo {
    c: P2,
    radius: f64,
    a0: f64,
    sweep: f64,
    ccw: bool,
}

#[derive(Debug, Clone)]
struct Seg {
    from: usize,
    to: usize,
    arc: Option<ArcInfo>,
    curve: Option<NurbsCurve>,
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn bad<T>(expected: impl Into<String>, extra_detail_json: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, expected, extra_detail_json)
}

fn partial<T>(expected: impl Into<String>, detail_json: String) -> Result<T, BevelError> {
    Err(BevelError {
        code: "model-partial",
        message: expected.into(),
        detail_json,
        hint: None,
    })
}

#[inline]
fn is_p2(p: P2) -> bool {
    p[0].is_finite() && p[1].is_finite()
}

/// Angle in `(0, 2*pi]` swept from `from` to `to` going counter-clockwise.
fn wrap_positive(from: f64, to: f64) -> f64 {
    let mut s = to - from;
    while s <= 0.0 {
        s += TWO_PI;
    }
    while s > TWO_PI {
        s -= TWO_PI;
    }
    s
}

/// Profile segment through `points` (`[radius, z]` pairs, the first being the previous profile
/// point and the last the segment end) by interpolation with [`interpolate`].
pub fn nurbs_segment(
    points: &[P2],
    options: &InterpolateOptions,
) -> Result<ProfileSegment, BevelError> {
    if points.len() < 2 || !points.iter().all(|&p| is_p2(p)) {
        return bad("at least two finite [radius, z] points", None);
    }
    let pts3: Vec<P3> = points.iter().map(|&p| [p[0], p[1], 0.0]).collect();
    let fit = interpolate(&pts3, options)?;
    Ok(ProfileSegment::Nurbs {
        to: points[points.len() - 1],
        curve: fit,
    })
}

struct RevolveCtx {
    asm: ShapeAssembler,
    frame: Frame,
    tol: f64,
    sweep: f64,
    full: bool,
    label: String,
    role: String,
    corners: Vec<P2>,
    segs: Vec<Seg>,
    rings: BTreeMap<usize, LoopEdge>,
    profile_edges: BTreeMap<usize, usize>,
    seam_memo: BTreeMap<(usize, u64), LoopEdge>,
}

impl RevolveCtx {
    #[inline]
    fn pt(&self, p: P3) -> P3 {
        let f = &self.frame;
        madd3(madd3(madd3(f.o, f.x, p[0]), f.y, p[1]), f.z, p[2])
    }

    #[inline]
    fn dir(&self, d: P3) -> P3 {
        let f = &self.frame;
        madd3(madd3(scale3(f.x, d[0]), f.y, d[1]), f.z, d[2])
    }

    fn local(&self, o: P3, z: P3, x: P3) -> Frame {
        let zz = self.dir(z);
        let xx = self.dir(x);
        Frame {
            o: self.pt(o),
            x: xx,
            y: cross3(zz, xx),
            z: zz,
        }
    }

    #[inline]
    fn at(&self, p: P2, theta: f64) -> P3 {
        self.pt([p[0] * cos(theta), p[0] * sin(theta), p[1]])
    }

    fn ring_at(&mut self, k: usize) -> Option<LoopEdge> {
        let p = self.corners[k];
        if p[0] == 0.0 {
            return None;
        }
        if let Some(e) = self.rings.get(&k) {
            return Some(e.clone());
        }
        let f = self.local([0.0, 0.0, p[1]], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
        let curve = self.asm.curve(Curve::Circle {
            frame: f,
            radius: p[0],
        });
        let e = LoopEdge::new(self.asm.edge(curve, 0.0, self.sweep));
        self.rings.insert(k, e.clone());
        Some(e)
    }

    fn seam_at(&mut self, idx: usize, theta: f64) -> LoopEdge {
        let s = self.segs[idx].clone();
        match s.arc {
            None => {
                let p0 = self.at(self.corners[s.from], theta);
                let p1 = self.at(self.corners[s.to], theta);
                self.asm.line(p0, p1)
            }
            Some(arc) => {
                let x = self.dir([cos(theta), sin(theta), 0.0]);
                let y = self.dir([0.0, 0.0, 1.0]);
                let f = Frame {
                    o: self.at(arc.c, theta),
                    x,
                    y,
                    z: cross3(x, y),
                };
                let curve = self.asm.curve(Curve::Circle {
                    frame: f,
                    radius: arc.radius,
                });
                let edge = if arc.ccw {
                    self.asm.edge(curve, arc.a0, arc.a0 + arc.sweep)
                } else {
                    self.asm.edge(curve, arc.a0 - arc.sweep, arc.a0)
                };
                LoopEdge::new(edge)
            }
        }
    }

    fn seam_for(&mut self, i: usize, theta: f64) -> LoopEdge {
        let key_theta = if theta == 0.0 { 0.0 } else { theta };
        let key = (i, key_theta.to_bits());
        if let Some(e) = self.seam_memo.get(&key) {
            return e.clone();
        }
        let e = self.seam_at(i, theta);
        self.seam_memo.insert(key, e.clone());
        e
    }

    fn seam0(&mut self, i: usize) -> LoopEdge {
        self.seam_for(i, 0.0)
    }

    fn seam1(&mut self, i: usize) -> LoopEdge {
        if self.full {
            self.seam0(i)
        } else {
            self.seam_for(i, self.sweep)
        }
    }

    /// Profile curve of a NURBS segment as a 3D edge at angle `0` (the revolve is full, so both
    /// seams are this edge). Its `(u, v)` pcurve is the constant `u` with `v` the profile
    /// parameter, which is exact: the Greville abscissae reproduce the identity in the knot domain.
    fn nurbs_seam(&mut self, index: usize, u: u8) -> LoopEdge {
        let curve = self.segs[index]
            .curve
            .as_ref()
            .expect("nurbs segment has curve")
            .clone();
        let edge = match self.profile_edges.get(&index) {
            Some(&e) => e,
            None => {
                let world = NurbsCurve {
                    degree: curve.degree,
                    knots: curve.knots.clone(),
                    points: curve
                        .points
                        .iter()
                        .map(|c| self.pt([c[0], 0.0, c[1]]))
                        .collect(),
                    weights: curve.weights.clone(),
                };
                let (a, b) = domain(&curve);
                let c_id = self.asm.curve(Curve::Nurbs(world));
                let e = self.asm.edge(c_id, a, b);
                self.profile_edges.insert(index, e);
                e
            }
        };
        let p = curve.degree;
        let uf = u as f64;
        let points: Vec<P3> = (0..curve.points.len())
            .map(|j| {
                let mut greville = 0.0;
                for k in 1..=p {
                    greville += curve.knots[j + k];
                }
                [uf, greville / (p as f64), 0.0]
            })
            .collect();
        LoopEdge::with_pcurve(
            edge,
            PCurve::Nurbs(NurbsCurve {
                degree: p,
                knots: curve.knots,
                weights: None,
                points,
            }),
        )
    }

    /// A pole on the axis: one vertex with no curve. Its span runs the rational circle's unit
    /// u-range (`0` to `1` or back), carrying the loop across the pole.
    fn pole_edge(&mut self, corner: P2, end: u8) -> LoopEdge {
        let p = self.at(corner, 0.0);
        let v = self.asm.vertex(p);
        let e = self.asm.degenerate_edge(v);
        LoopEdge::with_span(e, [if end == 0 { 1.0 } else { -1.0 }, 0.0])
    }

    /// Ring boundary of a NURBS face at profile corner `index`, trimmed at profile parameter `v`:
    /// the analytic circle edge (`param = angle`) with a fitted `(u, v)` trim. An axis corner has
    /// no ring and becomes the pole edge.
    fn ring_trim(&mut self, index: usize, v: f64, end: u8) -> Result<LoopEdge, BevelError> {
        let corner = self.corners[index];
        let Some(ring) = self.ring_at(index) else {
            return Ok(self.pole_edge(corner, end));
        };
        let trim = ring_trim_curve(corner[0], self.tol, v)?;
        Ok(LoopEdge::with_pcurve(ring.edge, PCurve::Nurbs(trim)))
    }

    fn add<L: AsRef<[LoopEdge]>>(
        &mut self,
        surface: usize,
        loops: &[L],
        reversed: bool,
        name: &str,
    ) -> Result<usize, BevelError> {
        let full_label = format!("{}.{name}", self.label);
        let role = self.role.clone();
        self.asm
            .bounded_face(surface, loops, reversed, full_label, role)
    }

    /// Exact rational surface of revolution over one NURBS profile segment: `u` runs around the
    /// rational circle (weights multiplied by the profile weights), `v` along the profile, all in
    /// the revolve frame.
    fn nurbs_face(
        &mut self,
        index: usize,
        curve: &NurbsCurve,
        p: P2,
        q: P2,
        name: &str,
    ) -> Result<usize, BevelError> {
        let nu = RING_CIRCLE_POINTS.len();
        let nv = curve.points.len();
        let mut points = Vec::with_capacity(nu * nv);
        let mut weights = Vec::with_capacity(nu * nv);
        for i in 0..nu {
            let c = RING_CIRCLE_POINTS[i];
            let wu = RING_CIRCLE_WEIGHTS[i];
            for j in 0..nv {
                let pc = curve.points[j];
                let wv = curve.weights.as_ref().map_or(1.0, |ws| ws[j]);
                points.push(self.pt([c[0] * pc[0], c[1] * pc[0], pc[1]]));
                weights.push(wu * wv);
            }
        }
        let surface = NurbsSurface {
            degree_u: 2,
            degree_v: curve.degree,
            nu,
            nv,
            points,
            weights: Some(weights),
            knots_u: RING_CIRCLE_KNOTS.to_vec(),
            knots_v: curve.knots.clone(),
        };
        check_surface(&surface)?;
        let sid = self.asm.surface(Surface::Nurbs(surface));
        let seg_from = self.segs[index].from;
        let seg_to = self.segs[index].to;
        let (a, b) = domain(curve);
        let (low_index, high_index) = if p[1] <= q[1] {
            (seg_from, seg_to)
        } else {
            (seg_to, seg_from)
        };
        let low_at_start = low_index == seg_from;
        let low = self.ring_trim(low_index, if low_at_start { a } else { b }, 0)?;
        let high = self.ring_trim(high_index, if low_at_start { b } else { a }, 1)?;
        let s1 = self.nurbs_seam(index, 1);
        let s0 = self.nurbs_seam(index, 0);
        let loop_edges = [s1, high, s0, low];
        self.add(sid, &[loop_edges], false, name)
    }
}

/// Revolve a profile of lines, circular arcs, and NURBS curves about the frame z axis through the
/// frame origin.
///
/// Lines give planes, cylinders, and cones; an arc centred on the axis gives a sphere and one
/// centred off the axis a torus; NURBS curves give exact rational surfaces of revolution (full
/// turn only). A partial angle adds two planar end caps. Anything else (spindle or horn tori,
/// arcs or curves crossing the axis) fails closed as `model-partial`.
pub fn revolve_profile(options: &RevolveProfileOptions) -> Result<BrepShape, BevelError> {
    let start = options.start;
    let segments = &options.segments;
    if !is_p2(start) || segments.is_empty() {
        return bad(
            "a finite start point and at least one profile segment",
            None,
        );
    }
    let angle = options.angle.unwrap_or(TWO_PI);
    if !angle.is_finite() || angle <= 0.0 || angle > TWO_PI + ANGLE_EPS {
        return bad(
            "an angle in (0, 2 pi]",
            Some(&format!("\"angle\":{}", fmt_json_f64(angle))),
        );
    }
    let full = angle >= TWO_PI - ANGLE_EPS;
    let sweep = if full { TWO_PI } else { angle };

    let mut raw: Vec<P2> = Vec::with_capacity(segments.len() + 1);
    raw.push(start);
    for (i, s) in segments.iter().enumerate() {
        let to = match s {
            ProfileSegment::Line { to } => *to,
            ProfileSegment::Arc { to, center, .. } => {
                if !is_p2(*to) {
                    return bad(
                        "a segment with a finite end point",
                        Some(&format!("\"index\":{i}")),
                    );
                }
                if !is_p2(*center) {
                    return bad(
                        "an arc with a finite centre",
                        Some(&format!("\"index\":{i}")),
                    );
                }
                *to
            }
            ProfileSegment::Nurbs { to, curve } => {
                if !is_p2(*to) {
                    return bad(
                        "a segment with a finite end point",
                        Some(&format!("\"index\":{i}")),
                    );
                }
                check_curve(curve)?;
                *to
            }
        };
        if !is_p2(to) {
            return bad(
                "a segment with a finite end point",
                Some(&format!("\"index\":{i}")),
            );
        }
        raw.push(to);
    }

    let mut rmax: f64 = 0.0;
    let mut zmin = f64::INFINITY;
    let mut zmax = f64::NEG_INFINITY;
    for &p in &raw {
        rmax = rmax.max(p[0].abs());
        zmin = zmin.min(p[1]);
        zmax = zmax.max(p[1]);
    }
    for s in segments {
        match s {
            ProfileSegment::Arc { to, center, .. } => {
                rmax = rmax.max(center[0].abs() + hypot2(to[0] - center[0], to[1] - center[1]));
                zmin = zmin.min(center[1]);
                zmax = zmax.max(center[1]);
            }
            ProfileSegment::Nurbs { curve, .. } => {
                let (a, b) = domain(curve);
                for j in 0..=NURBS_SAMPLES {
                    let p = curve_point(curve, a + ((b - a) * (j as f64)) / (NURBS_SAMPLES as f64));
                    rmax = rmax.max(p[0].abs());
                    zmin = zmin.min(p[1]);
                    zmax = zmax.max(p[1]);
                }
            }
            ProfileSegment::Line { .. } => {}
        }
    }

    if segments
        .iter()
        .any(|s| matches!(s, ProfileSegment::Nurbs { .. }))
        && !options.angle.is_none_or(|a| a >= TWO_PI - ANGLE_EPS)
    {
        return bad(
            "a full-turn revolve for a NURBS profile segment",
            Some("\"reason\":\"nurbs-partial-turn\""),
        );
    }

    let frame = options.frame.unwrap_or(WORLD);
    if let Some(defect) = frame_defect(&frame) {
        return bad(
            "an orthonormal right-handed frame",
            Some(&format!("\"reason\":{}", json_quote(defect))),
        );
    }

    let asm = ShapeAssembler::create(
        hypot2(2.0 * rmax, zmax - zmin),
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;
    let tol = asm.tol;

    let snap = |p: P2| -> P2 {
        if p[0].abs() <= tol {
            [0.0, p[1]]
        } else {
            p
        }
    };
    let last_raw = raw[raw.len() - 1];
    let closed = hypot2(last_raw[0] - start[0], last_raw[1] - start[1]) <= tol;
    let corner_count = if closed {
        segments.len()
    } else {
        segments.len() + 1
    };
    let mut corners: Vec<P2> = Vec::with_capacity(corner_count);
    for &p in &raw[..corner_count] {
        corners.push(snap(p));
    }
    if corners.iter().any(|p| p[0] < 0.0) {
        return bad("a profile with radius >= 0", None);
    }
    let first = corners[0];
    let last = corners[corner_count - 1];
    let endpoints_bad = if closed {
        corners.iter().any(|p| p[0] == 0.0)
    } else {
        first[0] != 0.0 || last[0] != 0.0
    };
    if endpoints_bad {
        return bad(
            if closed {
                "a closed profile with positive radii"
            } else {
                "an open profile starting and ending on the axis"
            },
            if closed {
                None
            } else {
                Some("\"reason\":\"profile-not-on-axis\"")
            },
        );
    }
    if !closed && corners[1..(corner_count - 1)].iter().any(|p| p[0] == 0.0) {
        return bad(
            "an open profile that meets the axis only at its two ends",
            Some("\"reason\":\"profile-touches-axis\""),
        );
    }

    let mut segs: Vec<Seg> = Vec::with_capacity(segments.len());
    let mut ring: Vec<P2> = Vec::new();
    for (i, s) in segments.iter().enumerate() {
        let from = i;
        let to = if closed && i == segments.len() - 1 {
            0
        } else {
            i + 1
        };
        let p = corners[from];
        let q = corners[to];
        ring.push(p);
        match s {
            ProfileSegment::Line { .. } => {
                if p[0] == 0.0 && q[0] == 0.0 {
                    return bad(
                        "a line segment off the axis",
                        Some(&format!("\"reason\":\"segment-on-axis\",\"index\":{i}")),
                    );
                }
                if dist3([p[0], p[1], 0.0], [q[0], q[1], 0.0]) <= tol {
                    return bad(
                        "a profile without repeated points",
                        Some(&format!("\"index\":{i}")),
                    );
                }
                segs.push(Seg {
                    from,
                    to,
                    arc: None,
                    curve: None,
                });
            }
            ProfileSegment::Nurbs { curve, .. } => {
                let (a, b) = domain(curve);
                let start_pt = curve_point(curve, a);
                let end_pt = curve_point(curve, b);
                if hypot2(start_pt[0] - p[0], start_pt[1] - p[1]) > tol
                    || hypot2(end_pt[0] - q[0], end_pt[1] - q[1]) > tol
                {
                    return bad(
                        "a NURBS profile whose end points match the profile points",
                        Some(&format!(
                            "\"reason\":\"nurbs-endpoint-mismatch\",\"index\":{i}"
                        )),
                    );
                }
                // Control radii are a sufficient certificate: a rational curve with non-negative
                // control radii (weights positive) keeps non-negative radius for the convex hull.
                if !curve.points.iter().all(|c| c[0] >= -tol) {
                    return bad(
                        "a NURBS profile with radius >= 0",
                        Some(&format!("\"reason\":\"nurbs-radius\",\"index\":{i}")),
                    );
                }
                for j in 0..=NURBS_SAMPLES {
                    let point =
                        curve_point(curve, a + ((b - a) * (j as f64)) / (NURBS_SAMPLES as f64));
                    if point[0] < -tol {
                        return partial(
                            "a NURBS profile that stays on one side of the axis",
                            format!("{{\"reason\":\"nurbs-crosses-axis\",\"index\":{i}}}"),
                        );
                    }
                    if j > 0 && j < NURBS_SAMPLES {
                        ring.push([point[0].max(0.0), point[1]]);
                    }
                }
                segs.push(Seg {
                    from,
                    to,
                    arc: None,
                    curve: Some(curve.clone()),
                });
            }
            ProfileSegment::Arc { center, ccw, .. } => {
                let c = snap(*center);
                let r1 = hypot2(p[0] - c[0], p[1] - c[1]);
                let r2 = hypot2(q[0] - c[0], q[1] - c[1]);
                if (r1 - r2).abs() > 2.0 * tol {
                    return bad(
                        "an arc whose end points are equidistant from its centre",
                        Some(&format!(
                            "\"reason\":\"arc-radius-mismatch\",\"index\":{i},\"radii\":[{},{}]",
                            fmt_json_f64(r1),
                            fmt_json_f64(r2)
                        )),
                    );
                }
                let radius = (r1 + r2) / 2.0;
                if radius <= 2.0 * tol {
                    return bad(
                        "an arc radius greater than twice the tolerance",
                        Some(&format!("\"index\":{i}")),
                    );
                }
                let ccw_flag = ccw.unwrap_or(true);
                let a0 = atan2(p[1] - c[1], p[0] - c[0]);
                let a1 = atan2(q[1] - c[1], q[0] - c[0]);
                let arc_sweep = if ccw_flag {
                    wrap_positive(a0, a1)
                } else {
                    wrap_positive(a1, a0)
                };
                if dist3([p[0], p[1], 0.0], [q[0], q[1], 0.0]) <= tol {
                    return bad(
                        "an arc with distinct end points (split a full circle in two)",
                        Some(&format!("\"index\":{i}")),
                    );
                }
                if c[0] < 0.0 || (c[0] > 0.0 && c[0] <= radius + 2.0 * tol) {
                    return partial(
                        "an arc centred on the axis (sphere) or farther from it than its radius (torus)",
                        format!(
                            "{{\"reason\":\"torus-degenerate\",\"index\":{i},\"centerRadius\":{},\"arcRadius\":{}}}",
                            fmt_json_f64(c[0]),
                            fmt_json_f64(radius)
                        ),
                    );
                }
                let arc = ArcInfo {
                    c,
                    radius,
                    a0,
                    sweep: arc_sweep,
                    ccw: ccw_flag,
                };
                let dir_sign = if ccw_flag { 1.0 } else { -1.0 };
                for j in 1..ARC_SAMPLES {
                    let t = a0 + dir_sign * ((arc_sweep * (j as f64)) / (ARC_SAMPLES as f64));
                    let point: P2 = [c[0] + radius * cos(t), c[1] + radius * sin(t)];
                    if point[0] < -tol {
                        return partial(
                            "an arc that stays on one side of the axis",
                            format!("{{\"reason\":\"arc-crosses-axis\",\"index\":{i}}}"),
                        );
                    }
                    ring.push(point);
                }
                segs.push(Seg {
                    from,
                    to,
                    arc: Some(arc),
                    curve: None,
                });
            }
        }
    }

    if !closed {
        ring.push(last);
    }
    if let Some(crossing) = ring_defect(&[ring.as_slice()], tol, "profile") {
        let ids = crossing.ids_json_fields();
        let extra = if ids.is_empty() {
            format!("\"reason\":{}", json_quote(&crossing.reason))
        } else {
            format!("\"reason\":{},{ids}", json_quote(&crossing.reason))
        };
        return bad(crossing.expected, Some(&extra));
    }
    if !(area2(&ring) > 0.0) {
        return bad("a profile counter-clockwise in the (radius, z) plane", None);
    }
    if !full && (angle * rmax <= 2.0 * tol || (TWO_PI - angle) * rmax <= 2.0 * tol) {
        return bad(
            "an angle whose arc and gap are longer than twice the tolerance",
            Some(&format!("\"angle\":{}", fmt_json_f64(angle))),
        );
    }

    let seg_count = segs.len();
    let mut ctx = RevolveCtx {
        asm,
        frame,
        tol,
        sweep,
        full,
        label: options
            .label
            .clone()
            .unwrap_or_else(|| "revolve".to_string()),
        role: options.role.clone().unwrap_or_default(),
        corners,
        segs,
        rings: BTreeMap::new(),
        profile_edges: BTreeMap::new(),
        seam_memo: BTreeMap::new(),
    };

    let mut faces: Vec<usize> = Vec::with_capacity(seg_count + if full { 0 } else { 2 });

    for i in 0..seg_count {
        let s = ctx.segs[i].clone();
        let p = ctx.corners[s.from];
        let q = ctx.corners[s.to];
        let name = format!("s{i}");

        if let Some(ref curve) = s.curve {
            let f = ctx.nurbs_face(i, curve, p, q, &name)?;
            faces.push(f);
            continue;
        }

        if s.arc.is_none() && p[1] == q[1] {
            let outward = q[0] > p[0];
            let frame = ctx.local(
                [0.0, 0.0, p[1]],
                [0.0, 0.0, if outward { -1.0 } else { 1.0 }],
                [1.0, 0.0, 0.0],
            );
            let surface = ctx.asm.surface(Surface::Plane { frame });
            let (big_index, small_index) = if p[0] > q[0] {
                (s.from, s.to)
            } else {
                (s.to, s.from)
            };
            let big = ctx.ring_at(big_index).expect("outer ring radius > 0");
            let small = ctx.ring_at(small_index);
            let loops: Vec<Vec<LoopEdge>> = if full {
                match small {
                    None => vec![vec![big]],
                    Some(sm) => vec![vec![big], vec![sm]],
                }
            } else {
                let s1 = ctx.seam1(i);
                let s0 = ctx.seam0(i);
                match small {
                    None => vec![vec![big, s1, s0]],
                    Some(sm) => vec![vec![big, s1, sm, s0]],
                }
            };
            faces.push(ctx.add(surface, &loops, false, &name)?);
            continue;
        }

        let up = match s.arc {
            None => q[1] > p[1],
            Some(a) => a.ccw,
        };
        let (low_index, high_index) = if up { (s.from, s.to) } else { (s.to, s.from) };
        let lo = ctx.corners[low_index];
        let hi = ctx.corners[high_index];

        let surface = match s.arc {
            None => {
                if p[0] == q[0] {
                    let f = ctx.local([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
                    ctx.asm.surface(Surface::Cylinder {
                        frame: f,
                        radius: lo[0],
                    })
                } else {
                    let f = ctx.local([0.0, 0.0, lo[1]], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
                    ctx.asm.surface(Surface::Cone {
                        frame: f,
                        radius: lo[0],
                        half_angle: atan2(hi[0] - lo[0], hi[1] - lo[1]),
                    })
                }
            }
            Some(a) if a.c[0] == 0.0 => {
                let f = ctx.local([0.0, 0.0, a.c[1]], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
                ctx.asm.surface(Surface::Sphere {
                    frame: f,
                    radius: a.radius,
                })
            }
            Some(a) => {
                let f = ctx.local([0.0, 0.0, a.c[1]], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]);
                ctx.asm.surface(Surface::Torus {
                    frame: f,
                    major: a.c[0],
                    minor: a.radius,
                })
            }
        };

        let low_ring = ctx.ring_at(low_index);
        let high_ring = ctx.ring_at(high_index);
        let low_is_none = low_ring.is_none();
        let low_loop = match low_ring {
            Some(e) => e,
            None => {
                let p_lo = ctx.at(lo, 0.0);
                let v = ctx.asm.vertex(p_lo);
                LoopEdge::with_span(ctx.asm.degenerate_edge(v), [sweep, 0.0])
            }
        };
        let high_loop = match high_ring {
            Some(e) => e,
            None => {
                let p_hi = ctx.at(hi, 0.0);
                let v = ctx.asm.vertex(p_hi);
                LoopEdge::with_span(ctx.asm.degenerate_edge(v), [-sweep, 0.0])
            }
        };
        let right = ctx.seam1(i);
        let left = ctx.seam0(i);
        let loop_edges = if low_is_none {
            [right, high_loop, left, low_loop]
        } else {
            [low_loop, right, high_loop, left]
        };
        faces.push(ctx.add(surface, &[loop_edges], !up, &name)?);
    }

    if !full {
        let axis: Option<LoopEdge> = if closed {
            None
        } else {
            let p_last = ctx.pt([0.0, 0.0, last[1]]);
            let p_first = ctx.pt([0.0, 0.0, first[1]]);
            Some(ctx.asm.line(p_last, p_first))
        };
        let cap0_frame = ctx.local([0.0, 0.0, 0.0], [0.0, -1.0, 0.0], [1.0, 0.0, 0.0]);
        let cap1_frame = ctx.local(
            [0.0, 0.0, 0.0],
            [-sin(sweep), cos(sweep), 0.0],
            [cos(sweep), sin(sweep), 0.0],
        );
        let cap0 = ctx.asm.surface(Surface::Plane { frame: cap0_frame });
        let cap1 = ctx.asm.surface(Surface::Plane { frame: cap1_frame });

        let mut loop0: Vec<LoopEdge> = (0..seg_count).map(|i| ctx.seam0(i)).collect();
        let mut loop1: Vec<LoopEdge> = (0..seg_count).map(|i| ctx.seam1(i)).collect();
        if let Some(ax) = axis {
            loop0.push(ax.clone());
            loop1.push(ax);
        }
        faces.push(ctx.add(cap0, &[loop0], false, "cap0")?);
        faces.push(ctx.add(cap1, &[loop1], false, "cap1")?);
    }

    ctx.asm.shell(faces);
    ctx.asm.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::validate::validate;
    use crate::brep::vec::{HALF_PI, PI};

    #[test]
    fn hemisphere_and_partial_sphere_from_arc_profile() {
        // Hemisphere: radius 2, flat bottom at z = 0, arc centered at (0, 0) to pole (0, 2)
        let r = 2.0;
        let hemi = revolve_profile(&RevolveProfileOptions {
            start: [0.0, 0.0],
            segments: vec![
                ProfileSegment::Line { to: [r, 0.0] },
                ProfileSegment::Arc {
                    to: [0.0, r],
                    center: [0.0, 0.0],
                    ccw: Some(true),
                },
            ],
            angle: None,
            frame: None,
            tol: None,
            max_tol: None,
            label: Some("hemi".into()),
            role: None,
        })
        .unwrap();
        let report = validate(&hemi);
        assert!(report.ok, "issues: {:?}", report.issues);
        let m = measure(&hemi).unwrap();
        let expected_vol = (2.0 / 3.0) * PI * r * r * r;
        let expected_area = 3.0 * PI * r * r;
        assert!((m.volume - expected_vol).abs() < 1e-10);
        assert!((m.area - expected_area).abs() < 1e-10);

        // Quarter turn (pi/2) wedge of the hemisphere with cap0 and cap1
        let wedge = revolve_profile(&RevolveProfileOptions {
            start: [0.0, 0.0],
            segments: vec![
                ProfileSegment::Line { to: [r, 0.0] },
                ProfileSegment::Arc {
                    to: [0.0, r],
                    center: [0.0, 0.0],
                    ccw: Some(true),
                },
            ],
            angle: Some(HALF_PI),
            frame: None,
            tol: None,
            max_tol: None,
            label: Some("wedge".into()),
            role: None,
        })
        .unwrap();
        let report = validate(&wedge);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert_eq!(wedge.faces.len(), 4);
        assert_eq!(wedge.faces[2].label, "wedge.cap0");
        assert_eq!(wedge.faces[3].label, "wedge.cap1");
        let wm = measure(&wedge).unwrap();
        assert!((wm.volume - expected_vol / 4.0).abs() < 1e-10);
    }

    #[test]
    fn closed_arc_torus_and_nurbs_vase_validate_and_measure() {
        // Torus from two semicircles centered at (4, 0) with radius 1
        let torus = revolve_profile(&RevolveProfileOptions {
            start: [5.0, 0.0],
            segments: vec![
                ProfileSegment::Arc {
                    to: [3.0, 0.0],
                    center: [4.0, 0.0],
                    ccw: Some(true),
                },
                ProfileSegment::Arc {
                    to: [5.0, 0.0],
                    center: [4.0, 0.0],
                    ccw: Some(true),
                },
            ],
            angle: None,
            frame: None,
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap();
        assert!(validate(&torus).ok);
        let tm = measure(&torus).unwrap();
        assert!((tm.volume - 2.0 * PI * PI * 4.0 * 1.0 * 1.0).abs() < 1e-9);

        // NURBS vase matching revolve-nurbs.unit.test.ts BODY
        let wall = nurbs_segment(
            &[
                [0.4, 0.0],
                [0.7, 0.6],
                [0.7, 1.2],
                [0.7, 1.8],
                [0.5, 2.4],
            ],
            &InterpolateOptions {
                degree: Some(3),
                ..Default::default()
            },
        )
        .unwrap();
        let vase = revolve_profile(&RevolveProfileOptions {
            start: [0.0, 0.0],
            segments: vec![
                ProfileSegment::Line { to: [0.4, 0.0] },
                wall,
                ProfileSegment::Line { to: [0.0, 2.4] },
            ],
            angle: None,
            frame: None,
            tol: None,
            max_tol: None,
            label: Some("vase".into()),
            role: None,
        })
        .unwrap();
        let report = validate(&vase);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert_eq!(report.shells[0].euler, 2);
        assert_eq!(vase.faces.len(), 3);
        let vm = measure(&vase).unwrap();
        assert!(vm.volume > 2.5 && vm.volume < 4.5);

        // Degree-1 NURBS frustum matches exact frustum volume within quadrature bound
        let frustum_seg = nurbs_segment(
            &[[0.4, 0.0], [0.5, 2.4]],
            &InterpolateOptions {
                degree: Some(1),
                ..Default::default()
            },
        )
        .unwrap();
        let frustum = revolve_profile(&RevolveProfileOptions {
            start: [0.0, 0.0],
            segments: vec![
                ProfileSegment::Line { to: [0.4, 0.0] },
                frustum_seg,
                ProfileSegment::Line { to: [0.0, 2.4] },
            ],
            angle: None,
            frame: None,
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap();
        assert!(validate(&frustum).ok);
        let exact = (PI * 2.4 * (0.4 * 0.4 + 0.4 * 0.5 + 0.5 * 0.5)) / 3.0;
        let fm = measure(&frustum).unwrap();
        assert!(((fm.volume - exact).abs() / exact) < 5e-3);
    }

    #[test]
    fn revolve_profile_rejects_partial_nurbs_and_degenerate_torus() {
        let wall = nurbs_segment(
            &[[1.5, 0.0], [2.0, 1.5], [1.5, 3.0]],
            &InterpolateOptions::default(),
        )
        .unwrap();
        let err = revolve_profile(&RevolveProfileOptions {
            start: [0.0, 0.0],
            segments: vec![
                ProfileSegment::Line { to: [1.5, 0.0] },
                wall,
                ProfileSegment::Line { to: [0.0, 3.0] },
            ],
            angle: Some(PI),
            frame: None,
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"reason\":\"nurbs-partial-turn\""));

        // Horn/spindle torus (center radius <= arc radius) fails closed with model-partial
        let err = revolve_profile(&RevolveProfileOptions {
            start: [2.0, 0.0],
            segments: vec![
                ProfileSegment::Arc {
                    to: [0.2, 0.0],
                    center: [1.0, 0.0],
                    ccw: Some(true),
                },
                ProfileSegment::Arc {
                    to: [2.0, 0.0],
                    center: [1.0, 0.0],
                    ccw: Some(true),
                },
            ],
            angle: None,
            frame: None,
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument"); // radius mismatch first
        assert!(err.detail_json.contains("\"reason\":\"arc-radius-mismatch\""));

        let err = revolve_profile(&RevolveProfileOptions {
            start: [2.0, 0.0],
            segments: vec![
                ProfileSegment::Arc {
                    to: [1.0, 1.0],
                    center: [1.0, 0.0],
                    ccw: Some(true),
                },
                ProfileSegment::Line { to: [1.0, 0.0] },
                ProfileSegment::Line { to: [2.0, 0.0] },
            ],
            angle: None,
            frame: None,
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"reason\":\"torus-degenerate\""));
    }
}
