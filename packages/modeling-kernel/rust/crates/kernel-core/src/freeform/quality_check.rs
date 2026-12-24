//! High-level NURBS surface-quality gate: control-net density, shared-edge and trim-edge
//! G0/G1/G2/G3 continuity, interior isoparm fairness, feature-line fairness, highlight-line
//! fairness & joint-jump checks, and subject coverage, matching
//! `packages/modeling/src/surface-quality.ts`.

use std::collections::{BTreeMap, BTreeSet};

use crate::nurbs::algebra::side_parameters;
use crate::nurbs::basis::{check_surface, domain, surface_domain};
use crate::nurbs::eval::{
    curve_point, surface_curvature, surface_derivatives, surface_point, SurfaceLocator,
};

use super::highlight::{
    field_of, long_enough, trace_highlights_with_skip, HighlightField, HighlightOptions,
    HighlightPoint,
};
use super::quality_edge::{
    closest_on_side, closest_side_point, compare_frames, curvature_rate, curve_fairness,
    curve_polyline, fairness_limits, finite_positive, fmt_curve_place, fmt_curve_places,
    fmt_curve_spikes, fmt_worst, isoparm, point_fairness, polyline_distance, rate_step,
    side_sampler, side_vectors, surface_bounds, BoundaryFrame, EdgeSample, SideSampler,
    SIDE_SAMPLES,
};
use super::types::{
    cross3, dot3, fmt_json_f64, fmt_json_slice, fmt_json_str, invalid_arg, norm3, sub3, unit3,
    with_detail_kv, BevelError, CheckedCount, Continuity, Coverage, EdgeClass, EdgeLimits, Issue,
    NamedSurface, NurbsSurface, PatchSide, Point2, Severity, SurfaceCurvature, SurfaceDirection,
    TransitionKind, UncheckedGroup, UncheckedReason, D09_CLASSES, P3, PATCH_SIDES,
};

pub use super::quality_edge::{
    CurveFairness, CurvePlace, CurveSpike, FairnessOptions, FeatureLine, Worst,
};

/// Share of a transition band's widest station below which it counts as a run-out tip.
const TIP_SHARE: f64 = 0.01;
/// Largest highlight-field jump across a joint, in line spacings (`1/50` of stripe pitch).
const JOINT_JUMP: f64 = 0.02;
/// Sample positions per joint for the highlight break check.
const JOINT_SAMPLES: usize = 64;
/// Maximum subject names captured in one [`UncheckedGroup::sample`].
const COVERAGE_SAMPLE_CAP: usize = 8;

/// Control-net density result for one named patch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SurfaceDensity {
    pub name: String,
    /// Control points along `u` and `v`.
    pub net: [usize; 2],
    /// `Some(true | false)` when `maxNet` was explicitly requested; `None` when unbounded.
    pub pass: Option<bool>,
}

/// Side of patch `a` participating in a [`ContinuityEdge`]: a natural patch side or a trim loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EdgeSideA {
    Side(PatchSide),
    Trim,
}

impl EdgeSideA {
    const fn ord_key(self) -> u8 {
        match self {
            Self::Side(PatchSide::U0) => 0,
            Self::Side(PatchSide::U1) => 1,
            Self::Side(PatchSide::V0) => 2,
            Self::Side(PatchSide::V1) => 3,
            Self::Trim => 4,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Side(s) => s.as_str(),
            Self::Trim => "trim",
        }
    }
}

impl PartialOrd for EdgeSideA {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for EdgeSideA {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.ord_key().cmp(&other.ord_key())
    }
}

/// Achieved geometric continuity grade along a shared edge (`None` = gap exceeded position limit).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum AchievedContinuity {
    None,
    G0,
    G1,
    G2,
    G3,
}

impl AchievedContinuity {
    pub const fn order(self) -> i32 {
        match self {
            Self::None => -1,
            Self::G0 => 0,
            Self::G1 => 1,
            Self::G2 => 2,
            Self::G3 => 3,
        }
    }

    pub const fn from_level(level: i32) -> Self {
        match level {
            0 => Self::G0,
            1 => Self::G1,
            2 => Self::G2,
            3 => Self::G3,
            _ => Self::None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::G0 => "G0",
            Self::G1 => "G1",
            Self::G2 => "G2",
            Self::G3 => "G3",
        }
    }
}

/// Continuity measurement for one shared edge (patch-to-patch, seam, or trim-to-patch).
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuityEdge {
    pub a: String,
    pub side_a: EdgeSideA,
    pub trim: Option<usize>,
    pub b: String,
    pub side_b: PatchSide,
    /// Normalized parameter range of the shared part along `a`'s side.
    pub range: [f64; 2],
    pub samples: usize,
    /// Samples left out at a run-out tip (a transition band under 1% of its widest station).
    pub skipped: usize,
    /// Largest gap (m).
    pub gap: Worst,
    /// Largest kink (degrees).
    pub angle: Worst,
    /// Largest cross-edge curvature jump (`1/m`).
    pub curvature: Worst,
    /// Largest jump of cross-edge curvature rate (`1/m^2`), measured where the edge is G2 or when an explicit rate limit is requested; `None` when unmeasured.
    pub rate: Option<Worst>,
    pub class: EdgeClass,
    pub achieved: AchievedContinuity,
    pub required: Option<Continuity>,
    /// Feature line that sets `required`, when one runs along the edge.
    pub feature: Option<String>,
    /// True when that feature line declares a designed break (`G0`).
    pub designed_break: bool,
    /// `Some(true | false)` when a continuity level or explicit metric limit applies; `None` when measurement-only.
    pub pass: Option<bool>,
}

/// Closed finding codes emitted by [`SurfaceQualityReport`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SurfaceQualityCode {
    SurfaceDensity,
    SurfaceContinuity,
    CurveInflection,
    CurveSpike,
    CurveCurvatureRate,
    SurfaceFairness,
    Highlight,
    NothingChecked,
}

impl SurfaceQualityCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SurfaceDensity => "surface-density",
            Self::SurfaceContinuity => "surface-continuity",
            Self::CurveInflection => "curve-inflection",
            Self::CurveSpike => "curve-spike",
            Self::CurveCurvatureRate => "curve-curvature-rate",
            Self::SurfaceFairness => "surface-fairness",
            Self::Highlight => "highlight",
            Self::NothingChecked => "nothing-checked",
        }
    }
}

/// Optional per-class limit overrides keyed by [`EdgeClass`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct EdgeClassLimitsMap {
    pub primary: Option<EdgeLimits>,
    pub blend: Option<EdgeLimits>,
    pub trim: Option<EdgeLimits>,
}

impl EdgeClassLimitsMap {
    /// Construct a map pre-populated with [`D09_CLASSES`] defaults for all three classes.
    pub const fn d09() -> Self {
        Self {
            primary: Some(EdgeLimits {
                position: Some(D09_CLASSES[0].position),
                angle: Some(D09_CLASSES[0].angle),
                curvature_ratio: Some(D09_CLASSES[0].curvature_ratio),
                rate_ratio: Some(D09_CLASSES[0].rate_ratio),
            }),
            blend: Some(EdgeLimits {
                position: Some(D09_CLASSES[1].position),
                angle: Some(D09_CLASSES[1].angle),
                curvature_ratio: Some(D09_CLASSES[1].curvature_ratio),
                rate_ratio: Some(D09_CLASSES[1].rate_ratio),
            }),
            trim: Some(EdgeLimits {
                position: Some(D09_CLASSES[2].position),
                angle: Some(D09_CLASSES[2].angle),
                curvature_ratio: Some(D09_CLASSES[2].curvature_ratio),
                rate_ratio: Some(D09_CLASSES[2].rate_ratio),
            }),
        }
    }

    pub const fn get(&self, cls: EdgeClass) -> Option<EdgeLimits> {
        match cls {
            EdgeClass::Primary => self.primary,
            EdgeClass::Blend => self.blend,
            EdgeClass::Trim => self.trim,
        }
    }
}

/// Resolved threshold summary carried on [`SurfaceQualityReport`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceQualityThresholds {
    pub position: f64,
    pub angle: f64,
    /// Absolute G2 limit, or `None` for the per-scene default.
    pub curvature: Option<f64>,
    pub rate: f64,
    pub classes: EdgeClassLimitsMap,
    pub continuity: Option<Continuity>,
    pub adjacency: f64,
    pub reach: f64,
    pub max_net: Option<[usize; 2]>,
    pub max_inflections: Option<usize>,
    pub spike: Option<f64>,
    pub max_curvature_rate: Option<f64>,
    pub max_rate_ratio: Option<f64>,
}

/// Complete report returned by [`check_surface_quality`].
#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceQualityReport {
    /// `Some(true | false)` when at least one checkable constraint (or empty-input `nothing-checked`) applies; `None` when measurement-only.
    pub pass: Option<bool>,
    pub thresholds: SurfaceQualityThresholds,
    pub surfaces: Vec<SurfaceDensity>,
    pub edges: Vec<ContinuityEdge>,
    pub curves: Vec<CurveFairness>,
    pub issues: Vec<Issue<SurfaceQualityCode>>,
    pub coverage: Coverage<SurfaceQualityCode>,
}

/// Input patches and feature lines checked by [`check_surface_quality`].
#[derive(Debug, Clone, Copy, Default)]
pub struct SurfaceQualityInput<'a> {
    pub surfaces: &'a [NamedSurface],
    pub curves: &'a [FeatureLine],
}

/// Options controlling continuity, density, fairness, and highlight checks.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SurfaceQualityOptions {
    /// G0: largest gap along a shared edge, meters (default `1e-5`, D09 primary).
    pub position: Option<f64>,
    /// G1: largest kink across a shared edge, degrees (default `0.1`, D09 primary).
    pub angle: Option<f64>,
    /// G2: absolute jump of cross-edge normal curvature, `1/m`.
    pub curvature: Option<f64>,
    /// Floor of per-scene G2 limit, `1/m` (default `0.01`; ignored with `curvature`).
    pub curvature_floor: Option<f64>,
    /// G3: relative jump of cross-edge curvature rate (default `0.1`, floor `0.01 1/m^2`).
    pub rate: Option<f64>,
    /// Per-edge-class limit overrides.
    pub classes: EdgeClassLimitsMap,
    /// Continuity required of shared edges unless overridden (`None` = measure without failing).
    pub continuity: Option<Continuity>,
    /// Sides closer than this are adjacent and measured (default `max(1e-3, 10 * position)`).
    pub adjacency: Option<f64>,
    /// Reach (m) within which facing sides across an open gap are paired (default `0.1`).
    pub reach: Option<f64>,
    /// Samples per patch side (default `16`, `2..=256`).
    pub samples: Option<usize>,
    /// Control net limit `[longer, shorter]` (`None` = measure without failing).
    pub max_net: Option<[usize; 2]>,
    pub fairness: FairnessOptions,
    /// Interior isoparms per direction checked for fairness on every patch (default `5`, `0..=32`).
    pub isoparms: Option<usize>,
    /// Optional highlight-line extraction and joint-jump continuity check.
    pub highlights: Option<HighlightOptions>,
}

#[derive(Clone, Copy)]
struct Thresholds {
    position: f64,
    angle: f64,
    curvature: Option<f64>,
    curvature_floor: f64,
    rate: f64,
    explicit_rate: bool,
    adjacency: f64,
    reach: f64,
    samples: usize,
    classes: EdgeClassLimitsMap,
}

#[derive(Clone, Copy)]
struct ClassLimits {
    position: f64,
    angle: f64,
    curvature_ratio: Option<f64>,
    global_curvature: Option<f64>,
    curvature_floor: f64,
    rate_ratio: f64,
    measure_rate_explicit: bool,
}

impl ClassLimits {
    fn from_thresholds(t: &Thresholds, cls: EdgeClass) -> Self {
        let c = t.classes.get(cls).unwrap_or_default();
        Self {
            position: c.position.unwrap_or(t.position),
            angle: c.angle.unwrap_or(t.angle),
            curvature_ratio: c.curvature_ratio,
            global_curvature: t.curvature,
            curvature_floor: t.curvature_floor,
            rate_ratio: c.rate_ratio.unwrap_or(t.rate),
            measure_rate_explicit: c.rate_ratio.is_some() || t.explicit_rate,
        }
    }

    #[inline]
    fn curvature_limit(&self, ka: f64, kb: f64) -> f64 {
        if self.curvature_ratio.is_none() {
            if let Some(abs_k) = self.global_curvature {
                return abs_k;
            }
        }
        let ratio = self.curvature_ratio.unwrap_or(0.05);
        self.curvature_floor.max(ratio * ka.abs().max(kb.abs()))
    }

    #[inline]
    fn rate_limit(&self, ra: f64, rb: f64) -> f64 {
        0.01_f64.max(self.rate_ratio * ra.abs().max(rb.abs()))
    }
}

struct EdgeMeasure {
    a: usize,
    side_a: EdgeSideA,
    trim: Option<usize>,
    b: usize,
    side_b: PatchSide,
    fs: Vec<f64>,
    skipped: usize,
    gap: Worst,
    angle: Worst,
    curvature: Worst,
    rate: Option<Worst>,
    achieved: AchievedContinuity,
    curvature_exceeded: bool,
    rate_exceeded: bool,
    points: Vec<P3>,
}

#[inline]
const fn side_index(side: PatchSide) -> usize {
    match side {
        PatchSide::U0 => 0,
        PatchSide::U1 => 1,
        PatchSide::V0 => 2,
        PatchSide::V1 => 3,
    }
}

