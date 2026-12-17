//! Patch layout planning, validation, role-ordered fitting and boundary matching, and
//! plan + built-surface quality auditing, matching `packages/modeling/src/layout.ts`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::f64::consts::PI;

use crate::dmath::atan2;
use crate::nurbs::algebra::{side_point, surface_split};
use crate::nurbs::basis::{check_surface, domain, surface_domain};
use crate::nurbs::eval::{curve_point, surface_curvature, surface_point};
use crate::nurbs::fit::{
    fit_surface, Fairing, FitBoundaries, FitNet, FitParameters, FitSurfaceOptions,
};
use crate::nurbs::match_patch::{match_surfaces, MatchModify, MatchOptions, MatchScale};
use crate::nurbs::types::Parametrization;

use super::blend::{SurfaceBlend, SurfaceCorner};
use super::quality_check::AchievedContinuity;
use super::quality_edge::{closest_side_point, measure_edge, side_parameters, FeatureLine};
use super::types::{
    cross3, dot3, failed_precondition, fmt_json_f64, fmt_json_slice, fmt_json_str, invalid_arg,
    norm3, sub3, with_detail_kv, BevelError, Continuity, DomainRegion, EdgeClass, EdgeResidual,
    Issue, NurbsSurface, PatchInflections, PatchSide, PatchSupport, PatchTransition, Severity,
    SurfaceDirection, SurfaceImprint, SurfacePatch, TransitionContinuity, TransitionKind,
    d09_limits, P3, PATCH_SIDES,
};

const DEGREES: f64 = 180.0 / PI;

/// Build-order role of a patch in a [`PatchLayoutSpec`].
///
/// Variant order matches the canonical build priority:
/// `Primary` -> `Secondary` -> `Glass` -> `Transition` -> `Corner`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PatchRole {
    Primary,
    Secondary,
    Glass,
    Transition,
    Corner,
}

/// Canonical role order (build priority).
pub const PATCH_ROLES: [PatchRole; 5] = [
    PatchRole::Primary,
    PatchRole::Secondary,
    PatchRole::Glass,
    PatchRole::Transition,
    PatchRole::Corner,
];

impl PatchRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Secondary => "secondary",
            Self::Glass => "glass",
            Self::Transition => "transition",
            Self::Corner => "corner",
        }
    }

    pub fn from_str_name(s: &str) -> Option<Self> {
        match s {
            "primary" => Some(Self::Primary),
            "secondary" => Some(Self::Secondary),
            "glass" => Some(Self::Glass),
            "transition" => Some(Self::Transition),
            "corner" => Some(Self::Corner),
            _ => None,
        }
    }

    pub const fn rank(self) -> usize {
        match self {
            Self::Primary => 0,
            Self::Secondary => 1,
            Self::Glass => 2,
            Self::Transition => 3,
            Self::Corner => 4,
        }
    }
}

/// Mirror plane axis (`x = 0`, `y = 0`, or `z = 0`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum MirrorAxis {
    X,
    Y,
    Z,
}

impl MirrorAxis {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::X => "x",
            Self::Y => "y",
            Self::Z => "z",
        }
    }

    pub const fn index(self) -> usize {
        match self {
            Self::X => 0,
            Self::Y => 1,
            Self::Z => 2,
        }
    }
}

#[inline]
const fn side_idx(side: PatchSide) -> usize {
    match side {
        PatchSide::U0 => 0,
        PatchSide::U1 => 1,
        PatchSide::V0 => 2,
        PatchSide::V1 => 3,
    }
}

fn parse_side(s: &str) -> Option<PatchSide> {
    match s {
        "u0" => Some(PatchSide::U0),
        "u1" => Some(PatchSide::U1),
        "v0" => Some(PatchSide::V0),
        "v1" => Some(PatchSide::V1),
        _ => None,
    }
}

/// Reference to one side of a named patch (`"{id}:{side}"`, e.g. `"P02:u0"`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SideRef {
    pub id: String,
    pub side: PatchSide,
}

impl SideRef {
    pub fn new(id: impl Into<String>, side: PatchSide) -> Self {
        Self {
            id: id.into(),
            side,
        }
    }

    /// Parse `"id:side"` where `id` is non-empty and `side` is `u0`, `u1`, `v0`, or `v1`.
    pub fn parse(raw: &str) -> Option<Self> {
        let at = raw.rfind(':')?;
        if at == 0 {
            return None;
        }
        let side = parse_side(&raw[(at + 1)..])?;
        Some(Self {
            id: raw[..at].to_string(),
            side,
        })
    }

    pub fn format(&self) -> String {
        format!("{}:{}", self.id, self.side.as_str())
    }
}

impl PartialOrd for SideRef {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SideRef {
    fn cmp(&self, other: &Self) -> Ordering {
        self.id
            .cmp(&other.id)
            .then_with(|| side_idx(self.side).cmp(&side_idx(other.side)))
    }
}

/// Declaration of one patch boundary side in a [`LayoutPatch`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LayoutSide {
    /// A shared edge declared once on either patch; multiple targets share one side across
    /// several patches. Optional `feature` names the feature line it lies on.
    To {
        targets: Vec<SideRef>,
        continuity: Continuity,
        feature: Option<String>,
    },
    /// Lies on a feature line of the layout.
    Feature(String),
    /// Lies on the mirror plane `axis = 0`; default continuity is `G2`.
    Mirror {
        axis: MirrorAxis,
        continuity: Option<Continuity>,
    },
    /// Open, trimmed, or hidden edge with nothing to match.
    Free,
}

impl LayoutSide {
    pub fn to_one(target: SideRef, continuity: Continuity) -> Self {
        Self::To {
            targets: vec![target],
            continuity,
            feature: None,
        }
    }

    pub fn to_many(targets: Vec<SideRef>, continuity: Continuity) -> Self {
        Self::To {
            targets,
            continuity,
            feature: None,
        }
    }

    pub fn to_with_feature(
        targets: Vec<SideRef>,
        continuity: Continuity,
        feature: impl Into<String>,
    ) -> Self {
        Self::To {
            targets,
            continuity,
            feature: Some(feature.into()),
        }
    }

    pub fn feature(name: impl Into<String>) -> Self {
        Self::Feature(name.into())
    }

    pub fn mirror(axis: MirrorAxis, continuity: Option<Continuity>) -> Self {
        Self::Mirror { axis, continuity }
    }

    pub fn free() -> Self {
        Self::Free
    }
}

/// Optional side declarations keyed by [`PatchSide`] in deterministic canonical order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LayoutSides {
    pub u0: Option<LayoutSide>,
    pub u1: Option<LayoutSide>,
    pub v0: Option<LayoutSide>,
    pub v1: Option<LayoutSide>,
}

impl LayoutSides {
    pub fn get(&self, side: PatchSide) -> Option<&LayoutSide> {
        match side {
            PatchSide::U0 => self.u0.as_ref(),
            PatchSide::U1 => self.u1.as_ref(),
            PatchSide::V0 => self.v0.as_ref(),
            PatchSide::V1 => self.v1.as_ref(),
        }
    }

