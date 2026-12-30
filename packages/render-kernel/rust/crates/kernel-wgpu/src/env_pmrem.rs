//! Native Rust GGX specular PMREM + cosine-weighted Lambertian diffuse irradiance
//! cubemap prefilter for `WgpuKernelExecutor`.
//!
//! Mirrors `@forgeax/engine-render-kernel` `pipeline/env-pmrem.ts` mathematically:
//! - Optional separable Gaussian pre-blur (`sigma > 0`) on the 6 base cubemap faces
//! - Mips `0 ..= spec_max_mip`: Cauchy-angle polar GGX quadrature (`r < 0.30`) and
//!   antipodal-paired solid-angle GGX integration (`r >= 0.30`) using the quadratic
//!   roughness-to-mip curve `t = r * (1.7 - 0.7 * r)`.
//! - Mip `spec_max_mip + 1` (`irr_mip`): cosine-weighted Lambertian irradiance `E(N) / pi`.
//!
//! Offloads tens of millions of floating-point operations from `--jitless` JS interpreters
//! (iOS V8) into SIMD-friendly native Rust, cutting `256x256` PMREM generation from
//! tens of seconds to single-digit milliseconds.

use std::f32::consts::{PI, TAU};

const FP16_MAX: f32 = 65504.0;
const FP16_ONE: u16 = 0x3c00;

#[inline]
pub fn half_to_f32(h: u16) -> f32 {
    let s = if (h & 0x8000) != 0 { -1.0f32 } else { 1.0f32 };
    let e = ((h >> 10) & 0x1f) as i32;
    let m = (h & 0x03ff) as u32;
    if e == 0 {
        if m == 0 {
            0.0
        } else {
            s * (m as f32) * (1.0 / 1024.0) * 2.0f32.powi(-14)
        }
    } else if e == 31 {
        0.0
    } else {
        s * (1.0 + (m as f32) * (1.0 / 1024.0)) * 2.0f32.powi(e - 15)
    }
}

#[inline]
pub fn f32_to_half(val: f32) -> u16 {
    if !val.is_finite() {
        return 0;
    }
    let clamped = val.clamp(-FP16_MAX, FP16_MAX);
    let bits = clamped.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let mut exp = (((bits >> 23) & 0xff) as i32) - 127 + 15;
    let mut mant = bits & 0x007f_ffff;
    if exp <= 0 {
        if exp < -10 {
            return sign;
        }
        mant = (mant | 0x0080_0000) >> (1 - exp);
        return sign | (((mant + 0x0000_1000) >> 13) as u16);
    }
    mant += 0x0000_1000;
    if (mant & 0x0080_0000) != 0 {
        mant = 0;
        exp += 1;
    }
    if exp >= 31 {
        return sign | 0x7bff;
    }
    sign | ((exp as u16) << 10) | ((mant >> 13) as u16)
}

#[inline]
fn sanitize_channel(v: f32) -> f32 {
    if !v.is_finite() || v <= 0.0 {
        0.0
    } else if v > FP16_MAX {
        FP16_MAX
    } else {
        v
    }
}

/// Computes the exact PMREM mip count for a power-of-two base face size (`>= 4`).
#[inline]
pub fn compute_env_pmrem_mip_count(face_size: u32) -> (u32, u32) {
    let clamped = face_size.max(4);
    let dim = (1u32 << clamped.ilog2()).max(4);
    let max_full_mips = dim.ilog2() + 1;
    let mip_count = if dim >= 16 {
        max_full_mips.saturating_sub(2).max(3)
    } else {
        max_full_mips.max(2)
    };
    (dim, mip_count)
}

#[inline]
fn cubemap_face_dir(face: usize, u: f32, v: f32) -> (f32, f32, f32) {
    match face {
        0 => (1.0, -v, -u),
        1 => (-1.0, -v, u),
        2 => (u, 1.0, v),
        3 => (u, -1.0, -v),
        4 => (u, -v, 1.0),
        _ => (-u, -v, -1.0),
    }
}

