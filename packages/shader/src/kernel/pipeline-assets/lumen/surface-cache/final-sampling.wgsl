// Lightweight UE 5.8.1-aligned Surface Cache FinalLighting sampling library for HWRT consumers
// (`013.wgsl` Sparse RC, `018.wgsl` Screen Probe, `020.wgsl` Reflections).
// Uses only 2 textures (`t_sc_depth`, `t_sc_final`) and 3 read-only storage buffers
// (`s_mesh_cards`, `s_cards`, `s_page_table`) + 1 uniform (`u_sc`), staying strictly within
// the 16-SSBO per-stage limit across Metal, DX12, Vulkan, and Lavapipe.

const SC_INVALID_MESH_CARDS: u32 = 0xffffffffu;
const SC_DEPTH_INVALID: f32 = 0.9995;

struct GpuMeshCards {
  rot0_origin_x: vec4<f32>,
  rot1_origin_y: vec4<f32>,
  rot2_origin_z: vec4<f32>,
  meta_lookup01: vec4<u32>, // x=card_offset, y=num_cards|(flags<<16), z=lookup[-X], w=lookup[+X]
  lookup2345: vec4<u32>,    // x=[-Y], y=[+Y], z=[-Z], w=[+Z]
};

struct GpuCardData {
  rot0_origin_x: vec4<f32>,
  rot1_origin_y: vec4<f32>,
  rot2_origin_z: vec4<f32>,
  mc_origin_axes: vec4<f32>,  // xyz=mc_origin, w=bitcast(packed_axes|dir<<16|has_pages<<24)
  mc_extent_texel: vec4<f32>, // xyz=mc_extent, w=texel_size_m
  page_meta: vec4<u32>,       // x=pages_x|(pages_y<<16), y=page_table_offset, z=res_bias_xy, w=dir_index
};

struct GpuSurfaceCacheParams {
  counts: vec4<u32>,        // x=num_mesh_cards, y=num_cards, z=num_pages, w=atlas_size_u32
  atlas_pre_exp: vec4<f32>, // x=atlas_size_f, y=inv_atlas, z=cached_pre_exp, w=inv_pre_exp
};

struct SurfaceCacheFinalSample {
  radiance: vec3<f32>,
  valid: bool,
  valid_mesh_cards: bool,
  best_card_idx: u32,
  best_page_xy: vec2<u32>,
  best_card_max_ext: f32,
};

struct CardFinalSampleEx {
  rad_w: vec4<f32>,
  page_xy: vec2<u32>,
  max_ext: f32,
};

fn scf_shuffle_pick(v: vec3<f32>, code: u32) -> f32 {
  let axis = (code >> 1u) & 3u;
  let val = select(select(v.z, v.y, axis == 1u), v.x, axis == 0u);
  return select(-val, val, (code & 1u) != 0u);
}

fn scf_shuffle_pick_abs(v: vec3<f32>, code: u32) -> f32 {
  let axis = (code >> 1u) & 3u;
  return abs(select(select(v.z, v.y, axis == 1u), v.x, axis == 0u));
}

fn scf_shuffle_axes(v: vec3<f32>, packed_axes: u32) -> vec3<f32> {
  return vec3<f32>(
    scf_shuffle_pick(v, packed_axes & 7u),
    scf_shuffle_pick(v, (packed_axes >> 3u) & 7u),
    scf_shuffle_pick(v, (packed_axes >> 6u) & 7u),
  );
}

fn scf_shuffle_axes_abs(v: vec3<f32>, packed_axes: u32) -> vec3<f32> {
  return vec3<f32>(
    scf_shuffle_pick_abs(v, packed_axes & 7u),
    scf_shuffle_pick_abs(v, (packed_axes >> 3u) & 7u),
    scf_shuffle_pick_abs(v, (packed_axes >> 6u) & 7u),
  );
}

fn scf_ctz32(v_in: u32) -> u32 {
  let v = v_in & (0u - v_in);
  return select(0u, 16u, (v & 0xffff0000u) != 0u) +
    select(0u, 8u, (v & 0xff00ff00u) != 0u) +
    select(0u, 4u, (v & 0xf0f0f0f0u) != 0u) +
    select(0u, 2u, (v & 0xccccccccu) != 0u) +
    select(0u, 1u, (v & 0xaaaaaaaau) != 0u);
}

