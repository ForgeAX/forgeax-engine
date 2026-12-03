//! Exact cross-edge G0 / G1 / G2 continuity measurement on [`BrepShape`] straight from
//! exact surfaces and pcurves via central-difference normal curvature — never a tessellation.
//!
//! Matches `@forgeax/engine-modeling`'s `src/brep/continuity.ts` verbatim.

use crate::brep::adjacency::edge_uses;
use crate::brep::curves::{curve_point, curve_tangent, pcurve_point};
use crate::brep::structure::structure_error;
use crate::brep::surfaces::{surface_derivatives, surface_normal, surface_point};
use crate::brep::types::{json_quote, BrepShape, Curve, Surface};
use crate::brep::vec::{cross3, dist3, dot3, len3, madd3, neg3, scale3, unit3, P3};
use crate::dmath::atan2;
use crate::ops::bevel_full::BevelError;

/// How well two faces join along an edge, worst to best:
/// - `Open`: the two faces do not meet;
/// - `G0`: they meet in a crease;
/// - `G1`: the normals agree;
/// - `G2`: the normals and the normal curvature across the edge agree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Continuity {
    Open,
    G0,
    G1,
    G2,
}

impl Continuity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::G0 => "G0",
            Self::G1 => "G1",
            Self::G2 => "G2",
        }
    }
}

/// Optional tolerances and sample density for [`measure_continuity`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ContinuityOptions {
    /// Face-to-face distance above which an edge is `open`; default `shape.max_tol`.
    pub gap_tol: Option<f64>,
    /// Normal angle in radians above which an edge is a crease (`G0`); default `1e-4`.
    pub angle_tol: Option<f64>,
    /// Relative cross-edge normal curvature difference above which a tangent edge is only `G1`; default `0.02`.
    pub curvature_tol: Option<f64>,
    /// Samples per edge, at the midpoints of equal parameter intervals; default `9`.
    pub samples: Option<usize>,
}

/// Continuity measurement at one interior parameter sample along an edge.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContinuitySample {
    /// Edge parameter.
    pub t: f64,
    pub point: P3,
    /// Distance between the two faces' surface points at the edge's pcurves.
    pub gap: f64,
    /// Angle between the two outward face normals, radians.
    pub angle: f64,
    /// Signed normal curvature across the edge on each face (positive where the outward normal
    /// diverges, convex); `None` at a degenerate parametrisation.
    pub curvature: Option<[f64; 2]>,
    pub grade: Continuity,
}

/// Aggregated continuity across all samples of a manifold edge.
#[derive(Debug, Clone, PartialEq)]
pub struct EdgeContinuity {
    pub edge: usize,
    pub faces: [usize; 2],
    /// Both uses belong to one face (a periodic seam).
    pub seam: bool,
    /// The worst sample's grade.
    pub grade: Continuity,
    pub gap: f64,
    pub angle: f64,
    /// Largest absolute curvature difference over the samples that could evaluate curvature.
    pub curvature_jump: Option<f64>,
    /// Samples whose curvature could not be evaluated; they count as `G1` at best.
    pub unevaluated: usize,
    pub samples: Vec<ContinuitySample>,
}

/// Why an edge had no pair of faces to compare.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ContinuitySkipReason {
    Boundary,
    NonManifold,
    Degenerate,
}

impl ContinuitySkipReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Boundary => "boundary",
            Self::NonManifold => "non-manifold",
            Self::Degenerate => "degenerate",
        }
    }
}

/// Record of an edge skipped by [`measure_continuity`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContinuitySkip {
    pub edge: usize,
    pub reason: ContinuitySkipReason,
}

/// Edge counts per continuity grade.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ContinuityCounts {
    pub open: usize,
    pub g0: usize,
    pub g1: usize,
    pub g2: usize,
}

impl ContinuityCounts {
    fn bump(&mut self, grade: Continuity) {
        match grade {
            Continuity::Open => self.open += 1,
            Continuity::G0 => self.g0 += 1,
            Continuity::G1 => self.g1 += 1,
            Continuity::G2 => self.g2 += 1,
        }
    }
}

/// Full continuity report over every edge of a [`BrepShape`].
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuityReport {
    pub edges: Vec<EdgeContinuity>,
    /// Edges that carry no pair of faces to compare.
    pub skipped: Vec<ContinuitySkip>,
    pub counts: ContinuityCounts,
}

fn fmt_json_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