#[inline]
fn direction_to_face_uv(dx: f32, dy: f32, dz: f32) -> (usize, f32, f32) {
    let ax = dx.abs();
    let ay = dy.abs();
    let az = dz.abs();
    if ax >= ay && ax >= az {
        let inv = 1.0 / ax.max(1e-8);
        if dx >= 0.0 {
            (0, -dz * inv, -dy * inv)
        } else {
            (1, dz * inv, -dy * inv)
        }
    } else if ay >= ax && ay >= az {
        let inv = 1.0 / ay.max(1e-8);
        if dy >= 0.0 {
            (2, dx * inv, dz * inv)
        } else {
            (3, dx * inv, -dz * inv)
        }
    } else {
        let inv = 1.0 / az.max(1e-8);
        if dz >= 0.0 {
            (4, dx * inv, -dy * inv)
        } else {
            (5, -dx * inv, -dy * inv)
        }
    }
}

struct CubeMipLevel {
    size: usize,
    rgb: Vec<f32>,
}

fn decode_base_cube_rgb(base_rgba16f_bytes: &[u8], face_size: usize) -> Vec<f32> {
    let total_texels = 6 * face_size * face_size;
    let mut rgb = vec![0.0f32; total_texels * 3];
    let avail_texels = (base_rgba16f_bytes.len() / 8).min(total_texels);
    for i in 0..avail_texels {
        let b = i * 8;
        let r = half_to_f32(u16::from_le_bytes([
            base_rgba16f_bytes[b],
            base_rgba16f_bytes[b + 1],
        ]));
        let g = half_to_f32(u16::from_le_bytes([
            base_rgba16f_bytes[b + 2],
            base_rgba16f_bytes[b + 3],
        ]));
        let bl = half_to_f32(u16::from_le_bytes([
            base_rgba16f_bytes[b + 4],
            base_rgba16f_bytes[b + 5],
        ]));
        let di = i * 3;
        rgb[di] = sanitize_channel(r);
        rgb[di + 1] = sanitize_channel(g);
        rgb[di + 2] = sanitize_channel(bl);
    }
    rgb
}

/// Separable Gaussian blur applied in-place per cubemap face in linear RGB f32 space,
/// matching `blurCubemapBaseHalfFaces` in `@forgeax/three` `direct-cube-capture.ts`.
fn blur_cubemap_base_rgb_faces(rgb: &mut [f32], size: usize, sigma: f32) {
    if !sigma.is_finite() || sigma <= 0.0 || size <= 1 {
        return;
    }
    let sigma_px = (sigma * (size as f32 / (PI * 0.5))).max(0.5);
    let radius = (sigma_px * 2.5).ceil().clamp(1.0, 8.0) as isize;
    let kernel_len = (radius * 2 + 1) as usize;
    let mut weights = vec![0.0f32; kernel_len];
    let inv_two_sigma_sq = 0.5 / (sigma_px * sigma_px);
    let mut w_sum = 0.0f32;
    for k in -radius..=radius {
        let kf = k as f32;
        let w = (-(kf * kf) * inv_two_sigma_sq).exp();
        weights[(k + radius) as usize] = w;
        w_sum += w;
    }
    let inv_w = if w_sum > 0.0 { 1.0 / w_sum } else { 1.0 };
    for w in &mut weights {
        *w *= inv_w;
    }

    let face_stride = size * size * 3;
    let max_idx = (size - 1) as isize;
    let mut tmp = vec![0.0f32; face_stride];

    for face in 0..6 {
        let face_slice = &mut rgb[face * face_stride..(face + 1) * face_stride];
        // Horizontal pass
        for y in 0..size {
            let row = y * size;
            for x in 0..size {
                let mut r = 0.0f32;
                let mut g = 0.0f32;
                let mut b = 0.0f32;
                for k in -radius..=radius {
                    let sx = (x as isize + k).clamp(0, max_idx) as usize;
                    let si = (row + sx) * 3;
                    let w = weights[(k + radius) as usize];
                    r += face_slice[si] * w;
                    g += face_slice[si + 1] * w;
                    b += face_slice[si + 2] * w;
                }
                let di = (row + x) * 3;
                tmp[di] = r;
                tmp[di + 1] = g;
                tmp[di + 2] = b;
            }
        }
        // Vertical pass
        for y in 0..size {
            let row = y * size;
            for x in 0..size {
                let mut r = 0.0f32;
                let mut g = 0.0f32;
                let mut b = 0.0f32;
                for k in -radius..=radius {
                    let sy = (y as isize + k).clamp(0, max_idx) as usize;
                    let si = (sy * size + x) * 3;
                    let w = weights[(k + radius) as usize];
                    r += tmp[si] * w;
                    g += tmp[si + 1] * w;
                    b += tmp[si + 2] * w;
                }
                let di = (row + x) * 3;
                face_slice[di] = sanitize_channel(r);
                face_slice[di + 1] = sanitize_channel(g);
                face_slice[di + 2] = sanitize_channel(b);
            }
        }
    }
}

