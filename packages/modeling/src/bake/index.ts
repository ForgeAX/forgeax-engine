import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { enableModelingKernelAutoInit } from '@forgeax/modeling-kernel/wasm/auto';

enableModelingKernelAutoInit();

export {
  type AnalyticOptions,
  type AtlasBleedReport,
  type AtlasGrid,
  atlasBleedReport,
  BAKE_COOK_KIND,
  type BakeCageGroupPlan,
  type BakeCageOptions,
  type BakeCagePlan,
  type BakeCageStrayPart,
  type BakeCookInput,
  type BakeCookSource,
  type BakeCorrespondence,
  type BakeCorrespondOptions,
  type BakeEvalOptions,
  type BakeExecutor,
  type BakeFailure,
  type BakeLowpolyOptions,
  type BakeLowpolyResult,
  type BakeOptions,
  type BakeResult,
  type BakeSettings,
  type BakeSourceOptions,
  type BakeTarget,
  bakeCorrespond,
  bakeCorrespondWithGpu,
  bakeLowpoly,
  bakeLowpolyWithGpu,
  bakeMaps,
  bakeMapsParallel,
  bakeMapsWithGpu,
  bakeSources,
  createBakeCooker,
  type DilateAtlasOptions,
  type DilateAtlasResult,
  dilateAtlas,
  dilateAtlasWithGpu,
  evaluateBakeMaps,
  evaluateBakeMapsWithGpu,
  resolveBakeCages,
} from '../bake';
export { BAKE_CHECKS } from '../bake-checks';
export {
  BAKE_MAP_KINDS,
  BAKE_TILE,
  type BakeRows,
  type BakeSurface,
  bakePhases,
  bakeSurface,
  MATERIAL_ID_PALETTE,
  type PreparedBake,
  tsBakeBackend,
} from '../compute/bake-ts';
export type {
  AnalyticFallback,
  AnalyticMap,
  AnalyticPatch,
  AnalyticVerify,
  BakeAnalyticParams,
  BakeAnalyticReport,
  BakeBounds,
  BakeCage,
  BakeClipCluster,
  BakeDirection,
  BakeGroupReport,
  BakeGroupSettings,
  BakeJobNormals,
  BakeJobParams,
  BakeMapKind,
  BakeMissCluster,
  BakeProvenance,
  BakeSlot,
  BakeStrayCluster,
} from '../compute/job';
export { WorkMeter } from '../compute/job';
export {
  mipChainWithGpu,
  packTextureWithGpuMips,
} from '../compute/texture-webgpu';
export {
  type CarbonFiberOptions,
  type CarPaintOptions,
  type EmissiveOptions,
  type GlassOptions,
  type MetalOptions,
  proceduralMaterials,
  type StandardMaterialOptions,
  type TexturePlacement,
  type TextureReference,
  type TextureSink,
  type TireOptions,
  type WovenClothOptions,
} from '../materials';
export {
  type IdMap,
  type IdMapGroup,
  type IdMapOptions,
  idMap,
} from '../part-groups';
export * from '../surface-kernel';
export {
  coverage,
  type DecalLayer,
  type DecalTextureOptions,
  type DeliveryLayout,
  decalTexture,
  fractalNoise,
  hash2,
  type MipChain,
  type MipChainOptions,
  mipChain,
  normalFromHeight,
  normalTexture,
  packFloat32Texture,
  type Rgba,
  type StudioEnvironmentOptions,
  studioEnvironment,
  type TextureOptions,
  textureFrom,
  valueNoise,
} from '../texture';
export {
  CHANNEL_OPS,
  PATCH_UV_MODES,
  paddingTexels,
  type UvCheckerOptions,
  type UvHeatmapOptions,
  uvCheckerTexture,
  uvHeatmapTexture,
} from '../uv';

/** Descriptor plugin for procedural texture and geometry map baking. */
export function modelingBakePlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.modeling.bake',
      displayName: 'Modeling Bake',
      realm: 'shared',
      dependsOn: ['forgeax.modeling.core'],
      origin: 'engine',
      summary: 'High-to-low map baking, correspondence, cages, and atlas dilation.',
    },
    {
      name: 'modeling-bake',
      apply() {
        enableModelingKernelAutoInit();
      },
    },
  );
}
