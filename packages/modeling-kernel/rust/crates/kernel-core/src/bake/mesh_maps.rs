//! Single-mesh UV-space baking directly over `EditMesh` + `Bvh`: the mesh bakes onto its own
//! `uv0` layout (no high/low pair), which is what procedural surface masks read.
//!
//! Produces `f32` intermediate maps (`ao`, `curvature`, `normal`, per-material-slot binary
//! masks, object-space `position` and `world_normal`) with automatic UV gutter dilation
//! (`dilate_uv_gutter`) so seams never bleed.
//!
//! A bake rasterizes the faces of the requested material slots only; every face of the mesh
//! still occludes. Faces whose `uv0` lies outside the unit square belong to another layout
//! (a tiling projection, another atlas) and are skipped rather than clamped into this one.

use crate::error::KernelError;
use crate::mesh::bvh::Bvh;
use crate::mesh::geom::{add, cross, dot, face_normal, length, normalize, scale, sub, Vec3};
use crate::mesh::{CornerChannelKind, EditMesh, NONE};
use crate::surface::buffer::ImageBuffer;
use crate::surface::buffer::try_filled;
use crate::surface::filters::dilate_uv_gutter;

/// Bake request flags (bitmask for C-ABI / Rust callers).
pub const BAKE_AO: u32 = 1 << 0;
pub const BAKE_CURVATURE: u32 = 1 << 1;
pub const BAKE_NORMAL: u32 = 1 << 2;
pub const BAKE_MATERIAL_MASK: u32 = 1 << 3;
pub const BAKE_POSITION: u32 = 1 << 4;
pub const BAKE_WORLD_NORMAL: u32 = 1 << 5;

#[derive(Debug, Clone, Copy)]
pub struct BakeOptions {
    pub width: u32,
    pub height: u32,
    /// Bitmask of `BAKE_*` maps to generate.
    pub maps: u32,
    /// Number of cosine-weighted hemisphere rays per covered texel for AO.
    pub ao_samples: u32,
    /// Maximum ray distance for AO occlusion tests.
    pub ao_max_distance: f64,
    /// Ray origin normal offset bias to prevent self-intersection.
    pub ao_bias: f64,
    /// Gain on the curvature signal around 0.5 (default 1.5).
    pub curvature_gain: f32,
    /// Distance from an edge, in mesh units, over which its curvature fades (default 0.02).
    pub curvature_width: f64,
    /// UV gutter dilation radius in texels (default 8).
    pub gutter_padding: u32,
    /// Target material slot ID when `BAKE_MATERIAL_MASK` is requested.
    pub material_slot: i32,
    /// Faces meeting at a vertex share its shading normal while their normals differ by at
    /// most this angle; a sharper edge stays hard (default 60 degrees).
    pub smooth_angle_deg: f32,
}

impl Default for BakeOptions {
    fn default() -> Self {
        Self {
            width: 512,
            height: 512,
            maps: BAKE_AO | BAKE_CURVATURE,
            ao_samples: 16,
            ao_max_distance: 1.0,
            ao_bias: 1e-4,
            curvature_gain: 1.5,
            curvature_width: 0.02,
            gutter_padding: 8,
            material_slot: 0,
            smooth_angle_deg: 60.0,
        }
    }
}

pub struct BakedMeshMaps {
    pub ao: Option<ImageBuffer>,
    pub curvature: Option<ImageBuffer>,
    pub normal: Option<ImageBuffer>,
    pub material_mask: Option<ImageBuffer>,
    /// Object-space position per texel (3 channels, mesh units).
    pub position: Option<ImageBuffer>,
    /// Object-space smooth normal per texel (3 channels, unit length).
    pub world_normal: Option<ImageBuffer>,
    pub covered_texels: u32,
}

#[inline]
fn hash_u32(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^= x >> 16;
    x
}

/// One edge of a face as the curvature bake sees it: its segment and how sharply the surface
/// turns across it, positive where convex and negative where concave.
struct FaceEdge {
    a: Vec3,
    b: Vec3,
    turn: f32,
}

