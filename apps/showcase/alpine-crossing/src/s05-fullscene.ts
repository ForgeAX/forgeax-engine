import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import {
  createBoxGeometry,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine/geometry';
import { decodeClusterLodBin } from '@forgeax/engine/pack';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { Name, Transform } from '@forgeax/engine/scene';
import type { MaterialAsset, MeshAsset } from '@forgeax/engine/types';
import { buildFxcrRootOnlyAsset } from './s02-streaming';

const S05_BEACON_DPDX_WGSL = `
#define_import_path s05_alpine::dpdx_beacon
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let grad = clamp(abs(dpdx(input.positionWS.x)) * 6.0, 0.0, 0.3);
  return SurfaceData(
    vec3<f32>(0.9, 0.42 + grad, 0.1),
    normalize(input.vertexNormalWS),
    0.05,
    0.5,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

function registerS05DpdxBeaconMaterial(assets: AssetRegistry): AssetHandle<'material'> {
  const mat = Materials.standard({
    surfaceModule: 's05_alpine::dpdx_beacon',
    parameters: [],
    values: {},
  });
  const syntheticId = 900_501;
  const handle = syntheticId as unknown as AssetHandle<'material'>;
  const okVoid = { ok: true as const, value: undefined, unwrap: () => undefined };
  Object.defineProperty(assets, 'shaderRegistry', {
    value: {
      materialParamSchemaProjection: () => undefined,
      shaderTemplateSources: () => ({ 's05_alpine::dpdx_beacon': S05_BEACON_DPDX_WGSL }),
    },
    configurable: true,
  });
  const origProj = assets.getMaterialProjectionForPayload.bind(assets);
  assets.getMaterialProjectionForPayload = (payload: MaterialAsset) =>
    payload === mat ? undefined : origProj(payload);
  for (const method of ['validate', 'retain', 'release'] as const) {
    const orig = assets[method].bind(assets) as (h: AssetHandle) => unknown;
    (assets as unknown as Record<string, unknown>)[method] = (h: AssetHandle) =>
      Number(h) === syntheticId ? okVoid : orig(h);
  }
  const origRev = assets.revision.bind(assets);
  assets.revision = ((h: AssetHandle) =>
    Number(h) === syntheticId
      ? { ok: true as const, value: 1 }
      : origRev(h)) as typeof assets.revision;
  const origSnap = assets.snapshot.bind(assets);
  assets.snapshot = ((h: AssetHandle) =>
    Number(h) === syntheticId
      ? {
          ok: true as const,
          value: { read: () => ({ ok: true as const, value: mat }), dispose: () => {} },
        }
      : origSnap(h)) as typeof assets.snapshot;
  return handle;
}

export function buildS05MultiSectionClodAsset(
  data: ArrayBuffer,
  key: string,
  category: string,
  slotNames?: readonly string[],
): MeshAsset {
  const clusterLod = new Uint8Array(data);
  const decoded = decodeClusterLodBin(clusterLod).unwrap();
  const { header, vertexBytes, fallbackIndices, fallbackSubmeshes } = decoded;
  const layout = deriveVertexLayoutProjectionFromMask(header.attributeMask).unwrap();
  const vCopy = vertexBytes.slice();
  const iCopy = fallbackIndices.slice();
  const submeshes =
    fallbackSubmeshes.length > 0
      ? fallbackSubmeshes.map((sub) => ({
          indexOffset: sub.firstIndex,
          indexCount: sub.indexCount,
          materialSlot: sub.materialSlot,
          topology: 'triangle-list' as const,
          vertexCount: header.vertexCount,
        }))
      : [
          {
            indexOffset: 0,
            indexCount: iCopy.length,
            materialSlot: 0,
            topology: 'triangle-list' as const,
            vertexCount: header.vertexCount,
          },
        ];
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(vCopy.buffer, vCopy.byteOffset, vCopy.byteLength / 4),
    indices: iCopy,
    clusterLod,
    attributes: meshAttributeLayout(layout),
    aabb: Float32Array.of(...header.boundsMin, ...header.boundsMax),
    submeshes,
    materialSlots: submeshes.map((s, idx) => ({
      slotName: slotNames?.[idx] ?? `${key}_slot${s.materialSlot}`,
    })),
    geometryProvenance: {
      assetLabel: key,
      category,
      sourceDownloadKey: `${key}.clod`,
      downloadedSourceBytes: data.byteLength,
      decodedOrGeneratedBytes: vCopy.byteLength + iCopy.byteLength,
      transientInFlightPeakBytes: 'unknown',
      fileBytes: data.byteLength,
    },
  };
}

function resolveAdditionMaterials(
  slotKinds: readonly string[],
  variant: S05ManifestPlacement['materialVariant'],
  mats: {
    readonly plaster: AssetHandle<'material'>;
    readonly stone: AssetHandle<'material'>;
    readonly gold: AssetHandle<'material'>;
    readonly bark: AssetHandle<'material'>;
    readonly foliage: AssetHandle<'material'>;
  },
): AssetHandle<'material'>[] {
  const mapKind = (k: string) =>
    k === 'stone'
      ? mats.stone
      : k === 'wood'
        ? mats.bark
        : k === 'foliage'
          ? mats.foliage
          : mats.plaster;
  const base = slotKinds.map(mapKind);
  if (base.length < 2) return base;
  const s0 = base[0] ?? mats.plaster;
  const s1 = base[1] ?? mats.stone;
  if (variant === 'swapped') return [s1, s0];
  if (variant === 'swapped-gold') return [s1, mats.gold];
  return [s0, s1];
}

export async function spawnS05ExtendedTownAndGroveContent(args: {
  readonly world: World;
  readonly assets: AssetRegistry;
  readonly fullRefMode: boolean;
  readonly chaletTexture: AssetHandle<'texture'>;
  readonly readJson: <T>(name: string) => Promise<T>;
  readonly fetchBytes: (name: string) => Promise<ArrayBuffer>;
  readonly registerEntity: (entity: EntityHandle, mesh: MeshAsset) => void;
}): Promise<{
  readonly manifest: S05SceneManifest;
  readonly additions: readonly S05StreamedAssetBinding[];
  readonly addedObjects: number;
  readonly addedClusterAssets: number;
  readonly addedClusterInstances: number;
  readonly addedSourceTriangles: number;
  readonly downloadedFxcrBytes: number;
  readonly downloadedClodBytes: number;
  readonly customBeaconEntity: EntityHandle;
  readonly customBeaconKey: string;
}> {
  const manifest = await args.readJson<S05SceneManifest>('s05-scene');
  const mkMat = (cfg: Parameters<typeof Materials.standard>[0]) =>
    args.assets.create(Materials.standard(cfg)).unwrap();
  const chalet = {
    baseColorTexture: { texture: args.chaletTexture },
    roughness: 0.85,
    metallic: 0,
  };
  const slate = mkMat({
    ...chalet,
    baseColor: [0.68, 0.71, 0.8, 1],
    renderState: { cullMode: 'none' },
  });
  const plaster = mkMat({
    baseColorTexture: chalet.baseColorTexture,
    baseColor: [0.99, 0.91, 0.83, 1],
    roughness: 0.74,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });
  const gold = mkMat({
    baseColorTexture: chalet.baseColorTexture,
    baseColor: [1, 0.74, 0.51, 1],
    roughness: 0.52,
    metallic: 0.08,
    renderState: { cullMode: 'none' },
  });
  const bark = mkMat({
    baseColor: [0.33, 0.22, 0.15, 1],
    roughness: 0.92,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });
  const foliage = mkMat({
    baseColor: [0.061, 0.154, 0.066, 1],
    roughness: 0.84,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });
  const matPalette = { plaster, stone: slate, gold, bark, foliage };

  const additions: S05StreamedAssetBinding[] = [];
  let addedObjects = 0;
  let addedClusterInstances = 0;
  let addedSourceTriangles = 0;
  let downloadedFxcrBytes = 0;
  let downloadedClodBytes = 0;

  for (const item of manifest.additions) {
    let mesh: MeshAsset;
    if (args.fullRefMode) {
      const buf = await args.fetchBytes(`${item.key}.clod`);
      downloadedClodBytes += buf.byteLength;
      mesh = buildS05MultiSectionClodAsset(buf, item.key, item.category, item.slotKinds);
    } else {
      const buf = await args.fetchBytes(`${item.key}.fxcr`);
      downloadedFxcrBytes += buf.byteLength;
      mesh = buildFxcrRootOnlyAsset(buf, item.key, item.category, item.slotKinds).mesh;
    }
    const handle = args.assets.create(mesh).unwrap();
    const entityKeys: string[] = [];
    const placements: {
      pos: readonly [number, number, number];
      quat: readonly [number, number, number, number];
      scale: number;
    }[] = [];

    for (let idx = 0; idx < item.placements.length; idx++) {
      const pl = item.placements[idx];
      if (!pl) continue;
      const halfYaw = pl.yaw * 0.5;
      const quat = [0, Math.sin(halfYaw), 0, Math.cos(halfYaw)] as const;
      const materials = resolveAdditionMaterials(item.slotKinds, pl.materialVariant, matPalette);
      const ent = args.world
        .spawn(
          { component: Name, data: { value: `${item.category}:${item.key}#${idx}` } },
          {
            component: Transform,
            data: {
              pos: [...pl.pos],
              quat: [...quat],
              scale: [pl.scale, pl.scale, pl.scale],
            },
          },
          { component: MeshFilter, data: { assetHandle: handle } },
          { component: MeshRenderer, data: { materials } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      args.registerEntity(ent, mesh);
      entityKeys.push(`entity:${Number(ent)}`);
      placements.push({ pos: pl.pos, quat, scale: pl.scale });
      addedObjects++;
      addedClusterInstances++;
      addedSourceTriangles += item.faces;
    }

    additions.push({
      key: item.key,
      category: item.category,
      zone: item.zone,
      handle,
      entityKeys,
      placements,
    });
  }

  // Custom derivative material control beacon (hidden by default so VB stays active until toggled)
  const beaconBox = createBoxGeometry(1.6, 2.2, 1.6).unwrap();
  const beaconMesh: MeshAsset = {
    ...beaconBox,
    geometryProvenance: {
      assetLabel: 's05_town_custom_beacon',
      category: 'custom',
      sourceDownloadKey: 'procedural:s05_town_custom_beacon',
      downloadedSourceBytes: 0,
      decodedOrGeneratedBytes: beaconBox.vertices.byteLength + (beaconBox.indices?.byteLength ?? 0),
      transientInFlightPeakBytes: 'unknown',
      fileBytes: 0,
      ordinaryReason: 'ordinary-custom-derivative-material-control',
    },
  };
  const beaconHandle = args.assets.create(beaconMesh).unwrap();
  const dpdxMat = registerS05DpdxBeaconMaterial(args.assets);
  const showBeacon = new URLSearchParams(location.search).get('customBeacon') === '1';
  const customBeaconEntity = args.world
    .spawn(
      { component: Name, data: { value: 'custom:s05_town_custom_beacon#0' } },
      { component: Transform, data: { pos: [78.5, 10.6, -179.0] } },
      { component: MeshFilter, data: { assetHandle: beaconHandle } },
      { component: MeshRenderer, data: { materials: [dpdxMat] } },
      {
        component: Visibility,
        data: { state: showBeacon ? VisibilityStateValue.visible : VisibilityStateValue.hidden },
      },
    )
    .unwrap();
  const customBeaconKey = `entity:${Number(customBeaconEntity)}`;
  if (showBeacon) {
    args.registerEntity(customBeaconEntity, beaconMesh);
    addedObjects++;
  }

  return {
    manifest,
    additions,
    addedObjects,
    addedClusterAssets: manifest.additions.length,
    addedClusterInstances,
    addedSourceTriangles,
    downloadedFxcrBytes,
    downloadedClodBytes,
    customBeaconEntity,
    customBeaconKey,
  };
}