fn fmt_json_p3(p: P3) -> String {
    format!(
        "[{},{},{}]",
        fmt_json_f64(p[0]),
        fmt_json_f64(p[1]),
        fmt_json_f64(p[2])
    )
}

impl ContinuitySample {
    pub fn to_json(&self) -> String {
        let curv = match self.curvature {
            Some([a, b]) => format!(",\"curvature\":[{},{}]", fmt_json_f64(a), fmt_json_f64(b)),
            None => String::new(),
        };
        format!(
            "{{\"t\":{},\"point\":{},\"gap\":{},\"angle\":{}{},\"grade\":{}}}",
            fmt_json_f64(self.t),
            fmt_json_p3(self.point),
            fmt_json_f64(self.gap),
            fmt_json_f64(self.angle),
            curv,
            json_quote(self.grade.as_str())
        )
    }
}

impl EdgeContinuity {
    pub fn to_json(&self) -> String {
        let jump = match self.curvature_jump {
            Some(j) => format!(",\"curvatureJump\":{}", fmt_json_f64(j)),
            None => String::new(),
        };
        let samples: Vec<String> = self.samples.iter().map(ContinuitySample::to_json).collect();
        format!(
            "{{\"edge\":{},\"faces\":[{},{}],\"seam\":{},\"grade\":{},\"gap\":{},\"angle\":{}{},\"unevaluated\":{},\"samples\":[{}]}}",
            self.edge,
            self.faces[0],
            self.faces[1],
            self.seam,
            json_quote(self.grade.as_str()),
            fmt_json_f64(self.gap),
            fmt_json_f64(self.angle),
            jump,
            self.unevaluated,
            samples.join(",")
        )
    }
}

impl ContinuitySkip {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"edge\":{},\"reason\":{}}}",
            self.edge,
            json_quote(self.reason.as_str())
        )
    }
}

impl ContinuityReport {
    /// Serialize matching TypeScript `JSON.stringify(measureContinuity(shape, options).value)`.
    pub fn to_json(&self) -> String {
        let edges: Vec<String> = self.edges.iter().map(EdgeContinuity::to_json).collect();
        let skipped: Vec<String> = self.skipped.iter().map(ContinuitySkip::to_json).collect();
        format!(
            "{{\"edges\":[{}],\"skipped\":[{}],\"counts\":{{\"open\":{},\"G0\":{},\"G1\":{},\"G2\":{}}}}}",
            edges.join(","),
            skipped.join(","),
            self.counts.open,
            self.counts.g0,
            self.counts.g1,
            self.counts.g2
        )
    }
}

struct Side {
    normal: P3,
    curvature: Option<f64>,
    point: P3,
}

fn extent(shape: &BrepShape) -> f64 {
    let mut size: f64 = 1.0;
    for a in &shape.vertices {
        for b in &shape.vertices {
            size = size.max(dist3(a.p, b.p));
        }
    }
    size
}

/// Signed normal curvature of `surface` along the world tangent direction `w`,
/// by a central difference of the normal.
fn normal_curvature(
    surface: &Surface,
    u: f64,
    v: f64,
    w: P3,
    sign: f64,
    step: f64,
) -> Option<f64> {
    let d = surface_derivatives(surface, u, v);
    let g00 = dot3(d.du, d.du);
    let g01 = dot3(d.du, d.dv);
    let g11 = dot3(d.dv, d.dv);
    let det = g00 * g11 - g01 * g01;
    if !(g00 > 0.0) || !(g11 > 0.0) || !(det > 1e-12 * g00 * g11) {
        return None;
    }
    let r0 = dot3(w, d.du);
    let r1 = dot3(w, d.dv);
    let a = (g11 * r0 - g01 * r1) / det;
    let b = (g00 * r1 - g01 * r0) / det;
    let hp = surface_normal(surface, u + step * a, v + step * b);
    let hm = surface_normal(surface, u - step * a, v - step * b);
    if len3(hp) == 0.0 || len3(hm) == 0.0 {
        return None;
    }
    let dn = scale3(madd3(hp, hm, -1.0), 1.0 / (2.0 * step));
    Some(sign * dot3(dn, w))
}

