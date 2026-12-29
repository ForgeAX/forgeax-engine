// Pass SC-1: ClearCardUpdateContextCS (UE 5.9.0 LumenSceneLighting).
// Resets 16-bucket priority histogram, counters, and all 4 indirect dispatch triplets,
// and populates `sc_indirect_args_b[0]` with `ceil(u_sc.counts.z / 64)` so subsequent
// BuildPageUpdatePriorityHistogramCS and BuildCardsUpdateListCS dispatches scale adaptively
// across all resident CardPages without a hardcoded resident-page ceiling.

__FX_TPL_0__

@group(0) @binding(0) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(1) var<storage, read_write> sc_indirect_args_a: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> sc_indirect_args_b: array<atomic<u32>>;
@group(0) @binding(3) var<uniform> u_sc: GpuSurfaceCacheParams;

@compute @workgroup_size(16, 1, 1)
fn cs_main(@builtin(local_invocation_id) lid: vec3<u32>) {
  atomicStore(&ctx.histogram[lid.x], 0u);
  if (lid.x == 0u) {
    ctx.max_update_bucket = 0u;
    ctx.max_update_bucket_max_tiles = 0u;
    atomicStore(&ctx.bucket_tile_accum, 0u);
    atomicStore(&ctx.update_page_count, 0u);
    atomicStore(&ctx.card_tile_count, 0u);
    atomicStore(&ctx.light_tile_count, 0u);
    atomicStore(&ctx.shadow_trace_count, 0u);
    atomicStore(&ctx.rad_probe_count, 0u);
    atomicStore(&ctx.reserved_tile_count, 0u);
    // 4 indirect dispatch triplets at u32 offsets 0, 4, 8, 12 (byte offsets 0, 16, 32, 48).
    for (var i = 0u; i < 4u; i = i + 1u) {
      atomicStore(&sc_indirect_args_a[i * 4u + 0u], 0u);
      atomicStore(&sc_indirect_args_a[i * 4u + 1u], 1u);
      atomicStore(&sc_indirect_args_a[i * 4u + 2u], 1u);
      atomicStore(&sc_indirect_args_a[i * 4u + 3u], 0u);
      atomicStore(&sc_indirect_args_b[i * 4u + 0u], 0u);
      atomicStore(&sc_indirect_args_b[i * 4u + 1u], 1u);
      atomicStore(&sc_indirect_args_b[i * 4u + 2u], 1u);
      atomicStore(&sc_indirect_args_b[i * 4u + 3u], 0u);
    }
    // UE 5.9.0 LumenSceneLighting.cpp:645,718: DivideAndRoundUp(NumCardPages, 64).
    // Slot 0 of sc_indirect_args_b (byte offset 0) is dedicated to page-scan passes and is
    // untouched by splice-tiles (slot 4) and shadow-mask-atten (slot 12).
    let page_groups = min((u_sc.counts.z + 63u) >> 6u, 65535u);
    atomicStore(&sc_indirect_args_b[0u], page_groups);
  }
}
