// UE 5.8 SingleLayerWaterComposite.usf:283-387 & SingleLayerWaterRendering.cpp:1578-1660
// 8x8 Single-Layer Water GBuffer tile classification for indirect tiled Water HZB SSR dispatch.
// Matches waterTiledPixel unpacking in ssr-trace.wgsl:289-292: (tileX & 0xffffu) | ((tileY & 0xffffu) << 16u).

const SLW_TILE_SIZE_XY : u32 = 8u;
const SLW_TILE_THREAD_COUNT : u32 = 64u;

@group(0) @binding(0) var<storage, read_write> dispatchIndirectArgs : array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> waterTileList : array<u32>;
@group(0) @binding(2) var gbufferPrimary : texture_2d<u32>;

var<workgroup> sharedContainsWater : array<u32, SLW_TILE_THREAD_COUNT>;

@compute @workgroup_size(1, 1, 1)
fn water_tile_reset() {
  atomicStore(&dispatchIndirectArgs[0], 0u);
  atomicStore(&dispatchIndirectArgs[1], 1u);
  atomicStore(&dispatchIndirectArgs[2], 1u);
}

fn finishWaterTileReduction(
  localIndex : u32,
  groupId : vec2<u32>,
  containsWater : bool,
) {
  sharedContainsWater[localIndex] = select(0u, 1u, containsWater);
  workgroupBarrier();

  if (localIndex < 32u) {
    sharedContainsWater[localIndex] = sharedContainsWater[localIndex] | sharedContainsWater[localIndex + 32u];
  }
  workgroupBarrier();
  if (localIndex < 16u) {
    sharedContainsWater[localIndex] = sharedContainsWater[localIndex] | sharedContainsWater[localIndex + 16u];
  }
  workgroupBarrier();
  if (localIndex < 8u) {
    sharedContainsWater[localIndex] = sharedContainsWater[localIndex] | sharedContainsWater[localIndex + 8u];
  }
  workgroupBarrier();
  if (localIndex < 4u) {
    sharedContainsWater[localIndex] = sharedContainsWater[localIndex] | sharedContainsWater[localIndex + 4u];
  }
  workgroupBarrier();
  if (localIndex < 2u) {
    sharedContainsWater[localIndex] = sharedContainsWater[localIndex] | sharedContainsWater[localIndex + 2u];
  }
  workgroupBarrier();
  if (localIndex == 0u && (sharedContainsWater[0] | sharedContainsWater[1]) != 0u) {
    let maxTiles = arrayLength(&waterTileList);
    let writeIndex = atomicAdd(&dispatchIndirectArgs[0], 1u);
    if (writeIndex < maxTiles) {
      waterTileList[writeIndex] = (groupId.x & 0xffffu) | ((groupId.y & 0xffffu) << 16u);
    } else {
      atomicMin(&dispatchIndirectArgs[0], maxTiles);
    }
  }
}

@compute @workgroup_size(8, 8, 1)
fn water_tile_classify_compact(
  @builtin(global_invocation_id) globalId : vec3<u32>,
  @builtin(workgroup_id) groupId : vec3<u32>,
  @builtin(local_invocation_index) localIndex : u32,
) {
  let dims = textureDimensions(gbufferPrimary, 0);
  var containsWater = false;
  if (globalId.x < dims.x && globalId.y < dims.y) {
    let gbB = textureLoad(gbufferPrimary, vec2<i32>(globalId.xy), 0).r;
    containsWater = compactGBufferSingleLayerWater(gbB);
  }
  finishWaterTileReduction(localIndex, groupId.xy, containsWater);
}

@compute @workgroup_size(8, 8, 1)
fn water_tile_classify_full(
  @builtin(global_invocation_id) globalId : vec3<u32>,
  @builtin(workgroup_id) groupId : vec3<u32>,
  @builtin(local_invocation_index) localIndex : u32,
) {
  let dims = textureDimensions(gbufferPrimary, 0);
  var containsWater = false;
  if (globalId.x < dims.x && globalId.y < dims.y) {
    let gbA = textureLoad(gbufferPrimary, vec2<i32>(globalId.xy), 0).rg;
    containsWater = fullGBufferSingleLayerWater(gbA);
  }
  finishWaterTileReduction(localIndex, groupId.xy, containsWater);
}
