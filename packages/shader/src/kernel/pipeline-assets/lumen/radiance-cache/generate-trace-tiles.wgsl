
// Pass RC-6B: Compacted 8x8 Trace-Tile Generation (UE 5.9.0 LumenRadianceCache.cpp:2266-2295).
// Dispatched indirectly @ offset 64 (ceil(numTraced/64), 1, 1).
// Emits ONLY active 8x8 tiles (respecting per-probe half-res downsampling) into rc_trace_tiles
// and writes the exact tile count into rc_indirect_args[4] (offset 16) -> 0 dead workgroups in rc-trace.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read> rc_trace_list: array<RcTraceEntry>;
@group(0) @binding(2) var<storage, read_write> rc_ctrl: array<atomic<i32>>;
@group(0) @binding(3) var<storage, read_write> rc_trace_tiles: array<vec2<u32>>;
@group(0) @binding(4) var<storage, read_write> rc_indirect_args: array<atomic<u32>>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let num_traced = min(u32(max(atomicLoad(&rc_ctrl[2]), 0)), u_rc.params1.z);
  let trace_idx = gid.x;
  if (trace_idx >= num_traced) {
    return;
  }

  let entry = rc_trace_list[trace_idx];
  let probe_idx = entry.info.x;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }

  let downsample = entry.info.z;
  let oct_res_u = max(u_rc.params0.w, 8u);
  let tiles_per_side = select(max(oct_res_u / 8u, 1u), max(oct_res_u / 16u, 1u), downsample != 0u);
  let num_tiles = tiles_per_side * tiles_per_side;
  let max_tiles = arrayLength(&rc_trace_tiles);

  let base_slot = u32(max(atomicAdd(&rc_ctrl[12], i32(num_tiles)), 0));
  if (base_slot >= max_tiles) {
    return;
  }
  let written = min(num_tiles, max_tiles - base_slot);
  var k = 0u;
  for (var ty = 0u; ty < tiles_per_side; ty = ty + 1u) {
    for (var tx = 0u; tx < tiles_per_side; tx = tx + 1u) {
      if (k < written) {
        let packed = (trace_idx & 0xffffu) | ((tx & 0xffu) << 16u) | ((ty & 0xffu) << 24u);
        rc_trace_tiles[base_slot + k] = vec2<u32>(packed, downsample);
      }
      k = k + 1u;
    }
  }
  if (written > 0u) {
    atomicAdd(&rc_indirect_args[4], written);
  }
}
