import type { World } from '@forgeax/engine-ecs';
import type {
  AtmosphereSkyKernelFeatureHandle,
  CloudCapabilities,
  KernelAssetApi,
  KernelError,
  KernelOwnedAssetApi,
  KernelStandardCameraInput,
  KernelStandardLightInput,
  KernelStandardSceneRenderer,
  RenderQualityBudgets,
  Result,
  TemporalHistoryPool,
  TextureId,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-render-kernel';
import type { AssetHandle } from '@forgeax/engine-types';
import type { EcsSceneBridge } from '../../bridge/ecs-scene-bridge';
import type { RenderFeatureDiagnostics } from '../../features/plan';
import type { SurfaceDynamicInputFrame } from '../../water/dynamic-input';
import { createCloudKernelFeature } from '../kernel-feature';
import type { CloudKernelFeatureHandle } from '../kernel-types';
import { extractSkyShDcLuminance } from '../lighting/environment';
import {
  type CloudSyncStatus,
  EcsCloudSync,
  EcsMediumFrameSync,
  type SurfaceDynamicInputStats,
} from './index';
// Sky SH evaluated at the zero vector, VolumetricCloud.usf:724-738.
export function resolveCloudSkyRadiance(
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
): readonly [number, number, number] | undefined {
  const shDc = extractSkyShDcLuminance(envBinding?.envSkySh);
  const cubeIntensity = envBinding?.envCubeIntensity ?? 0;
  if (shDc !== undefined && cubeIntensity > 0) {
    const tint = envBinding?.envCubeTint ?? [1, 1, 1];
    return [
      shDc[0] * tint[0] * cubeIntensity,
      shDc[1] * tint[1] * cubeIntensity,
      shDc[2] * tint[2] * cubeIntensity,
    ];
  }
  const intensity = skylight?.intensity ?? 0;
  if (skylight !== undefined && intensity > 0 && skylight.skyColor !== undefined) {
    const sky = skylight.skyColor;
    const gnd = skylight.groundColor ?? sky;
    return [
      0.5 * (sky[0] + gnd[0]) * intensity,
      0.5 * (sky[1] + gnd[1]) * intensity,
      0.5 * (sky[2] + gnd[2]) * intensity,
    ];
  }
  return undefined;
}

export interface CloudHostHooks {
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

export class CloudHostDriver {
  private readonly syncer = new EcsCloudSync();
  private readonly mediumFrameSync = new EcsMediumFrameSync();
  layer: CloudKernelFeatureHandle | undefined;

  constructor(private readonly hooks: CloudHostHooks) {}

  setFeatureEnabled(name: string, enabled: boolean): boolean {
    return this.hooks.setFeatureEnabled(name, enabled);
  }
  resolveTexture(
    world: World,
    handle: AssetHandle<'texture' | 'gpu-texture'>,
  ): TextureId | undefined {
    return this.hooks.ecsSource.resolveTextureAssetId(world, this.hooks.renderer, handle);
  }
  enableLayer(): Result<CloudKernelFeatureHandle, KernelError> {
    if (this.layer) return ok(this.layer);
    const created = createCloudKernelFeature(this.hooks.assets, {
      hdrFormat: this.hooks.hdrFormat,
      historyPool: this.hooks.ensureHistoryPool(),
      capabilities: this.hooks.getCapabilities().rhiCaps,
      onGraphInvalidate: () => this.hooks.renderer.invalidateFeatureGraph(),
    });
    if (!created.ok) return created;
    const handle = created.value;
    const sh = this.hooks.renderer.registerFeature(handle.shadowFeature);
    if (!sh.ok) {
      handle.dispose();
      return sh;
    }
    const mn = this.hooks.renderer.registerFeature(handle.feature);
    if (!mn.ok) {
      this.hooks.renderer.unregisterFeature(handle.shadowFeature.name);
      handle.dispose();
      return mn;
    }
    this.hooks.renderer.setCloudShadowSource(handle.surfaceShadow);
    this.layer = handle;
    this.hooks.getAtmosphere()?.setCloudShadowSource(handle.atmosphereShadow);
    this.hooks.getAtmosphere()?.setCloudSkyCaptureSource?.(handle.skyCapture);
    this.hooks.getVolumetricFog?.()?.setCloudShadowSource?.(handle.atmosphereShadow);
    this.hooks.onOwnedDisposer(handle.feature.name, () => {
      this.hooks.renderer.setCloudShadowSource(undefined);
      this.hooks.getAtmosphere()?.setCloudShadowSource(undefined);
      this.hooks.getAtmosphere()?.setCloudSkyCaptureSource?.(undefined);
      this.hooks.getVolumetricFog?.()?.setCloudShadowSource?.(undefined);
      this.hooks.renderer.unregisterFeature(handle.shadowFeature.name);
      this.syncer.dispose();
      this.layer = undefined;
      handle.dispose();
    });
    return created;
  }
  status(): CloudSyncStatus {
    return this.syncer.status();
  }
  diagnostic(order: number): RenderFeatureDiagnostics {
    const cloud = this.status();
    return {
      identity: 'kernel.cloud-layer',
      order,
      status: cloud.active ? 'active' : cloud.issue !== undefined ? 'failed' : 'disabled',
      latestError: undefined,
      inspection: cloud,
    };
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
  syncCloudFrame(
    world: World,
    lights: readonly KernelStandardLightInput[],
    skylightColor: readonly [number, number, number] | undefined,
    quality?: RenderQualityBudgets,
  ): void {
    this.syncer.sync(world, this, lights, skylightColor, quality);
  }
  bindMediumFallback(width: number, height: number): void {
    this.mediumFrameSync.bindFallbackBeforeCapture(
      this.hooks.assets,
      this.hooks.renderer,
      this.hooks.ecsSource,
      width,
      height,
    );
  }
  syncMediumFrame(
    world: World,
    camera: KernelStandardCameraInput,
    width: number,
    height: number,
    frameId: number,
    activePlanar?: unknown,
  ): void {
    if (!this.hooks.ecsSource.hasSingleLayerMediumMaterials) return;
    this.mediumFrameSync.syncForFrame({
      world,
      assets: this.hooks.assets,
      renderer: this.hooks.renderer,
      ecsSource: this.hooks.ecsSource,
      camera,
      width,
      height,
      frameId,
      activePlanar: activePlanar as never,
    });
  }
  dispose(): void {
    this.mediumFrameSync.dispose(this.hooks.assets);
  }
}
