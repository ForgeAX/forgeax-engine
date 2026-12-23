import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type {
  AtmosphereSkyKernelFeatureHandle,
  KernelAssetApi,
  KernelError,
  KernelOwnedAssetApi,
  KernelStandardCameraInput,
  KernelStandardLightInput,
  KernelStandardSceneRenderer,
  Result,
  TemporalHistoryPool,
  TextureId,
} from '@forgeax/engine-render-kernel';
import type { AssetHandle } from '@forgeax/engine-types';
import type { EcsSceneBridge } from '../../bridge/ecs-scene-bridge';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import type { RenderFeatureDiagnostics } from '../../features/plan';
import type { SurfaceDynamicInputFrame } from '../../water/dynamic-input';
import { cloudMaterialDecoder, cloudMaterialKind } from '../authoring/assets';
import type { CloudMaterialAsset } from '../contracts';
import type { ExtractedCloudLayer } from '../extract';
import { type CloudKernelFeatureHandle, createCloudKernelFeature } from '../kernel-feature';
import { extractSkyShDcLuminance } from '../lighting/environment';
import {
  type CloudSyncStatus,
  createCloudFeatureSyncer,
  EcsMediumFrameSync,
  type SurfaceDynamicInputStats,
} from './index';
/**
 * Matches UE 5.9 `VolumetricCloud.usf:738` (`GetSkySHDiffuseSimple(float3(0, 0, 0))`) and
 * `ReflectionEnvironment.cpp:740-768`: when `SkyAtmosphere` is absent, clouds sample the
 * rotation-invariant isotropic SH L0 DC luminance (`sh[c*4+3] + sh[(3+c)*4+2] / 3`) from
 * the bound Skylight equirect/cubemap (plus any additive `ambientIrradiance / PI` decoded
 * onto `skylight` for a specified-equirect Skylight), falling back to hemisphere Skylight
 * average radiance when no cubemap SH is bound.
 */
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
    const addAmb =
      envBinding?.envCubeSource === 'specified-equirect' &&
      skylight !== undefined &&
      (skylight.intensity ?? 0) > 0 &&
      skylight.skyColor !== undefined;
    const ambScale = addAmb ? (skylight.intensity ?? 0) : 0;
    const ambColor = addAmb ? skylight.skyColor : undefined;
    return [
      shDc[0] * tint[0] * cubeIntensity + (ambColor?.[0] ?? 0) * ambScale,
      shDc[1] * tint[1] * cubeIntensity + (ambColor?.[1] ?? 0) * ambScale,
      shDc[2] * tint[2] * cubeIntensity + (ambColor?.[2] ?? 0) * ambScale,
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
  ensureHistoryPool(): TemporalHistoryPool;
  getAtmosphere(): AtmosphereSkyKernelFeatureHandle | undefined;
  getVolumetricFog?(): { setCloudShadowSource?(src: unknown): void } | undefined;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  onOwnedDisposer(name: string, dispose: () => void): void;
}
function buildDesiredPublishedCloudMaterial(cloudLayer: ExtractedCloudLayer): {
  readonly sig: string;
  readonly desired?: CloudMaterialAsset;
} {
  if (cloudLayer.status === 'program') {
    const sig = `program:${cloudLayer.cookIdentity}:${cloudLayer.programIdentity}:${cloudLayer.materialParameters.join(',')}`;
    return {
      sig,
      desired: {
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
        rendererPrograms: { [cloudLayer.programIdentity]: cloudLayer.rendererSource },
        cookIdentity: cloudLayer.cookIdentity,
        ...(cloudLayer.materialParameters.length > 0
          ? { preEncodedParameters: new Float32Array(cloudLayer.materialParameters) }
          : {}),
      } as CloudMaterialAsset,
    };
  }
  if (cloudLayer.status === 'analytic') {
    const s = cloudLayer.sample;
    const sig = `analytic:${s.extinctionPerMeter}:${s.albedo.join(',')}`;
    return {
      sig,
      desired: {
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
        cookIdentity: sig,
      } as CloudMaterialAsset,
    };
  }
  if (cloudLayer.status === 'sampled') {
    const a = cloudLayer.albedo;
    const sig = `sampled:${cloudLayer.cookIdentity}:${cloudLayer.extinctionPerMeter}`;
    return {
      sig,
      desired: {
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
        cookIdentity: sig,
      } as CloudMaterialAsset,
    };
  }
  return { sig: '' };
}

function buildPublishedCloudComponentData(
  cloudLayer: ExtractedCloudLayer,
  matHandle: number,
): Record<string, unknown> {
  const l = cloudLayer.lighting;
  const sh = cloudLayer.shadowSettings;
  const isAnalytic = cloudLayer.status === 'analytic';
  return {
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
    windOffsetMeters: isAnalytic
      ? new Float32Array(3)
      : new Float32Array(cloudLayer.windOffsetMeters),
    viewSampleCountScale: isAnalytic ? 1 : cloudLayer.viewSampleCountScale,
    viewBlueNoise: isAnalytic ? true : cloudLayer.viewBlueNoise !== false,
    stopTransmittance: isAnalytic ? 0.005 : cloudLayer.stopTransmittance,
    ...(l === undefined
      ? {}
      : {
          phaseG: l.phase[0],
          phaseG2: l.phase[1],
          phaseBlend: l.phase[2],
          msContribution: l.multipleScattering[0],
          msOcclusion: l.multipleScattering[1],
          msEccentricity: l.multipleScattering[2],
          multiScatteringOctaves: l.multipleScattering[3],
          selfShadow: l.shadow[0] !== 0,
          shadowSamples: l.shadow[1],
          shadowDistanceMeters: l.shadow[2],
        }),
    ...(sh === undefined ? {} : { castCloudShadows: sh.cast, shadowStrength: sh.strength }),
  };
}

