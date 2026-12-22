// UE 5.9.0 WorldLightGridInjectionCS (`WorldLightGridInjection.usf` + `LightCulling.ush`).
// Builds 8 nested camera-centered cubic clipmaps (16x16x16 cells each, Clipmap 0 extent = 16m,
// covering +/- 2048m, MaxCount = 128 local lights/cell) via two-pass GPU culling in batches of 1024:
//   - Coarse pass: 64 threads (4x4x4 workgroup) cull 16 lights/thread against 4x4x4 block bounds
//     and skip lights fully contained in the previous finer clipmap.
//   - Fine pass: each thread culls surviving bitmask lights against its cell AABB using sphere overlap,
//     UE `EstimateLocalLight >= 0.001`, half-space normal reject (spot/rect), and curved spot-cone test.
// Packed into a single `s_wlg: array<u32>` storage buffer:
//   [0 .. 32768)             = per-cell local light counts (0..128)
//   [32768]                  = unbounded/directional light count (0..256)
//   [32769 .. 33025)         = unbounded/directional light indices
//   [33025 .. 33025+32768*128) = per-cell local light indices (`WLG_DATA_BASE + cell_idx * 128 + k`)

__FX_TPL_0__

const WLG_NUM_CLIPMAPS: u32 = 8u;
const WLG_RESOLUTION: u32 = 16u;
const WLG_FIRST_EXTENT: f32 = 16.0;
const WLG_MAX_COUNT: u32 = 128u;
const WLG_TOTAL_CELLS: u32 = 32768u;
const WLG_UNBOUNDED_COUNT_IDX: u32 = 32768u;
const WLG_UNBOUNDED_LIST_BASE: u32 = 32769u;
const WLG_MAX_UNBOUNDED: u32 = 256u;
const WLG_DATA_BASE: u32 = 33025u;
const WLG_MIN_SAMPLE_WEIGHT: f32 = 0.001;
const WLG_LIGHTS_PER_BATCH: u32 = 1024u;
const WLG_LIGHT_MASK_WORDS: u32 = 32u;
const WLG_LIGHTS_PER_COARSE_THREAD: u32 = 16u;

@group(0) @binding(0) var<storage, read> u_lumen: LumenUniforms;
@group(0) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(2) var<storage, read_write> s_wlg: array<u32>;

var<workgroup> wg_light_mask: array<atomic<u32>, 32>;

fn wlg_clipmap_extent(clipmap_idx: u32) -> f32 {
  return WLG_FIRST_EXTENT * f32(1u << clipmap_idx);
}

fn wlg_light_indirect_scale(light: SceneLightGpu) -> f32 {
  if ((light.flags_meta.y & 2u) == 0u) {
    return 1.0;
  }
  return max(unpack2x16float(light.flags_meta.y).y, 0.0);
}

fn wlg_light_power(light: SceneLightGpu, indirect_scale: f32) -> f32 {
  let luma = dot(light.color_outer_cos.rgb, vec3<f32>(0.2126, 0.7152, 0.0722))
    * max(light.direction_intensity.w * indirect_scale, 0.0);
  let kind = light.flags_meta.x & 3u;
  if (kind == 3u) {
    let area = 4.0 * max(light.position_range.w, 1e-4) * max(light.extra.w, 1e-4);
    return luma * area;
  }
  return luma;
}

// Returns effective bounding sphere radius for local lights, or < 0.0 for directional/unbounded lights.
fn wlg_local_light_radius(light: SceneLightGpu, power: f32) -> f32 {
  let kind = light.flags_meta.x & 3u;
  if (kind == 0u) {
    return -1.0;
  }
  if (kind == 3u) {
    let hw = max(light.position_range.w, 1e-4);
    let hh = max(light.extra.w, 1e-4);
    let rect_r = length(vec2<f32>(hw, hh));
    let r_eff = sqrt(max(power / (PI * WLG_MIN_SAMPLE_WEIGHT), 0.01)) + rect_r;
    if (r_eff > wlg_clipmap_extent(WLG_NUM_CLIPMAPS - 1u)) {
      return -1.0;
    }
    return r_eff;
  }
  let r = light.position_range.w;
  if (!(r > 0.0 && r < 1e8)) {
    return -1.0;
  }
  return r;
}

fn wlg_box_dist_sq(lo: vec3<f32>, hi: vec3<f32>, p: vec3<f32>) -> f32 {
  let c = clamp(p, lo, hi);
  let d = p - c;
  return dot(d, d);
}

fn wlg_aabb_overlaps_sphere(lo: vec3<f32>, hi: vec3<f32>, center: vec3<f32>, radius: f32) -> bool {
  return wlg_box_dist_sq(lo, hi, center) <= radius * radius;
}

