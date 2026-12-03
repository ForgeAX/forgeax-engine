//! Full-contract CPU high-to-low bake engine: correspondence, evaluation across all 15
//! `BakeMapKind`s, AO denoise, texture curvature, crease-aware B-spline filter, map encoding,
//! two-layer opacity dilation, mip bleed, vertex baking, and decoupled correspond/eval.

use std::collections::{BTreeSet, HashMap};
use std::f64::consts::PI;

use super::full_cage::{
    averaged_part, build_base_triangles, diagonal_of_slices, face_groups, fan_source_full,
    floater_faces, hovering_full, json_escape, position_bounds_full, ray_direction,
    render_source_full, resolve_cage_full, steep_fraction_full, tiled_surface_full,
    triangle_islands_full, uv_chart_roots_full, vertex_curvature_full, vertex_normals_full,
    AveragedNormalsMap, BakeDirectionFull, BakeError, BakeMapKindFull, BakeParamsFull,
    BakeSurfaceFull, BaseTrianglesFull, FaceGroupsFull, FindingLogFull, HardEdgesGrid,
    ResolvedSlotFull, StrayPartFull, WrapAxisFull, BAKE_TILE, FACING_MIN, FINDING_ABOVE,
    FINDING_BELOW,
};
use crate::dmath::{atan2, cos, hypot3, sin};
use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{add, cross, dot, length, normalize, sub, Vec3};
use crate::mesh::{EditMesh, NONE};
use crate::surface::atlas::{
    atlas_neighbor, dilate_atlas_f64, mip_bleed, AtlasBufferF64Mut, AtlasGrid, UNOWNED,
};
use crate::uv::fxem::decode_fxem;

pub const OWN_SIDE_COS: f64 = 0.5;
pub const FACES_BASE_MIN: f64 = 0.0;
pub const EXTENDED_REACH: f64 = 2.0;
pub const AO_DIAGONAL: f64 = 0.1;
pub const AO_MAX: f64 = 0.5;
pub const THICKNESS_DIAGONAL: f64 = 0.1;
pub const VISITS_PER_UNIT: u64 = 8;
pub const STACK_HEIGHT: f64 = 0.02;
pub const STACK_ANGLE: f64 = 5.0;
pub const CREASE_COS: f64 = 0.9396926207859084;
pub const GROUP_COUNTERS: usize = 11;

#[inline]
fn fract(x: f64) -> f64 {
    x - x.floor()
}

#[inline]
fn hash(x: i32, y: i32) -> f64 {
    let mut h = x.wrapping_mul(0x27d4eb2du32 as i32) ^ y.wrapping_mul(0x165667b1u32 as i32);
    let mut hu = h as u32;
    hu = (hu ^ (hu >> 15)).wrapping_mul(0x85ebca6b);
    hu = (hu ^ (hu >> 13)).wrapping_mul(0xc2b2ae35);
    h = (hu ^ (hu >> 16)) as i32;
    ((h as u32) as f64) / 4294967296.0
}

#[inline]
fn radical_inverse(i: u32) -> f64 {
    let mut bits = i;
    bits = (bits << 16) | (bits >> 16);
    bits = ((bits & 0x55555555) << 1) | ((bits & 0xaaaaaaaa) >> 1);
    bits = ((bits & 0x33333333) << 2) | ((bits & 0xcccccccc) >> 2);
    bits = ((bits & 0x0f0f0f0f) << 4) | ((bits & 0xf0f0f0f0) >> 4);
    bits = ((bits & 0x00ff00ff) << 8) | ((bits & 0xff00ff00) >> 8);
    (bits as f64) / 4294967296.0
}

pub fn cone_rays(count: usize, cone: f64) -> Vec<f64> {
    let mut rays = vec![0.0f64; count * 3];
    let cf = count as f64;
    for k in 0..count {
        let r = (((k as f64 + 0.5) / cf) * cone * cone).sqrt();
        let phi = 2.0 * PI * radical_inverse(k as u32);
        rays[k * 3] = r * cos(phi);
        rays[k * 3 + 1] = r * sin(phi);
        rays[k * 3 + 2] = (1.0 - r * r).sqrt();
    }
    rays
}

#[inline]
fn hash3(x: i32, y: i32, z: i32, seed: i32) -> f64 {
    let mut hu = (x.wrapping_mul(0x27d4eb2du32 as i32)
        ^ y.wrapping_mul(0x165667b1u32 as i32)
        ^ z.wrapping_mul(0x9e3779b1u32 as i32)
        ^ seed.wrapping_mul(0x85ebca77u32 as i32)) as u32;
    hu = (hu ^ (hu >> 15)).wrapping_mul(0x85ebca6b);
    hu = (hu ^ (hu >> 13)).wrapping_mul(0xc2b2ae35);
    ((hu ^ (hu >> 16)) as f64) / 4294967296.0
}

#[inline]
fn value_noise3(p: Vec3, scale: f64, seed: i32) -> f64 {
    let x = p[0] / scale;
    let y = p[1] / scale;
    let z = p[2] / scale;
    let ix = x.floor() as i32;
    let iy = y.floor() as i32;
    let iz = z.floor() as i32;
    let smooth = |t: f64| t * t * (3.0 - 2.0 * t);
    let fx = smooth(x - (ix as f64));
    let fy = smooth(y - (iy as f64));
    let fz = smooth(z - (iz as f64));
    let lerp = |a: f64, b: f64, t: f64| a + (b - a) * t;
    let plane = |k: i32| {
        lerp(
            lerp(hash3(ix, iy, k, seed), hash3(ix + 1, iy, k, seed), fx),
            lerp(
                hash3(ix, iy + 1, k, seed),
                hash3(ix + 1, iy + 1, k, seed),
                fx,
            ),
            fy,
        )
    };
    lerp(plane(iz), plane(iz + 1), fz)
}

#[inline]
fn ortho_basis(n: Vec3) -> (Vec3, Vec3) {
    let ax = n[0].abs();
    let ay = n[1].abs();
    let az = n[2].abs();
    let helper = if ax <= ay && ax <= az {
        [1.0, 0.0, 0.0]
    } else if ay <= az {
        [0.0, 1.0, 0.0]
    } else {
        [0.0, 0.0, 1.0]
    };
    let e1 = normalize(cross(helper, n));
    (e1, cross(n, e1))
}

#[inline]
fn tangent_normal(nd: Vec3, n: Vec3, frame_tan: Vec3, frame_w: f64) -> Vec3 {
    let d = dot(frame_tan, n);
    let mut t0 = [
        frame_tan[0] - n[0] * d,
        frame_tan[1] - n[1] * d,
        frame_tan[2] - n[2] * d,
    ];
    if !(length(t0) > 0.0) {
        t0 = ortho_basis(n).0;
    }
    t0 = normalize(t0);
    let b = cross(n, t0);
    let handed = if frame_w == 0.0 { 1.0 } else { frame_w };
    normalize([dot(nd, t0), dot(nd, b) / handed, dot(nd, n)])
}

#[inline]
fn smoothstep(lo: f64, hi: f64, x: f64) -> f64 {
    let t = ((x - lo) / (hi - lo)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

pub fn map_background_full(kind: BakeMapKindFull, fallback: &ResolvedSlotFull) -> [f64; 4] {
    match kind {
        BakeMapKindFull::Normal | BakeMapKindFull::NormalObject => [0.5, 0.5, 1.0, 1.0],
        BakeMapKindFull::Ao | BakeMapKindFull::Thickness => [1.0, 1.0, 1.0, 1.0],
        BakeMapKindFull::Opacity => [0.0, 0.0, 0.0, 0.0],
        BakeMapKindFull::Ormh => [1.0, fallback.roughness, fallback.metallic, 0.5],
        BakeMapKindFull::BaseColor => fallback.base_color,
        BakeMapKindFull::Emissive
        | BakeMapKindFull::Cavity
        | BakeMapKindFull::EdgeWear
        | BakeMapKindFull::MaterialId
        | BakeMapKindFull::Resample => [0.0, 0.0, 0.0, 1.0],
        BakeMapKindFull::Height | BakeMapKindFull::Curvature | BakeMapKindFull::Position => {
            [0.5, 0.5, 0.5, 1.0]
        }
    }
}

pub struct EncodeParams {
    pub height_range: [f64; 2],
    pub position_min: Vec3,
    pub position_max: Vec3,
    pub edge_wear_range: [f64; 2],
    pub edge_wear_noise_amount: f64,
    pub cavity_range: [f64; 2],
    pub fallback_slot: ResolvedSlotFull,
}

pub fn encode_maps_f64(
    maps: &[BakeMapKindFull],
    values: &mut [Vec<f64>],
    weight: &[f64],
    enc: &EncodeParams,
) -> f64 {
    let mut range = 0.0f64;
    if let Some(m) = maps.iter().position(|k| k.is_curvature_family()) {
        let src = &values[m];
        let mut mags: Vec<f64> = Vec::new();
        for (i, &w) in weight.iter().enumerate() {
            if w > 0.0 {
                mags.push(src[i * 4].abs());
            }
        }
        if !mags.is_empty() {
            mags.sort_by(|a, b| a.total_cmp(b));
            let idx = (((mags.len() - 1) as f64) * 0.95).floor() as usize;
            range = mags[idx];
        }
        if !(range > 0.0) {
            range = 1.0;
        }
    }
    let inner = enc.height_range[0];
    let outer = enc.height_range[1];
    let inv_height_span = 1.0 / (outer - inner);
    let min0 = enc.position_min[0];
    let min1 = enc.position_min[1];
    let min2 = enc.position_min[2];
    let ext0 = enc.position_max[0] - min0;
    let ext1 = enc.position_max[1] - min1;
    let ext2 = enc.position_max[2] - min2;
    let ew0 = enc.edge_wear_range[0];
    let ew1 = enc.edge_wear_range[1];
    let ew_noise = enc.edge_wear_noise_amount;
    let cav0 = enc.cavity_range[0];
    let cav1 = enc.cavity_range[1];
    let inv_range = if range > 0.0 { 1.0 / range } else { 1.0 };

    for (k, &kind) in maps.iter().enumerate() {
        let v = &mut values[k];
        let empty = map_background_full(kind, &enc.fallback_slot);
        for (i, &w) in weight.iter().enumerate() {
            let o = i * 4;
            if !(w > 0.0) {
                v[o] = empty[0];
                v[o + 1] = empty[1];
                v[o + 2] = empty[2];
                v[o + 3] = empty[3];
                continue;
            }
            match kind {
                BakeMapKindFull::Normal | BakeMapKindFull::NormalObject => {
                    let nx = v[o];
                    let ny = v[o + 1];
                    let nz = v[o + 2];
                    let len = hypot3(nx, ny, nz);
                    if len > 0.0 {
                        let inv = 0.5 / len;
                        v[o] = nx * inv + 0.5;
                        v[o + 1] = ny * inv + 0.5;
                        v[o + 2] = nz * inv + 0.5;
                    } else {
                        v[o] = 0.5;
                        v[o + 1] = 0.5;
                        v[o + 2] = 0.5;
                    }
                    v[o + 3] = 1.0;
                }
                BakeMapKindFull::Height => {
                    let h = ((v[o] - inner) * inv_height_span).clamp(0.0, 1.0);
                    v[o] = h;
                    v[o + 1] = h;
                    v[o + 2] = h;
                    v[o + 3] = 1.0;
                }
                BakeMapKindFull::Position => {
                    v[o] = if ext0 > 0.0 { (v[o] - min0) / ext0 } else { 0.5 };
                    v[o + 1] = if ext1 > 0.0 { (v[o + 1] - min1) / ext1 } else { 0.5 };
                    v[o + 2] = if ext2 > 0.0 { (v[o + 2] - min2) / ext2 } else { 0.5 };
                    v[o + 3] = 1.0;
                }
                BakeMapKindFull::Curvature => {
                    let c = (0.5 + 0.5 * v[o] * inv_range).clamp(0.0, 1.0);
                    v[o] = c;
                    v[o + 1] = c;
                    v[o + 2] = c;
                    v[o + 3] = 1.0;
                }
                BakeMapKindFull::EdgeWear => {
                    let wear = smoothstep(ew0, ew1, v[o] * inv_range) * (1.0 - ew_noise * v[o + 1]);
                    v[o] = wear;
                    v[o + 1] = wear;
                    v[o + 2] = wear;
                    v[o + 3] = 1.0;
                }
                BakeMapKindFull::Cavity => {
                    let c = smoothstep(cav0, cav1, -v[o] * inv_range);
                    v[o] = c;
                    v[o + 1] = c;
                    v[o + 2] = c;
                    v[o + 3] = 1.0;
                }
                BakeMapKindFull::Ao | BakeMapKindFull::Thickness | BakeMapKindFull::Opacity => {
                    let a = v[o];
                    v[o] = a;
                    v[o + 1] = a;
                    v[o + 2] = a;
                    v[o + 3] = if kind == BakeMapKindFull::Opacity { a } else { 1.0 };
                }
                BakeMapKindFull::Ormh => {
                    v[o + 3] = ((v[o + 3] - inner) * inv_height_span).clamp(0.0, 1.0);
                }
                BakeMapKindFull::MaterialId
                | BakeMapKindFull::BaseColor
                | BakeMapKindFull::Emissive
                | BakeMapKindFull::Resample => {}
            }
        }
    }
    range
}

pub fn encode_maps_f32(
    maps: &[BakeMapKindFull],
    values: &mut [Vec<f32>],
    weight: &[f64],
    enc: &EncodeParams,
) -> f64 {
    let mut f64_vals: Vec<Vec<f64>> = values
        .iter()
        .map(|v| v.iter().map(|&x| x as f64).collect())
        .collect();
    let range = encode_maps_f64(maps, &mut f64_vals, weight, enc);
    for (dst, src) in values.iter_mut().zip(f64_vals.iter()) {
        for (d, &s) in dst.iter_mut().zip(src.iter()) {
            *d = s as f32;
        }
    }
    range
}

fn texture_curvature_full(
    point: &[f64],
    normal: &[f64],
    weight: &[f64],
    island: &[i32],
    grid: AtlasGrid,
    wrap_u: WrapAxisFull,
    wrap_v: WrapAxisFull,
) -> Vec<f64> {
    let w = grid.width as i32;
    let h = grid.height as i32;
    let mut out = vec![0.0f64; (w * h) as usize];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) as usize;
            if !(weight[i] > 0.0) {
                continue;
            }
            let mut sum = 0.0f64;
            let mut count = 0u32;
            for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                let xx = x + dx;
                let yy = y + dy;
                let j = atlas_neighbor(xx, yy, grid);
                if j < 0 {
                    continue;
                }
                let ju = j as usize;
                if !(weight[ju] > 0.0) || island[ju] != island[i] {
                    continue;
                }
                let mut shift = [0.0f64; 3];
                if let Some(axis) = wrap_u.period() {
                    let turns = if xx < 0 {
                        -1.0
                    } else if xx >= w {
                        1.0
                    } else {
                        0.0
                    };
                    shift[0] += turns * axis[0];
                    shift[1] += turns * axis[1];
                    shift[2] += turns * axis[2];
                }
                if let Some(axis) = wrap_v.period() {
                    let turns = if yy < 0 {
                        -1.0
                    } else if yy >= h {
                        1.0
                    } else {
                        0.0
                    };
                    shift[0] += turns * axis[0];
                    shift[1] += turns * axis[1];
                    shift[2] += turns * axis[2];
                }
                let dq = [
                    point[ju * 3] + shift[0] - point[i * 3],
                    point[ju * 3 + 1] + shift[1] - point[i * 3 + 1],
                    point[ju * 3 + 2] + shift[2] - point[i * 3 + 2],
                ];
                let l2 = dot(dq, dq);
                if !(l2 > 0.0) {
                    continue;
                }
                let dn = [
                    normal[ju * 3] - normal[i * 3],
                    normal[ju * 3 + 1] - normal[i * 3 + 1],
                    normal[ju * 3 + 2] - normal[i * 3 + 2],
                ];
                sum += dot(dn, dq) / l2;
                count += 1;
            }
            out[i] = if count > 0 { sum / (count as f64) } else { 0.0 };
        }
    }
    out
}

fn denoise_ao_full(
    values: &mut [f64],
    normal: &[f64],
    weight: &[f64],
    island: &[i32],
    grid: AtlasGrid,
    radius: i32,
) {
    let texels = weight.len();
    let source: Vec<f64> = (0..texels).map(|i| values[i * 4]).collect();
    let reach2 = ((radius + 1) * (radius + 1)) as f64;
    let w = grid.width as i32;
    let h = grid.height as i32;
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) as usize;
            if !(weight[i] > 0.0) {
                continue;
            }
            let mut sum = 0.0f64;
            let mut total = 0.0f64;
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    let j = atlas_neighbor(x + dx, y + dy, grid);
                    if j < 0 {
                        continue;
                    }
                    let ju = j as usize;
                    if !(weight[ju] > 0.0) || island[ju] != island[i] {
                        continue;
                    }
                    let agree = normal[i * 3] * normal[ju * 3]
                        + normal[i * 3 + 1] * normal[ju * 3 + 1]
                        + normal[i * 3 + 2] * normal[ju * 3 + 2];
                    if !(agree > 0.0) {
                        continue;
                    }
                    let a2 = agree * agree;
                    let a4 = a2 * a2;
                    let fall = 1.0 - ((dx * dx + dy * dy) as f64) / reach2;
                    if !(fall > 0.0) {
                        continue;
                    }
                    let wt = fall * fall * a4 * a4;
                    sum += wt * source[ju];
                    total += wt;
                }
            }
            if total > 0.0 {
                values[i * 4] = sum / total;
            }
        }
    }
}

