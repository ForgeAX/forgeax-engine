
const SCENE_VELOCITY_BIAS: f32 = 32767.0 / 65535.0;
const SCENE_VELOCITY_SCALE: f32 = 0.2495;
const SCENE_VELOCITY_INVALID_MOTION: u32 = 0xffffffffu;

struct VisUniforms {
  inv_vp: mat4x4<f32>,
  clip_to_prev_clip: mat4x4<f32>,
  // x=mode, y=width, z=height, w=isOrtho
  mode_dims: vec4<f32>,
  // x=near, y=far, z=depthContrast, w=manualExposure
  depth_tuning: vec4<f32>,
  // x=aoChannel (0=r,1=g,2=b,3=a), y=hasRealAo (0/1), z=camPosX, w=camPosY
  ao_cam_xy: vec4<f32>,
  // x=camPosZ, y=oneOverPreExposure (<=0 -> 1.0), z=spDownsampleFactor (<=0 -> 16.0), w=0
  cam_z_pad: vec4<f32>,
};

struct RcParamsUniform {
  clipmap_origin: array<vec4<f32>, 4>,
  prev_clipmap_origin: array<vec4<f32>, 4>,
  params0: vec4<u32>,
  params1: vec4<u32>,
  params2: vec4<u32>,
  params3: vec4<f32>,
  params4: vec4<u32>,
  params5: vec4<u32>,
};

struct RcProbeMeta {
  world_cell_level: vec4<i32>,
  world_offset_valid: vec4<f32>,
  frames: vec4<u32>,
  reserved: vec4<u32>,
};

const RC_INVALID_PROBE_INDEX: u32 = 0xffffffffu;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_vis: VisUniforms;
@group(0) @binding(1) var t_scene: texture_2d<f32>;
#ifdef MSAA_DEPTH
@group(0) @binding(2) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(2) var t_depth: texture_depth_2d;
#endif
@group(0) @binding(3) var t_gbuf_normal: texture_2d<f32>;
@group(0) @binding(4) var t_gbuf_diffuse: texture_2d<f32>;
@group(0) @binding(5) var t_gbuf_mr: texture_2d<f32>;
@group(0) @binding(6) var t_dynamic_gi_gi: texture_2d<f32>;
@group(0) @binding(7) var t_dynamic_gi_refl: texture_2d<f32>;
@group(0) @binding(8) var t_dynamic_gi_rough_spec: texture_2d<f32>;
@group(0) @binding(9) var t_dynamic_gi_sp_oct: texture_2d<f32>;
@group(0) @binding(10) var t_dynamic_gi_rc_sh: texture_2d<f32>;
@group(0) @binding(11) var t_scene_velocity: texture_2d<u32>;
@group(0) @binding(12) var t_dynamic_gi_gi_geom: texture_2d<f32>;
@group(0) @binding(13) var t_screen_ao: texture_2d<f32>;
@group(0) @binding(14) var<uniform> u_ae: vec4<f32>;
@group(0) @binding(15) var<uniform> u_rc: RcParamsUniform;
@group(0) @binding(16) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(17) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(18) var t_dynamic_gi_rc_occ: texture_2d<f32>;
@group(0) @binding(19) var t_gbuf_emissive: texture_2d<f32>;

fn srgb_ch_to_linear(c: f32) -> f32 {
  let x = saturate(c);
  return select(pow((x + 0.055) / 1.055, 2.4), x / 12.92, x <= 0.04045);
}

fn data_to_linear(v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(srgb_ch_to_linear(v.r), srgb_ch_to_linear(v.g), srgb_ch_to_linear(v.b));
}

fn effective_exposure() -> f32 {
  return max(u_ae.x, 1e-4) * max(u_vis.depth_tuning.w, 1e-4);
}

fn load_f32_uv(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(tex, 0));
  let px = clamp(vec2<i32>(floor(uv * vec2<f32>(dims))), vec2<i32>(0), dims - vec2<i32>(1));
  return textureLoad(tex, px, 0);
}

fn load_f32_bilinear(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(tex, 0));
  let max_px = dims - vec2<i32>(1);
  let f = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(f));
  let frac = saturate(fract(f));
  let p00 = textureLoad(tex, clamp(base, vec2<i32>(0), max_px), 0);
  let p10 = textureLoad(tex, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), max_px), 0);
  let p01 = textureLoad(tex, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), max_px), 0);
  let p11 = textureLoad(tex, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), max_px), 0);
  return mix(mix(p00, p10, frac.x), mix(p01, p11, frac.x), frac.y);
}

