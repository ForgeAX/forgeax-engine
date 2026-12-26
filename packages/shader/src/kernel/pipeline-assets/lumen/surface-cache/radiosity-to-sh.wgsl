// Pass SC-RAD-3: LumenRadiosityConvertToSHCS (UE 5.9.0 Persistent Full-Atlas 2-Band SH Projection).
// - Threads 0..63 snapshot the 8x8 tile's previous `t_sc_indirect` irradiance into `s_rad_prev_irr`
//   so Pass SC-RAD-4 can perform WebGPU-compliant temporal EMA (`MaxFramesAccumulated = 5`) without
//   reading and writing `sc_indirect` in the same pass.
// - Threads 0..3 project each probe's 4x4 filtered uniform-hemisphere rays (`dw = 2*PI/16`) onto
//   2-Band SH (`L0 + L1`, exact white-furnace irradiance conservation `E(N) = PI * L_sky`) and store
//   compact f16-packed RGB SH (6 u32s = 24B/probe) into persistent physical-atlas `s_rad_probe_sh`.

__FX_TPL_0__

const SH2_Y0: f32 = 0.28209479;
const SH2_Y1: f32 = 0.48860251;

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(4) var<storage, read> s_rad_probe_meta: array<u32>;
@group(0) @binding(5) var<storage, read> s_rad_trace_filt: array<u32>;
@group(0) @binding(6) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(7) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(8) var<storage, read_write> s_rad_probe_sh: array<u32>;
@group(0) @binding(9) var<storage, read_write> s_rad_prev_irr: array<vec2<u32>>;

fn rad_onb(n: vec3<f32>) -> mat3x3<f32> {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3<f32>(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bt = vec3<f32>(b, s + n.y * n.y * a, -n.y);
  return mat3x3<f32>(t, bt, n);
}

fn rad_hemisphere_dir(
  wn: vec3<f32>,
  rx: u32,
  ry: u32,
  hemi_res: u32,
  frame_idx: u32,
) -> vec3<f32> {
  let f = f32(frame_idx & 63u);
  let jx = fract(0.5 + f * 0.7548776662);
  let jy = fract(0.5 + f * 0.5698402909);
  let inv_hemi = 1.0 / f32(hemi_res);
  let u = clamp((f32(rx) + jx) * inv_hemi, 0.02, 0.999);
  let v = fract((f32(ry) + jy) * inv_hemi);
  let sin_t = sqrt(max(1.0 - u * u, 0.0));
  let phi = 2.0 * SC_PI * v;
  let local_d = vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), u);
  let basis = rad_onb(wn);
  return normalize(basis * local_d);
}

fn rad_clamp_sh4(v: vec4<f32>) -> vec4<f32> {
  let ok = (v >= vec4<f32>(-65000.0)) & (v <= vec4<f32>(65000.0));
  return select(vec4<f32>(0.0), v, ok);
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles)) {
    return;
  }
  let tile = s_card_tiles[tid];
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let lx = lidx & 7u;
  let ly = lidx >> 3u;
  let phys_coord = vec2<i32>(i32((ptx << 3u) + lx), i32((pty << 3u) + ly));
  let dims = textureDimensions(t_sc_indirect, 0);

  // 1. Stash previous IndirectLightingAtlas texel (un-exposed linear irradiance) for EMA blend.
  let prev_slot = tid * 64u + lidx;
  if (prev_slot < arrayLength(&s_rad_prev_irr)) {
    var prev_e = vec3<f32>(0.0);
    if (phys_coord.x < i32(dims.x) && phys_coord.y < i32(dims.y)) {
      prev_e = max(textureLoad(t_sc_indirect, phys_coord, 0).rgb, vec3<f32>(0.0)) * u_sc_dir.tuning.x;
    }
    s_rad_prev_irr[prev_slot] = vec2<u32>(
      pack2x16float(prev_e.rg),
      pack2x16float(vec2<f32>(prev_e.b, 0.0)),
    );
  }

  // 2. Threads 0..probes_per_tile-1 project each probe in this 8x8 tile onto persistent physical-atlas 2-Band SH.
  let probe_spacing = sc_rad_probe_spacing(u_sc_dir);
  let probe_shift = sc_rad_probe_shift(probe_spacing);
  let probes_per_tile_axis = 8u >> probe_shift;
  let probes_per_tile = probes_per_tile_axis * probes_per_tile_axis;
  if (lidx >= probes_per_tile) {
    return;
  }
  let hemi_res = sc_rad_hemi_res(u_sc_dir);
  let rays_per_probe = hemi_res * hemi_res;
  let probe_idx = lidx;
  let px = select(probe_idx & 1u, 0u, probe_spacing >= 8u);
  let py = select(probe_idx >> 1u, 0u, probe_spacing >= 8u);
  let probe_atlas_w = max(u_sc_dir.params1.z, 1u) * probes_per_tile_axis;
  let probe_atlas_idx = (pty * probes_per_tile_axis + py) * probe_atlas_w + (ptx * probes_per_tile_axis + px);
  let sh_base = probe_atlas_idx * 6u;
  if (sh_base + 5u >= arrayLength(&s_rad_probe_sh) || probe_atlas_idx >= arrayLength(&s_rad_probe_meta)) {
    return;
  }

  let pmeta = s_rad_probe_meta[probe_atlas_idx];
  if ((pmeta & 1u) == 0u || !sc_rad_probe_meta_matches_config(pmeta, probe_spacing, hemi_res)) {
    for (var w = 0u; w < 6u; w = w + 1u) {
      s_rad_probe_sh[sh_base + w] = 0u;
    }
    return;
  }

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let j = sc_rad_probe_meta_jitter(pmeta);
  let probe_phys = vec2<i32>(
    i32((ptx << 3u) + (px << probe_shift) + j.x),
    i32((pty << 3u) + (py << probe_shift) + j.y),
  );
  let nrm_dims = textureDimensions(t_sc_normal, 0);
  if (probe_phys.x >= i32(nrm_dims.x) || probe_phys.y >= i32(nrm_dims.y)) {
    for (var w = 0u; w < 6u; w = w + 1u) {
      s_rad_probe_sh[sh_base + w] = 0u;
    }
    return;
  }
  let wn = sc_decode_card_normal_world(card, textureLoad(t_sc_normal, probe_phys, 0).rg);
  let frame_idx = max(u_sc_dir.params0.x, 1u);
  let dw = (2.0 * SC_PI) / f32(rays_per_probe);

  var sh_r = vec4<f32>(0.0);
  var sh_g = vec4<f32>(0.0);
  var sh_b = vec4<f32>(0.0);
  let trace_base = tid * 64u + probe_idx * 16u;
  let filt_len = arrayLength(&s_rad_trace_filt);

  for (var r = 0u; r < rays_per_probe; r = r + 1u) {
    let rx = r % hemi_res;
    let ry = r / hemi_res;
    let dir = rad_hemisphere_dir(wn, rx, ry, hemi_res, frame_idx);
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
