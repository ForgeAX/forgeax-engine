// Pass SC-RAD-4: LumenRadiosityIntegrateCS (UE 5.9.0 Expanded Bilinear 2x2 SH Integration + EMA).
// 1 8x8 workgroup per updated Radiosity ScCardTile (`dispatchIndirect` at indirectArgsB offset 16).
// - Interpolates surrounding 2x2 Radiosity Probes across 128x128 page boundaries in card probe
//   space via `s_page_table` + persistent physical-atlas `s_rad_probe_sh` (including neighbor
//   pages updated on earlier frames!) using UE 5.9.0 expanded bilinear weights + CalculatePlaneWeight.
// - Evaluates Ramamoorthi 2-Band SH irradiance (`A0*Y0 = 0.88622693`, `A1*Y1 = 1.02332671`).
// - Applies UE 5.9.0 steady-state alpha = 0.20 EMA against `s_rad_prev_irr` with stochastic FP16
//   quantization and writes pre-exposed indirect irradiance to `out_sc_indirect`.

__FX_TPL_0__

const SH2_IRR_C0: f32 = 0.88622693; // PI * (1 / (2 * sqrt(PI)))
const SH2_IRR_C1: f32 = 1.02332671; // (2 * PI / 3) * sqrt(3 / (4 * PI))

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(4) var<storage, read> s_page_state: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(6) var<storage, read> s_rad_probe_meta: array<u32>;
@group(0) @binding(7) var<storage, read> s_rad_probe_sh: array<u32>;
@group(0) @binding(8) var<storage, read> s_rad_prev_irr: array<vec2<u32>>;
@group(0) @binding(9) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(10) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(11) var out_sc_indirect: texture_storage_2d<rgba16float, write>;

struct RadProbeShSample {
  valid: bool,
  probe_atlas_idx: u32,
  world_pos: vec3<f32>,
  world_normal: vec3<f32>,
};

// UE 5.9.0 LumenRadiosity.usf:434-475 cross-page SH probe resolution through ResLevelPageTableOffset.
fn rad_resolve_sh_probe(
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
  depth_dims: vec2<u32>,
) -> RadProbeShSample {
  let zero = RadProbeShSample(false, 0u, vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0));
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
    !sc_rad_probe_meta_matches_spacing(nb_meta, probe_spacing)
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
  return RadProbeShSample(true, nb_probe_atlas_idx, nb_wp, nb_wn);
}

