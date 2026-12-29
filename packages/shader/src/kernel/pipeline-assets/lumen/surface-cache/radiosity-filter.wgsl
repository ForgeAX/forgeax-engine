// Pass SC-RAD-2: LumenRadiositySpatialFilterCS (UE 5.9.0 dense 5-tap cross-pattern probe filter).
// Dispatched densely across compacted valid probes x hemisphere rays (`indirectArgsA` offset 16,
// 64 threads/WG, near-100% occupancy). Filters each valid probe's pre-exposed hemisphere ray
// radiance with its 4 cross neighbors ((0,0), (-1,0), (+1,0), (0,-1), (0,+1)) across 128x128 page
// boundaries via `s_page_table` + persistent physical-atlas `s_rad_probe_meta` & `s_rad_trace_rad`,
// using UE 5.9.0 CalculatePlaneWeight (ProbeOcclusion = 0) to eliminate seams without wall leaking.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(4) var<storage, read> s_page_state: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(6) var<storage, read> s_rad_probe_meta: array<u32>;
@group(0) @binding(7) var<storage, read> s_rad_trace_rad: array<u32>;
@group(0) @binding(8) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(9) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(10) var<storage, read_write> s_rad_trace_filt: array<u32>;
@group(0) @binding(11) var<storage, read> s_rad_probes: array<ScRadProbeItem>;

struct RadNeighborSample {
  valid: bool,
  probe_atlas_idx: u32,
  world_pos: vec3<f32>,
  world_normal: vec3<f32>,
};

