
// Pass RC-4: Clamp pool allocators (conservation invariant) and select priority bucket cutoff
// from the 16-bucket histogram (UE 5.8.1 SelectMaxUpdateBucketCS).

__FX_TPL_0__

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

  let budget = i32(u_rc.params1.y);
  let max_trace = i32(u_rc.params1.z);
  let bucket0 = max(atomicLoad(&rc_ctrl[16]), 0);
  let bucket1 = max(atomicLoad(&rc_ctrl[17]), 0);
  // UE 5.8.1: Bucket 0 (brand-new probes) and Bucket 1 (global-lighting-invalidated stale_epoch
  // probes) burst up to maxTracePerFrame with 8x8 downsample for stutter-free cold start & day-night flush.
  let b0_downsample = select(0, 1, bucket0 + bucket1 > budget);
  atomicStore(&rc_ctrl[5], b0_downsample);

  if (bucket0 >= budget) {
    atomicStore(&rc_ctrl[3], 0);
    atomicStore(&rc_ctrl[4], min(bucket0, max_trace));
    return;
  }

  if (bucket1 > 0 && bucket0 + bucket1 >= budget) {
    atomicStore(&rc_ctrl[3], 1);
    atomicStore(&rc_ctrl[4], min(bucket1, max(max_trace - bucket0, 0)));
    return;
  }

  var rem = min(budget, max_trace) - bucket0;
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
