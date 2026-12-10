// Horizon-Based Ground-Truth Ambient Occlusion (GTAO, Jimenez 2016 / UE 5.8.1) KernelRenderFeature:
//   Pass 1: Multi-slice cosine-weighted horizon integration with 4x4 spatial-temporal noise & smooth thickness attenuation
//   Pass 2a: Horizontal 5-tap plane-aware bilateral spatial filter (rg16float AO + view_z)
//   Pass 2b: Vertical 5-tap plane-aware bilateral spatial filter + optional TemporalHistoryPool neighborhood-clamped accumulation
//   Pass 3: Plane-aware 2x2 bilateral upsample + UE 5.x MultiBounceAO scene color modulation (in `createGtaoKernelFeature`)
// Single authority consumed by both `KernelStandardSceneRenderer` and Three.js Direct `GTAONode`.

import { GTAO_SLICE_INTEGRAL_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import {
  addKernelDepthPyramidPasses,
  buildKernelDepthPyramidPlan,
  createKernelDepthPyramidShaders,
  destroyKernelDepthPyramidShaders,
  invertKernelProjectionMat4,
  type KernelDepthPyramidGraphOutput,
  type KernelDepthPyramidShaders,
  readKernelDepthPyramidPlan,
  SHARED_VIEW_HZB_EXTRA_KEY,
  standardAoHzbLevels,
} from '../depth-pyramid.js';
import {
  FORWARD_SCREEN_DATA_EXTRA_KEY,
  FORWARD_SCREEN_SURFACE_EXTRA_KEY,
} from '../forward-screen-data.js';
import {
  addKernelDeferredGtaoPasses,
  FORWARD_SCREEN_AO_EXTRA_KEY,
  type KernelHdrpAoShaders,
} from '../hdrp-ao.js';
import { packViewUnprojectParams } from '../math.js';
import type { KernelStandardFrameInput, KernelStandardPipelineFrame } from '../types.js';

const GTAO_FULLSCREEN_VS = /* wgsl */ `
struct GtaoVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> GtaoVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return GtaoVsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
`;

export type GtaoNormalEncoding = 'view' | 'view-packed' | 'world';

export function gtaoNormalEncodingCode(encoding: GtaoNormalEncoding | undefined): number {
  if (encoding === 'view-packed') return 1;
  if (encoding === 'world') return 2;
  return 0;
}

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export function buildGtaoHorizonWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthLoad = msaaDepth
    ? 'textureLoad(gtao_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0)'
    : 'textureLoad(gtao_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0)';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(gtao_depth))'
    : 'vec2<i32>(textureDimensions(gtao_depth, 0))';

  return /* wgsl */ `
${GTAO_FULLSCREEN_VS}
struct GtaoUniforms {
  // UE-style InvDeviceZToWorldZTransform:
  //   ortho:       (linearScale, linearBias, 0, 0)
  //   perspective: (0, 0, c0, c1) where 1 / z_view = c0 * (1 - d) + c1 * d
  inv_device_z_to_view_z: vec4<f32>,
  // UE-style ScreenToViewSpace: (scaleX, scaleY, biasX, biasY)
  screen_to_view: vec4<f32>,
  // x: fadeDistance (<= 0 disables fade), y: fadeRadius, z: 0, w: 0
  fade_params: vec4<f32>,
  // x: radius, y: thickness, z: intensity, w: frameIndex
  params: vec4<f32>,
  // x: width, y: height, z: invWidth, w: invHeight
  screen: vec4<f32>,
  // x: useGBufferNormal (0 or 1), y: sliceCount, z: stepsPerSide, w: normalEncoding (0=view, 1=view-packed, 2=world)
  flags: vec4<f32>,
  view_mat: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> u_gtao: GtaoUniforms;
@group(0) @binding(1) var gtao_depth: ${depthType};
@group(0) @binding(2) var gtao_normal: texture_2d<f32>;

fn load_depth_px(coord: vec2<i32>, dims: vec2<i32>) -> f32 {
  return ${depthLoad};
}

fn is_sky_depth(depth: f32) -> bool {
  let zp = u_gtao.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let is_reverse_z = select(zp.x > 0.0, abs(zp.z) < abs(zp.w), is_persp);
  return select(depth >= 0.999999, depth <= 0.0, is_reverse_z);
}

fn reconstruct_view_pos(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let zp = u_gtao.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let denom = zp.z * (1.0 - depth) + zp.w * depth;
  let persp_z = select(0.0, 1.0 / denom, abs(denom) > 1e-7);
  let z_v = select(zp.x * depth + zp.y, persp_z, is_persp);
  let xy_scale = select(1.0, z_v, is_persp);
  let xy = (uv * u_gtao.screen_to_view.xy + u_gtao.screen_to_view.zw) * xy_scale;
  return vec3<f32>(xy, z_v);
}

fn reconstruct_view_normal(coord: vec2<i32>, dims: vec2<i32>, p0: vec3<f32>, d0: f32) -> vec3<f32> {
  let inv_dims = vec2<f32>(1.0) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_l = load_depth_px(coord + vec2<i32>(-1, 0), dims);
  let d_r = load_depth_px(coord + vec2<i32>( 1, 0), dims);
  let d_u = load_depth_px(coord + vec2<i32>(0, -1), dims);
  let d_d = load_depth_px(coord + vec2<i32>(0,  1), dims);
  let d_l2 = load_depth_px(coord + vec2<i32>(-2, 0), dims);
  let d_r2 = load_depth_px(coord + vec2<i32>( 2, 0), dims);
  let d_u2 = load_depth_px(coord + vec2<i32>(0, -2), dims);
  let d_d2 = load_depth_px(coord + vec2<i32>(0,  2), dims);
  // 2nd-order collinearity criterion in NDC depth (affine on any tilted plane):
  // selects the continuous side cleanly across sloping ground and depth silhouettes.
  let err_l = select(abs(2.0 * d_l - d_l2 - d0), 1e6, coord.x < 2);
  let err_r = select(abs(2.0 * d_r - d_r2 - d0), 1e6, coord.x >= dims.x - 2);
  let err_u = select(abs(2.0 * d_u - d_u2 - d0), 1e6, coord.y < 2);
  let err_d = select(abs(2.0 * d_d - d_d2 - d0), 1e6, coord.y >= dims.y - 2);
  let uv_l = (vec2<f32>(coord + vec2<i32>(-1, 0)) + 0.5) * inv_dims;
  let uv_r = (vec2<f32>(coord + vec2<i32>( 1, 0)) + 0.5) * inv_dims;
  let uv_u = (vec2<f32>(coord + vec2<i32>(0, -1)) + 0.5) * inv_dims;
  let uv_d = (vec2<f32>(coord + vec2<i32>(0,  1)) + 0.5) * inv_dims;
  let pl = reconstruct_view_pos(uv_l, d_l);
  let pr = reconstruct_view_pos(uv_r, d_r);
  let pu = reconstruct_view_pos(uv_u, d_u);
  let pd = reconstruct_view_pos(uv_d, d_d);
  let dx = select(p0 - pl, pr - p0, err_r < err_l);
  let dy = select(p0 - pu, pd - p0, err_d < err_u);
  let n = cross(dy, dx);
  let len = length(n);
  return select(vec3<f32>(0.0, 0.0, 1.0), n / len, len > 1e-6);
}

// Jimenez 2016 / UE 5.8.1 4x4 complementary spatial direction & step offset pattern:
// Every 4x4 tile visits all 16 rotation offsets uniformly so a 5-tap separable [0.5, 1, 1, 1, 0.5]
// spatial filter cancels single-frame pattern variance cleanly even when temporalBlend == 0.
fn gtao_spatial_direction(px: u32, py: u32) -> f32 {
  return (1.0 / 16.0) * f32((((px + py) & 3u) << 2u) + (px & 3u));
}

fn gtao_spatial_offset(px: u32, py: u32) -> f32 {
  return 0.25 * f32((py - px) & 3u);
}

fn gtao_temporal_rotation(frame_idx: u32) -> f32 {
  let idx = frame_idx % 6u;
  if (idx == 1u) { return 60.0 / 360.0; }
  if (idx == 2u) { return 300.0 / 360.0; }
  if (idx == 3u) { return 180.0 / 360.0; }
  if (idx == 4u) { return 240.0 / 360.0; }
  if (idx == 5u) { return 120.0 / 360.0; }
  return 0.0;
}

fn gtao_temporal_offset(frame_idx: u32) -> f32 {
  let idx = frame_idx & 3u;
  if (idx == 1u) { return 0.5; }
  if (idx == 2u) { return 0.25; }
  if (idx == 3u) { return 0.75; }
  return 0.0;
}

// Smooth UE 5.8.1 radial + thickness attenuation: preserves tight contact AO (abs(v.z) <= 0.50 * thickness),
// fades C1-smoothly across curved geometry (no binary ring cliff), and strictly rejects foreground occluders
// beyond thickness (zero background halo bleed).
fn gtao_sample_weight(v: vec3<f32>, len: f32, radius: f32, thickness: f32) -> f32 {
  let dist_ratio = min(len / radius, 1.0);
  let radial_w = 1.0 - dist_ratio * dist_ratio;
  let thick_ratio = min(abs(v.z) / thickness, 1.0);
  let thick_w = 1.0 - smoothstep(0.50, 1.0, thick_ratio);
  return radial_w * thick_w;
}

${GTAO_SLICE_INTEGRAL_WGSL}

fn gtao_integrate_arc(h1: f32, h2: f32, n: f32) -> f32 {
  return gtaoSliceIntegral(n, h1, h2);
}

fn sample_horizon_cos(
  max_c: f32,
  coord: vec2<i32>,
  sample_uv_raw: vec2<f32>,
  dims: vec2<i32>,
  dims_f: vec2<f32>,
  inv_dims: vec2<f32>,
  p0: vec3<f32>,
  view_dir: vec3<f32>,
  normal_v: vec3<f32>,
  view_z: f32,
  radius: f32,
  thickness: f32,
) -> f32 {
  if (any(sample_uv_raw < vec2<f32>(0.0)) || any(sample_uv_raw >= vec2<f32>(1.0))) {
    return max_c;
  }
  let sample_coord = clamp(vec2<i32>(sample_uv_raw * dims_f), vec2<i32>(0), dims - vec2<i32>(1));
  if (all(sample_coord == coord)) {
    return max_c;
  }
  let d = load_depth_px(sample_coord, dims);
  if (is_sky_depth(d)) {
    return max_c;
  }
  let uv_c = (vec2<f32>(sample_coord) + 0.5) * inv_dims;
  let v = reconstruct_view_pos(uv_c, d) - p0;
  let len = length(v);
  let plane_bias = max(1e-3 * view_z, len * 0.02);
  if (len <= 1e-4 || dot(v, normal_v) <= plane_bias) {
    return max_c;
  }
  let w = gtao_sample_weight(v, len, radius, thickness);
  if (w <= 1e-5) {
    return max_c;
  }
  let h_cos = dot(v / len, view_dir);
  return mix(max_c, max(max_c, h_cos), w);
}

@fragment
fn fs_main(in: GtaoVsOut) -> @location(0) vec4<f32> {
  let dims = ${depthDims};
  let dims_f = max(vec2<f32>(dims), vec2<f32>(1.0));
  let inv_dims = vec2<f32>(1.0) / dims_f;
  let coord = clamp(vec2<i32>(in.uv * dims_f), vec2<i32>(0), dims - vec2<i32>(1));
  let depth0 = load_depth_px(coord, dims);
  if (is_sky_depth(depth0)) {
    return vec4<f32>(1.0, 1e4, 0.0, 1.0);
  }

  let uv0 = (vec2<f32>(coord) + 0.5) * inv_dims;
  let is_persp = (abs(u_gtao.inv_device_z_to_view_z.z) + abs(u_gtao.inv_device_z_to_view_z.w)) > 0.0;
  let p0 = reconstruct_view_pos(uv0, depth0);
  let view_z = max(-p0.z, 0.01);
  let fade_dist = u_gtao.fade_params.x;
  if (fade_dist > 0.0 && view_z >= fade_dist) {
    return vec4<f32>(1.0, view_z, 0.0, 1.0);
  }

  let radius = max(u_gtao.params.x, 0.05);
  let thickness = max(u_gtao.params.y, 0.1);
  let intensity = max(u_gtao.params.z, 0.0);
  let world_height = max(abs(u_gtao.screen_to_view.y) * select(1.0, view_z, is_persp), 1e-4);
  let raw_screen_radius = (radius * dims_f.y) / world_height;
  if (raw_screen_radius < 1.0) {
    return vec4<f32>(1.0, view_z, 0.0, 1.0);
  }
  let screen_radius = min(raw_screen_radius, 128.0);
  let view_dir = select(vec3<f32>(0.0, 0.0, 1.0), normalize(-p0), is_persp);

  var normal_v = vec3<f32>(0.0, 0.0, 1.0);
  var has_gbuf_n = false;
  if (u_gtao.flags.x > 0.5) {
    let n_dims = vec2<i32>(textureDimensions(gtao_normal, 0));
    let n_coord = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let sampled_n4 = textureLoad(gtao_normal, n_coord, 0);
    let n_mode = u32(max(u_gtao.flags.w, 0.0) + 0.5);
    if (n_mode == 1u) {
      if (sampled_n4.a > 0.01) {
        let unpacked_n = sampled_n4.xyz * 2.0 - vec3<f32>(1.0);
        if (dot(unpacked_n, unpacked_n) > 0.01) {
          normal_v = normalize(unpacked_n);
          has_gbuf_n = true;
        }
      }
    } else if (n_mode == 2u) {
      if (dot(sampled_n4.xyz, sampled_n4.xyz) > 0.01) {
        let view_n = (u_gtao.view_mat * vec4<f32>(sampled_n4.xyz, 0.0)).xyz;
        if (dot(view_n, view_n) > 0.01) {
          normal_v = normalize(view_n);
          has_gbuf_n = true;
        }
      }
    } else if (dot(sampled_n4.xyz, sampled_n4.xyz) > 0.01) {
      normal_v = normalize(sampled_n4.xyz);
      has_gbuf_n = true;
    }
  }
  if (!has_gbuf_n) {
    normal_v = reconstruct_view_normal(coord, dims, p0, depth0);
  }
  if (dot(normal_v, view_dir) < 0.0) {
    normal_v = -normal_v;
  }

  let px = u32(max(in.pos.x, 0.0));
  let py = u32(max(in.pos.y, 0.0));
  let frame_idx = u32(max(u_gtao.params.w, 0.0) + 0.5);
  let noise_rot = fract(gtao_spatial_direction(px, py) + gtao_temporal_rotation(frame_idx));
  let noise_step = fract(gtao_spatial_offset(px, py) + gtao_temporal_offset(frame_idx));
  let slice_count = clamp(u32(u_gtao.flags.y + 0.5), 2u, 4u);
  let steps = clamp(u32(u_gtao.flags.z + 0.5), 2u, 6u);
  let inv_slice_count = 1.0 / f32(slice_count);
  let inv_steps = 1.0 / f32(steps);
  let pi = 3.14159265;
  let half_pi = 1.57079633;

  var occlusion = 0.0;
  for (var s = 0u; s < slice_count; s = s + 1u) {
    let phi = (f32(s) + noise_rot) * (pi * inv_slice_count);
    let omega = vec2<f32>(cos(phi), sin(phi));
    let dir_v = vec3<f32>(omega.x, -omega.y, 0.0);
    let ortho_raw = dir_v - dot(dir_v, view_dir) * view_dir;
    let ortho_len2 = dot(ortho_raw, ortho_raw);
    let ortho_dir = select(vec3<f32>(1.0, 0.0, 0.0), ortho_raw * inverseSqrt(ortho_len2), ortho_len2 > 1e-8);
    let axis_v = normalize(cross(ortho_dir, view_dir));
    let proj_n = normal_v - axis_v * dot(normal_v, axis_v);
    let proj_n_len = max(length(proj_n), 1e-5);
    let proj_n_unit = proj_n / proj_n_len;
    let cos_n = clamp(dot(proj_n_unit, view_dir), -1.0, 1.0);
    let sin_n_slice = clamp(dot(ortho_dir, proj_n_unit), -1.0, 1.0);
    let sign_n = select(-1.0, 1.0, sin_n_slice >= 0.0);
    let n_angle = sign_n * acos(cos_n);

    // Jimenez 2016 / UE 5.8.1 GTAOCommon.ush:
    // initialize horizon cosines to the slice tangent plane, march gap-free stratified quadratic steps
    // with per-slice phase offset, and attenuate distant/detached samples smoothly.
    var max_c1 = -sin_n_slice;
    var max_c2 = sin_n_slice;
    let slice_step_jitter = fract(noise_step + f32(s) * inv_slice_count);
    for (var st = 1u; st <= steps; st = st + 1u) {
      let frac = (f32(st) - 1.0 + slice_step_jitter + 0.125) * inv_steps;
      let step_px = 1.0 + (screen_radius - 1.0) * (frac * frac);
      let step_uv = omega * step_px * inv_dims;
      max_c1 = sample_horizon_cos(
        max_c1,
        coord,
        uv0 + step_uv,
        dims,
        dims_f,
        inv_dims,
        p0,
        view_dir,
        normal_v,
        view_z,
        radius,
        thickness,
      );
      max_c2 = sample_horizon_cos(
        max_c2,
        coord,
        uv0 - step_uv,
        dims,
        dims_f,
        inv_dims,
        p0,
        view_dir,
        normal_v,
        view_z,
        radius,
        thickness,
      );
    }

    let h1 = n_angle + clamp(acos(clamp(max_c1, -1.0, 1.0)) - n_angle, -half_pi, half_pi);
    let h2 = n_angle + clamp(-acos(clamp(max_c2, -1.0, 1.0)) - n_angle, -half_pi, half_pi);
    let open_arc = gtao_integrate_arc(n_angle - half_pi, n_angle + half_pi, n_angle);
    let slice_occ = proj_n_len * max(0.0, open_arc - gtao_integrate_arc(h2, h1, n_angle));
    occlusion = occlusion + select(slice_occ, 0.0, slice_occ < 1e-4);
  }

  let raw_ao = clamp(1.0 - occlusion * inv_slice_count, 0.0, 1.0);
  var shaped = clamp(pow(raw_ao, max(intensity, 0.01)), 0.0, 1.0);
  if (fade_dist > 0.0) {
    let fade_radius = max(u_gtao.fade_params.y, 1e-4);
    let fade_t = clamp((view_z - (fade_dist - fade_radius)) / fade_radius, 0.0, 1.0);
    shaped = mix(shaped, 1.0, fade_t);
  }
  return vec4<f32>(shaped, view_z, 0.0, 1.0);
}
`;
}