// UE 5.9.0 LumenRadiosity.usf:185-235 cross-page probe resolution through ResLevelPageTableOffset.
fn rad_resolve_neighbor_probe(
  card: GpuCardData,
  cur_page: GpuCardPageData,
  cur_page_coord: vec2<u32>,
  res_pages: vec2<u32>,
  page_probes: vec2<u32>,
  res_size_in_probes: vec2<u32>,
  nb_probe_in_card: vec2<i32>,
  probe_atlas_w: u32,
  probe_spacing: u32,
  probe_shift: u32,
  hemi_res: u32,
  depth_dims: vec2<u32>,
) -> RadNeighborSample {
  let zero = RadNeighborSample(false, 0u, vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0));
  if (
    nb_probe_in_card.x < 0 ||
    nb_probe_in_card.y < 0 ||
    u32(nb_probe_in_card.x) >= res_size_in_probes.x ||
    u32(nb_probe_in_card.y) >= res_size_in_probes.y
  ) {
    return zero;
  }
  let nb_u = vec2<u32>(u32(nb_probe_in_card.x), u32(nb_probe_in_card.y));
  let safe_pp = max(page_probes, vec2<u32>(1u));
  let nb_page_coord = nb_u / safe_pp;
  var nb_probe_in_page = nb_u - nb_page_coord * safe_pp;
  var nb_page = cur_page;
  let pt_off = cur_page.card_meta.y;

  if (nb_page_coord.x != cur_page_coord.x || nb_page_coord.y != cur_page_coord.y) {
    let pt_idx = pt_off + nb_page_coord.y * res_pages.x + nb_page_coord.x;
    if (pt_idx >= arrayLength(&s_page_table)) {
      return zero;
    }
    let pt = s_page_table[pt_idx];
    if (pt.x == 0u || pt.y >= arrayLength(&s_card_pages)) {
      return zero;
    }
    nb_page = s_card_pages[pt.y];
    // Sparse Hi-Res page table fallback to locked low-res parent page: remap UV cleanly.
    if (nb_page.card_meta.y != pt_off) {
      let card_uv = (vec2<f32>(nb_u) + vec2<f32>(0.5)) / vec2<f32>(res_size_in_probes);
      let uv_span = max(nb_page.card_uv_rect.zw - nb_page.card_uv_rect.xy, vec2<f32>(1e-5));
      let parent_uv = saturate((card_uv - nb_page.card_uv_rect.xy) / uv_span);
      let parent_probes = max(
        vec2<u32>((nb_page.card_meta.z & 0xffffu) >> probe_shift, (nb_page.card_meta.z >> 16u) >> probe_shift),
        vec2<u32>(1u),
      );
      nb_probe_in_page = min(
        vec2<u32>(floor(parent_uv * vec2<f32>(parent_probes))),
        parent_probes - vec2<u32>(1u),
      );
    }
  }

  if ((nb_page.temporal.z & SC_PAGE_FLAG_UNCAPTURED) != 0u) {
    return zero;
  }
  let nb_state_slot = nb_page.temporal.x;
  if (nb_state_slot >= (arrayLength(&s_page_state) >> 1u)) {
    return zero;
  }
  let nb_last_rad_frame = s_page_state[nb_state_slot * 2u].y;
  if (nb_last_rad_frame == 0u) {
    return zero;
  }

  let nb_phys_x = nb_page.temporal.y & 0xffffu;
  let nb_phys_y = nb_page.temporal.y >> 16u;
  let nb_probe_ax = (nb_phys_x >> probe_shift) + nb_probe_in_page.x;
  let nb_probe_ay = (nb_phys_y >> probe_shift) + nb_probe_in_page.y;
  let nb_probe_atlas_idx = nb_probe_ay * probe_atlas_w + nb_probe_ax;
  if (nb_probe_atlas_idx >= arrayLength(&s_rad_probe_meta)) {
    return zero;
  }
  let nb_meta = s_rad_probe_meta[nb_probe_atlas_idx];
  if (
    !sc_rad_probe_meta_valid(nb_meta, nb_last_rad_frame) ||
    !sc_rad_probe_meta_matches_config(nb_meta, probe_spacing, hemi_res)
  ) {
    return zero;
  }

  let j = sc_rad_probe_meta_jitter(nb_meta);
  let nb_texel_in_page = vec2<u32>((nb_probe_in_page.x << probe_shift) + j.x, (nb_probe_in_page.y << probe_shift) + j.y);
  let nb_phys_coord = vec2<u32>(nb_phys_x + nb_texel_in_page.x, nb_phys_y + nb_texel_in_page.y);
  if (nb_phys_coord.x >= depth_dims.x || nb_phys_coord.y >= depth_dims.y) {
    return zero;
  }
  let nb_ic = vec2<i32>(i32(nb_phys_coord.x), i32(nb_phys_coord.y));
  let nb_d = textureLoad(t_sc_depth, nb_ic, 0).r;
  if (nb_d >= SC_DEPTH_INVALID) {
    return zero;
  }
  let nb_wp = sc_reconstruct_world_pos(card, nb_page, vec2<f32>(nb_texel_in_page), nb_d);
  let nb_wn = sc_decode_card_normal_world(card, textureLoad(t_sc_normal, nb_ic, 0).rg);
  return RadNeighborSample(true, nb_probe_atlas_idx, nb_wp, nb_wn);
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let probe_len = arrayLength(&s_rad_probes);
  if (probe_len <= 1u) {
    return;
  }
  let num_probes = min(s_rad_probes[0].tile_idx, probe_len - 1u);
  let probe_spacing = sc_rad_probe_spacing(u_sc_dir);
  let probe_shift = sc_rad_probe_shift(probe_spacing);
  let probes_per_tile_axis = 8u >> probe_shift;
  let hemi_res = sc_rad_hemi_res(u_sc_dir);
  let rays_per_probe = hemi_res * hemi_res;

  let global_ray_idx = wid.x * 64u + lidx;
  let probe_list_idx = global_ray_idx / rays_per_probe;
  let ray_idx = global_ray_idx % rays_per_probe;
  if (probe_list_idx >= num_probes) {
    return;
  }
  let trace_slot = probe_list_idx * 16u + ray_idx;
  if (trace_slot >= arrayLength(&s_rad_trace_filt)) {
    return;
  }

  let item = s_rad_probes[1u + probe_list_idx];
  let tid = item.tile_idx;
  if (tid >= arrayLength(&s_card_tiles)) {
    s_rad_trace_filt[trace_slot] = 0u;
    return;
  }
  let tile = s_card_tiles[tid];
  let px = item.packed_coords & 3u;
  let py = (item.packed_coords >> 2u) & 3u;
  let chosen_dx = (item.packed_coords >> 4u) & 7u;
  let chosen_dy = (item.packed_coords >> 7u) & 7u;
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let ltx = tile.page_tile_xy & 0xffffu;
  let lty = tile.page_tile_xy >> 16u;

  let probe_atlas_w = max(u_sc_dir.params1.z, 1u) * probes_per_tile_axis;
  let probe_atlas_idx = item.probe_atlas_idx;
  let center_ray_idx = (probe_atlas_idx << 4u) | ray_idx;
  if (probe_atlas_idx >= arrayLength(&s_rad_probe_meta) || center_ray_idx >= arrayLength(&s_rad_trace_rad)) {
    s_rad_trace_filt[trace_slot] = 0u;
    return;
  }

  let center_meta = s_rad_probe_meta[probe_atlas_idx];
  if ((center_meta & 1u) == 0u || !sc_rad_probe_meta_matches_config(center_meta, probe_spacing, hemi_res)) {
    s_rad_trace_filt[trace_slot] = 0u;
    return;
  }

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let depth_dims = textureDimensions(t_sc_depth, 0);
  let center_lx = (px << probe_shift) + chosen_dx;
  let center_ly = (py << probe_shift) + chosen_dy;
  let center_phys = vec2<i32>(i32((ptx << 3u) + center_lx), i32((pty << 3u) + center_ly));
  if (center_phys.x >= i32(depth_dims.x) || center_phys.y >= i32(depth_dims.y)) {
    s_rad_trace_filt[trace_slot] = 0u;
    return;
  }
  let center_d = textureLoad(t_sc_depth, center_phys, 0).r;
  if (center_d >= SC_DEPTH_INVALID) {
    s_rad_trace_filt[trace_slot] = 0u;
    return;
  }

  let center_texel_in_page = vec2<f32>(f32((ltx << 3u) + center_lx), f32((lty << 3u) + center_ly));
  let center_pos = sc_reconstruct_world_pos(card, page, center_texel_in_page, center_d);
  let center_n = sc_decode_card_normal_world(card, textureLoad(t_sc_normal, center_phys, 0).rg);
  let center_rad = sc_unpack_rgb9e5(s_rad_trace_rad[center_ray_idx]);

  // UE 5.9.0 LumenRadiosity.usf:271 CenterWeight = 2.0
  var rad_sum = center_rad * 2.0;
  var w_sum = 2.0;

  let res_pages = sc_rad_card_res_pages(card, page);
  let cur_page_coord = sc_rad_page_coord_in_card(page, res_pages);
  let page_probes = max(
    vec2<u32>((page.card_meta.z & 0xffffu) >> probe_shift, (page.card_meta.z >> 16u) >> probe_shift),
    vec2<u32>(1u),
  );
  let res_size_in_probes = res_pages * page_probes;
  let probe_in_card = cur_page_coord * page_probes + vec2<u32>(ltx * probes_per_tile_axis + px, lty * probes_per_tile_axis + py);
  let trace_rad_len = arrayLength(&s_rad_trace_rad);

  var offs = array<vec2<i32>, 4>(
    vec2<i32>(-1, 0),
    vec2<i32>(1, 0),
    vec2<i32>(0, -1),
    vec2<i32>(0, 1),
  );
  for (var k = 0u; k < 4u; k = k + 1u) {
    let nb = rad_resolve_neighbor_probe(
      card,
      page,
      cur_page_coord,
      res_pages,
      page_probes,
      res_size_in_probes,
      vec2<i32>(i32(probe_in_card.x), i32(probe_in_card.y)) + offs[k],
      probe_atlas_w,
      probe_spacing,
      probe_shift,
      hemi_res,
      depth_dims,
    );
    if (!nb.valid) {
      continue;
    }
    let ndot = dot(center_n, nb.world_normal);
    if (ndot <= 0.05) {
      continue;
    }
    // UE 5.9.0 LumenRadiosity.cpp:60,68: ProbePlaneWeighting = 1, ProbeOcclusion = 0 (default).
    let w = sc_rad_plane_weight(center_pos, center_n, nb.world_pos) * ndot;
    if (w > 0.0) {
      let nb_ray_idx = (nb.probe_atlas_idx << 4u) | ray_idx;
      if (nb_ray_idx < trace_rad_len) {
        rad_sum += sc_unpack_rgb9e5(s_rad_trace_rad[nb_ray_idx]) * w;
        w_sum += w;
      }
    }
  }

  s_rad_trace_filt[trace_slot] = sc_pack_rgb9e5(rad_sum / max(w_sum, 1e-4));
}
