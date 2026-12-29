// Pass SC-RAD-3: LumenRadiosityConvertToSHCS (UE 5.9.0 Dense 64-Probes/WG 2-Band SH Projection).
// Dispatched densely via `indirectArgsA` offset 32 (`ThreadPerProbe = ceil(num_valid_probes / 64)`),
// packing 64 valid probes per workgroup (eliminating the 1.6%-6.25% per-tile occupancy cliff!).
// Projects each probe's filtered pre-exposed hemisphere rays (`dw = 2*PI/rays_per_probe`) using the
// exact same per-probe Blue Noise + per-page `IndirectLightingTemporalIndex` ray directions as
// `radiosity-trace.wgsl` onto 2-Band SH (`L0 + L1`) and writes compact f16-packed RGB SH
// (6 u32s = 24B/probe) into persistent physical-atlas `s_rad_probe_sh`.
// (Previous pre-exposed `t_sc_indirect -> s_rad_prev_irr` stashing runs at 100% 8x8 occupancy in
// `cs_build_radiosity_tiles`.)

__FX_TPL_0__

const SH2_Y0: f32 = 0.28209479;
const SH2_Y1: f32 = 0.48860251;

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(4) var<storage, read> s_rad_probes: array<ScRadProbeItem>;
@group(0) @binding(5) var<storage, read> s_rad_trace_filt: array<u32>;
@group(0) @binding(6) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> s_rad_probe_sh: array<u32>;

fn rad_clamp_sh4(v: vec4<f32>) -> vec4<f32> {
  let ok = (v >= vec4<f32>(-65000.0)) & (v <= vec4<f32>(65000.0));
  return select(vec4<f32>(0.0), v, ok);
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let probe_len = arrayLength(&s_rad_probes);
  if (probe_len <= 1u) {
    return;
  }
  let num_probes = min(s_rad_probes[0].tile_idx, probe_len - 1u);
  let probe_list_idx = gid.x;
  if (probe_list_idx >= num_probes) {
    return;
  }

  let item = s_rad_probes[1u + probe_list_idx];
  let probe_atlas_idx = item.probe_atlas_idx;
  let sh_base = probe_atlas_idx * 6u;
  if (sh_base + 5u >= arrayLength(&s_rad_probe_sh) || item.tile_idx >= arrayLength(&s_card_tiles)) {
    return;
  }

  let tile = s_card_tiles[item.tile_idx];
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let probe_spacing = sc_rad_probe_spacing(u_sc_dir);
  let probe_shift = sc_rad_probe_shift(probe_spacing);
  let hemi_res = sc_rad_hemi_res(u_sc_dir);
  let rays_per_probe = hemi_res * hemi_res;

  let px = item.packed_coords & 3u;
  let py = (item.packed_coords >> 2u) & 3u;
  let chosen_dx = (item.packed_coords >> 4u) & 7u;
  let chosen_dy = (item.packed_coords >> 7u) & 7u;
  let probe_coord = vec2<u32>(
    (item.packed_coords >> 10u) & 0x7ffu,
    (item.packed_coords >> 21u) & 0x7ffu,
  );
  let ind_temporal_idx = item.temporal_idx;

  let probe_phys = vec2<i32>(
    i32((ptx << 3u) + (px << probe_shift) + chosen_dx),
    i32((pty << 3u) + (py << probe_shift) + chosen_dy),
  );
  let nrm_dims = textureDimensions(t_sc_normal, 0);
  if (probe_phys.x >= i32(nrm_dims.x) || probe_phys.y >= i32(nrm_dims.y)) {
    for (var w = 0u; w < 6u; w = w + 1u) {
      s_rad_probe_sh[sh_base + w] = 0u;
    }
    return;
  }

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let wn = sc_decode_card_normal_world(card, textureLoad(t_sc_normal, probe_phys, 0).rg);
  let dw = (2.0 * SC_PI) / f32(rays_per_probe);

  var sh_r = vec4<f32>(0.0);
  var sh_g = vec4<f32>(0.0);
  var sh_b = vec4<f32>(0.0);
  let trace_base = probe_list_idx * 16u;
  let filt_len = arrayLength(&s_rad_trace_filt);

  for (var r = 0u; r < rays_per_probe; r = r + 1u) {
    let rx = r % hemi_res;
    let ry = r / hemi_res;
    let dir = sc_rad_hemisphere_dir(wn, rx, ry, hemi_res, probe_coord, ind_temporal_idx);
    let basis = vec4<f32>(SH2_Y0, SH2_Y1 * dir.x, SH2_Y1 * dir.y, SH2_Y1 * dir.z) * dw;
    var rad = vec3<f32>(0.0);
    if (trace_base + r < filt_len) {
      rad = sc_unpack_rgb9e5(s_rad_trace_filt[trace_base + r]);
    }
    sh_r += basis * rad.r;
    sh_g += basis * rad.g;
    sh_b += basis * rad.b;
  }

  let qr = rad_clamp_sh4(sh_r);
  let qg = rad_clamp_sh4(sh_g);
  let qb = rad_clamp_sh4(sh_b);
  s_rad_probe_sh[sh_base + 0u] = pack2x16float(qr.xy);
  s_rad_probe_sh[sh_base + 1u] = pack2x16float(qr.zw);
  s_rad_probe_sh[sh_base + 2u] = pack2x16float(qg.xy);
  s_rad_probe_sh[sh_base + 3u] = pack2x16float(qg.zw);
  s_rad_probe_sh[sh_base + 4u] = pack2x16float(qb.xy);
  s_rad_probe_sh[sh_base + 5u] = pack2x16float(qb.zw);
}