fn filter_bspline_full(
    maps: &[BakeMapKindFull],
    values: &mut [Vec<f64>],
    weight: &[f64],
    island: &[i32],
    grid: AtlasGrid,
    normal: &[f64],
) {
    const W1: [f64; 3] = [1.0, 4.0, 1.0];
    let w = grid.width as i32;
    let h = grid.height as i32;
    for (k, &kind) in maps.iter().enumerate() {
        if kind == BakeMapKindFull::MaterialId {
            continue;
        }
        let src = &values[k];
        let mut dst = src.clone();
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) as usize;
                if !(weight[i] > 0.0) {
                    continue;
                }
                let mut acc = [0.0f64; 4];
                let mut total = 0.0f64;
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        let j = atlas_neighbor(x + dx, y + dy, grid);
                        if j < 0 {
                            continue;
                        }
                        let ju = j as usize;
                        if !(weight[ju] > 0.0) || island[ju] != island[i] {
                            continue;
                        }
                        let a0 = normal[i * 3];
                        let a1 = normal[i * 3 + 1];
                        let a2 = normal[i * 3 + 2];
                        let b0 = normal[ju * 3];
                        let b1 = normal[ju * 3 + 1];
                        let b2 = normal[ju * 3 + 2];
                        let agree = a0 * b0 + a1 * b1 + a2 * b2;
                        let ni = a0 * a0 + a1 * a1 + a2 * a2;
                        let nj = b0 * b0 + b1 * b1 + b2 * b2;
                        if ju != i && ni > 0.5 && nj > 0.5 && agree < CREASE_COS {
                            continue;
                        }
                        let wt = W1[(dx + 1) as usize] * W1[(dy + 1) as usize];
                        total += wt;
                        for c in 0..4 {
                            acc[c] += wt * src[ju * 4 + c];
                        }
                    }
                }
                if total > 0.0 {
                    for c in 0..4 {
                        dst[i * 4 + c] = acc[c] / total;
                    }
                }
            }
        }
        values[k] = dst;
    }
}

#[derive(Debug, Clone)]
pub struct ResampleTextureFull {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

pub struct GroupBakeRuntime {
    pub id: String,
    pub offset: f64,
    pub max_ray: f64,
    pub direction: BakeDirectionFull,
    pub bvh: TriSoupBvh,
    pub solid_same_as_all: bool,
    pub solid: Option<TriSoupBvh>,
    pub map: Vec<usize>,
    pub solid_map: Vec<usize>,
    pub triangles: usize,
    pub ao_distance: f64,
    pub thickness_distance: f64,
    pub steep: f64,
    pub stray: Vec<u8>,
    pub stray_parts: usize,
    pub stray_gap: f64,
    pub stray_info: Vec<StrayPartFull>,
    pub stray_index: Vec<i32>,
    pub extended_reach: f64,
}

impl GroupBakeRuntime {
    #[inline]
    pub fn solid_bvh(&self) -> &TriSoupBvh {
        if self.solid_same_as_all {
            &self.bvh
        } else {
            self.solid.as_ref().unwrap_or(&self.bvh)
        }
    }

    pub fn node_count(&self) -> usize {
        if self.solid_same_as_all {
            self.bvh.node_count()
        } else {
            self.bvh.node_count() + self.solid.as_ref().map_or(0, |s| s.node_count())
        }
    }
}

#[derive(Debug, Clone)]
pub struct AtlasPrepFull {
    pub surface: BakeSurfaceFull,
    pub islands: Vec<i32>,
    pub charts: Vec<i32>,
    pub tiles: usize,
    pub bins: Vec<Vec<usize>>,
}

#[derive(Debug, Clone)]
pub struct CagePlanOutput {
    pub groups: Vec<CageGroupPlanOut>,
    pub diagonal: f64,
    pub height_range: [f64; 2],
    pub position_min: Vec3,
    pub position_max: Vec3,
    pub detail_triangles: usize,
    pub hard_edges_count: usize,
    pub uv_ready: bool,
}

#[derive(Debug, Clone)]
pub struct CageGroupPlanOut {
    pub id: String,
    pub offset: f64,
    pub max_ray: f64,
    pub ao_distance: f64,
    pub thickness_distance: f64,
    pub direction: BakeDirectionFull,
    pub detail_triangles: usize,
    pub steep: f64,
    pub stray_parts: usize,
    pub stray_gap: f64,
    pub stray_info: Vec<StrayPartFull>,
    pub extended_reach: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct AnalyticOverride {
    pub texel: u32,
    pub sub_s: u8,
    pub point: Vec3,
    pub normal: Vec3,
    pub height: f64,
}

#[derive(Debug, Clone)]
pub struct AnalyticSubsampleQuery {
    pub tri: u32,
    pub w0: f64,
    pub w1: f64,
    pub w2: f64,
    pub pos: Vec3,
    pub nrm: Vec3,
    pub ray: Vec3,
    pub averaged: bool,
    pub group: i32,
    pub texel: u32,
    pub sub_s: u8,
}

#[derive(Debug, Clone)]
pub struct ProbeQuery {
    pub p: Vec3,
    pub n: Vec3,
    pub cage: Vec3,
    pub group: usize,
    pub averaged: bool,
}

#[derive(Debug, Clone)]
pub struct ProbeResult {
    pub point: Vec3,
    pub normal: Vec3,
    pub height: f64,
    pub hit: bool,
    pub has_facet: bool,
    pub facet: Vec3,
}

#[derive(Debug, Clone)]
pub struct BakeRowsOutput {
    pub rows: Vec<u32>,
    pub sums: Vec<Vec<f64>>,
    pub weight: Vec<f64>,
    pub island: Vec<i32>,
    pub point: Vec<f64>,
    pub normal: Vec<f64>,
    pub hits: Vec<f64>,
    pub counts: Vec<f64>,
    pub findings: Vec<f64>,
    pub stack: [f64; 8],
    pub occlusion_groups: Vec<i32>,
    pub work_units: u64,
}

#[derive(Debug, Clone)]
pub struct FinishTextureOutput {
    pub values: Vec<Vec<f32>>,
    pub covered: usize,
    pub curvature_range: f64,
    pub bleed: Vec<u32>,
}

#[derive(Debug, Clone)]
pub struct BakeVerticesOutput {
    pub values: Vec<Vec<f32>>,
    pub covered: usize,
    pub curvature_range: f64,
    pub counts: Vec<f64>,
    pub findings: Vec<f64>,
    pub work_units: u64,
}

#[derive(Debug, Clone)]
pub struct StoredCorrespondence {
    pub count: usize,
    pub texel: Vec<u32>,
    pub sample_idx: Vec<u32>,
    pub group: Vec<i32>,
    pub tri: Vec<i32>,
    pub uv: Vec<f64>,
    pub q: Vec<f64>,
    pub nd: Vec<f64>,
    pub base_normal: Vec<f64>,
    pub base_tangent: Vec<f64>,
    pub height: Vec<f64>,
    pub hit: Vec<u8>,
    pub weight: Vec<f64>,
    pub island: Vec<i32>,
    pub covered: usize,
    pub counts: Vec<f64>,
    pub findings: Vec<f64>,
    pub stack: [f64; 8],
}

/// UV-stack conflict diagnostics produced alongside WebGPU base-UV rasterization.
#[derive(Debug, Clone, Copy, Default)]
pub struct GpuRasterStack {
    pub samples: u64,
    pub conflicts: u64,
    pub max_angle: f64,
    pub max_height: f64,
    pub face: i32,
}

/// Mixed tangent-handedness diagnostics produced alongside WebGPU base-UV rasterization.
#[derive(Debug, Clone, Copy, Default)]
pub struct GpuRasterHandedness {
    pub samples: u64,
    pub face: i32,
}

/// Exact flat buffers matching `bake-webgpu-correspond.ts:rasterizeBaseUv` and WGSL `ActiveTexel`.
#[derive(Debug, Clone)]
pub struct GpuRasterActiveOutput {
    pub active_count: usize,
    /// 20 `u32` words (80 bytes) per active texel in WGSL `ActiveTexel` bit layout:
    /// `[pos.xyz (f32), group (i32), nrm.xyz (f32), averaged (u32), ray.xyz (f32), island (i32),
    ///   tan.xyz (f32), hand (f32), texel (u32), 0, 0, 0]`.
    pub active_words: Vec<u32>,
    pub weight: Vec<f64>,
    pub island: Vec<i32>,
    pub stack: GpuRasterStack,
    pub handedness: GpuRasterHandedness,
}

/// Base surface evaluation at a base triangle barycentric sample `(1 - u - v, u, v)`.
#[derive(Debug, Clone, Copy)]
pub struct BaseSurfaceSample {
    pub group: usize,
    pub pos: Vec3,
    pub nrm: Vec3,
    pub tan: Vec3,
    pub hand: f64,
    pub ray: Vec3,
    pub face_normal: Vec3,
    pub averaged: bool,
}

/// Flat stackless preorder solid-detail occlusion BVH buffers matching `bake-webgpu.ts:prepareBakeOcclusion`
/// and `bvh.ts:_appendOcclusionTree`.
#[derive(Debug, Clone)]
pub struct GpuSolidOcclusionBvh {
    /// 8 `u32` words (32 bytes) per node: `[low.xyz (f32), first (i32), high.xyz (f32), endAndCount (u32)]`.
    pub nodes: Vec<u32>,
    /// 12 `f32` values (48 bytes) per triangle: `[a.xyz, 0, e1.xyz, 0, e2.xyz, 0]`.
    pub triangles: Vec<f32>,
    /// Preorder root node index per bake group, or `-1` when the group has no solid triangles.
    pub roots: Vec<i32>,
}

pub struct FullBakeSession {
    pub params: BakeParamsFull,
    pub base_mesh: EditMesh,
    pub detail_surface: BakeSurfaceFull,
    pub detail_face_normals: Vec<f64>,
    pub detail_curvature: Vec<f64>,
    pub detail_floater: Vec<u8>,
    pub detail_triangles: usize,
    pub base_face_group: FaceGroupsFull,
    pub vertex_shading: Vec<Vec3>,
    pub triangles: BaseTrianglesFull,
    pub hard: Option<HardEdgesGrid>,
    pub groups: Vec<GroupBakeRuntime>,
    pub shared_solid: Option<TriSoupBvh>,
    pub diagonal: f64,
    pub height_range: [f64; 2],
    pub position_min: Vec3,
    pub position_max: Vec3,
    pub eps: f64,
    pub rays: Vec<f64>,
    pub inward: Vec<f64>,
    pub resample: Option<ResampleTextureFull>,
    pub atlas: Option<AtlasPrepFull>,
    pub bvh_nodes: usize,
    pub init_work_units: u64,
    pub correspondence: Option<StoredCorrespondence>,
    pub analytic: Option<super::analytic::AnalyticState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BranchKind {
    Cage = 0,
    Base = 1,
    Extended = 2,
    Flat = 3,
}

#[derive(Debug, Clone, Copy)]
struct CorrespondHit {
    tri: usize,
    u: f64,
    v: f64,
    q: Vec3,
    hit: bool,
}

#[derive(Debug, Clone, Copy)]
struct ClipResult {
    kind: i32,
    excess: f64,
    tri: usize,
}

#[inline]
pub fn row_span(ty: usize, height: usize) -> (usize, usize) {
    (ty * BAKE_TILE, height.min((ty + 1) * BAKE_TILE))
}

struct WorkTracker {
    budget: u64,
    used: u64,
    visits: u64,
    reported_visits: u64,
}

impl WorkTracker {
    fn new(budget: u64) -> Self {
        Self {
            budget,
            used: 0,
            visits: 0,
            reported_visits: 0,
        }
    }

    fn drain_visit_units(&mut self) -> u64 {
        let units = (self.visits - self.reported_visits) / VISITS_PER_UNIT;
        self.reported_visits = self.visits;
        units
    }

    fn spend(&mut self, units: u64) -> Result<(), BakeError> {
        self.used = self.used.saturating_add(units);
        if self.used > self.budget {
            Err(BakeError::work_budget(self.used, self.budget))
        } else {
            Ok(())
        }
    }
}

impl FullBakeSession {
    pub fn build_cage_plan(
        base_fxem: &[u8],
        detail_fxem: &[u8],
        base_surface: Option<BakeSurfaceFull>,
        detail_surface_raw: BakeSurfaceFull,
        params: &BakeParamsFull,
    ) -> Result<CagePlanOutput, BakeError> {
        let base_mesh = decode_fxem(base_fxem).map_err(|e| BakeError {
            code: e.code,
            message: e.message,
            detail_json: e.detail_json,
            hint: e.hint,
        })?;
        let detail_mesh = decode_fxem(detail_fxem).map_err(|e| BakeError {
            code: e.code,
            message: e.message,
            detail_json: e.detail_json,
            hint: e.hint,
        })?;
        let (position_min, position_max) =
            position_bounds_full(&detail_surface_raw.position, params.position_sphere);
        let ds = if params.wrap_u.period().is_some() || params.wrap_v.period().is_some() {
            tiled_surface_full(
                &detail_surface_raw,
                params.wrap_u.period(),
                params.wrap_v.period(),
            )
        } else {
            detail_surface_raw
        };
        let uv_ready = params.target_vertex || base_surface.is_some();
        let prefix = params.group_prefix.as_deref();
        let base_groups_local = face_groups(&base_mesh, prefix, "base")?;
        let detail_groups_local = face_groups(&detail_mesh, prefix, "detail")?;
        let mut id_set: BTreeSet<String> = BTreeSet::new();
        for id in &base_groups_local.ids {
            id_set.insert(id.clone());
        }
        for id in &detail_groups_local.ids {
            id_set.insert(id.clone());
        }
        let ids: Vec<String> = id_set.into_iter().collect();
        let id_index: HashMap<&str, i32> = ids
            .iter()
            .enumerate()
            .map(|(g, id)| (id.as_str(), g as i32))
            .collect();
        let remap = |local: &FaceGroupsFull| -> Vec<i32> {
            local
                .face
                .iter()
                .map(|&g| {
                    if g == NONE {
                        NONE
                    } else {
                        id_index[local.ids[g as usize].as_str()]
                    }
                })
                .collect()
        };
        let base_face_group = FaceGroupsFull {
            ids: ids.clone(),
            face: remap(&base_groups_local),
        };
        let detail_face_group = remap(&detail_groups_local);
        let directions: Vec<BakeDirectionFull> =
            ids.iter().map(|id| params.direction_of(id)).collect();
        let vertex_shading = if base_surface.is_none() {
            vertex_normals_full(&base_mesh)
        } else {
            Vec::new()
        };
        let source = match &base_surface {
            None => fan_source_full(&base_mesh, &vertex_shading),
            Some(surf) => render_source_full(&base_mesh, surf),
        };
        let triangles = build_base_triangles(&base_mesh, &source, &base_face_group, &directions);
        let blend = directions.iter().fold(0.0f64, |acc, d| match d {
            BakeDirectionFull::Blend(b) => acc.max(*b),
            _ => acc,
        });
        let hard = if blend > 0.0 {
            Some(HardEdgesGrid::build(
                &base_mesh,
                &source,
                &base_face_group,
                blend,
            ))
        } else {
            None
        };
        let floater_face = floater_faces(&detail_mesh, params.floater_tag.as_deref());
        let detail_triangles = ds.indices.len() / 3;
        let floater: Vec<u8> = ds
            .triangle_face
            .iter()
            .map(|&f| floater_face[f as usize])
            .collect();
        let mut base_tris: Vec<Vec<usize>> = vec![Vec::new(); ids.len()];
        for (t, &g) in triangles.group.iter().enumerate() {
            if g >= 0 {
                base_tris[g as usize].push(t);
            }
        }
        let mut detail_tris: Vec<Vec<usize>> = vec![Vec::new(); ids.len()];
        for t in 0..detail_triangles {
            let g = detail_face_group[ds.triangle_face[t] as usize];
            if g >= 0 {
                detail_tris[g as usize].push(t);
            }
        }
        let detail_vertex: Vec<i32> = ds
            .vertex_corner
            .iter()
            .map(|&h| detail_mesh.h_vert[h as usize])
            .collect();

        let mut groups = Vec::with_capacity(ids.len());
        let mut symmetric = f64::MIN_POSITIVE;
        for (g, id) in ids.iter().enumerate() {
            let own = &detail_tris[g];
            let g_base = &base_tris[g];
            if !g_base.is_empty() && own.is_empty() {
                let hint = match prefix {
                    None => "give the bake a detail mesh".to_string(),
                    Some(pref) => format!("tag the detail faces of this part {pref}{id}"),
                };
                let pref_json = match prefix {
                    None => "null".to_string(),
                    Some(p) => json_escape(p),
                };
                return Err(BakeError::precondition(
                    "every bake group of the base has detail faces",
                    format!("{{\"group\":{},\"prefix\":{pref_json}}}", json_escape(id)),
                    Some(hint),
                ));
            }
            let cage = resolve_cage_full(
                params.cage_of(id),
                id,
                &triangles,
                g_base,
                &ds.position,
                &ds.indices,
                own,
                &directions[g],
                hard.as_ref(),
            )?;
            let solid_tris: Vec<usize> = own.iter().copied().filter(|&t| floater[t] == 0).collect();
            let shared_base_bvh = if !g_base.is_empty() && !solid_tris.is_empty() {
                Some(TriSoupBvh::build(
                    &triangles.position,
                    &triangles.indices,
                    Some(g_base),
                ))
            } else {
                None
            };
            let steep = steep_fraction_full(
                &triangles,
                g_base,
                &ds.position,
                &ds.indices,
                &solid_tris,
                &directions[g],
                hard.as_ref(),
                shared_base_bvh.as_ref(),
            );
            let hov = hovering_full(
                &triangles,
                g_base,
                &ds,
                own,
                &floater,
                &detail_vertex,
                shared_base_bvh.as_ref(),
            );
            let ao_distance = params
                .ao_distance
                .unwrap_or_else(|| (AO_DIAGONAL * cage.diagonal).min(AO_MAX));
            let thickness_distance = params
                .thickness_distance
                .unwrap_or_else(|| THICKNESS_DIAGONAL * cage.diagonal);
            symmetric = symmetric.max(cage.offset.max(cage.max_ray - cage.offset));
            groups.push(CageGroupPlanOut {
                id: id.clone(),
                offset: cage.offset,
                max_ray: cage.max_ray,
                ao_distance,
                thickness_distance,
                direction: directions[g].clone(),
                detail_triangles: own.len(),
                steep,
                stray_parts: hov.stray_parts,
                stray_gap: hov.stray_gap,
                stray_info: hov.stray_info,
                extended_reach: EXTENDED_REACH * cage.diagonal,
            });
        }
        let height_range = params.height_range.unwrap_or([-symmetric, symmetric]);
        let mut base_positions = Vec::with_capacity(base_mesh.vertex_count() * 3);
        for v in base_mesh.vertices() {
            base_positions.extend_from_slice(&base_mesh.position(v));
        }
        let diagonal = diagonal_of_slices(&[&base_positions, &ds.position]);
        Ok(CagePlanOutput {
            groups,
            diagonal,
            height_range,
            position_min,
            position_max,
            detail_triangles,
            hard_edges_count: hard.as_ref().map_or(0, |h| h.count()),
            uv_ready,
        })
    }

