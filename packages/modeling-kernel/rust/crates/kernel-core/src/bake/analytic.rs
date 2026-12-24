//! Analytic NURBS ray-patch baking: exact limit normals (`exact_patch_normal`, `patch_tags`),
//! damped Newton ray-patch solver (`solve_ray`), stale-descriptor guard (`guard_patches`),
//! coverage planning (`plan_analytic`), area-stratified low-discrepancy sampling
//! (`stratified_samples`), in-process verification against `FullBakeSession` (`verify_analytic`),
//! and direct per-subsample override solving (`solve_overrides_for_samples`,
//! `solve_overrides_for_rows`).
//!
//! Mirrors `packages/modeling/src/compute/bake-analytic.ts`, the analytic hooks in
//! `packages/modeling/src/compute/bake-ts.ts`, and `exactPatchNormal`/`patchTags` in
//! `packages/modeling/src/finish.ts` with deterministic `BTreeMap`/`BTreeSet` iteration and
//! `crate::dmath` transcendentals.

use std::collections::{BTreeMap, BTreeSet};
use std::f64::consts::PI;

use super::full::{
    AnalyticOverride, AnalyticSubsampleQuery, FullBakeSession, ProbeQuery, OWN_SIDE_COS,
};
use super::full_cage::{floater_faces, BakeError, BakeMapKindFull, BAKE_TILE, FACING_MIN};
use crate::dmath::{atan2, cos};
use crate::mesh::geom::{add, cross, dot, length, normalize, scale, sub, Vec3};
use crate::mesh::{CornerChannelKind, EditMesh, NONE};
use crate::nurbs::basis::surface_domain;
use crate::nurbs::eval::{surface_derivatives, surface_point};
use crate::nurbs::types::NurbsSurface;
use crate::uv::fxem::decode_fxem;

/// Suffix of the patch `m.mirror` records for each recorded patch (then `.k` if taken).
pub const MIRROR_SUFFIX: &str = ".mirror";

/// Largest angle between exact normals averaged into one group (G1 across a seam), degrees.
pub const SEAM_ANGLE: f64 = 1.0;

/// Parameter step toward the interior for the limit normal at a degenerate point.
pub const LIMIT_STEP: f64 = 1e-6;

/// A tangent pair spanning less than this fraction of its squared speed is degenerate.
pub const DEGENERATE: f64 = 1e-8;

/// Maximum damped Newton iterations for `solve_ray`.
pub const MAX_ITERATIONS: usize = 8;

/// Maximum backtracking halvings per Newton step in `solve_ray`.
pub const BACKTRACK: usize = 5;

/// Most detail faces of one patch the stale-descriptor guard compares (strided over the rest).
pub const GUARD_FACES: usize = 2048;

/// Default sample count per active group when verifying with `AnalyticVerifyMode::Sample`.
pub const VERIFY_SAMPLES: usize = 256;

/// Second-axis quasi-random multiplier (plastic constant inverse `1 / p^2`) in `stratified_samples`.
const PLASTIC_V_STEP: f64 = 0.5698402909980532;

/// Maps whose deviation from the ray bake is measured by the analytic verifier.
///
/// Variant order matches ASCII lexicographical order (`"height" < "normal" < "position"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum AnalyticMap {
    Height,
    Normal,
    Position,
}

impl AnalyticMap {
    /// Wire/report string name matching TypeScript `AnalyticMap`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Height => "height",
            Self::Normal => "normal",
            Self::Position => "position",
        }
    }

    /// Map a `BakeMapKindFull` to its analytic map family, if answered analytically.
    pub const fn from_bake_map_kind(kind: BakeMapKindFull) -> Option<Self> {
        match kind {
            BakeMapKindFull::Position => Some(Self::Position),
            BakeMapKindFull::Normal | BakeMapKindFull::NormalObject => Some(Self::Normal),
            BakeMapKindFull::Height => Some(Self::Height),
            _ => None,
        }
    }
}

/// Why a bake group is ray-baked instead of answered analytically.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AnalyticFallback {
    NoPatches,
    DetailNotPatches,
    TiledDetail,
    DetailMoved,
    Mismatch,
}

impl AnalyticFallback {
    /// Wire/report string name matching TypeScript `AnalyticFallback`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NoPatches => "no-patches",
            Self::DetailNotPatches => "detail-not-patches",
            Self::TiledDetail => "tiled-detail",
            Self::DetailMoved => "detail-moved",
            Self::Mismatch => "mismatch",
        }
    }
}

/// How many analytic samples the verifier checks against the ray bake.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AnalyticVerifyMode {
    Off,
    Sample,
    All,
}

impl AnalyticVerifyMode {
    /// Wire/report string name matching TypeScript `AnalyticVerify`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Sample => "sample",
            Self::All => "all",
        }
    }
}

/// A NURBS patch descriptor evaluated directly by the analytic bake.
#[derive(Debug, Clone)]
pub struct AnalyticPatch {
    /// Recorded patch name (face tag and its `.k` / `.mirror` forms).
    pub name: String,
    pub surface: NurbsSurface,
    /// Detail tessellation chord tolerance in meters.
    pub chord: f64,
    /// Detail tessellation angular tolerance in degrees.
    pub angle: f64,
}

/// A patch point and its partial derivatives with respect to normalized `(s, t) in [0, 1]^2`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PatchPoint {
    pub point: Vec3,
    pub ds: Vec3,
    pub dt: Vec3,
}

/// Acceptance rules of one bake group (the ray bake's own correspondence limits).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AnalyticRules {
    /// Lower signed height bound along the ray: `offset - max_ray`.
    pub lo: f64,
    /// Upper signed height bound along the ray: `offset`.
    pub hi: f64,
    /// Minimum cosine between oriented patch normal and ray (`FACING_MIN`).
    pub facing_min: f64,
    /// Minimum cosine to the base shading normal under an averaged cage ray (`None`: unchecked).
    pub own_side_cos: Option<f64>,
    /// Largest accepted Newton residual in meters.
    pub residual: f64,
}

/// Accepted exact ray-patch intersection (without candidate patch index).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RaySolve {
    pub s: f64,
    pub t: f64,
    pub point: Vec3,
    pub normal: Vec3,
    /// `dot(point - p, c)`, signed height along the ray.
    pub height: f64,
}

/// Accepted exact correspondence for a base sample, including the winning candidate patch index.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AnalyticHit {
    pub patch: usize,
    pub s: f64,
    pub t: f64,
    pub point: Vec3,
    pub normal: Vec3,
    /// `dot(point - p, c)`, signed height along the ray.
    pub height: f64,
}

/// Quantization steps of the encoded maps (meters, degrees).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Steps {
    /// Height step `(outer - inner) / (2^bits - 1)`, meters.
    pub height: f64,
    /// Position step, largest bounds extent over 255, meters.
    pub position: f64,
    /// One rgba8 normal component step as an angle, degrees.
    pub normal: f64,
}

/// Per-map allowed disagreement between the analytic patch and the tessellated detail ray bake.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AnalyticLimits {
    pub position: f64,
    pub normal: f64,
    pub height: f64,
}

impl AnalyticLimits {
    #[inline]
    pub const fn get(&self, map: AnalyticMap) -> f64 {
        match map {
            AnalyticMap::Position => self.position,
            AnalyticMap::Normal => self.normal,
            AnalyticMap::Height => self.height,
        }
    }
}

/// Stale-descriptor guard result for one patch.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PatchGuard {
    pub checked: usize,
    pub moved: usize,
    pub worst: f64,
    /// Largest turn of the exact normal between consecutive corners of one detail face, degrees (`-1.0`: not measured).
    pub turn: f64,
}

/// A patch whose detail vertices moved off the descriptor in an otherwise analytic-eligible group.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StalePatch {
    pub group: usize,
    pub patch: usize,
    pub guard: PatchGuard,
}

/// Coverage plan of an analytic bake: which base triangles, patches, and groups are answered exactly.
#[derive(Debug, Clone)]
pub struct AnalyticPlan {
    pub patches: Vec<AnalyticPatch>,
    /// CSR over base triangles: candidate patch indices `candidate[start[t]..start[t + 1]]`.
    pub start: Vec<i32>,
    pub candidate: Vec<i32>,
    /// Six numbers per base triangle: the `(s, t)` of its three corners.
    pub domain: Vec<f64>,
    /// Per group: `1` while the group is answered analytically, `0` otherwise.
    pub active: Vec<u8>,
    /// Per group: why it is ray-baked (`None` while active).
    pub reason: Vec<Option<AnalyticFallback>>,
    /// Per group: sorted names of patches describing its detail (empty if not fully described).
    pub names: Vec<Vec<String>>,
    /// Per patch: measured max normal turn in degrees (`-1.0`: not measured).
    pub turn: Vec<f64>,
    /// Per group: detail corners compared with its patches by the stale-descriptor guard.
    pub guarded: Vec<usize>,
    /// Stale patches of groups whose fallback reason is `AnalyticFallback::DetailMoved`.
    pub stale: Vec<StalePatch>,
}

/// Inputs to `plan_analytic`.
pub struct PlanInput<'a> {
    pub base: &'a EditMesh,
    pub detail: &'a EditMesh,
    pub domain: CornerChannelKind,
    pub patches: Vec<AnalyticPatch>,
    pub groups: usize,
    /// Base render surface: triangle corners, their FXEM half-edges, faces, and group.
    pub indices: &'a [u32],
    pub vertex_corner: &'a [i32],
    pub triangle_face: &'a [i32],
    pub triangle_group: &'a [i32],
    /// Group per FXEM face of the detail (`NONE` for dead faces) and its floater flag (`0`/`1`).
    pub detail_face_group: &'a [i32],
    pub floater: &'a [u8],
    /// True when the detail is repeated by a wrap period (patches describe one tile only).
    pub tiled: bool,
    /// Detail corner channel holding the patch domain for the stale-descriptor guard.
    pub detail_domain: CornerChannelKind,
}

/// Per-group analytic status reported by `verify_analytic`.
#[derive(Debug, Clone, PartialEq)]
pub struct AnalyticGroupInfo {
    pub id: String,
    pub patches: Vec<String>,
    pub analytic: bool,
    pub reason: Option<AnalyticFallback>,
    pub verified: usize,
    pub guarded: usize,
}

