// Pass SC-9: DirectLightingHardwareRayTracingCS (UE 5.9.0 LumenSceneDirectLighting).
// 1D indirect dispatch (`dispatchIndirect` at byte offset 48, workgroup_size 64) over compacted
// 4-byte packed `s_shadow_traces`. Traces inline HWRT shadow rays
// (RAY_FLAG_TERMINATE_ON_FIRST_HIT | RAY_FLAG_CULL_FRONT_FACING + alpha-masked cutouts via
// `t_rt_textures`) using UE's light-direction bias `GetCardWorldPositionForShadowing`, atomically
// updates 16-bit RGB555+1b shadow factors (preserving pre-shadow LF/IES/Cookie/Cloud RGB) in
// `s_shadow_mask_tiles`, and broadcasts to the 2x2 quad when `DownSampleLevel == 1`.

enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__

const SC_RT_TEX_TABLE_SIZE: u32 = 4096u;
const SC_RT_MAT_ALPHA_MASKED: u32 = 1u << 1u;
const SC_RT_MAT_FLIP_Y_BASE: u32 = 1u << 4u;
const SC_RT_MAT_HAS_ALPHA_TEX: u32 = 1u << 6u;
// Naga/SPIR-V/HLSL RayFlag values:
//   FORCE_OPAQUE = 0x01u, TERMINATE_ON_FIRST_HIT = 0x04u, CULL_FRONT_FACING = 0x20u.
const SC_RAY_FLAG_FORCE_OPAQUE: u32 = 0x01u;
const SC_RAY_FLAG_TERMINATE_ON_FIRST_HIT: u32 = 0x04u;
const SC_RAY_FLAG_CULL_FRONT_FACING: u32 = 0x20u;

struct ScRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  geom: vec4<u32>,
  tex_slots: vec4<u32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  subsurface: vec4<f32>,
};

struct ScRtTriangle {
  w0: vec4<u32>,
  w1: vec4<u32>,
  w2: vec4<u32>,
};

@group(0) @binding(0) var<storage, read> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<ScRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<ScRtTriangle>;
@group(0) @binding(4) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(5) var s_lin: sampler;
@group(0) @binding(6) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(7) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(8) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(9) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(10) var<storage, read> s_shadow_traces: array<u32>;
@group(0) @binding(11) var<storage, read> ctx_raw: array<u32>; // ScUpdateContext[22] = shadow_trace_count (plain read avoids DXC ByteAddressBuffer.InterlockedOr)
@group(0) @binding(12) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(13) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(14) var<storage, read_write> s_shadow_mask_tiles: array<atomic<u32>>;
@group(0) @binding(15) var s_rt_rep: sampler;
@group(0) @binding(16) var far_field_tlas: acceleration_structure;
@group(0) @binding(17) var<storage, read> s_light_tiles: array<ScLightTile>;

fn sc_rt_mirror_coord(c: f32) -> f32 {
  return 1.0 - abs(fract(c * 0.5) * 2.0 - 1.0);
}

fn sc_rt_sample_tex(slot: u32, uv: vec2<f32>, mf: u32) -> vec4<f32> {
  let addr_u = (mf >> 16u) & 3u;
  let addr_v = (mf >> 18u) & 3u;
  if (addr_u == 0u && addr_v == 0u) {
    return textureSampleLevel(t_rt_textures[slot], s_rt_rep, uv, 0.0);
  }
  if (addr_u != 0u && addr_v != 0u) {
    let su = select(uv.x, sc_rt_mirror_coord(uv.x), addr_u == 2u);
    let sv = select(uv.y, sc_rt_mirror_coord(uv.y), addr_v == 2u);
    return textureSampleLevel(t_rt_textures[slot], s_lin, vec2<f32>(su, sv), 0.0);
  }
  let dims = vec2<f32>(max(textureDimensions(t_rt_textures[slot], 0), vec2<u32>(1u)));
  let half_px = min(vec2<f32>(0.5) / dims, vec2<f32>(0.499));
  var su = uv.x;
  var sv = uv.y;
  if (addr_u == 1u) {
    su = clamp(su, half_px.x, 1.0 - half_px.x);
  } else if (addr_u == 2u) {
    su = clamp(sc_rt_mirror_coord(su), half_px.x, 1.0 - half_px.x);
  }
  if (addr_v == 1u) {
    sv = clamp(sv, half_px.y, 1.0 - half_px.y);
  } else if (addr_v == 2u) {
    sv = clamp(sc_rt_mirror_coord(sv), half_px.y, 1.0 - half_px.y);
  }
  return textureSampleLevel(t_rt_textures[slot], s_rt_rep, vec2<f32>(su, sv), 0.0);
}

