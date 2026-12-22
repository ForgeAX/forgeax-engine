// Pass SC-8: ShadowMaskFromLightAttenuationCS (UE 5.8.1 LumenSceneDirectLighting).
// 1 8x8 workgroup per `ScLightTile` (`dispatchIndirect` at byte offset 32).
// - Evaluates analytic attenuation & NoL per texel; zero-atten or non-shadowing texels are
//   marked complete immediately (`0x80u | factor_7bit`).
// - Consults persistent `s_tile_shadow_ds` (64-light bitmask per 8x8 physical tile): if this
//   light had uniform shadow across the tile on its previous update, activates UE's 2x2 quad
//   `DownSampleLevel = 1` rotating sample offset by `direct_temporal_idx % 4` (4x ray reduction!).
// - Compacts remaining incomplete shadow rays into `s_shadow_traces` and sets
//   `sc_indirect_args[12]` = ceil(shadow_trace_count / 64).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(4) var<storage, read> s_light_tiles: array<ScLightTile>;
@group(0) @binding(5) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(6) var<storage, read> s_tile_shadow_ds: array<u32>;
@group(0) @binding(7) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(8) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(9) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(10) var<storage, read_write> s_shadow_mask_tiles: array<u32>;
@group(0) @binding(11) var<storage, read_write> s_shadow_traces: array<ScShadowTrace>;
@group(0) @binding(12) var<storage, read_write> sc_indirect_args: array<atomic<u32>>;