    pub fn prepare(
        base_fxem: &[u8],
        detail_fxem: &[u8],
        base_surface: Option<BakeSurfaceFull>,
        detail_surface_raw: BakeSurfaceFull,
        resample: Option<ResampleTextureFull>,
        params: BakeParamsFull,
        budget_limit: u64,
    ) -> Result<Self, BakeError> {
        let base_mesh = decode_fxem(base_fxem).map_err(|e| BakeError {
            code: e.code,
            message: e.message,
            detail_json: e.detail_json,
            hint: e.hint,
        })?;
        let detail_mesh = decode_fxem(detail_fxem).map_err(|e| BakeError {
            code: e.code,
            message: e.message,
            detail_json: e.detail_json,
            hint: e.hint,
        })?;
        let (position_min, position_max) =
            position_bounds_full(&detail_surface_raw.position, params.position_sphere);
        let ds = if params.wrap_u.period().is_some() || params.wrap_v.period().is_some() {
            tiled_surface_full(
                &detail_surface_raw,
                params.wrap_u.period(),
                params.wrap_v.period(),
            )
        } else {
            detail_surface_raw
        };

        let prefix = params.group_prefix.as_deref();
        let base_groups_local = face_groups(&base_mesh, prefix, "base")?;
        let detail_groups_local = face_groups(&detail_mesh, prefix, "detail")?;
        let mut id_set: BTreeSet<String> = BTreeSet::new();
        for id in &base_groups_local.ids {
            id_set.insert(id.clone());
        }
        for id in &detail_groups_local.ids {
            id_set.insert(id.clone());
        }
        let ids: Vec<String> = id_set.into_iter().collect();
        let id_index: HashMap<&str, i32> = ids
            .iter()
            .enumerate()
            .map(|(g, id)| (id.as_str(), g as i32))
            .collect();
        let remap = |local: &FaceGroupsFull| -> Vec<i32> {
            local
                .face
                .iter()
                .map(|&g| {
                    if g == NONE {
                        NONE
                    } else {
                        id_index[local.ids[g as usize].as_str()]
                    }
                })
                .collect()
        };
        let base_face_group = FaceGroupsFull {
            ids: ids.clone(),
            face: remap(&base_groups_local),
        };
        let detail_face_group = remap(&detail_groups_local);
        let directions: Vec<BakeDirectionFull> =
            ids.iter().map(|id| params.direction_of(id)).collect();
        let vertex_shading = if base_surface.is_none() {
            vertex_normals_full(&base_mesh)
        } else {
            Vec::new()
        };
        let source = match &base_surface {
            None => fan_source_full(&base_mesh, &vertex_shading),
            Some(surf) => render_source_full(&base_mesh, surf),
        };
        let triangles = build_base_triangles(&base_mesh, &source, &base_face_group, &directions);
        let blend = directions.iter().fold(0.0f64, |acc, d| match d {
            BakeDirectionFull::Blend(b) => acc.max(*b),
            _ => acc,
        });
        let hard = if blend > 0.0 {
            Some(HardEdgesGrid::build(
                &base_mesh,
                &source,
                &base_face_group,
                blend,
            ))
        } else {
            None
        };
        let floater_face = floater_faces(&detail_mesh, params.floater_tag.as_deref());
        let detail_triangles = ds.indices.len() / 3;
        let floater: Vec<u8> = ds
            .triangle_face
            .iter()
            .map(|&f| floater_face[f as usize])
            .collect();
        let mut base_tris: Vec<Vec<usize>> = vec![Vec::new(); ids.len()];
        for (t, &g) in triangles.group.iter().enumerate() {
            if g >= 0 {
                base_tris[g as usize].push(t);
            }
        }
        let mut detail_tris: Vec<Vec<usize>> = vec![Vec::new(); ids.len()];
        for t in 0..detail_triangles {
            let g = detail_face_group[ds.triangle_face[t] as usize];
            if g >= 0 {
                detail_tris[g as usize].push(t);
            }
        }
        let detail_vertex: Vec<i32> = ds
            .vertex_corner
            .iter()
            .map(|&h| detail_mesh.h_vert[h as usize])
            .collect();

        let mut groups = Vec::with_capacity(ids.len());
        let mut symmetric = f64::MIN_POSITIVE;
        for (g, id) in ids.iter().enumerate() {
            let own = &detail_tris[g];
            let g_base = &base_tris[g];
            if !g_base.is_empty() && own.is_empty() {
                let hint = match prefix {
                    None => "give the bake a detail mesh".to_string(),
                    Some(pref) => format!("tag the detail faces of this part {pref}{id}"),
                };
                let pref_json = match prefix {
                    None => "null".to_string(),
                    Some(p) => json_escape(p),
                };
                return Err(BakeError::precondition(
                    "every bake group of the base has detail faces",
                    format!("{{\"group\":{},\"prefix\":{pref_json}}}", json_escape(id)),
                    Some(hint),
                ));
            }
            let cage = resolve_cage_full(
                params.cage_of(id),
                id,
                &triangles,
                g_base,
                &ds.position,
                &ds.indices,
                own,
                &directions[g],
                hard.as_ref(),
            )?;
            let solid_tris: Vec<usize> = own.iter().copied().filter(|&t| floater[t] == 0).collect();
            let shared_base_bvh = if !g_base.is_empty() && !solid_tris.is_empty() {
                Some(TriSoupBvh::build(
                    &triangles.position,
                    &triangles.indices,
                    Some(g_base),
                ))
            } else {
                None
            };
            let steep = steep_fraction_full(
                &triangles,
                g_base,
                &ds.position,
                &ds.indices,
                &solid_tris,
                &directions[g],
                hard.as_ref(),
                shared_base_bvh.as_ref(),
            );
            let hov = hovering_full(
                &triangles,
                g_base,
                &ds,
                own,
                &floater,
                &detail_vertex,
                shared_base_bvh.as_ref(),
            );
            let bvh = TriSoupBvh::build(&ds.position, &ds.indices, Some(own));
            let solid_same_as_all = solid_tris.len() == own.len();
            let solid = if solid_same_as_all {
                None
            } else {
                Some(TriSoupBvh::build(&ds.position, &ds.indices, Some(&solid_tris)))
            };
            let ao_distance = params
                .ao_distance
                .unwrap_or_else(|| (AO_DIAGONAL * cage.diagonal).min(AO_MAX));
            let thickness_distance = params
                .thickness_distance
                .unwrap_or_else(|| THICKNESS_DIAGONAL * cage.diagonal);
            symmetric = symmetric.max(cage.offset.max(cage.max_ray - cage.offset));
            groups.push(GroupBakeRuntime {
                id: id.clone(),
                offset: cage.offset,
                max_ray: cage.max_ray,
                direction: directions[g].clone(),
                bvh,
                solid_same_as_all,
                solid,
                map: own.clone(),
                solid_map: solid_tris,
                triangles: own.len(),
                ao_distance,
                thickness_distance,
                steep,
                stray: hov.stray,
                stray_parts: hov.stray_parts,
                stray_gap: hov.stray_gap,
                stray_info: hov.stray_info,
                stray_index: hov.stray_index,
                extended_reach: EXTENDED_REACH * cage.diagonal,
            });
        }

        let shared_solid = if params.ao_scope_all {
            let mut all_solid = Vec::new();
            for (g, id) in ids.iter().enumerate() {
                if params.ao_exclude.iter().any(|e| e == id) {
                    continue;
                }
                for &t in &detail_tris[g] {
                    if floater[t] == 0 {
                        all_solid.push(t);
                    }
                }
            }
            Some(TriSoupBvh::build(&ds.position, &ds.indices, Some(&all_solid)))
        } else {
            None
        };

        let mut bvh_nodes = 0usize;
        for g in &groups {
            bvh_nodes += g.node_count();
        }
        if let Some(ref sh) = shared_solid {
            bvh_nodes += sh.node_count();
        }
        let init_work_units = ((bvh_nodes + 3) / 4 + 1) as u64;
        if init_work_units > budget_limit {
            return Err(BakeError::work_budget(init_work_units, budget_limit));
        }

        let height_range = params.height_range.unwrap_or([-symmetric, symmetric]);
        let mut base_positions = Vec::with_capacity(base_mesh.vertex_count() * 3);
        for v in base_mesh.vertices() {
            base_positions.extend_from_slice(&base_mesh.position(v));
        }
        let diagonal = diagonal_of_slices(&[&base_positions, &ds.position]);
        let eps = diagonal * 1e-5;

        let mut detail_face_normals = vec![0.0f64; detail_triangles * 3];
        for t in 0..detail_triangles {
            let i0 = (ds.indices[t * 3] as usize) * 3;
            let i1 = (ds.indices[t * 3 + 1] as usize) * 3;
            let i2 = (ds.indices[t * 3 + 2] as usize) * 3;
            let a = [ds.position[i0], ds.position[i0 + 1], ds.position[i0 + 2]];
            let b = [ds.position[i1], ds.position[i1 + 1], ds.position[i1 + 2]];
            let c = [ds.position[i2], ds.position[i2 + 1], ds.position[i2 + 2]];
            let n = normalize(cross(sub(b, a), sub(c, a)));
            detail_face_normals[t * 3] = n[0];
            detail_face_normals[t * 3 + 1] = n[1];
            detail_face_normals[t * 3 + 2] = n[2];
        }

        let detail_curvature = if params.target_vertex {
            let per_v = vertex_curvature_full(&detail_mesh);
            let rv_count = ds.position.len() / 3;
            (0..rv_count)
                .map(|r| per_v[detail_mesh.h_vert[ds.vertex_corner[r] as usize] as usize])
                .collect()
        } else {
            Vec::new()
        };

        let rays = cone_rays(params.ao_rays, cos((params.ao_bias_deg / 180.0) * PI));
        let inward = cone_rays(params.thickness_rays, 1.0);

        let atlas = base_surface.map(|b| {
            let w = params.width;
            let h = params.height;
            let tiles = (w + BAKE_TILE - 1) / BAKE_TILE;
            let tile_rows = (h + BAKE_TILE - 1) / BAKE_TILE;
            let mut bins: Vec<Vec<usize>> = vec![Vec::new(); tiles * tile_rows];
            let count = b.indices.len() / 3;
            let wf = w as f64;
            let hf = h as f64;
            let tile_f = BAKE_TILE as f64;
            for t in 0..count {
                let mut xmin = f64::INFINITY;
                let mut xmax = f64::NEG_INFINITY;
                let mut ymin = f64::INFINITY;
                let mut ymax = f64::NEG_INFINITY;
                for k in 0..3 {
                    let i = b.indices[t * 3 + k] as usize;
                    let ux = b.uv[i * 2] * wf;
                    let uy = b.uv[i * 2 + 1] * hf;
                    if ux < xmin {
                        xmin = ux;
                    }
                    if ux > xmax {
                        xmax = ux;
                    }
                    if uy < ymin {
                        ymin = uy;
                    }
                    if uy > ymax {
                        ymax = uy;
                    }
                }
                let x0 = (xmin / tile_f).floor().max(0.0) as usize;
                let x1 = ((xmax / tile_f).floor() as isize).min((tiles as isize) - 1);
                let y0 = (ymin / tile_f).floor().max(0.0) as usize;
                let y1 = ((ymax / tile_f).floor() as isize).min((tile_rows as isize) - 1);
                if x1 >= x0 as isize && y1 >= y0 as isize {
                    for ty in y0..=(y1 as usize) {
                        for tx in x0..=(x1 as usize) {
                            bins[ty * tiles + tx].push(t);
                        }
                    }
                }
            }
            let islands = triangle_islands_full(&b);
            let charts = uv_chart_roots_full(&b);
            AtlasPrepFull {
                surface: b,
                islands,
                charts,
                tiles,
                bins,
            }
        });

        Ok(Self {
            params,
            base_mesh,
            detail_surface: ds,
            detail_face_normals,
            detail_curvature,
            detail_floater: floater,
            detail_triangles,
            base_face_group,
            vertex_shading,
            triangles,
            hard,
            groups,
            shared_solid,
            diagonal,
            height_range,
            position_min,
            position_max,
            eps,
            rays,
            inward,
            resample,
            atlas,
            bvh_nodes,
            init_work_units,
            correspondence: None,
            analytic: None,
        })
    }

    #[inline]
    fn interp3(&self, attr: &[f64], tri: usize, u: f64, v: f64) -> Vec3 {
        let w0 = 1.0 - u - v;
        let i0 = (self.detail_surface.indices[tri * 3] as usize) * 3;
        let i1 = (self.detail_surface.indices[tri * 3 + 1] as usize) * 3;
        let i2 = (self.detail_surface.indices[tri * 3 + 2] as usize) * 3;
        [
            w0 * attr[i0] + u * attr[i1] + v * attr[i2],
            w0 * attr[i0 + 1] + u * attr[i1 + 1] + v * attr[i2 + 1],
            w0 * attr[i0 + 2] + u * attr[i1 + 2] + v * attr[i2 + 2],
        ]
    }

    #[inline]
    fn interp2(&self, attr: &[f64], tri: usize, u: f64, v: f64) -> [f64; 2] {
        let w0 = 1.0 - u - v;
        let i0 = (self.detail_surface.indices[tri * 3] as usize) * 2;
        let i1 = (self.detail_surface.indices[tri * 3 + 1] as usize) * 2;
        let i2 = (self.detail_surface.indices[tri * 3 + 2] as usize) * 2;
        [
            w0 * attr[i0] + u * attr[i1] + v * attr[i2],
            w0 * attr[i0 + 1] + u * attr[i1 + 1] + v * attr[i2 + 1],
        ]
    }

    #[inline]
    fn interp1(&self, attr: &[f64], tri: usize, u: f64, v: f64) -> f64 {
        if attr.is_empty() {
            return 0.0;
        }
        let w0 = 1.0 - u - v;
        let i0 = self.detail_surface.indices[tri * 3] as usize;
        let i1 = self.detail_surface.indices[tri * 3 + 1] as usize;
        let i2 = self.detail_surface.indices[tri * 3 + 2] as usize;
        w0 * attr[i0] + u * attr[i1] + v * attr[i2]
    }

    #[inline]
    fn detail_normal_at(&self, tri: usize, u: f64, v: f64) -> Vec3 {
        normalize(self.interp3(&self.detail_surface.normal, tri, u, v))
    }

    fn facet_normal(&self, tri: usize) -> Option<Vec3> {
        let i0 = (self.detail_surface.indices[tri * 3] as usize) * 3;
        let i1 = (self.detail_surface.indices[tri * 3 + 1] as usize) * 3;
        let i2 = (self.detail_surface.indices[tri * 3 + 2] as usize) * 3;
        let pos = &self.detail_surface.position;
        let nrm = &self.detail_surface.normal;
        let a = [pos[i0], pos[i0 + 1], pos[i0 + 2]];
        let b = [pos[i1], pos[i1 + 1], pos[i1 + 2]];
        let d = [pos[i2], pos[i2 + 1], pos[i2 + 2]];
        let g = cross(sub(b, a), sub(d, a));
        let area = length(g);
        if !(area > 0.0) {
            return None;
        }
        let sh = add(
            add(
                [nrm[i0], nrm[i0 + 1], nrm[i0 + 2]],
                [nrm[i1], nrm[i1 + 1], nrm[i1 + 2]],
            ),
            [nrm[i2], nrm[i2 + 1], nrm[i2 + 2]],
        );
        let side = if dot(g, sh) < 0.0 { -1.0 } else { 1.0 };
        Some([(g[0] * side) / area, (g[1] * side) / area, (g[2] * side) / area])
    }

    fn correspond_one(
        &self,
        p: Vec3,
        c: Vec3,
        g: usize,
        solid: bool,
        visits: &mut u64,
    ) -> Option<CorrespondHit> {
        let group = &self.groups[g];
        let bvh = if solid { group.solid_bvh() } else { &group.bvh };
        if bvh.is_empty() {
            return None;
        }
        let origin = [
            p[0] + c[0] * group.offset,
            p[1] + c[1] * group.offset,
            p[2] + c[2] * group.offset,
        ];
        let dir = [-c[0], -c[1], -c[2]];
        let fn_arr = &self.detail_face_normals;
        let hit = bvh.raycast_bake(origin, dir, group.max_ray, false, visits, |t| {
            fn_arr[t * 3] * c[0] + fn_arr[t * 3 + 1] * c[1] + fn_arr[t * 3 + 2] * c[2] > FACING_MIN
        });
        if let Some(h) = hit {
            return Some(CorrespondHit {
                tri: h.triangle,
                u: h.u,
                v: h.v,
                q: [
                    origin[0] - c[0] * h.t,
                    origin[1] - c[1] * h.t,
                    origin[2] - c[2] * h.t,
                ],
                hit: true,
            });
        }
        let near = bvh
            .nearest_bake(p, visits, |t| {
                fn_arr[t * 3] * c[0] + fn_arr[t * 3 + 1] * c[1] + fn_arr[t * 3 + 2] * c[2]
                    > FACING_MIN
            })
            .or_else(|| bvh.nearest_bake(p, visits, |_| true))?;
        let q = self.interp3(&self.detail_surface.position, near.triangle, near.u, near.v);
        Some(CorrespondHit {
            tri: near.triangle,
            u: near.u,
            v: near.v,
            q,
            hit: false,
        })
    }