/// Per-call cache of [`tips_of`] results indexed by `(surface_index, side_index)`.
struct TipCache {
    entries: Vec<[Option<[f64; 2]>; 4]>,
}

impl TipCache {
    fn new(surface_count: usize) -> Self {
        Self {
            entries: vec![[None; 4]; surface_count],
        }
    }

    fn tips_of(&mut self, surfaces: &[NamedSurface], idx: usize, side: PatchSide) -> [f64; 2] {
        let si = side_index(side);
        if let Some(known) = self.entries[idx][si] {
            return known;
        }
        let s = &surfaces[idx].surface;
        let n = 512usize;
        let mut widths = Vec::with_capacity(n + 1);
        let mut max_w = 0.0_f64;
        for k in 0..=n {
            let w = band_width(s, side, (k as f64) / (n as f64));
            max_w = max_w.max(w);
            widths.push(w);
        }
        let collapsed = |w: f64| w <= 1e-9 * (1.0 + max_w);
        let mut lo = -1.0_f64;
        if collapsed(widths[0]) {
            for (k, &w) in widths.iter().enumerate() {
                if w < TIP_SHARE * max_w {
                    lo = (k as f64) / (n as f64);
                } else {
                    break;
                }
            }
        }
        let mut hi = 2.0_f64;
        if collapsed(widths[n]) {
            for k in (0..=n).rev() {
                if widths[k] < TIP_SHARE * max_w {
                    hi = (k as f64) / (n as f64);
                } else {
                    break;
                }
            }
        }
        let out = [lo, hi];
        self.entries[idx][si] = Some(out);
        out
    }

    fn run_out_tip(
        &mut self,
        surfaces: &[NamedSurface],
        idx: usize,
        side: PatchSide,
        f: f64,
        position: f64,
    ) -> bool {
        let entry = &surfaces[idx];
        if entry.transition.map(|tr| tr.kind) != Some(TransitionKind::Blend) {
            return false;
        }
        let [lo, hi] = self.tips_of(surfaces, idx, side);
        if !(f <= lo || f >= hi) {
            return false;
        }
        let s = &entry.surface;
        let (u0, v0) = side_parameters(s, side, f);
        let (u1, v1) = side_parameters(s, side.opposite(), f);
        let p0 = surface_point(s, u0, v0);
        let d = sub3(surface_point(s, u1, v1), p0);
        let pm = surface_point(s, (u0 + u1) * 0.5, (v0 + v1) * 0.5);
        let w = (dot3(sub3(pm, p0), d) / dot3(d, d).max(1e-300)).clamp(0.0, 1.0);
        let proj = [p0[0] + d[0] * w, p0[1] + d[1] * w, p0[2] + d[2] * w];
        norm3(sub3(pm, proj)) <= position
    }

    fn runs_out(&mut self, surfaces: &[NamedSurface], idx: usize) -> bool {
        if surfaces[idx].transition.map(|tr| tr.kind) != Some(TransitionKind::Blend) {
            return false;
        }
        PATCH_SIDES.iter().any(|&side| {
            let [lo, hi] = self.tips_of(surfaces, idx, side);
            lo >= 0.0 || hi <= 1.0
        })
    }

    fn samples_for(&mut self, surfaces: &[NamedSurface], a: usize, b: usize, t: &Thresholds) -> usize {
        if self.runs_out(surfaces, a) || self.runs_out(surfaces, b) {
            (4 * t.samples).max(64)
        } else {
            t.samples
        }
    }
}

/// Width of a patch across from `side` (to the opposite side) at `f`.
fn band_width(s: &NurbsSurface, side: PatchSide, f: f64) -> f64 {
    let (u, v) = side_parameters(s, side, f);
    let (uo, vo) = side_parameters(s, side.opposite(), f);
    let p = surface_point(s, u, v);
    let q = surface_point(s, uo, vo);
    norm3(sub3(p, q))
}

/// Whether some side other than `a`'s own `side_a` and `b`'s lies nearer to `p`.
fn closer_side(
    surfaces: &[NamedSurface],
    samplers: &[[SideSampler; 4]],
    a: usize,
    side_a: PatchSide,
    b: usize,
    p: P3,
    distance: f64,
) -> bool {
    for (c, sides) in samplers.iter().enumerate() {
        if c == b {
            continue;
        }
        for sampler in sides {
            if c == a && sampler.side == side_a {
                continue;
            }
            let threshold = distance + sampler.length / (SIDE_SAMPLES as f64);
            if !sampler
                .points
                .iter()
                .any(|&q| norm3(sub3(q, p)) <= threshold)
            {
                continue;
            }
            if closest_on_side(&surfaces[c].surface, sampler, p).distance < distance {
                return true;
            }
        }
    }
    false
}

/// Whether `p`, nearest to an end of `side`, lies past that end along the side.
fn beyond_end(s: &NurbsSurface, side: PatchSide, f: f64, p: P3) -> bool {
    if f > 1e-9 && f < 1.0 - 1e-9 {
        return false;
    }
    let (u, v) = side_parameters(s, side, f);
    let Some(c) = surface_curvature(s, u, v) else {
        return false;
    };
    let along = side_vectors(&c, side).along;
    let outward = if f <= 1e-9 { -1.0 } else { 1.0 };
    (outward * dot3(sub3(p, c.point), along)) / norm3(along).max(1e-300) > 1e-9
}

/// Whether the side of `b_surf` at `f` lies across `side_a` of `A` at `ca`.
fn faces_across(
    side_a: PatchSide,
    ca: &SurfaceCurvature,
    b_surf: &NurbsSurface,
    side_b: PatchSide,
    f: f64,
) -> bool {
    let (ub, vb) = side_parameters(b_surf, side_b, f);
    let Some(cb) = surface_curvature(b_surf, ub, vb) else {
        return false;
    };
    let d = unit3(sub3(cb.point, ca.point));
    let fa = side_vectors(ca, side_a);
    let fb = side_vectors(&cb, side_b);
    dot3(d, ca.normal).abs() < 0.5
        && dot3(d, cb.normal).abs() < 0.5
        && dot3(d, unit3(fa.inward)) < 0.0
        && dot3(d, unit3(fb.inward)) > 0.0
}

struct ContactSample {
    f: f64,
    u: f64,
    v: f64,
    ub: f64,
    vb: f64,
    ca: SurfaceCurvature,
    cb: SurfaceCurvature,
    frame: BoundaryFrame,
    other_frame: BoundaryFrame,
}

enum ContactGroupEntry {
    Single(ContactSample),
    Group(EdgeMeasure),
}

/// Grade a shared edge in sample order. A single point of contact is only a corner.
struct ContactMeasurements<'a> {
    a: usize,
    side_a: EdgeSideA,
    trim: Option<usize>,
    b: usize,
    surf_a: &'a NurbsSurface,
    surf_b: &'a NurbsSurface,
    limits: ClassLimits,
    h: f64,
    /// Insertion-ordered entries keyed by `side_b` (at most 4 sides).
    groups: Vec<(PatchSide, ContactGroupEntry)>,
    /// Insertion-ordered skipped counts keyed by `side_b` (at most 4 sides).
    skipped: Vec<(PatchSide, usize)>,
}

impl<'a> ContactMeasurements<'a> {
    fn new(
        a: usize,
        side_a: EdgeSideA,
        trim: Option<usize>,
        b: usize,
        surf_a: &'a NurbsSurface,
        surf_b: &'a NurbsSurface,
        limits: ClassLimits,
        h: f64,
    ) -> Self {
        Self {
            a,
            side_a,
            trim,
            b,
            surf_a,
            surf_b,
            limits,
            h,
            groups: Vec::new(),
            skipped: Vec::new(),
        }
    }

    fn initial(&self, side_b: PatchSide, f: f64) -> EdgeMeasure {
        let zero = Worst {
            value: 0.0,
            t: f,
            point: [0.0, 0.0, 0.0],
        };
        EdgeMeasure {
            a: self.a,
            side_a: self.side_a,
            trim: self.trim,
            b: self.b,
            side_b,
            fs: Vec::new(),
            skipped: 0,
            gap: zero,
            angle: zero,
            curvature: zero,
            rate: None,
            achieved: AchievedContinuity::None,
            curvature_exceeded: false,
            rate_exceeded: false,
            points: Vec::new(),
        }
    }

    fn grade(&self, group: &mut EdgeMeasure, sample: &ContactSample) {
        let e = compare_frames(&sample.ca, &sample.frame, &sample.cb, &sample.other_frame);
        let (level, rate_worst) = judge(
            &e,
            &self.limits,
            sample.f,
            sample.ca.point,
            self.surf_a,
            sample.u,
            sample.v,
            self.surf_b,
            sample.ub,
            sample.vb,
            self.h,
        );
        let jump = (e.ka - e.kb).abs();
        if jump > self.limits.curvature_limit(e.ka, e.kb) {
            group.curvature_exceeded = true;
        }
        if let Some(rw) = rate_worst {
            if group.rate.map_or(true, |cur| rw.value > cur.value) {
                group.rate = Some(rw);
            }
            if level < 3 {
                group.rate_exceeded = true;
            }
        } else if self.limits.measure_rate_explicit {
            if let (Some(ra), Some(rb)) = (
                curvature_rate(self.surf_a, sample.u, sample.v, e.da, self.h),
                curvature_rate(self.surf_b, sample.ub, sample.vb, e.db, self.h),
            ) {
                let rjump = (ra + e.sign * rb).abs();
                let rw = Worst {
                    value: rjump,
                    t: sample.f,
                    point: sample.ca.point,
                };
                if group.rate.map_or(true, |cur| rw.value > cur.value) {
                    group.rate = Some(rw);
                }
                if rjump > self.limits.rate_limit(ra, rb) {
                    group.rate_exceeded = true;
                }
            }
        }
        if e.gap > group.gap.value {
            group.gap = Worst {
                value: e.gap,
                t: sample.f,
                point: sample.ca.point,
            };
        }
        if e.kink > group.angle.value {
            group.angle = Worst {
                value: e.kink,
                t: sample.f,
                point: sample.ca.point,
            };
        }
        if jump > group.curvature.value {
            group.curvature = Worst {
                value: jump,
                t: sample.f,
                point: sample.ca.point,
            };
        }
        if group.fs.is_empty() || level < group.achieved.order() {
            group.achieved = AchievedContinuity::from_level(level);
        }
        group.fs.push(sample.f);
        group.points.push(sample.ca.point);
    }

    fn skip(&mut self, side: PatchSide) {
        if let Some((_, count)) = self.skipped.iter_mut().find(|(s, _)| *s == side) {
            *count += 1;
        } else {
            self.skipped.push((side, 1));
        }
    }

    fn add(&mut self, side: PatchSide, sample: ContactSample) {
        if let Some(pos) = self.groups.iter().position(|(s, _)| *s == side) {
            let placeholder = self.initial(side, sample.f);
            let prev = std::mem::replace(
                &mut self.groups[pos].1,
                ContactGroupEntry::Group(placeholder),
            );
            match prev {
                ContactGroupEntry::Group(mut group) => {
                    self.grade(&mut group, &sample);
                    self.groups[pos].1 = ContactGroupEntry::Group(group);
                }
                ContactGroupEntry::Single(first) => {
                    let mut group = self.initial(side, first.f);
                    self.grade(&mut group, &first);
                    self.grade(&mut group, &sample);
                    self.groups[pos].1 = ContactGroupEntry::Group(group);
                }
            }
        } else {
            self.groups.push((side, ContactGroupEntry::Single(sample)));
        }
    }

    fn finish(self) -> Vec<EdgeMeasure> {
        let skipped_list = self.skipped;
        let a = self.a;
        let side_a = self.side_a;
        let trim = self.trim;
        let b = self.b;
        let mut out = Vec::new();
        for (_, entry) in self.groups {
            if let ContactGroupEntry::Group(mut group) = entry {
                group.skipped = skipped_list
                    .iter()
                    .find(|(s, _)| *s == group.side_b)
                    .map_or(0, |(_, c)| *c);
                out.push(group);
            }
        }
        if out.is_empty() {
            // A tip beside a measured segment belongs to that segment. With no segment, report the skipped contact.
            for (side, count) in skipped_list {
                let zero = Worst {
                    value: 0.0,
                    t: 0.0,
                    point: [0.0, 0.0, 0.0],
                };
                out.push(EdgeMeasure {
                    a,
                    side_a,
                    trim,
                    b,
                    side_b: side,
                    fs: Vec::new(),
                    skipped: count,
                    gap: zero,
                    angle: zero,
                    curvature: zero,
                    rate: None,
                    achieved: AchievedContinuity::None,
                    curvature_exceeded: false,
                    rate_exceeded: false,
                    points: Vec::new(),
                });
            }
        }
        out
    }
}

/// Level one sample reaches under `limits` (`-1` gap, `0` G0, `1` G1, `2` G2, `3` G3).
#[allow(clippy::too_many_arguments)]
fn judge(
    e: &EdgeSample,
    limits: &ClassLimits,
    f: f64,
    point: P3,
    surf_a: &NurbsSurface,
    u: f64,
    v: f64,
    surf_b: &NurbsSurface,
    ub: f64,
    vb: f64,
    h: f64,
) -> (i32, Option<Worst>) {
    if e.gap > limits.position {
        return (-1, None);
    }
    if e.kink > limits.angle {
        return (0, None);
    }
    if (e.ka - e.kb).abs() > limits.curvature_limit(e.ka, e.kb) {
        return (1, None);
    }
    let (Some(ra), Some(rb)) = (
        curvature_rate(surf_a, u, v, e.da, h),
        curvature_rate(surf_b, ub, vb, e.db, h),
    ) else {
        return (2, None);
    };
    let jump = (ra + e.sign * rb).abs();
    let level = if jump > limits.rate_limit(ra, rb) {
        2
    } else {
        3
    };
    (
        level,
        Some(Worst {
            value: jump,
            t: f,
            point,
        }),
    )
}