/// The edges of `f` the surface turns across. The turn is the angle between the two face
/// normals as a fraction of a right angle (clamped to 1); boundary edges do not turn.
fn face_turning_edges(mesh: &EditMesh, f: i32, halves: &[i32], fnorm: Vec3) -> Vec<FaceEdge> {
    let mut edges = Vec::with_capacity(halves.len());
    for &h in halves {
        let g = mesh.h_face[(h ^ 1) as usize];
        if g == NONE || g == f {
            continue;
        }
        let gnorm = face_normal(mesh, g);
        if length(gnorm) < 1e-12 {
            continue;
        }
        let angle = dot(fnorm, gnorm).clamp(-1.0, 1.0).acos();
        if angle < 1e-4 {
            continue;
        }
        let [va, vb] = mesh.edge_vertices(h >> 1);
        let a = mesh.position(va);
        let b = mesh.position(vb);
        // Convex when the neighbour falls away below this face's plane.
        let away = dot(fnorm, sub(crate::mesh::geom::face_centroid(mesh, g), a));
        let turn = (angle / std::f64::consts::FRAC_PI_2).min(1.0) as f32;
        edges.push(FaceEdge { a, b, turn: if away < 0.0 { turn } else { -turn } });
    }
    edges
}

#[inline]
fn distance_to_segment(p: Vec3, a: Vec3, b: Vec3) -> f64 {
    let ab = sub(b, a);
    let len2 = dot(ab, ab);
    let t = if len2 > 1e-24 { (dot(sub(p, a), ab) / len2).clamp(0.0, 1.0) } else { 0.0 };
    length(sub(p, add(a, scale(ab, t))))
}

/// Curvature in `[0, 1]` at `p` on a face: 0.5 on flat surface, rising toward 1 within
/// `width` of a convex edge and falling toward 0 within `width` of a concave one. It is a
/// function of distance, so it does not depend on how the face is tessellated.
fn edge_curvature(edges: &[FaceEdge], p: Vec3, width: f64, gain: f32) -> f32 {
    let mut convex = 0.0f32;
    let mut concave = 0.0f32;
    for e in edges {
        let near = (1.0 - distance_to_segment(p, e.a, e.b) / width).max(0.0) as f32;
        if near <= 0.0 {
            continue;
        }
        if e.turn > 0.0 {
            convex = convex.max(e.turn * near);
        } else {
            concave = concave.max(-e.turn * near);
        }
    }
    (0.5 + 0.5 * ((convex - concave) * gain).clamp(-1.0, 1.0)).clamp(0.0, 1.0)
}

/// Area-weighted normal of every face (zero for a degenerate face) and the faces around each vertex.
fn face_area_normals(mesh: &EditMesh) -> (Vec<Vec3>, Vec<Vec<i32>>) {
    let f_count = mesh.face_high_water.max(0) as usize;
    let v_count = mesh.vertex_high_water.max(0) as usize;
    let mut normals = vec![[0.0f64; 3]; f_count];
    let mut around: Vec<Vec<i32>> = vec![Vec::new(); v_count];
    for f in mesh.faces() {
        let verts = mesh.face_vertices(f);
        if verts.len() < 3 {
            continue;
        }
        let p0 = mesh.position(verts[0]);
        let mut area_n = [0.0f64; 3];
        for i in 1..(verts.len() - 1) {
            area_n = add(
                area_n,
                cross(sub(mesh.position(verts[i]), p0), sub(mesh.position(verts[i + 1]), p0)),
            );
        }
        normals[f as usize] = area_n;
        for &v in &verts {
            around[v as usize].push(f);
        }
    }
    (normals, around)
}

