// UE 5.8.1-aligned Lumen Surface Cache Cards GPU structures and O(1) sampling helpers.
// Shared by ViewportOutput visualizers (Phase 1) and HWRT GI/Reflections/RC consumers (Phase 2/3).

const SC_INVALID_MESH_CARDS: u32 = 0xffffffffu;
const SC_VIS_MISSING: u32 = 0u;
const SC_VIS_UNCACHED: u32 = 1u;
const SC_VIS_VALID: u32 = 2u;
const SC_PHYSICAL_PAGE_SIZE: f32 = 128.0;
const SC_DEPTH_INVALID: f32 = 0.9995;

struct GpuMeshCards {
  // WorldToLocalRot rows (xyz) + WorldOrigin (w)
  rot0_origin_x: vec4<f32>,
  rot1_origin_y: vec4<f32>,
  rot2_origin_z: vec4<f32>,
  // x=card_offset, y=(num_cards & 0xFFFF) | ((mostly_two_sided ? 1 : 0) << 17), z=lookup[0], w=lookup[1]
  meta_lookup01: vec4<u32>,
  // lookup[2..5]
  lookup2345: vec4<u32>,
};

struct GpuCardData {
  // WorldToLocalRot columns = [wx, wy, wz] transposed (so rot0=(wx.x, wy.x, wz.x)), w=world_origin
  rot0_origin_x: vec4<f32>,
  rot1_origin_y: vec4<f32>,
  rot2_origin_z: vec4<f32>,
  // xyz=mc_origin, w=bitcast<f32>(packed_axes[0:8] | hires_px[9:14] | dir_index[16:19] | (has_pages << 24) | (far_field << 25) | hires_py[26:31])
  mc_origin_axes: vec4<f32>,
  // xyz=mc_extent (scaled mesh-card local extent), w=avg_texel_size_m
  mc_extent_texel: vec4<f32>,
  // x=size_in_pages_x|(size_in_pages_y<<16), y=page_table_offset, z=bias_x|(bias_y<<8)|(channels<<16), w=hires_page_table_offset
  page_meta: vec4<u32>,
};

struct GpuCardPageData {
  // x=card_index, y=page_table_offset, z=phys_w|(phys_h<<16), w=tiles_x|(tiles_y<<16)
  card_meta: vec4<u32>,
  card_uv_rect: vec4<f32>,
  atlas_uv_rect: vec4<f32>,
  temporal: vec4<u32>,
};

struct GpuSurfaceCacheParams {
  // x=mesh_cards_count, y=cards_count, z=pages_count, w=atlas_size
  counts: vec4<u32>,
  // x=atlas_size_f, y=inv_atlas_size, z=cached_pre_exposure, w=inv_cached_pre_exposure
  atlas_pre_exp: vec4<f32>,
};

struct SurfaceCacheSample {
  albedo: vec3<f32>,
  world_normal: vec3<f32>,
  emissive: vec3<f32>,
  direct_lighting: vec3<f32>,
  indirect_lighting: vec3<f32>,
  final_lighting: vec3<f32>,
  depth_m: f32,
  weight: f32,
  status: u32, // SC_VIS_MISSING | SC_VIS_UNCACHED | SC_VIS_VALID
  best_card_idx: u32,
  best_dir_idx: u32,
  best_card_uv: vec2<f32>,
  best_texel_coord: vec2<f32>,
  best_page_res: vec2<f32>,
};

fn sc_shuffle_pick(v: vec3<f32>, code: u32) -> f32 {
  let axis = (code >> 1u) & 3u;
  let sgn = select(-1.0, 1.0, (code & 1u) != 0u);
  let val = select(select(v.x, v.y, axis == 1u), v.z, axis >= 2u);
  return val * sgn;
}

fn sc_shuffle_pick_abs(v: vec3<f32>, code: u32) -> f32 {
  let axis = (code >> 1u) & 3u;
  let val = select(select(v.x, v.y, axis == 1u), v.z, axis >= 2u);
  return abs(val);
}