fn decode_scene_velocity(word: u32) -> vec2<f32> {
  let curved = (unpack2x16unorm(word) - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
  return curved * abs(curved) * vec2<f32>(0.25, -0.25);
}

fn gi_history_heatmap(t_in: f32) -> vec3<f32> {
  let t = saturate(t_in);
  let c0 = vec3<f32>(0.95, 0.14, 0.08);
  let c1 = vec3<f32>(0.98, 0.72, 0.12);
  let c2 = vec3<f32>(0.12, 0.85, 0.68);
  let c3 = vec3<f32>(0.08, 0.42, 0.96);
  var srgb = c3;
  if (t < 0.3333) {
    srgb = mix(c0, c1, t * 3.0);
  } else if (t < 0.6667) {
    srgb = mix(c1, c2, (t - 0.3333) * 3.0);
  } else {
    srgb = mix(c2, c3, (t - 0.6667) * 3.0);
  }
  return data_to_linear(srgb);
}

fn background_checker(screen_px: vec2<i32>) -> vec3<f32> {
  let cell = (screen_px >> vec2<u32>(4u, 4u)) & vec2<i32>(1, 1);
  let odd = (cell.x ^ cell.y) == 1;
  let srgb = select(vec3<f32>(0.09, 0.10, 0.12), vec3<f32>(0.13, 0.145, 0.175), odd);
  return data_to_linear(srgb);
}

fn aces_preview(x: vec3<f32>) -> vec3<f32> {
  let v = max(x, vec3<f32>(0.0));
  return saturate((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14));
}

fn reconstruct_world_pos(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp = u_vis.inv_vp * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6);
}

fn vis_equi_area_encode(dir_in: vec3<f32>) -> vec2<f32> {
  let dir = normalize(dir_in);
  let ad = abs(dir);
  let r = sqrt(max(1.0 - ad.z, 0.0));
  let x = min(ad.x, ad.y) / (max(ad.x, ad.y) + 1e-20);
  const t1: f32 = 0.000004067585662467885;
  const t2: f32 = 0.6362265452740161;
  const t3: f32 = 0.006157201789828021;
  const t4: f32 = -0.24733373328126894;
  const t5: f32 = 0.08817706647753163;
  const t6: f32 = 0.04190388180291657;
  const t7: f32 = -0.02513909723434835;
  var phi = t6 + t7 * x;
  phi = t5 + phi * x;
  phi = t4 + phi * x;
  phi = t3 + phi * x;
  phi = t2 + phi * x;
  phi = t1 + phi * x;
  phi = select(phi, 1.0 - phi, ad.x < ad.y);
  var uv = vec2<f32>(r - phi * r, phi * r);
  if (dir.z < 0.0) {
    uv = vec2<f32>(1.0 - uv.y, 1.0 - uv.x);
  }
  uv.x *= select(1.0, -1.0, dir.x < 0.0);
  uv.y *= select(1.0, -1.0, dir.y < 0.0);
  return saturate(uv * 0.5 + vec2<f32>(0.5));
}

fn vis_load_tile_bilinear(tex: texture_2d<f32>, atlas_px_center: vec2<f32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(tex, 0));
  let max_px = dims - vec2<i32>(1);
  let f = atlas_px_center - vec2<f32>(0.5);
  let base = vec2<i32>(floor(f));
  let frac = saturate(fract(f));
  let p00 = textureLoad(tex, clamp(base, vec2<i32>(0), max_px), 0);
  let p10 = textureLoad(tex, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), max_px), 0);
  let p01 = textureLoad(tex, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), max_px), 0);
  let p11 = textureLoad(tex, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), max_px), 0);
  return mix(mix(p00, p10, frac.x), mix(p01, p11, frac.x), frac.y);
}

fn vis_rc_lookup_probe(lc: vec3<i32>, clipmap: u32) -> u32 {
  let res = u_rc.params0.x;
  let max_probes = u_rc.params0.z;
  let r = i32(res);
  if (lc.x < 0 || lc.x >= r || lc.y < 0 || lc.y >= r || lc.z < 0 || lc.z >= r) {
    return RC_INVALID_PROBE_INDEX;
  }
  let plane = res * res;
  let idx = clipmap * plane * res + u32(lc.z) * plane + u32(lc.y) * res + u32(lc.x);
  let p = rc_indir[idx];
  return select(RC_INVALID_PROBE_INDEX, p, p < max_probes);
}

fn vis_rc_pool_coord(probe_idx: u32) -> vec2<f32> {
  let pool_w = max(u_rc.params2.z, 1u);
  let pool_shift = u_rc.params2.w;
  return vec2<f32>(f32(probe_idx & (pool_w - 1u)), f32(probe_idx >> pool_shift));
}

