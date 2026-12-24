
// UE 5.8.1 Sparse Indirection 4-Clipmap Radiance Cache Sampling (0 secondary HWRT LOS rays):
// Requires module-scope bindings:
//   u_rc: RcUniforms, rc_indir: array<u32>, rc_meta: array<RcProbeMeta>,
//   t_rc_final_irr: texture_2d<f32>, t_rc_final_rad: texture_2d<f32>,
//   t_rc_occ: texture_2d<f32>, s_lin: sampler.

fn rc_lookup_probe_index(lc: vec3<i32>, clipmap: u32) -> u32 {
  let res = u_rc.params0.x;
  let max_probes = u_rc.params0.z;
  let r = i32(res);
  if (
    lc.x < 0 || lc.x >= r ||
    lc.y < 0 || lc.y >= r ||
    lc.z < 0 || lc.z >= r
  ) {
    return RC_INVALID_PROBE_INDEX;
  }
  let p = rc_indir[rc_indir_index(lc, clipmap, res)];
  return select(RC_INVALID_PROBE_INDEX, p, p < max_probes);
}

fn rc_probe_world_pos(wc: vec3<i32>, spacing: f32, probe_idx: u32) -> vec3<f32> {
  return (vec3<f32>(wc) + vec3<f32>(0.5)) * spacing + rc_meta[probe_idx].world_offset_valid.xyz;
}

fn sample_rc_probe_radiance(probe_idx: u32, dir: vec3<f32>) -> vec4<f32> {
  let pool_coord = vec2<f32>(rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w));
  let oct_res = f32(u_rc.params0.w);
  let border_res = u_rc.params3.y; // 18.0
  let oct_uv = rc_equi_area_encode(dir);
  let tex_dims = vec2<f32>(textureDimensions(t_rc_final_rad, 0));
  let atlas_px = pool_coord * border_res + vec2<f32>(1.0) + oct_uv * oct_res;
  return textureSampleLevel(t_rc_final_rad, s_lin, atlas_px / tex_dims, 0.0);
}

fn sample_rc_probe_irradiance(probe_idx: u32, eval_n: vec3<f32>) -> vec4<f32> {
  let pool_coord = vec2<f32>(rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w));
  let irr_int = u_rc.params3.w; // 6.0
  let border_res = u_rc.params3.x; // 8.0
  let oct_uv = rc_equi_area_encode(eval_n);
  let tex_dims = vec2<f32>(textureDimensions(t_rc_final_irr, 0));
  let atlas_px = pool_coord * border_res + vec2<f32>(1.0) + oct_uv * irr_int;
  return textureSampleLevel(t_rc_final_irr, s_lin, atlas_px / tex_dims, 0.0);
}

fn sample_rc_probe_visibility(
  probe_idx: u32,
  probe_pos: vec3<f32>,
  wp: vec3<f32>,
  spacing: f32,
) -> f32 {
  let from_probe = wp - probe_pos;
  let dist = length(from_probe);
  if (dist <= 0.05) {
    return 1.0;
  }
  let dir_fp = from_probe / dist;
  let pool_coord = vec2<f32>(rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w));
  let oct_res = f32(u_rc.params0.w);
  let border_res = u_rc.params3.z; // 18.0
  let oct_uv = rc_equi_area_encode(dir_fp);
  let tex_dims = vec2<f32>(textureDimensions(t_rc_occ, 0));
  let atlas_px = pool_coord * border_res + vec2<f32>(1.0) + oct_uv * oct_res;
  let occ = textureSampleLevel(t_rc_occ, s_lin, atlas_px / tex_dims, 0.0);
  if (occ.z <= 0.05) {
    return 0.0;
  }
  let mean_d = occ.x / max(occ.z, 1e-4);
  let mean_d2 = occ.y / max(occ.z, 1e-4);
  let chord_bias = 0.02 * spacing;
  if (dist - chord_bias <= mean_d) {
    return occ.z;
  }
  let min_var = (0.02 * spacing) * (0.02 * spacing);
  let max_var = (0.08 * spacing) * (0.08 * spacing);
  let variance = clamp(mean_d2 - mean_d * mean_d, min_var, max_var);
  let diff = (dist - chord_bias) - mean_d;
  let cheb = variance / (variance + diff * diff);
  let vis = occ.z * saturate(cheb * cheb * cheb);
  return select(vis, 0.0, vis < 0.05);
}

