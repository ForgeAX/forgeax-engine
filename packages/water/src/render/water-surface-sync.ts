// SI-metric (m, m/s, m^-1) & ForgeaX RH Y-up thin surface sync orchestrator:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterMeshSceneProxy.cpp (GetDynamicMeshElements, lines 488-705)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterMeshComponent.cpp (UpdateWaterMesh, lines 339-612)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterViewExtension.cpp (UpdateGPUBuffers & SetupView, lines 107-367, 637-786)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterZoneActor.cpp (UpdateWaterInfoTexture, lines 641-912)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp (GetConstantSurfaceZ/Depth/Velocity, lines 247-256, 352-358, 546-576)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyCustomComponent.cpp (StaticMesh surface path, lines 75-134)

import { runtimeAssetReference, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { deriveVertexLayoutProjection, meshAttributeWindow } from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import {
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  Camera,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import type {
  CustomSurfaceModelResolveContext,
  KernelSurfaceSubsystemHost,
} from '@forgeax/engine-render/kernel';
import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelCustomMaterialLayoutEntry,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelResourceKey,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMeshInput,
  type KernelStandardPipelineFrame,
  type KernelStandardRenderObjectInput,
  type KernelStandardSubmeshInput,
  kernelErr,
  ok,
  type Result,
  resolveSceneGroup2FragmentSampledTextureCount,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  type AssetHandle,
  type MaterialAsset,
  type MaterialStaticSwitches,
  type MaterialValue,
  type MeshAsset,
  WATER_BODY_DEFAULT_TARGET_WAVE_MASK_DEPTH_M,
} from '@forgeax/engine-types';
import { WATER_MAX_FLOW_VELOCITY_MPS } from '../body-geometry.js';
import { WaterContent } from '../content.js';
import type { Vec3, WaterBodyAsset, WaterBodySnapshot, WaterBodyType } from '../contracts.js';
import { createWaterMaterialAsset, type WaterMaterialKind } from '../material-family.js';
import { transformPoint } from '../mesh-transforms.js';
import {
  isEntityAlive,
  readAssetHandleVersion,
  readAttachedComponentRecord,
  readEntityWorldMatrix,
} from '../scene/ecs-helpers.js';
import { WATER_NORMAL_FIELD_WGSL } from '../shaders/embedded.js';
import type { WaterZoneSnapshot } from '../system.js';
import {
  buildWaterQuadTreeForWindow,
  extractWaterFrustumFromViewProjection,
  traverseWaterQuadTreeForView,
  WATER_DEFAULT_LOD_SCALE,
  WATER_DEFAULT_TESSELLATION_FACTOR,
  WATER_UNBOUNDED_FRUSTUM,
  type WaterBounds3D,
  type WaterFrustum,
  type WaterQuadTree,
  type WaterQuadTreeBuilderBody,
  type WaterTileMesh,
} from '../water-mesh.js';
import {
  type CookedGerstnerWaveSet,
  WATER_BODY_GPU_FLAGS,
  type WaterWaveUploadBody,
} from '../waves.js';
import { extractWaterZoneScaleAndAxes, type WaterZoneViewWindow } from '../zone-view-window.js';
import type { WaterFluidField } from './fluid-kernel-feature.js';
import type { WaterOceanFftOutput } from './ocean-fft-kernel-feature.js';
import {
  type CompiledSingleLayerWaterProgramSet,
  compileSingleLayerWaterProgramSet,
  countSlwSchemaFixedFragmentTextures,
  isSingleLayerWaterMaterialAsset,
  packSingleLayerWaterMaterialParameters,
  type RegisterSingleLayerWaterProgramKeys,
  registerSingleLayerWaterProgramSet,
  SINGLE_LAYER_WATER_KERNEL_QUEUE,
  SINGLE_LAYER_WATER_SURFACE_MODEL,
  type SingleLayerWaterSurfaceModelProvider,
  type SlwVertexFactoryMode,
  WATER_SLW_USER_BINDING_SLOTS,
} from './slw-material-lowering.js';
import type { WaterInfoPublished } from './water-info-kernel-feature.js';
import {
  type CollectedWaterBodyRecord,
  type CollectedWaterZoneRecord,
  type WaterRenderFrameSnapshot,
  WaterRenderWorldCollector,
} from './water-render-world-collector.js';
import {
  hasSlwStorageSupport,
  WATER_EXCLUSION_VOLUME_STRIDE_BYTES,
  WATER_MATERIAL_GROUP1_SLOTS,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  type WaterDrawSurfaceTextures,
  type WaterInfoDescriptorInput,
  type WaterKernelMaterialFramePool,
  type WaterMaterialDrawSliceInput,
  type WaterSimDescriptorInput,
  type WaterSlwOptionalTextureOptions,
} from './wave-material.js';

export const WATER_PROCEDURAL_BAKE_KERNEL_FEATURE = 'kernel.water-procedural-bake' as const;

/**
 * Disjoint derived entity ID range for Water surface draws (>= 0x4000_0000), isolated from
 * ECS entities (< 0x2000_0000), Glyphs (0x2000_0000), and Terrain/Points (0x3000_0000).
 */
export const WATER_DERIVED_ENTITY_BASE = 0x4000_0000;

/**  WaterZoneActor.cpp:771-775: FallbackDepth = 3000.0 cm -> 30.0 m when WaterInfo is absent. */
const DEFAULT_ZONE_GROUND_FALLBACK_DEPTH_M = 30.0;

/** Sentinel WaterBody index for standalone Single-Layer Water MeshRenderer surfaces (no WaterBody). */
const WATER_STANDALONE_BODY_INDEX = 0xffffffff;

const STANDALONE_WATER_ZONE_DESCRIPTOR: WaterInfoDescriptorInput = Object.freeze({
  locationXZ: Object.freeze([0, 0] as const),
  extentXZ: Object.freeze([0, 0] as const),
  heightExtentM: Object.freeze([0, 0] as const),
  groundMinYM: 0,
  hasWaterInfo: false,
});

/** GPUTextureUsage: RENDER_ATTACHMENT (0x10) | TEXTURE_BINDING (0x04) | COPY_DST (0x02) | COPY_SRC (0x01). */
const PROCEDURAL_DETAIL_TEXTURE_USAGE = 0x10 | 0x04 | 0x02 | 0x01;

/** GPUTextureUsage: RENDER_ATTACHMENT (0x10) | TEXTURE_BINDING (0x04) | COPY_DST (0x02). */
const NEUTRAL_WATER_INFO_TEXTURE_USAGE = 0x10 | 0x04 | 0x02;

const DETAIL_TEXTURE_SIZE_PX = 512;
const DETAIL_TEXTURE_MIP_COUNT = 10;
const NOISE_TEXTURE_SIZE_PX = 128;
const NOISE_TEXTURE_MIP_COUNT = 8;
const DEFAULT_NEAR_PLANE_CORNER_DISTANCE_M = 0.25;

const IDENTITY_MATRIX_NUMBERS: readonly number[] = Object.freeze([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);
const IDENTITY_MATRIX_F32 = new Float32Array(IDENTITY_MATRIX_NUMBERS);

const PROCEDURAL_BAKE_FULLSCREEN_VS_WGSL = `
struct WaterProceduralBakeVertexOut {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_water_procedural_bake(@builtin(vertex_index) vertexIndex: u32) -> WaterProceduralBakeVertexOut {
  let clipX = select(-1.0, 3.0, vertexIndex == 1u);
  let clipY = select(-1.0, 3.0, vertexIndex == 2u);
  var output: WaterProceduralBakeVertexOut;
  output.clipPosition = vec4<f32>(clipX, clipY, 0.0, 1.0);
  output.uv = vec2<f32>(clipX * 0.5 + 0.5, 0.5 - clipY * 0.5);
  return output;
}
`;

const CLEAN_NORMAL_FIELD_WGSL = [
  PROCEDURAL_BAKE_FULLSCREEN_VS_WGSL,
  WATER_NORMAL_FIELD_WGSL.replace(/^\s*#define_import_path[^\n]*$/gm, ''),
].join('\n\n');

export interface WaterProceduralTextures {
  readonly tilingNormalHeight: TextureId;
  readonly riverFlowNormal: TextureId;
  readonly foamTiled: TextureId;
  readonly lowResNoise: TextureId;
  readonly neutralWaterInfo: TextureId;
  readonly linearRepeatSampler: SamplerId;
}

export interface WaterProceduralBakeFeatureHandle {
  readonly featureName: string;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  ensureResources(): WaterProceduralTextures | undefined;
  needsBake(): boolean;
  markSubmitted(): void;
  resetForDeviceLoss(): void;
  clear(): void;
  dispose(): void;
}

export interface WaterRegistryLike {
  revision?(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot?(handle: AssetHandle):
    | {
        readonly ok: true;
        readonly value: {
          read<T>(
            handleId: number,
          ): { readonly ok: true; readonly value: T } | { readonly ok: false };
          dispose(): void;
        };
      }
    | { readonly ok: false };
}

export function readWaterRegistryAsset<T>(
  registry: WaterRegistryLike | NonNullable<World['assets']>,
  handle: AssetHandle | number,
): T | undefined {
  const direct = runtimeAssets(registry as object, 'direct-snapshot');
  if (direct !== undefined) {
    const resolved = direct.resolveStoredAsset<T>(Number(handle));
    return resolved.ok ? resolved.value : undefined;
  }
  const snapFn = (registry as WaterRegistryLike).snapshot;
  if (typeof snapFn !== 'function') return undefined;
  const snapshotResult = snapFn.call(registry, handle as AssetHandle);
  if (!snapshotResult.ok) return undefined;
  try {
    const readResult = snapshotResult.value.read<T>(Number(handle));
    return readResult.ok ? readResult.value : undefined;
  } finally {
    snapshotResult.value.dispose();
  }
}

interface ProceduralBakeTargetSpec {
  readonly key: 'tilingNormalHeight' | 'riverFlowNormal' | 'foamTiled' | 'lowResNoise';
  readonly passName: string;
  readonly fragmentEntry: string;
  readonly sizePx: number;
  readonly mipLevelCount: number;
  readonly readsScalarFields: boolean;
}

const PROCEDURAL_SCALAR_PASS_NAME = 'water-bake-scalar-fields' as const;

const PROCEDURAL_BAKE_SPECS: readonly ProceduralBakeTargetSpec[] = Object.freeze([
  {
    key: 'tilingNormalHeight',
    passName: 'water-bake-tiling-normal',
    fragmentEntry: 'fs_water_normal_from_scalar',
    sizePx: DETAIL_TEXTURE_SIZE_PX,
    mipLevelCount: DETAIL_TEXTURE_MIP_COUNT,
    readsScalarFields: true,
  },
  {
    key: 'riverFlowNormal',
    passName: 'water-bake-flow-normal',
    fragmentEntry: 'fs_water_flow_normal_from_scalar',
    sizePx: DETAIL_TEXTURE_SIZE_PX,
    mipLevelCount: DETAIL_TEXTURE_MIP_COUNT,
    readsScalarFields: true,
  },
  {
    key: 'foamTiled',
    passName: 'water-bake-foam-field',
    fragmentEntry: 'fs_water_foam_from_scalar',
    sizePx: DETAIL_TEXTURE_SIZE_PX,
    mipLevelCount: DETAIL_TEXTURE_MIP_COUNT,
    readsScalarFields: true,
  },
  {
    key: 'lowResNoise',
    passName: 'water-bake-low-res-noise',
    fragmentEntry: 'fs_water_low_res_noise',
    sizePx: NOISE_TEXTURE_SIZE_PX,
    mipLevelCount: NOISE_TEXTURE_MIP_COUNT,
    readsScalarFields: false,
  },
]);

function registerProceduralBakeShader(
  assets: KernelAssetApi,
  fragmentEntryPoint: string,
  format: 'rgba8unorm' | 'rgba16float',
  label: string,
): Result<ShaderProgramId, KernelError> {
  return assets.registerShaderProgram({
    code: CLEAN_NORMAL_FIELD_WGSL,
    vertexEntryPoint: 'vs_water_procedural_bake',
    fragmentEntryPoint,
    layoutFamilyId: 0,
    colorFormats: [format],
    colorTargets: [{ format }],
    label,
  });
}

function allocateProceduralBakeTargetResources(
  assets: KernelAssetApi,
  programs: Map<ProceduralBakeTargetSpec['key'], ShaderProgramId>,
): Map<ProceduralBakeTargetSpec['key'], TextureId> | undefined {
  const createdTextures = new Map<ProceduralBakeTargetSpec['key'], TextureId>();
  for (const spec of PROCEDURAL_BAKE_SPECS) {
    const programRes = registerProceduralBakeShader(
      assets,
      spec.fragmentEntry,
      'rgba8unorm',
      `water.procedural.${spec.key}.program`,
    );
    if (!programRes.ok) {
      for (const texId of createdTextures.values()) assets.destroyTexture(texId);
      return undefined;
    }
    programs.set(spec.key, programRes.value);

    const texRes = assets.createTexture({
      width: spec.sizePx,
      height: spec.sizePx,
      mipLevelCount: spec.mipLevelCount,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: PROCEDURAL_DETAIL_TEXTURE_USAGE,
      label: `water.procedural.${spec.key}`,
    });
    if (!texRes.ok) {
      for (const texId of createdTextures.values()) assets.destroyTexture(texId);
      return undefined;
    }
    createdTextures.set(spec.key, texRes.value);
  }
  return createdTextures;
}

function installProceduralBakeTargetPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  spec: ProceduralBakeTargetSpec,
  textureId: TextureId,
  programId: ShaderProgramId,
  scalarFields: KernelGraphTextureHandle,
): Result<void, KernelError> {
  const imported = builder.importTexture(
    `${spec.passName}/target`,
    {
      format: 'rgba8unorm',
      width: spec.sizePx,
      height: spec.sizePx,
      dimension: '2d',
      arrayLayerCount: 1,
      mipLevelCount: spec.mipLevelCount,
    },
    () => textureId,
  );
  if (!imported.ok) return imported;
  let scalarBindingSet: BindingSetId | 0 = 0;
  const attachment = {
    target: imported.value,
    mipLevel: 0,
    arrayLayer: 0,
    loadOp: 'clear' as const,
    storeOp: 'store' as const,
  };
  const rasterAdded = spec.readsScalarFields
    ? builder.addRasterPass(spec.passName, {
        reads: [scalarFields],
        colorAttachments: [attachment],
        prepare: (_frame, frameResources) => {
          const bindings = frameResources.beginBindingSet();
          frameResources.bindTexture(bindings, 0, scalarFields);
          scalarBindingSet = bindings.finish();
        },
        encode: (encoder) => encoder.drawFullscreen(programId, scalarBindingSet),
      })
    : builder.addRasterPass(spec.passName, {
        colorAttachments: [attachment],
        encode: (encoder) => encoder.drawFullscreen(programId, 0),
      });
  if (!rasterAdded.ok) return rasterAdded;
  return builder.addMipGenPass(`${spec.passName}/mips`, imported.value);
}

/**
 * Zero-byte RenderGraph procedural texture generator for Water detail maps
 * (`T_Water_TilingNormal_With_Height_02_Softened`, `RiverFlowmap_Normal`, `T_WaterFlow_01_Foam_Tiled`, `LowResBlurredNoise`).
 */
export function createWaterProceduralBakeFeature(
  assets: KernelAssetApi & KernelOwnedAssetApi,
): Result<WaterProceduralBakeFeatureHandle, KernelError> {
  let boundNativeDevice: unknown = assets.nativeGpuDevice?.();
  let resources: WaterProceduralTextures | undefined;
  let scalarFieldsProgram: ShaderProgramId | undefined;
  const programs = new Map<ProceduralBakeTargetSpec['key'], ShaderProgramId>();
  let pendingBake = false;
  let isDisposed = false;

  const dropHandlesWithoutDestroy = (): void => {
    resources = undefined;
    scalarFieldsProgram = undefined;
    programs.clear();
    pendingBake = false;
  };

  const destroyOwnedResources = (): void => {
    if (resources !== undefined) {
      assets.destroyTexture(resources.tilingNormalHeight);
      assets.destroyTexture(resources.riverFlowNormal);
      assets.destroyTexture(resources.foamTiled);
      assets.destroyTexture(resources.lowResNoise);
      assets.destroyTexture(resources.neutralWaterInfo);
      assets.destroySampler(resources.linearRepeatSampler);
    }
    if (scalarFieldsProgram !== undefined) {
      assets.destroyShaderProgram(scalarFieldsProgram);
    }
    for (const programId of programs.values()) {
      assets.destroyShaderProgram(programId);
    }
    dropHandlesWithoutDestroy();
  };

  const allocateResources = (): WaterProceduralTextures | undefined => {
    if (isDisposed) return undefined;
    const currentDevice = assets.nativeGpuDevice?.();
    if (currentDevice !== boundNativeDevice) {
      dropHandlesWithoutDestroy();
      boundNativeDevice = currentDevice;
    }
    if (
      resources !== undefined &&
      scalarFieldsProgram !== undefined &&
      programs.size === PROCEDURAL_BAKE_SPECS.length
    ) {
      return resources;
    }
    destroyOwnedResources();

    const scalarProgRes = registerProceduralBakeShader(
      assets,
      'fs_water_scalar_fields',
      'rgba16float',
      'water.procedural.scalarFields.program',
    );
    if (!scalarProgRes.ok) return undefined;
    scalarFieldsProgram = scalarProgRes.value;

    const createdTextures = allocateProceduralBakeTargetResources(assets, programs);
    if (createdTextures === undefined) {
      destroyOwnedResources();
      return undefined;
    }

    const neutralRes = assets.createTexture({
      width: 1,
      height: 1,
      mipLevelCount: 1,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: NEUTRAL_WATER_INFO_TEXTURE_USAGE,
      label: 'water.procedural.neutral-water-info-1x1',
    });
    if (!neutralRes.ok) {
      for (const texId of createdTextures.values()) assets.destroyTexture(texId);
      destroyOwnedResources();
      return undefined;
    }

    const samplerRes = assets.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      label: 'water.procedural.linear-repeat-sampler',
    });
    if (!samplerRes.ok) {
      assets.destroyTexture(neutralRes.value);
      for (const texId of createdTextures.values()) assets.destroyTexture(texId);
      destroyOwnedResources();
      return undefined;
    }

    const tilingNormalHeight = createdTextures.get('tilingNormalHeight');
    const riverFlowNormal = createdTextures.get('riverFlowNormal');
    const foamTiled = createdTextures.get('foamTiled');
    const lowResNoise = createdTextures.get('lowResNoise');
    if (
      tilingNormalHeight === undefined ||
      riverFlowNormal === undefined ||
      foamTiled === undefined ||
      lowResNoise === undefined
    ) {
      assets.destroySampler(samplerRes.value);
      assets.destroyTexture(neutralRes.value);
      for (const texId of createdTextures.values()) assets.destroyTexture(texId);
      destroyOwnedResources();
      return undefined;
    }

    resources = Object.freeze({
      tilingNormalHeight,
      riverFlowNormal,
      foamTiled,
      lowResNoise,
      neutralWaterInfo: neutralRes.value,
      linearRepeatSampler: samplerRes.value,
    });
    pendingBake = true;
    return resources;
  };

  const install = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ): Result<void, KernelError> => {
    if (!pendingBake || resources === undefined) return ok(undefined);
    if (scalarFieldsProgram === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        WATER_PROCEDURAL_BAKE_KERNEL_FEATURE,
        'compiled procedural scalar fields shader program',
        PROCEDURAL_SCALAR_PASS_NAME,
      );
    }
    const activeScalarProgram = scalarFieldsProgram;
    const scalarFields = builder.createTexture(PROCEDURAL_SCALAR_PASS_NAME, {
      format: 'rgba16float',
      width: DETAIL_TEXTURE_SIZE_PX,
      height: DETAIL_TEXTURE_SIZE_PX,
      sampleCount: 1,
      mipLevelCount: 1,
    });
    if (!scalarFields.ok) return scalarFields;
    const scalarPassAdded = builder.addRasterPass(PROCEDURAL_SCALAR_PASS_NAME, {
      colorAttachments: [
        {
          target: scalarFields.value,
          mipLevel: 0,
          arrayLayer: 0,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      encode: (encoder) => encoder.drawFullscreen(activeScalarProgram, 0),
    });
    if (!scalarPassAdded.ok) return scalarPassAdded;

    const activeResources = resources;
    for (const spec of PROCEDURAL_BAKE_SPECS) {
      const programId = programs.get(spec.key);
      if (programId === undefined) {
        return kernelErr(
          'kernel-handle-invalid',
          WATER_PROCEDURAL_BAKE_KERNEL_FEATURE,
          'compiled procedural bake shader program',
          spec.key,
        );
      }
      const passRes = installProceduralBakeTargetPass(
        builder,
        spec,
        activeResources[spec.key],
        programId,
        scalarFields.value,
      );
      if (!passRes.ok) return passRes;
    }
    return ok(undefined);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: WATER_PROCEDURAL_BAKE_KERNEL_FEATURE,
    stage: 'before-shadow',
    install,
  };

  return ok({
    featureName: WATER_PROCEDURAL_BAKE_KERNEL_FEATURE,
    feature,
    ensureResources: allocateResources,
    needsBake: () => pendingBake,
    markSubmitted: () => {
      pendingBake = false;
    },
    resetForDeviceLoss: () => {
      dropHandlesWithoutDestroy();
      boundNativeDevice = assets.nativeGpuDevice?.();
    },
    clear: () => {
      // Retain once-per-device immutable procedural detail textures across scene clear()
      // so scene reloads do not stall or re-compile 4 fullscreen mipgen passes every switch.
    },
    dispose: () => {
      if (isDisposed) return;
      isDisposed = true;
      destroyOwnedResources();
    },
  });
}

export interface WaterResolvedZoneFrameRecord {
  readonly guid: string;
  readonly zoneSliceIndex: number;
  readonly snapshot: WaterZoneSnapshot;
  readonly window: WaterZoneViewWindow;
  readonly descriptor: WaterInfoDescriptorInput;
  readonly waterInfoTextureId: TextureId | undefined;
  readonly waterInfoWidthPx: number;
  readonly waterInfoHeightPx: number;
  readonly zoneRotationQuat: readonly [number, number, number, number] | undefined;
}

export interface WaterResolvedBodyFrameRecord {
  readonly guid: string;
  readonly entityHandle: EntityHandle | undefined;
  readonly snapshot: WaterBodySnapshot;
  readonly asset: WaterBodyAsset;
  readonly bodyRenderIndex: number;
  readonly zoneGuid: string | undefined;
  readonly zoneSliceIndex: number;
  readonly waveSet: CookedGerstnerWaveSet | undefined;
  readonly maxWaveHeightM: number;
  readonly constantSurfaceYM: number;
  readonly constantDepthM: number;
  readonly worldBoundsM: WaterBounds3D;
  readonly rendered: boolean;
}

export interface WaterPrimaryCameraExtraction {
  readonly cameraPositionM: Vec3;
  readonly viewProjectionMatrix: Float32Array | undefined;
  readonly nearPlaneCornerDistanceM: number;
  readonly postProcessEnabled: boolean;
}

export interface WaterSurfaceSyncAdapter {
  readonly host: KernelSurfaceSubsystemHost;
  readonly framePool: WaterKernelMaterialFramePool;
  readonly slwProvider: SingleLayerWaterSurfaceModelProvider;
  enableProceduralBake(): Result<WaterProceduralBakeFeatureHandle, KernelError>;
  publishedWaterInfo(zoneGuid: string): WaterInfoPublished | undefined;
  publishedFluidField(bodyGuid: string): WaterFluidField | undefined;
  publishedOceanField(): WaterOceanFftOutput | undefined;
}

interface CachedZoneQuadTreeEntry {
  readonly signature: string;
  readonly quadTree: WaterQuadTree;
}

interface CachedCompiledSlwMaterialEntry {
  readonly baseMaterialKey: string;
  readonly programs: CompiledSingleLayerWaterProgramSet;
  readonly programKeys: RegisterSingleLayerWaterProgramKeys;
  readonly storedValues: Readonly<Record<string, MaterialValue | null | undefined>> | undefined;
}

interface CachedDynamicGpuMeshSegment {
  readonly meshKey: string;
  readonly submeshCount: number;
}

interface CachedDynamicGpuMeshEntry {
  readonly segments: readonly CachedDynamicGpuMeshSegment[];
  readonly signature: string;
}

interface PlannedSurfaceDraw {
  readonly drawKey: string;
  readonly drawSlice: WaterMaterialDrawSliceInput;
  readonly zoneSliceIndex: number;
  readonly zoneGuid: string | undefined;
  readonly representativeBodyGuid: string | undefined;
  readonly fluidBodyGuid: string | undefined;
  readonly materialGuid: string;
  readonly presetKind: WaterMaterialKind;
  readonly vertexMode: SlwVertexFactoryMode;
  readonly meshKey: KernelResourceKey;
  readonly submeshIndex: number;
  readonly worldMatrix: Float32Array;
  readonly instanceCount: number | undefined;
  readonly frustumCulled: boolean;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly entityOverrideTarget: EntityHandle | undefined;
}

const scratchWorldMat4 = mat4.create();
const scratchViewMat4 = mat4.create();
const scratchProjMat4 = mat4.create();
const scratchViewProjMat4 = mat4.create();

function entityHasStandardMeshDraw(world: World, entity: EntityHandle): boolean {
  return (
    readAttachedComponentRecord(world, entity, MeshFilter) !== undefined &&
    readAttachedComponentRecord(world, entity, MeshRenderer) !== undefined
  );
}

/** Exact affine AABB projection (ForgeaX FBox::TransformBy center + abs-basis extent). */
/**
 * Packs a `MeshAsset` into the 12-float interleaved kernel vertex layout (`pos3 + norm3 + uv2 + tan4`),
 * encoding linear vertex colors (`River` polar flow speed & angle) as `tangent = [r, g, b, 3.0 + a]`
 * so `slw-material-lowering.ts` (`has_vcolor`) unpacks `waterVertexFlowXZ` 1:1 without split streams.
 */
function packInterleaved12FloatVertices(
  count: number,
  readPos: (index: number, dst: Float32Array, dstOffset: number) => void,
  readNorm: ((index: number, dst: Float32Array, dstOffset: number) => boolean) | undefined,
  readUv: ((index: number, dst: Float32Array, dstOffset: number) => void) | undefined,
  readCol: ((index: number, dst: Float32Array, dstOffset: number) => boolean) | undefined,
  readTan: ((index: number, dst: Float32Array, dstOffset: number) => boolean) | undefined,
): Float32Array {
  const vertices = new Float32Array(count * 12);
  for (let index = 0; index < count; index++) {
    const dst = index * 12;
    readPos(index, vertices, dst);
    if (!readNorm?.(index, vertices, dst + 3)) {
      vertices[dst + 3] = 0;
      vertices[dst + 4] = 1;
      vertices[dst + 5] = 0;
    }
    readUv?.(index, vertices, dst + 6);
    if (!readCol?.(index, vertices, dst + 8) && !readTan?.(index, vertices, dst + 8)) {
      vertices[dst + 8] = 1;
      vertices[dst + 9] = 0;
      vertices[dst + 10] = 0;
      vertices[dst + 11] = 1;
    }
  }
  return vertices;
}

function readF32(arr: ArrayLike<number>, index: number, fallback: number): number {
  return arr[index] ?? fallback;
}

function readF64(arr: Float64Array, index: number, fallback: number): number {
  return arr[index] ?? fallback;
}

function packInterleavedMeshVertices(asset: MeshAsset): Float32Array {
  const projection = deriveVertexLayoutProjection(asset.attributes);
  const strideFloats = Math.max(1, Math.trunc(projection.arrayStride / 4));
  const count = Math.floor(asset.vertices.length / strideFloats);
  const findFloatOffset = (loc: number): number | undefined => {
    const attr = projection.attributes.find((entry) => entry.shaderLocation === loc);
    return attr !== undefined ? Math.trunc(attr.offset / 4) : undefined;
  };
  const posOff = findFloatOffset(0);
  if (posOff === undefined || count <= 0) return asset.vertices;

  const normOff = findFloatOffset(1);
  const uvOff = findFloatOffset(2);
  const tanOff = findFloatOffset(3);
  const colOff = findFloatOffset(4);
  const src = asset.vertices;
  return packInterleaved12FloatVertices(
    count,
    (i, out, d) => {
      const b = i * strideFloats + posOff;
      out[d] = readF32(src, b, 0);
      out[d + 1] = readF32(src, b + 1, 0);
      out[d + 2] = readF32(src, b + 2, 0);
    },
    normOff !== undefined
      ? (i, out, d) => {
          const b = i * strideFloats + normOff;
          out[d] = readF32(src, b, 0);
          out[d + 1] = readF32(src, b + 1, 1);
          out[d + 2] = readF32(src, b + 2, 0);
          return true;
        }
      : undefined,
    uvOff !== undefined
      ? (i, out, d) => {
          const b = i * strideFloats + uvOff;
          out[d] = readF32(src, b, 0);
          out[d + 1] = readF32(src, b + 1, 0);
        }
      : undefined,
    colOff !== undefined
      ? (i, out, d) => {
          const b = i * strideFloats + colOff;
          out[d] = readF32(src, b, 1);
          out[d + 1] = readF32(src, b + 1, 1);
          out[d + 2] = readF32(src, b + 2, 1);
          out[d + 3] = 3.0 + Math.max(0, Math.min(1, readF32(src, b + 3, 1)));
          return true;
        }
      : undefined,
    tanOff !== undefined
      ? (i, out, d) => {
          const b = i * strideFloats + tanOff;
          out[d] = readF32(src, b, 1);
          out[d + 1] = readF32(src, b + 1, 0);
          out[d + 2] = readF32(src, b + 2, 0);
          out[d + 3] = readF32(src, b + 3, 1);
          return true;
        }
      : undefined,
  );
}

function packStaticStreamMeshVertices(asset: MeshAsset): Float32Array {
  const posWin = meshAttributeWindow(asset, 'position');
  if (posWin === undefined || posWin.count <= 0 || posWin.components < 3) {
    return asset.vertices;
  }
  const normWin = meshAttributeWindow(asset, 'normal');
  const uvWin = meshAttributeWindow(asset, 'uv');
  const tanWin = meshAttributeWindow(asset, 'tangent');
  const colWin = meshAttributeWindow(asset, 'color');
  return packInterleaved12FloatVertices(
    posWin.count,
    (i, out, d) => {
      const b = posWin.offset + i * posWin.stride;
      out[d] = readF32(posWin.data, b, 0);
      out[d + 1] = readF32(posWin.data, b + 1, 0);
      out[d + 2] = readF32(posWin.data, b + 2, 0);
    },
    normWin !== undefined && normWin.components >= 3
      ? (i, out, d) => {
          if (i >= normWin.count) return false;
          const b = normWin.offset + i * normWin.stride;
          out[d] = readF32(normWin.data, b, 0);
          out[d + 1] = readF32(normWin.data, b + 1, 1);
          out[d + 2] = readF32(normWin.data, b + 2, 0);
          return true;
        }
      : undefined,
    uvWin !== undefined && uvWin.components >= 2
      ? (i, out, d) => {
          if (i >= uvWin.count) return;
          const b = uvWin.offset + i * uvWin.stride;
          out[d] = readF32(uvWin.data, b, 0);
          out[d + 1] = readF32(uvWin.data, b + 1, 0);
        }
      : undefined,
    colWin !== undefined && colWin.components >= 3
      ? (i, out, d) => {
          if (i >= colWin.count) return false;
          const b = colWin.offset + i * colWin.stride;
          const a = colWin.components >= 4 ? readF32(colWin.data, b + 3, 1) : 1;
          out[d] = readF32(colWin.data, b, 1);
          out[d + 1] = readF32(colWin.data, b + 1, 1);
          out[d + 2] = readF32(colWin.data, b + 2, 1);
          out[d + 3] = 3.0 + Math.max(0, Math.min(1, a));
          return true;
        }
      : undefined,
    tanWin !== undefined && tanWin.components >= 4
      ? (i, out, d) => {
          if (i >= tanWin.count) return false;
          const b = tanWin.offset + i * tanWin.stride;
          out[d] = readF32(tanWin.data, b, 1);
          out[d + 1] = readF32(tanWin.data, b + 1, 0);
          out[d + 2] = readF32(tanWin.data, b + 2, 0);
          out[d + 3] = readF32(tanWin.data, b + 3, 1);
          return true;
        }
      : undefined,
  );
}

function packSeparateAttributeMeshVertices(asset: MeshAsset): Float32Array {
  const pos =
    asset.attributes.position instanceof Float32Array ? asset.attributes.position : undefined;
  if (pos === undefined || pos.length < 3) return asset.vertices;

  const norm =
    asset.attributes.normal instanceof Float32Array ? asset.attributes.normal : undefined;
  const uv = asset.attributes.uv instanceof Float32Array ? asset.attributes.uv : undefined;
  const tan =
    asset.attributes.tangent instanceof Float32Array ? asset.attributes.tangent : undefined;
  const col = asset.attributes.color instanceof Float32Array ? asset.attributes.color : undefined;
  return packInterleaved12FloatVertices(
    Math.floor(pos.length / 3),
    (i, out, d) => {
      const b = i * 3;
      out[d] = readF32(pos, b, 0);
      out[d + 1] = readF32(pos, b + 1, 0);
      out[d + 2] = readF32(pos, b + 2, 0);
    },
    norm !== undefined
      ? (i, out, d) => {
          const b = i * 3;
          if (b + 2 >= norm.length) return false;
          out[d] = readF32(norm, b, 0);
          out[d + 1] = readF32(norm, b + 1, 1);
          out[d + 2] = readF32(norm, b + 2, 0);
          return true;
        }
      : undefined,
    uv !== undefined
      ? (i, out, d) => {
          const b = i * 2;
          if (b + 1 >= uv.length) return;
          out[d] = readF32(uv, b, 0);
          out[d + 1] = readF32(uv, b + 1, 0);
        }
      : undefined,
    col !== undefined
      ? (i, out, d) => {
          const b = i * 4;
          if (b + 3 >= col.length) return false;
          out[d] = readF32(col, b, 1);
          out[d + 1] = readF32(col, b + 1, 1);
          out[d + 2] = readF32(col, b + 2, 1);
          out[d + 3] = 3.0 + Math.max(0, Math.min(1, readF32(col, b + 3, 1)));
          return true;
        }
      : undefined,
    tan !== undefined
      ? (i, out, d) => {
          const b = i * 4;
          if (b + 3 >= tan.length) return false;
          out[d] = readF32(tan, b, 1);
          out[d + 1] = readF32(tan, b + 1, 0);
          out[d + 2] = readF32(tan, b + 2, 0);
          out[d + 3] = readF32(tan, b + 3, 1);
          return true;
        }
      : undefined,
  );
}

function resolveMeshAssetBounds(
  aabb: MeshAsset['aabb'],
  overrideBounds: WaterBounds3D | undefined,
): { readonly boundsMin: Vec3; readonly boundsMax: Vec3 } {
  const hasAabb = aabb !== undefined && aabb.length >= 6;
  const fallbackMin: Vec3 = hasAabb ? [aabb[0] ?? -1, aabb[1] ?? -1, aabb[2] ?? -1] : [-1, -1, -1];
  const fallbackMax: Vec3 = hasAabb ? [aabb[3] ?? 1, aabb[4] ?? 1, aabb[5] ?? 1] : [1, 1, 1];
  return {
    boundsMin: overrideBounds?.minM ?? fallbackMin,
    boundsMax: overrideBounds?.maxM ?? fallbackMax,
  };
}

function buildKernelMeshInputFromAsset(
  key: KernelResourceKey,
  asset: MeshAsset,
  overrideBounds?: WaterBounds3D,
): KernelStandardMeshInput {
  let vertices: Float32Array = asset.vertices;
  if (asset.attributeStorage === 'interleaved' && asset.vertices.length > 0) {
    vertices = packInterleavedMeshVertices(asset);
  } else if (asset.attributeStorage === 'static-streams' && asset.vertices.length > 0) {
    vertices = packStaticStreamMeshVertices(asset);
  } else {
    vertices = packSeparateAttributeMeshVertices(asset);
  }

  let submeshes: KernelStandardSubmeshInput[] | undefined;
  if (asset.submeshes !== undefined && asset.submeshes.length > 0) {
    const isIndexed = asset.indices !== undefined && asset.indices.length > 0;
    submeshes = asset.submeshes.map((sub) =>
      isIndexed
        ? { firstIndex: sub.indexOffset, indexCount: sub.indexCount, baseVertex: 0 }
        : { firstVertex: sub.indexOffset, vertexCount: sub.indexCount },
    );
  }

  const { boundsMin, boundsMax } = resolveMeshAssetBounds(asset.aabb, overrideBounds);

  return {
    key,
    vertices,
    ...(asset.indices !== undefined ? { indices: asset.indices } : {}),
    ...(submeshes !== undefined ? { submeshes } : {}),
    boundsMin,
    boundsMax,
  };
}

function extractTextureGuidFromMaterialValue(
  value: MaterialValue | null | undefined,
): string | number | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && value > 0) return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as { readonly texture?: unknown; readonly guid?: unknown };
    if (typeof rec.texture === 'string' && rec.texture.length > 0) return rec.texture;
    if (typeof rec.texture === 'number' && rec.texture > 0) return rec.texture;
    if (typeof rec.guid === 'string' && rec.guid.length > 0) return rec.guid;
  }
  return undefined;
}