    pub fn set(&mut self, side: PatchSide, decl: LayoutSide) {
        match side {
            PatchSide::U0 => self.u0 = Some(decl),
            PatchSide::U1 => self.u1 = Some(decl),
            PatchSide::V0 => self.v0 = Some(decl),
            PatchSide::V1 => self.v1 = Some(decl),
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (PatchSide, &LayoutSide)> {
        PATCH_SIDES
            .into_iter()
            .filter_map(|s| self.get(s).map(|d| (s, d)))
    }
}

/// Point-grid fitting inputs for a [`LayoutPatch`] (corresponds to `LayoutPatch.fit` in TS).
#[derive(Debug, Clone, Default)]
pub struct LayoutFitSpec {
    pub points: Vec<Vec<P3>>,
    pub max_error: Option<f64>,
    pub max_net: Option<[usize; 2]>,
    pub fair: Option<Fairing>,
    pub boundaries: FitBoundaries,
    pub parametrization: Option<Parametrization>,
    pub parameters: Option<FitParameters>,
}

/// One planned patch inside a [`PatchLayoutSpec`].
#[derive(Debug, Clone)]
pub struct LayoutPatch {
    pub id: String,
    pub role: PatchRole,
    /// Planned degrees `[du, dv]`; checked against the built surface.
    pub degree: Option<[usize; 2]>,
    /// Planned control net `[nu, nv]`; checked against the built surface.
    pub net: Option<[usize; 2]>,
    /// Outer panel the patch belongs to.
    pub panel: Option<String>,
    /// Explicit patch geometry (mutually exclusive with `fit`).
    pub surface: Option<NurbsSurface>,
    /// Point grid to fit with the planned degree and net (mutually exclusive with `surface`).
    pub fit: Option<LayoutFitSpec>,
    pub sides: LayoutSides,
    // Inherited SurfacePatch metadata (excluding `name` and `surface`).
    pub trims: Vec<DomainRegion>,
    pub imprints: Vec<SurfaceImprint>,
    pub flip: bool,
    pub inflections: Option<PatchInflections>,
    pub transition: Option<PatchTransition>,
    pub support: Option<PatchSupport>,
}

impl LayoutPatch {
    /// Construct a minimal planned patch with the given unique `id` and `role`.
    pub fn new(id: impl Into<String>, role: PatchRole) -> Self {
        Self {
            id: id.into(),
            role,
            degree: None,
            net: None,
            panel: None,
            surface: None,
            fit: None,
            sides: LayoutSides::default(),
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        }
    }
}

/// Full layout plan specification passed to [`resolve_layout`].
#[derive(Debug, Clone, Default)]
pub struct PatchLayoutSpec {
    /// Layout name (default `"layout"`).
    pub name: Option<String>,
    pub patches: Vec<LayoutPatch>,
    /// Feature line names that must lie on patch boundaries.
    pub feature_lines: Vec<String>,
    /// Fillets applied after matching.
    pub blends: Vec<SurfaceBlend>,
    /// Setback corners of those blends; their spokes are checked at `G1`.
    pub corners: Vec<SurfaceCorner>,
}

/// One resolved shared edge between two patches in a [`ResolvedLayout`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayoutEdge {
    pub a: String,
    pub side_a: PatchSide,
    pub b: String,
    pub side_b: PatchSide,
    pub continuity: Continuity,
    /// True when `a`'s side is shared with several patches (`b` covers part of it).
    pub partial: bool,
}

/// Fit residual metrics recorded for one fitted layout patch.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LayoutFit {
    pub rms: f64,
    pub max: f64,
    pub converged: bool,
    pub max_error: Option<f64>,
}

/// Output of [`build_layout`]: matched surfaces and fit residuals keyed deterministically by id.
#[derive(Debug, Clone, Default)]
pub struct BuildLayoutResult {
    pub surfaces: BTreeMap<String, NurbsSurface>,
    pub fits: BTreeMap<String, LayoutFit>,
}

/// Built layout state supplied to [`check_layout`].
#[derive(Debug, Clone, Default)]
pub struct LayoutState {
    /// Matched patches (before blends), keyed by patch id.
    pub built: Option<BTreeMap<String, NurbsSurface>>,
    /// Residuals of patches fit to points, keyed by patch id.
    pub fits: Option<BTreeMap<String, LayoutFit>>,
    /// Quads of setback corners keyed by corner name, in fill order (spoke `k` joins `k` and `k + 1`).
    pub corners: Option<BTreeMap<String, Vec<NurbsSurface>>>,
}

/// Validated layout plan with resolved shared edges.
#[derive(Debug, Clone)]
pub struct ResolvedLayout {
    pub name: String,
    pub spec: PatchLayoutSpec,
    pub edges: Vec<LayoutEdge>,
}

/// Closed finding codes emitted by [`check_layout`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LayoutCode {
    LayoutUnbuilt,
    LayoutFit,
    LayoutRows,
    LayoutNet,
    LayoutDegree,
    LayoutFeatureUnplaced,
    LayoutContinuity,
    LayoutHighlight,
    LayoutDegenerateCorner,
}

impl LayoutCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LayoutUnbuilt => "layout-unbuilt",
            Self::LayoutFit => "layout-fit",
            Self::LayoutRows => "layout-rows",
            Self::LayoutNet => "layout-net",
            Self::LayoutDegree => "layout-degree",
            Self::LayoutFeatureUnplaced => "layout-feature-unplaced",
            Self::LayoutContinuity => "layout-continuity",
            Self::LayoutHighlight => "layout-highlight",
            Self::LayoutDegenerateCorner => "layout-degenerate-corner",
        }
    }
}

/// Highlight-band crossing angle bounds in degrees for [`LayoutCheckOptions`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct LayoutHighlightOptions {
    /// Maximum parallel angle to the band direction (degrees, default `10.0`).
    pub parallel: Option<f64>,
    /// Minimum transverse angle across the band direction (degrees, default `60.0`).
    pub across: Option<f64>,
}

/// Limits and options for [`check_layout`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct LayoutCheckOptions {
    /// Shared-edge gap limit in meters (default D09 primary `1e-5`).
    pub position: Option<f64>,
    /// Shared-edge kink limit in degrees (default D09 primary `0.1`).
    pub angle: Option<f64>,
    /// Shared-edge G2 curvature ratio limit (default D09 primary `0.02`).
    pub curvature: Option<f64>,
    /// Transition-patch G2 curvature ratio limit (default D09 blend `0.05`).
    pub transition_curvature: Option<f64>,
    /// Shared-edge G3 curvature-rate ratio limit (default D09 primary `0.1`).
    pub rate: Option<f64>,
    /// Feature-line placement tolerance in meters (default `1e-4`).
    pub feature_tolerance: Option<f64>,
    /// Fitted-patch max error tolerance in meters (default `fit.max_error` or `1e-3`).
    pub fit_tolerance: Option<f64>,
    /// Highlight-band crossing bounds.
    pub highlight: Option<LayoutHighlightOptions>,
    /// Primary corner angle margin from 0/180 degrees (default `20.0`).
    pub corner_angle: Option<f64>,
    /// Primary short-side wedge ratio limit (default `0.05`).
    pub short_side: Option<f64>,
}

/// Audit report returned by [`check_layout`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayoutReport {
    /// True when no `Error` or `Warn` issues were emitted.
    pub pass: bool,
    pub issues: Vec<Issue<LayoutCode>>,
}

// ---- resolve_layout -------------------------------------------------------------------------

/// Validate a patch layout's structure: unique patch ids, degrees/nets, surfaces, feature line
/// references, and side declarations (each shared side declared once on either patch).
pub fn resolve_layout(spec: &PatchLayoutSpec) -> Result<ResolvedLayout, BevelError> {
    if spec.patches.is_empty() {
        return Err(invalid_arg(
            "a layout has at least one patch",
            "{}".to_string(),
        ));
    }

    let mut ids: BTreeSet<&str> = BTreeSet::new();
    for (index, patch) in spec.patches.iter().enumerate() {
        if patch.id.is_empty() || !ids.insert(patch.id.as_str()) {
            return Err(invalid_arg(
                "every layout patch has a unique non-empty id",
                format!("{{\"index\":{index}}}"),
            ));
        }
        if let Some(deg) = patch.degree {
            if deg[0] < 1 || deg[1] < 1 {
                return Err(invalid_arg(
                    "degree holds two integers >= 1",
                    format!(
                        "{{\"patch\":{},\"degree\":[{},{}]}}",
                        fmt_json_str(&patch.id),
                        deg[0],
                        deg[1]
                    ),
                ));
            }
        }
        if let Some(net) = patch.net {
            if net[0] < 1 || net[1] < 1 {
                return Err(invalid_arg(
                    "net holds two integers >= 1",
                    format!(
                        "{{\"patch\":{},\"net\":[{},{}]}}",
                        fmt_json_str(&patch.id),
                        net[0],
                        net[1]
                    ),
                ));
            }
        }
        if let Some(surface) = &patch.surface {
            check_surface(surface).map_err(|e| {
                with_detail_kv(e, &format!("\"patch\":{}", fmt_json_str(&patch.id)))
            })?;
        }
        if patch.surface.is_some() && patch.fit.is_some() {
            return Err(invalid_arg(
                "a layout patch has a surface or fit points, not both",
                format!("{{\"patch\":{}}}", fmt_json_str(&patch.id)),
            ));
        }
    }

    let mut lines: BTreeSet<&str> = BTreeSet::new();
    for name in &spec.feature_lines {
        if name.is_empty() {
            return Err(invalid_arg(
                "featureLines holds feature line names",
                "{}".to_string(),
            ));
        }
        lines.insert(name.as_str());
    }

    let mut edges: Vec<LayoutEdge> = Vec::new();
    let mut claimed: BTreeMap<String, String> = BTreeMap::new();
    let mut claim = |key: String, by: &str| -> Result<(), BevelError> {
        if let Some(previous) = claimed.get(&key) {
            return Err(BevelError {
                code: "model-invalid-argument",
                message: "each shared side is declared once (on either patch)".to_string(),
                detail_json: format!(
                    "{{\"side\":{},\"declaredBy\":[{},{}]}}",
                    fmt_json_str(&key),
                    fmt_json_str(previous),
                    fmt_json_str(by)
                ),
                hint: Some(
                    "remove the duplicate declaration from one of the two patches".to_string(),
                ),
            });
        }
        claimed.insert(key, by.to_string());
        Ok(())
    };

    for patch in &spec.patches {
        for (side, decl) in patch.sides.iter() {
            let here = format!("{}:{}", patch.id, side.as_str());
            match decl {
                LayoutSide::To {
                    targets,
                    continuity,
                    feature,
                } => {
                    if let Some(feat) = feature {
                        if !lines.contains(feat.as_str()) {
                            return Err(invalid_arg(
                                "a feature side names a line listed in featureLines",
                                format!(
                                    "{{\"side\":{},\"feature\":{}}}",
                                    fmt_json_str(&here),
                                    fmt_json_str(feat)
                                ),
                            ));
                        }
                    }
                    if targets.is_empty() {
                        return Err(invalid_arg(
                            "to names at least one side",
                            format!("{{\"side\":{}}}", fmt_json_str(&here)),
                        ));
                    }
                    claim(here.clone(), &here)?;
                    let partial = targets.len() > 1;
                    for target in targets {
                        if target.id.is_empty()
                            || !ids.contains(target.id.as_str())
                            || (target.id == patch.id && target.side == side)
                        {
                            return Err(invalid_arg(
                                "to names another patch side as 'id:side'",
                                format!(
                                    "{{\"side\":{},\"to\":{}}}",
                                    fmt_json_str(&here),
                                    fmt_json_str(&target.format())
                                ),
                            ));
                        }
                        let target_key = target.format();
                        let c = claim(target_key, &here);
                        if !partial {
                            c?;
                        }
                        edges.push(LayoutEdge {
                            a: patch.id.clone(),
                            side_a: side,
                            b: target.id.clone(),
                            side_b: target.side,
                            continuity: *continuity,
                            partial,
                        });
                    }
                }
                LayoutSide::Feature(feat) => {
                    if !lines.contains(feat.as_str()) {
                        return Err(invalid_arg(
                            "a feature side names a line listed in featureLines",
                            format!(
                                "{{\"side\":{},\"feature\":{}}}",
                                fmt_json_str(&here),
                                fmt_json_str(feat)
                            ),
                        ));
                    }
                }
                LayoutSide::Mirror { .. } | LayoutSide::Free => {}
            }
        }
    }

    Ok(ResolvedLayout {
        name: spec
            .name
            .clone()
            .unwrap_or_else(|| "layout".to_string()),
        spec: spec.clone(),
        edges,
    })
}

