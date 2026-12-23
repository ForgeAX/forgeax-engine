// UE 5.9 Shadow Map Ray Tracing (SMRT) for Virtual Shadow Maps:
// Matches `VirtualShadowMapSMRTCommon.ush`, `VirtualShadowMapSMRTTemplate.ush` (`SMRTRayCast`),
// and `VirtualShadowMapProjectionDirectional.ush` (`SMRTClipmapRayInitialize`).

import { VSM_PAGE_FLAG_CACHE_HIT, VSM_PAGE_TABLE_DIM, VSM_PAGE_WORDS } from './vsm-types.js';

export interface VirtualShadowMapSmrtOptions {
  /** Enables UE 5.9 SMRT penumbra ray tracing (auto-enabled for `shadowFilter === 4 | 5`). */
  readonly enabled?: boolean | undefined;
  /** Number of SMRT rays per pixel (`1..16`, UE 5.9 default `7` for High, `4` for Medium). */
  readonly rayCount?: number | undefined;
  /** Depth-map samples marched per ray (`1..16`, UE 5.9 default `8` for High, `6` for Medium). */
  readonly samplesPerRay?: number | undefined;
  /** Ray length as a fraction of camera-to-receiver distance (UE 5.9 default `1.5`). */
  readonly rayLengthScale?: number | undefined;
  /** Maximum depth slope clamp during occlusion extrapolation (UE 5.9 default `5.0`). */
  readonly extrapolateMaxSlope?: number | undefined;
  /** Texel dither scale in virtual texels to hide page-level transitions (UE 5.9 default `2.0`). */
  readonly texelDitherScale?: number | undefined;
}

export interface NormalizedVirtualShadowMapSmrtOptions {
  readonly enabled: boolean;
  readonly rayCount: number;
  readonly samplesPerRay: number;
  readonly rayLengthScale: number;
  readonly extrapolateMaxSlope: number;
  readonly texelDitherScale: number;
}

const clampInt = (v: number | undefined, fallback: number, lo: number, hi: number): number =>
  v !== undefined && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : fallback;

const clampNum = (v: number | undefined, fallback: number, lo: number, hi: number): number =>
  v !== undefined && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;

export function normalizeVsmSmrtOptions(
  opt: boolean | VirtualShadowMapSmrtOptions | undefined,
  shadowFilter: number | undefined,
): NormalizedVirtualShadowMapSmrtOptions {
  const isPcssMed = shadowFilter === 4;
  const isPcssHigh = shadowFilter === 5;
  const autoEnabled = isPcssMed || isPcssHigh;
  const explicitObj = typeof opt === 'object' && opt !== null ? opt : undefined;
  const enabled =
    typeof opt === 'boolean'
      ? opt
      : explicitObj?.enabled !== undefined
        ? explicitObj.enabled
        : autoEnabled;
  const defaultRays = isPcssMed && explicitObj === undefined ? 4 : 7;
  const defaultSamples = isPcssMed && explicitObj === undefined ? 6 : 8;
  return {
    enabled,
    rayCount: clampInt(explicitObj?.rayCount, defaultRays, 1, 16),
    samplesPerRay: clampInt(explicitObj?.samplesPerRay, defaultSamples, 1, 16),
    rayLengthScale: clampNum(explicitObj?.rayLengthScale, 1.5, 0.1, 16.0),
    extrapolateMaxSlope: clampNum(explicitObj?.extrapolateMaxSlope, 5.0, 0.5, 32.0),
    texelDitherScale: clampNum(explicitObj?.texelDitherScale, 2.0, 0.0, 8.0),
  };
}

/**
 * WGSL implementation of UE 5.9 directional clipmap SMRT (`vsmSmrtDirectionalFilter`).
 * Reuses `u_view`, `u_vsm`, `s_page_table`, `s_page_flags_ro`, `s_depth_pool_ro`,
 * `vsmLevelMatrix`, `vsmLevelSidePages`, `vsmLevelRowOffset`, `vsmLevelWorldPerTexel`,
 * `vsmHasMiddleLevel`, `vsmCalcReceiverPlaneGradient`, and `vsmLoadTexel`.
 */