    fn correspond_within(
        &self,
        p: Vec3,
        c: Vec3,
        g: usize,
        reach: f64,
        visits: &mut u64,
    ) -> Option<CorrespondHit> {
        let group = &self.groups[g];
        let origin = [
            p[0] + c[0] * group.offset,
            p[1] + c[1] * group.offset,
            p[2] + c[2] * group.offset,
        ];
        let fn_arr = &self.detail_face_normals;
        let hit = group
            .bvh
            .raycast_bake(origin, [-c[0], -c[1], -c[2]], reach, false, visits, |t| {
                fn_arr[t * 3] * c[0] + fn_arr[t * 3 + 1] * c[1] + fn_arr[t * 3 + 2] * c[2]
                    > FACING_MIN
            })?;
        Some(CorrespondHit {
            tri: hit.triangle,
            u: hit.u,
            v: hit.v,
            q: [
                origin[0] - c[0] * hit.t,
                origin[1] - c[1] * hit.t,
                origin[2] - c[2] * hit.t,
            ],
            hit: true,
        })
    }

    fn clipped_at(
        &self,
        p: Vec3,
        c: Vec3,
        g: usize,
        hit: bool,
        visits: &mut u64,
    ) -> Option<ClipResult> {
        let group = &self.groups[g];
        if group.bvh.is_empty() {
            return None;
        }
        let fn_arr = &self.detail_face_normals;
        let origin = [
            p[0] + c[0] * group.offset,
            p[1] + c[1] * group.offset,
            p[2] + c[2] * group.offset,
        ];
        let outward = [-c[0], -c[1], -c[2]];
        let mut clip = |from: Vec3, direction: Vec3, kind: i32| -> Option<ClipResult> {
            let first = group
                .bvh
                .raycast_bake(from, direction, group.max_ray, true, visits, |t| {
                    fn_arr[t * 3] * c[0] + fn_arr[t * 3 + 1] * c[1] + fn_arr[t * 3 + 2] * c[2]
                        > FACING_MIN
                })?;
            let saved_visits = *visits;
            let far = [
                from[0] + direction[0] * group.max_ray,
                from[1] + direction[1] * group.max_ray,
                from[2] + direction[2] * group.max_ray,
            ];
            let back = group.bvh.raycast_bake(
                far,
                [-direction[0], -direction[1], -direction[2]],
                group.max_ray,
                false,
                visits,
                |t| {
                    fn_arr[t * 3] * c[0] + fn_arr[t * 3 + 1] * c[1] + fn_arr[t * 3 + 2] * c[2]
                        > FACING_MIN
                },
            );
            *visits = saved_visits;
            let (outer_t, outer_tri) = match back {
                Some(b) => (b.t, b.triangle),
                None => (group.max_ray - first.t, first.triangle),
            };
            Some(ClipResult {
                kind,
                excess: group.max_ray - outer_t,
                tri: outer_tri,
            })
        };
        let above = clip(origin, c, FINDING_ABOVE);
        if above.is_some() || hit {
            return above;
        }
        let end = [
            origin[0] - c[0] * group.max_ray,
            origin[1] - c[1] * group.max_ray,
            origin[2] - c[2] * group.max_ray,
        ];
        clip(end, outward, FINDING_BELOW)
    }

    fn find(
        &self,
        p: Vec3,
        n: Vec3,
        cage: Vec3,
        g: usize,
        averaged: bool,
        visits: &mut u64,
    ) -> (CorrespondHit, Vec3, BranchKind) {
        let mut c = cage;
        let mut found = self
            .correspond_one(p, c, g, false, visits)
            .unwrap_or(CorrespondHit {
                tri: 0,
                u: 0.0,
                v: 0.0,
                q: p,
                hit: false,
            });
        let mut branch = BranchKind::Cage;
        if averaged && !self.params.raw_cage {
            let turned = dot(self.detail_normal_at(found.tri, found.u, found.v), n);
            if turned < OWN_SIDE_COS {
                branch = BranchKind::Base;
                if let Some(own) = self.correspond_one(p, n, g, false, visits) {
                    if own.hit && dot(self.detail_normal_at(own.tri, own.u, own.v), n) > turned {
                        found = own;
                        c = n;
                    }
                }
                if dot(self.detail_normal_at(found.tri, found.u, found.v), n) < OWN_SIDE_COS {
                    let near =
                        self.correspond_within(p, n, g, self.groups[g].extended_reach, visits);
                    if let Some(near) = near {
                        if dot(self.detail_normal_at(near.tri, near.u, near.v), n) >= OWN_SIDE_COS {
                            found = near;
                            c = n;
                            branch = BranchKind::Extended;
                        } else if !(found.hit
                            && dot(self.detail_normal_at(found.tri, found.u, found.v), n)
                                > FACES_BASE_MIN)
                        {
                            branch = BranchKind::Flat;
                        }
                    } else if !(found.hit
                        && dot(self.detail_normal_at(found.tri, found.u, found.v), n)
                            > FACES_BASE_MIN)
                    {
                        branch = BranchKind::Flat;
                    }
                }
            }
        }
        (found, c, branch)
    }

    pub fn stack_sample(
        &self,
        p: Vec3,
        n: Vec3,
        cage: Vec3,
        frame_tan: Vec3,
        frame_w: f64,
        g: usize,
        averaged: bool,
        visits: &mut u64,
    ) -> (Vec3, f64) {
        let (found, c, branch) = self.find(p, n, cage, g, averaged, visits);
        let nd = if branch == BranchKind::Flat {
            n
        } else {
            self.detail_normal_at(found.tri, found.u, found.v)
        };
        (
            tangent_normal(nd, n, frame_tan, frame_w),
            dot(sub(found.q, p), c),
        )
    }

    pub fn probe_batch(&self, queries: &[ProbeQuery], budget_limit: u64) -> Result<(Vec<ProbeResult>, u64), BakeError> {
        let mut tracker = WorkTracker::new(budget_limit);
        let mut out = Vec::with_capacity(queries.len());
        for (idx, q) in queries.iter().enumerate() {
            let (found, c, branch) =
                self.find(q.p, q.n, q.cage, q.group, q.averaged, &mut tracker.visits);
            let normal = if branch == BranchKind::Flat {
                q.n
            } else {
                self.detail_normal_at(found.tri, found.u, found.v)
            };
            let facet = self.facet_normal(found.tri);
            out.push(ProbeResult {
                point: found.q,
                normal,
                height: dot(sub(found.q, q.p), c),
                hit: found.hit,
                has_facet: facet.is_some(),
                facet: facet.unwrap_or([0.0, 0.0, 0.0]),
            });
            if (idx + 1) % 64 == 0 {
                let u = 1 + tracker.drain_visit_units();
                tracker.spend(u)?;
            }
        }
        let u = 1 + tracker.drain_visit_units();
        tracker.spend(u)?;
        Ok((out, tracker.used))
    }

    fn resolve_sample(
        &self,
        p: Vec3,
        n: Vec3,
        cage: Vec3,
        g: usize,
        averaged: bool,
        base_face: i32,
        counts: &mut [f64],
        findings: &mut FindingLogFull,
        visits: &mut u64,
    ) -> (usize, f64, f64, Vec3, Vec3, f64, bool) {
        let base_c = g * GROUP_COUNTERS;
        counts[base_c] += 1.0;
        let (found, c, branch) = self.find(p, n, cage, g, averaged, visits);
        counts[base_c + 7 + (branch as usize)] += 1.0;
        if found.hit {
            counts[base_c + 1] += 1.0;
        } else {
            counts[base_c + 2] += 1.0;
        }
        let clip = self.clipped_at(p, cage, g, found.hit, visits);
        if clip.is_none() && !found.hit {
            findings.miss(
                g as i32,
                p,
                base_face,
                self.detail_surface.triangle_face[found.tri],
                length(sub(found.q, p)),
            );
        }
        if let Some(cl) = clip {
            counts[base_c + 3] += 1.0;
            findings.clip(
                g as i32,
                cl.kind,
                p,
                base_face,
                self.detail_surface.triangle_face[cl.tri],
                cl.excess,
            );
        }
        let group = &self.groups[g];
        if !group.stray.is_empty() && group.stray[found.tri] == 1 {
            counts[base_c + 4] += 1.0;
            findings.stray(g as i32, group.stray_index[found.tri], base_face);
        }
        let nd = if branch == BranchKind::Flat {
            n
        } else {
            self.detail_normal_at(found.tri, found.u, found.v)
        };
        let solid = if self.detail_floater[found.tri] == 1 {
            self.correspond_one(p, c, g, true, visits)
        } else {
            Some(found)
        };
        let height = match solid {
            None => 0.0,
            Some(s) => dot(sub(s.q, p), c),
        };
        (found.tri, found.u, found.v, found.q, nd, height, found.hit)
    }

    #[inline]
    fn ray_frame(n: Vec3, sample_index: i32) -> (Vec3, Vec3, f64, f64) {
        let (e1, e2) = ortho_basis(n);
        let turn = 2.0 * PI * hash(sample_index, 7);
        (e1, e2, cos(turn), sin(turn))
    }

    #[inline]
    fn turned(rays: &[f64], k: usize, n: Vec3, frame: (Vec3, Vec3, f64, f64)) -> Vec3 {
        let (e1, e2, c, s) = frame;
        let x0 = rays[k * 3];
        let y0 = rays[k * 3 + 1];
        let z = rays[k * 3 + 2];
        let x = x0 * c - y0 * s;
        let y = x0 * s + y0 * c;
        [
            e1[0] * x + e2[0] * y + n[0] * z,
            e1[1] * x + e2[1] * y + n[1] * z,
            e1[2] * x + e2[2] * y + n[2] * z,
        ]
    }

    fn occlusion(
        &self,
        q: Vec3,
        n: Vec3,
        sample_index: i32,
        g: usize,
        eval_params: &BakeParamsFull,
        rays: &[f64],
        shared_override: Option<&TriSoupBvh>,
        visits: &mut u64,
    ) -> f64 {
        let start = [
            q[0] + n[0] * self.eps,
            q[1] + n[1] * self.eps,
            q[2] + n[2] * self.eps,
        ];
        let count = eval_params.ao_rays;
        let reach = eval_params
            .ao_distance
            .unwrap_or(self.groups[g].ao_distance);
        let linear = eval_params.ao_linear;
        let floor = eval_params.ao_floor;
        let mut occluded = 0.0f64;
        let frame = Self::ray_frame(n, sample_index);
        let solid_bvh = self.groups[g].solid_bvh();
        for k in 0..count {
            let dir = Self::turned(rays, k, n, frame);
            let mut t = f64::INFINITY;
            if let Some(fl) = floor {
                if dir[1] < 0.0 {
                    let f = (fl - start[1]) / dir[1];
                    if f > 0.0 && f <= reach {
                        t = f;
                    }
                }
            }
            if !linear && t < f64::INFINITY {
                occluded += 1.0;
                continue;
            }
            if let Some(hit) =
                solid_bvh.raycast_bake(start, dir, reach.min(t), !linear, visits, |_| true)
            {
                t = t.min(hit.t);
            }
            if linear || t == f64::INFINITY {
                if let Some(sh) = shared_override {
                    if let Some(hit) =
                        sh.raycast_bake(start, dir, reach.min(t), !linear, visits, |_| true)
                    {
                        t = t.min(hit.t);
                    }
                }
            }
            if t < f64::INFINITY {
                occluded += if linear { 1.0 - t / reach } else { 1.0 };
            }
        }
        1.0 - occluded / (count as f64)
    }

    fn thickness(
        &self,
        q: Vec3,
        n: Vec3,
        sample_index: i32,
        g: usize,
        eval_params: &BakeParamsFull,
        inward: &[f64],
        visits: &mut u64,
    ) -> f64 {
        let back = [-n[0], -n[1], -n[2]];
        let start = [
            q[0] + back[0] * self.eps,
            q[1] + back[1] * self.eps,
            q[2] + back[2] * self.eps,
        ];
        let count = eval_params.thickness_rays;
        let reach = eval_params
            .thickness_distance
            .unwrap_or(self.groups[g].thickness_distance);
        let frame = Self::ray_frame(back, sample_index);
        let bvh = &self.groups[g].bvh;
        let mut sum = 0.0f64;
        for k in 0..count {
            let dir = Self::turned(inward, k, back, frame);
            let hit = bvh.raycast_bake(start, dir, reach, false, visits, |_| true);
            sum += match hit {
                None => 1.0,
                Some(h) => h.t / reach,
            };
        }
        sum / (count as f64)
    }

    fn sample_texture(tex: &ResampleTextureFull, s: f64, t: f64) -> [f64; 4] {
        let w = tex.width as i32;
        let h = tex.height as i32;
        let x = fract(s) * (w as f64) - 0.5;
        let y = fract(t) * (h as f64) - 0.5;
        let x0 = x.floor() as i32;
        let y0 = y.floor() as i32;
        let fx = x - (x0 as f64);
        let fy = y - (y0 as f64);
        let at = |i: i32, j: i32, c: usize| -> f64 {
            let xi = i.rem_euclid(w) as usize;
            let yj = j.rem_euclid(h) as usize;
            (tex.data[(yj * tex.width + xi) * 4 + c] as f64) / 255.0
        };
        let mut out = [0.0f64; 4];
        for c in 0..4 {
            let a = at(x0, y0, c) * (1.0 - fx) + at(x0 + 1, y0, c) * fx;
            let b = at(x0, y0 + 1, c) * (1.0 - fx) + at(x0 + 1, y0 + 1, c) * fx;
            out[c] = a * (1.0 - fy) + b * fy;
        }
        out
    }