fn vis_rc_probe_irr(probe_idx: u32, eval_n: vec3<f32>) -> vec3<f32> {
  let pc = vis_rc_pool_coord(probe_idx);
  let irr_int = u_rc.params3.w;
  let border_res = u_rc.params3.x;
  let oct_uv = vis_equi_area_encode(eval_n);
  let px_center = pc * border_res + vec2<f32>(1.0) + oct_uv * irr_int;
  return max(vis_load_tile_bilinear(t_dynamic_gi_rc_sh, px_center).rgb, vec3<f32>(0.0));
}

fn vis_rc_probe_visibility(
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
  let pc = vis_rc_pool_coord(probe_idx);
  let oct_res = f32(u_rc.params0.w);
  let border_res = u_rc.params3.z;
  let oct_uv = vis_equi_area_encode(dir_fp);
  let occ = vis_load_tile_bilinear(t_dynamic_gi_rc_occ, pc * border_res + vec2<f32>(1.0) + oct_uv * oct_res);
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

fn vis_sample_rc_surface_level(
  wp: vec3<f32>,
  wn: vec3<f32>,
  view_dir: vec3<f32>,
  max_safe_bias: f32,
  clipmap: u32,
) -> vec4<f32> {
  let res = i32(u_rc.params0.x);
  if (res <= 1) {
    return vec4<f32>(0.0);
  }
  let orig_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(orig_f.xyz));
  let spacing = max(orig_f.w, 1e-3);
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
        if (trilin <= 1e-5) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        let p_idx = vis_rc_lookup_probe(lc, clipmap);
        if (p_idx == RC_INVALID_PROBE_INDEX || rc_meta[p_idx].world_offset_valid.w < 0.5) {
          continue;
        }
        let probe_pos = (vec3<f32>(origin_cell + lc) + vec3<f32>(0.5)) * spacing + rc_meta[p_idx].world_offset_valid.xyz;
        let back_w = smoothstep(0.0, 0.25 * spacing, dot(probe_pos - wp, wn));
        if (back_w <= 1e-4) {
          continue;
        }
        let vis_w = vis_rc_probe_visibility(p_idx, probe_pos, bias_pos, spacing);
        if (vis_w <= 1e-4) {
          continue;
        }
        let w = trilin * back_w * vis_w;
        irr_sum += vis_rc_probe_irr(p_idx, wn) * w;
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
  return vec4<f32>(irr_sum / w_sum, smoothstep(0.0, 0.015, w_sum) * edge_fade);
}

fn glyph_pixel(ch: u32, gx: i32, gy: i32) -> bool {
  if (gx < 0 || gx >= 3 || gy < 0 || gy >= 5) { return false; }
  var bits: u32 = 0u;
  switch (ch) {
    case 65u: { bits = (2u << 12u) | (5u << 9u) | (7u << 6u) | (5u << 3u) | 5u; }
    case 66u: { bits = (6u << 12u) | (5u << 9u) | (6u << 6u) | (5u << 3u) | 6u; }
    case 67u: { bits = (3u << 12u) | (4u << 9u) | (4u << 6u) | (4u << 3u) | 3u; }
    case 68u: { bits = (6u << 12u) | (5u << 9u) | (5u << 6u) | (5u << 3u) | 6u; }
    case 69u: { bits = (7u << 12u) | (4u << 9u) | (6u << 6u) | (4u << 3u) | 7u; }
    case 70u: { bits = (7u << 12u) | (4u << 9u) | (6u << 6u) | (4u << 3u) | 4u; }
    case 71u: { bits = (3u << 12u) | (4u << 9u) | (5u << 6u) | (5u << 3u) | 3u; }
    case 72u: { bits = (5u << 12u) | (5u << 9u) | (7u << 6u) | (5u << 3u) | 5u; }
    case 73u: { bits = (7u << 12u) | (2u << 9u) | (2u << 6u) | (2u << 3u) | 7u; }
    case 76u: { bits = (4u << 12u) | (4u << 9u) | (4u << 6u) | (4u << 3u) | 7u; }
    case 77u: { bits = (5u << 12u) | (7u << 9u) | (5u << 6u) | (5u << 3u) | 5u; }
    case 78u: { bits = (5u << 12u) | (7u << 9u) | (7u << 6u) | (5u << 3u) | 5u; }
    case 79u: { bits = (2u << 12u) | (5u << 9u) | (5u << 6u) | (5u << 3u) | 2u; }
    case 80u: { bits = (6u << 12u) | (5u << 9u) | (6u << 6u) | (4u << 3u) | 4u; }
    case 82u: { bits = (6u << 12u) | (5u << 9u) | (6u << 6u) | (5u << 3u) | 5u; }
    case 83u: { bits = (3u << 12u) | (4u << 9u) | (2u << 6u) | (1u << 3u) | 6u; }
    case 84u: { bits = (7u << 12u) | (2u << 9u) | (2u << 6u) | (2u << 3u) | 2u; }
    default: { bits = 0u; }
  }
  let shift = u32((4 - gy) * 3 + (2 - gx));
  return ((bits >> shift) & 1u) != 0u;
}

