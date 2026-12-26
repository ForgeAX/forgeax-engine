
// Pass RC-4: Clamp pool allocators (conservation invariant) and select priority bucket cutoff
// from the 16-bucket trace-cost histogram (UE 5.9.0 SelectMaxPriorityBucketCS).

__FX_TPL_0__

const RC_PROBE_TRACE_COST_NORMAL: i32 = 4;

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_ctrl: array<atomic<i32>>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  let max_probes = i32(u_rc.params0.z);
  let clamped_alloc = clamp(atomicLoad(&rc_ctrl[0]), 0, max_probes);
  let clamped_free = clamp(atomicLoad(&rc_ctrl[1]), 0, clamped_alloc);
  atomicStore(&rc_ctrl[0], clamped_alloc);
  atomicStore(&rc_ctrl[1], clamped_free);
  atomicStore(&rc_ctrl[9], max(clamped_alloc - clamped_free, 0));

  if (u_rc.params2.y == 0u) {
    atomicStore(&rc_ctrl[3], 0);
    atomicStore(&rc_ctrl[4], 0);
    atomicStore(&rc_ctrl[5], 0);
    return;
  }

  // UE 5.9.0 LumenRadianceCacheUpdate.ush:20 GetProbeTraceCostBudget = NumProbesToTraceBudget * 4.
  let cost_budget = i32(u_rc.params1.y) * RC_PROBE_TRACE_COST_NORMAL;
  let max_trace_cost = i32(u_rc.params1.z) * RC_PROBE_TRACE_COST_NORMAL;
  let bucket0_cost = max(atomicLoad(&rc_ctrl[16]), 0);
  let bucket1_cost = max(atomicLoad(&rc_ctrl[17]), 0);
  // UE 5.9.0: Bucket 0 (brand-new probes) and Bucket 1 (global-lighting-invalidated stale_epoch
  // probes) burst up to maxTracePerFrame at half-res downsample when cost exceeds budget.
  let b0_downsample = select(0, 1, bucket0_cost + bucket1_cost > cost_budget);
  atomicStore(&rc_ctrl[5], b0_downsample);

  if (bucket0_cost >= cost_budget) {
    atomicStore(&rc_ctrl[3], 0);
    atomicStore(&rc_ctrl[4], min(bucket0_cost, max_trace_cost));
    return;
  }

  if (bucket1_cost > 0 && bucket0_cost + bucket1_cost >= cost_budget) {
    atomicStore(&rc_ctrl[3], 1);
    atomicStore(&rc_ctrl[4], min(bucket1_cost, max(max_trace_cost - bucket0_cost, 0)));
    return;
  }

  var rem = min(cost_budget, max_trace_cost) - bucket0_cost;
  var max_bucket: i32 = 1;
  var max_from_bucket: i32 = 0;
  for (var b: i32 = 1; b < 16; b = b + 1) {
    let cnt = max(atomicLoad(&rc_ctrl[16u + u32(b)]), 0);
    if (cnt <= rem) {
      rem -= cnt;
      max_bucket = b;
      max_from_bucket = cnt;
    } else {
      max_bucket = b;
      max_from_bucket = rem;
      rem = 0;
      break;
    }
  }
  atomicStore(&rc_ctrl[3], max_bucket);
  atomicStore(&rc_ctrl[4], max_from_bucket);
}
