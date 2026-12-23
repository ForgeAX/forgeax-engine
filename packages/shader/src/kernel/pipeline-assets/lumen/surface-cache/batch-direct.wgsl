// Pass SC-10: LumenCardBatchDirectLightingCS (UE 5.8.1 LumenSceneDirectLighting).
// 1 8x8 workgroup per `ScCardTile` (`dispatchIndirect` at byte offset 16).
// Accumulates `E_direct` across the tile's Top-8 `s_tile_light_refs` multiplied by
// `s_shadow_mask_tiles`, tracks per-light shadow uniformity across the 8x8 tile to update
// persistent `s_tile_shadow_ds` (enabling 4x-faster 2x2 shadow downsampling on subsequent updates),
// and stores pre-exposed `E_direct` into `out_sc_direct`.

__FX_TPL_0__
__FX_TPL_1__

struct SceneLightModifier {
  axis_x: vec4<f32>,
  axis_y: vec4<f32>,
  projection: vec4<f32>,
  slices: vec4<u32>,
};

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(4) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(5) var<storage, read> s_tile_light_counts: array<u32>;
@group(0) @binding(6) var<storage, read> s_tile_light_refs: array<vec2<u32>>;
@group(0) @binding(7) var<storage, read> s_shadow_mask_tiles: array<u32>;
@group(0) @binding(8) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(9) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(10) var<storage, read_write> s_tile_shadow_ds: array<u32>;
@group(0) @binding(11) var out_sc_direct: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(13) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(14) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(15) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(16) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(17) var s_light_modifier: sampler;

fn sc_eval_light_modulation(
  light_index: u32,
  light: SceneLightGpu,
  tw_pos: vec3<f32>,
  cam_pos_tw: vec3<f32>,
) -> vec3<f32> {
  var mod_color = vec3<f32>(1.0);
  let lf_idx = light_index + 1u;
  if (lf_idx < arrayLength(&s_light_function_info)) {
    let lf_info = s_light_function_info[lf_idx];
    if (lf_info.worldToLight[3].w != 0.0) {
      let atlas = s_light_function_info[0].params;
      mod_color = evaluateLightFunctionInfo(
        lf_info,
        tw_pos,
        cam_pos_tw,
        t_light_function_atlas,
        s_light_modifier,
        atlas.x,
        u32(atlas.y),
      );
      if (max(mod_color.r, max(mod_color.g, mod_color.b)) <= 1e-6) {
        return vec3<f32>(0.0);
      }
    }
  }
  let mod_idx = light_index + 1u;
  if (mod_idx >= arrayLength(&s_light_modifiers)) {
    return mod_color;
  }
  let modifier = s_light_modifiers[mod_idx];
  let ies_slice = modifier.slices.x;
  let cookie_slice = modifier.slices.y;
  if (ies_slice == 0u && cookie_slice == 0u && modifier.projection.z == 0.0) {
    return mod_color;
  }
  let outgoing = tw_pos - light.position_range.xyz;
  if (dot(outgoing, outgoing) <= 1e-12) {
    return mod_color;
  }
  let kind = light.flags_meta.x;
  var ies = 1.0;
  var cookie = vec3<f32>(1.0);
  let direction = select(
    lightModifierLocalDirection(outgoing, modifier.axis_x.xyz, modifier.axis_y.xyz),
    spotModifierLocalDirection(outgoing, light.direction_intensity.xyz, modifier.projection.x),
    kind == 2u,
  );
  if (ies_slice > 0u) {
    ies = sampleIesTexture(t_light_ies, s_light_modifier, direction, ies_slice - 1u);
  }
  if (cookie_slice > 0u) {
    if (kind == 2u) {
      cookie = sampleSpotCookieTexture(
        t_light_cookie,
        s_light_modifier,
        direction,
        light.color_outer_cos.w,
        modifier.projection.y,
        cookie_slice - 1u,
      );
    } else if (kind == 3u) {
      let front = cross(modifier.axis_x.xyz, modifier.axis_y.xyz);
      let dist_to_plane = max(dot(front, outgoing), 1e-4);
      let hw = max(modifier.axis_x.w, 1e-4);
      let hh = max(modifier.axis_y.w, 1e-4);
      let uv = vec2<f32>(
        0.5 + 0.5 * dot(modifier.axis_x.xyz, outgoing) / hw,
        0.5 - 0.5 * dot(modifier.axis_y.xyz, outgoing) / hh,
      );
      let footprint = dist_to_plane * inverseSqrt(max(hw * hh, 1e-8));
      let level = clamp(log2(max(footprint, 1e-8)) + 6.0, 0.0, 8.0);
      let fine = floor(level);
      let coarse = min(fine + 1.0, 8.0);
      let b0 = 0.5 / max(256.0 / exp2(fine), 1.0);
      let b1 = 0.5 / max(256.0 / exp2(coarse), 1.0);
      let s0 = textureSampleLevel(
        t_light_cookie,
        s_light_modifier,
        clamp(uv, vec2<f32>(b0), vec2<f32>(1.0 - b0)),
        cookie_slice - 1u,
        fine,
      ).rgb;
      let s1 = textureSampleLevel(
        t_light_cookie,
        s_light_modifier,
        clamp(uv, vec2<f32>(b1), vec2<f32>(1.0 - b1)),
        cookie_slice - 1u,
        coarse,
      ).rgb;
      cookie = max(mix(s0, s1, level - fine), vec3<f32>(0.0));
    }
  }
  let range_term = dot(outgoing, outgoing) * modifier.projection.z;
  let range_factor = saturate(1.0 - range_term * range_term);
  return mod_color * ies * cookie * (range_factor * range_factor);
}

