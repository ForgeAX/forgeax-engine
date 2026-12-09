import { VIDEO_SOURCE_PROVIDER_KEY } from '@forgeax/engine-graphics-extras';
import { MorphWeights } from '@forgeax/engine-scene';
import { Skin } from '@forgeax/engine-skinning';
import { Terrain } from '@forgeax/engine-terrain';
import { createUiCompositor, type UiCompositorHandle } from '../assembly/ui-compositor';
import type { ViewportHitCapture } from '../assembly/viewport-hit-proxy';
import { cloudMaterialDecoder, cloudMaterialKind } from '../cloud/authoring/assets';
import type { CloudMaterialAsset } from '../cloud/contracts';
import type { ExtractedCloudLayer } from '../cloud/extract';
import { Camera } from '../components/camera';
import { DynamicResolution } from '../components/dynamic-resolution';
import { Instances } from '../components/instances';
import { Tilemap } from '../components/tilemap';
import { VolumetricCloudLayer } from '../components/volumetric-cloud-layer';
import { createClothFeature, createFleshFeature } from '../deformation/feature';
import { getActiveCamera } from '../systems/active-camera';
// Unified `@forgeax/engine-render` ECS + RenderFeature host executing directly on RenderKernel.
// Drives an ECS World through `KernelStandardSceneRenderer` + `KernelRenderGraph`, supporting
// both native `KernelRenderFeature`s and standard `@forgeax/engine-render` `RenderFeature`s
// identically across Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn, and Browser WebGL2 WASM.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  type AtmosphereSkyKernelFeatureHandle,
  type AtmosphereSkyKernelFeatureOptions,
  type AtmosphereSkyRuntimeParams,
  type AutoExposureKernelFeatureHandle,
  type AutoExposureKernelFeatureOptions,
  applyTsrJitterToCamera,
  type BakedFieldKernelFeatureHandle,
  type BakedFieldKernelFeatureOptions,
  type CapsuleShadowKernelFeatureHandle,
  type CapsuleShadowKernelFeatureOptions,
  type CompiledKernelGraphInfo,
  createAtmosphereSkyKernelFeature,
  createAutoExposureKernelFeature,
  createBakedFieldKernelFeature,
  createCapsuleShadowKernelFeature,
  createDebugDrawKernelFeature,
  createDepthOfFieldKernelFeature,
  createDepthPyramidKernelFeature,
  createEditorAssistanceKernelFeature,
  createFroxelVolumetricFogFeature,
  createGtaoKernelFeature,
  createLightShaftsKernelFeature,
  createLumenHwrtKernelFeature,
  createMorphGeometryKernelFeature,
  createOcclusionCullKernelFeature,
  createOitCompositeKernelFeature,
  createPlanarReflectionKernelFeature,
  createPointsLinesKernelFeature,
  createProjectedDecalKernelFeature,
  createSceneVelocityKernelFeature,
  createSmaaKernelFeature,
  createSsrKernelFeature,
  createStereoCompositeKernelFeature,
  createSubsurfaceScatterKernelFeature,
  createTaaKernelFeature,
  createTsrKernelFeature,
  createVfxKernelFeature,
  createWaterAdvancedKernelFeature,
  type DebugDrawBatchSource,
  type DebugDrawKernelFeatureHandle,
  type DebugDrawKernelFeatureOptions,
  type DepthOfFieldKernelFeatureHandle,
  type DepthOfFieldKernelFeatureOptions,
  type DepthOfFieldKernelInspection,
  type DepthPyramidKernelFeatureHandle,
  type DepthPyramidKernelFeatureOptions,
  type EditorAssistanceKernelFeatureHandle,
  type EditorAssistanceKernelFeatureOptions,
  type FrameSubmitReceipt,
  type FroxelVolumetricFogFeatureHandle,
  type FroxelVolumetricFogFeatureOptions,
  type FroxelVolumetricFogInspection,
  type GtaoKernelFeatureHandle,
  type GtaoKernelFeatureOptions,
  type KernelAssetApi,
  type KernelClusterGridSize,
  type KernelClusterLightingStats,
  type KernelError,
  type KernelGpuDeviceObserver,
  type KernelOwnedAssetApi,
  type KernelReadbackResult,
  type KernelRenderFeature,
  type KernelResourceKey,
  type KernelStandardAtmosphereAerialInput,
  type KernelStandardCameraInput,
  type KernelStandardCustomShaderOptions,
  type KernelStandardLightInput,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardPipelineFrame,
  type KernelStandardRendererOptions,
  KernelStandardSceneRenderer,
  type KernelStandardSceneStats,
  type KernelStandardSkyboxInput,
  type KernelStandardTextureInput,
  type KernelSubmitFault,
  kernelErr,
  type LightShaftsKernelFeatureHandle,
  type LightShaftsKernelFeatureOptions,
  type LumenHwrtKernelFeatureHandle,
  type LumenHwrtKernelFeatureOptions,
  type MorphGeometryKernelFeatureHandle,
  type MorphGeometryKernelFeatureOptions,
  type MorphGeometryStats,
  type OcclusionCullKernelFeatureHandle,
  type OcclusionCullKernelFeatureOptions,
  type OitCompositeKernelFeatureHandle,
  type OitCompositeKernelFeatureOptions,
  ok,
  type PlanarReflectionKernelFeatureHandle,
  type PlanarReflectionKernelFeatureOptions,
  type PointsLinesKernelFeatureHandle,
  type ProjectedDecalDrawInput,
  type ProjectedDecalKernelFeatureHandle,
  type ProjectedDecalKernelFeatureOptions,
  type RenderKernelExecutionTarget,
  type Result,
  resolveDofSceneExtent,
  resolveRenderScaledExtent,
  type SceneVelocityKernelFeatureHandle,
  type SmaaKernelFeatureHandle,
  type SmaaKernelFeatureOptions,
  type SsrKernelFeatureHandle,
  type SsrKernelFeatureOptions,
  type StereoCompositeKernelFeatureHandle,
  type StereoCompositeKernelFeatureOptions,
  type SubsurfaceScatterKernelFeatureHandle,
  type SubsurfaceScatterKernelFeatureOptions,
  type TaaKernelFeatureHandle,
  type TaaKernelFeatureOptions,
  TEXTURE_FORMAT_BGRA8_UNORM,
  TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  TEXTURE_FORMAT_DEPTH24_PLUS,
  TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_R32_FLOAT,
  TEXTURE_FORMAT_RG8_UNORM,
  TEXTURE_FORMAT_RG11B10_UFLOAT,
  TEXTURE_FORMAT_RG16_FLOAT,
  TEXTURE_FORMAT_RG32_FLOAT,
  TEXTURE_FORMAT_RGB10A2_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  TemporalHistoryPool,
  type TextureFormatCode,
  type TextureId,
  type TextureOrTempId,
  type TsrKernelFeatureHandle,
  type TsrKernelFeatureOptions,
  type VfxKernelFeatureHandle,
  type VfxKernelFeatureOptions,
  type WasmWgpuKernelCanvas,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
  type WaterAdvancedKernelFeatureHandle,
  type WaterAdvancedKernelFeatureOptions,
} from '@forgeax/engine-render-kernel';
import {
  LIGHT_FUNCTION_PROJECTION_WGSL,
  LIGHT_MODIFIER_PROJECTION_WGSL,
} from '@forgeax/engine-shader';
import type { AssetHandle, RenderTextureSourceToken } from '@forgeax/engine-types';
import { createBarrelDistortionMapping } from '../barrel-distortion';
import type { CapsuleShadowInspection } from '../capsule-shadow/inspection';
import {
  CLOUD_KERNEL_FEATURE,
  type CloudKernelFeatureHandle,
  createCloudKernelFeature,
} from '../cloud/kernel-feature';
import { BarrelDistortion } from '../components/barrel-distortion';
import { CAMERA_PROJECTION_ORTHOGRAPHIC } from '../components/camera';
import { Lines } from '../components/lines';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Points } from '../components/points';
import { StereoCamera } from '../components/stereo-camera';
import { ProjectedDecal } from '../decals/component';
import { extractProjectedDecals } from '../decals/extract';
import { resolveVisibility } from '../extract/visibility';
import type { SubmittedEditorAssistanceFrame } from '../features/editor-assistance/picking';
import type { RenderFeature, RenderFeatureDiagnostics } from '../features/types';
import { type GiDiagnostics, LUMEN_HWRT_FEATURE_IDENTITY } from '../inspection-types';
import type { StandardGiProfile } from '../pipeline/standard-profile';
import type { FrameReceipt } from '../render-contract';
import type { PreparedExtractContext } from '../render-system-extract';
import type { SurfaceDynamicInputFrame } from '../surface/dynamic-input';
import { createTerrainReceiptOwner } from '../terrain/submitted';
import type { ViewportOutputInspection, ViewportOutputMode } from '../viewport-output-contract';
import {
  createWaterFluidKernelFeature,
  WATER_FLUID_FEATURE_IDENTITY,
  type WaterFluidField,
  type WaterFluidKernelFeatureHandle,
} from '../water/fluid-kernel-feature';
import {
  createWaterOceanFftKernelFeature,
  WATER_OCEAN_FEATURE_IDENTITY,
  type WaterOceanFftKernelFeatureHandle,
  type WaterOceanFftOutput,
} from '../water/ocean-fft-kernel-feature';
import {
  createWaterInfoKernelFeature,
  type WaterInfoKernelFeatureHandle,
  type WaterInfoPublished,
} from '../water/water-info-kernel-feature';
import { WATER_INFO_FEATURE_IDENTITY } from '../water/water-info-publication-work';
import { type KernelDisplayCameraView, KernelDisplayCameraViews } from './display-camera-views';
import type { ActiveMediumSurfaceArtifact, PublishedCanvasFrameInput } from './ecs-asset-sync';
import {
  type EcsAutowireHostAdapter,
  EcsAutowireSync,
  type EcsLumenAutowireConfig,
} from './ecs-autowire-sync';
import {
  type CameraPostEffectsHostAdapter,
  EcsCameraPostEffectsSync,
} from './ecs-camera-post-effects-sync';
import type { ShaderSourceProviderLike } from './ecs-custom-surface-sync';
import {
  EcsEditorAssistanceSync,
  type EditorAssistanceHostAdapter,
} from './ecs-editor-assistance-sync';
import { EcsEnvSync } from './ecs-env-sync';
import type { KernelExternalTextureResolver } from './ecs-external-texture-sync';
import { type ExtractedKernelWorldView, extractWorldViewToKernel } from './ecs-extract';
import { EcsMediumFrameSync, type SurfaceDynamicInputStats } from './ecs-medium-frame-sync';
import { EcsMotionBlurSync } from './ecs-motion-blur-sync';
import { EcsOutlineSync, type OutlineHostAdapter } from './ecs-outline-sync';
import { EcsPointsLinesSync } from './ecs-points-lines-sync';
import {
  EcsReflectionSync,
  type ReflectionHostAdapter,
  type ReflectionSyncStatus,
} from './ecs-reflection-sync';
import { EcsSceneSource, type EcsSceneSourceOptions } from './ecs-scene-source';
import { EcsSceneVelocitySync } from './ecs-scene-velocity-sync';
import {
  collectOitClaimedEntities,
  EcsSubsystemsSync,
  resolveDirectionalShadowTargets,
  type SubsystemsHostAdapter,
  type SubsystemsSyncStatus,
} from './ecs-subsystems-sync';
import { collectSubmittedTerrainSectionsWithLod } from './ecs-terrain-lod-sync';
import { EcsVisibleSurfaceTracker } from './ecs-visible-surface';
import {
  EcsWaterFluidSync,
  type WaterFluidSyncHostAdapter,
  type WaterFluidSyncStatus,
} from './ecs-water-fluid-sync';
import {
  EcsWaterInfoSync,
  type WaterInfoSyncHostAdapter,
  type WaterInfoSyncStatus,
} from './ecs-water-info-sync';
import {
  EcsWaterOceanSync,
  type WaterOceanSyncHostAdapter,
  type WaterOceanSyncStatus,
} from './ecs-water-ocean-sync';
import {
  type AdaptedFeatureBatchView,
  type AdaptedRenderFeatureRuntime,
  adaptRenderFeatureToKernel,
} from './feature-bridge';
import { resolveShaderFromRegistry } from './feature-bridge-predicates';
import {
  KernelGiController,
  type KernelGiHostAdapter,
  standardGiFromLumenConfig,
} from './gi-controller';
import { KernelLightFunctionAtlas } from './light-function-atlas';
import { KernelIdLightFunctionAtlas } from './light-function-atlas-ids';
import { KernelLightModifiers } from './light-modifiers';
import { FEATURE_VIEWPORT_OUTPUT, KernelViewportOutputController } from './viewport-output-feature';

const GPU_TO_KERNEL_TEXTURE_FORMAT: Readonly<Record<string, TextureFormatCode>> = {
  rgba8unorm: TEXTURE_FORMAT_RGBA8_UNORM,
  'rgba8unorm-srgb': TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  bgra8unorm: TEXTURE_FORMAT_BGRA8_UNORM,
  'bgra8unorm-srgb': TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  rgba16float: TEXTURE_FORMAT_RGBA16_FLOAT,
  rgba32float: TEXTURE_FORMAT_RGBA32_FLOAT,
  rg11b10ufloat: TEXTURE_FORMAT_RG11B10_UFLOAT,
  rgb10a2unorm: TEXTURE_FORMAT_RGB10A2_UNORM,
  r8unorm: TEXTURE_FORMAT_R8_UNORM,
  rg8unorm: TEXTURE_FORMAT_RG8_UNORM,
  r16float: TEXTURE_FORMAT_R16_FLOAT,
  rg16float: TEXTURE_FORMAT_RG16_FLOAT,
  r32float: TEXTURE_FORMAT_R32_FLOAT,
  rg32float: TEXTURE_FORMAT_RG32_FLOAT,
  depth24plus: TEXTURE_FORMAT_DEPTH24_PLUS,
  'depth24plus-stencil8': TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  depth32float: TEXTURE_FORMAT_DEPTH32_FLOAT,
};

export interface KernelRenderHostOptions extends KernelStandardRendererOptions {
  readonly sceneSourceNamespace?: string | undefined;
  readonly resolveSkin?: EcsSceneSourceOptions['resolveSkin'];
  /** Automatically sync `MeshAsset`/`MaterialAsset`/`TextureAsset` from `world.assets` (default `true`). */
  readonly autoSyncAssets?: boolean | undefined;
  /** Automatically drive AtmosphereSky/GTAO/SSR/TAA/TSR/SMAA/VolumetricFog/VolumetricMedia/LumenHwrt from ECS components (default `true`). */
  readonly autoSyncEcsFeatures?: boolean | undefined;
  /** Optional declarative auto-wiring for native Hardware Ray-Traced Lumen GI & Reflections. */
  readonly lumenHwrt?: EcsLumenAutowireConfig | undefined;
  /** Unified Global Illumination configuration (`StandardProfile.gi`). Takes precedence over `lumenHwrt`. */
  readonly gi?: StandardGiProfile | undefined;
}

export interface KernelRenderHostAttachOptions {
  readonly namespace?: string | undefined;
  readonly resolveSkin?: EcsSceneSourceOptions['resolveSkin'];
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly autoSyncAssets?: boolean | undefined;
  readonly autoSyncEcsFeatures?: boolean | undefined;
  readonly lumenHwrt?: EcsLumenAutowireConfig | undefined;
  readonly gi?: StandardGiProfile | undefined;
}

export interface KernelRenderWorldOptions {
  readonly width: number;
  readonly height: number;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly readbackTicketId?: number | undefined;
  readonly hdrReadbackTicketId?: number | undefined;
  readonly ldrReadbackTicketId?: number | undefined;
  readonly visibleSurfaceReadbackTicketId?: number | undefined;
  readonly outputTextureId?: TextureOrTempId | undefined;
  readonly outputTextureFormats?: readonly GPUTextureFormat[] | undefined;
  readonly outputColorLayer?: number | undefined;
  readonly excludedEntities?: ReadonlySet<import('@forgeax/engine-ecs').EntityHandle> | undefined;
  readonly cameraEntity?: import('@forgeax/engine-ecs').EntityHandle | undefined;
  readonly snapshotCopies?:
    | import('@forgeax/engine-render-kernel').KernelStandardFrameInput['snapshotCopies']
    | undefined;
  readonly extraReadbacks?:
    | import('@forgeax/engine-render-kernel').KernelStandardFrameInput['extraReadbacks']
    | undefined;
  readonly userData?: unknown;
  readonly deviceGeneration?: number | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
  /** Name of the display view, as the water system names views. Defaults to `main`. */
  readonly viewIdentity?: string | undefined;
  /** Shared by the display and offscreen views submitted for one renderer frame. */
  readonly frameId?: number | undefined;
  readonly lightFunctionCameraPositions?:
    | readonly (readonly [number, number, number])[]
    | undefined;
  readonly displayCameraViews?: readonly KernelDisplayCameraView[] | undefined;
  readonly renderPath?: 'auto' | 'forward' | 'deferred' | undefined;
  readonly maxLocalLights?: number | undefined;
  readonly clusterGrid?: KernelClusterGridSize | undefined;
  readonly compositeOnly?: boolean | undefined;
  readonly subsurfaceQuality?: 'low' | 'high' | undefined;
  readonly visibleSurface?: boolean | undefined;
  readonly forwardPrepass?: boolean | undefined;
  readonly directOutput?: boolean | undefined;
  readonly sceneHdrFormat?: 'rgba16float' | 'rg11b10ufloat' | undefined;
  readonly forwardInlineSsr?:
    | {
        readonly enabled: boolean;
        readonly maxDistance: number;
        readonly thickness: number;
        readonly maxRoughness: number;
        readonly historyVersion?: number | undefined;
      }
    | undefined;
  readonly forwardFullDepthSsao?:
    | {
        readonly enabled: boolean;
        readonly radius: number;
        readonly bias: number;
        readonly intensity: number;
      }
    | undefined;
  readonly geometryLane?: 'automatic' | 'direct' | undefined;
  readonly deferredAo?:
    | {
        readonly enabled: boolean;
        readonly method?: 'ssao' | 'gtao' | undefined;
        readonly radius?: number | undefined;
        readonly intensity?: number | undefined;
        readonly power?: number | undefined;
        readonly bias?: number | undefined;
        readonly fadeDistance?: number | undefined;
        readonly fadeRadius?: number | undefined;
        readonly falloffEnd?: number | undefined;
        readonly thicknessBlend?: number | undefined;
        readonly numAngles?: number | undefined;
        readonly filterWidth?: number | undefined;
        readonly qualityPermutation?: number | undefined;
        readonly spatialFilter?: boolean | undefined;
        readonly temporalFilter?: boolean | undefined;
        readonly temporalBlendWeight?: number | undefined;
        readonly downsample?: boolean | undefined;
        readonly useNormals?: boolean | undefined;
        readonly execution?: 'compute' | 'fragment' | undefined;
      }
    | undefined;
  readonly deferredSsr?:
    | {
        readonly enabled: boolean;
        readonly maxDistance?: number | undefined;
        readonly thickness?: number | undefined;
        readonly maxRoughness?: number | undefined;
        readonly resolutionScale?: number | undefined;
      }
    | undefined;
  readonly mrtGBuffer?: boolean | undefined;
  readonly compactGbuffer?: boolean | undefined;
  readonly compactGbufferChannels?: boolean | undefined;
  readonly projectedDirectionalShadow?: boolean | undefined;
  readonly forwardScreenShadow?:
    | {
        readonly enabled: boolean;
        readonly ambientOcclusion?: boolean | undefined;
        readonly aoRadius?: number | undefined;
        readonly aoIntensity?: number | undefined;
        readonly aoStrength?: number | undefined;
        readonly aoBias?: number | undefined;
        readonly gatherSpot?: boolean | undefined;
        readonly viewFade?: boolean | undefined;
        readonly pointShadowsPublished?: boolean | undefined;
      }
    | undefined;
  readonly gbufferNormalMode?: 'view' | 'view-packed' | 'world' | undefined;
  /** Optional scene-domain render scale in `[0.5, 1.0]` (defaults to active TSR render scale or `1.0`). */
  readonly renderScale?: number | undefined;
  /** Effective display output gamut for the tonemap/output pass (default `'srgb'`). */
  readonly outputColorSpace?: 'srgb' | 'display-p3' | undefined;
  /** When true, routes LensFlare optical glare consumer through `standard-output-v1` portable contract. */
  readonly portableOutputContract?: boolean | undefined;
  /** Optional RenderProfile veto for screen-space contact shadows (`false` disables). */
  readonly contactShadows?: boolean | undefined;
  /** When false, suppresses specular IBL and sky specular reflectance while retaining diffuse skylight. */
  readonly ibl?: boolean | undefined;
  /** Optional extra lights (e.g. from a peer `ThreeSceneSource`) merged with ECS lights. */
  readonly extraLights?:
    | readonly import('@forgeax/engine-render-kernel').KernelStandardLightInput[]
    | undefined;
}