// UE 5.8.1 LumenRadianceCacheInterpolation.ush:335-360:
// Sphere-ray parallax reprojection with exact solid-angle energy CorrectionFactor.
fn SampleRadianceCacheProbeWithParallaxCorrection(
  probe_idx: u32,
  probe_pos: vec3<f32>,
  wp: vec3<f32>,
  rd: vec3<f32>,
  spacing: f32,
) -> vec4<f32> {
  let oc = wp - probe_pos;
  let probe_t_min = RC_SQRT3 * spacing;
  let reproj_radius = RC_REPROJECTION_RADIUS_SCALE * probe_t_min;
  let b = dot(oc, rd);
  let c = dot(oc, oc) - reproj_radius * reproj_radius;
  let disc = b * b - c;
  var reproj_dir = rd;
  var correction_factor = 1.0;
  if (disc > 0.0) {
    let t_exit = max(-b + sqrt(disc), 0.0);
    let v = oc + rd * t_exit;
    let v_len = length(v);
    let denom = reproj_radius * dot(v, rd);
    if (v_len > 1e-4 && denom > 1e-4) {
      reproj_dir = v / v_len;
      correction_factor = clamp((t_exit * t_exit) / denom, 0.25, 2.5);
    }
  }
  let s = sample_rc_probe_radiance(probe_idx, reproj_dir);
  if (s.a <= 0.0005) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(max(s.rgb, vec3<f32>(0.0)) * correction_factor, max(s.a, 0.05));
}

fn sample_rc_radiance_parallax_level(
  wp: vec3<f32>,
  wn: vec3<f32>,
  view_dir: vec3<f32>,
  max_safe_bias: f32,
  rd: vec3<f32>,
  stoch: vec3<f32>,
  clipmap: u32,
) -> vec4<f32> {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let raw_bias = (wn * 0.2 + view_dir * 0.5) * (0.75 * spacing);
  let bias_len = length(raw_bias);
  let bias_vec = select(raw_bias, raw_bias * (max_safe_bias / max(bias_len, 1e-4)), bias_len > max_safe_bias);
  let bias_pos = wp + bias_vec;
  let f = bias_pos / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return vec4<f32>(0.0);
  }
  let base = vec3<i32>(floor(f));
  let frac = fract(f);

  // Stochastic 1-probe fast path (UE RADIANCE_CACHE_STOCHASTIC_INTERPOLATION = 1).
  let sdx = select(0, 1, stoch.x < frac.x);
  let sdy = select(0, 1, stoch.y < frac.y);
  let sdz = select(0, 1, stoch.z < frac.z);
  let slc = clamp(base + vec3<i32>(sdx, sdy, sdz), vec3<i32>(0), vec3<i32>(res - 1));
  let sp_idx = rc_lookup_probe_index(slc, clipmap);
  if (sp_idx != RC_INVALID_PROBE_INDEX && rc_meta[sp_idx].world_offset_valid.w > 0.1) {
    let sp_pos = rc_probe_world_pos(origin_cell + slc, spacing, sp_idx);
    if (sample_rc_backface_weight(sp_pos - wp, wn, spacing) > 0.10) {
      if (sample_rc_probe_visibility(sp_idx, sp_pos, bias_pos, spacing) > 0.25) {
        let ssamp = SampleRadianceCacheProbeWithParallaxCorrection(sp_idx, sp_pos, wp, rd, spacing);
        if (ssamp.a > 0.0005) {
          return ssamp;
        }
      }
    }
  }

  var rad_sum = vec3<f32>(0.0);
  var dist_sum = 0.0;
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let trilin = wx * wy * wz;
        if (trilin <= 1e-5) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        let p_idx = rc_lookup_probe_index(lc, clipmap);
        let p_valid = select(0.0, saturate(rc_meta[p_idx].world_offset_valid.w), p_idx != RC_INVALID_PROBE_INDEX);
        if (p_valid <= 0.05) {
          continue;
        }
        let probe_pos = rc_probe_world_pos(origin_cell + lc, spacing, p_idx);
        let back_w = sample_rc_backface_weight(probe_pos - wp, wn, spacing);
        if (back_w <= 1e-4) {
          continue;
        }
        let vis_w = sample_rc_probe_visibility(p_idx, probe_pos, bias_pos, spacing);
        if (vis_w <= 1e-4) {
          continue;
        }
        let samp = SampleRadianceCacheProbeWithParallaxCorrection(p_idx, probe_pos, wp, rd, spacing);
        if (samp.a <= 0.0005) {
          continue;
        }
        let w = trilin * back_w * vis_w * p_valid;
        rad_sum += samp.rgb * w;
        dist_sum += samp.a * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-5) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(rad_sum / w_sum, dist_sum / w_sum);
}

