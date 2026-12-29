
// Pass RC-6: Write 256-byte DispatchIndirect argument slots and 64-byte diagnostic rc_stats buffer.
// Indirect dispatch table layout (256 B = 64 x u32):
//   - Offset  0 (u32[ 0.. 3]): (num_traced, 1, 1, 0)                      -> rc-probe-offset, rc-finalize
//   - Offset 16 (u32[ 4.. 7]): (traceTileCount, 1, 1, 0)                  -> populated by rc-generate-trace-tiles -> rc-trace, rc-compact-far-field
//   - Offset 32 (u32[ 8..11]): (max(ceil(alloc_ptr/64), 1), 1, 1, 0)      -> next-frame rc-clear (cs_clear_valid), rc-update-used
//   - Offset 48 (u32[12..15]): (ceil(ffMissCount/64), 1, 1, 0)            -> populated by rc-compact-far-field -> rc-trace-far-field
//   - Offset 64 (u32[16..19]): (ceil(num_traced/64), 1, 1, 0)             -> rc-generate-trace-tiles
//   - Offset 80 (u32[20..23]): (tiles_per_probe, num_traced, 1, 0)        -> rc-filter (full octRes x octRes)

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_ctrl: array<atomic<i32>>;
@group(0) @binding(2) var<storage, read_write> rc_indirect_args: array<u32>;
@group(0) @binding(3) var<storage, read_write> rc_stats: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  let max_probes = u_rc.params0.z;
  let max_trace = u_rc.params1.z;
  let alloc_ptr = u32(clamp(atomicLoad(&rc_ctrl[0]), 0, i32(max_probes)));
  let free_top = u32(clamp(atomicLoad(&rc_ctrl[1]), 0, i32(alloc_ptr)));
  let active_probes = alloc_ptr - free_top;
  let free_probes = (max_probes - alloc_ptr) + free_top;
  let num_traced = select(
    0u,
    min(u32(max(atomicLoad(&rc_ctrl[2]), 0)), max_trace),
    u_rc.params2.y != 0u,
  );
  atomicStore(&rc_ctrl[2], i32(num_traced));
  atomicStore(&rc_ctrl[12], 0); // traceTileCount
  atomicStore(&rc_ctrl[13], 0); // ffMissCount

  // Offset 0 (u32[0..2]): 1 workgroup per traced probe (rc-probe-offset & rc-finalize).
  rc_indirect_args[0] = num_traced;
  rc_indirect_args[1] = 1u;
  rc_indirect_args[2] = 1u;
  rc_indirect_args[3] = 0u;

  // Offset 16 (u32[4..6]): compacted 8x8 trace tiles (incremented by rc-generate-trace-tiles).
  rc_indirect_args[4] = 0u;
  rc_indirect_args[5] = 1u;
  rc_indirect_args[6] = 1u;
  rc_indirect_args[7] = 0u;

  // Offset 32 (u32[8..10]): allocated probe WGs for next-frame cs_clear_valid & rc-update-used.
  // Always at least 1 WG so WG 0 clears rc_ctrl[2..47] even when alloc_ptr == 0.
  let alloc_wgs = max((alloc_ptr + 63u) / 64u, 1u);
  rc_indirect_args[8] = alloc_wgs;
  rc_indirect_args[9] = 1u;
  rc_indirect_args[10] = 1u;
  rc_indirect_args[11] = 0u;

  // Offset 48 (u32[12..14]): compacted Far-Field ray WGs (updated by rc-compact-far-field).
  rc_indirect_args[12] = 0u;
  rc_indirect_args[13] = 1u;
  rc_indirect_args[14] = 1u;
  rc_indirect_args[15] = 0u;

  // Offset 64 (u32[16..18]): traced-probe WGs for rc-generate-trace-tiles (64 probes/WG).
  let gen_tile_wgs = (num_traced + 63u) / 64u;
  rc_indirect_args[16] = gen_tile_wgs;
  rc_indirect_args[17] = select(0u, 1u, num_traced > 0u);
  rc_indirect_args[18] = select(0u, 1u, num_traced > 0u);
  rc_indirect_args[19] = 0u;

  // Offset 80 (u32[20..22]): full-resolution 8x8 tiles per traced probe for rc-filter.
  let oct_res = max(u_rc.params0.w, 8u);
  let tiles_per_axis = max(oct_res / 8u, 1u);
  let tiles_per_probe = tiles_per_axis * tiles_per_axis;
  rc_indirect_args[20] = select(0u, tiles_per_probe, num_traced > 0u);
  rc_indirect_args[21] = num_traced;
  rc_indirect_args[22] = select(0u, 1u, num_traced > 0u);
  rc_indirect_args[23] = 0u;

  // 64-byte rc_stats layout matching SparseRcFrameCounters.
  rc_stats[0] = u_rc.params1.x; // frameIndex (rcFrameNumber >= 1)
  rc_stats[1] = max_probes;
  rc_stats[2] = active_probes;
  rc_stats[3] = free_probes;
  rc_stats[4] = u32(max(atomicLoad(&rc_ctrl[6]), 0));  // allocatedThisFrame
  rc_stats[5] = u32(max(atomicLoad(&rc_ctrl[7]), 0));  // freedThisFrame
  rc_stats[6] = num_traced;                            // tracedThisFrame
  rc_stats[7] = u32(max(atomicLoad(&rc_ctrl[8]), 0));  // overflowCount
  rc_stats[8] = u32(max(atomicLoad(&rc_ctrl[10]), 0)); // bucket0Count (probe count)
  rc_stats[9] = u32(max(atomicLoad(&rc_ctrl[5]), 0));  // bucket0Downsample
  rc_stats[10] = alloc_ptr;
  rc_stats[11] = free_top;
  rc_stats[12] = u32(max(atomicLoad(&rc_ctrl[3]), 0)); // maxUpdateBucket
  rc_stats[13] = u32(max(atomicLoad(&rc_ctrl[4]), 0)); // maxTraceCostFromMaxBucket
  rc_stats[14] = oct_res;
  rc_stats[15] = 0u;
}