    #[allow(clippy::too_many_arguments)]
    fn evaluate_hit(
        &self,
        tri: usize,
        u: f64,
        v: f64,
        q: Vec3,
        nd: Vec3,
        height: f64,
        hit: bool,
        n: Vec3,
        frame: Option<(Vec3, f64)>,
        g: usize,
        sample_index: i32,
        eval_params: &BakeParamsFull,
        rays: &[f64],
        inward: &[f64],
        shared_bvh: Option<&TriSoupBvh>,
        resample: Option<&ResampleTextureFull>,
        defer_occlusion: bool,
        out: &mut [f64],
        visits: &mut u64,
    ) {
        let mut ao_cached: Option<f64> = None;
        let slot_idx = self.detail_surface.triangle_slot[tri] as usize;
        let slot = &eval_params.resolved_slots[slot_idx];
        for (m, &kind) in eval_params.maps.iter().enumerate() {
            let o = m * 4;
            match kind {
                BakeMapKindFull::Normal => {
                    let tn = match frame {
                        None => nd,
                        Some((tan, w)) => tangent_normal(nd, n, tan, w),
                    };
                    out[o] = tn[0];
                    out[o + 1] = tn[1];
                    out[o + 2] = tn[2];
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::NormalObject => {
                    out[o] = nd[0];
                    out[o + 1] = nd[1];
                    out[o + 2] = nd[2];
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Height => {
                    out[o] = height;
                    out[o + 1] = 0.0;
                    out[o + 2] = 0.0;
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Position => {
                    out[o] = q[0];
                    out[o + 1] = q[1];
                    out[o + 2] = q[2];
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Curvature
                | BakeMapKindFull::Cavity
                | BakeMapKindFull::EdgeWear => {
                    out[o] = self.interp1(&self.detail_curvature, tri, u, v);
                    out[o + 1] = value_noise3(
                        q,
                        eval_params.edge_wear_noise_scale,
                        eval_params.edge_wear_noise_seed,
                    );
                    out[o + 2] = 0.0;
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Thickness => {
                    out[o] = self.thickness(q, nd, sample_index, g, eval_params, inward, visits);
                    out[o + 1] = 0.0;
                    out[o + 2] = 0.0;
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Opacity => {
                    out[o] = if hit { slot.base_color[3] } else { 0.0 };
                    out[o + 1] = 0.0;
                    out[o + 2] = 0.0;
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Ormh => {
                    let occ = if defer_occlusion {
                        1.0
                    } else {
                        *ao_cached.get_or_insert_with(|| {
                            self.occlusion(
                                q,
                                nd,
                                sample_index,
                                g,
                                eval_params,
                                rays,
                                shared_bvh,
                                visits,
                            )
                        })
                    };
                    out[o] = occ;
                    out[o + 1] = slot.roughness;
                    out[o + 2] = slot.metallic;
                    out[o + 3] = height;
                }
                BakeMapKindFull::BaseColor => {
                    out[o] = slot.base_color[0];
                    out[o + 1] = slot.base_color[1];
                    out[o + 2] = slot.base_color[2];
                    out[o + 3] = slot.base_color[3];
                }
                BakeMapKindFull::Emissive => {
                    out[o] = slot.emissive[0];
                    out[o + 1] = slot.emissive[1];
                    out[o + 2] = slot.emissive[2];
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::MaterialId => {
                    out[o] = slot.material_id[0];
                    out[o + 1] = slot.material_id[1];
                    out[o + 2] = slot.material_id[2];
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Ao => {
                    let occ = if defer_occlusion {
                        1.0
                    } else {
                        *ao_cached.get_or_insert_with(|| {
                            self.occlusion(
                                q,
                                nd,
                                sample_index,
                                g,
                                eval_params,
                                rays,
                                shared_bvh,
                                visits,
                            )
                        })
                    };
                    out[o] = occ;
                    out[o + 1] = 0.0;
                    out[o + 2] = 0.0;
                    out[o + 3] = 1.0;
                }
                BakeMapKindFull::Resample => {
                    let [s, r] = self.interp2(&self.detail_surface.uv, tri, u, v);
                    let tex = resample.expect("resample texture present for resample map");
                    let col = Self::sample_texture(tex, s, r);
                    out[o] = col[0];
                    out[o + 1] = col[1];
                    out[o + 2] = col[2];
                    out[o + 3] = col[3];
                }
            }
        }
    }

    #[inline]
    fn base_attr(&self, b: &BakeSurfaceFull, a: &[f64], width: usize, t: usize, w: [f64; 3], c: usize) -> f64 {
        let i0 = b.indices[t * 3] as usize;
        let i1 = b.indices[t * 3 + 1] as usize;
        let i2 = b.indices[t * 3 + 2] as usize;
        w[0] * a[i0 * width + c] + w[1] * a[i1 * width + c] + w[2] * a[i2 * width + c]
    }

    fn base_surface_at_weights(
        &self,
        b: &BakeSurfaceFull,
        t: usize,
        w: [f64; 3],
    ) -> (usize, Vec3, Vec3, Vec3, f64, Vec3, bool) {
        let g = self.triangles.group[t] as usize;
        let direction = &self.groups[g].direction;
        let pos = [
            self.base_attr(b, &b.position, 3, t, w, 0),
            self.base_attr(b, &b.position, 3, t, w, 1),
            self.base_attr(b, &b.position, 3, t, w, 2),
        ];
        let nrm = normalize([
            self.base_attr(b, &b.normal, 3, t, w, 0),
            self.base_attr(b, &b.normal, 3, t, w, 1),
            self.base_attr(b, &b.normal, 3, t, w, 2),
        ]);
        let tan = [
            self.base_attr(b, &b.tangent, 4, t, w, 0),
            self.base_attr(b, &b.tangent, 4, t, w, 1),
            self.base_attr(b, &b.tangent, 4, t, w, 2),
        ];
        let hand = self.base_attr(b, &b.tangent, 4, t, w, 3);
        let ray = if matches!(direction, BakeDirectionFull::Shading) {
            nrm
        } else {
            ray_direction(&self.triangles, t, w, direction, pos, self.hard.as_ref())
        };
        let averaged = averaged_part(&self.triangles, t, direction, pos, self.hard.as_ref());
        (g, pos, nrm, tan, hand, ray, averaged)
    }

    /// Evaluate base surface position, shading normal, tangent frame, cage ray direction,
    /// geometric face normal, and averaged-cage flag on base triangle `tri` at barycentrics
    /// `(1 - u - v, u, v)`.
    pub fn base_surface_at(&self, tri: usize, u: f64, v: f64) -> Option<BaseSurfaceSample> {
        let atlas = self.atlas.as_ref()?;
        let b = &atlas.surface;
        if tri >= b.indices.len() / 3 {
            return None;
        }
        let g_i32 = *self.triangles.group.get(tri)?;
        if g_i32 < 0 || (g_i32 as usize) >= self.groups.len() {
            return None;
        }
        let (group, pos, nrm, tan, hand, ray, averaged) =
            self.base_surface_at_weights(b, tri, [1.0 - u - v, u, v]);
        let face_normal = [
            self.triangles.face[tri * 3],
            self.triangles.face[tri * 3 + 1],
            self.triangles.face[tri * 3 + 2],
        ];
        Some(BaseSurfaceSample {
            group,
            pos,
            nrm,
            tan,
            hand,
            ray,
            face_normal,
            averaged,
        })
    }

    /// Batch evaluation of `base_surface_at` for analytic verification (`samples` = `(tri, u, v)`).
    pub fn base_rays_for_samples(
        &self,
        samples: &[(u32, f64, f64)],
    ) -> Result<Vec<BaseSurfaceSample>, BakeError> {
        let atlas = self.atlas.as_ref().ok_or_else(|| {
            BakeError::invalid_arg(
                "atlas required for base surface ray evaluation",
                "{}".to_string(),
                None,
            )
        })?;
        let tri_count = atlas.surface.indices.len() / 3;
        let mut out = Vec::with_capacity(samples.len());
        for &(tri_u, u, v) in samples {
            let tri = tri_u as usize;
            let sample = self.base_surface_at(tri, u, v).ok_or_else(|| {
                BakeError::invalid_arg(
                    "base triangle index out of range",
                    format!("{{\"triangle\":{tri},\"count\":{tri_count}}}"),
                    None,
                )
            })?;
            out.push(sample);
        }
        Ok(out)
    }

    #[inline]
    fn mixed_handedness(b: &BakeSurfaceFull, t: usize) -> bool {
        let mut sign = 0i32;
        for k in 0..3 {
            let w = b.tangent[(b.indices[t * 3 + k] as usize) * 4 + 3];
            let own = if w < 0.0 { -1 } else { 1 };
            if sign != 0 && own != sign {
                return true;
            }
            sign = own;
        }
        false
    }

    pub fn raster_analytic_subsamples(
        &self,
        rows: &[u32],
        active_groups: &[u8],
    ) -> Result<Vec<AnalyticSubsampleQuery>, BakeError> {
        let atlas = self.atlas.as_ref().ok_or_else(|| {
            BakeError::invalid_arg("atlas required for analytic subsamples", "{}".to_string(), None)
        })?;
        let b = &atlas.surface;
        let width = self.params.width;
        let height = self.params.height;
        let wf = width as f64;
        let hf = height as f64;
        let grid = (self.params.samples as f64).sqrt().round() as usize;
        let per_texel = grid * grid;
        let gf = grid as f64;
        let mut out = Vec::new();
        for &ty_u in rows {
            let ty = ty_u as usize;
            let (y0, y1) = row_span(ty, height);
            let mut claimed = vec![0u16; (y1 - y0) * width];
            for tx in 0..atlas.tiles {
                for &t in &atlas.bins[ty * atlas.tiles + tx] {
                    let i0 = b.indices[t * 3] as usize;
                    let i1 = b.indices[t * 3 + 1] as usize;
                    let i2 = b.indices[t * 3 + 2] as usize;
                    let p0 = [b.uv[i0 * 2] * wf, b.uv[i0 * 2 + 1] * hf];
                    let p1 = [b.uv[i1 * 2] * wf, b.uv[i1 * 2 + 1] * hf];
                    let p2 = [b.uv[i2 * 2] * wf, b.uv[i2 * 2 + 1] * hf];
                    let area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
                    if area == 0.0 {
                        continue;
                    }
                    let xa = (tx * BAKE_TILE).max(p0[0].min(p1[0]).min(p2[0]).floor().max(0.0) as usize);
                    let xb = (((tx + 1) * BAKE_TILE - 1).min(width - 1) as isize)
                        .min(p0[0].max(p1[0]).max(p2[0]).floor() as isize);
                    let ya = y0.max(p0[1].min(p1[1]).min(p2[1]).floor().max(0.0) as usize);
                    let yb = ((y1 - 1) as isize).min(p0[1].max(p1[1]).max(p2[1]).floor() as isize);
                    if xb < xa as isize || yb < ya as isize {
                        continue;
                    }
                    for y in ya..=(yb as usize) {
                        for x in xa..=(xb as usize) {
                            let local = (y - y0) * width + x;
                            let texel = (y * width + x) as u32;
                            for s in 0..per_texel {
                                let taken = (claimed[local] & (1u16 << s)) != 0;
                                let px = (x as f64) + (((s % grid) as f64) + 0.5) / gf;
                                let py = (y as f64) + (((s / grid) as f64) + 0.5) / gf;
                                let w1 = ((px - p0[0]) * (p2[1] - p0[1])
                                    - (p2[0] - p0[0]) * (py - p0[1]))
                                    / area;
                                let w2 = ((p1[0] - p0[0]) * (py - p0[1])
                                    - (px - p0[0]) * (p1[1] - p0[1]))
                                    / area;
                                let w0 = 1.0 - w1 - w2;
                                if w0 < 0.0 || w1 < 0.0 || w2 < 0.0 {
                                    continue;
                                }
                                if taken {
                                    continue;
                                }
                                claimed[local] |= 1u16 << s;
                                let g = self.triangles.group[t] as usize;
                                if active_groups.get(g).copied().unwrap_or(0) == 1 {
                                    let (_, pos, nrm, _, _, ray, averaged) =
                                        self.base_surface_at_weights(b, t, [w0, w1, w2]);
                                    out.push(AnalyticSubsampleQuery {
                                        tri: t as u32,
                                        w0,
                                        w1,
                                        w2,
                                        pos,
                                        nrm,
                                        ray,
                                        averaged,
                                        group: g as i32,
                                        texel,
                                        sub_s: s as u8,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(out)
    }

    pub fn bake_rows(
        &self,
        rows: &[u32],
        budget_limit: u64,
        analytic_enabled: bool,
        analytic_need_ray: bool,
        analytic_overrides: &[AnalyticOverride],
        want_occlusion_groups: bool,
    ) -> Result<BakeRowsOutput, BakeError> {
        let atlas = self.atlas.as_ref().ok_or_else(|| {
            BakeError::invalid_arg("texture target requires atlas", "{}".to_string(), None)
        })?;
        let b = &atlas.surface;
        let width = self.params.width;
        let height = self.params.height;
        let wf = width as f64;
        let hf = height as f64;
        let grid = (self.params.samples as f64).sqrt().round() as usize;
        let per_texel = grid * grid;
        let gf = grid as f64;

        let mut texels = 0usize;
        for &ty in rows {
            let (y0, y1) = row_span(ty as usize, height);
            texels += (y1 - y0) * width;
        }
        let maps = &self.params.maps;
        let mut sums: Vec<Vec<f64>> = maps.iter().map(|_| vec![0.0f64; texels * 4]).collect();
        let curving = self.params.guided();
        let mut point_sum = vec![0.0f64; if curving { texels * 3 } else { 0 }];
        let mut normal_sum = vec![0.0f64; if curving { texels * 3 } else { 0 }];
        let mut weight = vec![0.0f64; texels];
        let mut island = vec![NONE; texels];
        let opacity = maps.iter().position(|&m| m == BakeMapKindFull::Opacity);
        let mut hits = vec![0.0f64; if opacity.is_some() { texels } else { 0 }];
        let mut occlusion_groups = vec![-1i32; if want_occlusion_groups { texels } else { 0 }];
        let mut counts = vec![0.0f64; self.groups.len() * GROUP_COUNTERS];
        let mut findings = FindingLogFull::new(self.diagonal);
        let mut tracker = WorkTracker::new(budget_limit);
        let mut sample = vec![0.0f64; maps.len() * 4];

        let height_tolerance = STACK_HEIGHT * (self.height_range[1] - self.height_range[0]);
        let mut stack: [f64; 8] = [0.0, 0.0, 0.0, -1.0, -1.0, 0.0, 0.0, -1.0];

        let auto_overrides = if analytic_enabled && analytic_overrides.is_empty() && self.analytic.is_some() {
            self.solve_attached_analytic_rows(rows)?
        } else {
            Vec::new()
        };
        let analytic_overrides = if analytic_overrides.is_empty() { &auto_overrides[..] } else { analytic_overrides };
        let mut override_map: HashMap<(u32, u8), usize> =
            HashMap::with_capacity(analytic_overrides.len());
        for (idx, ov) in analytic_overrides.iter().enumerate() {
            override_map.insert((ov.texel, ov.sub_s), idx);
        }

        let mut base = 0usize;
        for &ty_u in rows {
            let ty = ty_u as usize;
            let (y0, y1) = row_span(ty, height);
            let mut claimed = vec![0u16; (y1 - y0) * width];
            let mut claimant = vec![0usize; (y1 - y0) * width * per_texel];
            for tx in 0..atlas.tiles {
                for &t in &atlas.bins[ty * atlas.tiles + tx] {
                    let i0 = b.indices[t * 3] as usize;
                    let i1 = b.indices[t * 3 + 1] as usize;
                    let i2 = b.indices[t * 3 + 2] as usize;
                    let p0 = [b.uv[i0 * 2] * wf, b.uv[i0 * 2 + 1] * hf];
                    let p1 = [b.uv[i1 * 2] * wf, b.uv[i1 * 2 + 1] * hf];
                    let p2 = [b.uv[i2 * 2] * wf, b.uv[i2 * 2 + 1] * hf];
                    let area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
                    if area == 0.0 {
                        continue;
                    }
                    let xa = (tx * BAKE_TILE).max(p0[0].min(p1[0]).min(p2[0]).floor().max(0.0) as usize);
                    let xb = (((tx + 1) * BAKE_TILE - 1).min(width - 1) as isize)
                        .min(p0[0].max(p1[0]).max(p2[0]).floor() as isize);
                    let ya = y0.max(p0[1].min(p1[1]).min(p2[1]).floor().max(0.0) as usize);
                    let yb = ((y1 - 1) as isize).min(p0[1].max(p1[1]).max(p2[1]).floor() as isize);
                    if xb < xa as isize || yb < ya as isize {
                        continue;
                    }
                    let is_mixed = Self::mixed_handedness(b, t);
                    let tri_face = b.triangle_face[t];
                    let tri_island = atlas.islands[t];
                    for y in ya..=(yb as usize) {
                        for x in xa..=(xb as usize) {
                            let local = (y - y0) * width + x;
                            let i = base + local;
                            let texel = y * width + x;
                            for s in 0..per_texel {
                                let taken = (claimed[local] & (1u16 << s)) != 0;
                                let px = (x as f64) + (((s % grid) as f64) + 0.5) / gf;
                                let py = (y as f64) + (((s / grid) as f64) + 0.5) / gf;
                                let w1 = ((px - p0[0]) * (p2[1] - p0[1])
                                    - (p2[0] - p0[0]) * (py - p0[1]))
                                    / area;
                                let w2 = ((p1[0] - p0[0]) * (py - p0[1])
                                    - (px - p0[0]) * (p1[1] - p0[1]))
                                    / area;
                                let w0 = 1.0 - w1 - w2;
                                if w0 < 0.0 || w1 < 0.0 || w2 < 0.0 {
                                    continue;
                                }
                                if taken {
                                    if w0 > 0.0 && w1 > 0.0 && w2 > 0.0 {
                                        let first = claimant[local * per_texel + s];
                                        let sample_for = |tri: usize, visits: &mut u64| -> (Vec3, f64) {
                                            let j0 = b.indices[tri * 3] as usize;
                                            let j1 = b.indices[tri * 3 + 1] as usize;
                                            let j2 = b.indices[tri * 3 + 2] as usize;
                                            let q0 = [b.uv[j0 * 2] * wf, b.uv[j0 * 2 + 1] * hf];
                                            let q1 = [b.uv[j1 * 2] * wf, b.uv[j1 * 2 + 1] * hf];
                                            let q2 = [b.uv[j2 * 2] * wf, b.uv[j2 * 2 + 1] * hf];
                                            let ar = (q1[0] - q0[0]) * (q2[1] - q0[1])
                                                - (q2[0] - q0[0]) * (q1[1] - q0[1]);
                                            let u1 = ((px - q0[0]) * (q2[1] - q0[1])
                                                - (q2[0] - q0[0]) * (py - q0[1]))
                                                / ar;
                                            let u2 = ((q1[0] - q0[0]) * (py - q0[1])
                                                - (px - q0[0]) * (q1[1] - q0[1]))
                                                / ar;
                                            let (gg, pos, nrm, tan, hand, ray, avg) =
                                                self.base_surface_at_weights(b, tri, [1.0 - u1 - u2, u1, u2]);
                                            self.stack_sample(
                                                pos, nrm, ray, tan, hand, gg, avg, visits,
                                            )
                                        };
                                        let (an, ah) = sample_for(first, &mut tracker.visits);
                                        let (cn, ch) = sample_for(t, &mut tracker.visits);
                                        let angle =
                                            (atan2(length(cross(an, cn)), dot(an, cn)) * 180.0) / PI;
                                        let gap = (ah - ch).abs();
                                        stack[0] += 1.0;
                                        if gap > stack[5] {
                                            stack[5] = gap;
                                        }
                                        if angle > STACK_ANGLE || gap > height_tolerance {
                                            stack[1] += 1.0;
                                            if stack[3] == -1.0 || (texel as f64) < stack[3] {
                                                stack[3] = texel as f64;
                                                stack[4] = tri_face as f64;
                                            }
                                        }
                                        if angle > stack[2] {
                                            stack[2] = angle;
                                        }
                                    }
                                    continue;
                                }
                                claimed[local] |= 1u16 << s;
                                claimant[local * per_texel + s] = t;
                                if is_mixed {
                                    stack[6] += 1.0;
                                    if stack[7] == -1.0 || (tri_face as f64) < stack[7] {
                                        stack[7] = tri_face as f64;
                                    }
                                }
                                let (g, pos, nrm, tan, hand, ray, averaged) =
                                    self.base_surface_at_weights(b, t, [w0, w1, w2]);
                                let exact = if analytic_enabled {
                                    override_map
                                        .get(&(texel as u32, s as u8))
                                        .map(|&idx| analytic_overrides[idx])
                                } else {
                                    None
                                };
                                if analytic_enabled {
                                    if exact.is_some() {
                                        counts[g * GROUP_COUNTERS + 5] += 1.0;
                                    } else {
                                        counts[g * GROUP_COUNTERS + 6] += 1.0;
                                    }
                                }
                                let (mut last_point, mut last_normal, last_hit);
                                if exact.is_some() && !analytic_need_ray {
                                    last_hit = true;
                                    let ex = exact.unwrap();
                                    last_point = ex.point;
                                    last_normal = ex.normal;
                                } else {
                                    let (tri_h, u_h, v_h, q_h, nd_h, h_h, hit_h) = self
                                        .resolve_sample(
                                            pos,
                                            nrm,
                                            ray,
                                            g,
                                            averaged,
                                            tri_face,
                                            &mut counts,
                                            &mut findings,
                                            &mut tracker.visits,
                                        );
                                    last_point = q_h;
                                    last_normal = nd_h;
                                    last_hit = hit_h;
                                    self.evaluate_hit(
                                        tri_h,
                                        u_h,
                                        v_h,
                                        q_h,
                                        nd_h,
                                        h_h,
                                        hit_h,
                                        nrm,
                                        Some((tan, hand)),
                                        g,
                                        (texel * 16 + s) as i32,
                                        &self.params,
                                        &self.rays,
                                        &self.inward,
                                        self.shared_solid.as_ref(),
                                        self.resample.as_ref(),
                                        want_occlusion_groups,
                                        &mut sample,
                                        &mut tracker.visits,
                                    );
                                }
                                if let Some(ex) = exact {
                                    for (m, &kind) in maps.iter().enumerate() {
                                        let o = m * 4;
                                        match kind {
                                            BakeMapKindFull::Normal => {
                                                let tn = tangent_normal(ex.normal, nrm, tan, hand);
                                                sample[o] = tn[0];
                                                sample[o + 1] = tn[1];
                                                sample[o + 2] = tn[2];
                                                sample[o + 3] = 1.0;
                                            }
                                            BakeMapKindFull::NormalObject => {
                                                sample[o] = ex.normal[0];
                                                sample[o + 1] = ex.normal[1];
                                                sample[o + 2] = ex.normal[2];
                                                sample[o + 3] = 1.0;
                                            }
                                            BakeMapKindFull::Height => {
                                                sample[o] = ex.height;
                                                sample[o + 1] = 0.0;
                                                sample[o + 2] = 0.0;
                                                sample[o + 3] = 1.0;
                                            }
                                            BakeMapKindFull::Position => {
                                                sample[o] = ex.point[0];
                                                sample[o + 1] = ex.point[1];
                                                sample[o + 2] = ex.point[2];
                                                sample[o + 3] = 1.0;
                                            }
                                            _ => {}
                                        }
                                    }
                                    if !analytic_need_ray {
                                        last_point = ex.point;
                                        last_normal = ex.normal;
                                    }
                                }
                                if want_occlusion_groups {
                                    occlusion_groups[i] = g as i32;
                                }
                                let opaque = opacity.is_none() || last_hit;
                                if opacity.is_some() && opaque {
                                    hits[i] += 1.0;
                                }
                                for (k, &kind) in maps.iter().enumerate() {
                                    if !opaque && opacity != Some(k) {
                                        continue;
                                    }
                                    let sum = &mut sums[k];
                                    if kind == BakeMapKindFull::MaterialId {
                                        if sum[i * 4 + 3] == 0.0 {
                                            for c in 0..4 {
                                                sum[i * 4 + c] = sample[k * 4 + c];
                                            }
                                        }
                                    } else {
                                        for c in 0..4 {
                                            sum[i * 4 + c] += sample[k * 4 + c];
                                        }
                                    }
                                }
                                weight[i] += 1.0;
                                if island[i] == NONE {
                                    island[i] = tri_island;
                                }
                                if curving && opaque {
                                    for c in 0..3 {
                                        point_sum[i * 3 + c] += last_point[c];
                                        normal_sum[i * 3 + c] += last_normal[c];
                                    }
                                }
                            }
                        }
                    }
                }
                let units = 1 + tracker.drain_visit_units();
                tracker.spend(units)?;
            }
            base += (y1 - y0) * width;
        }

        Ok(BakeRowsOutput {
            rows: rows.to_vec(),
            sums,
            weight,
            island,
            point: point_sum,
            normal: normal_sum,
            hits,
            counts,
            findings: findings.drain_flat(),
            stack,
            occlusion_groups,
            work_units: tracker.used,
        })
    }

    pub fn bake_vertices(&self, budget_limit: u64) -> Result<BakeVerticesOutput, BakeError> {
        let mesh = &self.base_mesh;
        let maps = &self.params.maps;
        let ids_len = self.base_face_group.ids.len();
        let averaged = AveragedNormalsMap::build(mesh, &self.base_face_group.face);
        let mut halves: Vec<i32> = Vec::new();
        for f in mesh.faces() {
            halves.extend(mesh.face_halves(f));
        }
        let mut pairs: HashMap<usize, usize> = HashMap::new();
        let mut pair_of: Vec<usize> = Vec::with_capacity(halves.len());
        let mut samples_at: Vec<(i32, usize, i32)> = Vec::new();
        for &h in &halves {
            let v = mesh.h_vert[h as usize];
            let face = mesh.h_face[h as usize];
            let g = self.base_face_group.face[face as usize] as usize;
            let key = (v as usize) * ids_len + g;
            let k = *pairs.entry(key).or_insert_with(|| {
                let idx = samples_at.len();
                samples_at.push((v, g, face));
                idx
            });
            pair_of.push(k);
        }
        let count = samples_at.len();
        let mut vertex_values: Vec<Vec<f64>> = maps.iter().map(|_| vec![0.0f64; count * 4]).collect();
        let weight = vec![1.0f64; count];
        let mut sample = vec![0.0f64; maps.len() * 4];
        let mut counts = vec![0.0f64; self.groups.len() * GROUP_COUNTERS];
        let mut findings = FindingLogFull::new(self.diagonal);
        let mut tracker = WorkTracker::new(budget_limit);

        for (k, &(v, g, face)) in samples_at.iter().enumerate() {
            let shading = self.vertex_shading[v as usize];
            let c = if matches!(self.groups[g].direction, BakeDirectionFull::Shading) {
                shading
            } else {
                averaged.get(mesh, v, g as i32)
            };
            let is_avg = matches!(self.groups[g].direction, BakeDirectionFull::Averaged);
            let (tri_h, u_h, v_h, q_h, nd_h, h_h, hit_h) = self.resolve_sample(
                mesh.position(v),
                shading,
                c,
                g,
                is_avg,
                face,
                &mut counts,
                &mut findings,
                &mut tracker.visits,
            );
            self.evaluate_hit(
                tri_h,
                u_h,
                v_h,
                q_h,
                nd_h,
                h_h,
                hit_h,
                shading,
                None,
                g,
                k as i32,
                &self.params,
                &self.rays,
                &self.inward,
                self.shared_solid.as_ref(),
                self.resample.as_ref(),
                false,
                &mut sample,
                &mut tracker.visits,
            );
            for m in 0..maps.len() {
                for ch in 0..4 {
                    vertex_values[m][k * 4 + ch] = sample[m * 4 + ch];
                }
            }
            let units = 1 + tracker.drain_visit_units();
            tracker.spend(units)?;
        }

        let enc = EncodeParams {
            height_range: self.height_range,
            position_min: self.position_min,
            position_max: self.position_max,
            edge_wear_range: self.params.edge_wear_range,
            edge_wear_noise_amount: self.params.edge_wear_noise_amount,
            cavity_range: self.params.cavity_range,
            fallback_slot: self.params.fallback_slot,
        };
        let curvature_range = encode_maps_f64(maps, &mut vertex_values, &weight, &enc);
        let values: Vec<Vec<f32>> = (0..maps.len())
            .map(|m| {
                let mut out = vec![0.0f32; halves.len() * 4];
                for (i, &k) in pair_of.iter().enumerate() {
                    for ch in 0..4 {
                        out[i * 4 + ch] = vertex_values[m][k * 4 + ch] as f32;
                    }
                }
                out
            })
            .collect();
        Ok(BakeVerticesOutput {
            values,
            covered: count,
            curvature_range,
            counts,
            findings: findings.drain_flat(),
            work_units: tracker.used,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn finish_texture(
        &self,
        eval_params: &BakeParamsFull,
        height_range: [f64; 2],
        position_min: Vec3,
        position_max: Vec3,
        mut sums: Vec<Vec<f64>>,
        weight: &[f64],
        island: &[i32],
        point_sum: &[f64],
        normal_sum: &[f64],
        hits: &[f64],
        filtered_override: Option<Vec<Vec<f32>>>,
    ) -> Result<FinishTextureOutput, BakeError> {
        let grid = AtlasGrid {
            width: eval_params.width as u32,
            height: eval_params.height as u32,
            wrap_u: eval_params.wrap_u.wraps(),
            wrap_v: eval_params.wrap_v.wraps(),
        };
        let texels = eval_params.width * eval_params.height;
        let covered = weight.iter().filter(|&&w| w > 0.0).count();
        if covered == 0 {
            return Err(BakeError::precondition(
                "the base uv0 covers at least one texel of the [0, 1] atlas",
                format!(
                    "{{\"resolution\":[{},{}]}}",
                    eval_params.width, eval_params.height
                ),
                Some("pack the base UVs into [0, 1] (m.uv.pack or m.uv.auto) before baking".to_string()),
            ));
        }
        let maps = &eval_params.maps;
        let curving = eval_params.guided();
        let opacity = maps.iter().position(|&m| m == BakeMapKindFull::Opacity);
        let layers: Vec<(Vec<usize>, bool)> = match opacity {
            None => vec![((0..maps.len()).collect(), true)],
            Some(op) => vec![
                (vec![op], true),
                ((0..maps.len()).filter(|&k| k != op).collect(), false),
            ],
        };
        let charts = self.atlas.as_ref().map(|a| a.charts.as_slice());
        let chart_of = |frame: i32| -> i32 {
            match charts {
                Some(ch) if frame >= 0 => ch[frame as usize],
                _ => frame,
            }
        };
        let chart_mask: Vec<u8> = weight.iter().map(|&w| if w > 0.0 { 1 } else { 0 }).collect();
        let mut owner: Vec<i32> = island.iter().map(|&f| chart_of(f)).collect();
        let fill = grid.width.max(grid.height);
        let gutter = eval_params.gutter.unwrap_or(fill);
        let enc = EncodeParams {
            height_range,
            position_min,
            position_max,
            edge_wear_range: eval_params.edge_wear_range,
            edge_wear_noise_amount: eval_params.edge_wear_noise_amount,
            cavity_range: eval_params.cavity_range,
            fallback_slot: eval_params.fallback_slot,
        };
        let mut curvature_range = 0.0f64;
        let mut output: Vec<Vec<f32>> = vec![Vec::new(); maps.len()];

        for (layer_kinds, use_weight) in layers {
            if layer_kinds.is_empty() {
                continue;
            }
            let kinds: Vec<BakeMapKindFull> = layer_kinds.iter().map(|&k| maps[k]).collect();
            let lw = if use_weight { weight } else { hits };
            let mut raw: Vec<Vec<f64>> = if let Some(ref flt) = filtered_override {
                layer_kinds
                    .iter()
                    .map(|&k| flt[k].iter().map(|&x| x as f64).collect())
                    .collect()
            } else {
                let mut r: Vec<Vec<f64>> = layer_kinds
                    .iter()
                    .map(|&k| std::mem::take(&mut sums[k]))
                    .collect();
                for i in 0..texels {
                    let w = lw[i];
                    if !(w > 0.0) {
                        continue;
                    }
                    for (j, v) in r.iter_mut().enumerate() {
                        if kinds[j] == BakeMapKindFull::MaterialId {
                            continue;
                        }
                        for c in 0..4 {
                            v[i * 4 + c] /= w;
                        }
                    }
                }
                let mut point = point_sum.to_vec();
                let mut normal = normal_sum.to_vec();
                if curving {
                    for i in 0..texels {
                        let w = lw[i];
                        if !(w > 0.0) {
                            continue;
                        }
                        let nn = normalize([normal[i * 3], normal[i * 3 + 1], normal[i * 3 + 2]]);
                        normal[i * 3] = nn[0];
                        normal[i * 3 + 1] = nn[1];
                        normal[i * 3 + 2] = nn[2];
                        for c in 0..3 {
                            point[i * 3 + c] /= w;
                        }
                    }
                }
                if eval_params.ao_denoise > 0 {
                    for (j, &kind) in kinds.iter().enumerate() {
                        if matches!(kind, BakeMapKindFull::Ao | BakeMapKindFull::Ormh) {
                            denoise_ao_full(
                                &mut r[j],
                                &normal,
                                lw,
                                island,
                                grid,
                                eval_params.ao_denoise,
                            );
                        }
                    }
                }
                if curving && kinds.iter().any(|k| k.is_curvature_family()) {
                    let curv = texture_curvature_full(
                        &point,
                        &normal,
                        lw,
                        island,
                        grid,
                        eval_params.wrap_u,
                        eval_params.wrap_v,
                    );
                    for (j, &kind) in kinds.iter().enumerate() {
                        if !kind.is_curvature_family() {
                            continue;
                        }
                        for i in 0..texels {
                            r[j][i * 4] = curv[i];
                        }
                    }
                }
                if eval_params.filter_bspline {
                    filter_bspline_full(&kinds, &mut r, lw, island, grid, &normal);
                }
                r
            };

            let r_curv = encode_maps_f64(&kinds, &mut raw, lw, &enc);
            if r_curv > curvature_range {
                curvature_range = r_curv;
            }
            let mut mask: Vec<u8> = lw.iter().map(|&w| if w > 0.0 { 1 } else { 0 }).collect();
            let mut layer_owner: Vec<i32> = island
                .iter()
                .enumerate()
                .map(|(i, &f)| if lw[i] > 0.0 { chart_of(f) } else { UNOWNED })
                .collect();
            let frame_of: Vec<i32> = island
                .iter()
                .enumerate()
                .map(|(i, &f)| if lw[i] > 0.0 { f } else { UNOWNED })
                .collect();
            let mut bufs: Vec<AtlasBufferF64Mut<'_>> = raw
                .iter_mut()
                .zip(kinds.iter())
                .map(|(data, &kind)| AtlasBufferF64Mut {
                    data: data.as_mut_slice(),
                    categorical: kind == BakeMapKindFull::MaterialId,
                })
                .collect();
            dilate_atlas_f64(&mut bufs, &mut mask, &mut layer_owner, &frame_of, grid, gutter);
            drop(bufs);
            for (j, &k) in layer_kinds.iter().enumerate() {
                output[k] = raw[j].iter().map(|&x| x as f32).collect();
            }
            if use_weight {
                owner = layer_owner;
            }
        }

        let bleed = mip_bleed(&owner, &chart_mask, grid);
        Ok(FinishTextureOutput {
            values: output,
            covered,
            curvature_range,
            bleed,
        })
    }

    pub fn correspond(
        &mut self,
        budget_limit: u64,
        analytic_enabled: bool,
        analytic_need_ray: bool,
        analytic_overrides: &[AnalyticOverride],
    ) -> Result<u64, BakeError> {
        let atlas = self.atlas.as_ref().ok_or_else(|| {
            BakeError::invalid_arg(
                "bakeCorrespond expects a texture-target bake with valid base uv0",
                "{\"target\":\"vertex\"}".to_string(),
                None,
            )
        })?;
        let b = &atlas.surface;
        let width = self.params.width;
        let height = self.params.height;
        let texels = width * height;
        let wf = width as f64;
        let hf = height as f64;
        let grid = (self.params.samples as f64).sqrt().round() as usize;
        let per_texel = grid * grid;
        let gf = grid as f64;
        let tile_rows = (height + BAKE_TILE - 1) / BAKE_TILE;

        let mut weight = vec![0.0f64; texels];
        let mut island = vec![NONE; texels];
        let mut counts = vec![0.0f64; self.groups.len() * GROUP_COUNTERS];
        let mut findings = FindingLogFull::new(self.diagonal);
        let mut tracker = WorkTracker::new(budget_limit);
        let height_tolerance = STACK_HEIGHT * (self.height_range[1] - self.height_range[0]);
        let mut stack: [f64; 8] = [0.0, 0.0, 0.0, -1.0, -1.0, 0.0, 0.0, -1.0];

        let auto_overrides = if analytic_enabled && analytic_overrides.is_empty() && self.analytic.is_some() {
            self.solve_attached_analytic_all_rows()?
        } else {
            Vec::new()
        };
        let analytic_overrides = if analytic_overrides.is_empty() { &auto_overrides[..] } else { analytic_overrides };
        let mut override_map: HashMap<(u32, u8), usize> =
            HashMap::with_capacity(analytic_overrides.len());
        for (idx, ov) in analytic_overrides.iter().enumerate() {
            override_map.insert((ov.texel, ov.sub_s), idx);
        }

        let mut texel_buf = Vec::new();
        let mut sample_idx_buf = Vec::new();
        let mut group_buf = Vec::new();
        let mut tri_buf = Vec::new();
        let mut uv_buf = Vec::new();
        let mut q_buf = Vec::new();
        let mut nd_buf = Vec::new();
        let mut bn_buf = Vec::new();
        let mut bt_buf = Vec::new();
        let mut h_buf = Vec::new();
        let mut hit_buf = Vec::new();

        for ty in 0..tile_rows {
            let (y0, y1) = row_span(ty, height);
            let mut claimed = vec![0u16; (y1 - y0) * width];
            let mut claimant = vec![0usize; (y1 - y0) * width * per_texel];
            for tx in 0..atlas.tiles {
                for &t in &atlas.bins[ty * atlas.tiles + tx] {
                    let i0 = b.indices[t * 3] as usize;
                    let i1 = b.indices[t * 3 + 1] as usize;
                    let i2 = b.indices[t * 3 + 2] as usize;
                    let p0 = [b.uv[i0 * 2] * wf, b.uv[i0 * 2 + 1] * hf];
                    let p1 = [b.uv[i1 * 2] * wf, b.uv[i1 * 2 + 1] * hf];
                    let p2 = [b.uv[i2 * 2] * wf, b.uv[i2 * 2 + 1] * hf];
                    let area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
                    if area == 0.0 {
                        continue;
                    }
                    let xa = (tx * BAKE_TILE).max(p0[0].min(p1[0]).min(p2[0]).floor().max(0.0) as usize);
                    let xb = (((tx + 1) * BAKE_TILE - 1).min(width - 1) as isize)
                        .min(p0[0].max(p1[0]).max(p2[0]).floor() as isize);
                    let ya = y0.max(p0[1].min(p1[1]).min(p2[1]).floor().max(0.0) as usize);
                    let yb = ((y1 - 1) as isize).min(p0[1].max(p1[1]).max(p2[1]).floor() as isize);
                    if xb < xa as isize || yb < ya as isize {
                        continue;
                    }
                    let is_mixed = Self::mixed_handedness(b, t);
                    let tri_face = b.triangle_face[t];
                    let tri_island = atlas.islands[t];
                    for y in ya..=(yb as usize) {
                        for x in xa..=(xb as usize) {
                            let local = (y - y0) * width + x;
                            let texel = y * width + x;
                            for s in 0..per_texel {
                                let taken = (claimed[local] & (1u16 << s)) != 0;
                                let px = (x as f64) + (((s % grid) as f64) + 0.5) / gf;
                                let py = (y as f64) + (((s / grid) as f64) + 0.5) / gf;
                                let w1 = ((px - p0[0]) * (p2[1] - p0[1])
                                    - (p2[0] - p0[0]) * (py - p0[1]))
                                    / area;
                                let w2 = ((p1[0] - p0[0]) * (py - p0[1])
                                    - (px - p0[0]) * (p1[1] - p0[1]))
                                    / area;
                                let w0 = 1.0 - w1 - w2;
                                if w0 < 0.0 || w1 < 0.0 || w2 < 0.0 {
                                    continue;
                                }
                                if taken {
                                    if w0 > 0.0 && w1 > 0.0 && w2 > 0.0 {
                                        let first = claimant[local * per_texel + s];
                                        let sample_for = |tri: usize, visits: &mut u64| -> (Vec3, f64) {
                                            let j0 = b.indices[tri * 3] as usize;
                                            let j1 = b.indices[tri * 3 + 1] as usize;
                                            let j2 = b.indices[tri * 3 + 2] as usize;
                                            let q0 = [b.uv[j0 * 2] * wf, b.uv[j0 * 2 + 1] * hf];
                                            let q1 = [b.uv[j1 * 2] * wf, b.uv[j1 * 2 + 1] * hf];
                                            let q2 = [b.uv[j2 * 2] * wf, b.uv[j2 * 2 + 1] * hf];
                                            let ar = (q1[0] - q0[0]) * (q2[1] - q0[1])
                                                - (q2[0] - q0[0]) * (q1[1] - q0[1]);
                                            let u1 = ((px - q0[0]) * (q2[1] - q0[1])
                                                - (q2[0] - q0[0]) * (py - q0[1]))
                                                / ar;
                                            let u2 = ((q1[0] - q0[0]) * (py - q0[1])
                                                - (px - q0[0]) * (q1[1] - q0[1]))
                                                / ar;
                                            let (gg, pos, nrm, tan, hand, ray, avg) =
                                                self.base_surface_at_weights(b, tri, [1.0 - u1 - u2, u1, u2]);
                                            self.stack_sample(
                                                pos, nrm, ray, tan, hand, gg, avg, visits,
                                            )
                                        };
                                        let (an, ah) = sample_for(first, &mut tracker.visits);
                                        let (cn, ch) = sample_for(t, &mut tracker.visits);
                                        let angle =
                                            (atan2(length(cross(an, cn)), dot(an, cn)) * 180.0) / PI;
                                        let gap = (ah - ch).abs();
                                        stack[0] += 1.0;
                                        if gap > stack[5] {
                                            stack[5] = gap;
                                        }
                                        if angle > STACK_ANGLE || gap > height_tolerance {
                                            stack[1] += 1.0;
                                            if stack[3] == -1.0 || (texel as f64) < stack[3] {
                                                stack[3] = texel as f64;
                                                stack[4] = tri_face as f64;
                                            }
                                        }
                                        if angle > stack[2] {
                                            stack[2] = angle;
                                        }
                                    }
                                    continue;
                                }
                                claimed[local] |= 1u16 << s;
                                claimant[local * per_texel + s] = t;
                                if is_mixed {
                                    stack[6] += 1.0;
                                    if stack[7] == -1.0 || (tri_face as f64) < stack[7] {
                                        stack[7] = tri_face as f64;
                                    }
                                }
                                let (g, pos, nrm, tan, hand, ray, averaged) =
                                    self.base_surface_at_weights(b, t, [w0, w1, w2]);
                                let exact = if analytic_enabled {
                                    override_map
                                        .get(&(texel as u32, s as u8))
                                        .map(|&idx| analytic_overrides[idx])
                                } else {
                                    None
                                };
                                if analytic_enabled {
                                    if exact.is_some() {
                                        counts[g * GROUP_COUNTERS + 5] += 1.0;
                                    } else {
                                        counts[g * GROUP_COUNTERS + 6] += 1.0;
                                    }
                                }
                                let (mut tri_h, mut u_h, mut v_h) = (0usize, 0.0, 0.0);
                                let (mut q_h, mut nd_h, mut h_h, mut hit_h) =
                                    ([0.0, 0.0, 0.0], nrm, 0.0, true);
                                if exact.is_none() || analytic_need_ray {
                                    let res = self.resolve_sample(
                                        pos,
                                        nrm,
                                        ray,
                                        g,
                                        averaged,
                                        tri_face,
                                        &mut counts,
                                        &mut findings,
                                        &mut tracker.visits,
                                    );
                                    tri_h = res.0;
                                    u_h = res.1;
                                    v_h = res.2;
                                    q_h = res.3;
                                    nd_h = res.4;
                                    h_h = res.5;
                                    hit_h = res.6;
                                }
                                if let Some(ex) = exact {
                                    q_h = ex.point;
                                    nd_h = ex.normal;
                                    h_h = ex.height;
                                }
                                texel_buf.push(texel as u32);
                                sample_idx_buf.push((texel * 16 + s) as u32);
                                group_buf.push(g as i32);
                                tri_buf.push(tri_h as i32);
                                uv_buf.push(u_h);
                                uv_buf.push(v_h);
                                q_buf.extend_from_slice(&q_h);
                                nd_buf.extend_from_slice(&nd_h);
                                bn_buf.extend_from_slice(&nrm);
                                bt_buf.extend_from_slice(&tan);
                                bt_buf.push(hand);
                                h_buf.push(h_h);
                                hit_buf.push(if hit_h { 1 } else { 0 });

                                weight[texel] += 1.0;
                                if island[texel] == NONE {
                                    island[texel] = tri_island;
                                }
                            }
                        }
                    }
                }
                let units = 1 + tracker.drain_visit_units();
                tracker.spend(units)?;
            }
        }
        let covered = weight.iter().filter(|&&w| w > 0.0).count();
        if covered == 0 {
            return Err(BakeError::precondition(
                "the base uv0 covers at least one texel of the [0, 1] atlas",
                format!("{{\"resolution\":[{},{}]}}", width, height),
                Some("pack the base UVs into [0, 1] (m.uv.pack or m.uv.auto) before baking".to_string()),
            ));
        }
        let count = texel_buf.len();
        self.correspondence = Some(StoredCorrespondence {
            count,
            texel: texel_buf,
            sample_idx: sample_idx_buf,
            group: group_buf,
            tri: tri_buf,
            uv: uv_buf,
            q: q_buf,
            nd: nd_buf,
            base_normal: bn_buf,
            base_tangent: bt_buf,
            height: h_buf,
            hit: hit_buf,
            weight,
            island,
            covered,
            counts,
            findings: findings.drain_flat(),
            stack,
        });
        Ok(tracker.used)
    }

    pub fn evaluate_correspondence(
        &self,
        eval_params: &BakeParamsFull,
        resample: Option<&ResampleTextureFull>,
        budget_limit: u64,
    ) -> Result<(FinishTextureOutput, u64, [f64; 2], Vec3, Vec3), BakeError> {
        let corr = self.correspondence.as_ref().ok_or_else(|| {
            BakeError::invalid_arg("no stored correspondence in bake session", "{}".to_string(), None)
        })?;
        let maps = &eval_params.maps;
        let texels = eval_params.width * eval_params.height;
        let mut sums: Vec<Vec<f64>> = maps.iter().map(|_| vec![0.0f64; texels * 4]).collect();
        let curving = eval_params.guided();
        let mut point_sum = vec![0.0f64; if curving { texels * 3 } else { 0 }];
        let mut normal_sum = vec![0.0f64; if curving { texels * 3 } else { 0 }];
        let opacity = maps.iter().position(|&m| m == BakeMapKindFull::Opacity);
        let mut hits = vec![0.0f64; if opacity.is_some() { texels } else { 0 }];
        let mut sample = vec![0.0f64; maps.len() * 4];
        let mut tracker = WorkTracker::new(budget_limit);

        let rays_owned;
        let rays: &[f64] = if eval_params.ao_rays == self.params.ao_rays
            && eval_params.ao_bias_deg == self.params.ao_bias_deg
        {
            &self.rays
        } else {
            rays_owned = cone_rays(
                eval_params.ao_rays,
                cos((eval_params.ao_bias_deg / 180.0) * PI),
            );
            &rays_owned
        };
        let inward_owned;
        let inward: &[f64] = if eval_params.thickness_rays == self.params.thickness_rays {
            &self.inward
        } else {
            inward_owned = cone_rays(eval_params.thickness_rays, 1.0);
            &inward_owned
        };
        let shared_owned;
        let shared_ref: Option<&TriSoupBvh> = if eval_params.ao_scope_all {
            if self.params.ao_scope_all && eval_params.ao_exclude == self.params.ao_exclude {
                self.shared_solid.as_ref()
            } else {
                let mut all_solid = Vec::new();
                for g in &self.groups {
                    if eval_params.ao_exclude.iter().any(|e| e == &g.id) {
                        continue;
                    }
                    all_solid.extend_from_slice(&g.solid_map);
                }
                shared_owned = TriSoupBvh::build(
                    &self.detail_surface.position,
                    &self.detail_surface.indices,
                    Some(&all_solid),
                );
                Some(&shared_owned)
            }
        } else {
            None
        };
        let resample_ref = resample.or(self.resample.as_ref());

        for k in 0..corr.count {
            let texel = corr.texel[k] as usize;
            let tri = corr.tri[k] as usize;
            let u = corr.uv[k * 2];
            let v = corr.uv[k * 2 + 1];
            let q = [corr.q[k * 3], corr.q[k * 3 + 1], corr.q[k * 3 + 2]];
            let nd = [corr.nd[k * 3], corr.nd[k * 3 + 1], corr.nd[k * 3 + 2]];
            let nrm = [
                corr.base_normal[k * 3],
                corr.base_normal[k * 3 + 1],
                corr.base_normal[k * 3 + 2],
            ];
            let tan = [
                corr.base_tangent[k * 4],
                corr.base_tangent[k * 4 + 1],
                corr.base_tangent[k * 4 + 2],
            ];
            let hand = corr.base_tangent[k * 4 + 3];
            let h = corr.height[k];
            let is_hit = corr.hit[k] == 1;
            self.evaluate_hit(
                tri,
                u,
                v,
                q,
                nd,
                h,
                is_hit,
                nrm,
                Some((tan, hand)),
                corr.group[k] as usize,
                corr.sample_idx[k] as i32,
                eval_params,
                rays,
                inward,
                shared_ref,
                resample_ref,
                false,
                &mut sample,
                &mut tracker.visits,
            );
            let opaque = opacity.is_none() || is_hit;
            if opacity.is_some() && opaque {
                hits[texel] += 1.0;
            }
            for (m, &kind) in maps.iter().enumerate() {
                if !opaque && opacity != Some(m) {
                    continue;
                }
                let sum = &mut sums[m];
                if kind == BakeMapKindFull::MaterialId {
                    if sum[texel * 4 + 3] == 0.0 {
                        for c in 0..4 {
                            sum[texel * 4 + c] = sample[m * 4 + c];
                        }
                    }
                } else {
                    for c in 0..4 {
                        sum[texel * 4 + c] += sample[m * 4 + c];
                    }
                }
            }
            if curving && opaque {
                for c in 0..3 {
                    point_sum[texel * 3 + c] += q[c];
                    normal_sum[texel * 3 + c] += nd[c];
                }
            }
            if (k & 4095) == 4095 {
                let u = 1 + tracker.drain_visit_units();
                tracker.spend(u)?;
            }
        }

        let height_range = eval_params.height_range.unwrap_or(self.height_range);
        let (position_min, position_max) = if eval_params.position_sphere == self.params.position_sphere {
            (self.position_min, self.position_max)
        } else {
            position_bounds_full(&self.detail_surface.position, eval_params.position_sphere)
        };
        let finished = self.finish_texture(
            eval_params,
            height_range,
            position_min,
            position_max,
            sums,
            &corr.weight,
            &corr.island,
            &point_sum,
            &normal_sum,
            &hits,
            None,
        )?;
        Ok((finished, tracker.used, height_range, position_min, position_max))
    }

    /// Rasterize the base UV atlas into compact WGSL `ActiveTexel` descriptors matching
    /// `bake-webgpu-correspond.ts:rasterizeBaseUv` byte-for-byte, including UV-stack conflict
    /// detection and mixed tangent-handedness diagnostics.
    pub fn raster_active_for_gpu(&self) -> Result<GpuRasterActiveOutput, BakeError> {
        let atlas = self.atlas.as_ref().ok_or_else(|| {
            BakeError::invalid_arg(
                "atlas required for GPU base-UV rasterization",
                "{}".to_string(),
                None,
            )
        })?;
        let b = &atlas.surface;
        let width = self.params.width;
        let height = self.params.height;
        let texels = width * height;
        let mut weight = vec![0.0f64; texels];
        let mut island = vec![NONE; texels];
        if width == 0 || height == 0 {
            return Ok(GpuRasterActiveOutput {
                active_count: 0,
                active_words: Vec::new(),
                weight,
                island,
                stack: GpuRasterStack {
                    face: -1,
                    ..GpuRasterStack::default()
                },
                handedness: GpuRasterHandedness { samples: 0, face: -1 },
            });
        }

        let tile_width = width.min(BAKE_TILE);
        let tile_height = height.min(BAKE_TILE);
        let mut claimant = vec![0usize; tile_width * tile_height];
        let height_tolerance = STACK_HEIGHT * (self.height_range[1] - self.height_range[0]);
        let mut stack = GpuRasterStack {
            samples: 0,
            conflicts: 0,
            max_angle: 0.0,
            max_height: 0.0,
            face: -1,
        };
        let mut handedness = GpuRasterHandedness { samples: 0, face: -1 };
        let mut first_stack_texel: i32 = -1;

        let occupied = atlas.bins.iter().filter(|bin| !bin.is_empty()).count();
        let capacity = texels.min(occupied * BAKE_TILE * BAKE_TILE);
        let mut active_words: Vec<u32> = Vec::with_capacity(capacity * 20);
        let mut active_count: usize = 0;

        let tile_rows = (height + BAKE_TILE - 1) / BAKE_TILE;
        let wf = width as f64;
        let hf = height as f64;
        let mut stack_visits = 0u64;

        let uv_coords = |t: usize| -> [f64; 6] {
            let i0 = b.indices[t * 3] as usize;
            let i1 = b.indices[t * 3 + 1] as usize;
            let i2 = b.indices[t * 3 + 2] as usize;
            [
                b.uv[i0 * 2] * wf,
                b.uv[i0 * 2 + 1] * hf,
                b.uv[i1 * 2] * wf,
                b.uv[i1 * 2 + 1] * hf,
                b.uv[i2 * 2] * wf,
                b.uv[i2 * 2 + 1] * hf,
            ]
        };

        for ty in 0..tile_rows {
            let y0 = ty * BAKE_TILE;
            let y1 = height.min(y0 + BAKE_TILE);
            for tx in 0..atlas.tiles {
                let tile_left = tx * BAKE_TILE;
                let tile_right_max = ((tx + 1) * BAKE_TILE - 1).min(width - 1) as isize;
                for &t in &atlas.bins[ty * atlas.tiles + tx] {
                    let [x0, y0u, x1, y1u, x2, y2u] = uv_coords(t);
                    let area = (x1 - x0) * (y2u - y0u) - (x2 - x0) * (y1u - y0u);
                    if area == 0.0 {
                        continue;
                    }
                    let inv_area = 1.0 / area;
                    let xa = (tile_left as isize).max(x0.min(x1).min(x2).floor() as isize);
                    let xb = tile_right_max.min(x0.max(x1).max(x2).floor() as isize);
                    let ya = (y0 as isize).max(y0u.min(y1u).min(y2u).floor() as isize);
                    let yb = ((y1 - 1) as isize).min(y0u.max(y1u).max(y2u).floor() as isize);
                    if xb < xa || yb < ya {
                        continue;
                    }

                    let is_mixed = Self::mixed_handedness(b, t);
                    let isl = atlas.islands[t];
                    let face = b.triangle_face[t];

                    for y in (ya as usize)..=(yb as usize) {
                        let py = (y as f64) + 0.5;
                        let tile_row_base = (y - y0) * tile_width;
                        for x in (xa as usize)..=(xb as usize) {
                            let px = (x as f64) + 0.5;
                            let w1 = ((px - x0) * (y2u - y0u) - (x2 - x0) * (py - y0u)) * inv_area;
                            let w2 = ((x1 - x0) * (py - y0u) - (px - x0) * (y1u - y0u)) * inv_area;
                            let w0 = 1.0 - w1 - w2;
                            if w0 < 0.0 || w1 < 0.0 || w2 < 0.0 {
                                continue;
                            }
                            let texel = y * width + x;
                            let claim_slot = tile_row_base + (x - tile_left);
                            if weight[texel] != 0.0 {
                                if w0 > 0.0 && w1 > 0.0 && w2 > 0.0 {
                                    let first = claimant[claim_slot];
                                    let [fx0, fy0, fx1, fy1, fx2, fy2] = uv_coords(first);
                                    let fa =
                                        (fx1 - fx0) * (fy2 - fy0) - (fx2 - fx0) * (fy1 - fy0);
                                    let fw1 =
                                        ((px - fx0) * (fy2 - fy0) - (fx2 - fx0) * (py - fy0)) / fa;
                                    let fw2 =
                                        ((fx1 - fx0) * (py - fy0) - (px - fx0) * (fy1 - fy0)) / fa;
                                    let (ag, apos, anrm, atan, ahand, aray, aavg) = self
                                        .base_surface_at_weights(b, first, [1.0 - fw1 - fw2, fw1, fw2]);
                                    let (a_nrm, a_h) = self.stack_sample(
                                        apos,
                                        anrm,
                                        aray,
                                        atan,
                                        ahand,
                                        ag,
                                        aavg,
                                        &mut stack_visits,
                                    );
                                    let (cg, cpos, cnrm, ctan, chand, cray, cavg) =
                                        self.base_surface_at_weights(b, t, [w0, w1, w2]);
                                    let (c_nrm, c_h) = self.stack_sample(
                                        cpos,
                                        cnrm,
                                        cray,
                                        ctan,
                                        chand,
                                        cg,
                                        cavg,
                                        &mut stack_visits,
                                    );
                                    let angle =
                                        (atan2(length(cross(a_nrm, c_nrm)), dot(a_nrm, c_nrm))
                                            * 180.0)
                                            / PI;
                                    let gap = (a_h - c_h).abs();
                                    stack.samples += 1;
                                    if gap > stack.max_height {
                                        stack.max_height = gap;
                                    }
                                    if angle > stack.max_angle {
                                        stack.max_angle = angle;
                                    }
                                    if angle > STACK_ANGLE || gap > height_tolerance {
                                        stack.conflicts += 1;
                                        if first_stack_texel < 0 || (texel as i32) < first_stack_texel
                                        {
                                            first_stack_texel = texel as i32;
                                            stack.face = face;
                                        }
                                    }
                                }
                                continue;
                            }

                            claimant[claim_slot] = t;
                            weight[texel] = 1.0;
                            island[texel] = isl;
                            if is_mixed {
                                handedness.samples += 1;
                                if handedness.face == -1 || face < handedness.face {
                                    handedness.face = face;
                                }
                            }
                            let (g, pos, nrm, tan, hand, ray, averaged) =
                                self.base_surface_at_weights(b, t, [w0, w1, w2]);
                            active_words.extend_from_slice(&[
                                (pos[0] as f32).to_bits(),
                                (pos[1] as f32).to_bits(),
                                (pos[2] as f32).to_bits(),
                                (g as i32) as u32,
                                (nrm[0] as f32).to_bits(),
                                (nrm[1] as f32).to_bits(),
                                (nrm[2] as f32).to_bits(),
                                if averaged { 1u32 } else { 0u32 },
                                (ray[0] as f32).to_bits(),
                                (ray[1] as f32).to_bits(),
                                (ray[2] as f32).to_bits(),
                                isl as u32,
                                (tan[0] as f32).to_bits(),
                                (tan[1] as f32).to_bits(),
                                (tan[2] as f32).to_bits(),
                                (hand as f32).to_bits(),
                                texel as u32,
                                0u32,
                                0u32,
                                0u32,
                            ]);
                            active_count += 1;
                        }
                    }
                }
            }
        }

        Ok(GpuRasterActiveOutput {
            active_count,
            active_words,
            weight,
            island,
            stack,
            handedness,
        })
    }

    /// Build flat stackless preorder solid-detail occlusion BVH buffers for all bake groups,
    /// matching `bake-webgpu.ts:prepareBakeOcclusion` and `bvh.ts:_appendOcclusionTree`.
    pub fn build_solid_occlusion_bvh_groups(&self) -> GpuSolidOcclusionBvh {
        let positions: Vec<f32> = self.detail_surface.position.iter().map(|&x| x as f32).collect();
        let total_solid: usize = self.groups.iter().map(|g| g.solid_map.len()).sum();
        let mut group_tris = Vec::with_capacity(total_solid);
        let mut group_ranges = Vec::with_capacity(self.groups.len() * 4);
        for g in &self.groups {
            let start = group_tris.len() as u32;
            group_tris.extend(g.solid_map.iter().map(|&t| t as u32));
            let end = group_tris.len() as u32;
            // Same range for all & solid slots so `build_gpu_bake_bvh_groups` builds one tree per group.
            group_ranges.extend_from_slice(&[start, end, start, end]);
        }
        let pack = crate::mesh::bvh::build_gpu_bake_bvh_groups(
            &positions,
            &positions,
            &self.detail_surface.indices,
            &[],
            &[],
            &[],
            &group_tris,
            &group_ranges,
        );
        let tri_count = pack.tris.len() / 16;
        let mut triangles = Vec::with_capacity(tri_count * 12);
        for chunk in pack.tris.chunks_exact(16) {
            triangles.extend_from_slice(&[
                f32::from_bits(chunk[0]),
                f32::from_bits(chunk[1]),
                f32::from_bits(chunk[2]),
                0.0,
                f32::from_bits(chunk[4]),
                f32::from_bits(chunk[5]),
                f32::from_bits(chunk[6]),
                0.0,
                f32::from_bits(chunk[8]),
                f32::from_bits(chunk[9]),
                f32::from_bits(chunk[10]),
                0.0,
            ]);
        }
        let roots = pack.group_roots.chunks_exact(2).map(|r| r[0]).collect();
        GpuSolidOcclusionBvh {
            nodes: pack.nodes,
            triangles,
            roots,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bake::full_cage::{BakeCageSpecFull, BakeSurfaceFull, ResolvedSlotFull};
    use crate::mesh::{CornerChannelKind, FACE_FLOAT};
    use crate::ops::primitives::{append_box, Attribution};
    use crate::query::export_mesh::{export_mesh, ExportMeshOptions};
    use crate::uv::fxem::{encode_fxem, FxemNames};

    fn make_planar_quad_mesh(y: f64, half: f64, uv_range: [f32; 4]) -> EditMesh {
        let mut m = EditMesh::new();
        let v0 = m.add_vertex(-half, y, -half).unwrap();
        let v1 = m.add_vertex(-half, y, half).unwrap();
        let v2 = m.add_vertex(half, y, half).unwrap();
        let v3 = m.add_vertex(half, y, -half).unwrap();
        let f = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let halves = m.face_halves(f);
        let uvs = [
            [uv_range[0], uv_range[1]],
            [uv_range[0], uv_range[3]],
            [uv_range[2], uv_range[3]],
            [uv_range[2], uv_range[1]],
        ];
        for (h, uv) in halves.into_iter().zip(uvs) {
            m.set_corner(CornerChannelKind::Uv0, h, &uv);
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

    fn make_test_params(w: usize, h: usize) -> BakeParamsFull {
        let slot = ResolvedSlotFull {
            base_color: [1.0, 1.0, 1.0, 1.0],
            roughness: 0.5,
            metallic: 0.0,
            emissive: [0.0, 0.0, 0.0],
            material_id: [0.9, 0.12, 0.1],
        };
        BakeParamsFull {
            maps: vec![BakeMapKindFull::Normal, BakeMapKindFull::Height, BakeMapKindFull::Ao],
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

    /// Exact CPU simulation of `bake-webgpu.ts:traceDistance` over `GpuSolidOcclusionBvh`.
    fn wgsl_trace_distance(
        bvh: &GpuSolidOcclusionBvh,
        root: i32,
        o: [f32; 3],
        d: [f32; 3],
        reach: f32,
    ) -> f32 {
        if root < 0 {
            return reach;
        }
        let mut limit = reach;
        let mut i = root as usize;
        let end = (bvh.nodes[i * 8 + 7] >> 4) as usize;
        while i < end {
            let base = i * 8;
            let low = [
                f32::from_bits(bvh.nodes[base]),
                f32::from_bits(bvh.nodes[base + 1]),
                f32::from_bits(bvh.nodes[base + 2]),
            ];
            let first = bvh.nodes[base + 3] as i32;
            let high = [
                f32::from_bits(bvh.nodes[base + 4]),
                f32::from_bits(bvh.nodes[base + 5]),
                f32::from_bits(bvh.nodes[base + 6]),
            ];
            let end_and_count = bvh.nodes[base + 7];

            let mut near = 0.0f32;
            let mut far = limit;
            let mut hit_box = true;
            for c in 0..3 {
                if d[c].abs() <= 1e-20 {
                    if o[c] < low[c] || o[c] > high[c] {
                        hit_box = false;
                        break;
                    }
                } else {
                    let lo = (low[c] - o[c]) / d[c];
                    let hi = (high[c] - o[c]) / d[c];
                    near = near.max(lo.min(hi));
                    far = far.min(lo.max(hi));
                }
            }
            if !hit_box || near > far {
                i = (end_and_count >> 4) as usize;
                continue;
            }
            if first < 0 {
                let start = (-1 - first) as usize;
                let count = (end_and_count & 15) as usize;
                for t in 0..count {
                    let tb = (start + t) * 12;
                    let a = [bvh.triangles[tb], bvh.triangles[tb + 1], bvh.triangles[tb + 2]];
                    let e1 = [
                        bvh.triangles[tb + 4],
                        bvh.triangles[tb + 5],
                        bvh.triangles[tb + 6],
                    ];
                    let e2 = [
                        bvh.triangles[tb + 8],
                        bvh.triangles[tb + 9],
                        bvh.triangles[tb + 10],
                    ];
                    let p = [
                        d[1] * e2[2] - d[2] * e2[1],
                        d[2] * e2[0] - d[0] * e2[2],
                        d[0] * e2[1] - d[1] * e2[0],
                    ];
                    let det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
                    if det == 0.0 {
                        continue;
                    }
                    let s = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
                    let u = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) / det;
                    if u < 0.0 || u > 1.0 {
                        continue;
                    }
                    let q = [
                        s[1] * e1[2] - s[2] * e1[1],
                        s[2] * e1[0] - s[0] * e1[2],
                        s[0] * e1[1] - s[1] * e1[0],
                    ];
                    let v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det;
                    if v < 0.0 || u + v > 1.0 {
                        continue;
                    }
                    let dist = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det;
                    if dist >= 0.0 && dist < limit {
                        limit = dist;
                    }
                }
            }
            i += 1;
        }
        limit
    }

    #[test]
    fn raster_active_for_gpu_and_base_rays_match_layout_and_surface() {
        let base = make_planar_quad_mesh(0.0, 1.0, [0.125, 0.125, 0.875, 0.875]);
        let detail = make_planar_quad_mesh(0.1, 1.0, [0.125, 0.125, 0.875, 0.875]);
        let base_fxem = encode_fxem(&base, &FxemNames::from_mesh(&base));
        let detail_fxem = encode_fxem(&detail, &FxemNames::from_mesh(&detail));
        let base_surf = export_bake_surface(&base);
        let detail_surf = export_bake_surface(&detail);
        let params = make_test_params(16, 16);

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

        let raster = session.raster_active_for_gpu().unwrap();
        // UV [0.125, 0.875] on 16x16 covers texels x in 2..14, y in 2..14 => 12 * 12 = 144 texels.
        assert_eq!(raster.active_count, 144);
        assert_eq!(raster.active_words.len(), 144 * 20);
        assert_eq!(raster.weight.len(), 256);
        assert_eq!(raster.island.len(), 256);
        assert_eq!(raster.stack.samples, 0);
        assert_eq!(raster.stack.conflicts, 0);
        assert_eq!(raster.stack.face, -1);
        assert_eq!(raster.handedness.samples, 0);
        assert_eq!(raster.handedness.face, -1);

        // Verify exact WGSL ActiveTexel bit layout on the first active texel.
        let w = &raster.active_words[0..20];
        let py = f32::from_bits(w[1]);
        let group = w[3] as i32;
        let ny = f32::from_bits(w[5]);
        let averaged = w[7];
        let ray_y = f32::from_bits(w[9]);
        let isl = w[11] as i32;
        let hand = f32::from_bits(w[15]);
        let texel = w[16] as usize;
        assert!(py.abs() < 1e-6);
        assert_eq!(group, 0);
        assert!((ny - 1.0).abs() < 1e-5);
        assert_eq!(averaged, 1);
        assert!((ray_y - 1.0).abs() < 1e-5);
        assert_eq!(isl, 0);
        assert!(hand.abs() > 0.5);
        assert_eq!(raster.weight[texel], 1.0);
        assert_eq!(raster.island[texel], 0);
        assert_eq!((w[17], w[18], w[19]), (0, 0, 0));

        // Verify base_surface_at & base_rays_for_samples.
        let s0 = session.base_surface_at(0, 0.25, 0.25).unwrap();
        assert_eq!(s0.group, 0);
        assert!((s0.pos[1]).abs() < 1e-9);
        assert!((s0.nrm[1] - 1.0).abs() < 1e-9);
        assert!((s0.ray[1] - 1.0).abs() < 1e-9);
        assert!((s0.face_normal[1] - 1.0).abs() < 1e-9);
        assert!(s0.averaged);
        assert!(session.base_surface_at(99, 0.0, 0.0).is_none());

        let batch = session
            .base_rays_for_samples(&[(0, 0.25, 0.25), (1, 0.3, 0.3)])
            .unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0].pos, s0.pos);
        assert!(session.base_rays_for_samples(&[(99, 0.0, 0.0)]).is_err());
    }

    #[test]
    fn build_solid_occlusion_bvh_groups_excludes_floaters_and_matches_wgsl_traversal() {
        let base = make_planar_quad_mesh(0.0, 1.0, [0.1, 0.1, 0.9, 0.9]);
        let mut detail = EditMesh::new();
        // Solid box centered at (0, 0.5, 0) (12 triangles after export -> forces multi-level BVH)
        let solid_faces = append_box(
            &mut detail,
            [1.0, 0.5, 1.0],
            [2, 1, 2],
            [0.0, 0.5, 0.0],
            Attribution::default(),
        )
        .unwrap();
        // Add a floater box at y = 2.0 that MUST be excluded from the solid occlusion BVH.
        let floater_faces_ids = append_box(
            &mut detail,
            [1.0, 0.2, 1.0],
            [1, 1, 1],
            [0.0, 2.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        for f in &floater_faces_ids {
            detail.f_flags[*f as usize] |= FACE_FLOAT;
        }
        // Populate planar uv0 on every detail face so export succeeds cleanly.
        for f in detail.faces() {
            for h in detail.face_halves(f) {
                let p = detail.position(detail.h_vert[h as usize]);
                detail.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32, p[2] as f32]);
            }
        }
        assert!(!solid_faces.is_empty());

        let base_fxem = encode_fxem(&base, &FxemNames::from_mesh(&base));
        let detail_fxem = encode_fxem(&detail, &FxemNames::from_mesh(&detail));
        let base_dec = decode_fxem(&base_fxem).unwrap();
        let detail_dec = decode_fxem(&detail_fxem).unwrap();
        let base_surf = export_bake_surface(&base_dec);
        let detail_surf = export_bake_surface(&detail_dec);
        let params = make_test_params(8, 8);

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

        let occ = session.build_solid_occlusion_bvh_groups();
        assert_eq!(occ.roots.len(), 1);
        assert_eq!(occ.roots[0], 0);
        assert_eq!(occ.triangles.len() / 12, session.groups[0].solid_map.len());
        assert!(session.groups[0].solid_map.len() < session.groups[0].map.len());
        // Verify node alignment (8 u32s per node) and end pointer of root equals total node count.
        let node_count = occ.nodes.len() / 8;
        assert_eq!(occ.nodes.len(), node_count * 8);
        assert_eq!((occ.nodes[7] >> 4) as usize, node_count);

        // Ray straight up from (0, 0, 0): hits bottom of solid box at y = 0.25.
        let hit_solid = wgsl_trace_distance(&occ, occ.roots[0], [0.0, 0.0, 0.0], [0.0, 1.0, 0.0], 5.0);
        assert!((hit_solid - 0.25).abs() < 1e-4, "expected 0.25, got {hit_solid}");

        // Ray straight down from (0, 3.0, 0): passes through floater at y = 2.0 and hits solid top at y = 0.75 (t = 2.25).
        let hit_past_floater =
            wgsl_trace_distance(&occ, occ.roots[0], [0.0, 3.0, 0.0], [0.0, -1.0, 0.0], 5.0);
        assert!(
            (hit_past_floater - 2.25).abs() < 1e-4,
            "floater must be excluded; expected 2.25, got {hit_past_floater}"
        );

        // Miss ray returns reach unchanged.
        let miss = wgsl_trace_distance(&occ, occ.roots[0], [10.0, 0.0, 0.0], [0.0, 1.0, 0.0], 3.5);
        assert_eq!(miss, 3.5);
    }

    #[test]
    fn raster_active_for_gpu_detects_uv_stack_conflicts() {
        let mut base = EditMesh::new();
        let mut detail = EditMesh::new();
        // Two disjoint base quads sharing identical UV [0.25, 0.75]^2, backed by detail at y = 0.05 vs y = 0.30.
        for &(x0, x1, dy) in &[(-1.0, -0.2, 0.05), (0.2, 1.0, 0.30)] {
            for (m, y) in [(&mut base, 0.0), (&mut detail, dy)] {
                let v0 = m.add_vertex(x0, y, -0.4).unwrap();
                let v1 = m.add_vertex(x0, y, 0.4).unwrap();
                let v2 = m.add_vertex(x1, y, 0.4).unwrap();
                let v3 = m.add_vertex(x1, y, -0.4).unwrap();
                let f = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
                for (h, uv) in m.face_halves(f).into_iter().zip([
                    [0.25f32, 0.25], [0.25, 0.75], [0.75, 0.75], [0.75, 0.25],
                ]) {
                    m.set_corner(CornerChannelKind::Uv0, h, &uv);
                }
            }
        }
        let base_fxem = encode_fxem(&base, &FxemNames::from_mesh(&base));
        let detail_fxem = encode_fxem(&detail, &FxemNames::from_mesh(&detail));
        let base_surf = export_bake_surface(&decode_fxem(&base_fxem).unwrap());
        let detail_surf = export_bake_surface(&decode_fxem(&detail_fxem).unwrap());
        let session = FullBakeSession::prepare(
            &base_fxem, &detail_fxem, Some(base_surf), detail_surf, None, make_test_params(8, 8), 1_000_000,
        ).unwrap();
        let raster = session.raster_active_for_gpu().unwrap();
        assert_eq!(raster.active_count, 16);
        assert!(raster.stack.samples > 0);
        assert!(raster.stack.conflicts > 0);
        assert!(raster.stack.max_height > 0.2);
        assert!(raster.stack.face >= 0);
    }
}
