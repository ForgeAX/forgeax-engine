//! Rolling-ball surface fillets, G1/G2 blends, trim curve generation, and N-way setback
//! corner resolution, matching `packages/modeling/src/blend.ts`.

use std::collections::BTreeSet;
use std::f64::consts::PI;

use crate::dmath::{atan2, cos, sin};
use crate::nurbs::algebra::{frame_surface, side_point, surface_reverse, surface_split};
use crate::nurbs::basis::{check_surface, surface_domain};
use crate::nurbs::construct::{approximate, fit_knots};
use crate::nurbs::eval::{
    normal_curvature, surface_closest, surface_curvature, surface_derivatives, surface_point,
};
use crate::nurbs::types::ApproximateOptions;
use crate::ops::packet::OpDiagnosticMsg;

use super::fill::{fill_n, FillBoundary, FillEdgeKind, FillOptions};
use super::quality_edge::{curve_fairness, isoparm, FairnessOptions, FeatureLine};
use super::types::{
    cross3, dot3, failed_precondition, fmt_json_f64, fmt_json_str, invalid_arg, norm3, sub3, unit3,
    with_detail_kv, BevelError, DomainRegion, DomainRegionKind, NurbsCurve, NurbsSurface,
    PatchInflections, PatchSide, PatchTransition, Point2, Shape2, SurfaceDirection, SurfacePatch,
    TransitionContinuity, TransitionKind, P3, PATCH_SIDES,
};

const DEGREES: f64 = 180.0 / PI;
/// How far a trim outline reaches past the domain's sides (normalized), so the side lies
/// strictly inside it.
const TRIM_OVERSHOOT: f64 = 1e-3;
/// How far (normalized) a contact may extrapolate past an end of its patch's side, inside
/// the trim overshoot.
const CONTACT_OVERSHOOT: f64 = TRIM_OVERSHOOT / 2.0;

/// Rolling-ball radius specification: constant across the shared edge, or `[t, radius]`
/// stations along `a`'s side (`t` non-decreasing in `[0, 1]`, linear between positive stations;
/// leading/trailing zero stations ease out with a C2 cubic step).
#[derive(Debug, Clone, PartialEq)]
pub enum BlendRadius {
    Constant(f64),
    Variable(Vec<[f64; 2]>),
}

impl From<f64> for BlendRadius {
    fn from(r: f64) -> Self {
        Self::Constant(r)
    }
}

impl From<Vec<[f64; 2]>> for BlendRadius {
    fn from(stations: Vec<[f64; 2]>) -> Self {
        Self::Variable(stations)
    }
}

/// Options for [`blend_surfaces`].
#[derive(Debug, Clone, PartialEq)]
pub struct BlendOptions {
    /// Ball radius in meters: constant or `[t, radius]` stations along `a`'s side.
    pub radius: BlendRadius,
    /// `G1` (default) or `G2` at both contact curves.
    pub continuity: Option<TransitionContinuity>,
    /// Shared sides; default found by matching side points.
    pub sides: Option<[PatchSide; 2]>,
    /// Stations across the blended range (default `17`, `4..=129`).
    pub stations: Option<usize>,
    /// Control points of the blend along the blended range. When `None`, adapts (`8, 12, 16, ...`)
    /// until `gap <= tolerance / 2`, keeping the last fair fit within `10 * tolerance` if
    /// raising control points would ripple the band.
    pub control_points: Option<usize>,
    /// Distance within which the two sides coincide (default `1e-5` m); half bounds the adaptive `gap`.
    pub tolerance: Option<f64>,
}

impl BlendOptions {
    /// Construct options for a constant-radius G1 blend with default settings.
    pub fn constant(radius: f64) -> Self {
        Self {
            radius: BlendRadius::Constant(radius),
            continuity: None,
            sides: None,
            stations: None,
            control_points: None,
            tolerance: None,
        }
    }

    /// Construct options for a variable-radius G1 blend with default settings.
    pub fn variable(stations: Vec<[f64; 2]>) -> Self {
        Self {
            radius: BlendRadius::Variable(stations),
            continuity: None,
            sides: None,
            stations: None,
            control_points: None,
            tolerance: None,
        }
    }
}

/// Output of [`blend_surfaces`]: trim outlines in each patch's normalized domain and the blend surface.
#[derive(Debug, Clone, PartialEq)]
pub struct BlendResult {
    /// Region of `a` replaced by the blend in normalized domain `[0, 1] x [0, 1]` (CCW).
    pub trim_a: Vec<Point2>,
    /// Region of `b` replaced by the blend in normalized domain `[0, 1] x [0, 1]` (CCW).
    pub trim_b: Vec<Point2>,
    /// Blend surface: `u` along the edge over the blended range, `v` from contact on `a` (`v0`)
    /// to contact on `b` (`v1`); a run-out end collapses to one point.
    pub blend: NurbsSurface,
    /// Contact curve distance from the crease `[min, max]` over the stations (`0` with a run-out).
    pub setback: [f64; 2],
    /// Largest distance of the blend's contact sides from the trim edges on `a` and `b` (257 samples each).
    pub gap: f64,
    pub sides: [PatchSide; 2],
}

/// A fillet between two named patches in a patch list (`resolve_blends`).
#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceBlend {
    /// Unique names (`SurfacePatch.name`) of the two patches.
    pub between: [String; 2],
    /// Patch name of the blend (default `"blend"`).
    pub name: Option<String>,
    pub options: BlendOptions,
}

/// A setback corner where `n >= 3` named constant-radius blends meet at one vertex.
#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceCorner {
    /// Unique `SurfaceBlend.name` values of the blends meeting at the vertex.
    pub blends: Vec<String>,
    /// Distance the blends stop short of where their contacts would cross, meters (`> 0`).
    pub setback: f64,
    /// Continuity to the faces and blends (default `G1`).
    pub continuity: Option<TransitionContinuity>,
    /// Patch name prefix of the quads (`"{name}-{k}"`, default `"corner"`).
    pub name: Option<String>,
}

/// Report of one standalone fillet resolved by [`resolve_blends`].
#[derive(Debug, Clone, PartialEq)]
pub struct BlendReport {
    pub between: [String; 2],
    pub sides: [PatchSide; 2],
    pub setback: [f64; 2],
    pub gap: f64,
}

impl BlendReport {
    /// Serialize the report to a JSON object matching `blend.ts`.
    pub fn to_json(&self) -> String {
        format!(
            "{{\"between\":[{},{}],\"sides\":[{},{}],\"setback\":[{},{}],\"gap\":{}}}",
            fmt_json_str(&self.between[0]),
            fmt_json_str(&self.between[1]),
            fmt_json_str(self.sides[0].as_str()),
            fmt_json_str(self.sides[1].as_str()),
            fmt_json_f64(self.setback[0]),
            fmt_json_f64(self.setback[1]),
            fmt_json_f64(self.gap),
        )
    }
}

/// Residual metrics of one setback corner fill.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CornerResidual {
    pub side_angle: f64,
    pub spoke_angle: f64,
    pub gap: f64,
    pub side_curvature_ratio: f64,
    pub normal_spread: f64,
}

/// Report of one setback corner resolved by [`resolve_blends`].
#[derive(Debug, Clone, PartialEq)]
pub struct CornerReport {
    pub corner: String,
    pub blends: Vec<String>,
    pub faces: Vec<String>,
    pub setback: f64,
    pub split: f64,
    pub kink: f64,
    pub continuity: TransitionContinuity,
    pub residual: CornerResidual,
}

impl CornerReport {
    /// Serialize the corner report to a JSON object matching `blend.ts`.
    pub fn to_json(&self) -> String {
        let fmt_strs = |items: &[String]| -> String {
            let mut out = String::from("[");
            for (i, s) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&fmt_json_str(s));
            }
            out.push(']');
            out
        };
        format!(
            "{{\"corner\":{},\"blends\":{},\"faces\":{},\"setback\":{},\"split\":{},\"kink\":{},\"continuity\":{},\"residual\":{{\"sideAngle\":{},\"spokeAngle\":{},\"gap\":{},\"sideCurvatureRatio\":{},\"normalSpread\":{}}}}}",
            fmt_json_str(&self.corner),
            fmt_strs(&self.blends),
            fmt_strs(&self.faces),
            fmt_json_f64(self.setback),
            fmt_json_f64(self.split),
            fmt_json_f64(self.kink),
            fmt_json_str(self.continuity.as_str()),
            fmt_json_f64(self.residual.side_angle),
            fmt_json_f64(self.residual.spoke_angle),
            fmt_json_f64(self.residual.gap),
            fmt_json_f64(self.residual.side_curvature_ratio),
            fmt_json_f64(self.residual.normal_spread),
        )
    }
}

/// One report entry emitted by [`resolve_blends`] (corner reports first, then standalone blends).
#[derive(Debug, Clone, PartialEq)]
pub enum BlendResolveReport {
    Blend(BlendReport),
    Corner(CornerReport),
}

/// Output of [`resolve_blends`]: updated patch list with trims + appended blend/corner patches,
/// per-corner/per-blend reports, and any non-fatal warning diagnostics.
#[derive(Debug, Clone)]
pub struct ResolveBlendsResult {
    pub patches: Vec<SurfacePatch>,
    pub reports: Vec<BlendResolveReport>,
    pub diagnostics: Vec<OpDiagnosticMsg>,
}

// ---- vector & geometry helpers --------------------------------------------------------------

#[inline]
fn add3(a: P3, b: P3) -> P3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn scale3(a: P3, s: f64) -> P3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
fn angle_rad(a: P3, b: P3) -> f64 {
    atan2(norm3(cross3(a, b)), dot3(a, b))
}

#[inline]
fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