fn side_at(
    shape: &BrepShape,
    curve: &Curve,
    coedge: usize,
    face: usize,
    t: f64,
    step: f64,
) -> Option<Side> {
    let ce = &shape.coedges[coedge];
    let f = &shape.faces[face];
    let surface = &shape.surfaces[f.surface];
    let [u, v] = pcurve_point(&ce.pcurve, t);
    let raw = surface_normal(surface, u, v);
    if len3(raw) == 0.0 {
        return None;
    }
    let sign = if f.reversed { -1.0 } else { 1.0 };
    let normal = scale3(raw, sign);
    let mut tangent = curve_tangent(curve, t);
    if len3(tangent) == 0.0 {
        return None;
    }
    if ce.reversed {
        tangent = neg3(tangent);
    }
    let across = unit3(cross3(normal, tangent));
    Some(Side {
        normal,
        curvature: normal_curvature(surface, u, v, across, sign, step),
        point: surface_point(surface, u, v),
    })
}

/// Per-edge G0 / G1 / G2 measurement straight from the exact surfaces and pcurves, never a tessellation.
/// G2 compares the normal curvature of each face in the direction across the edge.
pub fn measure_continuity(
    shape: &BrepShape,
    options: ContinuityOptions,
) -> Result<ContinuityReport, BevelError> {
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }
    let gap_tol = options.gap_tol.unwrap_or(shape.max_tol);
    let angle_tol = options.angle_tol.unwrap_or(1e-4);
    let curvature_tol = options.curvature_tol.unwrap_or(0.02);
    let n = options.samples.unwrap_or(9).max(1);
    let scale = extent(shape);
    let step = 1e-5 * scale;
    let floor = 1e-6 / scale;
    let uses = edge_uses(shape);
    let mut edges: Vec<EdgeContinuity> = Vec::new();
    let mut skipped: Vec<ContinuitySkip> = Vec::new();
    let mut counts = ContinuityCounts::default();

    for (e, edge) in shape.edges.iter().enumerate() {
        if edge.curve < 0 {
            skipped.push(ContinuitySkip {
                edge: e,
                reason: ContinuitySkipReason::Degenerate,
            });
            continue;
        }
        let list = &uses[e];
        if list.len() == 1 {
            skipped.push(ContinuitySkip {
                edge: e,
                reason: ContinuitySkipReason::Boundary,
            });
            continue;
        }
        if list.len() != 2 {
            skipped.push(ContinuitySkip {
                edge: e,
                reason: ContinuitySkipReason::NonManifold,
            });
            continue;
        }
        let a = list[0];
        let b = list[1];
        let curve = &shape.curves[edge.curve as usize];
        let mut samples: Vec<ContinuitySample> = Vec::with_capacity(n);
        for i in 0..n {
            let t = edge.t0 + ((edge.t1 - edge.t0) * ((i as f64) + 0.5)) / (n as f64);
            let Some(sa) = side_at(shape, curve, a.coedge, a.face, t, step) else {
                continue;
            };
            let Some(sb) = side_at(shape, curve, b.coedge, b.face, t, step) else {
                continue;
            };
            let gap = dist3(sa.point, sb.point);
            let angle = atan2(len3(cross3(sa.normal, sb.normal)), dot3(sa.normal, sb.normal));
            let curvature = match (sa.curvature, sb.curvature) {
                (Some(ca), Some(cb)) => Some([ca, cb]),
                _ => None,
            };
            let grade = if gap > gap_tol {
                Continuity::Open
            } else if angle > angle_tol {
                Continuity::G0
            } else if let Some([ca, cb]) = curvature {
                if (ca - cb).abs() > curvature_tol * ca.abs().max(cb.abs()) + floor {
                    Continuity::G1
                } else {
                    Continuity::G2
                }
            } else {
                Continuity::G1
            };
            samples.push(ContinuitySample {
                t,
                point: curve_point(curve, t),
                gap,
                angle,
                curvature,
                grade,
            });
        }
        if samples.is_empty() {
            skipped.push(ContinuitySkip {
                edge: e,
                reason: ContinuitySkipReason::Degenerate,
            });
            continue;
        }
        let mut grade = Continuity::G2;
        let mut gap: f64 = 0.0;
        let mut angle: f64 = 0.0;
        let mut jump: Option<f64> = None;
        let mut unevaluated: usize = 0;
        for s in &samples {
            grade = grade.min(s.grade);
            gap = gap.max(s.gap);
            angle = angle.max(s.angle);
            match s.curvature {
                None => unevaluated += 1,
                Some([ca, cb]) => {
                    let diff = (ca - cb).abs();
                    jump = Some(jump.unwrap_or(0.0).max(diff));
                }
            }
        }
        counts.bump(grade);
        edges.push(EdgeContinuity {
            edge: e,
            faces: [a.face, b.face],
            seam: a.face == b.face,
            grade,
            gap,
            angle,
            curvature_jump: jump,
            unevaluated,
            samples,
        });
    }

    Ok(ContinuityReport {
        edges,
        skipped,
        counts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::test_fixtures::*;
    use crate::brep::types::PCurve;
    use crate::brep::vec::HALF_PI;

    #[test]
    fn box_edges_are_all_g0_ninety_degree_creases() {
        let b = make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body");
        let rep = measure_continuity(&b, ContinuityOptions::default()).expect("continuity");
        assert_eq!(rep.edges.len(), 12);
        assert!(rep.skipped.is_empty());
        assert_eq!(rep.counts.g0, 12);
        assert_eq!(rep.counts.open, 0);
        assert_eq!(rep.counts.g1, 0);
        assert_eq!(rep.counts.g2, 0);
        for e in &rep.edges {
            assert!(!e.seam);
            assert_eq!(e.grade, Continuity::G0);
            assert!(e.gap < 1e-12);
            assert!((e.angle - HALF_PI).abs() < 1e-12);
            assert_eq!(e.samples.len(), 9);
            assert_eq!(e.unevaluated, 0);
            assert!(e.curvature_jump.unwrap() < 1e-9);
        }
    }

    #[test]
    fn cylinder_seam_is_g2_and_rim_edges_are_g0_sphere_skips_poles() {
        let cyl = make_cylinder(1.5, 3.0, 0.0);
        let rep = measure_continuity(&cyl, ContinuityOptions::default()).unwrap();
        assert_eq!(rep.edges.len(), 3);
        assert_eq!(rep.counts.g0, 2);
        assert_eq!(rep.counts.g2, 1);
        let seam = rep.edges.iter().find(|e| e.seam).expect("seam edge");
        assert_eq!(seam.grade, Continuity::G2);
        assert!(seam.gap < 1e-12);
        assert!(seam.angle < 1e-12);
        assert!(seam.curvature_jump.unwrap() < 1e-6);

        // Sphere has 2 degenerate pole edges (skipped) and 1 G2 meridian seam
        let sp = make_sphere(2.0);
        let sp_rep = measure_continuity(&sp, ContinuityOptions::default()).unwrap();
        assert_eq!(sp_rep.edges.len(), 1);
        assert!(sp_rep.edges[0].seam);
        assert_eq!(sp_rep.edges[0].grade, Continuity::G2);
        assert_eq!(sp_rep.skipped.len(), 2);
        assert!(sp_rep
            .skipped
            .iter()
            .all(|s| s.reason == ContinuitySkipReason::Degenerate));
    }

    #[test]
    fn tangent_plane_to_cylinder_join_is_g1_with_expected_curvature_jump() {
        let r = 0.5;
        let join = make_tangent_plane_cylinder_join(r);
        let rep = measure_continuity(&join, ContinuityOptions::default()).unwrap();
        // 1 interior shared edge (edge 0), 6 boundary edges skipped
        assert_eq!(rep.edges.len(), 1);
        assert_eq!(rep.skipped.len(), 6);
        assert!(rep
            .skipped
            .iter()
            .all(|s| s.reason == ContinuitySkipReason::Boundary));
        let e = &rep.edges[0];
        assert_eq!(e.edge, 0);
        assert!(!e.seam);
        assert_eq!(e.grade, Continuity::G1);
        assert!(e.gap < 1e-12);
        assert!(e.angle < 1e-12);
        // Plane curvature = 0, cylinder curvature = 1/r = 2.0 => jump ~ 2.0
        let jump = e.curvature_jump.expect("curvature jump");
        assert!((jump - 1.0 / r).abs() < 1e-4, "jump={jump}");

        // Perturbing the pcurve on one side opens the edge beyond gapTol => Open
        let mut gapped = join.clone();
        if let PCurve::Line { ref mut o, .. } = gapped.coedges[0].pcurve {
            o[0] -= 0.01;
        }
        let open_rep = measure_continuity(&gapped, ContinuityOptions::default()).unwrap();
        assert_eq!(open_rep.edges[0].grade, Continuity::Open);
        assert_eq!(open_rep.counts.open, 1);

        // JSON serialization matches TS schema
        let json = rep.to_json();
        assert!(json.contains("\"grade\":\"G1\""));
        assert!(json.contains("\"curvatureJump\":"));
        assert!(json.contains("\"counts\":{\"open\":0,\"G0\":0,\"G1\":1,\"G2\":0}"));
        assert!(json.contains("\"reason\":\"boundary\""));
    }
}