fn sc_rt_eval_alpha(inst_idx: u32, prim_idx: u32, bary: vec2<f32>, tri_len: u32) -> bool {
  if (inst_idx >= arrayLength(&rt_instances)) {
    return true;
  }
  let inst = rt_instances[inst_idx];
  let mf = inst.geom.z;
  if ((mf & SC_RT_MAT_ALPHA_MASKED) == 0u) {
    return true;
  }
  var uv = vec2<f32>(0.5, 0.5);
  let tri_off = inst.geom.x;
  if (prim_idx < inst.geom.y && (tri_off + prim_idx) < tri_len) {
    let tri = rt_triangles[tri_off + prim_idx];
    let uv0 = vec2<f32>(bitcast<f32>(tri.w0.x), bitcast<f32>(tri.w0.y));
    let uv1 = vec2<f32>(bitcast<f32>(tri.w0.z), bitcast<f32>(tri.w0.w));
    let uv2 = vec2<f32>(bitcast<f32>(tri.w1.x), bitcast<f32>(tri.w1.y));
    uv = uv0 * (1.0 - bary.x - bary.y) + uv1 * bary.x + uv2 * bary.y;
  }
  let m_uv = vec2<f32>(
    inst.uv_xform0.x * uv.x + inst.uv_xform0.z * uv.y + inst.uv_xform1.x,
    inst.uv_xform0.y * uv.x + inst.uv_xform0.w * uv.y + inst.uv_xform1.y,
  );
  var alpha = 1.0;
  let base_slot = inst.tex_slots.x & 0xffffu;
  if (base_slot < SC_RT_TEX_TABLE_SIZE) {
    let uv_b = select(m_uv, vec2<f32>(m_uv.x, 1.0 - m_uv.y), (mf & SC_RT_MAT_FLIP_Y_BASE) != 0u);
    alpha *= sc_rt_sample_tex(base_slot, uv_b, mf).a;
  }
  if ((mf & SC_RT_MAT_HAS_ALPHA_TEX) != 0u) {
    let a_slot = inst.tex_slots.z & 0xffffu;
    if (a_slot < SC_RT_TEX_TABLE_SIZE) {
      let uv_a = select(m_uv, vec2<f32>(m_uv.x, 1.0 - m_uv.y), ((mf >> 12u) & 1u) != 0u);
      let raw_a = sc_rt_sample_tex(a_slot, uv_a, mf);
      let ch = inst.geom.w & 3u;
      alpha *= select(select(raw_a.r, raw_a.g, ch == 1u), select(raw_a.b, raw_a.a, ch == 3u), ch >= 2u);
    }
  }
  return alpha > inst.uv_xform1.w;
}

fn sc_trace_shadow(origin: vec3<f32>, dir: vec3<f32>, tmin: f32, tmax: f32) -> f32 {
  if (tmax <= tmin) {
    return 1.0;
  }
  var rq: ray_query;
  // UE 5.9.0 LumenSceneDirectLightingHardwareRayTracing.usf:160:
  // RAY_FLAG_TERMINATE_ON_FIRST_HIT (0x04u) | RAY_FLAG_CULL_FRONT_FACING (0x20u),
  // instance mask RAY_TRACING_MASK_OPAQUE_SHADOW (0x08u).
  let ray_flags = SC_RAY_FLAG_TERMINATE_ON_FIRST_HIT | SC_RAY_FLAG_CULL_FRONT_FACING;
  rayQueryInitialize(&rq, scene_tlas, RayDesc(ray_flags, 0x08u, tmin, tmax, origin, dir));
  let tri_len = arrayLength(&rt_triangles);
  var steps = 0u;
  while (rayQueryProceed(&rq)) {
    steps += 1u;
    if (steps > 12u) {
      rayQueryConfirmIntersection(&rq);
      rayQueryTerminate(&rq);
      if (steps > 13u) {
        break;
      }
      continue;
    }
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      if (sc_rt_eval_alpha(cand.instance_custom_data, cand.primitive_index, cand.barycentrics, tri_len)) {
        rayQueryConfirmIntersection(&rq);
      }
    }
  }
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(0.0, 1.0, hit.kind == RAY_QUERY_INTERSECTION_NONE);
}

fn sc_trace_far_field_shadow(origin: vec3<f32>, dir: vec3<f32>, tmin: f32, tmax: f32) -> f32 {
  if (tmax <= tmin) {
    return 1.0;
  }
  var rq: ray_query;
  // RAY_FLAG_FORCE_OPAQUE (0x01u) | RAY_FLAG_TERMINATE_ON_FIRST_HIT (0x04u) | RAY_FLAG_CULL_FRONT_FACING (0x20u),
  // instance mask RAY_TRACING_MASK_OPAQUE_SHADOW (0x08u).
  let ray_flags = SC_RAY_FLAG_FORCE_OPAQUE | SC_RAY_FLAG_TERMINATE_ON_FIRST_HIT | SC_RAY_FLAG_CULL_FRONT_FACING;
  rayQueryInitialize(&rq, far_field_tlas, RayDesc(ray_flags, 0x08u, tmin, tmax, origin, dir));
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(0.0, 1.0, hit.kind == RAY_QUERY_INTERSECTION_NONE);
}

