// Pass SC-1: ClearCardUpdateContextCS (UE 5.8.1 LumenSceneDirectLighting).
// Resets 16-bucket priority histogram, counters, and all 4 indirect dispatch triplets.

__FX_TPL_0__

@group(0) @binding(0) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(1) var<storage, read_write> sc_indirect_args_a: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> sc_indirect_args_b: array<atomic<u32>>;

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
    ctx.pad0 = 0u;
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
  }
}