/// One patch/map disagreement exceeding tolerance (or a stale-descriptor failure).
#[derive(Debug, Clone, PartialEq)]
pub struct AnalyticMismatch {
    pub group: String,
    pub patch: String,
    pub map: AnalyticMap,
    pub worst: f64,
    pub tolerance: f64,
    pub count: usize,
}

/// Per-map verification statistics.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AnalyticMapReport {
    pub map: AnalyticMap,
    pub verified: usize,
    pub max: f64,
    pub p99: f64,
    pub tolerance: f64,
}

/// Full result of `verify_analytic` against a `FullBakeSession`.
#[derive(Debug, Clone, PartialEq)]
pub struct AnalyticVerifyReport {
    pub verify: AnalyticVerifyMode,
    pub kinds: Vec<AnalyticMap>,
    pub need_ray: bool,
    pub steps: Steps,
    pub tolerance: AnalyticLimits,
    pub maps: Vec<AnalyticMapReport>,
    pub groups: Vec<AnalyticGroupInfo>,
    pub verified: Vec<usize>,
    pub mismatches: Vec<AnalyticMismatch>,
    pub deviations: Deviations,
    pub work_units: u64,
}

/// Attached analytic NURBS state stored on `FullBakeSession::analytic` after planning and
/// verification so subsequent `bake_rows` / `correspond` calls evaluate exact overrides in-process.
#[derive(Debug, Clone)]
pub struct AnalyticState {
    pub plan: AnalyticPlan,
    pub rules: Vec<AnalyticRules>,
    pub need_ray: bool,
    pub report: AnalyticVerifyReport,
}

/// Inputs for `FullBakeSession::attach_analytic`.
pub struct AnalyticAttachInput<'a> {
    pub detail_fxem: &'a [u8],
    pub domain: CornerChannelKind,
    pub detail_domain: CornerChannelKind,
    pub patches: Vec<AnalyticPatch>,
    pub height_bits: u32,
    pub verify: AnalyticVerifyMode,
    pub budget_limit: u64,
}

/// One area-stratified low-discrepancy sample on a triangle list.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StratifiedSample {
    pub index: usize,
    pub w: [f64; 3],
}

/// Summary statistics (`verified`, `max`, `p99`) of recorded deviations for one map.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DeviationSummary {
    pub verified: usize,
    pub max: f64,
    pub p99: f64,
}

/// Deviations from the ray bake per analytic map, in the map's units (meters, degrees).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Deviations {
    position: Vec<f64>,
    normal: Vec<f64>,
    height: Vec<f64>,
}

impl Deviations {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add(&mut self, map: AnalyticMap, x: f64) {
        match map {
            AnalyticMap::Position => self.position.push(x),
            AnalyticMap::Normal => self.normal.push(x),
            AnalyticMap::Height => self.height.push(x),
        }
    }

    pub fn summary(&self, map: AnalyticMap) -> DeviationSummary {
        let src = match map {
            AnalyticMap::Position => &self.position,
            AnalyticMap::Normal => &self.normal,
            AnalyticMap::Height => &self.height,
        };
        if src.is_empty() {
            return DeviationSummary {
                verified: 0,
                max: 0.0,
                p99: 0.0,
            };
        }
        let mut sorted = src.clone();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let len = sorted.len();
        let p99_idx = ((0.99 * (len as f64)).ceil() as usize)
            .saturating_sub(1)
            .min(len - 1);
        DeviationSummary {
            verified: len,
            max: sorted[len - 1],
            p99: sorted[p99_idx],
        }
    }
}

#[inline]
fn clamp01(x: f64) -> f64 {
    if x.is_nan() {
        f64::NAN
    } else {
        x.clamp(0.0, 1.0)
    }
}

#[inline]
fn triple(a: Vec3, b: Vec3, c: Vec3) -> f64 {
    dot(a, cross(b, c))
}

/// Angle between two unit vectors, in degrees, using deterministic `crate::dmath::atan2`.
#[inline]
pub fn angle_between(a: Vec3, b: Vec3) -> f64 {
    (atan2(length(cross(a, b)), dot(a, b)) * 180.0) / PI
}

/// The normal quantization step of rgba8: `atan(2 / 255)` in degrees.
#[inline]
pub fn normal_step() -> f64 {
    (atan2(2.0 / 255.0, 1.0) * 180.0) / PI
}

/// Unit normal at normalized `(s, t) in [0, 1]^2`, or `None` where tangents (nearly) collapse.
fn regular_normal(surface: &NurbsSurface, s: f64, t: f64) -> Option<Vec3> {
    let ((u0, u1), (v0, v1)) = surface_domain(surface);
    let du = u1 - u0;
    let dv = v1 - v0;
    let d = surface_derivatives(surface, u0 + du * s, v0 + dv * t, 1);
    let su = scale(d[1][0], du);
    let sv = scale(d[0][1], dv);
    let n = cross(su, sv);
    if length(n) > DEGENERATE * (dot(su, su) + dot(sv, sv)) {
        Some(normalize(n))
    } else {
        None
    }
}

/// Exact unit normal of a NURBS surface at normalized `(u, v) in [0, 1]^2`, or at a degenerate
/// point (pole, zero-speed line) its interior limit when one-sided normals agree within
/// `SEAM_ANGLE` degrees.
pub fn exact_patch_normal(surface: &NurbsSurface, u: f64, v: f64) -> Option<Vec3> {
    if let Some(m) = regular_normal(surface, u, v) {
        return Some(m);
    }
    let mut sides: [Vec3; 4] = [[0.0; 3]; 4];
    let mut count = 0usize;
    for &(ds, dt) in &[(1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0)] {
        let a = u + ds * LIMIT_STEP;
        let b = v + dt * LIMIT_STEP;
        if !(0.0..=1.0).contains(&a) || !(0.0..=1.0).contains(&b) {
            continue;
        }
        if let Some(n) = regular_normal(surface, a, b) {
            sides[count] = n;
            count += 1;
        }
    }
    if count == 0 {
        return None;
    }
    let first = sides[0];
    let seam_cos = cos((SEAM_ANGLE * PI) / 180.0);
    for &n in &sides[..count] {
        if dot(n, first) < seam_cos {
            return None;
        }
    }
    let mut sum = [0.0, 0.0, 0.0];
    for &n in &sides[..count] {
        sum = add(sum, n);
    }
    Some(normalize(sum))
}

fn strip_recorded_suffix(name: &str) -> &str {
    if let Some(prefix) = name.strip_suffix(MIRROR_SUFFIX) {
        return prefix;
    }
    if let Some(dot_idx) = name.rfind('.') {
        let tail = &name[dot_idx + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            return &name[..dot_idx];
        }
    }
    name
}

/// Tag indices of a recorded patch name and its base forms after stripping trailing `.k` and
/// `.mirror` suffixes (matching `finish.ts:patchTags`).
pub fn patch_tags(mesh: &EditMesh, recorded: &str) -> Vec<i32> {
    let mut tags = Vec::new();
    let mut name = recorded;
    loop {
        tags.push(mesh.find_tag_index(name));
        let base = strip_recorded_suffix(name);
        if base.len() == name.len() {
            break;
        }
        name = base;
    }
    tags
}

/// Evaluate patch point and derivatives with respect to normalized `(s, t) in [0, 1]^2`.
pub fn evaluate(patch: &AnalyticPatch, s: f64, t: f64) -> PatchPoint {
    let ((u0, u1), (v0, v1)) = surface_domain(&patch.surface);
    let du = u1 - u0;
    let dv = v1 - v0;
    let d = surface_derivatives(&patch.surface, u0 + du * s, v0 + dv * t, 1);
    PatchPoint {
        point: d[0][0],
        ds: scale(d[1][0], du),
        dt: scale(d[0][1], dv),
    }
}

/// Unit normal of a patch descriptor at normalized `(s, t) in [0, 1]^2` (including pole limits).
pub fn normal_at(patch: &AnalyticPatch, s: f64, t: f64) -> Option<Vec3> {
    exact_patch_normal(&patch.surface, s, t)
}

/// Solve `S(s, t) = p + lambda * c` for `patch` via damped Newton with 3x3 Cramer updates
/// (`MAX_ITERATIONS = 8`, `BACKTRACK = 5`), clamping `(s, t)` to `[0, 1]^2`, and apply the
/// correspondence acceptance rules (`residual`, cage span `[lo, hi]`, `facing_min`, and
/// `own_side_cos` when `averaged`).
#[allow(clippy::too_many_arguments)]
pub fn solve_ray(
    patch: &AnalyticPatch,
    seed: [f64; 2],
    p: Vec3,
    c: Vec3,
    shading: Vec3,
    side: Option<Vec3>,
    rules: &AnalyticRules,
    averaged: bool,
) -> Option<RaySolve> {
    let mut s = clamp01(seed[0]);
    let mut t = clamp01(seed[1]);
    let cc = dot(c, c);
    if !(cc > 0.0) {
        return None;
    }
    let mut e = evaluate(patch, s, t);
    let mut lambda = dot(sub(e.point, p), c) / cc;
    let residual_of = |point: Vec3, l: f64| -> f64 {
        length([
            point[0] - p[0] - c[0] * l,
            point[1] - p[1] - c[1] * l,
            point[2] - p[2] - c[2] * l,
        ])
    };
    let mut r = residual_of(e.point, lambda);
    let back = [-c[0], -c[1], -c[2]];
    let c_len = length(c);

    for _it in 0..MAX_ITERATIONS {
        if !(r > rules.residual) {
            break;
        }
        let f = [
            -(e.point[0] - p[0] - c[0] * lambda),
            -(e.point[1] - p[1] - c[1] * lambda),
            -(e.point[2] - p[2] - c[2] * lambda),
        ];
        let det = triple(e.ds, e.dt, back);
        if !(det.abs() > 1e-12 * length(e.ds) * length(e.dt) * c_len) {
            return None;
        }
        let d_s = triple(f, e.dt, back) / det;
        let d_t = triple(e.ds, f, back) / det;
        let d_l = triple(e.ds, e.dt, f) / det;
        let mut alpha = 1.0;
        let mut moved = false;
        for _k in 0..BACKTRACK {
            let s2 = clamp01(s + alpha * d_s);
            let t2 = clamp01(t + alpha * d_t);
            let l2 = lambda + alpha * d_l;
            let e2 = evaluate(patch, s2, t2);
            let r2 = residual_of(e2.point, l2);
            if r2 < r {
                s = s2;
                t = t2;
                lambda = l2;
                e = e2;
                r = r2;
                moved = true;
                break;
            }
            alpha *= 0.5;
        }
        if !moved {
            break;
        }
    }

    if !(r <= rules.residual) {
        return None;
    }
    let height = dot(sub(e.point, p), c);
    if !(height >= rules.lo - rules.residual && height <= rules.hi + rules.residual) {
        return None;
    }
    let m = normal_at(patch, s, t)?;
    let normal = match side {
        Some(sd) if dot(m, sd) < 0.0 => [-m[0], -m[1], -m[2]],
        _ => m,
    };
    if !(dot(normal, c) > rules.facing_min) {
        return None;
    }
    if averaged {
        if let Some(own_cos) = rules.own_side_cos {
            if dot(normal, shading) < own_cos {
                return None;
            }
        }
    }
    Some(RaySolve {
        s,
        t,
        point: e.point,
        normal,
        height,
    })
}