fn closest_contact_side(
    surface: &NurbsSurface,
    sides: &[SideSampler; 4],
    point: P3,
    adjacency: f64,
    reach: f64,
    exclude: Option<PatchSide>,
) -> Option<(PatchSide, f64, f64)> {
    let mut best: Option<(PatchSide, f64, f64)> = None;
    for sampler in sides {
        if Some(sampler.side) == exclude || sampler.length < adjacency {
            continue;
        }
        if let Some([lo, hi]) = sampler.box_bounds {
            let limit = best.map_or(reach, |b| b.2);
            if (0..3).any(|c| point[c] < lo[c] - limit || point[c] > hi[c] + limit) {
                continue;
            }
        }
        let hit = closest_on_side(surface, sampler, point);
        if hit.distance <= reach && best.map_or(true, |b| hit.distance < b.2) {
            best = Some((sampler.side, hit.f, hit.distance));
        }
    }
    best
}

/// Whether normalized position `f` along `side` lies in a region the patch trims away.
fn trimmed(entry: &NamedSurface, side: PatchSide, f: f64) -> bool {
    if entry.trims.is_empty() {
        return false;
    }
    let p: Point2 = match side {
        PatchSide::U0 => [0.0, f],
        PatchSide::U1 => [1.0, f],
        PatchSide::V0 => [f, 0.0],
        PatchSide::V1 => [f, 1.0],
    };
    inside_loops(p, &entry.trims)
}

/// Whether normalized point `p` lies in an odd number of the loops (trimmed away).
fn inside_loops(p: Point2, loops: &[Vec<Point2>]) -> bool {
    let mut inside = false;
    for lp in loops {
        let len = lp.len();
        if len == 0 {
            continue;
        }
        let mut j = len - 1;
        for i in 0..len {
            let a = lp[i];
            let b = lp[j];
            if (a[1] > p[1]) != (b[1] > p[1])
                && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
            {
                inside = !inside;
            }
            j = i;
        }
    }
    inside
}

/// Measure the shared part of side `side_a` of `a` against every side of `b`.
#[allow(clippy::too_many_arguments)]
fn measure_side(
    surfaces: &[NamedSurface],
    samplers: &[[SideSampler; 4]],
    tips: &mut TipCache,
    a: usize,
    side_a: PatchSide,
    b: usize,
    t: &Thresholds,
    limits: ClassLimits,
) -> Vec<EdgeMeasure> {
    let surf_a = &surfaces[a].surface;
    let surf_b = &surfaces[b].surface;
    let h = rate_step(&samplers[a][side_index(side_a)]);
    let mut measurements = ContactMeasurements::new(
        a,
        EdgeSideA::Side(side_a),
        None,
        b,
        surf_a,
        surf_b,
        limits,
        h,
    );
    let samples = tips.samples_for(surfaces, a, b, t);
    for k in 0..samples {
        let f = (k as f64 + 0.5) / (samples as f64);
        if trimmed(&surfaces[a], side_a, f) {
            continue;
        }
        let (u, v) = side_parameters(surf_a, side_a, f);
        let Some(ca) = surface_curvature(surf_a, u, v) else {
            continue;
        };
        let exclude = if a == b { Some(side_a) } else { None };
        let Some((best_side, best_f, best_dist)) = closest_contact_side(
            surf_b,
            &samplers[b],
            ca.point,
            t.adjacency,
            t.reach,
            exclude,
        ) else {
            continue;
        };
        if trimmed(&surfaces[b], best_side, best_f) {
            continue;
        }
        if best_dist > t.adjacency && !faces_across(side_a, &ca, surf_b, best_side, best_f) {
            continue;
        }
        if best_dist > t.position && (best_f <= 1e-9 || best_f >= 1.0 - 1e-9) {
            continue;
        }
        if beyond_end(surf_b, best_side, best_f, ca.point) {
            continue;
        }
        if best_dist > t.position * 1e-4
            && closer_side(surfaces, samplers, a, side_a, b, ca.point, best_dist * 0.5)
        {
            continue;
        }
        if best_dist <= limits.position
            && (tips.run_out_tip(surfaces, a, side_a, f, limits.position)
                || tips.run_out_tip(surfaces, b, best_side, best_f, limits.position))
        {
            measurements.skip(best_side);
            continue;
        }
        let (ub, vb) = side_parameters(surf_b, best_side, best_f);
        let Some(cb) = surface_curvature(surf_b, ub, vb) else {
            continue;
        };
        let frame = side_vectors(&ca, side_a);
        let other_frame = side_vectors(&cb, best_side);
        if dot3(unit3(frame.along), unit3(other_frame.along)).abs() < 0.866 {
            continue;
        }
        measurements.add(
            best_side,
            ContactSample {
                f,
                u,
                v,
                ub,
                vb,
                ca,
                cb,
                frame,
                other_frame,
            },
        );
    }
    measurements.finish()
}

/// Measure the part of `a`'s trim loop `k` that runs beside a side of `b`.
#[allow(clippy::too_many_arguments)]
fn measure_trim(
    surfaces: &[NamedSurface],
    samplers: &[[SideSampler; 4]],
    tips: &mut TipCache,
    a: usize,
    k: usize,
    lp: &[Point2],
    b: usize,
    t: &Thresholds,
    limits: ClassLimits,
) -> Vec<EdgeMeasure> {
    let surf_a = &surfaces[a].surface;
    let surf_b = &surfaces[b].surface;
    let loops = &surfaces[a].trims;
    let mut held_pos = limits.position;
    if let Some(g) = surfaces[a].transition.and_then(|tr| tr.gap) {
        held_pos = held_pos.min(g);
    }
    if let Some(g) = surfaces[b].transition.and_then(|tr| tr.gap) {
        held_pos = held_pos.min(g);
    }
    let held = ClassLimits {
        position: held_pos,
        ..limits
    };
    let ((u0, u1), (v0, v1)) = surface_domain(surf_a);
    let n = lp.len();
    if n < 3 {
        return Vec::new();
    }
    let mut lengths = Vec::with_capacity(n + 1);
    lengths.push(0.0);
    for i in 0..n {
        let p = lp[i];
        let q = lp[(i + 1) % n];
        let dx = q[0] - p[0];
        let dy = q[1] - p[1];
        lengths.push(lengths[i] + (dx * dx + dy * dy).sqrt());
    }
    let total = lengths[n];
    if !(total > 0.0) {
        return Vec::new();
    }
    let count = 2 * tips.samples_for(surfaces, a, b, t);
    let max_side_len = samplers[a]
        .iter()
        .map(|s| s.length)
        .fold(0.0_f64, f64::max);
    let h = (1e-4 * max_side_len).max(1e-6);
    let mut measurements = ContactMeasurements::new(
        a,
        EdgeSideA::Trim,
        Some(k),
        b,
        surf_a,
        surf_b,
        held,
        h,
    );
    let mut i = 0usize;
    for k2 in 0..count {
        let f = (k2 as f64 + 0.5) / (count as f64);
        let at = f * total;
        while i + 1 < n && lengths[i + 1] < at {
            i += 1;
        }
        let p = lp[i];
        let q = lp[(i + 1) % n];
        let seg = lengths[i + 1] - lengths[i];
        let w = if seg > 0.0 {
            (at - lengths[i]) / seg
        } else {
            0.0
        };
        let x: Point2 = [p[0] + (q[0] - p[0]) * w, p[1] + (q[1] - p[1]) * w];
        // Loop parts on (or beyond) the patch's own boundary are open edges, not trim edges.
        if x[0] <= 1e-9 || x[0] >= 1.0 - 1e-9 || x[1] <= 1e-9 || x[1] >= 1.0 - 1e-9 {
            continue;
        }
        let d: Point2 = [(q[0] - p[0]) / seg, (q[1] - p[1]) / seg];
        let mut normal: Point2 = [d[1], -d[0]];
        if inside_loops([x[0] + 1e-6 * normal[0], x[1] + 1e-6 * normal[1]], loops) {
            normal = [-normal[0], -normal[1]];
        }
        let u = u0 + (u1 - u0) * x[0];
        let v = v0 + (v1 - v0) * x[1];
        let Some(ca) = surface_curvature(surf_a, u, v) else {
            continue;
        };
        let vec_in_3d = |m: Point2| -> P3 {
            [
                ca.su[0] * m[0] * (u1 - u0) + ca.sv[0] * m[1] * (v1 - v0),
                ca.su[1] * m[0] * (u1 - u0) + ca.sv[1] * m[1] * (v1 - v0),
                ca.su[2] * m[0] * (u1 - u0) + ca.sv[2] * m[1] * (v1 - v0),
            ]
        };
        let Some((best_side, best_f, best_dist)) = closest_contact_side(
            surf_b,
            &samplers[b],
            ca.point,
            t.adjacency,
            t.adjacency,
            None,
        ) else {
            continue;
        };
        if best_dist > t.position && (best_f <= 1e-9 || best_f >= 1.0 - 1e-9) {
            continue;
        }
        if trimmed(&surfaces[b], best_side, best_f) {
            continue;
        }
        if best_dist <= held.position
            && tips.run_out_tip(surfaces, b, best_side, best_f, limits.position)
        {
            measurements.skip(best_side);
            continue;
        }
        let (ub, vb) = side_parameters(surf_b, best_side, best_f);
        let Some(cb) = surface_curvature(surf_b, ub, vb) else {
            continue;
        };
        let along = vec_in_3d(d);
        let other_frame = side_vectors(&cb, best_side);
        if dot3(unit3(along), unit3(other_frame.along)).abs() < 0.866 {
            continue;
        }
        measurements.add(
            best_side,
            ContactSample {
                f,
                u,
                v,
                ub,
                vb,
                ca,
                cb,
                frame: BoundaryFrame {
                    along,
                    inward: vec_in_3d(normal),
                },
                other_frame,
            },
        );
    }
    measurements.finish()
}

/// The patch side a normalized point lies on (within `1e-6`), and its parameter along it.
fn side_at(s: &NurbsSurface, q: &HighlightPoint) -> Option<(PatchSide, f64)> {
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let a = (q.u - u0) / (u1 - u0);
    let b = (q.v - v0) / (v1 - v0);
    let mut sides = [
        (PatchSide::U0, a, b),
        (PatchSide::U1, 1.0 - a, b),
        (PatchSide::V0, b, a),
        (PatchSide::V1, 1.0 - b, a),
    ];
    sides.sort_by(|x, y| x.1.total_cmp(&y.1));
    let (side, d, f) = sides[0];
    if d <= 1e-6 {
        Some((side, f))
    } else {
        None
    }
}

/// Turns of a transition band's width law along `along` (sign changes of its second difference).
fn width_turns(entry: &NamedSurface, along: SurfaceDirection) -> usize {
    if entry.transition.map(|tr| tr.kind) != Some(TransitionKind::Blend) {
        return 0;
    }
    let side = match along {
        SurfaceDirection::U => PatchSide::V0,
        SurfaceDirection::V => PatchSide::U0,
    };
    let w: Vec<f64> = (0..=64)
        .map(|k| band_width(&entry.surface, side, (k as f64) / 64.0))
        .collect();
    let max_w = w.iter().copied().fold(0.0_f64, f64::max);
    let mut d2 = Vec::with_capacity(63);
    let mut largest = 0.0_f64;
    for k in 0..63 {
        let val = w[k] - 2.0 * w[k + 1] + w[k + 2];
        largest = largest.max(val.abs());
        d2.push(val);
    }
    if !(largest > 1e-6 * max_w) {
        return 0;
    }
    let mut turns = 0usize;
    let mut sign = 0i8;
    for x in d2 {
        if x.abs() <= 1e-2 * largest {
            continue;
        }
        let s = if x > 0.0 { 1 } else { -1 };
        if sign != 0 && s != sign {
            turns += 1;
        }
        sign = s;
    }
    turns
}

/// Point and unit normal (`dS/du x dS/dv`) of `s` at `(u, v)`, when the normal is defined.
fn frame_at(s: &NurbsSurface, u: f64, v: f64) -> Option<(P3, P3)> {
    let d = surface_derivatives(s, u, v, 1);
    let c = cross3(d[1][0], d[0][1]);
    let l = norm3(c);
    if !(l > 1e-14) {
        return None;
    }
    Some((d[0][0], [c[0] / l, c[1] / l, c[2] / l]))
}

/// Name of an edge in `detail.subject` and coverage: `a:side|b:side` (trim loop numbered).
fn edge_id(e: &ContinuityEdge) -> String {
    match e.trim {
        Some(t) => format!("{}:{}{}|{}:{}", e.a, e.side_a.as_str(), t, e.b, e.side_b.as_str()),
        None => format!("{}:{}|{}:{}", e.a, e.side_a.as_str(), e.b, e.side_b.as_str()),
    }
}