fn shuffle_card_axes(v: vec3<f32>, packed_axes: u32) -> vec3<f32> {
  return vec3<f32>(
    sc_shuffle_pick(v, packed_axes & 7u),
    sc_shuffle_pick(v, (packed_axes >> 3u) & 7u),
    sc_shuffle_pick(v, (packed_axes >> 6u) & 7u),
  );
}

fn shuffle_card_axes_abs(v: vec3<f32>, packed_axes: u32) -> vec3<f32> {
  return vec3<f32>(
    sc_shuffle_pick_abs(v, packed_axes & 7u),
    sc_shuffle_pick_abs(v, (packed_axes >> 3u) & 7u),
    sc_shuffle_pick_abs(v, (packed_axes >> 6u) & 7u),
  );
}

fn sc_ctz32(v_in: u32) -> u32 {
  let v = v_in & (0u - v_in);
  return select(0u, 16u, (v & 0xffff0000u) != 0u) +
    select(0u, 8u, (v & 0xff00ff00u) != 0u) +
    select(0u, 4u, (v & 0xf0f0f0f0u) != 0u) +
    select(0u, 2u, (v & 0xccccccccu) != 0u) +
    select(0u, 1u, (v & 0xaaaaaaaau) != 0u);
}

fn sc_mesh_cards_lookup_mask(mc: GpuMeshCards, dir_idx: u32) -> u32 {
  switch dir_idx {
    case 0u: { return mc.meta_lookup01.z; }
    case 1u: { return mc.meta_lookup01.w; }
    case 2u: { return mc.lookup2345.x; }
    case 3u: { return mc.lookup2345.y; }
    case 4u: { return mc.lookup2345.z; }
    default: { return mc.lookup2345.w; }
  }
}

fn sc_decode_card_normal_world(card: GpuCardData, raw_rg: vec2<f32>) -> vec3<f32> {
  let nxy = raw_rg * 2.0 - vec2<f32>(1.0);
  let nz = sqrt(max(1.0 - dot(nxy, nxy), 0.0));
  let cn = vec3<f32>(nxy.x, nxy.y, nz);
  let wn = vec3<f32>(
    dot(card.rot0_origin_x.xyz, cn),
    dot(card.rot1_origin_y.xyz, cn),
    dot(card.rot2_origin_z.xyz, cn),
  );
  let l = length(wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn / l, l > 1e-5);
}

fn sc_res_level_to_pages(res_lvl: u32) -> u32 {
  return select(1u, 1u << (res_lvl - 7u), res_lvl > 7u);
}

fn sc_resolve_page_table(
  card: GpuCardData,
  packed_meta: u32,
  clamped_uv: vec2<f32>,
  locked_pages: vec2<u32>,
) -> vec2<u32> {
  let pt_len = arrayLength(&s_page_table);
  let hires_px = (packed_meta >> 9u) & 0x3fu;
  let hires_py = (packed_meta >> 26u) & 0x3fu;
  let hires_pt_off = card.page_meta.w;
  if (hires_px > 0u && hires_py > 0u && hires_pt_off != 0xffffffffu) {
    let h_coord = clamped_uv * vec2<f32>(f32(hires_px), f32(hires_py));
    let h_page = min(vec2<u32>(floor(h_coord)), vec2<u32>(hires_px - 1u, hires_py - 1u));
    let h_idx = hires_pt_off + h_page.x + h_page.y * hires_px;
    if (h_idx < pt_len) {
      let h_pt = s_page_table[h_idx];
      if (((h_pt.x >> 24u) & 0xfu) >= 3u && ((h_pt.x >> 28u) & 0xfu) >= 3u) {
        return h_pt;
      }
    }
  }
  let l_coord = clamped_uv * vec2<f32>(f32(locked_pages.x), f32(locked_pages.y));
  let l_page = min(vec2<u32>(floor(l_coord)), locked_pages - vec2<u32>(1u));
  let l_idx = card.page_meta.y + l_page.x + l_page.y * locked_pages.x;
  if (l_idx < pt_len) {
    return s_page_table[l_idx];
  }
  return vec2<u32>(0u);
}

