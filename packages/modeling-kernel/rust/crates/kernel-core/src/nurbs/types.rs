//! Core NURBS data types, option structs, and structured error helpers
//! matching `packages/modeling/src/nurbs.ts` and `packages/modeling/src/nurbs-surface.ts`.

use crate::ops::bevel_full::BevelError;

/// 3D Cartesian point or vector.
pub type P3 = [f64; 3];

/// 4D homogeneous control point `[w*x, w*y, w*z, w]`.
pub type H4 = [f64; 4];

/// Rational or non-rational B-spline curve (Piegl & Tiller).
#[derive(Debug, Clone, PartialEq)]
pub struct NurbsCurve {
    pub degree: usize,
    pub points: Vec<P3>,
    /// One positive weight per point; `None` means all weights are `1.0` (non-rational).
    pub weights: Option<Vec<f64>>,
    /// Non-decreasing, `points.len() + degree + 1` values.
    pub knots: Vec<f64>,
}

impl NurbsCurve {
    /// Convert control points and optional weights into homogeneous `[w*x, w*y, w*z, w]` tuples.
    pub fn to_homogeneous(&self) -> Vec<H4> {
        let mut out = Vec::with_capacity(self.points.len());
        for (i, &p) in self.points.iter().enumerate() {
            let w = self.weights.as_ref().map_or(1.0, |ws| ws[i]);
            out.push([p[0] * w, p[1] * w, p[2] * w, w]);
        }
        out
    }

    /// Reconstruct a curve from homogeneous points, omitting `weights` iff all `w == 1.0`.
    pub fn from_homogeneous(degree: usize, h: &[H4], knots: Vec<f64>) -> Self {
        let rational = h.iter().any(|pt| pt[3] != 1.0);
        let mut points = Vec::with_capacity(h.len());
        let mut weights = if rational {
            Some(Vec::with_capacity(h.len()))
        } else {
            None
        };
        for &pt in h {
            let w = pt[3];
            points.push([pt[0] / w, pt[1] / w, pt[2] / w]);
            if let Some(ws) = weights.as_mut() {
                ws.push(w);
            }
        }
        Self {
            degree,
            points,
            weights,
            knots,
        }
    }
}

/// Rational or non-rational tensor-product NURBS surface.
///
/// Control net is stored row-major (`i * nv + j`), where `i` runs along `u` (`0..nu`)
/// and `j` runs along `v` (`0..nv`), matching TypeScript `points[i][j]`.
#[derive(Debug, Clone, PartialEq)]
pub struct NurbsSurface {
    pub degree_u: usize,
    pub degree_v: usize,
    pub nu: usize,
    pub nv: usize,
    pub points: Vec<P3>,
    pub weights: Option<Vec<f64>>,
    pub knots_u: Vec<f64>,
    pub knots_v: Vec<f64>,
}

impl NurbsSurface {
    /// Access control point at grid index `(i, j)`.
    #[inline]
    pub fn point_at(&self, i: usize, j: usize) -> P3 {
        self.points[i * self.nv + j]
    }

    /// Access control weight at grid index `(i, j)` (`1.0` when non-rational).
    #[inline]
    pub fn weight_at(&self, i: usize, j: usize) -> f64 {
        self.weights
            .as_ref()
            .map_or(1.0, |ws| ws[i * self.nv + j])
    }

    /// Convert control net into flat row-major homogeneous `[w*x, w*y, w*z, w]` values.
    pub fn to_homogeneous(&self) -> Vec<H4> {
        let count = self.nu * self.nv;
        let mut out = Vec::with_capacity(count);
        for idx in 0..count {
            let p = self.points[idx];
            let w = self.weights.as_ref().map_or(1.0, |ws| ws[idx]);
            out.push([p[0] * w, p[1] * w, p[2] * w, w]);
        }
        out
    }

