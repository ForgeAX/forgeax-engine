//! Shared freeform NURBS surface modeling, quality, seam, blend, and reporting types.
//!
//! Factoring these types into one leaf module eliminates circular dependencies between
//! surface tessellation, seams, blends, quality checks, analysis, highlight lines, and
//! deviation reports.

pub use crate::nurbs::types::{
    Continuity, CurveCurvature, NurbsCurve, NurbsSurface, PatchSide, SurfaceCurvature,
    SurfaceDirection, SurfaceFoot, P3, PATCH_SIDES,
};
pub use crate::ops::bevel_full::BevelError;
pub use crate::ops::region2d::{Point2, Region2, Shape2};

use crate::dmath::hypot3;

// ---- vector helpers shared across freeform modules ------------------------------------------

#[inline]
pub(crate) fn sub3(a: P3, b: P3) -> P3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub(crate) fn dot3(a: P3, b: P3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub(crate) fn cross3(a: P3, b: P3) -> P3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub(crate) fn norm3(a: P3) -> f64 {
    hypot3(a[0], a[1], a[2])
}

#[inline]
pub(crate) fn unit3(a: P3) -> P3 {
    let l = norm3(a);
    if l > 0.0 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        [0.0, 0.0, 0.0]
    }
}

#[inline]
pub(crate) fn dist3(a: P3, b: P3) -> f64 {
    norm3(sub3(a, b))
}

// ---- structured error & JSON detail helpers -------------------------------------------------

pub(crate) fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

pub(crate) fn fmt_json_slice(vals: &[f64]) -> String {
    let mut out = String::from("[");
    for (i, &v) in vals.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&fmt_json_f64(v));
    }
    out.push(']');
    out
}

pub(crate) fn fmt_json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn invalid_arg(expected: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: expected.into(),
        detail_json,
        hint: None,
    }
}

pub(crate) fn failed_precondition(
    expected: impl Into<String>,
    detail_json: String,
    hint: Option<&str>,
) -> BevelError {
    BevelError {
        code: "model-precondition",
        message: expected.into(),
        detail_json,
        hint: hint.map(str::to_string),
    }
}

/// Append comma-separated `"key":value` pairs into a `BevelError`'s `detail_json` object.
pub(crate) fn with_detail_kv(mut err: BevelError, extra_kv: &str) -> BevelError {
    let trimmed = err.detail_json.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('{') && trimmed.ends_with('}') {
        let inner = trimmed[1..trimmed.len() - 1].trim();
        err.detail_json = if inner.is_empty() {
            format!("{{{extra_kv}}}")
        } else {
            format!("{{{inner},{extra_kv}}}")
        };
    } else {
        err.detail_json = format!("{{{extra_kv}}}");
    }
    err
}

// ---- orthographic views (views.ts) ----------------------------------------------------------

/// The six orthographic views of a drawing sheet (Y up, the subject's front faces +Z).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum OrthoView {
    Front,
    Back,
    Right,
    Left,
    Top,
    Bottom,
}

/// Canonical order of all six orthographic views.
pub const ORTHO_VIEW_NAMES: [OrthoView; 6] = [
    OrthoView::Front,
    OrthoView::Back,
    OrthoView::Right,
    OrthoView::Left,
    OrthoView::Top,
    OrthoView::Bottom,
];

/// Right-handed view frame: `right` and `up` span the drawing plane, `toward`
/// points from the subject to the viewer (`right x up = toward`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewFrame {
    pub right: P3,
    pub up: P3,
    pub toward: P3,
}

impl ViewFrame {
    /// `[u, v, w]` of a world point in this view frame.
    #[inline]
    pub fn to_view(&self, p: P3) -> P3 {
        [dot3(p, self.right), dot3(p, self.up), dot3(p, self.toward)]
    }

    /// World point of view coordinates `(u, v)` at depth `w`.
    #[inline]
    pub fn from_view(&self, uv: Point2, w: f64) -> P3 {
        [
            uv[0] * self.right[0] + uv[1] * self.up[0] + w * self.toward[0],
            uv[0] * self.right[1] + uv[1] * self.up[1] + w * self.toward[1],
            uv[0] * self.right[2] + uv[1] * self.up[2] + w * self.toward[2],
        ]
    }
}