import {
  auditFullSceneFrameSequence,
  type ClusterLodDualViewSpec,
  EcsClusterLodFullSceneDemandDriver,
  type EcsFullSceneDemandMode,
  type EcsFullSceneDemandStepResult,
  type EcsFullSceneDemandTelemetry,
  type EcsFullSceneOverBudgetLedger,
  type EcsFullSceneStreamedInstancePlacement,
  type Renderer,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import type { EntityHandle, World } from '@forgeax/engine/ecs';
import type { AssetHandle } from '@forgeax/engine/types';
import type { FreeCameraPose } from './drive';
import { tour } from './tour';

const ALPINE_MAIN_VIEW_FAR = 5600;
const ALPINE_SHADOW_MAX_DIST = 230;

type StreamingController = NonNullable<Renderer['clusterLodStreaming']>;
type FullSceneAuditInventory = Parameters<
  typeof auditFullSceneFrameSequence
>[0][number]['inventory'];

export interface S05ManifestPlacement {
  readonly pos: readonly [number, number, number];
  readonly scale: number;
  readonly yaw: number;
  readonly materialVariant: 'default' | 'swapped' | 'swapped-gold';
}

export interface S05ManifestAddition {
  readonly key: string;
  readonly category: string;
  readonly zone: string;
  readonly slotKinds: readonly string[];
  readonly faces: number;
  readonly pageCount: number;
  readonly fxcrBytes: number;
  readonly rootGpuBytes: number;
  readonly fullDetailGpuBytes: number;
  readonly placements: readonly S05ManifestPlacement[];
}

export interface S05SceneManifest {
  readonly version: number;
  readonly tier1BudgetBytes: number;
  readonly tier2BudgetBytes: number;
  readonly totals: {
    readonly uniqueStreamedAssets: number;
    readonly totalDetailPages: number;
    readonly placedStreamedInstances: number;
    readonly rootGpuBytes: number;
    readonly fullDetailDeduplicatedGpuBytes: number;
    readonly overBudgetRatioTier1: number;
    readonly overBudgetRatioTier2: number;
    readonly totalFxcrDownloadBytes: number;
    readonly totalFxcpCatalogBytes: number;
  };
  readonly forestComparison: Record<string, unknown>;
  readonly additions: readonly S05ManifestAddition[];
}

export interface S05StreamedAssetBinding {
  readonly key: string;
  readonly category: string;
  readonly zone: string;
  readonly handle: AssetHandle<'mesh'>;
  readonly entityKeys: readonly string[];
  readonly placements: readonly {
    readonly pos: readonly [number, number, number];
    readonly quat: readonly [number, number, number, number];
    readonly scale: number;
  }[];
}

export interface S05SceneBinding {
  readonly fullRefMode: boolean;
  readonly manifest: S05SceneManifest;
  readonly streamedAssets: readonly S05StreamedAssetBinding[];
  readonly trainEntityKeys: readonly string[];
  readonly catenaryEntityKeys: readonly string[];
  readonly lakeEntityKey: string;
  readonly customBeaconEntity?: EntityHandle | undefined;
  readonly customBeaconKey?: string | undefined;
}

export interface S05FetchLogEntry {
  readonly seq: number;
  readonly key: string;
  readonly pageId: number;
  readonly attempt: number;
  readonly url: string;
  readonly outcome: string;
  readonly byteLength: number;
  readonly timestampMs: number;
}

export function isS05FullRefRequested(): boolean {
  const q = new URLSearchParams(location.search);
  return q.get('fullRef') === '1';
}

export function isS05FullSceneRequested(): boolean {
  const q = new URLSearchParams(location.search);
  if (q.get('s02') === '1' || q.get('s04') === '1') return false;
  if (q.get('legacyClod') === '1' || q.get('s05') === '0') return false;
  return !isS05FullRefRequested();
}

export function shouldLoadS05ExtendedSceneContent(): boolean {
  return isS05FullSceneRequested() || isS05FullRefRequested();
}

const SCENE_LIGHT_DIR: readonly [number, number, number] = [0.84, -0.54, -0.33];

function resolveCameraOriginForwardFov(
  t: number,
  freePose?: FreeCameraPose,
): {
  readonly eye: readonly [number, number, number];
  readonly forward: readonly [number, number, number];
  readonly fov: number;
} {
  if (freePose) {
    if (
      !Number.isFinite(freePose.eye[0]) ||
      !Number.isFinite(freePose.eye[1]) ||
      !Number.isFinite(freePose.eye[2]) ||
      !Number.isFinite(freePose.yaw) ||
      !Number.isFinite(freePose.pitch) ||
      !Number.isFinite(freePose.fov) ||
      freePose.fov <= 1 ||
      freePose.fov >= 179
    ) {
      throw new RangeError(
        `Non-finite or out-of-range FreeCameraPose: eye=${JSON.stringify(freePose.eye)}, yaw=${freePose.yaw}, pitch=${freePose.pitch}, fov=${freePose.fov}`,
      );
    }
    const cp = Math.cos(freePose.pitch);
    const sp = Math.sin(freePose.pitch);
    const sy = Math.sin(freePose.yaw);
    const cy = Math.cos(freePose.yaw);
    return {
      eye: freePose.eye,
      forward: [-sy * cp, sp, -cy * cp],
      fov: freePose.fov,
    };
  }
  const shot = tour(t).pose;
  const dx = shot.to[0] - shot.eye[0];
  const dy = shot.to[1] - shot.eye[1];
  const dz = shot.to[2] - shot.eye[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  return {
    eye: shot.eye,
    forward: [dx / len, dy / len, dz / len],
    fov: shot.fov,
  };
}

export function buildS05DualViews(args: {
  readonly t: number;
  readonly px: number;
  readonly width: number;
  readonly height: number;
  readonly freePose?: FreeCameraPose | undefined;
  readonly cameraFar?: number | undefined;
  readonly shadowDistance?: number | undefined;
}): readonly ClusterLodDualViewSpec[] {
  const { eye, forward, fov } = resolveCameraOriginForwardFov(args.t, args.freePose);
  const fovYRad = (fov * Math.PI) / 180;
  const tanHalfY = Math.tan(fovYRad * 0.5);
  const aspect = Math.max(0.25, args.width / Math.max(1, args.height));
  const halfDiagRad = Math.min(Math.PI * 0.48, Math.atan(tanHalfY * Math.hypot(aspect, 1)) + 0.12);
  const lodScale = Math.max(64, args.height / (2 * Math.max(0.05, tanHalfY)));
  const mainMaxDist =
    args.cameraFar !== undefined && Number.isFinite(args.cameraFar) && args.cameraFar > 0
      ? args.cameraFar
      : ALPINE_MAIN_VIEW_FAR;
  const shadowDist =
    args.shadowDistance !== undefined &&
    Number.isFinite(args.shadowDistance) &&
    args.shadowDistance > 0
      ? args.shadowDistance
      : ALPINE_SHADOW_MAX_DIST;

  const mainView: ClusterLodDualViewSpec = {
    kind: 'main',
    position: eye,
    forward,
    coneOrCascadeParam: Math.cos(halfDiagRad),
    lodScale,
    targetPixelsPerEdge: args.px,
    weight: 1.0,
    maxDistance: mainMaxDist,
  };

  // Match the 2 directional light CSM cascades configured in scene.ts (shadowDistance = 230, cascadeCount = 2):
  // Cascade 0 covers the near-to-mid split (~0..72m), Cascade 1 covers the mid-to-far split (~72..230m).
  const c0CenterDist = shadowDist * 0.16;
  const c1CenterDist = shadowDist * 0.56;
  const shadowCascade0: ClusterLodDualViewSpec = {
    kind: 'shadow',
    position: [
      eye[0] + forward[0] * c0CenterDist,
      eye[1] + forward[1] * c0CenterDist,
      eye[2] + forward[2] * c0CenterDist,
    ],
    forward: SCENE_LIGHT_DIR,
    coneOrCascadeParam: shadowDist * 0.28,
    lodScale: 16.0,
    targetPixelsPerEdge: Math.max(1.0, args.px * 1.25),
    weight: 0.78,
    maxDistance: shadowDist,
  };
  const shadowCascade1: ClusterLodDualViewSpec = {
    kind: 'shadow',
    position: [
      eye[0] + forward[0] * c1CenterDist,
      eye[1] + forward[1] * c1CenterDist,
      eye[2] + forward[2] * c1CenterDist,
    ],
    forward: SCENE_LIGHT_DIR,
    coneOrCascadeParam: shadowDist * 0.52,
    lodScale: 8.5,
    targetPixelsPerEdge: Math.max(1.2, args.px * 1.6),
    weight: 0.55,
    maxDistance: shadowDist,
  };

  return [mainView, shadowCascade0, shadowCascade1];
}

export function createAlpineS05FullSceneHarness(args: {
  readonly controller: StreamingController | undefined;
  readonly binding: S05SceneBinding | undefined;
  readonly world: World;
  readonly expectedObjectKeys: string[];
  readonly getViewportSize: () => { readonly width: number; readonly height: number };
  readonly getCurrentOptions: () => {
    readonly t: number;
    readonly px: number;
    readonly enabled: boolean;
    readonly freePose?: FreeCameraPose | undefined;
  };
  readonly getCurrentFrameId: () => number;
  readonly renderFrame: () => Promise<void>;
  readonly setTourTime: (t: number) => Promise<void>;
  readonly captureInventory: () => Promise<{
    readonly frameId: number;
    readonly inventory: FullSceneAuditInventory;
  }>;
}) {
  const { controller, binding, world } = args;
  if (!binding) return undefined;

  const q = new URLSearchParams(location.search);
  const initialMode: EcsFullSceneDemandMode = q.get('demand') === 'cpu' ? 'cpu' : 'gpu';
  const initialConnected = q.get('gpuReq') !== '0';
  const customBudgetParam = Number(q.get('budget'));
  const initialBudget =
    Number.isFinite(customBudgetParam) && customBudgetParam > 0
      ? customBudgetParam
      : q.get('tier') === '2'
        ? binding.manifest.tier2BudgetBytes
        : binding.manifest.tier1BudgetBytes;

  let autoStepOnRender = q.get('autoStep') !== '0';
  let fetchSeq = 0;
  const fetchLog: S05FetchLogEntry[] = [];
  const transientFaultRemaining = new Map<string, number>();

  const driver =
    !binding.fullRefMode && controller
      ? new EcsClusterLodFullSceneDemandDriver(controller, {
          demandMode: initialMode,
          gpuRequestChannelConnected: initialConnected,
          maxGpuRequestRecords: 16384,
          maxFetchesPerStep: 24,
          maxConcurrentInFlightRequests: 32,
          minResidentAgeSteps: 1,
          useSplitStreams: true,
          maxRetries: 2,
          retryDelayMs: 5,
        })
      : undefined;

  if (!binding.fullRefMode && controller && driver) {
    controller.setGpuBudgetBytes(initialBudget);
    const placements: EcsFullSceneStreamedInstancePlacement[] = [];
    for (const item of binding.streamedAssets) {
      const meshKey = Number(item.handle);
      for (const pl of item.placements) {
        placements.push({
          meshKey,
          worldCenter: pl.pos,
          worldQuat: pl.quat,
          maxScale: pl.scale,
          zoneTag: item.zone,
        });
      }
      controller.registerPageFetcher(item.handle, async (ctx) => {
        const faultKey = `${item.key}:${ctx.pageId}`;
        const rem = transientFaultRemaining.get(faultKey) ?? 0;
        const url = `data/${item.key}.page${ctx.pageId}.fxcp`;
        if (rem > 0) {
          transientFaultRemaining.set(faultKey, rem - 1);
          fetchLog.push({
            seq: ++fetchSeq,
            key: item.key,
            pageId: ctx.pageId,
            attempt: ctx.attempt,
            url,
            outcome: 'injected-http-503',
            byteLength: 0,
            timestampMs: performance.now(),
          });
          throw new Error(`injected-http-503:${url}`);
        }
        const resp = await fetch(url, { signal: ctx.signal, cache: 'no-store' });
        if (!resp.ok) {
          fetchLog.push({
            seq: ++fetchSeq,
            key: item.key,
            pageId: ctx.pageId,
            attempt: ctx.attempt,
            url,
            outcome: `http-${resp.status}`,
            byteLength: 0,
            timestampMs: performance.now(),
          });
          throw new Error(`http-${resp.status}:${url}`);
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        fetchLog.push({
          seq: ++fetchSeq,
          key: item.key,
          pageId: ctx.pageId,
          attempt: ctx.attempt,
          url,
          outcome: 'ok-200',
          byteLength: bytes.byteLength,
          timestampMs: performance.now(),
        });
        return bytes;
      });
    }
    driver.setInstances(placements);
  }

  function bindGpuDevice(device: GPUDevice | undefined): void {
    driver?.bindWebGpuDevice(device);
  }

  async function stepCurrentView(): Promise<EcsFullSceneDemandStepResult | null> {
    if (!driver) return null;
    const opts = args.getCurrentOptions();
    if (!opts.enabled) return null;
    const vp = args.getViewportSize();
    const views = buildS05DualViews({
      t: opts.t,
      px: opts.px,
      width: vp.width,
      height: vp.height,
      freePose: opts.freePose,
    });
    return driver.stepAsync(views, args.getCurrentFrameId());
  }

  function stepCurrentViewNonBlocking(): EcsFullSceneDemandStepResult | null {
    if (!driver) return null;
    const opts = args.getCurrentOptions();
    if (!opts.enabled) return null;
    const vp = args.getViewportSize();
    const views = buildS05DualViews({
      t: opts.t,
      px: opts.px,
      width: vp.width,
      height: vp.height,
      freePose: opts.freePose,
    });
    return driver.stepNonBlocking(views, args.getCurrentFrameId());
  }

  async function waitForInFlightPagesBounded(timeoutMs = 6000): Promise<void> {
    if (!controller) return;
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const assets = controller.listStreamedAssets();
      const anyBusy = assets.some((a) =>
        a.pages.some(
          (p) =>
            p.stage === 'reading' ||
            p.stage === 'decoding' ||
            p.stage === 'decoded-pending-confirm' ||
            p.stage === 'uploading' ||
            p.stage === 'uploaded-pending-confirm',
        ),
      );
      if (!anyBusy) return;
      await new Promise((r) => setTimeout(r, 12));
    }
  }

  function inspectPendingDrainState(ctrl: StreamingController): {
    readonly anyAwaitingPublish: boolean;
    readonly anyRetiringMeshes: boolean;
  } {
    const anyAwaitingPublish = ctrl
      .listStreamedAssets()
      .some((a) => a.pages.some((p) => p.stage === 'confirmed-awaiting-gpu-upload'));
    const pub = ctrl.getHandoverAndBudgetDiagnostics().publisherStats;
    return { anyAwaitingPublish, anyRetiringMeshes: pub.retiringMeshCount > 0 };
  }

  async function renderSettleDrainFrames(
    ctrl: StreamingController,
    lastStep: EcsFullSceneDemandStepResult,
  ): Promise<number> {
    let rendered = 0;
    const drain0 = inspectPendingDrainState(ctrl);
    const needsRender =
      drain0.anyAwaitingPublish ||
      drain0.anyRetiringMeshes ||
      ctrl.hasPendingRepublish() ||
      lastStep.startedFetchesThisStep > 0 ||
      lastStep.evictedPagesThisStep > 0;
    if (!needsRender) return 0;
    await args.renderFrame();
    rendered++;
    // If retiring meshes just entered the 1-frame reader fence queue, advance one more frame so their GPU budget releases
    const drain1 = inspectPendingDrainState(ctrl);
    if (drain1.anyRetiringMeshes || drain1.anyAwaitingPublish) {
      await args.renderFrame();
      rendered++;
    }
    return rendered;
  }

  async function settleCurrentView(maxRounds = 12): Promise<{
    readonly roundsExecuted: number;
    readonly framesRendered: number;
    readonly lastStep: EcsFullSceneDemandStepResult | null;
    readonly telemetry: EcsFullSceneDemandTelemetry | null;
  }> {
    if (!driver || !controller) {
      return { roundsExecuted: 0, framesRendered: 0, lastStep: null, telemetry: null };
    }
    const prevAuto = autoStepOnRender;
    autoStepOnRender = false;
    let rounds = 0;
    let framesRendered = 0;
    let lastStep: EcsFullSceneDemandStepResult | null = null;
    try {
      for (let r = 0; r < maxRounds; r++) {
        rounds++;
        lastStep = await stepCurrentView();
        if (!lastStep) break;
        if (lastStep.feedbackStatus === 'disconnected-negative-control') {
          await args.renderFrame();
          framesRendered++;
          break;
        }
        if (lastStep.queuedOrInFlightRequests > 0) await waitForInFlightPagesBounded(8000);
        framesRendered += await renderSettleDrainFrames(controller, lastStep);
        lastStep = await stepCurrentView();
        if (!lastStep) break;
        const postDrain = inspectPendingDrainState(controller);
        const idle =
          lastStep.startedFetchesThisStep === 0 &&
          lastStep.evictedPagesThisStep === 0 &&
          lastStep.queuedOrInFlightRequests === 0 &&
          !postDrain.anyAwaitingPublish &&
          !controller.hasPendingRepublish() &&
          !postDrain.anyRetiringMeshes;
        if (lastStep.isRefinementComplete || idle) {
          if (framesRendered === 0) {
            await args.renderFrame();
            framesRendered++;
          }
          break;
        }
      }
      return {
        roundsExecuted: rounds,
        framesRendered,
        lastStep,
        telemetry: driver.getTelemetry(),
      };
    } finally {
      autoStepOnRender = prevAuto;
    }
  }

  function setCustomBeaconVisible(visibleOn: boolean): boolean {
    if (!binding?.customBeaconEntity || !binding.customBeaconKey) return false;
    world
      .set(binding.customBeaconEntity, Visibility, {
        state: visibleOn ? VisibilityStateValue.visible : VisibilityStateValue.hidden,
      })
      .unwrap();
    const idx = args.expectedObjectKeys.indexOf(binding.customBeaconKey);
    if (visibleOn && idx === -1) {
      args.expectedObjectKeys.push(binding.customBeaconKey);
    } else if (!visibleOn && idx !== -1) {
      args.expectedObjectKeys.splice(idx, 1);
    }
    return true;
  }

  function getZoneResidencySummary() {
    const byZone: Record<
      string,
      {
        assets: number;
        residentPages: number;
        publishedPages: number;
        expandedGroups: number;
        totalGroups: number;
        activeGpuBytes: number;
      }
    > = {};
    if (!controller || !binding) return byZone;
    for (const item of binding.streamedAssets) {
      const diag = controller.getAssetDiagnostics(item.handle);
      if (!diag) continue;
      const z = (byZone[item.zone] ??= {
        assets: 0,
        residentPages: 0,
        publishedPages: 0,
        expandedGroups: 0,
        totalGroups: 0,
        activeGpuBytes: 0,
      });
      z.assets++;
      z.residentPages += diag.residentPageIds.length;
      z.publishedPages += diag.publishedUsedPageIds.length;
      z.expandedGroups += diag.expandedGroupCount;
      z.totalGroups += diag.totalGroupCount;
      z.activeGpuBytes += diag.activeConsumerTotalGpuBytes;
    }
    return byZone;
  }

  function duplicateWallMaterial<T>(materials: T[]) {
    return materials.length >= 2 ? [materials[0]!, materials[0]!] : [...materials];
  }

  function auditTargets(binding: NonNullable<typeof args.binding>) {
    const heroAsset = binding.streamedAssets.find((a) => a.key === 's05_block_b_duplex');
    const heroKey = heroAsset?.entityKeys[1] ?? heroAsset?.entityKeys[0];
    const catKey = binding.catenaryEntityKeys[0];
    return { heroAsset, heroKey, catKey };
  }

  async function runRealSceneBadSampleAudit() {
    if (!binding || !controller) {
      return { ok: false, reason: 's05-controller-unavailable' as const };
    }
    const prevAuto = autoStepOnRender;
    autoStepOnRender = false;
    try {
      const { heroAsset, heroKey, catKey } = auditTargets(binding);
      if (!heroAsset || !heroKey || !catKey) {
        return { ok: false, reason: 'missing-hero-or-catenary-binding' as const };
      }
      const heroEnt = Number(heroKey.replace('entity:', '')) as unknown as EntityHandle;
      const catEnt = Number(catKey.replace('entity:', '')) as unknown as EntityHandle;

      // Capture baseline good frame at current town view (hero houses visible)
      const prevTime = args.getCurrentOptions().t;
      const goodCap = await args.captureInventory();
      const heroObj = goodCap.inventory.objects.find((o) => o.objectKey === heroKey);
      const expectedHeroMats = (heroObj?.drawRecords ?? []).map(
        (r) => `${r.materialSlot}:${r.materialId}`,
      );
      const expectedMaterialBindings = new Map<string, readonly string[]>([
        [heroKey, expectedHeroMats],
      ]);
      const baseFrame = {
        frameId: goodCap.frameId,
        inventory: goodCap.inventory,
        expectedObjectKeys: [...args.expectedObjectKeys],
        expectedMaterialBindings,
        streamedAssets: controller.listStreamedAssets(),
      };
      const goodAudit = auditFullSceneFrameSequence([baseFrame]);

      // Bad sample 1: Wrong material slot on hero two-color house (live ECS mutation + real GPU capture)
      const origRenderer = world.get(heroEnt, MeshRenderer).unwrap();
      const origMats = [...origRenderer.materials];
      const wrongMats = duplicateWallMaterial(origMats);
      world.set(heroEnt, MeshRenderer, { materials: wrongMats }).unwrap();
      const wrongMatCap = await args.captureInventory();
      world.set(heroEnt, MeshRenderer, { materials: origMats }).unwrap();
      const wrongMatAudit = auditFullSceneFrameSequence([
        baseFrame,
        {
          ...baseFrame,
          frameId: wrongMatCap.frameId,
          inventory: wrongMatCap.inventory,
          streamedAssets: controller.listStreamedAssets(),
        },
      ]);

      // Bad sample 2: Premature fine cut referencing an unpublished page on the real streamed asset
      const diagBeforeEvict = controller.getAssetDiagnostics(heroAsset.handle);
      const targetPageId = diagBeforeEvict?.publishedUsedPageIds[0] ?? 0;
      const wasEvicted = controller.evictPage(heroAsset.handle, targetPageId);
      const premCap = await args.captureInventory();
      const premAssets = controller.listStreamedAssets();
      const heroDiagAfterEvict = controller.getAssetDiagnostics(heroAsset.handle);
      const badGroupId = heroDiagAfterEvict?.groupRequiredPages.findIndex((req) =>
        req.includes(targetPageId),
      );
      const injectedClaim = new Map<string, readonly number[]>();
      if (heroDiagAfterEvict && badGroupId !== undefined && badGroupId >= 0) {
        injectedClaim.set(heroDiagAfterEvict.assetKey, [badGroupId]);
      }
      const prematureCutAudit = auditFullSceneFrameSequence([
        baseFrame,
        {
          ...baseFrame,
          frameId: premCap.frameId,
          inventory: premCap.inventory,
          streamedAssets: premAssets,
          activeExpandedGroupIdsByAsset: injectedClaim,
        },
      ]);

      // Bad sample 3: Switch to viaduct view (t=15.6s) where thin-line catenary wire is in view,
      // capture baseline good frame, then hide catenary entity on the next frame!
      await args.setTourTime(15.6);
      const wireGoodCap = await args.captureInventory();
      const wireBaseFrame = {
        frameId: wireGoodCap.frameId,
        inventory: wireGoodCap.inventory,
        expectedObjectKeys: [...args.expectedObjectKeys],
        requiredVisibleOrdinaryObjectKeys: [catKey],
        streamedAssets: controller.listStreamedAssets(),
      };
      const wireGoodAudit = auditFullSceneFrameSequence([wireBaseFrame]);
      world.set(catEnt, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
      const missingWireCap = await args.captureInventory();
      world.set(catEnt, Visibility, { state: VisibilityStateValue.visible }).unwrap();
      const missingWireAudit = auditFullSceneFrameSequence([
        wireBaseFrame,
        {
          ...wireBaseFrame,
          frameId: missingWireCap.frameId,
          inventory: missingWireCap.inventory,
          streamedAssets: controller.listStreamedAssets(),
        },
      ]);

      // Restore original time and hero page
      await args.setTourTime(prevTime);
      if (wasEvicted) {
        await settleCurrentView(6);
      }
      return {
        ok:
          goodAudit.ok &&
          wireGoodAudit.ok &&
          wrongMatAudit.firstDefectKind === 'wrong-material-slot' &&
          wrongMatAudit.firstBadFrameId === wrongMatCap.frameId &&
          prematureCutAudit.firstDefectKind === 'missing-page-premature-fine-cut' &&
          prematureCutAudit.firstBadFrameId === premCap.frameId &&
          missingWireAudit.firstDefectKind === 'missing-thin-line-object' &&
          missingWireAudit.firstBadFrameId === missingWireCap.frameId,
        heroKey,
        catKey,
        goodFrameId: goodCap.frameId,
        wireGoodFrameId: wireGoodCap.frameId,
        goodAudit,
        wireGoodAudit,
        wrongMaterial: {
          injectedFrameId: wrongMatCap.frameId,
          audit: wrongMatAudit,
        },
        prematureFineCut: {
          evictedPageId: targetPageId,
          claimedGroupId: badGroupId ?? -1,
          injectedFrameId: premCap.frameId,
          audit: prematureCutAudit,
        },
        missingThinWire: {
          injectedFrameId: missingWireCap.frameId,
          audit: missingWireAudit,
        },
      };
    } finally {
      autoStepOnRender = prevAuto;
    }
  }

  return {
    isFullRefMode: () => binding.fullRefMode,
    getManifest: () => binding.manifest,
    bindGpuDevice,
    needsAnotherFrame: () => {
      if (!controller || !driver || !autoStepOnRender) return false;
      const pending = inspectPendingDrainState(controller);
      return (
        pending.anyAwaitingPublish || pending.anyRetiringMeshes || controller.hasPendingRepublish()
      );
    },
    isAutoStepOnRender: () => autoStepOnRender,
    setAutoStepOnRender: (on: boolean) => {
      autoStepOnRender = on;
    },
    getDemandMode: () => driver?.getDemandMode() ?? initialMode,
    setDemandMode: (mode: EcsFullSceneDemandMode) => {
      driver?.setDemandMode(mode);
    },
    isGpuRequestChannelConnected: () => driver?.isGpuRequestChannelConnected() ?? initialConnected,
    setGpuRequestChannelConnected: (connected: boolean) => {
      driver?.setGpuRequestChannelConnected(connected);
    },
    setBudgetTier: (tier: 'tier1' | 'tier2' | number) => {
      if (!controller) return;
      const bytes =
        tier === 'tier1'
          ? binding.manifest.tier1BudgetBytes
          : tier === 'tier2'
            ? binding.manifest.tier2BudgetBytes
            : tier;
      controller.setGpuBudgetBytes(bytes);
    },
    getBudgetBytes: () => controller?.getGpuBudgetBytes() ?? null,
    injectTransientPageFault: (key: string, pageId: number, failCount = 1) => {
      transientFaultRemaining.set(`${key}:${pageId}`, Math.max(0, failCount | 0));
    },
    injectStaleEpochOnce: () => {
      driver?.injectStaleEpochOnNextGpuBatchOnce();
    },
    setMaxGpuRequestRecords: (maxRecords: number) => {
      driver?.setMaxGpuRequestRecords(maxRecords);
    },
    setCustomBeaconVisible,
    stepCurrentView,
    stepCurrentViewNonBlocking,
    settleCurrentView,
    runRealSceneBadSampleAudit,
    listStreamedAssets: () => controller?.listStreamedAssets() ?? [],
    dispose: () => {
      driver?.dispose();
    },
    getOverBudgetLedger: (): EcsFullSceneOverBudgetLedger | null =>
      driver?.computeOverBudgetLedger() ?? null,
    getTelemetry: (): EcsFullSceneDemandTelemetry | null => driver?.getTelemetry() ?? null,
    getZoneResidencySummary,
    getFetchLog: () => [...fetchLog],
    clearFetchLog: () => {
      fetchLog.length = 0;
    },
    getEntityBindings: () => ({
      trainEntityKeys: binding.trainEntityKeys,
      catenaryEntityKeys: binding.catenaryEntityKeys,
      lakeEntityKey: binding.lakeEntityKey,
      customBeaconKey: binding.customBeaconKey,
      streamedAssetCount: binding.streamedAssets.length,
      streamedAssets: binding.streamedAssets.map((a) => ({
        key: a.key,
        category: a.category,
        zone: a.zone,
        meshKey: Number(a.handle),
        entityCount: a.entityKeys.length,
        firstEntityKey: a.entityKeys[0],
        entityKeys: [...a.entityKeys],
      })),
    }),
  };
}