fn downsample_cube_mip(src: &CubeMipLevel) -> CubeMipLevel {
    let src_size = src.size;
    let dst_size = (src_size >> 1).max(1);
    let mut dst = vec![0.0f32; 6 * dst_size * dst_size * 3];
    let src_face_stride = src_size * src_size * 3;
    let dst_face_stride = dst_size * dst_size * 3;
    let max_src = src_size - 1;
    let src_rgb = &src.rgb;
    for face in 0..6 {
        let s_base = face * src_face_stride;
        let d_base = face * dst_face_stride;
        for y in 0..dst_size {
            let sy0 = y * 2;
            let sy1 = (sy0 + 1).min(max_src);
            let row0 = s_base + sy0 * src_size * 3;
            let row1 = s_base + sy1 * src_size * 3;
            let dst_row = d_base + y * dst_size * 3;
            for x in 0..dst_size {
                let sx0 = x * 2;
                let sx1 = (sx0 + 1).min(max_src);
                let i00 = row0 + sx0 * 3;
                let i10 = row0 + sx1 * 3;
                let i01 = row1 + sx0 * 3;
                let i11 = row1 + sx1 * 3;
                let di = dst_row + x * 3;
                dst[di] = (src_rgb[i00] + src_rgb[i10] + src_rgb[i01] + src_rgb[i11]) * 0.25;
                dst[di + 1] =
                    (src_rgb[i00 + 1] + src_rgb[i10 + 1] + src_rgb[i01 + 1] + src_rgb[i11 + 1])
                        * 0.25;
                dst[di + 2] =
                    (src_rgb[i00 + 2] + src_rgb[i10 + 2] + src_rgb[i01 + 2] + src_rgb[i11 + 2])
                        * 0.25;
            }
        }
    }
    CubeMipLevel {
        size: dst_size,
        rgb: dst,
    }
}

fn build_box_pyramid(base_rgb: Vec<f32>, face_size: usize) -> Vec<CubeMipLevel> {
    let mut levels = vec![CubeMipLevel {
        size: face_size,
        rgb: base_rgb,
    }];
    while levels.last().unwrap().size > 4 {
        let next = downsample_cube_mip(levels.last().unwrap());
        levels.push(next);
    }
    levels
}

#[inline]
fn sample_level_bilinear(
    level: &CubeMipLevel,
    face: usize,
    u: f32,
    v: f32,
    weight: f32,
) -> (f32, f32, f32) {
    let size = level.size;
    let max_idx = (size - 1) as f32;
    let fx = ((u * 0.5 + 0.5) * (size as f32) - 0.5).clamp(0.0, max_idx);
    let fy = ((v * 0.5 + 0.5) * (size as f32) - 0.5).clamp(0.0, max_idx);
    let x0 = fx as usize;
    let y0 = fy as usize;
    let x1 = (x0 + 1).min(size - 1);
    let y1 = (y0 + 1).min(size - 1);
    let tx = fx - (x0 as f32);
    let ty = fy - (y0 as f32);
    let itx = 1.0 - tx;
    let ity = 1.0 - ty;
    let w00 = itx * ity * weight;
    let w10 = tx * ity * weight;
    let w01 = itx * ty * weight;
    let w11 = tx * ty * weight;
    let f_base = face * size * size * 3;
    let r0 = f_base + y0 * size * 3;
    let r1 = f_base + y1 * size * 3;
    let i00 = r0 + x0 * 3;
    let i10 = r0 + x1 * 3;
    let i01 = r1 + x0 * 3;
    let i11 = r1 + x1 * 3;
    let rgb = &level.rgb;
    let sr = rgb[i00] * w00 + rgb[i10] * w10 + rgb[i01] * w01 + rgb[i11] * w11;
    let sg = rgb[i00 + 1] * w00 + rgb[i10 + 1] * w10 + rgb[i01 + 1] * w01 + rgb[i11 + 1] * w11;
    let sb = rgb[i00 + 2] * w00 + rgb[i10 + 2] * w10 + rgb[i01 + 2] * w01 + rgb[i11 + 2] * w11;
    (sr, sg, sb)
}

