//! Surface-quality views: vertex curvature field, diverging curvature shading,
//! reflection phase, zebra stripes, and curvature combs, matching
//! `packages/modeling/src/surface-analysis.ts`.

use std::collections::{BTreeMap, BTreeSet};
use std::f64::consts::PI;

use crate::dmath::{atan2, cos, sin};
use crate::nurbs::basis::{check_curve, check_surface, domain, surface_domain};
use crate::nurbs::eval::{curve_curvature, surface_curvature, surface_derivatives, surface_point};

use super::types::{
    cross3, dot3, failed_precondition, fmt_json_f64, invalid_arg, sub3, unit3, with_detail_kv,
    BevelError, NurbsCurve, NurbsSurface, P3,
};

/// Render-mesh buffers passed into [`surface_field`].
#[derive(Debug, Clone, Copy)]
pub struct AnalysisMeshInput<'a> {
    /// Packed float32 xyz vertex positions (`3 * vertex_count`).
    pub positions: &'a [f32],
    /// Optional packed float32 xyz vertex normals (`3 * vertex_count`).
    pub normals: Option<&'a [f32]>,
    /// Optional packed float32 normalized patch domain coordinates (`2 * vertex_count`, e.g. `uv1`..`uv7`).
    pub domain_uv: Option<&'a [f32]>,
    /// Triangle-list vertex indices (`3 * triangle_count`).
    pub indices: &'a [u32],
}

/// Normals, Gaussian/mean curvatures, and exact patch parameters for every render vertex.
#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceField {
    pub positions: Vec<f64>,
    pub normals: Vec<f64>,
    pub indices: Vec<u32>,
    pub gaussian: Vec<f64>,
    pub mean: Vec<f64>,
    /// Patch index (into the given surfaces) of exact vertices, `-1` for mesh estimates.
    pub patch: Vec<i32>,
    /// Patch parameters `(u, v)` of exact vertices (`2 * vertex_count`).
    pub parameters: Vec<f64>,
    pub exact_vertices: usize,
}

/// Triangles with per-vertex linear RGBA colors, ready for an unlit vertex-color material.
#[derive(Debug, Clone, PartialEq)]
pub struct ColoredTriangles {
    pub positions: Vec<f32>,
    pub colors: Vec<f32>,
    pub triangles: usize,
}

/// Options for [`surface_field`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SurfaceFieldOptions {
    /// Largest distance between a render vertex and its patch point to count as exact (default `2e-5` m).
    pub tolerance: Option<f64>,
}

/// Curvature quantity mapped by [`curvature_shading`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum CurvatureKind {
    Gaussian,
    Mean,
}

impl CurvatureKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Gaussian => "gaussian",
            Self::Mean => "mean",
        }
    }
}

/// Options for [`curvature_shading`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CurvatureShadingOptions {
    pub kind: CurvatureKind,
    /// Value mapped to the ends of the diverging ramp (`1/m^2` for Gaussian, `1/m` for mean);
    /// default per scene: 95th percentile of `|value|` (fallback `1.0`).
    pub range: Option<f64>,
}

/// Curvature-shaded triangles together with the resolved scale range and curvature kind.
#[derive(Debug, Clone, PartialEq)]
pub struct CurvatureShadingResult {
    pub positions: Vec<f32>,
    pub colors: Vec<f32>,
    pub triangles: usize,
    pub range: f64,
    pub kind: CurvatureKind,
}

impl CurvatureShadingResult {
    pub fn into_colored_triangles(self) -> ColoredTriangles {
        ColoredTriangles {
            positions: self.positions,
            colors: self.colors,
            triangles: self.triangles,
        }
    }
}

/// View and light-tube parameters for [`reflection_phase`] and [`zebra_stripes`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ZebraOptions {
    /// Eye position (perspective view). Mutually exclusive with `direction`.
    pub eye: Option<P3>,
    /// Direction from the subject toward the eye (orthographic view). Mutually exclusive with `eye`.
    pub direction: Option<P3>,
    /// Screen right axis of the camera.
    pub right: P3,
    /// Screen up axis of the camera.
    pub up: P3,
    /// Angular width of one light-tube stripe in degrees (default `4.0`, in `(0, 90]`).
    pub width: Option<f64>,
    /// Stripe direction, degrees counter-clockwise from screen right (default `0.0`: horizontal).
    pub orientation: Option<f64>,
    /// Largest triangle subdivision depth where stripes cross densely (default `3`, in `0..=6`).
    pub refine: Option<usize>,
}

/// Shared reflection-line field used by [`zebra_stripes`] and `highlight::field_of`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReflectionPhase {
    ortho_view: Option<P3>,
    eye: P3,
    axis: P3,
    e1: P3,
    e2: P3,
    step: f64,
    /// Value range of one full turn (`2*pi / step`).
    pub period: f64,
}

impl ReflectionPhase {
    /// Reflected view ray at point `p` with unit normal `n`.
    #[inline]
    pub fn reflected(&self, p: P3, n: P3) -> P3 {
        let view = match self.ortho_view {
            Some(v) => v,
            None => unit3(sub3(p, self.eye)),
        };
        let k = 2.0 * dot3(view, n);
        [view[0] - k * n[0], view[1] - k * n[1], view[2] - k * n[2]]
    }

    /// Angle of the reflected ray around the stripe axis divided by the stripe width.
    /// Stripe borders (reflection lines) lie at integer values.
    #[inline]
    pub fn phase(&self, p: P3, n: P3) -> f64 {
        let r = self.reflected(p, n);
        atan2(dot3(r, self.e2), dot3(r, self.e1)) / self.step
    }

