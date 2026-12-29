// Pass SC-5: SpliceCardPagesIntoTilesCS (UE 5.9.0 LumenSceneDirectLighting),
// plus Radiosity valid-probe tile culling & indirect-args setup (`cs_build_radiosity_tiles` +
// `cs_rad_indirect_args`, UE 5.9.0 LumenRadiosityCulling.usf:68-107 & LumenRadiosity.usf:27-50).
// - `cs_main`: 1 workgroup per selected CardPage (`dispatchIndirect` at byte offset 0).
//   Slices each page into 8x8 `ScCardTile` entries in Z-Order (`sc_morton_decode_2d`)
//   and updates `sc_indirect_args[4]` (`card_tile_count`).
// - `cs_build_radiosity_tiles`: 1 8x8 workgroup per spliced Radiosity `ScCardTile`.
//   Stashes pre-exposed `t_sc_indirect -> s_rad_prev_irr`, marks empty tiles, searches valid depth
//   texels in workgroup shared memory using per-page `IndirectLightingTemporalIndex`, writes
//   `s_rad_probe_meta` (or clears to 0 for invalid probes), and compacts valid probes into
//   `s_rad_probes[1..]` via 1 workgroup `atomicAdd(&ctx.rad_probe_count, wg_count)`.
// - `cs_rad_indirect_args`: 1 thread writes `s_rad_probes[0].tile_idx = num_probes` and tight
//   indirect dispatch args into `sc_indirect_args` slot 4 (`NumTracesDiv64`) and slot 8 (`ThreadPerProbe`).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(2) var<storage, read> s_update_pages: array<u32>;
@group(0) @binding(3) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(4) var<storage, read_write> s_card_tiles: array<ScCardTile>;
@group(0) @binding(5) var<storage, read_write> sc_indirect_args: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read> s_page_state: array<vec4<u32>>;
@group(0) @binding(7) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(8) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(9) var<storage, read_write> s_rad_probe_meta: array<u32>;
@group(0) @binding(10) var<storage, read_write> s_rad_probes: array<ScRadProbeItem>;
@group(0) @binding(11) var<storage, read_write> s_rad_prev_irr: array<vec2<u32>>;

var<workgroup> wg_base_tile: u32;
var<workgroup> wg_page_idx: u32;
var<workgroup> wg_tx: u32;
var<workgroup> wg_ty: u32;
var<workgroup> wg_phys_tx: u32;
var<workgroup> wg_phys_ty: u32;

var<workgroup> wg_rad_depth: array<f32, 64>;
var<workgroup> wg_rad_tile_has_valid: atomic<u32>;
var<workgroup> wg_rad_probe_count: atomic<u32>;
var<workgroup> wg_rad_probes: array<ScRadProbeItem, 4>;
var<workgroup> wg_rad_global_off: u32;

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let list_idx = wid.x;
  // SC-4 publishes exactly one indirect group per stored page. Keep the
  // capacity guard workgroup-uniform before the shared-memory barrier.
  if (list_idx >= arrayLength(&s_update_pages)) {
    return;
  }

  if (lid.x == 0u) {
    let page_idx = s_update_pages[list_idx];
    let page = s_card_pages[page_idx];
    let tx = clamp(page.card_meta.w & 0xffffu, 1u, 16u);
    let ty = clamp(page.card_meta.w >> 16u, 1u, 16u);
    let phys_x = page.temporal.y & 0xffffu;
    let phys_y = page.temporal.y >> 16u;
    wg_page_idx = page_idx;
    wg_tx = tx;
    wg_ty = ty;
    wg_phys_tx = phys_x >> 3u;
    wg_phys_ty = phys_y >> 3u;
    let total_tiles = tx * ty;
    let cap = min(u_sc_dir.params0.z, arrayLength(&s_card_tiles));
    let base = atomicAdd(&ctx.card_tile_count, total_tiles);
    wg_base_tile = base;
    let clamped_end = min(base + total_tiles, cap);
    if (clamped_end > 0u) {
      atomicMax(&sc_indirect_args[4], clamped_end);
    }
  }
  workgroupBarrier();

  let tx = wg_tx;
  let ty = wg_ty;
  let total_tiles = tx * ty;
  let cap = min(u_sc_dir.params0.z, arrayLength(&s_card_tiles));
  let max_dim = max(tx, ty);
  let morton_span = max_dim * max_dim;

  // Iterate Z-order coordinates compactly when page is rectangular (e.g. 16x4 -> up to 256 Morton codes).
  // Thread 0-63 cooperatively step across all local tiles in Z-order.
  if (tx == ty) {
    // Square power-of-two page (1x1..16x16): direct Morton bijection!
    for (var i = lid.x; i < total_tiles; i = i + 64u) {
      let dst = wg_base_tile + i;
      if (dst >= cap) {
        continue;
      }
      let local_t = sc_morton_decode_2d(i);
      let ptx = wg_phys_tx + local_t.x;
      let pty = wg_phys_ty + local_t.y;
      s_card_tiles[dst] = ScCardTile(
        wg_page_idx,
        (ptx & 0xffffu) | ((pty & 0xffffu) << 16u),
        (local_t.x & 0xffffu) | ((local_t.y & 0xffffu) << 16u),
        SC_TILE_EMPTY_DEPTH,
      );
    }
  } else {
    // Rectangular power-of-two page: map linear tile index into 2x2 Z-order blocks inside (tx, ty).
    let _unused = morton_span;
    for (var i = lid.x; i < total_tiles; i = i + 64u) {
      let dst = wg_base_tile + i;
      if (dst >= cap) {
        continue;
      }
      var lx = i % tx;
      var ly = i / tx;
      if (tx >= 2u && ty >= 2u) {
        let bx = (i >> 2u) % (tx >> 1u);
        let by = (i >> 2u) / (tx >> 1u);
        lx = (bx << 1u) | (i & 1u);
        ly = (by << 1u) | ((i >> 1u) & 1u);
      }
      let ptx = wg_phys_tx + lx;
      let pty = wg_phys_ty + ly;
      s_card_tiles[dst] = ScCardTile(
        wg_page_idx,
        (ptx & 0xffffu) | ((pty & 0xffffu) << 16u),
        (lx & 0xffffu) | ((ly & 0xffffu) << 16u),
        SC_TILE_EMPTY_DEPTH,
      );
    }
  }
}