/**
 * Builds the UE 5.8.1 / Jimenez 2016 separable 5-tap plane-aware bilateral spatial filter shader.
 * - `horizontal`: filters `gtao_raw` (`rg16float`) along X and preserves `view_z` in `.y` for the vertical pass.
 * - `vertical`: filters the horizontal intermediate along Y and applies optional edge-clamped temporal blend.
 */
export function buildGtaoDenoiseWgsl(axis: 'horizontal' | 'vertical'): string {
  const isHorizontal = axis === 'horizontal';
  const stepExpr = isHorizontal ? 'vec2<i32>(1, 0)' : 'vec2<i32>(0, 1)';
  const bgReturn = isHorizontal
    ? 'return vec4<f32>(1.0, 1e4, 0.0, 1.0);'
    : 'return vec4<f32>(1.0, 1.0, 1.0, select(1.0, 1e4, u_denoise.params.z > 0.5));';
  const finalReturn = isHorizontal
    ? 'return vec4<f32>(filtered, c_z, 0.0, 1.0);'
    : `let blend = clamp(u_denoise.params.x, 0.0, 0.95);
  let store_z = u_denoise.params.z > 0.5;
  if (blend > 0.001) {
    let h_dims = vec2<i32>(textureDimensions(gtao_history, 0));
    let h_p = clamp(center, vec2<i32>(0), h_dims - vec2<i32>(1));
    let h_sample = textureLoad(gtao_history, h_p, 0);
    let var_ao = max(sum_sq / max(wsum, 1e-4) - filtered * filtered, 0.0);
    let sigma_ao = sqrt(var_ao);
    let clamp_lo = max(min_ao, filtered - 1.25 * sigma_ao);
    let clamp_hi = min(max_ao, filtered + 1.25 * sigma_ao);
    var eff_blend = blend;
    if (store_z) {
      let prev_z = max(h_sample.a, 0.01);
      let rel_dz = abs(prev_z - c_z) / max(c_z, 0.05);
      eff_blend = eff_blend * (1.0 - smoothstep(0.01, 0.04, rel_dz));
    }
    let prev = clamp(h_sample.r, clamp_lo, clamp_hi);
    filtered = mix(filtered, prev, eff_blend);
  }
  return vec4<f32>(filtered, filtered, filtered, select(1.0, c_z, store_z));`;

  const historyBindingDecl = isHorizontal
    ? ''
    : '@group(0) @binding(2) var gtao_history: texture_2d<f32>;';

  return /* wgsl */ `
${GTAO_FULLSCREEN_VS}
struct GtaoDenoiseUniforms {
  // x: temporalBlend (0 on horizontal pass or when history invalid), y: depthSensitivity, z: 0, w: 0
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_denoise: GtaoDenoiseUniforms;
@group(0) @binding(1) var gtao_raw: texture_2d<f32>;
${historyBindingDecl}

@fragment
fn fs_main(in: GtaoVsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(gtao_raw, 0));
  let max_coord = dims - vec2<i32>(1);
  let center = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max_coord);
  let c_sample = textureLoad(gtao_raw, center, 0);
  let c_ao = c_sample.x;
  let c_z = max(c_sample.y, 0.01);
  if (c_z > 5000.0) {
    ${bgReturn}
  }

  let step_dir = ${stepExpr};
  let s_m2 = textureLoad(gtao_raw, clamp(center - step_dir * 2, vec2<i32>(0), max_coord), 0);
  let s_m1 = textureLoad(gtao_raw, clamp(center - step_dir, vec2<i32>(0), max_coord), 0);
  let s_p1 = textureLoad(gtao_raw, clamp(center + step_dir, vec2<i32>(0), max_coord), 0);
  let s_p2 = textureLoad(gtao_raw, clamp(center + step_dir * 2, vec2<i32>(0), max_coord), 0);

  // Plane-aware 1D depth slope via min-diff (never bridges across silhouettes; preserves weight ~1.0
  // on sloped grazing floors and smooth curved spheres).
  let dz_l = c_z - s_m1.y;
  let dz_r = s_p1.y - c_z;
  let min_dz = select(dz_l, dz_r, abs(dz_r) < abs(dz_l));
  let max_slope = c_z * 0.08;
  let slope = select(0.0, min_dz, abs(min_dz) <= max_slope);

  // Symmetric 5-tap kernel [0.5, 1.0, 1.0, 1.0, 0.5] has exact spectral zeros at f=1/4 and f=1/2,
  // cancelling the 4x4 spatial direction/step pattern with zero phase shift.
  var sum = c_ao;
  var sum_sq = c_ao * c_ao;
  var wsum = 1.0;
  var min_ao = c_ao;
  var max_ao = c_ao;
  let z_inv = max(u_denoise.params.y, 1.0) / c_z;
  let max_raw_dz = c_z * 0.25;

  let taps = array<vec2<f32>, 4>(s_m2.xy, s_m1.xy, s_p1.xy, s_p2.xy);
  let offsets = array<f32, 4>(-2.0, -1.0, 1.0, 2.0);
  let spatial_ws = array<f32, 4>(0.5, 1.0, 1.0, 0.5);

  for (var i = 0u; i < 4u; i = i + 1u) {
    let s = taps[i];
    if (s.y > 5000.0) { continue; }
    let raw_dz = abs(s.y - c_z);
    if (raw_dz > max_raw_dz) { continue; }
    let expected_z = c_z + offsets[i] * slope;
    let plane_dz = abs(s.y - expected_z) * z_inv;
    let edge_w = exp(-plane_dz * plane_dz * 8.0);
    let w = spatial_ws[i] * edge_w;
    sum = sum + s.x * w;
    sum_sq = sum_sq + s.x * s.x * w;
    wsum = wsum + w;
    if (edge_w > 0.15) {
      min_ao = min(min_ao, s.x);
      max_ao = max(max_ao, s.x);
    }
  }

  var filtered = sum / max(wsum, 1e-4);
  ${finalReturn}
}
`;
}

