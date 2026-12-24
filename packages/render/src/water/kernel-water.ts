import { runtimeAssetReference, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import * as K from '@forgeax/engine-render-kernel';
import {
  GlobalTransform,
  Transform,
  WaterBodyInstance,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import type * as T from '@forgeax/engine-types';
import type { EcsSceneBridge } from '../bridge/ecs-scene-bridge';
import { Camera } from '../components/camera';
import { DirectionalLight } from '../components/index';
import type { RenderFeatureDiagnostics } from '../features/plan';

export interface HostFeatureCapabilityFlags {
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture: boolean;
  readonly rgba32floatRenderable: boolean;
  readonly rgba16floatRenderable: boolean;
}

export interface KernelWaterHost {
  readonly source: K.KernelSceneSource;
  readonly assets: K.KernelAssetApi & K.KernelOwnedAssetApi;
  readonly supportsScene4Bgl: boolean;
  readonly maxStorageBuffersPerShaderStage: number | undefined;
  capabilities(): HostFeatureCapabilityFlags;
  registerFeature<
    F extends {
      readonly feature: K.KernelRenderFeature<K.KernelStandardPipelineFrame>;
      dispose(): void;
    },
  >(created: K.Result<F, K.KernelError>): K.Result<F, K.KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  readbackTicket(ticketId: number): Promise<K.Result<K.KernelReadbackResult, K.KernelError>>;
  assetTexture(world: World, guid: string): K.TextureId | undefined;
  sceneTexture(key: string): K.TextureId | undefined;
  opaqueDepthTexture(width: number, height: number): K.TextureId | undefined;
}

export interface KernelWaterFrame {
  readonly frameNumber: number;
  readonly elapsedSeconds: number | undefined;
  readonly deltaSeconds: number | undefined;
  readonly displayView: string | undefined;
  readonly cameraPosition: readonly [number, number, number];
}

export interface KernelWater {
  readonly hasSurfaces: boolean;
  syncFeatures(world: World, frame: KernelWaterFrame): void;
  syncDraws(
    world: World,
    elapsedSeconds: number,
    upserts: K.KernelStandardRenderObjectInput[],
    removed: number[],
  ): void;
  syncOpaqueDepth(width: number, height: number): void;
  bodyWaves(bodyEntity: number):
    | readonly {
        readonly directionXZ: readonly [number, number];
        readonly amplitudeM: number;
        readonly kPerM: number;
        readonly omegaPerSec: number;
      }[]
    | undefined;
  readbacks(): readonly K.KernelStandardExtraReadback[];
  submitted(frame: KernelWaterFrame): void;
  diagnostics(): readonly Pick<RenderFeatureDiagnostics, 'identity' | 'status' | 'inspection'>[];
  clear(): void;
}

export type CreateKernelWater = (host: KernelWaterHost) => KernelWater;

const MAX_BODIES = 8;
const MAX_WAVES = 4;

interface SyncedBody {
  priority: number;
  ocean: boolean;
  level: number;
  waveAmplitude: number;
  waves: Float32Array;
  waveCount: number;
  flowX: number;
  flowZ: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

type SnapReader = {
  snapshot(h: T.AssetHandle):
    | {
        readonly ok: true;
        readonly value: {
          read<V>(id: number): { readonly ok: true; readonly value: V } | { readonly ok: false };
          dispose(): void;
        };
      }
    | { readonly ok: false };
};

function readAsset<V>(world: World, handle: T.AssetHandle): V | undefined {
  const reg = (world as { readonly assets?: unknown }).assets as Partial<SnapReader> | undefined;
  if (!reg) return undefined;
  const direct = runtimeAssets(reg as object, 'direct-snapshot');
  if (direct !== undefined) {
    const resolved = direct.resolveStoredAsset<V>(Number(handle));
    return resolved.ok ? resolved.value : undefined;
  }
  if (typeof reg.snapshot !== 'function') return undefined;
  const s = reg.snapshot(handle);
  if (!s.ok) return undefined;
  try {
    const r = s.value.read<V>(Number(handle));
    return r.ok ? r.value : undefined;
  } finally {
    s.value.dispose();
  }
}

function writeLargestWaves(
  body: SyncedBody,
  waves: NonNullable<ReturnType<KernelWater['bodyWaves']>>,
): void {
  body.waveCount = Math.min(MAX_WAVES, waves.length);
  let below = Number.POSITIVE_INFINITY;
  let belowIdx = -1;
  for (let slot = 0; slot < body.waveCount; slot++) {
    let pick = -1;
    for (let i = 0; i < waves.length; i++) {
      const amp = (waves[i] as (typeof waves)[number]).amplitudeM;
      if (amp > below || (amp === below && i <= belowIdx)) continue;
      if (pick < 0 || amp > (waves[pick] as (typeof waves)[number]).amplitudeM) pick = i;
    }
    const w = waves[pick] as (typeof waves)[number];
    below = w.amplitudeM;
    belowIdx = pick;
    body.waves[slot * 5] = w.directionXZ[0];
    body.waves[slot * 5 + 1] = w.directionXZ[1];
    body.waves[slot * 5 + 2] = w.amplitudeM;
    body.waves[slot * 5 + 3] = w.kPerM;
    body.waves[slot * 5 + 4] = w.omegaPerSec;
  }
}

function writeBodyFlowAndBounds(
  body: SyncedBody,
  asset: T.WaterBodyAsset,
  x: number,
  z: number,
): void {
  body.flowX = 0;
  body.flowZ = 0;
  const pts = asset.spline.points;
  const [first, last] = [pts[0], pts[pts.length - 1]];
  if (asset.type === 'river' && first !== undefined && last !== undefined) {
    const [dx, dz] = [
      last.positionM[0] - first.positionM[0],
      last.positionM[2] - first.positionM[2],
    ];
    const len = Math.hypot(dx, dz);
    let spd = 0;
    for (const p of pts) spd += p.velocityMPerSec;
    if (len > 0) {
      body.flowX = (dx / len) * (spd / pts.length);
      body.flowZ = (dz / len) * (spd / pts.length);
    }
  }
  const ext = asset.oceanExtentM;
  if (ext === undefined && asset.queryFootprint.length > 0) {
    let [minX, minZ, maxX, maxZ] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const pt of asset.queryFootprint) {
      minX = Math.min(minX, pt[0]);
      maxX = Math.max(maxX, pt[0]);
      minZ = Math.min(minZ, pt[1]);
      maxZ = Math.max(maxZ, pt[1]);
    }
    body.minX = minX + x;
    body.maxX = maxX + x;
    body.minZ = minZ + z;
    body.maxZ = maxZ + z;
  } else {
    const [hx, hz] = [(ext?.[0] ?? 512) * 0.5, (ext?.[1] ?? 512) * 0.5];
    const [cx, cz] = [(asset.oceanCenterM?.[0] ?? 0) + x, (asset.oceanCenterM?.[1] ?? 0) + z];
    body.minX = cx - hx;
    body.maxX = cx + hx;
    body.minZ = cz - hz;
    body.maxZ = cz + hz;
  }
}

function sortBodiesAndTestUnderwater(
  bodies: SyncedBody[],
  count: number,
  camPos: readonly [number, number, number],
): boolean {
  for (let i = 1; i < count; i++) {
    const cur = bodies[i] as SyncedBody;
    let at = i;
    while (at > 0) {
      const prev = bodies[at - 1] as SyncedBody;
      if (
        prev.priority > cur.priority ||
        (prev.priority === cur.priority && prev.level >= cur.level)
      )
        break;
      bodies[at] = prev;
      at--;
    }
    bodies[at] = cur;
  }
  for (let i = 0; i < count; i++) {
    const b = bodies[i] as SyncedBody;
    if (camPos[0] >= b.minX && camPos[0] <= b.maxX && camPos[2] >= b.minZ && camPos[2] <= b.maxZ) {
      return camPos[1] < b.level;
    }
  }
  return false;
}

function isCameraPostProcessingEnabled(world: World): boolean {
  let postOn = true;
  const cq = world.query({ read: [Camera] });
  if (cq.ok) {
    let seen = false;
    cq.value.forEach((r) => {
      if (seen) return;
      seen = true;
      if (world[worldRead].getFieldValue(r.entity, Camera, 'postProcessing') === 0) postOn = false;
    });
  }
  return postOn;
}

function extractTowardSun(world: World): readonly [number, number, number] {
  let out: readonly [number, number, number] = [0, 1, 0];
  const q = world.query({ read: [DirectionalLight] });
  if (q.ok) {
    let best = -1;
    q.value.forEach((row) => {
      const dl = row.get(DirectionalLight);
      const inten = Number(dl.intensity ?? 1);
      if (inten <= best) return;
      best = inten;
      const d = dl.direction;
      const [dx, dy, dz] = [Number(d?.[0] ?? 0), Number(d?.[1] ?? -1), Number(d?.[2] ?? 0)];
      const len = Math.hypot(dx, dy, dz);
      if (len > 1e-6) out = [-dx / len, -dy / len, -dz / len];
    });
  }
  return out;
}

export class WaterAdvancedAutoSync {
  private readonly bodies: SyncedBody[] = [];
  private readonly matScratch = new Float32Array(16);
  private handle: K.WaterAdvancedKernelFeatureHandle | undefined;
  private enabled = false;
  activeCount = 0;
  status: K.WaterSubsystemsStatus = {
    waterAdvancedActive: false,
    waterUnderwaterActive: false,
    waterUnderwaterPostActive: false,
    waterLevel: 0,
    waterBodies: 0,
    waterBodiesDropped: 0,
  };

  sync(
    world: World,
    water: KernelWater | undefined,
    camPos: readonly [number, number, number],
    enable: (
      o?: K.WaterAdvancedKernelFeatureOptions,
    ) => K.Result<K.WaterAdvancedKernelFeatureHandle, K.KernelError>,
    setEnabled: (name: string, on: boolean) => void,
  ): void {
    let count = 0;
    let visible = 0;
    const q = world.query({ read: [WaterBodyInstance], optional: [Transform, GlobalTransform] });
    if (q.ok) {
      q.value.forEach((row) => {
        const asset = readAsset<T.WaterBodyAsset>(world, row.get(WaterBodyInstance).body);
        if (!asset || asset.renderOptions?.visible === false) return;
        visible++;
        if (count === MAX_BODIES) return;
        K.writeKernelPoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.matScratch, 0);
        const body = this.bodies[count] ?? {
          priority: 0,
          ocean: false,
          level: 0,
          waveAmplitude: 0,
          waves: new Float32Array(MAX_WAVES * 5),
          waveCount: 0,
          flowX: 0,
          flowZ: 0,
          minX: 0,
          minZ: 0,
          maxX: 0,
          maxZ: 0,
        };
        this.bodies[count++] = body;
        body.priority = asset.overlapPriority;
        body.ocean = asset.type === 'ocean';
        body.level = asset.baseHeightM + (asset.heightOffsetM ?? 0) + Number(this.matScratch[13]);
        body.waveAmplitude = Math.max(0.02, Math.min(1.5, asset.maxWaveHeightM ?? 0.2)) * 0.35;
        writeLargestWaves(body, water?.bodyWaves(Number(row.entity)) ?? []);
        writeBodyFlowAndBounds(
          body,
          asset,
          Number(this.matScratch[12]),
          Number(this.matScratch[14]),
        );
      });
    }
    if (count > 0) {
      const zq = world.query({ read: [WaterZoneInstance] });
      if (zq.ok) {
        zq.value.forEach((row) => {
          const z = readAsset<T.WaterZoneAsset>(world, row.get(WaterZoneInstance).zone);
          if (!z) return;
          for (let i = 0; i < count; i++) {
            const b = this.bodies[i] as SyncedBody;
            if (!b.ocean && count > 1) continue;
            b.minX = Math.min(b.minX, -z.extentM.spanXM * 0.5);
            b.maxX = Math.max(b.maxX, z.extentM.spanXM * 0.5);
            b.minZ = Math.min(b.minZ, -z.extentM.spanZM * 0.5);
            b.maxZ = Math.max(b.maxZ, z.extentM.spanZM * 0.5);
          }
        });
      }
    }
    const underwater = sortBodiesAndTestUnderwater(this.bodies, count, camPos);
    const postOn = isCameraPostProcessingEnabled(world);
    const shouldOn = count > 0 && postOn;
    this.activeCount = shouldOn ? count : 0;
    if (shouldOn && !this.handle) {
      const cr = enable({ enabled: true, stage: 'post' });
      if (cr.ok) {
        this.handle = cr.value;
        this.enabled = true;
      }
    }
    if (!this.handle) {
      this.status = {
        waterAdvancedActive: false,
        waterUnderwaterActive: underwater,
        waterUnderwaterPostActive: underwater && postOn,
        waterLevel: count > 0 ? (this.bodies[0] as SyncedBody).level : 0,
        waterBodies: count,
        waterBodiesDropped: visible - count,
      };
      return;
    }
    const pub = this.bodies.slice(0, count).map((b) => ({
      level: b.level,
      waveAmplitude: b.waveAmplitude,
      waves: b.waves,
      waveCount: b.waveCount,
      flowXZ: [b.flowX, b.flowZ] as [number, number],
      boundsMinXZ: [b.minX, b.minZ] as [number, number],
      boundsMaxXZ: [b.maxX, b.maxZ] as [number, number],
    }));
    void camPos;
    this.handle.setParams({
      active: shouldOn,
      bodies: pub,
      sunDirection: extractTowardSun(world),
      aboveWaterSurfaceHandled: true,
    });
    if (this.enabled !== shouldOn) {
      setEnabled(this.handle.featureName, shouldOn);
      this.enabled = shouldOn;
    }
    this.status = {
      waterAdvancedActive: this.enabled,
      waterUnderwaterActive: underwater,
      waterUnderwaterPostActive: underwater && postOn,
      waterLevel: count > 0 ? (this.bodies[0] as SyncedBody).level : 0,
      waterBodies: count,
      waterBodiesDropped: visible - count,
    };
  }
}

export interface WaterHostDriverInit {
  readonly createWater: CreateKernelWater | undefined;
  readonly ecsSource: EcsSceneBridge<World>;
  readonly renderer: K.KernelStandardSceneRenderer;
  readonly assets: K.KernelAssetApi & K.KernelOwnedAssetApi;
  readonly getCapabilities: () => ReturnType<typeof K.resolveKernelCapabilities>;
  readonly registerOwned: KernelWaterHost['registerFeature'];
  readonly setFeatureEnabled: (name: string, enabled: boolean) => boolean;
  readonly readbackTicket: KernelWaterHost['readbackTicket'];
  readonly resolveCloudTexture: (
    world: World,
    handle: T.AssetHandle<'texture'>,
  ) => K.TextureId | undefined;
}

export class WaterHostDriver {
  readonly instance: KernelWater | undefined;
  private readonly adv = new WaterAdvancedAutoSync();
  private readonly frame = {
    frameNumber: 0,
    elapsedSeconds: undefined as number | undefined,
    deltaSeconds: undefined as number | undefined,
    displayView: undefined as string | undefined,
    cameraPosition: [0, 0, 0] as readonly [number, number, number],
  };

  constructor(init: WaterHostDriverInit) {
    const rawSource = init.ecsSource.rawSource;
    this.instance =
      init.createWater && rawSource
        ? init.createWater({
            source: rawSource,
            assets: init.assets,
            supportsScene4Bgl: init.renderer.supportsScene4Bgl,
            maxStorageBuffersPerShaderStage: (
              init.renderer.kernel as
                | { readonly deviceLimits?: { readonly maxStorageBuffersPerShaderStage?: number } }
                | undefined
            )?.deviceLimits?.maxStorageBuffersPerShaderStage,
            capabilities: () => {
              const c = init.getCapabilities();
              return {
                supportsCompute: c.supportsCompute,
                supportsStorageTexture: c.rhiCaps.storageTexture,
                rgba32floatRenderable: c.rhiCaps.rgba32floatRenderable === true,
                rgba16floatRenderable: c.rhiCaps.rgba16floatRenderable === true,
              };
            },
            registerFeature: init.registerOwned,
            setFeatureEnabled: init.setFeatureEnabled,
            readbackTicket: init.readbackTicket,
            assetTexture: (w, guid) => {
              const owner = (w as { readonly assets?: Parameters<typeof runtimeAssetReference>[0] })
                .assets;
              const h = owner ? runtimeAssetReference(owner, guid) : undefined;
              return h === undefined
                ? undefined
                : init.resolveCloudTexture(w, h as T.AssetHandle<'texture'>);
            },
            sceneTexture: (key) =>
              init.renderer.getTextureId(rawSource.scopeKey(key)) ??
              init.renderer.getTextureId(key),
            opaqueDepthTexture: (w, h) => {
              const r = init.renderer.ensureOpaqueDepthSnapshotTexture?.(w, h);
              return r?.ok ? r.value : undefined;
            },
          })
        : undefined;
    if (this.instance && rawSource) {
      const wSys = this.instance;
      init.ecsSource.registerFeature({
        id: 'water',
        order: 10,
        sync: (ctx) => {
          const ups: K.KernelStandardRenderObjectInput[] = [];
          const rem: number[] = [];
          wSys.syncDraws(ctx.world, ctx.elapsedSeconds ?? 0, ups, rem);
          init.ecsSource.setHasActiveWater(wSys.hasSurfaces);
          if (ups.length > 0 || rem.length > 0) {
            rawSource.syncIncremental({
              ...(ups.length > 0 ? { upserts: ups } : {}),
              ...(rem.length > 0 ? { removedEntityIds: rem } : {}),
            });
          }
        },
        dispose: () => wSys.clear(),
      });
    }
  }

  get subsystemsStatus(): K.WaterSubsystemsStatus {
    return this.adv.status;
  }
  get hasInstance(): boolean {
    return this.instance !== undefined;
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

  syncAdvanced(
    world: World,
    camPos: readonly [number, number, number],
    enable: (
      o?: K.WaterAdvancedKernelFeatureOptions,
    ) => K.Result<K.WaterAdvancedKernelFeatureHandle, K.KernelError>,
    setEnabled: (name: string, on: boolean) => void,
  ): void {
    this.adv.sync(world, this.instance, camPos, enable, setEnabled);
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