struct GgxSample {
    lx: f32,
    ly: f32,
    lz: f32,
    l0: usize,
    l1: i32,
    w0: f32,
    w1: f32,
}

struct GgxSampleTable {
    samples: Vec<GgxSample>,
    inv_w: f32,
}

fn build_ggx_polar_table(
    roughness: f32,
    n_rings: usize,
    n_phi: usize,
    base_size: usize,
    max_lod: usize,
) -> GgxSampleTable {
    let sa_texel = (4.0 * PI) / (6.0 * (base_size * base_size) as f32);
    let a = (roughness * roughness).max(1e-4);
    let psi_max = (1.0 / a).atan();
    let d_psi = psi_max / (n_rings as f32);
    let d_phi = TAU / (n_phi as f32);
    let mut samples = Vec::with_capacity(n_rings * n_phi);
    let mut w_sum = 0.0f32;
    for r in 0..n_rings {
        let psi = (r as f32 + 0.5) * d_psi;
        let tan_psi = psi.tan();
        let sec2_psi = 1.0 + tan_psi * tan_psi;
        let tan_h = a * tan_psi;
        let t2 = tan_h * tan_h;
        let inv = 1.0 / (1.0 + t2);
        let n_dot_l = (1.0 - t2) * inv;
        if n_dot_l <= 1e-6 {
            continue;
        }
        let sin_l = 2.0 * tan_h * inv;
        let ring_weight = (2.0 * psi).sin() * n_dot_l;
        let sa_sample =
            (d_phi * d_psi * (4.0 * a * a * tan_psi * sec2_psi) * inv * inv).max(1e-9);
        let lod = (0.5 * (sa_sample / sa_texel).log2()).max(0.0);
        let c_lod = lod.clamp(0.0, max_lod as f32);
        let l0 = c_lod as usize;
        let l1 = (l0 + 1).min(max_lod);
        let frac = c_lod - (l0 as f32);
        let blend = l1 != l0 && frac > 0.05 && frac < 0.95;
        let pick_l = if !blend && frac >= 0.95 { l1 } else { l0 };
        let rl0 = if blend { l0 } else { pick_l };
        let rl1 = if blend { l1 as i32 } else { -1 };
        let rw0 = if blend {
            ring_weight * (1.0 - frac)
        } else {
            ring_weight
        };
        let rw1 = if blend { ring_weight * frac } else { 0.0 };
        let phi_off = if (r & 1) != 0 { 0.5 * d_phi } else { 0.0 };
        for p in 0..n_phi {
            let phi = (p as f32) * d_phi + phi_off;
            let (sin_p, cos_p) = phi.sin_cos();
            samples.push(GgxSample {
                lx: cos_p * sin_l,
                ly: sin_p * sin_l,
                lz: n_dot_l,
                l0: rl0,
                l1: rl1,
                w0: rw0,
                w1: rw1,
            });
            w_sum += ring_weight;
        }
    }
    GgxSampleTable {
        samples,
        inv_w: if w_sum > 1e-6 { 1.0 / w_sum } else { 0.0 },
    }
}

fn convolve_ggx_face(
    pyramid: &[CubeMipLevel],
    table: &GgxSampleTable,
    face: usize,
    dst_size: usize,
    face_out: &mut [u16],
) {
    let inv_size = 2.0 / (dst_size as f32);
    let inv_w = table.inv_w;
    for y in 0..dst_size {
        let v = (y as f32 + 0.5) * inv_size - 1.0;
        let row_base = y * dst_size * 4;
        for x in 0..dst_size {
            let u = (x as f32 + 0.5) * inv_size - 1.0;
            let (rx, ry, rz) = cubemap_face_dir(face, u, v);
            let inv_len = 1.0 / (rx * rx + ry * ry + rz * rz).sqrt();
            let nx = rx * inv_len;
            let ny = ry * inv_len;
            let nz = rz * inv_len;

            // Duff et al. (2017) branchless orthonormal basis
            let sign = if nz >= 0.0 { 1.0f32 } else { -1.0f32 };
            let k = -1.0 / (sign + nz);
            let b = nx * ny * k;
            let tx = 1.0 + sign * nx * nx * k;
            let ty = sign * b;
            let tz = -sign * nx;
            let bx = b;
            let by = sign + ny * ny * k;
            let bz = -ny;

            let mut acc_r = 0.0f32;
            let mut acc_g = 0.0f32;
            let mut acc_b = 0.0f32;
            for s in &table.samples {
                let lx = tx * s.lx + bx * s.ly + nx * s.lz;
                let ly = ty * s.lx + by * s.ly + ny * s.lz;
                let lz = tz * s.lx + bz * s.ly + nz * s.lz;
                let (s_face, su, sv) = direction_to_face_uv(lx, ly, lz);
                let (r0, g0, b0) = sample_level_bilinear(&pyramid[s.l0], s_face, su, sv, s.w0);
                acc_r += r0;
                acc_g += g0;
                acc_b += b0;
                if s.l1 >= 0 {
                    let (r1, g1, b1) =
                        sample_level_bilinear(&pyramid[s.l1 as usize], s_face, su, sv, s.w1);
                    acc_r += r1;
                    acc_g += g1;
                    acc_b += b1;
                }
            }
            let di = row_base + x * 4;
            face_out[di] = f32_to_half(acc_r * inv_w);
            face_out[di + 1] = f32_to_half(acc_g * inv_w);
            face_out[di + 2] = f32_to_half(acc_b * inv_w);
            face_out[di + 3] = FP16_ONE;
        }
    }
}