const GTAO_DENOISE_H_WGSL = buildGtaoDenoiseWgsl('horizontal');
const GTAO_DENOISE_V_WGSL = buildGtaoDenoiseWgsl('vertical');

export function buildGtaoApplyWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(scene_depth))'
    : 'vec2<i32>(textureDimensions(scene_depth, 0))';
  return /* wgsl */ `
${GTAO_FULLSCREEN_VS}
struct GtaoApplyUniforms {
  inv_proj: mat4x4<f32>,
  // x: strength [0..1], y: depthSensitivity, z: useMultiBounce (0|1), w: hasGbufDiffuse (0|1)
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_apply: GtaoApplyUniforms;
@group(0) @binding(1) var scene_color: texture_2d<f32>;
@group(0) @binding(2) var ao_tex: texture_2d<f32>;
@group(0) @binding(3) var gtao_raw: texture_2d<f32>;
@group(0) @binding(4) var scene_depth: ${depthType};
@group(0) @binding(5) var gbuf_diffuse: texture_2d<f32>;

// UE 5.x GTAOCommon.ush / Jimenez (2016) MultiBounceAO cubic fit:
// exact boundary conservation ao=0 -> 0 and ao=1 -> 1, lifting crevices with colored albedo bounce.
fn gtao_multi_bounce(ao: f32, albedo: vec3<f32>) -> vec3<f32> {
  let a = 2.0404 * albedo - vec3<f32>(0.3324);
  let b = -4.7951 * albedo + vec3<f32>(0.6417);
  let c = 2.7552 * albedo + vec3<f32>(0.6903);
  let x = clamp(ao, 0.0, 1.0);
  let mb = ((x * a + b) * x + c) * x;
  return clamp(max(vec3<f32>(x), mb), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn is_apply_sky_depth(depth: f32) -> bool {
  let ip = u_apply.inv_proj;
  let is_persp = abs(ip[2][3]) > 1e-6;
  let is_reverse_z = select(ip[2][2] > 0.0, abs(ip[3][3]) < abs(ip[2][3] + ip[3][3]), is_persp);
  return select(depth >= 0.999999, depth <= 0.0, is_reverse_z);
}

fn apply_view_z(uv: vec2<f32>, depth: f32) -> f32 {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let view_h = u_apply.inv_proj * ndc;
  let vz = view_h.z / max(abs(view_h.w), 1e-6) * select(-1.0, 1.0, view_h.w >= 0.0);
  return max(-vz, 0.01);
}

@fragment
fn fs_main(in: GtaoVsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(scene_color, 0));
  let a_dims = vec2<i32>(textureDimensions(ao_tex, 0));
  let d_dims = ${depthDims};
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let color = textureLoad(scene_color, cp, 0);
  let strength = clamp(u_apply.params.x, 0.0, 1.0);
  if (strength <= 0.001) {
    return color;
  }
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth0 = textureLoad(scene_depth, dp, 0);
  if (is_apply_sky_depth(depth0)) {
    return color;
  }

  // Plane-aware 2x2 bilateral upsample from half-res AO to full-res color:
  // reconstructs full-res min-diff depth slope (dz_dx, dz_dy) so sloped floors and curved
  // spheres upsample smoothly without 2x2 stair-stepping while sharp silhouettes stay halo-free.
  let a_max = a_dims - vec2<i32>(1);
  let d_max = d_dims - vec2<i32>(1);
  let d_dims_f = max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let a_dims_f = max(vec2<f32>(a_dims), vec2<f32>(1.0));
  let inv_d_dims = vec2<f32>(1.0) / d_dims_f;
  let dp_uv = (vec2<f32>(dp) + 0.5) * inv_d_dims;
  let center_z = apply_view_z(dp_uv, depth0);

  let dp_l = clamp(dp + vec2<i32>(-1, 0), vec2<i32>(0), d_max);
  let dp_r = clamp(dp + vec2<i32>( 1, 0), vec2<i32>(0), d_max);
  let dp_u = clamp(dp + vec2<i32>(0, -1), vec2<i32>(0), d_max);
  let dp_d = clamp(dp + vec2<i32>(0,  1), vec2<i32>(0), d_max);
  let z_l = apply_view_z((vec2<f32>(dp_l) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_l, 0));
  let z_r = apply_view_z((vec2<f32>(dp_r) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_r, 0));
  let z_u = apply_view_z((vec2<f32>(dp_u) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_u, 0));
  let z_d = apply_view_z((vec2<f32>(dp_d) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_d, 0));
  let dx_l = center_z - z_l;
  let dx_r = z_r - center_z;
  let dy_u = center_z - z_u;
  let dy_d = z_d - center_z;
  let max_slope = center_z * 0.08;
  let min_dx = select(dx_l, dx_r, abs(dx_r) < abs(dx_l));
  let min_dy = select(dy_u, dy_d, abs(dy_d) < abs(dy_u));
  let slope_x = select(0.0, min_dx, abs(min_dx) <= max_slope);
  let slope_y = select(0.0, min_dy, abs(min_dy) <= max_slope);

  let hf = in.uv * a_dims_f - vec2<f32>(0.5);
  let p00 = vec2<i32>(floor(hf));
  let frac = clamp(hf - vec2<f32>(p00), vec2<f32>(0.0), vec2<f32>(1.0));
  let z_inv = max(u_apply.params.y, 1.0) / center_z;
  let max_raw_dz = center_z * 0.25;

  var ao_sum = 0.0;
  var w_sum = 0.0;
  var best_dz = 1e9;
  var best_ao = 1.0;
  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - frac.y, frac.y, dy == 1);
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - frac.x, frac.x, dx == 1);
      let q = clamp(p00 + vec2<i32>(dx, dy), vec2<i32>(0), a_max);
      let s_ao = textureLoad(ao_tex, q, 0).r;
      let s_z = max(textureLoad(gtao_raw, q, 0).y, 0.01);
      let raw_dz = abs(s_z - center_z);
      let q_uv = (vec2<f32>(q) + 0.5) / a_dims_f;
      let q_dp = clamp(vec2<i32>(q_uv * d_dims_f), vec2<i32>(0), d_max);
      let delta_px = vec2<f32>(q_dp - dp);
      let expected_z = center_z + delta_px.x * slope_x + delta_px.y * slope_y;
      let dz = abs(s_z - expected_z) * z_inv;
      if (dz < best_dz) {
        best_dz = dz;
        best_ao = s_ao;
      }
      let edge_w = select(exp(-dz * dz * 8.0), 0.0, raw_dz > max_raw_dz || s_z > 5000.0);
      let w = wx * wy * edge_w;
      ao_sum = ao_sum + s_ao * w;
      w_sum = w_sum + w;
    }
  }
  let ao = select(best_ao, ao_sum / w_sum, w_sum > 1e-5);
  var ao_rgb = vec3<f32>(ao);
  if (u_apply.params.z > 0.5) {
    var albedo = max(color.rgb, vec3<f32>(0.0));
    albedo = albedo / (albedo + vec3<f32>(1.0));
    if (u_apply.params.w > 0.5) {
      let g_dims = vec2<i32>(textureDimensions(gbuf_diffuse, 0));
      let gp = clamp(vec2<i32>(in.uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
      albedo = clamp(textureLoad(gbuf_diffuse, gp, 0).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
    }
    ao_rgb = gtao_multi_bounce(ao, albedo);
  }
  let factor = mix(vec3<f32>(1.0), ao_rgb, strength);
  return vec4<f32>(color.rgb * factor, color.a);
}
`;
}

