
// Pass 7: UE 5.9.0 Full-Res Screen-Probe Integrate + 8x8 Tile Classification + Single-Pass Temporal Accumulation:
//   - Fast 8x8 workgroup tile classification (IntegrationTileClassification = 1):
//     sky-only tiles exit immediately with zero probe fetches; simple-diffuse tiles skip
//     foliage/clearcoat/backface/rough-spec branches and history fetches uniformly.
//   - UE 5.9.0 Screen Probe SH3 IrradianceFormat=0 (Epic/Cine default) via EvaluateSHIrradiance
//     and 6x6+2 Octahedral IrradianceFormat=1 (High @2) with dynamic spDownsampleFactor (8/16/32).
//   - Full-res direct 1-tap or half-res bilateral Short-Range AO + Bent Normal accumulation tied to FastUpdateMode
//     with UE 5.9.0 3x3 neighborhood variance clamping (LumenScreenProbeGatherTemporal.usf:511-534).
//   - 2x2 plane-weighted Uniform + up to 4 Adaptive Screen Probes per tile with relaxed foliage depth weight
//     (0.25x -> -2500 vs -10000) and temporal distance threshold (0.03 vs 0.01).
//   - Dedicated BackfaceDiffuseIndirect evaluated at -WorldNormal & temporally accumulated for Two-Sided Foliage.
//   - Forced rough specular evaluation for ClearCoat (shading_model == 4u).

__FX_TPL_0__
__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_sp_irr: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(6) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(7) var t_gi_hist: texture_2d<f32>;
@group(0) @binding(8) var out_gi: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(10) var out_gi_geom: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var t_short_ao: texture_2d<f32>;
@group(0) @binding(12) var t_scene_velocity: texture_2d<u32>;
@group(0) @binding(13) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(14) var t_sp_oct_mip: texture_2d<f32>;
@group(0) @binding(15) var s_lin: sampler;
@group(0) @binding(16) var t_rough_spec_hist: texture_2d<f32>;
@group(0) @binding(17) var out_rough_spec: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var<uniform> u_rc: RcUniforms;
@group(0) @binding(19) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(20) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(21) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(22) var<storage, read> sp_adaptive_header: array<u32>;
@group(0) @binding(23) var<storage, read> sp_adaptive_indices: array<u32>;
@group(0) @binding(24) var<storage, read> sp_adaptive_tile: array<u32>;
@group(0) @binding(25) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(26) var t_short_ao_hist: texture_2d<f32>;
@group(0) @binding(27) var out_short_ao: texture_storage_2d<rgba16float, write>;
@group(0) @binding(28) var t_backface_gi_hist: texture_2d<f32>;
@group(0) @binding(29) var out_backface_gi: texture_storage_2d<rgba16float, write>;

__FX_TPL_2__

const GI_MAX_FRAMES_ACCUMULATED: f32 = 10.0;
const FAST_UPDATE_INV_FRACTION: f32 = 10.0;
const MAX_FAST_UPDATE_MODE: f32 = 0.9;
const FULL_RES_JITTER_WIDTH: f32 = 1.0;
const SHORT_AO_MIN_VIS: f32 = 0.03;
const SP_MAX_ADAPTIVE_SLOTS_PER_TILE: u32 = 16u;

const TILE_FLAG_HAS_OPAQUE: u32 = 1u;
const TILE_FLAG_HAS_COMPLEX_MAT: u32 = 2u;

var<workgroup> wg_tile_flags: atomic<u32>;

struct GiEvalSample {
  irr: vec3<f32>,
  backface_irr: vec3<f32>,
  rough_spec: vec3<f32>,
  lighting_is_moving: f32,
  lighting_valid: bool,
};

struct GiProbeCorner {
  pc: vec2<i32>,
  w: f32,
  fb_w: f32,
  mov: f32,
  nearest_pc: vec2<i32>,
  nearest_mov: f32,
  nearest_rel_pd: f32,
};

struct SpSh3Rgb {
  amb: vec3<f32>,
  r0: vec4<f32>,
  r1: vec4<f32>,
  g0: vec4<f32>,
  g1: vec4<f32>,
  b0: vec4<f32>,
  b1: vec4<f32>,
};

fn sp_tile_jitter(frame_u: u32, tile_size: i32) -> vec2<i32> {
  let s = lumen_sobol8(frame_u);
  return clamp(vec2<i32>(floor(s * f32(tile_size))), vec2<i32>(0), vec2<i32>(tile_size - 1));
}

// UE 5.9.0 StochasticLightingTileClassification.usf:813: exact previous-frame camera distance
// from 3D velocity (previous DeviceZ in t_scene_velocity.y + prev_inv_view_proj), eliminating the
// 3x depth-threshold hack for moving objects.
fn sp_expected_prev_dist(
  uv: vec2<f32>,
  prev_uv: vec2<f32>,
  curr_wp: vec3<f32>,
  has_obj_vel: bool,
) -> f32 {
  var prev_wp = curr_wp;
  if (has_obj_vel) {
    let v_dims = vec2<i32>(textureDimensions(t_scene_velocity, 0));
    let vp = clamp(vec2<i32>(uv * vec2<f32>(v_dims)), vec2<i32>(0), v_dims - vec2<i32>(1));
    let vel_y = textureLoad(t_scene_velocity, vp, 0).y;
    if (vel_y != 0u && vel_y != SCENE_VELOCITY_INVALID_DEPTH) {
      let prev_z = lumen_decode_scene_velocity_prev_depth(vel_y);
      if (prev_z > 0.0 && prev_z <= 1.0) {
        prev_wp = lumen_reconstruct_world(prev_uv, prev_z, u_lumen.prev_inv_view_proj);
      }
    }
  }
  return max(length(prev_wp - u_lumen.prev_cam_pos.xyz), 0.1);
}

fn zero_sp_sh3() -> SpSh3Rgb {
  return SpSh3Rgb(
    vec3<f32>(0.0),
    vec4<f32>(0.0),
    vec4<f32>(0.0),
    vec4<f32>(0.0),
    vec4<f32>(0.0),
    vec4<f32>(0.0),
    vec4<f32>(0.0),
  );
}