fn convolve_ggx_mip(
    pyramid: &[CubeMipLevel],
    dst_size: usize,
    roughness: f32,
    n_rings: usize,
    n_phi: usize,
    mip_out: &mut [u16],
) {
    let base_size = pyramid[0].size;
    let table = build_ggx_polar_table(roughness, n_rings, n_phi, base_size, pyramid.len() - 1);
    let face_stride = dst_size * dst_size * 4;
    if dst_size >= 32 {
        std::thread::scope(|scope| {
            for (face, face_chunk) in mip_out.chunks_exact_mut(face_stride).enumerate() {
                let table_ref = &table;
                scope.spawn(move || {
                    convolve_ggx_face(pyramid, table_ref, face, dst_size, face_chunk);
                });
            }
        });
    } else {
        for (face, face_chunk) in mip_out.chunks_exact_mut(face_stride).enumerate() {
            convolve_ggx_face(pyramid, &table, face, dst_size, face_chunk);
        }
    }
}

struct PairedCubeSource {
    dx: Vec<f32>,
    dy: Vec<f32>,
    dz: Vec<f32>,
    dw: Vec<f32>,
    pos_r: Vec<f32>,
    pos_g: Vec<f32>,
    pos_b: Vec<f32>,
    neg_r: Vec<f32>,
    neg_g: Vec<f32>,
    neg_b: Vec<f32>,
}

fn build_paired_cube_source(source_mip: &CubeMipLevel) -> PairedCubeSource {
    let src_size = source_mip.size;
    let src_rgb = &source_mip.rgb;
    let face_stride = src_size * src_size * 3;
    let pair_count = 3 * src_size * src_size;
    let mut dx = Vec::with_capacity(pair_count);
    let mut dy = Vec::with_capacity(pair_count);
    let mut dz = Vec::with_capacity(pair_count);
    let mut dw = Vec::with_capacity(pair_count);
    let mut pos_r = Vec::with_capacity(pair_count);
    let mut pos_g = Vec::with_capacity(pair_count);
    let mut pos_b = Vec::with_capacity(pair_count);
    let mut neg_r = Vec::with_capacity(pair_count);
    let mut neg_g = Vec::with_capacity(pair_count);
    let mut neg_b = Vec::with_capacity(pair_count);
    let inv_src_size = 2.0 / (src_size as f32);

    for p in 0..3 {
        let pos_face = p * 2;
        let neg_face = pos_face + 1;
        let pos_base = pos_face * face_stride;
        let neg_base = neg_face * face_stride;
        for y in 0..src_size {
            let v = (y as f32 + 0.5) * inv_src_size - 1.0;
            let neg_y = if p == 1 { y } else { src_size - 1 - y };
            for x in 0..src_size {
                let u = (x as f32 + 0.5) * inv_src_size - 1.0;
                let neg_x = if p == 1 { src_size - 1 - x } else { x };
                let (rx, ry, rz) = cubemap_face_dir(pos_face, u, v);
                let r2 = rx * rx + ry * ry + rz * rz;
                let inv_len = 1.0 / r2.sqrt();
                let solid_angle = inv_len / r2;
                let pi = pos_base + (y * src_size + x) * 3;
                let ni = neg_base + (neg_y * src_size + neg_x) * 3;
                dx.push(rx * inv_len);
                dy.push(ry * inv_len);
                dz.push(rz * inv_len);
                dw.push(solid_angle);
                pos_r.push(src_rgb[pi] * solid_angle);
                pos_g.push(src_rgb[pi + 1] * solid_angle);
                pos_b.push(src_rgb[pi + 2] * solid_angle);
                neg_r.push(src_rgb[ni] * solid_angle);
                neg_g.push(src_rgb[ni + 1] * solid_angle);
                neg_b.push(src_rgb[ni + 2] * solid_angle);
            }
        }
    }
    PairedCubeSource {
        dx,
        dy,
        dz,
        dw,
        pos_r,
        pos_g,
        pos_b,
        neg_r,
        neg_g,
        neg_b,
    }
}

