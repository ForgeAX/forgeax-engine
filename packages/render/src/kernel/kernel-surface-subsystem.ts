import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type * as K from '@forgeax/engine-render-kernel';
import type * as T from '@forgeax/engine-types';
import type { EcsSceneBridge } from '../bridge/ecs-scene-bridge';
import type { RenderFeatureDiagnostics } from '../features/plan';

export interface HostFeatureCapabilityFlags {
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture: boolean;
  readonly supportsMsaaDepth: boolean;
  readonly storageBuffersPerShaderStage: number;
  readonly r16floatRenderable: boolean;
  readonly rg16floatRenderable: boolean;
  readonly rgba16floatRenderable: boolean;
  readonly rgba32floatRenderable: boolean;
  readonly maxColorAttachments: number;
  readonly maxColorAttachmentBytesPerSample: number;
}

export interface KernelSurfaceSubsystemHost {
  readonly source: K.KernelSceneSource;
  readonly assets: K.KernelAssetApi & K.KernelOwnedAssetApi;
  readonly supportsScene4Bgl: boolean;
  readonly supportsCubeArrayDepth?: boolean | undefined;
  readonly maxStorageBuffersPerShaderStage: number | undefined;
  readonly maxSampledTexturesPerShaderStage?: number | undefined;
  capabilities(): HostFeatureCapabilityFlags;
  registerFeature<
    F extends {
      readonly feature: K.KernelRenderFeature<K.KernelStandardPipelineFrame>;
      dispose(): void;
    },
  >(created: K.Result<F, K.KernelError>): K.Result<F, K.KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  readbackTicket(ticketId: number): Promise<K.Result<K.KernelReadbackResult, K.KernelError>>;
  assetTexture(world: World, guidOrHandle: string | number): K.TextureId | undefined;
  sceneTexture(key: string): K.TextureId | undefined;
  opaqueDepthTexture(width: number, height: number): K.TextureId | undefined;
  registerSurfaceModelProvider?(provider: K.CustomSurfaceModelProvider): void;
  setSurfaceModelBindings?(
    model: string,
    bindings: readonly K.KernelStandardMaterialCustomBinding[] | undefined,
  ): void;
  hasSurfaceModelMaterials?(model: string): boolean;
  materialKey?(world: World, guidOrHandle: string | number): K.KernelResourceKey | undefined;
  meshKey?(world: World, guidOrHandle: string | number): K.KernelResourceKey | undefined;
  setEntityMaterialKeyOverride?(
    entity: EntityHandle,
    slot: number,
    materialKey: K.KernelResourceKey | undefined,
  ): void;
}

export interface KernelSurfaceSubsystemFrame {
  readonly frameNumber: number;
  readonly elapsedSeconds: number | undefined;
  readonly deltaSeconds: number | undefined;
  readonly displayView: string | undefined;
  readonly cameraPosition: readonly [number, number, number];
}

export interface KernelSurfaceSubmergedViewStatus {
  readonly featureActive: boolean;
  readonly cameraUnderwater: boolean;
  readonly possiblyIntersecting?: boolean | undefined;
  readonly postProcessActive: boolean;
  readonly waterLevelM: number;
  readonly activeBodyCount: number;
}

export interface KernelSurfaceSubsystem {
  readonly hasSurfaces: boolean;
  readonly hasAnimatedSurfaces?: boolean | undefined;
  readonly isCameraUnderwater?: boolean | undefined;
  readonly underwaterStatus?: KernelSurfaceSubmergedViewStatus | undefined;
  syncFeatures(world: World, frame: KernelSurfaceSubsystemFrame): void;
  syncDraws(
    world: World,
    elapsedSeconds: number,
    upserts: K.KernelStandardRenderObjectInput[],
    removed: number[],
  ): void;
  syncOpaqueDepth(width: number, height: number): void;
  readbacks(): readonly K.KernelStandardExtraReadback[];
  submitted(frame: KernelSurfaceSubsystemFrame): void;
  diagnostics(): readonly Pick<RenderFeatureDiagnostics, 'identity' | 'status' | 'inspection'>[];
  clear(): void;
}

export type CreateKernelSurfaceSubsystem = (
  host: KernelSurfaceSubsystemHost,
) => KernelSurfaceSubsystem;

export type KernelWaterHost = KernelSurfaceSubsystemHost;
export type KernelWaterFrame = KernelSurfaceSubsystemFrame;
export type KernelWater = KernelSurfaceSubsystem;
export type CreateKernelWater = CreateKernelSurfaceSubsystem;