const FLUID_BUCKET_MATERIAL_SEPARATOR = '\0fluid:';

function encodeQuadTreeBucketMaterialKey(
  materialGuid: string | undefined,
  fluidBodyGuid: string | undefined,
): string | undefined {
  if (materialGuid === undefined || fluidBodyGuid === undefined) return materialGuid;
  return `${materialGuid}${FLUID_BUCKET_MATERIAL_SEPARATOR}${fluidBodyGuid}`;
}

function decodeQuadTreeBucketMaterialKey(encodedKey: string): {
  readonly materialGuid: string;
  readonly fluidBodyGuid: string | undefined;
} {
  const sepIdx = encodedKey.indexOf(FLUID_BUCKET_MATERIAL_SEPARATOR);
  if (sepIdx < 0) {
    return { materialGuid: encodedKey, fluidBodyGuid: undefined };
  }
  return {
    materialGuid: encodedKey.slice(0, sepIdx),
    fluidBodyGuid: encodedKey.slice(sepIdx + FLUID_BUCKET_MATERIAL_SEPARATOR.length),
  };
}

function inferPresetKind(
  materialGuid: string,
  body: CollectedWaterBodyRecord | undefined,
  containsFarMesh: boolean,
  riverToLakeGuids?: ReadonlySet<string>,
  riverToOceanGuids?: ReadonlySet<string>,
): WaterMaterialKind {
  if (containsFarMesh || materialGuid === WaterContent.materials['far-mesh']) {
    return 'far-mesh';
  }
  if (
    materialGuid === body?.asset.riverToLakeTransitionMaterialGuid ||
    materialGuid === WaterContent.materials['river-to-lake-transition'] ||
    riverToLakeGuids?.has(materialGuid) === true
  ) {
    return 'river-to-lake-transition';
  }
  if (
    materialGuid === body?.asset.riverToOceanTransitionMaterialGuid ||
    materialGuid === WaterContent.materials['river-to-ocean-transition'] ||
    riverToOceanGuids?.has(materialGuid) === true
  ) {
    return 'river-to-ocean-transition';
  }
  const bodyType: WaterBodyType = body?.asset.type ?? 'ocean';
  return bodyType;
}