    /// Absolute cosine of the angle between the reflected ray and the stripe axis (`1.0` at the pole).
    #[inline]
    pub fn axial(&self, p: P3, n: P3) -> f64 {
        dot3(unit3(self.reflected(p, n)), self.axis).abs()
    }
}

/// Options for [`curvature_comb`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CombOptions {
    /// Samples along the curve (default `64`, in `2..=1024`).
    pub samples: Option<usize>,
    /// Tooth length per unit curvature in `m^2`; default sizes the longest tooth to 15% of curve length.
    pub scale: Option<f64>,
}

/// Line-list curvature comb: teeth from curve points to tips, followed by the tip envelope.
#[derive(Debug, Clone, PartialEq)]
pub struct CurvatureComb {
    pub positions: Vec<f32>,
    pub colors: Vec<f32>,
    pub scale: f64,
    pub max_curvature: f64,
}

// ---- diverging color ramp constants ---------------------------------------------------------

const NEGATIVE: P3 = [0.15, 0.3, 0.95];
const ZERO: P3 = [0.96, 0.96, 0.96];
const POSITIVE: P3 = [0.92, 0.18, 0.12];

/// Linear stripe colors (display 0.94 and 0.06, squared).
const LIGHT: [f32; 4] = [0.8836, 0.8836, 0.8836, 1.0];
const DARK: [f32; 4] = [0.0036, 0.0036, 0.0049, 1.0];

/// Curvature comb tooth and envelope RGBA colors.
const TOOTH: [f32; 4] = [0.2, 0.75, 1.0, 1.0];
const ENVELOPE: [f32; 4] = [1.0, 0.55, 0.1, 1.0];

#[inline]
fn read3(data: &[f64], i: usize) -> P3 {
    let o = 3 * i;
    [data[o], data[o + 1], data[o + 2]]
}

#[inline]
fn canonical_f32_bits(v: f32) -> u32 {
    if v == 0.0 {
        0.0f32.to_bits()
    } else if v.is_nan() {
        f32::NAN.to_bits()
    } else {
        v.to_bits()
    }
}

#[inline]
fn canonical_f64_bits(v: f64) -> u64 {
    if v == 0.0 {
        0.0f64.to_bits()
    } else if v.is_nan() {
        f64::NAN.to_bits()
    } else {
        v.to_bits()
    }
}

/// Solve a 3x3 linear system via Cramer's rule, returning `[0, 0, 0]` when `|det| <= 1e-30`.
fn solve3(m: [f64; 9], r: [f64; 3]) -> [f64; 3] {
    let det = |q: [f64; 9]| -> f64 {
        q[0] * (q[4] * q[8] - q[5] * q[7]) - q[1] * (q[3] * q[8] - q[5] * q[6])
            + q[2] * (q[3] * q[7] - q[4] * q[6])
    };
    let d = det(m);
    if !(d.abs() > 1e-30) {
        return [0.0, 0.0, 0.0];
    }
    let col = |k: usize| -> [f64; 9] {
        let mut out = m;
        out[k] = r[0];
        out[3 + k] = r[1];
        out[6 + k] = r[2];
        out
    };
    [det(col(0)) / d, det(col(1)) / d, det(col(2)) / d]
}

/// Quadric `z = a x^2 + b x y + c y^2` fitted to neighbours in the tangent frame of `n`.
fn fit_curvature(p: P3, n: P3, neighbours: &[P3]) -> [f64; 2] {
    let helper = if n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let e1 = unit3(cross3(n, helper));
    let e2 = cross3(n, e1);
    let mut m = [0.0f64; 9];
    let mut r = [0.0f64; 3];
    for &q in neighbours {
        let d = sub3(q, p);
        let x = dot3(d, e1);
        let y = dot3(d, e2);
        let z = dot3(d, n);
        let row = [x * x, x * y, y * y];
        for i in 0..3 {
            r[i] += row[i] * z;
            for j in 0..3 {
                m[3 * i + j] += row[i] * row[j];
            }
        }
    }
    let [a, b, c] = solve3(m, r);
    [4.0 * a * c - b * b, a + c]
}

struct PatchBox {
    lo: P3,
    hi: P3,
    domain: ((f64, f64), (f64, f64)),
}