fn wlg_is_box_behind_plane(lo: vec3<f32>, hi: vec3<f32>, normal: vec3<f32>, origin: vec3<f32>) -> bool {
  let furthest = select(lo, hi, normal >= vec3<f32>(0.0));
  return dot(furthest - origin, normal) < 0.0;
}

fn wlg_estimate_local_light(
  dist_sq_in: f32,
  power: f32,
  kind: u32,
  radius: f32,
  decay: f32,
) -> f32 {
  let d_sq = max(dist_sq_in, 0.01);
  if (kind == 3u) {
    return power / (PI * d_sq);
  }
  let inv_r2 = 1.0 / max(radius * radius, 1e-4);
  let r2 = d_sq * inv_r2;
  let win = saturate(1.0 - r2 * r2);
  var atten = (win * win) / d_sq;
  if (decay != 2.0) {
    if (decay == 0.0) {
      atten = win * win;
    } else {
      atten = (win * win) / max(pow(d_sq, 0.5 * decay), 0.01);
    }
  }
  return (power * atten) / PI;
}

fn wlg_does_light_affect_cell(
  light: SceneLightGpu,
  center_rel: vec3<f32>,
  power: f32,
  radius: f32,
  lo: vec3<f32>,
  hi: vec3<f32>,
) -> bool {
  let d_sq = wlg_box_dist_sq(lo, hi, center_rel);
  if (d_sq > radius * radius) {
    return false;
  }
  let kind = light.flags_meta.x & 3u;
  if (wlg_estimate_local_light(d_sq, power, kind, radius, light.extra.y) < WLG_MIN_SAMPLE_WEIGHT) {
    return false;
  }
  if (kind == 2u) {
    let sd_len = length(light.direction_intensity.xyz);
    if (sd_len > 1e-6) {
      let spot_dir = light.direction_intensity.xyz / sd_len;
      if (wlg_is_box_behind_plane(lo, hi, spot_dir, center_rel)) {
        return false;
      }
      let cos_outer = light.color_outer_cos.w;
      if (cos_outer > 0.0) {
        let cell_center = 0.5 * (lo + hi);
        let cell_radius = length(0.5 * (hi - lo));
        let v = cell_center - center_rel;
        let v_len = length(v);
        if (v_len > cell_radius) {
          let sin_outer = sqrt(max(1.0 - cos_outer * cos_outer, 0.0));
          let proj = dot(v, spot_dir);
          let perp = length(v - spot_dir * proj);
          let cone_r = max(proj, 0.0) * (sin_outer / max(cos_outer, 1e-3)) + cell_radius / max(cos_outer, 0.25);
          if (perp > cone_r) {
            return false;
          }
        }
      }
    }
  } else if (kind == 3u) {
    let two_sided = (light.flags_meta.z & 1u) != 0u;
    if (!two_sided) {
      let half_w = light.direction_intensity.xyz * max(light.position_range.w, 1e-4);
      let half_h = light.extra.xyz * max(light.extra.w, 1e-4);
      let ln_raw = cross(half_w, half_h);
      let ln_len2 = dot(ln_raw, ln_raw);
      if (ln_len2 < 1e-10) {
        return false;
      }
      let light_n = ln_raw * inverseSqrt(ln_len2);
      if (wlg_is_box_behind_plane(lo, hi, light_n, center_rel)) {
        return false;
      }
    }
  }
  return true;
}