export interface SurfaceSubsystemHostDriverInit {
  readonly createWater: CreateKernelSurfaceSubsystem | undefined;
  readonly ecsSource: EcsSceneBridge<World>;
  readonly renderer: K.KernelStandardSceneRenderer;
  readonly assets: K.KernelAssetApi & K.KernelOwnedAssetApi;
  readonly getCapabilities: () => ReturnType<typeof K.resolveKernelCapabilities>;
  readonly registerOwned: KernelSurfaceSubsystemHost['registerFeature'];
  readonly setFeatureEnabled: (name: string, enabled: boolean) => boolean;
  readonly readbackTicket: KernelSurfaceSubsystemHost['readbackTicket'];
}

function resolveWorldAssetHandle(
  world: World,
  guidOrHandle: string | number,
): T.AssetHandle | undefined {
  if (typeof guidOrHandle === 'number') {
    return guidOrHandle > 0 ? (guidOrHandle as T.AssetHandle) : undefined;
  }
  const owner = (world as { readonly assets?: Parameters<typeof runtimeAssetReference>[0] }).assets;
  return owner === undefined ? undefined : runtimeAssetReference(owner, guidOrHandle);
}

export class SurfaceSubsystemHostDriver {
  readonly instance: KernelSurfaceSubsystem | undefined;
  private readonly frame = {
    frameNumber: 0,
    elapsedSeconds: undefined as number | undefined,
    deltaSeconds: undefined as number | undefined,
    displayView: undefined as string | undefined,
    cameraPosition: [0, 0, 0] as readonly [number, number, number],
  };

  constructor(init: SurfaceSubsystemHostDriverInit) {
    const rawSource = init.ecsSource.rawSource;
    const readKernelDeviceLimits = (): Readonly<Record<string, number>> | undefined => {
      const k = init.renderer.kernel as
        | {
            readonly deviceLimits?:
              | Readonly<Record<string, number>>
              | (() => Readonly<Record<string, number>> | undefined);
          }
        | undefined;
      return (
        (typeof k?.deviceLimits === 'function' ? k.deviceLimits() : k?.deviceLimits) ??
        init.getCapabilities().deviceLimits
      );
    };
    this.instance =
      init.createWater && rawSource
        ? init.createWater({
            source: rawSource,
            assets: init.assets,
            supportsScene4Bgl: init.renderer.supportsScene4Bgl,
            supportsCubeArrayDepth: init.renderer.supportsCubeArrayDepth,
            get maxStorageBuffersPerShaderStage() {
              return readKernelDeviceLimits()?.maxStorageBuffersPerShaderStage;
            },
            get maxSampledTexturesPerShaderStage() {
              return readKernelDeviceLimits()?.maxSampledTexturesPerShaderStage;
            },
            capabilities: () => {
              const c = init.getCapabilities();
              const k = init.renderer.kernel as K.RenderKernelExecutionTarget | undefined;
              const flag = (v: boolean | (() => boolean) | undefined, fb: boolean) =>
                typeof v === 'function' ? v.call(k) === true : typeof v === 'boolean' ? v : fb;
              const num = (v: number | (() => number) | undefined, fb: number) => {
                const n = typeof v === 'function' ? v.call(k) : v;
                return typeof n === 'number' && Number.isFinite(n) ? n : fb;
              };
              return {
                supportsCompute: c.supportsCompute,
                supportsStorageTexture: c.rhiCaps.storageTexture,
                supportsMsaaDepth: c.rhiCaps.depthTextureLoad,
                storageBuffersPerShaderStage:
                  c.deviceLimits?.maxStorageBuffersPerShaderStage ??
                  (c.supportsStorageBuffer ? 8 : 0),
                r16floatRenderable: flag(
                  k?.r16floatRenderable,
                  c.rhiCaps.rg16floatRenderable === true,
                ),
                rg16floatRenderable: flag(
                  k?.rg16floatRenderable,
                  c.rhiCaps.rg16floatRenderable === true,
                ),
                rgba16floatRenderable: flag(
                  k?.rgba16floatRenderable,
                  c.rhiCaps.rgba16floatRenderable === true,
                ),
                rgba32floatRenderable: flag(
                  k?.rgba32floatRenderable,
                  c.rhiCaps.rgba32floatRenderable === true,
                ),
                maxColorAttachments: num(
                  k?.maxColorAttachments,
                  c.deviceLimits?.maxColorAttachments ?? c.rhiCaps.maxColorAttachments,
                ),
                maxColorAttachmentBytesPerSample: num(
                  k?.maxColorAttachmentBytesPerSample,
                  c.deviceLimits?.maxColorAttachmentBytesPerSample ?? 32,
                ),
              };
            },
            registerFeature: init.registerOwned,
            setFeatureEnabled: init.setFeatureEnabled,
            readbackTicket: init.readbackTicket,
            assetTexture: (w, guidOrHandle) => {
              const h = resolveWorldAssetHandle(w, guidOrHandle);
              return h === undefined
                ? undefined
                : init.ecsSource.resolveTextureAssetId(w, init.renderer, h);
            },
            sceneTexture: (key) =>
              init.renderer.getTextureId(rawSource.scopeKey(key)) ??
              init.renderer.getTextureId(key),
            opaqueDepthTexture: (w, h) => {
              const r = init.renderer.ensureOpaqueDepthSnapshotTexture?.(w, h);
              return r?.ok ? r.value : undefined;
            },
            registerSurfaceModelProvider: (provider) =>
              init.ecsSource.registerSurfaceModelProvider(provider),
            setSurfaceModelBindings: (model, bindings) =>
              init.ecsSource.setSurfaceModelBindings(model, bindings),
            hasSurfaceModelMaterials: (model) => init.ecsSource.hasSurfaceModelMaterials(model),
            materialKey: (w, guidOrHandle) => {
              const h = resolveWorldAssetHandle(w, guidOrHandle);
              return h === undefined ? undefined : init.ecsSource.resolveMaterialAssetKey(w, h);
            },
            meshKey: (w, guidOrHandle) => {
              const h = resolveWorldAssetHandle(w, guidOrHandle);
              return h === undefined ? undefined : init.ecsSource.resolveMeshAssetKey(w, h);
            },
            setEntityMaterialKeyOverride: (entity, slot, materialKey) =>
              init.ecsSource.setEntityMaterialKeyOverride(entity, slot, materialKey),
          })
        : undefined;
    init.ecsSource.setSurfaceSubsystem(this.instance);
  }