@compute @workgroup_size(8, 8, 1)
fn cs_build_radiosity_tiles(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  let total_tiles = min(atomicLoad(&ctx.card_tile_count), arrayLength(&s_card_tiles));
  let tile_active = tid < total_tiles;
  if (lidx == 0u) {
    atomicStore(&wg_rad_tile_has_valid, 0u);
    atomicStore(&wg_rad_probe_count, 0u);
    wg_rad_global_off = 0u;
  }
  wg_rad_depth[lidx] = 1.0;
  workgroupBarrier();

  var tile = ScCardTile(0u, 0u, 0u, SC_TILE_EMPTY_DEPTH);
  var ptx = 0u;
  var pty = 0u;
  if (tile_active) {
    tile = s_card_tiles[tid];
    ptx = tile.phys_tile_xy & 0xffffu;
    pty = tile.phys_tile_xy >> 16u;
    let phys_coord = vec2<i32>(i32((ptx << 3u) + lid.x), i32((pty << 3u) + lid.y));
    let d_dims = textureDimensions(t_sc_depth, 0);
    if (phys_coord.x < i32(d_dims.x) && phys_coord.y < i32(d_dims.y)) {
      let d = textureLoad(t_sc_depth, phys_coord, 0).r;
      wg_rad_depth[lidx] = d;
      if (d < SC_DEPTH_INVALID) {
        atomicStore(&wg_rad_tile_has_valid, 1u);
      }
    }

    // Stash previous pre-exposed IndirectLightingAtlas texel at full 8x8 occupancy for EMA blend.
    let prev_slot = tid * 64u + lidx;
    if (prev_slot < arrayLength(&s_rad_prev_irr)) {
      let ind_dims = textureDimensions(t_sc_indirect, 0);
      var prev_e = vec3<f32>(0.0);
      if (phys_coord.x < i32(ind_dims.x) && phys_coord.y < i32(ind_dims.y)) {
        prev_e = clamp(
          max(textureLoad(t_sc_indirect, phys_coord, 0).rgb, vec3<f32>(0.0)),
          vec3<f32>(0.0),
          vec3<f32>(65000.0),
        );
      }
      s_rad_prev_irr[prev_slot] = vec2<u32>(
        pack2x16float(prev_e.rg),
        pack2x16float(vec2<f32>(prev_e.b, 0.0)),
      );
    }
  }
  workgroupBarrier();

  if (tile_active) {
    let has_valid = atomicLoad(&wg_rad_tile_has_valid) != 0u;
    if (lidx == 0u) {
      s_card_tiles[tid].depth_min_max = select(SC_TILE_EMPTY_DEPTH, 0u, has_valid);
    }

    let probe_spacing = sc_rad_probe_spacing(u_sc_dir);
    let probe_shift = sc_rad_probe_shift(probe_spacing);
    let probes_per_tile_axis = 8u >> probe_shift;
    let probes_per_tile = probes_per_tile_axis * probes_per_tile_axis;
    if (lidx < probes_per_tile) {
      let px = select(lidx & 1u, 0u, probe_spacing >= 8u);
      let py = select(lidx >> 1u, 0u, probe_spacing >= 8u);
      let probe_atlas_w = max(u_sc_dir.params1.z, 1u) * probes_per_tile_axis;
      let probe_ax = ptx * probes_per_tile_axis + px;
      let probe_ay = pty * probes_per_tile_axis + py;
      let probe_atlas_idx = probe_ay * probe_atlas_w + probe_ax;

      var found = false;
      var chosen_dx = 0u;
      var chosen_dy = 0u;
      var ind_temporal_idx = 0u;

      if (has_valid && tile.page_idx < arrayLength(&s_card_pages)) {
        let page = s_card_pages[tile.page_idx];
        let state_slot = page.temporal.x;
        if (state_slot < (arrayLength(&s_page_state) >> 1u)) {
          ind_temporal_idx = s_page_state[state_slot * 2u + 1u].y;
        }
        let cell_texels = probe_spacing * probe_spacing;
        let cell_mask = cell_texels - 1u;
        let axis_mask = probe_spacing - 1u;
        let j_seq = sc_rad_probe_jitter_seq(ind_temporal_idx, tile.page_idx, probe_spacing);
        for (var attempt = 0u; attempt < cell_texels; attempt = attempt + 1u) {
          let s_idx = (j_seq + attempt) & cell_mask;
          let dx = s_idx & axis_mask;
          let dy = (s_idx >> probe_shift) & axis_mask;
          let lx = (px << probe_shift) + dx;
          let ly = (py << probe_shift) + dy;
          if (wg_rad_depth[(ly << 3u) | lx] < SC_DEPTH_INVALID) {
            chosen_dx = dx;
            chosen_dy = dy;
            found = true;
            break;
          }
        }
      }

      if (!found) {
        if (probe_atlas_idx < arrayLength(&s_rad_probe_meta)) {
          s_rad_probe_meta[probe_atlas_idx] = 0u;
        }
      } else {
        let hemi_res = sc_rad_hemi_res(u_sc_dir);
        let frame_idx = max(u_sc_dir.params0.x, 1u);
        if (probe_atlas_idx < arrayLength(&s_rad_probe_meta)) {
          s_rad_probe_meta[probe_atlas_idx] = sc_pack_rad_probe_meta(
            chosen_dx,
            chosen_dy,
            probe_spacing,
            hemi_res,
            frame_idx,
          );
        }
        let packed_coords =
          (px & 3u) |
          ((py & 3u) << 2u) |
          ((chosen_dx & 7u) << 4u) |
          ((chosen_dy & 7u) << 7u) |
          ((probe_ax & 0x7ffu) << 10u) |
          ((probe_ay & 0x7ffu) << 21u);
        let local_slot = atomicAdd(&wg_rad_probe_count, 1u);
        wg_rad_probes[local_slot] = ScRadProbeItem(
          tid,
          probe_atlas_idx,
          packed_coords,
          ind_temporal_idx,
        );
      }
    }
  }
  workgroupBarrier();

  let wg_count = select(0u, atomicLoad(&wg_rad_probe_count), tile_active);
  if (tile_active && lidx == 0u && wg_count > 0u) {
    wg_rad_global_off = atomicAdd(&ctx.rad_probe_count, wg_count);
  }
  workgroupBarrier();

  if (tile_active && lidx < wg_count) {
    let dst = 1u + wg_rad_global_off + lidx;
    if (dst < arrayLength(&s_rad_probes)) {
      s_rad_probes[dst] = wg_rad_probes[lidx];
    }
  }
}

@compute @workgroup_size(1, 1, 1)
fn cs_rad_indirect_args() {
  let probe_len = arrayLength(&s_rad_probes);
  let probe_cap = select(0u, probe_len - 1u, probe_len > 1u);
  let num_probes = min(atomicLoad(&ctx.rad_probe_count), probe_cap);
  if (probe_len > 0u) {
    s_rad_probes[0] = ScRadProbeItem(num_probes, 0u, 0u, 0u);
  }
  let hemi_res = sc_rad_hemi_res(u_sc_dir);
  let num_traces = num_probes * hemi_res * hemi_res;
  // Slot 4 (byte offset 16): NumTracesDiv64 for dense radiosity-trace & radiosity-filter
  atomicStore(&sc_indirect_args[4u], (num_traces + 63u) >> 6u);
  atomicStore(&sc_indirect_args[5u], 1u);
  atomicStore(&sc_indirect_args[6u], 1u);
  // Slot 8 (byte offset 32): ThreadPerProbe for dense 64-probes/WG radiosity-to-sh
  atomicStore(&sc_indirect_args[8u], (num_probes + 63u) >> 6u);
  atomicStore(&sc_indirect_args[9u], 1u);
  atomicStore(&sc_indirect_args[10u], 1u);
}
