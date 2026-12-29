// Pass 1B-HWRT: UE 5.9.0 Hardware Ray-Traced Short-Range AO & Bent Normal
// (`LumenShortRangeAOHardwareRayTracing.usf`, mutually exclusive with screen-space `short-range-ao.wgsl`).
// - Full-res (DownsampleFactor=1) or Half-res with 4-frame rotating 2x2 GetDownsampleJitter2x2 (DownsampleFactor=2)
// - Pure visibility-only inline ray queries (`RAY_FLAG_FORCE_OPAQUE | RAY_FLAG_TERMINATE_ON_FIRST_HIT`,
//   instance mask `RT_MASK_OPAQUE_GI` = 0x03u) with zero material/texture/light/SC bindings
// - Cosine-weighted hemisphere sampling stratified with spatio-temporal blue noise + R2 plastic sequence
// - Camera-relative depth + grazing normal origin bias (`ApplyCameraRelativeDepthBias`)
// - Exact output format parity with `short-range-ao.wgsl`:
//   RGBA16F: .xy = oct_encode(bent_normal), .z = short_ao (min 0.03), .w = cam_dist.

enable wgpu_ray_query;

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var scene_tlas: acceleration_structure;
@group(0) @binding(4) var out_short_ao: texture_storage_2d<rgba16float, write>;

// Naga/SPIR-V/HLSL RayFlag values:
//   FORCE_OPAQUE = 0x01u, TERMINATE_ON_FIRST_HIT = 0x04u (RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH).
const HWRT_AO_RAY_FLAG_FORCE_OPAQUE: u32 = 0x01u;
const HWRT_AO_RAY_FLAG_TERMINATE_ON_FIRST_HIT: u32 = 0x04u;
const HWRT_AO_RAY_FLAGS: u32 =
  HWRT_AO_RAY_FLAG_FORCE_OPAQUE | HWRT_AO_RAY_FLAG_TERMINATE_ON_FIRST_HIT;
const HWRT_AO_MIN_VISIBILITY: f32 = 0.03;
const HWRT_AO_T_MIN: f32 = 0.005;
const HWRT_AO_R2_ALPHA: vec2<f32> = vec2<f32>(0.7548776662, 0.5698402910);

// UE 5.9.0 StochasticLightingUpsample.ush:17-26 GetDownsampleJitter2x2 (4-rooks 4-frame rotating jitter).
fn hwrt_ao_downsample_jitter_2x2(px: vec2<i32>, frame_u: u32) -> vec2<i32> {
  let lin = (u32(px.x) & 1u) + (u32(px.y) & 1u) * 2u + frame_u;
  return vec2<i32>(select(0, 1, (lin & 2u) != 0u), select(1, 0, (lin & 1u) != 0u));
}

// UE 5.9.0 MonteCarlo.ush CosineSampleHemisphere (cosine-weighted hemisphere in tangent space, +Z = normal).
fn hwrt_ao_cosine_sample_hemisphere(u: vec2<f32>) -> vec3<f32> {
  let phi = 2.0 * PI * u.x;
  let cos_theta = sqrt(saturate(1.0 - u.y));
  let sin_theta = sqrt(saturate(u.y));
  return vec3<f32>(sin_theta * cos(phi), sin_theta * sin(phi), cos_theta);
}

