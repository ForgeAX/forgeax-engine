// Pass SC-7: BuildLightTilesCS (UE 5.9.0 LumenSceneDirectLightingCulling.usf).
// 1 workgroup (64 threads) per `ScCardTile` (`dispatchIndirect` at byte offset 16).
// - Computes tile depth range [min_d, max_d] inline from `t_sc_depth` via workgroup reduction and
//   writes `s_card_tiles[tid].depth_min_max` (eliminating the separate depth-range pass).
// - Builds exact Card-Local OBB covering the full [-ext, +ext] card space, culls lights using
//   card-local `sc_point_to_box_dist_sq`, exact Rect OBB back-plane test, and Spot cone test.
// - Merges Top-N lights across all 64 lanes via WGSL-uniform workgroup-parallel `GetGroupMax`
//   reduction (<1 KiB shared memory) and scatters `s_light_tiles`, `s_tile_light_counts`,
//   `s_tile_light_refs`, and `sc_indirect_args[8]`.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read_write> s_card_tiles: array<ScCardTile>;
@group(0) @binding(4) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(5) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(6) var<storage, read_write> s_light_tiles: array<ScLightTile>;
@group(0) @binding(7) var<storage, read_write> s_tile_light_counts: array<u32>;
@group(0) @binding(8) var<storage, read_write> s_tile_light_refs: array<vec2<u32>>;
@group(0) @binding(9) var<storage, read_write> sc_indirect_args: array<atomic<u32>>;
@group(0) @binding(10) var t_sc_depth: texture_2d<f32>;

// UE 5.9.0 ComputeSquaredDistanceFromBoxToPoint in card-local space.
fn sc_point_to_box_dist_sq(center: vec3<f32>, ext: vec3<f32>, p: vec3<f32>) -> f32 {
  let d = max(abs(p - center) - ext, vec3<f32>(0.0));
  return dot(d, d);
}

fn sc_pack_light_sample_key(weight: f32, kind: u32, light_idx: u32) -> u32 {
  let w_bits = bitcast<u32>(clamp(weight, 0.0, 1e30));
  return ((w_bits << 1u) & 0xffff0000u) | ((kind & 3u) << 14u) | (light_idx & 0x3fffu);
}

