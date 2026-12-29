
// Pass RC-8B: Compact Near-Field Misses for Separate Far-Field Pass
// (UE 5.9.0 LumenRadianceCacheHardwareRayTracing.cpp:587-662).
// - cs_main: dispatched indirectly @ offset 16 (traceTileCount, 1, 1) x (8, 8, 1), opaque RC only.
//   Scans traced tiles in t_rc_raw_rad for alpha in [58999.0, 59500.0) (near-field miss sentinel),
//   packs (trace_idx, oct_xy, downsample) into 32-bit rc_ff_compact entries (cap 262,144 = 1 MiB),
//   and increments rc_ctrl[13].
// - cs_setup_ff_indirect: 1-thread pass writing rc_indirect_args[12..14] = (ceil(miss_cnt/64), 1, 1)
//   at offset 48 (avoiding WebGPU INDIRECT + STORAGE_WRITE hazard on rc_indirect_args).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read> rc_trace_list: array<RcTraceEntry>;
@group(0) @binding(2) var<storage, read> rc_trace_tiles: array<vec2<u32>>;
@group(0) @binding(3) var t_rc_raw_rad: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> rc_ctrl: array<atomic<i32>>;
@group(0) @binding(5) var<storage, read_write> rc_ff_compact: array<u32>;
@group(0) @binding(6) var<storage, read_write> rc_indirect_args: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  // Never run for dedicated Translucency Volume RC (UE BUG-05: TV.RC.FarField = 0).
  if ((u_rc.params4.w & 4u) != 0u || (u_rc.params4.w & 16u) == 0u) {
    return;
  }
  let tile_idx = wid.x;
  if (tile_idx >= arrayLength(&rc_trace_tiles)) {
    return;
  }
  let tile_packed = rc_trace_tiles[tile_idx];
  let trace_idx = tile_packed.x & 0xffffu;
  let tile_x = (tile_packed.x >> 16u) & 0xffu;
  let tile_y = (tile_packed.x >> 24u) & 0xffu;
  if (trace_idx >= u_rc.params1.z) {
    return;
  }
  let entry = rc_trace_list[trace_idx];
  let probe_idx = entry.info.x;
  let downsample = entry.info.z;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }

  let oct_res_u = max(u_rc.params0.w, 8u);
  let oct_res = i32(oct_res_u);
  let trace_res_u = select(oct_res_u, max(oct_res_u >> 1u, 1u), downsample != 0u);
  let trace_coord = vec2<u32>(tile_x * 8u + lid.x, tile_y * 8u + lid.y);
  if (trace_coord.x >= trace_res_u || trace_coord.y >= trace_res_u) {
    return;
  }

  let oct_coord = select(vec2<i32>(trace_coord), vec2<i32>(trace_coord) * 2, downsample != 0u);
  let pool_base = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w) * oct_res;
  let raw_alpha = textureLoad(t_rc_raw_rad, pool_base + oct_coord, 0).a;

  if (raw_alpha >= 58999.0 && raw_alpha < 59500.0) {
    let max_entries = arrayLength(&rc_ff_compact);
    let slot = u32(max(atomicAdd(&rc_ctrl[13], 1), 0));
    if (slot < max_entries) {
      let packed =
        (trace_idx & 0xfffu) |
        ((u32(oct_coord.x) & 0x1fu) << 12u) |
        ((u32(oct_coord.y) & 0x1fu) << 17u) |
        ((downsample & 1u) << 22u);
      rc_ff_compact[slot] = packed;
    }
  }
}

@compute @workgroup_size(1, 1, 1)
fn cs_setup_ff_indirect() {
  let max_entries = arrayLength(&rc_ff_compact);
  let miss_cnt = min(u32(max(atomicLoad(&rc_ctrl[13]), 0)), max_entries);
  let wgs = (miss_cnt + 63u) / 64u;
  rc_indirect_args[12] = wgs;
  rc_indirect_args[13] = select(0u, 1u, wgs > 0u);
  rc_indirect_args[14] = select(0u, 1u, wgs > 0u);
  rc_indirect_args[15] = 0u;
}
