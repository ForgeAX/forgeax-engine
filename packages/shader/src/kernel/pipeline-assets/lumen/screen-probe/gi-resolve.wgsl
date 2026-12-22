
// Pass 7: UE 5.8.1 Full-Res Screen-Probe Integrate + Temporal Accumulation:
//   - Bilaterally upsampled half-res Bent-Normal Short-Range GTAO
//   - 2x2 plane-weighted Uniform + Adaptive Screen Probe selection (no norm_w normal-map rejection)
//   - UE Stochastic 1-Probe Selection (1-tap Clarberg 6x6+2 irradiance + 4-tap Tonemapped GGX
//     rough specular with Bent-Normal Spherical-Gaussian visibility)
//   - Exact UE 5.8.1 FastUpdateMode deadzone (x - 0.2) / 0.8 + bilinear WeightedAverage (no 2x2 max wave).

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

__FX_TPL_2__

const GI_MAX_FRAMES_ACCUMULATED: f32 = 10.0;
const FAST_UPDATE_INV_FRACTION: f32 = 10.0;
const MAX_FAST_UPDATE_MODE: f32 = 0.9;
const FULL_RES_JITTER_WIDTH: f32 = 1.0;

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

// UE 5.8.1 Bent-Normal Spherical-Gaussian directional visibility ratio.
fn bent_normal_sg_visibility(dir: vec3<f32>, wn: vec3<f32>, bent_n: vec3<f32>, ao: f32) -> f32 {
  let sharp_vis = 2.0 / max(ao, 0.08);
  let vis_sg = exp(sharp_vis * (dot(bent_n, dir) - 1.0));
  let hemi_sg = exp(2.0 * (dot(wn, dir) - 1.0));
  return clamp(vis_sg / max(hemi_sg, 1e-4), 0.0, 1.0);
}