export class CloudHostDriver {
  readonly syncer: ReturnType<typeof createCloudFeatureSyncer>;
  readonly mediumFrameSync = new EcsMediumFrameSync();
  layer: CloudKernelFeatureHandle | undefined;
  private publishedEntity: EntityHandle | undefined;
  private publishedMatHandle: number | undefined;
  private publishedMatSig = '';
  constructor(private readonly hooks: CloudHostHooks) {
    this.syncer = createCloudFeatureSyncer({
      enableCloudLayer: () => this.enableLayer(),
      setFeatureEnabled: (n, e) => hooks.setFeatureEnabled(n, e),
      resolveCloudTexture: (w, h) => this.resolveTexture(w, h),
      surfaceCloudShadow: hooks.renderer.supportsExtendedLighting,
    });
  }
  resolveTexture(
    world: World,
    handle: AssetHandle<'texture' | 'gpu-texture'>,
  ): TextureId | undefined {
    return this.hooks.ecsSource.resolveTextureAssetId(world, this.hooks.renderer, handle);
  }
  enableLayer(): Result<CloudKernelFeatureHandle, KernelError> {
    const created = createCloudKernelFeature(this.hooks.assets, {
      hdrFormat: this.hooks.hdrFormat,
      historyPool: this.hooks.ensureHistoryPool(),
      supportsMsaaDepth: this.hooks.renderer.supportsScene4Bgl,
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
      this.layer = undefined;
      handle.dispose();
    });
    return created;
  }
  status(): CloudSyncStatus {
    return this.syncer.cloudSync.status();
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
  syncPublished(world: World, cloudLayer: ExtractedCloudLayer | undefined): void {
    if (cloudLayer === undefined) {
      if (
        this.publishedEntity !== undefined &&
        world.hasComponent(this.publishedEntity, VolumetricCloudLayer)
      ) {
        world.despawn(this.publishedEntity);
      }
      this.publishedEntity = undefined;
      return;
    }
    const reg = (
      world as unknown as {
        readonly assets?: {
          installDecoder?(k: unknown, d: unknown): unknown;
          create(k: unknown, p?: unknown): { ok: boolean; value?: number };
          replace(h: unknown, p: unknown): { ok: boolean };
        };
      }
    ).assets;
    let matHandle = this.publishedMatHandle ?? 0;
    if (reg !== undefined) {
      const { sig, desired } = buildDesiredPublishedCloudMaterial(cloudLayer);
      if (desired !== undefined && sig !== this.publishedMatSig) {
        try {
          reg.installDecoder?.(cloudMaterialDecoder.kind, cloudMaterialDecoder.decoder);
        } catch {}
        if (matHandle > 0 && reg.replace(matHandle, desired).ok) {
          this.publishedMatSig = sig;
        } else {
          const cr = reg.create(cloudMaterialKind, desired);
          if (cr.ok && typeof cr.value === 'number') {
            matHandle = cr.value;
            this.publishedMatHandle = matHandle;
            this.publishedMatSig = sig;
          }
        }
      }
    }
    const data = buildPublishedCloudComponentData(cloudLayer, matHandle);
    if (
      this.publishedEntity !== undefined &&
      world.hasComponent(this.publishedEntity, VolumetricCloudLayer)
    ) {
      world.set(this.publishedEntity, VolumetricCloudLayer, data as never);
    } else {
      const sp = world.spawn({ component: VolumetricCloudLayer, data: data as never });
      if (sp.ok) this.publishedEntity = sp.value;
    }
  }
  syncCloudFrame(
    world: World,
    lights: readonly KernelStandardLightInput[],
    skylightColor: readonly [number, number, number] | undefined,
  ): void {
    const curStatus = this.status();
    if (
      !this.layer &&
      !curStatus.active &&
      curStatus.issue === undefined &&
      !(this.syncer.hasComponents?.(world) ?? false)
    ) {
      return;
    }
    const dir = lights.find((l) => l.kind === 'directional');
    const d = dir?.direction ?? [0, -1, 0];
    this.syncer.cloudSync.sync(
      world,
      {
        enableCloudLayer: () => this.enableLayer(),
        setFeatureEnabled: (n, e) => this.hooks.setFeatureEnabled(n, e),
        resolveCloudTexture: (w, h) => this.resolveTexture(w, h),
        surfaceCloudShadow: this.hooks.renderer.supportsExtendedLighting,
      },
      {
        towardSun: [-d[0], -d[1], -d[2]] as const,
        color: dir?.color ?? ([1, 1, 1] as const),
        intensity: dir?.intensity ?? 1,
      },
      skylightColor,
    );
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