fn hwrt_ao_trace_visibility(origin: vec3<f32>, dir: vec3<f32>, t_max: f32) -> f32 {
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(HWRT_AO_RAY_FLAGS, RT_MASK_OPAQUE_GI, HWRT_AO_T_MIN, t_max, origin, dir),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(1.0, 0.0, hit.kind != RAY_QUERY_INTERSECTION_NONE);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_short_ao));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let frame_u = u32(u_lumen.screen_frame.z);
  let ao_ds_cfg = select(u32(u_lumen.ao_scalability.x + 0.5), 2u, u_lumen.ao_scalability.x < 0.5);
  let is_full_res = (ao_ds_cfg == 1u) && (out_dims.x == d_dims.x && out_dims.y == d_dims.y);
  let dp = select(
    clamp(px * 2 + hwrt_ao_downsample_jitter_2x2(px, frame_u), vec2<i32>(0), d_dims - vec2<i32>(1)),
    clamp(px, vec2<i32>(0), d_dims - vec2<i32>(1)),
    is_full_res,
  );
  let depth = textureLoad(t_depth, dp, 0);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let ao_strength = clamp(u_lumen.rc_prev_origin1.w, 0.0, 1.5);
  if (depth <= 0.0 || mode_code == 0u) {
    textureStore(out_short_ao, px, vec4<f32>(0.0, 0.0, 1.0, 0.0));
    return;
  }

  let res_f = max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / res_f;
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    textureStore(out_short_ao, px, vec4<f32>(0.0, 0.0, 1.0, 0.0));
    return;
  }

  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let wp = lumen_reconstruct_world(uv, depth, u_lumen.inv_view_proj);
  let cam_pos = u_lumen.cam_pos_maxdist.xyz;
  let to_cam = cam_pos - wp;
  let cam_dist = max(length(to_cam), 0.15);
  let view_dir = to_cam / cam_dist;

  if (ao_strength <= 0.001) {
    textureStore(out_short_ao, px, vec4<f32>(oct_encode(wn), 1.0, cam_dist));
    return;
  }

  let slice_count = clamp(
    select(u32(u_lumen.ao_scalability.y + 0.5), 2u, u_lumen.ao_scalability.y < 0.5),
    1u,
    2u,
  );
  // UE 5.9.0 LumenScreenSpaceBentNormal.cpp:498: default NumRays = 4 (2 at slice=1, 4 at slice=2).
  let num_rays = max(2u, slice_count * 2u);
  let want_bent_normal = u_lumen.ao_scalability.z >= 0.5;
  let t_max = max(u_lumen.probe_grid.w, 0.1);
  let base_bias = max(0.01, cam_dist * 0.002);
  let view_bias = base_bias * 0.5;
  let onb = lumen_onb(wn);

  // Spatio-temporal blue noise + R2 plastic Cranley-Patterson stratification across rays & frames.
  let bn = lumen_upsample_blue_noise(dp, frame_u);
  let block_shift = HWRT_AO_R2_ALPHA * f32((frame_u >> 3u) & 31u);

  var vis_sum = 0.0;
  var bent_sum = vec3<f32>(0.0);

  for (var ray_idx: u32 = 0u; ray_idx < num_rays; ray_idx = ray_idx + 1u) {
    let u = fract(bn + block_shift + HWRT_AO_R2_ALPHA * f32(ray_idx));
    let local_dir = hwrt_ao_cosine_sample_hemisphere(u);
    let ray_dir = lumen_safe_normalize(onb * local_dir, wn);

    // UE 5.9.0 ApplyCameraRelativeDepthBias + ApplyPositionBias along view_dir and wn.
    let ndotl = saturate(dot(wn, ray_dir));
    let normal_bias = mix(base_bias, base_bias * 0.35, ndotl);
    let ray_origin = wp + view_dir * view_bias + wn * normal_bias;

    let direction_visible = hwrt_ao_trace_visibility(ray_origin, ray_dir, t_max);
    vis_sum += direction_visible;
    bent_sum += ray_dir * direction_visible;
  }

  let raw_ao = clamp(vis_sum / f32(num_rays), HWRT_AO_MIN_VISIBILITY, 1.0);
  let eff_strength = saturate(ao_strength);
  let final_ao = clamp(mix(1.0, raw_ao, eff_strength), HWRT_AO_MIN_VISIBILITY, 1.0);
  var bent_n = wn;
  if (want_bent_normal) {
    let bent_len = length(bent_sum);
    let bent_dir = select(wn, bent_sum / bent_len, bent_len > 1e-4);
    bent_n = lumen_safe_normalize(mix(wn, bent_dir, eff_strength), wn);
  }
  textureStore(out_short_ao, px, vec4<f32>(oct_encode(bent_n), final_ao, cam_dist));
}