/// Shading normal of face `f` at vertex `v`: the area-weighted mean of the faces around `v`
/// whose normals lie within the smoothing angle of `f`'s, so a hard edge keeps both sides flat.
fn corner_normal(
    normals: &[Vec3],
    around: &[Vec<i32>],
    f: i32,
    v: i32,
    cos_limit: f64,
    fallback: Vec3,
) -> Vec3 {
    let own = normalize(normals[f as usize]);
    if length(own) < 1e-12 {
        return fallback;
    }
    let mut sum = [0.0f64; 3];
    for &g in &around[v as usize] {
        let other = normals[g as usize];
        let len = length(other);
        if len > 1e-18 && dot(own, other) / len >= cos_limit {
            sum = add(sum, other);
        }
    }
    let n = normalize(sum);
    if length(n) > 1e-9 { n } else { fallback }
}

#[inline]
fn build_orthonormal_basis(n: Vec3) -> (Vec3, Vec3) {
    let up = if n[1].abs() < 0.999 {
        [0.0, 1.0, 0.0]
    } else {
        [1.0, 0.0, 0.0]
    };
    let t = normalize(cross(up, n));
    let b = cross(n, t);
    (t, b)
}

#[inline]
fn triangle_tangent_frame(
    p0: Vec3,
    p1: Vec3,
    p2: Vec3,
    uv0: [f64; 2],
    uv1: [f64; 2],
    uv2: [f64; 2],
    fnorm: Vec3,
) -> (Vec3, Vec3, Vec3) {
    let e1 = sub(p1, p0);
    let e2 = sub(p2, p0);
    let du1 = uv1[0] - uv0[0];
    let dv1 = uv1[1] - uv0[1];
    let du2 = uv2[0] - uv0[0];
    let dv2 = uv2[1] - uv0[1];
    let det = du1 * dv2 - du2 * dv1;
    if det.abs() < 1e-12 {
        let (t, b) = build_orthonormal_basis(fnorm);
        return (t, b, fnorm);
    }
    let inv = 1.0 / det;
    let t_raw = [
        (e1[0] * dv2 - e2[0] * dv1) * inv,
        (e1[1] * dv2 - e2[1] * dv1) * inv,
        (e1[2] * dv2 - e2[2] * dv1) * inv,
    ];
    // Gram-Schmidt orthogonalize T against face normal
    let t = normalize(sub(t_raw, scale(fnorm, dot(t_raw, fnorm))));
    if length(t) < 1e-9 {
        let (ft, fb) = build_orthonormal_basis(fnorm);
        return (ft, fb, fnorm);
    }
    let b = cross(fnorm, t);
    (t, b, fnorm)
}

#[inline]
fn edge_fn(ax: f64, ay: f64, bx: f64, by: f64, px: f64, py: f64) -> f64 {
    (px - ax) * (by - ay) - (py - ay) * (bx - ax)
}

/// Bake mesh-driven maps (AO, curvature, tangent-space smooth normal, material slot mask)
/// directly from an `EditMesh` into `f32` `ImageBuffer`s using its `uv0` layout and BVH.
pub fn bake_mesh_maps(mesh: &EditMesh, opts: BakeOptions) -> Result<BakedMeshMaps, KernelError> {
    bake_mesh_maps_for_slots(mesh, opts, &[])
}