const FRUSTUM_PLANE_SIGNS: readonly (readonly [number, number])[] = [
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [2, 1],
  [2, -1],
];

function extractNormalizedFrustumPlanes(
  vp: ArrayLike<number> | undefined,
  out: Float64Array,
): boolean {
  if (vp === undefined || vp.length < 16) return false;
  for (let p = 0; p < 6; p++) {
    const [row, sign] = FRUSTUM_PLANE_SIGNS[p] as readonly [number, number];
    const a = (vp[3] as number) + sign * (vp[row] as number);
    const b = (vp[7] as number) + sign * (vp[4 + row] as number);
    const c = (vp[11] as number) + sign * (vp[8 + row] as number);
    const d = (vp[15] as number) + sign * (vp[12 + row] as number);
    const len = Math.hypot(a, b, c);
    if (!Number.isFinite(len) || len < 1e-8) return false;
    const inv = 1 / len;
    const base = p * 4;
    out[base] = a * inv;
    out[base + 1] = b * inv;
    out[base + 2] = c * inv;
    out[base + 3] = d * inv;
  }
  return true;
}

function sphereIntersectsPlanes(
  planes: Float64Array,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): boolean {
  for (let p = 0; p < 24; p += 4) {
    const dist =
      (planes[p] as number) * cx +
      (planes[p + 1] as number) * cy +
      (planes[p + 2] as number) * cz +
      (planes[p + 3] as number);
    if (dist < -radius) return false;
  }
  return true;
}

function punctualLightIntersectsFrustum(
  l: import('@forgeax/engine-render-kernel').KernelStandardLightInput,
  planes: Float64Array,
): boolean {
  if (l.castShadow === true || (l.kind !== 'point' && l.kind !== 'spot')) return true;
  const pos = l.position;
  const range = l.range;
  if (pos === undefined || range === undefined || !(range > 0 && range < 1e7)) return true;
  let cx = pos[0];
  let cy = pos[1];
  let cz = pos[2];
  const ha = l.sourceHalfAxis;
  const ext = (l.sourceRadius ?? 0) + (ha === undefined ? 0 : Math.hypot(ha[0], ha[1], ha[2]));
  let radius = range + ext;
  if (l.kind === 'spot' && ext === 0 && l.direction !== undefined && (l.outerConeCos ?? 0) > 0.71) {
    const [dx, dy, dz] = l.direction;
    const dLen = Math.hypot(dx, dy, dz);
    if (dLen > 1e-6) {
      const s = range / (2 * Math.min(1, l.outerConeCos as number));
      cx += (dx / dLen) * s;
      cy += (dy / dLen) * s;
      cz += (dz / dLen) * s;
      radius = s;
    }
  }
  return sphereIntersectsPlanes(planes, cx, cy, cz, radius);
}

function cullFinitePunctualLightsByFrustum(
  lights: readonly import('@forgeax/engine-render-kernel').KernelStandardLightInput[],
  viewProj: ArrayLike<number> | undefined,
  planesScratch: Float64Array,
): readonly import('@forgeax/engine-render-kernel').KernelStandardLightInput[] {
  if (lights.length <= 8 || !extractNormalizedFrustumPlanes(viewProj, planesScratch)) {
    return lights;
  }
  let culled: import('@forgeax/engine-render-kernel').KernelStandardLightInput[] | undefined;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i] as import('@forgeax/engine-render-kernel').KernelStandardLightInput;
    const keep = punctualLightIntersectsFrustum(l, planesScratch);
    if (!keep && culled === undefined) {
      culled = lights.slice(0, i);
    } else if (keep && culled !== undefined) {
      culled.push(l);
    }
  }
  return culled ?? lights;
}

function mergeExcludedEntities(
  a: ReadonlySet<import('@forgeax/engine-ecs').EntityHandle> | undefined,
  b: ReadonlySet<import('@forgeax/engine-ecs').EntityHandle> | undefined,
): ReadonlySet<import('@forgeax/engine-ecs').EntityHandle> | undefined {
  if (b === undefined || b.size === 0) return a;
  if (a === undefined || a.size === 0) return b;
  const combined = new Set(a);
  for (const e of b) combined.add(e);
  return combined;
}

/** How the water Scene plugin names a water body entity in fluid plans. */
const SCENE_BODY_PREFIX = 'scene-entity:';
// Tickets of the occlusion statistics read-backs; far from the small ids callers pick.
const OCCLUSION_STATISTICS_TICKET_BASE = 0x7c00_0000;

/** What the GPU occlusion test did in one frame's main opaque list. */
export interface KernelOcclusionStatistics {
  /** False when the frame drew its opaque list directly (no usable pyramid, multisampled). */
  readonly tested: boolean;
  /** Instance slots of the list. */
  readonly candidates: number;
  /** Rows the first test, against the previous frame's depth, did not draw. */
  readonly rejectedByFirstTest: number;
  /** Rows not drawn at all: also behind the depth the first pass drew. */
  readonly culled: number;
  readonly visible: number;
}

export class KernelRenderHost {
  readonly renderer: KernelStandardSceneRenderer;
  private readonly kernel: RenderKernelExecutionTarget;
  readonly ecsSource: EcsSceneSource;
  private readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  private readonly lightFunctionAtlas: KernelLightFunctionAtlas | KernelIdLightFunctionAtlas;
  private readonly lightModifiers: KernelLightModifiers | undefined;
  private readonly displayCameraViews: KernelDisplayCameraViews;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly outputFormat: GPUTextureFormat;
  private readonly ownsRenderer: boolean;
  private readonly autoSyncEcsFeatures: boolean;
  private readonly autowireSync: EcsAutowireSync;
  private readonly autowireAdapter: EcsAutowireHostAdapter;
  private readonly envSync: EcsEnvSync;
  private readonly reflectionSync = new EcsReflectionSync();
  private readonly mediumFrameSync = new EcsMediumFrameSync();
  private readonly reflectionAdapter: ReflectionHostAdapter;
  private renderTargetResolver:
    | ((
        world: World,
        sharedRefId: number,
      ) =>
        | {
            readonly textureId: TextureId;
            readonly width: number;
            readonly height: number;
            readonly format: GPUTextureFormat;
          }
        | undefined)
    | undefined;
  private readonly subsystemsSync = new EcsSubsystemsSync();
  private readonly subsystemsAdapter: SubsystemsHostAdapter;
  private readonly editorAssistanceSync = new EcsEditorAssistanceSync();
  private readonly editorAssistanceAdapter: EditorAssistanceHostAdapter;
  private readonly outlineSync = new EcsOutlineSync();
  private readonly outlineAdapter: OutlineHostAdapter;
  private pointsLinesSync: EcsPointsLinesSync | undefined;
  private pointsLinesHandle: PointsLinesKernelFeatureHandle | undefined;
  private pointsLinesEnabled = false;
  private sceneVelocitySync: EcsSceneVelocitySync | undefined;
  private readonly visibleSurfaceTracker = new EcsVisibleSurfaceTracker();
  private lastVisibleSurfaceRecords: Uint32Array = new Uint32Array(0);
  private wasVisibleSurfaceActive = false;
  private sceneVelocityHandle: SceneVelocityKernelFeatureHandle | undefined;
  private sceneVelocityEnabled = false;
  private sceneVelocityGpuDriven = false;
  private featureDeviceGeneration = 1;
  private taaFeatureActive = false;
  private volumetricFogHandle: FroxelVolumetricFogFeatureHandle | undefined;
  private tsrFeatureActive = false;
  private readonly cameraPostEffectsSync = new EcsCameraPostEffectsSync();
  private readonly cameraPostEffectsAdapter: CameraPostEffectsHostAdapter;
  private readonly motionBlurSync = new EcsMotionBlurSync();
  private readonly viewportOutput: KernelViewportOutputController;
  private readonly adaptedFeatures = new Map<string, AdaptedRenderFeatureRuntime>();
  private hadFeatureShadowCasters = false;
  private fallbackShaderRegistry: unknown;
  private featureErrorListener: ((error: unknown) => void) | undefined;
  private readonly ownedFeatureDisposers = new Map<string, () => void>();
  private historyPool: TemporalHistoryPool | undefined;
  private lastRenderedWorld: World | undefined;
  private temporalJitterFrame = 0;
  private debugDrawHandle: DebugDrawKernelFeatureHandle | undefined;
  private tsrHandle: TsrKernelFeatureHandle | undefined;
  private readonly waterOceanSync = new EcsWaterOceanSync();
  private readonly waterOceanAdapter: WaterOceanSyncHostAdapter = {
    enableWaterOceanFft: (name) => this.enableWaterOceanFft(name),
    setFeatureEnabled: (name, enabled) => this.setFeatureEnabled(name, enabled),
    waterOceanNoise: (world, guid) => {
      const owner = (world as { readonly assets?: Parameters<typeof runtimeAssetReference>[0] })
        .assets;
      const handle = owner === undefined ? undefined : runtimeAssetReference(owner, guid);
      return handle === undefined
        ? undefined
        : this.ecsSource.resolveTextureAssetId(world, this.renderer, handle);
    },
    readbackTicket: (ticketId) => this.readbackTicket(ticketId),
  };
  private readonly waterInfoSync = new EcsWaterInfoSync();
  private readonly waterInfoAdapter: WaterInfoSyncHostAdapter = {
    enableWaterInfo: () => this.enableWaterInfo(),
    setFeatureEnabled: (name, enabled) => this.setFeatureEnabled(name, enabled),
  };
  private readonly waterFluidSync = new EcsWaterFluidSync();
  private readonly waterFluidAdapter: WaterFluidSyncHostAdapter = {
    enableWaterFluid: () => this.enableWaterFluid(),
    waterFluidBed: (bodyGuid) =>
      bodyGuid.startsWith(SCENE_BODY_PREFIX)
        ? this.ecsSource.waterFluidBed(
            this.renderer,
            Number(bodyGuid.slice(SCENE_BODY_PREFIX.length)),
          )
        : undefined,
    readbackTicket: (ticketId) => this.readbackTicket(ticketId),
    setFeatureEnabled: (name, enabled) => this.setFeatureEnabled(name, enabled),
  };
  private autoExposureHandle: AutoExposureKernelFeatureHandle | undefined;
  private atmosphereHandle: AtmosphereSkyKernelFeatureHandle | undefined;
  private atmosphereOverrideActive = false;
  private atmosphereOverrideSavedParams: AtmosphereSkyRuntimeParams | undefined;
  private atmosphereOverrideAerial: KernelStandardAtmosphereAerialInput | undefined;
  private gtaoHandle: GtaoKernelFeatureHandle | undefined;
  private dofHandle: DepthOfFieldKernelFeatureHandle | undefined;
  private dofEnabled = false;
  private capsuleShadowHandle: CapsuleShadowKernelFeatureHandle | undefined;
  private capsuleShadowEnabled = false;
  private lastCapsuleShadowInspection: CapsuleShadowInspection | undefined;
  private morphGeometryHandle: MorphGeometryKernelFeatureHandle | undefined;
  private projectedDecalHandle: ProjectedDecalKernelFeatureHandle | undefined;
  private projectedDecalEnabled = false;
  private terrainReceiptOwner: ReturnType<typeof createTerrainReceiptOwner> | undefined;
  private cachedColorLut:
    | {
        readonly handle: number;
        readonly dataRef: Uint8Array;
        readonly size: number;
        readonly textureId: TextureId;
      }
    | undefined;
  private lastCameraPosition: readonly [number, number, number] = [0, 0, 0];
  private requiresGBuffer = false;
  private frameNumber = 0;
  private frameBatchDepth = 0;
  private batchFrameScopeConsumed = false;
  private batchReflectionSynced = false;
  private batchFeaturesPrepared = false;
  private readonly batchExecutedPassNames: string[] = [];
  private pendingPublishedFeatures: ReadonlyMap<string, unknown> | undefined;
  private pendingBatchNotifyStatus: FrameSubmitReceipt['status'] | undefined;
  private lumenActive = false;
  private bakedFieldHandle: BakedFieldKernelFeatureHandle | undefined;
  private roughRefractionEnabled = true;
  private readonly giController = new KernelGiController();
  private readonly giAdapter: KernelGiHostAdapter;
  private readonly frustumPlanesScratch = new Float64Array(24);

  private constructor(
    renderer: KernelStandardSceneRenderer,
    kernel: RenderKernelExecutionTarget,
    ecsSource: EcsSceneSource,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
    ownsRenderer: boolean,
    autoSyncEcsFeatures: boolean,
    lumenHwrt: EcsLumenAutowireConfig | undefined,
    gi: StandardGiProfile | undefined,
  ) {
    this.renderer = renderer;
    this.kernel = kernel;
    this.displayCameraViews = new KernelDisplayCameraViews(renderer);
    this.ecsSource = ecsSource;
    // Water bodies are named by the fluid plans as `scene-entity:<entity>`.
    ecsSource.setWaterFluidFields((body) => this.waterFluidField(body));
    ecsSource.setWaterOceanField((name) => this.waterOceanSync.published(name));
    ecsSource.setWaterZoneBed((zoneGuid) => this.waterInfoSync.bed(zoneGuid));
    this.assets = assets;
    this.lightFunctionAtlas =
      assets.sceneLighting !== undefined
        ? new KernelIdLightFunctionAtlas(assets, assets.sceneLighting, renderer)
        : new KernelLightFunctionAtlas(assets, renderer);
    this.lightModifiers =
      assets.sceneLighting !== undefined
        ? new KernelLightModifiers({ assets, lighting: assets.sceneLighting, renderer })
        : undefined;
    this.hdrFormat = hdrFormat;
    this.outputFormat = outputFormat;
    this.ownsRenderer = ownsRenderer;
    this.autoSyncEcsFeatures = autoSyncEcsFeatures;
    this.autowireSync = new EcsAutowireSync();
    const hostSelf = this;
    this.autowireAdapter = {
      get outputFormat() {
        return hostSelf.outputFormat;
      },
      enableAtmosphereSky: (opts) => this.enableAtmosphereSky(opts),
      enableGtao: (opts) => this.enableGtao(opts),
      enableSsr: (opts) => this.enableSsr(opts),
      enableTaa: (opts) => this.enableTaa(opts),
      enableTsr: (opts) => this.enableTsr(opts),
      enableAutoExposure: (opts) => this.enableAutoExposure(opts),
      enableSmaa: (opts) => this.enableSmaa(opts),
      enableVolumetricFog: (opts) => this.enableVolumetricFog(opts),
      resolveVolumeTextureId: (world, handle) =>
        this.ecsSource.resolveMaterialTextureId(
          world,
          this.renderer,
          { texture: handle as AssetHandle<'texture'> },
          handle,
        ),
      enableLumenHwrt: (opts) => this.enableLumenHwrt(opts),
      setFeatureEnabled: (name, enabled) => this.setFeatureEnabled(name, enabled),
      invalidateFeatureGraph: () => this.renderer.invalidateFeatureGraph(),
    };
    this.envSync = new EcsEnvSync();
    this.reflectionAdapter = {
      hdrFormat,
      kernel: this.kernel,
      get outputFormat() {
        return hostSelf.outputFormat;
      },
      resolveRenderTarget: (world, sharedRefId) => this.renderTargetResolver?.(world, sharedRefId),
      enablePlanarReflection: (opts) => this.enablePlanarReflection(opts),
      setFeatureEnabled: (name, enabled) => this.setFeatureEnabled(name, enabled),
      snapshotAtmosphere: () => {
        if (this.atmosphereHandle === undefined) return undefined;
        return {
          params: this.atmosphereHandle.getSnapshot?.(),
          aerial: this.autowireSync.getAtmosphereAerialInput(),
        };
      },
      pushAtmosphereOverride: (rawSnapshot) => {
        const snap = rawSnapshot as
          | {
              readonly params?: AtmosphereSkyRuntimeParams | undefined;
              readonly aerial?: KernelStandardAtmosphereAerialInput | undefined;
            }
          | undefined;
        if (snap === undefined || this.atmosphereHandle === undefined) return;
        this.atmosphereOverrideSavedParams = this.atmosphereHandle.getSnapshot?.();
        if (snap.params !== undefined) {
          this.atmosphereHandle.setParams(snap.params);
        }
        this.atmosphereOverrideAerial = snap.aerial;
        this.atmosphereOverrideActive = true;
      },
      popAtmosphereOverride: () => {
        if (!this.atmosphereOverrideActive) return;
        if (
          this.atmosphereHandle !== undefined &&
          this.atmosphereOverrideSavedParams !== undefined
        ) {
          this.atmosphereHandle.setParams(this.atmosphereOverrideSavedParams);
        }
        this.atmosphereOverrideSavedParams = undefined;
        this.atmosphereOverrideAerial = undefined;
        this.atmosphereOverrideActive = false;
      },
      renderCaptureView: (cap) => {
        const captureAerial = this.atmosphereOverrideActive
          ? this.atmosphereOverrideAerial
          : this.autowireSync.getAtmosphereAerialInput();
        return this.renderer.renderCompositeFrame({
          width: cap.width,
          height: cap.height,
          camera: cap.camera,
          lights:
            this.frameBatchDepth > 0
              ? cap.lights
              : cullFinitePunctualLightsByFrustum(
                  cap.lights,
                  cap.camera.viewProj,
                  this.frustumPlanesScratch,
                ),
          ...(cap.skylight === undefined ? {} : { skylight: cap.skylight }),
          ...(cap.fog === undefined ? {} : { fog: cap.fog }),
          ...(cap.skybox === undefined ? {} : { skybox: cap.skybox }),
          ...(captureAerial === undefined ? {} : { atmosphereAerial: captureAerial }),
          ...cap.envBinding,
          ...(cap.outputTextureId === undefined ? {} : { outputTextureId: cap.outputTextureId }),
          ...(cap.outputTextureFormats === undefined
            ? {}
            : { outputTextureFormats: cap.outputTextureFormats }),
          ...(cap.outputColorLayer === undefined ? {} : { outputColorLayer: cap.outputColorLayer }),
          ...(cap.postMipGenTextureIds === undefined
            ? {}
            : { postMipGenTextureIds: cap.postMipGenTextureIds }),
          ...(cap.readbackTicketId === undefined ? {} : { readbackTicketId: cap.readbackTicketId }),
          mrtGBuffer: false,
          deltaSeconds: cap.deltaSeconds,
          elapsedSeconds: cap.elapsedSeconds,
        });
      },
      readbackTicket: (ticketId) => this.readbackTicket(ticketId),
    };
    this.subsystemsAdapter = {
      get outputFormat() {
        return hostSelf.outputFormat;
      },
      enableWaterAdvanced: (opts) => this.enableWaterAdvanced(opts),
      waterBodyWaves: (entity) => this.ecsSource.waterBodyWaves(entity),
      enableCloudLayer: () => this.enableCloudLayer(),
      resolveCloudTexture: (world, handle) => this.resolveCloudTexture(world, handle),
      surfaceCloudShadow: assets.sceneLighting !== undefined,
      enableSubsurfaceScatter: (opts) => this.enableSubsurfaceScatter(opts),
      enableOit: (opts) => this.enableOit(opts),
      enableStereoComposite: (opts) => this.enableStereoComposite(opts),
      enableLightShafts: (opts) => this.enableLightShafts(opts),
      setFeatureEnabled: (name, enabled) => this.setFeatureEnabled(name, enabled),
      invalidateFeatureGraph: () => this.renderer.invalidateFeatureGraph(),
      renderLeftEyeCapture: (cap) =>
        this.renderer.renderCompositeFrame({
          width: cap.width,
          height: cap.height,
          camera: cap.camera,
          lights: cap.lights,
          ...(cap.skylight === undefined ? {} : { skylight: cap.skylight }),
          ...(cap.fog === undefined ? {} : { fog: cap.fog }),
          ...(cap.skybox === undefined ? {} : { skybox: cap.skybox }),
          ...cap.envBinding,
          outputTextureId: cap.outputTextureId,
          mrtGBuffer: false,
          deltaSeconds: cap.deltaSeconds,
          elapsedSeconds: cap.elapsedSeconds,
        }),
    };
    this.editorAssistanceAdapter = {
      enableEditorAssistance: (opts) => this.enableEditorAssistance(opts),
      setFeatureEnabled: (name, enabled) => this.setFeatureEnabled(name, enabled),
    };
    this.outlineAdapter = {
      assets,
      registerFeature: (feature) => this.renderer.registerFeature(feature),
      setFeatureEnabled: (name, enabled) => this.renderer.setFeatureEnabled(name, enabled),
      invalidateFeatureGraph: () => this.renderer.invalidateFeatureGraph(),
    };
    this.cameraPostEffectsAdapter = {
      hdrFormat,
      registerFeature: (feature) => this.renderer.registerFeature(feature),
      unregisterFeature: (name) => this.renderer.unregisterFeature(name),
    };
    this.viewportOutput = new KernelViewportOutputController(hdrFormat);
    this.ecsSource.setGpuVertexBufferResolver((feature, resource) =>
      this.adaptedFeatures.get(feature)?.getBufferId?.(resource),
    );
    this.renderer.setTrimHook(() => {
      this.morphGeometryHandle?.trim();
      this.capsuleShadowHandle?.trim();
    });
    this.giAdapter = {
      kernel: renderer.kernel,
      installLumenFeature: (opts) =>
        this.registerOwnedFeature(
          createLumenHwrtKernelFeature(this.assets, {
            hdrFormat: this.hdrFormat,
            historyPool: this.ensureHistoryPool(),
            ...opts,
          }),
          true,
        ),
      setFeatureEnabled: (name, enabled) => this.renderer.setFeatureEnabled(name, enabled),
      inspectGraph: () => this.renderer.inspectGraph(),
    };
    const initialGi = gi ?? standardGiFromLumenConfig(lumenHwrt);
    if (initialGi !== undefined) {
      this.setGiConfig(initialGi);
    }
  }