/// Interior knots of full multiplicity along one direction of a patch, where it may kink.
fn full_knots(s: &NurbsSurface, along: SurfaceDirection) -> Vec<f64> {
    let (knots, degree) = match along {
        SurfaceDirection::U => (&s.knots_u, s.degree_u),
        SurfaceDirection::V => (&s.knots_v, s.degree_v),
    };
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let (t0, t1) = match along {
        SurfaceDirection::U => (u0, u1),
        SurfaceDirection::V => (v0, v1),
    };
    let mut unique = Vec::new();
    for &t in knots {
        if !unique.contains(&t) {
            unique.push(t);
        }
    }
    unique
        .into_iter()
        .filter(|&t| {
            t > t0 && t < t1 && knots.iter().filter(|&&x| x == t).count() >= degree
        })
        .collect()
}

fn knot_id(name: &str, along: SurfaceDirection, t: f64) -> String {
    format!("{}:{}@{}", name, along.as_str(), fmt_json_f64(t))
}

fn joint_subjects(surfaces: &[NamedSurface], edges: &[ContinuityEdge]) -> Vec<String> {
    let mut out: Vec<String> = edges.iter().map(edge_id).collect();
    for entry in surfaces {
        for along in [SurfaceDirection::U, SurfaceDirection::V] {
            for t in full_knots(&entry.surface, along) {
                out.push(knot_id(&entry.name, along, t));
            }
        }
    }
    out
}

struct JointJump {
    a: usize,
    b: usize,
    jump: f64,
    point: P3,
}

#[allow(clippy::too_many_arguments)]
fn joint_jumps<FP, FE, FQ>(
    surfaces: &[NamedSurface],
    edges: &[ContinuityEdge],
    field: &HighlightField,
    tips: &mut TipCache,
    exempt_patch: FP,
    exempt_edge: FE,
    exempt_point: FQ,
    adjacency: f64,
    evaluated: &mut BTreeSet<String>,
) -> Vec<JointJump>
where
    FP: Fn(usize) -> bool,
    FE: Fn(&ContinuityEdge) -> bool,
    FQ: Fn(P3) -> bool,
{
    let index: BTreeMap<&str, usize> = surfaces
        .iter()
        .enumerate()
        .map(|(k, s)| (s.name.as_str(), k))
        .collect();
    let mut locators: Vec<Option<SurfaceLocator<'_>>> = (0..surfaces.len()).map(|_| None).collect();
    let mut out = Vec::new();

    let compare = |x: (P3, P3), y: (P3, P3)| -> f64 {
        let flip = dot3(x.1, y.1) < 0.0;
        let ny = if flip {
            [-y.1[0], -y.1[1], -y.1[2]]
        } else {
            y.1
        };
        let d = (field.coordinate(x.0, x.1) - field.coordinate(y.0, ny)).abs();
        if d.is_nan() {
            return f64::NAN;
        }
        let period = field.period();
        if period.is_finite() {
            d.min(period - d)
        } else {
            d
        }
    };

    let keep = |worst: Option<(f64, P3)>, jump: f64, point: P3| -> Option<(f64, P3)> {
        if jump.is_nan() || worst.map_or(false, |(w, _)| w >= jump) {
            worst
        } else {
            Some((jump, point))
        }
    };

    for e in edges {
        let (Some(&a), Some(&b)) = (index.get(e.a.as_str()), index.get(e.b.as_str())) else {
            continue;
        };
        if exempt_edge(e) || exempt_patch(a) || exempt_patch(b) {
            evaluated.insert(edge_id(e));
            continue;
        }
        let mut worst: Option<(f64, P3)> = None;
        let mut designed = false;
        match e.side_a {
            EdgeSideA::Trim => {
                for k in 0..JOINT_SAMPLES {
                    let f = (k as f64 + 0.5) / (JOINT_SAMPLES as f64);
                    if trimmed(&surfaces[b], e.side_b, f)
                        || tips.run_out_tip(surfaces, b, e.side_b, f, f64::INFINITY)
                    {
                        continue;
                    }
                    let (ub, vb) = side_parameters(&surfaces[b].surface, e.side_b, f);
                    let Some(y) = frame_at(&surfaces[b].surface, ub, vb) else {
                        continue;
                    };
                    if exempt_point(y.0) {
                        designed = true;
                        continue;
                    }
                    let loc = locators[a]
                        .get_or_insert_with(|| SurfaceLocator::with_default_samples(&surfaces[a].surface));
                    let hit = loc.locate(y.0);
                    if hit.distance > adjacency {
                        continue;
                    }
                    if let Some(x) = frame_at(&surfaces[a].surface, hit.u, hit.v) {
                        worst = keep(worst, compare(x, y), y.0);
                    }
                }
                if worst.is_some() || designed {
                    evaluated.insert(edge_id(e));
                }
                if let Some((jump, point)) = worst {
                    out.push(JointJump { a, b, jump, point });
                }
            }
            EdgeSideA::Side(side_a) => {
                let sampler = side_sampler(&surfaces[b].surface, e.side_b, false);
                let [r0, r1] = e.range;
                for k in 0..JOINT_SAMPLES {
                    let f = r0 + ((r1 - r0) * (k as f64 + 0.5)) / (JOINT_SAMPLES as f64);
                    if trimmed(&surfaces[a], side_a, f)
                        || tips.run_out_tip(surfaces, a, side_a, f, f64::INFINITY)
                    {
                        continue;
                    }
                    let (u, v) = side_parameters(&surfaces[a].surface, side_a, f);
                    let Some(x) = frame_at(&surfaces[a].surface, u, v) else {
                        continue;
                    };
                    if exempt_point(x.0) {
                        designed = true;
                        continue;
                    }
                    let hit = closest_on_side(&surfaces[b].surface, &sampler, x.0);
                    if hit.distance > adjacency
                        || trimmed(&surfaces[b], e.side_b, hit.f)
                        || tips.run_out_tip(surfaces, b, e.side_b, hit.f, f64::INFINITY)
                    {
                        continue;
                    }
                    let (ub, vb) = side_parameters(&surfaces[b].surface, e.side_b, hit.f);
                    if let Some(y) = frame_at(&surfaces[b].surface, ub, vb) {
                        worst = keep(worst, compare(x, y), x.0);
                    }
                }
                if worst.is_some() || designed {
                    evaluated.insert(edge_id(e));
                }
                if let Some((jump, point)) = worst {
                    out.push(JointJump { a, b, jump, point });
                }
            }
        }
    }

    for (k, entry) in surfaces.iter().enumerate() {
        let s = &entry.surface;
        if exempt_patch(k) {
            for along in [SurfaceDirection::U, SurfaceDirection::V] {
                for t in full_knots(s, along) {
                    evaluated.insert(knot_id(&entry.name, along, t));
                }
            }
            continue;
        }
        let ((u0, u1), (v0, v1)) = surface_domain(s);
        for along in [SurfaceDirection::U, SurfaceDirection::V] {
            let (t0, t1) = match along {
                SurfaceDirection::U => (u0, u1),
                SurfaceDirection::V => (v0, v1),
            };
            let eps = 1e-9 * (t1 - t0);
            let mut worst: Option<(f64, P3)> = None;
            for t in full_knots(s, along) {
                let mut sampled = false;
                for j in 0..JOINT_SAMPLES {
                    let g = (j as f64 + 0.5) / (JOINT_SAMPLES as f64);
                    let tn = (t - t0) / (t1 - t0);
                    let normalized: Point2 = match along {
                        SurfaceDirection::U => [tn, g],
                        SurfaceDirection::V => [g, tn],
                    };
                    if !entry.trims.is_empty() && inside_loops(normalized, &entry.trims) {
                        continue;
                    }
                    let w = match along {
                        SurfaceDirection::U => v0 + (v1 - v0) * g,
                        SurfaceDirection::V => u0 + (u1 - u0) * g,
                    };
                    let at = |x: f64| match along {
                        SurfaceDirection::U => frame_at(s, x, w),
                        SurfaceDirection::V => frame_at(s, w, x),
                    };
                    let (Some(x), Some(y)) = (at(t - eps), at(t + eps)) else {
                        continue;
                    };
                    sampled = true;
                    if exempt_point(x.0) {
                        continue;
                    }
                    worst = keep(worst, compare(x, y), x.0);
                }
                if sampled {
                    evaluated.insert(knot_id(&entry.name, along, t));
                }
            }
            if let Some((jump, point)) = worst {
                out.push(JointJump {
                    a: k,
                    b: k,
                    jump,
                    point,
                });
            }
        }
    }
    out
}

struct HighlightOutcome {
    issues: Vec<Issue<SurfaceQualityCode>>,
    joints: BTreeSet<String>,
    unevaluated: UncheckedReason,
    checked_any: bool,
}

fn fmt_str_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&fmt_json_str(s));
    }
    out.push(']');
    out
}