/**
 * Extracts active primary camera view-projection matrix, near-plane corner distance, and post-process toggle
 * from the ECS World (`WaterSubsystem.cpp:820-835` & `WaterMeshSceneProxy.cpp:528`).
 */
function invertAffineWorldMatrix16(m: readonly number[]): Float64Array | undefined {
  if (m.length < 16) return undefined;
  const m00 = Number(m[0] ?? 0);
  const m01 = Number(m[1] ?? 0);
  const m02 = Number(m[2] ?? 0);
  const m10 = Number(m[4] ?? 0);
  const m11 = Number(m[5] ?? 0);
  const m12 = Number(m[6] ?? 0);
  const m20 = Number(m[8] ?? 0);
  const m21 = Number(m[9] ?? 0);
  const m22 = Number(m[10] ?? 0);
  const tx = Number(m[12] ?? 0);
  const ty = Number(m[13] ?? 0);
  const tz = Number(m[14] ?? 0);

  const c00 = m11 * m22 - m12 * m21;
  const c01 = m02 * m21 - m01 * m22;
  const c02 = m01 * m12 - m02 * m11;
  const det = m00 * c00 + m10 * c01 + m20 * c02;
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
    return undefined;
  }
  const invDet = 1.0 / det;
  const r00 = c00 * invDet;
  const r01 = c01 * invDet;
  const r02 = c02 * invDet;
  const r10 = (m12 * m20 - m10 * m22) * invDet;
  const r11 = (m00 * m22 - m02 * m20) * invDet;
  const r12 = (m02 * m10 - m00 * m12) * invDet;
  const r20 = (m10 * m21 - m11 * m20) * invDet;
  const r21 = (m01 * m20 - m00 * m21) * invDet;
  const r22 = (m00 * m11 - m01 * m10) * invDet;

  const out = new Float64Array(16);
  out[0] = r00;
  out[1] = r01;
  out[2] = r02;
  out[4] = r10;
  out[5] = r11;
  out[6] = r12;
  out[8] = r20;
  out[9] = r21;
  out[10] = r22;
  out[12] = -(r00 * tx + r10 * ty + r20 * tz);
  out[13] = -(r01 * tx + r11 * ty + r21 * tz);
  out[14] = -(r02 * tx + r12 * ty + r22 * tz);
  out[15] = 1.0;
  return out;
}

/**
 * Packs 64B `WaterExclusionVolumeGpu` rows (`@group(1) @binding(8)` in `water-waves.wgsl:98-103, 318-341`):
 * - Entries `[0..maxBodyIndex]` hold per-body `(obbStart, obbCount, 0, 0)` as `u32` words in `row0`;
 * - Entries `[obbStart .. obbStart + obbCount)` hold 3x4 affine world-to-normalized-local-OBB rows
 *   `row0..row2` such that `|dot(row_k, vec4(worldPos, 1.0))| <= 1.0` iff `worldPos` lies inside the OBB
 *   (`WaterBodyExclusionVolume.cpp:62-82` & `WaterBodyComponent.cpp:387-415`).
 */
function packExclusionVolumeObb(
  vol: WaterResolvedBodyFrameRecord['snapshot']['exclusionVolumes'][number],
): Float32Array | undefined {
  const hx = Number(vol.halfExtentsM[0] ?? 0);
  const hy = Number(vol.halfExtentsM[1] ?? 0);
  const hz = Number(vol.halfExtentsM[2] ?? 0);
  if (!(hx > 1e-6 && hy > 1e-6 && hz > 1e-6)) return undefined;
  const inv = invertAffineWorldMatrix16(vol.worldMatrixM);
  if (inv === undefined) return undefined;
  const cx = Number(vol.centerM[0] ?? 0);
  const cy = Number(vol.centerM[1] ?? 0);
  const cz = Number(vol.centerM[2] ?? 0);
  const obb = new Float32Array(16);
  obb[0] = readF64(inv, 0, 0) / hx;
  obb[1] = readF64(inv, 4, 0) / hx;
  obb[2] = readF64(inv, 8, 0) / hx;
  obb[3] = (readF64(inv, 12, 0) - cx) / hx;

  obb[4] = readF64(inv, 1, 0) / hy;
  obb[5] = readF64(inv, 5, 0) / hy;
  obb[6] = readF64(inv, 9, 0) / hy;
  obb[7] = (readF64(inv, 13, 0) - cy) / hy;

  obb[8] = readF64(inv, 2, 0) / hz;
  obb[9] = readF64(inv, 6, 0) / hz;
  obb[10] = readF64(inv, 10, 0) / hz;
  obb[11] = (readF64(inv, 14, 0) - cz) / hz;
  return obb;
}

function buildGpuExclusionVolumeBytes(
  resolvedBodies: readonly WaterResolvedBodyFrameRecord[],
): Uint8Array {
  let maxBodyIndex = 0;
  for (const body of resolvedBodies) {
    if (body.bodyRenderIndex > maxBodyIndex) {
      maxBodyIndex = body.bodyRenderIndex;
    }
  }
  const headerEntries = maxBodyIndex + 1;
  const packedObbs: Float32Array[] = [];
  const bodySpans: {
    readonly bodyIndex: number;
    readonly start: number;
    readonly count: number;
  }[] = [];

  for (const body of resolvedBodies) {
    const exclusions = body.snapshot.exclusionVolumes;
    if (exclusions.length === 0 || body.bodyRenderIndex <= 0) continue;
    const start = headerEntries + packedObbs.length;
    let count = 0;
    for (const vol of exclusions) {
      const obb = packExclusionVolumeObb(vol);
      if (obb === undefined) continue;
      packedObbs.push(obb);
      count += 1;
    }
    if (count > 0) {
      bodySpans.push({ bodyIndex: body.bodyRenderIndex, start, count });
    }
  }

  const totalEntries = Math.max(1, headerEntries + packedObbs.length);
  const bytes = new Uint8Array(totalEntries * WATER_EXCLUSION_VOLUME_STRIDE_BYTES);
  if (packedObbs.length === 0) {
    return bytes;
  }
  const u32View = new Uint32Array(bytes.buffer);
  const f32View = new Float32Array(bytes.buffer);
  for (const span of bodySpans) {
    const base = span.bodyIndex * 16;
    u32View[base + 0] = span.start >>> 0;
    u32View[base + 1] = span.count >>> 0;
  }
  for (let idx = 0; idx < packedObbs.length; idx++) {
    const obb = packedObbs[idx];
    if (obb !== undefined) {
      f32View.set(obb, (headerEntries + idx) * 16);
    }
  }
  return bytes;
}

interface PrimaryCameraScalars {
  readonly fovYRad: number;
  readonly aspect: number;
  readonly nearM: number;
  readonly farM: number;
  readonly isOrtho: boolean;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly top: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly postProcessEnabled: boolean;
}

function readFinitePositive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function readFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readValidFovRad(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < Math.PI
    ? value
    : undefined;
}

function readPrimaryCameraScalarsFast(
  reader: World[typeof worldRead],
  entity: EntityHandle,
  camComponent: typeof Camera,
  fallbackAspect: number,
): PrimaryCameraScalars {
  const fovYRad = readValidFovRad(reader.getFieldValue(entity, camComponent, 'fov')) ?? Math.PI / 3;
  const aspect = readFinitePositive(
    reader.getFieldValue(entity, camComponent, 'aspect'),
    fallbackAspect,
  );
  const nearM = readFinitePositive(reader.getFieldValue(entity, camComponent, 'near'), 0.1);
  const rawFar = reader.getFieldValue(entity, camComponent, 'far');
  const farM = typeof rawFar === 'number' && rawFar > nearM ? rawFar : 10000;
  const isOrtho =
    reader.getFieldValue(entity, camComponent, 'projection') === CAMERA_PROJECTION_ORTHOGRAPHIC;
  const left = readFiniteNumber(reader.getFieldValue(entity, camComponent, 'left'), -1);
  const rawRight = reader.getFieldValue(entity, camComponent, 'right');
  const right =
    typeof rawRight === 'number' && Number.isFinite(rawRight) && rawRight > left
      ? rawRight
      : left + 2;
  const bottom = readFiniteNumber(reader.getFieldValue(entity, camComponent, 'bottom'), -1);
  const rawTop = reader.getFieldValue(entity, camComponent, 'top');
  const top =
    typeof rawTop === 'number' && Number.isFinite(rawTop) && rawTop > bottom ? rawTop : bottom + 2;
  const offsetX = readFiniteNumber(
    reader.getArrayElement(entity, camComponent, 'projectionOffset', 0),
    0,
  );
  const offsetY = readFiniteNumber(
    reader.getArrayElement(entity, camComponent, 'projectionOffset', 1),
    0,
  );
  const postProcessEnabled = reader.getFieldValue(entity, camComponent, 'postProcessing') !== 0;
  return {
    fovYRad,
    aspect,
    nearM,
    farM,
    isOrtho,
    left,
    right,
    bottom,
    top,
    offsetX,
    offsetY,
    postProcessEnabled,
  };
}

function readPrimaryCameraScalarsFallback(
  rec: Record<string, unknown>,
  fallbackAspect: number,
): PrimaryCameraScalars {
  // ForgeaX Camera.fov is authored in radians (packages/render/src/components/camera.ts:643).
  const fovYRad = readValidFovRad(rec.fovYRadians) ?? readValidFovRad(rec.fov) ?? Math.PI / 3;
  const aspect = readFinitePositive(rec.aspect, fallbackAspect);
  const nearM = readFinitePositive(rec.near, 0.1);
  const farM = typeof rec.far === 'number' && rec.far > nearM ? rec.far : 10000;
  const isOrtho =
    rec.projection === CAMERA_PROJECTION_ORTHOGRAPHIC || rec.projection === 'orthographic';
  const left = readFiniteNumber(rec.left, -1);
  const right =
    typeof rec.right === 'number' && Number.isFinite(rec.right) && rec.right > left
      ? rec.right
      : left + 2;
  const bottom = readFiniteNumber(rec.bottom, -1);
  const top =
    typeof rec.top === 'number' && Number.isFinite(rec.top) && rec.top > bottom
      ? rec.top
      : bottom + 2;
  const projOffset = rec.projectionOffset as ArrayLike<number> | undefined;
  const offsetX = readFiniteNumber(Number(projOffset?.[0] ?? 0), 0);
  const offsetY = readFiniteNumber(Number(projOffset?.[1] ?? 0), 0);
  const postProcRec = rec.postProcessing as { readonly enabled?: boolean } | boolean | undefined;
  const postProcessEnabled =
    postProcRec === false
      ? false
      : typeof postProcRec === 'object'
        ? postProcRec?.enabled !== false
        : true;
  return {
    fovYRad,
    aspect,
    nearM,
    farM,
    isOrtho,
    left,
    right,
    bottom,
    top,
    offsetX,
    offsetY,
    postProcessEnabled,
  };
}

function selectPrimaryWaterCameraRow(
  world: World,
  camComponent: typeof Camera,
  fallbackAspect: number,
):
  | {
      readonly entity: EntityHandle;
      readonly scalars: PrimaryCameraScalars;
    }
  | undefined {
  const query = world.query({ read: [camComponent] });
  if (!query.ok) return undefined;

  const reader = (world as unknown as { readonly [worldRead]?: World[typeof worldRead] })[
    worldRead
  ];
  const useFastRead = reader !== undefined && camComponent === Camera;

  let bestEntity: EntityHandle | undefined;
  let bestCamData: Record<string, unknown> | undefined;
  let bestIsDisplay = false;
  let bestPriority = Number.NEGATIVE_INFINITY;
  query.value.forEach((row) => {
    let isDisplay: boolean;
    let priority: number;
    let rec: Record<string, unknown> | undefined;
    if (useFastRead) {
      if (reader.getFieldValue(row.entity, camComponent, 'enabled') === 0) return;
      const target = reader.getFieldValue(row.entity, camComponent, 'target');
      isDisplay = !(typeof target === 'number' && target !== 0);
      priority = reader.getFieldValue(row.entity, camComponent, 'priority') ?? 0;
    } else {
      rec = row.get(camComponent) as unknown as Record<string, unknown>;
      if (rec.enabled === false) return;
      isDisplay = !(typeof rec.target === 'number' && rec.target !== 0);
      priority = typeof rec.priority === 'number' ? rec.priority : 0;
    }
    if (
      bestEntity === undefined ||
      (isDisplay && !bestIsDisplay) ||
      (isDisplay === bestIsDisplay && priority > bestPriority)
    ) {
      bestEntity = row.entity;
      bestCamData = rec;
      bestIsDisplay = isDisplay;
      bestPriority = priority;
    }
  });

  if (bestEntity === undefined || (!useFastRead && bestCamData === undefined)) {
    return undefined;
  }
  const scalars = useFastRead
    ? readPrimaryCameraScalarsFast(reader, bestEntity, camComponent, fallbackAspect)
    : readPrimaryCameraScalarsFallback(bestCamData as Record<string, unknown>, fallbackAspect);
  return { entity: bestEntity, scalars };
}

function computePrimaryCameraViewProjection(
  worldMat: readonly number[],
  scalars: PrimaryCameraScalars,
): Float32Array | undefined {
  if (invertAffineWorldMatrix16(worldMat) === undefined) return undefined;
  for (let i = 0; i < 16; i++) {
    scratchWorldMat4[i] = worldMat[i] ?? 0;
  }
  mat4.invert(scratchViewMat4, scratchWorldMat4);
  if (scalars.isOrtho) {
    mat4.orthographicReverseZ(
      scratchProjMat4,
      scalars.left,
      scalars.right,
      scalars.top,
      scalars.bottom,
      scalars.nearM,
      Number.isFinite(scalars.farM) ? scalars.farM : scalars.nearM + 10000,
    );
  } else {
    mat4.perspectiveReverseZ(
      scratchProjMat4,
      scalars.fovYRad,
      scalars.aspect,
      scalars.nearM,
      scalars.farM,
    );
  }
  if (scalars.offsetX !== 0 || scalars.offsetY !== 0) {
    for (let col = 0; col < 16; col += 4) {
      const w = readF32(scratchProjMat4, col + 3, 0);
      scratchProjMat4[col] = readF32(scratchProjMat4, col, 0) + scalars.offsetX * w;
      scratchProjMat4[col + 1] = readF32(scratchProjMat4, col + 1, 0) + scalars.offsetY * w;
    }
  }
  mat4.multiply(scratchViewProjMat4, scratchProjMat4, scratchViewMat4);
  return new Float32Array(scratchViewProjMat4);
}