  static create(
    kernel: RenderKernelExecutionTarget,
    options: KernelRenderHostOptions = {},
  ): Result<KernelRenderHost, KernelError> {
    const assets = kernel.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    assets?.sceneLighting?.setProjectionSource(
      `${LIGHT_FUNCTION_PROJECTION_WGSL}\n${LIGHT_MODIFIER_PROJECTION_WGSL}`,
    );
    const rendererRes = KernelStandardSceneRenderer.create(kernel, {
      ...options,
      defaultAmbientColor: options.defaultAmbientColor ?? [0, 0, 0],
    });
    if (!rendererRes.ok) return rendererRes;
    if (assets === undefined) {
      rendererRes.value.dispose();
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelRenderHost.create',
        'RenderKernelExecutionTarget with assets API',
        'missing kernel.assets',
      );
    }
    const ecsSourceRes = EcsSceneSource.create(rendererRes.value, {
      namespace: options.sceneSourceNamespace ?? 'ecs',
      resolveSkin: options.resolveSkin,
      autoSyncAssets: options.autoSyncAssets,
    });
    if (!ecsSourceRes.ok) {
      rendererRes.value.dispose();
      return ecsSourceRes;
    }
    const hdrFormat: GPUTextureFormat =
      options.hdrFormat ?? (rendererRes.value.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm');
    const outputFormat: GPUTextureFormat = options.outputFormat ?? 'rgba8unorm';
    const host = new KernelRenderHost(
      rendererRes.value,
      kernel,
      ecsSourceRes.value,
      assets,
      hdrFormat,
      outputFormat,
      true,
      options.autoSyncEcsFeatures !== false,
      options.lumenHwrt,
      options.gi,
    );
    if (kernel.gpuMemoryBytes !== undefined) host.deviceMemory = () => kernel.gpuMemoryBytes?.();
    if (kernel.onSubmittedWorkDone !== undefined)
      host.workDone = () => kernel.onSubmittedWorkDone?.();
    return ok(host);
  }

  /**
   * Attaches a Native ECS host onto an existing shared `KernelStandardSceneRenderer`
   * (e.g. owned by `WebGPURenderer` or a composite `App`). Disposing the host cleans up
   * only this ECS partition and its adapted features without disposing the shared renderer.
   */
  static fromRenderer(
    renderer: KernelStandardSceneRenderer,
    options: KernelRenderHostAttachOptions = {},
  ): Result<KernelRenderHost, KernelError> {
    const assets = renderer.kernel.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    if (assets === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelRenderHost.fromRenderer',
        'RenderKernelExecutionTarget with assets API',
        'missing kernel.assets',
      );
    }
    const ecsSourceRes = EcsSceneSource.create(renderer, {
      namespace: options.namespace ?? 'ecs',
      resolveSkin: options.resolveSkin,
      autoSyncAssets: options.autoSyncAssets,
    });
    if (!ecsSourceRes.ok) return ecsSourceRes;
    const hdrFormat: GPUTextureFormat =
      options.hdrFormat ?? (renderer.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm');
    const outputFormat: GPUTextureFormat = options.outputFormat ?? 'rgba8unorm';
    return ok(
      new KernelRenderHost(
        renderer,
        renderer.kernel,
        ecsSourceRes.value,
        assets,
        hdrFormat,
        outputFormat,
        false,
        options.autoSyncEcsFeatures !== false,
        options.lumenHwrt,
        options.gi,
      ),
    );
  }

  registerMesh(input: KernelStandardMeshInput) {
    return this.ecsSource.registerMesh(input);
  }

  registerTexture(input: KernelStandardTextureInput) {
    return this.ecsSource.registerTexture(input);
  }

  registerMaterial(input: KernelStandardMaterialInput) {
    return this.ecsSource.registerMaterial(input);
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ) {
    return this.ecsSource.registerCustomShader(key, code, options);
  }

  setRenderTargetTextureResolver(
    resolver: ((target: object) => KernelResourceKey | undefined) | undefined,
  ): void {
    this.ecsSource.setRenderTargetTextureResolver(resolver);
  }

  syncPublishedCanvasFrames(frames: readonly PublishedCanvasFrameInput[] | undefined): void {
    this.ecsSource.syncPublishedCanvasFrames(frames);
  }

  private readonly publishedVideoFrames = new Map<number, unknown>();
  private readonly publishedVideoWorldRegistered = new WeakSet<object>();

  syncPublishedVideoFrames(
    world: World,
    frames: readonly { readonly clip: number; readonly frame: unknown }[],
  ): void {
    if (!this.publishedVideoWorldRegistered.has(world)) {
      this.publishedVideoWorldRegistered.add(world);
      world.insertResource(VIDEO_SOURCE_PROVIDER_KEY, {
        getSource: (_entity, clip) => this.publishedVideoFrames.get(Number(clip)) as never,
      });
    }
    for (const row of frames) {
      const prev = this.publishedVideoFrames.get(row.clip);
      if (prev !== undefined && prev !== row.frame) {
        (prev as { close?: () => void }).close?.();
      }
      this.publishedVideoFrames.set(row.clip, row.frame);
    }
  }

  clearPublishedVideoFrames(): void {
    for (const prev of this.publishedVideoFrames.values()) {
      (prev as { close?: () => void }).close?.();
    }
    this.publishedVideoFrames.clear();
  }

  syncPublishedEntityExtras(
    world: World,
    entity: EntityHandle,
    extras: {
      readonly tilemap?: Record<string, unknown> | undefined;
      readonly terrain?: Record<string, unknown> | undefined;
      readonly instances?: { readonly transforms: Float32Array } | undefined;
      readonly morph?: { readonly weights: Float32Array } | undefined;
      readonly skin?: { readonly skeleton: unknown; readonly joints: Uint32Array } | undefined;
    },
  ): void {
    if (extras.tilemap !== undefined) {
      if (world.hasComponent(entity, Tilemap)) world.set(entity, Tilemap, extras.tilemap as never);
      else world.addComponent(entity, { component: Tilemap, data: extras.tilemap as never });
    }
    if (extras.terrain !== undefined) {
      if (world.hasComponent(entity, Terrain)) world.set(entity, Terrain, extras.terrain as never);
      else world.addComponent(entity, { component: Terrain, data: extras.terrain as never });
    }
    if (extras.instances !== undefined) {
      const data = { transforms: extras.instances.transforms };
      if (world.hasComponent(entity, Instances)) world.set(entity, Instances, data as never);
      else world.addComponent(entity, { component: Instances, data: data as never });
    }
    if (extras.morph !== undefined) {
      const data = { weights: extras.morph.weights };
      if (world.hasComponent(entity, MorphWeights)) world.set(entity, MorphWeights, data as never);
      else world.addComponent(entity, { component: MorphWeights, data: data as never });
    }
    if (extras.skin !== undefined) {
      const data = { skeleton: extras.skin.skeleton, joints: extras.skin.joints };
      if (world.hasComponent(entity, Skin)) world.set(entity, Skin, data as never);
      else world.addComponent(entity, { component: Skin, data: data as never });
    }
  }

  private publishedCloudEntity: EntityHandle | undefined;
  private publishedCloudMatHandle: number | undefined;
  private publishedCloudMatSig = '';

  syncPublishedCloudLayer(world: World, cloudLayer: ExtractedCloudLayer | undefined): void {
    if (cloudLayer === undefined) {
      if (this.publishedCloudEntity !== undefined) {
        if (world.hasComponent(this.publishedCloudEntity, VolumetricCloudLayer)) {
          world.despawn(this.publishedCloudEntity);
        }
        this.publishedCloudEntity = undefined;
      }
      return;
    }
    const assets = (
      world as unknown as {
        readonly assets?: {
          installDecoder?(kind: unknown, decoder: unknown): unknown;
          create(
            kindOrAsset: unknown,
            payload?: unknown,
          ): {
            readonly ok: boolean;
            readonly value?: number;
          };
          replace(handle: unknown, payload: unknown): { readonly ok: boolean };
        };
      }
    ).assets;

    let matHandle = this.publishedCloudMatHandle ?? 0;
    if (assets !== undefined) {
      let desiredMat: CloudMaterialAsset | undefined;
      let matSig = '';
      if (cloudLayer.status === 'program') {
        matSig = `program:${cloudLayer.cookIdentity}:${cloudLayer.programIdentity}:${cloudLayer.materialParameters.join(',')}`;
        desiredMat = {
          kind: 'cloud-material',
          version: 2,
          model: 'program',
          parameters: {},
          variants: [
            {
              staticValues: {},
              programIdentity: cloudLayer.programIdentity,
              artifact: cloudLayer.rendererSource,
              compilerIdentity: 'published',
              programDigest: cloudLayer.cookIdentity,
              bindings: [],
            },
          ],
          rendererPrograms: {
            [cloudLayer.programIdentity]: cloudLayer.rendererSource,
          },
          cookIdentity: cloudLayer.cookIdentity,
          ...(cloudLayer.materialParameters.length > 0
            ? { preEncodedParameters: new Float32Array(cloudLayer.materialParameters) }
            : {}),
        } as CloudMaterialAsset;
      } else if (cloudLayer.status === 'analytic') {
        const s = cloudLayer.sample;
        matSig = `analytic:${s.extinctionPerMeter}:${s.albedo.join(',')}:${s.emissivePerMeter.join(',')}:${s.materialAO}`;
        desiredMat = {
          kind: 'cloud-material',
          version: 1,
          model: 'uniform',
          sample: {
            extinctionPerMeter: s.extinctionPerMeter,
            albedo: [...s.albedo],
            emissivePerMeter: [...s.emissivePerMeter],
            materialAO: s.materialAO,
          },
          parameters: {},
          variants: [],
          cookIdentity: matSig,
        } as CloudMaterialAsset;
      } else if (cloudLayer.status === 'sampled') {
        const a = cloudLayer.albedo;
        matSig = `sampled:${cloudLayer.cookIdentity}:${cloudLayer.extinctionPerMeter}:${a.join(',')}`;
        desiredMat = {
          kind: 'cloud-material',
          version: 1,
          model: 'uniform',
          sample: {
            extinctionPerMeter: cloudLayer.extinctionPerMeter,
            albedo: [a[0], a[1], a[2]],
            emissivePerMeter: [0, 0, 0],
            materialAO: 1,
          },
          parameters: {},
          variants: [],
          cookIdentity: matSig,
        } as CloudMaterialAsset;
      }
      if (desiredMat !== undefined && matSig !== this.publishedCloudMatSig) {
        try {
          assets.installDecoder?.(cloudMaterialDecoder.kind, cloudMaterialDecoder.decoder);
        } catch {
          // Decoder may already be installed on this registry.
        }
        if (matHandle > 0 && assets.replace(matHandle, desiredMat).ok) {
          this.publishedCloudMatSig = matSig;
        } else {
          const created = assets.create(cloudMaterialKind, desiredMat);
          if (created.ok && typeof created.value === 'number') {
            matHandle = created.value;
            this.publishedCloudMatHandle = matHandle;
            this.publishedCloudMatSig = matSig;
          }
        }
      }
    }

    const wind =
      cloudLayer.status === 'analytic'
        ? new Float32Array(3)
        : new Float32Array(cloudLayer.windOffsetMeters);
    const lighting = cloudLayer.lighting;
    const shadowSettings = cloudLayer.shadowSettings;
    const data: Record<string, unknown> = {
      material: matHandle,
      materialInstance: 0,
      enabled: true,
      bottomMeters: cloudLayer.bottomMeters,
      thicknessMeters: cloudLayer.thicknessMeters,
      entryLimitMeters: cloudLayer.entryLimitMeters,
      traceLimitMeters: cloudLayer.traceLimitMeters,
      extinctionOverridePerMeter:
        cloudLayer.status === 'program'
          ? (cloudLayer.extinctionOverridePerMeter ?? -1)
          : cloudLayer.status === 'sampled'
            ? cloudLayer.extinctionPerMeter
            : -1,
      coverageBias: cloudLayer.status === 'sampled' ? cloudLayer.coverageBias : -2,
      windOffsetMeters: wind,
      viewSampleCountScale: cloudLayer.status === 'analytic' ? 1 : cloudLayer.viewSampleCountScale,
      viewBlueNoise: cloudLayer.status === 'analytic' ? true : cloudLayer.viewBlueNoise !== false,
      stopTransmittance: cloudLayer.status === 'analytic' ? 0.005 : cloudLayer.stopTransmittance,
      ...(lighting === undefined
        ? {}
        : {
            phaseG: lighting.phase[0],
            phaseG2: lighting.phase[1],
            phaseBlend: lighting.phase[2],
            msContribution: lighting.multipleScattering[0],
            msOcclusion: lighting.multipleScattering[1],
            msEccentricity: lighting.multipleScattering[2],
            multiScatteringOctaves: lighting.multipleScattering[3],
            selfShadow: lighting.shadow[0] !== 0,
            shadowSamples: lighting.shadow[1],
            shadowDistanceMeters: lighting.shadow[2],
          }),
      ...(shadowSettings === undefined
        ? {}
        : {
            castCloudShadows: shadowSettings.cast,
            shadowStrength: shadowSettings.strength,
          }),
    };
    if (
      this.publishedCloudEntity !== undefined &&
      world.hasComponent(this.publishedCloudEntity, VolumetricCloudLayer)
    ) {
      world.set(this.publishedCloudEntity, VolumetricCloudLayer, data as never);
    } else {
      const spawned = world.spawn({ component: VolumetricCloudLayer, data: data as never });
      if (spawned.ok) this.publishedCloudEntity = spawned.value;
    }
  }

  setFallbackShaderRegistry(registry: ShaderSourceProviderLike | undefined): void {
    this.fallbackShaderRegistry = registry;
    this.ecsSource.setFallbackShaderRegistry(registry);
  }

  setFeatureErrorListener(listener: ((error: unknown) => void) | undefined): void {
    this.featureErrorListener = listener;
  }

  /** Structured Global Illumination status (`LumenHwrt` or `'off'`). */
  getGiDiagnostics(): GiDiagnostics {
    return this.giController.getDiagnostics(this.giAdapter);
  }

  /**
   * Configures or toggles Global Illumination (`LumenHwrt` vs `'off'`) on the same scene.
   * Performs an explicit HWRT + scene-TLAS capability check before mounting shaders;
   * unsupported backends fall back honestly to `effectiveMode: 'off'`.
   */
  setGiConfig(
    gi: StandardGiProfile | undefined,
  ): Result<LumenHwrtKernelFeatureHandle | undefined, KernelError> {
    const res = this.giController.applyConfig(gi, this.giAdapter);
    this.lumenActive = this.giController.isActive;
    if (this.giController.currentHandle !== undefined) {
      this.autowireSync.attachLumenHandle(this.giController.currentHandle, this.lumenActive);
    } else if (gi === undefined || gi.mode === 'off') {
      this.autowireSync.setLumenConfig(false);
    }
    return res;
  }