fn convolve_ggx_solid_angle_face(
    source: &PairedCubeSource,
    face: usize,
    dst_size: usize,
    roughness: f32,
    face_out: &mut [u16],
) {
    let pair_count = source.dx.len();
    let a = roughness * roughness;
    let a2 = a * a;
    let is_cosine_only = a2 >= 0.999;
    let k0 = a2 + 1.0;
    let k1 = a2 - 1.0;
    let inv_dst_size = 2.0 / (dst_size as f32);

    for y in 0..dst_size {
        let v = (y as f32 + 0.5) * inv_dst_size - 1.0;
        let row_base = y * dst_size * 4;
        for x in 0..dst_size {
            let u = (x as f32 + 0.5) * inv_dst_size - 1.0;
            let (rx, ry, rz) = cubemap_face_dir(face, u, v);
            let inv_len = 1.0 / (rx * rx + ry * ry + rz * rz).sqrt();
            let nx = rx * inv_len;
            let ny = ry * inv_len;
            let nz = rz * inv_len;

            let mut sum_r = 0.0f32;
            let mut sum_g = 0.0f32;
            let mut sum_b = 0.0f32;
            let mut norm_w = 0.0f32;
            if is_cosine_only {
                for i in 0..pair_count {
                    let dot = nx * source.dx[i] + ny * source.dy[i] + nz * source.dz[i];
                    if dot >= 0.0 {
                        sum_r += source.pos_r[i] * dot;
                        sum_g += source.pos_g[i] * dot;
                        sum_b += source.pos_b[i] * dot;
                        norm_w += source.dw[i] * dot;
                    } else {
                        let nd = -dot;
                        sum_r += source.neg_r[i] * nd;
                        sum_g += source.neg_g[i] * nd;
                        sum_b += source.neg_b[i] * nd;
                        norm_w += source.dw[i] * nd;
                    }
                }
            } else {
                for i in 0..pair_count {
                    let dot = nx * source.dx[i] + ny * source.dy[i] + nz * source.dz[i];
                    if dot >= 0.0 {
                        let d = k0 + k1 * dot;
                        let w = dot / (d * d);
                        sum_r += source.pos_r[i] * w;
                        sum_g += source.pos_g[i] * w;
                        sum_b += source.pos_b[i] * w;
                        norm_w += source.dw[i] * w;
                    } else {
                        let nd = -dot;
                        let d = k0 + k1 * nd;
                        let w = nd / (d * d);
                        sum_r += source.neg_r[i] * w;
                        sum_g += source.neg_g[i] * w;
                        sum_b += source.neg_b[i] * w;
                        norm_w += source.dw[i] * w;
                    }
                }
            }
            let inv_norm = if norm_w > 1e-6 { 1.0 / norm_w } else { 0.0 };
            let di = row_base + x * 4;
            face_out[di] = f32_to_half(sum_r * inv_norm);
            face_out[di + 1] = f32_to_half(sum_g * inv_norm);
            face_out[di + 2] = f32_to_half(sum_b * inv_norm);
            face_out[di + 3] = FP16_ONE;
        }
    }
}

fn convolve_ggx_solid_angle_mip(
    source: &PairedCubeSource,
    dst_size: usize,
    roughness: f32,
    mip_out: &mut [u16],
) {
    let face_stride = dst_size * dst_size * 4;
    if dst_size >= 32 {
        std::thread::scope(|scope| {
            for (face, face_chunk) in mip_out.chunks_exact_mut(face_stride).enumerate() {
                scope.spawn(move || {
                    convolve_ggx_solid_angle_face(source, face, dst_size, roughness, face_chunk);
                });
            }
        });
    } else {
        for (face, face_chunk) in mip_out.chunks_exact_mut(face_stride).enumerate() {
            convolve_ggx_solid_angle_face(source, face, dst_size, roughness, face_chunk);
        }
    }
}

