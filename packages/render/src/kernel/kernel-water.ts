// The water a kernel host renders, as the host sees it. The host owns the frame, the device
// and the Single Layer Water and WaterAdvanced passes; the water package owns the
// simulation features and the surface draws and supplies them through this contract.

import type { World } from '@forgeax/engine-ecs';
import type {
  KernelAssetApi,
  KernelError,
  KernelOwnedAssetApi,
  KernelReadbackResult,
  KernelRenderFeature,
  KernelSceneSource,
  KernelStandardExtraReadback,
  KernelStandardPipelineFrame,
  KernelStandardRenderObjectInput,
  Result,
  TextureId,
} from '@forgeax/engine-render-kernel';
import type { RenderFeatureDiagnostics } from '../features/types';
import type { HostFeatureCapabilityFlags } from './kernel-render-host-helpers';

/** What a kernel host lends the water it renders. */
export interface KernelWaterHost {
  readonly source: KernelSceneSource;
  readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  readonly supportsScene4Bgl: boolean;
  readonly maxStorageBuffersPerShaderStage: number | undefined;
  /** Device facts, read when a feature is created. */
  capabilities(): HostFeatureCapabilityFlags;
  /** Registers a created feature; the host disposes it with itself. */
  registerFeature<
    T extends {
      readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
      dispose(): void;
    },
  >(created: Result<T, KernelError>): Result<T, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  /** The pixels of a texture named in `readbacks()` for the submitted frame. */
  readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>>;
  /** The uploaded texture of an asset the World holds. */
  assetTexture(world: World, guid: string): TextureId | undefined;
  /** A texture the scene source uploaded under `key`. */
  sceneTexture(key: string): TextureId | undefined;
  /** The opaque depth snapshot at a render size, where the pipeline keeps one. */
  opaqueDepthTexture(width: number, height: number): TextureId | undefined;
}

/** One frame of a host, as the simulation features read it. The host reuses the object. */
export interface KernelWaterFrame {
  readonly frameNumber: number;
  readonly elapsedSeconds: number | undefined;
  readonly deltaSeconds: number | undefined;
  /** The display view the frame renders; `undefined` while it renders into a texture. */
  readonly displayView: string | undefined;
  readonly cameraPosition: readonly [number, number, number];
}

/** The water of one kernel host. */
export interface KernelWater {
  /** Whether a surface is drawn; the frame then runs the Single Layer Water pass. */
  readonly hasSurfaces: boolean;
  /** Runs the simulation features of a frame, before its scene sync. */
  syncFeatures(world: World, frame: KernelWaterFrame): void;
  /** Adds and removes the surface draws with the scene's derived geometry. */
  syncDraws(
    world: World,
    elapsedSeconds: number,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void;
  /** Binds the opaque depth snapshot of the frame's render size to the surfaces. */
  syncOpaqueDepth(width: number, height: number): void;
  /** The waves a body's surface was last drawn with. */
  bodyWaves(bodyEntity: number):
    | readonly {
        readonly directionXZ: readonly [number, number];
        readonly amplitudeM: number;
        readonly kPerM: number;
        readonly omegaPerSec: number;
      }[]
    | undefined;
  /** Textures the host reads back with the frame. */
  readbacks(): readonly KernelStandardExtraReadback[];
  /** Called after the host submitted `frame`. */
  submitted(frame: KernelWaterFrame): void;
  /** One row per simulation feature, in the order the host lists them. */
  diagnostics(): readonly Pick<RenderFeatureDiagnostics, 'identity' | 'status' | 'inspection'>[];
  /** Forgets the surfaces of a scene the source cleared. */
  clear(): void;
}

/** Creates the water of a host; `kernelWater` of `@forgeax/engine-water/render`. */
export type CreateKernelWater = (host: KernelWaterHost) => KernelWater;