  /** Built-in water, cloud, and GI features first, then features adapted onto the host. */
  getFeatureDiagnostics(): readonly RenderFeatureDiagnostics[] & { readonly gi: GiDiagnostics } {
    const fluid = this.inspectWaterFluid();
    const ocean = this.inspectWaterOcean();
    const info = this.inspectWaterInfo();
    const cloud = this.getSubsystemsStatus().volumetricCloud;
    const gi = this.getGiDiagnostics();
    const out: RenderFeatureDiagnostics[] = [
      {
        identity: WATER_FLUID_FEATURE_IDENTITY,
        order: 0,
        status: fluid.active ? 'active' : fluid.issues.length > 0 ? 'failed' : 'disabled',
        latestError: undefined,
        inspection: fluid,
      },
      {
        identity: WATER_OCEAN_FEATURE_IDENTITY,
        order: 1,
        status: ocean.active ? 'active' : ocean.issues.length > 0 ? 'failed' : 'disabled',
        latestError: undefined,
        inspection: ocean,
      },
      {
        identity: WATER_INFO_FEATURE_IDENTITY,
        order: 2,
        status: info.active
          ? 'active'
          : info.issues.some((issue) => issue.kind !== 'source-retry')
            ? 'failed'
            : 'disabled',
        latestError: undefined,
        inspection: info,
      },
      {
        // The layer's medium, trace facts and, when it cannot render, the reason.
        identity: CLOUD_KERNEL_FEATURE,
        order: 3,
        status: cloud.active ? 'active' : cloud.issue !== undefined ? 'failed' : 'disabled',
        latestError: undefined,
        inspection: cloud,
      },
      {
        identity: LUMEN_HWRT_FEATURE_IDENTITY,
        order: 4,
        status: gi.active
          ? 'active'
          : gi.fallbackReason === 'feature-init-failed'
            ? 'failed'
            : 'disabled',
        latestError: undefined,
        inspection: gi,
      },
    ];
    let order = out.length;
    for (const adapted of this.adaptedFeatures.values()) {
      out.push(adapted.getDiagnostics(order++));
    }
    Object.defineProperty(out, 'gi', {
      value: gi,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return Object.freeze(out) as readonly RenderFeatureDiagnostics[] & {
      readonly gi: GiDiagnostics;
    };
  }

  createOwnedTexture(
    desc: Omit<Parameters<KernelOwnedAssetApi['createTexture']>[0], 'format'> & {
      readonly format: TextureFormatCode | GPUTextureFormat;
    },
  ): ReturnType<KernelOwnedAssetApi['createTexture']> {
    const format: TextureFormatCode =
      typeof desc.format === 'number'
        ? desc.format
        : (GPU_TO_KERNEL_TEXTURE_FORMAT[desc.format] ?? TEXTURE_FORMAT_RGBA8_UNORM);
    return this.assets.createTexture({ ...desc, format });
  }

  destroyOwnedTexture(id: TextureId): boolean {
    return this.assets.destroyTexture(id).ok;
  }

  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void {
    this.renderer.registerExternalTexture(key, textureId);
  }

  unregisterExternalTexture(key: KernelResourceKey): boolean {
    return this.renderer.unregisterExternalTexture(key);
  }

  setSkinPalette(skinKey: KernelResourceKey, matrices: Float32Array, jointCount?: number): number {
    return this.ecsSource.setSkinPalette(skinKey, matrices, jointCount);
  }

  setSkinJoints(slotOffset: number, jointMatrices: Float32Array) {
    return this.renderer.setSkinJoints(slotOffset, jointMatrices);
  }

  setExternalTextureResolver(resolver: KernelExternalTextureResolver | undefined): void {
    this.ecsSource.setExternalTextureResolver(resolver);
  }

  setUiOverlayRgba(width: number, height: number, rgbaBytes: Uint8Array) {
    return this.renderer.setUiOverlayRgba(width, height, rgbaBytes);
  }

  clearUiOverlay(): void {
    this.renderer.clearUiOverlay();
  }

  setDebugLines(vertices: Float32Array | null) {
    return this.renderer.setDebugLines(vertices);
  }

  clearDebugLines(): void {
    this.renderer.clearDebugLines();
  }

  /** Installs a native `KernelRenderFeature` directly onto the compiled `KernelRenderGraph`. */
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError> {
    return this.renderer.registerFeature(feature);
  }

  private ensureHistoryPool(): TemporalHistoryPool {
    if (this.historyPool === undefined) {
      this.historyPool = new TemporalHistoryPool(this.assets);
    }
    return this.historyPool;
  }

  private depthPyramid: DepthPyramidKernelFeatureHandle | undefined;
  private occlusionCull: OcclusionCullKernelFeatureHandle | undefined;
  private deviceMemory: (() => number | undefined) | undefined;
  private workDone: (() => Promise<void> | undefined) | undefined;
  private cloudLayer: CloudKernelFeatureHandle | undefined;
  private occlusionPyramidName: string | undefined;
  private occlusionStatisticsWanted = false;
  private occlusionStatisticsPending = false;
  private occlusionStatisticsTicket = OCCLUSION_STATISTICS_TICKET_BASE;
  private lastOcclusionStatistics: KernelOcclusionStatistics | undefined;

  private registerOwnedFeature<
    T extends {
      readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
      dispose(): void;
    },
  >(created: Result<T, KernelError>, needsGBuffer = false): Result<T, KernelError> {
    if (!created.ok) return created;
    const handle = created.value;
    const reg = this.renderer.registerFeature(handle.feature);
    if (!reg.ok) {
      handle.dispose();
      return reg;
    }
    this.ownedFeatureDisposers.set(handle.feature.name, () => handle.dispose());
    if (needsGBuffer) this.requiresGBuffer = true;
    return created;
  }

  /**
   * Binds an overlay line batch source directly onto a shared overlay line feature on
   * `KernelRenderGraph`.
   */
  bindOverlayLineSource(
    source: DebugDrawBatchSource | null,
    options?: Omit<DebugDrawKernelFeatureOptions, 'source'>,
  ): Result<DebugDrawKernelFeatureHandle | undefined, KernelError> {
    if (this.debugDrawHandle !== undefined) {
      this.debugDrawHandle.bindSource(source);
      return ok(this.debugDrawHandle);
    }
    if (source === null) return ok(undefined);
    const created = this.registerOwnedFeature(
      createDebugDrawKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        ...options,
        source,
      }),
    );
    if (!created.ok) return created;
    this.debugDrawHandle = created.value;
    return created;
  }

