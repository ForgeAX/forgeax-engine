
// Pass RC-9: Indirect 6-neighbor bidirectional depth-occlusion spatial filter on ONLY traced probes
// (UE 5.8.1 FilterProbeRadianceWithGatherCS, LumenRadianceCache.usf:1007-1126).
// Reads t_rc_raw_rad and writes compact out_rc_temp_rad (never feeds back into raw history).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(3) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(4) var<storage, read> rc_trace_list: array<RcTraceEntry>;
@group(0) @binding(5) var t_rc_raw_rad: texture_2d<f32>;
@group(0) @binding(6) var out_rc_temp_rad: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var t_rc_final_rad_prev: texture_2d<f32>;

fn load_raw_oct_dir(probe_idx: u32, dir: vec3<f32>, oct_res: i32) -> vec4<f32> {
  let pool_coord = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w);
  let uv = rc_equi_area_encode(dir);
  let oc = clamp(vec2<i32>(floor(uv * f32(oct_res))), vec2<i32>(0), vec2<i32>(oct_res - 1));
  return textureLoad(t_rc_raw_rad, pool_coord * oct_res + oc, 0);
}

fn load_raw_oct_bilinear(probe_idx: u32, dir: vec3<f32>, oct_res: i32) -> vec4<f32> {
  let pool_base = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w) * oct_res;
  let oct_f = rc_equi_area_encode(dir) * f32(oct_res) - vec2<f32>(0.5);
  let obase = vec2<i32>(floor(oct_f));
  let ofrac = saturate(fract(oct_f));
  var rad_sum = vec3<f32>(0.0);
  var d_sum = 0.0;
  var w_sum = 0.0;
  for (var oy = 0; oy <= 1; oy = oy + 1) {
    let wy = select(1.0 - ofrac.y, ofrac.y, oy == 1);
    for (var ox = 0; ox <= 1; ox = ox + 1) {
      let wx = select(1.0 - ofrac.x, ofrac.x, ox == 1);
      let w = wx * wy;
      let oc = oct_wrap_n(obase + vec2<i32>(ox, oy), oct_res);
      let s = textureLoad(t_rc_raw_rad, pool_base + oc, 0);
      let s_d = lumen_sanitize_f32(s.a, -65000.0, 65000.0, 0.0);
      if (s_d > 0.0005) {
        rad_sum += lumen_sanitize_rgb(s.rgb) * w;
        d_sum += s_d * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-4) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(rad_sum / w_sum, d_sum / w_sum);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let oct_res_u = max(u_rc.params0.w, 8u);
  let oct_res = i32(oct_res_u);
  let tiles_per_axis = max(oct_res_u / 8u, 1u);
  let tiles_per_probe = tiles_per_axis * tiles_per_axis;
  let tile_idx = wid.x;
  let trace_idx = wid.y;
  if (trace_idx >= u_rc.params1.z || tile_idx >= tiles_per_probe) {
    return;
  }
  let entry = rc_trace_list[trace_idx];
  let probe_idx = entry.info.x;
  let clipmap = entry.info.y;
  let temp_slot = entry.info.w;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }

  let tile_x = i32(tile_idx % tiles_per_axis);
  let tile_y = i32(tile_idx / tiles_per_axis);
  let oct_coord = vec2<i32>(tile_x * 8 + i32(lid.x), tile_y * 8 + i32(lid.y));
  let pool_base = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w) * oct_res;
  let temp_base = rc_pool_coord(temp_slot, u_rc.params4.y, u_rc.params4.z) * oct_res;

  let c = textureLoad(t_rc_raw_rad, pool_base + oct_coord, 0);
  let c_d = lumen_sanitize_f32(c.a, -65000.0, 65000.0, 0.0);
  // Preserve backface (negative alpha) and untraced (zero alpha) verbatim for rc-finalize ProbeValid.
  if (c_d <= 0.0005) {
    textureStore(out_rc_temp_rad, temp_base + oct_coord, vec4<f32>(0.0, 0.0, 0.0, c_d));
    return;
  }

  let spacing = entry.world_center_spacing.w;
  let probe_pos = entry.world_center_spacing.xyz + rc_meta[probe_idx].world_offset_valid.xyz;
  let origin_cell = vec3<i32>(round(u_rc.clipmap_origin[clipmap].xyz));
  let wc = rc_meta[probe_idx].world_cell_level.xyz;
  let lc = wc - origin_cell;
  let res = i32(u_rc.params0.x);
  let max_probes = u_rc.params0.z;

  let rd = rc_equi_area_decode((vec2<f32>(oct_coord) + vec2<f32>(0.5)) / f32(oct_res));
  let c_hit_t = c_d;
  let c_hit_pos = probe_pos + rd * c_hit_t;
  let max_dist = min(max(u_lumen.cam_pos_maxdist.w, spacing * 24.0), 250.0);
  let is_sky = c_hit_t >= 50000.0 || c_hit_t >= max_dist * 0.92;

  var rad_sum = lumen_sanitize_rgb(c.rgb);
  var w_sum = 1.0;

  let offsets = array<vec3<i32>, 6>(
    vec3<i32>(-1, 0, 0),
    vec3<i32>(1, 0, 0),
    vec3<i32>(0, -1, 0),
    vec3<i32>(0, 1, 0),
    vec3<i32>(0, 0, -1),
    vec3<i32>(0, 0, 1),
  );

  let rc_epoch = u_rc.params5.x;
  let frame_num = u_rc.params1.x;
  for (var k = 0; k < 6; k = k + 1) {
    let off = offsets[k];
    let nlc = lc + off;
    if (nlc.x < 0 || nlc.x >= res || nlc.y < 0 || nlc.y >= res || nlc.z < 0 || nlc.z >= res) {
      continue;
    }
    let n_idx = rc_indir[rc_indir_index(nlc, clipmap, u_rc.params0.x)];
    if (
      n_idx >= max_probes ||
      rc_meta[n_idx].frames.y == RC_FRAME_NEVER_TRACED ||
      ((rc_epoch != 0u) && (rc_meta[n_idx].reserved.y != rc_epoch) && (rc_meta[n_idx].frames.y != frame_num))
    ) {
      continue;
    }
    let nwc = origin_cell + nlc;
    let n_pos = (vec3<f32>(nwc) + vec3<f32>(0.5)) * spacing + rc_meta[n_idx].world_offset_valid.xyz;
    let c2n_vec = n_pos - probe_pos;
    let c2n_dist = length(c2n_vec);
    if (c2n_dist <= 0.05) {
      continue;
    }
    let dir_c2n = c2n_vec / c2n_dist;

    // Bidirectional line-of-sight check between probe and neighbor.
    let c2n_d = load_raw_oct_dir(probe_idx, dir_c2n, oct_res).a;
    if (c2n_d <= 0.0005 || c2n_d < c2n_dist * 0.95) {
      continue;
    }
    let n2c_d = load_raw_oct_dir(n_idx, -dir_c2n, oct_res).a;
    if (n2c_d <= 0.0005 || n2c_d < c2n_dist * 0.95) {
      continue;
    }

    if (is_sky) {
      let n_base = rc_pool_coord(n_idx, u_rc.params2.z, u_rc.params2.w) * oct_res;
      let ns = textureLoad(t_rc_raw_rad, n_base + oct_coord, 0);
      let ns_d = lumen_sanitize_f32(ns.a, -65000.0, 65000.0, 0.0);
      if (ns_d >= 50000.0 || ns_d >= max_dist * 0.85) {
        rad_sum += lumen_sanitize_rgb(ns.rgb) * 0.5;
        w_sum += 0.5;
      }
    } else {
      let n_to_hit = c_hit_pos - n_pos;
      let n_to_hit_len = length(n_to_hit);
      if (n_to_hit_len <= 0.05) {
        continue;
      }
      let n_dir = n_to_hit / n_to_hit_len;
      let cos_ang = dot(n_dir, rd);
      if (cos_ang < 0.9063) {
        continue;
      }
      let ns = load_raw_oct_bilinear(n_idx, n_dir, oct_res);
      if (ns.a <= 0.0005) {
        continue;
      }
      if (ns.a < n_to_hit_len * 0.85 || abs(ns.a - n_to_hit_len) > max(spacing * 1.25, n_to_hit_len * 0.30)) {
        continue;
      }
      let ang_w = saturate((cos_ang - 0.9063) / (1.0 - 0.9063));
      let w = 0.5 * ang_w;
      rad_sum += lumen_sanitize_rgb(ns.rgb) * w;
      w_sum += w;
    }
  }

  var final_rad = lumen_sanitize_rgb(rad_sum / w_sum);
  var final_hit_t = lumen_sanitize_f32(c_hit_t, 0.0, 65000.0, 0.0);
  // UE 5.9.0 LumenRadianceCache.usf:1026-1035: Sparse Radiance Cache temporal accumulation
  // (MaxFramesAccumulated = 4 for opaque RC, 1 for dedicated TV RC to avoid double temporal lag).
  let raw_max_frames = (u_rc.params4.w >> 8u) & 0xffu;
  let is_tv_rc = (u_rc.params4.w & 4u) != 0u;
  let max_frames_u = select(raw_max_frames, select(4u, 1u, is_tv_rc), raw_max_frames == 0u);
  let stale_epoch = (rc_epoch != 0u) && (rc_meta[probe_idx].reserved.y != rc_epoch);
  let accum_cnt = select(rc_meta[probe_idx].reserved.x, 0u, stale_epoch);
  if (accum_cnt > 0u && max_frames_u > 1u) {
    let max_mip = (u_rc.params4.w >> 16u) & 0xfu;
    let final_oct_res = select(i32(round(u_rc.params3.y)), oct_res + 2, max_mip == 0u);
    let rad_border = max((final_oct_res - oct_res) / 2, 1);
    let prev_base = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w) * final_oct_res;
    let prev_s = textureLoad(t_rc_final_rad_prev, prev_base + oct_coord + vec2<i32>(rad_border, rad_border), 0);
    let prev_finite = (prev_s.a > 0.0005) && all((prev_s >= vec4<f32>(-1e30)) & (prev_s <= vec4<f32>(1e30)));
    if (prev_finite) {
      let prev_d = min(prev_s.a, 65000.0);
      let cur_d = final_hit_t;
      let prev_is_sky = prev_d >= 50000.0;
      let cur_is_sky = cur_d >= 50000.0;
      let sky_mismatch = prev_is_sky != cur_is_sky;
      let depth_jump = !prev_is_sky && !cur_is_sky && (abs(prev_d - cur_d) > max(spacing, min(prev_d, cur_d) * 0.5));
      if (!sky_mismatch && !depth_jump) {
        let alpha = clamp(1.0 / min(f32(accum_cnt) + 1.0, f32(max_frames_u)), 0.0, 1.0);
        let prev_rgb = lumen_sanitize_rgb(prev_s.rgb);
        final_rad = select(mix(prev_rgb, final_rad, alpha), final_rad, alpha >= 0.9999);
        if (!cur_is_sky) {
          final_hit_t = select(mix(prev_d, cur_d, alpha), cur_d, alpha >= 0.9999);
        }
      }
    }
  }
  textureStore(out_rc_temp_rad, temp_base + oct_coord, vec4<f32>(lumen_sanitize_rgb(final_rad), final_hit_t));
}