export function extractPrimaryWaterCamera(
  world: World,
  fallbackPositionM: Vec3,
  fallbackAspect?: number,
): WaterPrimaryCameraExtraction {
  const resolvedFallbackAspect = readFinitePositive(fallbackAspect, 16 / 9);
  const camComponent = (world.components.resolve('Camera') as typeof Camera | undefined) ?? Camera;
  const selected = selectPrimaryWaterCameraRow(world, camComponent, resolvedFallbackAspect);
  if (selected === undefined) {
    return {
      cameraPositionM: fallbackPositionM,
      viewProjectionMatrix: undefined,
      nearPlaneCornerDistanceM: DEFAULT_NEAR_PLANE_CORNER_DISTANCE_M,
      postProcessEnabled: true,
    };
  }

  const { entity: bestEntity, scalars } = selected;
  const worldMat = readEntityWorldMatrix(world, bestEntity);
  const camPos: Vec3 = [
    Number(worldMat[12] ?? fallbackPositionM[0]),
    Number(worldMat[13] ?? fallbackPositionM[1]),
    Number(worldMat[14] ?? fallbackPositionM[2]),
  ];

  const nearCornerDistM = scalars.isOrtho
    ? Math.hypot(
        Math.max(Math.abs(scalars.left), Math.abs(scalars.right)),
        Math.max(Math.abs(scalars.bottom), Math.abs(scalars.top)),
      )
    : (() => {
        const nearHalfHeightM = scalars.nearM * Math.tan(scalars.fovYRad * 0.5);
        const nearHalfWidthM = nearHalfHeightM * scalars.aspect;
        return Math.hypot(nearHalfWidthM, nearHalfHeightM);
      })();

  return {
    cameraPositionM: camPos,
    viewProjectionMatrix: computePrimaryCameraViewProjection(worldMat, scalars),
    nearPlaneCornerDistanceM: nearCornerDistM,
    postProcessEnabled: scalars.postProcessEnabled,
  };
}

/**
 * Thin `WaterMesh proxy` + `Water view orchestrator` surface orchestrator:
 * - Zero unembedded WGSL file imports, zero `world.assets` mutations, zero per-tile CPU polygon clipping;
 * - Batches `Ocean`, `Lake`, `River`, and `FarMesh` tiles across bodies per Zone into 32B `(Material, Density)` instanced draws;
 * - Routes `Custom` (`Transition`) and explicit `StaticMesh` bodies through the non-QuadTree static mesh draw path;
 * - Tracks and frees dynamic GPU meshes and material instances across body unmounts, scene `clear()`, and GPU Device Lost.
 */
function hasStandaloneFarZones(zones: readonly CollectedWaterZoneRecord[]): boolean {
  for (const entry of zones) {
    const asset = entry.snapshot.asset;
    if (
      asset.farExtentM !== undefined &&
      asset.farExtentM.spanXM > 0 &&
      asset.farExtentM.spanZM > 0 &&
      (asset.farWaterLevelM !== undefined || asset.farOwnerBodyGuid !== undefined)
    ) {
      return true;
    }
  }
  return false;
}

function shouldRetireEmptyWaterDraws(
  candidates: readonly CollectedWaterBodyRecord[],
  zones: readonly CollectedWaterZoneRecord[],
): boolean {
  return candidates.length === 0 && !hasStandaloneFarZones(zones);
}

export class EcsWaterSurfaceSync {
  private boundNativeDevice: unknown;
  private primaryViewId = 'main';
  private primaryCameraPositionM: Vec3 = [0, 0, 0];
  private renderObserverPositionM: Vec3 = [0, 0, 0];
  private currentFrameOffscreen = false;
  private primaryCameraFresh = false;
  private lastPrimaryCamera: WaterPrimaryCameraExtraction = {
    cameraPositionM: [0, 0, 0],
    viewProjectionMatrix: undefined,
    nearPlaneCornerDistanceM: DEFAULT_NEAR_PLANE_CORNER_DISTANCE_M,
    postProcessEnabled: true,
  };

  private hasActiveSurfaces = false;
  private hasActiveAnimatedSurfaces = false;
  private opaqueDepthTextureId: TextureId | undefined;
  private lastOpaqueWidth = 0;
  private lastOpaqueHeight = 0;
  private standaloneBindingActive = false;
  private lastStandaloneBindingSig: string | undefined;
  private standaloneBindingSlice:
    | {
        readonly drawSliceIndex: number;
        readonly zoneSliceIndex: number;
        readonly proceduralTextures: WaterProceduralTextures;
      }
    | undefined;

  // Persistent 1-based WaterBodyData index allocator (index 0 is reserved null entry).
  private readonly bodyIndexByGuid = new Map<string, number>();
  private readonly freeBodyIndices: number[] = [];
  private nextBodyIndex = 1;
  private readonly prevBodyTimeByGuid = new Map<string, number>();

  private readonly fallbackCollector = new WaterRenderWorldCollector();
  private readonly zoneQuadTrees = new Map<string, CachedZoneQuadTreeEntry>();

  // GPU resource ownership on host.source for leak-free cleanup.
  private readonly uploadedTileMeshes = new Set<string>();
  private readonly uploadedMaterialInstanceKeys = new Set<string>();
  private readonly dynamicBodyMeshes = new Map<string, CachedDynamicGpuMeshEntry>();
  private readonly compiledSlwMaterials = new Map<string, CachedCompiledSlwMaterialEntry>();
  private readonly compiledSlwPrograms = new Map<string, CompiledSingleLayerWaterProgramSet>();
  private readonly registeredSlwProgramKeys = new Map<
    string,
    RegisterSingleLayerWaterProgramKeys
  >();
  private readonly activeEntityOverrides = new Set<number>();
  private readonly entityHandleByNumber = new Map<number, EntityHandle>();

  // Stable derived entityId allocation for Water surface draws (>= WATER_DERIVED_ENTITY_BASE).
  private readonly drawEntityIdByKey = new Map<string, number>();
  private readonly freeDrawEntityIds: number[] = [];
  private nextDrawEntityOffset = 0;
  private activeDrawEntityIds = new Set<number>();
  private readonly lastEmittedDrawSigByEntityId = new Map<number, string>();
  private pendingRemovedEntityIds: number[] = [];
  private frameZones: readonly WaterResolvedZoneFrameRecord[] = [];
  private frameBodies: readonly WaterResolvedBodyFrameRecord[] = [];
  private readonly frameBodyByGuid = new Map<string, WaterResolvedBodyFrameRecord>();
  private readonly frameZoneByGuid = new Map<string, WaterResolvedZoneFrameRecord>();
  private activeDrawMaterialInstances: {
    readonly instanceKey: string;
    readonly baseKey: string;
    readonly drawSliceIndex: number;
    readonly zoneSliceIndex: number;
    readonly textures: WaterDrawSurfaceTextures;
    readonly extraBindings: readonly KernelStandardMaterialCustomBinding[];
    readonly layoutOptions: WaterSlwOptionalTextureOptions;
  }[] = [];
  private unsupportedBackendReason: string | undefined;
  private budgetClampedDraws = 0;
  private budgetDroppedDraws = 0;
  private lastMaxGroup1FragmentTextures: number | undefined;

  constructor(private readonly adapter: WaterSurfaceSyncAdapter) {
    this.boundNativeDevice = adapter.host.assets.nativeGpuDevice?.();
  }

  get hasSurfaces(): boolean {
    return this.hasActiveSurfaces;
  }

  get hasAnimatedSurfaces(): boolean {
    return this.hasActiveAnimatedSurfaces;
  }

  get primaryCamera(): WaterPrimaryCameraExtraction {
    return this.lastPrimaryCamera;
  }

  get isOffscreenFrame(): boolean {
    return this.currentFrameOffscreen;
  }

  get primaryViewIdValue(): string {
    return this.primaryViewId;
  }

  diagnostics(): Readonly<{
    readonly unsupportedBackendReason?: string;
    readonly budgetClampedDraws: number;
    readonly budgetDroppedDraws: number;
    readonly maxGroup1FragmentTextures?: number;
  }> {
    return {
      ...(this.unsupportedBackendReason === undefined
        ? {}
        : { unsupportedBackendReason: this.unsupportedBackendReason }),
      budgetClampedDraws: this.budgetClampedDraws,
      budgetDroppedDraws: this.budgetDroppedDraws,
      ...(this.lastMaxGroup1FragmentTextures === undefined
        ? {}
        : { maxGroup1FragmentTextures: this.lastMaxGroup1FragmentTextures }),
    };
  }

  get primaryCameraPositionValue(): Vec3 {
    return this.primaryCameraPositionM;
  }

  resolvedBodies(): readonly WaterResolvedBodyFrameRecord[] {
    return this.frameBodies;
  }

  resolvedZones(): readonly WaterResolvedZoneFrameRecord[] {
    return this.frameZones;
  }

  resolvedBody(guid: string): WaterResolvedBodyFrameRecord | undefined {
    return this.frameBodyByGuid.get(guid);
  }

  resolvedZone(guid: string): WaterResolvedZoneFrameRecord | undefined {
    return this.frameZoneByGuid.get(guid);
  }

  /**
   * Called from `KernelWaterSystems.syncFeatures` before `syncDraws`.
   * Guards primary sliding-window & underwater state against offscreen capture views
   * (`Water view orchestrator::ShouldHaveWaterZoneViewData`, `WaterViewExtension.cpp:778-786`).
   */
  beginFrameView(
    world: World,
    displayView: string | undefined,
    cameraPosition: readonly [number, number, number],
  ): void {
    this.checkDeviceIdentity();
    const observerPos: Vec3 = [
      Number(cameraPosition[0] ?? 0),
      Number(cameraPosition[1] ?? 0),
      Number(cameraPosition[2] ?? 0),
    ];
    this.renderObserverPositionM = observerPos;
    this.currentFrameOffscreen = displayView === undefined;
    this.primaryCameraFresh = false;
    if (displayView !== undefined) {
      this.primaryViewId = displayView;
      this.primaryCameraPositionM = observerPos;
      this.lastPrimaryCamera = extractPrimaryWaterCamera(
        world,
        observerPos,
        this.resolveViewportAspectFallback(),
      );
      this.primaryCameraFresh = true;
    }
  }

  private resolveViewportAspectFallback(): number {
    return this.lastOpaqueWidth > 0 && this.lastOpaqueHeight > 0
      ? this.lastOpaqueWidth / this.lastOpaqueHeight
      : 16 / 9;
  }

  private refreshPrimaryCameraIfNeeded(world: World): void {
    if (this.currentFrameOffscreen) return;
    if (this.primaryCameraFresh) {
      this.primaryCameraFresh = false;
      return;
    }
    this.lastPrimaryCamera = extractPrimaryWaterCamera(
      world,
      this.primaryCameraPositionM,
      this.resolveViewportAspectFallback(),
    );
  }

  private resolveWaterClock(
    waterSystem: WaterRenderFrameSnapshot['waterSystem'],
    elapsedSeconds: number,
  ): { readonly timeSeconds: number; readonly usingSystemClock: boolean } {
    const fallbackElapsed = Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0;
    const sysClock = waterSystem?.getWaterTimeSeconds() ?? 0;
    const usingSystemClock =
      waterSystem !== undefined &&
      (waterSystem.getOverrideWavesTimeSeconds() >= 0 ||
        sysClock > 0 ||
        waterSystem.isWavesFrozen() ||
        waterSystem.isWaveTimePaused());
    return {
      timeSeconds: usingSystemClock ? sysClock : fallbackElapsed,
      usingSystemClock,
    };
  }

  private clearEmptyWaterFrame(world: World, removed: number[]): void {
    this.retireAllActiveDraws(world, removed);
    this.clearStandaloneModelBindings();
    this.pruneUnusedDynamicMeshes(new Set());
    this.pruneBodyIndices(new Set());
    this.frameZones = [];
    this.frameBodies = [];
    this.frameBodyByGuid.clear();
    this.frameZoneByGuid.clear();
    this.activeDrawMaterialInstances = [];
    this.hasActiveSurfaces = false;
    this.hasActiveAnimatedSurfaces = false;
    this.adapter.host.setFeatureEnabled(WATER_PROCEDURAL_BAKE_KERNEL_FEATURE, false);
  }

  private clearStandaloneModelBindings(): void {
    if (this.standaloneBindingActive && !this.adapter.host.source.disposed) {
      this.adapter.host.setSurfaceModelBindings?.(SINGLE_LAYER_WATER_SURFACE_MODEL, undefined);
    }
    this.standaloneBindingActive = false;
    this.lastStandaloneBindingSig = undefined;
    this.standaloneBindingSlice = undefined;
  }