fn sample_lumen_card_surface(
  card: GpuCardData,
  mc_pos: vec3<f32>,
  mostly_two_sided: bool,
  inv_pre_exposure: f32,
) -> SurfaceCacheSample {
  var res: SurfaceCacheSample;
  res.albedo = vec3<f32>(0.0);
  res.world_normal = vec3<f32>(0.0, 1.0, 0.0);
  res.emissive = vec3<f32>(0.0);
  res.direct_lighting = vec3<f32>(0.0);
  res.indirect_lighting = vec3<f32>(0.0);
  res.final_lighting = vec3<f32>(0.0);
  res.depth_m = 0.0;
  res.weight = 0.0;
  res.status = SC_VIS_MISSING;
  res.best_card_idx = 0u;
  res.best_dir_idx = 0u;
  res.best_card_uv = vec2<f32>(0.0);
  res.best_texel_coord = vec2<f32>(0.0);
  res.best_page_res = vec2<f32>(1.0);

  let packed_meta = bitcast<u32>(card.mc_origin_axes.w);
  let packed_axes = packed_meta & 0x1ffu;
  let has_pages = ((packed_meta >> 24u) & 1u) != 0u;
  let pages_x = card.page_meta.x & 0xffffu;
  let pages_y = (card.page_meta.x >> 16u) & 0xffffu;
  if (!has_pages || pages_x == 0u || pages_y == 0u) {
    res.status = SC_VIS_UNCACHED;
    return res;
  }

  let local_p = shuffle_card_axes(mc_pos - card.mc_origin_axes.xyz, packed_axes);
  let local_ext = max(shuffle_card_axes_abs(card.mc_extent_texel.xyz, packed_axes), vec3<f32>(1e-4));
  let card_uv = vec2<f32>(
    (local_p.x / local_ext.x) * 0.5 + 0.5,
    -(local_p.y / local_ext.y) * 0.5 + 0.5,
  );
  if (card_uv.x < -0.02 || card_uv.x > 1.02 || card_uv.y < -0.02 || card_uv.y > 1.02) {
    return res;
  }
  let clamped_uv = clamp(card_uv, vec2<f32>(0.0), vec2<f32>(0.999999));
  let pt = sc_resolve_page_table(card, packed_meta, clamped_uv, vec2<u32>(pages_x, pages_y));
  let res_lvl_x = (pt.x >> 24u) & 0xfu;
  let res_lvl_y = (pt.x >> 28u) & 0xfu;
  if (res_lvl_x < 3u || res_lvl_y < 3u) {
    res.status = SC_VIS_UNCACHED;
    return res;
  }
  let res_x = 1u << res_lvl_x;
  let res_y = 1u << res_lvl_y;

  let eff_pages = vec2<u32>(sc_res_level_to_pages(res_lvl_x), sc_res_level_to_pages(res_lvl_y));
  let v_coord = clamped_uv * vec2<f32>(eff_pages);
  let v_page = min(vec2<u32>(floor(v_coord)), eff_pages - vec2<u32>(1u));
  let bias_px = vec2<f32>(f32((pt.x & 0xfffu) * 8u), f32(((pt.x >> 12u) & 0xfffu) * 8u));
  let scale_px = vec2<f32>(f32(min(res_x, 128u)), f32(min(res_y, 128u)));
  let page_uv = fract(v_coord);
  // UE 5.9.0 LumenSurfaceCacheSampling.ush:134-142: 0.5-texel interior page border remap + anti-bleed clamp.
  let min_uv_border = select(vec2<f32>(0.5), vec2<f32>(0.0), v_page == vec2<u32>(0u));
  let max_uv_border = select(vec2<f32>(0.5), vec2<f32>(0.0), v_page + vec2<u32>(1u) == eff_pages);
  let coord_in_page = clamp(
    page_uv * (scale_px - min_uv_border - max_uv_border) + min_uv_border,
    vec2<f32>(0.5),
    scale_px - vec2<f32>(0.5 + 1.0 / 512.0),
  );
  let atlas_px = bias_px + coord_in_page;

  let raw_query_depth = 0.5 - 0.5 * (local_p.z / local_ext.z);
  if (raw_query_depth < -0.1 || raw_query_depth > 1.1) {
    return res;
  }
  let query_depth = saturate(raw_query_depth);
  let card_depth_range = 2.0 * local_ext.z;
  let base_depth_bias = select(0.10, 10.0, ((packed_meta >> 25u) & 1u) != 0u);
  let depth_bias = max(base_depth_bias, card.mc_extent_texel.w * 2.0) + select(0.0, 0.50, mostly_two_sided);

  let min_i = vec2<i32>(bias_px);
  let max_i = min_i + vec2<i32>(scale_px) - vec2<i32>(1, 1);
  let f = atlas_px - vec2<f32>(0.5);
  let base_i = vec2<i32>(floor(f));
  let frac = saturate(fract(f));

  var alb_acc = vec3<f32>(0.0);
  var nrm_acc = vec3<f32>(0.0);
  var emi_acc = vec3<f32>(0.0);
  var dir_acc = vec3<f32>(0.0);
  var ind_acc = vec3<f32>(0.0);
  var fin_acc = vec3<f32>(0.0);
  var dep_acc = 0.0;
  var w_acc = 0.0;
  var saw_valid = false;

  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - frac.y, frac.y, dy == 1);
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - frac.x, frac.x, dx == 1);
      let c = clamp(base_i + vec2<i32>(dx, dy), min_i, max_i);
      let d = textureLoad(t_sc_depth, c, 0).r;
      if (d >= SC_DEPTH_INVALID) {
        continue;
      }
      saw_valid = true;
      let err_m = abs(d - query_depth) * card_depth_range;
      if (err_m > depth_bias) {
        continue;
      }
      let depth_w = clamp(1.0 - err_m / max(depth_bias, 1e-4), 0.05, 1.0);
      let w = wx * wy * depth_w;
      let raw_alb = textureLoad(t_sc_albedo, c, 0).rgb;
      let raw_nrm = textureLoad(t_sc_normal, c, 0).rg;
      let raw_emi = textureLoad(t_sc_emissive, c, 0).rgb;
      let raw_dir = textureLoad(t_sc_direct, c, 0).rgb;
      let raw_ind = textureLoad(t_sc_indirect, c, 0).rgb;
      let raw_fin = textureLoad(t_sc_final, c, 0).rgb;
      alb_acc += (raw_alb * raw_alb) * w;
      nrm_acc += sc_decode_card_normal_world(card, raw_nrm) * w;
      emi_acc += max(raw_emi, vec3<f32>(0.0)) * inv_pre_exposure * w;
      dir_acc += max(raw_dir, vec3<f32>(0.0)) * inv_pre_exposure * w;
      ind_acc += max(raw_ind, vec3<f32>(0.0)) * inv_pre_exposure * w;
      fin_acc += max(raw_fin, vec3<f32>(0.0)) * inv_pre_exposure * w;
      dep_acc += d * card_depth_range * w;
      w_acc += w;
    }
  }

  if (w_acc > 1e-5) {
    res.albedo = alb_acc / w_acc;
    let nl = length(nrm_acc);
    res.world_normal = select(vec3<f32>(0.0, 1.0, 0.0), nrm_acc / nl, nl > 1e-5);
    res.emissive = emi_acc / w_acc;
    res.direct_lighting = dir_acc / w_acc;
    res.indirect_lighting = ind_acc / w_acc;
    res.final_lighting = fin_acc / w_acc;
    res.depth_m = dep_acc / w_acc;
    res.weight = w_acc;
    res.status = SC_VIS_VALID;
    res.best_card_uv = clamped_uv;
    res.best_texel_coord = (vec2<f32>(v_page) + page_uv) * scale_px;
    res.best_page_res = vec2<f32>(eff_pages) * scale_px;
  } else if (!saw_valid) {
    res.status = SC_VIS_MISSING;
  }
  return res;
}