fn tile_label_char(tile_idx: u32, char_idx: i32) -> u32 {
  switch (tile_idx) {
    case 0u: {
      if (char_idx == 0) { return 76u; }
      if (char_idx == 1) { return 73u; }
      if (char_idx == 2) { return 84u; }
      return 0u;
    }
    case 1u: {
      if (char_idx == 0) { return 66u; }
      if (char_idx == 1) { return 65u; }
      if (char_idx == 2) { return 83u; }
      if (char_idx == 3) { return 69u; }
      return 0u;
    }
    case 2u: {
      if (char_idx == 0) { return 78u; }
      if (char_idx == 1) { return 79u; }
      if (char_idx == 2) { return 82u; }
      if (char_idx == 3) { return 77u; }
      return 0u;
    }
    case 3u: {
      if (char_idx == 0) { return 77u; }
      if (char_idx == 1) { return 69u; }
      if (char_idx == 2) { return 84u; }
      return 0u;
    }
    case 4u: {
      if (char_idx == 0) { return 82u; }
      if (char_idx == 1) { return 71u; }
      if (char_idx == 2) { return 72u; }
      return 0u;
    }
    case 5u: {
      if (char_idx == 0) { return 77u; }
      if (char_idx == 1) { return 65u; }
      if (char_idx == 2) { return 79u; }
      return 0u;
    }
    case 6u: {
      if (char_idx == 0) { return 83u; }
      if (char_idx == 1) { return 65u; }
      if (char_idx == 2) { return 79u; }
      return 0u;
    }
    case 7u: {
      if (char_idx == 0) { return 69u; }
      if (char_idx == 1) { return 77u; }
      if (char_idx == 2) { return 73u; }
      if (char_idx == 3) { return 83u; }
      return 0u;
    }
    default: {
      if (char_idx == 0) { return 68u; }
      if (char_idx == 1) { return 80u; }
      if (char_idx == 2) { return 84u; }
      if (char_idx == 3) { return 72u; }
      return 0u;
    }
  }
}

fn dynamic_gi_overview_label_char(tile_idx: u32, char_idx: i32, has_rc: bool) -> u32 {
  switch (tile_idx) {
    case 0u: {
      if (char_idx == 0) { return 76u; }
      if (char_idx == 1) { return 73u; }
      if (char_idx == 2) { return 84u; }
      return 0u;
    }
    case 1u: {
      if (char_idx == 0) { return 71u; }
      if (char_idx == 1) { return 73u; }
      return 0u;
    }
    case 2u: {
      if (char_idx == 0) { return 82u; }
      if (char_idx == 1) { return 69u; }
      if (char_idx == 2) { return 70u; }
      if (char_idx == 3) { return 76u; }
      return 0u;
    }
    default: {
      if (has_rc) {
        if (char_idx == 0) { return 82u; }
        if (char_idx == 1) { return 67u; }
        return 0u;
      }
      if (char_idx == 0) { return 83u; }
      if (char_idx == 1) { return 80u; }
      return 0u;
    }
  }
}

fn dynamic_gi_perf_cost_ramp(cost_in: f32) -> vec3<f32> {
  let t = saturate(cost_in);
  let c0 = vec3<f32>(0.08, 0.56, 0.32); // Low cost: rough Screen Probe reuse
  let c1 = vec3<f32>(0.94, 0.78, 0.14); // Medium cost: glossy transition / adaptive probes
  let c2 = vec3<f32>(0.96, 0.24, 0.12); // High cost: dedicated reflection rays
  let c3 = vec3<f32>(0.95, 0.12, 0.72); // Peak cost: dedicated reflection + adaptive probe hot spot
  var srgb = c3;
  if (t < 0.35) {
    srgb = mix(c0, c1, t / 0.35);
  } else if (t < 0.72) {
    srgb = mix(c1, c2, (t - 0.35) / 0.37);
  } else {
    srgb = mix(c2, c3, (t - 0.72) / 0.28);
  }
  return data_to_linear(srgb);
}