  get subsystemsStatus(): K.WaterSubsystemsStatus {
    const u = this.instance?.underwaterStatus;
    const camUw = this.instance?.isCameraUnderwater === true;
    return {
      waterAdvancedActive: u?.featureActive ?? false,
      waterUnderwaterActive: u?.cameraUnderwater ?? camUw,
      waterUnderwaterPostActive: u?.postProcessActive ?? false,
      waterLevel: u?.waterLevelM ?? 0,
      waterBodies: u?.activeBodyCount ?? 0,
      waterBodiesDropped: 0,
    };
  }
  get hasInstance(): boolean {
    return this.instance !== undefined;
  }
  get isCameraUnderwater(): boolean {
    return (
      this.instance?.isCameraUnderwater === true ||
      this.instance?.underwaterStatus?.cameraUnderwater === true
    );
  }
  get isPossiblyIntersectingWater(): boolean {
    return (
      this.frame.displayView !== undefined &&
      this.instance?.underwaterStatus?.possiblyIntersecting === true
    );
  }

  syncFeatures(
    world: World,
    frameNumber: number,
    options: {
      readonly elapsedSeconds?: number | undefined;
      readonly deltaSeconds?: number | undefined;
      readonly outputTextureId?: unknown;
      readonly viewIdentity?: string | undefined;
    },
    cameraPosition: readonly [number, number, number],
  ): void {
    if (!this.instance) return;
    this.frame.frameNumber = frameNumber;
    this.frame.elapsedSeconds = options.elapsedSeconds;
    this.frame.deltaSeconds = options.deltaSeconds;
    this.frame.displayView =
      options.outputTextureId === undefined ? (options.viewIdentity ?? 'main') : undefined;
    this.frame.cameraPosition = cameraPosition;
    this.instance.syncFeatures(world, this.frame);
  }

  syncOpaqueDepth(w: number, h: number): void {
    this.instance?.syncOpaqueDepth(w, h);
  }
  readbacks(): readonly K.KernelStandardExtraReadback[] {
    return this.instance?.readbacks() ?? [];
  }
  submitted(): void {
    this.instance?.submitted(this.frame);
  }
  diagnostics(): RenderFeatureDiagnostics[] {
    return (this.instance?.diagnostics() ?? []).map((d, i) => ({
      ...d,
      order: i,
      latestError: undefined,
    }));
  }
  clear(): void {
    this.instance?.clear();
  }
}

export function createBuiltinWaterFeatureSyncer<TWorld>(
  hasComponents: (world: TWorld) => boolean,
  sync: (ctx: K.EcsFeatureSyncContext<TWorld>) => void,
): K.EcsFeatureSyncer<TWorld> {
  return { id: 'water', order: 10, hasComponents, sync };
}
