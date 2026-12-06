//! Exact B-Rep data types, limits, closed error detail codes, hints, and structured error helpers
//! matching `@forgeax/engine-modeling`'s `src/brep/types.ts`.

use crate::brep::vec::{P2, P3};
use crate::nurbs::types::{NurbsCurve, NurbsSurface};
use crate::ops::bevel_full::BevelError;

/// Largest shape a session keeps (matching `BREP_LIMITS` in `src/brep/types.ts`).
pub const BREP_LIMITS_FACES: usize = 4096;
pub const BREP_LIMITS_EDGES: usize = 4096;

/// Sentinel curve index for a degenerate edge (pole or cone apex): `v0 == v1`, one coedge uses it.
pub const DEGENERATE_CURVE: i32 = -1;

/// Right-handed orthonormal frame, `y = z x x`; stored so no consumer recomputes it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Frame {
    pub o: P3,
    pub x: P3,
    pub y: P3,
    pub z: P3,
}

/// Discriminant tag for [`Surface`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SurfaceKind {
    Plane,
    Cylinder,
    Sphere,
    Cone,
    Torus,
    Nurbs,
}

impl SurfaceKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Plane => "plane",
            Self::Cylinder => "cylinder",
            Self::Sphere => "sphere",
            Self::Cone => "cone",
            Self::Torus => "torus",
            Self::Nurbs => "nurbs",
        }
    }
}

/// Analytic and rational B-spline surfaces.
///
/// `u`/`v` meaning is fixed per kind and the outward normal is `dp/du x dp/dv`:
/// - `Plane`: `p = o + u x + v y`
/// - `Cylinder`: `o + r(cos u x + sin u y) + v z`
/// - `Sphere`: `o + r(cos v (cos u x + sin u y) + sin v z)`, `v` in `[-pi/2, pi/2]`
/// - `Cone`: `o + (r + v sin a)(cos u x + sin u y) + v cos a z` (`radius` at `v = 0`)
/// - `Torus`: `o + (R + r cos v)(cos u x + sin u y) + r sin v z`
/// - `Nurbs`: rational B-spline surface evaluated by `crate::nurbs`
#[derive(Debug, Clone, PartialEq)]
pub enum Surface {
    Plane {
        frame: Frame,
    },
    Cylinder {
        frame: Frame,
        radius: f64,
    },
    Sphere {
        frame: Frame,
        radius: f64,
    },
    Cone {
        frame: Frame,
        /// Radius at `v = 0`.
        radius: f64,
        half_angle: f64,
    },
    Torus {
        frame: Frame,
        major: f64,
        minor: f64,
    },
    Nurbs(NurbsSurface),
}

impl Surface {
    pub const fn kind(&self) -> SurfaceKind {
        match self {
            Self::Plane { .. } => SurfaceKind::Plane,
            Self::Cylinder { .. } => SurfaceKind::Cylinder,
            Self::Sphere { .. } => SurfaceKind::Sphere,
            Self::Cone { .. } => SurfaceKind::Cone,
            Self::Torus { .. } => SurfaceKind::Torus,
            Self::Nurbs(_) => SurfaceKind::Nurbs,
        }
    }

    pub const fn kind_str(&self) -> &'static str {
        self.kind().as_str()
    }

    pub const fn frame(&self) -> Option<&Frame> {
        match self {
            Self::Plane { frame }
            | Self::Cylinder { frame, .. }
            | Self::Sphere { frame, .. }
            | Self::Cone { frame, .. }
            | Self::Torus { frame, .. } => Some(frame),
            Self::Nurbs(_) => None,
        }
    }
}

/// 3D curves: `Line` `o + t d` (`|d| = 1`), `Circle` `o + r(cos t x + sin t y)`,
/// `Ellipse` `o + a cos t x + b sin t y`, or `Nurbs`.
#[derive(Debug, Clone, PartialEq)]
pub enum Curve {
    Line { o: P3, d: P3 },
    Circle { frame: Frame, radius: f64 },
    Ellipse { frame: Frame, a: f64, b: f64 },
    Nurbs(NurbsCurve),
}

impl Curve {
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::Line { .. } => "line",
            Self::Circle { .. } => "circle",
            Self::Ellipse { .. } => "ellipse",
            Self::Nurbs(_) => "nurbs",
        }
    }
}

/// A curve in the `(u, v)` of one face, parameterized by the parameter of the edge it trims
/// (so `surface(pcurve(t)) = curve(t)`):
/// - `Line`: `o + t d`
/// - `Circle`: `c + r (cos(dir * t + phase), sin(dir * t + phase))` with `dir` in `{1, -1}`
/// - `Nurbs`: 2D NURBS trim in `(u, v)` with control points `[u, v, 0]`
#[derive(Debug, Clone, PartialEq)]
pub enum PCurve {
    Line {
        o: P2,
        d: P2,
    },
    Circle {
        c: P2,
        r: f64,
        phase: f64,
        dir: i8,
    },
    Nurbs(NurbsCurve),
}