fn sc_eval_tile_light_weight(
  light: SceneLightGpu,
  light_idx: u32,
  card_origin: vec3<f32>,
  card_ax: vec3<f32>,
  card_ay: vec3<f32>,
  card_az: vec3<f32>,
  tile_local_center: vec3<f32>,
  tile_local_ext: vec3<f32>,
  tile_world_center: vec3<f32>,
  tile_world_ext: vec3<f32>,
  tile_radius: f32,
) -> f32 {
  let indirect_scale = sc_light_indirect_scale(light);
  if (indirect_scale <= 1e-6) {
    return 0.0;
  }
  let kind = light.flags_meta.x & 3u;
  let lcol =
    light.color_outer_cos.rgb *
    (light.direction_intensity.w * indirect_scale) *
    sc_light_solar_scale(light_idx, kind, u_sc_dir.solar_meta.x, u_sc_dir.solar_transmittance.rgb);
  let luma = dot(lcol, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (luma <= 1e-6) {
    return 0.0;
  }
  if (kind == 0u) {
    let dlen = length(light.direction_intensity.xyz);
    let l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / dlen, dlen > 1e-6);
    return luma * max(dot(l, card_az) * 0.5 + 0.5, 0.25) * 4.0;
  }

  // Transform light position into card-local space via transpose of card world axes.
  let rel = light.position_range.xyz - card_origin;
  let light_local = vec3<f32>(dot(rel, card_ax), dot(rel, card_ay), dot(rel, card_az));
  let box_dist_sq = sc_point_to_box_dist_sq(tile_local_center, tile_local_ext, light_local);

  if (kind == 3u) {
    // UE 5.9.0 LumenSceneDirectLightingCulling.usf:163-167 exact OBB back-plane cull.
    let half_w_len = max(light.position_range.w, 1e-4);
    let half_h_len = max(light.extra.w, 1e-4);
    let ln_raw = cross(light.direction_intensity.xyz * half_w_len, light.extra.xyz * half_h_len);
    let ln_len2 = dot(ln_raw, ln_raw);
    if (ln_len2 < 1e-10) {
      return 0.0;
    }
    let two_sided = (light.flags_meta.z & 1u) != 0u;
    let light_n = ln_raw * inverseSqrt(ln_len2);
    if (!two_sided) {
      let dist_to_plane = dot(light_n, tile_world_center - light.position_range.xyz);
      let max_extent = dot(tile_world_ext, abs(light_n));
      if (dist_to_plane + max_extent <= 0.0) {
        return 0.0;
      }
    }
    let rect_r = length(vec2<f32>(half_w_len, half_h_len));
    let eff_d = max(sqrt(box_dist_sq) - rect_r, 0.15);
    let area = 4.0 * half_w_len * half_h_len;
    return luma * area / max(eff_d * eff_d + area * (1.0 / SC_PI), 0.01);
  }

  // Point (kind==1) or Spot (kind==2): exact Card-Local OBB influence-sphere range cull.
  let range = light.position_range.w;
  if (range > 0.0 && range < 1e8 && box_dist_sq >= range * range) {
    return 0.0;
  }

  if (kind == 2u) {
    // Spot OBB axis-range + exact division-free sphere-cone distance cull.
    let sd_len = length(light.direction_intensity.xyz);
    let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
    let outer_cos = light.color_outer_cos.w;
    let outer_sin = sqrt(max(1.0 - outer_cos * outer_cos, 0.0));
    let v = tile_world_center - light.position_range.xyz;
    let proj = dot(v, spot_dir);
    let axis_ext = dot(tile_world_ext, abs(spot_dir));
    if (outer_cos >= 0.0 && proj + axis_ext <= 0.0) {
      return 0.0;
    }
    if (range > 0.0 && range < 1e8 && proj - axis_ext >= range) {
      return 0.0;
    }
    let perp = length(v - spot_dir * proj);
    let in_front_of_apex_normal = (proj * outer_cos + perp * outer_sin) >= 0.0;
    let hits_cone = select(
      dot(v, v) <= tile_radius * tile_radius,
      (perp * outer_cos - proj * outer_sin) <= tile_radius,
      in_front_of_apex_normal,
    );
    if (!hits_cone) {
      return 0.0;
    }
  }

  let eff_d_sq = max(box_dist_sq, 0.0225);
  let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
  let atten = sc_eval_distance_atten(eff_d_sq, inv_rng_sq, light.extra.y);
  return luma * atten;
}

var<workgroup> wg_min_d: array<f32, 64>;
var<workgroup> wg_max_d: array<f32, 64>;
var<workgroup> wg_reduce: array<u32, 64>;
var<workgroup> wg_merged_keys: array<u32, 32>;
var<workgroup> wg_tile_valid: u32;
var<workgroup> wg_card_origin: vec3<f32>;
var<workgroup> wg_card_ax: vec3<f32>;
var<workgroup> wg_card_ay: vec3<f32>;
var<workgroup> wg_card_az: vec3<f32>;
var<workgroup> wg_tile_local_center: vec3<f32>;
var<workgroup> wg_tile_local_ext: vec3<f32>;
var<workgroup> wg_tile_world_center: vec3<f32>;
var<workgroup> wg_tile_world_ext: vec3<f32>;
var<workgroup> wg_tile_radius: f32;
var<workgroup> wg_card_channels: u32;
var<workgroup> wg_lt_base: u32;
var<workgroup> wg_lt_avail: u32;