#[allow(clippy::too_many_arguments)]
fn highlight_issues(
    surfaces: &[NamedSurface],
    curves: &[FeatureLine],
    edges: &[ContinuityEdge],
    polylines: &[Vec<P3>],
    tips: &mut TipCache,
    options: &HighlightOptions,
    fairness: &FairnessOptions,
    adjacency: f64,
    samples: usize,
) -> Result<HighlightOutcome, BevelError> {
    let raw_surfaces: Vec<NurbsSurface> = surfaces.iter().map(|s| s.surface.clone()).collect();
    let traced = trace_highlights_with_skip(&raw_surfaces, options, |patch, s, t| {
        let entry = &surfaces[patch];
        if !entry.trims.is_empty() && inside_loops([s, t], &entry.trims) {
            return true;
        }
        tips.run_out_tip(surfaces, patch, PatchSide::V0, s, f64::INFINITY)
            || tips.run_out_tip(surfaces, patch, PatchSide::U0, t, f64::INFINITY)
    })?;
    if traced.traces.is_empty() {
        return Ok(HighlightOutcome {
            issues: vec![Issue {
                code: SurfaceQualityCode::NothingChecked,
                severity: Severity::Warn,
                detail_json: "{\"subject\":\"\",\"reason\":\"no highlight line extracted (check the view or field)\"}".to_string(),
            }],
            joints: BTreeSet::new(),
            unevaluated: UncheckedReason::MissingInput,
            checked_any: false,
        });
    }
    let field = field_of(options)?;
    let limits = fairness_limits(fairness)?;
    let jump_limit = JOINT_JUMP;

    let declared_break = |line: &FeatureLine| {
        line.continuity
            .map_or(false, |c| c.order() <= Continuity::G1.order())
    };
    let mut g1_bands = BTreeSet::new();
    let mut crease_bands = BTreeSet::new();
    for (k, entry) in surfaces.iter().enumerate() {
        let Some(tr) = entry.transition else {
            continue;
        };
        if tr.kind == TransitionKind::Blend && tr.continuity == super::types::TransitionContinuity::G1 {
            g1_bands.insert(k);
        }
        for along in [SurfaceDirection::U, SurfaceDirection::V] {
            let middle = curve_polyline(&isoparm(&entry.surface, along, 0.5), 32);
            let side0 = curve_polyline(&isoparm(&entry.surface, along, 0.0), 32);
            let side1 = curve_polyline(&isoparm(&entry.surface, along, 1.0), 32);
            let holds = curves.iter().enumerate().any(|(i, line)| {
                if !declared_break(line) {
                    return false;
                }
                let inside = middle
                    .iter()
                    .enumerate()
                    .filter(|&(j, &p)| {
                        let d_side = norm3(sub3(side0[j], p)).min(norm3(sub3(side1[j], p)));
                        polyline_distance(&polylines[i], p) < d_side
                    })
                    .count();
                (inside as f64) >= 0.75 * (middle.len() as f64)
            });
            if holds {
                crease_bands.insert(k);
            }
        }
    }

    let slack = 1.0 / (samples as f64);
    let exempt = |a: &HighlightPoint, b: &HighlightPoint| -> bool {
        if g1_bands.contains(&a.patch)
            || g1_bands.contains(&b.patch)
            || crease_bands.contains(&a.patch)
            || crease_bands.contains(&b.patch)
        {
            return true;
        }
        let found_on_side = if let Some(at) = side_at(&surfaces[a.patch].surface, a) {
            Some((a, at, b.patch))
        } else {
            side_at(&surfaces[b.patch].surface, b).map(|at| (b, at, a.patch))
        };
        let Some((q, (at_side, at_f), other)) = found_on_side else {
            return false;
        };
        let nx = &surfaces[q.patch].name;
        let ny = &surfaces[other].name;
        edges.iter().any(|e| {
            let f = if &e.a == nx && e.side_a == EdgeSideA::Side(at_side) && &e.b == ny {
                at_f
            } else if &e.b == nx && e.side_b == at_side && &e.a == ny {
                if let EdgeSideA::Side(sa) = e.side_a {
                    let projected = closest_side_point(&surfaces[other].surface, sa, q.p);
                    if projected.distance > adjacency {
                        return false;
                    }
                    projected.f
                } else {
                    return false;
                }
            } else {
                return false;
            };
            e.feature.is_some()
                && e.required
                    .map_or(false, |req| req.order() <= Continuity::G1.order())
                && e.range[0] - slack <= f
                && f <= e.range[1] + slack
        })
    };

    // Designed feature-line ranges per patch: the range's middle lies on the patch.
    let ranges_on: Vec<usize> = surfaces
        .iter()
        .map(|entry| {
            let has_any_inflections = curves
                .iter()
                .any(|l| l.inflections.as_ref().map_or(false, |v| !v.is_empty()));
            if !has_any_inflections {
                return 0;
            }
            let loc = SurfaceLocator::with_default_samples(&entry.surface);
            curves
                .iter()
                .map(|line| {
                    let (c0, c1) = domain(&line.curve);
                    line.inflections
                        .as_ref()
                        .map_or(0, |rs| {
                            rs.iter()
                                .filter(|&&[t0, t1]| {
                                    let mid = curve_point(
                                        &line.curve,
                                        c0 + ((c1 - c0) * (t0 + t1)) * 0.5,
                                    );
                                    loc.locate(mid).distance <= adjacency
                                })
                                .count()
                        })
                })
                .sum()
        })
        .collect();

    let mut issues = Vec::new();
    let mut checked_lines = false;
    let breaks: Vec<&[P3]> = curves
        .iter()
        .enumerate()
        .filter(|(_, line)| declared_break(line))
        .map(|(i, _)| polylines[i].as_slice())
        .collect();
    let mut joints = BTreeSet::new();
    for joint in joint_jumps(
        surfaces,
        edges,
        &field,
        tips,
        |k| g1_bands.contains(&k) || crease_bands.contains(&k),
        |e| {
            e.feature.is_some()
                && e.required
                    .map_or(false, |req| req.order() <= Continuity::G1.order())
        },
        |p| breaks.iter().any(|line| polyline_distance(line, p) <= adjacency),
        adjacency,
        &mut joints,
    ) {
        if !(joint.jump > jump_limit) {
            continue;
        }
        let mut names = vec![surfaces[joint.a].name.clone()];
        if surfaces[joint.b].name != names[0] {
            names.push(surfaces[joint.b].name.clone());
        }
        issues.push(Issue {
            code: SurfaceQualityCode::Highlight,
            severity: Severity::Warn,
            detail_json: format!(
                "{{\"subject\":{},\"patches\":{},\"point\":{},\"jump\":{},\"limit\":{}}}",
                fmt_json_str(&format!("{}:highlight", names[0])),
                fmt_str_array(&names),
                fmt_json_slice(&joint.point),
                fmt_json_f64(joint.jump),
                fmt_json_f64(jump_limit)
            ),
        });
    }

    for trace in &traced.traces {
        let mut pieces: Vec<Vec<HighlightPoint>> = vec![Vec::new()];
        for (k, &q) in trace.points.iter().enumerate() {
            if k > 0 {
                let prev = trace.points[k - 1];
                if prev.patch != q.patch && exempt(&prev, &q) {
                    pieces.push(Vec::new());
                }
            }
            pieces.last_mut().unwrap().push(q);
        }
        for piece in pieces {
            if piece.is_empty()
                || crease_bands.contains(&piece[0].patch)
                || !long_enough(&piece, traced.diagonal)
            {
                continue;
            }
            let ps: Vec<P3> = piece.iter().map(|q| q.p).collect();
            let mut chord = Vec::with_capacity(ps.len());
            chord.push(0.0);
            for k in 1..ps.len() {
                chord.push(chord[k - 1] + norm3(sub3(ps[k], ps[k - 1])));
            }
            let total_chord = *chord.last().unwrap();
            let t: Vec<f64> = chord.iter().map(|&x| x / total_chord).collect();
            let mut allowances: Vec<[f64; 2]> = Vec::new();
            let mut start = 0usize;
            while start < piece.len() {
                let mut end = start;
                while end + 1 < piece.len() && piece[end + 1].patch == piece[start].patch {
                    end += 1;
                }
                let first = piece[start];
                let last = piece[end];
                let range = [t[start], t[end]];
                start = end + 1;
                if !(range[1] > range[0]) {
                    continue;
                }
                let entry = &surfaces[first.patch];
                let ((u0, u1), (v0, v1)) = surface_domain(&entry.surface);
                let along = if (last.u - first.u).abs() / (u1 - u0)
                    >= (last.v - first.v).abs() / (v1 - v0)
                {
                    SurfaceDirection::U
                } else {
                    SurfaceDirection::V
                };
                let patch_inf = entry
                    .inflections
                    .and_then(|inf| match along {
                        SurfaceDirection::U => inf.u,
                        SurfaceDirection::V => inf.v,
                    })
                    .unwrap_or(0);
                let designed = patch_inf + ranges_on[first.patch] + width_turns(entry, along);
                for _ in 0..designed {
                    allowances.push(range);
                }
            }
            let mut names: Vec<String> = Vec::new();
            for q in &piece {
                let nm = &surfaces[q.patch].name;
                if !names.contains(nm) {
                    names.push(nm.clone());
                }
            }
            let v = point_fairness(&names.join("+"), &ps, &allowances, &limits)?;
            if v.pass.is_some() {
                checked_lines = true;
            }
            if v.pass != Some(false) {
                continue;
            }
            let pt = v
                .inflections
                .first()
                .map(|x| x.point)
                .or_else(|| v.spikes.first().map(|x| x.point))
                .unwrap_or(v.rate_at.point);
            let level = traced.origin + (trace.level as f64) * traced.step;
            issues.push(Issue {
                code: SurfaceQualityCode::Highlight,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"level\":{},\"patches\":{},\"point\":{},\"inflections\":{},\"spikes\":{},\"rateRatio\":{},\"curvatureRate\":{},\"rateAt\":{}}}",
                    fmt_json_str(&format!("{}:highlight", names[0])),
                    fmt_json_f64(level),
                    fmt_str_array(&names),
                    fmt_json_slice(&pt),
                    fmt_curve_places(&v.inflections),
                    fmt_curve_spikes(&v.spikes),
                    fmt_json_f64(v.rate_ratio),
                    fmt_json_f64(v.curvature_rate),
                    fmt_curve_place(&v.rate_at)
                ),
            });
        }
    }

    let checked_any = !joints.is_empty() || checked_lines;
    Ok(HighlightOutcome {
        issues,
        joints,
        unevaluated: UncheckedReason::Unsupported,
        checked_any,
    })
}

fn coverage_of(
    enumerated: &[(SurfaceQualityCode, Vec<String>)],
    evaluated: &BTreeMap<SurfaceQualityCode, BTreeSet<String>>,
    skipped: &[(SurfaceQualityCode, String, UncheckedReason)],
) -> Coverage<SurfaceQualityCode> {
    let mut checked = Vec::new();
    let mut unchecked = Vec::new();
    for (code, raw_subjects) in enumerated {
        let mut seen = BTreeSet::new();
        let mut unique_subjects = Vec::with_capacity(raw_subjects.len());
        for s in raw_subjects {
            if seen.insert(s.clone()) {
                unique_subjects.push(s.as_str());
            }
        }
        let done = evaluated.get(code);
        let mut why: BTreeMap<&str, UncheckedReason> = BTreeMap::new();
        for (sc, subj, reason) in skipped {
            if sc == code {
                why.insert(subj.as_str(), *reason);
            }
        }
        let mut left_order: Vec<UncheckedReason> = Vec::new();
        let mut left_map: BTreeMap<UncheckedReason, usize> = BTreeMap::new();
        let mut count = 0usize;
        for subj in unique_subjects {
            if done.map_or(false, |d| d.contains(subj)) {
                count += 1;
                continue;
            }
            let reason = why
                .get(subj)
                .copied()
                .unwrap_or(UncheckedReason::Unsupported);
            let idx = if let Some(&existing) = left_map.get(&reason) {
                existing
            } else {
                let idx = unchecked.len();
                left_order.push(reason);
                left_map.insert(reason, idx);
                unchecked.push(UncheckedGroup {
                    code: *code,
                    reason,
                    subjects: 0,
                    sample: Vec::new(),
                });
                idx
            };
            let entry = &mut unchecked[idx];
            entry.subjects += 1;
            if entry.sample.len() < COVERAGE_SAMPLE_CAP {
                entry.sample.push(subj.to_string());
            }
        }
        if count > 0 {
            checked.push(CheckedCount {
                code: *code,
                subjects: count,
            });
        }
    }
    Coverage { checked, unchecked }
}