fn eval_sh2_irradiance(sh_base: u32, n: vec3<f32>) -> vec3<f32> {
  let basis = vec4<f32>(SH2_IRR_C0, SH2_IRR_C1 * n.x, SH2_IRR_C1 * n.y, SH2_IRR_C1 * n.z);
  let sh_r = vec4<f32>(unpack2x16float(s_rad_probe_sh[sh_base + 0u]), unpack2x16float(s_rad_probe_sh[sh_base + 1u]));
  let sh_g = vec4<f32>(unpack2x16float(s_rad_probe_sh[sh_base + 2u]), unpack2x16float(s_rad_probe_sh[sh_base + 3u]));
  let sh_b = vec4<f32>(unpack2x16float(s_rad_probe_sh[sh_base + 4u]), unpack2x16float(s_rad_probe_sh[sh_base + 5u]));
  return vec3<f32>(max(dot(sh_r, basis), 0.0), max(dot(sh_g, basis), 0.0), max(dot(sh_b, basis), 0.0));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles)) {
    return;
  }
  let tile = s_card_tiles[tid];
  let ptx = i32(tile.phys_tile_xy & 0xffffu);
  let pty = i32(tile.phys_tile_xy >> 16u);
  let phys_coord = vec2<i32>(ptx * 8 + i32(lid.x), pty * 8 + i32(lid.y));
  let dims = textureDimensions(t_sc_depth, 0);
  if (phys_coord.x >= i32(dims.x) || phys_coord.y >= i32(dims.y)) {
    return;
  }

  if (tile.depth_min_max == SC_TILE_EMPTY_DEPTH) {
    textureStore(out_sc_indirect, phys_coord, vec4<f32>(0.0));
    return;
  }

  let d = textureLoad(t_sc_depth, phys_coord, 0).r;
  if (d >= SC_DEPTH_INVALID) {
    textureStore(out_sc_indirect, phys_coord, vec4<f32>(0.0));
    return;
  }

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let state_slot = page.temporal.x;
  var hist_count = 1u;
  var ind_temporal_idx = 0u;
  if (state_slot < (arrayLength(&s_page_state) >> 1u)) {
    let meta_idx = state_slot * 2u;
    hist_count = max(s_page_state[meta_idx].z & 0xffffu, 1u);
    ind_temporal_idx = s_page_state[meta_idx + 1u].y;
  }

  let ltx = tile.page_tile_xy & 0xffffu;
  let lty = tile.page_tile_xy >> 16u;
  let texel_in_page_u = vec2<u32>((ltx << 3u) + lid.x, (lty << 3u) + lid.y);
  let raw_n = textureLoad(t_sc_normal, phys_coord, 0).rg;
  let wn = sc_decode_card_normal_world(card, raw_n);
  let wp = sc_reconstruct_world_pos(card, page, vec2<f32>(texel_in_page_u), d);

  let probe_spacing = sc_rad_probe_spacing(u_sc_dir);
  let probe_shift = sc_rad_probe_shift(probe_spacing);
  let probes_per_tile_axis = 8u >> probe_shift;
  let res_pages = sc_rad_card_res_pages(card, page);
  let cur_page_coord = sc_rad_page_coord_in_card(page, res_pages);
  let page_size_tex = vec2<u32>(max(page.card_meta.z & 0xffffu, probe_spacing), max(page.card_meta.z >> 16u, probe_spacing));
  let page_probes = max(page_size_tex >> vec2<u32>(probe_shift), vec2<u32>(1u));
  let res_size_in_probes = res_pages * page_probes;
  let coord_in_card = cur_page_coord * page_size_tex + texel_in_page_u;

  // UE 5.9.0 LumenRadiosity.usf:504-525 expanded bilinear in Card probe space (BilinearExpand = 1).
  let jit = sc_rad_probe_jitter(ind_temporal_idx, tile.page_idx, probe_spacing);
  let full_x = max(f32(coord_in_card.x) - f32(jit.x), 0.0);
  let full_y = max(f32(coord_in_card.y) - f32(jit.y), 0.0);
  let inv_spacing = 1.0 / f32(probe_spacing);
  let p0x = i32(floor(full_x * inv_spacing));
  let p0y = i32(floor(full_y * inv_spacing));
  let bilin_denom = f32(probe_spacing + 2u);
  let bx = clamp((full_x - f32(p0x * i32(probe_spacing)) + 1.0) / bilin_denom, 0.0, 1.0);
  let by = clamp((full_y - f32(p0y * i32(probe_spacing)) + 1.0) / bilin_denom, 0.0, 1.0);

  let probe_atlas_w = max(u_sc_dir.params1.z, 1u) * probes_per_tile_axis;
  let sh_len = arrayLength(&s_rad_probe_sh);

  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;

  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - by, by, dy == 1);
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - bx, bx, dx == 1);
      let nb = rad_resolve_sh_probe(
        card,
        page,
        cur_page_coord,
        res_pages,
        page_probes,
        res_size_in_probes,
        vec2<i32>(p0x + dx, p0y + dy),
        probe_atlas_w,
        probe_spacing,
        probe_shift,
        dims,
      );
      if (!nb.valid) {
        continue;
      }
      let ndot = clamp(dot(wn, nb.world_normal), 0.0, 1.0);
      if (ndot <= 0.05) {
        continue;
      }
      // UE 5.9.0 LumenRadiosity.cpp:60,68: ProbePlaneWeighting = 1, ProbeOcclusion = 0 (default).
      let w = min(wx * wy * ndot, sc_rad_plane_weight(wp, wn, nb.world_pos));
      if (w > 0.0) {
        let sh_base = nb.probe_atlas_idx * 6u;
        if (sh_base + 5u < sh_len) {
          irr_sum += eval_sh2_irradiance(sh_base, wn) * w;
          w_sum += w;
        }
      }
    }
  }

  // UE 5.9.0 LumenRadiosity.usf:543-546: if all probes occluded, stay 0 (never leak from occluded probe).
  var new_e = vec3<f32>(0.0);
  if (w_sum > 1e-5) {
    new_e = irr_sum / w_sum;
  }

  // UE 5.9.0 LumenRadiosity.cpp:138, LumenRadiosity.usf:489,540: MaxFramesAccumulated = 4,
  // steady-state Alpha = 1 / (1 + 4) = 0.20 (with alpha = 1.0 on the first un-resampled frame).
  let alpha = select(1.0 / (1.0 + min(f32(hist_count), 4.0)), 1.0, hist_count <= 1u);

  let prev_slot = tid * 64u + lidx;
  var prev_e = vec3<f32>(0.0);
  if (prev_slot < arrayLength(&s_rad_prev_irr)) {
    let packed = s_rad_prev_irr[prev_slot];
    let rg = unpack2x16float(packed.x);
    let b0 = unpack2x16float(packed.y);
    prev_e = max(vec3<f32>(rg.x, rg.y, b0.x), vec3<f32>(0.0));
  }

  // Both `new_e` (from pre-exposed s_rad_probe_sh) and `prev_e` (from pre-exposed s_rad_prev_irr)
  // are already in CachedLightingPreExposure space — no redundant late pre_exp multiply!
  let safe_new_e = max(sc_make_finite3(new_e), vec3<f32>(0.0));
  let safe_prev_e = max(sc_make_finite3(prev_e), vec3<f32>(0.0));
  let blended_e = select(mix(safe_prev_e, safe_new_e, alpha), safe_new_e, alpha >= 0.9999);
  let rnd_q = clamp(
    fract(52.9829189 * fract(dot(vec2<f32>(phys_coord) + vec2<f32>(f32(ind_temporal_idx & 63u) * 5.588, f32(ind_temporal_idx & 63u) * 3.141), vec2<f32>(0.06711056, 0.00583715)))),
    0.0,
    0.999,
  );
  // Cap at 64000.0 so stochastic rounding up stays strictly finite in both rg11b10ufloat (B max 64512) and rgba16float (65504).
  let scaled_e = clamp(sc_make_finite3(blended_e), vec3<f32>(0.0), vec3<f32>(64000.0));
  let q_raw = bitcast<vec3<f32>>((bitcast<vec3<u32>>(scaled_e) + vec3<u32>(u32(rnd_q * 8192.0))) & vec3<u32>(0xffffe000u));
  let q_e = select(vec3<f32>(0.0), q_raw, scaled_e > vec3<f32>(0.0));
  textureStore(out_sc_indirect, phys_coord, vec4<f32>(q_e, 1.0));
}