  enableVfx(options?: VfxKernelFeatureOptions): Result<VfxKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createVfxKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
  }

  enableAtmosphereSky(
    options?: AtmosphereSkyKernelFeatureOptions,
  ): Result<AtmosphereSkyKernelFeatureHandle, KernelError> {
    const res = this.registerOwnedFeature(
      createAtmosphereSkyKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        supportsCompute: this.renderer.supportsScene4Bgl,
        ...options,
      }),
    );
    if (res.ok) {
      this.atmosphereHandle = res.value;
      // The air under a cloud layer enabled earlier is shadowed by it.
      res.value.setCloudShadowSource(this.cloudLayer?.atmosphereShadow);
      if (res.value.aerialFeature !== undefined) {
        this.renderer.registerFeature(res.value.aerialFeature);
      }
      if (res.value.iblFeature !== undefined) {
        this.renderer.registerFeature(res.value.iblFeature);
      }
    }
    return res;
  }

  setAtmosphereAerialQuality(quality: 'rgb' | 'fast'): void {
    this.autowireSync.setAtmosphereAerialQuality(quality);
  }

  enableSsr(options?: SsrKernelFeatureOptions): Result<SsrKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createSsrKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: this.renderer.historyPool,
        supportsCompute: this.renderer.supportsScene4Bgl,
        ...options,
      }),
      true,
    );
  }

  enablePlanarReflection(
    options?: PlanarReflectionKernelFeatureOptions,
  ): Result<PlanarReflectionKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createPlanarReflectionKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
      true,
    );
  }

  setSurfaceDynamicInput(frame: SurfaceDynamicInputFrame | undefined): void {
    this.mediumFrameSync.setSurfaceDynamicInput(frame);
  }

  getSurfaceDynamicInput(): SurfaceDynamicInputFrame | undefined {
    return this.mediumFrameSync.getSurfaceDynamicInput();
  }

  getSurfaceDynamicInputStats(): SurfaceDynamicInputStats {
    return this.mediumFrameSync.getStats();
  }

  setDeviceGeneration(generation: number): void {
    this.featureDeviceGeneration = Math.max(1, generation | 0);
  }

  getActiveMediumSurfaceArtifact(): ActiveMediumSurfaceArtifact | undefined {
    return this.ecsSource.getActiveMediumSurfaceArtifact();
  }

  getReflectionStatus(): ReflectionSyncStatus {
    return this.reflectionSync.getStatus();
  }

  enableWaterAdvanced(
    options?: WaterAdvancedKernelFeatureOptions,
  ): Result<WaterAdvancedKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createWaterAdvancedKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
  }

  /** Registers the WaterInfo capture passes; they start disabled. */
  enableWaterInfo(): Result<WaterInfoKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(createWaterInfoKernelFeature(this.assets));
  }

  /** Registers the spectral ocean field passes; they start disabled. */
  enableWaterOceanFft(name?: string): Result<WaterOceanFftKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(createWaterOceanFftKernelFeature(this.assets, name));
  }

  /** Registers the water fluid simulation passes; they start disabled. */
  enableWaterFluid(): Result<WaterFluidKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(createWaterFluidKernelFeature(this.assets));
  }

  /** The fluid simulation field a water body entity samples, when one is running. */
  waterFluidField(bodyEntity: number): WaterFluidField | undefined {
    return this.waterFluidSync.field(`${SCENE_BODY_PREFIX}${bodyEntity}`);
  }

  /** The World ocean patch's spectral field, once the device holds a transform of it. */
  waterOceanField(): WaterOceanFftOutput | undefined {
    return this.waterOceanSync.output();
  }

  /** The WaterInfo picture of a Zone in the rendered view, once it has been rasterised. */
  waterInfo(zoneGuid: string): WaterInfoPublished | undefined {
    return this.waterInfoSync.published(zoneGuid);
  }

  inspectWaterInfo(): WaterInfoSyncStatus {
    return this.waterInfoSync.status();
  }

  inspectWaterOcean(): WaterOceanSyncStatus {
    return this.waterOceanSync.status();
  }

  inspectWaterFluid(): WaterFluidSyncStatus {
    return this.waterFluidSync.status();
  }

  /** Registers the cloud layer passes and its Beer shadow map passes; both start disabled. */
  enableCloudLayer(): Result<CloudKernelFeatureHandle, KernelError> {
    const created = createCloudKernelFeature(this.assets, {
      hdrFormat: this.hdrFormat,
      historyPool: this.ensureHistoryPool(),
    });
    if (!created.ok) return created;
    const handle = created.value;
    const shadow = this.renderer.registerFeature(handle.shadowFeature);
    if (!shadow.ok) {
      handle.dispose();
      return shadow;
    }
    const main = this.renderer.registerFeature(handle.feature);
    if (!main.ok) {
      this.renderer.unregisterFeature(handle.shadowFeature.name);
      handle.dispose();
      return main;
    }
    // Surfaces read the layer's Beer map through the same placement the map pass uses.
    this.renderer.setCloudShadowSource(handle.surfaceShadow);
    // So does the air: the physical sky attenuates sunlight along each view ray.
    this.cloudLayer = handle;
    this.atmosphereHandle?.setCloudShadowSource(handle.atmosphereShadow);
    this.ownedFeatureDisposers.set(handle.feature.name, () => {
      this.renderer.setCloudShadowSource(undefined);
      this.atmosphereHandle?.setCloudShadowSource(undefined);
      this.cloudLayer = undefined;
      handle.dispose();
    });
    return created;
  }

  resolveCloudTexture(world: World, handle: AssetHandle<'texture'>): TextureId | undefined {
    return this.ecsSource.resolveTextureAssetId(world, this.renderer, handle);
  }

  /**
   * Builds a farthest-depth pyramid of each frame's opaque scene depth. Off unless called: it
   * costs one reduction pass per level and holds about a third of a full-size R32F target.
   */
  enableDepthPyramid(
    options?: DepthPyramidKernelFeatureOptions,
  ): Result<DepthPyramidKernelFeatureHandle, KernelError> {
    if (this.depthPyramid !== undefined) return ok(this.depthPyramid);
    const made = this.registerOwnedFeature(createDepthPyramidKernelFeature(this.assets, options));
    if (made.ok) this.depthPyramid = made.value;
    return made;
  }

  /**
   * Tests each frame's main opaque draw list against the previous frame's depth pyramid and
   * writes one verdict per instance slot. Off unless called; builds its own depth pyramid. With
   * `draw`, the main opaque list is drawn from the rows found visible.
   */
  enableOcclusionCull(
    options?: OcclusionCullKernelFeatureOptions,
  ): Result<
    OcclusionCullKernelFeatureHandle & { readonly pyramid: DepthPyramidKernelFeatureHandle },
    KernelError
  > {
    // Its own pyramid, built only from the primary view the test is about.
    const pyramid = this.registerOwnedFeature(
      createDepthPyramidKernelFeature(this.assets, {
        name: 'kernel.occlusion-cull.depth-pyramid',
        // After the opaque pass and before its retest; multisampled frames skip that stage.
        stage: 'after-opaque-visible',
        when: (frame) => frame.occlusionCandidates,
      }),
    );
    if (!pyramid.ok) return pyramid;
    const made = this.registerOwnedFeature(
      createOcclusionCullKernelFeature(this.assets, pyramid.value, options),
    );
    if (!made.ok) return made;
    if (made.value.retestFeature !== undefined) {
      const retest = this.renderer.registerFeature(made.value.retestFeature);
      if (!retest.ok) return retest;
    }
    this.occlusionCull = made.value;
    this.occlusionPyramidName = pyramid.value.feature.name;
    return ok({ ...made.value, pyramid: pyramid.value });
  }

  /** Removes the occlusion test and frees what it holds; the opaque list is drawn directly. */
  disableOcclusionCull(): void {
    const cull = this.occlusionCull;
    if (cull === undefined) return;
    this.occlusionCull = undefined;
    this.lastOcclusionStatistics = undefined;
    this.occlusionStatisticsWanted = false;
    if (cull.retestFeature !== undefined) this.renderer.unregisterFeature(cull.retestFeature.name);
    this.uninstallFeature(cull.feature.name);
    if (this.occlusionPyramidName !== undefined) this.uninstallFeature(this.occlusionPyramidName);
    this.occlusionPyramidName = undefined;
  }

  /**
   * Bytes of device memory the kernel accounts to its own resources, or undefined when the
   * kernel does not report them. See `RenderKernelExecutionTarget.gpuMemoryBytes`.
   */
  deviceMemoryBytes(): number | undefined {
    return this.deviceMemory?.();
  }

  /**
   * Resolves when the device has finished everything submitted before this call, or undefined
   * when the kernel cannot tell. For measurement: a frame's update start to this is its
   * completed-frame time. See `RenderKernelExecutionTarget.onSubmittedWorkDone`.
   */
  submittedWorkDone(): Promise<void> | undefined {
    return this.workDone?.();
  }

  /**
   * Counts of the last frame whose statistics were read back, or undefined before the first.
   * Asking is what makes a following frame write and read them back, so a caller that keeps
   * asking keeps them fresh and nobody else pays for them.
   */
  occlusionStatistics(): KernelOcclusionStatistics | undefined {
    if (this.occlusionCull?.statisticsTexture !== undefined) this.occlusionStatisticsWanted = true;
    return this.lastOcclusionStatistics;
  }

  /** The read-back of this frame's statistics, when asked for and none is in flight. */
  private occlusionStatisticsReadback():
    | { readonly textureId: TextureId; readonly ticketId: number; readonly format: 'r32float' }
    | undefined {
    const cull = this.occlusionCull;
    const texture = cull?.statisticsTexture;
    if (cull === undefined || texture === undefined) return undefined;
    if (!this.occlusionStatisticsWanted || this.occlusionStatisticsPending) return undefined;
    this.occlusionStatisticsWanted = false;
    this.occlusionStatisticsPending = true;
    cull.requestStatistics();
    return { textureId: texture, ticketId: this.occlusionStatisticsTicket++, format: 'r32float' };
  }

  /** The caller's read-backs with the host's own for this frame. */
  private frameReadbacks(
    extra: KernelRenderWorldOptions['extraReadbacks'],
    occlusion: NonNullable<KernelRenderWorldOptions['extraReadbacks']>[number] | undefined,
  ): KernelRenderWorldOptions['extraReadbacks'] {
    const water = this.waterFluidSync.readbacks().length + this.waterOceanSync.readbacks().length;
    if (occlusion === undefined && water === 0) return extra;
    return [
      ...(extra ?? []),
      ...this.waterFluidSync.readbacks(),
      ...this.waterOceanSync.readbacks(),
      ...(occlusion === undefined ? [] : [occlusion]),
    ];
  }

  private settleOcclusionStatistics(ticketId: number | undefined, submitted: boolean): void {
    if (ticketId === undefined) return;
    if (!submitted) {
      this.occlusionStatisticsPending = false;
      return;
    }
    void this.readbackTicket(ticketId).then((result) => {
      this.occlusionStatisticsPending = false;
      if (!result.ok || this.occlusionCull === undefined) return;
      const pixels = result.value.pixels;
      if (pixels.byteLength < 16) return;
      const values = new Float32Array(
        pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + 16),
      );
      const candidates = values[0] as number;
      const culled = values[2] as number;
      this.lastOcclusionStatistics = {
        tested: (values[3] as number) > 0.5,
        candidates,
        rejectedByFirstTest: values[1] as number,
        culled,
        visible: candidates - culled,
      };
    });
  }

  enableSubsurfaceScatter(
    options?: SubsurfaceScatterKernelFeatureOptions,
  ): Result<SubsurfaceScatterKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createSubsurfaceScatterKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
      true,
    );
  }

  enableOit(
    options?: OitCompositeKernelFeatureOptions,
  ): Result<OitCompositeKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createOitCompositeKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
  }

  enableStereoComposite(
    options?: StereoCompositeKernelFeatureOptions,
  ): Result<StereoCompositeKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createStereoCompositeKernelFeature(this.assets, {
        outputFormat: this.outputFormat,
        ...options,
      }),
    );
  }

  enableLightShafts(
    options?: LightShaftsKernelFeatureOptions,
  ): Result<LightShaftsKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createLightShaftsKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
  }

  enableEditorAssistance(
    options?: EditorAssistanceKernelFeatureOptions,
  ): Result<EditorAssistanceKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createEditorAssistanceKernelFeature(this.assets, {
        outputFormat: this.outputFormat,
        ...options,
      }),
    );
  }

  getLastEditorAssistance(): SubmittedEditorAssistanceFrame | undefined {
    return this.editorAssistanceSync.getLastSubmitted();
  }

  setPublishedEditorAssistance(
    source: unknown,
    resolveAsset?: (
      handle: number,
      revision?: number,
    ) => import('@forgeax/engine-types').MeshAsset | undefined,
  ): void {
    this.editorAssistanceSync.setPublishedSource(source as never, resolveAsset);
  }

  getSubsystemsStatus(): SubsystemsSyncStatus {
    return this.subsystemsSync.getStatus();
  }

  enableTaa(options?: TaaKernelFeatureOptions): Result<TaaKernelFeatureHandle, KernelError> {
    const res = this.registerOwnedFeature(
      createTaaKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: options?.historyPool ?? this.ensureHistoryPool(),
        sceneVelocityProvider: () => this.sceneVelocityHandle,
        ...options,
      }),
    );
    if (res.ok && options?.enabled !== false) this.taaFeatureActive = true;
    return res;
  }

  enableSmaa(options?: SmaaKernelFeatureOptions): Result<SmaaKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(createSmaaKernelFeature(this.assets, options));
  }

  enableGtao(options?: GtaoKernelFeatureOptions): Result<GtaoKernelFeatureHandle, KernelError> {
    if (this.gtaoHandle !== undefined) {
      this.gtaoHandle.setParams({
        radius: options?.radius,
        thickness: options?.thickness,
        intensity: options?.intensity,
        strength: options?.strength,
        temporalBlend: options?.temporalBlend,
        spatialFilter: options?.spatialFilter,
        sliceCount: options?.sliceCount,
        stepsPerSide: options?.stepsPerSide,
      });
      this.setFeatureEnabled(this.gtaoHandle.feature.name, options?.enabled !== false);
      return ok(this.gtaoHandle);
    }
    const res = this.registerOwnedFeature(
      createGtaoKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: options?.historyPool ?? this.ensureHistoryPool(),
        normalEncoding: options?.normalEncoding ?? 'world',
        scale: options?.scale ?? 0.5,
        ...options,
      }),
      true,
    );
    if (res.ok) this.gtaoHandle = res.value;
    return res;
  }

  setGtaoParams(params: Parameters<GtaoKernelFeatureHandle['setParams']>[0]): void {
    this.gtaoHandle?.setParams(params);
  }

  invalidateGtaoGraph(): void {
    if (this.gtaoHandle === undefined) return;
    this.renderer.invalidateFeatureGraph();
  }

  /**
   * Enables native Hardware Ray-Traced Screen-Probe GI & Hit-Lighting Reflections on
   * `KernelRenderGraph` (consumes `kernel-wgpu::SceneAccelerationState` TLAS/instances/triangles).
   */
  enableLumenHwrt(
    options?: Omit<LumenHwrtKernelFeatureOptions, 'historyPool'> & {
      readonly historyPool?: TemporalHistoryPool;
    },
  ): Result<LumenHwrtKernelFeatureHandle, KernelError> {
    const adapter: KernelGiHostAdapter =
      options?.historyPool === undefined
        ? this.giAdapter
        : {
            ...this.giAdapter,
            installLumenFeature: (opts) =>
              this.registerOwnedFeature(
                createLumenHwrtKernelFeature(this.assets, {
                  hdrFormat: this.hdrFormat,
                  historyPool: options.historyPool as TemporalHistoryPool,
                  ...opts,
                }),
                true,
              ),
          };
    const { historyPool: _pool, ...featureOpts } = options ?? {};
    const res = this.giController.enableDirect(featureOpts, adapter);
    this.lumenActive = this.giController.isActive;
    if (res.ok) {
      this.autowireSync.attachLumenHandle(res.value, this.lumenActive);
    }
    return res;
  }

  enableBakedField(
    options?: BakedFieldKernelFeatureOptions,
  ): Result<BakedFieldKernelFeatureHandle, KernelError> {
    if (this.bakedFieldHandle !== undefined) {
      return ok(this.bakedFieldHandle);
    }
    const res = this.registerOwnedFeature(
      createBakedFieldKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        ...options,
      }),
    );
    if (res.ok) {
      this.bakedFieldHandle = res.value;
    }
    return res;
  }

  enableDepthOfField(
    options?: DepthOfFieldKernelFeatureOptions,
  ): Result<DepthOfFieldKernelFeatureHandle, KernelError> {
    const res = this.registerOwnedFeature(
      createDepthOfFieldKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        supportsCompute: this.renderer.supportsScene4Bgl,
        ...options,
      }),
    );
    if (res.ok) {
      this.dofHandle = res.value;
      this.dofEnabled = true;
    }
    return res;
  }

  inspectDepthOfField(): DepthOfFieldKernelInspection {
    if (this.dofHandle === undefined) {
      return Object.freeze({
        enabled: false,
        status: 'off' as const,
        blurSide: 'both' as const,
        passCount: 0,
        outputExtent: Object.freeze({ width: 0, height: 0 }),
        workExtent: Object.freeze({ width: 0, height: 0 }),
        passNames: Object.freeze([]),
      });
    }
    return this.dofHandle.inspect(this.dofEnabled);
  }

  enableCapsuleShadows(
    options?: CapsuleShadowKernelFeatureOptions,
  ): Result<CapsuleShadowKernelFeatureHandle, KernelError> {
    const res = this.registerOwnedFeature(
      createCapsuleShadowKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        useUniformFallback: !this.renderer.supportsScene4Bgl,
        ...options,
      }),
    );
    if (res.ok) {
      this.capsuleShadowHandle = res.value;
      this.capsuleShadowEnabled = true;
    }
    return res;
  }

  inspectCapsuleShadow(): CapsuleShadowInspection | undefined {
    return this.lastCapsuleShadowInspection;
  }

  enableMorphGeometry(
    options?: MorphGeometryKernelFeatureOptions,
  ): Result<MorphGeometryKernelFeatureHandle, KernelError> {
    if (this.morphGeometryHandle !== undefined) return ok(this.morphGeometryHandle);
    const res = this.registerOwnedFeature(
      createMorphGeometryKernelFeature(this.assets, {
        supportsCompute: this.renderer.supportsScene4Bgl,
        ...options,
      }),
    );
    if (res.ok) {
      this.morphGeometryHandle = res.value;
      this.ecsSource.setMorphGeometryFeature(res.value);
    }
    return res;
  }

  inspectMorphGeometry(): Readonly<MorphGeometryStats> | undefined {
    return this.morphGeometryHandle?.stats;
  }

  enableProjectedDecals(
    options?: ProjectedDecalKernelFeatureOptions,
  ): Result<ProjectedDecalKernelFeatureHandle, KernelError> {
    const res = this.registerOwnedFeature(
      createProjectedDecalKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
    if (res.ok) {
      this.projectedDecalHandle = res.value;
      this.projectedDecalEnabled = options?.enabled ?? true;
    }
    return res;
  }

  enableAutoExposure(
    options?: AutoExposureKernelFeatureOptions,
  ): Result<AutoExposureKernelFeatureHandle, KernelError> {
    const created = createAutoExposureKernelFeature(this.assets, {
      hdrFormat: this.hdrFormat,
      supportsCompute: this.renderer.supportsScene4Bgl,
      ...options,
    });
    if (!created.ok) return created;
    if (created.value.halfResFeature !== undefined) {
      this.renderer.registerFeature(created.value.halfResFeature);
    }
    const res = this.registerOwnedFeature(created);
    if (res.ok) {
      this.autoExposureHandle = res.value;
      // When AutoExposure runs after TSR, expose its GPU EyeAdaptationBuffer to TSR so SMCS and
      // Karis weighting operate at display-referred exposure (UE 5.8.1 TSRRejectShading.usf:683).
      this.tsrHandle?.setEyeAdaptationSource(() => this.autoExposureHandle?.getReadStateBuffer());
    }
    return res;
  }

  enableTsr(
    options?: Omit<TsrKernelFeatureOptions, 'historyPool'> & {
      readonly historyPool?: TemporalHistoryPool | undefined;
    },
  ): Result<TsrKernelFeatureHandle, KernelError> {
    const created = createTsrKernelFeature(this.assets, {
      hdrFormat: this.hdrFormat,
      supportsCompute: this.renderer.supportsScene4Bgl,
      historyPool: options?.historyPool ?? this.ensureHistoryPool(),
      sceneVelocityProvider: () => this.sceneVelocityHandle,
      eyeAdaptationSource: () => this.autoExposureHandle?.getReadStateBuffer(),
      ...options,
    });
    if (!created.ok) return created;
    const opaqueReg = this.renderer.registerFeature(created.value.opaqueFeature);
    if (!opaqueReg.ok) {
      created.value.dispose();
      return opaqueReg;
    }
    const res = this.registerOwnedFeature(created);
    if (!res.ok) {
      this.renderer.unregisterFeature(created.value.opaqueFeature.name);
      return res;
    }
    this.tsrHandle = res.value;
    if (options?.enabled !== false) this.tsrFeatureActive = true;
    return res;
  }

  enableVolumetricFog(
    options?: FroxelVolumetricFogFeatureOptions,
  ): Result<FroxelVolumetricFogFeatureHandle, KernelError> {
    const res = this.registerOwnedFeature(
      createFroxelVolumetricFogFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        supportsCompute: this.renderer.supportsScene4Bgl,
        historyPool: options?.historyPool ?? this.ensureHistoryPool(),
        ...options,
      }),
    );
    if (res.ok) {
      this.volumetricFogHandle = res.value;
    }
    return res;
  }

  /** Reports REAL GPU volumetric fog graph/resource inspection from the canonical 4-pass froxel feature. */
  inspectVolumetricFog(bufferSlots?: number): FroxelVolumetricFogInspection | undefined {
    const handle = this.autowireSync.getVolumetricFogHandle() ?? this.volumetricFogHandle;
    if (handle === undefined) return undefined;
    return handle.inspect(this.inspectGraph(), bufferSlots);
  }

  /**
   * Adapts and installs a declarative `@forgeax/engine-render` `RenderFeature<FrameData>`
   * so it participates in the same `KernelRenderGraph` ping-pong chain and runs on every backend.
   */
  installRenderFeature<FrameData>(feature: RenderFeature<FrameData>): Result<void, KernelError> {
    if (this.adaptedFeatures.has(feature.identity)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderHost.installRenderFeature',
        'unique feature identity',
        `feature '${feature.identity}' is already installed`,
      );
    }
    const rawKernel = (
      this.renderer as unknown as {
        readonly kernel?: { readonly supportsDepth32FloatStencil8?: boolean | (() => boolean) };
      }
    ).kernel;
    const d32s8 =
      typeof rawKernel?.supportsDepth32FloatStencil8 === 'function'
        ? rawKernel.supportsDepth32FloatStencil8()
        : rawKernel?.supportsDepth32FloatStencil8 === true;
    const rhiDevice = this.getRhiDevice();
    const readBufferAsset = this.assets.readBuffer;
    const adapted = adaptRenderFeatureToKernel(feature, this.assets, this.hdrFormat, {
      outputFormat: this.outputFormat,
      depthFormat: d32s8 ? 'depth32float-stencil8' : 'depth32float',
      getDeviceGeneration: () => this.featureDeviceGeneration,
      ...(rhiDevice === undefined ? {} : { caps: rhiDevice.caps }),
      ...(readBufferAsset === undefined
        ? {}
        : { readBuffer: (bufferId, size) => readBufferAsset(bufferId, size) }),
      resolveShaderSource: (id) =>
        resolveShaderFromRegistry(this.fallbackShaderRegistry as never, id),
      onError: (errObj: unknown) => this.featureErrorListener?.(errObj),
    });
    const reg = this.renderer.registerFeature(adapted.kernelFeature);
    if (!reg.ok) {
      adapted.dispose();
      return reg;
    }
    if (adapted.preShadowFeature !== undefined) {
      this.renderer.registerFeature(adapted.preShadowFeature);
    }
    if (adapted.shadowCasterFeature !== undefined) {
      this.renderer.registerFeature(adapted.shadowCasterFeature);
    }
    this.adaptedFeatures.set(feature.identity, adapted);
    return ok(undefined);
  }

  uninstallFeature(name: string): boolean {
    const adapted = this.adaptedFeatures.get(name);
    if (adapted !== undefined) {
      if (adapted.preShadowFeature !== undefined) {
        this.renderer.unregisterFeature(adapted.preShadowFeature.name);
      }
      if (adapted.shadowCasterFeature !== undefined) {
        this.renderer.unregisterFeature(adapted.shadowCasterFeature.name);
      }
      adapted.dispose();
      this.adaptedFeatures.delete(name);
    }
    const ownedDispose = this.ownedFeatureDisposers.get(name);
    if (ownedDispose !== undefined) {
      ownedDispose();
      this.ownedFeatureDisposers.delete(name);
      if (this.debugDrawHandle?.feature.name === name) {
        this.debugDrawHandle = undefined;
      }
      if (this.tsrHandle?.feature.name === name) {
        this.renderer.unregisterFeature(this.tsrHandle.opaqueFeature.name);
        this.tsrHandle = undefined;
      }
      if (this.autoExposureHandle?.feature.name === name) {
        this.autoExposureHandle = undefined;
        this.tsrHandle?.setEyeAdaptationSource(undefined);
      }
      if (this.dofHandle?.featureName === name) {
        this.dofHandle = undefined;
        this.dofEnabled = false;
      }
      if (this.gtaoHandle?.feature.name === name) {
        this.gtaoHandle = undefined;
      }
    }
    this.giController.onFeatureUninstalled(name);
    if (name === LUMEN_HWRT_FEATURE_IDENTITY) {
      this.lumenActive = false;
      this.autowireSync.detachLumenHandle();
    }
    return this.renderer.unregisterFeature(name);
  }

  setFeatureEnabled(name: string, enabled: boolean): boolean {
    if (name === 'kernel.taa') this.taaFeatureActive = enabled;
    if (
      name === 'kernel.tsr' ||
      (this.tsrHandle !== undefined && name === this.tsrHandle.feature.name)
    ) {
      this.tsrFeatureActive = enabled;
      if (this.tsrHandle !== undefined) {
        this.renderer.setFeatureEnabled(this.tsrHandle.opaqueFeature.name, enabled);
      }
    }
    const changed = this.renderer.setFeatureEnabled(name, enabled);
    this.giController.onFeatureEnabledChanged(name, enabled);
    this.lumenActive = this.giController.isActive;
    return changed;
  }

  setRenderTargetResolver(
    resolver:
      | ((
          world: World,
          sharedRefId: number,
        ) =>
          | {
              readonly textureId: TextureId;
              readonly width: number;
              readonly height: number;
              readonly format: GPUTextureFormat;
            }
          | undefined)
      | undefined,
  ): void {
    this.renderTargetResolver = resolver;
  }

  getViewportOutputMode(): ViewportOutputMode {
    return this.viewportOutput.getMode();
  }

  getViewportOutputInspection(): ViewportOutputInspection {
    return this.viewportOutput.getInspection();
  }

  setViewportOutputMode(mode: ViewportOutputMode): ViewportOutputInspection {
    return this.viewportOutput.setMode(mode, this.assets, this);
  }

  getRhiDevice(): import('@forgeax/engine-rhi').RhiDevice | undefined {
    return undefined;
  }

  createSparseUiCompositor(
    options: Parameters<typeof createUiCompositor>[0],
  ): Promise<UiCompositorHandle> {
    return createUiCompositor(options);
  }

  static createClothFeature(
    options?: Parameters<typeof createClothFeature>[0],
  ): ReturnType<typeof createClothFeature> {
    return createClothFeature(options);
  }

  static createFleshFeature(
    options?: Parameters<typeof createFleshFeature>[0],
  ): ReturnType<typeof createFleshFeature> {
    return createFleshFeature(options);
  }

  beginViewportHitCapture(capture: ViewportHitCapture): void {
    capture.reject('geometry-coverage');
  }

  endViewportHitCapture(): void {}

  private buildSelectedViewFromCamera(camera: ExtractedKernelWorldView['camera']) {
    const viewMat = camera.view;
    return {
      position: new Float32Array(camera.position),
      right: new Float32Array(
        viewMat !== undefined && viewMat.length >= 16
          ? [viewMat[0] ?? 1, viewMat[4] ?? 0, viewMat[8] ?? 0]
          : [1, 0, 0],
      ),
      up: new Float32Array(
        viewMat !== undefined && viewMat.length >= 16
          ? [viewMat[1] ?? 0, viewMat[5] ?? 1, viewMat[9] ?? 0]
          : [0, 1, 0],
      ),
      viewProjection: new Float32Array(camera.viewProj),
      cullMask: camera.cullMask ?? 0xffff_ffff,
    };
  }

  setPendingPublishedFeatures(payloads: ReadonlyMap<string, unknown> | undefined): void {
    this.pendingPublishedFeatures = payloads;
  }

  hasAdaptedFeature(identity: string): boolean {
    return this.adaptedFeatures.has(identity);
  }

  collectFeatureSourceFeedback(): readonly {
    readonly identity: string;
    readonly feedback: unknown;
    readonly submission: import('../features/types').RenderFeatureSubmission;
  }[] {
    const out: {
      readonly identity: string;
      readonly feedback: unknown;
      readonly submission: import('../features/types').RenderFeatureSubmission;
    }[] = [];
    for (const adapted of this.adaptedFeatures.values()) {
      const fb = adapted.getSourceFeedback?.();
      if (fb !== undefined) {
        out.push({
          identity: adapted.identity,
          feedback: fb.feedback,
          submission: fb.submission,
        });
      }
    }
    return out;
  }

  prepareBatchFeatures(
    world: World,
    views: readonly {
      readonly cameraEntity: EntityHandle;
      readonly width: number;
      readonly height: number;
      readonly render: boolean;
    }[],
    frameNumber: number,
  ): void {
    if (this.adaptedFeatures.size === 0 || views.length === 0) return;
    const batchViews: AdaptedFeatureBatchView[] = [];
    for (const v of views) {
      const extracted = extractWorldViewToKernel(world, {
        width: v.width,
        height: v.height,
        cameraEntity: v.cameraEntity,
      });
      batchViews.push({
        identity: `camera:${Number(v.cameraEntity)}`,
        render: v.render,
        width: v.width,
        height: v.height,
        selectedView: this.buildSelectedViewFromCamera(extracted.camera),
      });
    }
    let topologyChanged = false;
    for (const adapted of this.adaptedFeatures.values()) {
      const publishedData = this.pendingPublishedFeatures?.get(adapted.identity);
      const changed =
        adapted.prepareForBatch !== undefined
          ? adapted.prepareForBatch(world, frameNumber, batchViews, publishedData)
          : adapted.prepareForFrame(
              world,
              frameNumber,
              batchViews[0]?.width ?? 1,
              batchViews[0]?.height ?? 1,
              {
                viewIdentity: batchViews[0]?.identity ?? 'main',
                renderView: batchViews[0]?.render ?? true,
                selectedView: batchViews[0]?.selectedView,
                publishedData,
              },
            );
      if (changed) topologyChanged = true;
      this.renderer.setFeatureEnabled(adapted.identity, !adapted.isFailed());
    }
    this.batchFeaturesPrepared = true;
    if (topologyChanged) {
      (this.renderer as { invalidateFeatureGraph?: () => void }).invalidateFeatureGraph?.();
    }
  }

  private prepareAdaptedFeatures(
    world: World,
    width: number,
    height: number,
    isCompositeOnly: boolean,
    cameraEntity: EntityHandle | undefined,
    camera: ExtractedKernelWorldView['camera'],
  ): void {
    if (this.batchFeaturesPrepared) {
      const runFrameScope = !this.batchFrameScopeConsumed;
      const activeViewId =
        isCompositeOnly || cameraEntity === undefined
          ? undefined
          : `camera:${Number(cameraEntity)}`;
      for (const adapted of this.adaptedFeatures.values()) {
        adapted.selectExecution?.(runFrameScope, activeViewId);
      }
      this.batchFrameScopeConsumed = true;
      return;
    }
    if (isCompositeOnly) {
      for (const adapted of this.adaptedFeatures.values()) {
        adapted.selectExecution?.(false, undefined);
      }
      return;
    }
    const selectedView = this.buildSelectedViewFromCamera(camera);
    const viewIdentity = cameraEntity !== undefined ? `camera:${Number(cameraEntity)}` : 'main';
    let topologyChanged = false;
    for (const adapted of this.adaptedFeatures.values()) {
      const publishedData = this.pendingPublishedFeatures?.get(adapted.identity);
      if (
        adapted.prepareForFrame(world, this.frameNumber, width, height, {
          viewIdentity,
          renderView: true,
          selectedView,
          publishedData,
        })
      ) {
        topologyChanged = true;
      }
      this.renderer.setFeatureEnabled(adapted.identity, !adapted.isFailed());
    }
    if (topologyChanged) {
      (this.renderer as { invalidateFeatureGraph?: () => void }).invalidateFeatureGraph?.();
    }
  }

  private resolveLightFunctionFeatureTexture(
    source: RenderTextureSourceToken,
  ): TextureId | undefined {
    // The environment stage runs before the atlas bake. Later features cannot supply this frame.
    if (source.name !== undefined) {
      const feature = this.adaptedFeatures.get(source.owner);
      return feature?.stage === 'environment'
        ? feature.getMaterialTextureId?.(source.name)
        : undefined;
    }
    let found: TextureId | undefined;
    for (const feature of this.adaptedFeatures.values()) {
      if (feature.stage !== 'environment') continue;
      const id = feature.getMaterialTextureId?.(source.owner);
      if (id === undefined) continue;
      if (found !== undefined) return undefined;
      found = id;
    }
    return found;
  }

  /** Enables or disables rough refraction backdrop mip generation for Standard transmission. */
  setRoughRefractionEnabled(enabled: boolean): void {
    this.roughRefractionEnabled = enabled;
  }

  private applyHostCameraOverrides(
    world: World,
    baseCamera: KernelStandardCameraInput,
    options: KernelRenderWorldOptions,
    visActive: boolean,
  ): KernelStandardCameraInput {
    const hasLodTransition = this.ecsSource.lastLodStats.hasActiveTransition;
    const skipAmbientOcclusion = this.ecsSource.hasUnlitOnlyMaterials;
    const lensWithFrame =
      baseCamera.lensEffects === undefined
        ? undefined
        : { ...baseCamera.lensEffects, frameIndex: this.frameNumber };
    const flareWithContract =
      baseCamera.lensFlare === undefined
        ? undefined
        : { ...baseCamera.lensFlare, portable: options.portableOutputContract === true };
    const baseCameraWithMotionBlur = this.motionBlurSync.augmentCamera(
      world,
      this.ecsSource,
      baseCamera,
      options.deltaSeconds,
    );
    const hasTrans = this.ecsSource.hasTransmissiveMaterials;
    const hasRoughTrans =
      hasTrans && this.roughRefractionEnabled && this.ecsSource.hasRoughTransmissiveMaterials;
    const hasPreTrans = hasTrans && this.ecsSource.hasPreTransmissionTransparentMaterials;
    const hasBackTrans = hasTrans && this.ecsSource.hasTransmissionBackMaterials;
    const transPreEnd = hasPreTrans ? 1 : 0;
    const transBackEnd = hasBackTrans ? 2 : transPreEnd;
    const camera =
      hasTrans ||
      hasLodTransition ||
      skipAmbientOcclusion ||
      lensWithFrame !== undefined ||
      flareWithContract !== undefined
        ? {
            ...baseCameraWithMotionBlur,
            ...(hasTrans
              ? {
                  hasTransmission: true,
                  hasRoughTransmission: hasRoughTrans,
                  transparentQueueCount: 3,
                  transmissionPreEnd: transPreEnd,
                  transmissionBackEnd: transBackEnd,
                }
              : {}),
            ...(hasLodTransition ? { hasLodTransition: true } : {}),
            ...(skipAmbientOcclusion ? { skipAmbientOcclusion: true } : {}),
            ...(lensWithFrame === undefined ? {} : { lensEffects: lensWithFrame }),
            ...(flareWithContract === undefined ? {} : { lensFlare: flareWithContract }),
          }
        : baseCameraWithMotionBlur;
    if (visActive) {
      this.syncViewportOutputCameraMeta(world, options.width, options.height, camera.exposure ?? 1);
      return {
        ...camera,
        tonemap: 'none',
        exposure: 1,
        bloom: undefined,
        vignette: undefined,
        outputEffects: undefined,
        outputColorSpace: options.outputColorSpace,
      };
    }
    const barrelAndLut = this.resolveCameraBarrelAndLut(
      world,
      options.width,
      options.height,
      options.cameraEntity,
    );
    return {
      ...camera,
      outputColorSpace: options.outputColorSpace,
      ...(barrelAndLut.lutTextureId === undefined
        ? {}
        : { colorLutTextureId: barrelAndLut.lutTextureId }),
      outputEffects: {
        ...camera.outputEffects,
        straightAlphaOutput: true,
        ...(barrelAndLut.barrel === undefined ? {} : { barrelDistortion: barrelAndLut.barrel }),
        ...(barrelAndLut.lutStrength === undefined
          ? {}
          : {
              colorLutStrength: barrelAndLut.lutStrength,
              colorLutSize: barrelAndLut.lutSize,
            }),
      },
    };
  }

  private syncHostEcsSubsystems(
    world: World,
    view: ExtractedKernelWorldView,
    lights: ReturnType<typeof resolveDirectionalShadowTargets>,
    envBinding: ReturnType<EcsEnvSync['sync']>,
    oitExcluded: ReadonlySet<EntityHandle> | undefined,
    options: KernelRenderWorldOptions,
  ): {
    readonly finalEnvBinding: ReturnType<EcsEnvSync['sync']>;
    readonly baseCamera: ExtractedKernelWorldView['camera'];
  } {
    if (!this.autoSyncEcsFeatures) {
      return { finalEnvBinding: envBinding, baseCamera: view.camera };
    }
    if (this.ecsSource.lastSyncStats.upserts > 0 || this.ecsSource.lastSyncStats.removed > 0) {
      this.autowireSync.notifyTopologyChanged();
    }
    const reflCtx = {
      width: options.width,
      height: options.height,
      camera: view.camera,
      cameraEntity: options.cameraEntity,
      lights,
      skylight: view.skylight,
      fog: view.fog,
      skybox: view.skybox,
      envBinding,
      frameNumber: this.frameNumber,
      deltaSeconds: options.deltaSeconds,
      elapsedSeconds: options.elapsedSeconds,
    };
    if (this.frameBatchDepth > 0 && this.batchReflectionSynced) {
      if (options.cameraEntity !== undefined) {
        this.reflectionSync.syncPlanarOnly(
          world,
          this.assets,
          this.reflectionAdapter,
          reflCtx,
          true,
        );
      }
    } else {
      this.reflectionSync.sync(world, this.assets, this.reflectionAdapter, reflCtx, false);
    }
    if (this.frameBatchDepth > 0 && !this.batchReflectionSynced) {
      this.batchReflectionSynced = true;
    }
    // Global environment / Skylight remains intact as the outer fallback while active
    // ReflectionProbes blend per-pixel from the GPU PMREM 2D array (@group(2) @binding(18..19)).
    const finalEnvBinding = envBinding;
    const baseCamera = this.subsystemsSync.sync(world, this.assets, this.subsystemsAdapter, {
      atmosphere: this.autowireSync.atmosphereOptics,
      width: options.width,
      height: options.height,
      camera: view.camera,
      lights,
      skylight: view.skylight,
      fog: view.fog,
      skybox: view.skybox,
      envBinding: finalEnvBinding,
      materialUse: this.ecsSource.materialUse,
      oitClaimedEntities: oitExcluded,
      renderPath: options.renderPath === 'auto' ? undefined : options.renderPath,
      subsurfaceQuality: options.subsurfaceQuality,
      deltaSeconds: options.deltaSeconds,
      elapsedSeconds: options.elapsedSeconds,
    });
    this.editorAssistanceSync.sync(world, this.editorAssistanceAdapter, {
      width: options.width,
      height: options.height,
      camera: baseCamera,
      frameId: this.frameNumber,
      deviceGeneration: options.deviceGeneration,
    });
    this.cameraPostEffectsSync.sync(world, this.assets, this.cameraPostEffectsAdapter);
    return { finalEnvBinding, baseCamera };
  }

  /** WaterInfo, then the fluid solver and the ocean patch that read the beds it holds. */
  private syncWaterFeatures(
    world: World,
    options: KernelRenderWorldOptions,
    cameraPosition: readonly [number, number, number],
  ): void {
    if (!this.autoSyncEcsFeatures) return;
    // WaterInfo follows the display view; a render into a texture leaves it alone. It runs
    // first: the fluid solver and the water surfaces read the beds it holds this frame.
    if (options.outputTextureId === undefined)
      this.waterInfoSync.sync(
        world,
        this.waterInfoAdapter,
        this.frameNumber,
        options.viewIdentity ?? 'main',
        cameraPosition,
      );
    this.waterFluidSync.sync(
      world,
      this.waterFluidAdapter,
      this.frameNumber,
      options.elapsedSeconds,
      options.deltaSeconds,
    );
    this.waterOceanSync.sync(world, this.waterOceanAdapter, this.frameNumber);
  }

  /** Finite punctual lights outside the view are dropped when one view owns the frame. */
  private cullViewLights<L extends Parameters<typeof cullFinitePunctualLightsByFrustum>[0]>(
    lights: L,
    options: KernelRenderWorldOptions,
    isCompositeOnly: boolean,
    viewProj: Float32Array,
  ) {
    const canCullViewLights =
      this.frameBatchDepth === 0 &&
      !isCompositeOnly &&
      (options.displayCameraViews === undefined || options.displayCameraViews.length === 0) &&
      !this.lumenActive;
    return canCullViewLights
      ? cullFinitePunctualLightsByFrustum(lights, viewProj, this.frustumPlanesScratch)
      : lights;
  }

  /**
   * Extracts the ECS `World`, refreshes any adapted `RenderFeature` plans, executes the compiled
   * `KernelRenderGraph` in one `submitFrame`, and notifies submitted features.
   */
  renderWorld(
    world: World,
    options: KernelRenderWorldOptions,
  ): Result<FrameSubmitReceipt, KernelError> {
    if (this.lastRenderedWorld !== undefined && this.lastRenderedWorld !== world) {
      this.autowireSync.resetTemporalHistory();
      this.tsrHandle?.resetHistory();
      this.sceneVelocitySync?.resetHistory();
      this.temporalJitterFrame = 0;
    }
    this.lastRenderedWorld = world;
    this.frameNumber += 1;
    this.temporalJitterFrame += 1;
    const view = extractWorldViewToKernel(world, {
      width: options.width,
      height: options.height,
      skybox: options.skybox,
      readbackTicketId: options.readbackTicketId,
      userData: options.userData,
      cameraEntity: options.cameraEntity,
      contactShadows: options.contactShadows,
    });
    const rawLights =
      options.extraLights !== undefined && options.extraLights.length > 0
        ? [...view.lights, ...options.extraLights]
        : view.lights;
    const lights = resolveDirectionalShadowTargets(rawLights, view.camera.position);
    const isCompositeOnly =
      options.displayCameraViews !== undefined &&
      options.displayCameraViews.length > 0 &&
      options.cameraEntity === undefined;
    this.prepareAdaptedFeatures(
      world,
      options.width,
      options.height,
      isCompositeOnly,
      options.cameraEntity,
      view.camera,
    );
    const isDirectOutput = options.directOutput === true && options.renderPath !== 'deferred';
    const forwardPrepassDisabled =
      isDirectOutput ||
      (options.forwardPrepass === false &&
        (options.renderPath !== 'deferred' || !this.renderer.supportsScene4Bgl));
    if (this.autoSyncEcsFeatures) {
      this.autowireSync.sync(
        world,
        this.autowireAdapter,
        isCompositeOnly ? 'composite-only' : options.cameraEntity,
        {
          disablePrepassEffects: forwardPrepassDisabled,
          disableSsr: options.forwardInlineSsr?.enabled === true,
          disableGtao: options.forwardFullDepthSsao?.enabled === true,
        },
      );
    }
    let envBinding = this.envSync.sync(world, this.assets, this);
    if (this.atmosphereHandle?.syncIbl !== undefined) {
      const hasEquirect = envBinding.envCubeTextureId !== undefined;
      const skyIbl = this.autowireSync.getPhysicalSkyIblInput(hasEquirect);
      const synced = this.atmosphereHandle.syncIbl(skyIbl.active, skyIbl.signature);
      if (synced.needsEnable && this.atmosphereHandle.iblFeature !== undefined) {
        this.renderer.setFeatureEnabled(this.atmosphereHandle.iblFeature.name, true);
      }
      if (!hasEquirect && synced.binding !== undefined) {
        envBinding = {
          envCubeTextureId: synced.binding.textureId,
          envCubeIntensity: skyIbl.intensity,
          envCubeMipCount: synced.binding.mipCount,
          envCubePrefiltered: true,
        };
      }
    }
    const oitExcluded =
      this.autoSyncEcsFeatures && !isDirectOutput ? collectOitClaimedEntities(world) : undefined;
    const hasDirectionalShadow = lights.some(
      (l) => l.kind === 'directional' && l.castShadow === true,
    );
    if (this.morphGeometryHandle === undefined) {
      const morphQ = world.query({ read: [MorphWeights] });
      if (morphQ.ok) {
        let hasMorphEntity = false;
        morphQ.value.forEach(() => {
          hasMorphEntity = true;
        });
        if (hasMorphEntity) {
          this.enableMorphGeometry();
        }
      }
    }
    this.syncWaterFeatures(world, options, view.camera.position);
    const syncRes = this.ecsSource.sync(world, {
      deltaSeconds: options.deltaSeconds,
      elapsedSeconds: options.elapsedSeconds,
      excludedEntities: mergeExcludedEntities(oitExcluded, options.excludedEntities),
      hasDirectionalShadow,
      forwardPrepassDisabled,
      forceCpuMorph: options.geometryLane === 'direct',
      cameraEntity: options.cameraEntity,
      keepMeshLevels: isCompositeOnly,
    });
    if (!syncRes.ok) return syncRes;
    this.lastCameraPosition = view.camera.position;
    this.displayCameraViews.configure(undefined);
    let autoStereoBatch = false;
    if (this.frameBatchDepth === 0) {
      const stereoQ = world.query({ read: [Camera, StereoCamera] });
      if (stereoQ.ok) {
        stereoQ.value.forEach(() => {
          autoStereoBatch = true;
        });
      }
      if (autoStereoBatch) this.beginFrameBatch();
    }
    this.mediumFrameSync.bindFallbackBeforeCapture(
      this.assets,
      this.renderer,
      this.ecsSource,
      options.width,
      options.height,
    );
    const { finalEnvBinding, baseCamera } = this.syncHostEcsSubsystems(
      world,
      view,
      lights,
      envBinding,
      oitExcluded,
      options,
    );
    const outputTextureId = options.outputTextureId;
    const visActive = this.viewportOutput.isActive();
    const { mrtGBuffer, gbufferNormalMode } = this.resolveHostGbufferConfig(
      options,
      view,
      visActive,
    );
    const { camera: mergedCamera, renderScale } = this.resolveHostCameraAndRenderScale(
      world,
      baseCamera,
      options,
      visActive,
    );
    this.mediumFrameSync.syncForFrame({
      world,
      assets: this.assets,
      renderer: this.renderer,
      ecsSource: this.ecsSource,
      camera: mergedCamera,
      width: Math.max(1, Math.round(options.width * renderScale)),
      height: Math.max(1, Math.round(options.height * renderScale)),
      frameId: this.frameNumber,
      activePlanar: this.reflectionSync.getActivePlanarBinding(options.cameraEntity),
    });
    this.syncDepthOfFieldForFrame(
      mergedCamera,
      options.width,
      options.height,
      renderScale,
      mergedCamera.sampleCount === 4,
      isCompositeOnly || visActive,
    );
    this.syncCapsuleShadowsForFrame(lights, view.skylight, isCompositeOnly || visActive);
    this.syncProjectedDecalsForFrame(world, isCompositeOnly || visActive);
    this.syncPointsLinesForFrame(world, isCompositeOnly || visActive);
    const wantSceneVelocity =
      !isCompositeOnly &&
      !visActive &&
      (mergedCamera.motionBlur !== undefined ||
        (mergedCamera.sampleCount !== 4 &&
          (this.taaFeatureActive ||
            this.tsrFeatureActive ||
            mergedCamera.jitterNdc !== undefined)));
    this.syncSceneVelocityForFrame(world, wantSceneVelocity);
    const outlineRes = this.outlineSync.sync(
      world,
      this.outlineAdapter,
      view,
      options.cameraEntity,
      isCompositeOnly || options.outputTextureId !== undefined,
    );
    if (!outlineRes.ok) return outlineRes;
    const stencilRef = this.ecsSource.activeStencilRef;
    const viewLights = this.cullViewLights(lights, options, isCompositeOnly, mergedCamera.viewProj);
    const atlas = this.prepareSceneLights(world, view, viewLights, mergedCamera.position, options);
    if (!atlas.ok) {
      if (autoStereoBatch) this.abortFrameBatch();
      return atlas;
    }
    const volRenderW = Math.max(1, Math.round(options.width * renderScale));
    const volRenderH = Math.max(1, Math.round(options.height * renderScale));
    const lfVolBindings = this.lightFunctionAtlas.getVolumeLightFunctionBindings();
    if (this.autoSyncEcsFeatures && this.autowireSync.getVolumetricFogHandle() !== undefined) {
      this.autowireSync.syncVolumetricRuntime(
        this.autowireAdapter,
        volRenderW,
        volRenderH,
        lfVolBindings,
      );
    } else if (this.volumetricFogHandle !== undefined) {
      const extentChanged = this.volumetricFogHandle.configureExtent(volRenderW, volRenderH);
      this.volumetricFogHandle.setLightFunctionAtlas(lfVolBindings);
      if (extentChanged) {
        this.renderer.setFeatureEnabled(this.volumetricFogHandle.featureName, false);
        this.renderer.setFeatureEnabled(this.volumetricFogHandle.featureName, true);
      }
    }
    const display = this.displayCameraViews.configure(options.displayCameraViews);
    if (!display.ok) {
      if (autoStereoBatch) this.abortFrameBatch();
      return display;
    }
    this.ecsSource.prepareTextureBakes();
    let hasFeatureShadowCasters = false;
    for (const adapted of this.adaptedFeatures.values()) {
      if (adapted.hasShadowCasters?.() === true) {
        hasFeatureShadowCasters = true;
        break;
      }
    }
    const forceShadowRefresh = hasFeatureShadowCasters || this.hadFeatureShadowCasters;
    this.hadFeatureShadowCasters = hasFeatureShadowCasters;
    const effectiveCamera = isCompositeOnly ? { ...mergedCamera, cullMask: 0 } : mergedCamera;
    const effectiveSkylight =
      options.ibl === false && view.skylight !== undefined
        ? { ...view.skylight, irradianceOnly: true }
        : view.skylight;
    const atmosphereAerial = this.autowireSync.getAtmosphereAerialInput();
    const wantsVisibleSurface =
      options.renderPath === 'deferred' && options.visibleSurface === true && !visActive;
    let preparedVs: ReturnType<EcsVisibleSurfaceTracker['prepare']> | undefined;
    if (wantsVisibleSurface) {
      preparedVs = this.visibleSurfaceTracker.prepare(
        world,
        this.ecsSource,
        effectiveCamera,
        options.geometryLane === 'direct' ? 'direct' : 'automatic',
      );
    } else if (this.wasVisibleSurfaceActive) {
      this.visibleSurfaceTracker.resetHistory();
      this.renderer.resetVisibleSurfaceHzb();
      this.wasVisibleSurfaceActive = false;
    }
    const occlusionStatistics = this.occlusionStatisticsReadback();
    const receipt = this.renderer.renderCompositeFrame({
      ...view,
      ...(effectiveSkylight === undefined ? {} : { skylight: effectiveSkylight }),
      camera: effectiveCamera,
      ...finalEnvBinding,
      ...(atmosphereAerial === undefined ? {} : { atmosphereAerial }),
      ...(isCompositeOnly ? { compositeOnly: true } : {}),
      ...(forceShadowRefresh ? { shadowCastersRevision: this.frameNumber + 1 } : {}),
      lights: atlas.value,
      occlusionCandidates: this.occlusionCull !== undefined,
      occlusionIndirect: this.occlusionCull?.compactedThisFrame,
      outputTextureId,
      outputTextureFormats: options.outputTextureFormats,
      outputColorLayer: options.outputColorLayer,
      hdrReadbackTicketId: options.hdrReadbackTicketId,
      ldrReadbackTicketId: options.ldrReadbackTicketId,
      visibleSurfaceReadbackTicketId: wantsVisibleSurface
        ? options.visibleSurfaceReadbackTicketId
        : undefined,
      snapshotCopies: options.snapshotCopies,
      extraReadbacks: this.frameReadbacks(options.extraReadbacks, occlusionStatistics),
      mrtGBuffer: isDirectOutput ? false : mrtGBuffer,
      ...(isDirectOutput ? { directOutput: true } : {}),
      ...(options.sceneHdrFormat !== undefined ? { sceneHdrFormat: options.sceneHdrFormat } : {}),
      ...(options.forwardInlineSsr !== undefined
        ? { forwardInlineSsr: options.forwardInlineSsr }
        : {}),
      ...(options.forwardFullDepthSsao !== undefined
        ? { forwardFullDepthSsao: options.forwardFullDepthSsao }
        : {}),
      ...(options.renderPath === 'deferred' && !visActive ? { deferredPath: true } : {}),
      ...(options.maxLocalLights !== undefined ? { maxLocalLights: options.maxLocalLights } : {}),
      ...(options.clusterGrid !== undefined ? { clusterGrid: options.clusterGrid } : {}),
      ...(options.geometryLane !== undefined ? { geometryLane: options.geometryLane } : {}),
      ...(preparedVs !== undefined ? { visibleSurface: preparedVs.kernelData } : {}),
      ...(options.deferredAo !== undefined ? { deferredAo: options.deferredAo } : {}),
      ...(options.deferredSsr !== undefined ? { deferredSsr: options.deferredSsr } : {}),
      ...(options.compactGbuffer === true ? { compactGbuffer: true } : {}),
      ...(options.compactGbufferChannels === true ? { compactGbufferChannels: true } : {}),
      ...(options.projectedDirectionalShadow === true ? { projectedDirectionalShadow: true } : {}),
      ...(options.forwardScreenShadow !== undefined
        ? {
            forwardScreenShadow: {
              ...options.forwardScreenShadow,
              lightEntities: view.lightEntities,
            },
          }
        : {}),
      gbufferNormalMode:
        options.compactGbuffer === true && gbufferNormalMode === 'view'
          ? 'view-packed'
          : gbufferNormalMode,
      ...(renderScale < 0.999 ? { renderScale } : {}),
      ...(this.ecsSource.hasSingleLayerMediumMaterials
        ? { needOpaqueDepthSnapshot: true, hasSingleLayerMedium: true }
        : {}),
      ...(this.ecsSource.hasActiveWater ? { hasWaterSlw: true } : {}),
      ...(this.subsystemsSync.isCameraUnderwater ? { waterUnderwater: true } : {}),
      stencilRef,
      deltaSeconds: options.deltaSeconds,
      elapsedSeconds: options.elapsedSeconds,
    });
    if (autoStereoBatch) {
      if (!receipt.ok) {
        this.settleOcclusionStatistics(occlusionStatistics?.ticketId, false);
        this.visibleSurfaceTracker.discardPreparedFrame();
        this.abortFrameBatch();
        return receipt;
      }
      const batchRes = this.endFrameBatch();
      if (!batchRes.ok) {
        this.settleOcclusionStatistics(occlusionStatistics?.ticketId, false);
        this.visibleSurfaceTracker.discardPreparedFrame();
        return batchRes;
      }
    }
    this.settleOcclusionStatistics(occlusionStatistics?.ticketId, receipt.ok);
    if (receipt.ok) {
      this.lightFunctionAtlas.submitted();
      this.waterFluidSync.submitted();
      this.waterOceanSync.submitted();
      if (options.outputTextureId === undefined) this.waterInfoSync.submitted(this.frameNumber);
      if (preparedVs !== undefined) {
        this.visibleSurfaceTracker.commitPreparedFrame();
        this.lastVisibleSurfaceRecords = preparedVs.records;
        this.wasVisibleSurfaceActive = true;
      }
      this.updatePostSubmitCapsuleShadowInspection();
      if (this.frameBatchDepth > 0) {
        for (const passName of this.renderer.getExecutedPassNames()) {
          if (!this.batchExecutedPassNames.includes(passName)) {
            this.batchExecutedPassNames.push(passName);
          }
        }
        this.pendingBatchNotifyStatus = receipt.value.status;
      } else {
        this.batchExecutedPassNames.length = 0;
        this.notifyWorldSubmitted(receipt.value.status);
      }
    } else if (preparedVs !== undefined) {
      this.visibleSurfaceTracker.discardPreparedFrame();
    }
    return receipt;
  }

  private resolveHostGbufferConfig(
    options: KernelRenderWorldOptions,
    view: ExtractedKernelWorldView,
    visActive: boolean,
  ): {
    readonly mrtGBuffer: boolean;
    readonly gbufferNormalMode: KernelRenderWorldOptions['gbufferNormalMode'];
  } {
    const deferredLightFunctions =
      options.renderPath === 'deferred' && view.lightFunctionCandidates !== undefined;
    const mrtGBuffer =
      visActive ||
      options.renderPath === 'deferred' ||
      (options.forwardInlineSsr?.enabled === true
        ? false
        : (options.mrtGBuffer ?? (this.requiresGBuffer || deferredLightFunctions)));
    const gbufferNormalMode = visActive ? 'world' : options.gbufferNormalMode;
    return { mrtGBuffer, gbufferNormalMode };
  }

  private notifyWorldSubmitted(status: FrameSubmitReceipt['status']): void {
    this.lightModifiers?.submitted();
    this.ecsSource.notifyFrameReceipt(status);
    this.historyPool?.advanceFrame();
    for (const adapted of this.adaptedFeatures.values()) {
      adapted.notifySubmitted();
    }
  }

  private prepareSceneLights(
    world: World,
    view: ExtractedKernelWorldView,
    lights: ExtractedKernelWorldView['lights'],
    cameraPosition: KernelStandardCameraInput['position'],
    options: KernelRenderWorldOptions,
  ): Result<ExtractedKernelWorldView['lights'], KernelError> {
    const atlas = this.lightFunctionAtlas.prepare(
      world,
      lights,
      view.lightFunctionCandidates,
      cameraPosition,
      options.frameId ?? this.frameNumber,
      options.elapsedSeconds ?? 0,
      options.lightFunctionCameraPositions,
      (texture, type, _entity, materialHandle) =>
        texture.source?.source === 'feature' && (type === 'texture' || type === 'texture2d')
          ? this.resolveLightFunctionFeatureTexture(texture.source)
          : this.ecsSource.resolveMaterialTextureId(world, this.renderer, texture, materialHandle),
      options.outputTextureId === undefined && options.cameraEntity === undefined
        ? {
            width: options.width,
            height: options.height,
            format: this.outputFormat,
          }
        : undefined,
    );
    if (!atlas.ok) return atlas;
    this.lightModifiers?.prepare(world, lights, view.lightModifiers, (handle) =>
      this.ecsSource.resolveMaterialTextureId(
        world,
        this.renderer,
        { texture: handle as AssetHandle<'texture'> },
        handle,
      ),
    );
    return atlas;
  }

  setSceneVelocityGpuDriven(enabled: boolean): void {
    this.sceneVelocityGpuDriven = enabled;
  }

  private syncSceneVelocityForFrame(world: World, active: boolean): void {
    if (!active) {
      if (this.sceneVelocityHandle !== undefined && this.sceneVelocityEnabled) {
        this.sceneVelocityHandle.setActive(false);
        this.sceneVelocityHandle.setDraws([], false);
        this.sceneVelocityEnabled = false;
        this.renderer.setFeatureEnabled(this.sceneVelocityHandle.feature.name, false);
        this.renderer.setMotionBlurVelocityViewProvider(undefined);
      }
      return;
    }
    if (this.sceneVelocityHandle === undefined) {
      const created = createSceneVelocityKernelFeature(this.assets);
      if (!created.ok) return;
      this.sceneVelocityHandle = created.value;
      this.sceneVelocitySync = new EcsSceneVelocitySync(this.assets);
      this.sceneVelocityHandle.setActive(true);
      this.renderer.registerFeature(this.sceneVelocityHandle.feature);
      this.sceneVelocityEnabled = true;
    }
    const changed = this.sceneVelocityHandle.setActive(true);
    const covChanged = this.sceneVelocityHandle.setEmitCoverage(!this.tsrFeatureActive);
    if (!this.sceneVelocityEnabled || changed) {
      this.sceneVelocityEnabled = true;
      this.renderer.setFeatureEnabled(this.sceneVelocityHandle.feature.name, true);
    }
    this.renderer.setMotionBlurVelocityViewProvider(() =>
      this.sceneVelocityHandle?.isActive()
        ? this.sceneVelocityHandle.getVelocityViewBytes()
        : undefined,
    );
    const prevReactive = this.sceneVelocityHandle.hasReactiveDraws();
    this.sceneVelocitySync?.sync(world, this.sceneVelocityHandle, this.sceneVelocityGpuDriven);
    const nextReactive = this.sceneVelocityHandle.hasReactiveDraws();
    if (covChanged || prevReactive !== nextReactive) {
      this.renderer.invalidateFeatureGraph();
    }
  }

  private syncPointsLinesForFrame(world: World, suppress: boolean): void {
    if (suppress) {
      if (this.pointsLinesHandle !== undefined) {
        const changed = this.pointsLinesHandle.setDraws([]);
        if (this.pointsLinesEnabled || changed) {
          this.pointsLinesEnabled = false;
          this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, false);
        }
      }
      return;
    }
    if (this.pointsLinesHandle === undefined) {
      // Quick check before allocating feature resources: only install when world has Lines or Points.
      const hasLines = world.query({ read: [MeshFilter, MeshRenderer, Lines] });
      const hasPoints = world.query({ read: [MeshFilter, MeshRenderer, Points] });
      let any = false;
      if (hasLines.ok)
        hasLines.value.forEach(() => {
          any = true;
        });
      if (!any && hasPoints.ok)
        hasPoints.value.forEach(() => {
          any = true;
        });
      if (!any) return;
      const created = createPointsLinesKernelFeature(this.assets, { hdrFormat: this.hdrFormat });
      if (!created.ok) return;
      this.pointsLinesHandle = created.value;
      this.pointsLinesSync = new EcsPointsLinesSync(this.assets);
      this.renderer.registerFeature(this.pointsLinesHandle.feature);
      this.pointsLinesEnabled = true;
    }
    if (this.pointsLinesSync === undefined) return;
    const changed = this.pointsLinesSync.sync(world, this.pointsLinesHandle);
    const active = this.pointsLinesHandle.isActive();
    if (active !== this.pointsLinesEnabled) {
      this.pointsLinesEnabled = active;
      this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, active);
    } else if (changed) {
      this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, false);
      this.renderer.setFeatureEnabled(this.pointsLinesHandle.feature.name, active);
    }
  }

  private syncProjectedDecalsForFrame(world: World, suppress: boolean): void {
    const disable = () => {
      this.projectedDecalHandle?.setDecals([]);
      if (this.projectedDecalHandle !== undefined && this.projectedDecalEnabled) {
        this.setFeatureEnabled(this.projectedDecalHandle.feature.name, false);
        this.projectedDecalEnabled = false;
      }
    };
    if (suppress) {
      disable();
      return;
    }
    const checkQ = world.query({ read: [ProjectedDecal] });
    if (!checkQ.ok) {
      disable();
      return;
    }
    let hasAny = false;
    checkQ.value.forEach(() => {
      hasAny = true;
    });
    if (!hasAny) {
      disable();
      return;
    }
    const snapshots = extractProjectedDecals(world, {
      assets: world.assets,
      visibility: resolveVisibility(world),
    } as PreparedExtractContext);
    if (snapshots.length === 0) {
      disable();
      return;
    }
    const resolveTex = (handle: AssetHandle | undefined): TextureId | undefined => {
      if (handle === undefined || Number(handle) <= 0) return undefined;
      return this.ecsSource.resolveMaterialTextureId(
        world,
        this.renderer,
        { texture: handle as AssetHandle<'texture'> },
        Number(handle),
      );
    };
    const inputs: ProjectedDecalDrawInput[] = snapshots.map((snap) => {
      const mat = snap.material;
      const params = mat.paramSnapshot;
      const color = params?.baseColor;
      const normalScale = params?.normalScale;
      const uvOf = (field: 'baseColorTexture' | 'normalTexture' | 'roughnessTexture') => {
        const coords = mat.textureCoordinates?.get(field);
        if (coords === undefined) return undefined;
        return {
          scale: coords.transform?.scale,
          offset: coords.transform?.offset,
          rotation: coords.transform?.rotation,
          physicalUvScale: coords.physicalUvScale,
        };
      };
      return {
        transform: snap.transform,
        inverse: snap.inverse,
        baseColor: [
          mat.baseColor[0] ?? 1,
          mat.baseColor[1] ?? 1,
          mat.baseColor[2] ?? 1,
          Array.isArray(color) ? (color[3] ?? 1) : 1,
        ],
        colorOpacity: snap.colorOpacity,
        normalOpacity: snap.normalOpacity,
        roughnessOpacity: snap.roughnessOpacity,
        opacity: snap.opacity,
        roughness: mat.roughness,
        normalScale: [
          Array.isArray(normalScale) ? (normalScale[0] ?? 1) : 1,
          Array.isArray(normalScale) ? (normalScale[1] ?? 1) : 1,
        ],
        normalThreshold: snap.normalThreshold,
        hasNormalTexture: snap.textures[1] !== undefined,
        roughnessChannel: Number(params?.roughnessChannel ?? 1),
        alphaCutoff: Number(params?.alphaCutoff ?? 0),
        colorTextureId: resolveTex(mat.textureHandles?.get('baseColorTexture')),
        normalTextureId: resolveTex(mat.textureHandles?.get('normalTexture')),
        roughnessTextureId: resolveTex(mat.textureHandles?.get('roughnessTexture')),
        colorUv: uvOf('baseColorTexture'),
        normalUv: uvOf('normalTexture'),
        roughnessUv: uvOf('roughnessTexture'),
      };
    });
    if (this.projectedDecalHandle === undefined) {
      const res = this.enableProjectedDecals({ enabled: true });
      if (!res.ok) return;
    } else if (!this.projectedDecalEnabled) {
      this.setFeatureEnabled(this.projectedDecalHandle.feature.name, true);
      this.projectedDecalEnabled = true;
    }
    this.projectedDecalHandle?.setDecals(inputs);
  }

  private syncCapsuleShadowsForFrame(
    lights: readonly KernelStandardLightInput[],
    skylight: ExtractedKernelWorldView['skylight'],
    suppress: boolean,
  ): void {
    const state = this.ecsSource.getCapsuleShadowState();
    if (suppress || state.requested === 0) {
      this.lastCapsuleShadowInspection = undefined;
      if (this.capsuleShadowHandle !== undefined && this.capsuleShadowEnabled) {
        this.capsuleShadowHandle.setParams({
          active: false,
          capsules: state.capsules,
          capsuleCount: 0,
          lightDirection: [0, -1, 0],
        });
        this.setFeatureEnabled(this.capsuleShadowHandle.feature.name, false);
        this.capsuleShadowEnabled = false;
      }
      return;
    }
    const sun = lights.find((l) => l.kind === 'directional' && l.castShadow === true);
    if (state.admitted === 0 || state.capsuleCount === 0 || sun === undefined) {
      this.lastCapsuleShadowInspection = {
        requested: state.requested,
        admitted: state.admitted,
        capsuleCount: 0,
        droppedCapsules: 0,
        fallbacks: state.fallbacks,
        tileCount: 0,
        tileOverflow: 0,
      };
      if (this.capsuleShadowHandle !== undefined && this.capsuleShadowEnabled) {
        this.capsuleShadowHandle.setParams({
          active: false,
          capsules: state.capsules,
          capsuleCount: 0,
          lightDirection: [0, -1, 0],
        });
        this.setFeatureEnabled(this.capsuleShadowHandle.feature.name, false);
        this.capsuleShadowEnabled = false;
      }
      return;
    }
    const hasReceiver = state.hasShadowReceiver !== false;
    if (!hasReceiver) {
      if (this.capsuleShadowHandle !== undefined && this.capsuleShadowEnabled) {
        this.capsuleShadowHandle.setParams({
          active: false,
          capsules: state.capsules,
          capsuleCount: 0,
          lightDirection: sun.direction ?? [0, -1, 0],
        });
        this.setFeatureEnabled(this.capsuleShadowHandle.feature.name, false);
        this.capsuleShadowEnabled = false;
      }
      this.lastCapsuleShadowInspection = {
        requested: state.requested,
        admitted: state.admitted,
        capsuleCount: state.capsuleCount,
        droppedCapsules: 0,
        fallbacks: state.fallbacks,
        tileCount: 0,
        tileOverflow: 0,
      };
      return;
    }
    if (this.capsuleShadowHandle === undefined) {
      const res = this.enableCapsuleShadows();
      if (!res.ok) return;
    } else if (!this.capsuleShadowEnabled) {
      this.setFeatureEnabled(this.capsuleShadowHandle.feature.name, true);
      this.capsuleShadowEnabled = true;
    }
    const sunInt = Math.max(sun.intensity ?? 1, 0.01);
    const skyInt = Math.max(skylight?.intensity ?? 0.15, 0);
    const ambientFloor = Math.max(0.05, Math.min(0.4, (skyInt * 0.6) / (sunInt + skyInt * 0.6)));
    this.capsuleShadowHandle?.setParams({
      active: true,
      capsules: state.capsules,
      capsuleCount: state.capsuleCount,
      lightDirection: sun.direction ?? [0, -1, 0],
      lightAngularRadius: sun.shadowAngularRadius ?? 0,
      ambientFloor,
    });
  }

  private updatePostSubmitCapsuleShadowInspection(): void {
    const state = this.ecsSource.getCapsuleShadowState();
    if (state.requested === 0) {
      this.lastCapsuleShadowInspection = undefined;
      return;
    }
    if (
      state.admitted === 0 ||
      this.capsuleShadowHandle === undefined ||
      !this.capsuleShadowEnabled
    ) {
      return;
    }
    const stats = this.capsuleShadowHandle.getLastStats();
    this.lastCapsuleShadowInspection = {
      requested: state.requested,
      admitted: state.admitted,
      capsuleCount: stats.capsuleCount,
      droppedCapsules: stats.droppedCapsules,
      fallbacks: state.fallbacks,
      tileCount: stats.tileCount,
      tileOverflow: stats.tileOverflow,
    };
  }

  private syncDepthOfFieldForFrame(
    camera: KernelStandardCameraInput,
    width: number,
    height: number,
    renderScale: number,
    isMsaaDepth: boolean,
    suppress: boolean,
  ): void {
    const dof = suppress ? undefined : camera.depthOfField;
    const want = dof !== undefined && dof.maxRadiusPixels > 0;
    if (!want || dof === undefined) {
      if (this.dofHandle !== undefined && this.dofEnabled) {
        this.setFeatureEnabled(this.dofHandle.featureName, false);
        this.dofEnabled = false;
      }
      return;
    }
    const extent = resolveDofSceneExtent(
      width,
      height,
      renderScale < 0.999 ? renderScale : undefined,
    );
    if (this.dofHandle === undefined) {
      const res = this.enableDepthOfField({
        blurSide: dof.blurSide,
        isMsaaDepth,
        outputWidth: extent.width,
        outputHeight: extent.height,
      });
      if (!res.ok) return;
      this.dofEnabled = true;
      return;
    }
    const topoChanged = this.dofHandle.configureTopology({
      blurSide: dof.blurSide,
      isMsaaDepth,
      outputWidth: extent.width,
      outputHeight: extent.height,
    });
    if (topoChanged) {
      this.renderer.invalidateFeatureGraph();
    }
    if (topoChanged || !this.dofEnabled) {
      this.setFeatureEnabled(this.dofHandle.featureName, true);
      this.dofEnabled = true;
    }
  }

  private resolveHostCameraAndRenderScale(
    world: World,
    baseCamera: KernelStandardCameraInput,
    options: KernelRenderWorldOptions,
    visActive: boolean,
  ): {
    readonly camera: KernelStandardCameraInput;
    readonly renderScale: number;
  } {
    let ecsDrsScale: number | undefined;
    if (options.compositeOnly !== true) {
      const targetKey = options.cameraEntity ?? getActiveCamera(world)?.entity;
      const drsQ = world.query({ read: [Camera, DynamicResolution] });
      if (drsQ.ok) {
        drsQ.value.forEach((row) => {
          if (ecsDrsScale !== undefined) return;
          if (targetKey !== undefined && Number(row.entity) !== Number(targetKey)) return;
          const drs = row.get(DynamicResolution);
          if (Number.isFinite(drs.minScale) && Number.isFinite(drs.maxScale)) {
            const clamped = Math.max(0.5, Math.min(1.0, drs.maxScale));
            if (clamped < 0.999) ecsDrsScale = clamped;
          }
        });
      }
    }
    const tsrFeatureEntry =
      this.tsrHandle !== undefined
        ? this.renderer.listFeatures().find((f) => f.name === this.tsrHandle?.feature.name)
        : undefined;
    const tsrActive = !visActive && tsrFeatureEntry !== undefined && tsrFeatureEntry.enabled;
    const renderScale =
      options.renderScale ??
      ecsDrsScale ??
      (tsrActive && this.tsrHandle !== undefined ? this.tsrHandle.getRenderScale() : 1.0);
    const aeEntry =
      this.autoExposureHandle !== undefined
        ? this.renderer.listFeatures().find((f) => f.name === this.autoExposureHandle?.feature.name)
        : undefined;
    if (
      aeEntry?.enabled === true &&
      this.autoExposureHandle?.setViewport?.(options.width, options.height) === true
    ) {
      this.renderer.invalidateFeatureGraph();
    }
    if (tsrActive && this.tsrHandle !== undefined) {
      this.tsrHandle.setActiveViewKey(
        options.cameraEntity !== undefined ? `v${Number(options.cameraEntity)}` : '',
      );
      if (Math.abs(this.tsrHandle.getRenderScale() - renderScale) > 1e-4) {
        this.tsrHandle.setRenderScale(renderScale);
      }
      const needsHalf =
        baseCamera.bloom?.enabled === true ||
        (baseCamera.autoExposure !== undefined && baseCamera.autoExposure.mode !== 'manual') ||
        baseCamera.lensFlare !== undefined;
      if (this.tsrHandle.setEmitHalfOutput(needsHalf)) {
        this.renderer.invalidateFeatureGraph();
      }
    }
    let camera = this.applyHostCameraOverrides(world, baseCamera, options, visActive);
    const taaFeatureEntry = this.renderer.listFeatures().find((f) => f.name === 'kernel.taa');
    const taaActive =
      !visActive && !tsrActive && this.taaFeatureActive && taaFeatureEntry?.enabled === true;
    if (tsrActive || taaActive) {
      const { width: rw, height: rh } = resolveRenderScaledExtent(
        options.width,
        options.height,
        renderScale,
      );
      camera = applyTsrJitterToCamera(
        camera,
        this.temporalJitterFrame,
        rw,
        rh,
        renderScale,
        tsrActive,
      );
    }
    return { camera, renderScale };
  }

  private resolveCameraBarrelAndLut(
    world: World,
    width: number,
    height: number,
    cameraEntity?: KernelRenderWorldOptions['cameraEntity'],
  ): {
    readonly barrel?:
      | {
          readonly strength: number;
          readonly centerX: number;
          readonly centerY: number;
          readonly aspect: number;
          readonly radiusSquared: number;
        }
      | undefined;
    readonly lutTextureId?: TextureId | undefined;
    readonly lutStrength?: number | undefined;
    readonly lutSize?: number | undefined;
  } {
    let barrel:
      | {
          readonly strength: number;
          readonly centerX: number;
          readonly centerY: number;
          readonly aspect: number;
          readonly radiusSquared: number;
        }
      | undefined;
    let lutHandle = 0;
    let lutStrength = 0;
    const q = world.query({ read: [Camera], optional: [BarrelDistortion] });
    if (q.ok) {
      let matched = false;
      q.value.forEach((row) => {
        if (matched) return;
        const cam = row.get(Camera);
        const isTarget =
          cameraEntity !== undefined ? row.entity === cameraEntity : (cam.target ?? 0) === 0;
        if (!isTarget) return;
        matched = true;
        const bd = row.get(BarrelDistortion);
        if (bd !== undefined) {
          const mapRes = createBarrelDistortionMapping(width, height, bd);
          if (mapRes.ok && mapRes.value.strength !== 0) {
            barrel = {
              strength: mapRes.value.strength,
              centerX: mapRes.value.centerX,
              centerY: mapRes.value.centerY,
              aspect: mapRes.value.aspect,
              radiusSquared: mapRes.value.radiusSquared,
            };
          }
        }
        const rawLut = typeof cam.colorLut === 'number' ? cam.colorLut : 0;
        const rawStr = Number.isFinite(cam.colorLutStrength) ? cam.colorLutStrength : 1;
        if (rawLut > 0 && rawStr > 0) {
          lutHandle = rawLut;
          lutStrength = rawStr;
        }
      });
    }
    const lut = this.ensureCameraColorLutTexture(world, lutHandle);
    return {
      ...(barrel === undefined ? {} : { barrel }),
      ...(lut === undefined ? {} : { lutTextureId: lut.textureId, lutStrength, lutSize: lut.size }),
    };
  }

  private ensureCameraColorLutTexture(
    world: World,
    handle: number,
  ): { readonly textureId: TextureId; readonly size: number } | undefined {
    if (handle <= 0) return undefined;
    const assetsObj = world.assets as
      | {
          readonly read?: (h: number) => {
            readonly ok: boolean;
            readonly value?: {
              readonly kind?: string;
              readonly format?: GPUTextureFormat;
              readonly shape?: {
                readonly viewDimension?: string;
                readonly extent?: {
                  readonly width: number;
                  readonly height: number;
                  readonly depth?: number;
                };
              };
              readonly data?: Uint8Array;
            };
          };
        }
      | undefined;
    const res = assetsObj?.read?.(handle);
    const asset = res?.ok ? res.value : undefined;
    if (
      asset?.kind !== 'texture' ||
      asset.shape?.viewDimension !== '3d' ||
      asset.data === undefined ||
      asset.format === undefined
    ) {
      return undefined;
    }
    const n = asset.shape.extent?.width ?? 0;
    if (n < 2 || asset.shape.extent?.height !== n || asset.shape.extent?.depth !== n) {
      return undefined;
    }
    if (
      this.cachedColorLut !== undefined &&
      this.cachedColorLut.handle === handle &&
      this.cachedColorLut.dataRef === asset.data
    ) {
      return { textureId: this.cachedColorLut.textureId, size: this.cachedColorLut.size };
    }
    if (this.cachedColorLut !== undefined) {
      this.assets.destroyTexture(this.cachedColorLut.textureId);
      this.cachedColorLut = undefined;
    }
    const format = GPU_TO_KERNEL_TEXTURE_FORMAT[asset.format] ?? TEXTURE_FORMAT_RGBA8_UNORM;
    const created = this.assets.createTexture(
      {
        width: n,
        height: n,
        arrayLayerCount: n,
        dimension: '3d',
        format,
        label: `kernel.camera-color-lut.${handle}`,
      },
      asset.data,
    );
    if (!created.ok) return undefined;
    this.cachedColorLut = { handle, dataRef: asset.data, size: n, textureId: created.value };
    return { textureId: created.value, size: n };
  }

  private syncViewportOutputCameraMeta(
    world: World,
    width: number,
    height: number,
    exposure: number,
  ): void {
    let near = 0.1;
    let far = 1000;
    let isOrtho = false;
    const q = world.query({ read: [Camera] });
    if (q.ok) {
      let found = false;
      q.value.forEach((row) => {
        if (found) return;
        const cam = row.get(Camera);
        near = Number.isFinite(cam.near) && cam.near > 0 ? cam.near : 0.1;
        far = Number.isFinite(cam.far) && cam.far > near ? cam.far : 1000;
        isOrtho = cam.projection === CAMERA_PROJECTION_ORTHOGRAPHIC;
        found = true;
      });
    }
    this.viewportOutput.setFrameParams({ width, height, near, far, isOrtho, exposure });
  }

  readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>> {
    return this.renderer.readbackTicket(ticketId);
  }

  abortInFlightReadbacks(): void {
    this.renderer.abortInFlightReadbacks();
  }

  get extendedLightingResourceCount(): number {
    return 2 + (this.lightModifiers?.resourceCount ?? 0);
  }

  get isInFrameBatch(): boolean {
    return this.frameBatchDepth > 0;
  }

  beginFrameBatch(): void {
    if (this.frameBatchDepth === 0) {
      this.batchFrameScopeConsumed = false;
      this.batchFeaturesPrepared = false;
      this.batchReflectionSynced = false;
      this.batchExecutedPassNames.length = 0;
    }
    this.frameBatchDepth += 1;
    this.renderer.beginFrameBatch();
  }

  endFrameBatch(): Result<void, KernelError> {
    this.frameBatchDepth = Math.max(0, this.frameBatchDepth - 1);
    const res = this.renderer.endFrameBatch();
    if (this.frameBatchDepth === 0) {
      this.batchFrameScopeConsumed = false;
      this.batchFeaturesPrepared = false;
      this.batchReflectionSynced = false;
    }
    if (res.ok && this.frameBatchDepth === 0 && this.pendingBatchNotifyStatus !== undefined) {
      const status = this.pendingBatchNotifyStatus;
      this.pendingBatchNotifyStatus = undefined;
      this.notifyWorldSubmitted(status);
    } else if (!res.ok) {
      this.pendingBatchNotifyStatus = undefined;
      this.lightFunctionAtlas.invalidateBaked();
    }
    return res;
  }

  abortFrameBatch(): void {
    this.frameBatchDepth = 0;
    this.batchFrameScopeConsumed = false;
    this.batchFeaturesPrepared = false;
    this.batchReflectionSynced = false;
    this.batchExecutedPassNames.length = 0;
    this.pendingBatchNotifyStatus = undefined;
    this.lightFunctionAtlas.invalidateBaked();
    this.renderer.abortFrameBatch();
  }

  inspectGraph(): CompiledKernelGraphInfo | undefined {
    return this.renderer.inspectGraph();
  }

  getExecutedPassNames(): readonly string[] {
    if (this.frameBatchDepth === 0 && this.batchExecutedPassNames.length > 0) {
      return this.batchExecutedPassNames;
    }
    return this.renderer.getExecutedPassNames();
  }

  getGraphTarget(_name: string):
    | {
        readonly texture: import('@forgeax/engine-rhi').Texture;
        readonly format: string;
        readonly width: number;
        readonly height: number;
        readonly usage: number;
        readonly sampleCount?: number;
      }
    | undefined {
    return undefined;
  }

  setPostRenderSurfaceHook(
    _hook:
      | ((
          encoder: import('@forgeax/engine-rhi').RhiCommandEncoder,
          surfaceTexture: import('@forgeax/engine-rhi').Texture,
        ) => void)
      | undefined,
    _targetReadbackTicketId?: number,
  ): void {}

  stats(): KernelStandardSceneStats {
    return this.renderer.stats();
  }

  hasPendingEncodedTextures(): boolean {
    return this.ecsSource.hasPendingEncodedTextures();
  }

  /** Register submitted terrain sections on `receipt` for `querySubmittedTerrainHeight`. */
  registerSubmittedTerrainReceipt(
    world: World,
    receipt: FrameReceipt,
    isCurrent: (receipt: FrameReceipt) => boolean,
  ): void {
    const sections = collectSubmittedTerrainSectionsWithLod(world, this.lastCameraPosition);
    if (sections.length === 0) return;
    if (this.terrainReceiptOwner === undefined) {
      this.terrainReceiptOwner = createTerrainReceiptOwner(isCurrent);
    }
    this.terrainReceiptOwner.register(receipt, [{ view: 'main', sections }]);
  }

  /** Clear all terrain receipts owned by this host (called on recovery/disposal). */
  clearSubmittedTerrainReceipts(): void {
    if (this.cachedColorLut !== undefined) {
      this.assets.destroyTexture(this.cachedColorLut.textureId);
      this.cachedColorLut = undefined;
    }
    this.terrainReceiptOwner?.clear();
  }

  getLastForwardScreenShadowState() {
    return this.renderer.getLastForwardScreenShadowState();
  }

  getLastVisibleSurfaceRecords(): Uint32Array {
    return this.lastVisibleSurfaceRecords;
  }

  resetVisibleSurfaceHistory(): void {
    this.visibleSurfaceTracker.resetHistory();
    this.renderer.resetVisibleSurfaceHzb();
    this.wasVisibleSurfaceActive = false;
  }

  discardReadbackTicket(ticketId: number): void {
    this.renderer.discardReadbackTicket(ticketId);
  }

  getLastClusterLightingStats(): KernelClusterLightingStats {
    return this.renderer.getLastClusterLightingStats();
  }

  getLastClusterFallbackUpload() {
    return this.renderer.getLastClusterFallbackUpload();
  }

  dispose(): void {
    this.displayCameraViews.dispose();
    this.lightFunctionAtlas.dispose();
    this.lightModifiers?.dispose();
    for (const adapted of this.adaptedFeatures.values()) {
      this.renderer.unregisterFeature(adapted.identity);
      adapted.dispose();
    }
    this.adaptedFeatures.clear();
    for (const [name, disposeFn] of this.ownedFeatureDisposers) {
      this.renderer.unregisterFeature(name);
      disposeFn();
    }
    this.ownedFeatureDisposers.clear();
    this.bakedFieldHandle = undefined;
    this.debugDrawHandle = undefined;
    if (this.tsrHandle !== undefined) {
      this.renderer.unregisterFeature(this.tsrHandle.opaqueFeature.name);
    }
    this.tsrHandle = undefined;
    this.autoExposureHandle = undefined;
    if (this.cachedColorLut !== undefined) {
      this.assets.destroyTexture(this.cachedColorLut.textureId);
      this.cachedColorLut = undefined;
    }
    this.clearPublishedVideoFrames();
    this.terrainReceiptOwner?.clear();
    this.terrainReceiptOwner = undefined;
    this.giController.reset();
    this.lumenActive = false;
    this.autowireSync.reset();
    this.reflectionSync.dispose(this.assets);
    this.mediumFrameSync.dispose(this.assets);
    this.subsystemsSync.dispose(this.assets);
    this.editorAssistanceSync.reset();
    this.outlineSync.dispose();
    this.pointsLinesSync?.dispose();
    this.pointsLinesSync = undefined;
    if (this.pointsLinesHandle !== undefined) {
      this.renderer.unregisterFeature(this.pointsLinesHandle.feature.name);
      this.pointsLinesHandle.dispose();
      this.pointsLinesHandle = undefined;
      this.pointsLinesEnabled = false;
    }
    this.sceneVelocitySync?.dispose();
    this.sceneVelocitySync = undefined;
    if (this.sceneVelocityHandle !== undefined) {
      this.renderer.unregisterFeature(this.sceneVelocityHandle.feature.name);
      this.sceneVelocityHandle.dispose();
      this.sceneVelocityHandle = undefined;
      this.sceneVelocityEnabled = false;
    }
    this.motionBlurSync.reset();
    this.cameraPostEffectsSync.dispose(this.cameraPostEffectsAdapter);
    this.renderer.unregisterFeature('kernel.cubemap-skybox');
    this.envSync.dispose(this.assets);
    this.renderer.unregisterFeature(FEATURE_VIEWPORT_OUTPUT);
    this.viewportOutput.dispose();
    if (this.historyPool !== undefined) {
      this.historyPool.dispose();
      this.historyPool = undefined;
    }
    this.ecsSource.dispose();
    if (this.ownsRenderer) {
      this.renderer.dispose();
    }
  }
}