/// Allowed disagreement between the detail's facets and `patch`.
pub fn allowed(patch: &AnalyticPatch, steps: Steps, turn: f64) -> AnalyticLimits {
    AnalyticLimits {
        height: steps.height.max(patch.chord),
        position: steps.position.max(patch.chord),
        normal: (if turn >= 0.0 { turn } else { patch.angle }) + steps.normal,
    }
}

/// Allowed disagreement of `plan.patches[k]`.
pub fn limit_of(plan: &AnalyticPlan, k: usize, steps: Steps) -> AnalyticLimits {
    allowed(&plan.patches[k], steps, plan.turn[k])
}

/// Stale-descriptor guard: compares up to `GUARD_FACES` strided detail faces per patch against
/// the patch surface at their `domain` channel coordinates, counting corners whose distance
/// exceeds `patch.chord` and measuring the worst corner-to-corner exact normal turn.
pub fn guard_patches(
    detail: &EditMesh,
    patches: &[AnalyticPatch],
    domain: CornerChannelKind,
) -> Vec<PatchGuard> {
    let all_faces = detail.faces();
    patches
        .iter()
        .map(|patch| {
            let tag = detail.find_tag_index(&patch.name);
            if tag < 0 {
                return PatchGuard {
                    checked: 0,
                    moved: 0,
                    worst: 0.0,
                    turn: -1.0,
                };
            }
            let ((u0, u1), (v0, v1)) = surface_domain(&patch.surface);
            let du = u1 - u0;
            let dv = v1 - v0;
            let others: Vec<i32> = patches
                .iter()
                .filter_map(|q| {
                    let t = detail.find_tag_index(&q.name);
                    if t < 0 || t == tag {
                        None
                    } else {
                        Some(t)
                    }
                })
                .collect();
            let faces: Vec<i32> = all_faces
                .iter()
                .copied()
                .filter(|&f| {
                    detail.has_tag(f, tag) && !others.iter().any(|&t| detail.has_tag(f, t))
                })
                .collect();
            let stride = 1usize.max(faces.len().div_ceil(GUARD_FACES));
            let mut checked = 0usize;
            let mut moved = 0usize;
            let mut worst = 0.0f64;
            let mut turn = -1.0f64;
            let mut i = 0usize;
            while i < faces.len() {
                let f = faces[i];
                let vertices = detail.face_vertices(f);
                let halves = detail.face_halves(f);
                let mut normals: Vec<Option<Vec3>> = Vec::with_capacity(halves.len());
                for (k, &h) in halves.iter().enumerate() {
                    let Some(st) = detail.corner(domain, h) else {
                        normals.push(None);
                        continue;
                    };
                    let (raw_s, raw_t) = if st.len() >= 3 {
                        (st[1] as f64, st[2] as f64)
                    } else {
                        (st[0] as f64, st[1] as f64)
                    };
                    let cs = clamp01(raw_s);
                    let ct = clamp01(raw_t);
                    normals.push(normal_at(patch, cs, ct));
                    let at = surface_point(&patch.surface, u0 + du * cs, v0 + dv * ct);
                    let d = length(sub(at, detail.position(vertices[k])));
                    checked += 1;
                    if d > worst {
                        worst = d;
                    }
                    if d > patch.chord {
                        moved += 1;
                    }
                }
                let nlen = normals.len();
                for k in 0..nlen {
                    if let (Some(a), Some(b)) = (normals[k], normals[(k + 1) % nlen]) {
                        let ang = angle_between(a, b);
                        if ang > turn {
                            turn = ang;
                        }
                    }
                }
                i += stride;
            }
            PatchGuard {
                checked,
                moved,
                worst,
                turn,
            }
        })
        .collect()
}

/// Assign each detail FXEM face to its bake group index in `ids` (or `NONE` for dead/unmatched faces),
/// matching `bake-ts.ts:detailFaceGroupForAnalytic`.
pub fn detail_face_group_for_analytic(
    mesh: &EditMesh,
    ids: &[String],
    prefix: Option<&str>,
) -> Vec<i32> {
    let mut out = vec![NONE; mesh.face_high_water as usize];
    let id_index: BTreeMap<&str, i32> = ids
        .iter()
        .enumerate()
        .map(|(g, id)| (id.as_str(), g as i32))
        .collect();
    let mut tags: Vec<(i32, &str)> = Vec::new();
    if let Some(pref) = prefix {
        for (tag, name) in mesh.tag_names.iter().enumerate() {
            if let Some(rest) = name.strip_prefix(pref) {
                tags.push((tag as i32, rest));
            }
        }
    }
    for f in mesh.faces() {
        let mut id = "";
        for &(tag, tag_id) in &tags {
            if mesh.has_tag(f, tag) {
                id = tag_id;
                break;
            }
        }
        out[f as usize] = id_index.get(id).copied().unwrap_or(NONE);
    }
    out
}

/// Plan analytic bake coverage across groups and base triangles, running the stale-descriptor guard.
pub fn plan_analytic(input: PlanInput<'_>) -> AnalyticPlan {
    let base = input.base;
    let detail = input.detail;
    let patches = input.patches;
    let groups = input.groups;

    let detail_tags: Vec<Vec<i32>> = patches
        .iter()
        .map(|p| patch_tags(detail, &p.name))
        .collect();
    let base_tags: Vec<Vec<i32>> = patches.iter().map(|p| patch_tags(base, &p.name)).collect();

    let mut described = vec![true; groups];
    let mut faces = vec![0usize; groups];
    let mut used: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); groups];

    for f in detail.faces() {
        let fu = f as usize;
        let g_i32 = input.detail_face_group[fu];
        if g_i32 < 0 {
            continue;
        }
        let g = g_i32 as usize;
        faces[g] += 1;
        let mut any_match = false;
        for (k, tags) in detail_tags.iter().enumerate() {
            if tags.iter().any(|&t| t >= 0 && detail.has_tag(f, t)) {
                any_match = true;
                used[g].insert(k);
            }
        }
        if !any_match || input.floater[fu] == 1 {
            described[g] = false;
        }
    }

    let triangles = input.indices.len() / 3;
    let mut start = vec![0i32; triangles + 1];
    let mut candidate: Vec<i32> = Vec::new();
    let mut domain = vec![0.0f64; triangles * 6];
    let mut analytic_triangles = vec![0usize; groups];
    let mut base_triangles = vec![0usize; groups];

    for t in 0..triangles {
        start[t] = candidate.len() as i32;
        let g_i32 = input.triangle_group[t];
        if g_i32 < 0 {
            continue;
        }
        let g = g_i32 as usize;
        base_triangles[g] += 1;
        if input.tiled || !described[g] || faces[g] == 0 {
            continue;
        }
        let mut corners = [0.0f64; 6];
        let mut all_set = true;
        let mut explicit_patch: Option<usize> = None;
        let mut same_explicit = true;
        for k in 0..3 {
            let h = input.vertex_corner[input.indices[t * 3 + k] as usize];
            if let Some(st) = base.corner(input.domain, h) {
                if st.len() >= 3 {
                    let pid = st[0].round() as isize;
                    if pid < 0 {
                        all_set = false;
                        break;
                    }
                    let pu = pid as usize;
                    if let Some(prev) = explicit_patch {
                        if prev != pu {
                            same_explicit = false;
                        }
                    } else {
                        explicit_patch = Some(pu);
                    }
                    corners[k * 2] = st[1] as f64;
                    corners[k * 2 + 1] = st[2] as f64;
                } else {
                    corners[k * 2] = st[0] as f64;
                    corners[k * 2 + 1] = st[1] as f64;
                }
            } else {
                all_set = false;
                break;
            }
        }
        if !all_set || !same_explicit {
            continue;
        }
        let f = input.triangle_face[t];
        let mut added = false;
        if let Some(pid) = explicit_patch {
            if used[g].contains(&pid) {
                candidate.push(pid as i32);
                added = true;
            } else {
                for &k in &used[g] {
                    if base_tags[k]
                        .iter()
                        .any(|&tag| tag >= 0 && base.has_tag(f, tag))
                    {
                        candidate.push(k as i32);
                        added = true;
                    }
                }
            }
        } else {
            for &k in &used[g] {
                if base_tags[k]
                    .iter()
                    .any(|&tag| tag >= 0 && base.has_tag(f, tag))
                {
                    candidate.push(k as i32);
                    added = true;
                }
            }
        }
        if !added {
            continue;
        }
        domain[t * 6..t * 6 + 6].copy_from_slice(&corners);
        analytic_triangles[g] += 1;
    }
    start[triangles] = candidate.len() as i32;

    let guard = guard_patches(detail, &patches, input.detail_domain);
    let mut active = vec![0u8; groups];
    let mut reason: Vec<Option<AnalyticFallback>> = Vec::with_capacity(groups);
    let mut guarded = vec![0usize; groups];
    let mut stale_all: Vec<StalePatch> = Vec::new();
    let mut moved_groups: BTreeSet<usize> = BTreeSet::new();

    for g in 0..groups {
        for &k in &used[g] {
            let found = guard[k];
            guarded[g] += found.checked;
            if found.moved > 0 {
                moved_groups.insert(g);
                stale_all.push(StalePatch {
                    group: g,
                    patch: k,
                    guard: found,
                });
            }
        }
    }

    for g in 0..groups {
        if input.tiled {
            reason.push(Some(AnalyticFallback::TiledDetail));
        } else if !described[g] && base_triangles[g] > 0 {
            reason.push(Some(AnalyticFallback::DetailNotPatches));
        } else if analytic_triangles[g] == 0 {
            reason.push(Some(AnalyticFallback::NoPatches));
        } else if moved_groups.contains(&g) {
            reason.push(Some(AnalyticFallback::DetailMoved));
        } else {
            reason.push(None);
            active[g] = 1;
        }
    }

    let names: Vec<Vec<String>> = used
        .iter()
        .enumerate()
        .map(|(g, set)| {
            if described[g] {
                let mut list: Vec<String> = set.iter().map(|&k| patches[k].name.clone()).collect();
                list.sort();
                list
            } else {
                Vec::new()
            }
        })
        .collect();

    let turn: Vec<f64> = guard.iter().map(|x| x.turn).collect();
    let stale: Vec<StalePatch> = stale_all
        .into_iter()
        .filter(|x| reason[x.group] == Some(AnalyticFallback::DetailMoved))
        .collect();

    AnalyticPlan {
        patches,
        start,
        candidate,
        domain,
        active,
        reason,
        names,
        turn,
        guarded,
        stale,
    }
}