fn scf_lookup_mask(mc: GpuMeshCards, dir_idx: u32) -> u32 {
  switch dir_idx {
    case 0u: { return mc.meta_lookup01.z; }
    case 1u: { return mc.meta_lookup01.w; }
    case 2u: { return mc.lookup2345.x; }
    case 3u: { return mc.lookup2345.y; }
    case 4u: { return mc.lookup2345.z; }
    default: { return mc.lookup2345.w; }
  }
}

fn sample_lumen_card_final_ex(
  card: GpuCardData,
  mc_pos: vec3<f32>,
  mostly_two_sided: bool,
  inv_pre_exposure: f32,
) -> CardFinalSampleEx {
  var zero = CardFinalSampleEx(vec4<f32>(0.0), vec2<u32>(0u), 0.0);
  let packed_meta = bitcast<u32>(card.mc_origin_axes.w);
  let packed_axes = packed_meta & 0x1ffu;
  let has_pages = ((packed_meta >> 24u) & 1u) != 0u;
  let is_far_field_card = ((packed_meta >> 25u) & 1u) != 0u;
  let pages_x = card.page_meta.x & 0xffffu;
  let pages_y = (card.page_meta.x >> 16u) & 0xffffu;
  if (!has_pages || pages_x == 0u || pages_y == 0u) {
    return zero;
  }

  let local_p = scf_shuffle_axes(mc_pos - card.mc_origin_axes.xyz, packed_axes);
  let local_ext = max(scf_shuffle_axes_abs(card.mc_extent_texel.xyz, packed_axes), vec3<f32>(1e-4));
  let card_uv = vec2<f32>(
    (local_p.x / local_ext.x) * 0.5 + 0.5,
    -(local_p.y / local_ext.y) * 0.5 + 0.5,
  );
  if (card_uv.x < -0.02 || card_uv.x > 1.02 || card_uv.y < -0.02 || card_uv.y > 1.02) {
    return zero;
  }
  let clamped_uv = clamp(card_uv, vec2<f32>(0.0), vec2<f32>(0.999999));
  let v_coord = clamped_uv * vec2<f32>(f32(pages_x), f32(pages_y));
  let v_page = min(vec2<u32>(floor(v_coord)), vec2<u32>(pages_x - 1u, pages_y - 1u));
  let pt_idx = card.page_meta.y + v_page.x + v_page.y * pages_x;
  if (pt_idx >= arrayLength(&s_page_table)) {
    return zero;
  }
  let pt = s_page_table[pt_idx];
  let res_x = 1u << ((pt.x >> 24u) & 0xfu);
  let res_y = 1u << ((pt.x >> 28u) & 0xfu);
  if (res_x < 8u || res_y < 8u) {
    return zero;
  }

  let bias_px = vec2<f32>(f32((pt.x & 0xfffu) * 8u), f32(((pt.x >> 12u) & 0xfffu) * 8u));
  let scale_px = vec2<f32>(f32(min(res_x, 128u)), f32(min(res_y, 128u)));
  let page_uv = fract(v_coord);
  let coord_in_page = clamp(
    page_uv * scale_px,
    vec2<f32>(0.5),
    scale_px - vec2<f32>(0.5 + 1.0 / 512.0),
  );
  let atlas_px = bias_px + coord_in_page;

  let raw_query_depth = 0.5 - 0.5 * (local_p.z / local_ext.z);
  if (raw_query_depth < -0.1 || raw_query_depth > 1.1) {
    return zero;
  }
  let query_depth = saturate(raw_query_depth);
  let card_depth_range = 2.0 * local_ext.z;
  // UE 5.9.0: Near Field SurfaceCacheDepthBias = 0.10m (10cm), Far Field = 10.0m (1000cm).
  let base_depth_bias = select(0.10, 10.0, is_far_field_card);
  let depth_bias = max(base_depth_bias, card.mc_extent_texel.w * 2.0) + select(0.0, 0.50, mostly_two_sided);

  let min_i = vec2<i32>(bias_px);
  let max_i = min_i + vec2<i32>(scale_px) - vec2<i32>(1, 1);
  let f = atlas_px - vec2<f32>(0.5);
  let base_i = vec2<i32>(floor(f));
  let frac = saturate(fract(f));

  var rad_acc = vec3<f32>(0.0);
  var w_acc = 0.0;

  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - frac.y, frac.y, dy == 1);
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - frac.x, frac.x, dx == 1);
      let c = clamp(base_i + vec2<i32>(dx, dy), min_i, max_i);
      let d = textureLoad(t_sc_depth, c, 0).r;
      if (d >= SC_DEPTH_INVALID) {
        continue;
      }
      let err_m = abs(d - query_depth) * card_depth_range;
      if (err_m > depth_bias) {
        continue;
      }
      let depth_w = clamp(1.0 - err_m / max(depth_bias, 1e-4), 0.05, 1.0);
      let w = wx * wy * depth_w;
      let raw_final = textureLoad(t_sc_final, c, 0).rgb;
      rad_acc += max(raw_final, vec3<f32>(0.0)) * inv_pre_exposure * w;
      w_acc += w;
    }
  }

  if (w_acc > 1e-5) {
    return CardFinalSampleEx(vec4<f32>(rad_acc / w_acc, w_acc), v_page, max(local_ext.x, local_ext.y));
  }
  return zero;
}

