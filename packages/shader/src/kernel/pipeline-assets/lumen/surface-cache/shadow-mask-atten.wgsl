// Pass SC-8: ShadowMaskFromLightAttenuationCS (UE 5.9.0 LumenSceneDirectLightingShadowMask.usf).
// 1 8x8 workgroup per `ScLightTile` (`dispatchIndirect` at byte offset 32).
// - Evaluates analytic attenuation, NoL, LightFunction / IES / Cookie modulation, and directional
//   cloud shadow transmittance ONCE pre-shadow per texel; packs 16-bit RGB555+1b shadow mask
//   (32 u32s/tile via workgroup `wg_mask`). Zero-visibility (`!sc_is_visible_to_light`) or
//   non-shadowing texels are marked complete immediately without emitting an HWRT shadow ray.
// - Consults persistent `s_tile_shadow_ds` (256-light bitmask per 8x8 physical tile) and requires
//   ALL 4 texels in a 2x2 quad to need tracing (`LumenSceneDirectLightingShadowMask.usf:45-78`)
//   before enabling `DownSampleLevel = 1`, selecting sub-texel `direct_temporal_index % 4` from
//   per-page `s_page_state[slot * 2u + 1u].x`.
// - Compacts emitted shadow traces in workgroup shared memory (`wg_traces`, 1 global atomicAdd
//   per workgroup) into `s_shadow_traces` and updates `sc_indirect_args[12]`.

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
@group(0) @binding(4) var<storage, read> s_light_tiles: array<ScLightTile>;
@group(0) @binding(5) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(6) var<storage, read> s_tile_shadow_ds: array<u32>;
@group(0) @binding(7) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(8) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(9) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(10) var<storage, read_write> s_shadow_mask_tiles: array<u32>;
@group(0) @binding(11) var<storage, read_write> s_shadow_traces: array<u32>;
@group(0) @binding(12) var<storage, read_write> sc_indirect_args: array<atomic<u32>>;
@group(0) @binding(13) var<storage, read> s_page_state: array<vec4<u32>>;
@group(0) @binding(14) var t_cloud_shadow: texture_2d<f32>;
@group(0) @binding(15) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(16) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(17) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(18) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(19) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(20) var s_light_modifier: sampler;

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

var<workgroup> wg_mask: array<atomic<u32>, 32>;
var<workgroup> wg_quad_all_trace: array<atomic<u32>, 16>;
var<workgroup> wg_num_traces: atomic<u32>;
var<workgroup> wg_traces: array<u32, 64>;
var<workgroup> wg_global_offset: u32;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let lt_idx = wid.x;
  let total_lt = min(atomicLoad(&ctx.light_tile_count), arrayLength(&s_light_tiles));
  let tile_active = lt_idx < total_lt;
  if (lidx < SC_SHADOW_MASK_TILE_DWORDS) {
    atomicStore(&wg_mask[lidx], 0u);
  }
  if (lidx < 16u) {
    atomicStore(&wg_quad_all_trace[lidx], 1u);
  }
  if (lidx == 0u) {
    atomicStore(&wg_num_traces, 0u);
    wg_global_offset = 0u;
  }
  workgroupBarrier();

  var tile_uniform_ds = false;
  var needs_trace = false;
  var direct_temporal_idx = 0u;
  let qx = lid.x >> 1u;
  let qy = lid.y >> 1u;
  let q_idx = qy * 4u + qx;

  if (tile_active) {
    let lt = s_light_tiles[lt_idx];
    let tile = s_card_tiles[lt.card_tile_idx];
    let page = s_card_pages[tile.page_idx];
    let card = s_cards[page.card_meta.x];
    let light = s_lights[lt.light_idx];

    let state_slot = page.temporal.x;
    if (state_slot < (arrayLength(&s_page_state) >> 1u)) {
      direct_temporal_idx = s_page_state[state_slot * 2u + 1u].x;
    }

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
        tile_uniform_ds = true;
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
      tile_uniform_ds = false;
    }

    // 16-bit RGB555+1b shadow mask: default complete with factor = 0 (unlit / invalid texel).
    var factor = vec3<f32>(0.0);
    var complete = true;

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
          var combined = sc_eval_light_modulation(
            lt.light_idx,
            light,
            wp,
            u_sc_dir.cam_pos_pre_exp.xyz,
          );
          if (light.flags_meta.x == 0u && sc_is_visible_to_light(combined)) {
            combined *= sc_eval_cloud_shadow(t_cloud_shadow, u_sc_dir, ev.ray_dir, wp);
          }
          if (!sc_is_visible_to_light(combined)) {
            // Culled by LightFunction / IES / Cookie / Cloud transmittance: skip HWRT shadow ray.
            factor = vec3<f32>(0.0);
            complete = true;
          } else if (!ev.casts_shadow) {
            factor = combined;
            complete = true;
          } else {
            factor = combined;
            complete = false;
            needs_trace = true;
          }
        }
      }
    }

    let m16 = sc_pack_shadow_mask16(factor, complete);
    atomicOr(&wg_mask[lidx >> 1u], m16 << ((lidx & 1u) * 16u));

    // UE 5.9.0 ComputeTileTraceDownsampleLevel: require ALL 4 texels in the 2x2 quad to need
    // tracing (valid depth + lit + visible after LF/IES/Cookie/Cloud + casting shadow) before
    // enabling DownSampleLevel = 1.
    if (!needs_trace) {
      atomicStore(&wg_quad_all_trace[q_idx], 0u);
    }
  }
  workgroupBarrier();

  if (tile_active) {
    if (lidx < SC_SHADOW_MASK_TILE_DWORDS) {
      let mask_slot = lt_idx * SC_SHADOW_MASK_TILE_DWORDS + lidx;
      if (mask_slot < arrayLength(&s_shadow_mask_tiles)) {
        s_shadow_mask_tiles[mask_slot] = atomicLoad(&wg_mask[lidx]);
      }
    }
    let quad_all_trace = atomicLoad(&wg_quad_all_trace[q_idx]) != 0u;
    let ds_level = select(0u, 1u, tile_uniform_ds && quad_all_trace);
    var emit_trace = needs_trace;
    if (ds_level == 1u) {
      let sub_quad_idx = ((lid.y & 1u) << 1u) | (lid.x & 1u);
      emit_trace = (sub_quad_idx == (direct_temporal_idx & 3u));
    }
    if (emit_trace) {
      let trace_lx = lid.x;
      let trace_ly = lid.y;
      let local_slot = atomicAdd(&wg_num_traces, 1u);
      wg_traces[local_slot] = sc_pack_shadow_trace(lt_idx, trace_lx, trace_ly, ds_level);
    }
  }
  workgroupBarrier();

  let wg_count = select(0u, atomicLoad(&wg_num_traces), tile_active);
  if (tile_active && lidx == 0u && wg_count > 0u) {
    let trace_cap = min(u_sc_dir.params1.x, arrayLength(&s_shadow_traces));
    let global_off = atomicAdd(&ctx.shadow_trace_count, wg_count);
    wg_global_offset = global_off;
    let clamped_end = min(global_off + wg_count, trace_cap);
    if (clamped_end > 0u) {
      let groups = (clamped_end + 63u) >> 6u;
      atomicMax(&sc_indirect_args[12], groups);
    }
  }
  workgroupBarrier();

  if (tile_active && lidx < wg_count) {
    let trace_cap = min(u_sc_dir.params1.x, arrayLength(&s_shadow_traces));
    let dst = wg_global_offset + lidx;
    if (dst < trace_cap) {
      s_shadow_traces[dst] = wg_traces[lidx];
    }
  }
}