// ---- build_layout & layout_patches ----------------------------------------------------------

fn feature_of(decl: Option<&LayoutSide>) -> Option<&str> {
    match decl? {
        LayoutSide::Feature(name) => Some(name.as_str()),
        LayoutSide::To {
            feature: Some(name),
            ..
        } => Some(name.as_str()),
        _ => None,
    }
}

fn build_order(spec: &PatchLayoutSpec) -> Vec<&LayoutPatch> {
    let mut indexed: Vec<(usize, &LayoutPatch)> = spec.patches.iter().enumerate().collect();
    indexed.sort_by(|(ia, a), (ib, b)| a.role.rank().cmp(&b.role.rank()).then_with(|| ia.cmp(ib)));
    indexed.into_iter().map(|(_, p)| p).collect()
}

fn mirrored(s: &NurbsSurface, axis: MirrorAxis) -> NurbsSurface {
    let c = axis.index();
    let points = s
        .points
        .iter()
        .map(|&p| {
            let mut q = p;
            q[c] = -q[c];
            q
        })
        .collect();
    NurbsSurface {
        degree_u: s.degree_u,
        degree_v: s.degree_v,
        nu: s.nu,
        nv: s.nv,
        points,
        weights: s.weights.clone(),
        knots_u: s.knots_u.clone(),
        knots_v: s.knots_v.clone(),
    }
}

/// Exact piece of `s` along `side` between normalized positions `f0 < f1` by knot splitting.
fn side_piece(
    s: &NurbsSurface,
    side: PatchSide,
    f0: f64,
    f1: f64,
) -> Result<NurbsSurface, BevelError> {
    let dir = match side {
        PatchSide::U0 | PatchSide::U1 => SurfaceDirection::V,
        PatchSide::V0 | PatchSide::V1 => SurfaceDirection::U,
    };
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let (a, b) = if dir == SurfaceDirection::V {
        (v0, v1)
    } else {
        (u0, u1)
    };
    let mut piece = s.clone();
    let t1 = a + (b - a) * f1;
    if f1 < 1.0 - 1e-12 {
        let (left, _) = surface_split(&piece, dir, t1)?;
        piece = left;
    }
    let t0 = a + (b - a) * f0;
    if f0 > 1e-12 {
        let (_, right) = surface_split(&piece, dir, t0)?;
        piece = right;
    }
    Ok(piece)
}

/// Build the layout's patches: fit patches given as points, then in role order hold each mirror
/// side and match each shared side to the patch built before it. Patches without geometry are skipped.
pub fn build_layout(layout: &ResolvedLayout) -> Result<BuildLayoutResult, BevelError> {
    let mut built: BTreeMap<String, NurbsSurface> = BTreeMap::new();
    let mut fits: BTreeMap<String, LayoutFit> = BTreeMap::new();
    let fail = |patch_id: &str, e: BevelError| -> BevelError {
        with_detail_kv(
            e,
            &format!(
                "\"patch\":{},\"layout\":{}",
                fmt_json_str(patch_id),
                fmt_json_str(&layout.name)
            ),
        )
    };

    let order = build_order(&layout.spec);
    let position: BTreeMap<&str, usize> = order
        .iter()
        .enumerate()
        .map(|(i, p)| (p.id.as_str(), i))
        .collect();

    for patch in order {
        let mut s = patch.surface.clone();
        if let Some(fit_spec) = &patch.fit {
            let fit_res = fit_surface(
                &fit_spec.points,
                &FitSurfaceOptions {
                    degree: patch.degree,
                    net: patch.net.map_or(FitNet::Auto, FitNet::Fixed),
                    max_error: fit_spec.max_error,
                    max_net: fit_spec.max_net,
                    fair: fit_spec.fair,
                    boundaries: fit_spec.boundaries.clone(),
                    parametrization: fit_spec.parametrization,
                    parameters: fit_spec.parameters.clone(),
                },
            )
            .map_err(|e| fail(&patch.id, e))?;
            fits.insert(
                patch.id.clone(),
                LayoutFit {
                    rms: fit_res.rms,
                    max: fit_res.max,
                    converged: fit_res.converged,
                    max_error: fit_spec.max_error,
                },
            );
            s = Some(fit_res.surface);
        }
        let Some(mut surf) = s else {
            continue;
        };

        // What each side must keep once matched: its continuity level, or G0, or None (free).
        let mut kept: [Option<Continuity>; 4] = [None; 4];
        for side in PATCH_SIDES {
            kept[side_idx(side)] = match patch.sides.get(side) {
                None | Some(LayoutSide::Free) => None,
                Some(_) => Some(Continuity::G0),
            };
        }

        for side in PATCH_SIDES {
            if let Some(LayoutSide::Mirror { axis, continuity }) = patch.sides.get(side) {
                let level = continuity.unwrap_or(Continuity::G2);
                let opts = MatchOptions {
                    level,
                    modify: MatchModify::Both,
                    lock_position: false,
                    opposite: kept[side_idx(side.opposite())],
                    influence: 0.0,
                    scale: MatchScale::Fit,
                };
                let m = match_surfaces(&surf, side, &mirrored(&surf, *axis), side, &opts)
                    .map_err(|e| fail(&patch.id, e))?;
                surf = m.a;
                kept[side_idx(side)] = Some(level);
            }
        }

        let my_pos = position[patch.id.as_str()];
        let mut mine: Vec<&LayoutEdge> = layout
            .edges
            .iter()
            .filter(|e| {
                let other = if e.a == patch.id {
                    Some(e.b.as_str())
                } else if e.b == patch.id {
                    Some(e.a.as_str())
                } else {
                    None
                };
                match other {
                    Some(o) => built.contains_key(o) && position[o] < my_pos,
                    None => false,
                }
            })
            .collect();
        mine.sort_by_key(|e| e.continuity.order());

        for e in mine {
            let (side, other_id, other_side) = if e.a == patch.id {
                (e.side_a, e.b.as_str(), e.side_b)
            } else {
                (e.side_b, e.a.as_str(), e.side_a)
            };
            let mut master = built[other_id].clone();
            if e.partial && e.b == patch.id {
                let f_a = closest_side_point(&master, other_side, side_point(&surf, side, 0.0)).f;
                let f_b = closest_side_point(&master, other_side, side_point(&surf, side, 1.0)).f;
                let (f0, f1) = (f_a.min(f_b), f_a.max(f_b));
                master = side_piece(&master, other_side, f0, f1)
                    .map_err(|err| fail(&patch.id, err))?;
            } else if e.partial {
                return Err(fail(
                    &patch.id,
                    failed_precondition(
                        "a side shared with several patches belongs to the patch built first",
                        format!(
                            "{{\"side\":{}}}",
                            fmt_json_str(&format!("{}:{}", patch.id, side.as_str()))
                        ),
                        Some("give the shared patch a higher role, or declare it earlier"),
                    ),
                ));
            }
            let adjacent = match side {
                PatchSide::U0 | PatchSide::U1 => [PatchSide::V0, PatchSide::V1],
                PatchSide::V0 | PatchSide::V1 => [PatchSide::U0, PatchSide::U1],
            };
            let fixed_ends = adjacent.iter().all(|&adj| kept[side_idx(adj)].is_some());
            let opts = MatchOptions {
                level: e.continuity,
                modify: MatchModify::A,
                lock_position: false,
                opposite: kept[side_idx(side.opposite())],
                influence: 0.0,
                scale: if fixed_ends {
                    MatchScale::Ends
                } else {
                    MatchScale::Fit
                },
            };
            let m = match_surfaces(&surf, side, &master, other_side, &opts)
                .map_err(|err| fail(&patch.id, err))?;
            surf = m.a;
            kept[side_idx(side)] = Some(e.continuity);
        }
        built.insert(patch.id.clone(), surf);
    }

    Ok(BuildLayoutResult {
        surfaces: built,
        fits,
    })
}

