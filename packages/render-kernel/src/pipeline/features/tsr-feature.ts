// Temporal Super Resolution (TSR) KernelRenderFeature for `@forgeax/engine-render-kernel`.
// Ported from ForgeaX Direct-RHI TSR (`packages/shader/src/tsr-reconstruct-common.wgsl` &
// `packages/render/src/temporal/view.ts`):
//   - Prime-period Halton(2, 3) subpixel jitter (`11` @ 100%, up to `37` @ 50%)
//   - Pass 1 (Compute @ render res): Closest-depth 3x3 velocity dilation + camera reprojection
//   - Pass 2 (Compute @ full output res): 5-tap Stubbe Catmull-Rom history + 5-tap PLUS_MOVE_FAR
//     jitter-aware upscaling + Karis HDR weighting + YCoCg variance/disocclusion rejection +
//     quantized 16-sample stability accumulation into full-res TemporalHistoryPool.

import type { KernelOwnedAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, TEXTURE_FORMAT_RGBA16_FLOAT } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../../graph/temporal-history.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, SamplerId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from '../types.js';

const FIRST_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61] as const;

export function tsrHalton(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = Math.max(1, index | 0);
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

/** Matches `packages/render/src/temporal/view.ts::temporalJitterSampleCount('tsr', scale)`. */
export function tsrJitterSampleCount(renderScale: number): number {
  const frac = Math.max(0.5, Math.min(1.0, renderScale));
  const target = Math.round(8 * Math.max(1, 1 / (frac * frac)));
  for (const p of FIRST_PRIMES) {
    if (p >= target) return p;
  }
  return 61;
}

/** Computes Halton(2, 3) subpixel jitter in input pixels `[-0.5, +0.5]` and NDC `[-1/W, +1/W]`. */
export function computeTsrJitter(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
  outNdc: [number, number],
  outPixels?: [number, number],
): void {
  const period = tsrJitterSampleCount(renderScale);
  const sampleIdx = (frameIndex % period) + 1;
  const jxPx = tsrHalton(sampleIdx, 2) - 0.5;
  const jyPx = tsrHalton(sampleIdx, 3) - 0.5;
  if (outPixels !== undefined) {
    outPixels[0] = jxPx;
    outPixels[1] = jyPx;
  }
  // WebGPU NDC: +X right, +Y up (inverse of pixel +Y down)
  outNdc[0] = (jxPx * 2) / Math.max(1, renderWidth);
  outNdc[1] = (-jyPx * 2) / Math.max(1, renderHeight);
}

/**
 * Applies subpixel Halton(2,3) jitter to a camera's projection & viewProj matrices in-place
 * (preserving `unjitteredViewProj` and `jitterNdc` for TSR & Lumen HWRT reprojection).
 */
export function applyTsrJitterToCamera(
  camera: KernelStandardCameraInput,
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
): KernelStandardCameraInput {
  const ndc: [number, number] = [0, 0];
  computeTsrJitter(frameIndex, renderWidth, renderHeight, renderScale, ndc);
  const unjitteredVp = new Float32Array(camera.viewProj);
  const jitteredVp = new Float32Array(camera.viewProj);
  // Pre-multiplying clip space by a 2D translation T(jx, jy):
  //   clip'.x = clip.x + jx * clip.w,  clip'.y = clip.y + jy * clip.w
  // In column-major mat4, row 0 gets +jx * row 3, row 1 gets +jy * row 3.
  const jx = ndc[0];
  const jy = ndc[1];
  for (let col = 0; col < 4; col++) {
    const base = col * 4;
    const wRow = jitteredVp[base + 3] ?? 0;
    jitteredVp[base] = (jitteredVp[base] ?? 0) + jx * wRow;
    jitteredVp[base + 1] = (jitteredVp[base + 1] ?? 0) + jy * wRow;
  }
  let jitteredProj = camera.proj;
  if (camera.proj !== undefined && camera.proj.length >= 16) {
    jitteredProj = new Float32Array(camera.proj);
    // Use the same clip'.xy = clip.xy + jNdc * clip.w row-3 transform as jitteredVp so
    // right-handed perspective (proj[11] = -1) and ortho (proj[15] = 1) get the exact same sign.
    for (let col = 0; col < 4; col++) {
      const base = col * 4;
      const wRow = jitteredProj[base + 3] ?? 0;
      jitteredProj[base] = (jitteredProj[base] ?? 0) + jx * wRow;
      jitteredProj[base + 1] = (jitteredProj[base + 1] ?? 0) + jy * wRow;
    }
  }
  return {
    ...camera,
    viewProj: jitteredVp,
    ...(jitteredProj === undefined ? {} : { proj: jitteredProj }),
    unjitteredViewProj: unjitteredVp,
    jitterNdc: ndc,
  };
}

const TSR_UNIFORMS_WGSL = /* wgsl */ `
struct TsrUniforms {
  inv_curr_vp: mat4x4<f32>,    // 0..64   (unjittered inverse VP)
  prev_vp: mat4x4<f32>,        // 64..128 (previous frame unjittered VP)
  input_output: vec4<f32>,     // 128..144: xy = inputSize, zw = outputSize
  jitter_scale: vec4<f32>,     // 144..160: xy = jitterUv (px / inputSize), z = inputToOutputScale, w = historyValid
  params: vec4<f32>,           // 160..176: x = historySamples (16), y = varianceGamma (1.35), z = sharpness (0.18), w = exposureHint
  curr_cam_pos: vec4<f32>,     // 176..192: xyz = current camera world pos, w = unused
  prev_cam_pos: vec4<f32>,     // 192..208: xyz = previous camera world pos, w = unused
};
`;

const WGSL_TSR_DILATE = /* wgsl */ `
${TSR_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> u_tsr: TsrUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_prev_dilated: texture_2d<f32>;
@group(0) @binding(3) var dilated_out: texture_storage_2d<rgba16float, write>;

fn reconstruct_world(uv: vec2<f32>, d: f32, inv_vp: mat4x4<f32>) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, d, 1.0);
  let wp = inv_vp * ndc;
  return wp.xyz / max(abs(wp.w), 1e-5) * select(-1.0, 1.0, wp.w >= 0.0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(dilated_out));
  if (i32(gid.x) >= dims.x || i32(gid.y) >= dims.y) {
    return;
  }
  let p = vec2<i32>(gid.xy);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));

  // UE 5.8.1 TSRDepthVelocityAnalysis.ush:283-329 + TSRDilateVelocity.usf:229-247:
  // Signed closest-depth dilation (Standard-Z: smaller depth is closer) ONLY across real depth
  // discontinuities, while keeping center_d undilated for depth history & disocclusion tests!
  let center_d = textureLoad(t_depth, clamp(p, vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  var best_d = center_d;
  let d_l = textureLoad(t_depth, clamp(p + vec2<i32>(-1, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d_r = textureLoad(t_depth, clamp(p + vec2<i32>(1, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d_u = textureLoad(t_depth, clamp(p + vec2<i32>(0, -1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d_dn = textureLoad(t_depth, clamp(p + vec2<i32>(0, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let edge_eps = max(0.002 * max(1.0 - center_d, 0.02), 1e-4);
  let edge_h = (center_d - (d_l + d_r) * 0.5) > max(abs(d_r - d_l) * 0.25, edge_eps);
  let edge_v = (center_d - (d_u + d_dn) * 0.5) > max(abs(d_dn - d_u) * 0.25, edge_eps);
  if (edge_h || edge_v) {
    let offsets = array<vec2<i32>, 8>(
      vec2<i32>(1, 0), vec2<i32>(-1, 0),
      vec2<i32>(0, 1), vec2<i32>(0, -1),
      vec2<i32>(1, 1), vec2<i32>(-1, -1),
      vec2<i32>(1, -1), vec2<i32>(-1, 1),
    );
    for (var i = 0u; i < 8u; i = i + 1u) {
      let sp = clamp(p + offsets[i], vec2<i32>(0), d_dims - vec2<i32>(1));
      best_d = min(best_d, textureLoad(t_depth, sp, 0));
    }
  }

  // UE 5.8.1 TSRDepthVelocityAnalysis.ush:146-147 + TSRDecimateHistory.usf:
  // Store UNDILATED center camera distance in .z and test disocclusion against center_d so
  // moving foreground silhouettes (e.g. thin spears against sky) never fatten or ghost background!
  let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let unjit_uv = uv - u_tsr.jitter_scale.xy;
  var vel = vec2<f32>(0.0);
  var disocc = 0.0;
  var cam_dist = 0.0;

  if (center_d < 0.99999) {
    let center_wp = reconstruct_world(unjit_uv, center_d, u_tsr.inv_curr_vp);
    cam_dist = length(center_wp - u_tsr.curr_cam_pos.xyz);
    if (u_tsr.jitter_scale.w > 0.5) {
      let prev_cclip = u_tsr.prev_vp * vec4<f32>(center_wp, 1.0);
      if (prev_cclip.w > 1e-4) {
        let prev_cndc = prev_cclip.xyz / prev_cclip.w;
        let prev_cuv = vec2<f32>(prev_cndc.x * 0.5 + 0.5, 0.5 - prev_cndc.y * 0.5);
        vel = prev_cuv - unjit_uv;
        if (prev_cuv.x < 0.0 || prev_cuv.x > 1.0 || prev_cuv.y < 0.0 || prev_cuv.y > 1.0) {
          disocc = 1.0;
        } else {
          let prev_jit_uv = vec2<f32>(u_tsr.curr_cam_pos.w, u_tsr.prev_cam_pos.w);
          let pd_dims = vec2<i32>(textureDimensions(t_prev_dilated, 0));
          let prev_pos = (prev_cuv + prev_jit_uv) * vec2<f32>(pd_dims) - vec2<f32>(0.5);
          let pbase = vec2<i32>(floor(prev_pos));
          let expected_prev_dist = length(center_wp - u_tsr.prev_cam_pos.xyz);
          let motion_px = length(vel * u_tsr.input_output.xy);
          if (motion_px > 0.25) {
            var best_rel_d = 1e9;
            for (var hy = 0; hy <= 1; hy = hy + 1) {
              for (var hx = 0; hx <= 1; hx = hx + 1) {
                let pp = clamp(pbase + vec2<i32>(hx, hy), vec2<i32>(0), pd_dims - vec2<i32>(1));
                let prev_dist = textureLoad(t_prev_dilated, pp, 0).z;
                if (prev_dist > 1e-3) {
                  let rd = abs(prev_dist - expected_prev_dist) / max(expected_prev_dist, 0.5);
                  best_rel_d = min(best_rel_d, rd);
                }
              }
            }
            if (best_rel_d > 1e8) {
              disocc = 1.0;
            } else if (best_rel_d > 0.05) {
              disocc = clamp((best_rel_d - 0.05) * 12.0, 0.0, 1.0);
            }
          }
        }
      } else {
        disocc = 1.0;
      }
      // Apply closest-depth dilated velocity on continuous foreground silhouette edges only.
      if (best_d < center_d && disocc < 0.25) {
        let dil_wp = reconstruct_world(unjit_uv, best_d, u_tsr.inv_curr_vp);
        let prev_dclip = u_tsr.prev_vp * vec4<f32>(dil_wp, 1.0);
        if (prev_dclip.w > 1e-4) {
          let prev_dndc = prev_dclip.xyz / prev_dclip.w;
          let prev_duv = vec2<f32>(prev_dndc.x * 0.5 + 0.5, 0.5 - prev_dndc.y * 0.5);
          vel = prev_duv - unjit_uv;
        }
      }
    }
  } else if (u_tsr.jitter_scale.w > 0.5) {
    // UE 5.8.1 TSRDepthVelocityAnalysis.ush: sky pixels reproject via far-plane rotation velocity
    // and mark disocclusion whenever a foreground occluder (prev_dist > 0) previously covered sky.
    let wp_sky = reconstruct_world(unjit_uv, 0.99995, u_tsr.inv_curr_vp);
    let prev_clip = u_tsr.prev_vp * vec4<f32>(wp_sky, 1.0);
    if (prev_clip.w > 1e-4) {
      let prev_ndc = prev_clip.xyz / prev_clip.w;
      let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
      vel = prev_uv - unjit_uv;
      if (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0) {
        disocc = 1.0;
      } else {
        let prev_jit_uv = vec2<f32>(u_tsr.curr_cam_pos.w, u_tsr.prev_cam_pos.w);
        let pd_dims = vec2<i32>(textureDimensions(t_prev_dilated, 0));
        let prev_pos = (prev_uv + prev_jit_uv) * vec2<f32>(pd_dims) - vec2<f32>(0.5);
        let pbase = vec2<i32>(floor(prev_pos));
        var had_fg = false;
        for (var hy = 0; hy <= 1; hy = hy + 1) {
          for (var hx = 0; hx <= 1; hx = hx + 1) {
            let pp = clamp(pbase + vec2<i32>(hx, hy), vec2<i32>(0), pd_dims - vec2<i32>(1));
            if (textureLoad(t_prev_dilated, pp, 0).z > 1e-3) {
              had_fg = true;
            }
          }
        }
        if (had_fg) {
          disocc = 1.0;
        }
      }
    } else {
      disocc = 1.0;
    }
  }
  textureStore(dilated_out, p, vec4<f32>(vel, cam_dist, disocc));
}
`;

const WGSL_TSR_RECONSTRUCT = /* wgsl */ `
${TSR_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> u_tsr: TsrUniforms;
@group(0) @binding(1) var t_curr: texture_2d<f32>;
@group(0) @binding(2) var t_dilated: texture_2d<f32>;
@group(0) @binding(3) var t_hist_color: texture_2d<f32>;
@group(0) @binding(4) var t_hist_stab: texture_2d<f32>;
@group(0) @binding(5) var s_lin: sampler;
@group(0) @binding(6) var out_color: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var out_stab: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(8) var<storage, read> u_eye_adapt: array<vec4<f32>>;

// UE 5.8.1 TSRColorSpace.ush:53, 195 HdrWeight4
fn karis_weight(c: vec3<f32>, exposure_hint: f32) -> f32 {
  let l = (2.0 * c.g + c.r + c.b) * exposure_hint;
  return max(1e-4, 1.0 / (l + 4.0));
}

// UE 5.8.1 TSRColorSpace.ush:10-159 LinearToSMCS = (c / (c + 0.17))^2
fn linear_to_smcs(c: vec3<f32>, exposure_hint: f32) -> vec3<f32> {
  let e = max(c * exposure_hint, vec3<f32>(0.0));
  let g = e / (e + vec3<f32>(0.17));
  return g * g;
}

// 5-tap optimized Stubbe Catmull-Rom history filter (UE 5.8.1 TSRUpdateHistory.usf:1036-1057):
// preserves Catmull-Rom sharpness and only falls back to center tap on negative overshoot / NaN.
fn sample_catmull5(tex: texture_2d<f32>, uv: vec2<f32>, tex_size: vec2<f32>) -> vec3<f32> {
  let inv_size = 1.0 / max(tex_size, vec2<f32>(1.0));
  let sample_pos = uv * tex_size;
  let tc1 = floor(sample_pos - 0.5) + 0.5;
  let f = sample_pos - tc1;
  let f2 = f * f;
  let f3 = f2 * f;

  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + 1.0;
  let w3 = 0.5 * (f3 - f2);
  let w2 = 1.0 - w0 - w1 - w3;

  let w12 = w1 + w2;
  let tc0 = (tc1 - 1.0) * inv_size;
  let tc3 = (tc1 + 2.0) * inv_size;
  let tc12 = (tc1 + w2 / max(w12, vec2<f32>(1e-4))) * inv_size;

  let c0 = max(textureSampleLevel(tex, s_lin, vec2<f32>(tc12.x, tc0.y), 0.0).rgb, vec3<f32>(0.0));
  let c1 = max(textureSampleLevel(tex, s_lin, vec2<f32>(tc0.x, tc12.y), 0.0).rgb, vec3<f32>(0.0));
  let c2 = max(textureSampleLevel(tex, s_lin, vec2<f32>(tc12.x, tc12.y), 0.0).rgb, vec3<f32>(0.0));
  let c3 = max(textureSampleLevel(tex, s_lin, vec2<f32>(tc3.x, tc12.y), 0.0).rgb, vec3<f32>(0.0));
  let c4 = max(textureSampleLevel(tex, s_lin, vec2<f32>(tc12.x, tc3.y), 0.0).rgb, vec3<f32>(0.0));

  let s0 = w12.x * w0.y;
  let s1 = w0.x * w12.y;
  let s2 = w12.x * w12.y;
  let s3 = w3.x * w12.y;
  let s4 = w12.x * w3.y;
  let sum_w = s0 + s1 + s2 + s3 + s4;
  let res = (c0 * s0 + c1 * s1 + c2 * s2 + c3 * s3 + c4 * s4) / max(sum_w, 1e-4);
  let has_neg = res.r < 0.0 || res.g < 0.0 || res.b < 0.0 || !(res.r == res.r);
  return select(min(res, vec3<f32>(64512.0)), c2, has_neg);
}

// Polynomial upscaling kernel weight matching UE 5.8.1 TSRKernels.ush:438 ComputeSampleWeigth
fn tsr_sample_weight(kernel_u: f32, d: vec2<f32>, min_contrib: f32) -> f32 {
  let x2 = clamp(kernel_u * kernel_u * dot(d, d), 0.0, 1.0);
  return clamp((0.9 * x2 - 1.9) * x2 + 1.0 + min_contrib, 0.0, 1.0);
}

@compute @workgroup_size(16, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_color));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let in_dims = vec2<i32>(textureDimensions(t_curr, 0));
  let in_size = max(vec2<f32>(in_dims), vec2<f32>(1.0));
  let out_size = max(vec2<f32>(out_dims), vec2<f32>(1.0));
  let out_uv = (vec2<f32>(gid.xy) + vec2<f32>(0.5)) / out_size;
  // UE 5.8.1 TSRRejectShading.usf:683 + TSRColorSpace.ush: evaluate SMCS and Karis weights at
  // display-referred exposure using the GPU EyeAdaptationBuffer (falling back to camera exposure).
  let eye_state = u_eye_adapt[0];
  let eye_exp = select(
    u_tsr.params.w,
    eye_state.x,
    eye_state.y > 0.5 && eye_state.x > 0.0 && eye_state.x == eye_state.x,
  );
  let exp_hint = clamp(eye_exp, 0.25, 64.0);

  // Jitter-compensated input position for super-resolution sample kernel
  let unjittered_in_pos = (out_uv + u_tsr.jitter_scale.xy) * in_size;
  let base_px = clamp(vec2<i32>(floor(unjittered_in_pos)), vec2<i32>(0), in_dims - vec2<i32>(1));
  let input_to_hist = clamp(u_tsr.jitter_scale.z, 1.0, 2.0);
  // UE 5.8.1 TSRUpdateHistory.usf:1107-1164: distance from input pixel center K to jittered output O.
  let d_ko = clamp(unjittered_in_pos - (vec2<f32>(base_px) + vec2<f32>(0.5)), vec2<f32>(-0.5), vec2<f32>(0.5));

  // Cache 3x3 neighborhood once for SMCS box, 5-tap linear min/max, and adaptive input kernel
  // (UE 5.8.1 TSRUpdateHistory.usf:1158-1236: KernelInputToHistoryFactor adapts from soft AA on
  // disoccluded/off-screen pixels to tight InputToHistoryFactor when refining history).
  var raw_rgb: array<vec3<f32>, 9>;
  var raw_d: array<vec2<f32>, 9>;
  var input_min = vec3<f32>(64512.0);
  var input_max = vec3<f32>(0.0);
  var smcs_min = vec3<f32>(1.0);
  var smcs_max = vec3<f32>(0.0);
  var smcs_blur = vec3<f32>(0.0);
  var center_a = 1.0;

  var idx = 0;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    let by = select(0.25, 0.5, dy == 0);
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let bx = select(0.25, 0.5, dx == 0);
      let sp = clamp(base_px + vec2<i32>(dx, dy), vec2<i32>(0), in_dims - vec2<i32>(1));
      let s_rgba = textureLoad(t_curr, sp, 0);
      let s_rgb = min(max(s_rgba.rgb, vec3<f32>(0.0)), vec3<f32>(64512.0));
      raw_rgb[idx] = s_rgb;
      raw_d[idx] = (vec2<f32>(sp) + vec2<f32>(0.5)) - unjittered_in_pos;
      if (dx == 0 && dy == 0) {
        center_a = s_rgba.a;
      }
      let s_smcs = linear_to_smcs(s_rgb, exp_hint);
      smcs_min = min(smcs_min, s_smcs);
      smcs_max = max(smcs_max, s_smcs);
      smcs_blur += s_smcs * (bx * by);

      if (dx == 0 || dy == 0) {
        input_min = min(input_min, s_rgb);
        input_max = max(input_max, s_rgb);
      }
      idx = idx + 1;
    }
  }

  let curr_smcs_luma = dot(linear_to_smcs(raw_rgb[4], exp_hint), vec3<f32>(0.299, 0.587, 0.114));
  if (u_tsr.jitter_scale.w < 0.5) {
    var f_sum = vec3<f32>(0.0);
    var f_w = 0.0;
    for (var i = 0; i < 9; i = i + 1) {
      let kw = tsr_sample_weight(0.85, raw_d[i], 0.005) * karis_weight(raw_rgb[i], exp_hint);
      f_sum += raw_rgb[i] * kw;
      f_w += kw;
    }
    let init_rgb = select(raw_rgb[4], f_sum / max(f_w, 1e-5), f_w > 1e-5);
    textureStore(out_color, vec2<i32>(gid.xy), vec4<f32>(init_rgb, center_a));
    textureStore(out_stab, vec2<i32>(gid.xy), vec4<f32>(1.0 / 16.0, curr_smcs_luma, 0.5, 0.0));
    return;
  }

  // UE 5.8.1 TSRUpdateHistory.usf:781, 816-835: point-fetch dilated velocity + depth-continuous
  // sub-texel velocity Jacobian (d_ko * dVel/dPx) so upscaled curved surfaces never staircase,
  // while computing VelocityEdge (InputUncertainty) at silhouettes for TSRRejectShading.usf:863.
  let dil = textureLoad(t_dilated, base_px, 0);
  let dil_l = textureLoad(t_dilated, clamp(base_px + vec2<i32>(-1, 0), vec2<i32>(0), in_dims - vec2<i32>(1)), 0);
  let dil_r = textureLoad(t_dilated, clamp(base_px + vec2<i32>(1, 0), vec2<i32>(0), in_dims - vec2<i32>(1)), 0);
  let dil_u = textureLoad(t_dilated, clamp(base_px + vec2<i32>(0, -1), vec2<i32>(0), in_dims - vec2<i32>(1)), 0);
  let dil_dn = textureLoad(t_dilated, clamp(base_px + vec2<i32>(0, 1), vec2<i32>(0), in_dims - vec2<i32>(1)), 0);
  let d_thresh = max(dil.z * 0.05, 0.05);
  let ok_l = abs(dil_l.z - dil.z) < d_thresh && dil_l.w < 0.25;
  let ok_r = abs(dil_r.z - dil.z) < d_thresh && dil_r.w < 0.25;
  let ok_u = abs(dil_u.z - dil.z) < d_thresh && dil_u.w < 0.25;
  let ok_dn = abs(dil_dn.z - dil.z) < d_thresh && dil_dn.w < 0.25;
  let dv_dx = select(
    select(vec2<f32>(0.0), dil.xy - dil_l.xy, ok_l),
    dil_r.xy - dil.xy,
    d_ko.x >= 0.0 && ok_r,
  );
  let dv_dy = select(
    select(vec2<f32>(0.0), dil.xy - dil_u.xy, ok_u),
    dil_dn.xy - dil.xy,
    d_ko.y >= 0.0 && ok_dn,
  );
  let vel = dil.xy + dv_dx * d_ko.x + dv_dy * d_ko.y;
  let prev_uv = out_uv + vel;
  let disocc = dil.w;
  // UE 5.8.1 TSRRejectShading.usf:808, 863: InputUncertainty is VelocityEdge (parallax velocity
  // discontinuity across neighbors, NOT static depth edge — stays 1.0 on static silhouettes).
  let v_diff_px = max(
    max(length((dil_l.xy - dil.xy) * out_size), length((dil_r.xy - dil.xy) * out_size)),
    max(length((dil_u.xy - dil.xy) * out_size), length((dil_dn.xy - dil.xy) * out_size)),
  );
  let neigh_disocc = max(max(dil_l.w, dil_r.w), max(dil_u.w, dil_dn.w));
  let input_uncertainty =
    clamp(1.0 - max(v_diff_px - 0.25, 0.0) * 1.5, 0.0, 1.0) *
    select(1.0, 0.0, neigh_disocc > 0.1);

  if (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0 || disocc > 0.75) {
    var f_sum = vec3<f32>(0.0);
    var f_w = 0.0;
    for (var i = 0; i < 9; i = i + 1) {
      let kw = tsr_sample_weight(0.85, raw_d[i], 0.005) * karis_weight(raw_rgb[i], exp_hint);
      f_sum += raw_rgb[i] * kw;
      f_w += kw;
    }
    let disocc_rgb = select(raw_rgb[4], f_sum / max(f_w, 1e-5), f_w > 1e-5);
    textureStore(out_color, vec2<i32>(gid.xy), vec4<f32>(disocc_rgb, center_a));
    textureStore(out_stab, vec2<i32>(gid.xy), vec4<f32>(1.0 / 16.0, curr_smcs_luma, 0.5, 0.0));
    return;
  }

  let hist_raw = sample_catmull5(t_hist_color, prev_uv, out_size);
  let prev_meta = textureSampleLevel(t_hist_stab, s_lin, prev_uv, 0.0);
  let prev_stab = prev_meta.r;

  // UE 5.8.1 TSRShadingAnalysis.ush:262-496 (ComputeMoireError): track static subpixel oscillation
  // in out_stab.gba (PrevFlickeringLuma, PrevGradient, PrevTotalVariation); immediately zeroed on
  // moving pixels via b_is_static so moving ghosts are never relaxed.
  let motion_px = length(vel * out_size);
  let b_is_static = select(0.0, 1.0, motion_px < 0.25 && disocc < 0.1);
  let prev_moire_luma = prev_meta.g;
  let prev_grad = prev_meta.b * 2.0 - 1.0;
  let prev_tv = prev_meta.a * b_is_static;
  let luma_delta = curr_smcs_luma - prev_moire_luma;
  let curr_grad = clamp(luma_delta * 8.0, -1.0, 1.0);
  let sign_flip = select(0.0, 1.0, luma_delta * prev_grad < -1e-4);
  let next_tv = clamp(mix(prev_tv * 0.92, max(prev_tv, abs(luma_delta) * 2.5), sign_flip) * b_is_static, 0.0, 1.0);
  let moire_err = clamp(next_tv * b_is_static, 0.0, 0.65);

  // UE 5.8.1 TSRShadingAnalysis.ush:516-644 + TSRRejectShading.usf:863:
  // Compare 5-tap low-frequency history against local SMCS box +/- ClampError & MoireError.
  let inv_in = 1.0 / in_size;
  let h_c = linear_to_smcs(hist_raw, exp_hint);
  let h_l = linear_to_smcs(max(textureSampleLevel(t_hist_color, s_lin, prev_uv - vec2<f32>(inv_in.x, 0.0), 0.0).rgb, vec3<f32>(0.0)), exp_hint);
  let h_r = linear_to_smcs(max(textureSampleLevel(t_hist_color, s_lin, prev_uv + vec2<f32>(inv_in.x, 0.0), 0.0).rgb, vec3<f32>(0.0)), exp_hint);
  let h_u = linear_to_smcs(max(textureSampleLevel(t_hist_color, s_lin, prev_uv - vec2<f32>(0.0, inv_in.y), 0.0).rgb, vec3<f32>(0.0)), exp_hint);
  let h_d = linear_to_smcs(max(textureSampleLevel(t_hist_color, s_lin, prev_uv + vec2<f32>(0.0, inv_in.y), 0.0).rgb, vec3<f32>(0.0)), exp_hint);
  let hist_smcs_blur = h_c * 0.5 + (h_l + h_r + h_u + h_d) * 0.125;

  let q_err = vec3<f32>(1.0 / 255.0);
  let box_size = max(smcs_max - smcs_min, q_err);
  let clamp_err = max(q_err, box_size * 0.25) + q_err;
  let base_lf_min = smcs_min - clamp_err;
  let base_lf_max = smcs_max + clamp_err;
  // UE 5.8.1 TSRShadingAnalysis.ush:595-596: MoireError relaxes clamping box on static oscillating edges.
  let lf_min = min(base_lf_min, base_lf_max - vec3<f32>(moire_err));
  let lf_max = max(base_lf_max, base_lf_min + vec3<f32>(moire_err));
  let raw_clamped_energy = abs(clamp(hist_smcs_blur, lf_min, lf_max) - hist_smcs_blur);
  let lf_delta = max(abs(smcs_blur - hist_smcs_blur), max(box_size * 0.5 + q_err * 2.0, vec3<f32>(moire_err)));
  let raw_rej = clamp(vec3<f32>(1.0) - raw_clamped_energy / max(lf_delta, vec3<f32>(1e-4)), vec3<f32>(0.0), vec3<f32>(1.0));
  let lf_rejection = select(
    0.0,
    min(raw_rej.r, min(raw_rej.g, raw_rej.b)) * clamp(1.0 - disocc * 2.0, 0.0, 1.0),
    disocc < 0.5,
  );
  let disable_history_clamp = select(0.0, lf_rejection * input_uncertainty, disocc < 0.25);

  let clamped_linear = clamp(hist_raw, input_min, input_max);
  let w_clamped = karis_weight(clamped_linear, exp_hint) * (1.0 - disable_history_clamp);
  let w_unclamped = karis_weight(hist_raw, exp_hint) * disable_history_clamp;
  let final_hist = (clamped_linear * w_clamped + hist_raw * w_unclamped) / max(w_clamped + w_unclamped, 1e-5);

  // UE 5.8.1 TSRUpdateHistory.usf:1115-1174 + 1264-1305:
  // 1) LowFrequencyRejection drives MinRejectionBlendFactor, ClampedPrevHistoryValidity, and
  //    KernelInputToHistoryLerp (drops alignment kernel back to 1.0 on rejection so CurrentWeight
  //    is never 0 on disoccluded/moving pixels and rejected PrevWeight collapses cleanly to 0).
  // 2) After clamping & rejection, MaxValidity / MinValidityForStability stabilize moving edges.
  let max_samples = max(u_tsr.params.x, 4.0);
  let actual_histeresis = 1.0 / max_samples;
  let decrease_val_mult = clamp(1.0 - lf_rejection, 0.0, 1.0);
  let min_rej_blend = clamp(1.0 - lf_rejection, 0.0, 1.0);
  let coarse_align = tsr_sample_weight(1.0, d_ko, 0.0);
  let ideal_align = tsr_sample_weight(input_to_hist, d_ko, 0.0);
  let coarse_curr = coarse_align * actual_histeresis;
  let ideal_curr = ideal_align * actual_histeresis;

  let clamped_prev_val = min(prev_stab, 1.0 - 0.75 * decrease_val_mult) * select(1.0, 0.0, disocc > 0.25);
  let ref_histeresis = select(1.0, ideal_curr / max(clamped_prev_val + ideal_curr, 1e-5), clamped_prev_val + ideal_curr > 0.0);
  let prev_mult_rej = (1.0 - min_rej_blend) / max(min_rej_blend, 1e-4);
  let prev_mult_ref = (1.0 - ref_histeresis) / max(ref_histeresis, 1e-4);
  let coarse_rej_prev = min(coarse_curr * prev_mult_rej, 1.0);
  let coarse_ref_prev = min(coarse_curr * prev_mult_ref, 1.0);
  let is_refining = min(
    select(1.0, 0.0, coarse_rej_prev < coarse_ref_prev),
    clamp(clamped_prev_val * max_samples, 0.0, 1.0),
  );
  let kernel_lerp = select(0.0, clamp(lf_rejection * 16.0 - 13.0, 0.0, 1.0) * is_refining, disocc < 0.25);
  let kernel_u = mix(0.85, input_to_hist, kernel_lerp);
  var filtered_sum = vec3<f32>(0.0);
  var filtered_w = 0.0;
  for (var i = 0; i < 9; i = i + 1) {
    let is_cross = (i == 1 || i == 3 || i == 4 || i == 5 || i == 7);
    if (is_cross || input_to_hist > 1.05 || kernel_lerp < 0.5) {
      let kw = tsr_sample_weight(kernel_u, raw_d[i], 0.005) * karis_weight(raw_rgb[i], exp_hint);
      filtered_sum += raw_rgb[i] * kw;
      filtered_w += kw;
    }
  }
  let curr_rgb = select(raw_rgb[4], filtered_sum / max(filtered_w, 1e-5), filtered_w > 1e-5);
  let align_factor = mix(1.0, input_to_hist, kernel_lerp);
  let curr_validity = tsr_sample_weight(align_factor, d_ko, 0.0) * actual_histeresis;
  var prev_validity = min(
    select(coarse_curr, curr_validity, curr_validity > 0.0) * prev_mult_rej,
    clamped_prev_val,
  );
  prev_validity = min(prev_validity, max(1.0 - curr_validity, 0.0));

  let curr_luma = 0.2126 * curr_rgb.r + 0.7152 * curr_rgb.g + 0.0722 * curr_rgb.b;
  let hist_luma = 0.2126 * final_hist.r + 0.7152 * final_hist.g + 0.0722 * final_hist.b;
  let min_val_stab = abs(curr_luma - hist_luma) / max(max(curr_luma, hist_luma), 1e-4);
  let max_validity = max(1.0 - 0.75 * clamp(motion_px * 0.125, 0.0, 1.0), min_val_stab);
  prev_validity = min(prev_validity, max_validity);

  let curr_w = karis_weight(curr_rgb, exp_hint) * curr_validity;
  let hist_w = karis_weight(final_hist, exp_hint) * prev_validity;
  let resolved = min(
    max((final_hist * hist_w + curr_rgb * curr_w) / max(hist_w + curr_w, 1e-5), vec3<f32>(0.0)),
    vec3<f32>(64512.0),
  );
  let out_validity = ceil(255.0 * clamp(prev_validity + curr_validity, 1.0 / max_samples, 1.0)) / 255.0;
  let out_moire_luma = clamp(mix(prev_moire_luma, curr_smcs_luma, 0.35), 0.0, 1.0);
  let out_moire_grad = clamp(curr_grad * 0.5 + 0.5, 0.0, 1.0);

  textureStore(out_color, vec2<i32>(gid.xy), vec4<f32>(resolved, center_a));
  textureStore(out_stab, vec2<i32>(gid.xy), vec4<f32>(out_validity, out_moire_luma, out_moire_grad, next_tv));
}
`;

export interface TsrKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  /** Internal render scale in `[0.5, 1.0]` (default `1.0`). */
  readonly renderScale?: number | undefined;
  /** Maximum accumulated sample count (default `16`, matching Direct-RHI `TSR_HISTORY_SAMPLE_COUNT`). */
  readonly historySamples?: number | undefined;
  /** YCoCg neighborhood clamp gamma (default `1.35`). */
  readonly varianceGamma?: number | undefined;
  /** Exposure hint for Karis HDR firefly weighting & SMCS when auto-exposure is inactive (default `1.0`). */
  readonly exposureHint?: number | undefined;
  /** Optional provider returning the GPU EyeAdaptationBuffer (`vec4<f32>` with `.x = gain`, `.y = valid`). */
  readonly eyeAdaptationSource?: (() => BufferId | undefined) | undefined;
  readonly enabled?: boolean | undefined;
}