/// Compute normals and Gaussian/mean curvatures for every vertex of a triangulated mesh.
///
/// Vertices whose normalized domain UVs map onto one of `surfaces` within `tolerance` use
/// exact NURBS derivatives and curvatures (with one Gauss-Newton step to remove f32 UV rounding);
/// all remaining vertices fit a local quadric over their smooth welded 1-ring (or 2-ring when
/// the 1-ring has fewer than 5 vertices).
pub fn surface_field(
    mesh: AnalysisMeshInput<'_>,
    surfaces: &[NurbsSurface],
    options: SurfaceFieldOptions,
) -> Result<SurfaceField, BevelError> {
    let tolerance = options.tolerance.unwrap_or(2e-5);
    if !(tolerance.is_finite() && tolerance > 0.0) {
        return Err(invalid_arg(
            "tolerance is positive",
            format!("{{\"tolerance\":{}}}", fmt_json_f64(tolerance)),
        ));
    }
    for (index, surface) in surfaces.iter().enumerate() {
        check_surface(surface).map_err(|e| with_detail_kv(e, &format!("\"surface\":{index}")))?;
    }
    if mesh.positions.len() % 3 != 0 {
        return Err(failed_precondition(
            "the mesh carries float32 xyz positions",
            "{}".to_string(),
            None,
        ));
    }
    let count = mesh.positions.len() / 3;
    if mesh.indices.is_empty() || mesh.indices.len() % 3 != 0 {
        return Err(failed_precondition(
            "the mesh has triangles",
            "{}".to_string(),
            None,
        ));
    }
    for (i, &r) in mesh.indices.iter().enumerate() {
        if (r as usize) >= count {
            return Err(failed_precondition(
                "every index addresses a vertex",
                format!("{{\"at\":{i}}}"),
                None,
            ));
        }
    }

    let indices = mesh.indices.to_vec();
    let positions: Vec<f64> = mesh.positions.iter().map(|&v| v as f64).collect();
    let mut normals = vec![0.0f64; count * 3];
    if let Some(n_in) = mesh.normals {
        if n_in.len() == count * 3 {
            for (dst, &src) in normals.iter_mut().zip(n_in.iter()) {
                *dst = src as f64;
            }
        } else {
            accumulate_face_normals(&positions, &indices, &mut normals);
        }
    } else {
        accumulate_face_normals(&positions, &indices, &mut normals);
    }
    for v in 0..count {
        let u = unit3(read3(&normals, v));
        normals[3 * v] = u[0];
        normals[3 * v + 1] = u[1];
        normals[3 * v + 2] = u[2];
    }

    let mut gaussian = vec![0.0f64; count];
    let mut mean = vec![0.0f64; count];
    let mut patch = vec![-1i32; count];
    let mut parameters = vec![0.0f64; count * 2];

    let boxes: Vec<PatchBox> = surfaces
        .iter()
        .map(|s| {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for &p in &s.points {
                for k in 0..3 {
                    lo[k] = lo[k].min(p[k] - tolerance);
                    hi[k] = hi[k].max(p[k] + tolerance);
                }
            }
            PatchBox {
                lo,
                hi,
                domain: surface_domain(s),
            }
        })
        .collect();

    let mut exact_vertices = 0usize;
    if let Some(uv1) = mesh.domain_uv {
        if uv1.len() == count * 2 && !surfaces.is_empty() {
            for v in 0..count {
                let p = read3(&positions, v);
                let s = uv1[2 * v] as f64;
                let t = uv1[2 * v + 1] as f64;
                if !(s >= -1e-6 && s <= 1.0 + 1e-6 && t >= -1e-6 && t <= 1.0 + 1e-6) {
                    continue;
                }
                for (i, surface) in surfaces.iter().enumerate() {
                    let b = &boxes[i];
                    if p[0] < b.lo[0]
                        || p[0] > b.hi[0]
                        || p[1] < b.lo[1]
                        || p[1] > b.hi[1]
                        || p[2] < b.lo[2]
                        || p[2] > b.hi[2]
                    {
                        continue;
                    }
                    let ((u0, u1), (v0, v1)) = b.domain;
                    let mut u = u0 + (u1 - u0) * s.clamp(0.0, 1.0);
                    let mut w = v0 + (v1 - v0) * t.clamp(0.0, 1.0);
                    let start = surface_point(surface, u, w);
                    let diff = sub3(start, p);
                    if dot3(diff, diff).sqrt() > tolerance {
                        continue;
                    }
                    // One Gauss-Newton step removes float32 rounding of domain UVs.
                    let d = surface_derivatives(surface, u, w, 1);
                    let su = d[1][0];
                    let sv = d[0][1];
                    let r = sub3(p, start);
                    let e_val = dot3(su, su);
                    let f_val = dot3(su, sv);
                    let g_val = dot3(sv, sv);
                    let det = e_val * g_val - f_val * f_val;
                    if det > 0.0 {
                        u = (u + (g_val * dot3(su, r) - f_val * dot3(sv, r)) / det).clamp(u0, u1);
                        w = (w + (e_val * dot3(sv, r) - f_val * dot3(su, r)) / det).clamp(v0, v1);
                    }
                    let Some(c) = surface_curvature(surface, u, w) else {
                        continue;
                    };
                    let flip = if dot3(c.normal, read3(&normals, v)) < 0.0 {
                        -1.0
                    } else {
                        1.0
                    };
                    normals[3 * v] = c.normal[0] * flip;
                    normals[3 * v + 1] = c.normal[1] * flip;
                    normals[3 * v + 2] = c.normal[2] * flip;
                    gaussian[v] = c.gaussian;
                    mean[v] = c.mean * flip;
                    patch[v] = i as i32;
                    parameters[2 * v] = u;
                    parameters[2 * v + 1] = w;
                    exact_vertices += 1;
                    break;
                }
            }
        }
    }

    if exact_vertices < count {
        // Weld render vertices that share position (f32) and normal (f64) into smooth vertices.
        let mut ids: BTreeMap<([u32; 3], [u64; 3]), usize> = BTreeMap::new();
        let mut weld = vec![0usize; count];
        for v in 0..count {
            let key = (
                [
                    canonical_f32_bits(mesh.positions[3 * v]),
                    canonical_f32_bits(mesh.positions[3 * v + 1]),
                    canonical_f32_bits(mesh.positions[3 * v + 2]),
                ],
                [
                    canonical_f64_bits(normals[3 * v]),
                    canonical_f64_bits(normals[3 * v + 1]),
                    canonical_f64_bits(normals[3 * v + 2]),
                ],
            );
            let next_id = ids.len();
            let id = *ids.entry(key).or_insert(next_id);
            weld[v] = id;
        }
        let unique_count = ids.len();
        let mut rings: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); unique_count];
        let mut any_vertex = vec![0usize; unique_count];
        for v in 0..count {
            any_vertex[weld[v]] = v;
        }
        for tri in indices.chunks_exact(3) {
            let w = [
                weld[tri[0] as usize],
                weld[tri[1] as usize],
                weld[tri[2] as usize],
            ];
            for k in 0..3 {
                for j in 0..3 {
                    if j != k {
                        rings[w[k]].insert(w[j]);
                    }
                }
            }
        }
        let mut values: Vec<Option<[f64; 2]>> = vec![None; unique_count];
        for v in 0..count {
            if patch[v] >= 0 {
                continue;
            }
            let id = weld[v];
            let val = if let Some(cached) = values[id] {
                cached
            } else {
                let mut ring = rings[id].clone();
                if ring.len() < 5 {
                    let one_ring: Vec<usize> = ring.iter().copied().collect();
                    for q in one_ring {
                        for &r in &rings[q] {
                            if r != id {
                                ring.insert(r);
                            }
                        }
                    }
                }
                let neighbours: Vec<P3> = ring
                    .iter()
                    .map(|&q| read3(&positions, any_vertex[q]))
                    .collect();
                let computed = if neighbours.len() >= 3 {
                    fit_curvature(read3(&positions, v), read3(&normals, v), &neighbours)
                } else {
                    [0.0, 0.0]
                };
                values[id] = Some(computed);
                computed
            };
            gaussian[v] = val[0];
            mean[v] = val[1];
        }
    }

    Ok(SurfaceField {
        positions,
        normals,
        indices,
        gaussian,
        mean,
        patch,
        parameters,
        exact_vertices,
    })
}