    /// Reconstruct a surface from a flat row-major homogeneous control net,
    /// omitting `weights` iff all `w == 1.0`.
    pub fn from_homogeneous(
        degree_u: usize,
        degree_v: usize,
        nu: usize,
        nv: usize,
        h: &[H4],
        knots_u: Vec<f64>,
        knots_v: Vec<f64>,
    ) -> Self {
        let count = nu * nv;
        let rational = h[..count].iter().any(|pt| pt[3] != 1.0);
        let mut points = Vec::with_capacity(count);
        let mut weights = if rational {
            Some(Vec::with_capacity(count))
        } else {
            None
        };
        for &pt in &h[..count] {
            let w = pt[3];
            points.push([pt[0] / w, pt[1] / w, pt[2] / w]);
            if let Some(ws) = weights.as_mut() {
                ws.push(w);
            }
        }
        Self {
            degree_u,
            degree_v,
            nu,
            nv,
            points,
            weights,
            knots_u,
            knots_v,
        }
    }

    /// Reconstruct a surface from per-line homogeneous arrays.
    ///
    /// When `columns` is `false`, `lines[u][v]` holds rows along `v` (`nu` lines of length `nv`).
    /// When `columns` is `true`, `lines[v][u]` holds columns along `u` (`nv` lines of length `nu`).
    pub fn from_homogeneous_lines(
        degree_u: usize,
        degree_v: usize,
        nu: usize,
        nv: usize,
        lines: &[Vec<H4>],
        knots_u: Vec<f64>,
        knots_v: Vec<f64>,
        columns: bool,
    ) -> Self {
        let rational = lines
            .iter()
            .any(|line| line.iter().any(|pt| pt[3] != 1.0));
        let count = nu * nv;
        let mut points = Vec::with_capacity(count);
        let mut weights = if rational {
            Some(Vec::with_capacity(count))
        } else {
            None
        };
        for u in 0..nu {
            for v in 0..nv {
                let pt = if columns { lines[v][u] } else { lines[u][v] };
                let w = pt[3];
                points.push([pt[0] / w, pt[1] / w, pt[2] / w]);
                if let Some(ws) = weights.as_mut() {
                    ws.push(w);
                }
            }
        }
        Self {
            degree_u,
            degree_v,
            nu,
            nv,
            points,
            weights,
            knots_u,
            knots_v,
        }
    }
}

/// Parametric direction of a tensor-product surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SurfaceDirection {
    U,
    V,
}

impl SurfaceDirection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::U => "u",
            Self::V => "v",
        }
    }
}

/// Boundary side of a tensor-product surface patch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PatchSide {
    U0,
    U1,
    V0,
    V1,
}

/// Canonical order of all four patch sides.
pub const PATCH_SIDES: [PatchSide; 4] = [
    PatchSide::U0,
    PatchSide::U1,
    PatchSide::V0,
    PatchSide::V1,
];

impl PatchSide {
    pub const fn opposite(self) -> Self {
        match self {
            Self::U0 => Self::U1,
            Self::U1 => Self::U0,
            Self::V0 => Self::V1,
            Self::V1 => Self::V0,
        }
    }

    pub const fn axis(self) -> SurfaceDirection {
        match self {
            Self::U0 | Self::U1 => SurfaceDirection::U,
            Self::V0 | Self::V1 => SurfaceDirection::V,
        }
    }

    pub const fn is_end(self) -> bool {
        matches!(self, Self::U1 | Self::V1)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::U0 => "u0",
            Self::U1 => "u1",
            Self::V0 => "v0",
            Self::V1 => "v1",
        }
    }
}

/// Geometric continuity grade across a boundary or extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Continuity {
    G0,
    G1,
    G2,
    G3,
}

impl Continuity {
    pub const fn order(self) -> usize {
        match self {
            Self::G0 => 0,
            Self::G1 => 1,
            Self::G2 => 2,
            Self::G3 => 3,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::G0 => "G0",
            Self::G1 => "G1",
            Self::G2 => "G2",
            Self::G3 => "G3",
        }
    }
}