// Strictly uniform workgroup-parallel max reduction (UE 5.9.0 GetGroupMax WebGPU path).
fn sc_group_max_u32(lidx: u32, val: u32) -> u32 {
  wg_reduce[lidx] = val;
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
    if (lidx < stride) {
      wg_reduce[lidx] = max(wg_reduce[lidx], wg_reduce[lidx + stride]);
    }
    workgroupBarrier();
  }
  let res = wg_reduce[0];
  workgroupBarrier();
  return res;
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles) || tid >= arrayLength(&s_tile_light_counts)) {
    return;
  }

  // Inline 8x8 tile depth range reduction (replaces separate sc-tile-depth-ranges pass).
  let tile = s_card_tiles[tid];
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let lx = lidx & 7u;
  let ly = lidx >> 3u;
  let coord = vec2<i32>(i32((ptx << 3u) + lx), i32((pty << 3u) + ly));
  let dims = textureDimensions(t_sc_depth, 0);
  var d_min = 2.0;
  var d_max = -1.0;
  if (coord.x < i32(dims.x) && coord.y < i32(dims.y)) {
    let d = textureLoad(t_sc_depth, coord, 0).r;
    if (d < SC_DEPTH_INVALID) {
      d_min = d;
      d_max = d;
    }
  }
  wg_min_d[lidx] = d_min;
  wg_max_d[lidx] = d_max;
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
    if (lidx < stride) {
      wg_min_d[lidx] = min(wg_min_d[lidx], wg_min_d[lidx + stride]);
      wg_max_d[lidx] = max(wg_max_d[lidx], wg_max_d[lidx + stride]);
    }
    workgroupBarrier();
  }

  if (lidx == 0u) {
    let tile_d_min = wg_min_d[0];
    let tile_d_max = wg_max_d[0];
    if (tile_d_min > tile_d_max) {
      s_card_tiles[tid].depth_min_max = SC_TILE_EMPTY_DEPTH;
      s_tile_light_counts[tid] = 0u;
      wg_tile_valid = 0u;
    } else {
      s_card_tiles[tid].depth_min_max = pack2x16float(vec2<f32>(tile_d_min, tile_d_max));
      let page = s_card_pages[tile.page_idx];
      let card = s_cards[page.card_meta.x];
      let pw = max(f32(page.card_meta.z & 0xffffu), 1.0);
      let ph = max(f32(page.card_meta.z >> 16u), 1.0);
      let ltx = f32(tile.page_tile_xy & 0xffffu);
      let lty = f32(tile.page_tile_xy >> 16u);
      let page_uv_min = vec2<f32>((ltx * 8.0) / pw, (lty * 8.0) / ph);
      let page_uv_max = vec2<f32>(
        min((ltx * 8.0 + 8.0) / pw, 1.0),
        min((lty * 8.0 + 8.0) / ph, 1.0),
      );
      let tile_uv_min = mix(page.card_uv_rect.xy, page.card_uv_rect.zw, page_uv_min);
      let tile_uv_max = mix(page.card_uv_rect.xy, page.card_uv_rect.zw, page_uv_max);

      // Card local coords span [-ext, +ext] (full 2 * ext width across UV [0, 1] and depth [0, 1]).
      let ext = sc_card_local_extent(card);
      let tile_local_center = vec3<f32>(
        ((tile_uv_min.x + tile_uv_max.x) - 1.0) * ext.x,
        (1.0 - (tile_uv_min.y + tile_uv_max.y)) * ext.y,
        (1.0 - (tile_d_min + tile_d_max)) * ext.z,
      );
      let tile_local_ext = vec3<f32>(
        abs(tile_uv_max.x - tile_uv_min.x) * ext.x,
        abs(tile_uv_max.y - tile_uv_min.y) * ext.y,
        max((tile_d_max - tile_d_min) * ext.z, 1e-3),
      );

      let axes = sc_card_world_axes(card);
      let origin = sc_card_world_origin(card);
      wg_card_origin = origin;
      wg_card_ax = axes[0];
      wg_card_ay = axes[1];
      wg_card_az = axes[2];
      wg_tile_local_center = tile_local_center;
      wg_tile_local_ext = tile_local_ext;
      wg_tile_world_center = origin + axes * tile_local_center;
      wg_tile_world_ext =
        abs(axes[0]) * tile_local_ext.x +
        abs(axes[1]) * tile_local_ext.y +
        abs(axes[2]) * tile_local_ext.z;
      wg_tile_radius = length(tile_local_ext);
      // UE 5.9 LumenSceneDirectLightingCulling.usf:123: LightingChannelMask culling.
      wg_card_channels = card.page_meta.z >> 16u;
      wg_tile_valid = 1u;
    }
  }
  workgroupBarrier();

  let max_lpt = sc_max_lights_per_tile(u_sc_dir);
  var local_keys = array<u32, 32>();

  if (wg_tile_valid != 0u) {
    let card_origin = wg_card_origin;
    let card_ax = wg_card_ax;
    let card_ay = wg_card_ay;
    let card_az = wg_card_az;
    let tile_local_center = wg_tile_local_center;
    let tile_local_ext = wg_tile_local_ext;
    let tile_world_center = wg_tile_world_center;
    let tile_world_ext = wg_tile_world_ext;
    let tile_radius = wg_tile_radius;
    let card_channels = wg_card_channels;
    let num_lights = min(min(u_sc_dir.params1.y, arrayLength(&s_lights)), 16384u);

    // Workgroup-parallel 64-wide light culling: each lane keeps its local candidates sorted descending.
    for (var li = lidx; li < num_lights; li = li + 64u) {
      let light = s_lights[li];
      if ((card_channels & (light.flags_meta.w & 0xffffu)) == 0u) {
        continue;
      }
      let w = sc_eval_tile_light_weight(
        light,
        li,
        card_origin,
        card_ax,
        card_ay,
        card_az,
        tile_local_center,
        tile_local_ext,
        tile_world_center,
        tile_world_ext,
        tile_radius,
      );
      if (w <= 1e-6) {
        continue;
      }
      var ins = sc_pack_light_sample_key(w, light.flags_meta.x & 3u, li);
      for (var j = 0u; j < max_lpt; j = j + 1u) {
        let cur = local_keys[j];
        if (ins > cur) {
          local_keys[j] = ins;
          ins = cur;
          if (ins == 0u) {
            break;
          }
        }
      }
    }
  }

  // Fixed-trip-count workgroup-parallel GetGroupMax merge (100% uniform control flow for WGSL).
  var cursor = 0u;
  var merge_done = (wg_tile_valid == 0u);
  var merged_count = 0u;
  for (var iter = 0u; iter < max_lpt; iter = iter + 1u) {
    var cand = 0u;
    if (!merge_done && cursor < max_lpt) {
      cand = local_keys[cursor];
    }
    let best = sc_group_max_u32(lidx, cand);
    if (merge_done || best == 0u) {
      merge_done = true;
    } else {
      if (best == cand) {
        cursor += 1u;
      }
      if (lidx == 0u) {
        wg_merged_keys[merged_count] = best;
      }
      merged_count += 1u;
    }
  }

  if (lidx == 0u) {
    wg_lt_base = 0u;
    wg_lt_avail = 0u;
    if (wg_tile_valid != 0u) {
      if (merged_count == 0u) {
        s_tile_light_counts[tid] = 0u;
      } else {
        let lt_cap = min(u_sc_dir.params0.w, arrayLength(&s_light_tiles));
        let base = atomicAdd(&ctx.light_tile_count, merged_count);
        let avail = select(0u, min(merged_count, lt_cap - base), base < lt_cap);
        s_tile_light_counts[tid] = avail;
        wg_lt_base = base;
        wg_lt_avail = avail;
        if (avail > 0u) {
          atomicMax(&sc_indirect_args[8], base + avail);
        }
      }
    }
  }
  workgroupBarrier();

  let avail = wg_lt_avail;
  if (lidx < avail) {
    let key = wg_merged_keys[lidx];
    let li = key & 0x3fffu;
    let kind = (key >> 14u) & 3u;
    let lt_idx = wg_lt_base + lidx;
    s_light_tiles[lt_idx] = ScLightTile(tid, li, lidx, kind);
    let ref_slot = tid * max_lpt + lidx;
    if (ref_slot < arrayLength(&s_tile_light_refs)) {
      s_tile_light_refs[ref_slot] = vec2<u32>(li, lt_idx);
    }
  }
}
