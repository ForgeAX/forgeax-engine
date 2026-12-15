// Option and inspection types for `KernelRenderHost`.

import type { EntityHandle } from '@forgeax/engine-ecs';
import type {
  KernelClusterGridSize,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardRendererOptions,
  KernelStandardSkyboxInput,
  TextureOrTempId,
} from '@forgeax/engine-render-kernel';
import type { StandardGiProfile } from '../pipeline/standard-profile';
import type { KernelDisplayCameraView } from './display-camera-views';
import type { EcsLumenAutowireConfig } from './ecs-autowire-sync';
import type { EcsSceneSourceOptions } from './ecs-scene-source';
import type { CreateKernelWater } from './kernel-water';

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
  /**
   * The water this host renders: `kernelWater` of `@forgeax/engine-water/render`. Without it
   * the host draws no water surface and runs no water simulation feature.
   */
  readonly water?: CreateKernelWater | undefined;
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
  /**
   * The water this host renders: `kernelWater` of `@forgeax/engine-water/render`. Without it
   * the host draws no water surface and runs no water simulation feature.
   */
  readonly water?: CreateKernelWater | undefined;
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
  readonly excludedEntities?: ReadonlySet<EntityHandle> | undefined;
  readonly cameraEntity?: EntityHandle | undefined;
  readonly snapshotCopies?: KernelStandardFrameInput['snapshotCopies'] | undefined;
  readonly extraReadbacks?: KernelStandardFrameInput['extraReadbacks'] | undefined;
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
  readonly surfaceMipBias?: number | undefined;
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
  /** Standard output contract (`'standard-output-v1'` standalone V1 passes or `'standard-output-v2'` fused). */
  readonly outputContract?: 'standard-output-v1' | 'standard-output-v2' | undefined;
  /** When false, disables output UNORM8 dithering on the standard output path. */
  readonly outputDither?: boolean | undefined;
  /** When true, applies premultiplied-alpha handling on the standard output pass. */
  readonly premultipliedAlpha?: boolean | undefined;
  /** Optional RenderProfile veto for screen-space contact shadows (`false` disables). */
  readonly contactShadows?: boolean | undefined;
  /** When false, suppresses specular IBL and sky specular reflectance while retaining diffuse skylight. */
  readonly ibl?: boolean | undefined;
  /** Optional extra lights (e.g. from a peer `ThreeSceneSource`) merged with ECS lights. */
  readonly extraLights?: readonly KernelStandardLightInput[] | undefined;
}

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