/// Euclidean distance from point `p` to closed segment `[a, b]`.
fn segment_distance(p: P3, a: P3, b: P3) -> f64 {
    let abx = b[0] - a[0];
    let aby = b[1] - a[1];
    let abz = b[2] - a[2];
    let l2 = abx * abx + aby * aby + abz * abz;
    let t = if l2 == 0.0 {
        0.0
    } else {
        (((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / l2).clamp(0.0, 1.0)
    };
    let dx = p[0] - (a[0] + abx * t);
    let dy = p[1] - (a[1] + aby * t);
    let dz = p[2] - (a[2] + abz * t);
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn fmt_radius_json(radius: &BlendRadius) -> String {
    match radius {
        BlendRadius::Constant(r) => fmt_json_f64(*r),
        BlendRadius::Variable(stations) => {
            let mut out = String::from("[");
            for (i, s) in stations.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('[');
                out.push_str(&fmt_json_f64(s[0]));
                out.push(',');
                out.push_str(&fmt_json_f64(s[1]));
                out.push(']');
            }
            out.push(']');
            out
        }
    }
}

fn fmt_side_pairs_json(pairs: &[[PatchSide; 2]]) -> String {
    let mut out = String::from("[");
    for (i, p) in pairs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        out.push_str(&fmt_json_str(p[0].as_str()));
        out.push(',');
        out.push_str(&fmt_json_str(p[1].as_str()));
        out.push(']');
    }
    out.push(']');
    out
}

fn fmt_str_slice_json(items: &[&str]) -> String {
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

/// Side pairs whose ends and middles coincide (either direction).
fn shared_sides(a: &NurbsSurface, b: &NurbsSurface, tolerance: f64) -> Vec<[PatchSide; 2]> {
    let fs = [0.0, 0.25, 0.5, 0.75, 1.0];
    let mut out = Vec::new();
    for sa in PATCH_SIDES {
        for sb in PATCH_SIDES {
            let same = fs
                .iter()
                .all(|&f| norm3(sub3(side_point(a, sa, f), side_point(b, sb, f))) <= tolerance);
            let reversed = fs.iter().all(|&f| {
                norm3(sub3(side_point(a, sa, f), side_point(b, sb, 1.0 - f))) <= tolerance
            });
            if same || reversed {
                out.push([sa, sb]);
            }
        }
    }
    out
}

#[derive(Clone, Copy)]
struct Frame {
    p: P3,
    su: P3,
    sv: P3,
    n: P3,
}

fn frame(s: &NurbsSurface, u: f64, v: f64) -> Frame {
    let d = surface_derivatives(s, u, v, 1);
    let su = d[1][0];
    let sv = d[0][1];
    Frame {
        p: d[0][0],
        su,
        sv,
        n: unit3(cross3(su, sv)),
    }
}

/// Component of `w` across the edge tangent `t`, normalized.
fn across(w: P3, t: P3) -> P3 {
    unit3(sub3(w, scale3(t, dot3(w, t))))
}

/// C2 cubic step from 0 to 1 over three equal spans (sum of uniform cubic B-spline basis
/// functions): value, slope, and curvature vanish at both ends.
fn step(s: f64) -> f64 {
    let x = 3.0 * s;
    if x <= 1.0 {
        (x * x * x) / 6.0
    } else if x <= 2.0 {
        (x * (x * (9.0 - 2.0 * x) - 9.0) + 3.0) / 6.0
    } else {
        let y = 3.0 - x;
        1.0 - (y * y * y) / 6.0
    }
}

fn radius_at(radius: &BlendRadius, t: f64) -> f64 {
    match radius {
        BlendRadius::Constant(r) => *r,
        BlendRadius::Variable(stations) => {
            let first = stations[0];
            if t <= first[0] {
                return first[1];
            }
            for k in 1..stations.len() {
                let [t1, r1] = stations[k];
                let [t0, r0] = stations[k - 1];
                if t > t1 {
                    continue;
                }
                if !(t1 > t0) {
                    return r1;
                }
                let s = (t - t0) / (t1 - t0);
                let w = if (r0 == 0.0) != (r1 == 0.0) {
                    step(s)
                } else {
                    s
                };
                return lerp(r0, r1, w);
            }
            stations[stations.len() - 1][1]
        }
    }
}

/// Blended range of valid radius stations: from the last leading zero station to the first
/// trailing zero station (whole side `[0, 1]` without them). Returns `None` when a zero lies
/// between positive stations, no station is positive, or a run-out has zero length.
fn blended_range(radius: &BlendRadius) -> Option<[f64; 2]> {
    match radius {
        BlendRadius::Constant(_) => Some([0.0, 1.0]),
        BlendRadius::Variable(stations) => {
            let positive: Vec<usize> = stations
                .iter()
                .enumerate()
                .filter_map(|(k, s)| if s[1] > 0.0 { Some(k) } else { None })
                .collect();
            let f = *positive.first()?;
            let l = *positive.last()?;
            if positive.len() != l - f + 1 {
                return None;
            }
            if f > 0 && !(stations[f - 1][0] < stations[f][0]) {
                return None;
            }
            if l < stations.len() - 1 && !(stations[l + 1][0] > stations[l][0]) {
                return None;
            }
            Some([
                if f > 0 { stations[f - 1][0] } else { 0.0 },
                if l < stations.len() - 1 {
                    stations[l + 1][0]
                } else {
                    1.0
                },
            ])
        }
    }
}

struct Plan {
    params: Vec<f64>,
    count: usize,
    knots: Option<Vec<f64>>,
}

fn sort_dedup_f64(values: &mut Vec<f64>) {
    for v in values.iter_mut() {
        if *v == 0.0 {
            *v = 0.0;
        }
    }
    values.sort_by(f64::total_cmp);
    values.dedup_by(|a, b| *a == *b);
}

/// Station parameters and knot plan along the edge.
fn plan(radius: &BlendRadius, range: [f64; 2], stations: usize, control_points: usize) -> Plan {
    let has_zeros = match radius {
        BlendRadius::Constant(_) => false,
        BlendRadius::Variable(list) => list.iter().any(|s| s[1] == 0.0),
    };
    if !has_zeros {
        return Plan {
            params: (0..stations)
                .map(|k| (k as f64) / ((stations - 1) as f64))
                .collect(),
            count: control_points,
            knots: None,
        };
    }
    let BlendRadius::Variable(station_list) = radius else {
        unreachable!()
    };
    let [t0, t1] = range;
    let mut runs: Vec<[f64; 3]> = Vec::new();
    for k in 1..station_list.len() {
        let [ta, ra] = station_list[k - 1];
        let [tb, rb] = station_list[k];
        if (ra == 0.0) != (rb == 0.0) && ta >= t0 && tb <= t1 {
            runs.push([ta, tb, if ra == 0.0 { ta } else { tb }]);
        }
    }
    let mut breaks = vec![0.0, t0, t1, 1.0];
    for run in &runs {
        breaks.push(run[0]);
        breaks.push(run[1]);
    }
    sort_dedup_f64(&mut breaks);
    let h = (t1 - t0) / ((stations - 1) as f64);
    let spacing = (t1 - t0) / ((control_points - 3) as f64);
    let mut params = vec![0.0];
    let mut inner: Vec<f64> = Vec::new();
    for k in 1..breaks.len() {
        let x = breaks[k - 1];
        let y = breaks[k];
        let run = runs.iter().find(|r| r[0] == x && r[1] == y).copied();
        let rounded = ((y - x) / h + 0.5).floor() as usize;
        let n = rounded.max(if run.is_some() { 36 } else { 1 });
        let mut local: Vec<f64> = Vec::with_capacity(n + 32);
        for j in 1..=n {
            local.push(if j == n {
                y
            } else {
                lerp(x, y, (j as f64) / (n as f64))
            });
        }
        let m = if run.is_some() {
            18
        } else {
            (((y - x) / spacing - 1e-9).ceil() as usize).max(1)
        };
        for j in 1..m {
            inner.push(lerp(x, y, (j as f64) / (m as f64)));
        }
        if let Some([_, _, zero]) = run {
            let toward = if zero == x { 1.0 } else { -1.0 };
            for g in [12.0, 24.0, 48.0] {
                inner.push(zero + (toward * (y - x)) / g);
            }
            for j in 1..32 {
                local.push(zero + (toward * (y - x) * (j as f64)) / 192.0);
            }
        }
        sort_dedup_f64(&mut local);
        params.extend_from_slice(&local);
        if y < 1.0 {
            inner.push(y);
        }
    }
    inner.sort_by(f64::total_cmp);
    let count = inner.len() + 4;
    let mut knots = Vec::with_capacity(inner.len() + 8);
    knots.extend_from_slice(&[0.0, 0.0, 0.0, 0.0]);
    knots.extend_from_slice(&inner);
    knots.extend_from_slice(&[1.0, 1.0, 1.0, 1.0]);
    Plan {
        params,
        count,
        knots: Some(knots),
    }
}

#[derive(Clone, Copy)]
struct Contact {
    ua: f64,
    va: f64,
    ub: f64,
    vb: f64,
    tangent: P3,
    setback: f64,
}

fn solve4(j: &[[f64; 4]; 4], f: &[f64; 4]) -> Option<[f64; 4]> {
    let mut m = [[0.0; 5]; 4];
    for i in 0..4 {
        for c in 0..4 {
            m[i][c] = j[i][c];
        }
        m[i][4] = f[i];
    }
    for c in 0..4 {
        let mut pivot = c;
        for r in (c + 1)..4 {
            if m[r][c].abs() > m[pivot][c].abs() {
                pivot = r;
            }
        }
        if !(m[pivot][c].abs() > 1e-300) {
            return None;
        }
        m.swap(c, pivot);
        let row = m[c];
        for r in 0..4 {
            if r == c {
                continue;
            }
            let factor = m[r][c] / row[c];
            for k in c..=4 {
                m[r][k] -= factor * row[k];
            }
        }
    }
    Some([
        m[0][4] / m[0][0],
        m[1][4] / m[1][1],
        m[2][4] / m[2][2],
        m[3][4] / m[3][3],
    ])
}

/// Solve rolling-ball contacts at one station by damped Newton (finite differences).
fn solve_contact(
    a: &NurbsSurface,
    b: &NurbsSurface,
    ua0: f64,
    r: f64,
    station: usize,
) -> Result<Contact, BevelError> {
    let ((a0, a1), (av0, av1)) = surface_domain(a);
    let ((b0, b1), (bv0, bv1)) = surface_domain(b);
    let fa = frame(a, ua0, av0);
    let e_pt = fa.p;
    let t_hat = unit3(fa.su);

    // B's parameter on the shared side at E.
    let mut ub_start = b0;
    let mut best = f64::INFINITY;
    for k in 0..=64 {
        let u = lerp(b0, b1, (k as f64) / 64.0);
        let d = norm3(sub3(surface_point(b, u, bv0), e_pt));
        if d < best {
            best = d;
            ub_start = u;
        }
    }
    for _ in 0..30 {
        let f = frame(b, ub_start, bv0);
        let d2 = surface_derivatives(b, ub_start, bv0, 2);
        let suu = d2[2][0];
        let r0 = sub3(f.p, e_pt);
        let g = dot3(f.su, r0);
        let h = dot3(f.su, f.su) + dot3(suu, r0);
        if !(h > 0.0) {
            break;
        }
        let next = (ub_start - g / h).clamp(b0, b1);
        if (next - ub_start).abs() < 1e-15 {
            break;
        }
        ub_start = next;
    }
    let fb = frame(b, ub_start, bv0);

    // Outside the blended range and at a run-out end the contacts are the edge itself.
    if r == 0.0 {
        return Ok(Contact {
            ua: ua0,
            va: av0,
            ub: ub_start,
            vb: bv0,
            tangent: t_hat,
            setback: 0.0,
        });
    }

    let d_a = across(fa.sv, t_hat);
    let d_b = across(fb.sv, t_hat);
    let opening = angle_rad(d_a, d_b);
    if !(opening < (179.0 * PI) / 180.0) {
        return Err(failed_precondition(
            "the patches meet at a crease (a fillet needs a kink across the shared side)",
            format!(
                "{{\"station\":{},\"angle\":{}}}",
                station,
                fmt_json_f64(opening * DEGREES)
            ),
            Some("blend only designed breaks: tangent joints need no fillet"),
        ));
    }
    let half = opening / 2.0;
    let setback = (r * cos(half)) / sin(half);
    let bisector = unit3(add3(d_a, d_b));
    let sa = if dot3(fa.n, bisector) >= 0.0 {
        1.0
    } else {
        -1.0
    };
    let sb = if dot3(fb.n, bisector) >= 0.0 {
        1.0
    } else {
        -1.0
    };

    let x0 = [
        ua0,
        av0 + setback / norm3(fa.sv).max(1e-300),
        ub_start,
        bv0 + setback / norm3(fb.sv).max(1e-300),
    ];
    let spans = [a1 - a0, av1 - av0, b1 - b0, bv1 - bv0];
    let past = CONTACT_OVERSHOOT * (a1 - a0);
    let past_b = CONTACT_OVERSHOOT * (b1 - b0);
    let clamp = |y: [f64; 4]| -> [f64; 4] {
        [
            y[0].clamp(a0 - past, a1 + past),
            y[1].clamp(av0, av1),
            y[2].clamp(b0 - past_b, b1 + past_b),
            y[3].clamp(bv0, bv1),
        ]
    };
    let size = |v: &[f64; 4]| -> f64 { (v[0] * v[0] + v[1] * v[1] + v[2] * v[2] + v[3] * v[3]).sqrt() };

    let fa_su_norm = norm3(fa.su);
    let fb_su_norm = norm3(fb.su);

    let newton = |start: [f64; 4], pin: &dyn Fn(&[f64; 4]) -> f64| -> ([f64; 4], [f64; 4]) {
        let residual = |y: &[f64; 4]| -> [f64; 4] {
            let pa = frame(a, y[0], y[1]);
            let pb = frame(b, y[2], y[3]);
            let ca = add3(pa.p, scale3(pa.n, r * sa));
            let cb = add3(pb.p, scale3(pb.n, r * sb));
            let d = sub3(ca, cb);
            [d[0], d[1], d[2], pin(y)]
        };
        let mut x = start;
        let mut fx = residual(&x);
        for _ in 0..40 {
            if size(&fx) <= 1e-12 * (1.0 + r) {
                break;
            }
            let mut jac = [[0.0; 4]; 4];
            for k in 0..4 {
                let h = 1e-7 * spans[k];
                let mut y = x;
                y[k] += h;
                let fy = residual(&y);
                for i in 0..4 {
                    jac[i][k] = (fy[i] - fx[i]) / h;
                }
            }
            let Some(step_v) = solve4(&jac, &fx) else {
                break;
            };
            let mut damping = 1.0;
            let mut next = clamp([
                x[0] - damping * step_v[0],
                x[1] - damping * step_v[1],
                x[2] - damping * step_v[2],
                x[3] - damping * step_v[3],
            ]);
            let mut fn_v = residual(&next);
            while size(&fn_v) > size(&fx) && damping > 1.0 / 64.0 {
                damping /= 2.0;
                next = clamp([
                    x[0] - damping * step_v[0],
                    x[1] - damping * step_v[1],
                    x[2] - damping * step_v[2],
                    x[3] - damping * step_v[3],
                ]);
                fn_v = residual(&next);
            }
            x = next;
            fx = fn_v;
        }
        (x, fx)
    };

    let pin_a = |y: &[f64; 4]| (y[0] - ua0) * fa_su_norm;
    let (mut x, mut fx) = newton(x0, &pin_a);
    let end = if x[2] == b0 - past_b {
        Some(b0)
    } else if x[2] == b1 + past_b {
        Some(b1)
    } else {
        None
    };
    if !(size(&fx) <= 1e-9 * (1.0 + r)) {
        if let Some(end_u) = end {
            let pin_b = |y: &[f64; 4]| (y[2] - end_u) * fb_su_norm;
            let (hx, hfx) = newton(x, &pin_b);
            if size(&hfx) < size(&fx) {
                x = hx;
                fx = hfx;
            }
        }
    }
    if !(size(&fx) <= 1e-9 * (1.0 + r)) || x[1] == av1 || x[3] == bv1 {
        return Err(failed_precondition(
            "the rolling ball touches both patches inside them",
            format!(
                "{{\"station\":{},\"radius\":{},\"residual\":{}}}",
                station,
                fmt_json_f64(r),
                fmt_json_f64(size(&fx))
            ),
            Some("use a smaller radius or wider patches"),
        ));
    }
    Ok(Contact {
        ua: x[0],
        va: x[1],
        ub: x[2],
        vb: x[3],
        tangent: t_hat,
        setback: norm3(sub3(surface_point(a, x[0], x[1]), e_pt)),
    })
}

/// Sweep sections held at one contact pair (slanted ends) linearly to the next moving station.
fn held(sections: &[Vec<P3>], params: &[f64]) -> Vec<Vec<P3>> {
    let same = |x: &[P3], y: &[P3]| -> bool {
        norm3(sub3(x[0], y[0])) <= 1e-12
            && norm3(sub3(x[x.len() - 1], y[y.len() - 1])) <= 1e-12
    };
    let mut out: Vec<Vec<P3>> = sections.to_vec();
    let n = out.len();
    let mut a = 0usize;
    while a < n {
        let mut b = a;
        while b + 1 < n && same(&sections[b + 1], &sections[a]) {
            b += 1;
        }
        let (from, to) = if b < n - 1 {
            (a as isize, b + 1)
        } else {
            (a as isize - 1, b)
        };
        if b > a && from >= 0 {
            let from_u = from as usize;
            let t0 = params[from_u];
            let t1 = params[to];
            for k in (from_u + 1)..to {
                let w = (params[k] - t0) / (t1 - t0);
                out[k] = sections[from_u]
                    .iter()
                    .zip(&sections[to])
                    .map(|(&p, &q)| add3(scale3(p, 1.0 - w), scale3(q, w)))
                    .collect();
            }
        }
        a = b + 1;
    }
    out
}

/// Bezier section control points from contact on `a` to contact on `b`.
fn section(
    a: &NurbsSurface,
    b: &NurbsSurface,
    c: &Contact,
    r: f64,
    continuity: TransitionContinuity,
) -> Vec<P3> {
    let fa = frame(a, c.ua, c.va);
    let fb = frame(b, c.ub, c.vb);
    let ta = scale3(across(fa.sv, c.tangent), -1.0);
    let tb = scale3(across(fb.sv, c.tangent), -1.0);
    let turn = angle_rad(ta, scale3(tb, -1.0));
    if continuity == TransitionContinuity::G1 {
        let h = ((4.0 / 3.0) * r * sin(turn / 4.0)) / cos(turn / 4.0);
        return vec![
            fa.p,
            add3(fa.p, scale3(ta, h)),
            add3(fb.p, scale3(tb, h)),
            fb.p,
        ];
    }
    let h = 0.25 * norm3(sub3(fb.p, fa.p));
    let bend = |s: &NurbsSurface, u: f64, v: f64, t: P3| -> P3 {
        match surface_curvature(s, u, v) {
            None => [0.0, 0.0, 0.0],
            Some(k) => scale3(k.normal, (5.0 / 4.0) * normal_curvature(&k, t) * h * h),
        }
    };
    let p1 = add3(fa.p, scale3(ta, h));
    let p4 = add3(fb.p, scale3(tb, h));
    vec![
        fa.p,
        p1,
        add3(add3(p1, scale3(ta, h)), bend(a, c.ua, c.va, ta)),
        add3(add3(p4, scale3(tb, h)), bend(b, c.ub, c.vb, tb)),
        p4,
        fb.p,
    ]
}

fn bezier_knots(degree: usize) -> Vec<f64> {
    let mut k = vec![0.0; degree + 1];
    k.resize(2 * (degree + 1), 1.0);
    k
}

fn fit_rows(rows: &[Vec<P3>], fit: &Plan) -> Result<Vec<NurbsCurve>, BevelError> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let curve = match &fit.knots {
            None => approximate(
                row,
                &ApproximateOptions {
                    degree: Some(3),
                    parametrization: None,
                    parameters: Some(fit.params.clone()),
                    control_points: fit.count,
                },
            )?,
            Some(knots) => fit_knots(row, &fit.params, 3, knots)?,
        };
        out.push(curve);
    }
    Ok(out)
}