impl PCurve {
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::Line { .. } => "line",
            Self::Circle { .. } => "circle",
            Self::Nurbs(_) => "nurbs",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Vertex {
    pub p: P3,
    pub tol: f64,
}

/// `curve == -1` (`DEGENERATE_CURVE`) is a degenerate edge (a pole or apex):
/// `v0 == v1` and exactly one coedge uses it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Edge {
    pub curve: i32,
    pub t0: f64,
    pub t1: f64,
    pub v0: usize,
    pub v1: usize,
    pub tol: f64,
}

impl Edge {
    #[inline]
    pub const fn is_degenerate(&self) -> bool {
        self.curve < 0
    }

    #[inline]
    pub const fn curve_index(&self) -> Option<usize> {
        if self.curve >= 0 {
            Some(self.curve as usize)
        } else {
            None
        }
    }
}

/// One use of an edge by a face; `reversed` traverses the edge from `t1` to `t0`.
#[derive(Debug, Clone, PartialEq)]
pub struct Coedge {
    pub edge: usize,
    pub reversed: bool,
    pub pcurve: PCurve,
}

/// Coedges head to tail in `(u, v)`; outer loops run counter-clockwise, holes clockwise.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Loop {
    pub coedges: Vec<usize>,
    pub outer: bool,
}

/// `reversed` flips the outward normal relative to `dp/du x dp/dv`; loops keep their `(u, v)` orientation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Face {
    pub surface: usize,
    pub loops: Vec<usize>,
    pub reversed: bool,
    pub label: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shell {
    pub faces: Vec<usize>,
}

/// Immutable-by-convention, hashable, serializable exact B-Rep shape: plain data addressed by integer indices.
#[derive(Debug, Clone, PartialEq)]
pub struct BrepShape {
    pub tol: f64,
    pub max_tol: f64,
    pub vertices: Vec<Vertex>,
    pub curves: Vec<Curve>,
    pub surfaces: Vec<Surface>,
    pub edges: Vec<Edge>,
    pub coedges: Vec<Coedge>,
    pub loops: Vec<Loop>,
    pub faces: Vec<Face>,
    pub shells: Vec<Shell>,
}

/// Closed 16-member list of reasons an exact-stage operation reports; carried in `detail.brep`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BrepDetailCode {
    BadArgument,
    PCurveUnsupported,
    TolExceeded,
    IndexRange,
    LoopOpen,
    EdgeUse,
    PCurveMismatch,
    VertexMismatch,
    Orientation,
    FaceUnsupported,
    QuadUnsupportedSource,
    SeamMismatch,
    SelfIntersection,
    SsiTangent,
    SsiCoincident,
    SsiUnsupported,
}

/// Canonical ordered list of all 16 `BrepDetailCode` variants.
pub const ALL_BREP_DETAIL_CODES: [BrepDetailCode; 16] = [
    BrepDetailCode::BadArgument,
    BrepDetailCode::PCurveUnsupported,
    BrepDetailCode::TolExceeded,
    BrepDetailCode::IndexRange,
    BrepDetailCode::LoopOpen,
    BrepDetailCode::EdgeUse,
    BrepDetailCode::PCurveMismatch,
    BrepDetailCode::VertexMismatch,
    BrepDetailCode::Orientation,
    BrepDetailCode::FaceUnsupported,
    BrepDetailCode::QuadUnsupportedSource,
    BrepDetailCode::SeamMismatch,
    BrepDetailCode::SelfIntersection,
    BrepDetailCode::SsiTangent,
    BrepDetailCode::SsiCoincident,
    BrepDetailCode::SsiUnsupported,
];

