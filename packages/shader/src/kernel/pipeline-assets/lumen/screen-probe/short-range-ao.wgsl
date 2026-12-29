
// Pass 1B: UE 5.9.0 Bent-Normal Short-Range GTAO (Horizon Search + Jimenez Algorithm 2).
// - Full-res (DownsampleFactor=1, HorizonSearch.HZB=0 at Epic/Cine) or Half-res with 4-frame
//   rotating 2x2 GetDownsampleJitter2x2 subpixel jitter (DownsampleFactor=2 at High)
// - Configurable 1 or 2 slices (ao_scalability.y) and BentNormal toggle (ao_scalability.z)
// - Screen-space trace radius locked to probe spacing: MaxScreenTraceFraction = 2 * spDownsampleFactor / res
// - Depth-relative foreground sample rejection: ForegroundSampleRejectDistanceFraction = 0.3
// - Exact GTAO Correction divisor + Jimenez 2016 Algorithm 2 cosine-weighted bent-normal integral
// - Output RGBA16F: .xy = oct_encode(bent_normal), .z = short_ao (min 0.03), .w = cam_dist.
// Temporally accumulated ONCE at full-res inside gi-resolve.wgsl tied to FastUpdateMode.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_hzb: texture_2d<f32>;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var out_short_ao_raw: texture_storage_2d<rgba16float, write>;

// UE 5.9.0 LumenScreenProbeGather.cpp:2673 & LumenScreenSpaceBentNormal.cpp:117:
const SHORT_AO_PROBE_SPACING_PX: f32 = 32.0; // 2 * SP_TILE_SIZE (16)
const SHORT_AO_STEPS_PER_SLICE: i32 = 3;
const SHORT_AO_FG_REJECT_FRACTION: f32 = 0.3;
const SHORT_AO_MIN_VISIBILITY: f32 = 0.03;

// UE 5.9.0 StochasticLightingUpsample.ush:17-26 GetDownsampleJitter2x2 (4-rooks 4-frame rotating jitter).
fn gtao_downsample_jitter_2x2(px: vec2<i32>, frame_u: u32) -> vec2<i32> {
  let lin = (u32(px.x) & 1u) + (u32(px.y) & 1u) * 2u + frame_u;
  return vec2<i32>(select(0, 1, (lin & 2u) != 0u), select(1, 0, (lin & 1u) != 0u));
}

struct GtaoSliceOut {
  visibility: f32,
  correction: f32,
  bent_normal: vec3<f32>,
};