fn accumulate_face_normals(positions: &[f64], indices: &[u32], normals: &mut [f64]) {
    for tri in indices.chunks_exact(3) {
        let a = tri[0] as usize;
        let b = tri[1] as usize;
        let c = tri[2] as usize;
        let n = cross3(
            sub3(read3(positions, b), read3(positions, a)),
            sub3(read3(positions, c), read3(positions, a)),
        );
        for v in [a, b, c] {
            normals[3 * v] += n[0];
            normals[3 * v + 1] += n[1];
            normals[3 * v + 2] += n[2];
        }
    }
}

/// Diverging blue-white-red color of `x` in `[-1, 1]`, as linear RGB for a vertex-color
/// material: the display color is interpolated, then squared (gamma 2 into linear).
pub fn diverging_color(x: f64) -> P3 {
    let t = x.clamp(-1.0, 1.0);
    let end = if t < 0.0 { NEGATIVE } else { POSITIVE };
    let a = t.abs();
    let d0 = ZERO[0] + (end[0] - ZERO[0]) * a;
    let d1 = ZERO[1] + (end[1] - ZERO[1]) * a;
    let d2 = ZERO[2] + (end[2] - ZERO[2]) * a;
    [d0 * d0, d1 * d1, d2 * d2]
}

/// Curvature-shaded triangles and the range the diverging color ramp spans.
pub fn curvature_shading(
    field: &SurfaceField,
    options: CurvatureShadingOptions,
) -> Result<CurvatureShadingResult, BevelError> {
    let values = match options.kind {
        CurvatureKind::Gaussian => &field.gaussian,
        CurvatureKind::Mean => &field.mean,
    };
    let range = match options.range {
        Some(r) => r,
        None => {
            let mut sorted: Vec<f64> = values.iter().map(|v| v.abs()).collect();
            sorted.sort_by(|a, b| a.total_cmp(b));
            if sorted.is_empty() {
                1.0
            } else {
                let idx = (0.95 * ((sorted.len() - 1) as f64)).floor() as usize;
                let v = sorted[idx];
                if v != 0.0 && v.is_finite() {
                    v
                } else {
                    1.0
                }
            }
        }
    };
    if !(range.is_finite() && range > 0.0) {
        return Err(invalid_arg(
            "range is positive",
            format!("{{\"range\":{}}}", fmt_json_f64(range)),
        ));
    }
    let n = field.indices.len();
    let mut positions = Vec::with_capacity(n * 3);
    let mut colors = Vec::with_capacity(n * 4);
    for &idx in &field.indices {
        let v = idx as usize;
        positions.push(field.positions[3 * v] as f32);
        positions.push(field.positions[3 * v + 1] as f32);
        positions.push(field.positions[3 * v + 2] as f32);
        let c = diverging_color(values[v] / range);
        colors.push(c[0] as f32);
        colors.push(c[1] as f32);
        colors.push(c[2] as f32);
        colors.push(1.0);
    }
    Ok(CurvatureShadingResult {
        positions,
        colors,
        triangles: n / 3,
        range,
        kind: options.kind,
    })
}

/// Build the reflection-line field shared by [`zebra_stripes`] and `highlight::field_of`.
pub fn reflection_phase(options: &ZebraOptions) -> Result<ReflectionPhase, BevelError> {
    let width = options.width.unwrap_or(4.0);
    if !(width.is_finite() && width > 0.0 && width <= 90.0) {
        return Err(invalid_arg(
            "stripe width is in (0, 90] degrees",
            format!("{{\"width\":{}}}", fmt_json_f64(width)),
        ));
    }
    if options.eye.is_none() == options.direction.is_none() {
        return Err(invalid_arg(
            "a zebra view gives either an eye or a direction",
            "{}".to_string(),
        ));
    }
    let orientation = (options.orientation.unwrap_or(0.0) * PI) / 180.0;
    let right = unit3(options.right);
    let up = unit3(options.up);
    let toward = unit3(cross3(right, up));
    let ca = cos(orientation);
    let sa = sin(orientation);
    let axis = unit3([
        right[0] * ca + up[0] * sa,
        right[1] * ca + up[1] * sa,
        right[2] * ca + up[2] * sa,
    ]);
    let e1 = toward;
    let e2 = cross3(axis, e1);
    let step = (width * PI) / 180.0;
    let ortho_view = options
        .direction
        .map(|d| unit3([-d[0], -d[1], -d[2]]));
    let eye = options.eye.unwrap_or([0.0, 0.0, 0.0]);
    Ok(ReflectionPhase {
        ortho_view,
        eye,
        axis,
        e1,
        e2,
        step,
        period: (2.0 * PI) / step,
    })
}