/// Data-point parametrization strategy for interpolation and fitting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Parametrization {
    Uniform,
    Chord,
    Centripetal,
}

/// Closest point (foot) of a query point on a surface.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceFoot {
    pub u: f64,
    pub v: f64,
    pub point: P3,
    pub distance: f64,
}

/// Differential geometry of a surface point (Do Carmo 3.3): unit normal along `Su x Sv`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceCurvature {
    pub point: P3,
    pub su: P3,
    pub sv: P3,
    pub normal: P3,
    /// First fundamental form `[E, F, G]`.
    pub first: [f64; 3],
    /// Second fundamental form `[L, M, N]`.
    pub second: [f64; 3],
    pub gaussian: f64,
    pub mean: f64,
    /// Principal curvatures with `k1 >= k2`.
    pub k1: f64,
    pub k2: f64,
}

/// Frenet curvature quantities of a curve point.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CurveCurvature {
    pub point: P3,
    pub tangent: P3,
    pub speed: f64,
    pub curvature: f64,
    pub binormal: P3,
    /// Unit principal normal toward the center of curvature (`[0, 0, 0]` on straight parts).
    pub normal: P3,
}

/// Options for `surface_extend`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExtendOptions {
    /// `G2` (default) continues the boundary polynomial; `G1` extends linearly along the tangent.
    pub continuity: Continuity,
}

impl Default for ExtendOptions {
    fn default() -> Self {
        Self {
            continuity: Continuity::G2,
        }
    }
}

/// Options for `interpolate`.
#[derive(Debug, Clone, Default)]
pub struct InterpolateOptions {
    /// Default 3, clamped to `points.len() - 1`.
    pub degree: Option<usize>,
    /// Default `Parametrization::Centripetal`.
    pub parametrization: Option<Parametrization>,
    /// Explicit strictly increasing parameters from `0.0` to `1.0` (overrides `parametrization`).
    pub parameters: Option<Vec<f64>>,
}

/// Options for `approximate`.
#[derive(Debug, Clone)]
pub struct ApproximateOptions {
    /// Default 3, clamped to `points.len() - 1`.
    pub degree: Option<usize>,
    /// Default `Parametrization::Centripetal`.
    pub parametrization: Option<Parametrization>,
    /// Explicit strictly increasing parameters from `0.0` to `1.0`.
    pub parameters: Option<Vec<f64>>,
    /// Control point count of the fit (`degree + 1 ..= points.len()`).
    pub control_points: usize,
}

/// Options for `loft_surface`.
#[derive(Debug, Clone, Default)]
pub struct LoftSurfaceOptions {
    /// Degree across the sections (default 3, clamped to `curves.len() - 1`).
    pub degree: Option<usize>,
    /// Default `Parametrization::Chord`.
    pub parametrization: Option<Parametrization>,
    /// Explicit section parameters from `0.0` to `1.0`.
    pub parameters: Option<Vec<f64>>,
}

/// Options for `interpolate_grid`.
#[derive(Debug, Clone, Default)]
pub struct InterpolateGridOptions {
    pub degree_u: Option<usize>,
    pub degree_v: Option<usize>,
    pub parametrization: Option<Parametrization>,
}

/// Options for `network_surface`.
#[derive(Debug, Clone, Default)]
pub struct NetworkOptions {
    /// Degree of the refit network curves and of the skins (default 3).
    pub degree: Option<usize>,
    /// Samples per span between intersections for the refit (default 32).
    pub samples: Option<usize>,
    /// Intersection tolerance (default `1e-6`).
    pub tolerance: Option<f64>,
}

// ---- structured error helpers ---------------------------------------------------------------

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

pub(crate) fn degenerate_geometry(
    expected: impl Into<String>,
    detail_json: String,
    hint: Option<&str>,
) -> BevelError {
    BevelError {
        code: "model-degenerate",
        message: expected.into(),
        detail_json,
        hint: hint.map(str::to_string),
    }
}