var<workgroup> wg_min_sh: array<atomic<u32>, 32>;
var<workgroup> wg_max_sh: array<atomic<u32>, 32>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles) || tid >= arrayLength(&s_tile_light_counts)) {
    return;
  }
  let tile = s_card_tiles[tid];
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let phys_coord = vec2<i32>(i32((ptx << 3u) + lid.x), i32((pty << 3u) + lid.y));
  let dims = textureDimensions(t_sc_depth, 0);

  if (lidx < SC_MAX_LIGHTS_PER_TILE_CAP) {
    atomicStore(&wg_min_sh[lidx], 127u);
    atomicStore(&wg_max_sh[lidx], 0u);
  }
  workgroupBarrier();

  if (tile.depth_min_max == SC_TILE_EMPTY_DEPTH) {
    if (phys_coord.x < i32(dims.x) && phys_coord.y < i32(dims.y)) {
      textureStore(out_sc_direct, phys_coord, vec4<f32>(0.0));
    }
    return;
  }

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let ltx = tile.page_tile_xy & 0xffffu;
  let lty = tile.page_tile_xy >> 16u;
  let texel_in_page = vec2<f32>(f32((ltx << 3u) + lid.x), f32((lty << 3u) + lid.y));

  var valid = false;
  var wp = vec3<f32>(0.0);
  var wn = vec3<f32>(0.0, 1.0, 0.0);
  if (phys_coord.x < i32(dims.x) && phys_coord.y < i32(dims.y)) {
    let d = textureLoad(t_sc_depth, phys_coord, 0).r;
    if (d < SC_DEPTH_INVALID) {
      valid = true;
      let raw_n = textureLoad(t_sc_normal, phys_coord, 0).rg;
      wn = sc_decode_card_normal_world(card, raw_n);
      wp = sc_reconstruct_world_pos(card, page, texel_in_page, d);
    }
  }

  let max_lpt = sc_max_lights_per_tile(u_sc_dir);
  let light_count = min(s_tile_light_counts[tid], max_lpt);
  let ref_base = tid * max_lpt;
  let mask_len = arrayLength(&s_shadow_mask_tiles);
  var direct_e = vec3<f32>(0.0);

  for (var k = 0u; k < light_count; k = k + 1u) {
    if (ref_base + k >= arrayLength(&s_tile_light_refs)) {
      break;
    }
    let lref = s_tile_light_refs[ref_base + k];
    let light_idx = lref.x;
    let lt_idx = lref.y;
    if (valid && light_idx < arrayLength(&s_lights)) {
      let ev = sc_eval_light_irradiance(
        s_lights[light_idx],
        light_idx,
        wp,
        wn,
        u_sc_dir.pre_view_translation.xyz,
        u_sc_dir.solar_meta.x,
        u_sc_dir.solar_transmittance.rgb,
      );
      let mask_slot = lt_idx * 64u + lid.y * 8u + lid.x;
      let sh_u = select(127u, s_shadow_mask_tiles[mask_slot] & 0x7fu, mask_slot < mask_len);
      atomicMin(&wg_min_sh[k], sh_u);
      atomicMax(&wg_max_sh[k], sh_u);
      let shadow_factor = f32(sh_u) * (1.0 / 127.0);
      let light_mod = sc_eval_light_modulation(
        light_idx,
        s_lights[light_idx],
        wp + u_sc_dir.pre_view_translation.xyz,
        u_sc_dir.cam_pos_pre_exp.xyz + u_sc_dir.pre_view_translation.xyz,
      );
      direct_e += ev.irradiance * light_mod * shadow_factor;
    }
  }
  workgroupBarrier();

  // UE 5.9.0 LumenCardTileShadowDownsampleFactor.ush: 8 DWORDs = 256-light shadow-uniformity bitmask.
  if (lidx == 0u) {
    let atlas_tiles = max(u_sc_dir.params1.z, 1u);
    let phys_tile_id = pty * atlas_tiles + ptx;
    let ds_base = phys_tile_id * SC_SHADOW_DS_WORDS_PER_TILE;
    if (ds_base + SC_SHADOW_DS_WORDS_PER_TILE <= arrayLength(&s_tile_shadow_ds)) {
      var ds_words = array<u32, 8>(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
      for (var k = 0u; k < light_count; k = k + 1u) {
        if (ref_base + k >= arrayLength(&s_tile_light_refs)) {
          break;
        }
        let light_idx = s_tile_light_refs[ref_base + k].x;
        let sh_min = atomicLoad(&wg_min_sh[k]);
        let sh_max = atomicLoad(&wg_max_sh[k]);
        // Uniformly lit (127..127) or uniformly shadowed (0..0) enables 2x2 downsampling next update.
        if (sh_min == sh_max) {
          let w_idx = (light_idx & 255u) >> 5u;
          let bit = 1u << (light_idx & 31u);
          ds_words[w_idx] = ds_words[w_idx] | bit;
        }
      }
      for (var w = 0u; w < SC_SHADOW_DS_WORDS_PER_TILE; w = w + 1u) {
        s_tile_shadow_ds[ds_base + w] = ds_words[w];
      }
    }
  }

  if (phys_coord.x < i32(dims.x) && phys_coord.y < i32(dims.y)) {
    let pre_exp = max(u_sc_dir.cam_pos_pre_exp.w, 1e-4);
    let safe_e = max(sc_make_finite3(direct_e), vec3<f32>(0.0)) * pre_exp;
    textureStore(out_sc_direct, phys_coord, vec4<f32>(safe_e, 1.0));
  }
}