var<workgroup> wg_quad_need: array<atomic<u32>, 16>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let lt_idx = wid.x;
  let total_lt = min(atomicLoad(&ctx.light_tile_count), arrayLength(&s_light_tiles));
  let tile_active = lt_idx < total_lt;
  if (tile_active && lidx < 16u) {
    atomicStore(&wg_quad_need[lidx], 0u);
  }
  workgroupBarrier();

  var ds_level = 0u;
  var needs_trace = false;
  var card_tile_idx = 0u;
  var light_idx = 0u;
  let qx = lid.x >> 1u;
  let qy = lid.y >> 1u;
  let q_idx = qy * 4u + qx;

  if (tile_active) {
    let lt = s_light_tiles[lt_idx];
    card_tile_idx = lt.card_tile_idx;
    light_idx = lt.light_idx;
    let tile = s_card_tiles[lt.card_tile_idx];
    let page = s_card_pages[tile.page_idx];
    let card = s_cards[page.card_meta.x];
    let light = s_lights[lt.light_idx];

    let ptx = tile.phys_tile_xy & 0xffffu;
    let pty = tile.phys_tile_xy >> 16u;
    let phys_coord = vec2<i32>(i32((ptx << 3u) + lid.x), i32((pty << 3u) + lid.y));
    let dims = textureDimensions(t_sc_depth, 0);

    let ltx = tile.page_tile_xy & 0xffffu;
    let lty = tile.page_tile_xy >> 16u;
    let texel_in_page = vec2<f32>(f32((ltx << 3u) + lid.x), f32((lty << 3u) + lid.y));

    // UE 5.9.0 LumenCardTileShadowDownsampleFactor.ush: 8 DWORDs = 256-light shadow-uniformity bitmask.
    let atlas_tiles = max(u_sc_dir.params1.z, 1u);
    let phys_tile_id = pty * atlas_tiles + ptx;
    let ds_slot = phys_tile_id * SC_SHADOW_DS_WORDS_PER_TILE + ((lt.light_idx & 255u) >> 5u);
    if (ds_slot < arrayLength(&s_tile_shadow_ds)) {
      let word = s_tile_shadow_ds[ds_slot];
      let bit = lt.light_idx & 31u;
      if (((word >> bit) & 1u) != 0u) {
        ds_level = 1u;
      }
    }
    // Never downsample on freshly captured, light-dirty, or recently local-light-affected pages so
    // moving/stopped local-light shadow boundaries stay crisp immediately without stale 2x2 masks.
    let local_change_frame = u_sc_dir.solar_meta.z;
    let local_r = u_sc_dir.local_dirty_sphere.w;
    let in_recent_local =
      (local_change_frame != 0u) &&
      (u_sc_dir.params0.x <= local_change_frame + 8u) &&
      (local_r > 0.0) &&
      (length(sc_card_world_origin(card) - u_sc_dir.local_dirty_sphere.xyz) <= local_r + length(sc_card_local_extent(card)));
    if ((page.temporal.z & (SC_PAGE_FLAG_JUST_CAPTURED | SC_PAGE_FLAG_LIGHT_DIRTY)) != 0u || in_recent_local) {
      ds_level = 0u;
    }

    // Encoded shadow mask: bit 7 = bShadowFactorComplete, bits 0..6 = shadow factor in [0..127].
    var mask_val = 0x80u; // complete, factor = 0 (unlit / invalid texel)

    if (phys_coord.x < i32(dims.x) && phys_coord.y < i32(dims.y)) {
      let d = textureLoad(t_sc_depth, phys_coord, 0).r;
      if (d < SC_DEPTH_INVALID) {
        let raw_n = textureLoad(t_sc_normal, phys_coord, 0).rg;
        let wn = sc_decode_card_normal_world(card, raw_n);
        let wp = sc_reconstruct_world_pos(card, page, texel_in_page, d);
        let ev = sc_eval_light_irradiance(
          light,
          lt.light_idx,
          wp,
          wn,
          u_sc_dir.pre_view_translation.xyz,
          u_sc_dir.solar_meta.x,
          u_sc_dir.solar_transmittance.rgb,
        );
        if (max(ev.irradiance.r, max(ev.irradiance.g, ev.irradiance.b)) > 1e-6) {
          if (ev.casts_shadow) {
            mask_val = 127u; // incomplete (bit 7 = 0), default lit if trace budget caps out
            needs_trace = true;
          } else {
            mask_val = 0x80u | 127u; // complete, unshadowed (factor = 1.0)
          }
        }
      }
    }

    let mask_slot = lt_idx * 64u + lid.y * 8u + lid.x;
    if (mask_slot < arrayLength(&s_shadow_mask_tiles)) {
      s_shadow_mask_tiles[mask_slot] = mask_val;
    }

    if (ds_level == 1u && needs_trace) {
      // Pack candidate local offset into wg_quad_need so a valid texel inside the 2x2 quad is picked.
      let sub_bit = 1u << ((lid.y & 1u) * 2u + (lid.x & 1u));
      atomicOr(&wg_quad_need[q_idx], sub_bit);
    }
  }
  workgroupBarrier();

  if (!tile_active) {
    return;
  }

  var emit_trace = false;
  var trace_lx = lid.x;
  var trace_ly = lid.y;
  if (ds_level == 0u) {
    emit_trace = needs_trace;
  } else if ((lid.x & 1u) == 0u && (lid.y & 1u) == 0u) {
    // 1 leader thread per 2x2 quad chooses the rotating temporal sample (or first lit sub-texel).
    let bits = atomicLoad(&wg_quad_need[q_idx]);
    if (bits != 0u) {
      let phase = u32(u_sc_dir.tuning.z) & 3u;
      var chosen = phase;
      if (((bits >> chosen) & 1u) == 0u) {
        chosen = countTrailingZeros(bits);
      }
      trace_lx = (qx << 1u) | (chosen & 1u);
      trace_ly = (qy << 1u) | ((chosen >> 1u) & 1u);
      emit_trace = true;
    }
  }

  if (emit_trace) {
    let trace_cap = min(u_sc_dir.params1.x, arrayLength(&s_shadow_traces));
    let dst = atomicAdd(&ctx.shadow_trace_count, 1u);
    if (dst < trace_cap) {
      let packed_local = (trace_lx & 7u) | ((trace_ly & 7u) << 3u) | ((ds_level & 1u) << 6u);
      s_shadow_traces[dst] = ScShadowTrace(lt_idx, packed_local, card_tile_idx, light_idx);
      let groups = ((dst + 1u) + 63u) >> 6u;
      atomicMax(&sc_indirect_args[12], groups);
    }
  }
}
