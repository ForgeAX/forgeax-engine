// Pass SC-5: SpliceCardPagesIntoTilesCS (UE 5.8.1 LumenSceneDirectLighting).
// 1 workgroup per selected CardPage (`dispatchIndirect` at byte offset 0).
// Slices each page into 8x8 `ScCardTile` entries in Z-Order (`sc_morton_decode_2d`)
// and updates `sc_indirect_args[4]` (`card_tile_count` for DepthRanges/BuildLightTiles/Batch/Combine).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(2) var<storage, read> s_update_pages: array<u32>;
@group(0) @binding(3) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(4) var<storage, read_write> s_card_tiles: array<ScCardTile>;
@group(0) @binding(5) var<storage, read_write> sc_indirect_args: array<atomic<u32>>;

var<workgroup> wg_base_tile: u32;
var<workgroup> wg_page_idx: u32;
var<workgroup> wg_tx: u32;
var<workgroup> wg_ty: u32;
var<workgroup> wg_phys_tx: u32;
var<workgroup> wg_phys_ty: u32;

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let list_idx = wid.x;
  let count = min(atomicLoad(&ctx.update_page_count), arrayLength(&s_update_pages));
  if (list_idx >= count) {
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