fn sample_bilateral_short_ao(uv: vec2<f32>, cam_dist: f32, wn: vec3<f32>) -> vec4<f32> {
  let ao_dims = vec2<i32>(textureDimensions(t_short_ao, 0));
  let af = uv * vec2<f32>(ao_dims) - vec2<f32>(0.25);
  let abase = vec2<i32>(floor(af));
  let afrac = clamp(fract(af), vec2<f32>(0.0), vec2<f32>(1.0));
  var bent_sum = vec3<f32>(0.0);
  var ao_sum = 0.0;
  var w_sum = 0.0;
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
        bent_sum += oct_decode(s.xy) * w;
        ao_sum += s.z * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-4) {
    return vec4<f32>(wn, 1.0);
  }
  let blen = length(bent_sum);
  let bn = select(wn, bent_sum / blen, blen > 1e-4);
  return vec4<f32>(bn, clamp(ao_sum / w_sum, 0.05, 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_gi));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let refl_on = u_lumen.refl_params.z > 0.5;
  let refl_hist_valid = u_lumen.refl_params.z > 1.5;
  if (mode_code == 0u) {
    textureStore(out_gi, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(out_gi_geom, px, vec4<f32>(0.0));
    if (refl_on) {
      textureStore(out_rough_spec, px, vec4<f32>(0.0));
    }
    return;
  }

  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(out_dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_gi, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(out_gi_geom, px, vec4<f32>(0.0));
    if (refl_on) {
      textureStore(out_rough_spec, px, vec4<f32>(0.0));
    }
    return;
  }

  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    textureStore(out_gi, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(out_gi_geom, px, vec4<f32>(0.0));
    if (refl_on) {
      textureStore(out_rough_spec, px, vec4<f32>(0.0));
    }
    return;
  }
  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let cam_dist_now = length(wp - u_lumen.cam_pos_maxdist.xyz);
  let view_dir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);
  let ndv = clamp(dot(wn, view_dir), 0.0, 1.0);

  let bent_ao = sample_bilateral_short_ao(depth_uv, cam_dist_now, wn);
  let bent_n = bent_ao.xyz;
  let short_ao = bent_ao.w;
  let eval_n = normalize(mix(wn, bent_n, clamp((1.0 - short_ao) * 0.75, 0.0, 0.65)));

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let want_rough_spec =
    refl_on &&
    roughness < 0.85 &&
    roughness > max(max_rough - 0.12, 0.04);

  var curr_irr = vec3<f32>(0.0);
  var curr_rough_spec = vec3<f32>(0.0);
  var lighting_is_moving = 0.0;
  var lighting_valid = true;

  let pre_exp = lumen_pre_exposure(u_lumen);
  let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);

  if (mode_code == 1u) {
    let rc = sample_rc_irradiance_field(wp, wn, eval_n, u_lumen);
    curr_irr = rc.rgb * pre_exp;
    if (want_rough_spec) {
      // UE 5.9.0 LumenIrradianceFieldInterpolation.ush:154-159,408-434:
      // Evaluate directional rough specular from RadianceCacheFinalRadianceAtlas up to
      // MaxRoughnessToEvaluateRoughSpecular = 0.8, blended smoothly into diffuse irradiance.
      let onb = lumen_onb(wn);
      let v_local = vec3<f32>(dot(view_dir, onb[0]), dot(view_dir, onb[1]), max(ndv, 0.01));
      let r_eff = max(roughness, 0.20);
      let a2 = r_eff * r_eff;
      let frame_u = u32(u_lumen.screen_frame.z);
      let bn_base = lumen_upsample_blue_noise(px + vec2<i32>(37, 13), frame_u);
      var spec_tm = vec3<f32>(0.0);
      for (var s_i = 0u; s_i < 4u; s_i = s_i + 1u) {
        let h2 = fract(bn_base + lumen_hammersley(s_i, 4u));
        let h_loc = sample_ggx_vndf(v_local, a2, vec2<f32>(h2.x * 0.9, h2.y));
        let h_w = normalize(onb * h_loc);
        var rd_s = reflect(-view_dir, h_w);
        if (dot(rd_s, wn) <= 0.02) {
          rd_s = normalize(mix(reflect(-view_dir, wn), wn, 0.25));
        }
        rd_s = normalize(rd_s);
        let stoch_s = vec3<f32>(h2.x, h2.y, fract(h2.x * 1.6180339 + h2.y * 2.7182818));
        let rc_s = sample_rc_radiance_parallax(wp, wn, rd_s, stoch_s, u_lumen);
        let tap_rad = select(curr_irr, rc_s.rgb * pre_exp, rc_s.a > 0.0005);
        let sg_vis = bent_normal_sg_visibility(rd_s, wn, bent_n, short_ao);
        spec_tm += lumen_tonemap_lighting(tap_rad * sg_vis);
      }
      let dir_spec = lumen_inverse_tonemap_lighting(spec_tm * 0.25);
      let diffuse_lerp = saturate((roughness - 0.70) / 0.10);
      curr_rough_spec = lumen_clamp_ray_intensity(mix(dir_spec, curr_irr, diffuse_lerp), 20.0);
    } else {
      curr_rough_spec = curr_irr;
    }
  } else {
    let grid_w = i32(u_lumen.probe_grid.x + 0.5);
    let grid_h = i32(u_lumen.probe_grid.y + 0.5);
    let atlas_h = i32(u_lumen.rc_origin0.x + 0.5);
    let uniform_count = u32(grid_w * grid_h);
    let atlas_f = max(vec2<f32>(f32(grid_w), f32(atlas_h)), vec2<f32>(1.0));
    let irr_dims = max(vec2<f32>(textureDimensions(t_sp_irr, 0)), vec2<f32>(1.0));
    let frame_u = u32(u_lumen.screen_frame.z);
    let tile_jit = vec2<f32>(lumen_screen_tile_jitter(frame_u));
    let cam_dist = max(cam_dist_now, 0.25);

    // UE 5.9.0 LumenScreenProbeGather.usf:1169-1196: world-plane distance jitter validity test
    // (exp2(-1000000 * (PlaneDistance / SceneDepth)^2) > 0.01) + distance fade.
    let eff_jit_width = FULL_RES_JITTER_WIDTH * mix(1.0, 0.5, clamp((cam_dist - 5.0) / 5.0, 0.0, 1.0));
    let j_rand = lumen_upsample_blue_noise(px, frame_u) - vec2<f32>(0.5);
    var upsample_jit_px = j_rand * (32.0 * eff_jit_width);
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

    // UE 5.9.0 CalculateUniformUpsampleInterpolationWeights: BilinearExpand = 1.
    let screen_coord = depth_uv * vec2<f32>(d_dims);
    let full_coord = clamp(screen_coord + upsample_jit_px - tile_jit, vec2<f32>(0.0), vec2<f32>(d_dims - vec2<i32>(1)));
    let base = clamp(vec2<i32>(floor(full_coord / 16.0)), vec2<i32>(0), max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)));
    let frac = clamp((full_coord - vec2<f32>(base * 16) + vec2<f32>(1.0)) / 18.0, vec2<f32>(0.0), vec2<f32>(1.0));

    // Resolve 4 candidate probes (Uniform 2x2 + Adaptive Probe substitution when corner weight < 0.005).
    // Pure plane weighting (no normal dot-product rejection, exact UE 5.9.0 CalculateUpsampleInterpolationWeights).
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
      let wx = select(1.0 - frac.x, frac.x, dx == 1);
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      let bilin = wx * wy;
      let tc = clamp(base + vec2<i32>(dx, dy), vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
      let tidx = u32(tc.y * grid_w + tc.x);

      var best_pc = tc;
      var best_w = 0.0;
      var best_fb = 0.0;
      var best_mov = 0.0;

      let h1 = sp_probe_hdr1[tidx];
      if (h1.w >= 0.5) {
        let h0 = sp_probe_hdr0[tidx];
        let rel_pd = abs(dot(h0.xyz - wp, wn)) / cam_dist;
        let rel_sq = rel_pd * rel_pd;
        best_w = bilin * exp2(-10000.0 * rel_sq);
        best_fb = bilin * exp2(-1000.0 * rel_sq);
        best_mov = clamp(select(h1.w - 1.0, h1.w - 2.0, h1.w >= 2.0), 0.0, 1.0);
        if (rel_pd < nearest_rel_pd) {
          nearest_rel_pd = rel_pd;
          nearest_pc = tc;
          nearest_mov = best_mov;
        }
      }

      if (best_w < 0.005) {
        let num_adapt = min(sp_adaptive_header[tidx], 2u);
        for (var a = 0u; a < num_adapt; a = a + 1u) {
          let a_idx = sp_adaptive_indices[tidx * 2u + a];
          let g_idx = uniform_count + a_idx;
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
          let corner_w = 1.0 - clamp(min(dist_px.x, dist_px.y) / 16.0, 0.0, 1.0);
          let aw = corner_w * exp2(-10000.0 * arel_sq);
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

      cand_pc[corner] = best_pc;
      cand_w[corner] = best_w;
      cand_fb_w[corner] = best_fb;
      cand_mov[corner] = best_mov;
      w_sum += best_w;
      fb_w_sum += best_fb;
    }

    let use_strict = w_sum >= 0.005;
    let total_w = select(fb_w_sum, w_sum, use_strict);

    if (total_w > 0.005) {
      let inv_tw = 1.0 / total_w;
      let w0 = select(cand_fb_w[0], cand_w[0], use_strict) * inv_tw;
      let w1 = select(cand_fb_w[1], cand_w[1], use_strict) * inv_tw;
      let w2 = select(cand_fb_w[2], cand_w[2], use_strict) * inv_tw;
      let w3 = select(cand_fb_w[3], cand_w[3], use_strict) * inv_tw;

      // UE 5.9.0 BaseScalability.ini (Epic): StochasticInterpolation = 0 -> 4-probe bilinear diffuse irradiance upsample.
      var picked_pc = cand_pc[0];
      var irr_acc = vec3<f32>(0.0);
      var mov_acc = 0.0;
      var best_cw = -1.0;
      let ws = array<f32, 4>(w0, w1, w2, w3);
      for (var c = 0; c < 4; c = c + 1) {
        if (ws[c] > 1e-4) {
          irr_acc += sample_sp_irradiance_6x6(cand_pc[c], eval_n, irr_dims) * ws[c];
          mov_acc += cand_mov[c] * ws[c];
          if (ws[c] > best_cw) {
            best_cw = ws[c];
            picked_pc = cand_pc[c];
          }
        }
      }
      curr_irr = irr_acc;
      lighting_is_moving = mov_acc;

      // UE 5.8.1 LumenScreenProbeGather.usf:1519-1565: 4-tap Tonemapped GGX Rough Specular
      // with Bent-Normal Spherical-Gaussian directional visibility on the selected probe.
      if (want_rough_spec) {
        let onb = lumen_onb(wn);
        let v_local = vec3<f32>(dot(view_dir, onb[0]), dot(view_dir, onb[1]), max(ndv, 0.01));
        let r_eff = max(roughness, 0.20);
        let a2 = r_eff * r_eff;
        let spec_mip = clamp(log2(max(r_eff * 5.2, 1.0)), 0.0, 2.0);
        let bn_base = lumen_upsample_blue_noise(px + vec2<i32>(37, 13), frame_u);
        var spec_tm = vec3<f32>(0.0);
        for (var s_i = 0u; s_i < 4u; s_i = s_i + 1u) {
          let h2 = fract(bn_base + lumen_hammersley(s_i, 4u));
          let h_loc = sample_ggx_vndf(v_local, a2, vec2<f32>(h2.x * 0.9, h2.y));
          let h_w = normalize(onb * h_loc);
          var rd_s = reflect(-view_dir, h_w);
          if (dot(rd_s, wn) <= 0.02) {
            rd_s = normalize(mix(reflect(-view_dir, wn), wn, 0.25));
          }
          rd_s = normalize(rd_s);
          let tap_rad = sample_sp_oct_mip(picked_pc, rd_s, spec_mip, atlas_f);
          let sg_vis = bent_normal_sg_visibility(rd_s, wn, bent_n, short_ao);
          spec_tm += lumen_tonemap_lighting(tap_rad * sg_vis);
        }
        curr_rough_spec = lumen_inverse_tonemap_lighting(spec_tm * 0.25);
      } else {
        curr_rough_spec = curr_irr;
      }
    } else {
      // UE 5.9.0 ScreenProbeIntegrateCS:1224-1227 + Temporal:524-528:
      // Never inject unoccluded world-biased Radiance Cache spikes on failed screen-probe upsample;
      // use the closest valid screen-probe candidate for cold pixels and mark lighting_valid = false
      // so temporal accumulation heavily preserves history (alpha = 1 / (1 + 4 * numFrames)).
      if (nearest_rel_pd < 1e8) {
        curr_irr = sample_sp_irradiance_6x6(nearest_pc, eval_n, irr_dims);
        lighting_is_moving = nearest_mov;
      } else {
        curr_irr = vec3<f32>(0.0);
      }
      curr_rough_spec = curr_irr;
      lighting_valid = false;
    }
    curr_rough_spec = lumen_clamp_ray_intensity(curr_rough_spec, 20.0);
  }

  var out_val = vec4<f32>(curr_irr, short_ao);
  var out_spec_val = vec4<f32>(curr_rough_spec, 1.0);
  // UE 5.8.1 LumenScreenProbeGatherTemporal.usf:488-489: FastUpdateMode deadzone (x - 0.2) / 0.8.
  let raw_fast = clamp(lighting_is_moving * FAST_UPDATE_INV_FRACTION, 0.0, 1.0);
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
      let expected_prev_dist = max(length(wp - u_lumen.prev_cam_pos.xyz), 0.1);
      let base_thresh = max(expected_prev_dist * 0.012 / max(mix(0.12, 1.0, ndv), 0.12), 0.02);
      let depth_thresh = select(base_thresh, base_thresh * 3.0, reproj.has_obj_vel);
      let hf = reproj.prev_uv * vec2<f32>(out_dims) - vec2<f32>(0.5);
      let hbase = vec2<i32>(floor(hf));
      let hfrac = clamp(fract(hf), vec2<f32>(0.0), vec2<f32>(1.0));
      var h_sum = vec4<f32>(0.0);
      var h_spec_sum = vec4<f32>(0.0);
      var h_frames = 0.0;
      var h_fast_sum = 0.0;
      var h_w_sum = 0.0;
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
          if (pg.z <= 1e-3) {
            continue;
          }
          // UE 5.9.0 LumenScreenProbeGatherTemporal.usf: RejectBasedOnNormal = 0 (depth-only temporal rejection).
          if (abs(pg.z - expected_prev_dist) >= depth_thresh) {
            continue;
          }
          let h_gi_raw = textureLoad(t_gi_hist, hp, 0);
          h_sum += vec4<f32>(min(h_gi_raw.rgb * prev_pre_exp_corr, vec3<f32>(65000.0)), h_gi_raw.a) * bilin_w;
          if (refl_hist_valid) {
            let h_spec_raw = textureLoad(t_rough_spec_hist, hp, 0);
            h_spec_sum += vec4<f32>(min(h_spec_raw.rgb * prev_pre_exp_corr, vec3<f32>(65000.0)), h_spec_raw.a) * bilin_w;
          }
          h_frames += lumen_unpack_gi_frames(pg.w) * bilin_w;
          // UE 5.8.1: bilinear WeightedAverage for prev FastUpdateMode (eliminates 2x2 max() wave).
          h_fast_sum += lumen_unpack_gi_fast(pg.w) * bilin_w;
          h_w_sum += bilin_w;
        }
      }
      if (h_w_sum > 1e-4) {
        let hist = h_sum / h_w_sum;
        let h_prev_fast = min(h_fast_sum / h_w_sum, MAX_FAST_UPDATE_MODE);
        let fast_update_mode_amount = max(max(curr_fast_update, h_prev_fast), max(global_fast, local_fast));
        new_num_frames = min((h_frames / h_w_sum) + 1.0, GI_MAX_FRAMES_ACCUMULATED);
        new_num_frames = min(new_num_frames, (1.0 - fast_update_mode_amount) * GI_MAX_FRAMES_ACCUMULATED);
        let alpha = select(
          1.0 / (1.0 + new_num_frames),
          1.0 / (1.0 + 4.0 * new_num_frames),
          !lighting_valid && new_num_frames >= 1.0,
        );
        // UE 5.9.0 LumenScreenProbeGatherTemporal.usf:530-534: accumulate ShortRangeAO alongside Diffuse & RoughSpecular GI.
        out_val = vec4<f32>(mix(hist.rgb, curr_irr, alpha), mix(hist.a, short_ao, alpha));
        if (refl_hist_valid) {
          let hist_spec = h_spec_sum / h_w_sum;
          out_spec_val = vec4<f32>(mix(hist_spec.rgb, curr_rough_spec, alpha), 1.0);
        }
      }
    }
  }
  let q_rnd = lumen_ign(vec2<f32>(px), u_lumen.screen_frame.z + 29.0);
  textureStore(out_gi, px, vec4<f32>(lumen_quantize_fp16(out_val.rgb, q_rnd), out_val.a));
  textureStore(out_gi_geom, px, vec4<f32>(oct_encode(wn), cam_dist_now, lumen_pack_gi_frames_fast(new_num_frames, curr_fast_update)));
  if (refl_on) {
    textureStore(out_rough_spec, px, vec4<f32>(lumen_quantize_fp16(out_spec_val.rgb, q_rnd), out_spec_val.a));
  }
}