#[derive(Clone, Copy)]
struct ZebraVertex {
    p: P3,
    n: P3,
    patch: i32,
    u: f64,
    v: f64,
}

#[derive(Clone, Copy)]
struct ClipVertex {
    p: P3,
    f: f64,
}

/// Keep the part of `polygon` where `sign * (f - level) >= 0`, interpolating along edges.
fn clip_polygon(polygon: &[ClipVertex], level: f64, sign: f64) -> Vec<ClipVertex> {
    let mut out = Vec::with_capacity(polygon.len() + 1);
    let len = polygon.len();
    for k in 0..len {
        let a = polygon[k];
        let b = polygon[(k + 1) % len];
        let da = sign * (a.f - level);
        let db = sign * (b.f - level);
        if da >= 0.0 {
            out.push(a);
        }
        if (da >= 0.0) != (db >= 0.0) {
            let t = da / (da - db);
            out.push(ClipVertex {
                p: [
                    a.p[0] + (b.p[0] - a.p[0]) * t,
                    a.p[1] + (b.p[1] - a.p[1]) * t,
                    a.p[2] + (b.p[2] - a.p[2]) * t,
                ],
                f: level,
            });
        }
    }
    out
}

/// Zebra stripes: reflects the view ray about each vertex normal, recursively subdividing
/// triangles that span more than two stripes (re-evaluating exact NURBS points/normals on
/// single-patch triangles), then clips each triangle cleanly along integer stripe borders.
pub fn zebra_stripes(
    field: &SurfaceField,
    surfaces: &[NurbsSurface],
    options: &ZebraOptions,
) -> Result<ColoredTriangles, BevelError> {
    let width = options.width.unwrap_or(4.0);
    let refine = options.refine.unwrap_or(3);
    if !(width.is_finite() && width > 0.0 && width <= 90.0) {
        return Err(invalid_arg(
            "stripe width is in (0, 90] degrees",
            format!("{{\"width\":{}}}", fmt_json_f64(width)),
        ));
    }
    if refine > 6 {
        return Err(invalid_arg(
            "refine is an integer from 0 to 6",
            format!("{{\"refine\":{refine}}}"),
        ));
    }
    let reflection = reflection_phase(options)?;
    let period = reflection.period;

    let mut positions: Vec<f32> = Vec::new();
    let mut colors: Vec<f32> = Vec::new();

    struct ZebraCtx<'a> {
        surfaces: &'a [NurbsSurface],
        reflection: ReflectionPhase,
        period: f64,
        refine: usize,
        positions: &'a mut Vec<f32>,
        colors: &'a mut Vec<f32>,
    }

    impl<'a> ZebraCtx<'a> {
        fn midpoint(&self, a: ZebraVertex, b: ZebraVertex) -> ZebraVertex {
            if a.patch >= 0 && a.patch == b.patch && (a.patch as usize) < self.surfaces.len() {
                let u = (a.u + b.u) * 0.5;
                let v = (a.v + b.v) * 0.5;
                if let Some(c) = surface_curvature(&self.surfaces[a.patch as usize], u, v) {
                    let flip = if dot3(c.normal, a.n) < 0.0 { -1.0 } else { 1.0 };
                    return ZebraVertex {
                        p: c.point,
                        n: [c.normal[0] * flip, c.normal[1] * flip, c.normal[2] * flip],
                        patch: a.patch,
                        u,
                        v,
                    };
                }
            }
            ZebraVertex {
                p: [
                    (a.p[0] + b.p[0]) * 0.5,
                    (a.p[1] + b.p[1]) * 0.5,
                    (a.p[2] + b.p[2]) * 0.5,
                ],
                n: unit3([a.n[0] + b.n[0], a.n[1] + b.n[1], a.n[2] + b.n[2]]),
                patch: -1,
                u: 0.0,
                v: 0.0,
            }
        }

        fn emit(&mut self, corners: [ZebraVertex; 3], values: [f64; 3]) {
            if !values[0].is_finite() || !values[1].is_finite() || !values[2].is_finite() {
                return;
            }
            // Unwrap the angle across the branch cut behind the viewer.
            let mut f = values;
            let lo = f[0].min(f[1]).min(f[2]);
            for val in &mut f {
                if *val - lo > self.period * 0.5 {
                    *val -= self.period;
                }
            }
            let min_band = f[0].min(f[1]).min(f[2]).floor() as i64;
            let max_band = f[0].max(f[1]).max(f[2]).floor() as i64;
            for band in min_band..=max_band {
                let base = [
                    ClipVertex {
                        p: corners[0].p,
                        f: f[0],
                    },
                    ClipVertex {
                        p: corners[1].p,
                        f: f[1],
                    },
                    ClipVertex {
                        p: corners[2].p,
                        f: f[2],
                    },
                ];
                let poly = clip_polygon(&base, band as f64, 1.0);
                let poly = clip_polygon(&poly, (band + 1) as f64, -1.0);
                if poly.len() < 3 {
                    continue;
                }
                let color = if (band & 1) == 0 { LIGHT } else { DARK };
                for k in 1..(poly.len() - 1) {
                    for q in [poly[0], poly[k], poly[k + 1]] {
                        self.positions.push(q.p[0] as f32);
                        self.positions.push(q.p[1] as f32);
                        self.positions.push(q.p[2] as f32);
                        self.colors.extend_from_slice(&color);
                    }
                }
            }
        }

        fn triangle(&mut self, a: ZebraVertex, b: ZebraVertex, c: ZebraVertex, depth: usize) {
            let values = [
                self.reflection.phase(a.p, a.n),
                self.reflection.phase(b.p, b.n),
                self.reflection.phase(c.p, c.n),
            ];
            let lo = values[0].min(values[1]).min(values[2]);
            let hi = values[0].max(values[1]).max(values[2]);
            let spread = hi - lo;
            if depth < self.refine && spread > 2.0 && spread < self.period * 0.5 {
                let ab = self.midpoint(a, b);
                let bc = self.midpoint(b, c);
                let ca = self.midpoint(c, a);
                self.triangle(a, ab, ca, depth + 1);
                self.triangle(ab, b, bc, depth + 1);
                self.triangle(ca, bc, c, depth + 1);
                self.triangle(ab, bc, ca, depth + 1);
                return;
            }
            self.emit([a, b, c], values);
        }
    }

    let vertex_of = |i: usize| -> ZebraVertex {
        let v = field.indices[i] as usize;
        ZebraVertex {
            p: read3(&field.positions, v),
            n: read3(&field.normals, v),
            patch: field.patch[v],
            u: field.parameters[2 * v],
            v: field.parameters[2 * v + 1],
        }
    };

    let mut ctx = ZebraCtx {
        surfaces,
        reflection,
        period,
        refine,
        positions: &mut positions,
        colors: &mut colors,
    };

    let mut i = 0;
    while i + 2 < field.indices.len() {
        let a = vertex_of(i);
        let b = vertex_of(i + 1);
        let c = vertex_of(i + 2);
        ctx.triangle(a, b, c, 0);
        i += 3;
    }

    let triangles = positions.len() / 9;
    Ok(ColoredTriangles {
        positions,
        colors,
        triangles,
    })
}