export interface TsrKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setRenderScale(scale: number): void;
  getRenderScale(): number;
  setExposureHint(exposure: number): void;
  setEyeAdaptationSource(source: (() => BufferId | undefined) | undefined): void;
  resetHistory(): void;
  dispose(): void;
}

function resolveTsrFallbackExposure(
  camera: KernelStandardCameraInput,
  exposureHint: number,
  hasEyeAdaptationSource: boolean,
): { readonly useEyeAdapt: boolean; readonly fallbackExp: number } {
  const aeMode = camera.autoExposure?.mode;
  const isAuto = aeMode !== undefined && aeMode !== 'manual';
  const fallbackExp = isAuto
    ? (camera.autoExposure?.fallback ?? camera.exposure ?? exposureHint)
    : (camera.exposure ?? exposureHint);
  return {
    useEyeAdapt: isAuto && hasEyeAdaptationSource,
    fallbackExp: Math.max(0.1, fallbackExp),
  };
}

export function createTsrKernelFeature(
  assets: KernelOwnedAssetApi,
  options: TsrKernelFeatureOptions = {},
): Result<TsrKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.tsr';
  const stage: KernelRenderFeatureStage = options.stage ?? 'before-post';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const ownsPool = options.historyPool === undefined;
  const historyPool = options.historyPool ?? new TemporalHistoryPool(assets);

  const dilateRes = assets.registerShaderProgram({
    code: WGSL_TSR_DILATE,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${name}.dilate`,
  });
  if (!dilateRes.ok) {
    if (ownsPool) historyPool.dispose();
    return dilateRes;
  }

  const reconRes = assets.registerShaderProgram({
    code: WGSL_TSR_RECONSTRUCT,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${name}.reconstruct`,
  });
  if (!reconRes.ok) {
    assets.destroyShaderProgram(dilateRes.value);
    if (ownsPool) historyPool.dispose();
    return reconRes;
  }

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${name}.linear`,
  });
  if (!samplerRes.ok) {
    assets.destroyShaderProgram(dilateRes.value);
    assets.destroyShaderProgram(reconRes.value);
    if (ownsPool) historyPool.dispose();
    return samplerRes;
  }

  const fallbackEyeBufRes = assets.createBuffer(
    { size: 32, usage: 0x08 | 0x80, label: `${name}.eye-adapt-fallback` },
    new Uint8Array(32),
  );
  if (!fallbackEyeBufRes.ok) {
    assets.destroyShaderProgram(dilateRes.value);
    assets.destroyShaderProgram(reconRes.value);
    assets.destroySampler(samplerRes.value);
    if (ownsPool) historyPool.dispose();
    return fallbackEyeBufRes;
  }

  const dilateShader: ShaderProgramId = dilateRes.value;
  const reconShader: ShaderProgramId = reconRes.value;
  const linearSampler: SamplerId = samplerRes.value;
  const fallbackEyeBuf: BufferId = fallbackEyeBufRes.value;
  let eyeAdaptationSource = options.eyeAdaptationSource;
  let useEyeAdaptThisFrame = false;

  const colorKey = `${name}.color-history`;
  const stabKey = `${name}.stab-history`;
  const dilateKey = `${name}.dilated-history`;
  const STORAGE_HISTORY_USAGE = 0x01 | 0x02 | 0x04 | 0x08 | 0x10; // COPY_SRC|COPY_DST|TEXTURE|STORAGE|RENDER

  let renderScale = Math.max(0.5, Math.min(1.0, options.renderScale ?? 1.0));
  const historySamples = Math.max(4, Math.min(32, options.historySamples ?? 16));
  const varianceGamma = Math.max(0.5, options.varianceGamma ?? 1.35);
  let exposureHint = Math.max(0.1, options.exposureHint ?? 1.0);

  const uboF32 = new Float32Array(52); // 208 bytes (16B aligned)
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invCurrVp = new Float32Array(16);
  const prevVp = new Float32Array(16);
  const prevCamPos: [number, number, number] = [0, 0, 0];
  const prevJitterUv: [number, number] = [0, 0];
  let hasPrevVp = false;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthSource = targets.extras?.gbufDepth ?? targets.sceneDepth;
      const depthView = builder.view(depthSource, { aspect: 'depth-only' });

      let colorSlot: TemporalHistorySlot | undefined;
      let stabSlot: TemporalHistorySlot | undefined;
      let dilateSlot: TemporalHistorySlot | undefined;

      const ensureSlots = (frame: KernelStandardPipelineFrame): void => {
        const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
        const inW = Math.max(1, Math.round(frame.width * effScale));
        const inH = Math.max(1, Math.round(frame.height * effScale));
        const cRes = historyPool.acquire(colorKey, {
          width: frame.width,
          height: frame.height,
          format: hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : hdrFormat,
          usage: STORAGE_HISTORY_USAGE,
        });
        const sRes = historyPool.acquire(stabKey, {
          width: frame.width,
          height: frame.height,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: STORAGE_HISTORY_USAGE,
        });
        const dRes = historyPool.acquire(dilateKey, {
          width: inW,
          height: inH,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: STORAGE_HISTORY_USAGE,
        });
        colorSlot = cRes.ok ? cRes.value : undefined;
        stabSlot = sRes.ok ? sRes.value : undefined;
        dilateSlot = dRes.ok ? dRes.value : undefined;
      };

      const dilatedReadRes = builder.importTexture(
        `${name}.dilated-read`,
        { format: 'rgba16float' },
        (f) => {
          ensureSlots(f);
          return dilateSlot?.read ?? (0 as never);
        },
      );
      if (!dilatedReadRes.ok) return dilatedReadRes;
      const dilatedWriteRes = builder.importTexture(
        `${name}.dilated-write`,
        { format: 'rgba16float' },
        (f) => {
          ensureSlots(f);
          return dilateSlot?.write ?? (0 as never);
        },
      );
      if (!dilatedWriteRes.ok) return dilatedWriteRes;
      const dilatedRead = dilatedReadRes.value;
      const dilatedWrite = dilatedWriteRes.value;

      const histColorReadRes = builder.importTexture(
        `${name}.hist-color-read`,
        { format: hdrFormat },
        (f) => {
          ensureSlots(f);
          return colorSlot?.read ?? (0 as never);
        },
      );
      if (!histColorReadRes.ok) return histColorReadRes;
      const histColorWriteRes = builder.importTexture(
        `${name}.hist-color-write`,
        { format: hdrFormat },
        (f) => {
          ensureSlots(f);
          return colorSlot?.write ?? (0 as never);
        },
      );
      if (!histColorWriteRes.ok) return histColorWriteRes;
      const histStabReadRes = builder.importTexture(
        `${name}.hist-stab-read`,
        { format: 'rgba8unorm' },
        (f) => {
          ensureSlots(f);
          return stabSlot?.read ?? (0 as never);
        },
      );
      if (!histStabReadRes.ok) return histStabReadRes;
      const histStabWriteRes = builder.importTexture(
        `${name}.hist-stab-write`,
        { format: 'rgba8unorm' },
        (f) => {
          ensureSlots(f);
          return stabSlot?.write ?? (0 as never);
        },
      );
      if (!histStabWriteRes.ok) return histStabWriteRes;

      const histColorRead = histColorReadRes.value;
      const histColorWrite = histColorWriteRes.value;
      const histStabRead = histStabReadRes.value;
      const histStabWrite = histStabWriteRes.value;
      const eyeAdaptBufRes = builder.importBuffer(`${name}.eye-adapt`, () =>
        useEyeAdaptThisFrame ? (eyeAdaptationSource?.() ?? fallbackEyeBuf) : fallbackEyeBuf,
      );
      if (!eyeAdaptBufRes.ok) return eyeAdaptBufRes;
      const eyeAdaptBufHandle = eyeAdaptBufRes.value;

      let uboOffset = 0;
      let uboLength = 0;
      let dilateBg: BindingSetId | 0 = 0;
      let reconBg: BindingSetId | 0 = 0;

      const p1 = builder.addComputePass(`${name}.dilate`, {
        textureReads: [depthView, dilatedRead],
        textureWrites: [dilatedWrite],
        prepare(frame, res) {
          ensureSlots(frame);
          const unjittered = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
          kernelMat4Invert(unjittered, invCurrVp);
          uboF32.set(invCurrVp, 0);
          uboF32.set(hasPrevVp ? prevVp : unjittered, 16);

          const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
          const inW = Math.max(1, Math.round(frame.width * effScale));
          const inH = Math.max(1, Math.round(frame.height * effScale));
          uboF32[32] = inW;
          uboF32[33] = inH;
          uboF32[34] = frame.width;
          uboF32[35] = frame.height;

          const jNdc = frame.camera.jitterNdc;
          uboF32[36] = jNdc !== undefined ? jNdc[0] * 0.5 : 0;
          uboF32[37] = jNdc !== undefined ? -jNdc[1] * 0.5 : 0;
          uboF32[38] = frame.width / Math.max(1, inW);
          const valid =
            colorSlot?.historyValid === true && stabSlot?.historyValid === true && hasPrevVp;
          uboF32[39] = valid ? 1 : 0;

          uboF32[40] = historySamples;
          uboF32[41] = varianceGamma;
          uboF32[42] = 0.18;
          const expCfg = resolveTsrFallbackExposure(
            frame.camera,
            exposureHint,
            eyeAdaptationSource !== undefined,
          );
          useEyeAdaptThisFrame = expCfg.useEyeAdapt;
          uboF32[43] = expCfg.fallbackExp;
          uboF32[44] = frame.camera.position[0];
          uboF32[45] = frame.camera.position[1];
          uboF32[46] = frame.camera.position[2];
          uboF32[47] = hasPrevVp ? prevJitterUv[0] : 0;
          uboF32[48] = hasPrevVp ? prevCamPos[0] : frame.camera.position[0];
          uboF32[49] = hasPrevVp ? prevCamPos[1] : frame.camera.position[1];
          uboF32[50] = hasPrevVp ? prevCamPos[2] : frame.camera.position[2];
          uboF32[51] = hasPrevVp ? prevJitterUv[1] : 0;

          const slice = res.writeUniform(uboBytes);
          uboOffset = slice.offset;
          uboLength = slice.length;

          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboOffset, uboLength);
          res.bindTexture(b, 1, depthView);
          res.bindTexture(b, 2, dilatedRead);
          res.bindTexture(b, 3, dilatedWrite);
          dilateBg = b.finish();
        },
        encode(pass, frame) {
          if (dilateBg === 0) return;
          const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
          const inW = Math.max(1, Math.round(frame.width * effScale));
          const inH = Math.max(1, Math.round(frame.height * effScale));
          pass.dispatch(dilateShader, dilateBg, 0, 0, Math.ceil(inW / 8), Math.ceil(inH / 8), 1);
        },
      });
      if (!p1.ok) return p1;

      const p2 = builder.addComputePass(`${name}.reconstruct`, {
        textureReads: [srcColor, dilatedWrite, histColorRead, histStabRead],
        textureWrites: [histColorWrite, histStabWrite],
        bufferReads: [eyeAdaptBufHandle],
        prepare(frame, res) {
          const eyeBuf = useEyeAdaptThisFrame
            ? (eyeAdaptationSource?.() ?? fallbackEyeBuf)
            : fallbackEyeBuf;
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboOffset, uboLength);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, dilatedWrite);
          res.bindTexture(b, 3, histColorRead);
          res.bindTexture(b, 4, histStabRead);
          b.bindSampler(5, linearSampler);
          res.bindTexture(b, 6, histColorWrite);
          res.bindTexture(b, 7, histStabWrite);
          b.bindBuffer(8, eyeBuf);
          reconBg = b.finish();
          prevVp.set(frame.camera.unjitteredViewProj ?? frame.camera.viewProj, 0);
          prevCamPos[0] = frame.camera.position[0];
          prevCamPos[1] = frame.camera.position[1];
          prevCamPos[2] = frame.camera.position[2];
          const jNdc = frame.camera.jitterNdc;
          prevJitterUv[0] = jNdc !== undefined ? jNdc[0] * 0.5 : 0;
          prevJitterUv[1] = jNdc !== undefined ? -jNdc[1] * 0.5 : 0;
          hasPrevVp = true;
        },
        encode(pass, frame) {
          if (reconBg === 0) return;
          pass.dispatch(
            reconShader,
            reconBg,
            0,
            0,
            Math.ceil(frame.width / 16),
            Math.ceil(frame.height / 8),
            1,
          );
          if (ownsPool) historyPool.advanceFrame();
        },
      });
      if (!p2.ok) return p2;

      targets.setCurrentColor?.(histColorWrite);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    setRenderScale(scale: number): void {
      const clamped = Math.max(0.5, Math.min(1.0, scale));
      if (Math.abs(clamped - renderScale) > 1e-4) {
        renderScale = clamped;
        hasPrevVp = false;
        historyPool.invalidate(colorKey);
        historyPool.invalidate(stabKey);
        historyPool.invalidate(dilateKey);
      }
    },
    getRenderScale(): number {
      return renderScale;
    },
    setExposureHint(exposure: number): void {
      exposureHint = Math.max(0.1, exposure);
    },
    setEyeAdaptationSource(source: (() => BufferId | undefined) | undefined): void {
      eyeAdaptationSource = source;
    },
    resetHistory(): void {
      hasPrevVp = false;
      historyPool.invalidate(colorKey);
      historyPool.invalidate(stabKey);
      historyPool.invalidate(dilateKey);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      assets.destroyShaderProgram(dilateShader);
      assets.destroyShaderProgram(reconShader);
      assets.destroySampler(linearSampler);
      assets.destroyBuffer(fallbackEyeBuf);
      if (ownsPool) {
        historyPool.dispose();
      } else {
        historyPool.release(colorKey);
        historyPool.release(stabKey);
        historyPool.release(dilateKey);
      }
    },
  });
}
