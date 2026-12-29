
// Pass RC-0: Clear single-buffer 4-clipmap Indirection table & per-frame control counters.
// - cs_main (full clear, direct dispatch): runs ONLY on frame 0 / reset / resize (needsClear == 1).
// - cs_clear_valid (O(alloc_ptr) sparse clear, indirect @ offset 32): steady-state frame path using
//   last_indir_cell cached in rc_meta[probe_idx].reserved.z (eliminates indirB ping-pong buffer).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_indir: array<u32>;
@group(0) @binding(2) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(3) var<storage, read_write> rc_ctrl: array<atomic<i32>>;

@compute @workgroup_size(256, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let res = u_rc.params0.x;
  let total_cells = u_rc.params0.y * res * res * res;
  let idx = gid.x;

  if (idx < total_cells) {
    rc_indir[idx] = RC_INVALID_PROBE_INDEX;
  }

  if (idx < u_rc.params0.z) {
    rc_meta[idx] = RcProbeMeta(
      vec4<i32>(0, 0, 0, -1),
      vec4<f32>(0.0, 0.0, 0.0, 0.0),
      vec4<u32>(0u, RC_FRAME_NEVER_TRACED, 0u, 0u),
      vec4<u32>(0u, 0u, RC_INVALID_PROBE_INDEX, 0u),
    );
  }

  if (idx < 48u) {
    atomicStore(&rc_ctrl[idx], 0);
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_clear_valid(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;

  // Reset per-frame scratch counters & histograms (indices 2..47).
  // Indices 0 (probeAllocator) & 1 (freeListAllocator) persist across frames.
  if (idx >= 2u && idx < 48u) {
    atomicStore(&rc_ctrl[idx], 0);
  }

  let max_probes = u_rc.params0.z;
  let alloc_ptr = u32(clamp(atomicLoad(&rc_ctrl[0]), 0, i32(max_probes)));
  if (idx >= alloc_ptr) {
    return;
  }

  let res = u_rc.params0.x;
  let total_cells = u_rc.params0.y * res * res * res;
  let last_cell = rc_meta[idx].reserved.z;
  if (last_cell < total_cells) {
    rc_indir[last_cell] = RC_INVALID_PROBE_INDEX;
  }
  rc_meta[idx].reserved.z = RC_INVALID_PROBE_INDEX;
}
