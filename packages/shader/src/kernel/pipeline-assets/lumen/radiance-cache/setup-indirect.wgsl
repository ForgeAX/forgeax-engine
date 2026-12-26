
// Pass RC-6: Write DispatchIndirect arguments and 64-byte diagnostic rc_stats buffer.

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

  // Offset 0 (u32[0..2]): 1 workgroup per traced probe (rc-probe-world-offset & rc-finalize).
  rc_indirect_args[0] = num_traced;
  rc_indirect_args[1] = 1u;
  rc_indirect_args[2] = 1u;
  rc_indirect_args[3] = 0u;

  // Offset 16 (u32[4..6]): parameterized 8x8 trace tiles per probe (1 for 8x8, 4 for 16x16, 16 for 32x32).
  let oct_res = max(u_rc.params0.w, 8u);
  let tiles_per_axis = max(oct_res / 8u, 1u);
  let tiles_per_probe = tiles_per_axis * tiles_per_axis;
  rc_indirect_args[4] = select(0u, tiles_per_probe, num_traced > 0u);
  rc_indirect_args[5] = num_traced;
  rc_indirect_args[6] = select(0u, 1u, num_traced > 0u);
  rc_indirect_args[7] = 0u;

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