impl OrthoView {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Front => "front",
            Self::Back => "back",
            Self::Right => "right",
            Self::Left => "left",
            Self::Top => "top",
            Self::Bottom => "bottom",
        }
    }

    pub const fn frame(self) -> ViewFrame {
        match self {
            Self::Front => ViewFrame {
                right: [1.0, 0.0, 0.0],
                up: [0.0, 1.0, 0.0],
                toward: [0.0, 0.0, 1.0],
            },
            Self::Back => ViewFrame {
                right: [-1.0, 0.0, 0.0],
                up: [0.0, 1.0, 0.0],
                toward: [0.0, 0.0, -1.0],
            },
            Self::Right => ViewFrame {
                right: [0.0, 0.0, -1.0],
                up: [0.0, 1.0, 0.0],
                toward: [1.0, 0.0, 0.0],
            },
            Self::Left => ViewFrame {
                right: [0.0, 0.0, 1.0],
                up: [0.0, 1.0, 0.0],
                toward: [-1.0, 0.0, 0.0],
            },
            Self::Top => ViewFrame {
                right: [1.0, 0.0, 0.0],
                up: [0.0, 0.0, -1.0],
                toward: [0.0, 1.0, 0.0],
            },
            Self::Bottom => ViewFrame {
                right: [1.0, 0.0, 0.0],
                up: [0.0, 0.0, 1.0],
                toward: [0.0, -1.0, 0.0],
            },
        }
    }

    #[inline]
    pub fn to_view(self, p: P3) -> P3 {
        self.frame().to_view(p)
    }

    #[inline]
    pub fn from_view(self, uv: Point2, w: f64) -> P3 {
        self.frame().from_view(uv, w)
    }
}

// ---- report primitives (report.ts) ----------------------------------------------------------

/// How much a reported issue matters: `Error` and `Warn` fail a check, `Info` records a fact.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Severity {
    Error,
    Warn,
    Info,
}

impl Severity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
        }
    }
}

/// Why a gate did not evaluate an invariant on a subject.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum UncheckedReason {
    MissingInput,
    NotRequested,
    Unsupported,
    Budget,
    SessionPoisoned,
}

impl UncheckedReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MissingInput => "missing-input",
            Self::NotRequested => "not-requested",
            Self::Unsupported => "unsupported",
            Self::Budget => "budget",
            Self::SessionPoisoned => "session-poisoned",
        }
    }
}

/// One finding of a check report: its closed code, severity, and serialized detail object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Issue<C> {
    pub code: C,
    pub severity: Severity,
    pub detail_json: String,
}

/// Count of evaluated subjects for one issue code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedCount<C> {
    pub code: C,
    pub subjects: usize,
}

/// Subjects left unchecked for one code and reason (`sample` holds at most 8 names).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UncheckedGroup<C> {
    pub code: C,
    pub reason: UncheckedReason,
    pub subjects: usize,
    pub sample: Vec<String>,
}

/// Gate coverage: evaluated counts and unchecked groups per closed issue code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Coverage<C> {
    pub checked: Vec<CheckedCount<C>>,
    pub unchecked: Vec<UncheckedGroup<C>>,
}

// ---- shared surface-quality / seam / patch types --------------------------------------------

/// Kind of transition patch (`PatchTransition.kind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum TransitionKind {
    Blend,
    Corner,
}

impl TransitionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Blend => "blend",
            Self::Corner => "corner",
        }
    }
}

/// Contact continuity of a transition patch (`G1` or `G2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum TransitionContinuity {
    G1,
    G2,
}

impl TransitionContinuity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::G1 => "G1",
            Self::G2 => "G2",
        }
    }

    pub const fn to_continuity(self) -> Continuity {
        match self {
            Self::G1 => Continuity::G1,
            Self::G2 => Continuity::G2,
        }
    }
}

/// Metadata identifying a blend band or setback-corner transition patch.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PatchTransition {
    pub kind: TransitionKind,
    pub continuity: TransitionContinuity,
    /// Largest gap its contact edges hold (a blend's fit target, `tolerance / 2`).
    pub gap: Option<f64>,
}

/// Partner side of a [`SurfaceSeam`]: either a patch side or a trim loop index (`trimK`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SeamSideB {
    Side(PatchSide),
    Trim(usize),
}