/** Computes inverse of a column-major 4x4 projection matrix (finite/infinite Reverse-Z, jittered perspective, or ortho). */
export function invertProjectionMat4(proj: Float32Array | undefined, out: Float32Array): void {
  invertKernelProjectionMat4(proj, out);
}

export interface GtaoGpuResources {
  readonly horizonShader: ShaderProgramId;
  readonly horizonMsaaShader: ShaderProgramId;
  readonly denoiseHShader: ShaderProgramId;
  readonly denoiseShader: ShaderProgramId;
  readonly applyShader: ShaderProgramId;
  readonly applyMsaaShader: ShaderProgramId;
  readonly outputFormat: GPUTextureFormat;
  readonly applyFormat: GPUTextureFormat;
  dispose(): void;
}

export function createGtaoGpuResources(
  assets: KernelAssetApi,
  outputFormat: GPUTextureFormat = 'rgba16float',
  applyFormat: GPUTextureFormat = 'rgba16float',
  supportsMsaaDepth = true,
): Result<GtaoGpuResources, KernelError> {
  const horizonRes = assets.registerShaderProgram({
    code: buildGtaoHorizonWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rg16float'],
    label: 'kernel.gtao.horizon',
  });
  if (!horizonRes.ok) return horizonRes;

  const denoiseHRes = assets.registerShaderProgram({
    code: GTAO_DENOISE_H_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rg16float'],
    label: 'kernel.gtao.denoise-h',
  });
  if (!denoiseHRes.ok) return denoiseHRes;

  const denoiseRes = assets.registerShaderProgram({
    code: GTAO_DENOISE_V_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: 'kernel.gtao.denoise-v',
  });
  if (!denoiseRes.ok) return denoiseRes;

  const applyRes = assets.registerShaderProgram({
    code: buildGtaoApplyWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [applyFormat],
    label: 'kernel.gtao.apply',
  });
  if (!applyRes.ok) return applyRes;

  // Register MSAA (`texture_depth_multisampled_2d`) variants lazily so WebGL2 init never fails.
  let horizonMsaaId: ShaderProgramId | undefined;
  let horizonMsaaAttempted = false;
  let applyMsaaId: ShaderProgramId | undefined;
  let applyMsaaAttempted = false;

  const resolveHorizonMsaa = (): ShaderProgramId => {
    if (!supportsMsaaDepth) return horizonRes.value;
    if (!horizonMsaaAttempted) {
      horizonMsaaAttempted = true;
      const res = assets.registerShaderProgram({
        code: buildGtaoHorizonWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rg16float'],
        label: 'kernel.gtao.horizon.msaa',
      });
      if (res.ok) horizonMsaaId = res.value;
    }
    return horizonMsaaId ?? horizonRes.value;
  };

  const resolveApplyMsaa = (): ShaderProgramId => {
    if (!supportsMsaaDepth) return applyRes.value;
    if (!applyMsaaAttempted) {
      applyMsaaAttempted = true;
      const res = assets.registerShaderProgram({
        code: buildGtaoApplyWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [applyFormat],
        label: 'kernel.gtao.apply.msaa',
      });
      if (res.ok) applyMsaaId = res.value;
    }
    return applyMsaaId ?? applyRes.value;
  };

  return ok({
    horizonShader: horizonRes.value,
    get horizonMsaaShader(): ShaderProgramId {
      return resolveHorizonMsaa();
    },
    denoiseHShader: denoiseHRes.value,
    denoiseShader: denoiseRes.value,
    applyShader: applyRes.value,
    get applyMsaaShader(): ShaderProgramId {
      return resolveApplyMsaa();
    },
    outputFormat,
    applyFormat,
    dispose() {
      // Shader programs are owned by the kernel asset table and destroyed on kernel dispose.
    },
  });
}

