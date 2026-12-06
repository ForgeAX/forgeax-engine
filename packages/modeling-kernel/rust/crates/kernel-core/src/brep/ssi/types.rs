//! Public SSI data types and internal intersection `Problem` abstraction,
//! matching `@forgeax/engine-modeling`'s `src/brep/ssi/types.ts` and `src/brep/ssi/problem.ts`.

use crate::brep::types::Surface;
use crate::brep::vec::{P2, P3};
use crate::nurbs::types::NurbsCurve;

/// `[[u0, u1], [v0, v1]]` in the parameters of one surface.
pub type ParamBox = [[f64; 2]; 2];

/// One untrimmed face of a surface-surface intersection: the surface and the `(u, v)` rectangle it
/// covers. A NURBS face defaults to its knot domain; an analytic face must bound every infinite
/// direction (plane `u` and `v`, cylinder and cone `v`); sphere and torus default to the whole surface.
#[derive(Debug, Clone, PartialEq)]
pub struct SsiFace {
    pub surface: Surface,
    pub bounds: Option<ParamBox>,
}

/// Optional solver parameters for [`crate::brep::ssi::intersect_faces`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SsiOptions {
    /// Absolute distance bound: every marched point lies within `tol / 100` of both surfaces, and the
    /// fitted curve and both pcurve images stay within `tol` of them (the receipt). Default `1e-7`.
    pub tol: Option<f64>,
    /// Below this angle (radians) between the two normals a crossing is near-tangent: the march stops
    /// and reports it. Default `1e-3`.
    pub min_angle: Option<f64>,
    /// Seeding leaf radius as a fraction of the pair diagonal; smaller finds smaller loops. Default `1/512`.
    pub seed_resolution: Option<f64>,
    /// Chord sag of the marched polyline as a fraction of the pair diagonal. Default `2e-6`.
    pub sag: Option<f64>,
    /// Marching steps over all branches before the result is cut short. Default `200_000`.
    pub max_steps: Option<usize>,
}

/// Why one end of a branch stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SsiEnd {
    Closed,
    Boundary,
    NearTangent,
    Singular,
    StepLimit,
}

impl SsiEnd {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::Boundary => "boundary",
            Self::NearTangent => "near-tangent",
            Self::Singular => "singular",
            Self::StepLimit => "step-limit",
        }
    }
}

/// Overall completion status of an SSI run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SsiStatus {
    Ok,
    Partial,
}

impl SsiStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Partial => "partial",
        }
    }
}

/// One traced and fitted intersection branch.
#[derive(Debug, Clone, PartialEq)]
pub struct SsiBranch {
    pub closed: bool,
    /// Marched points (a closed branch does not repeat its first point).
    pub points: Vec<P3>,
    /// `(u, v)` of each point on face A and face B; closed directions are unwrapped (continuous).
    pub uv_a: Vec<P2>,
    pub uv_b: Vec<P2>,
    /// Cubic fit of the points over `[0, 1]`; a closed branch starts and ends at `points[0]`.
    pub curve: NurbsCurve,
    /// The `(u, v)` trims of the curve on each face, same parameter: control points `[u, v, 0]`, unwrapped.
    pub on_a: NurbsCurve,
    pub on_b: NurbsCurve,
    /// Largest sampled distance of `curve` from either surface and of a pcurve image from `curve`, widened by `1.25`.
    pub bound: f64,
    pub ends: [SsiEnd; 2],
}

/// Reasons a result is `partial`: never a silent drop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SsiReason {
    /// A branch reached a point where the normals are within `min_angle`.
    SsiNearTangent,
    /// A seed converged where the surfaces touch tangentially (no transversal branch).
    SsiTangentContact,
    /// A degenerate parametrization (pole, apex, collapsed edge) on a branch.
    SsiSingular,
    /// The step budget ran out.
    SsiStepLimit,
    /// A branch whose fitted curve could not be brought within `tol`.
    SsiFitTolerance,
    /// A pair this route does not trace (e.g., two analytic faces owned by closed-form `intersect_surfaces`).
    SsiPairUnsupported,
    /// Subdivision stopped at its node/pair budget, so some regions were not examined.
    SsiSeedBudget,
}