fn load_sp_sh3(pc: vec2<i32>) -> SpSh3Rgb {
  let bx = pc.x * 7;
  let py = pc.y;
  let amb = textureLoad(t_sp_irr, vec2<i32>(bx + 0, py), 0).rgb;
  let r0 = textureLoad(t_sp_irr, vec2<i32>(bx + 1, py), 0);
  let r1 = textureLoad(t_sp_irr, vec2<i32>(bx + 2, py), 0);
  let g0 = textureLoad(t_sp_irr, vec2<i32>(bx + 3, py), 0);
  let g1 = textureLoad(t_sp_irr, vec2<i32>(bx + 4, py), 0);
  let b0 = textureLoad(t_sp_irr, vec2<i32>(bx + 5, py), 0);
  let b1 = textureLoad(t_sp_irr, vec2<i32>(bx + 6, py), 0);
  return SpSh3Rgb(amb, r0, r1, g0, g1, b0, b1);
}

fn add_sp_sh3_weighted(acc: SpSh3Rgb, src: SpSh3Rgb, w: f32) -> SpSh3Rgb {
  return SpSh3Rgb(
    acc.amb + src.amb * w,
    acc.r0 + src.r0 * w,
    acc.r1 + src.r1 * w,
    acc.g0 + src.g0 * w,
    acc.g1 + src.g1 * w,
    acc.b0 + src.b0 * w,
    acc.b1 + src.b1 * w,
  );
}

// UE 5.9.0 SHCommon.ush:323-342 EvaluateSHIrradiance:
// Evaluates 3-band SH3 diffuse transfer E(dir)/PI with zonal-harmonic visibility cone expansion.
fn evaluate_sp_sh3_irradiance(dir: vec3<f32>, ao: f32, sh: SpSh3Rgb) -> vec3<f32> {
  let cos_a = sqrt(saturate(1.0 - ao));
  let sin_a = sqrt(saturate(1.0 - cos_a * cos_a));
  let z0 = sin_a * sin_a;
  let z1 = 1.0 - cos_a * cos_a * cos_a;
  let z2 = sin_a * sin_a * (1.0 + 3.0 * cos_a * cos_a);

  let d0 = lumen_sh3_diffuse_transfer_div_pi(dir, 0u) * z0;
  let d1_4 = vec4<f32>(
    lumen_sh3_diffuse_transfer_div_pi(dir, 1u) * z1,
    lumen_sh3_diffuse_transfer_div_pi(dir, 2u) * z1,
    lumen_sh3_diffuse_transfer_div_pi(dir, 3u) * z1,
    lumen_sh3_diffuse_transfer_div_pi(dir, 4u) * z2,
  );
  let d5_8 = vec4<f32>(
    lumen_sh3_diffuse_transfer_div_pi(dir, 5u) * z2,
    lumen_sh3_diffuse_transfer_div_pi(dir, 6u) * z2,
    lumen_sh3_diffuse_transfer_div_pi(dir, 7u) * z2,
    lumen_sh3_diffuse_transfer_div_pi(dir, 8u) * z2,
  );
  let r = sh.amb.r * d0 + dot(sh.r0, d1_4) + dot(sh.r1, d5_8);
  let g = sh.amb.g * d0 + dot(sh.g0, d1_4) + dot(sh.g1, d5_8);
  let b = sh.amb.b * d0 + dot(sh.b0, d1_4) + dot(sh.b1, d5_8);
  return max(vec3<f32>(r, g, b), vec3<f32>(0.0));
}

fn sample_sp_irradiance_6x6(pc: vec2<i32>, wn: vec3<f32>, irr_dims: vec2<f32>) -> vec3<f32> {
  let oct_uv = rc_equi_area_encode(wn);
  let tile_px = vec2<f32>(pc * 8) + vec2<f32>(1.0) + oct_uv * 6.0;
  return max(textureSampleLevel(t_sp_irr, s_lin, tile_px / irr_dims, 0.0).rgb, vec3<f32>(0.0));
}

fn sample_sp_oct_mip(pc: vec2<i32>, dir: vec3<f32>, mip: f32, atlas_f: vec2<f32>) -> vec3<f32> {
  let oct_uv = rc_equi_area_encode(dir);
  let tile_uv = vec2<f32>(0.25) + oct_uv * 0.5;
  let atlas_uv = (vec2<f32>(pc) + tile_uv) / atlas_f;
  return max(textureSampleLevel(t_sp_oct_mip, s_lin, atlas_uv, clamp(mip, 0.0, 2.0)).rgb, vec3<f32>(0.0));
}

fn sample_bilateral_short_ao(
  px: vec2<i32>,
  out_dims: vec2<i32>,
  uv: vec2<f32>,
  cam_dist: f32,
  wn: vec3<f32>,
) -> vec4<f32> {
  let ao_dims = vec2<i32>(textureDimensions(t_short_ao, 0));
  // Full-res Short-Range AO (DownsampleFactor == 1 at Epic/Cine): direct 1-tap fetch (no blur).
  if (ao_dims.x == out_dims.x && ao_dims.y == out_dims.y) {
    let s = textureLoad(t_short_ao, clamp(px, vec2<i32>(0), ao_dims - vec2<i32>(1)), 0);
    if (s.w <= 1e-3) {
      return vec4<f32>(wn, 1.0);
    }
    let bn = select(wn, oct_decode(s.xy), u_lumen.ao_scalability.z >= 0.5);
    return vec4<f32>(bn, clamp(s.z, SHORT_AO_MIN_VIS, 1.0));
  }
  let af = uv * vec2<f32>(ao_dims) - vec2<f32>(0.25);
  let abase = vec2<i32>(floor(af));
  let afrac = clamp(fract(af), vec2<f32>(0.0), vec2<f32>(1.0));
  var bent_occ_sum = vec3<f32>(0.0);
  var ao_sum = 0.0;
  var w_sum = 0.0;
  let use_bn = u_lumen.ao_scalability.z >= 0.5;
  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - afrac.y, afrac.y, dy == 1);
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - afrac.x, afrac.x, dx == 1);
      let ap = clamp(abase + vec2<i32>(dx, dy), vec2<i32>(0), ao_dims - vec2<i32>(1));
      let s = textureLoad(t_short_ao, ap, 0);
      if (s.w <= 1e-3) {
        continue;
      }
      let rel_d = abs(s.w - cam_dist) / max(cam_dist, 0.25);
      let w = wx * wy * exp2(-40.0 * rel_d * rel_d);
      if (w > 1e-4) {
        let s_ao = clamp(s.z, SHORT_AO_MIN_VIS, 1.0);
        let s_n = select(wn, oct_decode(s.xy), use_bn);
        bent_occ_sum += s_n * (s_ao * w);
        ao_sum += s_ao * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-4) {
    return vec4<f32>(wn, 1.0);
  }
  let blen = length(bent_occ_sum);
  let bn = select(wn, bent_occ_sum / blen, use_bn && blen > 1e-4);
  return vec4<f32>(bn, clamp(ao_sum / w_sum, SHORT_AO_MIN_VIS, 1.0));
}