export interface GtaoPassConfig {
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly fadeDistance?: number | undefined;
  readonly fadeRadius?: number | undefined;
  readonly sliceCount?: number | undefined;
  readonly stepsPerSide?: number | undefined;
  readonly temporalBlend?: number | undefined;
  readonly depthSensitivity?: number | undefined;
  readonly spatialFilter?: boolean | undefined;
  readonly scale?: number | undefined;
  readonly normalEncoding?: GtaoNormalEncoding | undefined;
  readonly useGBufferNormal?: boolean | undefined;
}

export interface GtaoRuntimeParams {
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly strength?: number | undefined;
  readonly temporalBlend?: number | undefined;
  readonly spatialFilter?: boolean | undefined;
  readonly sliceCount?: number | undefined;
  readonly stepsPerSide?: number | undefined;
  readonly useGBufferNormal?: boolean | undefined;
}

export const GTAO_HORIZON_UNIFORM_FLOATS = 40;

export interface PackGtaoHorizonUniformsInput {
  readonly proj?: Float32Array | undefined;
  readonly view?: Float32Array | undefined;
  readonly width: number;
  readonly height: number;
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly fadeDistance?: number | undefined;
  readonly fadeRadius?: number | undefined;
  readonly frameIndex?: number | undefined;
  readonly useGBufferNormal: boolean;
  readonly sliceCount?: number | undefined;
  readonly stepsPerSide?: number | undefined;
  readonly normalEncodingCode?: number | undefined;
}

/** Single-authority packer for `GtaoUniforms` (40 floats = 160 bytes). */
export function packGtaoHorizonUniforms(
  input: PackGtaoHorizonUniformsInput,
  out: Float32Array,
): Float32Array {
  packViewUnprojectParams(input.proj, out, 0);
  out[8] = input.fadeDistance !== undefined && input.fadeDistance > 0 ? input.fadeDistance : 0;
  out[9] =
    input.fadeRadius !== undefined && input.fadeRadius > 0
      ? input.fadeRadius
      : Math.max((input.fadeDistance ?? 0) * 0.25, 1e-4);
  out[10] = 0;
  out[11] = 0;
  out[12] = input.radius ?? 0.65;
  out[13] = input.thickness ?? 1.5;
  out[14] = input.intensity ?? 1.25;
  out[15] = input.frameIndex ?? 0;
  const w = Math.max(1, input.width);
  const h = Math.max(1, input.height);
  out[16] = w;
  out[17] = h;
  out[18] = 1 / w;
  out[19] = 1 / h;
  out[20] = input.useGBufferNormal ? 1 : 0;
  out[21] = input.sliceCount ?? 3;
  out[22] = input.stepsPerSide ?? 4;
  out[23] = input.normalEncodingCode ?? 0;
  if (input.view !== undefined && input.view.length >= 16) {
    out.set(input.view.subarray(0, 16), 24);
  } else {
    out.set(IDENTITY_MAT4, 24);
  }
  return out;
}

export interface InstallGtaoPassesOptions<TFrame> {
  readonly prefix: string;
  readonly depthView: KernelGraphTextureRef;
  readonly normalTexture?: KernelGraphTextureHandle | undefined;
  readonly fallbackTexture: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureHandle;
  readonly resources: GtaoGpuResources;
  readonly config?: GtaoPassConfig | undefined;
  readonly getProjection?: (frame: TFrame) => Float32Array | undefined;
  readonly getView?: (frame: TFrame) => Float32Array | undefined;
  readonly getScreenSize: (frame: TFrame) => readonly [number, number];
  readonly isMsaaDepth?: (frame: TFrame) => boolean;
  readonly isTemporalJitterActive?: (frame: TFrame) => boolean;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly historyKey?: string | undefined;
  /** Optional callback receiving the half-res `rg16float` raw AO + view_z handle for bilateral upsampling. */
  readonly onRawAo?: (handle: KernelGraphTextureHandle) => void;
}

function installGtaoTemporalDenoise<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallGtaoPassesOptions<TFrame>,
  rawAo: KernelGraphTextureHandle,
  scale: number,
): Result<void, KernelError> {
  const {
    prefix,
    destination,
    resources,
    config,
    getScreenSize,
    isTemporalJitterActive,
    historyPool,
    historyKey,
  } = options;
  const scaleOpt = scale !== 1 ? { scale } : {};
  const denoiseHRes = builder.createTexture(`${prefix}.denoise-h`, {
    format: 'rg16float',
    ...scaleOpt,
  });
  if (!denoiseHRes.ok) return denoiseHRes;
  const tempAo = denoiseHRes.value;

  const denoiseHUboF32 = new Float32Array(4);
  const denoiseHUboBytes = new Uint8Array(denoiseHUboF32.buffer);
  let denoiseHBg = 0;
  const denoiseHPass = builder.addRasterPass(`${prefix}.denoise-h`, {
    reads: [rawAo],
    colorAttachments: [
      { target: tempAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 10000, 0, 1] },
    ],
    prepare: (_frame, res) => {
      denoiseHUboF32[0] = 0;
      denoiseHUboF32[1] = config?.depthSensitivity ?? 12.0;
      denoiseHUboF32[2] = config?.spatialFilter === false ? 0 : 1;
      denoiseHUboF32[3] = 0;
      const uboSlice = res.writeUniform(denoiseHUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, rawAo);
      denoiseHBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(resources.denoiseHShader, denoiseHBg as BindingSetId);
    },
  });
  if (!denoiseHPass.ok) return denoiseHPass;
  const denoiseUboF32 = new Float32Array(4);
  const denoiseUboBytes = new Uint8Array(denoiseUboF32.buffer);

  if (historyPool !== undefined) {
    const hKey = historyKey ?? `${prefix}.history`;
    let activeSlot: TemporalHistorySlot | undefined;
    const resolveSlot = (frame: TFrame): TemporalHistorySlot | undefined => {
      const [w, h] = getScreenSize(frame);
      const slotRes = historyPool.acquire(hKey, {
        width: Math.max(1, Math.round(w * scale)),
        height: Math.max(1, Math.round(h * scale)),
        format: resources.outputFormat,
        labelPrefix: 'gtao-history-',
      });
      activeSlot = slotRes.ok ? slotRes.value : undefined;
      return activeSlot;
    };

    const rRes = builder.importTexture(
      `${prefix}.history-read`,
      { format: resources.outputFormat },
      (frame) => resolveSlot(frame)?.read ?? (0 as never),
    );
    if (!rRes.ok) return rRes;
    const historyReadHandle = rRes.value;

    const wRes = builder.importTexture(
      `${prefix}.history-write`,
      { format: resources.outputFormat },
      (frame) => resolveSlot(frame)?.write ?? (0 as never),
    );
    if (!wRes.ok) return wRes;
    const historyWriteHandle = wRes.value;

    let denoiseBg = 0;
    const storeHistoryDepth =
      resources.outputFormat === 'rgba16float' || resources.outputFormat === 'rgba32float';
    const denoisePass = builder.addRasterPass(`${prefix}.denoise`, {
      reads: [tempAo, historyReadHandle],
      colorAttachments: [
        {
          target: historyWriteHandle,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [1, 1, 1, storeHistoryDepth ? 10000 : 1],
        },
      ],
      prepare: (frame, res) => {
        const temporalActive =
          isTemporalJitterActive === undefined ? true : isTemporalJitterActive(frame);
        const canBlend = activeSlot?.historyValid === true && temporalActive;
        denoiseUboF32[0] = canBlend ? (config?.temporalBlend ?? 0.25) : 0;
        denoiseUboF32[1] = config?.depthSensitivity ?? 12.0;
        denoiseUboF32[2] = storeHistoryDepth ? 1 : 0;
        denoiseUboF32[3] = 0;
        const uboSlice = res.writeUniform(denoiseUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
        res.bindTexture(b, 1, tempAo);
        res.bindTexture(b, 2, historyReadHandle);
        denoiseBg = b.finish();
      },
      encode: (pass) => {
        pass.drawFullscreen(resources.denoiseShader, denoiseBg as BindingSetId);
      },
    });
    if (!denoisePass.ok) return denoisePass;

    return builder.addCopyTexturePass(`${prefix}.history-out`, {
      source: historyWriteHandle,
      destination,
      width: (frame) => Math.max(1, Math.round(getScreenSize(frame)[0] * scale)),
      height: (frame) => Math.max(1, Math.round(getScreenSize(frame)[1] * scale)),
    });
  }

  let denoiseBg = 0;
  return builder.addRasterPass(`${prefix}.denoise`, {
    reads: [tempAo],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare: (_frame, res) => {
      denoiseUboF32[0] = 0;
      denoiseUboF32[1] = config?.depthSensitivity ?? 12.0;
      denoiseUboF32[2] = config?.spatialFilter === false ? 0 : 1;
      denoiseUboF32[3] = 0;
      const uboSlice = res.writeUniform(denoiseUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, tempAo);
      res.bindTexture(b, 2, tempAo);
      denoiseBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(resources.denoiseShader, denoiseBg as BindingSetId);
    },
  });
}