fn sample_lumen_mesh_cards(
  mesh_cards_index: u32,
  world_pos: vec3<f32>,
  world_normal: vec3<f32>,
) -> SurfaceCacheSample {
  var out: SurfaceCacheSample;
  out.albedo = vec3<f32>(0.0);
  out.world_normal = world_normal;
  out.emissive = vec3<f32>(0.0);
  out.direct_lighting = vec3<f32>(0.0);
  out.indirect_lighting = vec3<f32>(0.0);
  out.final_lighting = vec3<f32>(0.0);
  out.depth_m = 0.0;
  out.weight = 0.0;
  out.status = SC_VIS_MISSING;
  out.best_card_idx = 0u;
  out.best_dir_idx = 0u;
  out.best_card_uv = vec2<f32>(0.0);
  out.best_texel_coord = vec2<f32>(0.0);
  out.best_page_res = vec2<f32>(1.0);

  if (mesh_cards_index == SC_INVALID_MESH_CARDS || mesh_cards_index >= u_sc.counts.x) {
    out.status = SC_VIS_UNCACHED;
    return out;
  }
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
  let inv_pre_exp = select(1.0, u_sc.atlas_pre_exp.w, u_sc.atlas_pre_exp.w > 0.0);

  var alb_sum = vec3<f32>(0.0);
  var nrm_sum = vec3<f32>(0.0);
  var emi_sum = vec3<f32>(0.0);
  var dir_sum = vec3<f32>(0.0);
  var ind_sum = vec3<f32>(0.0);
  var fin_sum = vec3<f32>(0.0);
  var dep_sum = 0.0;
  var w_sum = 0.0;
  var best_w = 0.0;
  var saw_uncached = false;

  // Evaluate the 3 positive-projection axis directions matching UE EvaluateCardSample.
  for (var axis = 0u; axis < 3u; axis = axis + 1u) {
    let comp = select(select(mc_n.x, mc_n.y, axis == 1u), mc_n.z, axis == 2u);
    let dir_w = select(select(axis_w.x, axis_w.y, axis == 1u), axis_w.z, axis == 2u);
    if (dir_w <= 1e-4) {
      continue;
    }
    let dir_idx = axis * 2u + select(0u, 1u, comp >= 0.0);
    var mask = sc_mesh_cards_lookup_mask(mc, dir_idx);
    while (mask != 0u) {
      let bit = sc_ctz32(mask);
      mask = mask & (mask - 1u);
      let card_idx = card_offset + bit;
      if (card_idx >= u_sc.counts.y) {
        continue;
      }
      let s = sample_lumen_card_surface(
        s_cards[card_idx],
        mc_pos,
        mostly_two_sided,
        inv_pre_exp,
      );
      if (s.status == SC_VIS_VALID) {
        let w = dir_w * s.weight;
        alb_sum += s.albedo * w;
        nrm_sum += s.world_normal * w;
        emi_sum += s.emissive * w;
        dir_sum += s.direct_lighting * w;
        ind_sum += s.indirect_lighting * w;
        fin_sum += s.final_lighting * w;
        dep_sum += s.depth_m * w;
        w_sum += w;
        if (w > best_w) {
          best_w = w;
          out.best_card_idx = card_idx;
          out.best_dir_idx = dir_idx;
          out.best_card_uv = s.best_card_uv;
          out.best_texel_coord = s.best_texel_coord;
          out.best_page_res = s.best_page_res;
        }
      } else if (s.status == SC_VIS_UNCACHED) {
        saw_uncached = true;
      }
    }
  }

  if (w_sum > 1e-5) {
    out.albedo = alb_sum / w_sum;
    let nl = length(nrm_sum);
    out.world_normal = select(world_normal, nrm_sum / nl, nl > 1e-5);
    out.emissive = emi_sum / w_sum;
    out.direct_lighting = dir_sum / w_sum;
    out.indirect_lighting = ind_sum / w_sum;
    out.final_lighting = fin_sum / w_sum;
    out.depth_m = dep_sum / w_sum;
    out.weight = w_sum;
    out.status = SC_VIS_VALID;
  } else if (saw_uncached) {
    out.status = SC_VIS_UNCACHED;
  }
  return out;
}