// UE 5.9.0 LumenScreenProbeGatherTemporal.usf:511-516: 3x3 depth-aware neighborhood variance
// clamp on raw Short-Range AO BentNormalOcclusion to prevent temporal ghosting.
fn clamp_short_ao_history(
  uv: vec2<f32>,
  cam_dist: f32,
  wn: vec3<f32>,
  curr_bn_occ: vec3<f32>,
  hist_bn_occ: vec3<f32>,
) -> vec3<f32> {
  let ao_dims = vec2<i32>(textureDimensions(t_short_ao, 0));
  let center = clamp(vec2<i32>(uv * vec2<f32>(ao_dims)), vec2<i32>(0), ao_dims - vec2<i32>(1));
  let d_thresh = max(cam_dist * 0.08, 0.06);
  let use_bn = u_lumen.ao_scalability.z >= 0.5;
  var m1 = curr_bn_occ;
  var m2 = curr_bn_occ * curr_bn_occ;
  var w_sum = 1.0;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let ap = clamp(center + vec2<i32>(dx, dy), vec2<i32>(0), ao_dims - vec2<i32>(1));
      let s = textureLoad(t_short_ao, ap, 0);
      if (s.w > 1e-3 && abs(s.w - cam_dist) < d_thresh) {
        let s_n = select(wn, oct_decode(s.xy), use_bn);
        let v = s_n * clamp(s.z, SHORT_AO_MIN_VIS, 1.0);
        m1 += v;
        m2 += v * v;
        w_sum += 1.0;
      }
    }
  }
  let mean = m1 / w_sum;
  let variance = max(m2 / w_sum - mean * mean, vec3<f32>(0.0));
  let extent = sqrt(variance) * 1.5 + vec3<f32>(0.02);
  return clamp(hist_bn_occ, mean - extent, mean + extent);
}