fn evaluate_channel(mode: u32, sample_uv: vec2<f32>, screen_px: vec2<i32>) -> vec3<f32> {
  let inv_pre_exp = select(1.0, u_vis.cam_z_pad.y, u_vis.cam_z_pad.y > 0.0);
  let lit_col = load_f32_uv(t_scene, sample_uv).rgb * inv_pre_exp;
  let exp_mul = effective_exposure();

  if (mode == 0u || mode == 15u) {
    // Mode 15 (3D radiance-cache) renders auto-exposed lit scene here; Pass 2 overlays 3D probe spheres.
    return aces_preview(lit_col * exp_mul);
  }
  if (mode == 14u) {
    // t_dynamic_gi_sp_oct stores uniform screen probes in the top (grid_h * oct_res) rows
    // and adaptive overflow probes below them (atlas_h = grid_h + ceil(grid_h / 2)).
    // Map full-screen sample_uv into the screen-aligned uniform probe region so probes
    // fill 100% of the viewport at 1:1 aspect ratio without vertical squashing.
    let sp_dims = vec2<i32>(textureDimensions(t_dynamic_gi_sp_oct, 0));
    let scene_dims = vec2<i32>(textureDimensions(t_scene, 0));
    let sp_ds_f = select(16.0, u_vis.cam_z_pad.z, u_vis.cam_z_pad.z > 0.5);
    let sp_ds = max(1, i32(round(sp_ds_f)));
    let grid_w = max(1, (scene_dims.x + sp_ds - 1) / sp_ds);
    var sp_px = clamp(vec2<i32>(floor(sample_uv * vec2<f32>(sp_dims))), vec2<i32>(0), sp_dims - vec2<i32>(1));
    if (sp_dims.x >= grid_w && sp_dims.y > 1) {
      let oct_res = f32(sp_dims.x) / f32(grid_w);
      let uniform_px = sample_uv * vec2<f32>(scene_dims) * (oct_res / f32(sp_ds));
      sp_px = clamp(vec2<i32>(floor(uniform_px)), vec2<i32>(0), sp_dims - vec2<i32>(1));
    }
    let sp = textureLoad(t_dynamic_gi_sp_oct, sp_px, 0);
    return aces_preview(sp.rgb * inv_pre_exp * exp_mul);
  }
  if (mode == 19u) {
    // Mode 19 (radiance-cache-atlas): 128x64 sparse physical probe pool.
    // Free slots are dark charcoal, invalid/inside-wall probes are crimson, and active valid
    // probes display their actual 6x6 octahedral irradiance miniature.
    if (u_rc.params2.y == 0u) {
      return background_checker(screen_px);
    }
    let pool_w = max(u_rc.params2.z, 1u);
    let pool_h = max(u_rc.params4.x, 1u);
    let cell_f = sample_uv * vec2<f32>(f32(pool_w), f32(pool_h));
    let cell = clamp(vec2<u32>(floor(cell_f)), vec2<u32>(0u), vec2<u32>(pool_w - 1u, pool_h - 1u));
    let local_uv = fract(cell_f);
    let probe_idx = cell.y * pool_w + cell.x;
    if (probe_idx >= u_rc.params0.z) {
      return data_to_linear(vec3<f32>(0.04, 0.045, 0.055));
    }
    let pm = rc_meta[probe_idx];
    if (pm.frames.z == 0u) {
      let blk = ((cell.x >> 3u) ^ (cell.y >> 3u)) & 1u;
      let bg = select(vec3<f32>(0.055, 0.062, 0.078), vec3<f32>(0.072, 0.082, 0.102), blk == 1u);
      return data_to_linear(bg);
    }
    if (pm.world_offset_valid.w < 0.5) {
      return data_to_linear(vec3<f32>(0.30, 0.04, 0.06));
    }
    let irr_int = u_rc.params3.w;
    let border_res = u_rc.params3.x;
    let px_center = vec2<f32>(cell) * border_res + vec2<f32>(1.0) + local_uv * irr_int;
    let irr = max(vis_load_tile_bilinear(t_dynamic_gi_rc_sh, px_center).rgb, vec3<f32>(0.0));
    return aces_preview(irr * 0.18 * exp_mul);
  }

#ifdef MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let d_px = clamp(vec2<i32>(floor(sample_uv * vec2<f32>(d_dims))), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, d_px, 0);

  let g_dims = vec2<i32>(textureDimensions(t_gbuf_normal, 0));
  let g_px = clamp(vec2<i32>(floor(sample_uv * vec2<f32>(g_dims))), vec2<i32>(0), g_dims - vec2<i32>(1));
  let g_norm = textureLoad(t_gbuf_normal, g_px, 0);
  let g_diff = textureLoad(t_gbuf_diffuse, g_px, 0);
  let g_mr = textureLoad(t_gbuf_mr, g_px, 0);

  let valid = depth > 0.0 && g_norm.w > 0.5;
  if (!valid) {
    if (mode == 10u || mode == 18u) {
      return aces_preview(lit_col * exp_mul);
    }
    if (mode == 21u) {
      return aces_preview(lit_col * exp_mul) * 0.22;
    }
    return background_checker(screen_px);
  }

  let base_linear = saturate(g_diff.rgb);
  let wn_len = length(g_norm.xyz);
  let world_n = select(vec3<f32>(0.0, 1.0, 0.0), g_norm.xyz / wn_len, wn_len > 1e-5);
  let metallic = saturate(g_mr.r);
  let roughness = saturate(g_mr.g);
  let mat_ao = saturate(g_mr.b);

  switch (mode) {
    case 1u: {
      return base_linear;
    }
    case 2u: {
      return data_to_linear(saturate(world_n * 0.5 + 0.5));
    }
    case 3u: {
      let inv_d = 1.0 / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let d_rx = textureLoad(t_depth, clamp(d_px + vec2<i32>(1, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
      let d_ry = textureLoad(t_depth, clamp(d_px + vec2<i32>(0, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
      var gn = world_n;
      if (d_rx > 0.0 && d_ry > 0.0) {
        let p0 = reconstruct_world_pos(sample_uv, depth);
        let px = reconstruct_world_pos(sample_uv + vec2<f32>(inv_d.x, 0.0), d_rx);
        let py = reconstruct_world_pos(sample_uv + vec2<f32>(0.0, inv_d.y), d_ry);
        let cr = cross(py - p0, px - p0);
        let cl = length(cr);
        if (cl > 1e-6) {
          let cand = cr / cl;
          gn = select(-cand, cand, dot(cand, world_n) >= 0.0);
        }
      }
      return data_to_linear(saturate(gn * 0.5 + 0.5));
    }
    case 4u: {
      return data_to_linear(vec3<f32>(metallic));
    }
    case 5u: {
      return data_to_linear(vec3<f32>(roughness));
    }
    case 6u: {
      return data_to_linear(vec3<f32>(mat_ao));
    }
    case 7u: {
      if (u_vis.ao_cam_xy.y > 0.5) {
        let ao_s = load_f32_bilinear(t_screen_ao, sample_uv);
        let ch = u32(u_vis.ao_cam_xy.x + 0.5);
        var ao_v = ao_s.r;
        if (ch == 1u) {
          ao_v = ao_s.g;
        } else if (ch == 2u) {
          ao_v = ao_s.b;
        } else if (ch == 3u) {
          ao_v = ao_s.a;
        }
        return data_to_linear(vec3<f32>(saturate(ao_v)));
      }
      return data_to_linear(vec3<f32>(mat_ao));
    }
    case 8u: {
      let em = max(load_f32_uv(t_gbuf_emissive, sample_uv).rgb, vec3<f32>(0.0));
      return aces_preview(em);
    }
    case 9u: {
      // Reverse-Z depth linearization: depth=1.0 at near, depth=0.0 at far.
      let near_p = max(u_vis.depth_tuning.x, 1e-4);
      let far_p = max(u_vis.depth_tuning.y, near_p + 1e-3);
      var dist = (near_p * far_p) / max(near_p + depth * (far_p - near_p), 1e-6);
      if (u_vis.mode_dims.w > 0.5) {
        dist = far_p - depth * (far_p - near_p);
      }
      let vis = saturate(1.0 / (1.0 + max(dist, 0.0) * u_vis.depth_tuning.z));
      return data_to_linear(vec3<f32>(vis));
    }
    case 10u: {
      let albedo_safe = max(base_linear, vec3<f32>(0.06));
      // A post-lighting approximation. Indirect terms already include AO;
      // applying it here again would also occlude direct lighting.
      let lighting = lit_col / albedo_safe;
      return aces_preview(lighting * 0.18 * exp_mul);
    }
    case 12u: {
      // Preview pre-exposed E / pi on a neutral 18% receiver before the material response.
      let gi = load_f32_uv(t_dynamic_gi_gi, sample_uv);
      return aces_preview(gi.rgb * inv_pre_exp * 0.18 * exp_mul);
    }
    case 13u: {
      // Display incoming specular radiance at 25% preview reflectance so HDR sky/courtyard highlights do not clip.
      let refl = load_f32_uv(t_dynamic_gi_refl, sample_uv);
      let rough_spec = load_f32_uv(t_dynamic_gi_rough_spec, sample_uv);
      let refl_alpha = saturate((0.40 - roughness) / 0.12);
      let combined_refl = mix(rough_spec.rgb, refl.rgb, refl_alpha) * inv_pre_exp;
      return aces_preview(combined_refl * 0.25 * exp_mul);
    }
    case 16u: {
      let gi_geom = load_f32_uv(t_dynamic_gi_gi_geom, sample_uv);
      let num_frames = floor(max(gi_geom.w, 0.0) / 32.0) * 0.25;
      return gi_history_heatmap(num_frames / 10.0);
    }
    case 17u: {
      let v_dims = vec2<i32>(textureDimensions(t_scene_velocity, 0));
      let v_px = clamp(vec2<i32>(floor(sample_uv * vec2<f32>(v_dims))), vec2<i32>(0), v_dims - vec2<i32>(1));
      let vel_u32 = textureLoad(t_scene_velocity, v_px, 0).x;
      if (vel_u32 == SCENE_VELOCITY_INVALID_MOTION) {
        return data_to_linear(vec3<f32>(1.0, 0.1, 0.85));
      }
      var vel = vec2<f32>(0.0, 0.0);
      if (vel_u32 != 0u) {
        vel = decode_scene_velocity(vel_u32);
      } else {
        let ndc_curr = vec4<f32>(sample_uv.x * 2.0 - 1.0, (1.0 - sample_uv.y) * 2.0 - 1.0, depth, 1.0);
        let prev_clip = u_vis.clip_to_prev_clip * ndc_curr;
        if (prev_clip.w > 1e-4) {
          let prev_ndc = prev_clip.xyz / prev_clip.w;
          let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
          vel = sample_uv - prev_uv;
        }
      }
      let vel_vis = vel * 32.0;
      let vis = vec3<f32>(
        saturate(max(vel_vis.x, 0.0)),
        saturate(max(vel_vis.y, 0.0)),
        saturate(max(-vel_vis.x, 0.0) + max(-vel_vis.y, 0.0)),
      );
      return data_to_linear(vis);
    }
    case 18u: {
      // Mode 18 (radiance-cache-surface): 4-clipmap Sparse Radiance Cache 6x6+2 irradiance on surfaces.
      if (u_rc.params2.y == 0u) {
        return background_checker(screen_px);
      }
      let wp = reconstruct_world_pos(sample_uv, depth);
      let cam_pos = vec3<f32>(u_vis.ao_cam_xy.z, u_vis.ao_cam_xy.w, u_vis.cam_z_pad.x);
      let to_cam = cam_pos - wp;
      let cam_d = length(to_cam);
      let view_dir = select(world_n, to_cam / cam_d, cam_d > 1e-4);
      let max_safe = min(cam_d * 0.45, 0.85);
      let num_clipmaps = min(u_rc.params0.y, 4u);
      var rc_irr = vec4<f32>(0.0);
      for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
        let s = vis_sample_rc_surface_level(wp, world_n, view_dir, max_safe, c);
        if (rc_irr.a <= 0.005) {
          rc_irr = s;
        } else if (s.a > 0.005) {
          let t = smoothstep(0.0, 0.999, rc_irr.a);
          rc_irr = vec4<f32>(mix(s.rgb, rc_irr.rgb, t), max(rc_irr.a, s.a));
        }
        if (rc_irr.a >= 0.995) {
          break;
        }
      }
      if (rc_irr.a <= 0.005) {
        return data_to_linear(vec3<f32>(0.16, 0.04, 0.14));
      }
      return aces_preview(rc_irr.rgb * 0.18 * exp_mul);
    }
    case 21u: {
      // Mode 21 (dynamic-gi-performance-overview): DynamicGiVisualize Performance Overview
      // visualizing dedicated reflection ray tier (roughness/metallic) + Screen Probe adaptive/fast-update cost.
      let refl_tier = saturate((0.40 - roughness) / 0.28);
      let mirror_boost = select(0.0, 0.18, roughness <= 0.15 || metallic > 0.75);
      let gi_geom = load_f32_uv(t_dynamic_gi_gi_geom, sample_uv);
      let num_frames = floor(max(gi_geom.w, 0.0) / 32.0) * 0.25;
      let history_churn = saturate(1.0 - num_frames / 8.0);
      let d_rx = textureLoad(t_depth, clamp(d_px + vec2<i32>(1, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
      let d_ry = textureLoad(t_depth, clamp(d_px + vec2<i32>(0, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
      let depth_grad = max(abs(depth - d_rx), abs(depth - d_ry)) / max(depth, 1e-4);
      let adaptive_cost = saturate(depth_grad * 12.0) * 0.35 + history_churn * 0.25;
      let total_cost = saturate(refl_tier * 0.62 + mirror_boost + adaptive_cost);
      let heat = dynamic_gi_perf_cost_ramp(total_cost);
      let backdrop = aces_preview(lit_col * exp_mul) * 0.25;
      return mix(backdrop, heat, 0.78);
    }
    default: {
      return base_linear;
    }
  }
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let mode = u32(u_vis.mode_dims.x + 0.5);
  let screen_px = vec2<i32>(floor(in.pos.xy));

  if (mode == 20u) {
    // Mode 20 (dynamic-gi-overview): 2x2 composite overview
    // (TL: Lit Scene, TR: Indirect GI, BL: Reflections, BR: Radiance Cache Surface / Screen Probes).
    let grid = vec2<f32>(2.0, 2.0);
    let scaled = in.uv * grid;
    let tile_coord = clamp(vec2<u32>(floor(scaled)), vec2<u32>(0u), vec2<u32>(1u));
    let local_uv = fract(scaled);
    let tile_idx = tile_coord.y * 2u + tile_coord.x;
    let has_rc = u_rc.params2.y != 0u;
    var tile_mode: u32 = 0u;
    if (tile_idx == 1u) {
      tile_mode = 12u;
    } else if (tile_idx == 2u) {
      tile_mode = 13u;
    } else if (tile_idx == 3u) {
      tile_mode = select(14u, 18u, has_rc);
    }
    let out_size = vec2<f32>(max(u_vis.mode_dims.y, 1.0), max(u_vis.mode_dims.z, 1.0));
    let tile_size = out_size / grid;
    let tile_px = vec2<i32>(floor(local_uv * tile_size));
    let tile_max = vec2<i32>(floor(tile_size));
    if (tile_px.x <= 0 || tile_px.y <= 0 || tile_px.x >= tile_max.x - 1 || tile_px.y >= tile_max.y - 1) {
      return vec4<f32>(data_to_linear(vec3<f32>(0.22, 0.25, 0.30)), 1.0);
    }
    var color = evaluate_channel(tile_mode, local_uv, screen_px);
    let pill_x = tile_px.x - 6;
    let pill_y = tile_px.y - 6;
    if (pill_x >= 0 && pill_x < 36 && pill_y >= 0 && pill_y < 14) {
      color = color * 0.22;
      let tx = (pill_x - 3) / 2;
      let ty = (pill_y - 2) / 2;
      if (tx >= 0 && ty >= 0 && ty < 5) {
        let char_idx = tx / 4;
        let gx = tx % 4;
        if (char_idx >= 0 && char_idx < 4 && gx < 3) {
          let ch = dynamic_gi_overview_label_char(tile_idx, char_idx, has_rc);
          if (ch != 0u && glyph_pixel(ch, gx, ty)) {
            color = data_to_linear(vec3<f32>(0.96, 0.92, 0.55));
          }
        }
      }
    }
    return vec4<f32>(color, 1.0);
  }

  if (mode != 11u) {
    return vec4<f32>(evaluate_channel(mode, in.uv, screen_px), 1.0);
  }

  let grid = vec2<f32>(3.0, 3.0);
  let scaled = in.uv * grid;
  let tile_coord = clamp(vec2<u32>(floor(scaled)), vec2<u32>(0u), vec2<u32>(2u));
  let local_uv = fract(scaled);
  let tile_idx = tile_coord.y * 3u + tile_coord.x;

  var tile_mode: u32 = 0u;
  switch (tile_idx) {
    case 0u: { tile_mode = 0u; }
    case 1u: { tile_mode = 1u; }
    case 2u: { tile_mode = 2u; }
    case 3u: { tile_mode = 4u; }
    case 4u: { tile_mode = 5u; }
    case 5u: { tile_mode = 6u; }
    case 6u: { tile_mode = 7u; }
    case 7u: { tile_mode = 8u; }
    default: { tile_mode = 9u; }
  }

  let out_size = vec2<f32>(max(u_vis.mode_dims.y, 1.0), max(u_vis.mode_dims.z, 1.0));
  let tile_size = out_size / grid;
  let tile_px = vec2<i32>(floor(local_uv * tile_size));
  let tile_max = vec2<i32>(floor(tile_size));

  if (tile_px.x <= 0 || tile_px.y <= 0 || tile_px.x >= tile_max.x - 1 || tile_px.y >= tile_max.y - 1) {
    return vec4<f32>(data_to_linear(vec3<f32>(0.22, 0.25, 0.30)), 1.0);
  }

  var color = evaluate_channel(tile_mode, local_uv, screen_px);
  let pill_x = tile_px.x - 6;
  let pill_y = tile_px.y - 6;
  if (pill_x >= 0 && pill_x < 36 && pill_y >= 0 && pill_y < 14) {
    color = color * 0.22;
    let tx = (pill_x - 3) / 2;
    let ty = (pill_y - 2) / 2;
    if (tx >= 0 && ty >= 0 && ty < 5) {
      let char_idx = tx / 4;
      let gx = tx % 4;
      if (char_idx >= 0 && char_idx < 4 && gx < 3) {
        let ch = tile_label_char(tile_idx, char_idx);
        if (ch != 0u && glyph_pixel(ch, gx, ty)) {
          color = data_to_linear(vec3<f32>(0.96, 0.92, 0.55));
        }
      }
    }
  }
  return vec4<f32>(color, 1.0);
}
