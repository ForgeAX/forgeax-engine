import type { World } from '@forgeax/engine-ecs';
import type {
  AtmosphereSkyKernelFeatureHandle,
  CloudCapabilities,
  CloudLayerInspection,
  KernelAssetApi,
  KernelError,
  KernelOwnedAssetApi,
  KernelStandardLightInput,
  KernelStandardSceneRenderer,
  RenderQualityBudgets,
  Result,
  TemporalHistoryPool,
  TextureId,
} from '@forgeax/engine-render-kernel';
import type { AssetHandle } from '@forgeax/engine-types';
import type { EcsSceneBridge } from '../bridge/ecs-scene-bridge';
import type { RenderFeatureDiagnostics } from '../features/plan';
import type { SurfaceDynamicInputFrame } from '../water/dynamic-input';

export interface CloudHostHooksLike {
  readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  readonly renderer: KernelStandardSceneRenderer;
  readonly ecsSource: EcsSceneBridge<World>;
  readonly hdrFormat: GPUTextureFormat;
  getCapabilities(): { readonly rhiCaps: CloudCapabilities };
  ensureHistoryPool(): TemporalHistoryPool;
  getAtmosphere(): AtmosphereSkyKernelFeatureHandle | undefined;
  getVolumetricFog?(): { setCloudShadowSource?(src: unknown): void } | undefined;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  onOwnedDisposer(name: string, dispose: () => void): void;
}

export interface CloudLayerHandleLike {
  readonly atmosphereShadow: unknown;
  readonly skyCapture?: unknown;
}

export interface CloudHostStatusLike {
  readonly active: boolean;
  readonly issue: unknown;
  readonly feature: CloudLayerInspection | undefined;
}

export interface CloudHostDriverLike {
  readonly layer: CloudLayerHandleLike | undefined;
  setSurfaceDynamicInput(frame: SurfaceDynamicInputFrame | undefined): void;
  getSurfaceDynamicInput(): SurfaceDynamicInputFrame | undefined;
  getSurfaceDynamicInputStats(): {
    readonly bound: boolean;
    readonly activeCount: number;
    readonly bytes: number;
    readonly revision: number;
  };
  enableLayer(): Result<unknown, KernelError>;
  resolveTexture(
    world: World,
    handle: AssetHandle<'texture' | 'gpu-texture'>,
  ): TextureId | undefined;
  diagnostic(order: number): RenderFeatureDiagnostics;
  status(): CloudHostStatusLike;
  syncCloudFrame(
    world: World,
    lights: readonly KernelStandardLightInput[],
    skyRadiance: readonly [number, number, number] | undefined,
    qualityBudgets: RenderQualityBudgets | undefined,
  ): void;
  bindMediumFallback(width: number, height: number): void;
  syncMediumFrame(
    world: World,
    camera: unknown,
    width: number,
    height: number,
    frameNumber: number,
    planarBinding: unknown,
  ): void;
  dispose(): void;
}

export interface CloudHostRegistration {
  readonly createDriver: (hooks: CloudHostHooksLike) => CloudHostDriverLike;
  readonly resolveSkyRadiance: (
    envBinding:
      | {
          readonly envSkySh?: Float32Array | undefined;
          readonly envCubeSource?: 'physical-atmosphere' | 'specified-equirect' | undefined;
          readonly envCubeIntensity?: number | undefined;
          readonly envCubeTint?: readonly [number, number, number] | undefined;
        }
      | undefined,
    skylight:
      | {
          readonly skyColor?: readonly [number, number, number] | undefined;
          readonly groundColor?: readonly [number, number, number] | undefined;
          readonly intensity?: number | undefined;
        }
      | undefined,
  ) => readonly [number, number, number] | undefined;
}

const CLOUD_HOST_REGISTRY_KEY = Symbol.for('forgeax.render.cloudHostDriver');

/** Register the optional `cloudSyncPlugin` host driver factory (zero static cloud imports in core). */
export function registerCloudHostDriver(registration: CloudHostRegistration | undefined): void {
  (globalThis as Record<symbol, CloudHostRegistration | undefined>)[CLOUD_HOST_REGISTRY_KEY] =
    registration;
}

export function getCloudHostDriverRegistration(): CloudHostRegistration | undefined {
  return (globalThis as Record<symbol, CloudHostRegistration | undefined>)[CLOUD_HOST_REGISTRY_KEY];
}