/// Convenience wrapper building `AnalyticPlan` directly from a `FullBakeSession` and its detail `EditMesh`.
pub fn plan_analytic_for_session(
    session: &FullBakeSession,
    detail_mesh: &EditMesh,
    domain: CornerChannelKind,
    detail_domain: CornerChannelKind,
    patches: Vec<AnalyticPatch>,
) -> Result<AnalyticPlan, BakeError> {
    let atlas = session.atlas.as_ref().ok_or_else(|| {
        BakeError::invalid_arg(
            "atlas required for analytic bake planning",
            "{}".to_string(),
            None,
        )
    })?;
    let detail_face_group = detail_face_group_for_analytic(
        detail_mesh,
        &session.base_face_group.ids,
        session.params.group_prefix.as_deref(),
    );
    let floater = floater_faces(detail_mesh, session.params.floater_tag.as_deref());
    let tiled =
        session.params.wrap_u.period().is_some() || session.params.wrap_v.period().is_some();
    Ok(plan_analytic(PlanInput {
        base: &session.base_mesh,
        detail: detail_mesh,
        domain,
        patches,
        groups: session.base_face_group.ids.len(),
        indices: &atlas.surface.indices,
        vertex_corner: &atlas.surface.vertex_corner,
        triangle_face: &atlas.surface.triangle_face,
        triangle_group: &session.triangles.group,
        detail_face_group: &detail_face_group,
        floater: &floater,
        tiled,
        detail_domain,
    }))
}

/// Exact correspondence of one base sample (barycentrics `bary_w` in triangle `tri_idx`):
/// barycentric domain seed plus the nearest accepted candidate patch, or `None` for ray fallback.
#[allow(clippy::too_many_arguments)]
pub fn solve_sample(
    plan: &AnalyticPlan,
    tri_idx: usize,
    bary_w: [f64; 3],
    p: Vec3,
    c: Vec3,
    shading: Vec3,
    side: Option<Vec3>,
    rules: &AnalyticRules,
    averaged: bool,
) -> Option<AnalyticHit> {
    let base = tri_idx * 6;
    let d = &plan.domain;
    let seed = [
        bary_w[0] * d[base] + bary_w[1] * d[base + 2] + bary_w[2] * d[base + 4],
        bary_w[0] * d[base + 1] + bary_w[1] * d[base + 3] + bary_w[2] * d[base + 5],
    ];
    let lo = plan.start[tri_idx] as usize;
    let hi = plan.start[tri_idx + 1] as usize;
    let mut best: Option<AnalyticHit> = None;
    for i in lo..hi {
        let k = plan.candidate[i] as usize;
        if let Some(solved) =
            solve_ray(&plan.patches[k], seed, p, c, shading, side, rules, averaged)
        {
            if best.is_none_or(|b| solved.height.abs() < b.height.abs()) {
                best = Some(AnalyticHit {
                    patch: k,
                    s: solved.s,
                    t: solved.t,
                    point: solved.point,
                    normal: solved.normal,
                    height: solved.height,
                });
            }
        }
    }
    best
}

/// Van der Corput radical inverse (base 2) in `[0, 1)`.
#[inline]
fn corput(i: u32) -> f64 {
    let mut bits = i;
    bits = (bits << 16) | (bits >> 16);
    bits = ((bits & 0x5555_5555) << 1) | ((bits & 0xaaaa_aaaa) >> 1);
    bits = ((bits & 0x3333_3333) << 2) | ((bits & 0xcccc_cccc) >> 2);
    bits = ((bits & 0x0f0f_0f0f) << 4) | ((bits & 0xf0f0_f0f0) >> 4);
    bits = ((bits & 0x00ff_00ff) << 8) | ((bits & 0xff00_ff00) >> 8);
    (bits as f64) / 4294967296.0
}

/// `count` deterministic points over triangles with `areas`, stratified by cumulative area with
/// Van der Corput base-2 + plastic-constant low-discrepancy barycentrics.
pub fn stratified_samples(areas: &[f64], count: usize) -> Vec<StratifiedSample> {
    let mut cumulative = Vec::with_capacity(areas.len());
    let mut total = 0.0f64;
    for &a in areas {
        total += a;
        cumulative.push(total);
    }
    if !(total > 0.0) || count == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(count);
    let mut cursor = 0usize;
    let last = areas.len() - 1;
    let cf = count as f64;
    for k in 0..count {
        let target = (((k as f64) + 0.5) / cf) * total;
        while cursor < last && cumulative[cursor] < target {
            cursor += 1;
        }
        let mut u = corput((k + 1) as u32);
        let mut v = (((k + 1) as f64) * PLASTIC_V_STEP) % 1.0;
        if u + v > 1.0 {
            u = 1.0 - u;
            v = 1.0 - v;
        }
        out.push(StratifiedSample {
            index: cursor,
            w: [1.0 - u - v, u, v],
        });
    }
    out
}

/// Derive per-group `AnalyticRules` matching `bake-ts.ts:prepareBake`.
pub fn rules_for_session(session: &FullBakeSession) -> Vec<AnalyticRules> {
    let own_side_cos = if session.params.raw_cage {
        None
    } else {
        Some(OWN_SIDE_COS)
    };
    let residual = 1e-7 * session.diagonal;
    session
        .groups
        .iter()
        .map(|g| AnalyticRules {
            lo: g.offset - g.max_ray,
            hi: g.offset,
            facing_min: FACING_MIN,
            own_side_cos,
            residual,
        })
        .collect()
}

/// Derive quantization `Steps` for `session` given the height map bit depth (`8` or `16`).
pub fn steps_for_session(session: &FullBakeSession, height_bits: u32) -> Steps {
    let extent = (session.position_max[0] - session.position_min[0])
        .max(session.position_max[1] - session.position_min[1])
        .max(session.position_max[2] - session.position_min[2]);
    let denom = ((1u64 << height_bits.clamp(1, 30)) - 1) as f64;
    Steps {
        height: (session.height_range[1] - session.height_range[0]) / denom,
        position: extent / 255.0,
        normal: normal_step(),
    }
}

/// Deduplicated analytic map families in `maps` encounter order, plus `need_ray` (`true` when any
/// requested map is not answered analytically).
pub fn analytic_kinds_for_maps(maps: &[BakeMapKindFull]) -> (Vec<AnalyticMap>, bool) {
    let mut kinds = Vec::new();
    let mut need_ray = false;
    for &m in maps {
        match AnalyticMap::from_bake_map_kind(m) {
            Some(kind) => {
                if !kinds.contains(&kind) {
                    kinds.push(kind);
                }
            }
            None => need_ray = true,
        }
    }
    (kinds, need_ray)
}

