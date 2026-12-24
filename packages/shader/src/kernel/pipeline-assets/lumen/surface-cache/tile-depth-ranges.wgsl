// Pass SC-6: CalculateCardTileDepthRangesCS (UE 5.8.1 LumenSceneDirectLighting).
// 1 8x8 workgroup per `ScCardTile` (`dispatchIndirect` at byte offset 16).
// Reduces valid `t_sc_depth` texels (< SC_DEPTH_INVALID) into `[min_d, max_d]` packed as f16x2
// into `s_card_tiles[tid].depth_min_max` (or `SC_TILE_EMPTY_DEPTH` for empty tiles).

__FX_TPL_0__

@group(0) @binding(0) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> s_card_tiles: array<ScCardTile>;

var<workgroup> wg_min_d: array<f32, 64>;
var<workgroup> wg_max_d: array<f32, 64>;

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
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let coord = vec2<i32>(i32((ptx << 3u) + lid.x), i32((pty << 3u) + lid.y));
  let dims = textureDimensions(t_sc_depth, 0);
  var d_min = 2.0;
  var d_max = -1.0;
  if (coord.x < i32(dims.x) && coord.y < i32(dims.y)) {
    let d = textureLoad(t_sc_depth, coord, 0).r;
    if (d < SC_DEPTH_INVALID) {
      d_min = d;
      d_max = d;
    }
  }
  wg_min_d[lidx] = d_min;
  wg_max_d[lidx] = d_max;
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
    if (lidx < stride) {
      wg_min_d[lidx] = min(wg_min_d[lidx], wg_min_d[lidx + stride]);
      wg_max_d[lidx] = max(wg_max_d[lidx], wg_max_d[lidx + stride]);
    }
    workgroupBarrier();
  }

  if (lidx == 0u) {
    if (wg_min_d[0] <= wg_max_d[0]) {
      s_card_tiles[tid].depth_min_max = pack2x16float(vec2<f32>(wg_min_d[0], wg_max_d[0]));
    } else {
      s_card_tiles[tid].depth_min_max = SC_TILE_EMPTY_DEPTH;
    }
  }
}
