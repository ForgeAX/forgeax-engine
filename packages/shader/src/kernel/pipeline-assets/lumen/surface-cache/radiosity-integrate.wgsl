// Pass SC-RAD-4: LumenRadiosityIntegrateCS (UE 5.9.0 Expanded Bilinear 2x2 SH Integration + EMA).
// 1 8x8 workgroup per updated Radiosity ScCardTile (`dispatchIndirect` at indirectArgsB offset 16).
// - Interpolates surrounding 2x2 Radiosity Probes (crossing 8x8 tile boundaries cleanly via
//   `s_rad_tile_map` within the same page) using UE 5.9.0 expanded bilinear weights +
//   CalculatePlaneWeight (ProbeOcclusion = 0).
// - Evaluates Ramamoorthi 2-Band SH irradiance (`A0*Y0 = 0.88622693`, `A1*Y1 = 1.02332671`).
// - Applies UE 5.9.0 steady-state alpha = 0.20 EMA against `s_rad_prev_irr` with stochastic FP16
//   quantization and writes pre-exposed indirect irradiance to `out_sc_indirect`.

__FX_TPL_0__

const SH2_IRR_C0: f32 = 0.88622693; // PI * (1 / (2 * sqrt(PI)))
const SH2_IRR_C1: f32 = 1.02332671; // (2 * PI / 3) * sqrt(3 / (4 * PI))
const RAD_PLANE_WEIGHT_DEPTH_SCALE: f32 = -100.0;

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_page_state: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(5) var<storage, read> s_rad_tile_map: array<u32>;
@group(0) @binding(6) var<storage, read> s_rad_probe_pos: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> s_rad_probe_nrm: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read> s_rad_probe_sh: array<vec4<f32>>;
@group(0) @binding(9) var<storage, read> s_rad_prev_irr: array<vec2<u32>>;
@group(0) @binding(10) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(11) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(12) var out_sc_indirect: texture_storage_2d<rgba16float, write>;

fn rad_plane_weight(world_pos: vec3<f32>, world_n: vec3<f32>, probe_pos: vec3<f32>) -> f32 {
  let plane_dist = abs(dot(world_pos - probe_pos, world_n));
  let rel_dist = max(plane_dist / (length(probe_pos - world_pos) + 0.001), 0.1);
  let depth_w = exp2(RAD_PLANE_WEIGHT_DEPTH_SCALE * (rel_dist * rel_dist));
  return select(0.0, 1.0, depth_w > 0.01);
}