fn gtao_sample_horizon_side(
  uv: vec2<f32>,
  step_uv: vec2<f32>,
  step_idx: i32,
  mip: i32,
  use_full_res_depth: bool,
  d_dims: vec2<i32>,
  wp: vec3<f32>,
  cam_pos: vec3<f32>,
  cam_fwd: vec3<f32>,
  view_dir: vec3<f32>,
  scene_depth: f32,
  inv_fg_dist: f32,
  low_h_cos: f32,
  cur_h_cos: f32,
) -> f32 {
  let suv = uv + step_uv;
  if (suv.x < 0.002 || suv.x > 0.998 || suv.y < 0.002 || suv.y > 0.998) {
    return cur_h_cos;
  }
  var sd = 0.0;
  // UE 5.9.0 BaseScalability.ini: HorizonSearch.HZB = 0 at Epic/Cine (full-res depth on all steps);
  // at High (DownsampleFactor = 2), step 0 samples full-res depth and outer steps use Furthest-HZB (.r).
  if (use_full_res_depth || step_idx == 0) {
    let sdp = clamp(vec2<i32>(suv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    sd = textureLoad(t_depth, sdp, 0);
  } else {
    sd = lumen_hzb_load_mip(t_hzb, suv, mip).x;
  }
  if (sd <= 0.0) {
    return cur_h_cos;
  }
  let swp = lumen_reconstruct_world(suv, sd, u_lumen.inv_view_proj);
  let delta = swp - wp;
  let dist = length(delta);
  if (dist <= 1e-4) {
    return cur_h_cos;
  }
  // UE 5.9.0 LumenScreenSpaceBentNormal.usf:372,396: depth-relative foreground sample rejection.
  let sample_depth = dot(swp - cam_pos, cam_fwd);
  let fg_reject = saturate(abs(sample_depth - scene_depth) * inv_fg_dist);
  let h_cos = dot(delta / dist, view_dir);
  let adj_cos = mix(h_cos, low_h_cos, fg_reject);
  return max(cur_h_cos, adj_cos);
}

fn gtao_eval_slice(
  phi: f32,
  rand_step: f32,
  uv: vec2<f32>,
  d_dims: vec2<i32>,
  out_dims: vec2<i32>,
  max_mip: i32,
  use_full_res_depth: bool,
  want_bent_normal: bool,
  max_screen_frac: vec2<f32>,
  inv_res: vec2<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  cam_pos: vec3<f32>,
  cam_right: vec3<f32>,
  cam_up: vec3<f32>,
  cam_fwd: vec3<f32>,
  view_dir: vec3<f32>,
  scene_depth: f32,
  inv_fg_dist: f32,
) -> GtaoSliceOut {
  let c_phi = cos(phi);
  let s_phi = sin(phi);
  // Screen UV has +y downward while camera world up is +y upward.
  let slice_uv_dir = vec2<f32>(c_phi, -s_phi);
  let slice_w_raw = cam_right * c_phi + cam_up * s_phi;
  let slice_ortho = slice_w_raw - view_dir * dot(slice_w_raw, view_dir);
  let slice_t = lumen_safe_normalize(slice_ortho, cam_right);
  let slice_axis = lumen_safe_normalize(cross(slice_t, view_dir), cam_up);

  let proj_n = wn - slice_axis * dot(wn, slice_axis);
  let proj_n_len = max(length(proj_n), 1e-4);
  let cos_n = saturate(dot(proj_n, view_dir) / proj_n_len);
  let sign_n = select(-1.0, 1.0, dot(slice_t, proj_n) >= 0.0);
  let n_ang = sign_n * acos(cos_n);
  let sin_n = sign_n * sqrt(max(1.0 - cos_n * cos_n, 0.0));

  // UE 5.9.0 LumenScreenSpaceBentNormal.usf:445: hemisphere integration Correction factor.
  let correction = proj_n_len * max(n_ang * sin_n + cos_n, 0.0);

  let low_h_cos0 = -sin_n; // cos(n_ang + 0.5 * PI) on +slice_t side
  let low_h_cos1 = sin_n;  // cos(0.5 * PI - n_ang) on -slice_t side
  var h_cos0 = low_h_cos0;
  var h_cos1 = low_h_cos1;

  let inv_steps_sq = 1.0 / f32(SHORT_AO_STEPS_PER_SLICE * SHORT_AO_STEPS_PER_SLICE);
  for (var s = 0; s < SHORT_AO_STEPS_PER_SLICE; s = s + 1) {
    let step_frac = f32(s) + rand_step;
    let step_rad = (step_frac * step_frac * inv_steps_sq) * max_screen_frac;
    let sample_off = (step_rad + inv_res) * slice_uv_dir;
    let step_px = length(sample_off * vec2<f32>(out_dims));
    let mip = clamp(i32(floor(log2(max(step_px, 1.0)) - 0.5)), 0, max_mip);

    h_cos0 = gtao_sample_horizon_side(
      uv, sample_off, s, mip, use_full_res_depth, d_dims, wp, cam_pos, cam_fwd, view_dir, scene_depth, inv_fg_dist, low_h_cos0, h_cos0,
    );
    h_cos1 = gtao_sample_horizon_side(
      uv, -sample_off, s, mip, use_full_res_depth, d_dims, wp, cam_pos, cam_fwd, view_dir, scene_depth, inv_fg_dist, low_h_cos1, h_cos1,
    );
  }

  // UE 5.9.0 LumenScreenSpaceBentNormal.usf:472-487: exact cosine-weighted arc & Jimenez Algorithm 2 bent normal.
  let h0 = -acos(clamp(h_cos1, -1.0, 1.0));
  let h1 = acos(clamp(h_cos0, -1.0, 1.0));
  let arc0 = (cos_n + 2.0 * h0 * sin_n - cos(2.0 * h0 - n_ang)) * 0.25;
  let arc1 = (cos_n + 2.0 * h1 * sin_n - cos(2.0 * h1 - n_ang)) * 0.25;
  let vis_slice = proj_n_len * max(arc0 + arc1, 0.0);

  var local_bent = wn;
  if (want_bent_normal) {
    let t0 = (
      6.0 * sin(h0 - n_ang) - sin(3.0 * h0 - n_ang)
      + 6.0 * sin(h1 - n_ang) - sin(3.0 * h1 - n_ang)
      + 16.0 * sin_n
      - 3.0 * (sin(h0 + n_ang) + sin(h1 + n_ang))
    ) * (1.0 / 12.0);
    let t1 = (
      -cos(3.0 * h0 - n_ang) - cos(3.0 * h1 - n_ang)
      + 8.0 * cos_n
      - 3.0 * (cos(h0 + n_ang) + cos(h1 + n_ang))
    ) * (1.0 / 12.0);
    local_bent = (slice_t * t0 + view_dir * t1) * proj_n_len;
  }

  return GtaoSliceOut(vis_slice, correction, local_bent);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_short_ao_raw));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let frame_u = u32(u_lumen.screen_frame.z);
  let ao_ds_cfg = select(u32(u_lumen.ao_scalability.x + 0.5), 2u, u_lumen.ao_scalability.x < 0.5);
  let is_full_res = (ao_ds_cfg == 1u) && (out_dims.x == d_dims.x && out_dims.y == d_dims.y);
  let dp = select(
    clamp(px * 2 + gtao_downsample_jitter_2x2(px, frame_u), vec2<i32>(0), d_dims - vec2<i32>(1)),
    clamp(px, vec2<i32>(0), d_dims - vec2<i32>(1)),
    is_full_res,
  );
  let depth = textureLoad(t_depth, dp, 0);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let ao_strength = clamp(u_lumen.rc_prev_origin1.w, 0.0, 1.5);
  if (depth <= 0.0 || mode_code == 0u) {
    textureStore(out_short_ao_raw, px, vec4<f32>(0.0, 0.0, 1.0, 0.0));
    return;
  }

  let res_f = max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / res_f;
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    textureStore(out_short_ao_raw, px, vec4<f32>(0.0, 0.0, 1.0, 0.0));
    return;
  }

  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let wp = lumen_reconstruct_world(uv, depth, u_lumen.inv_view_proj);
  let cam_pos = u_lumen.cam_pos_maxdist.xyz;
  let to_cam = cam_pos - wp;
  let cam_dist = max(length(to_cam), 0.15);
  let view_dir = to_cam / cam_dist;

  if (ao_strength <= 0.001) {
    textureStore(out_short_ao_raw, px, vec4<f32>(oct_encode(wn), 1.0, cam_dist));
    return;
  }

  let cam_right = lumen_safe_normalize(u_lumen.inv_view[0].xyz, vec3<f32>(1.0, 0.0, 0.0));
  let cam_up = lumen_safe_normalize(u_lumen.inv_view[1].xyz, vec3<f32>(0.0, 1.0, 0.0));
  let cam_fwd = -lumen_safe_normalize(u_lumen.inv_view[2].xyz, vec3<f32>(0.0, 0.0, 1.0));
  let scene_depth = max(dot(wp - cam_pos, cam_fwd), 0.1);
  let inv_fg_dist = 1.0 / max(scene_depth * SHORT_AO_FG_REJECT_FRACTION, 1e-4);

  let sp_ds_f = select(u_lumen.sp_scalability.x, 16.0, u_lumen.sp_scalability.x < 1.0);
  let probe_spacing_px = select(sp_ds_f * 2.0, SHORT_AO_PROBE_SPACING_PX, abs(sp_ds_f - 16.0) < 0.5);
  let inv_res = vec2<f32>(1.0) / res_f;
  let max_screen_frac = vec2<f32>(probe_spacing_px) * inv_res;
  let bn = lumen_upsample_blue_noise(px, frame_u);
  let max_mip = min(i32(textureNumLevels(t_hzb)) - 1, 3);

  let slice_count = clamp(
    select(i32(u_lumen.ao_scalability.y + 0.5), 2, u_lumen.ao_scalability.y < 0.5),
    1,
    2,
  );
  let want_bent_normal = u_lumen.ao_scalability.z >= 0.5;
  let inv_slices = 1.0 / f32(slice_count);

  var vis_sum = 0.0;
  var corr_sum = 0.0;
  var bent_sum = vec3<f32>(0.0);

  for (var slice = 0; slice < slice_count; slice = slice + 1) {
    let phi = ((f32(slice) + bn.x) * inv_slices) * PI;
    let sr = gtao_eval_slice(
      phi, bn.y, uv, d_dims, out_dims, max_mip, is_full_res, want_bent_normal,
      max_screen_frac, inv_res, wp, wn, cam_pos, cam_right, cam_up, cam_fwd, view_dir, scene_depth, inv_fg_dist,
    );
    vis_sum += sr.visibility;
    corr_sum += sr.correction;
    bent_sum += sr.bent_normal;
  }

  // UE 5.9.0 LumenScreenSpaceBentNormal.usf:495: divide by Correction and floor at 0.03.
  let raw_ao = clamp(vis_sum / max(corr_sum, 1e-4), SHORT_AO_MIN_VISIBILITY, 1.0);
  let eff_strength = saturate(ao_strength);
  let final_ao = clamp(mix(1.0, raw_ao, eff_strength), SHORT_AO_MIN_VISIBILITY, 1.0);
  var bent_n = wn;
  if (want_bent_normal) {
    let bent_len = length(bent_sum);
    bent_n = select(wn, bent_sum / bent_len, bent_len > 1e-4);
    bent_n = lumen_safe_normalize(mix(wn, bent_n, eff_strength), wn);
  }
  textureStore(out_short_ao_raw, px, vec4<f32>(oct_encode(bent_n), final_ao, cam_dist));
}