fn mid_normal(s: &NurbsSurface, at: Option<P3>) -> (P3, P3) {
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    if let Some(pt) = at {
        let hit = surface_closest(s, pt, 12);
        return (frame(s, hit.u, hit.v).n, hit.point);
    }
    let f = frame(s, (u0 + u1) / 2.0, (v0 + v1) / 2.0);
    (f.n, f.p)
}

fn orient_like(s: NurbsSurface, reference: &NurbsSurface) -> NurbsSurface {
    let (here_n, here_p) = mid_normal(&s, None);
    let (there_n, _) = mid_normal(reference, Some(here_p));
    if dot3(here_n, there_n) < 0.0 {
        surface_reverse(&s, SurfaceDirection::U)
    } else {
        s
    }
}

fn blended_part(
    full: NurbsSurface,
    range: [f64; 2],
    r0: f64,
    r1: f64,
) -> Result<NurbsSurface, BevelError> {
    let [t0, t1] = range;
    let mut s = full;
    if t0 > 0.0 {
        let (_, right) = surface_split(&s, SurfaceDirection::U, t0)?;
        s = right;
    }
    if t1 < 1.0 {
        let (left, _) = surface_split(&s, SurfaceDirection::U, t1)?;
        s = left;
    }
    let mut points = s.points;
    let collapse_row = |pts: &mut [P3], row: usize, nv: usize| {
        let base = row * nv;
        let mut sum = [0.0; 3];
        for j in 0..nv {
            sum = add3(sum, pts[base + j]);
        }
        let mean = scale3(sum, 1.0 / (nv as f64));
        for j in 0..nv {
            pts[base + j] = mean;
        }
    };
    if s.nu > 0 && r0 == 0.0 {
        collapse_row(&mut points, 0, s.nv);
    }
    if s.nu > 0 && r1 == 0.0 {
        collapse_row(&mut points, s.nu - 1, s.nv);
    }
    Ok(NurbsSurface {
        degree_u: s.degree_u,
        degree_v: s.degree_v,
        nu: s.nu,
        nv: s.nv,
        points,
        weights: s.weights,
        knots_u: s.knots_u,
        knots_v: s.knots_v,
    })
}

fn fair(blend: &NurbsSurface) -> bool {
    let opts = FairnessOptions::default();
    for k in 1..=5 {
        let line = FeatureLine {
            name: "blend".to_string(),
            curve: isoparm(blend, SurfaceDirection::U, (k as f64) / 6.0),
            continuity: None,
            inflections: None,
        };
        match curve_fairness(&line, &opts) {
            Ok(f) if f.spikes.is_empty() && f.rate_ratio <= 15.0 => {}
            _ => return false,
        }
    }
    true
}

fn solve_blend(
    a: &NurbsSurface,
    b: &NurbsSurface,
    radius: &BlendRadius,
    range: [f64; 2],
    stations: usize,
    control_points: usize,
    continuity: TransitionContinuity,
) -> Result<(NurbsSurface, Vec<f64>), BevelError> {
    let ((a0, a1), _) = surface_domain(a);
    let fit = plan(radius, range, stations, control_points);
    let mut contacts = Vec::with_capacity(fit.params.len());
    for (k, &t) in fit.params.iter().enumerate() {
        let c = solve_contact(a, b, lerp(a0, a1, t), radius_at(radius, t), k)?;
        contacts.push(c);
    }
    let degree = match continuity {
        TransitionContinuity::G1 => 3,
        TransitionContinuity::G2 => 5,
    };
    let raw_sections: Vec<Vec<P3>> = contacts
        .iter()
        .enumerate()
        .map(|(k, c)| section(a, b, c, radius_at(radius, fit.params[k]), continuity))
        .collect();
    let sections = held(&raw_sections, &fit.params);
    let columns: Vec<Vec<P3>> = (0..=degree)
        .map(|j| sections.iter().map(|s| s[j]).collect())
        .collect();
    let rows = fit_rows(&columns, &fit)?;
    let nv = degree + 1;
    let nu = fit.count;
    let mut points = Vec::with_capacity(nu * nv);
    for i in 0..nu {
        for row in &rows {
            points.push(row.points[i]);
        }
    }
    let full = NurbsSurface {
        degree_u: 3,
        degree_v: degree,
        nu,
        nv,
        points,
        weights: None,
        knots_u: rows[0].knots.clone(),
        knots_v: bezier_knots(degree),
    };
    let blend = blended_part(
        full,
        range,
        radius_at(radius, range[0]),
        radius_at(radius, range[1]),
    )?;
    let setbacks = contacts.iter().map(|c| c.setback).collect();
    Ok((blend, setbacks))
}

fn canonical_point(s: &NurbsSurface, p: Point2) -> P3 {
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    surface_point(
        s,
        lerp(u0, u1, p[0].clamp(0.0, 1.0)),
        lerp(v0, v1, p[1].clamp(0.0, 1.0)),
    )
}