impl SeamSideB {
    const fn ord_key(self) -> (u8, usize) {
        match self {
            Self::Side(PatchSide::U0) => (0, 0),
            Self::Side(PatchSide::U1) => (0, 1),
            Self::Side(PatchSide::V0) => (0, 2),
            Self::Side(PatchSide::V1) => (0, 3),
            Self::Trim(k) => (1, k),
        }
    }

    pub fn as_string(self) -> String {
        match self {
            Self::Side(s) => s.as_str().to_string(),
            Self::Trim(k) => format!("trim{k}"),
        }
    }
}

impl PartialOrd for SeamSideB {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SeamSideB {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.ord_key().cmp(&other.ord_key())
    }
}

/// One seam between two patches reported by surface tessellation (`surface-seams.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceSeam {
    pub a: String,
    pub side_a: PatchSide,
    pub b: String,
    pub side_b: SeamSideB,
    /// Largest distance between the owner's seam points and `b`'s own side, meters.
    pub gap: f64,
    /// Largest positional merge between the two patches' vertices, meters.
    pub weld_move: f64,
    /// Where that merge happened.
    pub weld_at: Option<P3>,
}

/// Allowed designed inflections per parametric direction on a patch.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PatchInflections {
    pub u: Option<usize>,
    pub v: Option<usize>,
}

/// Named NURBS patch with optional fairness, transition, trim, seam, and tessellation metadata.
#[derive(Debug, Clone, PartialEq)]
pub struct NamedSurface {
    pub name: String,
    pub surface: NurbsSurface,
    pub inflections: Option<PatchInflections>,
    pub transition: Option<PatchTransition>,
    /// Boundary loops of trimmed regions in normalized domain coordinates `[0, 1] x [0, 1]`.
    pub trims: Vec<Vec<Point2>>,
    /// Seams owned by this patch.
    pub seams: Vec<SurfaceSeam>,
    /// Tessellation chord criterion in meters (default 0.001).
    pub chord: Option<f64>,
    /// Tessellation angle criterion in degrees (default 12.0).
    pub angle: Option<f64>,
}

/// Which limits an edge is judged by: patch sides, edges of a transition patch, or trim edges.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EdgeClass {
    Primary,
    Blend,
    Trim,
}

impl EdgeClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Blend => "blend",
            Self::Trim => "trim",
        }
    }
}

/// Optional per-class override limits: gap (m), kink (deg), curvature and curvature-rate ratios.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct EdgeLimits {
    pub position: Option<f64>,
    pub angle: Option<f64>,
    pub curvature_ratio: Option<f64>,
    pub rate_ratio: Option<f64>,
}

/// Resolved per-class limits with all four thresholds present.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedEdgeLimits {
    pub position: f64,
    pub angle: f64,
    pub curvature_ratio: f64,
    pub rate_ratio: f64,
}

/// Surface-quality D09 limits indexed by [`EdgeClass`] (`Primary`, `Blend`, `Trim`).
pub const D09_CLASSES: [ResolvedEdgeLimits; 3] = [
    // Primary: 0.01 mm / 0.1 deg / 2% G2 / 10% G3
    ResolvedEdgeLimits {
        position: 1e-5,
        angle: 0.1,
        curvature_ratio: 0.02,
        rate_ratio: 0.1,
    },
    // Blend: 0.01 mm / 0.1 deg / 5% G2 / no G3 limit
    ResolvedEdgeLimits {
        position: 1e-5,
        angle: 0.1,
        curvature_ratio: 0.05,
        rate_ratio: f64::INFINITY,
    },
    // Trim: same as primary
    ResolvedEdgeLimits {
        position: 1e-5,
        angle: 0.1,
        curvature_ratio: 0.02,
        rate_ratio: 0.1,
    },
];

/// Look up the D09 default limits for a given [`EdgeClass`].
pub const fn d09_limits(class: EdgeClass) -> ResolvedEdgeLimits {
    match class {
        EdgeClass::Primary => D09_CLASSES[0],
        EdgeClass::Blend => D09_CLASSES[1],
        EdgeClass::Trim => D09_CLASSES[2],
    }
}