  private publishStandaloneModelBindings(
    drawSliceIndex: number,
    zoneSliceIndex: number,
    proceduralTextures: WaterProceduralTextures,
  ): void {
    const textures: WaterDrawSurfaceTextures = {
      waterInfoTexture: { textureId: proceduralTextures.neutralWaterInfo },
      ...(this.opaqueDepthTextureId !== undefined
        ? { opaqueRawDepth: { textureId: this.opaqueDepthTextureId } }
        : {}),
      foamTexture: { textureId: proceduralTextures.foamTiled },
      normalTexture: { textureId: proceduralTextures.tilingNormalHeight },
    };
    const extraBindings: readonly KernelStandardMaterialCustomBinding[] = [
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverFlowNormalTexture,
        kind: 'texture',
        textureId: proceduralTextures.riverFlowNormal,
      },
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverFlowNormalSampler,
        kind: 'sampler',
        samplerId: proceduralTextures.linearRepeatSampler,
      },
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverTimeNoiseTexture,
        kind: 'texture',
        textureId: proceduralTextures.lowResNoise,
      },
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverTimeNoiseSampler,
        kind: 'sampler',
        samplerId: proceduralTextures.linearRepeatSampler,
      },
    ];
    const bindings = this.adapter.framePool.buildMaterialBindings(
      drawSliceIndex,
      zoneSliceIndex,
      textures,
      extraBindings,
      { includeFluidTexture: false, includeOceanTexture: false, includeOceanFoamTexture: false },
    );
    if (bindings.length === 0) return;
    const sig = bindings
      .map((b) =>
        b.kind === 'buffer'
          ? `${b.binding}:b:${b.bufferId ?? ''}:${b.offset ?? 0}:${b.size ?? 0}`
          : b.kind === 'texture'
            ? `${b.binding}:t:${b.textureId ?? b.textureKey ?? ''}`
            : b.kind === 'sampler'
              ? `${b.binding}:s:${b.samplerId ?? b.samplerKey ?? ''}`
              : `${b.binding}:${b.kind}`,
      )
      .join('|');
    this.standaloneBindingSlice = { drawSliceIndex, zoneSliceIndex, proceduralTextures };
    if (sig === this.lastStandaloneBindingSig && this.standaloneBindingActive) return;
    this.lastStandaloneBindingSig = sig;
    this.standaloneBindingActive = true;
    this.adapter.host.setSurfaceModelBindings?.(SINGLE_LAYER_WATER_SURFACE_MODEL, bindings);
  }

  private syncStandaloneOnlyFrame(
    world: World,
    proceduralTextures: WaterProceduralTextures,
    removed: number[],
  ): void {
    this.retireAllActiveDraws(world, removed);
    this.pruneUnusedDynamicMeshes(new Set());
    this.pruneBodyIndices(new Set());
    this.frameZones = [];
    this.frameBodies = [];
    this.frameBodyByGuid.clear();
    this.frameZoneByGuid.clear();
    this.activeDrawMaterialInstances = [];
    const uploadPlan = this.adapter.framePool.uploadFrame(this.adapter.host.assets, {
      bodies: [],
      zones: [STANDALONE_WATER_ZONE_DESCRIPTOR],
      drawSlices: [
        {
          bodyIndex: WATER_STANDALONE_BODY_INDEX,
          isQuadTree: false,
          lodMorphingEnabled: false,
          viewOriginM: this.renderObserverPositionM,
        },
      ],
      simSlices: [{}],
    });
    if (uploadPlan === undefined) {
      this.clearStandaloneModelBindings();
      this.hasActiveSurfaces = false;
      this.hasActiveAnimatedSurfaces = false;
      return;
    }
    this.publishStandaloneModelBindings(0, 0, proceduralTextures);
    this.hasActiveSurfaces = true;
    this.hasActiveAnimatedSurfaces = true;
  }

  private buildResolvedFrameBodies(
    world: World,
    candidates: readonly CollectedWaterBodyRecord[],
    timeSeconds: number,
    usingSystemClock: boolean,
    waterSystem: WaterRenderFrameSnapshot['waterSystem'],
  ): {
    readonly waveUploadBodies: WaterWaveUploadBody[];
    readonly resolvedBodies: WaterResolvedBodyFrameRecord[];
  } {
    const waveUploadBodies: WaterWaveUploadBody[] = [];
    const resolvedBodies: WaterResolvedBodyFrameRecord[] = [];
    this.frameBodyByGuid.clear();

    for (const candidate of candidates) {
      const bodyRenderIndex = this.acquireBodyRenderIndex(candidate.guid);
      const zoneRecord =
        candidate.assignedZoneGuid !== undefined
          ? this.frameZoneByGuid.get(candidate.assignedZoneGuid)
          : undefined;
      const zoneSliceIndex = zoneRecord?.zoneSliceIndex ?? -1;
      const hasWaterInfo =
        zoneRecord?.descriptor.hasWaterInfo === true &&
        candidate.asset.flags.affectsWaterInfo !== false &&
        candidate.asset.type !== 'custom';

      const prevTime =
        this.prevBodyTimeByGuid.get(candidate.guid) ??
        (usingSystemClock ? waterSystem?.mpcPrevTimeSeconds : undefined) ??
        timeSeconds;
      this.prevBodyTimeByGuid.set(candidate.guid, timeSeconds);

      waveUploadBodies.push({
        bodyKey: candidate.guid,
        bodyType: candidate.asset.type,
        bodyRenderIndex,
        waterZoneIndex: hasWaterInfo ? zoneSliceIndex : -1,
        bodyFlags: this.computeGpuBodyFlags(world, candidate, hasWaterInfo),
        targetWaveMaskDepthM:
          candidate.asset.targetWaveMaskDepthM ?? WATER_BODY_DEFAULT_TARGET_WAVE_MASK_DEPTH_M,
        fixedZHeightM: candidate.constantSurfaceYM,
        fixedWaterDepthM: candidate.constantDepthM,
        maxFlowVelocityMPerSec: WATER_MAX_FLOW_VELOCITY_MPS,
        fixedVelocityMPerSec: candidate.constantVelocityMps,
        zOffsetM: 0,
        maxWaveHeightOffsetM: candidate.asset.maxWaveHeightOffsetM ?? 0,
        timeSeconds,
        prevTimeSeconds: prevTime,
        ...(candidate.waveSet !== undefined ? { waveSet: candidate.waveSet } : {}),
      });

      const resolvedRecord: WaterResolvedBodyFrameRecord = Object.freeze({
        guid: candidate.guid,
        entityHandle: candidate.entityHandle,
        snapshot: candidate.snapshot,
        asset: candidate.asset,
        bodyRenderIndex,
        zoneGuid: zoneRecord?.guid,
        zoneSliceIndex,
        waveSet: candidate.waveSet,
        maxWaveHeightM: candidate.maxWaveHeightM,
        constantSurfaceYM: candidate.constantSurfaceYM,
        constantDepthM: candidate.constantDepthM,
        worldBoundsM: candidate.getSurfaceGeometry().waveExpandedBoundsM,
        rendered: true,
      });
      resolvedBodies.push(resolvedRecord);
      this.frameBodyByGuid.set(candidate.guid, resolvedRecord);
    }
    this.frameBodies = resolvedBodies;
    return { waveUploadBodies, resolvedBodies };
  }

  syncDraws(
    world: World,
    elapsedSeconds: number,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
    frameSnapshot?: WaterRenderFrameSnapshot,
  ): void {
    this.checkDeviceIdentity();

    if (this.pendingRemovedEntityIds.length > 0) {
      for (const id of this.pendingRemovedEntityIds) removed.push(id);
      this.pendingRemovedEntityIds = [];
    }

    this.refreshPrimaryCameraIfNeeded(world);

    const snapshot =
      frameSnapshot ??
      this.fallbackCollector.collect(world, {
        viewId: this.primaryViewId,
        cameraPosition: this.primaryCameraPositionM,
        readOnlyWindows: this.currentFrameOffscreen,
      });
    const { timeSeconds, usingSystemClock } = this.resolveWaterClock(
      snapshot.waterSystem,
      elapsedSeconds,
    );
    const candidates = snapshot.visibleBodies;
    const emptyBodies = shouldRetireEmptyWaterDraws(candidates, snapshot.sortedZones);
    const hasStandaloneSlw =
      this.adapter.host.hasSurfaceModelMaterials?.(SINGLE_LAYER_WATER_SURFACE_MODEL) === true;

    if (emptyBodies && !hasStandaloneSlw) {
      this.clearEmptyWaterFrame(world, removed);
      return;
    }

    if (!hasSlwStorageSupport(this.adapter.host)) {
      this.unsupportedBackendReason =
        'Single-Layer Water surface rendering requires 4-BGL and >=4 storage buffers per shader stage; CPU wave/buoyancy queries remain active.';
      this.retireAllActiveDraws(world, removed);
      this.clearStandaloneModelBindings();
      this.hasActiveSurfaces = false;
      this.hasActiveAnimatedSurfaces = false;
      return;
    }
    this.unsupportedBackendReason = undefined;
    this.budgetClampedDraws = 0;
    this.budgetDroppedDraws = 0;
    this.lastMaxGroup1FragmentTextures = this.resolveSlwMaxGroup1FragmentTextures();

    const bakeHandleRes = this.adapter.enableProceduralBake();
    const proceduralTextures = bakeHandleRes.ok ? bakeHandleRes.value.ensureResources() : undefined;
    if (bakeHandleRes.ok) {
      this.adapter.host.setFeatureEnabled(
        WATER_PROCEDURAL_BAKE_KERNEL_FEATURE,
        bakeHandleRes.value.needsBake(),
      );
    }
    if (proceduralTextures === undefined) {
      this.retireAllActiveDraws(world, removed);
      this.clearStandaloneModelBindings();
      this.hasActiveSurfaces = false;
      this.hasActiveAnimatedSurfaces = false;
      return;
    }

    if (emptyBodies) {
      this.syncStandaloneOnlyFrame(world, proceduralTextures, removed);
      return;
    }

    const liveBodyGuids = new Set<string>();
    for (const candidate of candidates) liveBodyGuids.add(candidate.guid);
    this.pruneBodyIndices(liveBodyGuids);

    const resolvedZones = this.buildZoneRecords(snapshot.sortedZones, candidates);
    this.frameZones = resolvedZones;
    this.frameZoneByGuid.clear();
    for (const zone of resolvedZones) this.frameZoneByGuid.set(zone.guid, zone);

    const { waveUploadBodies, resolvedBodies } = this.buildResolvedFrameBodies(
      world,
      candidates,
      timeSeconds,
      usingSystemClock,
      snapshot.waterSystem,
    );

    const { plannedDraws, instanceBytes, totalInstances, usedDynamicMeshBodyGuids } =
      this.planFrameDraws(world, resolvedZones, candidates);
    this.pruneUnusedDynamicMeshes(usedDynamicMeshBodyGuids);

    const oceanOutput = this.adapter.publishedOceanField();
    const anyFluidActive = candidates.some(
      (candidate) => this.adapter.publishedFluidField(candidate.guid) !== undefined,
    );
    const simSlices = plannedDraws.map((draw) =>
      this.buildSimDescriptor(
        draw.fluidBodyGuid !== undefined
          ? this.adapter.publishedFluidField(draw.fluidBodyGuid)
          : undefined,
        oceanOutput,
      ),
    );

    const zoneDescriptors: WaterInfoDescriptorInput[] = resolvedZones.map(
      (zone) => zone.descriptor,
    );
    const drawSlices: WaterMaterialDrawSliceInput[] = plannedDraws.map((draw) => draw.drawSlice);
    let standaloneZoneSliceIdx = -1;
    let standaloneDrawSliceIdx = -1;
    if (hasStandaloneSlw) {
      standaloneZoneSliceIdx = zoneDescriptors.length;
      zoneDescriptors.push(STANDALONE_WATER_ZONE_DESCRIPTOR);
      standaloneDrawSliceIdx = drawSlices.length;
      drawSlices.push({
        bodyIndex: WATER_STANDALONE_BODY_INDEX,
        isQuadTree: false,
        lodMorphingEnabled: false,
        viewOriginM: this.renderObserverPositionM,
      });
      simSlices.push({});
    }

    const exclusionVolumeBytes = buildGpuExclusionVolumeBytes(resolvedBodies);
    const uploadPlan = this.adapter.framePool.uploadFrame(this.adapter.host.assets, {
      bodies: waveUploadBodies,
      zones: zoneDescriptors,
      drawSlices,
      meshInstances: {
        instanceBytes,
        instanceCount: totalInstances,
      },
      exclusionVolumeBytes,
      simSlices,
    });
    if (uploadPlan === undefined) {
      this.retireAllActiveDraws(world, removed);
      this.clearStandaloneModelBindings();
      this.hasActiveSurfaces = false;
      this.hasActiveAnimatedSurfaces = false;
      return;
    }

    if (hasStandaloneSlw && standaloneDrawSliceIdx >= 0 && standaloneZoneSliceIdx >= 0) {
      this.publishStandaloneModelBindings(
        standaloneDrawSliceIdx,
        standaloneZoneSliceIdx,
        proceduralTextures,
      );
    } else {
      this.clearStandaloneModelBindings();
    }

    this.emitPlannedDraws(world, plannedDraws, proceduralTextures, oceanOutput, upserts, removed);
    this.hasAnimatedSurfacesForCandidates(candidates, anyFluidActive, oceanOutput);
    if (hasStandaloneSlw) {
      this.hasActiveSurfaces = true;
      this.hasActiveAnimatedSurfaces = true;
    }
  }

  syncOpaqueDepth(width: number, height: number): void {
    const clampedW = Math.max(1, Math.trunc(width));
    const clampedH = Math.max(1, Math.trunc(height));
    const nextDepthId = this.adapter.host.opaqueDepthTexture(clampedW, clampedH);
    if (
      nextDepthId === this.opaqueDepthTextureId &&
      clampedW === this.lastOpaqueWidth &&
      clampedH === this.lastOpaqueHeight
    ) {
      return;
    }
    const dimensionsChanged =
      clampedW !== this.lastOpaqueWidth || clampedH !== this.lastOpaqueHeight;
    this.opaqueDepthTextureId = nextDepthId;
    this.lastOpaqueWidth = clampedW;
    this.lastOpaqueHeight = clampedH;
    if (dimensionsChanged) {
      this.primaryCameraFresh = false;
    }
    if (this.standaloneBindingSlice !== undefined) {
      this.publishStandaloneModelBindings(
        this.standaloneBindingSlice.drawSliceIndex,
        this.standaloneBindingSlice.zoneSliceIndex,
        this.standaloneBindingSlice.proceduralTextures,
      );
    }
    if (this.activeDrawMaterialInstances.length === 0) return;

    for (const entry of this.activeDrawMaterialInstances) {
      const updatedTextures: WaterDrawSurfaceTextures = {
        ...entry.textures,
        ...(nextDepthId !== undefined ? { opaqueRawDepth: { textureId: nextDepthId } } : {}),
      };
      const bindings = this.adapter.framePool.buildMaterialBindings(
        entry.drawSliceIndex,
        entry.zoneSliceIndex,
        updatedTextures,
        entry.extraBindings,
        entry.layoutOptions,
      );
      if (bindings.length > 0) {
        const instRes = this.adapter.host.source.ensureMaterialBindingInstance(
          entry.baseKey,
          entry.instanceKey,
          bindings,
        );
        if (instRes.ok) {
          this.recordUploadedMaterialInstance(entry.instanceKey);
        }
      }
    }
  }

  clear(): void {
    const sourceAlive = !this.adapter.host.source.disposed;
    if (sourceAlive) {
      for (const entry of this.dynamicBodyMeshes.values()) {
        for (const seg of entry.segments) {
          this.adapter.host.source.removeMesh(seg.meshKey);
        }
      }
      for (const tileKey of this.uploadedTileMeshes) {
        this.adapter.host.source.removeMesh(tileKey);
      }
      for (const entityNum of this.activeEntityOverrides) {
        const handle = this.entityHandleByNumber.get(entityNum);
        if (handle !== undefined) {
          this.adapter.host.setEntityMaterialKeyOverride?.(handle, 0, undefined);
        }
      }
      for (const instKey of this.uploadedMaterialInstanceKeys) {
        this.adapter.host.source.removeMaterial(instKey);
      }
      for (const entry of this.compiledSlwMaterials.values()) {
        this.adapter.host.source.removeMaterial(entry.baseMaterialKey);
      }
    }
    for (const id of this.activeDrawEntityIds) {
      this.pendingRemovedEntityIds.push(id);
    }
    this.activeDrawEntityIds.clear();
    this.lastEmittedDrawSigByEntityId.clear();
    this.drawEntityIdByKey.clear();
    this.freeDrawEntityIds.length = 0;
    this.nextDrawEntityOffset = 0;

    this.dynamicBodyMeshes.clear();
    this.uploadedTileMeshes.clear();
    this.uploadedMaterialInstanceKeys.clear();
    this.compiledSlwMaterials.clear();
    this.compiledSlwPrograms.clear();
    this.registeredSlwProgramKeys.clear();
    this.activeEntityOverrides.clear();
    this.entityHandleByNumber.clear();

    this.bodyIndexByGuid.clear();
    this.freeBodyIndices.length = 0;
    this.nextBodyIndex = 1;
    this.prevBodyTimeByGuid.clear();

    this.fallbackCollector.clear();
    this.zoneQuadTrees.clear();

    this.clearStandaloneModelBindings();
    this.frameZones = [];
    this.frameBodies = [];
    this.frameBodyByGuid.clear();
    this.frameZoneByGuid.clear();
    this.activeDrawMaterialInstances = [];
    this.opaqueDepthTextureId = undefined;
    this.hasActiveSurfaces = false;
    this.hasActiveAnimatedSurfaces = false;
  }

  dispose(): void {
    this.clear();
    this.compiledSlwPrograms.clear();
    this.pendingRemovedEntityIds = [];
  }

  private checkDeviceIdentity(): void {
    const currentDevice = this.adapter.host.assets.nativeGpuDevice?.();
    if (currentDevice === this.boundNativeDevice) return;
    // GPU Device Lost / recreated: drop device-bound caches without touching destroyed handles.
    this.boundNativeDevice = currentDevice;
    this.uploadedTileMeshes.clear();
    this.uploadedMaterialInstanceKeys.clear();
    this.dynamicBodyMeshes.clear();
    this.compiledSlwMaterials.clear();
    this.registeredSlwProgramKeys.clear();
    this.opaqueDepthTextureId = undefined;
    this.activeDrawMaterialInstances = [];
    this.lastEmittedDrawSigByEntityId.clear();
    this.standaloneBindingActive = false;
    this.lastStandaloneBindingSig = undefined;
    this.standaloneBindingSlice = undefined;
  }

  private acquireBodyRenderIndex(guid: string): number {
    const existing = this.bodyIndexByGuid.get(guid);
    if (existing !== undefined) return existing;
    const allocated =
      this.freeBodyIndices.length > 0
        ? (this.freeBodyIndices.pop() as number)
        : this.nextBodyIndex++;
    this.bodyIndexByGuid.set(guid, allocated);
    return allocated;
  }

  private pruneBodyIndices(liveGuids: ReadonlySet<string>): void {
    for (const [guid, index] of this.bodyIndexByGuid) {
      if (!liveGuids.has(guid)) {
        this.bodyIndexByGuid.delete(guid);
        this.prevBodyTimeByGuid.delete(guid);
        this.freeBodyIndices.push(index);
      }
    }
  }

  private acquireDrawEntityId(drawKey: string): number {
    const existing = this.drawEntityIdByKey.get(drawKey);
    if (existing !== undefined) return existing;
    const id =
      this.freeDrawEntityIds.length > 0
        ? (this.freeDrawEntityIds.pop() as number)
        : WATER_DERIVED_ENTITY_BASE + this.nextDrawEntityOffset++;
    this.drawEntityIdByKey.set(drawKey, id);
    return id;
  }

  private recordUploadedMaterialInstance(instanceKey: string): void {
    this.uploadedMaterialInstanceKeys.add(instanceKey);
  }

  private pruneStaleMaterialInstances(
    nextMaterialInstances: readonly { readonly instanceKey: string }[],
  ): void {
    const liveKeys = new Set<string>();
    for (const entry of nextMaterialInstances) {
      liveKeys.add(entry.instanceKey);
    }
    const sourceAlive = !this.adapter.host.source.disposed;
    for (const staleKey of this.uploadedMaterialInstanceKeys) {
      if (!liveKeys.has(staleKey)) {
        if (sourceAlive) {
          this.adapter.host.source.removeMaterial(staleKey);
        }
        this.uploadedMaterialInstanceKeys.delete(staleKey);
      }
    }
  }

  private retireAllActiveDraws(world: World, removed: number[]): void {
    for (const id of this.activeDrawEntityIds) {
      removed.push(id);
    }
    for (const [key, id] of this.drawEntityIdByKey) {
      this.drawEntityIdByKey.delete(key);
      this.freeDrawEntityIds.push(id);
    }
    this.activeDrawEntityIds.clear();
    this.lastEmittedDrawSigByEntityId.clear();
    this.clearStaleEntityOverrides(world, new Set());
    this.pruneStaleMaterialInstances([]);
    this.activeDrawMaterialInstances = [];
  }

  private clearStaleEntityOverrides(world: World, keepEntityNums: ReadonlySet<number>): void {
    for (const entityNum of this.activeEntityOverrides) {
      if (keepEntityNums.has(entityNum)) continue;
      const handle = this.entityHandleByNumber.get(entityNum);
      if (handle !== undefined && isEntityAlive(world, handle)) {
        this.adapter.host.setEntityMaterialKeyOverride?.(handle, 0, undefined);
      }
      this.activeEntityOverrides.delete(entityNum);
      this.entityHandleByNumber.delete(entityNum);
    }
  }

  private pruneUnusedDynamicMeshes(usedBodyGuids: ReadonlySet<string>): void {
    if (this.adapter.host.source.disposed) return;
    for (const [guid, entry] of this.dynamicBodyMeshes) {
      if (!usedBodyGuids.has(guid)) {
        for (const seg of entry.segments) {
          this.adapter.host.source.removeMesh(seg.meshKey);
        }
        this.dynamicBodyMeshes.delete(guid);
      }
    }
  }

  private buildZoneRecords(
    sortedZones: readonly CollectedWaterZoneRecord[],
    candidates: readonly CollectedWaterBodyRecord[],
  ): WaterResolvedZoneFrameRecord[] {
    const out: WaterResolvedZoneFrameRecord[] = [];

    for (const zone of sortedZones) {
      const zoneGuid = zone.guid;
      const zoneSnap = zone.snapshot;
      const window = zone.window;
      const publishedInfo = this.adapter.publishedWaterInfo(zoneGuid);

      let waterYMinM = Number.POSITIVE_INFINITY;
      let waterYMaxM = Number.NEGATIVE_INFINITY;
      for (const body of candidates) {
        if (body.assignedZoneGuid !== zoneGuid) continue;
        waterYMinM = Math.min(waterYMinM, body.getSurfaceGeometry().waveExpandedBoundsM.minM[1]);
        waterYMaxM = Math.max(waterYMaxM, body.getSurfaceGeometry().waveExpandedBoundsM.maxM[1]);
      }
      if (!Number.isFinite(waterYMinM + waterYMaxM)) {
        const axes = extractWaterZoneScaleAndAxes(zoneSnap.worldMatrixM);
        waterYMinM = axes.originYM;
        waterYMaxM = axes.originYM;
      }

      const descriptor: WaterInfoDescriptorInput =
        publishedInfo !== undefined
          ? {
              locationXZ: publishedInfo.context.centerXZ,
              extentXZ: publishedInfo.context.extentXZ,
              heightExtentM: [publishedInfo.context.waterYMinM, publishedInfo.context.waterYMaxM],
              groundMinYM: publishedInfo.context.groundYMinM,
              hasWaterInfo: true,
              isLocalOnlyTessellation: window.localTessellation,
              rightAxisXZ: window.rightAxisXZ,
              forwardAxisXZ: window.forwardAxisXZ,
            }
          : {
              locationXZ: window.centerXZ,
              extentXZ: window.extentXZ,
              heightExtentM: [waterYMinM, waterYMaxM],
              groundMinYM: waterYMinM - DEFAULT_ZONE_GROUND_FALLBACK_DEPTH_M,
              hasWaterInfo: false,
              isLocalOnlyTessellation: window.localTessellation,
              rightAxisXZ: window.rightAxisXZ,
              forwardAxisXZ: window.forwardAxisXZ,
            };

      out.push(
        Object.freeze({
          guid: zoneGuid,
          zoneSliceIndex: out.length,
          snapshot: zoneSnap,
          window,
          descriptor,
          waterInfoTextureId: publishedInfo?.texture,
          waterInfoWidthPx:
            publishedInfo?.context.widthPx ?? zoneSnap.asset.waterInfo.resolution.widthPx,
          waterInfoHeightPx:
            publishedInfo?.context.heightPx ?? zoneSnap.asset.waterInfo.resolution.heightPx,
          zoneRotationQuat: undefined,
        }),
      );
    }

    return out;
  }

  private customOverrideMeshLacksVertexColors(
    world: World,
    overrideGuid: string | undefined,
  ): boolean {
    if (!overrideGuid || !world.assets) return false;
    const handle = runtimeAssetReference(world.assets, overrideGuid);
    if (handle === undefined || handle <= 0) return true;
    const mesh = readWaterRegistryAsset<MeshAsset>(world.assets, handle);
    if (mesh?.kind !== 'mesh') return true;
    if (mesh.attributeStorage === 'interleaved' || mesh.attributeStorage === 'static-streams') {
      const proj = deriveVertexLayoutProjection(mesh.attributes);
      return !proj.attributes.some((attr) => attr.shaderLocation === 4);
    }
    return !(mesh.attributes.color instanceof Float32Array && mesh.attributes.color.length >= 4);
  }

  /**
   * Computes GPU `WaterBodyData.header.w` flags for `WaterBodyData`
   * (`@ 0xa8ef UseFixedZ = false`, `@ 0xaab9 UseWaterInfoTexture = true`):
   * - QuadTree bodies (`Lake`, `Ocean`, `River`) with `WaterInfoTexture`: strictly `USE_WATER_INFO` (NO `USE_FIXED_Z`),
   *   so River-to-Lake / River-to-Ocean Transition tiles smoothly decode merged `WaterInfoTexture` height without cliffs (`[P0-05]`);
   * - QuadTree bodies without `WaterInfoTexture`: `USE_FIXED_Z | USE_FIXED_DEPTH`;
   * - Non-QuadTree `StaticMesh` (`Custom`, override, standalone River): `USE_FIXED_DEPTH | DISABLE_DYNAMIC_BOUNDS_CLIP`
   *   (standalone River spline segments read `COLOR_0` per-vertex flow via `ABI-6`; uncolored custom mesh overrides fall back to `USE_FIXED_VELOCITY`).
   */
  private computeGpuBodyFlags(
    world: World,
    candidate: CollectedWaterBodyRecord,
    hasWaterInfo: boolean,
  ): number {
    if (!candidate.getSurfaceGeometry().useQuadTree) {
      let flags =
        WATER_BODY_GPU_FLAGS.USE_FIXED_DEPTH | WATER_BODY_GPU_FLAGS.DISABLE_DYNAMIC_BOUNDS_CLIP;
      const useFixedVelocity =
        candidate.asset.type !== 'river' ||
        this.customOverrideMeshLacksVertexColors(world, candidate.asset.customMeshOverrideGuid);
      if (
        useFixedVelocity &&
        (candidate.constantVelocityMps[0] !== 0 || candidate.constantVelocityMps[2] !== 0)
      ) {
        flags |= WATER_BODY_GPU_FLAGS.USE_FIXED_VELOCITY;
      }
      return flags;
    }

    if (hasWaterInfo) {
      return WATER_BODY_GPU_FLAGS.USE_WATER_INFO;
    }
    return WATER_BODY_GPU_FLAGS.USE_FIXED_Z | WATER_BODY_GPU_FLAGS.USE_FIXED_DEPTH;
  }

  private resolveActiveFrustum(): WaterFrustum {
    const vp = this.lastPrimaryCamera.viewProjectionMatrix;
    if (vp === undefined || this.currentFrameOffscreen) {
      return WATER_UNBOUNDED_FRUSTUM;
    }
    const camPos = this.lastPrimaryCamera.cameraPositionM;
    const obsPos = this.renderObserverPositionM;
    const distM = Math.hypot(camPos[0] - obsPos[0], camPos[1] - obsPos[1], camPos[2] - obsPos[2]);
    if (distM > 0.05) {
      return WATER_UNBOUNDED_FRUSTUM;
    }
    return extractWaterFrustumFromViewProjection(vp) ?? WATER_UNBOUNDED_FRUSTUM;
  }

  private ensureQuadTreeTileMeshUploaded(tileMesh: WaterTileMesh): string | undefined {
    const tileKey = `water.quadtree.tile:q${tileMesh.numQuadsPerSide}`;
    if (this.uploadedTileMeshes.has(tileKey)) return tileKey;
    const meshInput = buildKernelMeshInputFromAsset(tileKey, tileMesh.meshAsset);
    const ensured = this.adapter.host.source.ensureMesh(meshInput);
    if (!ensured.ok) return undefined;
    this.uploadedTileMeshes.add(tileKey);
    return tileKey;
  }

  private planQuadTreeZoneDraws(
    resolvedZones: readonly WaterResolvedZoneFrameRecord[],
    candidates: readonly CollectedWaterBodyRecord[],
    candidateByBodyIndex: ReadonlyMap<number, CollectedWaterBodyRecord>,
    frustum: WaterFrustum,
    observerM: Vec3,
    riverToLakeGuids: ReadonlySet<string>,
    riverToOceanGuids: ReadonlySet<string>,
    plannedDraws: PlannedSurfaceDraw[],
    instanceChunks: Uint8Array[],
    liveQuadTreeCacheKeys: Set<string>,
  ): number {
    let totalInstances = 0;
    for (const zoneRecord of resolvedZones) {
      const zoneBodies = candidates.filter(
        (cand) =>
          cand.getSurfaceGeometry().useQuadTree && cand.assignedZoneGuid === zoneRecord.guid,
      );
      const zoneAsset = zoneRecord.snapshot.asset;
      const hasExplicitStandaloneFar =
        zoneAsset.farExtentM !== undefined &&
        (zoneAsset.farWaterLevelM !== undefined || zoneAsset.farOwnerBodyGuid !== undefined);
      if (zoneBodies.length === 0 && !hasExplicitStandaloneFar) continue;

      const quadTree = this.getOrBuildZoneQuadTree(zoneRecord, zoneBodies, liveQuadTreeCacheKeys);
      const traversal = traverseWaterQuadTreeForView({
        quadTree,
        observerPositionM: observerM,
        tessellationFactor: zoneAsset.tessellationFactor ?? WATER_DEFAULT_TESSELLATION_FACTOR,
        lodScale: zoneAsset.lodScale ?? WATER_DEFAULT_LOD_SCALE,
        frustum,
        waterInfoBoundsXZ: zoneRecord.window.boundsXZ,
        lodMorphingEnabled: true,
      });

      if (traversal.instanceCount <= 0 || traversal.buckets.length === 0) continue;

      const firstInstanceOffset = totalInstances;
      instanceChunks.push(traversal.instanceBytes);
      totalInstances += traversal.instanceCount;

      for (const bucket of traversal.buckets) {
        if (bucket.instanceCount <= 0) continue;
        const densityMesh = traversal.densityMeshes[bucket.densityIndex];
        if (densityMesh === undefined) continue;
        const tileMeshKey = this.ensureQuadTreeTileMeshUploaded(densityMesh);
        if (tileMeshKey === undefined) continue;

        const decodedBucketMat = decodeQuadTreeBucketMaterialKey(bucket.materialKey);
        const repCandidate = candidateByBodyIndex.get(bucket.representativeBodyIndex);
        const presetKind = inferPresetKind(
          decodedBucketMat.materialGuid,
          repCandidate,
          bucket.containsFarMesh,
          riverToLakeGuids,
          riverToOceanGuids,
        );

        plannedDraws.push({
          drawKey: `qt:${zoneRecord.guid}:m${bucket.materialIndex}:d${bucket.densityIndex}:${bucket.materialKey}`,
          drawSlice: {
            bodyIndex: bucket.representativeBodyIndex,
            firstInstance: firstInstanceOffset + bucket.firstInstance,
            numQuadsPerTileSide: bucket.numQuadsPerTileSide,
            isQuadTree: true,
            lodMorphingEnabled: true,
            viewOriginM: observerM,
            lodScale: traversal.constants.lodScaleM,
            leafSizeM: quadTree.getLeafSizeM(),
            numDensities: traversal.constants.densityCount,
            numQuadsLod0: traversal.constants.numQuadsLod0,
            zoneIndex: zoneRecord.zoneSliceIndex,
            quadTreeOriginXZ: quadTree.getTileRegionXZ().minM,
          },
          zoneSliceIndex: zoneRecord.zoneSliceIndex,
          zoneGuid: zoneRecord.guid,
          representativeBodyGuid: repCandidate?.guid,
          fluidBodyGuid: decodedBucketMat.fluidBodyGuid,
          materialGuid: decodedBucketMat.materialGuid,
          presetKind,
          vertexMode: 'auto',
          meshKey: tileMeshKey,
          submeshIndex: 0,
          worldMatrix: IDENTITY_MATRIX_F32,
          instanceCount: bucket.instanceCount,
          frustumCulled: false,
          castShadow: false,
          receiveShadow: true,
          entityOverrideTarget: undefined,
        });
      }
    }
    return totalInstances;
  }

  private planStaticBodyDraws(
    world: World,
    candidates: readonly CollectedWaterBodyRecord[],
    observerM: Vec3,
    riverToLakeGuids: ReadonlySet<string>,
    riverToOceanGuids: ReadonlySet<string>,
    plannedDraws: PlannedSurfaceDraw[],
    usedDynamicMeshBodyGuids: Set<string>,
  ): void {
    for (const candidate of candidates) {
      if (candidate.getSurfaceGeometry().useQuadTree) continue;
      const bodyRecord = this.frameBodyByGuid.get(candidate.guid);
      if (bodyRecord === undefined) continue;

      const resolvedStaticMeshes = this.resolveStaticBodyMeshes(
        world,
        candidate,
        usedDynamicMeshBodyGuids,
      );
      if (resolvedStaticMeshes.length === 0) continue;

      const zoneSliceIndex = Math.max(0, bodyRecord.zoneSliceIndex);
      const materialGuid =
        candidate.asset.surfaceMaterialGuid || WaterContent.materials[candidate.asset.type];
      const presetKind = inferPresetKind(
        materialGuid,
        candidate,
        false,
        riverToLakeGuids,
        riverToOceanGuids,
      );
      const staticFluidBodyGuid =
        this.adapter.publishedFluidField(candidate.guid) !== undefined ? candidate.guid : undefined;
      const worldMatrixF32 = new Float32Array(candidate.worldMatrixM);
      const castShadow = candidate.asset.renderOptions?.castShadow === true;
      const receiveShadow = candidate.asset.renderOptions?.receiveShadow !== false;
      const useEntityOverride =
        candidate.entityHandle !== undefined &&
        resolvedStaticMeshes.length === 1 &&
        resolvedStaticMeshes[0]?.submeshCount === 1 &&
        entityHasStandardMeshDraw(world, candidate.entityHandle);

      for (let meshIdx = 0; meshIdx < resolvedStaticMeshes.length; meshIdx++) {
        const meshEntry = resolvedStaticMeshes[meshIdx];
        if (meshEntry === undefined) continue;
        for (let subIdx = 0; subIdx < meshEntry.submeshCount; subIdx++) {
          plannedDraws.push({
            drawKey: `sm:${candidate.guid}:m${meshIdx}:s${subIdx}`,
            drawSlice: {
              bodyIndex: bodyRecord.bodyRenderIndex,
              firstInstance: 0,
              numQuadsPerTileSide: 1,
              isQuadTree: false,
              lodMorphingEnabled: false,
              viewOriginM: observerM,
              lodScale: 1.0,
              leafSizeM: 1.0,
              numDensities: 1,
              numQuadsLod0: 1,
              zoneIndex: zoneSliceIndex,
            },
            zoneSliceIndex,
            zoneGuid: bodyRecord.zoneGuid,
            representativeBodyGuid: candidate.guid,
            fluidBodyGuid: staticFluidBodyGuid,
            materialGuid,
            presetKind,
            vertexMode: 'auto',
            meshKey: meshEntry.meshKey,
            submeshIndex: subIdx,
            worldMatrix: worldMatrixF32,
            instanceCount: undefined,
            frustumCulled: true,
            castShadow,
            receiveShadow,
            entityOverrideTarget: useEntityOverride ? candidate.entityHandle : undefined,
          });
        }
      }
    }
  }

  private planFrameDraws(
    world: World,
    resolvedZones: readonly WaterResolvedZoneFrameRecord[],
    candidates: readonly CollectedWaterBodyRecord[],
  ): {
    readonly plannedDraws: readonly PlannedSurfaceDraw[];
    readonly instanceBytes: Uint8Array;
    readonly totalInstances: number;
    readonly usedDynamicMeshBodyGuids: ReadonlySet<string>;
  } {
    const plannedDraws: PlannedSurfaceDraw[] = [];
    const instanceChunks: Uint8Array[] = [];
    const usedDynamicMeshBodyGuids = new Set<string>();
    const liveQuadTreeCacheKeys = new Set<string>();
    const candidateByBodyIndex = new Map<number, CollectedWaterBodyRecord>();
    const riverToLakeGuids = new Set<string>();
    const riverToOceanGuids = new Set<string>();

    for (const candidate of candidates) {
      if (candidate.asset.riverToLakeTransitionMaterialGuid) {
        riverToLakeGuids.add(candidate.asset.riverToLakeTransitionMaterialGuid);
      }
      if (candidate.asset.riverToOceanTransitionMaterialGuid) {
        riverToOceanGuids.add(candidate.asset.riverToOceanTransitionMaterialGuid);
      }
      const bodyRecord = this.frameBodyByGuid.get(candidate.guid);
      if (bodyRecord !== undefined) {
        candidateByBodyIndex.set(bodyRecord.bodyRenderIndex, candidate);
      }
    }

    const frustum = this.resolveActiveFrustum();
    const observerM = this.renderObserverPositionM;

    const totalInstances = this.planQuadTreeZoneDraws(
      resolvedZones,
      candidates,
      candidateByBodyIndex,
      frustum,
      observerM,
      riverToLakeGuids,
      riverToOceanGuids,
      plannedDraws,
      instanceChunks,
      liveQuadTreeCacheKeys,
    );

    if (!this.currentFrameOffscreen) {
      for (const key of this.zoneQuadTrees.keys()) {
        if (!liveQuadTreeCacheKeys.has(key)) this.zoneQuadTrees.delete(key);
      }
    }

    this.planStaticBodyDraws(
      world,
      candidates,
      observerM,
      riverToLakeGuids,
      riverToOceanGuids,
      plannedDraws,
      usedDynamicMeshBodyGuids,
    );

    const totalBytes = Math.max(
      WATER_MESH_INSTANCE_STRIDE_BYTES,
      totalInstances * WATER_MESH_INSTANCE_STRIDE_BYTES,
    );
    const mergedInstances = new Uint8Array(totalBytes);
    let byteCursor = 0;
    for (const chunk of instanceChunks) {
      mergedInstances.set(chunk, byteCursor);
      byteCursor += chunk.byteLength;
    }

    return {
      plannedDraws,
      instanceBytes: mergedInstances,
      totalInstances,
      usedDynamicMeshBodyGuids,
    };
  }

  private resolveZoneFarMeshConfig(zoneRecord: WaterResolvedZoneFrameRecord): {
    readonly authoredFarExtentM: number;
    readonly farMaterialKey: string | undefined;
    readonly defaultFarHeightM: number;
    readonly farOwnerIndex: number;
    readonly useFarWithoutOcean: boolean;
  } {
    const zoneAsset = zoneRecord.snapshot.asset;
    const axes = extractWaterZoneScaleAndAxes(zoneRecord.snapshot.worldMatrixM);
    const authoredFarExtentM =
      zoneAsset.farExtentM !== undefined &&
      Math.max(zoneAsset.farExtentM.spanXM, zoneAsset.farExtentM.spanZM) > 0
        ? Math.max(
            zoneAsset.farExtentM.spanXM * axes.scaleX,
            zoneAsset.farExtentM.spanZM * axes.scaleZ,
          )
        : 0;
    const farMaterialKey =
      authoredFarExtentM > 0
        ? (zoneAsset.farMaterialGuid ?? WaterContent.materials['far-mesh'])
        : undefined;
    const defaultFarHeightM =
      zoneAsset.farWaterLevelM !== undefined
        ? transformPoint(zoneRecord.snapshot.worldMatrixM, [0, zoneAsset.farWaterLevelM, 0])[1]
        : axes.originYM;
    const farOwnerIndex =
      zoneAsset.farOwnerBodyGuid !== undefined
        ? (this.frameBodyByGuid.get(zoneAsset.farOwnerBodyGuid)?.bodyRenderIndex ?? 0)
        : 0;
    const useFarWithoutOcean =
      zoneAsset.farExtentM !== undefined &&
      (zoneAsset.farWaterLevelM !== undefined || zoneAsset.farOwnerBodyGuid !== undefined);
    return {
      authoredFarExtentM,
      farMaterialKey,
      defaultFarHeightM,
      farOwnerIndex,
      useFarWithoutOcean,
    };
  }

  private collectZoneQuadTreeBuilderBodies(
    zoneBodies: readonly CollectedWaterBodyRecord[],
    builderBodies: WaterQuadTreeBuilderBody[],
    sigParts: string[],
  ): void {
    for (const cand of zoneBodies) {
      const bodyRecord = this.frameBodyByGuid.get(cand.guid);
      if (bodyRecord === undefined) continue;
      const fluidTagGuid =
        this.adapter.publishedFluidField(cand.guid) !== undefined ? cand.guid : undefined;
      const baseSurfaceMatGuid =
        cand.asset.surfaceMaterialGuid || WaterContent.materials[cand.asset.type];
      const baseRiverToLakeGuid =
        cand.asset.riverToLakeTransitionMaterialGuid ??
        (cand.asset.type === 'river'
          ? WaterContent.materials['river-to-lake-transition']
          : undefined);
      const baseRiverToOceanGuid =
        cand.asset.riverToOceanTransitionMaterialGuid ??
        (cand.asset.type === 'river'
          ? WaterContent.materials['river-to-ocean-transition']
          : undefined);
      const surf = cand.getSurfaceGeometry();
      builderBodies.push({
        bodyType: cand.asset.type,
        materialKey: encodeQuadTreeBucketMaterialKey(baseSurfaceMatGuid, fluidTagGuid),
        riverToLakeMaterialKey: encodeQuadTreeBucketMaterialKey(baseRiverToLakeGuid, fluidTagGuid),
        riverToOceanMaterialKey: encodeQuadTreeBucketMaterialKey(
          baseRiverToOceanGuid,
          fluidTagGuid,
        ),
        boundsM: surf.waveExpandedBoundsM,
        boundsAreWaveExpanded: true,
        overlapMaterialPriority: cand.asset.overlapPriority,
        waterBodyIndex: bodyRecord.bodyRenderIndex,
        surfaceBaseHeightM: cand.constantSurfaceYM,
        maxWaveHeightM: cand.maxWaveHeightM,
        polygonBatchesXZ: surf.polygonBatchesXZ,
        riverBoxesM: surf.riverBoxesM,
      });
      sigParts.push(
        `${cand.guid}#${bodyRecord.bodyRenderIndex}:fl=${fluidTagGuid ?? '0'}:${cand.snapshot.sourceVersion}:${cand.snapshot.sceneGeneration}:${baseSurfaceMatGuid}:${baseRiverToLakeGuid ?? ''}:${baseRiverToOceanGuid ?? ''}:${cand.asset.overlapPriority}:${cand.constantSurfaceYM.toFixed(4)}:${cand.maxWaveHeightM.toFixed(4)}:${surf.waveExpandedBoundsM.minM.join(',')}:${surf.waveExpandedBoundsM.maxM.join(',')}`,
      );
    }
  }

  private getOrBuildZoneQuadTree(
    zoneRecord: WaterResolvedZoneFrameRecord,
    zoneBodies: readonly CollectedWaterBodyRecord[],
    liveKeys: Set<string>,
  ): WaterQuadTree {
    const cacheKey = `${this.primaryViewId}:${zoneRecord.guid}`;
    liveKeys.add(cacheKey);
    const existing = this.zoneQuadTrees.get(cacheKey);
    if (this.currentFrameOffscreen && existing !== undefined) {
      return existing.quadTree;
    }

    const far = this.resolveZoneFarMeshConfig(zoneRecord);
    const builderBodies: WaterQuadTreeBuilderBody[] = [];
    const sigParts: string[] = [
      `w:${zoneRecord.window.quadTreeCenterXZ[0].toFixed(4)},${zoneRecord.window.quadTreeCenterXZ[1].toFixed(4)}`,
      `e:${zoneRecord.window.extentInTilesXZ[0]}x${zoneRecord.window.extentInTilesXZ[1]}@${zoneRecord.window.effectiveTileSizeM.toFixed(4)}`,
      `zb:${zoneRecord.window.zoneBoundsXZ.minM[0].toFixed(3)},${zoneRecord.window.zoneBoundsXZ.minM[1].toFixed(3)},${zoneRecord.window.zoneBoundsXZ.maxM[0].toFixed(3)},${zoneRecord.window.zoneBoundsXZ.maxM[1].toFixed(3)}`,
      `far:${far.farMaterialKey ?? 'none'}:${far.authoredFarExtentM.toFixed(3)}:${far.defaultFarHeightM.toFixed(3)}:${far.farOwnerIndex}:${far.useFarWithoutOcean ? 1 : 0}`,
    ];
    this.collectZoneQuadTreeBuilderBodies(zoneBodies, builderBodies, sigParts);

    const signature = sigParts.join('|');
    if (existing !== undefined && existing.signature === signature) {
      return existing.quadTree;
    }

    const quadTree = buildWaterQuadTreeForWindow(zoneRecord.window, builderBodies, {
      farDistanceMaterialKey: far.farMaterialKey,
      farDistanceMeshExtentM: far.authoredFarExtentM,
      defaultFarDistanceMeshHeightM: far.defaultFarHeightM,
      useFarMeshWithoutOcean: far.useFarWithoutOcean,
      farWaterBodyIndex: far.farOwnerIndex,
    });
    this.zoneQuadTrees.set(cacheKey, { signature, quadTree });
    return quadTree;
  }

  private resolveStoredMeshSubmeshCount(world: World, guid: string): number {
    if (!world.assets) return 1;
    const handle = runtimeAssetReference(world.assets, guid);
    if (handle === undefined || handle <= 0) return 1;
    const mesh = readWaterRegistryAsset<MeshAsset>(world.assets, handle);
    return mesh?.kind === 'mesh' && mesh.submeshes?.length ? mesh.submeshes.length : 1;
  }

  private resolveDirectCookedStaticMeshes(
    world: World,
    candidate: CollectedWaterBodyRecord,
  ): readonly { readonly meshKey: KernelResourceKey; readonly submeshCount: number }[] | undefined {
    const { asset } = candidate;
    // 1. Prefer cooked asset handles already uploaded via host.meshKey (zero duplicate VRAM).
    const directGuids: string[] = [];
    if (asset.customMeshOverrideGuid) directGuids.push(asset.customMeshOverrideGuid);
    else if (candidate.bodyRevision <= 1 && asset.visibleMeshGuid)
      directGuids.push(asset.visibleMeshGuid);
    else if (
      candidate.bodyRevision <= 1 &&
      asset.riverSegmentMeshGuids &&
      asset.riverSegmentMeshGuids.length > 0
    ) {
      directGuids.push(...asset.riverSegmentMeshGuids);
    }

    if (directGuids.length === 0 || this.adapter.host.meshKey === undefined) {
      return undefined;
    }
    const resolved: { readonly meshKey: KernelResourceKey; readonly submeshCount: number }[] = [];
    for (const guid of directGuids) {
      const key = this.adapter.host.meshKey(world, guid);
      if (key === undefined) return undefined;
      resolved.push({
        meshKey: key,
        submeshCount: this.resolveStoredMeshSubmeshCount(world, guid),
      });
    }
    return resolved.length > 0 ? resolved : undefined;
  }

  private uploadDynamicBodyMeshes(
    candidate: CollectedWaterBodyRecord,
    sourceMeshes: readonly {
      readonly mesh: MeshAsset;
      readonly bounds: WaterBounds3D | undefined;
    }[],
  ): readonly CachedDynamicGpuMeshSegment[] {
    const byteSig = sourceMeshes
      .map((entry) => `${entry.mesh.vertices.byteLength}:${entry.mesh.indices?.byteLength ?? 0}`)
      .join(',');
    const sig = `${candidate.snapshot.sourceVersion}:r${candidate.bodyRevision}:${candidate.snapshot.sceneGeneration}:${byteSig}`;
    const existing = this.dynamicBodyMeshes.get(candidate.guid);
    if (existing !== undefined && existing.signature === sig) {
      return existing.segments;
    }

    if (existing !== undefined && !this.adapter.host.source.disposed) {
      for (const seg of existing.segments) {
        this.adapter.host.source.removeMesh(seg.meshKey);
      }
      this.dynamicBodyMeshes.delete(candidate.guid);
    }

    const uploadedSegments: CachedDynamicGpuMeshSegment[] = [];
    for (let idx = 0; idx < sourceMeshes.length; idx++) {
      const srcEntry = sourceMeshes[idx];
      if (srcEntry === undefined) continue;
      const meshKey =
        sourceMeshes.length === 1
          ? `water.body.mesh:${candidate.guid}:v${candidate.snapshot.sourceVersion}:r${candidate.bodyRevision}:g${candidate.snapshot.sceneGeneration}`
          : `water.body.mesh:${candidate.guid}:s${idx}:v${candidate.snapshot.sourceVersion}:r${candidate.bodyRevision}:g${candidate.snapshot.sceneGeneration}`;
      const submeshCount = srcEntry.mesh.submeshes?.length ? srcEntry.mesh.submeshes.length : 1;
      const meshInput = buildKernelMeshInputFromAsset(meshKey, srcEntry.mesh, srcEntry.bounds);
      const uploaded = this.adapter.host.source.ensureMesh(meshInput);
      if (!uploaded.ok) {
        if (!this.adapter.host.source.disposed) {
          for (const prev of uploadedSegments) this.adapter.host.source.removeMesh(prev.meshKey);
        }
        return [];
      }
      uploadedSegments.push({ meshKey, submeshCount });
    }

    const frozenSegments = Object.freeze(uploadedSegments);
    this.dynamicBodyMeshes.set(candidate.guid, { segments: frozenSegments, signature: sig });
    return frozenSegments;
  }

  private resolveStaticBodyMeshes(
    world: World,
    candidate: CollectedWaterBodyRecord,
    usedDynamicMeshBodyGuids: Set<string>,
  ): readonly { readonly meshKey: KernelResourceKey; readonly submeshCount: number }[] {
    const directMeshes = this.resolveDirectCookedStaticMeshes(world, candidate);
    if (directMeshes !== undefined) return directMeshes;

    const runtimeGeo = candidate.getSurfaceGeometry().runtimeGeometry;
    const sourceMeshes: { readonly mesh: MeshAsset; readonly bounds: WaterBounds3D | undefined }[] =
      [];
    if (runtimeGeo?.visibleMesh !== undefined) {
      sourceMeshes.push({ mesh: runtimeGeo.visibleMesh, bounds: runtimeGeo.localBoundsM });
    } else if (runtimeGeo !== undefined && runtimeGeo.riverSegments.length > 0) {
      for (const seg of runtimeGeo.riverSegments) {
        sourceMeshes.push({ mesh: seg.visibleMesh, bounds: seg.boundsM });
      }
    }
    if (sourceMeshes.length === 0) return [];

    usedDynamicMeshBodyGuids.add(candidate.guid);
    return this.uploadDynamicBodyMeshes(candidate, sourceMeshes);
  }

  private buildSimDescriptor(
    fluidField: WaterFluidField | undefined,
    oceanOutput: WaterOceanFftOutput | undefined,
  ): WaterSimDescriptorInput {
    const fluidGridM: readonly [number, number, number, number] =
      fluidField !== undefined && fluidField.extentXZ[0] > 0 && fluidField.extentXZ[1] > 0
        ? [
            fluidField.centerXZ[0],
            fluidField.centerXZ[1],
            fluidField.extentXZ[0],
            fluidField.extentXZ[1],
          ]
        : [0, 0, 0, 0];

    // Grid2D_OceanPatch ScratchModule005 (@ 0x24f6b1): OceanDomainSize = 150.0 cm -> 1.50 m (normalDomainSizeM, NOT 2.50 m domainLengthM).
    const oceanNormalDomainM = oceanOutput?.valid
      ? oceanOutput.normalDomainSizeM > 0
        ? oceanOutput.normalDomainSizeM
        : oceanOutput.domainLengthM
      : 0;
    const oceanMeta: readonly [number, number, number, number] =
      oceanNormalDomainM > 0 ? [oceanNormalDomainM, 1, 0, 1] : [0, 0, 0, 1];

    return { fluidGridM, oceanMeta };
  }

  private resolveSlwTemplateSources(
    world: World,
    handle: number | undefined,
    asset: MaterialAsset | undefined,
  ): CustomSurfaceModelResolveContext['templateSources'] {
    if (!world.assets) return undefined;
    type SlwProjectionLike = {
      readonly sourceTemplate?: {
        readonly sources?: CustomSurfaceModelResolveContext['templateSources'];
      };
    };
    type SlwProjectionRegistryLike = {
      readonly getMaterialProjectionForPayload?: (
        payload: MaterialAsset,
      ) => SlwProjectionLike | undefined;
      readonly getMaterialProjection?: (
        assetHandle: AssetHandle,
      ) =>
        | { readonly ok: true; readonly value: SlwProjectionLike | undefined }
        | { readonly ok: false }
        | SlwProjectionLike
        | undefined;
    };
    const reg = world.assets as SlwProjectionRegistryLike;
    try {
      if (asset !== undefined) {
        const byPayload = reg.getMaterialProjectionForPayload?.(asset);
        if (byPayload?.sourceTemplate?.sources !== undefined) {
          return byPayload.sourceTemplate.sources;
        }
      }
      if (handle !== undefined && handle > 0 && typeof reg.getMaterialProjection === 'function') {
        const raw = reg.getMaterialProjection(handle as AssetHandle);
        if (raw !== undefined && 'ok' in raw) {
          return raw.ok ? raw.value?.sourceTemplate?.sources : undefined;
        }
        return (raw as SlwProjectionLike | undefined)?.sourceTemplate?.sources;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  private resolveStoredSlwMaterial(
    world: World,
    materialGuid: string,
  ): {
    readonly asset: MaterialAsset | undefined;
    readonly revision: number;
    readonly handle?: number;
  } {
    if (world.assets && materialGuid.length > 0) {
      const handle = runtimeAssetReference(world.assets, materialGuid);
      if (handle !== undefined && handle > 0) {
        const direct = runtimeAssets(world.assets, 'direct-snapshot');
        const revRes =
          direct === undefined
            ? (world.assets as WaterRegistryLike).revision?.(handle as AssetHandle)
            : undefined;
        const revision =
          direct !== undefined
            ? readAssetHandleVersion(direct, handle)
            : revRes?.ok
              ? revRes.value
              : 0;
        const mat = readWaterRegistryAsset<MaterialAsset>(world.assets, handle);
        if (mat !== undefined && isSingleLayerWaterMaterialAsset(mat)) {
          return { asset: mat, revision, handle };
        }
        return { asset: undefined, revision, handle };
      }
    }
    return { asset: undefined, revision: 0 };
  }

  private resolveOrRegisterSlwPrograms(
    effectiveAsset: MaterialAsset,
    vertexMode: SlwVertexFactoryMode,
    switches: MaterialStaticSwitches,
    hasFluidVelocity: boolean,
    forwardExtras: boolean,
    switchKey: string,
    resolveContext: CustomSurfaceModelResolveContext,
  ):
    | {
        readonly programs: CompiledSingleLayerWaterProgramSet;
        readonly programKeys: RegisterSingleLayerWaterProgramKeys;
      }
    | undefined {
    const surfaceMod = effectiveAsset.surface?.module ?? '';
    const deformSpec = effectiveAsset.surface?.deformation;
    const deformMod = deformSpec !== undefined ? (deformSpec.module ?? 'default') : 'none';
    const resolveModSourceSignature = (modName: string): string => {
      if (modName.length === 0) return '';
      const reg = resolveContext.shaderRegistry;
      const src =
        reg?.materialTemplateModuleSource?.(modName) ??
        reg?.shaderTemplateSources?.()?.[modName] ??
        resolveContext.templateSources?.project?.[modName] ??
        resolveContext.templateSources?.engine?.[modName];
      if (typeof src !== 'string' || src.length === 0) return 'unloaded';
      let hash = 2166136261;
      for (let i = 0; i < src.length; i++) {
        hash = Math.imul(hash ^ src.charCodeAt(i), 16777619) >>> 0;
      }
      return `${src.length}:${hash.toString(16)}`;
    };
    const templateSig = `${resolveModSourceSignature(surfaceMod)}:${deformMod === 'none' || deformMod === 'default' ? '' : resolveModSourceSignature(deformMod)}`;
    const schemaKey =
      effectiveAsset.parameters
        ?.map(
          (p) =>
            `${p.name}:${p.type}:${'sampleType' in p ? (p.sampleType ?? '') : ''}:${p.default === undefined ? '' : JSON.stringify(p.default)}`,
        )
        .join('|') ?? 'default';
    const programCacheKey = `${surfaceMod}|${deformMod}|${templateSig}|${vertexMode}|sw${switchKey}|${schemaKey}`;
    let programs = this.compiledSlwPrograms.get(programCacheKey);
    if (programs === undefined) {
      programs = compileSingleLayerWaterProgramSet(
        {
          asset: effectiveAsset,
          staticSwitches: switches,
          vertexMode,
          hasFluidVelocity,
          forwardExtras,
        },
        resolveContext,
      );
      this.compiledSlwPrograms.set(programCacheKey, programs);
    }
    const keyPrefix = `water.slw.${vertexMode}`;
    const regCacheKey = `${keyPrefix}:${programs.signature}`;
    let programKeys = this.registeredSlwProgramKeys.get(regCacheKey);
    if (programKeys === undefined) {
      programKeys = registerSingleLayerWaterProgramSet(
        this.adapter.host.source,
        programs,
        keyPrefix,
      );
      if (programKeys === undefined) return undefined;
      this.registeredSlwProgramKeys.set(regCacheKey, programKeys);
    }
    return { programs, programKeys };
  }

  private ensureCompiledSlwBaseMaterial(
    world: World,
    materialGuid: string,
    storedMat: MaterialAsset | undefined,
    storedRev: number,
    storedHandle: number | undefined,
    presetKind: WaterMaterialKind,
    vertexMode: SlwVertexFactoryMode,
    switches: MaterialStaticSwitches,
    hasFluidVelocity: boolean,
  ): CachedCompiledSlwMaterialEntry | undefined {
    const forwardExtras =
      (this.adapter.host.source as { readonly supportsForwardExtras?: boolean })
        .supportsForwardExtras ?? true;
    const effectiveAsset =
      storedMat ??
      createWaterMaterialAsset({
        kind: presetKind,
        staticSwitches: switches,
      });
    const templateSources = this.resolveSlwTemplateSources(world, storedHandle, effectiveAsset);
    const hasTemplateMod =
      templateSources !== undefined &&
      ((effectiveAsset.surface?.module !== undefined &&
        (templateSources.project?.[effectiveAsset.surface.module] !== undefined ||
          templateSources.engine?.[effectiveAsset.surface.module] !== undefined)) ||
        (effectiveAsset.surface?.deformation?.module !== undefined &&
          (templateSources.project?.[effectiveAsset.surface.deformation.module] !== undefined ||
            templateSources.engine?.[effectiveAsset.surface.deformation.module] !== undefined)));
    const switchKey = `${switches.waterBakedSimulation ? 1 : 0}${switches.waterFluidSimulation ? 1 : 0}${hasFluidVelocity ? 1 : 0}${switches.waterOceanPatch ? 1 : 0}${forwardExtras ? 1 : 0}`;
    const cacheKey = `${materialGuid}|r${storedRev}|ts${hasTemplateMod ? 1 : 0}|${presetKind}|${vertexMode}|sw${switchKey}`;
    const cached = this.compiledSlwMaterials.get(cacheKey);
    if (cached !== undefined) return cached;

    const shaderRegistry = (
      world.assets as
        | { readonly shaderRegistry?: CustomSurfaceModelResolveContext['shaderRegistry'] }
        | undefined
    )?.shaderRegistry;
    const resolveContext: CustomSurfaceModelResolveContext = {
      source: this.adapter.host.source,
      asset: effectiveAsset,
      values: effectiveAsset.values ?? {},
      shaderRegistry,
      elapsedSeconds: 0,
      templateSources,
    };

    const resolvedPrograms = this.resolveOrRegisterSlwPrograms(
      effectiveAsset,
      vertexMode,
      switches,
      hasFluidVelocity,
      forwardExtras,
      switchKey,
      resolveContext,
    );
    if (resolvedPrograms === undefined) return undefined;
    const { programs, programKeys } = resolvedPrograms;

    const extraParams = packSingleLayerWaterMaterialParameters(
      programs.paramSlots,
      effectiveAsset.values ?? {},
    );
    const baseMaterialKey = `water.slw.mat:${cacheKey}`;
    const matEnsured = this.adapter.host.source.ensureMaterial({
      key: baseMaterialKey,
      baseColor: [1, 1, 1, 1],
      roughness: 0.02,
      metallic: 0.0,
      transparent: false,
      alphaMode: 'opaque',
      blendMode: 'none',
      noBlending: true,
      depthWrite: true,
      cullMode: 'none',
      queue: SINGLE_LAYER_WATER_KERNEL_QUEUE,
      customShaderKey: programKeys.customShaderKey,
      customDeferredGbufferShaderKey: programKeys.customDeferredGbufferShaderKey,
      compactDeferredShaderKey: programKeys.compactDeferredShaderKey,
      extraParams,
    });
    if (!matEnsured.ok) return undefined;

    const entry: CachedCompiledSlwMaterialEntry = {
      baseMaterialKey,
      programs,
      programKeys,
      storedValues: effectiveAsset.values,
    };
    this.compiledSlwMaterials.set(cacheKey, entry);
    return entry;
  }

  private resolveSlwLayoutFlags(
    layout: readonly KernelCustomMaterialLayoutEntry[],
  ): WaterSlwOptionalTextureOptions {
    let includeFluidTexture = false;
    let includeOceanTexture = false;
    let includeOceanFoamTexture = false;
    for (const entry of layout) {
      if (entry.binding === WATER_MATERIAL_GROUP1_SLOTS.fluidTexture) includeFluidTexture = true;
      else if (entry.binding === WATER_MATERIAL_GROUP1_SLOTS.oceanTexture)
        includeOceanTexture = true;
      else if (entry.binding === WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture)
        includeOceanFoamTexture = true;
    }
    return { includeFluidTexture, includeOceanTexture, includeOceanFoamTexture };
  }

  private resolveSlwMaxGroup1FragmentTextures(): number | undefined {
    const host = this.adapter.host;
    const limit = host.maxSampledTexturesPerShaderStage;
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return undefined;
    const sourceCaps = host.source as {
      readonly supportsForwardExtras?: boolean;
      readonly supportsExtendedLighting?: boolean;
    };
    const group2 = resolveSceneGroup2FragmentSampledTextureCount({
      maxSampledTexturesPerShaderStage: limit,
      maxStorageBuffersPerShaderStage: host.maxStorageBuffersPerShaderStage,
      supportsForwardExtras: sourceCaps.supportsForwardExtras,
      supportsExtendedLighting: sourceCaps.supportsExtendedLighting,
      supportsCubeArrayDepth: host.supportsCubeArrayDepth,
      isGl: !host.supportsScene4Bgl,
    });
    return Math.max(0, limit - group2);
  }

  private countFragmentSampledTextures(layout: readonly KernelCustomMaterialLayoutEntry[]): number {
    let count = 0;
    for (const entry of layout) {
      if (entry.visibility !== 'vertex' && entry.kind.startsWith('texture')) {
        count += 1;
      }
    }
    return count;
  }

  private clampSlwSwitchesToTextureBudget(
    baseFixedTextures: number,
    wantFluidSim: boolean,
    hasFluidVelocity: boolean,
    wantOceanPatch: boolean,
    maxGroup1Tex: number | undefined,
  ): {
    readonly wantFluidSim: boolean;
    readonly hasFluidVelocity: boolean;
    readonly wantOceanPatch: boolean;
    readonly clamped: boolean;
  } {
    if (maxGroup1Tex === undefined) {
      return { wantFluidSim, hasFluidVelocity, wantOceanPatch, clamped: false };
    }
    let fluid = wantFluidSim;
    let fluidVel = hasFluidVelocity;
    let ocean = wantOceanPatch;
    let clamped = false;
    let projected = baseFixedTextures + (fluid ? 1 : 0) + (fluidVel ? 1 : 0) + (ocean ? 1 : 0);
    if (projected > maxGroup1Tex && fluidVel) {
      fluidVel = false;
      projected -= 1;
      clamped = true;
    }
    if (projected > maxGroup1Tex && ocean) {
      ocean = false;
      projected -= 1;
      clamped = true;
    }
    if (projected > maxGroup1Tex && fluid) {
      fluid = false;
      clamped = true;
    }
    return { wantFluidSim: fluid, hasFluidVelocity: fluidVel, wantOceanPatch: ocean, clamped };
  }

  private resolveDrawBindingsAndMaterial(
    world: World,
    drawIdx: number,
    draw: PlannedSurfaceDraw,
    proceduralTextures: WaterProceduralTextures,
    oceanOutput: WaterOceanFftOutput | undefined,
  ):
    | {
        readonly instanceKey: string;
        readonly materialId: number;
        readonly baseKey: string;
        readonly drawSliceIndex: number;
        readonly zoneSliceIndex: number;
        readonly textures: WaterDrawSurfaceTextures;
        readonly extraBindings: readonly KernelStandardMaterialCustomBinding[];
        readonly layoutOptions: WaterSlwOptionalTextureOptions;
      }
    | undefined {
    const bodyFluidField =
      draw.fluidBodyGuid !== undefined
        ? this.adapter.publishedFluidField(draw.fluidBodyGuid)
        : undefined;
    const isFarMesh = draw.presetKind === 'far-mesh';
    const {
      asset: storedMat,
      revision: storedRev,
      handle: storedHandle,
    } = this.resolveStoredSlwMaterial(world, draw.materialGuid);
    const oceanValid = oceanOutput !== undefined && oceanOutput.valid === true;
    const defaultRiverOceanPatch =
      draw.presetKind === 'river' ||
      draw.presetKind === 'river-to-lake-transition' ||
      draw.presetKind === 'river-to-ocean-transition';
    const rawOceanPatch =
      oceanValid &&
      (storedMat?.staticSwitches?.waterOceanPatch !== undefined
        ? storedMat.staticSwitches.waterOceanPatch === true
        : defaultRiverOceanPatch);
    const rawFluidSim = !isFarMesh && bodyFluidField !== undefined;
    const rawFluidVelocity = rawFluidSim && bodyFluidField?.velocityTexture !== undefined;
    const maxGroup1Tex = this.resolveSlwMaxGroup1FragmentTextures();
    const baseFixedTextures = countSlwSchemaFixedFragmentTextures(storedMat);
    const { wantFluidSim, hasFluidVelocity, wantOceanPatch, clamped } =
      this.clampSlwSwitchesToTextureBudget(
        baseFixedTextures,
        rawFluidSim,
        rawFluidVelocity,
        rawOceanPatch,
        maxGroup1Tex,
      );
    if (clamped) this.budgetClampedDraws += 1;

    const switches: MaterialStaticSwitches = {
      waterBakedSimulation: storedMat?.staticSwitches?.waterBakedSimulation === true,
      waterFluidSimulation: wantFluidSim,
      waterOceanPatch: wantOceanPatch,
    };

    const compiledMat = this.ensureCompiledSlwBaseMaterial(
      world,
      draw.materialGuid,
      storedMat,
      storedRev,
      storedHandle,
      draw.presetKind,
      draw.vertexMode,
      switches,
      hasFluidVelocity,
    );
    if (compiledMat === undefined) return undefined;

    const actualFragmentTex = this.countFragmentSampledTextures(
      compiledMat.programs.customMaterialLayout,
    );
    if (maxGroup1Tex !== undefined && actualFragmentTex > maxGroup1Tex) {
      this.budgetDroppedDraws += 1;
      return undefined;
    }

    const layoutOptions = this.resolveSlwLayoutFlags(compiledMat.programs.customMaterialLayout);
    const { textures, extraBindings } = this.buildDrawSurfaceBindings(
      world,
      draw,
      compiledMat,
      wantFluidSim ? bodyFluidField : undefined,
      proceduralTextures,
      wantOceanPatch ? oceanOutput : undefined,
      hasFluidVelocity,
    );

    const bindings = this.adapter.framePool.buildMaterialBindings(
      drawIdx,
      draw.zoneSliceIndex,
      textures,
      extraBindings,
      layoutOptions,
    );
    if (bindings.length === 0) return undefined;

    const instanceKey = `water.slw.inst:${draw.drawKey}`;
    const instRes = this.adapter.host.source.ensureMaterialBindingInstance(
      compiledMat.baseMaterialKey,
      instanceKey,
      bindings,
    );
    if (!instRes.ok) return undefined;
    this.recordUploadedMaterialInstance(instanceKey);

    return {
      instanceKey,
      materialId: instRes.value,
      baseKey: compiledMat.baseMaterialKey,
      drawSliceIndex: drawIdx,
      zoneSliceIndex: draw.zoneSliceIndex,
      textures,
      extraBindings,
      layoutOptions,
    };
  }

  private buildDrawSurfaceBindings(
    world: World,
    draw: PlannedSurfaceDraw,
    compiledMat: CachedCompiledSlwMaterialEntry,
    bodyFluidField: WaterFluidField | undefined,
    proceduralTextures: WaterProceduralTextures,
    oceanOutput: WaterOceanFftOutput | undefined,
    includeFluidVelocity = true,
  ): {
    readonly textures: WaterDrawSurfaceTextures;
    readonly extraBindings: readonly KernelStandardMaterialCustomBinding[];
  } {
    const zoneRecord =
      draw.zoneGuid !== undefined ? this.frameZoneByGuid.get(draw.zoneGuid) : undefined;
    const waterInfoTexId = zoneRecord?.waterInfoTextureId ?? proceduralTextures.neutralWaterInfo;

    const values = compiledMat.storedValues;
    const resolveAuthoredTex = (paramName: string): TextureId | undefined => {
      const ref = extractTextureGuidFromMaterialValue(values?.[paramName]);
      return ref !== undefined ? this.adapter.host.assetTexture(world, ref) : undefined;
    };

    const normalTexId =
      resolveAuthoredTex('waterNormalTexture') ?? proceduralTextures.tilingNormalHeight;
    const foamTexId = resolveAuthoredTex('waterFoamTexture') ?? proceduralTextures.foamTiled;
    const flowNormalTexId =
      resolveAuthoredTex('riverFlowNormalTexture') ?? proceduralTextures.riverFlowNormal;
    const timeNoiseTexId =
      resolveAuthoredTex('riverTimeNoiseTexture') ?? proceduralTextures.lowResNoise;

    const textures: WaterDrawSurfaceTextures = {
      waterInfoTexture: { textureId: waterInfoTexId },
      ...(this.opaqueDepthTextureId !== undefined
        ? { opaqueRawDepth: { textureId: this.opaqueDepthTextureId } }
        : {}),
      foamTexture: { textureId: foamTexId },
      normalTexture: { textureId: normalTexId },
      ...(bodyFluidField !== undefined
        ? {
            fluidTexture: { textureId: bodyFluidField.texture },
            ...(includeFluidVelocity && bodyFluidField.velocityTexture !== undefined
              ? { fluidVelocityTexture: { textureId: bodyFluidField.velocityTexture } }
              : {}),
          }
        : {}),
      ...(oceanOutput?.valid ? { oceanTexture: { textureId: oceanOutput.normalHeight } } : {}),
    };

    const extraBindings: KernelStandardMaterialCustomBinding[] = [
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverFlowNormalTexture,
        kind: 'texture',
        textureId: flowNormalTexId,
      },
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverFlowNormalSampler,
        kind: 'sampler',
        samplerId: proceduralTextures.linearRepeatSampler,
      },
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverTimeNoiseTexture,
        kind: 'texture',
        textureId: timeNoiseTexId,
      },
      {
        binding: WATER_SLW_USER_BINDING_SLOTS.riverTimeNoiseSampler,
        kind: 'sampler',
        samplerId: proceduralTextures.linearRepeatSampler,
      },
    ];

    for (const texParam of compiledMat.programs.customTextureParams) {
      if (texParam.binding <= WATER_SLW_USER_BINDING_SLOTS.riverTimeNoiseSampler) continue;
      const userTexId = resolveAuthoredTex(texParam.name) ?? proceduralTextures.tilingNormalHeight;
      extraBindings.push({
        binding: texParam.binding,
        kind: 'texture',
        textureId: userTexId,
      });
    }
    for (const sampParam of compiledMat.programs.customSamplerParams) {
      if (sampParam.binding <= WATER_SLW_USER_BINDING_SLOTS.riverTimeNoiseSampler) continue;
      extraBindings.push({
        binding: sampParam.binding,
        kind: 'sampler',
        samplerId: proceduralTextures.linearRepeatSampler,
      });
    }

    return { textures, extraBindings };
  }

  private emitPlannedDraws(
    world: World,
    plannedDraws: readonly PlannedSurfaceDraw[],
    proceduralTextures: WaterProceduralTextures,
    oceanOutput: WaterOceanFftOutput | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const nextDrawEntityIds = new Set<number>();
    const nextOverrideEntityNums = new Set<number>();
    const nextMaterialInstances: typeof this.activeDrawMaterialInstances = [];

    for (let drawIdx = 0; drawIdx < plannedDraws.length; drawIdx++) {
      const draw = plannedDraws[drawIdx];
      if (draw === undefined) continue;

      const matInstance = this.resolveDrawBindingsAndMaterial(
        world,
        drawIdx,
        draw,
        proceduralTextures,
        oceanOutput,
      );
      if (matInstance === undefined) continue;
      nextMaterialInstances.push(matInstance);

      if (
        draw.entityOverrideTarget !== undefined &&
        this.adapter.host.setEntityMaterialKeyOverride !== undefined
      ) {
        const entityNum = Number(draw.entityOverrideTarget);
        this.adapter.host.setEntityMaterialKeyOverride(
          draw.entityOverrideTarget,
          0,
          matInstance.instanceKey,
        );
        this.activeEntityOverrides.add(entityNum);
        this.entityHandleByNumber.set(entityNum, draw.entityOverrideTarget);
        nextOverrideEntityNums.add(entityNum);
        continue;
      }

      const derivedEntityId = this.acquireDrawEntityId(draw.drawKey);
      nextDrawEntityIds.add(derivedEntityId);

      const wm = draw.worldMatrix;
      const matSig =
        wm === IDENTITY_MATRIX_F32
          ? 'I'
          : `${wm[0]},${wm[1]},${wm[2]},${wm[4]},${wm[5]},${wm[6]},${wm[8]},${wm[9]},${wm[10]},${wm[12]},${wm[13]},${wm[14]}`;
      const drawSig = `${draw.meshKey}|${matInstance.instanceKey}#${matInstance.materialId}|${draw.submeshIndex}|${draw.castShadow ? 1 : 0}${draw.receiveShadow ? 1 : 0}${draw.frustumCulled ? 1 : 0}|${draw.instanceCount ?? -1}|${matSig}`;
      if (this.lastEmittedDrawSigByEntityId.get(derivedEntityId) !== drawSig) {
        this.lastEmittedDrawSigByEntityId.set(derivedEntityId, drawSig);
        upserts.push({
          entityId: derivedEntityId,
          meshKey: draw.meshKey,
          materialKey: matInstance.instanceKey,
          worldMatrix: draw.worldMatrix,
          submeshIndex: draw.submeshIndex,
          visible: true,
          castShadow: draw.castShadow,
          receiveShadow: draw.receiveShadow,
          frustumCulled: draw.frustumCulled,
          queue: SINGLE_LAYER_WATER_KERNEL_QUEUE,
          ...(draw.instanceCount !== undefined ? { instanceCount: draw.instanceCount } : {}),
        });
      }
    }

    for (const prevEntityId of this.activeDrawEntityIds) {
      if (!nextDrawEntityIds.has(prevEntityId)) {
        removed.push(prevEntityId);
        this.lastEmittedDrawSigByEntityId.delete(prevEntityId);
      }
    }
    for (const [drawKey, entityId] of this.drawEntityIdByKey) {
      if (!nextDrawEntityIds.has(entityId)) {
        this.drawEntityIdByKey.delete(drawKey);
        this.freeDrawEntityIds.push(entityId);
      }
    }

    this.activeDrawEntityIds = nextDrawEntityIds;
    this.pruneStaleMaterialInstances(nextMaterialInstances);
    this.activeDrawMaterialInstances = nextMaterialInstances;
    this.clearStaleEntityOverrides(world, nextOverrideEntityNums);
    this.hasActiveSurfaces = nextDrawEntityIds.size > 0 || nextOverrideEntityNums.size > 0;
  }

  private hasAnimatedSurfacesForCandidates(
    candidates: readonly CollectedWaterBodyRecord[],
    anyFluidActive: boolean,
    oceanOutput: WaterOceanFftOutput | undefined,
  ): void {
    if (!this.hasActiveSurfaces) {
      this.hasActiveAnimatedSurfaces = false;
      return;
    }
    if (anyFluidActive || oceanOutput?.valid) {
      this.hasActiveAnimatedSurfaces = true;
      return;
    }
    for (const cand of candidates) {
      if (
        cand.asset.type === 'river' ||
        (cand.waveSet !== undefined && cand.waveSet.waves.length > 0)
      ) {
        this.hasActiveAnimatedSurfaces = true;
        return;
      }
    }
    this.hasActiveAnimatedSurfaces = false;
  }
}