fn trim_lines(
    a: &NurbsSurface,
    b: &NurbsSurface,
    radius: &BlendRadius,
    range: [f64; 2],
    params: &[f64],
    chord: f64,
) -> Result<(Vec<Point2>, Vec<Point2>), BevelError> {
    let [t0, t1] = range;
    let ((a0, a1), (av0, av1)) = surface_domain(a);
    let ((b0, b1), (bv0, bv1)) = surface_domain(b);
    let at = |t: f64| -> Result<[Point2; 2], BevelError> {
        let c = solve_contact(a, b, lerp(a0, a1, t), radius_at(radius, t), 0)?;
        Ok([
            [(c.ua - a0) / (a1 - a0), (c.va - av0) / (av1 - av0)],
            [(c.ub - b0) / (b1 - b0), (c.vb - bv0) / (bv1 - bv0)],
        ])
    };
    let bows = |pa: [Point2; 2], pb: [Point2; 2], pm: [Point2; 2]| -> bool {
        let surfs = [a, b];
        for i in 0..2 {
            let ends = add3(canonical_point(surfs[i], pa[i]), canonical_point(surfs[i], pb[i]));
            if norm3(sub3(canonical_point(surfs[i], pm[i]), scale3(ends, 0.5))) > chord {
                return true;
            }
        }
        false
    };

    #[allow(clippy::too_many_arguments)]
    fn refine(
        at: &dyn Fn(f64) -> Result<[Point2; 2], BevelError>,
        bows: &dyn Fn([Point2; 2], [Point2; 2], [Point2; 2]) -> bool,
        ta: f64,
        pa: [Point2; 2],
        tb: f64,
        pb: [Point2; 2],
        depth: usize,
        out: &mut Vec<[Point2; 2]>,
    ) {
        let tm = (ta + tb) / 2.0;
        let Ok(pm) = at(tm) else {
            return;
        };
        if depth < 10 && bows(pa, pb, pm) {
            refine(at, bows, ta, pa, tm, pm, depth + 1, out);
            out.push(pm);
            refine(at, bows, tm, pm, tb, pb, depth + 1, out);
        }
    }

    let ts: Vec<f64> = params
        .iter()
        .copied()
        .filter(|&t| t >= t0 && t <= t1)
        .collect();
    let mut out: Vec<[Point2; 2]> = Vec::new();
    let mut previous = at(ts[0])?;
    out.push(previous);
    for k in 1..ts.len() {
        let next = at(ts[k])?;
        refine(&at, &bows, ts[k - 1], previous, ts[k], next, 0, &mut out);
        out.push(next);
        previous = next;
    }

    // Simplify dense stations toward a run-out tip using joint Douglas-Peucker on both patches.
    let mut keep = vec![false; out.len()];
    keep[0] = true;
    keep[out.len() - 1] = true;
    fn simplify(
        a: &NurbsSurface,
        b: &NurbsSurface,
        out: &[[Point2; 2]],
        chord: f64,
        i: usize,
        j: usize,
        keep: &mut [bool],
    ) {
        let mut worst = 0.0;
        let mut at_idx: Option<usize> = None;
        let surfs = [a, b];
        for k in (i + 1)..j {
            for (side, s) in surfs.iter().enumerate() {
                let p = canonical_point(s, out[k][side]);
                let pa = canonical_point(s, out[i][side]);
                let pb = canonical_point(s, out[j][side]);
                let d = segment_distance(p, pa, pb);
                if d > worst {
                    worst = d;
                    at_idx = Some(k);
                }
            }
        }
        if let Some(mid) = at_idx {
            if worst > chord {
                keep[mid] = true;
                simplify(a, b, out, chord, i, mid, keep);
                simplify(a, b, out, chord, mid, j, keep);
            }
        }
    }
    simplify(a, b, &out, chord, 0, out.len() - 1, &mut keep);
    let mut on_a = Vec::new();
    let mut on_b = Vec::new();
    for (k, pair) in out.iter().enumerate() {
        if keep[k] {
            on_a.push(pair[0]);
            on_b.push(pair[1]);
        }
    }
    Ok((on_a, on_b))
}

fn close_trim(line: &[Point2], held: [bool; 2]) -> Vec<Point2> {
    let e = TRIM_OVERSHOOT;
    let first = line[0];
    let last = line[line.len() - 1];
    let s0 = if held[0] { -e } else { first[0] };
    let s1 = if held[1] { 1.0 + e } else { last[0] };
    let mut out = Vec::with_capacity(line.len() + 4);
    if held[0] {
        out.push([s0, first[1]]);
    }
    out.extend_from_slice(line);
    if held[1] {
        out.push([s1, last[1]]);
    }
    out.push([s1, -e]);
    out.push([s0, -e]);
    out
}

fn given_point(side: PatchSide, reversed_u: bool, p: Point2) -> Point2 {
    let s = if reversed_u { 1.0 - p[0] } else { p[0] };
    let w = p[1];
    match side {
        PatchSide::V0 => [s, w],
        PatchSide::V1 => [s, 1.0 - w],
        PatchSide::U0 => [w, s],
        PatchSide::U1 => [1.0 - w, s],
    }
}

fn counter_clockwise(mut ring: Vec<Point2>) -> Vec<Point2> {
    let mut area = 0.0;
    let n = ring.len();
    for k in 0..n {
        let p = ring[k];
        let q = ring[(k + 1) % n];
        area += p[0] * q[1] - q[0] * p[1];
    }
    if area < 0.0 {
        ring.reverse();
    }
    ring
}

fn seam_gap(blend: &NurbsSurface, side: PatchSide, s: &NurbsSurface, line: &[Point2]) -> f64 {
    let seam: Vec<P3> = line.iter().map(|&p| canonical_point(s, p)).collect();
    let mut worst = 0.0_f64;
    for k in 0..=256 {
        let p = side_point(blend, side, (k as f64) / 256.0);
        let mut best = f64::INFINITY;
        for i in 1..seam.len() {
            best = best.min(segment_distance(p, seam[i - 1], seam[i]));
        }
        worst = worst.max(best);
    }
    worst
}

/// Fillet the crease where `a` and `b` share a side.
pub fn blend_surfaces(
    a: &NurbsSurface,
    b: &NurbsSurface,
    options: &BlendOptions,
) -> Result<BlendResult, BevelError> {
    check_surface(a)?;
    check_surface(b)?;
    let continuity = options.continuity.unwrap_or(TransitionContinuity::G1);
    let stations = options.stations.unwrap_or(17);
    let control_points = options.control_points.unwrap_or(8);
    let tolerance = options.tolerance.unwrap_or(1e-5);
    if !(4..=129).contains(&stations) {
        return Err(invalid_arg(
            "stations is an integer from 4 to 129",
            format!("{{\"stations\":{stations}}}"),
        ));
    }
    if options.control_points.is_some() && !(4..=stations).contains(&control_points) {
        return Err(invalid_arg(
            "controlPoints is an integer from 4 to stations",
            format!("{{\"controlPoints\":{control_points}}}"),
        ));
    }
    if !(tolerance.is_finite() && tolerance > 0.0) {
        return Err(invalid_arg(
            "tolerance is positive",
            format!("{{\"tolerance\":{}}}", fmt_json_f64(tolerance)),
        ));
    }
    let radius = &options.radius;
    let valid_radius = match radius {
        BlendRadius::Constant(r) => r.is_finite() && *r > 0.0,
        BlendRadius::Variable(list) => {
            !list.is_empty()
                && list.iter().enumerate().all(|(k, s)| {
                    s[0].is_finite()
                        && s[0] >= 0.0
                        && s[0] <= 1.0
                        && s[1].is_finite()
                        && s[1] >= 0.0
                        && (k == 0 || s[0] >= list[k - 1][0])
                })
        }
    };
    if !valid_radius {
        return Err(invalid_arg(
            "radius is positive, or [t, radius] stations with t rising in [0, 1]",
            format!("{{\"radius\":{}}}", fmt_radius_json(radius)),
        ));
    }
    let Some(range) = blended_range(radius) else {
        return Err(invalid_arg(
            "radius stations are zero only before and after one positive run, each zero a distance from it (a run-out)",
            format!("{{\"radius\":{}}}", fmt_radius_json(radius)),
        ));
    };

    let sides = match options.sides {
        None => {
            let found = shared_sides(a, b, tolerance);
            if found.len() != 1 {
                return Err(failed_precondition(
                    "the patches share exactly one whole side",
                    format!("{{\"shared\":{}}}", fmt_side_pairs_json(&found)),
                    Some(
                        "build both patches from one curve network so they share the side, or pass sides",
                    ),
                ));
            }
            found[0]
        }
        Some(given) => {
            if !shared_sides(a, b, tolerance).contains(&given) {
                return Err(failed_precondition(
                    "the given sides coincide",
                    format!(
                        "{{\"sides\":[{},{}]}}",
                        fmt_json_str(given[0].as_str()),
                        fmt_json_str(given[1].as_str())
                    ),
                    None,
                ));
            }
            given
        }
    };

    let a_canon = frame_surface(a, sides[0], SurfaceDirection::V, false);
    let mut b_canon = frame_surface(b, sides[1], SurfaceDirection::V, false);
    let ((a0, _), (av0, _)) = surface_domain(&a_canon);
    let ((b0, b1), (bv0, _)) = surface_domain(&b_canon);
    let start_a = surface_point(&a_canon, a0, av0);
    let reversed_b = norm3(sub3(surface_point(&b_canon, b0, bv0), start_a))
        > norm3(sub3(surface_point(&b_canon, b1, bv0), start_a));
    if reversed_b {
        b_canon = surface_reverse(&b_canon, SurfaceDirection::U);
    }

    let base_plan = plan(radius, range, stations, 8);
    let (on_a, on_b) = trim_lines(
        &a_canon,
        &b_canon,
        radius,
        range,
        &base_plan.params,
        tolerance / 5.0,
    )?;
    let ends = [
        radius_at(radius, range[0]) > 0.0,
        radius_at(radius, range[1]) > 0.0,
    ];
    let make_result = |blend: NurbsSurface, setbacks: &[f64], gap: f64| -> BlendResult {
        let trim_a = counter_clockwise(
            close_trim(&on_a, ends)
                .into_iter()
                .map(|p| given_point(sides[0], false, p))
                .collect(),
        );
        let trim_b = counter_clockwise(
            close_trim(&on_b, ends)
                .into_iter()
                .map(|p| given_point(sides[1], reversed_b, p))
                .collect(),
        );
        let min_s = setbacks.iter().copied().fold(f64::INFINITY, f64::min);
        let max_s = setbacks.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        BlendResult {
            trim_a,
            trim_b,
            blend: orient_like(blend, a),
            setback: [min_s, max_s],
            gap,
            sides,
        }
    };

    let auto = options.control_points.is_none();
    let mut count = control_points;
    let mut fair_fit: Option<BlendResult> = None;
    loop {
        let n = if auto {
            stations.max(2 * count + 1).min(129)
        } else {
            stations
        };
        let (blend, setbacks) =
            solve_blend(&a_canon, &b_canon, radius, range, n, count, continuity)?;
        let gap = seam_gap(&blend, PatchSide::V0, &a_canon, &on_a)
            .max(seam_gap(&blend, PatchSide::V1, &b_canon, &on_b));
        let is_fair = !auto || fair(&blend);
        if !is_fair {
            if let Some(prev) = fair_fit {
                return Ok(prev);
            }
        }
        if !auto || gap <= tolerance / 2.0 || 2 * (count + 4) + 1 > 129 {
            return Ok(make_result(blend, &setbacks, gap));
        }
        if is_fair && gap <= 10.0 * tolerance {
            fair_fit = Some(make_result(blend, &setbacks, gap));
        }
        count += 4;
    }
}

// ---- resolve_blends and N-way setback corners -----------------------------------------------

fn with_trims(mut p: SurfacePatch, outlines: Vec<Vec<Point2>>) -> SurfacePatch {
    for outer in outlines {
        p.trims.push(DomainRegion {
            kind: DomainRegionKind::Uv(vec![Shape2::new(outer)]),
            ring: None,
        });
    }
    p
}

fn blend_patch(
    pa: &SurfacePatch,
    pb: &SurfacePatch,
    blend: &SurfaceBlend,
    result: &BlendResult,
) -> SurfacePatch {
    let along = |p: &SurfacePatch, side: PatchSide| -> usize {
        let Some(inf) = p.inflections else {
            return 0;
        };
        match side {
            PatchSide::V0 | PatchSide::V1 => inf.u.unwrap_or(0),
            PatchSide::U0 | PatchSide::U1 => inf.v.unwrap_or(0),
        }
    };
    let turns = along(pa, result.sides[0]).max(along(pb, result.sides[1]));
    let continuity = blend.options.continuity.unwrap_or(TransitionContinuity::G1);
    let tolerance = blend.options.tolerance.unwrap_or(1e-5);
    SurfacePatch {
        name: Some(blend.name.clone().unwrap_or_else(|| "blend".to_string())),
        surface: result.blend.clone(),
        trims: Vec::new(),
        imprints: Vec::new(),
        flip: pa.flip,
        inflections: if turns > 0 {
            Some(PatchInflections {
                u: Some(turns),
                v: None,
            })
        } else {
            None
        },
        transition: Some(PatchTransition {
            kind: TransitionKind::Blend,
            continuity,
            gap: Some(tolerance / 2.0),
        }),
        support: None,
    }
}