/// Convert built layout surfaces into a [`SurfacePatch`] list ready for tessellation.
pub fn layout_patches(
    layout: &ResolvedLayout,
    built: &BTreeMap<String, NurbsSurface>,
) -> Vec<SurfacePatch> {
    let mut out = Vec::new();
    for patch in &layout.spec.patches {
        let Some(surface) = built.get(&patch.id) else {
            continue;
        };
        let corner = layout.spec.corners.iter().find(|c| {
            let cname = c.name.as_deref().unwrap_or("corner");
            patch.id == cname || patch.id.starts_with(&format!("{cname}-"))
        });
        let transition = match patch.role {
            PatchRole::Transition => Some(PatchTransition {
                kind: TransitionKind::Blend,
                continuity: layout
                    .spec
                    .blends
                    .iter()
                    .find(|b| b.name.as_deref() == Some(patch.id.as_str()))
                    .and_then(|b| b.options.continuity)
                    .unwrap_or(TransitionContinuity::G1),
                gap: None,
            }),
            PatchRole::Corner => Some(PatchTransition {
                kind: TransitionKind::Corner,
                continuity: corner
                    .and_then(|c| c.continuity)
                    .unwrap_or(TransitionContinuity::G1),
                gap: None,
            }),
            _ => None,
        };
        out.push(SurfacePatch {
            name: Some(patch.id.clone()),
            surface: surface.clone(),
            trims: patch.trims.clone(),
            imprints: patch.imprints.clone(),
            flip: patch.flip,
            inflections: patch.inflections,
            transition: transition.or(patch.transition),
            support: patch.support.clone(),
        });
    }
    out
}

// ---- check_layout ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct CheckLimits {
    position: f64,
    angle: f64,
    curvature: f64,
    rate: f64,
}

fn fmt_residual_json(r: &EdgeResidual) -> String {
    format!(
        "{{\"gap\":{},\"angle\":{},\"curvature\":{},\"curvatureRatio\":{},\"rate\":{},\"rateRatio\":{},\"samples\":{}}}",
        fmt_json_f64(r.gap),
        fmt_json_f64(r.angle),
        fmt_json_f64(r.curvature),
        fmt_json_f64(r.curvature_ratio),
        fmt_json_f64(r.rate),
        fmt_json_f64(r.rate_ratio),
        r.samples
    )
}

fn fmt_limits_json(l: &CheckLimits) -> String {
    format!(
        "{{\"position\":{},\"angle\":{},\"curvature\":{},\"rate\":{}}}",
        fmt_json_f64(l.position),
        fmt_json_f64(l.angle),
        fmt_json_f64(l.curvature),
        fmt_json_f64(l.rate)
    )
}

/// Control rows a side declaration needs in the direction across it.
fn need(layout: &ResolvedLayout, patch: &LayoutPatch, side: PatchSide) -> usize {
    let decl = patch.sides.get(side);
    let shared_max = layout
        .edges
        .iter()
        .filter(|e| (e.a == patch.id && e.side_a == side) || (e.b == patch.id && e.side_b == side))
        .map(|e| e.continuity.order())
        .max();
    if let Some(order) = shared_max {
        return 1 + order;
    }
    match decl {
        None | Some(LayoutSide::Free) => 1,
        Some(LayoutSide::Feature(_)) => 2,
        Some(LayoutSide::Mirror { continuity, .. }) => {
            1 + continuity.unwrap_or(Continuity::G2).order()
        }
        Some(LayoutSide::To { .. }) => 1,
    }
}

#[inline]
fn angle_deg(a: P3, b: P3) -> f64 {
    atan2(norm3(cross3(a, b)), dot3(a, b)) * DEGREES
}

fn achieved(r: &EdgeResidual, limits: &CheckLimits) -> AchievedContinuity {
    if r.gap > limits.position {
        return AchievedContinuity::None;
    }
    if r.angle > limits.angle {
        return AchievedContinuity::G0;
    }
    if r.curvature_ratio > limits.curvature {
        return AchievedContinuity::G1;
    }
    if r.rate_ratio > limits.rate {
        return AchievedContinuity::G2;
    }
    AchievedContinuity::G3
}

fn polyline_gap(poly: &[P3], p: P3) -> f64 {
    let mut best = f64::INFINITY;
    for i in 1..poly.len() {
        let a = poly[i - 1];
        let ab = sub3(poly[i], a);
        let l2 = dot3(ab, ab);
        let t = if l2 == 0.0 {
            0.0
        } else {
            (dot3(sub3(p, a), ab) / l2).clamp(0.0, 1.0)
        };
        let proj = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
        best = best.min(norm3(sub3(p, proj)));
    }
    best
}

fn highlight_score(s: &NurbsSurface, side: PatchSide, parallel: f64, across: f64) -> f64 {
    let mut values = [0.0_f64; 16];
    for (k, slot) in values.iter_mut().enumerate() {
        let (u, v) = side_parameters(s, side, ((k as f64) + 0.5) / 16.0);
        let Some(c) = surface_curvature(s, u, v) else {
            continue;
        };
        let along = match side {
            PatchSide::U0 | PatchSide::U1 => c.sv,
            PatchSide::V0 | PatchSide::V1 => c.su,
        };
        let (strong, weak) = if c.k1.abs() >= c.k2.abs() {
            (c.k1, c.k2)
        } else {
            (c.k2, c.k1)
        };
        if !(strong.abs() > 0.01) {
            continue;
        }
        let [e_val, f_val, g_val] = c.first;
        let [l_val, m_val, n_val] = c.second;
        let r1 = [-(m_val - weak * f_val), l_val - weak * e_val];
        let r2 = [-(n_val - weak * g_val), m_val - weak * f_val];
        let [a, b] = if r1[0] * r1[0] + r1[1] * r1[1] >= r2[0] * r2[0] + r2[1] * r2[1] {
            r1
        } else {
            r2
        };
        let band = [
            c.su[0] * a + c.sv[0] * b,
            c.su[1] * a + c.sv[1] * b,
            c.su[2] * a + c.sv[2] * b,
        ];
        if !(norm3(band) > 0.0) {
            continue;
        }
        let ang = angle_deg(along, band);
        let theta = ang.min(180.0 - ang);
        let anisotropy = (strong.abs() - weak.abs()) / (strong.abs() + weak.abs());
        *slot = if anisotropy >= 0.2 && theta > parallel && theta < across {
            anisotropy
        } else {
            0.0
        };
    }
    let mut worst = 0.0_f64;
    for k in 0..=(values.len() - 4) {
        let mean = (values[k] + values[k + 1] + values[k + 2] + values[k + 3]) / 4.0;
        worst = worst.max(mean);
    }
    worst
}