fn validate_edge_limits(cls: EdgeClass, limits: EdgeLimits) -> Result<(), BevelError> {
    let checks: [(&str, Option<f64>); 4] = [
        ("position", limits.position),
        ("angle", limits.angle),
        ("curvatureRatio", limits.curvature_ratio),
        ("rateRatio", limits.rate_ratio),
    ];
    for (key, val) in checks {
        if let Some(v) = val {
            // Note: `D09_CLASSES.blend.rateRatio` is `f64::INFINITY`, which satisfies `v > 0.0`.
            if !(v > 0.0) {
                return Err(invalid_arg(
                    "class limits are positive position, angle, curvatureRatio, rateRatio",
                    format!(
                        "{{\"class\":{},\"{}\":{}}}",
                        fmt_json_str(cls.as_str()),
                        key,
                        fmt_json_f64(v)
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// Check NURBS patches and feature lines: control-net density per surface, continuity of every
/// shared edge (G0 gap, G1 kink, G2 cross-edge curvature jump, G3 rate jump), interior isoparm
/// fairness, feature-line fairness, and optional highlight-line continuity and fairness.
pub fn check_surface_quality(
    input: SurfaceQualityInput<'_>,
    options: &SurfaceQualityOptions,
) -> Result<SurfaceQualityReport, BevelError> {
    let surfaces = input.surfaces;
    let curves = input.curves;

    let mut names = BTreeSet::new();
    for (index, name) in surfaces
        .iter()
        .map(|s| s.name.as_str())
        .chain(curves.iter().map(|c| c.name.as_str()))
        .enumerate()
    {
        if name.is_empty() || !names.insert(name) {
            return Err(invalid_arg(
                "every surface and curve has a unique non-empty name",
                format!("{{\"index\":{index}}}"),
            ));
        }
    }
    for entry in surfaces {
        check_surface(&entry.surface)
            .map_err(|e| with_detail_kv(e, &format!("\"surface\":{}", fmt_json_str(&entry.name))))?;
    }

    let position = options.position.unwrap_or(D09_CLASSES[0].position);
    let angle = options.angle.unwrap_or(D09_CLASSES[0].angle);
    let continuity = options.continuity;
    let samples = options.samples.unwrap_or(16);
    if let Some(max_net) = options.max_net {
        if max_net[0] < 2 || max_net[1] < 2 {
            return Err(invalid_arg(
                "maxNet holds two integers of at least 2",
                format!("{{\"maxNet\":[{},{}]}}", max_net[0], max_net[1]),
            ));
        }
    }
    if !finite_positive(position) || !finite_positive(angle) {
        return Err(invalid_arg(
            "position and angle thresholds are positive",
            format!(
                "{{\"position\":{},\"angle\":{}}}",
                fmt_json_f64(position),
                fmt_json_f64(angle)
            ),
        ));
    }
    if let Some(cf) = options.curvature_floor {
        if !finite_positive(cf) {
            return Err(invalid_arg(
                "curvatureFloor is positive",
                format!("{{\"curvatureFloor\":{}}}", fmt_json_f64(cf)),
            ));
        }
    }
    if let Some(curv) = options.curvature {
        if !finite_positive(curv) {
            return Err(invalid_arg(
                "the curvature threshold is positive",
                format!("{{\"curvature\":{}}}", fmt_json_f64(curv)),
            ));
        }
    }
    let rate = options.rate.unwrap_or(0.1);
    if !finite_positive(rate) {
        return Err(invalid_arg(
            "the rate threshold is positive",
            format!("{{\"rate\":{}}}", fmt_json_f64(rate)),
        ));
    }
    for cls in [EdgeClass::Primary, EdgeClass::Blend, EdgeClass::Trim] {
        if let Some(limits) = options.classes.get(cls) {
            validate_edge_limits(cls, limits)?;
        }
    }
    if !(2..=256).contains(&samples) {
        return Err(invalid_arg(
            "samples is an integer from 2 to 256",
            format!("{{\"samples\":{samples}}}"),
        ));
    }
    let adjacency = options.adjacency.unwrap_or_else(|| (10.0 * position).max(1e-3));
    if !finite_positive(adjacency) {
        return Err(invalid_arg(
            "adjacency is positive",
            format!("{{\"adjacency\":{}}}", fmt_json_f64(adjacency)),
        ));
    }
    if let Some(r) = options.reach {
        if !finite_positive(r) {
            return Err(invalid_arg(
                "reach is positive",
                format!("{{\"reach\":{}}}", fmt_json_f64(r)),
            ));
        }
    }
    let reach = adjacency.max(options.reach.unwrap_or(0.1));
    let thresholds = Thresholds {
        position,
        angle,
        curvature: options.curvature,
        curvature_floor: options.curvature_floor.unwrap_or(0.01),
        rate,
        explicit_rate: options.rate.is_some(),
        adjacency,
        reach,
        samples,
        classes: options.classes,
    };
    let fairness_options = options.fairness;
    let mut issues: Vec<Issue<SurfaceQualityCode>> = Vec::new();

    // Subjects listed from the input before any check runs.
    let mut side_ids = Vec::with_capacity(surfaces.len() * 4);
    for entry in surfaces {
        for side in PATCH_SIDES {
            side_ids.push(format!("{}:{}", entry.name, side.as_str()));
        }
    }
    let mut trim_ids = Vec::new();
    for entry in surfaces {
        for k in 0..entry.trims.len() {
            trim_ids.push(format!("{}:trim{k}", entry.name));
        }
    }
    let mut direction_ids = Vec::with_capacity(surfaces.len() * 2);
    for entry in surfaces {
        direction_ids.push(format!("{}:u", entry.name));
        direction_ids.push(format!("{}:v", entry.name));
    }

    let mut done_density = BTreeSet::new();
    let mut done_sides = BTreeSet::new();
    let mut done_fairness = BTreeSet::new();
    let mut done_lines = BTreeSet::new();
    let mut done_joints = BTreeSet::new();

    let explicit_max_net = options.max_net.map(|m| [m[0].max(m[1]), m[0].min(m[1])]);
    let mut densities = Vec::with_capacity(surfaces.len());
    for entry in surfaces {
        let nu = entry.surface.nu;
        let nv = entry.surface.nv;
        let pass = explicit_max_net.map(|[longest, shortest]| {
            if entry.transition.map(|tr| tr.kind) == Some(TransitionKind::Blend) {
                nu.min(nv) <= shortest
            } else {
                nu.max(nv) <= longest && nu.min(nv) <= shortest
            }
        });
        if pass == Some(false) {
            if let Some([longest, shortest]) = explicit_max_net {
                issues.push(Issue {
                    code: SurfaceQualityCode::SurfaceDensity,
                    severity: Severity::Warn,
                    detail_json: format!(
                        "{{\"subject\":{},\"net\":[{nu},{nv}],\"limit\":[{longest},{shortest}]}}",
                        fmt_json_str(&entry.name)
                    ),
                });
            }
        }
        done_density.insert(entry.name.clone());
        densities.push(SurfaceDensity {
            name: entry.name.clone(),
            net: [nu, nv],
            pass,
        });
    }

    let isoparms = options.isoparms.unwrap_or(5);
    if isoparms > 32 {
        return Err(invalid_arg(
            "isoparms is an integer from 0 to 32",
            format!("{{\"isoparms\":{isoparms}}}"),
        ));
    }
    let mut any_surface_fairness_checked = false;
    for entry in surfaces {
        for along in [SurfaceDirection::U, SurfaceDirection::V] {
            let allowed = entry.inflections.and_then(|inf| match along {
                SurfaceDirection::U => inf.u,
                SurfaceDirection::V => inf.v,
            });
            let line_options = match allowed {
                None => fairness_options,
                Some(a) => FairnessOptions {
                    max_inflections: Some(a),
                    ..fairness_options
                },
            };
            for k in 1..=isoparms {
                let f = (k as f64) / ((isoparms + 1) as f64);
                let iso_line = FeatureLine {
                    name: entry.name.clone(),
                    curve: isoparm(&entry.surface, along, f),
                    continuity: None,
                    inflections: None,
                };
                let line = curve_fairness(&iso_line, &line_options);
                if let Ok(v) = line {
                    done_fairness.insert(format!("{}:{}", entry.name, along.as_str()));
                    if v.pass.is_some() {
                        any_surface_fairness_checked = true;
                    }
                    if v.pass == Some(false) {
                        let pt = v
                            .inflections
                            .first()
                            .map(|x| x.point)
                            .or_else(|| v.spikes.first().map(|x| x.point))
                            .unwrap_or(v.rate_at.point);
                        issues.push(Issue {
                            code: SurfaceQualityCode::SurfaceFairness,
                            severity: Severity::Warn,
                            detail_json: format!(
                                "{{\"subject\":{},\"along\":{},\"parameter\":{},\"inflections\":{},\"spikes\":{},\"rateRatio\":{},\"curvatureRate\":{},\"point\":{}}}",
                                fmt_json_str(&entry.name),
                                fmt_json_str(along.as_str()),
                                fmt_json_f64(f),
                                fmt_curve_places(&v.inflections),
                                fmt_curve_spikes(&v.spikes),
                                fmt_json_f64(v.rate_ratio),
                                fmt_json_f64(v.curvature_rate),
                                fmt_json_slice(&pt)
                            ),
                        });
                        break;
                    }
                }
            }
        }
    }

    let mut fair = Vec::with_capacity(curves.len());
    for line in curves {
        let f = curve_fairness(line, &fairness_options).map_err(|e| {
            with_detail_kv(e, &format!("\"curve\":{}", fmt_json_str(&line.name)))
        })?;
        done_lines.insert(line.name.clone());
        if let Some(max_inf) = fairness_options.max_inflections {
            if f.inflections.len() > max_inf {
                issues.push(Issue {
                    code: SurfaceQualityCode::CurveInflection,
                    severity: Severity::Warn,
                    detail_json: format!(
                        "{{\"subject\":{},\"inflections\":{}}}",
                        fmt_json_str(&f.name),
                        fmt_curve_places(&f.inflections)
                    ),
                });
            }
        }
        if fairness_options.spike.is_some() && !f.spikes.is_empty() {
            issues.push(Issue {
                code: SurfaceQualityCode::CurveSpike,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"spikes\":{}}}",
                    fmt_json_str(&f.name),
                    fmt_curve_spikes(&f.spikes)
                ),
            });
        }
        let rate_exceeded = fairness_options
            .max_curvature_rate
            .map_or(false, |lim| f.curvature_rate > lim)
            || fairness_options
                .max_rate_ratio
                .map_or(false, |lim| f.rate_ratio > lim);
        if rate_exceeded {
            issues.push(Issue {
                code: SurfaceQualityCode::CurveCurvatureRate,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"curvatureRate\":{},\"rateRatio\":{},\"at\":{}}}",
                    fmt_json_str(&f.name),
                    fmt_json_f64(f.curvature_rate),
                    fmt_json_f64(f.rate_ratio),
                    fmt_curve_place(&f.rate_at)
                ),
            });
        }
        fair.push(f);
    }

    let polylines: Vec<Vec<P3>> = curves
        .iter()
        .map(|c| curve_polyline(&c.curve, 512))
        .collect();
    let samplers: Vec<[SideSampler; 4]> = surfaces
        .iter()
        .map(|entry| {
            [
                side_sampler(&entry.surface, PatchSide::U0, true),
                side_sampler(&entry.surface, PatchSide::U1, true),
                side_sampler(&entry.surface, PatchSide::V0, true),
                side_sampler(&entry.surface, PatchSide::V1, true),
            ]
        })
        .collect();
    let boxes: Vec<[P3; 2]> = surfaces
        .iter()
        .map(|entry| surface_bounds(&entry.surface))
        .collect();
    let mut tips = TipCache::new(surfaces.len());
    let mut edges: Vec<ContinuityEdge> = Vec::new();

    let band_at_json = |m: &EdgeMeasure| -> Option<String> {
        let blend = [m.b, m.a]
            .into_iter()
            .find(|&i| surfaces[i].transition.map(|tr| tr.kind) == Some(TransitionKind::Blend))?;
        let s = &surfaces[blend].surface;
        let side = if blend == m.b {
            m.side_b
        } else {
            match m.side_a {
                EdgeSideA::Side(ps) => ps,
                EdgeSideA::Trim => return None,
            }
        };
        let worst = if m.curvature.value > 0.0 {
            m.curvature
        } else if m.angle.value > 0.0 {
            m.angle
        } else {
            m.gap
        };
        let f = closest_side_point(s, side, worst.point).f;
        let mut widest = 0.0_f64;
        for k in 0..=64 {
            widest = widest.max(band_width(s, side, (k as f64) / 64.0));
        }
        let width = band_width(s, side, f);
        let share = width / widest;
        Some(format!(
            "\"band\":{{\"width\":{},\"widest\":{},\"share\":{},\"f\":{}}}",
            fmt_json_f64(width),
            fmt_json_f64(widest),
            fmt_json_f64(share),
            fmt_json_f64(f)
        ))
    };

    let mut record = |m: EdgeMeasure, cls: EdgeClass| {
        if m.fs.is_empty() {
            issues.push(Issue {
                code: SurfaceQualityCode::NothingChecked,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"reason\":\"the transition band is at its run-out tip along the whole shared part\",\"skipped\":{}}}",
                    fmt_json_str(&format!(
                        "{}:{}|{}:{}",
                        surfaces[m.a].name,
                        m.side_a.as_str(),
                        surfaces[m.b].name,
                        m.side_b.as_str()
                    )),
                    m.skipped
                ),
            });
            return;
        }
        let mut feature: Option<&FeatureLine> = None;
        for (i, line) in curves.iter().enumerate() {
            if line.continuity.is_none() {
                continue;
            }
            if m.points
                .iter()
                .all(|&p| polyline_distance(&polylines[i], p) <= adjacency)
            {
                feature = Some(line);
                break;
            }
        }
        let entry_a = &surfaces[m.a];
        let entry_b = &surfaces[m.b];
        let spoke = entry_a.transition.map(|tr| tr.kind) == Some(TransitionKind::Corner)
            && entry_b.transition.map(|tr| tr.kind) == Some(TransitionKind::Corner);
        let declared = entry_a
            .transition
            .or(entry_b.transition)
            .map(|tr| tr.continuity.to_continuity());
        let required = if let Some(fl) = feature {
            fl.continuity
        } else if spoke {
            continuity.map(|c| {
                if c.order() > Continuity::G1.order() {
                    Continuity::G1
                } else {
                    c
                }
            })
        } else {
            declared.or(continuity)
        };
        let cls_lim = options.classes.get(cls);
        let explicit_pos = cls_lim.and_then(|c| c.position).or(options.position);
        let explicit_angle = cls_lim.and_then(|c| c.angle).or(options.angle);
        let explicit_curv =
            cls_lim.and_then(|c| c.curvature_ratio).is_some() || options.curvature.is_some();
        let explicit_rate =
            cls_lim.and_then(|c| c.rate_ratio).is_some() || options.rate.is_some();

        let cont_ok = required.map_or(true, |req| m.achieved.order() >= (req.order() as i32));
        let pos_ok = explicit_pos.map_or(true, |lim| m.gap.value <= lim);
        let angle_ok = explicit_angle.map_or(true, |lim| m.angle.value <= lim);
        let curv_ok = !explicit_curv || !m.curvature_exceeded;
        let rate_measured = m.rate.is_some();
        let rate_ok = !explicit_rate || !rate_measured || !m.rate_exceeded;

        let has_evaluated_edge_constraint = required.is_some()
            || explicit_pos.is_some()
            || explicit_angle.is_some()
            || explicit_curv
            || (explicit_rate && rate_measured);
        let all_ok = cont_ok && pos_ok && angle_ok && curv_ok && rate_ok;
        let pass = if !all_ok {
            Some(false)
        } else if has_evaluated_edge_constraint && (!explicit_rate || rate_measured) {
            Some(true)
        } else {
            None
        };
        let r_min = m.fs.iter().copied().fold(f64::INFINITY, f64::min);
        let r_max = m.fs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let edge = ContinuityEdge {
            a: entry_a.name.clone(),
            side_a: m.side_a,
            trim: m.trim,
            b: entry_b.name.clone(),
            side_b: m.side_b,
            range: [r_min, r_max],
            samples: m.fs.len(),
            skipped: m.skipped,
            gap: m.gap,
            angle: m.angle,
            curvature: m.curvature,
            rate: m.rate,
            class: cls,
            achieved: m.achieved,
            required,
            feature: feature.map(|fl| fl.name.clone()),
            designed_break: feature.and_then(|fl| fl.continuity) == Some(Continuity::G0),
            pass,
        };
        if pass == Some(false) {
            let mut detail = format!(
                "{{\"subject\":{},\"achieved\":{}",
                fmt_json_str(&edge_id(&edge)),
                fmt_json_str(edge.achieved.as_str()),
            );
            if let Some(req) = required {
                detail.push_str(&format!(",\"required\":{}", fmt_json_str(req.as_str())));
            }
            let mut violated: Vec<&str> = Vec::new();
            if !pos_ok {
                violated.push("position");
            }
            if !angle_ok {
                violated.push("angle");
            }
            if !curv_ok {
                violated.push("curvature");
            }
            if !rate_ok {
                violated.push("rate");
            }
            if !violated.is_empty() {
                detail.push_str(",\"violatedLimits\":[");
                for (i, name) in violated.iter().enumerate() {
                    if i > 0 {
                        detail.push(',');
                    }
                    detail.push_str(&fmt_json_str(name));
                }
                detail.push(']');
            }
            detail.push_str(&format!(
                ",\"class\":{},\"gap\":{},\"angle\":{},\"curvature\":{}",
                fmt_json_str(cls.as_str()),
                fmt_worst(&edge.gap),
                fmt_worst(&edge.angle),
                fmt_worst(&edge.curvature),
            ));
            if let Some(ref rw) = edge.rate {
                detail.push_str(&format!(",\"rate\":{}", fmt_worst(rw)));
            }
            detail.push_str(&format!(",\"range\":{}", fmt_json_slice(&edge.range)));
            if let Some(fl) = feature {
                detail.push_str(&format!(",\"feature\":{}", fmt_json_str(&fl.name)));
            }
            if let Some(band_kv) = band_at_json(&m) {
                detail.push(',');
                detail.push_str(&band_kv);
            }
            detail.push('}');
            issues.push(Issue {
                code: SurfaceQualityCode::SurfaceContinuity,
                severity: Severity::Warn,
                detail_json: detail,
            });
        }
        edges.push(edge);
    };

    let mut examine = |k: usize| {
        let name = &surfaces[k].name;
        for (i, side) in PATCH_SIDES.iter().enumerate() {
            if samplers[k][i].length >= adjacency {
                done_sides.insert(format!("{name}:{}", side.as_str()));
            }
        }
    };

    for a in 0..surfaces.len() {
        for b in a..surfaces.len() {
            if a != b || surfaces[a].transition.is_none() {
                examine(a);
                examine(b);
            }
            let [la, ha] = boxes[a];
            let [lb, hb] = boxes[b];
            if (0..3).any(|c| la[c] > hb[c] + reach || lb[c] > ha[c] + reach) {
                continue;
            }
            for side_a in PATCH_SIDES {
                if samplers[a][side_index(side_a)].length < adjacency {
                    continue;
                }
                if a == b
                    && (matches!(side_a, PatchSide::U1 | PatchSide::V1)
                        || surfaces[a].transition.is_some())
                {
                    continue;
                }
                let cls = if surfaces[a].transition.is_some() || surfaces[b].transition.is_some() {
                    EdgeClass::Blend
                } else {
                    EdgeClass::Primary
                };
                let limits = ClassLimits::from_thresholds(&thresholds, cls);
                for m in measure_side(surfaces, &samplers, &mut tips, a, side_a, b, &thresholds, limits)
                {
                    if a == b {
                        let expected_b = if side_a == PatchSide::U0 {
                            PatchSide::U1
                        } else {
                            PatchSide::V1
                        };
                        if m.side_b != expected_b {
                            continue;
                        }
                    }
                    record(m, cls);
                }
            }
        }
    }

    // Trim edges: each trim loop's samples paired with the nearest side of another patch.
    for (a, entry) in surfaces.iter().enumerate() {
        for (k, lp) in entry.trims.iter().enumerate() {
            for b in 0..surfaces.len() {
                if b == a {
                    continue;
                }
                done_sides.insert(format!("{}:trim{k}", entry.name));
                let cls = if surfaces[b].transition.is_some() {
                    EdgeClass::Blend
                } else {
                    EdgeClass::Trim
                };
                let limits = ClassLimits::from_thresholds(&thresholds, cls);
                for m in measure_trim(
                    surfaces,
                    &samplers,
                    &mut tips,
                    a,
                    k,
                    lp,
                    b,
                    &thresholds,
                    limits,
                ) {
                    record(m, cls);
                }
            }
        }
    }

    let joint_ids = joint_subjects(surfaces, &edges);
    let mut unevaluated_joints = UncheckedReason::NotRequested;
    let mut any_highlight_checked = false;
    if let Some(hl_opts) = &options.highlights {
        let found = highlight_issues(
            surfaces,
            curves,
            &edges,
            &polylines,
            &mut tips,
            hl_opts,
            &fairness_options,
            adjacency,
            samples,
        )?;
        issues.extend(found.issues);
        done_joints.extend(found.joints);
        unevaluated_joints = found.unevaluated;
        any_highlight_checked = found.checked_any;
    }

    if surfaces.is_empty() && curves.is_empty() {
        issues.push(Issue {
            code: SurfaceQualityCode::NothingChecked,
            severity: Severity::Warn,
            detail_json: "{\"subject\":\"\",\"reason\":\"no NURBS patches or feature lines to check\"}".to_string(),
        });
    }

    let mut all_continuity_ids = side_ids;
    all_continuity_ids.extend(trim_ids.iter().cloned());
    let enumerated: Vec<(SurfaceQualityCode, Vec<String>)> = vec![
        (
            SurfaceQualityCode::SurfaceDensity,
            surfaces.iter().map(|x| x.name.clone()).collect(),
        ),
        (SurfaceQualityCode::SurfaceContinuity, all_continuity_ids),
        (
            SurfaceQualityCode::CurveInflection,
            curves.iter().map(|x| x.name.clone()).collect(),
        ),
        (
            SurfaceQualityCode::CurveSpike,
            curves.iter().map(|x| x.name.clone()).collect(),
        ),
        (
            SurfaceQualityCode::CurveCurvatureRate,
            curves.iter().map(|x| x.name.clone()).collect(),
        ),
        (SurfaceQualityCode::SurfaceFairness, direction_ids.clone()),
        (SurfaceQualityCode::Highlight, joint_ids.clone()),
    ];
    let mut evaluated = BTreeMap::new();
    evaluated.insert(SurfaceQualityCode::SurfaceDensity, done_density);
    evaluated.insert(SurfaceQualityCode::SurfaceContinuity, done_sides);
    evaluated.insert(SurfaceQualityCode::CurveInflection, done_lines.clone());
    evaluated.insert(SurfaceQualityCode::CurveSpike, done_lines.clone());
    evaluated.insert(SurfaceQualityCode::CurveCurvatureRate, done_lines);
    evaluated.insert(SurfaceQualityCode::SurfaceFairness, done_fairness);
    evaluated.insert(SurfaceQualityCode::Highlight, done_joints);

    let mut skipped: Vec<(SurfaceQualityCode, String, UncheckedReason)> = Vec::new();
    for id in &trim_ids {
        skipped.push((
            SurfaceQualityCode::SurfaceContinuity,
            id.clone(),
            UncheckedReason::MissingInput,
        ));
    }
    if isoparms == 0 {
        for id in &direction_ids {
            skipped.push((
                SurfaceQualityCode::SurfaceFairness,
                id.clone(),
                UncheckedReason::NotRequested,
            ));
        }
    }
    for id in &joint_ids {
        skipped.push((
            SurfaceQualityCode::Highlight,
            id.clone(),
            unevaluated_joints,
        ));
    }
    let coverage = coverage_of(&enumerated, &evaluated, &skipped);

    let any_constrained_evaluated = densities.iter().any(|d| d.pass.is_some())
        || edges.iter().any(|e| e.pass.is_some())
        || fair.iter().any(|c| c.pass.is_some())
        || any_surface_fairness_checked
        || any_highlight_checked;
    let pass = if !issues.is_empty() {
        Some(false)
    } else if any_constrained_evaluated {
        Some(true)
    } else {
        None
    };
    Ok(SurfaceQualityReport {
        pass,
        thresholds: SurfaceQualityThresholds {
            position,
            angle,
            curvature: options.curvature,
            rate,
            classes: options.classes,
            continuity,
            adjacency,
            reach,
            max_net: explicit_max_net,
            max_inflections: fairness_options.max_inflections,
            spike: fairness_options.spike,
            max_curvature_rate: fairness_options.max_curvature_rate,
            max_rate_ratio: fairness_options.max_rate_ratio,
        },
        surfaces: densities,
        edges,
        curves: fair,
        issues,
        coverage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::freeform::analysis::ZebraOptions;
    use crate::freeform::types::{NurbsCurve, PatchInflections, PatchTransition, TransitionContinuity};
    use crate::nurbs::algebra::{surface_insert_knot, surface_split};
    use crate::nurbs::construct::{interpolate, interpolate_grid};
    use crate::nurbs::types::{InterpolateGridOptions, InterpolateOptions, Parametrization};
    use std::f64::consts::PI;

    fn named(name: &str, surface: NurbsSurface) -> NamedSurface {
        NamedSurface {
            name: name.to_string(),
            surface,
            inflections: None,
            transition: None,
            trims: Vec::new(),
            seams: Vec::new(),
            chord: None,
            angle: None,
        }
    }

    fn height_patch<F: Fn(f64, f64) -> f64>(
        x0: f64,
        x1: f64,
        y0: f64,
        y1: f64,
        f: F,
        n: usize,
    ) -> NurbsSurface {
        let rows: Vec<Vec<P3>> = (0..n)
            .map(|i| {
                let x = x0 + (x1 - x0) * (i as f64) / ((n - 1) as f64);
                (0..n)
                    .map(|j| {
                        let y = y0 + (y1 - y0) * (j as f64) / ((n - 1) as f64);
                        [x, y, f(x, y)]
                    })
                    .collect()
            })
            .collect();
        interpolate_grid(
            &rows,
            &InterpolateGridOptions {
                degree_u: None,
                degree_v: None,
                parametrization: Some(Parametrization::Uniform),
            },
        )
        .unwrap()
    }

    fn through(points: &[P3]) -> NurbsCurve {
        interpolate(points, &InterpolateOptions::default()).unwrap()
    }

    /// Crowned panel (matches `fixtures/crowned-panel.ts`): cubic bicubic over [-1, 1] x [-0.5, 0.5]
    /// with optional kink `theta_deg` along u = 0.5 via full-multiplicity knot insertion.
    fn crowned_panel(theta_deg: f64) -> NurbsSurface {
        let base = height_patch(
            -1.0,
            1.0,
            -0.5,
            0.5,
            |x, y| 0.12 * (1.0 - x * x) + 0.08 * (1.0 - 4.0 * y * y),
            4,
        );
        if theta_deg == 0.0 {
            return base;
        }
        let mut s = surface_insert_knot(&base, SurfaceDirection::U, 0.5, 3).unwrap();
        let rad = theta_deg * PI / 180.0;
        let slope = rad.tan();
        // Shift control rows on the right half (i > 3) down by slope * (x - 0)
        for i in 4..s.nu {
            for j in 0..s.nv {
                let idx = i * s.nv + j;
                let x = s.points[idx][0];
                s.points[idx][2] -= slope * x;
            }
        }
        s
    }

    fn crowned_halves(theta_deg: f64) -> Vec<NamedSurface> {
        let p = crowned_panel(theta_deg);
        let (l, r) = surface_split(&p, SurfaceDirection::U, 0.5).unwrap();
        vec![named("l", l), named("r", r)]
    }

    fn reflection_opts() -> HighlightOptions {
        HighlightOptions::reflection(ZebraOptions {
            eye: Some([0.3, -0.9, 1.1]),
            direction: None,
            right: [1.0, 0.0, 0.0],
            up: [0.0, 0.77, 0.63],
            width: Some(3.0),
            orientation: None,
            refine: None,
        })
    }

    #[test]
    fn empty_input_fails_with_nothing_checked_and_empty_coverage() {
        let report = check_surface_quality(
            SurfaceQualityInput::default(),
            &SurfaceQualityOptions::default(),
        )
        .unwrap();
        assert_eq!(report.pass, Some(false));
        assert!(report.coverage.checked.is_empty());
        assert_eq!(report.issues.len(), 1);
        assert_eq!(report.issues[0].code, SurfaceQualityCode::NothingChecked);
    }

    #[test]
    fn smooth_g2_and_creased_g0_seams_with_feature_line_override() {
        let left = height_patch(-1.0, 0.0, -1.0, 1.0, |x, y| 0.2 * (x * x + y * y), 4);
        let right = height_patch(0.0, 1.0, -1.0, 1.0, |x, y| 0.2 * (x * x + y * y), 4);
        let smooth_surfs = [named("l", left), named("r", right)];
        let r_g2 = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &smooth_surfs,
                curves: &[],
            },
            &SurfaceQualityOptions {
                continuity: Some(Continuity::G2),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_g2.pass, Some(true));
        assert_eq!(r_g2.edges.len(), 1);
        assert!(r_g2.edges[0].achieved.order() >= 2);

        // Creased pair returns measurement-only (pass = None) when no constraint is set,
        // fails explicit single-metric angle limit or G1 request, and passes when feature line declares G0 break.
        let flat = height_patch(-1.0, 0.0, -1.0, 1.0, |_, _| 0.0, 4);
        let sloped = height_patch(0.0, 1.0, -1.0, 1.0, |x, _| -0.3 * x, 4);
        let crease = [named("hood", flat), named("fender", sloped)];
        let r_measure = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &crease,
                curves: &[],
            },
            &SurfaceQualityOptions::default(),
        )
        .unwrap();
        assert_eq!(r_measure.pass, None);
        assert_eq!(r_measure.edges[0].pass, None);
        assert_eq!(r_measure.edges[0].achieved, AchievedContinuity::G0);
        assert_eq!(r_measure.edges[0].required, None);

        let r_angle_fail = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &crease,
                curves: &[],
            },
            &SurfaceQualityOptions {
                angle: Some(10.0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_angle_fail.pass, Some(false));
        assert_eq!(r_angle_fail.edges[0].pass, Some(false));
        assert_eq!(r_angle_fail.edges[0].required, None);
        assert!(r_angle_fail
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::SurfaceContinuity
                && i.detail_json.contains("\"violatedLimits\":[\"angle\"]")));

        let r_pos_pass = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &crease,
                curves: &[],
            },
            &SurfaceQualityOptions {
                position: Some(1e-4),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_pos_pass.pass, Some(true));
        assert_eq!(r_pos_pass.edges[0].pass, Some(true));

        let r_fail = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &crease,
                curves: &[],
            },
            &SurfaceQualityOptions {
                continuity: Some(Continuity::G1),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_fail.pass, Some(false));
        assert!(r_fail
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::SurfaceContinuity));

        let seam_line = FeatureLine {
            name: "crease".to_string(),
            curve: through(&[[0.0, -1.0, 0.0], [0.0, 0.0, 0.0], [0.0, 1.0, 0.0]]),
            continuity: Some(Continuity::G0),
            inflections: None,
        };
        let r_pass = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &crease,
                curves: &[seam_line],
            },
            &SurfaceQualityOptions {
                continuity: Some(Continuity::G1),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_pass.pass, Some(true));
        assert!(r_pass.edges[0].designed_break);
        assert_eq!(r_pass.edges[0].feature.as_deref(), Some("crease"));
    }

    #[test]
    fn surface_density_and_surface_fairness_and_curve_codes_falsify_independently() {
        // Dense net (10 x 10) omits pass (None) when no maxNet cap is supplied, and triggers surface-density when caller sets maxNet: [8, 6].
        let dense = height_patch(0.0, 1.0, 0.0, 1.0, |x, y| 0.2 * (x * x + y * y), 10);
        let surfs_dense = [named("dense", dense.clone())];
        let r_unbounded = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &surfs_dense,
                curves: &[],
            },
            &SurfaceQualityOptions::default(),
        )
        .unwrap();
        assert_eq!(r_unbounded.pass, None);
        assert_eq!(r_unbounded.surfaces[0].pass, None);
        assert!(!r_unbounded
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::SurfaceDensity));
        let r_dense = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &surfs_dense,
                curves: &[],
            },
            &SurfaceQualityOptions {
                max_net: Some([8, 6]),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_dense.pass, Some(false));
        assert!(r_dense
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::SurfaceDensity));

        // Rippled 8 x 6 panel triggers surface-fairness.
        let rows: Vec<Vec<P3>> = (0..8)
            .map(|i| {
                let x = -0.5 + (i as f64) / 7.0;
                (0..6)
                    .map(|j| {
                        let y = -0.4 + 0.8 * (j as f64) / 5.0;
                        let w = if i > 0 && i < 7 && j > 0 && j < 5 {
                            if (i + j) % 2 == 0 {
                                -0.002
                            } else {
                                0.002
                            }
                        } else {
                            0.0
                        };
                        [x, y, 0.06 * (1.0 - (y / 0.4).powi(2)) + 0.02 * x + w]
                    })
                    .collect()
            })
            .collect();
        let rippled = interpolate_grid(
            &rows,
            &InterpolateGridOptions {
                degree_u: None,
                degree_v: None,
                parametrization: Some(Parametrization::Uniform),
            },
        )
        .unwrap();
        let surfs_rippled = [named("hood", rippled)];
        let r_fair = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &surfs_rippled,
                curves: &[],
            },
            &SurfaceQualityOptions {
                fairness: FairnessOptions {
                    max_inflections: Some(0),
                    spike: Some(0.5),
                    max_rate_ratio: Some(15.0),
                    ..FairnessOptions::default()
                },
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_fair.pass, Some(false));
        assert!(r_fair
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::SurfaceFairness));

        // Blend band with transition metadata uses shorter-axis net check.
        let mut blend = named("fillet", height_patch(0.0, 1.0, 0.0, 1.0, |x, _| 0.1 * x * x, 4));
        blend.transition = Some(PatchTransition {
            kind: TransitionKind::Blend,
            continuity: TransitionContinuity::G1,
            gap: None,
        });
        blend.inflections = Some(PatchInflections {
            u: Some(0),
            v: Some(0),
        });
        let r_blend = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &[blend],
                curves: &[],
            },
            &SurfaceQualityOptions {
                classes: EdgeClassLimitsMap::d09(),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_blend.pass, Some(true));
    }

    #[test]
    fn highlight_continuity_passes_smooth_and_catches_kinked_joint_and_tracks_coverage() {
        let smooth = crowned_halves(0.0);
        let r_smooth = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &smooth,
                curves: &[],
            },
            &SurfaceQualityOptions {
                highlights: Some(reflection_opts()),
                isoparms: Some(0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_smooth.pass, Some(true), "issues: {:?}", r_smooth.issues);
        assert!(r_smooth
            .coverage
            .checked
            .iter()
            .any(|c| c.code == SurfaceQualityCode::Highlight && c.subjects == 1));
        assert!(r_smooth
            .coverage
            .unchecked
            .iter()
            .any(|u| u.code == SurfaceQualityCode::SurfaceFairness
                && u.reason == UncheckedReason::NotRequested));

        // 0.5 deg kink triggers highlight joint jump!
        let kinked = crowned_halves(0.5);
        let r_kink = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &kinked,
                curves: &[],
            },
            &SurfaceQualityOptions {
                highlights: Some(reflection_opts()),
                isoparms: Some(0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_kink.pass, Some(false));
        assert!(r_kink
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::Highlight && i.detail_json.contains("\"jump\":")));

        // Without highlights option, joints appear in unchecked as NotRequested.
        let r_no_hl = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &kinked,
                curves: &[],
            },
            &SurfaceQualityOptions::default(),
        )
        .unwrap();
        assert!(r_no_hl.coverage.unchecked.iter().any(|u| {
            u.code == SurfaceQualityCode::Highlight
                && u.reason == UncheckedReason::NotRequested
                && u.subjects == 1
                && u.sample == vec!["l:u1|r:u0".to_string()]
        }));
    }

    #[test]
    fn trim_loop_without_partner_is_missing_input_and_duplicate_names_rejected() {
        let mut s = named(
            "a",
            height_patch(0.0, 1.0, 0.0, 1.0, |x, y| 0.2 * (x * x + y * y), 4),
        );
        s.trims = vec![vec![[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]];
        let r = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &[s.clone()],
                curves: &[],
            },
            &SurfaceQualityOptions::default(),
        )
        .unwrap();
        assert!(r.coverage.unchecked.iter().any(|u| {
            u.code == SurfaceQualityCode::SurfaceContinuity
                && u.reason == UncheckedReason::MissingInput
                && u.sample == vec!["a:trim0".to_string()]
        }));

        let dup = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &[s.clone(), s],
                curves: &[],
            },
            &SurfaceQualityOptions::default(),
        );
        assert_eq!(dup.unwrap_err().code, "model-invalid-argument");
    }

    #[test]
    fn curve_fairness_codes_knot_kink_and_declared_g1_highlight_break() {
        // Feature-line curve issues: inflection, spike, curvature rate.
        let wavy_pts: Vec<P3> = (0..24)
            .map(|i| [i as f64 * 0.1, 0.0, 0.002 * (i as f64 * 1.3).sin()])
            .collect();
        let wavy = FeatureLine {
            name: "waist".to_string(),
            curve: through(&wavy_pts),
            continuity: None,
            inflections: None,
        };
        let r_inf = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &[],
                curves: &[wavy],
            },
            &SurfaceQualityOptions {
                fairness: FairnessOptions {
                    max_inflections: Some(0),
                    ..FairnessOptions::default()
                },
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_inf.pass, Some(false));
        assert!(r_inf
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::CurveInflection));

        let arc_pts: Vec<P3> = (0..20)
            .map(|i| {
                let a = (i as f64 / 19.0) * 1.2;
                [2.0 * a.sin(), 0.0, 2.0 * (1.0 - a.cos())]
            })
            .collect();
        let mut bumped = through(&arc_pts);
        bumped.points[10][2] -= 0.003;
        let r_spike = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &[],
                curves: &[FeatureLine {
                    name: "bump".to_string(),
                    curve: bumped,
                    continuity: None,
                    inflections: None,
                }],
            },
            &SurfaceQualityOptions {
                fairness: FairnessOptions {
                    spike: Some(0.5),
                    ..FairnessOptions::default()
                },
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_spike.pass, Some(false));
        assert!(r_spike
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::CurveSpike));

        let quarter_pts: Vec<P3> = (0..7)
            .map(|i| {
                let a = (i as f64 / 6.0) * (PI / 2.0);
                [2.0 * a.cos(), 0.0, 0.6 * a.sin()]
            })
            .collect();
        let r_rate = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &[],
                curves: &[FeatureLine {
                    name: "arch".to_string(),
                    curve: through(&quarter_pts),
                    continuity: None,
                    inflections: None,
                }],
            },
            &SurfaceQualityOptions {
                fairness: FairnessOptions {
                    max_curvature_rate: Some(5.0),
                    ..FairnessOptions::default()
                },
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_rate.pass, Some(false));
        assert!(r_rate
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::CurveCurvatureRate));

        // Full-multiplicity interior knot kink inside one patch is checked as a highlight joint.
        let single_kink = [named("p", crowned_panel(0.5))];
        let r_knot = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &single_kink,
                curves: &[],
            },
            &SurfaceQualityOptions {
                highlights: Some(reflection_opts()),
                isoparms: Some(0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_knot.pass, Some(false));
        assert!(r_knot
            .coverage
            .checked
            .iter()
            .any(|c| c.code == SurfaceQualityCode::Highlight && c.subjects == 1));
        assert!(r_knot
            .issues
            .iter()
            .any(|i| i.code == SurfaceQualityCode::Highlight && i.detail_json.contains("\"jump\":")));

        // Declared G1 joint feature line exempts highlight jump while marking joint checked.
        let joint = FeatureLine {
            name: "joint".to_string(),
            curve: isoparm(&crowned_panel(0.0), SurfaceDirection::V, 0.5),
            continuity: Some(Continuity::G1),
            inflections: None,
        };
        let kink2 = crowned_halves(2.0);
        let r_decl = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &kink2,
                curves: &[joint],
            },
            &SurfaceQualityOptions {
                highlights: Some(reflection_opts()),
                isoparms: Some(0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert!(r_decl
            .coverage
            .checked
            .iter()
            .any(|c| c.code == SurfaceQualityCode::Highlight && c.subjects == 1));
        assert!(!r_decl
            .coverage
            .unchecked
            .iter()
            .any(|u| u.code == SurfaceQualityCode::Highlight));
    }

    #[test]
    fn facing_open_gap_within_reach_fails_g0_continuity() {
        let left = height_patch(-1.0, 0.0, -1.0, 1.0, |_, _| 0.0, 4);
        let right = height_patch(0.02, 1.02, -1.0, 1.0, |_, _| 0.0, 4);
        let surfs = [named("l", left), named("r", right)];
        let r = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &surfs,
                curves: &[],
            },
            &SurfaceQualityOptions {
                continuity: Some(Continuity::G0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r.pass, Some(false));
        assert_eq!(r.edges.len(), 1);
        assert_eq!(r.edges[0].achieved, AchievedContinuity::None);
        assert!((r.edges[0].gap.value - 0.02).abs() < 1e-6);
    }

    #[test]
    fn inapplicable_constraints_omit_pass_and_explicit_rate_records_real_jump() {
        // S5R-01: edge-only or empty-class constraints with zero matching subjects omit pass.
        let single = [named("base", height_patch(-1.0, 0.0, 0.0, 1.0, |_, _| 0.0, 4))];
        for opts in [
            SurfaceQualityOptions {
                angle: Some(10.0),
                ..SurfaceQualityOptions::default()
            },
            SurfaceQualityOptions {
                continuity: Some(Continuity::G1),
                ..SurfaceQualityOptions::default()
            },
            SurfaceQualityOptions {
                classes: EdgeClassLimitsMap {
                    primary: Some(EdgeLimits::default()),
                    ..EdgeClassLimitsMap::default()
                },
                ..SurfaceQualityOptions::default()
            },
        ] {
            let r = check_surface_quality(
                SurfaceQualityInput {
                    surfaces: &single,
                    curves: &[],
                },
                &opts,
            )
            .unwrap();
            assert_eq!(r.pass, None);
            assert!(r.issues.is_empty());
        }

        let rail = [FeatureLine {
            name: "rail".to_string(),
            curve: through(&[[0.0, 0.0, 0.0], [0.5, 0.0, 0.05], [1.0, 0.0, 0.0]]),
            continuity: None,
            inflections: None,
        }];
        let rail_max_net = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &[],
                curves: &rail,
            },
            &SurfaceQualityOptions {
                max_net: Some([2, 2]),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(rail_max_net.pass, None);

        // S5R-02: flat + z=x+x^3 (45 deg kink, rate jump ~1.5):
        // unmatched class limit omits pass; explicit rate records real ~1.5 jump consistently.
        let lid = height_patch(0.0, 1.0, 0.0, 1.0, |x, _| x + x * x * x, 4);
        let pair = [single[0].clone(), named("lid", lid)];
        // Unmeasured rate on a G0 crease without an explicit rate option omits edge.rate (never fabricates zero).
        let flat_pair = [
            single[0].clone(),
            named("flat2", height_patch(0.0, 1.0, 0.0, 1.0, |_, _| 0.0, 4)),
        ];
        let r_flat = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &flat_pair,
                curves: &[],
            },
            &SurfaceQualityOptions::default(),
        )
        .unwrap();
        let flat_rate = r_flat.edges[0].rate.expect("G3 flat seam measures rate");
        assert_eq!(flat_rate.value, 0.0);
        assert!(flat_rate.point[1] > 0.0);

        let r_unmatched = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &pair,
                curves: &[],
            },
            &SurfaceQualityOptions {
                classes: EdgeClassLimitsMap {
                    trim: Some(EdgeLimits {
                        angle: Some(2.0),
                        ..EdgeLimits::default()
                    }),
                    ..EdgeClassLimitsMap::default()
                },
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_unmatched.pass, None);
        assert_eq!(r_unmatched.edges[0].pass, None);
        assert_eq!(r_unmatched.edges[0].rate, None);

        let r_rate_fail = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &pair,
                curves: &[],
            },
            &SurfaceQualityOptions {
                rate: Some(0.01),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        let r_rate_pass = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &pair,
                curves: &[],
            },
            &SurfaceQualityOptions {
                rate: Some(2.0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        let r_rate_angle = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &pair,
                curves: &[],
            },
            &SurfaceQualityOptions {
                rate: Some(0.01),
                angle: Some(60.0),
                ..SurfaceQualityOptions::default()
            },
        )
        .unwrap();
        assert_eq!(r_rate_fail.pass, Some(false));
        assert_eq!(r_rate_pass.pass, Some(true));
        assert_eq!(r_rate_angle.pass, Some(false));
        let expected_rate = r_rate_angle.edges[0].rate.expect("measured rate");
        assert!(expected_rate.value > 1.4 && expected_rate.value < 1.6);
        assert_eq!(r_rate_fail.edges[0].rate, Some(expected_rate));
        assert_eq!(r_rate_pass.edges[0].rate, Some(expected_rate));
        assert!(r_rate_fail.issues[0]
            .detail_json
            .contains("\"violatedLimits\":[\"rate\"]"));
        assert!(!r_rate_fail.issues[0].detail_json.contains("\"rate\":{\"value\":0,"));
    }
}