fn sample_rc_radiance_parallax(
  wp: vec3<f32>,
  wn: vec3<f32>,
  rd: vec3<f32>,
  stoch: vec3<f32>,
  u: LumenUniforms,
) -> vec4<f32> {
  if (u_rc.params2.y == 0u) {
    return vec4<f32>(0.0);
  }
  let to_cam = u.cam_pos_maxdist.xyz - wp;
  let cam_dist = length(to_cam);
  let view_dir = select(wn, to_cam / max(cam_dist, 1e-4), cam_dist > 1e-4);
  let max_safe_bias = min(cam_dist * 0.45, 0.75);
  let num_clipmaps = u_rc.params0.y;
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let s = sample_rc_radiance_parallax_level(wp, wn, view_dir, max_safe_bias, rd, stoch, c);
    if (s.a > 0.001) {
      return s;
    }
  }
  return vec4<f32>(0.0);
}

// UE 5.8.1 Screen Probe -> Sparse Radiance Cache early cutoff distance (2 * sqrt(3) * CellSize).
// Returns (cutoff_dist, covered_flag): falls back to (max_dist, 0.0) when no clipmap has a valid
// visible RC probe covering wp, preventing any blackout cliff on cold frames or tight recesses.
fn rc_compute_probe_cutoff(wp: vec3<f32>, wn: vec3<f32>, u: LumenUniforms) -> vec2<f32> {
  let max_dist = max(u.cam_pos_maxdist.w, 12.0);
  if (u_rc.params2.y == 0u) {
    return vec2<f32>(max_dist, 0.0);
  }
  let res = i32(u_rc.params0.x);
  let num_clipmaps = u_rc.params0.y;
  let to_cam = u.cam_pos_maxdist.xyz - wp;
  let cam_dist = length(to_cam);
  let view_dir = select(wn, to_cam / max(cam_dist, 1e-4), cam_dist > 1e-4);
  let max_safe_bias = min(cam_dist * 0.45, 0.75);
  let max_c = f32(res - 1);

  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let origin_f = u_rc.clipmap_origin[c];
    let origin_cell = vec3<i32>(round(origin_f.xyz));
    let spacing = origin_f.w;
    let raw_bias = (wn * 0.2 + view_dir * 0.5) * (0.75 * spacing);
    let bias_len = length(raw_bias);
    let bias_vec = select(raw_bias, raw_bias * (max_safe_bias / max(bias_len, 1e-4)), bias_len > max_safe_bias);
    let bias_pos = wp + bias_vec;
    let f = bias_pos / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
    if (f.x < 0.5 || f.x > max_c - 0.5 || f.y < 0.5 || f.y > max_c - 0.5 || f.z < 0.5 || f.z > max_c - 0.5) {
      continue;
    }
    let base = vec3<i32>(floor(f));
    var any_valid = false;
    for (var dz = 0; dz <= 1; dz = dz + 1) {
      for (var dy = 0; dy <= 1; dy = dy + 1) {
        for (var dx = 0; dx <= 1; dx = dx + 1) {
          let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
          let p_idx = rc_lookup_probe_index(lc, c);
          if (p_idx == RC_INVALID_PROBE_INDEX || rc_meta[p_idx].world_offset_valid.w <= 0.1) {
            continue;
          }
          let probe_pos = rc_probe_world_pos(origin_cell + lc, spacing, p_idx);
          if (sample_rc_backface_weight(probe_pos - wp, wn, spacing) <= 0.08) {
            continue;
          }
          if (sample_rc_probe_visibility(p_idx, probe_pos, bias_pos, spacing) > 0.15) {
            any_valid = true;
          }
        }
      }
    }
    if (any_valid) {
      return vec2<f32>(min(max_dist, 2.0 * RC_SQRT3 * spacing), 1.0);
    }
  }
  return vec2<f32>(max_dist, 0.0);
}