/**
 * Installs the 2-pass horizon-based GTAO (`horizon` -> `bilateral + temporal denoise`)
 * into any `KernelRenderGraphBuilderLike`, writing the denoised AO texture into `destination`.
 */
export function installGtaoPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallGtaoPassesOptions<TFrame>,
): Result<void, KernelError> {
  const {
    prefix,
    depthView,
    normalTexture,
    fallbackTexture,
    resources,
    config,
    getProjection,
    getView,
    getScreenSize,
    isMsaaDepth,
    isTemporalJitterActive,
  } = options;
  const scale = config?.scale ?? 1;
  const scaleOpt = scale !== 1 ? { scale } : {};

  const rawAoRes = builder.createTexture(`${prefix}.raw`, {
    format: 'rg16float',
    ...scaleOpt,
  });
  if (!rawAoRes.ok) return rawAoRes;
  const rawAo = rawAoRes.value;
  options.onRawAo?.(rawAo);

  const horizonUboF32 = new Float32Array(GTAO_HORIZON_UNIFORM_FLOATS);
  const horizonUboBytes = new Uint8Array(horizonUboF32.buffer);
  let frameCounter = 0;
  let lastProjJitterX = Number.NaN;
  let lastProjJitterY = Number.NaN;

  let horizonBg = 0;
  const horizonReads: KernelGraphTextureRef[] = [depthView];
  if (normalTexture !== undefined) horizonReads.push(normalTexture);
  else horizonReads.push(fallbackTexture);

  const horizonPass = builder.addRasterPass(`${prefix}.horizon`, {
    reads: horizonReads,
    colorAttachments: [
      { target: rawAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 10000, 0, 1] },
    ],
    prepare: (frame, res) => {
      const [w, h] = getScreenSize(frame);
      const proj = getProjection?.(frame);
      const jx = proj?.[8] ?? 0;
      const jy = proj?.[9] ?? 0;
      const jitterChanged =
        Number.isFinite(lastProjJitterX) &&
        (Math.abs(jx - lastProjJitterX) > 1e-7 || Math.abs(jy - lastProjJitterY) > 1e-7);
      lastProjJitterX = jx;
      lastProjJitterY = jy;
      const temporalJitter =
        options.historyPool !== undefined &&
        (config?.temporalBlend ?? 0.25) > 0 &&
        (isTemporalJitterActive === undefined ? jitterChanged : isTemporalJitterActive(frame));
      if (temporalJitter) {
        frameCounter = (frameCounter + 1) % 6;
      } else {
        frameCounter = 0;
      }
      const normalEncodingCode = gtaoNormalEncodingCode(config?.normalEncoding);
      packGtaoHorizonUniforms(
        {
          proj,
          view: getView?.(frame),
          width: Math.max(1, Math.round(w * scale)),
          height: Math.max(1, Math.round(h * scale)),
          radius: config?.radius,
          thickness: config?.thickness,
          intensity: config?.intensity,
          fadeDistance: config?.fadeDistance,
          fadeRadius: config?.fadeRadius,
          frameIndex: temporalJitter ? frameCounter : 0,
          useGBufferNormal: normalTexture !== undefined && config?.useGBufferNormal !== false,
          sliceCount: config?.sliceCount,
          stepsPerSide: config?.stepsPerSide,
          normalEncodingCode,
        },
        horizonUboF32,
      );

      const uboSlice = res.writeUniform(horizonUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalTexture ?? fallbackTexture);
      horizonBg = b.finish();
    },
    encode: (pass, frame) => {
      const shader =
        isMsaaDepth?.(frame) === true ? resources.horizonMsaaShader : resources.horizonShader;
      pass.drawFullscreen(shader, horizonBg as BindingSetId);
    },
  });
  if (!horizonPass.ok) return horizonPass;

  return installGtaoTemporalDenoise(builder, options, rawAo, scale);
}

export type GtaoKernelFeatureMode = 'bridge' | 'hdrp-prelighting' | 'legacy-after-opaque';

export interface GtaoKernelFeatureOptions extends GtaoPassConfig {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  /**
   * Execution mode for `createGtaoKernelFeature`:
   * - `'bridge'` (forced automatically whenever `stage` is `'before-post' | 'after-transparent' | 'post'`):
   *   retires post-transparent hand-written GTAO into a zero-pass config carrier feeding pre-lighting / pre-opaque HDRP GTAO.
   * - `'hdrp-prelighting'`: bridges pre-lighting `deferredAo` directly into `addKernelDeferredGtaoPasses`.
   * - `'legacy-after-opaque'`: standalone `after-opaque` fallback when unified HDRP AO is absent.
   */
  readonly mode?: GtaoKernelFeatureMode | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly strength?: number | undefined;
  /** Enable UE 5.x / Jimenez 2016 MultiBounceAO colored crevice lift (default: true). */
  readonly multiBounce?: boolean | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** Whether backend supports compute shaders when bridging into unified HDRP GTAO. */
  readonly supportsCompute?: boolean | undefined;
  /** True when Deferred GBuffer uses compact `standard-gbuffer/4` (`r32uint` `gbuffer-a`). */
  readonly compactGbuffer?: boolean | undefined;
  /** Optional pre-registered HDRP AO shaders for direct pre-lighting HDRP GTAO bridging. */
  readonly hdrpAoShaders?: KernelHdrpAoShaders | undefined;
  /** Optional pre-registered HZB shaders for direct pre-lighting HDRP GTAO bridging. */
  readonly hzbShaders?: KernelDepthPyramidShaders | undefined;
  readonly enabled?: boolean | undefined;
}

export type GtaoDynamicConfig = Pick<
  GtaoKernelFeatureOptions,
  | 'radius'
  | 'thickness'
  | 'intensity'
  | 'fadeDistance'
  | 'fadeRadius'
  | 'sliceCount'
  | 'stepsPerSide'
  | 'temporalBlend'
  | 'depthSensitivity'
  | 'normalEncoding'
  | 'strength'
  | 'multiBounce'
>;

export interface GtaoKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** True when post-transparent GTAO was retired into a config bridge / no-op. */
  readonly isRetiredPostTransparent?: boolean | undefined;
  setParams(params: GtaoRuntimeParams): void;
  setConfig?(next: GtaoDynamicConfig): void;
  /** Translates live GTAO config into unified pre-lighting HDRP Deferred GTAO settings. */
  toHdrpDeferredAoConfig?(): NonNullable<KernelStandardFrameInput['deferredAo']>;
  /** Translates live GTAO config into unified pre-opaque Forward AO settings. */
  toForwardAoConfig?(): NonNullable<KernelStandardPipelineFrame['forwardAoConfig']>;
  dispose(): void;
}

// Four-channel half-float stores denoised visibility in .rgb and linear view_z in .a for
// relative depth-disocclusion rejection while keeping temporal rounding well below 1/255.
const GTAO_VISIBILITY_FORMAT: GPUTextureFormat = 'rgba16float';

function isRetiredPostTransparentStage(stage: KernelRenderFeatureStage | undefined): boolean {
  return stage === 'before-post' || stage === 'after-transparent' || stage === 'post';
}