/// Worst cross-edge deviations along one known pair of sides (`measureEdge`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EdgeResidual {
    /// Largest gap, meters.
    pub gap: f64,
    /// Largest kink between cross-edge tangents, degrees.
    pub angle: f64,
    /// Largest jump of cross-edge normal curvature, 1/m.
    pub curvature: f64,
    /// Relative curvature jump (denominator at least 0.01 1/m).
    pub curvature_ratio: f64,
    /// Largest jump of cross-edge curvature rate dk/ds, 1/m^2 (G3).
    pub rate: f64,
    /// Relative curvature-rate jump (denominator at least 0.01 1/m^2).
    pub rate_ratio: f64,
    pub samples: usize,
}

// ---- shared SurfacePatch / DomainRegion / SplitCut types (surface.ts) -----------------------

/// A region of a patch's parameter domain, either directly in normalized UV or projected from an
/// orthographic view.
#[derive(Debug, Clone, PartialEq)]
pub enum DomainRegionKind {
    Uv(Region2),
    View { view: OrthoView, region: Region2 },
}

/// Domain trim or imprint region with optional per-region trim ring depth.
#[derive(Debug, Clone, PartialEq)]
pub struct DomainRegion {
    pub kind: DomainRegionKind,
    /// As a trim: depth of its quad ring in meters (overrides call-level `trim_ring`; 0 = none).
    pub ring: Option<f64>,
}

/// Faces of a patch inside a domain region, tagged with their own role, tag, and material slot.
#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceImprint {
    pub region: DomainRegion,
    /// Role of the imprinted faces (default `"imprint"`).
    pub role: Option<String>,
    pub tag: Option<String>,
    pub material: Option<String>,
}

/// Support isoparms offset from listed patch sides.
#[derive(Debug, Clone, PartialEq)]
pub struct PatchSupport {
    pub sides: Vec<PatchSide>,
    pub offsets: Vec<f64>,
}

/// Full specification of one patch in a freeform surface tessellation call (`surface.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct SurfacePatch {
    pub surface: NurbsSurface,
    pub name: Option<String>,
    pub trims: Vec<DomainRegion>,
    pub imprints: Vec<SurfaceImprint>,
    pub flip: bool,
    pub inflections: Option<PatchInflections>,
    pub transition: Option<PatchTransition>,
    pub support: Option<PatchSupport>,
}

/// Where `split_along` cuts a patch: an isoparm or a 3D curve lying on the patch.
#[derive(Debug, Clone, PartialEq)]
pub enum SplitCut {
    Iso {
        axis: SurfaceDirection,
        t: f64,
    },
    Curve {
        curve: NurbsCurve,
        tolerance: Option<f64>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ortho_view_frames_are_right_handed_and_roundtrip() {
        let p = [1.25, -2.5, 3.75];
        for view in ORTHO_VIEW_NAMES {
            let f = view.frame();
            let c = cross3(f.right, f.up);
            assert!((c[0] - f.toward[0]).abs() < 1e-12);
            assert!((c[1] - f.toward[1]).abs() < 1e-12);
            assert!((c[2] - f.toward[2]).abs() < 1e-12);
            let uvw = view.to_view(p);
            let back = view.from_view([uvw[0], uvw[1]], uvw[2]);
            assert!(dist3(p, back) < 1e-12);
        }
    }

    #[test]
    fn d09_limits_match_surface_quality_contract() {
        let primary = d09_limits(EdgeClass::Primary);
        let blend = d09_limits(EdgeClass::Blend);
        let trim = d09_limits(EdgeClass::Trim);
        assert_eq!(primary.position, 1e-5);
        assert_eq!(primary.angle, 0.1);
        assert_eq!(primary.curvature_ratio, 0.02);
        assert_eq!(primary.rate_ratio, 0.1);
        assert_eq!(blend.curvature_ratio, 0.05);
        assert!(blend.rate_ratio.is_infinite());
        assert_eq!(trim, primary);
    }

    #[test]
    fn with_detail_kv_merges_cleanly() {
        let e1 = invalid_arg("bad", "{}".to_string());
        let m1 = with_detail_kv(e1, "\"surface\":2");
        assert_eq!(m1.detail_json, "{\"surface\":2}");

        let e2 = invalid_arg("bad", "{\"degree\":0}".to_string());
        let m2 = with_detail_kv(e2, "\"surface\":1");
        assert_eq!(m2.detail_json, "{\"degree\":0,\"surface\":1}");
    }
}
