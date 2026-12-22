// Pass SC-7: BuildLightTilesCS (UE 5.8.1 LumenSceneDirectLighting — NO light-tree BVH).
// 1 workgroup (64 threads) per `ScCardTile` (`dispatchIndirect` at byte offset 16).
// Constructs the tight world-space Tile OBB from `depth_min_max`, walks `s_lights` directly
// with sphere/spot-cone/rect-backface culling, ranks by tile-center irradiance weight, keeps
// Top-`SC_MAX_LIGHTS_PER_TILE = 8`, emits `s_light_tiles`, `s_tile_light_counts`, `s_tile_light_refs`,
// and updates `sc_indirect_args[8]` (`light_tile_count`).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(4) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(5) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(6) var<storage, read_write> s_light_tiles: array<ScLightTile>;
@group(0) @binding(7) var<storage, read_write> s_tile_light_counts: array<u32>;
@group(0) @binding(8) var<storage, read_write> s_tile_light_refs: array<vec2<u32>>;
@group(0) @binding(9) var<storage, read_write> sc_indirect_args: array<atomic<u32>>;

fn sc_eval_tile_light_weight(
  light: SceneLightGpu,
  light_idx: u32,
  tile_center: vec3<f32>,
  tile_radius: f32,
  card_axis_z: vec3<f32>,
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
    // Directional light always reaches every tile unless facing strictly away from the entire card hemisphere.
    let dlen = length(light.direction_intensity.xyz);
    let l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / dlen, dlen > 1e-6);
    // Keep directional lights whenever they can illuminate any normal within the card's hemisphere.
    let _card_z = card_axis_z;
    return luma * max(dot(l, _card_z) * 0.5 + 0.5, 0.25) * 4.0;
  }

  let tw_center = tile_center + u_sc_dir.pre_view_translation.xyz;
  let to_light = light.position_range.xyz - tw_center;
  let d = length(to_light);

  if (kind == 3u) {
    // RectArea backface cull against tile bounding sphere
    let half_w_len = max(light.position_range.w, 1e-4);
    let half_h_len = max(light.extra.w, 1e-4);
    let ln_raw = cross(light.direction_intensity.xyz * half_w_len, light.extra.xyz * half_h_len);
    let ln_len2 = dot(ln_raw, ln_raw);
    if (ln_len2 < 1e-10) {
      return 0.0;
    }
    let two_sided = (light.flags_meta.z & 1u) != 0u;
    let light_n = ln_raw * inverseSqrt(ln_len2);
    let rect_r = length(vec2<f32>(half_w_len, half_h_len));
    if (!two_sided && dot(tw_center - light.position_range.xyz, light_n) < -(tile_radius + 0.05)) {
      return 0.0;
    }
    let eff_d = max(d - tile_radius - rect_r, 0.15);
    let area = 4.0 * half_w_len * half_h_len;
    return luma * area / max(eff_d * eff_d + area * (1.0 / SC_PI), 0.01);
  }

  let range = light.position_range.w;
  if (range > 0.0 && range < 1e8 && d > range + tile_radius) {
    return 0.0;
  }
  let eff_d = max(d - tile_radius, 0.15);
  let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
  var atten = sc_eval_distance_atten(eff_d * eff_d, inv_rng_sq, light.extra.y);

  if (kind == 2u) {
    // Spot cone bounding-sphere cull
    let sd_len = length(light.direction_intensity.xyz);
    let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
    let outer_cos = light.color_outer_cos.w;
    let outer_sin = sqrt(max(1.0 - outer_cos * outer_cos, 0.0));
    let v = -to_light;
    let v_len = max(d, 1e-4);
    let proj = dot(v, spot_dir);
    if (proj < -tile_radius) {
      return 0.0;
    }
    let perp = length(v - spot_dir * proj);
    let cone_r = max(proj, 0.0) * (outer_sin / max(outer_cos, 1e-3)) + tile_radius / max(outer_cos, 0.25);
    if (outer_cos > 0.0 && perp > cone_r && v_len > tile_radius) {
      return 0.0;
    }
  }
  return luma * atten;
}