/// Audit a resolved layout's plan and (when built) its measured edges, mirror planes, feature
/// lines, fit residuals, highlight-band crossings, and primary corner proportions.
pub fn check_layout(
    layout: &ResolvedLayout,
    lines: &[FeatureLine],
    options: &LayoutCheckOptions,
    state: &LayoutState,
) -> LayoutReport {
    let built = state.built.as_ref();
    let d09 = d09_limits(EdgeClass::Primary);
    let limits = CheckLimits {
        position: options.position.unwrap_or(d09.position),
        angle: options.angle.unwrap_or(d09.angle),
        curvature: options.curvature.unwrap_or(d09.curvature_ratio),
        rate: options.rate.unwrap_or(d09.rate_ratio),
    };
    let transition = options
        .transition_curvature
        .unwrap_or(d09_limits(EdgeClass::Blend).curvature_ratio);
    let feature_tolerance = options.feature_tolerance.unwrap_or(1e-4);
    let parallel = options.highlight.and_then(|h| h.parallel).unwrap_or(10.0);
    let across = options.highlight.and_then(|h| h.across).unwrap_or(60.0);
    let corner_angle = options.corner_angle.unwrap_or(20.0);
    let short_side = options.short_side.unwrap_or(0.05);

    let mut issues: Vec<Issue<LayoutCode>> = Vec::new();
    let by_id: BTreeMap<&str, &LayoutPatch> = layout
        .spec
        .patches
        .iter()
        .map(|p| (p.id.as_str(), p))
        .collect();

    let net_of = |p: &LayoutPatch| -> Option<[usize; 2]> {
        built
            .and_then(|m| m.get(&p.id))
            .or(p.surface.as_ref())
            .map(|s| [s.nu, s.nv])
            .or(p.net)
    };
    let degree_of = |p: &LayoutPatch| -> Option<[usize; 2]> {
        built
            .and_then(|m| m.get(&p.id))
            .or(p.surface.as_ref())
            .map(|s| [s.degree_u, s.degree_v])
            .or(p.degree)
    };

    for patch in &layout.spec.patches {
        let Some(net) = net_of(patch) else {
            continue;
        };
        for (d, lo, hi, dir_name) in [
            (0usize, PatchSide::U0, PatchSide::U1, "u"),
            (1usize, PatchSide::V0, PatchSide::V1, "v"),
        ] {
            let required = need(layout, patch, lo) + need(layout, patch, hi);
            if net[d] < required {
                issues.push(Issue {
                    code: LayoutCode::LayoutRows,
                    severity: Severity::Warn,
                    detail_json: format!(
                        "{{\"subject\":{},\"direction\":{},\"rows\":{},\"required\":{},\"hint\":\"add spans or raise the degree across the matched sides\"}}",
                        fmt_json_str(&patch.id),
                        fmt_json_str(dir_name),
                        net[d],
                        required
                    ),
                });
            }
        }
        if patch.role == PatchRole::Primary && (net[0] > 8 || net[1] > 8) {
            issues.push(Issue {
                code: LayoutCode::LayoutNet,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"net\":[{},{}],\"limit\":8,\"rule\":\"a primary has at most 8 control points per direction\"}}",
                    fmt_json_str(&patch.id),
                    net[0],
                    net[1]
                ),
            });
        }
        let has_surface = built.and_then(|m| m.get(&patch.id)).is_some() || patch.surface.is_some();
        if has_surface {
            if let Some(planned) = patch.net {
                if planned[0] != net[0] || planned[1] != net[1] {
                    issues.push(Issue {
                        code: LayoutCode::LayoutNet,
                        severity: Severity::Warn,
                        detail_json: format!(
                            "{{\"subject\":{},\"net\":[{},{}],\"planned\":[{},{}]}}",
                            fmt_json_str(&patch.id),
                            net[0],
                            net[1],
                            planned[0],
                            planned[1]
                        ),
                    });
                }
            }
        }
    }

    for e in &layout.edges {
        let a = by_id[e.a.as_str()];
        let b = by_id[e.b.as_str()];
        let (Some(da), Some(db)) = (degree_of(a), degree_of(b)) else {
            continue;
        };
        let along = |d: [usize; 2], side: PatchSide| -> usize {
            match side {
                PatchSide::U0 | PatchSide::U1 => d[1],
                PatchSide::V0 | PatchSide::V1 => d[0],
            }
        };
        let deg_a = along(da, e.side_a);
        let deg_b = along(db, e.side_b);
        if deg_a != deg_b {
            let subject = format!("{}:{}|{}:{}", e.a, e.side_a.as_str(), e.b, e.side_b.as_str());
            issues.push(Issue {
                code: LayoutCode::LayoutDegree,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"degrees\":[{},{}],\"rule\":\"matched sides have the same degree along the edge\"}}",
                    fmt_json_str(&subject),
                    deg_a,
                    deg_b
                ),
            });
        }
    }

    let mut placed: BTreeSet<&str> = BTreeSet::new();
    for patch in &layout.spec.patches {
        for (_, decl) in patch.sides.iter() {
            if let Some(feat) = feature_of(Some(decl)) {
                placed.insert(feat);
            }
        }
    }
    for name in &layout.spec.feature_lines {
        if !placed.contains(name.as_str()) {
            issues.push(Issue {
                code: LayoutCode::LayoutFeatureUnplaced,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"reason\":\"no patch side lies on the line\"}}",
                    fmt_json_str(name)
                ),
            });
        }
    }

    let Some(built) = built else {
        issues.push(Issue {
            code: LayoutCode::LayoutUnbuilt,
            severity: Severity::Warn,
            detail_json: format!(
                "{{\"subject\":{},\"reason\":\"the layout is not built: only its plan was checked\",\"hint\":\"build it with m.surface({{ layout }})\"}}",
                fmt_json_str(&layout.name)
            ),
        });
        let pass = !issues.iter().any(|i| i.severity != Severity::Info);
        return LayoutReport { pass, issues };
    };

    for patch in &layout.spec.patches {
        if !built.contains_key(&patch.id) && patch.role != PatchRole::Corner {
            issues.push(Issue {
                code: LayoutCode::LayoutUnbuilt,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"reason\":\"the patch has no surface or fit points: its sides were not measured\"}}",
                    fmt_json_str(&patch.id)
                ),
            });
        }
    }

    // A2: every listed feature line lies on declared sides end to end.
    for name in &layout.spec.feature_lines {
        let Some(line) = lines.iter().find(|l| l.name == *name) else {
            continue;
        };
        let mut side_polys: Vec<Vec<P3>> = Vec::new();
        for patch in &layout.spec.patches {
            let Some(s) = built.get(&patch.id) else {
                continue;
            };
            for side in PATCH_SIDES {
                if feature_of(patch.sides.get(side)) == Some(name.as_str()) {
                    let poly: Vec<P3> = (0..=64)
                        .map(|k| side_point(s, side, (k as f64) / 64.0))
                        .collect();
                    side_polys.push(poly);
                }
            }
        }
        if side_polys.is_empty() {
            continue;
        }
        let (t0, t1) = domain(&line.curve);
        let mut worst = 0.0_f64;
        let mut at = [0.0; 3];
        for k in 0..=64 {
            let p = curve_point(&line.curve, t0 + ((t1 - t0) * (k as f64)) / 64.0);
            let d = side_polys
                .iter()
                .map(|poly| polyline_gap(poly, p))
                .fold(f64::INFINITY, f64::min);
            if d > worst {
                worst = d;
                at = p;
            }
        }
        if worst > feature_tolerance {
            issues.push(Issue {
                code: LayoutCode::LayoutFeatureUnplaced,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"reason\":\"part of the line lies on no declared side\",\"distance\":{},\"point\":{},\"tolerance\":{}}}",
                    fmt_json_str(name),
                    fmt_json_f64(worst),
                    fmt_json_slice(&at),
                    fmt_json_f64(feature_tolerance)
                ),
            });
        }
    }

    // A1: fitted patch against its points.
    if let Some(fits) = &state.fits {
        for (id, fit) in fits {
            let tolerance = options
                .fit_tolerance
                .or(fit.max_error)
                .unwrap_or(1e-3);
            if !fit.converged || fit.max > tolerance {
                issues.push(Issue {
                    code: LayoutCode::LayoutFit,
                    severity: Severity::Warn,
                    detail_json: format!(
                        "{{\"subject\":{},\"max\":{},\"rms\":{},\"converged\":{},\"tolerance\":{},\"hint\":\"the fit leaves its points: lower the fairing, add spans, or loosen the fixed boundaries\"}}",
                        fmt_json_str(id),
                        fmt_json_f64(fit.max),
                        fmt_json_f64(fit.rms),
                        fit.converged,
                        fmt_json_f64(tolerance)
                    ),
                });
            }
        }
    }

    // Shared edge continuity.
    for e in &layout.edges {
        let (Some(a_surf), Some(b_surf)) = (built.get(&e.a), built.get(&e.b)) else {
            continue;
        };
        let (x, sx, y, sy) = if e.partial {
            (b_surf, e.side_b, a_surf, e.side_a)
        } else {
            (a_surf, e.side_a, b_surf, e.side_b)
        };
        let Ok(r) = measure_edge(x, sx, y, sy, None) else {
            continue;
        };
        let is_transition = by_id.get(e.a.as_str()).map(|p| p.role) == Some(PatchRole::Transition)
            || by_id.get(e.b.as_str()).map(|p| p.role) == Some(PatchRole::Transition);
        let l = CheckLimits {
            curvature: if is_transition {
                transition
            } else {
                limits.curvature
            },
            ..limits
        };
        let got = achieved(&r, &l);
        if got.order() < e.continuity.order() as i32 {
            let subject = format!("{}:{}|{}:{}", e.a, e.side_a.as_str(), e.b, e.side_b.as_str());
            issues.push(Issue {
                code: LayoutCode::LayoutContinuity,
                severity: Severity::Warn,
                detail_json: format!(
                    "{{\"subject\":{},\"required\":{},\"achieved\":{},\"residual\":{},\"limits\":{}}}",
                    fmt_json_str(&subject),
                    fmt_json_str(e.continuity.as_str()),
                    fmt_json_str(got.as_str()),
                    fmt_residual_json(&r),
                    fmt_limits_json(&l)
                ),
            });
        }
    }

    // Corner spokes (G1 by design).
    if let Some(corners) = &state.corners {
        let corner_limits = CheckLimits {
            curvature: transition,
            ..limits
        };
        for (name, quads) in corners {
            let n = quads.len();
            if n == 0 {
                continue;
            }
            for (k, q) in quads.iter().enumerate() {
                let next = &quads[(k + 1) % n];
                let Ok(r) = measure_edge(q, PatchSide::U0, next, PatchSide::V0, None) else {
                    continue;
                };
                let got = achieved(&r, &corner_limits);
                if got.order() < Continuity::G1.order() as i32 {
                    let subject = format!("{name}-{k}:u0|{name}-{}:v0", (k + 1) % n);
                    issues.push(Issue {
                        code: LayoutCode::LayoutContinuity,
                        severity: Severity::Warn,
                        detail_json: format!(
                            "{{\"subject\":{},\"required\":\"G1\",\"achieved\":{},\"residual\":{}}}",
                            fmt_json_str(&subject),
                            fmt_json_str(got.as_str()),
                            fmt_residual_json(&r)
                        ),
                    });
                }
            }
        }
    }

    // Per-patch mirror, feature-side, highlight, and primary corner checks.
    for patch in &layout.spec.patches {
        let Some(s) = built.get(&patch.id) else {
            continue;
        };
        for side in PATCH_SIDES {
            let decl = patch.sides.get(side);
            if let Some(LayoutSide::Mirror { axis, continuity }) = decl {
                let level = continuity.unwrap_or(Continuity::G2);
                if let Ok(r) = measure_edge(s, side, &mirrored(s, *axis), side, None) {
                    let got = achieved(&r, &limits);
                    if got.order() < level.order() as i32 {
                        let subject = format!("{}:{}", patch.id, side.as_str());
                        issues.push(Issue {
                            code: LayoutCode::LayoutContinuity,
                            severity: Severity::Warn,
                            detail_json: format!(
                                "{{\"subject\":{},\"required\":{},\"achieved\":{},\"mirror\":{},\"residual\":{}}}",
                                fmt_json_str(&subject),
                                fmt_json_str(level.as_str()),
                                fmt_json_str(got.as_str()),
                                fmt_json_str(axis.as_str()),
                                fmt_residual_json(&r)
                            ),
                        });
                    }
                }
            }

            let feature_name = feature_of(decl);
            if let Some(fname) = feature_name {
                if let Some(line) = lines.iter().find(|l| l.name == fname) {
                    let (t0, t1) = domain(&line.curve);
                    let poly: Vec<P3> = (0..=512)
                        .map(|k| curve_point(&line.curve, t0 + ((t1 - t0) * (k as f64)) / 512.0))
                        .collect();
                    let mut worst = 0.0_f64;
                    for k in 0..=16 {
                        worst = worst.max(polyline_gap(&poly, side_point(s, side, (k as f64) / 16.0)));
                    }
                    if worst > feature_tolerance {
                        let side_str = format!("{}:{}", patch.id, side.as_str());
                        issues.push(Issue {
                            code: LayoutCode::LayoutFeatureUnplaced,
                            severity: Severity::Warn,
                            detail_json: format!(
                                "{{\"subject\":{},\"reason\":\"the declared side is off the line\",\"side\":{},\"distance\":{},\"tolerance\":{}}}",
                                fmt_json_str(fname),
                                fmt_json_str(&side_str),
                                fmt_json_f64(worst),
                                fmt_json_f64(feature_tolerance)
                            ),
                        });
                    }
                }
            }

            let invisible = layout.edges.iter().any(|e| {
                e.continuity.order() >= 1
                    && ((e.a == patch.id && e.side_a == side)
                        || (e.b == patch.id && e.side_b == side))
            });
            if invisible && feature_name.is_none() && patch.role != PatchRole::Transition {
                let score = highlight_score(s, side, parallel, across);
                if score > 0.5 {
                    let subject = format!("{}:{}", patch.id, side.as_str());
                    issues.push(Issue {
                        code: LayoutCode::LayoutHighlight,
                        severity: Severity::Warn,
                        detail_json: format!(
                            "{{\"subject\":{},\"score\":{},\"band\":[{},{}],\"hint\":\"run the boundary along the highlight band or across it, not diagonally\"}}",
                            fmt_json_str(&subject),
                            fmt_json_f64(score),
                            fmt_json_f64(parallel),
                            fmt_json_f64(across)
                        ),
                    });
                }
            }
        }

        if patch.role == PatchRole::Primary {
            let side_len = |side: PatchSide| -> f64 {
                let mut l = 0.0;
                let mut q = side_point(s, side, 0.0);
                for k in 1..=32 {
                    let r = side_point(s, side, (k as f64) / 32.0);
                    l += norm3(sub3(r, q));
                    q = r;
                }
                l
            };
            for (x, y) in [
                (PatchSide::U0, PatchSide::U1),
                (PatchSide::U1, PatchSide::U0),
                (PatchSide::V0, PatchSide::V1),
                (PatchSide::V1, PatchSide::V0),
            ] {
                let lx = side_len(x);
                let ly = side_len(y);
                if lx < short_side * ly {
                    issues.push(Issue {
                        code: LayoutCode::LayoutDegenerateCorner,
                        severity: Severity::Warn,
                        detail_json: format!(
                            "{{\"subject\":{},\"side\":{},\"length\":{},\"opposite\":{},\"ratio\":{},\"limit\":{},\"hint\":\"a primary is four-sided with sides of comparable length: extend and trim, or split into quads\"}}",
                            fmt_json_str(&patch.id),
                            fmt_json_str(x.as_str()),
                            fmt_json_f64(lx),
                            fmt_json_f64(ly),
                            fmt_json_f64(lx / ly),
                            fmt_json_f64(short_side)
                        ),
                    });
                }
            }
            let ((u0, u1), (v0, v1)) = surface_domain(s);
            let size = s
                .points
                .iter()
                .map(|&p| norm3(p))
                .fold(0.0_f64, f64::max)
                .max(1.0);
            let tiny = |w: P3| norm3(w) <= 1e-9 * size;
            for (u, v) in [(u0, v0), (u1, v0), (u0, v1), (u1, v1)] {
                let c = surface_curvature(s, u, v);
                let at = surface_point(s, u, v);
                let (bad, ang_opt) = match c {
                    None => (true, None),
                    Some(curv) => {
                        let ang = angle_deg(curv.su, curv.sv);
                        let is_bad = tiny(curv.su)
                            || tiny(curv.sv)
                            || ang < corner_angle
                            || ang > 180.0 - corner_angle;
                        (is_bad, Some(ang))
                    }
                };
                if bad {
                    let ang_kv = match ang_opt {
                        Some(a) => format!(",\"angle\":{}", fmt_json_f64(a)),
                        None => String::new(),
                    };
                    issues.push(Issue {
                        code: LayoutCode::LayoutDegenerateCorner,
                        severity: Severity::Warn,
                        detail_json: format!(
                            "{{\"subject\":{},\"corner\":[{},{}],\"point\":{}{},\"hint\":\"collapsed or folded corners pinch the highlight: extend and trim, or split into quads\"}}",
                            fmt_json_str(&patch.id),
                            fmt_json_f64(u),
                            fmt_json_f64(v),
                            fmt_json_slice(&at),
                            ang_kv
                        ),
                    });
                }
            }
        }
    }

    let pass = !issues.iter().any(|i| i.severity != Severity::Info);
    LayoutReport { pass, issues }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::freeform::quality_edge::isoparm;

    fn quintic_patch(
        x0: f64,
        x1: f64,
        y0: f64,
        y1: f64,
        f: impl Fn(f64, f64) -> f64,
    ) -> NurbsSurface {
        let mut rows = Vec::with_capacity(12);
        for i in 0..12 {
            let mut row = Vec::with_capacity(12);
            let x = x0 + ((x1 - x0) * (i as f64)) / 11.0;
            for j in 0..12 {
                let y = y0 + ((y1 - y0) * (j as f64)) / 11.0;
                row.push([x, y, f(x, y)]);
            }
            rows.push(row);
        }
        fit_surface(
            &rows,
            &FitSurfaceOptions {
                degree: Some([5, 5]),
                net: FitNet::Fixed([6, 6]),
                max_error: None,
                max_net: None,
                fair: None,
                boundaries: FitBoundaries::default(),
                parametrization: None,
                parameters: None,
            },
        )
        .expect("quintic_patch")
        .surface
    }

    fn roof_fn(x: f64, y: f64) -> f64 {
        0.1 * (1.2 * x).sin() + 0.05 * y * y
    }

    fn side_fn(x: f64, y: f64) -> f64 {
        0.13 + 0.06 * (1.5 * x).cos() - 0.02 * y
    }

    #[test]
    fn resolves_builds_and_checks_multi_patch_grid_with_shared_mirror_and_free_sides() {
        let mut p_roof = LayoutPatch::new("P", PatchRole::Primary);
        p_roof.degree = Some([5, 5]);
        p_roof.net = Some([6, 6]);
        p_roof.surface = Some(quintic_patch(0.0, 1.0, 0.0, 1.0, roof_fn));
        p_roof.sides.v0 = Some(LayoutSide::mirror(MirrorAxis::Y, Some(Continuity::G2)));
        p_roof.sides.u0 = Some(LayoutSide::free());

        let mut s_side = LayoutPatch::new("S", PatchRole::Secondary);
        s_side.degree = Some([5, 5]);
        s_side.net = Some([6, 6]);
        s_side.surface = Some(quintic_patch(1.02, 2.0, 0.0, 1.0, side_fn));
        s_side.sides.u0 = Some(LayoutSide::to_one(
            SideRef::new("P", PatchSide::U1),
            Continuity::G2,
        ));
        s_side.sides.u1 = Some(LayoutSide::free());
        s_side.sides.v0 = Some(LayoutSide::free());
        s_side.sides.v1 = Some(LayoutSide::free());

        // Secondary declared before primary: role order still builds P first.
        let spec = PatchLayoutSpec {
            name: Some("two-patch".into()),
            patches: vec![s_side, p_roof],
            feature_lines: Vec::new(),
            blends: Vec::new(),
            corners: Vec::new(),
        };
        let resolved = resolve_layout(&spec).expect("resolve valid layout");
        assert_eq!(resolved.name, "two-patch");
        assert_eq!(resolved.edges.len(), 1);
        assert_eq!(resolved.edges[0].a, "S");
        assert_eq!(resolved.edges[0].b, "P");

        // Before building, check_layout reports layout-unbuilt only.
        let plan_report = check_layout(&resolved, &[], &LayoutCheckOptions::default(), &LayoutState::default());
        assert!(!plan_report.pass);
        assert_eq!(
            plan_report.issues.iter().map(|i| i.code).collect::<Vec<_>>(),
            vec![LayoutCode::LayoutUnbuilt]
        );

        // Build in role order and verify matching quality.
        let built = build_layout(&resolved).expect("build layout");
        assert_eq!(built.surfaces.len(), 2);
        let patches = layout_patches(&resolved, &built.surfaces);
        assert_eq!(
            patches
                .iter()
                .map(|p| p.name.as_deref().unwrap_or(""))
                .collect::<Vec<_>>(),
            vec!["S", "P"]
        );

        let edge_res = measure_edge(
            &built.surfaces["S"],
            PatchSide::U0,
            &built.surfaces["P"],
            PatchSide::U1,
            None,
        )
        .expect("measure matched edge");
        assert!(edge_res.gap <= 1e-5);
        assert!(edge_res.angle <= 0.1);
        assert!(edge_res.curvature_ratio <= 0.02);

        // Built layout passes check_layout cleanly (no warnings).
        let state = LayoutState {
            built: Some(built.surfaces),
            fits: Some(built.fits),
            corners: None,
        };
        let report = check_layout(&resolved, &[], &LayoutCheckOptions::default(), &state);
        assert!(
            report.pass,
            "unexpected layout issues: {:?}",
            report.issues
        );
    }

    #[test]
    fn builds_partial_shared_edge_and_fitted_patch_and_feature_line_check() {
        // Master primary P covers y in [0, 1], split into two secondary patches Q0 [0, 0.5] and Q1 [0.5, 1].
        let master_surf = quintic_patch(0.0, 1.0, 0.0, 1.0, |x, y| 0.05 * x * x + 0.02 * y);
        let feature_curve = isoparm(&master_surf, SurfaceDirection::V, 0.0);

        let mut p = LayoutPatch::new("P", PatchRole::Primary);
        p.degree = Some([5, 5]);
        p.net = Some([6, 6]);
        p.surface = Some(master_surf);
        p.sides.u0 = Some(LayoutSide::feature("crest"));
        p.sides.u1 = Some(LayoutSide::to_many(
            vec![
                SideRef::new("Q0", PatchSide::U0),
                SideRef::new("Q1", PatchSide::U0),
            ],
            Continuity::G1,
        ));

        let mut q0 = LayoutPatch::new("Q0", PatchRole::Secondary);
        q0.degree = Some([5, 5]);
        q0.net = Some([6, 6]);
        q0.surface = Some(quintic_patch(1.0, 2.0, 0.0, 0.5, |x, y| 0.05 * x * x + 0.02 * y + 0.01));

        // Fit Q1 from a point grid.
        let mut grid_q1 = Vec::with_capacity(10);
        for i in 0..10 {
            let mut row = Vec::with_capacity(10);
            let x = 1.0 + (i as f64) / 9.0;
            for j in 0..10 {
                let y = 0.5 + 0.5 * (j as f64) / 9.0;
                row.push([x, y, 0.05 * x * x + 0.02 * y + 0.01]);
            }
            grid_q1.push(row);
        }
        let mut q1 = LayoutPatch::new("Q1", PatchRole::Secondary);
        q1.degree = Some([5, 5]);
        q1.net = Some([6, 6]);
        q1.fit = Some(LayoutFitSpec {
            points: grid_q1,
            max_error: Some(1e-3),
            ..Default::default()
        });

        let spec = PatchLayoutSpec {
            name: Some("split-grid".into()),
            patches: vec![p, q0, q1],
            feature_lines: vec!["crest".into()],
            blends: Vec::new(),
            corners: Vec::new(),
        };
        let resolved = resolve_layout(&spec).expect("resolve split grid");
        assert_eq!(resolved.edges.len(), 2);
        assert!(resolved.edges.iter().all(|e| e.partial));

        let built = build_layout(&resolved).expect("build split grid");
        assert!(built.fits.contains_key("Q1"));
        assert!(built.fits["Q1"].converged);

        let lines = vec![FeatureLine {
            name: "crest".into(),
            curve: feature_curve,
            continuity: None,
            inflections: None,
        }];
        let state = LayoutState {
            built: Some(built.surfaces),
            fits: Some(built.fits),
            corners: None,
        };
        let report = check_layout(&resolved, &lines, &LayoutCheckOptions::default(), &state);
        assert!(report.pass, "expected pass, got {:?}", report.issues);
    }

    #[test]
    fn rejects_invalid_layout_structures_and_reports_inconsistent_plan_codes() {
        // 1. Structural rejections in resolve_layout
        assert_eq!(
            resolve_layout(&PatchLayoutSpec::default()).unwrap_err().code,
            "model-invalid-argument"
        );

        // Unknown target patch
        let mut bad_ref = LayoutPatch::new("a", PatchRole::Primary);
        bad_ref.sides.u1 = Some(LayoutSide::to_one(
            SideRef::new("missing", PatchSide::U0),
            Continuity::G2,
        ));
        assert_eq!(
            resolve_layout(&PatchLayoutSpec {
                patches: vec![bad_ref, LayoutPatch::new("b", PatchRole::Primary)],
                ..Default::default()
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );

        // Duplicate declaration on both sides
        let mut dup_a = LayoutPatch::new("a", PatchRole::Primary);
        dup_a.sides.u1 = Some(LayoutSide::to_one(
            SideRef::new("b", PatchSide::U0),
            Continuity::G2,
        ));
        let mut dup_b = LayoutPatch::new("b", PatchRole::Primary);
        dup_b.sides.u0 = Some(LayoutSide::to_one(
            SideRef::new("a", PatchSide::U1),
            Continuity::G2,
        ));
        assert_eq!(
            resolve_layout(&PatchLayoutSpec {
                patches: vec![dup_a, dup_b],
                ..Default::default()
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );

        // Unlisted feature line
        let mut bad_feat = LayoutPatch::new("a", PatchRole::Primary);
        bad_feat.sides.u0 = Some(LayoutSide::feature("unlisted"));
        assert_eq!(
            resolve_layout(&PatchLayoutSpec {
                patches: vec![bad_feat],
                ..Default::default()
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );

        // 2. Plan audit inconsistencies: layout-rows, layout-net, layout-degree, layout-feature-unplaced, layout-unbuilt
        let mut p1 = LayoutPatch::new("P1", PatchRole::Primary);
        p1.degree = Some([5, 5]);
        p1.net = Some([9, 6]); // > 8 primary limit -> layout-net
        p1.sides.u1 = Some(LayoutSide::to_one(
            SideRef::new("P2", PatchSide::U0),
            Continuity::G2,
        ));

        let mut p2 = LayoutPatch::new("P2", PatchRole::Primary);
        p2.degree = Some([5, 3]); // degree 3 != 5 along u0 -> layout-degree
        p2.net = Some([4, 4]); // u0 needs G2 (3 rows) + u1 feature (2 rows) = 5 > 4 -> layout-rows
        p2.sides.u1 = Some(LayoutSide::feature("seam"));

        let spec = PatchLayoutSpec {
            name: Some("inconsistent".into()),
            patches: vec![p1, p2],
            feature_lines: vec!["seam".into(), "orphan".into()],
            blends: Vec::new(),
            corners: Vec::new(),
        };
        let resolved = resolve_layout(&spec).expect("structurally valid");
        let report = check_layout(
            &resolved,
            &[],
            &LayoutCheckOptions::default(),
            &LayoutState::default(),
        );
        assert!(!report.pass);
        let codes: Vec<LayoutCode> = report.issues.iter().map(|i| i.code).collect();
        assert!(codes.contains(&LayoutCode::LayoutNet));
        assert!(codes.contains(&LayoutCode::LayoutRows));
        assert!(codes.contains(&LayoutCode::LayoutDegree));
        assert!(codes.contains(&LayoutCode::LayoutFeatureUnplaced));
        assert!(codes.contains(&LayoutCode::LayoutUnbuilt));

        // 3. Built primary degenerate wedge check
        let wedge = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 0.01, 0.0],
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let mut pw = LayoutPatch::new("W", PatchRole::Primary);
        pw.surface = Some(wedge.clone());
        let w_res = resolve_layout(&PatchLayoutSpec {
            patches: vec![pw],
            ..Default::default()
        })
        .expect("resolve wedge");
        let mut built_map = BTreeMap::new();
        built_map.insert("W".to_string(), wedge);
        let w_report = check_layout(
            &w_res,
            &[],
            &LayoutCheckOptions::default(),
            &LayoutState {
                built: Some(built_map),
                fits: None,
                corners: None,
            },
        );
        assert!(!w_report.pass);
        assert!(w_report
            .issues
            .iter()
            .any(|i| i.code == LayoutCode::LayoutDegenerateCorner));
    }

    #[test]
    fn side_ref_parses_and_formats_roundtrip() {
        let r = SideRef::parse("P02:u1").expect("parse");
        assert_eq!(r, SideRef::new("P02", PatchSide::U1));
        assert_eq!(r.format(), "P02:u1");
        assert!(SideRef::parse(":u0").is_none());
        assert!(SideRef::parse("P02:w0").is_none());
        assert!(SideRef::parse("P02").is_none());
    }

    #[test]
    fn check_layout_detects_mirror_and_shared_edge_continuity_failures_and_corner_spokes() {
        // An un-matched sloped patch with a mirror declaration fails G1/G2 continuity on its mirror side.
        let sloped = quintic_patch(0.0, 1.0, 0.0, 1.0, |x, y| -0.3 - 0.04 * y + 0.1 * x * x);
        let mut pm = LayoutPatch::new("M", PatchRole::Primary);
        pm.degree = Some([5, 5]);
        pm.net = Some([6, 6]);
        pm.surface = Some(sloped.clone());
        pm.sides.v0 = Some(LayoutSide::mirror(MirrorAxis::Y, Some(Continuity::G2)));

        let spec = PatchLayoutSpec {
            name: Some("mirror-fail".into()),
            patches: vec![pm],
            ..Default::default()
        };
        let resolved = resolve_layout(&spec).expect("resolve");
        let mut built_map = BTreeMap::new();
        built_map.insert("M".to_string(), sloped);
        let report = check_layout(
            &resolved,
            &[],
            &LayoutCheckOptions::default(),
            &LayoutState {
                built: Some(built_map),
                fits: None,
                corners: None,
            },
        );
        assert!(!report.pass);
        assert!(report
            .issues
            .iter()
            .any(|i| i.code == LayoutCode::LayoutContinuity && i.detail_json.contains("\"mirror\":\"y\"")));

        // Building the layout fixes the mirror side so check_layout passes.
        let built = build_layout(&resolved).expect("build mirror");
        let ok_report = check_layout(
            &resolved,
            &[],
            &LayoutCheckOptions::default(),
            &LayoutState {
                built: Some(built.surfaces),
                fits: Some(built.fits),
                corners: None,
            },
        );
        assert!(ok_report.pass, "expected pass after build_layout, got {:?}", ok_report.issues);

        // Corner spoke check passes for a clean 3-way setback corner from resolve_blends.
        let l = 0.1;
        let o = [0.0, 0.0, 0.0];
        let quad = |a: P3, b: P3, c: P3, d: P3| NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![a, b, c, d],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let mk = |name: &str, surface: NurbsSurface| SurfacePatch {
            name: Some(name.into()),
            surface,
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        };
        let faces = vec![
            mk("x0", quad(o, [0.0, l, 0.0], [0.0, 0.0, l], [0.0, l, l])),
            mk("y0", quad(o, [0.0, 0.0, l], [l, 0.0, 0.0], [l, 0.0, l])),
            mk("z0", quad(o, [l, 0.0, 0.0], [0.0, l, 0.0], [l, l, 0.0])),
        ];
        let blends = vec![
            SurfaceBlend {
                between: ["x0".into(), "y0".into()],
                name: Some("b0".into()),
                options: super::super::blend::BlendOptions::constant(0.01),
            },
            SurfaceBlend {
                between: ["y0".into(), "z0".into()],
                name: Some("b1".into()),
                options: super::super::blend::BlendOptions::constant(0.01),
            },
            SurfaceBlend {
                between: ["z0".into(), "x0".into()],
                name: Some("b2".into()),
                options: super::super::blend::BlendOptions::constant(0.01),
            },
        ];
        let corners = vec![SurfaceCorner {
            blends: vec!["b0".into(), "b1".into(), "b2".into()],
            setback: 0.005,
            continuity: Some(TransitionContinuity::G1),
            name: Some("tip".into()),
        }];
        let res = super::super::blend::resolve_blends(&faces, &blends, &corners).expect("corner");
        let corner_quads: Vec<NurbsSurface> = res
            .patches
            .iter()
            .filter(|p| p.transition.map(|t| t.kind) == Some(TransitionKind::Corner))
            .map(|p| p.surface.clone())
            .collect();
        assert_eq!(corner_quads.len(), 3);
        let mut corner_map = BTreeMap::new();
        corner_map.insert("tip".to_string(), corner_quads);
        let c_spec = PatchLayoutSpec {
            name: Some("corner-spokes".into()),
            patches: vec![LayoutPatch::new("tip", PatchRole::Corner)],
            ..Default::default()
        };
        let c_res = resolve_layout(&c_spec).expect("resolve corner spec");
        let c_report = check_layout(
            &c_res,
            &[],
            &LayoutCheckOptions::default(),
            &LayoutState {
                built: Some(BTreeMap::new()),
                fits: None,
                corners: Some(corner_map),
            },
        );
        assert!(c_report.pass, "expected clean corner spokes, got {:?}", c_report.issues);
    }
}