/// `bake_mesh_maps` restricted to the faces of `slots` (material slot ids; empty means every
/// face). The whole mesh occludes either way, so a part baked alone keeps its neighbours'
/// contact shadows.
pub fn bake_mesh_maps_for_slots(
    mesh: &EditMesh,
    opts: BakeOptions,
    slots: &[i32],
) -> Result<BakedMeshMaps, KernelError> {
    if opts.width == 0 || opts.height == 0 {
        return Err(KernelError::invalid_value("size", "bake resolution must be positive"));
    }
    let Some(uv_ch) = mesh.channels[CornerChannelKind::Uv0 as usize].as_ref() else {
        return Err(KernelError::invalid_value(
            "uv0",
            "mesh requires uv0 coordinates before baking",
        ));
    };

    let want_ao = (opts.maps & BAKE_AO) != 0;
    let want_curv = (opts.maps & BAKE_CURVATURE) != 0;
    let want_norm = (opts.maps & BAKE_NORMAL) != 0;
    let want_mat = (opts.maps & BAKE_MATERIAL_MASK) != 0;
    let want_pos = (opts.maps & BAKE_POSITION) != 0;
    let want_wn = (opts.maps & BAKE_WORLD_NORMAL) != 0;

    let mut ao_buf = if want_ao {
        Some(ImageBuffer::new(opts.width, opts.height, 1, 1.0)?)
    } else {
        None
    };
    let mut curv_buf = if want_curv {
        Some(ImageBuffer::new(opts.width, opts.height, 1, 0.5)?)
    } else {
        None
    };
    let mut norm_buf = if want_norm {
        let mut nb = ImageBuffer::new(opts.width, opts.height, 3, 0.0)?;
        for i in 0..nb.pixel_count() {
            nb.data[i * 3 + 2] = 1.0;
        }
        Some(nb)
    } else {
        None
    };
    let mut mat_buf = if want_mat {
        Some(ImageBuffer::new(opts.width, opts.height, 1, 0.0)?)
    } else {
        None
    };

    let mut pos_buf = if want_pos {
        Some(ImageBuffer::new(opts.width, opts.height, 3, 0.0)?)
    } else {
        None
    };
    let mut wn_buf = if want_wn {
        let mut nb = ImageBuffer::new(opts.width, opts.height, 3, 0.0)?;
        for i in 0..nb.pixel_count() {
            nb.data[i * 3 + 1] = 1.0;
        }
        Some(nb)
    } else {
        None
    };

    let bvh = if want_ao {
        Some(Bvh::build_from_mesh(mesh))
    } else {
        None
    };
    let want_shading = want_ao || want_norm || want_wn;
    let curvature_width = opts.curvature_width.max(1e-9);
    let (area_normals, around) = if want_shading {
        face_area_normals(mesh)
    } else {
        (Vec::new(), Vec::new())
    };
    let cos_limit = (opts.smooth_angle_deg.clamp(0.0, 180.0) as f64).to_radians().cos() - 1e-9;

    let w = opts.width as usize;
    let h = opts.height as usize;
    let wf = opts.width as f64;
    let hf = opts.height as f64;
    let mut coverage = try_filled(w * h, 0u8, "bake coverage")?;
    let mut covered_texels = 0u32;

    let samples = opts.ao_samples.max(1);
    let golden_angle = std::f64::consts::PI * (3.0 - 5.0f64.sqrt());
    let max_dist = opts.ao_max_distance.max(1e-4);
    let bias = opts.ao_bias.max(1e-6);

    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        if halves.len() < 3 {
            continue;
        }
        let f_mat = mesh.f_material[f as usize];
        if !slots.is_empty() && !slots.contains(&f_mat) {
            continue;
        }
        let fnorm = face_normal(mesh, f);

        let h0 = halves[0];
        let v0 = mesh.h_vert[h0 as usize];
        if uv_ch.set.get(h0 as usize).copied().unwrap_or(0) == 0 {
            continue;
        }
        let uv0 = [
            uv_ch.values[h0 as usize * 2] as f64,
            uv_ch.values[h0 as usize * 2 + 1] as f64,
        ];
        let p0 = mesh.position(v0);
        let corner = |v: i32| {
            if want_shading {
                corner_normal(&area_normals, &around, f, v, cos_limit, fnorm)
            } else {
                fnorm
            }
        };
        let n0 = corner(v0);
        let turning = if want_curv {
            face_turning_edges(mesh, f, &halves, fnorm)
        } else {
            Vec::new()
        };

        for i in 1..(halves.len() - 1) {
            let h1 = halves[i];
            let h2 = halves[i + 1];
            if uv_ch.set.get(h1 as usize).copied().unwrap_or(0) == 0
                || uv_ch.set.get(h2 as usize).copied().unwrap_or(0) == 0
            {
                continue;
            }
            let v1 = mesh.h_vert[h1 as usize];
            let v2 = mesh.h_vert[h2 as usize];
            let uv1 = [
                uv_ch.values[h1 as usize * 2] as f64,
                uv_ch.values[h1 as usize * 2 + 1] as f64,
            ];
            let uv2 = [
                uv_ch.values[h2 as usize * 2] as f64,
                uv_ch.values[h2 as usize * 2 + 1] as f64,
            ];

            let area2 = edge_fn(uv0[0], uv0[1], uv1[0], uv1[1], uv2[0], uv2[1]);
            if area2.abs() < 1e-14 {
                continue;
            }
            let sign = if area2 > 0.0 { 1.0 } else { -1.0 };
            let inv_area = 1.0 / area2.abs();

            let p1 = mesh.position(v1);
            let p2 = mesh.position(v2);
            let n1 = corner(v1);
            let n2 = corner(v2);

            let (ft, fb, fn_vec) = if want_norm {
                triangle_tangent_frame(p0, p1, p2, uv0, uv1, uv2, fnorm)
            } else {
                ([1.0, 0.0, 0.0], [0.0, 1.0, 0.0], fnorm)
            };

            let min_u = uv0[0].min(uv1[0]).min(uv2[0]);
            let max_u = uv0[0].max(uv1[0]).max(uv2[0]);
            let min_v = uv0[1].min(uv1[1]).min(uv2[1]);
            let max_v = uv0[1].max(uv1[1]).max(uv2[1]);

            // A triangle outside the unit square is laid out for another texture.
            if max_u < 0.0 || min_u > 1.0 || max_v < 0.0 || min_v > 1.0 {
                continue;
            }
            let x0 = ((min_u * wf).floor() as isize).clamp(0, (w - 1) as isize) as usize;
            let x1 = ((max_u * wf).ceil() as isize).clamp(0, (w - 1) as isize) as usize;
            let y0 = ((min_v * hf).floor() as isize).clamp(0, (h - 1) as isize) as usize;
            let y1 = ((max_v * hf).ceil() as isize).clamp(0, (h - 1) as isize) as usize;

            for py in y0..=y1 {
                let tv = (py as f64 + 0.5) / hf;
                for px in x0..=x1 {
                    let tu = (px as f64 + 0.5) / wf;
                    let w0 = edge_fn(uv1[0], uv1[1], uv2[0], uv2[1], tu, tv) * sign;
                    let w1 = edge_fn(uv2[0], uv2[1], uv0[0], uv0[1], tu, tv) * sign;
                    let w2 = edge_fn(uv0[0], uv0[1], uv1[0], uv1[1], tu, tv) * sign;
                    let eps = -1e-6 * area2.abs();
                    if w0 < eps || w1 < eps || w2 < eps {
                        continue;
                    }
                    let b0 = (w0 * inv_area).clamp(0.0, 1.0);
                    let b1 = (w1 * inv_area).clamp(0.0, 1.0);
                    let b2 = (w2 * inv_area).clamp(0.0, 1.0);
                    let bsum = b0 + b1 + b2;
                    let (b0, b1, b2) = if bsum > 1e-12 {
                        (b0 / bsum, b1 / bsum, b2 / bsum)
                    } else {
                        (1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0)
                    };

                    let idx = py * w + px;
                    if coverage[idx] == 0 {
                        coverage[idx] = 1;
                        covered_texels += 1;
                    }

                    if let Some(ref mut mb) = mat_buf {
                        mb.data[idx] = if f_mat == opts.material_slot { 1.0 } else { 0.0 };
                    }


                    let sn = if want_shading {
                        let interp = [
                            n0[0] * b0 + n1[0] * b1 + n2[0] * b2,
                            n0[1] * b0 + n1[1] * b1 + n2[1] * b2,
                            n0[2] * b0 + n1[2] * b1 + n2[2] * b2,
                        ];
                        let nn = normalize(interp);
                        if length(nn) > 1e-9 { nn } else { fnorm }
                    } else {
                        fnorm
                    };

                    if let Some(ref mut nb) = norm_buf {
                        let ts = normalize([dot(sn, ft), dot(sn, fb), dot(sn, fn_vec).max(1e-4)]);
                        nb.data[idx * 3] = ts[0] as f32;
                        nb.data[idx * 3 + 1] = ts[1] as f32;
                        nb.data[idx * 3 + 2] = ts[2] as f32;
                    }

                    if let Some(ref mut wb) = wn_buf {
                        wb.data[idx * 3] = sn[0] as f32;
                        wb.data[idx * 3 + 1] = sn[1] as f32;
                        wb.data[idx * 3 + 2] = sn[2] as f32;
                    }

                    let pos = [
                        p0[0] * b0 + p1[0] * b1 + p2[0] * b2,
                        p0[1] * b0 + p1[1] * b1 + p2[1] * b2,
                        p0[2] * b0 + p1[2] * b1 + p2[2] * b2,
                    ];
                    if let Some(ref mut cb) = curv_buf {
                        cb.data[idx] = edge_curvature(&turning, pos, curvature_width, opts.curvature_gain);
                    }
                    if let Some(ref mut pb) = pos_buf {
                        pb.data[idx * 3] = pos[0] as f32;
                        pb.data[idx * 3 + 1] = pos[1] as f32;
                        pb.data[idx * 3 + 2] = pos[2] as f32;
                    }

                    if let (Some(ref mut ab), Some(ref tree)) = (&mut ao_buf, &bvh) {
                        let origin = add(pos, scale(fnorm, bias));
                        let (t_vec, b_vec) = build_orthonormal_basis(sn);
                        let seed = hash_u32((px as u32).wrapping_mul(73856093) ^ (py as u32).wrapping_mul(19349663));
                        let rot = (seed as f64 / u32::MAX as f64) * std::f64::consts::TAU;

                        let mut occluded = 0u32;
                        for s in 0..samples {
                            // Cosine-weighted Fibonacci hemisphere sampling
                            let u = (s as f64 + 0.5) / (samples as f64);
                            let r = (1.0 - u).sqrt();
                            let z = u.sqrt();
                            let phi = (s as f64) * golden_angle + rot;
                            let lx = r * phi.cos();
                            let ly = r * phi.sin();
                            let dir = normalize([
                                t_vec[0] * lx + b_vec[0] * ly + sn[0] * z,
                                t_vec[1] * lx + b_vec[1] * ly + sn[1] * z,
                                t_vec[2] * lx + b_vec[2] * ly + sn[2] * z,
                            ]);
                            // Ensure ray goes into geometric exterior half-space
                            if dot(dir, fnorm) <= 1e-4 {
                                continue;
                            }
                            if tree.is_occluded(origin, dir, bias, max_dist, |g| g == f || g == NONE) {
                                occluded += 1;
                            }
                        }
                        ab.data[idx] = 1.0 - (occluded as f32 / samples as f32);
                    }
                }
            }
        }
    }

    if opts.gutter_padding > 0 {
        if let Some(ref mut ab) = ao_buf {
            dilate_uv_gutter(ab, &coverage, opts.gutter_padding)?;
        }
        if let Some(ref mut cb) = curv_buf {
            dilate_uv_gutter(cb, &coverage, opts.gutter_padding)?;
        }
        if let Some(ref mut nb) = norm_buf {
            dilate_uv_gutter(nb, &coverage, opts.gutter_padding)?;
        }
        if let Some(ref mut mb) = mat_buf {
            dilate_uv_gutter(mb, &coverage, opts.gutter_padding)?;
        }
        if let Some(ref mut pb) = pos_buf {
            dilate_uv_gutter(pb, &coverage, opts.gutter_padding)?;
        }
        if let Some(ref mut wb) = wn_buf {
            dilate_uv_gutter(wb, &coverage, opts.gutter_padding)?;
        }
    }

    Ok(BakedMeshMaps {
        ao: ao_buf,
        curvature: curv_buf,
        normal: norm_buf,
        material_mask: mat_buf,
        position: pos_buf,
        world_normal: wn_buf,
        covered_texels,
    })
}
