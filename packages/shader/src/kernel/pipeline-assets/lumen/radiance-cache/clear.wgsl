
// Pass RC-0: Clear current-frame 4-clipmap Indirection buffer & per-frame control counters.
// On frame 0 or after resetHistory() (u_rc.params2.x == 1u), also clears prev Indirection,
// probe metadata pool, and pool allocator headers.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_indir_curr: array<u32>;
@group(0) @binding(2) var<storage, read_write> rc_indir_prev: array<u32>;
@group(0) @binding(3) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(4) var<storage, read_write> rc_ctrl: array<atomic<i32>>;

@compute @workgroup_size(256, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let res = u_rc.params0.x;
  let total_cells = u_rc.params0.y * res * res * res;
  let idx = gid.x;
  let needs_clear = u_rc.params2.x != 0u;

  if (idx < total_cells) {
    rc_indir_curr[idx] = RC_INVALID_PROBE_INDEX;
    if (needs_clear) {
      rc_indir_prev[idx] = RC_INVALID_PROBE_INDEX;
    }
  }

  if (needs_clear && idx < u_rc.params0.z) {
    rc_meta[idx] = RcProbeMeta(
      vec4<i32>(0, 0, 0, -1),
      vec4<f32>(0.0, 0.0, 0.0, 0.0),
      vec4<u32>(0u, RC_FRAME_NEVER_TRACED, 0u, 0u),
      vec4<u32>(0u),
    );
  }

  // Reset per-frame scratch counters & histograms (indices 2..47).
  // Indices 0 (probeAllocator) & 1 (freeListAllocator) persist across frames unless needs_clear.
  if (idx < 48u) {
    if (idx < 2u) {
      if (needs_clear) {
        atomicStore(&rc_ctrl[idx], 0);
      }
    } else {
      atomicStore(&rc_ctrl[idx], 0);
    }
  }
}