fn store_empty_gi(px: vec2<i32>, refl_on: bool) {
  textureStore(out_gi, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
  textureStore(out_gi_geom, px, vec4<f32>(0.0));
  textureStore(out_short_ao, px, vec4<f32>(0.0, 0.0, 1.0, 0.0));
  textureStore(out_backface_gi, px, vec4<f32>(0.0));
  if (refl_on) {
    textureStore(out_rough_spec, px, vec4<f32>(0.0));
  }
}

fn eval_irradiance_field_sample(
  px: vec2<i32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  view_dir: vec3<f32>,
  ndv: f32,
  roughness: f32,
  want_rough_spec: bool,
  is_clearcoat: bool,
  has_backface_diffuse: bool,
  pre_exp: f32,
) -> GiEvalSample {
  let rc = sample_rc_irradiance_field(wp, wn, wn, u_lumen);
  let curr_irr = rc.rgb * pre_exp;
  var curr_bf = vec3<f32>(0.0);
  if (has_backface_diffuse) {
    let rc_back = sample_rc_irradiance_field(wp, -wn, -wn, u_lumen);
    curr_bf = rc_back.rgb * pre_exp;
  }
  var curr_rough_spec = curr_irr;
  if (want_rough_spec) {
    let onb = lumen_onb(wn);
    let v_local = vec3<f32>(dot(view_dir, onb[0]), dot(view_dir, onb[1]), max(ndv, 0.01));
    let r_eff = select(max(roughness, 0.20), max(roughness, 0.12), is_clearcoat);
    let a2 = r_eff * r_eff;
    // Each of the 4 GGX VNDF samples covers a sub-cone of the lobe; using the full-lobe
    // atan(3 * a2) on top of 4-tap VNDF double-convolves rough specular into mip 2.
    let cone_half_angle = atan(a2 * 0.5);
    let frame_u = u32(u_lumen.screen_frame.z);
    let bn_base = lumen_upsample_blue_noise(px + vec2<i32>(37, 13), frame_u);
    var spec_tm = vec3<f32>(0.0);
    for (var s_i = 0u; s_i < 4u; s_i = s_i + 1u) {
      let h2 = fract(bn_base + lumen_hammersley(s_i, 4u));
      let h_loc = sample_ggx_vndf(v_local, a2, vec2<f32>(h2.x * 0.9, h2.y));
      let h_w = lumen_safe_normalize(onb * h_loc, wn);
      var rd_s = reflect(-view_dir, h_w);
      if (dot(rd_s, wn) <= 0.02) {
        rd_s = lumen_safe_normalize(mix(reflect(-view_dir, wn), wn, 0.25), wn);
      }
      rd_s = lumen_safe_normalize(rd_s, wn);
      let stoch_s = vec3<f32>(h2.x, h2.y, fract(h2.x * 1.6180339 + h2.y * 2.7182818));
      let rc_s = sample_rc_radiance_parallax_cone(wp, wn, rd_s, stoch_s, cone_half_angle, u_lumen);
      let tap_rad = select(curr_irr, rc_s.rgb * pre_exp, rc_s.a > 0.0005);
      spec_tm += lumen_tonemap_lighting(tap_rad);
    }
    let dir_spec = lumen_inverse_tonemap_lighting(spec_tm * 0.25);
    let diffuse_lerp = saturate((roughness - 0.70) / 0.10);
    curr_rough_spec = lumen_clamp_ray_intensity(mix(dir_spec, curr_irr, diffuse_lerp), 20.0);
  }
  return GiEvalSample(curr_irr, curr_bf, curr_rough_spec, 0.0, true);
}

fn resolve_probe_corner(
  tc: vec2<i32>,
  bilin: f32,
  grid_w: i32,
  tile_size_f: f32,
  uniform_count: u32,
  screen_coord: vec2<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  cam_dist: f32,
  interp_depth_w: f32,
) -> GiProbeCorner {
  let tidx = u32(tc.y * grid_w + tc.x);
  var best_pc = tc;
  var best_w = 0.0;
  var best_fb = 0.0;
  var best_mov = 0.0;
  var nearest_pc = tc;
  var nearest_mov = 0.0;
  var nearest_rel_pd = 1e9;

  let h1 = sp_probe_hdr1[tidx];
  if (h1.w >= 0.5) {
    let h0 = sp_probe_hdr0[tidx];
    let rel_pd = abs(dot(h0.xyz - wp, wn)) / cam_dist;
    let rel_sq = rel_pd * rel_pd;
    best_w = bilin * exp2(interp_depth_w * rel_sq);
    best_fb = bilin * exp2(-1000.0 * rel_sq);
    best_mov = clamp(select(h1.w - 1.0, h1.w - 2.0, h1.w >= 2.0), 0.0, 1.0);
    nearest_rel_pd = rel_pd;
    nearest_pc = tc;
    nearest_mov = best_mov;
  }

  if (best_w < 0.01) {
    let num_adapt = min(sp_adaptive_header[tidx], SP_MAX_ADAPTIVE_SLOTS_PER_TILE);
    let max_probes = arrayLength(&sp_probe_hdr1);
    for (var a = 0u; a < num_adapt; a = a + 1u) {
      let a_idx = sp_adaptive_indices[tidx * SP_MAX_ADAPTIVE_SLOTS_PER_TILE + a];
      let g_idx = uniform_count + a_idx;
      if (g_idx >= max_probes) {
        continue;
      }
      let ah1 = sp_probe_hdr1[g_idx];
      if (ah1.w < 0.5) {
        continue;
      }
      let ah0 = sp_probe_hdr0[g_idx];
      let arel_pd = abs(dot(ah0.xyz - wp, wn)) / cam_dist;
      let arel_sq = arel_pd * arel_pd;
      let packed_px = sp_adaptive_tile[a_idx];
      let apx = vec2<f32>(f32(packed_px & 0xffffu), f32((packed_px >> 16u) & 0xffffu));
      let dist_px = abs(apx - screen_coord);
      let corner_w = 1.0 - clamp(min(dist_px.x, dist_px.y) / tile_size_f, 0.0, 1.0);
      let aw = corner_w * exp2(interp_depth_w * arel_sq);
      let afb = corner_w * exp2(-1000.0 * arel_sq);
      let a_pc = vec2<i32>(i32(g_idx % u32(grid_w)), i32(g_idx / u32(grid_w)));
      let a_mov = clamp(select(ah1.w - 1.0, ah1.w - 2.0, ah1.w >= 2.0), 0.0, 1.0);
      if (arel_pd < nearest_rel_pd) {
        nearest_rel_pd = arel_pd;
        nearest_pc = a_pc;
        nearest_mov = a_mov;
      }
      if (aw > best_w || (best_w < 1e-5 && afb > best_fb)) {
        best_w = aw;
        best_fb = afb;
        best_pc = a_pc;
        best_mov = a_mov;
      }
    }
  }
  return GiProbeCorner(best_pc, best_w, best_fb, best_mov, nearest_pc, nearest_mov, nearest_rel_pd);
}

// UE 5.9.0 LumenScreenProbeGather.usf:885-928 InterpolateFromScreenProbes:
// Blends ALL valid corner/adaptive probes weighted by cand_cw when !stochastic_interp (Epic/Cine),
// or evaluates the single stochastically-selected probe when stochastic_interp (High tier).
fn eval_sp_rough_spec(
  px: vec2<i32>,
  cand_pc: array<vec2<i32>, 4>,
  cand_cw: array<f32, 4>,
  stochastic_interp: bool,
  pick_idx: i32,
  wn: vec3<f32>,
  view_dir: vec3<f32>,
  ndv: f32,
  roughness: f32,
  is_clearcoat: bool,
  atlas_f: vec2<f32>,
  frame_u: u32,
) -> vec3<f32> {
  let onb = lumen_onb(wn);
  let v_local = vec3<f32>(dot(view_dir, onb[0]), dot(view_dir, onb[1]), max(ndv, 0.01));
  let r_eff = select(max(roughness, 0.20), max(roughness, 0.12), is_clearcoat);
  let a2 = r_eff * r_eff;
  let spec_mip = clamp(log2(max(r_eff * 5.2, 1.0)), 0.0, 2.0);
  let bn_base = lumen_upsample_blue_noise(px + vec2<i32>(37, 13), frame_u);
  var spec_tm = vec3<f32>(0.0);
  for (var s_i = 0u; s_i < 4u; s_i = s_i + 1u) {
    let h2 = fract(bn_base + lumen_hammersley(s_i, 4u));
    let h_loc = sample_ggx_vndf(v_local, a2, vec2<f32>(h2.x * 0.9, h2.y));
    let h_w = lumen_safe_normalize(onb * h_loc, wn);
    var rd_s = reflect(-view_dir, h_w);
    if (dot(rd_s, wn) <= 0.02) {
      rd_s = lumen_safe_normalize(mix(reflect(-view_dir, wn), wn, 0.25), wn);
    }
    rd_s = lumen_safe_normalize(rd_s, wn);
    var tap_rad = vec3<f32>(0.0);
    if (stochastic_interp) {
      tap_rad = sample_sp_oct_mip(cand_pc[pick_idx], rd_s, spec_mip, atlas_f);
    } else {
      var w_acc = 0.0;
      for (var c = 0; c < 4; c = c + 1) {
        let cw = cand_cw[c];
        if (cw > 1e-4) {
          tap_rad += sample_sp_oct_mip(cand_pc[c], rd_s, spec_mip, atlas_f) * cw;
          w_acc += cw;
        }
      }
      if (w_acc > 1e-4) {
        tap_rad = tap_rad / w_acc;
      }
    }
    spec_tm += lumen_tonemap_lighting(tap_rad);
  }
  return lumen_inverse_tonemap_lighting(spec_tm * 0.25);
}

fn eval_screen_probe_sample(
  px: vec2<i32>,
  dp: vec2<i32>,
  d_dims: vec2<i32>,
  depth_uv: vec2<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  cam_dist_now: f32,
  view_dir: vec3<f32>,
  ndv: f32,
  roughness: f32,
  want_rough_spec: bool,
  is_clearcoat: bool,
  is_foliage: bool,
  has_backface_diffuse: bool,
  tile_simple_diffuse: bool,
) -> GiEvalSample {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let atlas_h = i32(u_lumen.rc_origin0.x + 0.5);
  let tile_size = i32(select(u32(u_lumen.sp_scalability.x + 0.5), 16u, u_lumen.sp_scalability.x < 1.0));
  let tile_size_f = f32(tile_size);
  let use_sh3 = u_lumen.sp_scalability.w < 0.5;
  let uniform_count = u32(grid_w * grid_h);
  let atlas_f = max(vec2<f32>(f32(grid_w), f32(atlas_h)), vec2<f32>(1.0));
  let irr_dims = max(vec2<f32>(textureDimensions(t_sp_irr, 0)), vec2<f32>(1.0));
  let frame_u = u32(u_lumen.screen_frame.z);
  let tile_jit = vec2<f32>(sp_tile_jitter(frame_u, tile_size));
  let cam_dist = max(cam_dist_now, 0.25);

  // UE 5.9.0 LumenScreenProbeGather.cpp:143,2243-2244: foliage relaxes depth weight to 0.25x (-2500).
  let interp_depth_w = select(-10000.0, -2500.0, is_foliage);

  let eff_jit_width = FULL_RES_JITTER_WIDTH * mix(1.0, 0.5, clamp((cam_dist - 5.0) / 5.0, 0.0, 1.0));
  let j_rand = lumen_upsample_blue_noise(px, frame_u) - vec2<f32>(0.5);
  var upsample_jit_px = j_rand * (tile_size_f * 2.0 * eff_jit_width);
  let j_dp = clamp(dp + vec2<i32>(round(upsample_jit_px)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let j_d = textureLoad(t_depth, j_dp, 0);
  if (j_d <= 0.0) {
    upsample_jit_px = vec2<f32>(0.0);
  } else {
    let j_uv = (vec2<f32>(j_dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let j_wp = lumen_reconstruct_world(j_uv, j_d, u_lumen.inv_view_proj);
    let j_pd = abs(dot(j_wp - wp, wn)) / cam_dist;
    if (exp2(-1000000.0 * j_pd * j_pd) <= 0.01) {
      upsample_jit_px = vec2<f32>(0.0);
    }
  }

  let screen_coord = depth_uv * vec2<f32>(d_dims);
  let full_coord = clamp(screen_coord + upsample_jit_px - tile_jit, vec2<f32>(0.0), vec2<f32>(d_dims - vec2<i32>(1)));
  let base = clamp(
    vec2<i32>(floor(full_coord / tile_size_f)),
    vec2<i32>(0),
    max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)),
  );
  let frac = clamp(
    (full_coord - vec2<f32>(base * tile_size) + vec2<f32>(1.0)) / (tile_size_f + 2.0),
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );

  var cand_pc: array<vec2<i32>, 4>;
  var cand_w: array<f32, 4>;
  var cand_fb_w: array<f32, 4>;
  var cand_mov: array<f32, 4>;
  var w_sum = 0.0;
  var fb_w_sum = 0.0;
  var nearest_pc = base;
  var nearest_mov = 0.0;
  var nearest_rel_pd = 1e9;

  for (var corner = 0; corner < 4; corner = corner + 1) {
    let dx = corner & 1;
    let dy = corner >> 1;
    let bilin = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
    let tc = clamp(base + vec2<i32>(dx, dy), vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
    let c = resolve_probe_corner(
      tc, bilin, grid_w, tile_size_f, uniform_count, screen_coord, wp, wn, cam_dist, interp_depth_w,
    );
    cand_pc[corner] = c.pc;
    cand_w[corner] = c.w;
    cand_fb_w[corner] = c.fb_w;
    cand_mov[corner] = c.mov;
    w_sum += c.w;
    fb_w_sum += c.fb_w;
    if (c.nearest_rel_pd < nearest_rel_pd) {
      nearest_rel_pd = c.nearest_rel_pd;
      nearest_pc = c.nearest_pc;
      nearest_mov = c.nearest_mov;
    }
  }

  let use_strict = w_sum >= 0.01;
  let total_w = select(fb_w_sum, w_sum, use_strict);
  var curr_irr = vec3<f32>(0.0);
  var curr_bf = vec3<f32>(0.0);
  var curr_rough_spec = vec3<f32>(0.0);
  var lighting_is_moving = 0.0;
  var lighting_valid = true;

  if (total_w > 0.01) {
    let inv_tw = 1.0 / total_w;
    let norm_w = array<f32, 4>(
      select(cand_fb_w[0], cand_w[0], use_strict) * inv_tw,
      select(cand_fb_w[1], cand_w[1], use_strict) * inv_tw,
      select(cand_fb_w[2], cand_w[2], use_strict) * inv_tw,
      select(cand_fb_w[3], cand_w[3], use_strict) * inv_tw,
    );
    // UE 5.9.0 LumenScreenProbeGather.usf:920-928,1278-1315 STOCHASTIC_PROBE_INTERPOLATION:
    // Bit 3 of u_lumen.refl_extra.w enables stochastic 1-probe selection at High tier (spDownsampleFactor >= 32).
    // Epic/Cine blends ALL valid corner/adaptive probes for BOTH diffuse and rough specular (no argmax seams).
    let stochastic_interp = (u32(u_lumen.refl_extra.w) & 8u) != 0u;
    var pick_idx = 0;

    if (stochastic_interp) {
      let rand_s = min(lumen_upsample_blue_noise(px + vec2<i32>(19, 43), frame_u).x, 0.999);
      if (rand_s >= norm_w[0] + norm_w[1] + norm_w[2]) {
        pick_idx = 3;
      } else if (rand_s >= norm_w[0] + norm_w[1]) {
        pick_idx = 2;
      } else if (rand_s >= norm_w[0]) {
        pick_idx = 1;
      } else {
        pick_idx = 0;
      }
      if (norm_w[pick_idx] <= 1e-5) {
        for (var c = 0; c < 4; c = c + 1) {
          if (norm_w[c] > 1e-5) {
            pick_idx = c;
            break;
          }
        }
      }
      let picked_pc = cand_pc[pick_idx];
      lighting_is_moving = cand_mov[pick_idx];
      if (use_sh3) {
        let picked_sh = load_sp_sh3(picked_pc);
        curr_irr = evaluate_sp_sh3_irradiance(wn, 1.0, picked_sh);
        if (!tile_simple_diffuse && has_backface_diffuse) {
          curr_bf = evaluate_sp_sh3_irradiance(-wn, 1.0, picked_sh);
        }
      } else {
        curr_irr = sample_sp_irradiance_6x6(picked_pc, wn, irr_dims);
        if (!tile_simple_diffuse && has_backface_diffuse) {
          curr_bf = sample_sp_irradiance_6x6(picked_pc, -wn, irr_dims);
        }
      }
    } else if (use_sh3) {
      // UE 5.9.0 IrradianceFormat == 0 (SH3): linearly blend 4 probes' SH3 vectors, then evaluate once.
      var blended_sh = zero_sp_sh3();
      for (var c = 0; c < 4; c = c + 1) {
        let cw = norm_w[c];
        if (cw > 1e-4) {
          blended_sh = add_sp_sh3_weighted(blended_sh, load_sp_sh3(cand_pc[c]), cw);
          lighting_is_moving += cand_mov[c] * cw;
        }
      }
      curr_irr = evaluate_sp_sh3_irradiance(wn, 1.0, blended_sh);
      if (!tile_simple_diffuse && has_backface_diffuse) {
        curr_bf = evaluate_sp_sh3_irradiance(-wn, 1.0, blended_sh);
      }
    } else {
      // UE 5.9.0 IrradianceFormat == 1 (Oct 6x6+2): bilinearly sample octahedral irradiance atlas.
      for (var c = 0; c < 4; c = c + 1) {
        let cw = norm_w[c];
        if (cw > 1e-4) {
          curr_irr += sample_sp_irradiance_6x6(cand_pc[c], wn, irr_dims) * cw;
          if (!tile_simple_diffuse && has_backface_diffuse) {
            // UE 5.9.0 LumenScreenProbeGather.usf:1012,1027: evaluate backface diffuse at -WorldNormal.
            curr_bf += sample_sp_irradiance_6x6(cand_pc[c], -wn, irr_dims) * cw;
          }
          lighting_is_moving += cand_mov[c] * cw;
        }
      }
    }
    if (!tile_simple_diffuse && want_rough_spec) {
      curr_rough_spec = eval_sp_rough_spec(
        px, cand_pc, norm_w, stochastic_interp, pick_idx,
        wn, view_dir, ndv, roughness, is_clearcoat, atlas_f, frame_u,
      );
    } else {
      curr_rough_spec = curr_irr;
    }
  } else {
    if (nearest_rel_pd < 1e8) {
      if (use_sh3) {
        let nearest_sh = load_sp_sh3(nearest_pc);
        curr_irr = evaluate_sp_sh3_irradiance(wn, 1.0, nearest_sh);
        if (!tile_simple_diffuse && has_backface_diffuse) {
          curr_bf = evaluate_sp_sh3_irradiance(-wn, 1.0, nearest_sh);
        }
      } else {
        curr_irr = sample_sp_irradiance_6x6(nearest_pc, wn, irr_dims);
        if (!tile_simple_diffuse && has_backface_diffuse) {
          curr_bf = sample_sp_irradiance_6x6(nearest_pc, -wn, irr_dims);
        }
      }
      lighting_is_moving = nearest_mov;
    }
    curr_rough_spec = curr_irr;
    lighting_valid = false;
  }
  return GiEvalSample(curr_irr, curr_bf, lumen_clamp_ray_intensity(curr_rough_spec, 20.0), lighting_is_moving, lighting_valid);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    atomicStore(&wg_tile_flags, 0u);
  }
  workgroupBarrier();

  let out_dims = vec2<i32>(textureDimensions(out_gi));
  let px = vec2<i32>(gid.xy);
  let in_bounds = px.x < out_dims.x && px.y < out_dims.y;
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let refl_on = u_lumen.refl_params.z > 0.5;
  let rough_spec_out_dims = vec2<i32>(textureDimensions(out_rough_spec));
  let write_rough_spec = rough_spec_out_dims.x >= out_dims.x && rough_spec_out_dims.y >= out_dims.y;
  let rough_spec_hist_dims = vec2<i32>(textureDimensions(t_rough_spec_hist, 0));
  // Rough specular is produced whenever GI is active (regardless of dedicated reflectionsEnabled),
  // so toggling reflectionsEnabled false -> true retains full rough-spec history without a 1-frame drop.
  let rough_spec_hist_valid =
    rough_spec_hist_dims.x == out_dims.x && rough_spec_hist_dims.y == out_dims.y;

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let max_rough = max(u_lumen.refl_params.y, 0.08);

  var pixel_valid = false;
  var uv = vec2<f32>(0.0);
  var dp = vec2<i32>(0);
  var depth = 0.0;
  var raw_n = vec3<f32>(0.0);
  var shading_model = 0u;
  var is_clearcoat_px = false;
  var is_foliage = false;
  var has_backface_diffuse = false;
  var roughness = 1.0;
  var want_rough_spec = false;

  if (in_bounds) {
    if (mode_code == 0u) {
      store_empty_gi(px, write_rough_spec);
    } else {
      uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(out_dims), vec2<f32>(1.0));
      dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
      depth = textureLoad(t_depth, dp, 0);
      if (depth <= 0.0) {
        store_empty_gi(px, write_rough_spec);
      } else {
        let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
        let raw_n4 = textureLoad(t_normal, np, 0);
        raw_n = raw_n4.xyz;
        if (dot(raw_n, raw_n) < 1e-4) {
          store_empty_gi(px, write_rough_spec);
        } else {
          pixel_valid = true;
          shading_model = u32(max(raw_n4.w, 0.0) + 0.5);
          let is_clearcoat = shading_model == LUMEN_SM_CLEAR_COAT;
          is_clearcoat_px = is_clearcoat;
          is_foliage = lumen_has_spherical_visibility(shading_model);
          has_backface_diffuse = lumen_has_backface_diffuse(shading_model);
          let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
          roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
          // UE 5.9.0 P0-A #6 + P0-03: Force rough specular for ClearCoat, and evaluate rough specular
          // for all glossy/metallic surfaces (< 0.85) when GI=ON / Reflections=OFF so metals never turn black.
          let want_rough_spec_refl =
            (is_clearcoat || (roughness < 0.85 && roughness > max(max_rough - 0.12, 0.04)));
          want_rough_spec =
            write_rough_spec &&
            select(is_clearcoat || roughness < 0.85, want_rough_spec_refl, refl_on);

          let is_complex = is_clearcoat || is_foliage || has_backface_diffuse || want_rough_spec;
          let pflags = TILE_FLAG_HAS_OPAQUE | select(0u, TILE_FLAG_HAS_COMPLEX_MAT, is_complex);
          atomicOr(&wg_tile_flags, pflags);
        }
      }
    }
  }
  workgroupBarrier();

  // UE 5.9.0 IntegrationTileClassification = 1:
  // 1) Sky-only 8x8 tiles exit immediately with zero probe fetches.
  // 2) Simple-diffuse 8x8 tiles skip foliage/clearcoat/backface/rough-spec branches uniformly.
  let tile_flags = atomicLoad(&wg_tile_flags);
  if ((tile_flags & TILE_FLAG_HAS_OPAQUE) == 0u || !pixel_valid) {
    return;
  }
  let tile_simple_diffuse = (tile_flags & TILE_FLAG_HAS_COMPLEX_MAT) == 0u;

  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let cam_dist_now = length(wp - u_lumen.cam_pos_maxdist.xyz);
  let view_dir = lumen_safe_normalize(u_lumen.cam_pos_maxdist.xyz - wp, wn);
  let ndv = clamp(dot(wn, view_dir), 0.0, 1.0);

  // UE 5.9.0 LumenScreenSpaceBentNormal.cpp:137-143 (r.Lumen.ScreenProbeGather.ShortRangeAO.ApplyDuringIntegration = 0):
  let bent_ao = sample_bilateral_short_ao(px, out_dims, depth_uv, cam_dist_now, wn);
  let bent_n = bent_ao.xyz;
  let short_ao = bent_ao.w;
  let curr_bn_occ = bent_n * short_ao;

  let pre_exp = lumen_pre_exposure(u_lumen);
  let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);

  var sample_gi: GiEvalSample;
  if (mode_code == 1u) {
    sample_gi = eval_irradiance_field_sample(
      px, wp, wn, view_dir, ndv, roughness,
      !tile_simple_diffuse && want_rough_spec,
      !tile_simple_diffuse && is_clearcoat_px,
      !tile_simple_diffuse && has_backface_diffuse,
      pre_exp,
    );
  } else {
    sample_gi = eval_screen_probe_sample(
      px, dp, d_dims, depth_uv, wp, wn, cam_dist_now, view_dir, ndv,
      roughness, want_rough_spec, is_clearcoat_px, is_foliage, has_backface_diffuse, tile_simple_diffuse,
    );
  }

  let curr_irr_safe = lumen_sanitize_rgb(sample_gi.irr);
  let curr_bf_safe = lumen_sanitize_rgb(sample_gi.backface_irr);
  let curr_spec_safe = lumen_sanitize_rgb(sample_gi.rough_spec);
  let curr_bn_safe = vec3<f32>(
    lumen_sanitize_f32(curr_bn_occ.x, -1.0, 1.0, wn.x),
    lumen_sanitize_f32(curr_bn_occ.y, -1.0, 1.0, wn.y),
    lumen_sanitize_f32(curr_bn_occ.z, -1.0, 1.0, wn.z),
  );
  var out_irr = curr_irr_safe;
  var out_bf_irr = curr_bf_safe;
  var out_bn_occ = curr_bn_safe;
  var out_spec = curr_spec_safe;

  // UE 5.9.0 LumenScreenProbeGatherTemporal.usf:488-489: FastUpdateMode deadzone (x - 0.2) / 0.8.
  let raw_fast = clamp(sample_gi.lighting_is_moving * FAST_UPDATE_INV_FRACTION, 0.0, 1.0);
  let curr_fast_update = clamp((raw_fast - 0.2) / 0.8, 0.0, MAX_FAST_UPDATE_MODE);
  var new_num_frames = 0.0;

  let global_reset = u_lumen.pre_exposure.w >= 0.99;
  let global_fast = select(clamp(u_lumen.pre_exposure.w, 0.0, MAX_FAST_UPDATE_MODE), 0.0, global_reset);
  let local_fast_amt = clamp(u_lumen.rc_origin0.w, 0.0, MAX_FAST_UPDATE_MODE);
  let in_local_dirty =
    local_fast_amt > 0.0 &&
    u_lumen.local_dirty_sphere.w > 0.0 &&
    length(wp - u_lumen.local_dirty_sphere.xyz) <= u_lumen.local_dirty_sphere.w;
  let local_fast = select(0.0, local_fast_amt, in_local_dirty);

  if (u_lumen.refl_params.w > 0.5 && !global_reset) {
    let reproj = lumen_reproject_pixel(depth_uv, depth, t_scene_velocity, u_lumen);
    if (reproj.valid) {
      let expected_prev_dist = sp_expected_prev_dist(depth_uv, reproj.prev_uv, wp, reproj.has_obj_vel);
      // UE 5.9.0 LumenScreenProbeGather.cpp:175-186: 0.01 default, 0.03 for foliage/subsurface.
      let dist_frac = select(0.01, 0.03, is_foliage);
      let depth_thresh = max(expected_prev_dist * dist_frac / max(mix(0.1, 1.0, ndv), 0.1), 0.02);
      let hf = reproj.prev_uv * vec2<f32>(out_dims) - vec2<f32>(0.5);
      let hbase = vec2<i32>(floor(hf));
      let hfrac = clamp(fract(hf), vec2<f32>(0.0), vec2<f32>(1.0));
      var h_irr_sum = vec3<f32>(0.0);
      var h_bf_sum = vec3<f32>(0.0);
      var h_bn_sum = vec3<f32>(0.0);
      var h_spec_sum = vec3<f32>(0.0);
      var h_frames = 0.0;
      var h_fast_sum = 0.0;
      var h_w_sum = 0.0;
      let load_spec_hist = !tile_simple_diffuse && rough_spec_hist_valid;
      let load_bf_hist = !tile_simple_diffuse && has_backface_diffuse;
      for (var hy = 0; hy <= 1; hy = hy + 1) {
        let wy = select(1.0 - hfrac.y, hfrac.y, hy == 1);
        for (var hx = 0; hx <= 1; hx = hx + 1) {
          let wx = select(1.0 - hfrac.x, hfrac.x, hx == 1);
          let bilin_w = wx * wy;
          if (bilin_w <= 0.01) {
            continue;
          }
          let hp = clamp(hbase + vec2<i32>(hx, hy), vec2<i32>(0), out_dims - vec2<i32>(1));
          let pg = textureLoad(t_gi_geom_hist, hp, 0);
          let pg_z = lumen_sanitize_f32(pg.z, 0.0, 1e7, 0.0);
          if (pg_z <= 1e-3 || abs(pg_z - expected_prev_dist) >= depth_thresh) {
            continue;
          }
          let h_gi_raw = textureLoad(t_gi_hist, hp, 0);
          h_irr_sum += lumen_sanitize_rgb(h_gi_raw.rgb * prev_pre_exp_corr) * bilin_w;
          let h_sao = textureLoad(t_short_ao_hist, hp, 0);
          let h_sao_ao = lumen_sanitize_f32(h_sao.z, SHORT_AO_MIN_VIS, 1.0, 1.0);
          h_bn_sum += (oct_decode(h_sao.xy) * h_sao_ao) * bilin_w;
          if (load_bf_hist) {
            let h_bf_raw = textureLoad(t_backface_gi_hist, hp, 0).rgb;
            h_bf_sum += lumen_sanitize_rgb(h_bf_raw * prev_pre_exp_corr) * bilin_w;
          }
          if (load_spec_hist) {
            let h_spec_raw = textureLoad(t_rough_spec_hist, hp, 0).rgb;
            h_spec_sum += lumen_sanitize_rgb(h_spec_raw * prev_pre_exp_corr) * bilin_w;
          }
          let pg_w = lumen_sanitize_f32(pg.w, 0.0, 65000.0, 0.0);
          h_frames += lumen_unpack_gi_frames(pg_w) * bilin_w;
          h_fast_sum += lumen_unpack_gi_fast(pg_w) * bilin_w;
          h_w_sum += bilin_w;
        }
      }
      if (h_w_sum > 1e-4) {
        let inv_hw = 1.0 / h_w_sum;
        let h_prev_fast = min(h_fast_sum * inv_hw, MAX_FAST_UPDATE_MODE);
        let fast_update_mode_amount = max(max(curr_fast_update, h_prev_fast), max(global_fast, local_fast));
        new_num_frames = min(h_frames * inv_hw + 1.0, GI_MAX_FRAMES_ACCUMULATED);
        new_num_frames = min(new_num_frames, (1.0 - fast_update_mode_amount) * GI_MAX_FRAMES_ACCUMULATED);
        let alpha = clamp(
          select(
            1.0 / (1.0 + new_num_frames),
            1.0 / (1.0 + 4.0 * new_num_frames),
            !sample_gi.lighting_valid && new_num_frames >= 1.0,
          ),
          0.0,
          1.0,
        );
        let h_irr = lumen_sanitize_rgb(h_irr_sum * inv_hw);
        out_irr = select(mix(h_irr, curr_irr_safe, alpha), curr_irr_safe, alpha >= 0.9999);
        // UE 5.9.0 LumenScreenProbeGatherTemporal.usf:511-534: single full-res ShortRangeAO + BentNormal EMA.
        let clamped_hist_bn = clamp_short_ao_history(depth_uv, cam_dist_now, wn, curr_bn_safe, h_bn_sum * inv_hw);
        out_bn_occ = select(mix(clamped_hist_bn, curr_bn_safe, alpha), curr_bn_safe, alpha >= 0.9999);
        if (load_bf_hist) {
          let h_bf = lumen_sanitize_rgb(h_bf_sum * inv_hw);
          out_bf_irr = select(mix(h_bf, curr_bf_safe, alpha), curr_bf_safe, alpha >= 0.9999);
        }
        if (load_spec_hist) {
          let h_spec = lumen_sanitize_rgb(h_spec_sum * inv_hw);
          out_spec = select(mix(h_spec, curr_spec_safe, alpha), curr_spec_safe, alpha >= 0.9999);
        } else if (!want_rough_spec) {
          out_spec = out_irr;
        }
      }
    }
  }

  let out_bn_len = length(out_bn_occ);
  let out_ao = clamp(out_bn_len, SHORT_AO_MIN_VIS, 1.0);
  let out_bn_unit = select(wn, out_bn_occ / out_bn_len, u_lumen.ao_scalability.z >= 0.5 && out_bn_len > 1e-4);
  let q_rnd = lumen_ign(vec2<f32>(px), u_lumen.screen_frame.z + 29.0);
  textureStore(out_gi, px, vec4<f32>(lumen_quantize_fp16(out_irr, q_rnd), out_ao));
  textureStore(out_gi_geom, px, vec4<f32>(oct_encode(wn), cam_dist_now, lumen_pack_gi_frames_fast(new_num_frames, curr_fast_update)));
  textureStore(out_short_ao, px, vec4<f32>(oct_encode(out_bn_unit), out_ao, cam_dist_now));
  textureStore(out_backface_gi, px, vec4<f32>(lumen_quantize_fp16(out_bf_irr, q_rnd), select(0.0, 1.0, !tile_simple_diffuse && has_backface_diffuse)));
  if (write_rough_spec) {
    textureStore(out_rough_spec, px, vec4<f32>(lumen_quantize_fp16(out_spec, q_rnd), 1.0));
  }
}