fn position_at(s: &NurbsSurface, side: PatchSide, from: usize, distance: f64) -> f64 {
    let count = 512usize;
    let mut length = 0.0;
    let mut previous = side_point(s, side, from as f64);
    for k in 1..=count {
        let f = (k as f64) / (count as f64);
        let q = side_point(s, side, if from == 0 { f } else { 1.0 - f });
        let step_len = norm3(sub3(q, previous));
        if length + step_len >= distance && step_len > 0.0 {
            let g = (((k - 1) as f64) + (distance - length) / step_len) / (count as f64);
            return if from == 0 { g } else { 1.0 - g };
        }
        length += step_len;
        previous = q;
    }
    if from == 0 { 1.0 } else { 0.0 }
}

fn side_length(s: &NurbsSurface, side: PatchSide) -> f64 {
    let mut length = 0.0;
    let mut previous = side_point(s, side, 0.0);
    for k in 1..=128 {
        let q = side_point(s, side, (k as f64) / 128.0);
        length += norm3(sub3(q, previous));
        previous = q;
    }
    length
}

fn leaving(s: &NurbsSurface, side: PatchSide, at: usize) -> P3 {
    let h = 1e-4;
    let t1 = if at == 0 { h } else { 1.0 - h };
    let t0 = at as f64;
    unit3(sub3(side_point(s, side, t1), side_point(s, side, t0)))
}

fn side_joining(s: &NurbsSurface, a: P3, b: P3, tolerance: f64) -> Option<(PatchSide, usize)> {
    for side in PATCH_SIDES {
        for at in [0usize, 1usize] {
            if norm3(sub3(side_point(s, side, at as f64), a)) <= tolerance
                && norm3(sub3(side_point(s, side, (1 - at) as f64), b)) <= tolerance
            {
                return Some((side, at));
            }
        }
    }
    None
}

#[inline]
fn is_u_side(side: PatchSide) -> bool {
    matches!(side, PatchSide::U0 | PatchSide::U1)
}

struct Strip {
    surface: NurbsSurface,
    ru: [f64; 2],
    rv: [f64; 2],
}

impl Strip {
    fn map_point(&self, p: Point2) -> Point2 {
        [lerp(self.ru[0], self.ru[1], p[0]), lerp(self.rv[0], self.rv[1], p[1])]
    }
}

fn closest_along(s: &NurbsSurface, side: PatchSide, p: P3) -> f64 {
    let d = |f: f64| norm3(sub3(side_point(s, side, f), p));
    let mut best = 0usize;
    let mut best_d = d(0.0);
    for k in 1..=512 {
        let cand = d((k as f64) / 512.0);
        if cand < best_d {
            best_d = cand;
            best = k;
        }
    }
    let mut lo = ((best.saturating_sub(1)) as f64) / 512.0;
    let mut hi = ((best + 1).min(512) as f64) / 512.0;
    let g = (5.0_f64.sqrt() - 1.0) / 2.0;
    for _ in 0..60 {
        let x = hi - g * (hi - lo);
        let y = lo + g * (hi - lo);
        if d(x) <= d(y) {
            hi = y;
        } else {
            lo = x;
        }
    }
    (lo + hi) / 2.0
}

struct Carrier {
    surface: NurbsSurface,
    side: PatchSide,
    at: usize,
}

fn carrier(s: &NurbsSurface, p: P3, c: P3, tolerance: f64) -> Option<Carrier> {
    for side in PATCH_SIDES {
        for end in [0usize, 1usize] {
            if norm3(sub3(side_point(s, side, end as f64), c)) > tolerance {
                continue;
            }
            let f = closest_along(s, side, p);
            if norm3(sub3(side_point(s, side, f), p)) > tolerance || f <= 1e-9 || f >= 1.0 - 1e-9 {
                continue;
            }
            let dir = if is_u_side(side) {
                SurfaceDirection::V
            } else {
                SurfaceDirection::U
            };
            let ((u0, u1), (v0, v1)) = surface_domain(s);
            let split_t = if dir == SurfaceDirection::U {
                lerp(u0, u1, f)
            } else {
                lerp(v0, v1, f)
            };
            let Ok((first, second)) = surface_split(s, dir, split_t) else {
                continue;
            };
            let piece = if end == 0 { first } else { second };
            if let Some((found_side, at)) = side_joining(&piece, p, c, tolerance) {
                return Some(Carrier {
                    surface: piece,
                    side: found_side,
                    at,
                });
            }
        }
    }
    None
}

