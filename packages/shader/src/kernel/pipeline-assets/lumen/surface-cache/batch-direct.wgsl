// Pass SC-10: LumenCardBatchDirectLightingCS (UE 5.9.0 LumenSceneDirectLighting.usf).
// 1 8x8 workgroup per `ScCardTile` (`dispatchIndirect` at byte offset 16).
// Accumulates `E_direct` across the tile's Top-N `s_tile_light_refs` multiplied by the 16-bit
// RGB555+1b `s_shadow_mask_tiles` (which already includes LightFunction, IES, Cookie, Cloud,
// and HWRT shadow visibility), tracks per-light binary visibility uniformity across the 8x8 tile
// to update persistent `s_tile_shadow_ds`, and stores pre-exposed `E_direct` into `out_sc_direct`.

__FX_TPL_0__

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
    atomicStore(&wg_min_sh[lidx], 1u);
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
  let mask_half_shift = (lidx & 1u) * 16u;
  let mask_word_off = lidx >> 1u;
  var direct_e = vec3<f32>(0.0);

  for (var k = 0u; k < light_count; k = k + 1u) {
    if (ref_base + k >= arrayLength(&s_tile_light_refs)) {
      break;
    }
    let lref = s_tile_light_refs[ref_base + k];
    let light_idx = lref.x;
    let lt_idx = lref.y;
    if (valid && light_idx < arrayLength(&s_lights)) {
      let mask_slot = lt_idx * SC_SHADOW_MASK_TILE_DWORDS + mask_word_off;
      let m16 = select(
        0xffffu,
        (s_shadow_mask_tiles[mask_slot] >> mask_half_shift) & 0xffffu,
        mask_slot < mask_len,
      );
      let shadow_rgb = sc_unpack_shadow_mask16_rgb(m16);
      let vis_bit = select(0u, 1u, sc_is_visible_to_light(shadow_rgb));
      atomicMin(&wg_min_sh[k], vis_bit);
      atomicMax(&wg_max_sh[k], vis_bit);
      if (vis_bit != 0u) {
        let light = s_lights[light_idx];
        let ev = sc_eval_light_irradiance(
          light,
          light_idx,
          wp,
          wn,
          u_sc_dir.pre_view_translation.xyz,
          u_sc_dir.solar_meta.x,
          u_sc_dir.solar_transmittance.rgb,
        );
        direct_e += ev.irradiance * shadow_rgb;
      }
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
        // Uniformly visible (1..1) or uniformly shadowed (0..0) enables 2x2 downsampling next update.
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