function isUnifiedAoAlreadyOwned(
  extras: Readonly<Record<string, KernelGraphTextureHandle>> | undefined,
): boolean {
  if (extras === undefined) return false;
  return (
    extras.deferredAoWritten !== undefined ||
    extras[FORWARD_SCREEN_AO_EXTRA_KEY] !== undefined ||
    extras[FORWARD_SCREEN_DATA_EXTRA_KEY] !== undefined ||
    extras[FORWARD_SCREEN_SURFACE_EXTRA_KEY] !== undefined ||
    extras['forward-screen-data'] !== undefined ||
    extras['forward-directional-shadow'] !== undefined
  );
}

/** Translates a `GtaoKernelFeatureOptions` config into unified pre-lighting HDRP Deferred GTAO settings. */
export function toHdrpDeferredAoConfig(
  config: GtaoKernelFeatureOptions,
): NonNullable<KernelStandardFrameInput['deferredAo']> {
  const radius = config.radius ?? 0.65;
  const thickness = config.thickness ?? 1.5;
  const temporalBlend = config.temporalBlend ?? 0.25;
  return {
    enabled: config.enabled !== false,
    method: 'gtao',
    radius,
    falloffEnd: radius,
    intensity: config.intensity ?? 1.25,
    fadeDistance: config.fadeDistance ?? 80.0,
    fadeRadius: config.fadeRadius ?? 50.0,
    thicknessBlend: Math.max(0, Math.min(1, thickness * 0.35)),
    spatialFilter: config.spatialFilter !== false,
    temporalFilter: temporalBlend > 0,
    temporalBlendWeight: Math.max(0.02, Math.min(1, 1 - temporalBlend)),
    downsample: (config.scale ?? 1) <= 0.55,
    useNormals: config.useGBufferNormal !== false,
    execution: config.supportsCompute === false ? 'fragment' : 'compute',
  };
}

/** Translates a `GtaoKernelFeatureOptions` config into pre-opaque Forward AO settings. */
export function toForwardAoConfig(
  config: GtaoKernelFeatureOptions,
): NonNullable<KernelStandardPipelineFrame['forwardAoConfig']> {
  return {
    radius: config.radius ?? 0.65,
    intensity: config.intensity ?? 1.25,
    thickness: config.thickness ?? 1.5,
    method: 'gtao',
  };
}

function applyGtaoRuntimeParams(
  liveConfig: { -readonly [K in keyof GtaoKernelFeatureOptions]: GtaoKernelFeatureOptions[K] },
  params: GtaoRuntimeParams,
): void {
  if (params.radius !== undefined) liveConfig.radius = params.radius;
  if (params.thickness !== undefined) liveConfig.thickness = params.thickness;
  if (params.intensity !== undefined) liveConfig.intensity = params.intensity;
  if (params.strength !== undefined) liveConfig.strength = params.strength;
  if (params.temporalBlend !== undefined) liveConfig.temporalBlend = params.temporalBlend;
  if (params.spatialFilter !== undefined) liveConfig.spatialFilter = params.spatialFilter;
  if (params.sliceCount !== undefined) liveConfig.sliceCount = params.sliceCount;
  if (params.stepsPerSide !== undefined) liveConfig.stepsPerSide = params.stepsPerSide;
  if (params.useGBufferNormal !== undefined) liveConfig.useGBufferNormal = params.useGBufferNormal;
}

function installUnifiedDeferredGtaoBridge(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
  ensureHzbShaders: () => Result<KernelDepthPyramidShaders, KernelError>,
  liveConfig: GtaoKernelFeatureOptions,
  deferredAo: KernelGraphTextureHandle,
  sourceDepth: KernelGraphTextureHandle,
  normalPacked: KernelGraphTextureHandle,
  hdrpAoShaders: KernelHdrpAoShaders,
): Result<void, KernelError> {
  const supportsCompute = liveConfig.supportsCompute ?? false;
  const extent = targets.sceneExtent;
  const width = extent?.width ?? 64;
  const height = extent?.height ?? 64;
  const existingHzbTex = targets.extras?.[SHARED_VIEW_HZB_EXTRA_KEY];
  let hzb: KernelDepthPyramidGraphOutput;
  if (existingHzbTex !== undefined) {
    const plan =
      readKernelDepthPyramidPlan(targets) ??
      buildKernelDepthPyramidPlan(width, height, {
        paddedView: true,
        mipLevelLimit: standardAoHzbLevels({ renderPath: 'deferred', aoMethod: 'gtao' }),
      });
    const levelViews = plan.levels.map((l) =>
      builder.view(existingHzbTex, { baseMipLevel: l.level, mipLevelCount: 1 }),
    );
    hzb = {
      texture: existingHzbTex,
      pyramidView: builder.view(existingHzbTex, {
        baseMipLevel: 0,
        mipLevelCount: plan.mipLevelCount,
      }),
      levelViews,
      plan,
      reduction: 'furthest',
      execution: supportsCompute ? 'compute' : 'fragment',
    };
  } else {
    const hzbShadersRes = ensureHzbShaders();
    if (!hzbShadersRes.ok) return hzbShadersRes;
    const hzbRes = addKernelDepthPyramidPasses(builder, {
      label: SHARED_VIEW_HZB_EXTRA_KEY,
      depth: sourceDepth,
      width,
      height,
      paddedView: true,
      mipLevelLimit: standardAoHzbLevels({ renderPath: 'deferred', aoMethod: 'gtao' }),
      supportsCompute,
      shaders: hzbShadersRes.value,
      targets: targets as MutableKernelPipelineTargets,
    });
    if (!hzbRes.ok) return hzbRes;
    hzb = hzbRes.value;
    targets.setExtra?.(SHARED_VIEW_HZB_EXTRA_KEY, hzb.texture);
  }

  const sceneTemporal =
    targets.extras?.deferredGbufTemporal ??
    targets.extras?.deferredTemporal ??
    targets.extras?.sceneTemporal ??
    targets.extras?.sceneVelocity;
  const gtaoRes = addKernelDeferredGtaoPasses(builder, {
    mainDepth: sourceDepth,
    normalPacked,
    sceneTemporal,
    destination: deferredAo,
    hzb,
    width,
    height,
    compactGbuffer: liveConfig.compactGbuffer,
    spatialFilter: liveConfig.spatialFilter,
    temporalFilter: (liveConfig.temporalBlend ?? 0.25) > 0 && liveConfig.historyPool !== undefined,
    downsample: (liveConfig.scale ?? 1) <= 0.55,
    useNormals: liveConfig.useGBufferNormal !== false,
    useCompute: supportsCompute,
    historyPool: liveConfig.historyPool,
    shaders: hdrpAoShaders,
  });
  if (!gtaoRes.ok) return gtaoRes;
  targets.setExtra?.('deferredAoWritten', deferredAo);
  return ok(undefined);
}

/**
 * Creates a GTAO `KernelRenderFeature` bridging into unified pre-lighting / pre-opaque HDRP GTAO.
 * Post-transparent (`stage: 'before-post' | 'after-transparent' | 'post'`) and `'bridge'` modes
 * are retired into a zero-pass config carrier (`E-P0-6`); when unified HDRP GTAO or Forward Screen
 * AO already owns AO, installation is a clean no-op.
 */