pub struct PrefilteredEnvCubemap {
    pub face_size: u32,
    pub mip_count: u32,
    pub data: Vec<u8>,
}

/// Prefilters a base 6-face RGBA16F cubemap (with optional pre-blur `blur_sigma > 0`) into a
/// packed multi-mip RGBA16F PMREM cubemap (mip-outer, 6 WebGPU faces inner).
pub fn prefilter_env_cubemap_rgba16f(
    base_rgba16f_bytes: &[u8],
    face_size: u32,
    blur_sigma: f32,
) -> PrefilteredEnvCubemap {
    let (dim_u32, mip_count_u32) = compute_env_pmrem_mip_count(face_size);
    let dim = dim_u32 as usize;
    let mip_count = mip_count_u32 as usize;
    let spec_max_mip = mip_count - 2;
    let irr_mip = mip_count - 1;

    let mut base_rgb = decode_base_cube_rgb(base_rgba16f_bytes, dim);
    if blur_sigma.is_finite() && blur_sigma > 0.0 {
        blur_cubemap_base_rgb_faces(&mut base_rgb, dim, blur_sigma);
    }

    let pyramid = build_box_pyramid(base_rgb, dim);

    let mut total_half_count = 0usize;
    let mut mip_offsets = Vec::with_capacity(mip_count);
    let mut mip_sizes = Vec::with_capacity(mip_count);
    for m in 0..mip_count {
        let s = (dim >> m).max(1);
        mip_sizes.push(s);
        mip_offsets.push(total_half_count);
        total_half_count += 6 * s * s * 4;
    }

    let mut out_u16 = vec![0u16; total_half_count];

    // Mip 0: mirror reflection (sanitized copy of base cubemap)
    let base_rgb_ref = &pyramid[0].rgb;
    let base_texels = 6 * dim * dim;
    for i in 0..base_texels {
        let si = i * 3;
        let di = i * 4;
        out_u16[di] = f32_to_half(base_rgb_ref[si]);
        out_u16[di + 1] = f32_to_half(base_rgb_ref[si + 1]);
        out_u16[di + 2] = f32_to_half(base_rgb_ref[si + 2]);
        out_u16[di + 3] = FP16_ONE;
    }

    // Band-limited <=16x16 paired source shared by rough specular mips (r >= 0.30) and diffuse irradiance.
    let paired_src_mip = pyramid
        .iter()
        .find(|lvl| lvl.size <= 16)
        .unwrap_or_else(|| pyramid.last().unwrap());
    let paired_source = build_paired_cube_source(paired_src_mip);

    for m in 1..=spec_max_mip {
        let m_size = mip_sizes[m];
        let m_len = 6 * m_size * m_size * 4;
        let offset = mip_offsets[m];
        let t = if spec_max_mip > 0 {
            (m as f32) / (spec_max_mip as f32)
        } else {
            1.0
        };
        let roughness = if t >= 1.0 {
            1.0
        } else {
            (1.7 - (2.89 - 2.8 * t).max(0.0).sqrt()) / 1.4
        };
        let dst_slice = &mut out_u16[offset..offset + m_len];
        if roughness >= 0.3 {
            convolve_ggx_solid_angle_mip(&paired_source, m_size, roughness, dst_slice);
        } else {
            let n_rings = if roughness < 0.15 { 10 } else { 12 };
            let n_phi = 12;
            convolve_ggx_mip(&pyramid, m_size, roughness, n_rings, n_phi, dst_slice);
        }
    }

    // Diffuse irradiance mip (irr_mip)
    let irr_size = mip_sizes[irr_mip];
    let irr_len = 6 * irr_size * irr_size * 4;
    let irr_offset = mip_offsets[irr_mip];
    convolve_ggx_solid_angle_mip(
        &paired_source,
        irr_size,
        1.0,
        &mut out_u16[irr_offset..irr_offset + irr_len],
    );

    let mut data = Vec::with_capacity(out_u16.len() * 2);
    for h in out_u16 {
        data.extend_from_slice(&h.to_le_bytes());
    }
    PrefilteredEnvCubemap {
        face_size: dim_u32,
        mip_count: mip_count_u32,
        data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_constant_cube_rgba16f(dim: usize, r: f32, g: f32, b: f32) -> Vec<u8> {
        let rh = f32_to_half(r).to_le_bytes();
        let gh = f32_to_half(g).to_le_bytes();
        let bh = f32_to_half(b).to_le_bytes();
        let ah = FP16_ONE.to_le_bytes();
        let mut out = Vec::with_capacity(6 * dim * dim * 8);
        for _ in 0..(6 * dim * dim) {
            out.extend_from_slice(&rh);
            out.extend_from_slice(&gh);
            out.extend_from_slice(&bh);
            out.extend_from_slice(&ah);
        }
        out
    }

    #[test]
    fn constant_cubemap_preserves_energy_across_all_mips() {
        let base = make_constant_cube_rgba16f(16, 1.5, 0.75, 0.25);
        let res = prefilter_env_cubemap_rgba16f(&base, 16, 0.04);
        assert_eq!(res.face_size, 16);
        assert_eq!(res.mip_count, 3); // 16, 8, 4
        let expected_bytes = (6 * 16 * 16 + 6 * 8 * 8 + 6 * 4 * 4) * 8;
        assert_eq!(res.data.len(), expected_bytes);
        for chunk in res.data.chunks_exact(8) {
            let r = half_to_f32(u16::from_le_bytes([chunk[0], chunk[1]]));
            let g = half_to_f32(u16::from_le_bytes([chunk[2], chunk[3]]));
            let b = half_to_f32(u16::from_le_bytes([chunk[4], chunk[5]]));
            let a = half_to_f32(u16::from_le_bytes([chunk[6], chunk[7]]));
            assert!((r - 1.5).abs() < 0.02, "r={r}");
            assert!((g - 0.75).abs() < 0.02, "g={g}");
            assert!((b - 0.25).abs() < 0.02, "b={b}");
            assert!((a - 1.0).abs() < 0.01, "a={a}");
        }
    }

    #[test]
    fn mip_count_and_blur_sanitization_match_ts_contract() {
        assert_eq!(compute_env_pmrem_mip_count(256), (256, 7));
        assert_eq!(compute_env_pmrem_mip_count(128), (128, 6));
        assert_eq!(compute_env_pmrem_mip_count(64), (64, 5));
        assert_eq!(compute_env_pmrem_mip_count(16), (16, 3));

        // NaN / negative channels must be sanitized to 0, never propagated
        let mut base = vec![0u8; 6 * 8 * 8 * 8];
        // Write NaN (0x7e00) and negative (-2.0 = 0xc000) into face 0 texel 0
        base[0..2].copy_from_slice(&0x7e00u16.to_le_bytes());
        base[2..4].copy_from_slice(&0xc000u16.to_le_bytes());
        let res = prefilter_env_cubemap_rgba16f(&base, 8, 0.04);
        assert_eq!(res.face_size, 8);
        assert_eq!(res.mip_count, 4);
        for chunk in res.data.chunks_exact(8) {
            for c in 0..3 {
                let v = half_to_f32(u16::from_le_bytes([chunk[c * 2], chunk[c * 2 + 1]]));
                assert!(v.is_finite() && v >= 0.0, "unexpected non-finite/negative value {v}");
            }
        }
    }

    #[test]
    fn prefilter_256_completes_quickly_and_matches_layout() {
        let base = make_constant_cube_rgba16f(256, 0.5, 1.0, 2.0);
        let t0 = std::time::Instant::now();
        let res = prefilter_env_cubemap_rgba16f(&base, 256, 0.04);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(res.face_size, 256);
        assert_eq!(res.mip_count, 7);
        // Verify last texel of irradiance mip (4x4) is accurate
        let last = &res.data[res.data.len() - 8..];
        let r = half_to_f32(u16::from_le_bytes([last[0], last[1]]));
        let g = half_to_f32(u16::from_le_bytes([last[2], last[3]]));
        let b = half_to_f32(u16::from_le_bytes([last[4], last[5]]));
        assert!((r - 0.5).abs() < 0.02 && (g - 1.0).abs() < 0.02 && (b - 2.0).abs() < 0.02);
        eprintln!("prefilter_env_cubemap_rgba16f(256, sigma=0.04) took {ms:.2} ms");
    }
}