impl SsiReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SsiNearTangent => "ssi-near-tangent",
            Self::SsiTangentContact => "ssi-tangent-contact",
            Self::SsiSingular => "ssi-singular",
            Self::SsiStepLimit => "ssi-step-limit",
            Self::SsiFitTolerance => "ssi-fit-tolerance",
            Self::SsiPairUnsupported => "ssi-pair-unsupported",
            Self::SsiSeedBudget => "ssi-seed-budget",
        }
    }
}

/// Structured partial-completion diagnostic attached to an [`SsiResult`].
#[derive(Debug, Clone, PartialEq)]
pub struct SsiIssue {
    pub code: &'static str,
    pub reason: SsiReason,
    pub point: Option<P3>,
    pub branch: Option<usize>,
}

/// Counters reported alongside an SSI result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SsiStats {
    /// Subdivision leaves that survived exclusion.
    pub leaves: usize,
    /// Seeds that converged onto the intersection.
    pub seeds: usize,
    pub steps: usize,
}

/// Result of [`crate::brep::ssi::intersect_faces`].
#[derive(Debug, Clone, PartialEq)]
pub struct SsiResult {
    pub status: SsiStatus,
    pub branches: Vec<SsiBranch>,
    pub issues: Vec<SsiIssue>,
    pub stats: SsiStats,
}

// ---- Problem abstraction (problem.ts) ------------------------------------------------------

/// The extra equation that makes a corrector step square:
/// - `None`: minimum-norm Newton step (seeding),
/// - `Plane`: keeps the point on the plane through `anchor` normal to `t` (marching),
/// - `Param`: pins one state coordinate (a kink or boundary exit crossing).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Constraint {
    None,
    Plane { anchor: P3, t: P3 },
    Param { index: usize, value: f64 },
}

/// First-order description of the intersection curve at one state.
#[derive(Debug, Clone, PartialEq)]
pub struct Local {
    pub p: P3,
    /// Unit tangent `n1 x n2 / |n1 x n2|`.
    pub t: P3,
    /// Sine of the angle between the two unit normals.
    pub sin: f64,
    /// State change per unit arc length along `t`.
    pub dxds: Vec<f64>,
}

/// A state coordinate whose value `value` is a crease (C0 knot line) or boundary exit of a NURBS face.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Kink {
    pub index: usize,
    pub value: f64,
}

/// One intersection problem in a state space: `(u, v)` of a NURBS face against an analytic implicit,
/// or `(u1, v1, u2, v2)` of two NURBS faces. The marcher, seeding bookkeeping, and fitter only see this.
pub trait Problem {
    fn dim(&self) -> usize;
    /// Distance of a corrected state from both surfaces.
    fn pt_tol(&self) -> f64;
    /// Period of each state coordinate (`0.0`: none); states are kept unwrapped.
    fn period(&self) -> &[f64];
    fn kinks(&self) -> &[Kink];
    /// Natural periods of `(u, v)` on face A and face B, to unwrap `uv` along a branch.
    fn uv_period(&self) -> [[f64; 2]; 2];
    fn point(&self, x: &[f64]) -> P3;
    /// `None` where a parametrization or the implicit gradient degenerates.
    fn local(&self, x: &[f64]) -> Option<Local>;
    fn correct(&self, x: &[f64], c: Constraint) -> Option<Vec<f64>>;
    fn inside(&self, x: &[f64]) -> bool;
    /// A state coordinate outside its NURBS parameter box and the bound it crossed, to pin an exit exactly.
    fn exit_pin(&self, x: &[f64]) -> Option<Kink>;
    fn uv(&self, x: &[f64]) -> (P2, P2);
    fn image_a(&self, uv: P2) -> P3;
    fn image_b(&self, uv: P2) -> P3;
}