/// Verify an `AnalyticPlan` directly in-process against a `FullBakeSession`, calling
/// `session.base_rays_for_samples`, `solve_sample`, and `session.probe_batch` without FFI
/// round-trips. Groups with any mismatch exceeding tolerance are deactivated (`plan.active[g] = 0`,
/// `plan.reason[g] = Some(AnalyticFallback::Mismatch)`).
pub fn verify_analytic(
    session: &FullBakeSession,
    plan: &mut AnalyticPlan,
    rules: &[AnalyticRules],
    verify: AnalyticVerifyMode,
    steps: Steps,
    budget_limit: u64,
) -> Result<AnalyticVerifyReport, BakeError> {
    let (kinds, need_ray) = analytic_kinds_for_maps(&session.params.maps);
    let mut tolerance = AnalyticLimits {
        position: steps.position,
        normal: steps.normal,
        height: steps.height,
    };
    for k in 0..plan.patches.len() {
        let l = limit_of(plan, k, steps);
        tolerance.position = tolerance.position.max(l.position);
        tolerance.normal = tolerance.normal.max(l.normal);
        tolerance.height = tolerance.height.max(l.height);
    }

    let group_count = session.groups.len();
    let mut verified = vec![0usize; group_count];
    let mut deviations = Deviations::new();
    let mut mismatches: Vec<AnalyticMismatch> = plan
        .stale
        .iter()
        .map(|x| AnalyticMismatch {
            group: session
                .groups
                .get(x.group)
                .map(|g| g.id.clone())
                .unwrap_or_default(),
            patch: plan.patches[x.patch].name.clone(),
            map: AnalyticMap::Position,
            worst: x.guard.worst,
            tolerance: plan.patches[x.patch].chord,
            count: x.guard.moved,
        })
        .collect();
    let mut work_used = 0u64;

    if verify != AnalyticVerifyMode::Off {
        let atlas = session.atlas.as_ref().ok_or_else(|| {
            BakeError::invalid_arg(
                "atlas required for analytic verification",
                "{}".to_string(),
                None,
            )
        })?;
        let b = &atlas.surface;
        let width = session.params.width;
        let height = session.params.height;
        let wf = width as f64;
        let hf = height as f64;
        let grid = (session.params.samples as f64).sqrt().round() as usize;
        let gf = grid as f64;
        let has_pos = kinds.contains(&AnalyticMap::Position);
        let has_nrm = kinds.contains(&AnalyticMap::Normal);
        let has_hgt = kinds.contains(&AnalyticMap::Height);

        // Key `(group, patch, map)` gives deterministic TS-parity sort order via BTreeMap.
        let mut worst: BTreeMap<(usize, usize, AnalyticMap), (f64, usize)> = BTreeMap::new();
        let mut note = |g: usize, patch: usize, map: AnalyticMap, x: f64, limit: f64| {
            if !(x > limit) {
                return;
            }
            let entry = worst.entry((g, patch, map)).or_insert((0.0, 0));
            if x > entry.0 {
                entry.0 = x;
            }
            entry.1 += 1;
        };

        for g in 0..group_count {
            if plan.active.get(g).copied().unwrap_or(0) != 1 {
                continue;
            }
            let mut covered: Vec<usize> = Vec::new();
            for t in 0..session.triangles.group.len() {
                if session.triangles.group[t] == (g as i32) && plan.start[t + 1] > plan.start[t] {
                    covered.push(t);
                }
            }
            let samples: Vec<StratifiedSample> = if verify == AnalyticVerifyMode::All {
                let mut all_samples = Vec::new();
                for (index, &t) in covered.iter().enumerate() {
                    let i0 = b.indices[t * 3] as usize;
                    let i1 = b.indices[t * 3 + 1] as usize;
                    let i2 = b.indices[t * 3 + 2] as usize;
                    let p0 = [b.uv[i0 * 2] * wf, b.uv[i0 * 2 + 1] * hf];
                    let p1 = [b.uv[i1 * 2] * wf, b.uv[i1 * 2 + 1] * hf];
                    let p2 = [b.uv[i2 * 2] * wf, b.uv[i2 * 2 + 1] * hf];
                    let area =
                        (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
                    if area == 0.0 {
                        continue;
                    }
                    let ya = 0isize.max(p0[1].min(p1[1]).min(p2[1]).floor() as isize);
                    let yb =
                        ((height as isize) - 1).min(p0[1].max(p1[1]).max(p2[1]).floor() as isize);
                    let xa = 0isize.max(p0[0].min(p1[0]).min(p2[0]).floor() as isize);
                    let xb =
                        ((width as isize) - 1).min(p0[0].max(p1[0]).max(p2[0]).floor() as isize);
                    if yb < ya || xb < xa {
                        continue;
                    }
                    for y in ya..=yb {
                        for x in xa..=xb {
                            for k in 0..(grid * grid) {
                                let px = (x as f64) + (((k % grid) as f64) + 0.5) / gf;
                                let py = (y as f64) + (((k / grid) as f64) + 0.5) / gf;
                                let w1 = ((px - p0[0]) * (p2[1] - p0[1])
                                    - (p2[0] - p0[0]) * (py - p0[1]))
                                    / area;
                                let w2 = ((p1[0] - p0[0]) * (py - p0[1])
                                    - (px - p0[0]) * (p1[1] - p0[1]))
                                    / area;
                                let w0 = 1.0 - w1 - w2;
                                if w1 < 0.0 || w2 < 0.0 || w0 < 0.0 {
                                    continue;
                                }
                                all_samples.push(StratifiedSample {
                                    index,
                                    w: [w0, w1, w2],
                                });
                            }
                        }
                    }
                }
                all_samples
            } else {
                let areas: Vec<f64> = covered
                    .iter()
                    .map(|&t| {
                        let i0 = (b.indices[t * 3] as usize) * 3;
                        let i1 = (b.indices[t * 3 + 1] as usize) * 3;
                        let i2 = (b.indices[t * 3 + 2] as usize) * 3;
                        let q0 = [b.position[i0], b.position[i0 + 1], b.position[i0 + 2]];
                        let q1 = [b.position[i1], b.position[i1 + 1], b.position[i1 + 2]];
                        let q2 = [b.position[i2], b.position[i2 + 1], b.position[i2 + 2]];
                        length(cross(sub(q1, q0), sub(q2, q0)))
                    })
                    .collect();
                stratified_samples(&areas, VERIFY_SAMPLES)
            };

            let mut solved: Vec<(AnalyticHit, ProbeQuery)> = Vec::new();
            if !samples.is_empty() {
                let ray_inputs: Vec<(u32, f64, f64)> = samples
                    .iter()
                    .map(|s| (covered[s.index] as u32, s.w[1], s.w[2]))
                    .collect();
                let surface_samples = session.base_rays_for_samples(&ray_inputs)?;
                for (s, at) in samples.iter().zip(surface_samples.iter()) {
                    let t = covered[s.index];
                    if let Some(exact) = solve_sample(
                        plan,
                        t,
                        s.w,
                        at.pos,
                        at.ray,
                        at.nrm,
                        Some(at.face_normal),
                        &rules[g],
                        at.averaged,
                    ) {
                        solved.push((
                            exact,
                            ProbeQuery {
                                p: at.pos,
                                n: at.nrm,
                                cage: at.ray,
                                group: g,
                                averaged: at.averaged,
                            },
                        ));
                    }
                }
            }

            if solved.is_empty() {
                work_used = work_used.saturating_add(1);
                if work_used > budget_limit {
                    return Err(BakeError::work_budget(work_used, budget_limit));
                }
                continue;
            }

            let queries: Vec<ProbeQuery> = solved.iter().map(|(_, q)| q.clone()).collect();
            let remaining = budget_limit.saturating_sub(work_used);
            let (probed, used) = session.probe_batch(&queries, remaining)?;
            work_used = work_used.saturating_add(used);
            if work_used > budget_limit {
                return Err(BakeError::work_budget(work_used, budget_limit));
            }

            for ((exact, _), ray) in solved.iter().zip(probed.iter()) {
                let limit = limit_of(plan, exact.patch, steps);
                verified[g] += 1;
                if has_pos {
                    let d = length(sub(ray.point, exact.point));
                    deviations.add(AnalyticMap::Position, d);
                    note(g, exact.patch, AnalyticMap::Position, d, limit.position);
                }
                if has_nrm && ray.has_facet {
                    let d = angle_between(ray.facet, exact.normal);
                    deviations.add(AnalyticMap::Normal, d);
                    note(g, exact.patch, AnalyticMap::Normal, d, limit.normal);
                }
                if has_hgt {
                    let d = (ray.height - exact.height).abs();
                    deviations.add(AnalyticMap::Height, d);
                    note(g, exact.patch, AnalyticMap::Height, d, limit.height);
                }
            }
        }

        for ((g, patch_idx, map), (worst_val, count)) in worst {
            mismatches.push(AnalyticMismatch {
                group: session
                    .groups
                    .get(g)
                    .map(|gr| gr.id.clone())
                    .unwrap_or_default(),
                patch: plan.patches[patch_idx].name.clone(),
                map,
                worst: worst_val,
                tolerance: limit_of(plan, patch_idx, steps).get(map),
                count,
            });
            plan.active[g] = 0;
            plan.reason[g] = Some(AnalyticFallback::Mismatch);
        }
    }

    let maps: Vec<AnalyticMapReport> = kinds
        .iter()
        .map(|&map| {
            let s = deviations.summary(map);
            AnalyticMapReport {
                map,
                verified: s.verified,
                max: s.max,
                p99: s.p99,
                tolerance: tolerance.get(map),
            }
        })
        .collect();

    let groups: Vec<AnalyticGroupInfo> = session
        .groups
        .iter()
        .enumerate()
        .map(|(k, g)| AnalyticGroupInfo {
            id: g.id.clone(),
            patches: plan.names.get(k).cloned().unwrap_or_default(),
            analytic: plan.active.get(k).copied().unwrap_or(0) == 1,
            reason: plan.reason.get(k).copied().flatten(),
            verified: verified[k],
            guarded: plan.guarded.get(k).copied().unwrap_or(0),
        })
        .collect();

    Ok(AnalyticVerifyReport {
        verify,
        kinds,
        need_ray,
        steps,
        tolerance,
        maps,
        groups,
        verified,
        mismatches,
        deviations,
        work_units: work_used,
    })
}

/// Solve a batch of rasterized analytic subsamples directly into `AnalyticOverride` records for
/// `FullBakeSession::bake_rows` / `FullBakeSession::correspond`.
pub fn solve_overrides_for_samples(
    plan: &AnalyticPlan,
    samples: &[AnalyticSubsampleQuery],
    triangle_face_normals: &[f64],
    rules: &[AnalyticRules],
) -> Vec<AnalyticOverride> {
    let mut overrides = Vec::new();
    for s in samples {
        let tri = s.tri as usize;
        let g = s.group as usize;
        if g >= rules.len() || plan.active.get(g).copied().unwrap_or(0) != 1 {
            continue;
        }
        let f_off = tri * 3;
        let side = if f_off + 2 < triangle_face_normals.len() {
            Some([
                triangle_face_normals[f_off],
                triangle_face_normals[f_off + 1],
                triangle_face_normals[f_off + 2],
            ])
        } else {
            None
        };
        if let Some(exact) = solve_sample(
            plan,
            tri,
            [s.w0, s.w1, s.w2],
            s.pos,
            s.ray,
            s.nrm,
            side,
            &rules[g],
            s.averaged,
        ) {
            overrides.push(AnalyticOverride {
                texel: s.texel,
                sub_s: s.sub_s,
                point: exact.point,
                normal: exact.normal,
                height: exact.height,
            });
        }
    }
    overrides
}

/// Rasterize active analytic groups on `rows` and solve their exact overrides completely in Rust
/// for `FullBakeSession::bake_rows` (eliminating TS FFI round-trips).
pub fn solve_overrides_for_rows(
    session: &FullBakeSession,
    plan: &AnalyticPlan,
    rules: &[AnalyticRules],
    rows: &[u32],
) -> Result<Vec<AnalyticOverride>, BakeError> {
    if !plan.active.iter().any(|&a| a == 1) {
        return Ok(Vec::new());
    }
    let subsamples = session.raster_analytic_subsamples(rows, &plan.active)?;
    Ok(solve_overrides_for_samples(
        plan,
        &subsamples,
        &session.triangles.face,
        rules,
    ))
}

impl FullBakeSession {
    /// Plan, guard, and verify analytic NURBS patches in-process, storing `AnalyticState` on
    /// `self.analytic` so subsequent `bake_rows` and `correspond` calls resolve analytic overrides
    /// directly in Rust without FFI round-trips.
    pub fn attach_analytic(
        &mut self,
        input: AnalyticAttachInput<'_>,
    ) -> Result<AnalyticVerifyReport, BakeError> {
        let detail_mesh = decode_fxem(input.detail_fxem).map_err(|e| BakeError {
            code: e.code,
            message: e.message,
            detail_json: e.detail_json,
            hint: e.hint,
        })?;
        let mut plan = plan_analytic_for_session(
            self,
            &detail_mesh,
            input.domain,
            input.detail_domain,
            input.patches,
        )?;
        let rules = rules_for_session(self);
        let steps = steps_for_session(self, input.height_bits);
        let report = verify_analytic(
            self,
            &mut plan,
            &rules,
            input.verify,
            steps,
            input.budget_limit,
        )?;
        self.analytic = Some(AnalyticState {
            plan,
            rules,
            need_ray: report.need_ray,
            report: report.clone(),
        });
        Ok(report)
    }

    /// Solve analytic overrides for `rows` using the attached `AnalyticState`, or return empty
    /// when no analytic state is attached.
    pub fn solve_attached_analytic_rows(
        &self,
        rows: &[u32],
    ) -> Result<Vec<AnalyticOverride>, BakeError> {
        let Some(ref state) = self.analytic else {
            return Ok(Vec::new());
        };
        solve_overrides_for_rows(self, &state.plan, &state.rules, rows)
    }

    /// Solve analytic overrides across all tile rows of the atlas using the attached
    /// `AnalyticState`, or return empty when no analytic state is attached.
    pub fn solve_attached_analytic_all_rows(&self) -> Result<Vec<AnalyticOverride>, BakeError> {
        if self.analytic.is_none() {
            return Ok(Vec::new());
        }
        let tile_rows = (self.params.height + BAKE_TILE - 1) / BAKE_TILE;
        let all_rows: Vec<u32> = (0..tile_rows as u32).collect();
        self.solve_attached_analytic_rows(&all_rows)
    }

    /// Solve explicit analytic subsamples using the attached `AnalyticState`, or return empty
    /// when no analytic state is attached.
    pub fn solve_attached_analytic_samples(
        &self,
        samples: &[AnalyticSubsampleQuery],
    ) -> Result<Vec<AnalyticOverride>, BakeError> {
        let Some(ref state) = self.analytic else {
            return Ok(Vec::new());
        };
        Ok(solve_overrides_for_samples(
            &state.plan,
            samples,
            &self.triangles.face,
            &state.rules,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bake::full_cage::{
        BakeCageSpecFull, BakeDirectionFull, BakeParamsFull, BakeSurfaceFull, ResolvedSlotFull,
        WrapAxisFull,
    };
    use crate::mesh::FACE_FLOAT;
    use crate::query::export_mesh::{export_mesh, ExportMeshOptions};
    use crate::uv::fxem::{encode_fxem, FxemNames};

    fn planar_patch(name: &str, y: f64, chord: f64, angle: f64) -> AnalyticPatch {
        // Bilinear NURBS patch over x in [-1, 1], z in [-1, 1] at height y.
        // Su = (+2, 0, 0), Sv = (0, 0, -2) => Su x Sv = (0, +4, 0) -> normal +Y!
        AnalyticPatch {
            name: name.to_string(),
            surface: NurbsSurface {
                degree_u: 1,
                degree_v: 1,
                nu: 2,
                nv: 2,
                points: vec![
                    [-1.0, y, 1.0],
                    [-1.0, y, -1.0],
                    [1.0, y, 1.0],
                    [1.0, y, -1.0],
                ],
                weights: None,
                knots_u: vec![0.0, 0.0, 1.0, 1.0],
                knots_v: vec![0.0, 0.0, 1.0, 1.0],
            },
            chord,
            angle,
        }
    }

    fn bicubic_dome_patch(name: &str, bump: f64) -> AnalyticPatch {
        // 4x4 bicubic Bezier patch over x, z in [-1, 1] with smooth central dome of height `bump`.
        // u goes -1..+1 in x, v goes +1..-1 in z so Su x Sv points +Y.
        let mut points = Vec::with_capacity(16);
        for i in 0..4 {
            let x = -1.0 + (2.0 * (i as f64)) / 3.0;
            for j in 0..4 {
                let z = 1.0 - (2.0 * (j as f64)) / 3.0;
                let inner = if (i == 1 || i == 2) && (j == 1 || j == 2) {
                    bump
                } else {
                    0.0
                };
                points.push([x, inner, z]);
            }
        }
        AnalyticPatch {
            name: name.to_string(),
            surface: NurbsSurface {
                degree_u: 3,
                degree_v: 3,
                nu: 4,
                nv: 4,
                points,
                weights: None,
                knots_u: vec![0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0],
                knots_v: vec![0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0],
            },
            chord: 1e-3,
            angle: 12.0,
        }
    }

    fn pole_cap_surface() -> NurbsSurface {
        // Degenerate pole at u = 0 (all control points collapse to (0, 0, 0)) fanning across the XZ plane.
        // At u = 0, Sv = 0 so cross(Su, Sv) = 0; limit normal from u > 0 is +Y everywhere!
        NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 1.0],
                [1.0, 0.0, -1.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn make_tagged_quad_mesh(
        y: f64,
        tag_name: Option<&str>,
        uv0_range: [f32; 4],
        set_uv1: bool,
    ) -> EditMesh {
        let mut m = EditMesh::new();
        // CCW winding for +Y normal: (-1,y,1) -> (1,y,1) -> (1,y,-1) -> (-1,y,-1)
        let v0 = m.add_vertex(-1.0, y, 1.0).unwrap();
        let v1 = m.add_vertex(1.0, y, 1.0).unwrap();
        let v2 = m.add_vertex(1.0, y, -1.0).unwrap();
        let v3 = m.add_vertex(-1.0, y, -1.0).unwrap();
        let f = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
        if let Some(name) = tag_name {
            let t = m.tag_index(name, true);
            m.add_tag(f, t);
        }
        let halves = m.face_halves(f);
        let uv0s = [
            [uv0_range[0], uv0_range[1]],
            [uv0_range[2], uv0_range[1]],
            [uv0_range[2], uv0_range[3]],
            [uv0_range[0], uv0_range[3]],
        ];
        // Matching planar_patch domain: s in [0,1] maps x in [-1,1], t in [0,1] maps z in [1,-1].
        let uv1s = [[0.0f32, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        for (k, h) in halves.into_iter().enumerate() {
            m.set_corner(CornerChannelKind::Uv0, h, &uv0s[k]);
            if set_uv1 {
                m.set_corner(CornerChannelKind::Uv1, h, &uv1s[k]);
            }
        }
        m
    }

    fn export_bake_surface(mesh: &EditMesh) -> BakeSurfaceFull {
        let out = export_mesh(mesh, &ExportMeshOptions::default()).unwrap();
        let uv0 = out.uvs[0].as_ref().expect("uv0 present");
        let tri_slot = vec![0i32; out.sidecar.triangle_face.len()];
        BakeSurfaceFull {
            position: out.positions.iter().map(|&x| x as f64).collect(),
            normal: out.normals.iter().map(|&x| x as f64).collect(),
            tangent: out.tangents.iter().map(|&x| x as f64).collect(),
            uv: uv0.iter().map(|&x| x as f64).collect(),
            indices: out.indices_u32,
            vertex_corner: out.sidecar.vertex_corner,
            triangle_slot: tri_slot,
            triangle_face: out.sidecar.triangle_face,
        }
    }

    fn make_bake_params(w: usize, h: usize) -> BakeParamsFull {
        let slot = ResolvedSlotFull {
            base_color: [1.0, 1.0, 1.0, 1.0],
            roughness: 0.5,
            metallic: 0.0,
            emissive: [0.0, 0.0, 0.0],
            material_id: [0.9, 0.12, 0.1],
        };
        BakeParamsFull {
            maps: vec![
                BakeMapKindFull::Normal,
                BakeMapKindFull::Position,
                BakeMapKindFull::Height,
            ],
            target_vertex: false,
            width: w,
            height: h,
            wrap_u: WrapAxisFull::None,
            wrap_v: WrapAxisFull::None,
            cage: BakeCageSpecFull {
                offset: Some(0.5),
                max_ray: Some(1.0),
            },
            direction: BakeDirectionFull::Averaged,
            group_prefix: None,
            floater_tag: None,
            group_overrides: Vec::new(),
            gutter: Some(2),
            protect_mip: 0,
            samples: 1,
            filter_bspline: false,
            raw_cage: false,
            ao_rays: 8,
            ao_bias_deg: 0.0,
            ao_distance: Some(1.0),
            ao_scope_all: false,
            ao_exclude: Vec::new(),
            ao_linear: true,
            ao_floor: None,
            ao_denoise: 0,
            height_range: Some([-0.5, 0.5]),
            position_sphere: false,
            thickness_rays: 8,
            thickness_distance: None,
            edge_wear_range: [0.0, 1.0],
            edge_wear_noise_scale: 0.1,
            edge_wear_noise_amount: 0.0,
            edge_wear_noise_seed: 0,
            cavity_range: [0.0, 1.0],
            resolved_slots: vec![slot],
            fallback_slot: slot,
        }
    }

    #[test]
    fn exact_patch_normal_handles_regular_pole_and_cone_apex() {
        // 1. Regular planar surface: +Y everywhere.
        let plane = planar_patch("plane", 0.2, 1e-3, 12.0);
        let n = exact_patch_normal(&plane.surface, 0.5, 0.5).unwrap();
        assert!((n[0]).abs() < 1e-12 && (n[1] - 1.0).abs() < 1e-12 && (n[2]).abs() < 1e-12);

        // 2. Degenerate pole on planar fan: exact cross is 0 at u=0, limit normal recovers +Y.
        let pole = pole_cap_surface();
        let pole_n = exact_patch_normal(&pole, 0.0, 0.5).unwrap();
        assert!(
            (pole_n[0]).abs() < 1e-10
                && (pole_n[1] - 1.0).abs() < 1e-10
                && (pole_n[2]).abs() < 1e-10,
            "expected limit normal +Y at pole, got {:?}",
            pole_n
        );

        // 3. Collapsed zero-area surface has no normal anywhere.
        let collapsed = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![[0.0, 0.0, 0.0]; 4],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        assert!(exact_patch_normal(&collapsed, 0.5, 0.5).is_none());

        // 4. Cone apex (normals from opposite sides disagree by > 1 deg) returns None.
        let cone_wedge = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [-1.0, 0.0, 1.0],
                [-1.0, 0.0, -1.0],
                [0.0, 1.0, 0.0],
                [0.0, 1.0, 0.0],
                [1.0, 0.0, 1.0],
                [1.0, 0.0, -1.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 0.5, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        assert!(exact_patch_normal(&cone_wedge, 0.5, 0.5).is_none());
    }

    #[test]
    fn patch_tags_strips_numeric_and_mirror_suffixes_recursively() {
        let mut m = EditMesh::new();
        let t_base = m.tag_index("hood", true);
        let t_mirror = m.tag_index("hood.mirror", true);
        let t_indexed = m.tag_index("hood.mirror.2", true);
        let tags = patch_tags(&m, "hood.mirror.2");
        assert_eq!(tags, vec![t_indexed, t_mirror, t_base]);

        // Unregistered intermediate suffix returns -1 in its slot, matching TS.
        let tags2 = patch_tags(&m, "hood.mirror.99");
        assert_eq!(tags2, vec![-1, t_mirror, t_base]);

        // Trailing dot without digits is not stripped.
        assert_eq!(patch_tags(&m, "hood."), vec![-1]);
    }

    #[test]
    fn solve_ray_converges_on_planar_and_bicubic_and_rejects_invalid_rays() {
        let rules = AnalyticRules {
            lo: -0.5,
            hi: 0.5,
            facing_min: FACING_MIN,
            own_side_cos: Some(OWN_SIDE_COS),
            residual: 1e-7,
        };

        // 1. Planar patch at y = 0.15, ray from (0.2, 0.0, -0.3) along +Y.
        let plane = planar_patch("top", 0.15, 1e-3, 12.0);
        let hit = solve_ray(
            &plane,
            [0.5, 0.5],
            [0.2, 0.0, -0.3],
            [0.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
            Some([0.0, 1.0, 0.0]),
            &rules,
            true,
        )
        .expect("planar ray should hit");
        assert!((hit.point[0] - 0.2).abs() < 1e-10);
        assert!((hit.point[1] - 0.15).abs() < 1e-10);
        assert!((hit.point[2] + 0.3).abs() < 1e-10);
        assert!((hit.height - 0.15).abs() < 1e-10);
        assert!((hit.normal[1] - 1.0).abs() < 1e-12);

        // 2. Curved bicubic dome patch: solve from perturbed seed and verify residual & height.
        let dome = bicubic_dome_patch("dome", 0.4);
        let target_s = 0.37;
        let target_t = 0.61;
        let target_eval = evaluate(&dome, target_s, target_t);
        let ray_dir = normalize([0.1, 1.0, -0.05]);
        let true_h = 0.18;
        let origin = sub(target_eval.point, scale(ray_dir, true_h));
        let solved = solve_ray(
            &dome,
            [target_s + 0.08, target_t - 0.07],
            origin,
            ray_dir,
            [0.0, 1.0, 0.0],
            Some([0.0, 1.0, 0.0]),
            &rules,
            true,
        )
        .expect("bicubic dome ray should converge");
        assert!(length(sub(solved.point, target_eval.point)) < 1e-9);
        assert!((solved.height - true_h).abs() < 1e-9);
        assert!((solved.s - target_s).abs() < 1e-9);
        assert!((solved.t - target_t).abs() < 1e-9);

        // 3. Reject out-of-cage-span (behind ray / above hi).
        assert!(solve_ray(
            &plane,
            [0.5, 0.5],
            [0.0, -0.8, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
            Some([0.0, 1.0, 0.0]),
            &rules,
            true,
        )
        .is_none());

        // 4. Reject missed ray outside patch boundary (x = 3.0).
        assert!(solve_ray(
            &plane,
            [0.5, 0.5],
            [3.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
            Some([0.0, 1.0, 0.0]),
            &rules,
            true,
        )
        .is_none());

        // 5. Reject backface (ray pointing -Y into +Y patch with no side flip).
        assert!(solve_ray(
            &plane,
            [0.5, 0.5],
            [0.0, 0.0, 0.0],
            [0.0, -1.0, 0.0],
            [0.0, -1.0, 0.0],
            None,
            &rules,
            true,
        )
        .is_none());

        // 6. Reject own_side_cos violation when averaged=true (shading normal orthogonal to patch normal).
        assert!(solve_ray(
            &plane,
            [0.5, 0.5],
            [0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 0.0, 0.0],
            Some([0.0, 1.0, 0.0]),
            &rules,
            true,
        )
        .is_none());
        // Accepted when averaged=false.
        assert!(solve_ray(
            &plane,
            [0.5, 0.5],
            [0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 0.0, 0.0],
            Some([0.0, 1.0, 0.0]),
            &rules,
            false,
        )
        .is_some());
    }

    #[test]
    fn guard_patches_passes_matching_detail_and_flags_moved_descriptor() {
        let patch = planar_patch("panel", 0.1, 1e-3, 12.0);
        let matching_detail = make_tagged_quad_mesh(0.1, Some("panel"), [0.1, 0.1, 0.9, 0.9], true);
        let guards_ok = guard_patches(
            &matching_detail,
            std::slice::from_ref(&patch),
            CornerChannelKind::Uv1,
        );
        assert_eq!(guards_ok.len(), 1);
        assert_eq!(guards_ok[0].checked, 4);
        assert_eq!(guards_ok[0].moved, 0);
        assert!(guards_ok[0].worst < 1e-6);
        assert!(guards_ok[0].turn >= 0.0 && guards_ok[0].turn < 1e-9);

        // Move the detail vertices 0.05m off the recorded descriptor -> stale!
        let moved_detail = make_tagged_quad_mesh(0.15, Some("panel"), [0.1, 0.1, 0.9, 0.9], true);
        let guards_moved = guard_patches(&moved_detail, &[patch], CornerChannelKind::Uv1);
        assert_eq!(guards_moved[0].checked, 4);
        assert_eq!(guards_moved[0].moved, 4);
        assert!((guards_moved[0].worst - 0.05).abs() < 1e-6);
    }

    #[test]
    fn plan_analytic_solve_sample_and_verify_end_to_end() {
        let base = make_tagged_quad_mesh(0.0, Some("panel"), [0.125, 0.125, 0.875, 0.875], true);
        let detail = make_tagged_quad_mesh(0.1, Some("panel"), [0.125, 0.125, 0.875, 0.875], true);
        let base_fxem = encode_fxem(&base, &FxemNames::from_mesh(&base));
        let detail_fxem = encode_fxem(&detail, &FxemNames::from_mesh(&detail));
        let base_surf = export_bake_surface(&base);
        let detail_surf = export_bake_surface(&detail);
        let params = make_bake_params(16, 16);

        let session = FullBakeSession::prepare(
            &base_fxem,
            &detail_fxem,
            Some(base_surf),
            detail_surf,
            None,
            params,
            1_000_000,
        )
        .unwrap();

        let patch = planar_patch("panel", 0.1, 1e-3, 12.0);
        let mut plan = plan_analytic_for_session(
            &session,
            &detail,
            CornerChannelKind::Uv1,
            CornerChannelKind::Uv1,
            vec![patch],
        )
        .unwrap();

        assert_eq!(plan.active, vec![1]);
        assert_eq!(plan.reason, vec![None]);
        assert_eq!(plan.names, vec![vec!["panel".to_string()]]);
        assert_eq!(plan.guarded, vec![4]);
        assert!(plan.stale.is_empty());

        let rules = rules_for_session(&session);
        let steps = steps_for_session(&session, 8);
        assert!((steps.normal - normal_step()).abs() < 1e-12);

        // Verify in-process with Sample mode -> 0 mismatches, group stays active.
        let report = verify_analytic(
            &session,
            &mut plan,
            &rules,
            AnalyticVerifyMode::Sample,
            steps,
            1_000_000,
        )
        .unwrap();
        assert!(report.mismatches.is_empty());
        assert_eq!(plan.active, vec![1]);
        assert_eq!(report.verified[0], VERIFY_SAMPLES);
        assert!(report.deviations.summary(AnalyticMap::Position).max < 1e-5);
        assert!(report.deviations.summary(AnalyticMap::Height).max < 1e-5);
        assert!(report.deviations.summary(AnalyticMap::Normal).max < 1e-4);

        // Solve overrides directly for all tile rows -> 12 x 12 = 144 covered texels.
        let overrides = solve_overrides_for_rows(&session, &plan, &rules, &[0]).unwrap();
        assert_eq!(overrides.len(), 144);
        for ov in &overrides {
            assert!((ov.point[1] - 0.1).abs() < 1e-6);
            assert!((ov.height - 0.1).abs() < 1e-6);
            assert!((ov.normal[1] - 1.0).abs() < 1e-6);
        }

        // Now verify stale-descriptor fallback when detail moved.
        let moved_detail =
            make_tagged_quad_mesh(0.25, Some("panel"), [0.125, 0.125, 0.875, 0.875], true);
        let moved_plan = plan_analytic_for_session(
            &session,
            &moved_detail,
            CornerChannelKind::Uv1,
            CornerChannelKind::Uv1,
            vec![planar_patch("panel", 0.1, 1e-3, 12.0)],
        )
        .unwrap();
        assert_eq!(moved_plan.active, vec![0]);
        assert_eq!(moved_plan.reason, vec![Some(AnalyticFallback::DetailMoved)]);
        assert_eq!(moved_plan.stale.len(), 1);

        // Floater face on detail disqualifies group with DetailNotPatches.
        let mut floater_detail =
            make_tagged_quad_mesh(0.1, Some("panel"), [0.125, 0.125, 0.875, 0.875], true);
        floater_detail.f_flags[0] |= FACE_FLOAT;
        let floater_plan = plan_analytic_for_session(
            &session,
            &floater_detail,
            CornerChannelKind::Uv1,
            CornerChannelKind::Uv1,
            vec![planar_patch("panel", 0.1, 1e-3, 12.0)],
        )
        .unwrap();
        assert_eq!(floater_plan.active, vec![0]);
        assert_eq!(
            floater_plan.reason,
            vec![Some(AnalyticFallback::DetailNotPatches)]
        );
    }

    #[test]
    fn stratified_samples_is_deterministic_valid_barycentric_and_area_weighted() {
        let areas = [1.0, 3.0];
        let samples = stratified_samples(&areas, 200);
        assert_eq!(samples.len(), 200);
        let mut counts = [0usize; 2];
        for s in &samples {
            counts[s.index] += 1;
            let sum = s.w[0] + s.w[1] + s.w[2];
            assert!((sum - 1.0).abs() < 1e-12);
            assert!(s.w[0] >= 0.0 && s.w[1] >= 0.0 && s.w[2] >= 0.0);
        }
        assert_eq!(counts[0], 50);
        assert_eq!(counts[1], 150);

        // Deterministic repeat call matches bit-for-bit.
        assert_eq!(samples, stratified_samples(&areas, 200));

        // Zero total area yields empty samples.
        assert!(stratified_samples(&[0.0, 0.0], 16).is_empty());
    }

    #[test]
    fn deviations_and_allowed_limits_match_ts_formulas() {
        let mut dev = Deviations::new();
        assert_eq!(
            dev.summary(AnalyticMap::Height),
            DeviationSummary {
                verified: 0,
                max: 0.0,
                p99: 0.0
            }
        );
        for i in 1..=100 {
            dev.add(AnalyticMap::Height, i as f64);
        }
        let s = dev.summary(AnalyticMap::Height);
        assert_eq!(s.verified, 100);
        assert_eq!(s.max, 100.0);
        assert_eq!(s.p99, 99.0);

        let patch = planar_patch("p", 0.0, 0.002, 12.0);
        let steps = Steps {
            height: 0.001,
            position: 0.005,
            normal: normal_step(),
        };
        let lim_unmeasured = allowed(&patch, steps, -1.0);
        assert_eq!(lim_unmeasured.height, 0.002);
        assert_eq!(lim_unmeasured.position, 0.005);
        assert!((lim_unmeasured.normal - (12.0 + steps.normal)).abs() < 1e-12);

        let lim_measured = allowed(&patch, steps, 3.5);
        assert!((lim_measured.normal - (3.5 + steps.normal)).abs() < 1e-12);
    }

    #[test]
    fn verify_analytic_all_mode_detects_mismatch_and_deactivates_group() {
        // Detail sits at y = 0.10 without uv1 so guard does not run (checked = 0),
        // while the descriptor is placed at y = 0.25 -> verifier must catch mismatch in All mode!
        let base = make_tagged_quad_mesh(0.0, Some("panel"), [0.25, 0.25, 0.75, 0.75], true);
        let detail = make_tagged_quad_mesh(0.1, Some("panel"), [0.25, 0.25, 0.75, 0.75], false);
        let base_fxem = encode_fxem(&base, &FxemNames::from_mesh(&base));
        let detail_fxem = encode_fxem(&detail, &FxemNames::from_mesh(&detail));
        let base_surf = export_bake_surface(&base);
        let detail_surf = export_bake_surface(&detail);
        let params = make_bake_params(8, 8);

        let session = FullBakeSession::prepare(
            &base_fxem,
            &detail_fxem,
            Some(base_surf),
            detail_surf,
            None,
            params,
            1_000_000,
        )
        .unwrap();

        let mut plan = plan_analytic_for_session(
            &session,
            &detail,
            CornerChannelKind::Uv1,
            CornerChannelKind::Uv1,
            vec![planar_patch("panel", 0.25, 1e-3, 12.0)],
        )
        .unwrap();
        assert_eq!(plan.active, vec![1]);
        assert_eq!(plan.guarded, vec![0]);

        let rules = rules_for_session(&session);
        let steps = steps_for_session(&session, 8);
        let report = verify_analytic(
            &session,
            &mut plan,
            &rules,
            AnalyticVerifyMode::All,
            steps,
            1_000_000,
        )
        .unwrap();
        // UV [0.25, 0.75] on 8x8 -> 4x4 = 16 texels plus 4 centers lying on the shared quad
        // diagonal (matching TS `verifyAnalytic`, which tests each covered triangle independently).
        assert_eq!(report.verified[0], 20);
        assert_eq!(plan.active, vec![0]);
        assert_eq!(plan.reason, vec![Some(AnalyticFallback::Mismatch)]);
        assert!(!report.mismatches.is_empty());
        // Sorted deterministically by (group, patch, map): Height before Position.
        assert_eq!(report.mismatches[0].map, AnalyticMap::Height);
        assert!((report.mismatches[0].worst - 0.15).abs() < 1e-5);
        assert_eq!(report.mismatches[1].map, AnalyticMap::Position);
        assert!((report.mismatches[1].worst - 0.15).abs() < 1e-5);
    }

    #[test]
    fn solve_sample_picks_nearest_candidate_and_flips_reflected_normal() {
        // Two candidate patches at y = 0.30 and y = 0.08 (reflected winding so raw normal is -Y).
        let far = planar_patch("p_far", 0.30, 1e-3, 12.0);
        let mut near = planar_patch("p_near", 0.08, 1e-3, 12.0);
        // Flip v control points so Su x Sv points -Y (reflected patch).
        near.surface.points.swap(0, 1);
        near.surface.points.swap(2, 3);

        let plan = AnalyticPlan {
            patches: vec![far, near],
            start: vec![0, 2],
            candidate: vec![0, 1],
            domain: vec![0.0, 0.0, 1.0, 0.0, 0.5, 1.0],
            active: vec![1],
            reason: vec![None],
            names: vec![vec!["p_far".into(), "p_near".into()]],
            turn: vec![-1.0, -1.0],
            guarded: vec![0],
            stale: Vec::new(),
        };
        let rules = AnalyticRules {
            lo: -0.5,
            hi: 0.5,
            facing_min: FACING_MIN,
            own_side_cos: Some(OWN_SIDE_COS),
            residual: 1e-7,
        };
        let hit = solve_sample(
            &plan,
            0,
            [1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0],
            [0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
            Some([0.0, 1.0, 0.0]),
            &rules,
            true,
        )
        .expect("should select nearest candidate");
        assert_eq!(hit.patch, 1);
        assert!((hit.height - 0.08).abs() < 1e-10);
        // Reflected normal was flipped to match `side` (+Y).
        assert!((hit.normal[1] - 1.0).abs() < 1e-12);
    }

    #[test]
    fn attach_analytic_drives_bake_rows_and_correspond_in_process() {
        use crate::bake::full::GROUP_COUNTERS;

        let base = make_tagged_quad_mesh(0.0, Some("panel"), [0.125, 0.125, 0.875, 0.875], true);
        let detail = make_tagged_quad_mesh(0.1, Some("panel"), [0.125, 0.125, 0.875, 0.875], true);
        let base_fxem = encode_fxem(&base, &FxemNames::from_mesh(&base));
        let detail_fxem = encode_fxem(&detail, &FxemNames::from_mesh(&detail));
        let base_surf = export_bake_surface(&base);
        let detail_surf = export_bake_surface(&detail);
        let params = make_bake_params(16, 16);

        let mut session = FullBakeSession::prepare(
            &base_fxem,
            &detail_fxem,
            Some(base_surf),
            detail_surf,
            None,
            params,
            1_000_000,
        )
        .unwrap();
        assert!(session.analytic.is_none());

        let report = session
            .attach_analytic(AnalyticAttachInput {
                detail_fxem: &detail_fxem,
                domain: CornerChannelKind::Uv1,
                detail_domain: CornerChannelKind::Uv1,
                patches: vec![planar_patch("panel", 0.1, 1e-3, 12.0)],
                height_bits: 8,
                verify: AnalyticVerifyMode::Sample,
                budget_limit: 1_000_000,
            })
            .unwrap();
        assert!(session.analytic.is_some());
        assert!(report.mismatches.is_empty());
        assert!(!report.need_ray);
        assert_eq!(report.groups.len(), 1);
        assert!(report.groups[0].analytic);
        assert_eq!(report.groups[0].verified, VERIFY_SAMPLES);
        assert_eq!(report.groups[0].guarded, 4);

        // Standalone row/sample solving matches.
        let row_ov = session.solve_attached_analytic_rows(&[0]).unwrap();
        assert_eq!(row_ov.len(), 144);
        let subsamples = session.raster_analytic_subsamples(&[0], &[1]).unwrap();
        let sample_ov = session
            .solve_attached_analytic_samples(&subsamples)
            .unwrap();
        assert_eq!(sample_ov.len(), row_ov.len());
        for (a, b) in row_ov.iter().zip(sample_ov.iter()) {
            assert_eq!(a.texel, b.texel);
            assert_eq!(a.sub_s, b.sub_s);
            assert_eq!(a.point, b.point);
            assert_eq!(a.normal, b.normal);
            assert_eq!(a.height, b.height);
        }

        // Calling bake_rows with empty overrides automatically solves in-process and matches explicit overrides.
        let auto_out = session
            .bake_rows(&[0], 1_000_000, true, false, &[], false)
            .unwrap();
        let explicit_out = session
            .bake_rows(&[0], 1_000_000, true, false, &row_ov, false)
            .unwrap();
        assert_eq!(auto_out.sums, explicit_out.sums);
        assert_eq!(auto_out.counts, explicit_out.counts);
        assert_eq!(auto_out.counts[5], 144.0);
        assert_eq!(auto_out.counts[6], 0.0);
        assert_eq!(auto_out.counts.len(), GROUP_COUNTERS);

        // Calling correspond with empty overrides also resolves attached analytic in-process.
        session.correspond(1_000_000, true, false, &[]).unwrap();
        let corr = session.correspondence.as_ref().unwrap();
        assert_eq!(corr.counts[5], 144.0);
        assert_eq!(corr.counts[6], 0.0);

        // Re-attaching with a mismatched descriptor deactivates the group and disables overrides.
        let mismatch_report = session
            .attach_analytic(AnalyticAttachInput {
                detail_fxem: &detail_fxem,
                domain: CornerChannelKind::Uv1,
                detail_domain: CornerChannelKind::Uv1,
                patches: vec![planar_patch("panel", 0.25, 1e-3, 12.0)],
                height_bits: 8,
                verify: AnalyticVerifyMode::Sample,
                budget_limit: 1_000_000,
            })
            .unwrap();
        assert!(!mismatch_report.groups[0].analytic);
        assert_eq!(
            mismatch_report.groups[0].reason,
            Some(AnalyticFallback::DetailMoved)
        );
        assert!(session
            .solve_attached_analytic_rows(&[0])
            .unwrap()
            .is_empty());
        assert!(session
            .solve_attached_analytic_samples(&subsamples)
            .unwrap()
            .is_empty());
    }
}