fn eval_sh2_irradiance(sh_base: u32, n: vec3<f32>) -> vec3<f32> {
  let basis = vec4<f32>(SH2_IRR_C0, SH2_IRR_C1 * n.x, SH2_IRR_C1 * n.y, SH2_IRR_C1 * n.z);
  let r = max(dot(s_rad_probe_sh[sh_base + 0u], basis), 0.0);
  let g = max(dot(s_rad_probe_sh[sh_base + 1u], basis), 0.0);
  let b = max(dot(s_rad_probe_sh[sh_base + 2u], basis), 0.0);
  return vec3<f32>(r, g, b);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  let num_tiles = arrayLength(&s_card_tiles);
  if (tid >= num_tiles) {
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

  let d = textureLoad(t_sc_depth, phys_coord, 0).r;
  if (d >= SC_DEPTH_INVALID) {
    textureStore(out_sc_indirect, phys_coord, vec4<f32>(0.0));
    return;
  }

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let ltx = tile.page_tile_xy & 0xffffu;
  let lty = tile.page_tile_xy >> 16u;
  let texel_in_page = vec2<f32>(f32((ltx << 3u) + lid.x), f32((lty << 3u) + lid.y));
  let raw_n = textureLoad(t_sc_normal, phys_coord, 0).rg;
  let wn = sc_decode_card_normal_world(card, raw_n);
  let wp = sc_reconstruct_world_pos(card, page, texel_in_page, d);

  let frame_idx = max(u_sc_dir.params0.x, 1u);
  // Match 030.wgsl per-page decorrelated GetProbeJitter & UE 5.9.0 expanded bilinear (BilinearExpand=1).
  let j_seq = ((frame_idx + tile.page_idx) * 5u) & 15u;
  let jx_tex = f32(j_seq & 3u);
  let jy_tex = f32((j_seq >> 2u) & 3u);
  let full_x = max(f32(phys_coord.x) - jx_tex, 0.0);
  let full_y = max(f32(phys_coord.y) - jy_tex, 0.0);
  let p0x = i32(floor(full_x * 0.25));
  let p0y = i32(floor(full_y * 0.25));
  let bx = clamp((full_x - f32(p0x * 4) + 1.0) / 6.0, 0.0, 1.0);
  let by = clamp((full_y - f32(p0y * 4) + 1.0) / 6.0, 0.0, 1.0);

  let atlas_tiles = i32(max(u_sc_dir.params1.z, 1u));
  let frame_tag = frame_idx & 0x3fffu;
  let map_len = arrayLength(&s_rad_tile_map);

  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;

  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - by, by, dy == 1);
    let gpy = p0y + dy;
    if (gpy < 0 || gpy >= atlas_tiles * 2) {
      continue;
    }
    let nty = gpy >> 1;
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - bx, bx, dx == 1);
      let gpx = p0x + dx;
      if (gpx < 0 || gpx >= atlas_tiles * 2) {
        continue;
      }
      let ntx = gpx >> 1;
      let map_idx = u32(nty * atlas_tiles + ntx);
      if (map_idx >= map_len) {
        continue;
      }
      let entry = s_rad_tile_map[map_idx];
      if ((entry >> 18u) != frame_tag) {
        continue;
      }
      let ntid = entry & 0x3ffffu;
      if (ntid >= num_tiles || s_card_tiles[ntid].page_idx != tile.page_idx) {
        continue;
      }
      let np_local = u32(((gpy & 1) << 1) | (gpx & 1));
      let np_slot = ntid * 4u + np_local;
      if (np_slot >= arrayLength(&s_rad_probe_pos)) {
        continue;
      }
      let npos4 = s_rad_probe_pos[np_slot];
      if (npos4.w < 0.5) {
        continue;
      }
      let nn = s_rad_probe_nrm[np_slot].xyz;
      let ndot = clamp(dot(wn, nn), 0.0, 1.0);
      if (ndot <= 0.05) {
        continue;
      }
      // UE 5.9.0 LumenRadiosity.cpp:60,68: ProbePlaneWeighting = 1, ProbeOcclusion = 0 (default).
      // Keeps plane-weighted bilinear interpolation stable without single-bin ray-jittered dropouts.
      let w = min(wx * wy * ndot, rad_plane_weight(wp, wn, npos4.xyz));
      if (w > 0.0) {
        let sh_base = np_slot * 3u;
        if (sh_base + 2u < arrayLength(&s_rad_probe_sh)) {
          irr_sum += eval_sh2_irradiance(sh_base, wn) * w;
          w_sum += w;
        }
      }
    }
  }

  // UE 5.8.1 LumenRadiosity.usf:543-546: if all probes occluded, stay 0 (do NOT leak from occluded own_probe!).
  var new_e = vec3<f32>(0.0);
  if (w_sum > 1e-5) {
    new_e = irr_sum / w_sum;
  }

  // UE 5.9.0 steady-state alpha = 0.20 (MaxFramesAccumulated = 5) + stochastic FP16 quantization.
  let state_slot = page.temporal.x;
  var hist_count = 1u;
  if (state_slot < arrayLength(&s_page_state)) {
    hist_count = max(s_page_state[state_slot].z & 0xffffu, 1u);
  }
  let alpha = 1.0 / min(f32(hist_count), 5.0);

  let prev_slot = tid * 64u + lidx;
  var prev_e = vec3<f32>(0.0);
  if (prev_slot < arrayLength(&s_rad_prev_irr)) {
    let packed = s_rad_prev_irr[prev_slot];
    let rg = unpack2x16float(packed.x);
    let b0 = unpack2x16float(packed.y);
    prev_e = max(vec3<f32>(rg.x, rg.y, b0.x), vec3<f32>(0.0));
  }

  let blended_e = sc_make_finite3(mix(prev_e, new_e, alpha));
  let pre_exp = u_sc_dir.cam_pos_pre_exp.w;
  let rnd_q = fract(52.9829189 * fract(dot(vec2<f32>(phys_coord) + vec2<f32>(f32(frame_idx & 63u) * 5.588, f32(frame_idx & 63u) * 3.141), vec2<f32>(0.06711056, 0.00583715))));
  let scaled_e = clamp(max(blended_e * pre_exp, vec3<f32>(0.0)), vec3<f32>(0.0), vec3<f32>(65000.0));
  let q_e = bitcast<vec3<f32>>((bitcast<vec3<u32>>(scaled_e) + vec3<u32>(u32(rnd_q * 8192.0))) & vec3<u32>(0xffffe000u));
  textureStore(out_sc_indirect, phys_coord, vec4<f32>(q_e, 1.0));
}