fn resolve_corner(
    out: &mut Vec<SurfacePatch>,
    blends: &[SurfaceBlend],
    corner: &SurfaceCorner,
    index: usize,
    claimed: &mut BTreeSet<usize>,
) -> Result<CornerReport, BevelError> {
    let name = corner
        .name
        .clone()
        .unwrap_or_else(|| "corner".to_string());
    let continuity = corner.continuity.unwrap_or(TransitionContinuity::G1);
    let setback = corner.setback;
    if !(setback.is_finite() && setback > 0.0) {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "a corner setback is a positive number of meters".to_string(),
            detail_json: format!(
                "{{\"corner\":{},\"setback\":{}}}",
                index,
                fmt_json_f64(setback)
            ),
            hint: Some(
                "setback > 0 (a zero setback leaves a degenerate three-sided corner)".to_string(),
            ),
        });
    }
    let names = &corner.blends;
    if names.len() < 3 {
        let name_refs: Vec<&str> = names.iter().map(String::as_str).collect();
        return Err(invalid_arg(
            "a corner names at least 3 blends",
            format!(
                "{{\"corner\":{},\"blends\":{}}}",
                index,
                fmt_str_slice_json(&name_refs)
            ),
        ));
    }

    let mut entries: Vec<&SurfaceBlend> = Vec::with_capacity(names.len());
    for blend_name in names {
        let found: Vec<usize> = blends
            .iter()
            .enumerate()
            .filter_map(|(k, b)| {
                if b.name.as_deref() == Some(blend_name.as_str()) {
                    Some(k)
                } else {
                    None
                }
            })
            .collect();
        if found.len() != 1 {
            return Err(invalid_arg(
                "a corner names its blends by their unique SurfaceBlend name",
                format!(
                    "{{\"corner\":{},\"blend\":{},\"matches\":{}}}",
                    index,
                    fmt_json_str(blend_name),
                    found.len()
                ),
            ));
        }
        let k = found[0];
        if claimed.contains(&k) {
            return Err(invalid_arg(
                "a blend belongs to at most one corner",
                format!(
                    "{{\"corner\":{},\"blend\":{}}}",
                    index,
                    fmt_json_str(blend_name)
                ),
            ));
        }
        let entry = &blends[k];
        let valid_const = matches!(entry.options.radius, BlendRadius::Constant(r) if r.is_finite() && r > 0.0);
        if !valid_const {
            return Err(invalid_arg(
                "a corner blend has a constant positive radius",
                format!(
                    "{{\"corner\":{},\"blend\":{},\"radius\":{}}}",
                    index,
                    fmt_json_str(blend_name),
                    fmt_radius_json(&entry.options.radius)
                ),
            ));
        }
        claimed.insert(k);
        entries.push(entry);
    }

    let n = entries.len();
    let mut faces: Vec<String> = vec![entries[0].between[0].clone(), entries[0].between[1].clone()];
    let mut order: Vec<usize> = vec![0];
    while order.len() < n {
        let last = faces[faces.len() - 1].as_str();
        let next_idx = entries.iter().enumerate().position(|(k, b)| {
            !order.contains(&k) && (b.between[0] == last || b.between[1] == last)
        });
        let Some(j) = next_idx else {
            break;
        };
        order.push(j);
        let entry = entries[j];
        let next = if entry.between[0] == last {
            &entry.between[1]
        } else {
            &entry.between[0]
        };
        if order.len() < n || next != &faces[0] {
            faces.push(next.clone());
        }
    }

    let unique_faces: BTreeSet<&str> = faces.iter().map(String::as_str).collect();
    if order.len() != n || faces.len() != n || unique_faces.len() != n {
        let name_refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let face_refs: Vec<&str> = faces.iter().map(String::as_str).collect();
        return Err(failed_precondition(
            "the corner's blends run between n faces in one cycle around a vertex",
            format!(
                "{{\"corner\":{},\"blends\":{},\"faces\":{}}}",
                index,
                fmt_str_slice_json(&name_refs),
                fmt_str_slice_json(&face_refs)
            ),
            Some("list the blends whose faces meet at one vertex, each face in exactly two of them"),
        ));
    }

    let mut at: Vec<usize> = Vec::with_capacity(n);
    for face in &faces {
        let found: Vec<usize> = out
            .iter()
            .enumerate()
            .filter_map(|(k, p)| {
                if p.name.as_deref() == Some(face.as_str()) {
                    Some(k)
                } else {
                    None
                }
            })
            .collect();
        if found.len() != 1 {
            return Err(invalid_arg(
                "corner blends name patches, each name unique in the call",
                format!(
                    "{{\"corner\":{},\"face\":{}}}",
                    index,
                    fmt_json_str(face)
                ),
            ));
        }
        at.push(found[0]);
    }

    let blend_of = |i: usize| entries[order[i % n]];
    let radius_of = |i: usize| match blend_of(i).options.radius {
        BlendRadius::Constant(r) => r,
        BlendRadius::Variable(_) => unreachable!(),
    };
    let tolerance = entries
        .iter()
        .map(|b| b.options.tolerance.unwrap_or(1e-5))
        .fold(0.0_f64, f64::max);

    let mut next_side: Vec<PatchSide> = Vec::with_capacity(n);
    let mut prev_side: Vec<PatchSide> = vec![PatchSide::U0; n];
    for i in 0..n {
        let s_i = &out[at[i]].surface;
        let s_next = &out[at[(i + 1) % n]].surface;
        let shared = shared_sides(s_i, s_next, tolerance);
        if shared.len() != 1 {
            return Err(failed_precondition(
                "neighbouring corner faces share exactly one whole side",
                format!(
                    "{{\"corner\":{},\"faces\":[{},{}],\"shared\":{}}}",
                    index,
                    fmt_json_str(&faces[i]),
                    fmt_json_str(&faces[(i + 1) % n]),
                    fmt_side_pairs_json(&shared)
                ),
                Some("build the faces from one curve network so each pair shares a side"),
            ));
        }
        next_side.push(shared[0][0]);
        prev_side[(i + 1) % n] = shared[0][1];
    }

    // Vertex common to every shared side.
    let s0 = &out[at[0]].surface;
    let vertex = [0.0, 1.0]
        .into_iter()
        .map(|f| side_point(s0, next_side[0], f))
        .find(|&v| {
            (0..n).all(|i| {
                let s_i = &out[at[i]].surface;
                [next_side[i], prev_side[i]].iter().all(|&side| {
                    [0.0, 1.0]
                        .iter()
                        .any(|&f| norm3(sub3(side_point(s_i, side, f), v)) <= tolerance)
                })
            })
        });
    let Some(vertex) = vertex else {
        let face_refs: Vec<&str> = faces.iter().map(String::as_str).collect();
        return Err(failed_precondition(
            "the corner's blends meet at one vertex",
            format!(
                "{{\"corner\":{},\"faces\":{}}}",
                index,
                fmt_str_slice_json(&face_refs)
            ),
            Some("name the blends of the edges that end at one common vertex"),
        ));
    };

    let end_at = |s: &NurbsSurface, side: PatchSide| -> usize {
        if norm3(sub3(side_point(s, side, 0.0), vertex))
            <= norm3(sub3(side_point(s, side, 1.0), vertex))
        {
            0
        } else {
            1
        }
    };

    let mut widths = Vec::with_capacity(n);
    for i in 0..n {
        let f_surf = &out[at[i]].surface;
        let g_surf = &out[at[(i + 1) % n]].surface;
        let s_f = next_side[i];
        if is_u_side(s_f) == is_u_side(prev_side[i]) {
            return Err(failed_precondition(
                "the two sides of a corner face at the vertex run along different directions",
                format!(
                    "{{\"corner\":{},\"face\":{},\"sides\":[{},{}]}}",
                    index,
                    fmt_json_str(&faces[i]),
                    fmt_json_str(prev_side[i].as_str()),
                    fmt_json_str(s_f.as_str())
                ),
                Some("each corner face meets the vertex with one u side and one v side"),
            ));
        }
        let t_hat = leaving(f_surf, s_f, end_at(f_surf, s_f));
        let into_f = leaving(f_surf, prev_side[i], end_at(f_surf, prev_side[i]));
        let other_g = next_side[(i + 1) % n];
        let into_g = leaving(g_surf, other_g, end_at(g_surf, other_g));
        let opening = angle_rad(across(into_f, t_hat), across(into_g, t_hat));
        if !(opening < (179.0 * PI) / 180.0) {
            return Err(failed_precondition(
                "the corner faces meet at a crease",
                format!(
                    "{{\"corner\":{},\"blend\":{},\"angle\":{}}}",
                    index,
                    fmt_json_str(blend_of(i).name.as_deref().unwrap_or("")),
                    fmt_json_f64(opening * DEGREES)
                ),
                Some("a corner joins blended creases"),
            ));
        }
        let r = radius_of(i);
        widths.push((r * cos(opening / 2.0)) / sin(opening / 2.0));
    }

    let max_width = widths.iter().copied().fold(0.0_f64, f64::max);
    let split = setback + max_width;
    let max_radius = (0..n).map(radius_of).fold(0.0_f64, f64::max);
    for i in 0..n {
        let s_i = &out[at[i]].surface;
        for side in [prev_side[i], next_side[i]] {
            let width = side_length(s_i, side);
            if !(split < width) {
                return Err(failed_precondition(
                    "the setback corner fits inside each face (contact width + setback < face extent)",
                    format!(
                        "{{\"corner\":{},\"face\":{},\"radius\":{},\"setback\":{},\"width\":{},\"contact\":{}}}",
                        index,
                        fmt_json_str(&faces[i]),
                        fmt_json_f64(max_radius),
                        fmt_json_f64(setback),
                        fmt_json_f64(width),
                        fmt_json_f64(max_width)
                    ),
                    Some("use a smaller radius or setback, or larger faces"),
                ));
            }
        }
    }

    let e = TRIM_OVERSHOOT;
    struct FaceStrips {
        next: Strip,
        prev: Strip,
        c: P3,
    }
    let mut strips: Vec<FaceStrips> = Vec::with_capacity(n);
    let mut trims: Vec<Vec<Vec<Point2>>> = Vec::with_capacity(n);
    for i in 0..n {
        let f_surf = &out[at[i]].surface;
        let s_n = next_side[i];
        let s_p = prev_side[i];
        let along_u = if is_u_side(s_n) { s_p } else { s_n };
        let along_v = if is_u_side(s_n) { s_n } else { s_p };
        let ((u0, u1), (v0, v1)) = surface_domain(f_surf);
        let eu = end_at(f_surf, along_u);
        let ev = end_at(f_surf, along_v);
        let fu = position_at(f_surf, along_u, eu, split);
        let fv = position_at(f_surf, along_v, ev, split);
        let us = lerp(u0, u1, fu);
        let vs = lerp(v0, v1, fv);
        let (u_a, u_b) = surface_split(f_surf, SurfaceDirection::U, us)?;
        let (near_u, far_u) = if eu == 0 { (u_a, u_b) } else { (u_b, u_a) };
        let halves = |s: &NurbsSurface| -> Result<(NurbsSurface, NurbsSurface), BevelError> {
            let (v_a, v_b) = surface_split(s, SurfaceDirection::V, vs)?;
            Ok(if ev == 0 { (v_a, v_b) } else { (v_b, v_a) })
        };
        let (_, near_far_v) = halves(&near_u)?;
        let (far_near_v, _) = halves(&far_u)?;
        let range_of = |end: usize, f: f64, near_side: bool| -> [f64; 2] {
            if (end == 0) == near_side {
                [0.0, f]
            } else {
                [f, 1.0]
            }
        };
        let strip_along_u = Strip {
            surface: far_near_v,
            ru: range_of(eu, fu, false),
            rv: range_of(ev, fv, true),
        };
        let strip_along_v = Strip {
            surface: near_far_v,
            ru: range_of(eu, fu, true),
            rv: range_of(ev, fv, false),
        };
        let (next_strip, prev_strip) = if is_u_side(s_n) {
            (strip_along_v, strip_along_u)
        } else {
            (strip_along_u, strip_along_v)
        };
        strips.push(FaceStrips {
            next: next_strip,
            prev: prev_strip,
            c: surface_point(f_surf, us, vs),
        });
        let cu = if eu == 0 { -e } else { 1.0 + e };
        let cv = if ev == 0 { -e } else { 1.0 + e };
        trims.push(vec![vec![
            [cu.min(fu), cv.min(fv)],
            [cu.max(fu), cv.min(fv)],
            [cu.max(fu), cv.max(fv)],
            [cu.min(fu), cv.max(fv)],
        ]]);
    }

    let mut results: Vec<BlendResult> = Vec::with_capacity(n);
    for i in 0..n {
        let blend = blend_of(i);
        let mut opts = blend.options.clone();
        opts.sides = None;
        let a = &strips[i].next;
        let b = &strips[(i + 1) % n].prev;
        let result = blend_surfaces(&a.surface, &b.surface, &opts).map_err(|err| {
            with_detail_kv(
                err,
                &format!(
                    "\"corner\":{},\"blend\":{}",
                    index,
                    fmt_json_str(blend.name.as_deref().unwrap_or(""))
                ),
            )
        })?;
        trims[i].push(result.trim_a.iter().map(|&p| a.map_point(p)).collect());
        trims[(i + 1) % n].push(result.trim_b.iter().map(|&p| b.map_point(p)).collect());
        results.push(result);
    }

    let join = 1e-6 + 1e-6 * split;
    let mut meet = 0.0_f64;
    let mut kink = 0.0_f64;
    let mut sides: Vec<Vec<FillBoundary>> = Vec::with_capacity(n);
    for i in 0..n {
        let blend = &results[i].blend;
        let d0 = norm3(sub3(side_point(blend, PatchSide::U0, 0.5), vertex));
        let d1 = norm3(sub3(side_point(blend, PatchSide::U1, 0.5), vertex));
        let end = if d0 <= d1 {
            PatchSide::U0
        } else {
            PatchSide::U1
        };
        let sa = &strips[i].next.surface;
        let sb = &strips[(i + 1) % n].prev.surface;
        let c_a = strips[i].c;
        let c_b = strips[(i + 1) % n].c;
        let p0 = side_point(blend, end, 0.0);
        let p1 = side_point(blend, end, 1.0);
        let chord_tol = 0.03 * norm3(sub3(p0, p1));
        let reach = |p: P3, s: &NurbsSurface, c: P3| -> Option<Carrier> {
            carrier(s, p, c, join).or_else(|| carrier(s, p, c, chord_tol))
        };
        let (pa, pb) = if reach(p0, sa, c_a).is_some() {
            (p0, p1)
        } else {
            (p1, p0)
        };
        let on_a = reach(pa, sa, c_a);
        let on_b = reach(pb, sb, c_b);
        for (on, p) in [(&on_a, pa), (&on_b, pb)] {
            if let Some(car) = on {
                let d_end = norm3(sub3(side_point(&car.surface, car.side, 0.0), p))
                    .min(norm3(sub3(side_point(&car.surface, car.side, 1.0), p)));
                meet = meet.max(d_end);
            }
        }
        let (Some(on_a), Some(on_b)) = (on_a, on_b) else {
            return Err(failed_precondition(
                "the face strips end on the blend end section",
                format!(
                    "{{\"corner\":{},\"blend\":{}}}",
                    index,
                    fmt_json_str(blend_of(i).name.as_deref().unwrap_or(""))
                ),
                Some("parametrize the faces orthogonally to the blended edges"),
            ));
        };
        let at_a = if norm3(sub3(p0, pa)) <= join { 0 } else { 1 };
        let at_b = 1 - at_a;
        let turn = |x: P3, y: P3| 180.0 - angle_rad(x, y) * DEGREES;
        let kink_a = turn(
            leaving(&on_a.surface, on_a.side, on_a.at),
            leaving(blend, end, at_a),
        );
        let kink_b = turn(
            leaving(&on_b.surface, on_b.side, on_b.at),
            leaving(blend, end, at_b),
        );
        let worst = kink_a.max(kink_b);
        let into = if end == PatchSide::U0 { 0 } else { 1 };
        let tilt_of = |strip: &NurbsSurface, c: P3, at_end: usize| -> f64 {
            let rail = leaving(
                blend,
                if at_end == 0 {
                    PatchSide::V0
                } else {
                    PatchSide::V1
                },
                into,
            );
            let mut best = 90.0_f64;
            for side in PATCH_SIDES {
                for end_idx in [0usize, 1usize] {
                    if norm3(sub3(side_point(strip, side, end_idx as f64), c)) <= join {
                        best = best.min((90.0 - angle_rad(leaving(strip, side, end_idx), rail) * DEGREES).abs());
                    }
                }
            }
            best
        };
        let tilt = tilt_of(sa, c_a, at_a).max(tilt_of(sb, c_b, at_b));
        if tilt > 1.0 {
            return Err(failed_precondition(
                "each face isoparm at the corner is orthogonal to the blended edge within 1 degree",
                format!(
                    "{{\"corner\":{},\"blend\":{},\"tilt\":{},\"kink\":{}}}",
                    index,
                    fmt_json_str(blend_of(i).name.as_deref().unwrap_or("")),
                    fmt_json_f64(tilt),
                    fmt_json_f64(worst)
                ),
                Some("parametrize the faces orthogonally to the blended edges"),
            ));
        }
        kink = kink.max(worst);
        sides.push(vec![
            FillBoundary::Surface {
                surface: on_a.surface,
                side: on_a.side,
                range: None,
            },
            FillBoundary::Surface {
                surface: blend.clone(),
                side: end,
                range: None,
            },
            FillBoundary::Surface {
                surface: on_b.surface,
                side: on_b.side,
                range: None,
            },
        ]);
    }

    let fill = fill_n(&FillOptions {
        boundaries: sides,
        continuity: Some(continuity.to_continuity()),
        tolerance: if meet > 1e-6 { Some(2.0 * meet) } else { None },
    })
    .map_err(|err| with_detail_kv(err, &format!("\"corner\":{index}")))?;

    let mut blend_patches = Vec::with_capacity(n);
    for i in 0..n {
        let pa = &out[at[i]];
        let pb = &out[at[(i + 1) % n]];
        blend_patches.push(blend_patch(pa, pb, blend_of(i), &results[i]));
    }
    let trims_owned = trims;
    for (i, face_trims) in trims_owned.into_iter().enumerate() {
        let idx = at[i];
        let spec = out[idx].clone();
        out[idx] = with_trims(spec, face_trims);
    }
    let flip = out[at[0]].flip;
    out.extend(blend_patches);
    for (k, surface) in fill.patches.into_iter().enumerate() {
        out.push(SurfacePatch {
            name: Some(format!("{name}-{k}")),
            surface,
            trims: Vec::new(),
            imprints: Vec::new(),
            flip,
            inflections: None,
            transition: Some(PatchTransition {
                kind: TransitionKind::Corner,
                continuity,
                gap: None,
            }),
            support: None,
        });
    }

    let worst_angle = |edge: FillEdgeKind| -> f64 {
        fill.residual
            .iter()
            .filter(|r| r.edge == edge)
            .map(|r| r.angle)
            .fold(0.0_f64, f64::max)
    };
    let worst_side_gap = fill
        .residual
        .iter()
        .filter(|r| r.edge == FillEdgeKind::Side)
        .map(|r| r.gap)
        .fold(0.0_f64, f64::max);
    let curvature_ratio = fill
        .residual
        .iter()
        .filter(|r| r.edge == FillEdgeKind::Side)
        .map(|r| r.curvature * radius_of(r.index))
        .fold(0.0_f64, f64::max);

    Ok(CornerReport {
        corner: name,
        blends: names.clone(),
        faces,
        setback,
        split,
        kink,
        continuity,
        residual: CornerResidual {
            side_angle: worst_angle(FillEdgeKind::Side),
            spoke_angle: worst_angle(FillEdgeKind::Spoke),
            gap: worst_side_gap,
            side_curvature_ratio: curvature_ratio,
            normal_spread: fill.normal_spread,
        },
    })
}