export function createKernelRenderHost(
  kernel: RenderKernelExecutionTarget,
  options?: KernelRenderHostOptions,
): Result<KernelRenderHost, KernelError> {
  return KernelRenderHost.create(kernel, options);
}

export function createKernelRenderHostFromRenderer(
  renderer: KernelStandardSceneRenderer,
  options?: KernelRenderHostAttachOptions,
): Result<KernelRenderHost, KernelError> {
  return KernelRenderHost.fromRenderer(renderer, options);
}

export interface OwnedKernelRenderHost {
  readonly host: KernelRenderHost;
  readonly kernel: WasmWgpuRenderKernel;
  /** The format of the surface a device-owning kernel presents to. */
  readonly surfaceFormat?: GPUTextureFormat | undefined;
  /** Settles when a device-owning kernel loses its device. */
  readonly deviceLost?: Promise<{ readonly reason: string; readonly message: string }> | undefined;
  /** See `WasmWgpuRenderKernel.onDeviceError`. */
  readonly onDeviceError?: ((listener: (message: string) => void) => () => void) | undefined;
  /** Starts GPU pass timing on a device-owning kernel; false without timestamp queries. */
  readonly enablePassTiming?:
    | ((maxPassesPerFrame: number, maxFramesInFlight: number) => boolean)
    | undefined;
  /** Limits of the device a device-owning kernel created, keyed by their WebGPU names. */
  readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
  /** Nanoseconds per timestamp tick of a device-owning kernel, when it can time passes. */
  readonly timestampPeriodNanoseconds?: number | undefined;
  /** The pass timings of the frame a device-owning kernel submitted last. */
  readonly takeFrameTiming?:
    | (() => ReturnType<WasmWgpuRenderKernel['takeFrameTiming']>)
    | undefined;
  /** The kernel's call journal up to the last submitted frame, when it was created with a budget. */
  readonly captureKernelJournal?:
    | (() => ReturnType<WasmWgpuRenderKernel['captureJournal']>)
    | undefined;
  /** Presents a device-owning kernel's surface in a colour space; the value is whether it applied. */
  readonly setSurfaceColorSpace?:
    | ((colorSpace: 'srgb' | 'display-p3') => Result<boolean, KernelError>)
    | undefined;
  dispose(): void;
}