/// Exact next-step hint for each B-Rep detail code, matching `BREP_HINTS` in `src/brep/types.ts`.
pub const BREP_HINTS: [(BrepDetailCode, &'static str); 16] = [
    (
        BrepDetailCode::BadArgument,
        "pass the argument in the form named by expected; check detail.brep for the call",
    ),
    (
        BrepDetailCode::PCurveUnsupported,
        "the edge has no closed-form pcurve here (oblique section or NURBS curve); use a plane, cylinder or sphere section, or tessellate instead",
    ),
    (
        BrepDetailCode::TolExceeded,
        "the computed curve deviates from the surfaces by more than tol; raise tol only if the deviation is acceptable, or simplify the geometry",
    ),
    (
        BrepDetailCode::IndexRange,
        "an id points outside the shape; take ids from the shape being edited, not a stale copy",
    ),
    (
        BrepDetailCode::LoopOpen,
        "the loop does not close; add the missing edge or check that edges chain head to tail",
    ),
    (
        BrepDetailCode::EdgeUse,
        "an edge is used by the wrong number of faces; a closed shell needs each edge in exactly two coedges",
    ),
    (
        BrepDetailCode::PCurveMismatch,
        "an edge pcurve does not match its 3D curve; rebuild the edge from its curve and the faces",
    ),
    (
        BrepDetailCode::VertexMismatch,
        "an edge end does not sit on its vertex; move the vertex onto the curve end or rebuild the edge",
    ),
    (
        BrepDetailCode::Orientation,
        "coedge orientations disagree across an edge; flip the offending face loop so neighbours oppose",
    ),
    (
        BrepDetailCode::FaceUnsupported,
        "this face is outside the supported family (a triangulable planar face, a trim loop closed in (u, v), or a line, circle or ellipse edge); convert it or use the mesh path",
    ),
    (
        BrepDetailCode::QuadUnsupportedSource,
        "quadrangulate accepts analytic and boolean sources only; cut, trim and merge results are not wired into the quad path yet, so quadrangulate their analytic or boolean inputs instead",
    ),
    (
        BrepDetailCode::SeamMismatch,
        "a seam edge is inconsistent with its periodic surface; this is a kernel defect, report detail.brep and the shape",
    ),
    (
        BrepDetailCode::SelfIntersection,
        "the shell crosses itself; separate or trim the overlapping faces before the operation",
    ),
    (
        BrepDetailCode::SsiTangent,
        "the two surfaces touch along a contact point; offset one surface or move the operands so they cross transversally",
    ),
    (
        BrepDetailCode::SsiCoincident,
        "two faces lie on the same surface; offset one face or remove the duplicate before the boolean",
    ),
    (
        BrepDetailCode::SsiUnsupported,
        "this surface pair has no closed-form section in the kernel; use a plane, sphere, cylinder, cone or torus pair, or mesh the operands",
    ),
];

impl BrepDetailCode {
    /// Exact kebab-case detail code carried in `detail.brep`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BadArgument => "brep-bad-argument",
            Self::PCurveUnsupported => "brep-pcurve-unsupported",
            Self::TolExceeded => "brep-tol-exceeded",
            Self::IndexRange => "brep-index-range",
            Self::LoopOpen => "brep-loop-open",
            Self::EdgeUse => "brep-edge-use",
            Self::PCurveMismatch => "brep-pcurve-mismatch",
            Self::VertexMismatch => "brep-vertex-mismatch",
            Self::Orientation => "brep-orientation",
            Self::FaceUnsupported => "brep-face-unsupported",
            Self::QuadUnsupportedSource => "brep-quad-unsupported-source",
            Self::SeamMismatch => "brep-seam-mismatch",
            Self::SelfIntersection => "brep-self-intersection",
            Self::SsiTangent => "brep-ssi-tangent",
            Self::SsiCoincident => "brep-ssi-coincident",
            Self::SsiUnsupported => "brep-ssi-unsupported",
        }
    }

    /// Outer `ModelingErrorCode` matching `OUTER` in `src/brep/types.ts`.
    pub const fn outer_code(self) -> &'static str {
        match self {
            Self::BadArgument => "model-invalid-argument",
            Self::PCurveUnsupported => "model-partial",
            Self::TolExceeded => "model-partial",
            Self::IndexRange => "model-precondition",
            Self::LoopOpen => "model-precondition",
            Self::EdgeUse => "model-precondition",
            Self::PCurveMismatch => "model-precondition",
            Self::VertexMismatch => "model-precondition",
            Self::Orientation => "model-precondition",
            Self::FaceUnsupported => "model-partial",
            Self::QuadUnsupportedSource => "model-partial",
            Self::SeamMismatch => "model-internal",
            Self::SelfIntersection => "model-precondition",
            Self::SsiTangent => "model-partial",
            Self::SsiCoincident => "model-partial",
            Self::SsiUnsupported => "model-partial",
        }
    }

    /// Default next-step hint for this B-Rep detail code.
    pub const fn hint(self) -> &'static str {
        match self {
            Self::BadArgument => BREP_HINTS[0].1,
            Self::PCurveUnsupported => BREP_HINTS[1].1,
            Self::TolExceeded => BREP_HINTS[2].1,
            Self::IndexRange => BREP_HINTS[3].1,
            Self::LoopOpen => BREP_HINTS[4].1,
            Self::EdgeUse => BREP_HINTS[5].1,
            Self::PCurveMismatch => BREP_HINTS[6].1,
            Self::VertexMismatch => BREP_HINTS[7].1,
            Self::Orientation => BREP_HINTS[8].1,
            Self::FaceUnsupported => BREP_HINTS[9].1,
            Self::QuadUnsupportedSource => BREP_HINTS[10].1,
            Self::SeamMismatch => BREP_HINTS[11].1,
            Self::SelfIntersection => BREP_HINTS[12].1,
            Self::SsiTangent => BREP_HINTS[13].1,
            Self::SsiCoincident => BREP_HINTS[14].1,
            Self::SsiUnsupported => BREP_HINTS[15].1,
        }
    }
}