/// Apply `corners`, then remaining `blends` to a patch list in order.
///
/// Each blend adds its trim region to its two patches (whose surfaces stay unchanged) and appends
/// the blend patch. A blend whose adaptive fit stops above `tolerance / 2` emits a warning in
/// `ResolveBlendsResult::diagnostics`.
pub fn resolve_blends(
    patches: &[SurfacePatch],
    blends: &[SurfaceBlend],
    corners: &[SurfaceCorner],
) -> Result<ResolveBlendsResult, BevelError> {
    let mut out = patches.to_vec();
    let mut reports = Vec::new();
    let mut diagnostics = Vec::new();
    let mut claimed = BTreeSet::new();

    for (index, corner) in corners.iter().enumerate() {
        let report = resolve_corner(&mut out, blends, corner, index, &mut claimed)?;
        reports.push(BlendResolveReport::Corner(report));
    }

    for (index, blend) in blends.iter().enumerate() {
        if claimed.contains(&index) {
            continue;
        }
        let find_unique = |out: &[SurfacePatch], target: &str| -> Option<usize> {
            let found: Vec<usize> = out
                .iter()
                .enumerate()
                .filter_map(|(k, p)| {
                    if p.name.as_deref() == Some(target) {
                        Some(k)
                    } else {
                        None
                    }
                })
                .collect();
            if found.len() == 1 {
                Some(found[0])
            } else {
                None
            }
        };
        let ia = find_unique(&out, &blend.between[0]);
        let ib = find_unique(&out, &blend.between[1]);
        let (Some(ia), Some(ib)) = (ia, ib) else {
            return Err(invalid_arg(
                "a blend names two distinct patches, each name unique in the call",
                format!(
                    "{{\"blend\":{},\"between\":[{},{}]}}",
                    index,
                    fmt_json_str(&blend.between[0]),
                    fmt_json_str(&blend.between[1])
                ),
            ));
        };
        if ia == ib {
            return Err(invalid_arg(
                "a blend names two distinct patches, each name unique in the call",
                format!(
                    "{{\"blend\":{},\"between\":[{},{}]}}",
                    index,
                    fmt_json_str(&blend.between[0]),
                    fmt_json_str(&blend.between[1])
                ),
            ));
        }
        let pa = out[ia].clone();
        let pb = out[ib].clone();
        let result = blend_surfaces(&pa.surface, &pb.surface, &blend.options)
            .map_err(|err| with_detail_kv(err, &format!("\"blend\":{index}")))?;
        let blend_p = blend_patch(&pa, &pb, blend, &result);
        out[ia] = with_trims(pa, vec![result.trim_a.clone()]);
        out[ib] = with_trims(pb, vec![result.trim_b.clone()]);
        out.push(blend_p);

        let report = BlendReport {
            between: blend.between.clone(),
            sides: result.sides,
            setback: result.setback,
            gap: result.gap,
        };
        let tolerance = blend.options.tolerance.unwrap_or(1e-5);
        if blend.options.control_points.is_none() && result.gap > tolerance / 2.0 {
            let bname = blend.name.as_deref().unwrap_or("blend");
            let mut detail = report.to_json();
            detail.pop(); // remove trailing '}'
            detail.push_str(&format!(",\"tolerance\":{}}}", fmt_json_f64(tolerance)));
            diagnostics.push(
                OpDiagnosticMsg::warn(format!(
                    "blend {bname} leaves its contact sides {} m from the trim edges (above tolerance / 2): more control points would ripple it, or it reached 64",
                    result.gap
                ))
                .with_detail(detail),
            );
        }
        reports.push(BlendResolveReport::Blend(report));
    }

    Ok(ResolveBlendsResult {
        patches: out,
        reports,
        diagnostics,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::freeform::quality_check::{
        check_surface_quality, AchievedContinuity, SurfaceQualityInput, SurfaceQualityOptions,
    };
    use crate::freeform::types::{Continuity, EdgeClass, NamedSurface};
    use crate::nurbs::construct::interpolate_grid;
    use crate::nurbs::types::{InterpolateGridOptions, Parametrization};

    fn grid_patch(x0: f64, x1: f64, f: impl Fn(f64, f64) -> f64) -> NurbsSurface {
        let mut rows = Vec::with_capacity(4);
        for i in 0..4 {
            let mut row = Vec::with_capacity(4);
            let x = x0 + ((x1 - x0) * (i as f64)) / 3.0;
            for j in 0..4 {
                let y = -0.5 + (j as f64) / 3.0;
                row.push([x, y, f(x, y)]);
            }
            rows.push(row);
        }
        interpolate_grid(
            &rows,
            &InterpolateGridOptions {
                degree_u: None,
                degree_v: None,
                parametrization: Some(Parametrization::Uniform),
            },
        )
        .expect("grid_patch")
    }

    fn wavy_patch(x0: f64, x1: f64, f: impl Fn(f64, f64) -> f64) -> NurbsSurface {
        let mut rows = Vec::with_capacity(7);
        for i in 0..7 {
            let mut row = Vec::with_capacity(7);
            let x = x0 + ((x1 - x0) * (i as f64)) / 6.0;
            for j in 0..7 {
                let y = -0.5 + (j as f64) / 6.0;
                row.push([x, y, f(x, y)]);
            }
            rows.push(row);
        }
        interpolate_grid(
            &rows,
            &InterpolateGridOptions {
                degree_u: None,
                degree_v: None,
                parametrization: Some(Parametrization::Uniform),
            },
        )
        .expect("wavy_patch")
    }

    fn crown(y: f64) -> f64 {
        0.06 * (1.0 - y * y)
    }

    fn hood() -> NurbsSurface {
        grid_patch(-0.4, 0.0, |x, y| crown(y) + 0.05 * x)
    }

    fn fender() -> NurbsSurface {
        grid_patch(0.0, 0.4, |x, y| crown(y) - 0.4 * x - 0.3 * x * x)
    }

    fn quad(a: P3, b: P3, c: P3, d: P3) -> NurbsSurface {
        NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![a, b, c, d],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn simple_patch(name: &str, surface: NurbsSurface) -> SurfacePatch {
        SurfacePatch {
            name: Some(name.to_string()),
            surface,
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        }
    }

    fn polygon_area(ring: &[Point2]) -> f64 {
        let mut a = 0.0;
        for i in 0..ring.len() {
            let p = ring[i];
            let q = ring[(i + 1) % ring.len()];
            a += p[0] * q[1] - q[0] * p[1];
        }
        0.5 * a
    }

    fn point_in_poly(ring: &[Point2], pt: Point2) -> bool {
        let mut inside = false;
        let n = ring.len();
        let mut j = n - 1;
        for i in 0..n {
            let xi = ring[i][0];
            let yi = ring[i][1];
            let xj = ring[j][0];
            let yj = ring[j][1];
            let intersect = ((yi > pt[1]) != (yj > pt[1]))
                && (pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi);
            if intersect {
                inside = !inside;
            }
            j = i;
        }
        inside
    }

    #[test]
    fn rolls_constant_radius_g1_fillet_with_valid_trims_and_quality() {
        let a = hood();
        let b = fender();
        let r = 0.004;
        let res = blend_surfaces(&a, &b, &BlendOptions::constant(r)).expect("G1 blend");
        assert_eq!(res.sides, [PatchSide::U1, PatchSide::U0]);
        let kink = 0.05_f64.atan() - (-0.4_f64).atan();
        let est = r * (kink / 2.0).tan();
        assert!(res.setback[0] > est * 0.8);
        assert!(res.setback[1] < est * 1.25);
        assert!(res.gap <= 5e-6);

        // Trim rings are CCW and enclose the shared side strip only.
        assert!(polygon_area(&res.trim_a) > 0.0);
        assert!(polygon_area(&res.trim_b) > 0.0);
        assert!(point_in_poly(&res.trim_a, [0.9999, 0.5]));
        assert!(!point_in_poly(&res.trim_a, [0.9, 0.5]));
        assert!(point_in_poly(&res.trim_b, [0.0001, 0.5]));
        assert!(!point_in_poly(&res.trim_b, [0.1, 0.5]));

        let named = vec![
            NamedSurface {
                name: "hood".into(),
                surface: a,
                inflections: None,
                transition: None,
                trims: vec![res.trim_a],
                seams: Vec::new(),
                chord: None,
                angle: None,
            },
            NamedSurface {
                name: "blend".into(),
                surface: res.blend,
                inflections: None,
                transition: Some(PatchTransition {
                    kind: TransitionKind::Blend,
                    continuity: TransitionContinuity::G1,
                    gap: None,
                }),
                trims: Vec::new(),
                seams: Vec::new(),
                chord: None,
                angle: None,
            },
            NamedSurface {
                name: "fender".into(),
                surface: b,
                inflections: None,
                transition: None,
                trims: vec![res.trim_b],
                seams: Vec::new(),
                chord: None,
                angle: None,
            },
        ];
        let report = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &named,
                curves: &[],
            },
            &SurfaceQualityOptions::default(),
        )
        .expect("quality check");
        assert_eq!(report.edges.len(), 2);
        assert!(report
            .edges
            .iter()
            .all(|e| e.class == EdgeClass::Blend && e.achieved >= AchievedContinuity::G1));
    }

    #[test]
    fn rolls_g2_quintic_blend_matching_cross_curvature() {
        let a = hood();
        let b = fender();
        let mut opts = BlendOptions::constant(0.004);
        opts.continuity = Some(TransitionContinuity::G2);
        let res = blend_surfaces(&a, &b, &opts).expect("G2 blend");
        assert_eq!(res.blend.degree_v, 5);

        let named = vec![
            NamedSurface {
                name: "a".into(),
                surface: a,
                inflections: None,
                transition: None,
                trims: vec![res.trim_a],
                seams: Vec::new(),
                chord: None,
                angle: None,
            },
            NamedSurface {
                name: "roll".into(),
                surface: res.blend,
                inflections: None,
                transition: Some(PatchTransition {
                    kind: TransitionKind::Blend,
                    continuity: TransitionContinuity::G2,
                    gap: None,
                }),
                trims: Vec::new(),
                seams: Vec::new(),
                chord: None,
                angle: None,
            },
            NamedSurface {
                name: "b".into(),
                surface: b,
                inflections: None,
                transition: None,
                trims: vec![res.trim_b],
                seams: Vec::new(),
                chord: None,
                angle: None,
            },
        ];
        let qopts = SurfaceQualityOptions {
            continuity: Some(Continuity::G2),
            angle: Some(0.5),
            ..Default::default()
        };
        let report = check_surface_quality(
            SurfaceQualityInput {
                surfaces: &named,
                curves: &[],
            },
            &qopts,
        )
        .expect("quality check");
        assert_eq!(report.edges.len(), 2);
        assert!(report
            .edges
            .iter()
            .all(|e| e.achieved >= AchievedContinuity::G2));
    }

    #[test]
    fn variable_radius_and_runout_and_adaptive_control_points() {
        let a = hood();
        let b = fender();
        let var = blend_surfaces(
            &a,
            &b,
            &BlendOptions::variable(vec![[0.0, 0.002], [1.0, 0.005]]),
        )
        .expect("variable blend");
        assert!(var.setback[1] / var.setback[0] > 2.0);

        // Run-out at t = 0: orient_like may reverse u, so exactly one end column is collapsed.
        let runout = blend_surfaces(
            &a,
            &b,
            &BlendOptions::variable(vec![[0.0, 0.0], [0.4, 0.004], [1.0, 0.004]]),
        )
        .expect("run-out blend");
        assert_eq!(runout.setback[0], 0.0);
        assert!(runout.setback[1] > 0.0);
        let col_collapsed = |row: usize| -> bool {
            let p0 = runout.blend.point_at(row, 0);
            (1..runout.blend.nv).all(|j| norm3(sub3(runout.blend.point_at(row, j), p0)) < 1e-12)
        };
        assert_ne!(col_collapsed(0), col_collapsed(runout.blend.nu - 1));

        // Adaptive refinement on a wavy crease
        let wave = |y: f64| 0.03 * (3.0 * y).sin();
        let wa = wavy_patch(-0.4, 0.0, |x, y| wave(y) + 0.05 * x);
        let wb = wavy_patch(0.0, 0.4, |x, y| wave(y) - 0.4 * x - 0.3 * x * x);
        let mut adaptive_opts = BlendOptions::constant(0.012);
        adaptive_opts.continuity = Some(TransitionContinuity::G2);
        let fit = blend_surfaces(&wa, &wb, &adaptive_opts).expect("adaptive fit");
        let mut fixed_opts = adaptive_opts.clone();
        fixed_opts.control_points = Some(8);
        let fixed = blend_surfaces(&wa, &wb, &fixed_opts).expect("fixed fit");
        assert!(fit.gap <= 5e-6);
        assert!(fit.blend.nu > 8);
        assert!(fixed.gap > 1e-5);
    }

    #[test]
    fn blend_rejects_invalid_arguments_and_preconditions() {
        let a = hood();
        let b = fender();

        // Tangent joint
        let flat_a = grid_patch(-0.4, 0.0, |x, _| 0.1 * x);
        let flat_b = grid_patch(0.0, 0.4, |x, _| 0.1 * x);
        let smooth = blend_surfaces(&flat_a, &flat_b, &BlendOptions::constant(0.003));
        assert_eq!(smooth.unwrap_err().code, "model-precondition");

        // Oversized radius
        let huge = blend_surfaces(&a, &b, &BlendOptions::constant(50.0));
        assert_eq!(huge.unwrap_err().code, "model-precondition");

        // Negative radius
        let neg = blend_surfaces(&a, &b, &BlendOptions::constant(-1.0));
        assert_eq!(neg.unwrap_err().code, "model-invalid-argument");

        // Zero between positive stations
        let mid_zero = blend_surfaces(
            &a,
            &b,
            &BlendOptions::variable(vec![[0.0, 0.003], [0.5, 0.0], [1.0, 0.003]]),
        );
        assert_eq!(mid_zero.unwrap_err().code, "model-invalid-argument");

        // Non-touching patches
        let apart = blend_surfaces(&a, &grid_patch(1.0, 2.0, |_, _| 0.0), &BlendOptions::constant(0.003));
        assert_eq!(apart.unwrap_err().code, "model-precondition");

        // Unknown patch in resolve_blends
        let bad = resolve_blends(
            &[simple_patch("hood", a)],
            &[SurfaceBlend {
                between: ["hood".into(), "nope".into()],
                name: None,
                options: BlendOptions::constant(0.003),
            }],
            &[],
        );
        assert_eq!(bad.unwrap_err().code, "model-invalid-argument");
    }

    #[test]
    fn resolve_blends_handles_standalone_blend_and_3way_setback_corner() {
        // Standalone blend
        let patches = vec![
            simple_patch("hood", hood()),
            simple_patch("fender", fender()),
        ];
        let blends = vec![SurfaceBlend {
            between: ["hood".into(), "fender".into()],
            name: Some("shoulder".into()),
            options: BlendOptions::constant(0.003),
        }];
        let standalone = resolve_blends(&patches, &blends, &[]).expect("standalone blend");
        assert_eq!(standalone.patches.len(), 3);
        assert_eq!(standalone.patches[2].name.as_deref(), Some("shoulder"));
        assert_eq!(standalone.patches[0].trims.len(), 1);
        assert_eq!(standalone.patches[1].trims.len(), 1);
        assert_eq!(standalone.reports.len(), 1);

        // 3-way setback corner on a box corner (both G1 and G2)
        let l = 0.1;
        let o = [0.0, 0.0, 0.0];
        let faces = vec![
            simple_patch("x0", quad(o, [0.0, l, 0.0], [0.0, 0.0, l], [0.0, l, l])),
            simple_patch("y0", quad(o, [0.0, 0.0, l], [l, 0.0, 0.0], [l, 0.0, l])),
            simple_patch("z0", quad(o, [l, 0.0, 0.0], [0.0, l, 0.0], [l, l, 0.0])),
        ];
        let r = 0.01;
        for continuity in [TransitionContinuity::G1, TransitionContinuity::G2] {
            let mut opts = BlendOptions::constant(r);
            opts.continuity = Some(continuity);
            let corner_blends = vec![
                SurfaceBlend {
                    between: ["x0".into(), "y0".into()],
                    name: Some("knee".into()),
                    options: opts.clone(),
                },
                SurfaceBlend {
                    between: ["y0".into(), "z0".into()],
                    name: Some("edge".into()),
                    options: opts.clone(),
                },
                SurfaceBlend {
                    between: ["z0".into(), "x0".into()],
                    name: Some("tail".into()),
                    options: opts,
                },
            ];
            let corners = vec![SurfaceCorner {
                blends: vec!["knee".into(), "edge".into(), "tail".into()],
                setback: 0.005,
                continuity: Some(continuity),
                name: Some("tip".into()),
            }];
            let resolved = resolve_blends(&faces, &corner_blends, &corners).expect("3-way corner");
            let names: Vec<&str> = resolved
                .patches
                .iter()
                .map(|p| p.name.as_deref().unwrap_or(""))
                .collect();
            assert_eq!(
                names,
                vec!["x0", "y0", "z0", "knee", "edge", "tail", "tip-0", "tip-1", "tip-2"]
            );
            for face_idx in 0..3 {
                assert_eq!(resolved.patches[face_idx].trims.len(), 3);
            }
            let BlendResolveReport::Corner(rep) = &resolved.reports[0] else {
                panic!("expected corner report");
            };
            assert!(rep.residual.side_angle <= 0.1);
            assert!(rep.residual.spoke_angle <= 0.1);
            assert!(rep.residual.gap < 1e-6);
            assert!(rep.residual.normal_spread < 90.0);
            assert!(rep.kink < 0.01);
            if continuity == TransitionContinuity::G2 {
                assert!(rep.residual.side_curvature_ratio < 0.01);
            } else {
                assert!(rep.residual.side_curvature_ratio > 0.1);
            }
        }
    }

    #[test]
    fn corner_holds_face_isoparms_orthogonal_within_one_degree() {
        let l = 0.1;
        let o = [0.0, 0.0, 0.0];
        let skewed = |deg: f64| -> Vec<SurfacePatch> {
            let a = (deg * PI) / 180.0;
            let ex = [l, 0.0, 0.0];
            let ey = [l * a.sin(), l * a.cos(), 0.0];
            let ez = [0.0, l * a.sin(), l * a.cos()];
            let face = |u: P3, v: P3| quad(o, u, v, add3(u, v));
            vec![
                simple_patch("x0", face(ey, ez)),
                simple_patch("y0", face(ez, ex)),
                simple_patch("z0", face(ex, ey)),
            ]
        };
        let r = 0.01;
        let corner_blends = vec![
            SurfaceBlend {
                between: ["x0".into(), "y0".into()],
                name: Some("knee".into()),
                options: BlendOptions::constant(r),
            },
            SurfaceBlend {
                between: ["y0".into(), "z0".into()],
                name: Some("edge".into()),
                options: BlendOptions::constant(r),
            },
            SurfaceBlend {
                between: ["z0".into(), "x0".into()],
                name: Some("tail".into()),
                options: BlendOptions::constant(r),
            },
        ];
        let corners = vec![SurfaceCorner {
            blends: vec!["knee".into(), "edge".into(), "tail".into()],
            setback: 0.005,
            continuity: Some(TransitionContinuity::G1),
            name: Some("tip".into()),
        }];

        let near = resolve_blends(&skewed(0.5), &corner_blends, &corners).expect("0.5 deg skew");
        let BlendResolveReport::Corner(rep) = &near.reports[0] else {
            panic!("expected corner report");
        };
        assert!(rep.kink > 0.5);
        assert!(rep.residual.side_angle <= 0.1);

        let off = resolve_blends(&skewed(1.5), &corner_blends, &corners);
        let err = off.unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"tilt\":"));
    }

    #[test]
    fn corner_rejects_zero_setback_oversized_setback_and_bad_cycles() {
        let l = 0.1;
        let o = [0.0, 0.0, 0.0];
        let faces = vec![
            simple_patch("x0", quad(o, [0.0, l, 0.0], [0.0, 0.0, l], [0.0, l, l])),
            simple_patch("y0", quad(o, [0.0, 0.0, l], [l, 0.0, 0.0], [l, 0.0, l])),
            simple_patch("z0", quad(o, [l, 0.0, 0.0], [0.0, l, 0.0], [l, l, 0.0])),
        ];
        let r = 0.01;
        let corner_blends = vec![
            SurfaceBlend {
                between: ["x0".into(), "y0".into()],
                name: Some("knee".into()),
                options: BlendOptions::constant(r),
            },
            SurfaceBlend {
                between: ["y0".into(), "z0".into()],
                name: Some("edge".into()),
                options: BlendOptions::constant(r),
            },
            SurfaceBlend {
                between: ["z0".into(), "x0".into()],
                name: Some("tail".into()),
                options: BlendOptions::constant(r),
            },
        ];

        // Zero setback rejected with hint mentioning setback > 0.
        let zero = resolve_blends(
            &faces,
            &corner_blends,
            &[SurfaceCorner {
                blends: vec!["knee".into(), "edge".into(), "tail".into()],
                setback: 0.0,
                continuity: Some(TransitionContinuity::G1),
                name: Some("tip".into()),
            }],
        )
        .unwrap_err();
        assert_eq!(zero.code, "model-invalid-argument");
        assert!(zero.hint.as_deref().unwrap_or("").contains("setback > 0"));

        // Oversized setback does not fit faces.
        let huge = resolve_blends(
            &faces,
            &corner_blends,
            &[SurfaceCorner {
                blends: vec!["knee".into(), "edge".into(), "tail".into()],
                setback: 0.095,
                continuity: Some(TransitionContinuity::G1),
                name: Some("tip".into()),
            }],
        )
        .unwrap_err();
        assert_eq!(huge.code, "model-precondition");
        assert!(huge.detail_json.contains("\"face\":\"x0\""));

        // Fewer than 3 blends rejected.
        let apart = resolve_blends(
            &faces,
            &corner_blends,
            &[SurfaceCorner {
                blends: vec!["knee".into(), "edge".into()],
                setback: 0.005,
                continuity: None,
                name: None,
            }],
        )
        .unwrap_err();
        assert_eq!(apart.code, "model-invalid-argument");

        // Non-cycle of 3 blends rejected.
        let mut faces_with_w = faces;
        faces_with_w.push(simple_patch(
            "w",
            quad([1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [2.0, 0.0, 0.0], [2.0, 1.0, 0.0]),
        ));
        let mut bad_blends = corner_blends;
        bad_blends[2] = SurfaceBlend {
            between: ["z0".into(), "w".into()],
            name: Some("tail".into()),
            options: BlendOptions::constant(r),
        };
        let away = resolve_blends(
            &faces_with_w,
            &bad_blends,
            &[SurfaceCorner {
                blends: vec!["knee".into(), "edge".into(), "tail".into()],
                setback: 0.005,
                continuity: None,
                name: None,
            }],
        )
        .unwrap_err();
        assert_eq!(away.code, "model-precondition");
    }
}