/// Curvature comb of a NURBS curve: at each sample a tooth points away from the center of
/// curvature with length `curvature * scale`, followed by the envelope connecting the tips.
pub fn curvature_comb(
    curve: &NurbsCurve,
    options: CombOptions,
) -> Result<CurvatureComb, BevelError> {
    check_curve(curve)?;
    let samples = options.samples.unwrap_or(64);
    if !(2..=1024).contains(&samples) {
        return Err(invalid_arg(
            "comb samples is an integer from 2 to 1024",
            format!("{{\"samples\":{samples}}}"),
        ));
    }
    if let Some(s) = options.scale {
        if !(s.is_finite() && s > 0.0) {
            return Err(invalid_arg(
                "comb scale is positive",
                format!("{{\"scale\":{}}}", fmt_json_f64(s)),
            ));
        }
    }

    let (t0, t1) = domain(curve);
    let points: Vec<_> = (0..samples)
        .map(|k| curve_curvature(curve, t0 + ((t1 - t0) * (k as f64)) / ((samples - 1) as f64)))
        .collect();

    let mut length = 0.0;
    for k in 1..samples {
        let d = sub3(points[k].point, points[k - 1].point);
        length += dot3(d, d).sqrt();
    }
    let max_curvature = points
        .iter()
        .map(|p| p.curvature)
        .fold(f64::NEG_INFINITY, f64::max);
    let scale = match options.scale {
        Some(s) => s,
        None => {
            if length > 0.0 {
                (0.15 * length) / max_curvature.max(1.0 / length)
            } else {
                0.0
            }
        }
    };

    let tips: Vec<P3> = points
        .iter()
        .map(|c| {
            [
                c.point[0] - c.normal[0] * c.curvature * scale,
                c.point[1] - c.normal[1] * c.curvature * scale,
                c.point[2] - c.normal[2] * c.curvature * scale,
            ]
        })
        .collect();

    let segment_count = samples + (samples - 1);
    let mut positions = Vec::with_capacity(segment_count * 6);
    let mut colors = Vec::with_capacity(segment_count * 8);

    for (k, c) in points.iter().enumerate() {
        let tip = tips[k];
        positions.extend_from_slice(&[
            c.point[0] as f32,
            c.point[1] as f32,
            c.point[2] as f32,
            tip[0] as f32,
            tip[1] as f32,
            tip[2] as f32,
        ]);
        colors.extend_from_slice(&TOOTH);
        colors.extend_from_slice(&TOOTH);
    }
    for k in 1..samples {
        let a = tips[k - 1];
        let b = tips[k];
        positions.extend_from_slice(&[
            a[0] as f32,
            a[1] as f32,
            a[2] as f32,
            b[0] as f32,
            b[1] as f32,
            b[2] as f32,
        ]);
        colors.extend_from_slice(&ENVELOPE);
        colors.extend_from_slice(&ENVELOPE);
    }

    Ok(CurvatureComb {
        positions,
        colors,
        scale,
        max_curvature,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::construct::{interpolate, interpolate_grid};
    use crate::nurbs::types::{InterpolateGridOptions, InterpolateOptions, Parametrization};
    use std::f64::consts::FRAC_1_SQRT_2;

    fn height_patch(x0: f64, x1: f64, y0: f64, y1: f64, f: impl Fn(f64, f64) -> f64) -> NurbsSurface {
        let mut grid = Vec::with_capacity(4);
        for i in 0..4 {
            let x = x0 + (x1 - x0) * (i as f64) / 3.0;
            let mut row = Vec::with_capacity(4);
            for j in 0..4 {
                let y = y0 + (y1 - y0) * (j as f64) / 3.0;
                row.push([x, y, f(x, y)]);
            }
            grid.push(row);
        }
        interpolate_grid(
            &grid,
            &InterpolateGridOptions {
                parametrization: Some(Parametrization::Uniform),
                ..Default::default()
            },
        )
        .unwrap()
    }

    fn paraboloid(x: f64, y: f64) -> f64 {
        0.2 * (x * x + y * y)
    }

    fn sample_patch_mesh(s: &NurbsSurface, nu: usize, nv: usize) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<u32>) {
        let ((u0, u1), (v0, v1)) = surface_domain(s);
        let mut pos = Vec::with_capacity((nu + 1) * (nv + 1) * 3);
        let mut nrm = Vec::with_capacity((nu + 1) * (nv + 1) * 3);
        let mut uv1 = Vec::with_capacity((nu + 1) * (nv + 1) * 2);
        for i in 0..=nu {
            let su = (i as f64) / (nu as f64);
            let u = u0 + (u1 - u0) * su;
            for j in 0..=nv {
                let sv = (j as f64) / (nv as f64);
                let v = v0 + (v1 - v0) * sv;
                let c = surface_curvature(s, u, v).unwrap();
                pos.extend_from_slice(&[c.point[0] as f32, c.point[1] as f32, c.point[2] as f32]);
                nrm.extend_from_slice(&[c.normal[0] as f32, c.normal[1] as f32, c.normal[2] as f32]);
                uv1.extend_from_slice(&[su as f32, sv as f32]);
            }
        }
        let stride = (nv + 1) as u32;
        let mut idx = Vec::with_capacity(nu * nv * 6);
        for i in 0..(nu as u32) {
            for j in 0..(nv as u32) {
                let a = i * stride + j;
                let b = (i + 1) * stride + j;
                let c = (i + 1) * stride + (j + 1);
                let d = i * stride + (j + 1);
                idx.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        (pos, nrm, uv1, idx)
    }

    #[test]
    fn surface_field_exact_and_mesh_fallback() {
        let surf = height_patch(-1.0, 1.0, -1.0, 1.0, paraboloid);
        let (pos, nrm, uv1, idx) = sample_patch_mesh(&surf, 16, 16);
        let input = AnalysisMeshInput {
            positions: &pos,
            normals: Some(&nrm),
            domain_uv: Some(&uv1),
            indices: &idx,
        };
        let exact = surface_field(input, &[surf.clone()], SurfaceFieldOptions::default()).unwrap();
        let count = pos.len() / 3;
        assert_eq!(exact.exact_vertices, count);
        for v in (0..count).step_by(7) {
            let x = exact.positions[3 * v];
            let y = exact.positions[3 * v + 1];
            let r2 = x * x + y * y;
            let w2 = 1.0 + 0.16 * r2;
            let k_expected = 0.16 / (w2 * w2);
            let h_expected = (0.2 * (2.0 + 0.16 * r2)) / w2.powf(1.5);
            assert!((exact.gaussian[v] - k_expected).abs() < 1e-6);
            assert!((exact.mean[v] - h_expected).abs() < 1e-6);
            assert!(exact.normals[3 * v + 2] > 0.0);
        }

        // Mesh-only quadric fallback (no surfaces)
        let fallback = surface_field(
            AnalysisMeshInput {
                positions: &pos,
                normals: Some(&nrm),
                domain_uv: None,
                indices: &idx,
            },
            &[],
            SurfaceFieldOptions::default(),
        )
        .unwrap();
        assert_eq!(fallback.exact_vertices, 0);
        let mut checked = 0;
        for v in 0..count {
            let x = fallback.positions[3 * v];
            let y = fallback.positions[3 * v + 1];
            if x.abs() > 0.8 || y.abs() > 0.8 {
                continue;
            }
            let r2 = x * x + y * y;
            let w2 = 1.0 + 0.16 * r2;
            let h_expected = (0.2 * (2.0 + 0.16 * r2)) / w2.powf(1.5);
            assert!((fallback.mean[v] - h_expected).abs() < 0.04);
            checked += 1;
        }
        assert!(checked > 20);

        // Validation errors
        assert!(surface_field(
            input,
            &[surf],
            SurfaceFieldOptions { tolerance: Some(0.0) },
        )
        .is_err());
        let empty_err = surface_field(
            AnalysisMeshInput {
                positions: &pos,
                normals: None,
                domain_uv: None,
                indices: &[],
            },
            &[],
            SurfaceFieldOptions::default(),
        )
        .unwrap_err();
        assert_eq!(empty_err.code, "model-precondition");
    }

    #[test]
    fn diverging_color_and_curvature_shading_saddle() {
        assert_eq!(diverging_color(0.0), [0.96 * 0.96, 0.96 * 0.96, 0.96 * 0.96]);
        let neg = diverging_color(-2.0);
        assert!(neg[2] > neg[0]);
        let pos_c = diverging_color(1.0);
        assert!(pos_c[0] > pos_c[2]);

        let saddle = height_patch(-1.0, 1.0, -1.0, 1.0, |x, y| 0.2 * (x * x - y * y));
        let (pos, nrm, uv1, idx) = sample_patch_mesh(&saddle, 10, 10);
        let field = surface_field(
            AnalysisMeshInput {
                positions: &pos,
                normals: Some(&nrm),
                domain_uv: Some(&uv1),
                indices: &idx,
            },
            &[saddle],
            SurfaceFieldOptions::default(),
        )
        .unwrap();
        let shaded = curvature_shading(
            &field,
            CurvatureShadingOptions {
                kind: CurvatureKind::Gaussian,
                range: None,
            },
        )
        .unwrap();
        assert!(shaded.range > 0.0);
        assert_eq!(shaded.triangles, idx.len() / 3);
        for px in shaded.colors.chunks_exact(4) {
            assert!(px[2] > px[0], "saddle Gaussian curvature should be blue");
            assert_eq!(px[3], 1.0);
        }
        assert!(curvature_shading(
            &field,
            CurvatureShadingOptions {
                kind: CurvatureKind::Mean,
                range: Some(-1.0),
            },
        )
        .is_err());
    }

    #[test]
    fn reflection_phase_and_zebra_stripes_plane_vs_paraboloid() {
        let view = ZebraOptions {
            eye: None,
            direction: Some([0.0, 0.0, 1.0]),
            right: [1.0, 0.0, 0.0],
            up: [0.0, 1.0, 0.0],
            width: None,
            orientation: None,
            refine: None,
        };
        let rp = reflection_phase(&view).unwrap();
        assert!((rp.period - 90.0).abs() < 1e-12);
        assert!(rp.axial([0.0, 0.0, 0.0], [0.0, 0.0, 1.0]).abs() < 1e-12);

        // Plane has constant normal => single stripe color
        let plane = height_patch(-1.0, 1.0, -1.0, 1.0, |_, _| 0.0);
        let (pos, nrm, uv1, idx) = sample_patch_mesh(&plane, 4, 4);
        let flat_field = surface_field(
            AnalysisMeshInput {
                positions: &pos,
                normals: Some(&nrm),
                domain_uv: Some(&uv1),
                indices: &idx,
            },
            &[plane.clone()],
            SurfaceFieldOptions::default(),
        )
        .unwrap();
        let flat_stripes = zebra_stripes(&flat_field, &[plane], &view).unwrap();
        let shades: BTreeSet<u32> = flat_stripes
            .colors
            .chunks_exact(4)
            .map(|c| c[0].to_bits())
            .collect();
        assert_eq!(shades.len(), 1);

        // Curved paraboloid splits into both LIGHT and DARK stripes and subdivides
        let surf = height_patch(-1.0, 1.0, -1.0, 1.0, paraboloid);
        let (pos, nrm, uv1, idx) = sample_patch_mesh(&surf, 6, 6);
        let field = surface_field(
            AnalysisMeshInput {
                positions: &pos,
                normals: Some(&nrm),
                domain_uv: Some(&uv1),
                indices: &idx,
            },
            &[surf.clone()],
            SurfaceFieldOptions::default(),
        )
        .unwrap();
        let curved = zebra_stripes(
            &field,
            &[surf.clone()],
            &ZebraOptions {
                width: Some(5.0),
                ..view
            },
        )
        .unwrap();
        let colors: BTreeSet<u32> = curved
            .colors
            .chunks_exact(4)
            .map(|c| c[0].to_bits())
            .collect();
        assert_eq!(colors.len(), 2);
        assert!(curved.triangles > field.indices.len() / 3);

        // Orientation rotates the stripe pattern
        let rotated = zebra_stripes(
            &field,
            &[surf.clone()],
            &ZebraOptions {
                width: Some(5.0),
                orientation: Some(90.0),
                ..view
            },
        )
        .unwrap();
        assert_ne!(curved.colors, rotated.colors);

        // Reject malformed options
        assert!(zebra_stripes(
            &field,
            &[surf.clone()],
            &ZebraOptions {
                width: Some(0.0),
                ..view
            },
        )
        .is_err());
        assert!(zebra_stripes(
            &field,
            &[surf],
            &ZebraOptions {
                direction: None,
                ..view
            },
        )
        .is_err());
    }

    #[test]
    fn curvature_comb_circle_inflection_and_straight() {
        let quarter = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [0.0, 1.0, 0.0]],
            weights: Some(vec![1.0, FRAC_1_SQRT_2, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let comb = curvature_comb(
            &quarter,
            CombOptions {
                samples: Some(9),
                scale: Some(0.1),
            },
        )
        .unwrap();
        assert!((comb.max_curvature - 1.0).abs() < 1e-9);
        for k in 0..9 {
            let b = [
                comb.positions[6 * k] as f64,
                comb.positions[6 * k + 1] as f64,
                comb.positions[6 * k + 2] as f64,
            ];
            let t = [
                comb.positions[6 * k + 3] as f64,
                comb.positions[6 * k + 4] as f64,
                comb.positions[6 * k + 5] as f64,
            ];
            let len = ((t[0] - b[0]).powi(2) + (t[1] - b[1]).powi(2) + (t[2] - b[2]).powi(2)).sqrt();
            assert!((len - 0.1).abs() < 1e-5);
            let tip_r = (t[0] * t[0] + t[1] * t[1]).sqrt();
            assert!((tip_r - 1.1).abs() < 1e-5);
        }

        // S-curve flips teeth across inflection
        let s_curve = interpolate(
            &[
                [0.0, 0.0, 0.0],
                [1.0, 0.4, 0.0],
                [2.0, 0.0, 0.0],
                [3.0, -0.4, 0.0],
                [4.0, 0.0, 0.0],
            ],
            &InterpolateOptions::default(),
        )
        .unwrap();
        let flipped = curvature_comb(
            &s_curve,
            CombOptions {
                samples: Some(33),
                scale: None,
            },
        )
        .unwrap();
        let dy_left = flipped.positions[6 * 8 + 4] - flipped.positions[6 * 8 + 1];
        let dy_right = flipped.positions[6 * 24 + 4] - flipped.positions[6 * 24 + 1];
        assert!(dy_left > 0.0);
        assert!(dy_right < 0.0);
        assert!(curvature_comb(
            &s_curve,
            CombOptions {
                samples: Some(1),
                scale: None,
            },
        )
        .is_err());

        // Straight line produces zero-length teeth
        let straight = interpolate(
            &[[0.0, 0.0, 0.0], [0.5, 0.0, 0.0], [1.0, 0.0, 0.0]],
            &InterpolateOptions::default(),
        )
        .unwrap();
        let flat = curvature_comb(&straight, CombOptions::default()).unwrap();
        for k in 0..64 {
            let dx = (flat.positions[6 * k + 3] - flat.positions[6 * k]) as f64;
            let dy = (flat.positions[6 * k + 4] - flat.positions[6 * k + 1]) as f64;
            let dz = (flat.positions[6 * k + 5] - flat.positions[6 * k + 2]) as f64;
            assert!((dx * dx + dy * dy + dz * dz).sqrt() < 1e-9);
        }
    }
}