@compute @workgroup_size(4, 4, 4)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  if (arrayLength(&s_wlg) < WLG_DATA_BASE + WLG_TOTAL_CELLS * WLG_MAX_COUNT) {
    return;
  }
  let num_lights = min(u32(max(u_lumen.far_field1.z, 0.0) + 0.5), arrayLength(&s_lights));
  let wlg_origin = u_lumen.cam_pos_maxdist.xyz + u_lumen.rc_origin1.xyz;

  // Global thread (0,0,0) populates the compact unbounded/directional prefix list once per frame.
  if (gid.x == 0u && gid.y == 0u && gid.z == 0u) {
    var ub_count = 0u;
    for (var li = 0u; li < num_lights; li = li + 1u) {
      let light = s_lights[li];
      let ind = wlg_light_indirect_scale(light);
      if (ind <= 1e-6) {
        continue;
      }
      let pwr = wlg_light_power(light, ind);
      if (pwr <= 1e-6) {
        continue;
      }
      if (wlg_local_light_radius(light, pwr) < 0.0) {
        if (ub_count < WLG_MAX_UNBOUNDED) {
          s_wlg[WLG_UNBOUNDED_LIST_BASE + ub_count] = li;
          ub_count += 1u;
        }
      }
    }
    s_wlg[WLG_UNBOUNDED_COUNT_IDX] = ub_count;
  }

  let clipmap_idx = wid.z >> 2u;
  if (wid.x >= 4u || wid.y >= 4u || clipmap_idx >= WLG_NUM_CLIPMAPS) {
    return;
  }

  let cell_coord = vec3<u32>(gid.x, gid.y, gid.z - clipmap_idx * WLG_RESOLUTION);
  let clipmap_ext = wlg_clipmap_extent(clipmap_idx);
  let inv_res = 1.0 / f32(WLG_RESOLUTION);
  let cell_lo = mix(vec3<f32>(-clipmap_ext), vec3<f32>(clipmap_ext), vec3<f32>(cell_coord) * inv_res);
  let cell_hi = mix(vec3<f32>(-clipmap_ext), vec3<f32>(clipmap_ext), (vec3<f32>(cell_coord) + vec3<f32>(1.0)) * inv_res);

  let block_coord = (cell_coord / vec3<u32>(4u)) * vec3<u32>(4u);
  let block_lo = mix(vec3<f32>(-clipmap_ext), vec3<f32>(clipmap_ext), vec3<f32>(block_coord) * inv_res);
  let block_hi = mix(vec3<f32>(-clipmap_ext), vec3<f32>(clipmap_ext), (vec3<f32>(block_coord) + vec3<f32>(4.0)) * inv_res);
  let prev_ext = select(-1.0, wlg_clipmap_extent(clipmap_idx - 1u), clipmap_idx > 0u);

  let cell_idx = cell_coord.x + WLG_RESOLUTION * (cell_coord.y + WLG_RESOLUTION * (cell_coord.z + WLG_RESOLUTION * clipmap_idx));
  let data_off = WLG_DATA_BASE + cell_idx * WLG_MAX_COUNT;
  var num_visible = 0u;

  for (var batch_start = 0u; batch_start < num_lights; batch_start = batch_start + WLG_LIGHTS_PER_BATCH) {
    let coarse_start = batch_start + lidx * WLG_LIGHTS_PER_COARSE_THREAD;
    var coarse_mask = 0u;
    for (var bit = 0u; bit < WLG_LIGHTS_PER_COARSE_THREAD; bit = bit + 1u) {
      let li = coarse_start + bit;
      if (li < num_lights) {
        let light = s_lights[li];
        let ind = wlg_light_indirect_scale(light);
        if (ind > 1e-6) {
          let pwr = wlg_light_power(light, ind);
          if (pwr > 1e-6) {
            let rad = wlg_local_light_radius(light, pwr);
            if (rad > 0.0) {
              let center_rel = light.position_range.xyz - wlg_origin;
              // Skip lights fully enclosed in a finer inner clipmap.
              if (all(abs(center_rel) + vec3<f32>(rad) <= vec3<f32>(prev_ext))) {
                continue;
              }
              if (wlg_aabb_overlaps_sphere(block_lo, block_hi, center_rel, rad)) {
                coarse_mask = coarse_mask | (1u << bit);
              }
            }
          }
        }
      }
    }

    if (lidx < WLG_LIGHT_MASK_WORDS) {
      atomicStore(&wg_light_mask[lidx], 0u);
    }
    workgroupBarrier();

    if (coarse_mask != 0u) {
      let bit_off = lidx * WLG_LIGHTS_PER_COARSE_THREAD;
      atomicOr(&wg_light_mask[bit_off >> 5u], coarse_mask << (bit_off & 31u));
    }
    workgroupBarrier();

    for (var w_idx = 0u; w_idx < WLG_LIGHT_MASK_WORDS && num_visible < WLG_MAX_COUNT; w_idx = w_idx + 1u) {
      var mask = atomicLoad(&wg_light_mask[w_idx]);
      while (mask != 0u && num_visible < WLG_MAX_COUNT) {
        let bit = countTrailingZeros(mask);
        mask = mask ^ (1u << bit);
        let li = batch_start + w_idx * 32u + bit;
        if (li < num_lights) {
          let light = s_lights[li];
          let ind = wlg_light_indirect_scale(light);
          let pwr = wlg_light_power(light, ind);
          let rad = wlg_local_light_radius(light, pwr);
          if (rad > 0.0) {
            let center_rel = light.position_range.xyz - wlg_origin;
            if (wlg_does_light_affect_cell(light, center_rel, pwr, rad, cell_lo, cell_hi)) {
              s_wlg[data_off + num_visible] = li;
              num_visible += 1u;
            }
          }
        }
      }
    }
    workgroupBarrier();
  }

  s_wlg[cell_idx] = num_visible;
}