fn sample_lumen_card_final(
  card: GpuCardData,
  mc_pos: vec3<f32>,
  mostly_two_sided: bool,
  inv_pre_exposure: f32,
) -> vec4<f32> {
  return sample_lumen_card_final_ex(card, mc_pos, mostly_two_sided, inv_pre_exposure).rad_w;
}

fn sample_lumen_mesh_cards_final(
  mesh_cards_index: u32,
  world_pos: vec3<f32>,
  world_normal: vec3<f32>,
) -> SurfaceCacheFinalSample {
  var out = SurfaceCacheFinalSample(vec3<f32>(0.0), false, false, SC_INVALID_MESH_CARDS, vec2<u32>(0u), 0.0);
  let num_mc = arrayLength(&s_mesh_cards);
  let num_cards = arrayLength(&s_cards);
  if (mesh_cards_index == SC_INVALID_MESH_CARDS || mesh_cards_index >= num_mc) {
    return out;
  }
  out.valid_mesh_cards = true;

  let mc = s_mesh_cards[mesh_cards_index];
  let mc_origin = vec3<f32>(mc.rot0_origin_x.w, mc.rot1_origin_y.w, mc.rot2_origin_z.w);
  let rel = world_pos - mc_origin;
  let mc_pos = vec3<f32>(
    dot(mc.rot0_origin_x.xyz, rel),
    dot(mc.rot1_origin_y.xyz, rel),
    dot(mc.rot2_origin_z.xyz, rel),
  );
  let mc_n_raw = vec3<f32>(
    dot(mc.rot0_origin_x.xyz, world_normal),
    dot(mc.rot1_origin_y.xyz, world_normal),
    dot(mc.rot2_origin_z.xyz, world_normal),
  );
  let mc_n_len = length(mc_n_raw);
  let mc_n = select(vec3<f32>(0.0, 1.0, 0.0), mc_n_raw / mc_n_len, mc_n_len > 1e-5);
  let axis_w = mc_n * mc_n;
  let card_offset = mc.meta_lookup01.x;
  let mostly_two_sided = ((mc.meta_lookup01.y >> 17u) & 1u) != 0u;
  let inv_pre_exp = 1.0;

  var rad_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  var best_w = 0.0;

  for (var axis = 0u; axis < 3u; axis = axis + 1u) {
    let comp = select(select(mc_n.z, mc_n.y, axis == 1u), mc_n.x, axis == 0u);
    let aw = select(select(axis_w.z, axis_w.y, axis == 1u), axis_w.x, axis == 0u);
    if (aw < 1e-4) {
      continue;
    }
    let dir_idx = axis * 2u + select(0u, 1u, comp >= 0.0);
    var mask = scf_lookup_mask(mc, dir_idx);
    while (mask != 0u) {
      let bit = scf_ctz32(mask);
      mask = mask & ~(1u << bit);
      let card_idx = card_offset + bit;
      if (card_idx >= num_cards) {
        continue;
      }
      let sx = sample_lumen_card_final_ex(s_cards[card_idx], mc_pos, mostly_two_sided, inv_pre_exp);
      if (sx.rad_w.w > 1e-5) {
        let w = aw * sx.rad_w.w;
        rad_sum += sx.rad_w.xyz * w;
        w_sum += w;
        if (w > best_w) {
          best_w = w;
          out.best_card_idx = card_idx;
          out.best_page_xy = sx.page_xy;
          out.best_card_max_ext = sx.max_ext;
        }
      }
    }
  }

  if (w_sum > 1e-5) {
    out.radiance = rad_sum / w_sum;
    out.valid = true;
  }
  return out;
}