// Fast 1-tap hardware-bilinear stochastic irradiance lookup for HWRT multi-bounce.
fn sample_rc_sh_stoch_fast_level(
  wp: vec3<f32>,
  wn: vec3<f32>,
  view_dir: vec3<f32>,
  max_safe_bias: f32,
  clipmap: u32,
  stoch: vec3<f32>,
) -> vec4<f32> {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let raw_bias = (wn * 0.2 + view_dir * 0.5) * (0.75 * spacing);
  let bias_len = length(raw_bias);
  let bias_vec = select(raw_bias, raw_bias * (max_safe_bias / max(bias_len, 1e-4)), bias_len > max_safe_bias);
  let bias_pos = wp + bias_vec;
  let f = bias_pos / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return vec4<f32>(0.0);
  }
  let base = vec3<i32>(floor(f));
  let frac = fract(f);
  let edge_x = min(f.x, max_c - f.x);
  let edge_y = min(f.y, max_c - f.y);
  let edge_z = min(f.z, max_c - f.z);
  let edge_fade = saturate(min(edge_x, min(edge_y, edge_z)) / 1.5);

  let sdx = select(0, 1, stoch.x < frac.x);
  let sdy = select(0, 1, stoch.y < frac.y);
  let sdz = select(0, 1, stoch.z < frac.z);
  let rc_epoch = u_rc.params5.x;
  for (var k = 0; k < 8; k = k + 1) {
    let off = vec3<i32>(sdx ^ (k & 1), sdy ^ ((k >> 1) & 1), sdz ^ ((k >> 2) & 1));
    let lc = clamp(base + off, vec3<i32>(0), vec3<i32>(res - 1));
    let p_idx = rc_lookup_probe_index(lc, clipmap);
    if (
      p_idx == RC_INVALID_PROBE_INDEX ||
      rc_meta[p_idx].world_offset_valid.w <= 0.1 ||
      (rc_epoch != 0u && rc_meta[p_idx].reserved.y != rc_epoch)
    ) {
      continue;
    }
    let probe_pos = rc_probe_world_pos(origin_cell + lc, spacing, p_idx);
    if (sample_rc_backface_weight(probe_pos - wp, wn, spacing) <= 0.05) {
      continue;
    }
    if (sample_rc_probe_visibility(p_idx, probe_pos, bias_pos, spacing) <= 0.10) {
      continue;
    }
    let irr = sample_rc_probe_irradiance(p_idx, wn);
    return vec4<f32>(max(irr.rgb, vec3<f32>(0.0)), edge_fade);
  }
  return vec4<f32>(0.0);
}

fn sample_rc_sh_stoch_fast(
  wp: vec3<f32>,
  wn: vec3<f32>,
  view_dir: vec3<f32>,
  max_safe_bias: f32,
  stoch: vec3<f32>,
) -> vec4<f32> {
  if (u_rc.params2.y == 0u) {
    return vec4<f32>(0.0);
  }
  let num_clipmaps = u_rc.params0.y;
  var best = vec4<f32>(0.0);
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let s = sample_rc_sh_stoch_fast_level(wp, wn, view_dir, max_safe_bias, c, stoch);
    if (s.a > 0.5) {
      return s;
    }
    if (s.a > best.a) {
      best = s;
    }
  }
  return best;
}