export interface CreateKernelRenderHostForCanvasOptions extends KernelRenderHostOptions {
  /** The initialized `@forgeax/engine-wgpu-wasm` module that contains the kernel. */
  readonly wgpuWasmModule: WasmWgpuKernelModule;
  /** The browser GPU implementation the kernel creates its device on. */
  readonly backend: 'webgpu' | 'webgl2';
  /** Observes the device the kernel creates; a frame recorder attaches here. */
  readonly gpuDeviceObserver?: KernelGpuDeviceObserver | undefined;
  /** See `WasmWgpuRenderKernel.createForCanvas`. */
  readonly submitFault?: (() => KernelSubmitFault | undefined) | undefined;
  /** How the page composites the canvas; `'opaque'` when omitted. */
  readonly surfaceAlphaMode?: 'opaque' | 'premultiplied' | undefined;
  /**
   * A presentation target the kernel cannot bind itself; see
   * `WasmWgpuRenderKernel.createForCanvas`. Pass `null` as the canvas with it.
   */
  readonly hostSurface?: ((device: GPUDevice) => () => GPUTexture | null | undefined) | undefined;
  /** See `WasmWgpuRenderKernel.createForCanvas`. */
  readonly journalBudgetBytes?: number | undefined;
  /** See `WasmWgpuRenderKernel.createForCanvas`. */
  readonly captureTwin?: boolean | undefined;
}