export const VSM_SMRT_WGSL = /* wgsl */ `
fn vsmSmrtHashU32(v_in: u32) -> u32 {
  var v = v_in * 747796405u + 2891336453u;
  v = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  return (v >> 22u) ^ v;
}

fn vsmSmrtRand4(px: vec2<u32>, frame_seed: u32, ray_idx: u32) -> vec4<f32> {
  // UE 5.9 R2 low-discrepancy sequence combined with per-pixel spatiotemporal PCG hash.
  let h0 = vsmSmrtHashU32(px.x + vsmSmrtHashU32(px.y + vsmSmrtHashU32(frame_seed)));
  let h1 = vsmSmrtHashU32(h0 ^ 0x9e3779b9u);
  let r2 = fract(f32(ray_idx + 1u) * vec2<f32>(0.754877669, 0.569840296));
  let base01 = vec2<f32>(f32(h0 & 0xffffu), f32((h0 >> 16u) & 0xffffu)) * (1.0 / 65536.0);
  let base23 = vec2<f32>(f32(h1 & 0xffffu), f32((h1 >> 16u) & 0xffffu)) * (1.0 / 65536.0);
  return vec4<f32>(fract(base01 + r2), fract(base23 + r2.yx));
}

fn vsmUniformSampleDiskConcentric(u_in: vec2<f32>) -> vec2<f32> {
  let u = u_in * 2.0 - vec2<f32>(1.0);
  if (u.x == 0.0 && u.y == 0.0) {
    return vec2<f32>(0.0);
  }
  var r: f32;
  var theta: f32;
  if (abs(u.x) > abs(u.y)) {
    r = u.x;
    theta = 0.785398163 * (u.y / u.x);
  } else {
    r = u.y;
    theta = 1.570796327 - 0.785398163 * (u.x / u.y);
  }
  return r * vec2<f32>(cos(theta), sin(theta));
}

fn vsmSmrtFindSample(
  base_lvl: u32,
  world_pos: vec3<f32>,
  base_uv: vec2<f32>,
  base_side: i32,
  base_row: u32,
) -> vec2<f32> {
  // Fast path: sample inside base clipmap level if UV is within [0, 1] and page is resident.
  if (all(base_uv >= vec2<f32>(0.0)) && all(base_uv < vec2<f32>(1.0))) {
    let coord = vec2<i32>(base_uv * f32(base_side * 128));
    let s = vsmLoadTexel(base_side, base_row, coord);
    if (s.y > 0.5) {
      return s;
    }
  }
  // Clipmap fallback: step up to coarser active levels matching UE 5.9 SampleVirtualShadowMapClipmap.
  let has_mid = vsmHasMiddleLevel();
  for (var lvl = base_lvl + 1u; lvl <= 2u; lvl = lvl + 1u) {
    if (lvl == 1u && !has_mid) {
      continue;
    }
    let m = vsmLevelMatrix(lvl);
    let clip = m * vec4<f32>(world_pos, 1.0);
    let ndc = clip.xyz / max(clip.w, 1e-5);
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    if (any(uv < vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) {
      continue;
    }
    let side = vsmLevelSidePages(lvl);
    let row = vsmLevelRowOffset(lvl);
    let coord = vec2<i32>(uv * f32(side * 128));
    let s = vsmLoadTexel(side, row, coord);
    if (s.y > 0.5) {
      return s;
    }
  }
  return vec2<f32>(0.0, 0.0);
}

fn vsmSmrtDirectionalFilter(
  level_idx: u32,
  receiver: vec4<f32>,
  shadow_n: vec3<f32>,
  projected_receiver: bool,
  screen_pos: vec2<f32>,
) -> VsmLevelSampleResult {
  let m_sh = vsmLevelMatrix(level_idx);
  let side = vsmLevelSidePages(level_idx);
  let row = vsmLevelRowOffset(level_idx);
  let world_texel = vsmLevelWorldPerTexel(level_idx);

  let sh_clip = m_sh * receiver;
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let sh_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let dims_px = vec2<f32>(f32(side * 128));
  let texel = vec2<f32>(1.0 / f32(side * 128));
  let margin_uv = max(u_vsm.depth_bias_params.z + 1.5, 2.5) * texel.x;
  let in_bounds =
    sh_uv.x >= margin_uv && sh_uv.x <= 1.0 - margin_uv &&
    sh_uv.y >= margin_uv && sh_uv.y <= 1.0 - margin_uv &&
    sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;
  if (!in_bounds) {
    return VsmLevelSampleResult(false, 1.0, false, 1u);
  }

  let origin_px = sh_uv * dims_px;
  let max_px = dims_px - vec2<f32>(1.0);
  let center = vec2<u32>(clamp(origin_px, vec2<f32>(0.0), max_px));
  let page = center >> vec2<u32>(7u);
  let center_idx = (row + page.y) * ${VSM_PAGE_TABLE_DIM}u + page.x;
  if (center_idx >= arrayLength(&s_page_table) || center_idx >= arrayLength(&s_page_flags_ro)) {
    return VsmLevelSampleResult(false, 1.0, false, 1u);
  }
  let max_pool_pages = arrayLength(&s_depth_pool_ro) / ${VSM_PAGE_WORDS}u;
  let center_entry = s_page_table[center_idx];
  if (center_entry == 0u || center_entry > max_pool_pages) {
    return VsmLevelSampleResult(false, 1.0, false, 2u);
  }

  let sin_half_angle = max(u_vsm.smrt_params.x, 0.0);
  let ray_len_scale = max(u_vsm.smrt_params.y, 0.1);
  let max_extrap_slope = max(u_vsm.smrt_params.z, 0.5);
  let dither_texels = clamp(u_vsm.smrt_params.w, 0.0, 4.0);
  let zero_angle = sin_half_angle <= 1e-5;
  let ray_count = select(clamp(u_vsm.smrt_meta.x, 1u, 16u), 1u, zero_angle);
  let steps_per_ray = select(clamp(u_vsm.smrt_meta.y, 1u, 16u), 0u, zero_angle);
  let frame_seed = u_vsm.smrt_meta.z;

  let l_dir = normalize(-u_vsm.light_dir_pad.xyz);
  let up_ref = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(l_dir.y) > 0.99);
  let t_u = normalize(cross(up_ref, l_dir));
  let t_v = cross(l_dir, t_u);

  let dist_from_cam = max(length(receiver.xyz - u_view.camera_pos_exposure.xyz), 0.25);
  let ray_length = ray_len_scale * dist_from_cam;
  let use_plane_grad = u_vsm.debug_meta.w == 0u && !projected_receiver;
  let grad = select(vec2<f32>(0.0), vsmCalcReceiverPlaneGradient(m_sh, shadow_n), use_plane_grad);
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sz_sh = max(length(r2_sh), 1e-6);
  let depth_span = u_vsm.caster_meta.y;
  let abs_nz_sh = abs(dot(r2_sh, shadow_n)) / sz_sh;
  let caster_bias = directionalShadowCasterBias(abs_nz_sh, world_texel, depth_span);
  let eff_normal_bias = select(u_vsm.depth_bias_params.y, 0.0, projected_receiver);
  let normal_sep = select(
    0.0,
    eff_normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && eff_normal_bias > 0.0,
  );
  let bias_overlap = select(0.0, min(caster_bias, normal_sep), use_plane_grad);
  let base_z = saturate(sh_ndc.z + max(u_vsm.depth_bias_params.x, 0.0) - bias_overlap);
  let extrapolate_slope = abs(max_extrap_slope * sz_sh);

  let px_u = vec2<u32>(max(screen_pos, vec2<f32>(0.0)));
  var ray_miss_count = 0.0;

  for (var ri = 0u; ri < ray_count; ri = ri + 1u) {
    let rand4 = vsmSmrtRand4(px_u, frame_seed, ri);
    let disk = vsmUniformSampleDiskConcentric(rand4.xy) * sin_half_angle;
    let ray_dir = normalize(l_dir + t_u * disk.x + t_v * disk.y);
    let texel_off = select((rand4.zw - vec2<f32>(0.5)) * dither_texels * texel, vec2<f32>(0.0), zero_angle);
    let opt_slope_bias = 2.0 * max(0.0, dot(grad, texel_off));
    let start_uv = sh_uv + texel_off;
    let start_z = saturate(base_z + opt_slope_bias);

    let step_world = ray_dir * ray_length;
    let step_clip = m_sh * vec4<f32>(step_world, 0.0);
    let step_uv = vec2<f32>(step_clip.x * 0.5, -step_clip.y * 0.5);
    let step_z = step_clip.z;

    // UE 5.9 SMRTRayCast (VirtualShadowMapSMRTTemplate.ush:27-142): trace from end -> receiver.
    let step_offset = fract(rand4.x + rand4.z);
    let time_scale = select(-1.0 / f32(steps_per_ray), 0.0, steps_per_ray == 0u);
    let time_bias = 1.0 + (1.0 - step_offset) * time_scale;

    var hit = false;
    var depth_history = -10000.0;
    var depth_history_time = 1.0;
    var depth_slope = 0.0;
    var prev_ref_z = start_z + step_z;
    var has_valid_history = false;

    for (var s = 0u; s <= steps_per_ray; s = s + 1u) {
      let lin_t = saturate(time_scale * f32(s) + time_bias);
      let t = select(lin_t * lin_t, 0.0, s == steps_per_ray);
      let sample_uv = start_uv + step_uv * t;
      let ref_z = start_z + step_z * t;
      let sample_world = receiver.xyz + step_world * t;
      let sm = vsmSmrtFindSample(level_idx, sample_world, sample_uv, side, row);
      if (sm.y > 0.5 && sm.x > 0.0) {
        let sample_z = sm.x;
        if (!has_valid_history) {
          if (sample_z > ref_z) {
            hit = true;
            break;
          }
          depth_history = sample_z;
          depth_history_time = t;
          depth_slope = 0.0;
          has_valid_history = true;
        } else {
          let compare_tol = max(abs(ref_z - prev_ref_z) * 1.05, 1e-5);
          var depth_for_compare = sample_z;
          if ((sample_z - ref_z) > compare_tol) {
            depth_for_compare = depth_slope * (t - depth_history_time) + depth_history;
          } else {
            let dt = t - depth_history_time;
            if (abs(dt) > 1e-5) {
              depth_slope = clamp((sample_z - depth_history) / dt, -extrapolate_slope, extrapolate_slope);
            }
            depth_history = sample_z;
            depth_history_time = t;
          }
          if (abs((ref_z - depth_for_compare) + 0.5 * compare_tol) < 0.5 * compare_tol ||
              (s == steps_per_ray && sample_z > ref_z)) {
            hit = true;
            break;
          }
        }
      }
      prev_ref_z = ref_z;
    }
    if (!hit) {
      ray_miss_count = ray_miss_count + 1.0;
    }
  }

  let vis = saturate(ray_miss_count / f32(ray_count));
  let center_pf = s_page_flags_ro[center_idx];
  let center_hit = (center_pf & ${VSM_PAGE_FLAG_CACHE_HIT}u) != 0u;
  return VsmLevelSampleResult(true, vis, center_hit, 0u);
}
`;