// Mode 1 (irradiance-field) & multi-bounce smooth trilinear 4-clipmap irradiance lookup.
// Uses 1-tap hardware bilinear 6x6+2 octahedral irradiance atlas (64x faster than oct integration).
fn sample_rc_irradiance_field_level(
  wp: vec3<f32>,
  wn: vec3<f32>,
  eval_n: vec3<f32>,
  view_dir: vec3<f32>,
  max_safe_bias: f32,
  clipmap: u32,
) -> vec4<f32> {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let raw_bias = (wn * 0.2 + view_dir * 0.8) * (0.75 * spacing);
  let bias_len = length(raw_bias);
  let bias_vec = select(raw_bias, raw_bias * (max_safe_bias / max(bias_len, 1e-4)), bias_len > max_safe_bias);
  let bias_pos = wp + bias_vec;
  let f = bias_pos / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return vec4<f32>(0.0);
  }
  let base = vec3<i32>(floor(f));
  let frac = fract(f);
  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let trilin = wx * wy * wz;
        if (trilin <= 1e-6) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        let p_idx = rc_lookup_probe_index(lc, clipmap);
        let p_valid = select(0.0, saturate(rc_meta[p_idx].world_offset_valid.w), p_idx != RC_INVALID_PROBE_INDEX);
        if (p_valid <= 0.05) {
          continue;
        }
        let probe_pos = rc_probe_world_pos(origin_cell + lc, spacing, p_idx);
        let back_w = sample_rc_backface_weight(probe_pos - wp, wn, spacing);
        if (back_w <= 1e-4) {
          continue;
        }
        let vis_w = sample_rc_probe_visibility(p_idx, probe_pos, bias_pos, spacing);
        if (vis_w <= 1e-4) {
          continue;
        }
        let w = trilin * back_w * vis_w * p_valid;
        irr_sum += max(sample_rc_probe_irradiance(p_idx, eval_n).rgb, vec3<f32>(0.0)) * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-6) {
    return vec4<f32>(0.0);
  }
  let edge_x = min(f.x, max_c - f.x);
  let edge_y = min(f.y, max_c - f.y);
  let edge_z = min(f.z, max_c - f.z);
  let edge_fade = saturate(min(edge_x, min(edge_y, edge_z)) / 1.5);
  let cascade_cov = smoothstep(0.0, 0.015, w_sum) * edge_fade;
  return vec4<f32>(irr_sum / w_sum, cascade_cov);
}

fn sample_rc_irradiance_field(
  wp: vec3<f32>,
  wn: vec3<f32>,
  eval_n: vec3<f32>,
  u: LumenUniforms,
) -> vec4<f32> {
  if (u_rc.params2.y == 0u) {
    return vec4<f32>(0.0);
  }
  let to_cam = u.cam_pos_maxdist.xyz - wp;
  let cam_d = length(to_cam);
  let view_dir = select(wn, to_cam / cam_d, cam_d > 1e-4);
  let max_safe = min(cam_d * 0.45, 0.85);
  let num_clipmaps = u_rc.params0.y;
  var accum = vec4<f32>(0.0);
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let s = sample_rc_irradiance_field_level(wp, wn, eval_n, view_dir, max_safe, c);
    if (accum.a <= 0.005) {
      accum = s;
    } else if (s.a > 0.005) {
      let t = smoothstep(0.0, 0.999, accum.a);
      accum = vec4<f32>(mix(s.rgb, accum.rgb, t), max(accum.a, s.a));
    }
    if (accum.a >= 0.995) {
      return accum;
    }
  }
  return accum;
}

// UE 5.9.0 GetRadianceCacheCoverageWithClipmapBias for mid-air Translucency Volume froxels
// (no surface normal; searches clipmaps starting at clipmap_bias).
// Returns (cutoff_dist, covered_flag).
fn rc_compute_volume_cutoff(wp: vec3<f32>, clipmap_bias: u32, u: LumenUniforms) -> vec2<f32> {
  let max_dist = max(u.cam_pos_maxdist.w, 12.0);
  if (u_rc.params2.y == 0u) {
    return vec2<f32>(max_dist, 0.0);
  }
  let res = i32(u_rc.params0.x);
  let num_clipmaps = u_rc.params0.y;
  let start_c = min(clipmap_bias, num_clipmaps - 1u);
  let max_c = f32(res - 1);

  for (var c: u32 = start_c; c < num_clipmaps; c = c + 1u) {
    let origin_f = u_rc.clipmap_origin[c];
    let origin_cell = vec3<i32>(round(origin_f.xyz));
    let spacing = origin_f.w;
    let f = wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
    if (f.x < 0.5 || f.x > max_c - 0.5 || f.y < 0.5 || f.y > max_c - 0.5 || f.z < 0.5 || f.z > max_c - 0.5) {
      continue;
    }
    let base = vec3<i32>(floor(f));
    var any_valid = false;
    for (var dz = 0; dz <= 1; dz = dz + 1) {
      for (var dy = 0; dy <= 1; dy = dy + 1) {
        for (var dx = 0; dx <= 1; dx = dx + 1) {
          let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
          let p_idx = rc_lookup_probe_index(lc, c);
          if (p_idx != RC_INVALID_PROBE_INDEX && rc_meta[p_idx].world_offset_valid.w > 0.1) {
            any_valid = true;
          }
        }
      }
    }
    if (any_valid) {
      return vec2<f32>(min(max_dist, 2.0 * RC_SQRT3 * spacing), 1.0);
    }
  }
  return vec2<f32>(max_dist, 0.0);
}