/// Look up the exact B-Rep hint for `code`.
#[inline]
pub const fn brep_hint(code: BrepDetailCode) -> &'static str {
    code.hint()
}

/// Escape `s` as a JSON string literal including surrounding quotes.
pub(crate) fn json_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Construct a structured `BevelError` carrying `"brep":"<code>"` in `detail_json`
/// and the default hint from `BREP_HINTS`, matching `src/brep/types.ts:brepError`.
///
/// `extra_detail_json` may be `None`, empty, a JSON object (`"{\"face\":0}"`), or
/// comma-separated JSON key-value pairs (`"\"face\":0"`).
pub fn brep_err(
    code: BrepDetailCode,
    expected: impl Into<String>,
    extra_detail_json: Option<&str>,
) -> BevelError {
    let inner = extra_detail_json
        .map(str::trim)
        .map(|s| {
            let stripped = s
                .strip_prefix('{')
                .and_then(|t| t.strip_suffix('}'))
                .unwrap_or(s);
            stripped.trim()
        })
        .unwrap_or("");
    let detail_json = if inner.is_empty() {
        format!("{{\"brep\":\"{}\"}}", code.as_str())
    } else {
        format!("{{\"brep\":\"{}\",{inner}}}", code.as_str())
    };
    BevelError {
        code: code.outer_code(),
        message: expected.into(),
        detail_json,
        hint: Some(code.hint().to_string()),
    }
}

/// Convenience `Err(brep_err(...))` helper matching `src/brep/types.ts:brepFail`.
pub fn brep_fail<T>(
    code: BrepDetailCode,
    expected: impl Into<String>,
    extra_detail_json: Option<&str>,
) -> Result<T, BevelError> {
    Err(brep_err(code, expected, extra_detail_json))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_sixteen_detail_codes_have_hints_and_outer_codes() {
        assert_eq!(ALL_BREP_DETAIL_CODES.len(), 16);
        assert_eq!(BREP_HINTS.len(), 16);
        assert_eq!(BREP_LIMITS_FACES, 4096);
        assert_eq!(BREP_LIMITS_EDGES, 4096);

        for (i, &code) in ALL_BREP_DETAIL_CODES.iter().enumerate() {
            assert_eq!(BREP_HINTS[i].0, code);
            assert_eq!(code.hint(), BREP_HINTS[i].1);
            assert!(!code.hint().trim().is_empty());
            assert!(code.as_str().starts_with("brep-"));
            assert!(code.outer_code().starts_with("model-"));
        }

        assert_eq!(BrepDetailCode::BadArgument.outer_code(), "model-invalid-argument");
        assert_eq!(BrepDetailCode::SeamMismatch.outer_code(), "model-internal");
        assert_eq!(BrepDetailCode::SsiUnsupported.outer_code(), "model-partial");
        assert_eq!(BrepDetailCode::LoopOpen.outer_code(), "model-precondition");
    }

    #[test]
    fn brep_err_injects_brep_key_and_hint() {
        let e1 = brep_err(BrepDetailCode::LoopOpen, "edges that chain head to tail", None);
        assert_eq!(e1.code, "model-precondition");
        assert_eq!(e1.message, "edges that chain head to tail");
        assert_eq!(e1.detail_json, "{\"brep\":\"brep-loop-open\"}");
        assert_eq!(e1.hint.as_deref(), Some(brep_hint(BrepDetailCode::LoopOpen)));

        let e2 = brep_err(
            BrepDetailCode::FaceUnsupported,
            "a rectangular loop",
            Some("\"face\":3,\"reason\":\"no holes\""),
        );
        assert_eq!(
            e2.detail_json,
            "{\"brep\":\"brep-face-unsupported\",\"face\":3,\"reason\":\"no holes\"}"
        );

        let e3 = brep_err(
            BrepDetailCode::IndexRange,
            "valid index",
            Some("{\"edge\":7}"),
        );
        assert_eq!(
            e3.detail_json,
            "{\"brep\":\"brep-index-range\",\"edge\":7}"
        );
    }
}