var<workgroup> wg_tile_valid: u32;
var<workgroup> wg_tile_center: vec3<f32>;
var<workgroup> wg_tile_radius: f32;
var<workgroup> wg_card_axis_z: vec3<f32>;
var<workgroup> wg_card_channels: u32;
var<workgroup> wg_cand_idx: array<u32, 256>;
var<workgroup> wg_cand_w: array<f32, 256>;
var<workgroup> wg_cand_kind: array<u32, 256>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles) || tid >= arrayLength(&s_tile_light_counts)) {
    return;
  }
  if (lidx == 0u) {
    let tile = s_card_tiles[tid];
    if (tile.depth_min_max == SC_TILE_EMPTY_DEPTH) {
      s_tile_light_counts[tid] = 0u;
      wg_tile_valid = 0u;
    } else {
      let page = s_card_pages[tile.page_idx];
      let card = s_cards[page.card_meta.x];
      let d_mm = unpack2x16float(tile.depth_min_max);
      let d_mid = 0.5 * (d_mm.x + d_mm.y);
      let d_half = max(0.5 * (d_mm.y - d_mm.x), 0.01);

      let ltx = f32(tile.page_tile_xy & 0xffffu);
      let lty = f32(tile.page_tile_xy >> 16u);
      let center_texel = vec2<f32>(ltx * 8.0 + 3.5, lty * 8.0 + 3.5);
      wg_tile_center = sc_reconstruct_world_pos(card, page, center_texel, d_mid);

      let pw = max(f32(page.card_meta.z & 0xffffu), 1.0);
      let ph = max(f32(page.card_meta.z >> 16u), 1.0);
      let ext = sc_card_local_extent(card);
      let uv_span = page.card_uv_rect.zw - page.card_uv_rect.xy;
      let tile_hx = (4.0 / pw) * uv_span.x * ext.x;
      let tile_hy = (4.0 / ph) * uv_span.y * ext.y;
      let tile_hz = d_half * ext.z;
      wg_tile_radius = length(vec3<f32>(tile_hx, tile_hy, tile_hz)) + 0.05;
      wg_card_axis_z = sc_card_world_axes(card)[2];
      // UE 5.9 LumenSceneDirectLightingCulling.usf:123: LightingChannelMask culling.
      wg_card_channels = card.page_meta.z >> 16u;
      wg_tile_valid = 1u;
    }
  }
  workgroupBarrier();

  if (wg_tile_valid != 0u) {
    let tile_center = wg_tile_center;
    let tile_radius = wg_tile_radius;
    let card_axis_z = wg_card_axis_z;
    let card_channels = wg_card_channels;
    let num_lights = min(u_sc_dir.params1.y, arrayLength(&s_lights));

    // Workgroup-parallel 64-wide coalesced light culling (zero atomic contention):
    // each lane keeps its local Top-4 candidates into the 256-slot workgroup table.
    var t_idx = array<u32, 4>(0u, 0u, 0u, 0u);
    var t_w = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
    var t_kind = array<u32, 4>(0u, 0u, 0u, 0u);
    for (var li = lidx; li < num_lights; li = li + 64u) {
      let light = s_lights[li];
      if ((card_channels & (light.flags_meta.w & 0xffffu)) == 0u) {
        continue;
      }
      let w = sc_eval_tile_light_weight(light, li, tile_center, tile_radius, card_axis_z);
      if (w <= 1e-6) {
        continue;
      }
      var min_slot = 0u;
      var min_val = t_w[0];
      if (t_w[1] < min_val) { min_val = t_w[1]; min_slot = 1u; }
      if (t_w[2] < min_val) { min_val = t_w[2]; min_slot = 2u; }
      if (t_w[3] < min_val) { min_val = t_w[3]; min_slot = 3u; }
      if (w > min_val) {
        t_idx[min_slot] = li;
        t_w[min_slot] = w;
        t_kind[min_slot] = light.flags_meta.x & 3u;
      }
    }

    let base_slot = lidx * 4u;
    for (var j = 0u; j < 4u; j = j + 1u) {
      wg_cand_idx[base_slot + j] = t_idx[j];
      wg_cand_w[base_slot + j] = t_w[j];
      wg_cand_kind[base_slot + j] = t_kind[j];
    }
  }
  workgroupBarrier();

  if (wg_tile_valid == 0u || lidx != 0u) {
    return;
  }

  let max_lpt = sc_max_lights_per_tile(u_sc_dir);
  var top_idx = array<u32, 32>();
  var top_w = array<f32, 32>();
  var top_kind = array<u32, 32>();
  var count = 0u;

  for (var s = 0u; s < 256u; s = s + 1u) {
    let w = wg_cand_w[s];
    if (w <= 1e-6) {
      continue;
    }
    let li = wg_cand_idx[s];
    let kind = wg_cand_kind[s];
    if (count < max_lpt) {
      top_idx[count] = li;
      top_w[count] = w;
      top_kind[count] = kind;
      count += 1u;
    } else {
      var min_slot = 0u;
      var min_val = top_w[0];
      for (var k = 1u; k < max_lpt; k = k + 1u) {
        if (top_w[k] < min_val) {
          min_val = top_w[k];
          min_slot = k;
        }
      }
      if (w > min_val) {
        top_idx[min_slot] = li;
        top_w[min_slot] = w;
        top_kind[min_slot] = kind;
      }
    }
  }

  if (count == 0u) {
    s_tile_light_counts[tid] = 0u;
    return;
  }

  let lt_cap = min(u_sc_dir.params0.w, arrayLength(&s_light_tiles));
  let base = atomicAdd(&ctx.light_tile_count, count);
  let avail = select(0u, min(count, lt_cap - base), base < lt_cap);
  s_tile_light_counts[tid] = avail;
  let ref_base = tid * max_lpt;
  for (var k = 0u; k < avail; k = k + 1u) {
    let lt_idx = base + k;
    s_light_tiles[lt_idx] = ScLightTile(tid, top_idx[k], k, top_kind[k]);
    if (ref_base + k < arrayLength(&s_tile_light_refs)) {
      s_tile_light_refs[ref_base + k] = vec2<u32>(top_idx[k], lt_idx);
    }
  }
  if (avail > 0u) {
    atomicMax(&sc_indirect_args[8], base + avail);
  }
}