fn sample_rc_radiance_parallax_volume_level(
  wp: vec3<f32>,
  rd: vec3<f32>,
  stoch: vec3<f32>,
  clipmap: u32,
) -> vec4<f32> {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let f = wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return vec4<f32>(0.0);
  }
  let base = vec3<i32>(floor(f));
  let frac = fract(f);

  // Stochastic 1-probe fast path (mid-air volume: Chebyshev visibility without surface-normal rejection).
  let sdx = select(0, 1, stoch.x < frac.x);
  let sdy = select(0, 1, stoch.y < frac.y);
  let sdz = select(0, 1, stoch.z < frac.z);
  let slc = clamp(base + vec3<i32>(sdx, sdy, sdz), vec3<i32>(0), vec3<i32>(res - 1));
  let sp_idx = rc_lookup_probe_index(slc, clipmap);
  if (sp_idx != RC_INVALID_PROBE_INDEX && rc_meta[sp_idx].world_offset_valid.w > 0.1) {
    let sp_pos = rc_probe_world_pos(origin_cell + slc, spacing, sp_idx);
    if (sample_rc_probe_visibility(sp_idx, sp_pos, wp, spacing) > 0.25) {
      let ssamp = SampleRadianceCacheProbeWithParallaxCorrection(sp_idx, sp_pos, wp, rd, spacing);
      if (ssamp.a > 0.0005) {
        return ssamp;
      }
    }
  }

  var rad_sum = vec3<f32>(0.0);
  var dist_sum = 0.0;
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let trilin = wx * wy * wz;
        if (trilin <= 1e-5) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        let p_idx = rc_lookup_probe_index(lc, clipmap);
        let p_valid = select(0.0, saturate(rc_meta[p_idx].world_offset_valid.w), p_idx != RC_INVALID_PROBE_INDEX);
        if (p_valid <= 0.05) {
          continue;
        }
        let probe_pos = rc_probe_world_pos(origin_cell + lc, spacing, p_idx);
        let vis_w = sample_rc_probe_visibility(p_idx, probe_pos, wp, spacing);
        if (vis_w <= 1e-4) {
          continue;
        }
        let samp = SampleRadianceCacheProbeWithParallaxCorrection(p_idx, probe_pos, wp, rd, spacing);
        if (samp.a <= 0.0005) {
          continue;
        }
        let w = trilin * vis_w * p_valid;
        rad_sum += samp.rgb * w;
        dist_sum += samp.a * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-5) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(rad_sum / w_sum, dist_sum / w_sum);
}

fn sample_rc_radiance_parallax_volume(
  wp: vec3<f32>,
  rd: vec3<f32>,
  stoch: vec3<f32>,
  clipmap_bias: u32,
) -> vec4<f32> {
  if (u_rc.params2.y == 0u) {
    return vec4<f32>(0.0);
  }
  let num_clipmaps = u_rc.params0.y;
  let start_c = min(clipmap_bias, num_clipmaps - 1u);
  for (var c: u32 = start_c; c < num_clipmaps; c = c + 1u) {
    let s = sample_rc_radiance_parallax_volume_level(wp, rd, stoch, c);
    if (s.a > 0.001) {
      return s;
    }
  }
  return vec4<f32>(0.0);
}
