// Pass SC-3: SelectMaxUpdateBucketCS (UE 5.8.1 LumenSceneDirectLighting).
// Prefix-sums the 16-bucket tile histogram to pick `max_update_bucket` and the residual tile
// allowance `max_update_bucket_max_tiles` within the per-frame `max_update_tiles` budget.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read_write> ctx: ScUpdateContext;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  // Select against the same physical tile limit as the page allocator.
  let budget = min(u_sc_dir.params0.y, u_sc_dir.params0.z);
  var accum = 0u;
  var max_bucket = 15u;
  var bucket_rem = budget;

  for (var b = 0u; b < 16u; b = b + 1u) {
    let cnt = atomicLoad(&ctx.histogram[b]);
    if (accum + cnt > budget) {
      max_bucket = b;
      bucket_rem = budget - accum;
      break;
    }
    accum += cnt;
    max_bucket = b;
    bucket_rem = cnt;
  }

  ctx.max_update_bucket = max_bucket;
  ctx.max_update_bucket_max_tiles = bucket_rem;
}