export function createGtaoKernelFeature(
  assets: KernelAssetApi,
  options: GtaoKernelFeatureOptions = {},
): Result<GtaoKernelFeatureHandle, KernelError> {
  const prefix = options.name ?? 'kernel.gtao';
  const stage = options.stage ?? 'after-opaque';
  const retiredPostTransparent =
    options.mode === 'bridge' || isRetiredPostTransparentStage(options.stage);
  const liveConfig: {
    -readonly [K in keyof GtaoKernelFeatureOptions]: GtaoKernelFeatureOptions[K];
  } = {
    ...options,
  };

  if (retiredPostTransparent) {
    const bridgeFeature: KernelRenderFeature<KernelStandardPipelineFrame> & {
      readonly isZeroPassBridge: true;
    } = {
      name: prefix,
      stage,
      enabled: options.enabled ?? true,
      samplesSceneColorOnly: true,
      isZeroPassBridge: true,
      install() {
        // Post-transparent hand-written GTAO is retired (`E-P0-6`): unified pre-lighting /
        // pre-opaque HDRP GTAO consumes `toHdrpDeferredAoConfig()` / `toForwardAoConfig()`.
        return ok(undefined);
      },
    };
    return ok({
      feature: bridgeFeature,
      isRetiredPostTransparent: true,
      setParams(params) {
        applyGtaoRuntimeParams(liveConfig, params);
      },
      setConfig(next: GtaoDynamicConfig) {
        Object.assign(liveConfig, next);
      },
      toHdrpDeferredAoConfig: () => toHdrpDeferredAoConfig(liveConfig),
      toForwardAoConfig: () => toForwardAoConfig(liveConfig),
      dispose() {
        // Bridge mode allocates zero GPU resources.
      },
    });
  }

  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const gpuRes = createGtaoGpuResources(
    assets,
    GTAO_VISIBILITY_FORMAT,
    hdrFormat,
    options.supportsMsaaDepth !== false,
  );
  if (!gpuRes.ok) return gpuRes;
  const resources = gpuRes.value;
  let ownedHzbShaders: KernelDepthPyramidShaders | undefined;
  const ensureHzbShaders = (): Result<KernelDepthPyramidShaders, KernelError> => {
    if (liveConfig.hzbShaders !== undefined) return ok(liveConfig.hzbShaders);
    if (ownedHzbShaders !== undefined) return ok(ownedHzbShaders);
    const created = createKernelDepthPyramidShaders(
      assets,
      liveConfig.supportsCompute ?? false,
      liveConfig.supportsCompute ?? false,
      liveConfig.supportsMsaaDepth !== false,
    );
    if (!created.ok) return created;
    ownedHzbShaders = created.value;
    return created;
  };
  const applyUboF32 = new Float32Array(20); // inv_proj(16) + params(4) = 80 bytes
  const applyUboBytes = new Uint8Array(applyUboF32.buffer);

  const resolveGtaoEffectiveScale = (
    sceneScaleInput: number | undefined,
  ): {
    readonly sceneScale: number;
    readonly aoScale: number;
    readonly gtaoConfig: GtaoKernelFeatureOptions;
  } => {
    const sceneScale =
      sceneScaleInput !== undefined && sceneScaleInput < 0.999
        ? Math.max(0.5, Math.min(1, sceneScaleInput))
        : 1;
    const aoScale = (liveConfig.scale ?? 1) * sceneScale;
    const gtaoConfig = sceneScale < 0.999 ? { ...liveConfig, scale: aoScale } : liveConfig;
    return { sceneScale, aoScale, gtaoConfig };
  };

  const installGtaoApplyPass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
    colorIn: KernelGraphTextureHandle,
    aoOut: KernelGraphTextureHandle,
    rawAoForApply: KernelGraphTextureHandle,
    depthView: KernelGraphTextureRef,
    opaqueDepth: KernelGraphTextureHandle | undefined,
    sceneScale: number,
  ): Result<void, KernelError> => {
    const colorOutRes = builder.createTexture(`${prefix}.lit`, {
      format: hdrFormat,
      ...(sceneScale < 0.999 ? { scale: sceneScale } : {}),
    });
    if (!colorOutRes.ok) return colorOutRes;

    const gbufDiffuse = targets.extras?.gbufDiffuse;
    const diffuseForApply = gbufDiffuse ?? colorIn;
    const applyReads: KernelGraphTextureRef[] = [colorIn, aoOut, rawAoForApply, depthView];
    if (gbufDiffuse !== undefined) applyReads.push(gbufDiffuse);
    let applyBg = 0;
    const applyPass = builder.addRasterPass(`${prefix}.apply`, {
      reads: applyReads,
      colorAttachments: [
        {
          target: colorOutRes.value,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
      prepare: (frame, res) => {
        invertProjectionMat4(frame.camera.proj, applyUboF32);
        applyUboF32[16] =
          frame.camera.skipAmbientOcclusion === true ? 0 : (liveConfig.strength ?? 1.0);
        applyUboF32[17] = liveConfig.depthSensitivity ?? 12.0;
        applyUboF32[18] = liveConfig.multiBounce !== false ? 1 : 0;
        applyUboF32[19] = gbufDiffuse !== undefined ? 1 : 0;
        const uboSlice = res.writeUniform(applyUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
        res.bindTexture(b, 1, colorIn);
        res.bindTexture(b, 2, aoOut);
        res.bindTexture(b, 3, rawAoForApply);
        res.bindTexture(b, 4, depthView);
        res.bindTexture(b, 5, diffuseForApply);
        applyBg = b.finish();
      },
      encode: (pass, frame) => {
        const shader =
          opaqueDepth === undefined && frame.sampleCount === 4 && frame.supportsScene4Bgl
            ? resources.applyMsaaShader
            : resources.applyShader;
        pass.drawFullscreen(shader, applyBg as BindingSetId);
      },
    });
    if (!applyPass.ok) return applyPass;

    targets.setCurrentColor?.(colorOutRes.value);
    return ok(undefined);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage,
    ...(stage === 'after-opaque'
      ? {
          after: ['kernel.projected-decals'],
          before: ['kernel.ssr', 'kernel.opaque-fog', 'kernel.volumetric-cloud'],
        }
      : {}),
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (isUnifiedAoAlreadyOwned(targets.extras)) {
        return ok(undefined);
      }
      const opaqueDepth =
        targets.extras?.['opaque-depth'] ?? targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const sourceDepth = opaqueDepth ?? targets.sceneDepth;
      if (sourceDepth === undefined) {
        return ok(undefined);
      }
      const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
      const { sceneScale, aoScale, gtaoConfig } = resolveGtaoEffectiveScale(targets.sceneScale);
      const isMsaaDepth = (frame: KernelStandardPipelineFrame) =>
        opaqueDepth === undefined && frame.sampleCount === 4 && frame.supportsScene4Bgl;

      const deferredAo = targets.extras?.deferredAo;
      if (deferredAo !== undefined) {
        const packedNormal = targets.extras?.deferredGbufNormalPacked;
        if (options.hdrpAoShaders !== undefined && packedNormal !== undefined) {
          return installUnifiedDeferredGtaoBridge(
            builder,
            targets,
            ensureHzbShaders,
            liveConfig,
            deferredAo,
            sourceDepth,
            packedNormal,
            options.hdrpAoShaders,
          );
        }
        const gtaoRes = installGtaoPasses<KernelStandardPipelineFrame>(builder, {
          prefix,
          depthView,
          normalTexture: targets.extras?.gbufNormal,
          fallbackTexture: targets.sceneColor,
          destination: deferredAo,
          resources,
          config: gtaoConfig,
          getProjection: (frame) => frame.camera.proj,
          getView: (frame) => frame.camera.view,
          getScreenSize: (frame) => [frame.width, frame.height],
          isMsaaDepth,
          isTemporalJitterActive: (frame) => frame.camera.jitterNdc !== undefined,
          historyPool: options.historyPool,
          historyKey: `${prefix}.history`,
        });
        if (!gtaoRes.ok) return gtaoRes;
        targets.setExtra?.('deferredAoWritten', deferredAo);
        return ok(undefined);
      }

      if (options.mode === 'hdrp-prelighting') {
        return ok(undefined);
      }

      const aoOutRes = builder.createTexture(`${prefix}.ao`, {
        format: GTAO_VISIBILITY_FORMAT,
        ...(aoScale < 0.999 ? { scale: aoScale } : {}),
      });
      if (!aoOutRes.ok) return aoOutRes;

      const colorIn = targets.currentColor ?? targets.sceneColor;
      let rawAoHandle: KernelGraphTextureHandle | undefined;
      const gtaoRes = installGtaoPasses<KernelStandardPipelineFrame>(builder, {
        prefix,
        depthView,
        normalTexture: targets.extras?.gbufNormal,
        fallbackTexture: colorIn,
        destination: aoOutRes.value,
        resources,
        config: gtaoConfig,
        getProjection: (frame) => frame.camera.proj,
        getView: (frame) => frame.camera.view,
        getScreenSize: (frame) => [frame.width, frame.height],
        isMsaaDepth,
        isTemporalJitterActive: (frame) => frame.camera.jitterNdc !== undefined,
        historyPool: options.historyPool,
        historyKey: `${prefix}.history`,
        onRawAo: (h) => {
          rawAoHandle = h;
        },
      });
      if (!gtaoRes.ok) return gtaoRes;
      const rawAoForApply = rawAoHandle ?? aoOutRes.value;

      return installGtaoApplyPass(
        builder,
        targets,
        colorIn,
        aoOutRes.value,
        rawAoForApply,
        depthView,
        opaqueDepth,
        sceneScale,
      );
    },
  };

  return ok({
    feature,
    isRetiredPostTransparent: false,
    setParams(params) {
      applyGtaoRuntimeParams(liveConfig, params);
    },
    setConfig(next: GtaoDynamicConfig) {
      Object.assign(liveConfig, next);
    },
    toHdrpDeferredAoConfig: () => toHdrpDeferredAoConfig(liveConfig),
    toForwardAoConfig: () => toForwardAoConfig(liveConfig),
    dispose() {
      if (ownedHzbShaders !== undefined) {
        destroyKernelDepthPyramidShaders(assets, ownedHzbShaders);
        ownedHzbShaders = undefined;
      }
      resources.dispose();
    },
  });
}