fn sc_update_shadow_mask16_vis(lt_idx: u32, texel_idx: u32, vis: f32) {
  let slot = lt_idx * SC_SHADOW_MASK_TILE_DWORDS + (texel_idx >> 1u);
  if (slot >= arrayLength(&s_shadow_mask_tiles)) {
    return;
  }
  let shift = (texel_idx & 1u) * 16u;
  let clear_mask = ~(0xffffu << shift);
  var cur = atomicLoad(&s_shadow_mask_tiles[slot]);
  loop {
    let m16 = (cur >> shift) & 0xffffu;
    if (sc_unpack_shadow_mask16_complete(m16)) {
      break;
    }
    let rgb = sc_unpack_shadow_mask16_rgb(m16) * vis;
    let next_m16 = sc_pack_shadow_mask16(rgb, true);
    let next_word = (cur & clear_mask) | (next_m16 << shift);
    let res = atomicCompareExchangeWeak(&s_shadow_mask_tiles[slot], cur, next_word);
    if (res.exchanged) {
      break;
    }
    cur = res.old_value;
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let trace_idx = gid.x;
  let total_traces = min(ctx_raw[22u], arrayLength(&s_shadow_traces));
  if (trace_idx >= total_traces) {
    return;
  }

  let tr = sc_unpack_shadow_trace(s_shadow_traces[trace_idx]);
  if (tr.light_tile_idx >= arrayLength(&s_light_tiles)) {
    return;
  }
  let lt = s_light_tiles[tr.light_tile_idx];
  if (lt.card_tile_idx >= arrayLength(&s_card_tiles) || lt.light_idx >= arrayLength(&s_lights)) {
    return;
  }
  let tile = s_card_tiles[lt.card_tile_idx];
  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let light = s_lights[lt.light_idx];

  let lx = tr.coord_x;
  let ly = tr.coord_y;
  let ds_level = tr.downsample_level;

  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let phys_coord = vec2<i32>(i32((ptx << 3u) + lx), i32((pty << 3u) + ly));

  let ltx = tile.page_tile_xy & 0xffffu;
  let lty = tile.page_tile_xy >> 16u;
  let texel_in_page = vec2<f32>(f32((ltx << 3u) + lx), f32((lty << 3u) + ly));

  let d = textureLoad(t_sc_depth, phys_coord, 0).r;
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

  var vis = 1.0;
  let is_directional = light.flags_meta.x == 0u;
  // UE 5.9.0 LumenSceneDirectLightingHardwareRayTracing.usf:134,151:
  // Origin = GetCardWorldPositionForShadowing(WorldPosition, L, WorldNormal, ShadowRayBias (1.0 cm));
  // Local-light TMax = max(length(ToLight) - HardwareRayTracingEndBias (1.0 cm), 0.0).
  let shadow_ray_bias = select(SC_SHADOW_RAY_BIAS_M, u_sc_dir.tuning.y, u_sc_dir.tuning.y > 0.0);
  let light_tmax = select(max(ev.ray_dist - SC_SHADOW_END_BIAS_M, 0.0), ev.ray_dist, is_directional);
  if (light_tmax > 0.0) {
    let origin = sc_card_world_pos_for_shadowing(wp, ev.ray_dir, wn, shadow_ray_bias);
    let is_far_field_card = ((bitcast<u32>(card.mc_origin_axes.w) >> 25u) & 1u) != 0u;
    let ff_enabled = u_sc_dir.far_field_params.x > 0.5;
    let ff_max_dist = max(u_sc_dir.far_field_params.y, 100.0);
    let ff_bias = max(u_sc_dir.far_field_params.z, 0.0);
    let nf_max_dist = max(u_sc_dir.far_field_params.w, 32.0);
    // UE 5.9.0 LumenSceneDirectLightingHardwareRayTracing.usf:168-209:
    // 1. All cards trace far_field_tlas up to FarFieldMaxTraceDistance when FarField is enabled.
    // 2. FarField cards skip near-field scene_tlas completely.
    var occluded = false;
    if (ff_enabled) {
      let ff_tmin = select(ff_bias, 0.0, is_far_field_card);
      let ff_tmax = min(light_tmax, ff_max_dist);
      occluded = sc_trace_far_field_shadow(origin, ev.ray_dir, ff_tmin, ff_tmax) < 0.5;
    }
    if (!occluded && !is_far_field_card) {
      let nf_tmax = min(light_tmax, nf_max_dist);
      occluded = sc_trace_shadow(origin, ev.ray_dir, 0.0, nf_tmax) < 0.5;
    }
    vis = select(1.0, 0.0, occluded);
  }

  if (ds_level == 0u) {
    sc_update_shadow_mask16_vis(tr.light_tile_idx, ly * 8u + lx, vis);
  } else {
    // Broadcast 2x2 quad shadow result to all 4 sub-texels while preserving each sub-texel's
    // pre-computed LightFunction / IES / Cookie / Cloud RGB555 modulation via CAS.
    let qx = lx & ~1u;
    let qy = ly & ~1u;
    for (var dy = 0u; dy < 2u; dy = dy + 1u) {
      for (var dx = 0u; dx < 2u; dx = dx + 1u) {
        sc_update_shadow_mask16_vis(tr.light_tile_idx, (qy + dy) * 8u + (qx + dx), vis);
      }
    }
  }
}