/**
 * Bootstraps a `KernelRenderHost` on a kernel that creates its own device. With a canvas it
 * presents to that canvas itself: the canvas's backing size is the surface size, and the host
 * presents in the surface's format. With `null` it is headless. No `RhiDevice` exists on this
 * route.
 */
export async function createKernelRenderHostForCanvas(
  canvas: WasmWgpuKernelCanvas | null,
  options: CreateKernelRenderHostForCanvasOptions,
): Promise<Result<OwnedKernelRenderHost, KernelError>> {
  let kernel: WasmWgpuRenderKernel;
  try {
    kernel = await WasmWgpuRenderKernel.createForCanvas(
      options.wgpuWasmModule,
      canvas,
      options.backend,
      {
        ...(options.gpuDeviceObserver === undefined
          ? {}
          : { gpuDeviceObserver: options.gpuDeviceObserver }),
        ...(options.submitFault === undefined ? {} : { submitFault: options.submitFault }),
        ...(options.surfaceAlphaMode === undefined
          ? {}
          : { surfaceAlphaMode: options.surfaceAlphaMode }),
        ...(options.hostSurface === undefined ? {} : { hostSurface: options.hostSurface }),
        ...(options.journalBudgetBytes === undefined
          ? {}
          : { journalBudgetBytes: options.journalBudgetBytes }),
        ...(options.captureTwin === undefined ? {} : { captureTwin: options.captureTwin }),
      },
    );
  } catch (cause) {
    return kernelErr(
      'kernel-surface-unavailable',
      'createKernelRenderHostForCanvas',
      canvas === null
        ? `a headless ${options.backend} device`
        : `a ${options.backend} device for the canvas`,
      cause instanceof Error ? cause.message : String(cause),
    );
  }
  const outputFormat = kernel.surfaceFormat();
  const hostRes = KernelRenderHost.create(kernel, {
    ...options,
    headless: canvas === null && options.hostSurface === undefined,
    ...(outputFormat === undefined ? {} : { outputFormat }),
    ...(options.hdrFormat === undefined && kernel.supportsHdrColorTargets()
      ? { hdrFormat: 'rgba16float' as const }
      : {}),
  });
  if (!hostRes.ok) {
    kernel.dispose();
    return hostRes;
  }
  let disposed = false;
  return ok({
    host: hostRes.value,
    kernel,
    surfaceFormat: outputFormat,
    deviceLost: kernel.deviceLost,
    onDeviceError: (listener) => kernel.onDeviceError(listener),
    setSurfaceColorSpace: (colorSpace) => kernel.setSurfaceColorSpace(colorSpace),
    enablePassTiming: (maxPasses, maxFrames) => kernel.enablePassTiming(maxPasses, maxFrames),
    deviceLimits: kernel.deviceLimits(),
    timestampPeriodNanoseconds: kernel.timestampPeriodNanoseconds(),
    takeFrameTiming: () => kernel.takeFrameTiming(),
    captureKernelJournal: () => kernel.captureJournal(),
    dispose() {
      if (disposed) return;
      disposed = true;
      hostRes.value.dispose();
      kernel.dispose();
    },
  });
}
