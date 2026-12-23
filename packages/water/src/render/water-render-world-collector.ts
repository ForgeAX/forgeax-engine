// Single frame-level RenderWorld collector & unified O(1) geometry / zone-window cache for Water render syncs
// (WaterViewExtension.cpp:403-450, 584-786; WaterZoneActor.cpp:435-451, 645-775).

import { runtimeAssetReference, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { resolveVisibility, type VisibilitySnapshot } from '@forgeax/engine-render';
import { type MeshAsset, WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M } from '@forgeax/engine-types';
import {
  buildWaterBodyGeometry,
  clampOceanHeightOffsetM,
  WATER_OCEAN_DEFAULT_EXTENT_M,
  type WaterBodyGeometry,
} from '../body-geometry.js';
import {
  type Mat4,
  type Vec2,
  type Vec3,
  WATER_SYSTEM_RESOURCE,
  type WaterBodyAsset,
  type WaterBodySnapshot,
  type WaterExclusionVolumeSnapshot,
  type WaterZoneAsset,
} from '../contracts.js';
import { type WaterDependencyMeshView, waterDependencyMeshView } from '../dependency-mesh.js';
import { freezeVec2, freezeVec3, IDENTITY_MATRIX_M } from '../internal-math.js';
import { transformPoint, waterInfoZoneTransformSupported } from '../mesh-transforms.js';
import {
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterZoneInstance,
} from '../scene/components.js';
import {
  isEntityVisibleAndEnabled,
  readAssetHandleGuid,
  readAssetHandleVersion,
  readAttachedComponentRecord,
  readEntityWorldMatrix,
} from '../scene/ecs-helpers.js';
import type { WaterSystem, WaterZoneSnapshot } from '../system.js';
import type { WaterBounds3D } from '../water-mesh.js';
import {
  type CookedGerstnerWaveSet,
  cookGerstnerWaveSet,
  isWaterBodyWaveSupported,
  waterBodyMaxWaveHeightM,
} from '../waves.js';
import {
  createWaterZoneViewWindow,
  extractWaterZoneScaleAndAxes,
  type WaterZoneBoundsXZ,
  type WaterZoneViewWindow,
} from '../zone-view-window.js';

export interface CollectedWaterZoneRecord {
  readonly guid: string;
  readonly snapshot: WaterZoneSnapshot;
  readonly boundsXZ: WaterZoneBoundsXZ;
  readonly priority: number;
  readonly waterInfoTransformSupported: boolean;
  readonly window: WaterZoneViewWindow;
}

export interface CollectedBodySurfaceGeometry {
  readonly runtimeGeometry: WaterBodyGeometry | undefined;
  readonly waveExpandedBoundsM: WaterBounds3D;
  readonly polygonBatchesXZ: readonly (readonly Vec2[])[] | undefined;
  readonly riverBoxesM: readonly WaterBounds3D[] | undefined;
  readonly useQuadTree: boolean;
}

export interface CollectedWaterBodyRecord {
  readonly guid: string;
  readonly sourceAssetGuid: string;
  readonly sourceKey: string;
  readonly bodyRevision: number;
  readonly entityNum: number | undefined;
  readonly entityHandle: EntityHandle | undefined;
  readonly snapshot: WaterBodySnapshot;
  readonly fromWaterSystem: boolean;
  readonly renderVisible: boolean;
  readonly asset: WaterBodyAsset;
  readonly worldMatrixM: readonly number[];
  readonly positionM: Vec3;
  readonly waveSet: CookedGerstnerWaveSet | undefined;
  readonly maxWaveHeightM: number;
  readonly constantSurfaceYM: number;
  readonly constantDepthM: number;
  readonly constantVelocityMps: Vec3;
  readonly boundZoneGuid: string | undefined;
  readonly assignedZoneGuid: string | undefined;
  getSurfaceGeometry(): CollectedBodySurfaceGeometry;
  getRuntimeWaterInfoViews():
    | {
        readonly waterView: WaterDependencyMeshView;
        readonly dilatedView: WaterDependencyMeshView | undefined;
      }
    | undefined;
}

export interface WaterRenderFrameSnapshot {
  readonly world: World;
  readonly waterSystem: WaterSystem | undefined;
  readonly visibility: VisibilitySnapshot;
  readonly viewId: string;
  readonly readOnlyWindows: boolean;
  readonly zonesByGuid: ReadonlyMap<string, CollectedWaterZoneRecord>;
  readonly sortedZones: readonly CollectedWaterZoneRecord[];
  readonly bodiesByGuid: ReadonlyMap<string, CollectedWaterBodyRecord>;
  readonly bodiesByEntityNum: ReadonlyMap<number, CollectedWaterBodyRecord>;
  readonly visibleBodies: readonly CollectedWaterBodyRecord[];
}

export interface CollectWaterRenderWorldOptions {
  readonly viewId: string;
  readonly cameraPosition: ArrayLike<number>;
  readonly readOnlyWindows?: boolean;
}

interface CachedBodyGeometryEntry {
  readonly assetRef: WaterBodyAsset;
  readonly signature: string;
  readonly geometry: WaterBodyGeometry;
  waterInfoViews?: {
    readonly waterView: WaterDependencyMeshView;
    readonly dilatedView: WaterDependencyMeshView | undefined;
  } | null;
}

/** Exact affine AABB projection (ForgeaX FBox::TransformBy center + abs-basis extent). */
export function projectLocalBoundsToWorld(
  mat: readonly number[],
  localMin: Vec3,
  localMax: Vec3,
): WaterBounds3D {
  const [hx, hy, hz] = [
    Math.max(0, (localMax[0] - localMin[0]) * 0.5),
    Math.max(0, (localMax[1] - localMin[1]) * 0.5),
    Math.max(0, (localMax[2] - localMin[2]) * 0.5),
  ];
  const [cx, cy, cz] = transformPoint(mat, [
    (localMin[0] + localMax[0]) * 0.5,
    (localMin[1] + localMax[1]) * 0.5,
    (localMin[2] + localMax[2]) * 0.5,
  ]);
  const extX = Math.abs(mat[0] ?? 1) * hx + Math.abs(mat[4] ?? 0) * hy + Math.abs(mat[8] ?? 0) * hz;
  const extY = Math.abs(mat[1] ?? 0) * hx + Math.abs(mat[5] ?? 1) * hy + Math.abs(mat[9] ?? 0) * hz;
  const extZ =
    Math.abs(mat[2] ?? 0) * hx + Math.abs(mat[6] ?? 0) * hy + Math.abs(mat[10] ?? 1) * hz;
  return Object.freeze({
    minM: freezeVec3(cx - extX, cy - extY, cz - extZ),
    maxM: freezeVec3(cx + extX, cy + extY, cz + extZ),
  });
}

const projectLocalRingToWorldXZ = (
  ringLocalXZ: readonly Vec2[],
  mat: readonly number[],
): readonly Vec2[] =>
  Object.freeze(
    ringLocalXZ.map((pt) => {
      const wp = transformPoint(mat, [pt[0], 0, pt[1]]);
      return freezeVec2(wp[0], wp[2]);
    }),
  );

const computeConstantSurfaceYM = (asset: WaterBodyAsset, mat: readonly number[]): number => {
  const isFlat = asset.type === 'lake' || asset.type === 'ocean' || asset.type === 'custom';
  let localY = asset.baseHeightM + (!isFlat ? (asset.spline.points[0]?.positionM[1] ?? 0) : 0);
  if (asset.type === 'ocean') localY += clampOceanHeightOffsetM(asset.heightOffsetM);
  return transformPoint(mat, [0, localY, 0])[1];
};

const computeConstantDepthM = (asset: WaterBodyAsset): number => {
  const firstDepthM = asset.spline.points[0]?.depthM ?? 0;
  if (Number.isFinite(firstDepthM) && firstDepthM !== 0) return Math.abs(firstDepthM);
  const fixedM = asset.fixedWaterDepthM;
  return Number.isFinite(fixedM) && (fixedM ?? 0) > 0
    ? (fixedM as number)
    : WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M;
};

const computeConstantVelocityMps = (asset: WaterBodyAsset, mat: readonly number[]): Vec3 => {
  const pt = asset.spline.points[0];
  const speed = pt?.velocityMPerSec ?? 0;
  if (!Number.isFinite(speed) || speed === 0 || pt === undefined) return freezeVec3(0, 0, 0);
  const [ox, oy, oz] = transformPoint(mat, [0, 0, 0]);
  const [tx, ty, tz] = transformPoint(mat, pt.leaveTangentM);
  const [dx, dy, dz] = [tx - ox, ty - oy, tz - oz];
  const len = Math.hypot(dx, dy, dz);
  return len > 1e-8
    ? freezeVec3((dx * speed) / len, (dy * speed) / len, (dz * speed) / len)
    : freezeVec3(0, 0, 0);
};

function computeWaveExpandedWorldBounds(
  asset: WaterBodyAsset,
  mat: readonly number[],
  surfY: number,
  depthM: number,
  waveM: number,
  geometry: WaterBodyGeometry | undefined,
): WaterBounds3D {
  if (geometry !== undefined) {
    const proj = projectLocalBoundsToWorld(
      mat,
      geometry.localBoundsM.minM,
      geometry.localBoundsM.maxM,
    );
    if (asset.type === 'ocean') {
      const [extX, extZ] = asset.oceanExtentM ?? WATER_OCEAN_DEFAULT_EXTENT_M;
      const [cx, , cz] = transformPoint(mat, [
        asset.oceanCenterM?.[0] ?? 0,
        0,
        asset.oceanCenterM?.[1] ?? 0,
      ]);
      const axes = extractWaterZoneScaleAndAxes(mat);
      const hx = Math.max(extX * axes.scaleX * 0.5, (proj.maxM[0] - proj.minM[0]) * 0.5);
      const hz = Math.max(extZ * axes.scaleZ * 0.5, (proj.maxM[2] - proj.minM[2]) * 0.5);
      return Object.freeze({
        minM: freezeVec3(cx - hx, Math.min(proj.minM[1], surfY - depthM - waveM), cz - hz),
        maxM: freezeVec3(cx + hx, Math.max(proj.maxM[1], surfY + waveM), cz + hz),
      });
    }
    return Object.freeze({
      minM: freezeVec3(proj.minM[0], Math.min(proj.minM[1], surfY - waveM), proj.minM[2]),
      maxM: freezeVec3(proj.maxM[0], Math.max(proj.maxM[1], surfY + waveM), proj.maxM[2]),
    });
  }
  const [ox, , oz] = transformPoint(mat, [0, 0, 0]);
  return Object.freeze({
    minM: freezeVec3(ox - 256, surfY - depthM, oz - 256),
    maxM: freezeVec3(ox + 256, surfY + waveM, oz + 256),
  });
}

export class WaterRenderWorldCollector {
  private readonly zoneWindows = new Map<string, WaterZoneViewWindow>();
  private readonly cookedWaveCache = new Map<
    string,
    { readonly versionKey: string; readonly waveSet: CookedGerstnerWaveSet }
  >();
  private readonly bodyGeometryCache = new Map<string, CachedBodyGeometryEntry>();

  collect(world: World, options: CollectWaterRenderWorldOptions): WaterRenderFrameSnapshot {
    const readOnlyWindows = options.readOnlyWindows === true;
    const waterSystem = world.hasResource(WATER_SYSTEM_RESOURCE)
      ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
      : undefined;
    const visibility = resolveVisibility(world);
    const zonesByGuid = this.collectZones(
      world,
      waterSystem,
      visibility,
      options.viewId,
      options.cameraPosition,
      readOnlyWindows,
    );
    const sortedZones = Array.from(zonesByGuid.values()).sort((a, b) =>
      a.guid.localeCompare(b.guid),
    );
    const { bodiesByGuid, bodiesByEntityNum, visibleBodies } = this.collectBodies(
      world,
      waterSystem,
      visibility,
      zonesByGuid,
    );
    return {
      world,
      waterSystem,
      visibility,
      viewId: options.viewId,
      readOnlyWindows,
      zonesByGuid,
      sortedZones,
      bodiesByGuid,
      bodiesByEntityNum,
      visibleBodies,
    };
  }

  clear(): void {
    this.zoneWindows.clear();
    this.cookedWaveCache.clear();
    this.bodyGeometryCache.clear();
  }

  private collectZones(
    world: World,
    waterSystem: WaterSystem | undefined,
    visibility: VisibilitySnapshot,
    viewId: string,
    cameraPosition: ArrayLike<number>,
    readOnlyWindows: boolean,
  ): Map<string, CollectedWaterZoneRecord> {
    const rawZones = new Map<string, WaterZoneSnapshot>();
    const zoneComp =
      (world.components.resolve('WaterZoneInstance') as typeof WaterZoneInstance | undefined) ??
      WaterZoneInstance;
    const zoneQuery = world.query({ read: [zoneComp] });
    const entityByNum = new Map<number, EntityHandle>();
    if (zoneQuery.ok)
      zoneQuery.value.forEach((row) => {
        entityByNum.set(Number(row.entity), row.entity);
      });

    if (waterSystem !== undefined) {
      for (const snap of waterSystem.zoneSnapshots()) {
        const handle = snap.entity !== undefined ? entityByNum.get(snap.entity) : undefined;
        if (handle !== undefined && !isEntityVisibleAndEnabled(world, handle, visibility)) continue;
        rawZones.set(snap.guid, snap);
      }
    }

    const assetOwner = world.assets;
    const records = assetOwner ? runtimeAssets(assetOwner) : undefined;
    if (assetOwner && records && zoneQuery.ok) {
      zoneQuery.value.forEach((row) => {
        if (!isEntityVisibleAndEnabled(world, row.entity, visibility)) return;
        const handle = Number(
          readAttachedComponentRecord(world, row.entity, WaterZoneInstance)?.zone ?? 0,
        );
        if (handle <= 0) return;
        const guid =
          readAssetHandleGuid(assetOwner, handle, 'water-zone') ?? `zone-handle:${handle}`;
        if (rawZones.has(guid)) return;
        const res = records.resolveStoredAsset<WaterZoneAsset>(handle);
        if (res.ok && res.value.kind === 'water-zone') {
          rawZones.set(guid, {
            guid,
            entity: Number(row.entity),
            generation: readAssetHandleVersion(records, handle),
            worldMatrixM: readEntityWorldMatrix(world, row.entity),
            asset: res.value,
          });
        }
      });
    }

    const zones = new Map<string, CollectedWaterZoneRecord>();
    const liveKeys = new Set<string>();
    for (const [zoneGuid, snapshot] of rawZones) {
      const axes = extractWaterZoneScaleAndAxes(snapshot.worldMatrixM);
      const hx = Math.max(0, snapshot.asset.extentM.spanXM * axes.scaleX * 0.5);
      const hz = Math.max(0, snapshot.asset.extentM.spanZM * axes.scaleZ * 0.5);
      const winKey = `${viewId}:${zoneGuid}`;
      liveKeys.add(winKey);
      const prev = this.zoneWindows.get(winKey);
      const window =
        readOnlyWindows && prev !== undefined
          ? prev
          : createWaterZoneViewWindow(snapshot, viewId, cameraPosition, snapshot.generation, prev);
      if (!readOnlyWindows) this.zoneWindows.set(winKey, window);
      zones.set(zoneGuid, {
        guid: zoneGuid,
        snapshot,
        boundsXZ: {
          minM: [axes.originXZ[0] - hx, axes.originXZ[1] - hz],
          maxM: [axes.originXZ[0] + hx, axes.originXZ[1] + hz],
        },
        priority: snapshot.asset.priority ?? 0,
        waterInfoTransformSupported: waterInfoZoneTransformSupported(snapshot.worldMatrixM),
        window,
      });
    }
    if (!readOnlyWindows) {
      for (const key of this.zoneWindows.keys())
        if (!liveKeys.has(key)) this.zoneWindows.delete(key);
    }
    return zones;
  }

  private resolveWaveSet(
    world: World,
    asset: WaterBodyAsset,
    guid: string,
    waterSystem: WaterSystem | undefined,
  ): CookedGerstnerWaveSet | undefined {
    const fromSys = waterSystem?.cookedWaveSet?.(guid);
    if (fromSys !== undefined) return fromSys;
    if (!isWaterBodyWaveSupported(asset.type) || !asset.waveSetGuid || !world.assets)
      return undefined;
    const handle = runtimeAssetReference(world.assets, asset.waveSetGuid);
    if (handle === undefined || handle <= 0) return undefined;
    const records = runtimeAssets(world.assets);
    const version = readAssetHandleVersion(records, handle);
    const stored = records.resolveStoredAsset<{
      readonly kind: string;
      readonly inputDigest: string;
      readonly waves: readonly {
        readonly directionXZ: Vec2;
        readonly wavelengthM: number;
        readonly amplitudeM: number;
        readonly steepness: number;
      }[];
      readonly maxWaveHeightM: number;
      readonly timeSource: 'fixed-step' | 'scene-clock';
    }>(handle);
    if (!stored.ok || stored.value.kind !== 'water-wave-set') return undefined;
    const versionKey = `${version}:${stored.value.inputDigest}:${stored.value.waves.length}:${stored.value.maxWaveHeightM}`;
    const cached = this.cookedWaveCache.get(asset.waveSetGuid);
    if (cached?.versionKey === versionKey) return cached.waveSet;
    const waveSet = cookGerstnerWaveSet(stored.value, version);
    this.cookedWaveCache.set(asset.waveSetGuid, { versionKey, waveSet });
    return waveSet;
  }

  private getOrBuildGeometryEntry(
    guid: string,
    sourceAssetGuid: string,
    sourceVersion: string,
    bodyRevision: number,
    asset: WaterBodyAsset,
    maxWaveHeightM: number,
    world: World,
  ): CachedBodyGeometryEntry | undefined {
    let customOverride: MeshAsset | undefined;
    let overrideRev = 0;
    if (asset.customMeshOverrideGuid && world.assets) {
      const h = runtimeAssetReference(world.assets, asset.customMeshOverrideGuid);
      if (h !== undefined && h > 0) {
        const records = runtimeAssets(world.assets);
        overrideRev = readAssetHandleVersion(records, h);
        const res = records.resolveStoredAsset<MeshAsset>(h);
        if (res.ok && res.value.kind === 'mesh') customOverride = res.value;
      }
    }
    const signature = `${sourceAssetGuid}@${sourceVersion}:r${bodyRevision}:ovr=${asset.customMeshOverrideGuid ?? ''}@${overrideRev}:w=${maxWaveHeightM.toFixed(5)}`;
    const cached = this.bodyGeometryCache.get(guid);
    if (cached !== undefined && cached.assetRef === asset && cached.signature === signature) {
      return cached;
    }
    const built = buildWaterBodyGeometry(asset, {
      maxWaveHeightM,
      ...(asset.oceanCenterM !== undefined ? { oceanCenterM: asset.oceanCenterM } : {}),
      ...(customOverride !== undefined ? { customOverride } : {}),
    });
    if (!built.ok) return undefined;
    const entry: CachedBodyGeometryEntry = { assetRef: asset, signature, geometry: built.value };
    this.bodyGeometryCache.set(guid, entry);
    return entry;
  }

  private collectRawExclusions(world: World, visibility: VisibilitySnapshot) {
    const rawExclusions: {
      readonly addMode: boolean;
      readonly listed: ReadonlySet<number>;
      readonly snapshot: WaterExclusionVolumeSnapshot;
    }[] = [];
    const exclComp =
      (world.components.resolve('WaterExclusionVolume') as
        | typeof WaterExclusionVolume
        | undefined) ?? WaterExclusionVolume;
    const exclQuery = world.query({ read: [exclComp] });
    if (!exclQuery.ok) return rawExclusions;
    exclQuery.value.forEach((exclRow) => {
      if (!isEntityVisibleAndEnabled(world, exclRow.entity, visibility)) return;
      const rec = readAttachedComponentRecord(world, exclRow.entity, WaterExclusionVolume);
      if (!rec) return;
      const c = rec.centerM as ArrayLike<number> | undefined;
      const h = rec.halfExtentsM as ArrayLike<number> | undefined;
      const listed = new Set<number>();
      const arr = rec.waterBodies as ArrayLike<number> | undefined;
      if (arr) {
        for (let i = 0; i < arr.length; i++) {
          const t = Number(arr[i]);
          if (Number.isInteger(t) && t >= 0 && t !== 0xffffffff) listed.add(t);
        }
      }
      rawExclusions.push({
        addMode:
          rec.mode === WaterExclusionMode.addListedBodiesToExclusion ||
          rec.mode === 'addListedBodiesToExclusion',
        listed,
        snapshot: Object.freeze({
          entity: Number(exclRow.entity),
          centerM: freezeVec3(
            Number.isFinite(Number(c?.[0])) ? Number(c?.[0]) : 0,
            Number.isFinite(Number(c?.[1])) ? Number(c?.[1]) : 0,
            Number.isFinite(Number(c?.[2])) ? Number(c?.[2]) : 0,
          ),
          halfExtentsM: freezeVec3(
            Math.max(0, Math.abs(Number(h?.[0] ?? 1))) || 0,
            Math.max(0, Math.abs(Number(h?.[1] ?? 1))) || 0,
            Math.max(0, Math.abs(Number(h?.[2] ?? 1))) || 0,
          ),
          worldMatrixM: readEntityWorldMatrix(world, exclRow.entity),
        }),
      });
    });
    return rawExclusions;
  }

  private assignBodyZoneGuid(
    item: { readonly fromWaterSystem: boolean; readonly snapshot: WaterBodySnapshot },
    boundZoneGuid: string | undefined,
    zonesByGuid: ReadonlyMap<string, CollectedWaterZoneRecord>,
    constantSurfaceYM: number,
    constantDepthM: number,
    maxWaveHeightM: number,
    resolveEntry: () => CachedBodyGeometryEntry | undefined,
  ): string | undefined {
    const { asset, worldMatrixM, binding } = item.snapshot;
    if (boundZoneGuid !== undefined && zonesByGuid.has(boundZoneGuid)) return boundZoneGuid;
    if (asset.zoneGuid !== undefined) {
      return zonesByGuid.has(asset.zoneGuid) ? asset.zoneGuid : undefined;
    }
    if (item.fromWaterSystem && binding.kind === 'zone-unbound') return undefined;
    const wb = computeWaveExpandedWorldBounds(
      asset,
      worldMatrixM,
      constantSurfaceYM,
      constantDepthM,
      maxWaveHeightM,
      resolveEntry()?.geometry,
    );
    let assignedZoneGuid: string | undefined;
    let bestPri = Number.NEGATIVE_INFINITY;
    for (const [zGuid, zone] of zonesByGuid) {
      if (
        wb.minM[0] <= zone.boundsXZ.maxM[0] &&
        wb.maxM[0] >= zone.boundsXZ.minM[0] &&
        wb.minM[2] <= zone.boundsXZ.maxM[1] &&
        wb.maxM[2] >= zone.boundsXZ.minM[1] &&
        (assignedZoneGuid === undefined || zone.priority > bestPri)
      ) {
        assignedZoneGuid = zGuid;
        bestPri = zone.priority;
      }
    }
    return assignedZoneGuid;
  }

  private collectRawEcsBodies(
    world: World,
    visibility: VisibilitySnapshot,
    zonesByGuid: ReadonlyMap<string, CollectedWaterZoneRecord>,
    bodyQueryRows: { forEach(fn: (row: { readonly entity: EntityHandle }) => void): void },
    seenEntities: ReadonlySet<number>,
    seenGuids: Set<string>,
    rawBodies: {
      readonly guid: string;
      readonly entityNum: number | undefined;
      readonly entityHandle: EntityHandle | undefined;
      readonly snapshot: WaterBodySnapshot;
      readonly fromWaterSystem: boolean;
    }[],
  ) {
    const assetOwner = world.assets;
    const records = assetOwner ? runtimeAssets(assetOwner) : undefined;
    if (!assetOwner || !records) return;
    let rawExclusions: ReturnType<WaterRenderWorldCollector['collectRawExclusions']> | undefined;
    const getExclusions = () => {
      if (rawExclusions === undefined) {
        rawExclusions = this.collectRawExclusions(world, visibility);
      }
      return rawExclusions;
    };
    bodyQueryRows.forEach((row) => {
      const entityNum = Number(row.entity);
      if (seenEntities.has(entityNum) || !isEntityVisibleAndEnabled(world, row.entity, visibility))
        return;
      const handle = Number(
        readAttachedComponentRecord(world, row.entity, WaterBodyInstance)?.body ?? 0,
      );
      if (handle <= 0) return;
      const res = records.resolveStoredAsset<WaterBodyAsset>(handle);
      if (!res.ok || res.value.kind !== 'water-body') return;
      const sourceGuid =
        readAssetHandleGuid(assetOwner, handle, 'water-body') ?? `body-handle-${handle}`;
      const guid = seenGuids.has(sourceGuid) ? `${sourceGuid}#e${entityNum}` : sourceGuid;
      if (seenGuids.has(guid)) return;
      seenGuids.add(guid);

      const worldMatrixM = readEntityWorldMatrix(world, row.entity);
      const versionNum = readAssetHandleVersion(records, handle);
      const matchedZone = res.value.zoneGuid ? zonesByGuid.get(res.value.zoneGuid) : undefined;
      const exclusions = getExclusions()
        .filter((e) => (e.addMode ? e.listed.has(entityNum) : !e.listed.has(entityNum)))
        .map((e) => e.snapshot);

      rawBodies.push({
        guid,
        entityNum,
        entityHandle: row.entity,
        fromWaterSystem: false,
        snapshot: Object.freeze({
          guid,
          sourceAssetGuid: sourceGuid,
          instanceEntity: entityNum,
          worldMatrixM,
          sourceVersion: String(versionNum),
          sceneGeneration: versionNum,
          exclusionVolumes: Object.freeze(exclusions),
          asset: res.value,
          binding: matchedZone
            ? {
                kind: 'bound' as const,
                zoneGuid: matchedZone.guid,
                zoneGeneration: matchedZone.snapshot.generation,
                worldMatrixM: matchedZone.snapshot.worldMatrixM ?? IDENTITY_MATRIX_M,
              }
            : {
                kind: 'zone-unbound' as const,
                ...(res.value.zoneGuid ? { requestedGuid: res.value.zoneGuid } : {}),
                retryOnCatalogChange: true as const,
              },
          dependencies: [],
          dirty: false,
        }),
      });
    });
  }

  private buildSurfaceGeometry(
    asset: WaterBodyAsset,
    worldMatrixM: Mat4,
    assignedZoneGuid: string | undefined,
    constantSurfaceYM: number,
    constantDepthM: number,
    maxWaveHeightM: number,
    runtimeGeometry: WaterBodyGeometry | undefined,
  ): CollectedBodySurfaceGeometry {
    const waveExpandedBoundsM = computeWaveExpandedWorldBounds(
      asset,
      worldMatrixM,
      constantSurfaceYM,
      constantDepthM,
      maxWaveHeightM,
      runtimeGeometry,
    );
    const useQuadTree =
      assignedZoneGuid !== undefined &&
      asset.type !== 'custom' &&
      asset.customMeshOverrideGuid === undefined &&
      asset.flags.affectsWaterMesh !== false &&
      asset.surfaceMaterialGuid.length > 0;
    let polygonBatchesXZ: readonly (readonly Vec2[])[] | undefined;
    let riverBoxesM: readonly WaterBounds3D[] | undefined;
    if (useQuadTree) {
      if (asset.type === 'lake') {
        const ring =
          runtimeGeometry?.queryFootprint.outer ??
          asset.geometrySnapshot?.queryFootprint.outer ??
          asset.queryFootprint;
        if (ring.length >= 3) {
          polygonBatchesXZ = Object.freeze([projectLocalRingToWorldXZ(ring, worldMatrixM)]);
        }
      } else if (asset.type === 'ocean') {
        const holes = (
          runtimeGeometry?.queryFootprint.holes ??
          asset.geometrySnapshot?.queryFootprint.holes ??
          []
        )
          .filter((r) => r.length >= 3)
          .map((r) => projectLocalRingToWorldXZ(r, worldMatrixM));
        if (holes.length > 0) polygonBatchesXZ = Object.freeze(holes);
      } else if (
        asset.type === 'river' &&
        runtimeGeometry &&
        runtimeGeometry.riverSegments.length > 0
      ) {
        riverBoxesM = Object.freeze(
          runtimeGeometry.riverSegments.map((seg) =>
            projectLocalBoundsToWorld(worldMatrixM, seg.boundsM.minM, seg.boundsM.maxM),
          ),
        );
      }
    }
    return {
      runtimeGeometry,
      waveExpandedBoundsM,
      polygonBatchesXZ,
      riverBoxesM,
      useQuadTree,
    };
  }

  private collectSystemBodies(
    world: World,
    waterSystem: WaterSystem,
    visibility: VisibilitySnapshot,
    entityByNum: ReadonlyMap<number, EntityHandle>,
    seenEntities: Set<number>,
    seenGuids: Set<string>,
    rawBodies: {
      readonly guid: string;
      readonly entityNum: number | undefined;
      readonly entityHandle: EntityHandle | undefined;
      readonly snapshot: WaterBodySnapshot;
      readonly fromWaterSystem: boolean;
    }[],
  ) {
    for (const snap of waterSystem.snapshots()) {
      let entityHandle: EntityHandle | undefined;
      if (snap.instanceEntity !== undefined) {
        seenEntities.add(snap.instanceEntity);
        entityHandle = entityByNum.get(snap.instanceEntity);
        if (
          entityHandle !== undefined &&
          !isEntityVisibleAndEnabled(world, entityHandle, visibility)
        )
          continue;
      }
      seenGuids.add(snap.guid);
      rawBodies.push({
        guid: snap.guid,
        entityNum: snap.instanceEntity,
        entityHandle,
        snapshot: snap,
        fromWaterSystem: true,
      });
    }
  }

  private resolveBodyRevision(
    assetOwner: World['assets'],
    records: ReturnType<typeof runtimeAssets> | undefined,
    sourceAssetGuid: string,
    sourceVersion: string,
  ): number {
    const refHandle = assetOwner ? runtimeAssetReference(assetOwner, sourceAssetGuid) : undefined;
    if (records && refHandle !== undefined && refHandle > 0) {
      return readAssetHandleVersion(records, refHandle);
    }
    const parsedVer = Number.parseInt(sourceVersion, 10);
    return Number.isFinite(parsedVer) && parsedVer > 0 ? parsedVer : 1;
  }

  private collectBodies(
    world: World,
    waterSystem: WaterSystem | undefined,
    visibility: VisibilitySnapshot,
    zonesByGuid: ReadonlyMap<string, CollectedWaterZoneRecord>,
  ) {
    const bodyComp =
      (world.components.resolve('WaterBodyInstance') as typeof WaterBodyInstance | undefined) ??
      WaterBodyInstance;
    const bodyQuery = world.query({ read: [bodyComp] });
    const entityByNum = new Map<number, EntityHandle>();
    if (bodyQuery.ok)
      bodyQuery.value.forEach((row) => {
        entityByNum.set(Number(row.entity), row.entity);
      });

    const rawBodies: {
      readonly guid: string;
      readonly entityNum: number | undefined;
      readonly entityHandle: EntityHandle | undefined;
      readonly snapshot: WaterBodySnapshot;
      readonly fromWaterSystem: boolean;
    }[] = [];
    const seenEntities = new Set<number>();
    const seenGuids = new Set<string>();

    if (waterSystem !== undefined) {
      this.collectSystemBodies(
        world,
        waterSystem,
        visibility,
        entityByNum,
        seenEntities,
        seenGuids,
        rawBodies,
      );
    }

    if (bodyQuery.ok) {
      this.collectRawEcsBodies(
        world,
        visibility,
        zonesByGuid,
        bodyQuery.value,
        seenEntities,
        seenGuids,
        rawBodies,
      );
    }

    const assetOwner = world.assets;
    const records = assetOwner ? runtimeAssets(assetOwner) : undefined;
    const bodiesByGuid = new Map<string, CollectedWaterBodyRecord>();
    const bodiesByEntityNum = new Map<number, CollectedWaterBodyRecord>();
    const visibleBodies: CollectedWaterBodyRecord[] = [];
    const liveGuids = new Set<string>();

    for (const item of rawBodies) {
      liveGuids.add(item.guid);
      const { asset, worldMatrixM } = item.snapshot;
      const bodyRevision = this.resolveBodyRevision(
        assetOwner,
        records,
        item.snapshot.sourceAssetGuid,
        item.snapshot.sourceVersion,
      );
      const waveSet = this.resolveWaveSet(world, asset, item.guid, waterSystem);
      const maxWaveHeightM = waterBodyMaxWaveHeightM(
        asset.type,
        waveSet,
        asset.maxWaveHeightOffsetM ?? 0,
      );
      const constantSurfaceYM = computeConstantSurfaceYM(asset, worldMatrixM);
      const constantDepthM = computeConstantDepthM(asset);
      const constantVelocityMps = computeConstantVelocityMps(asset, worldMatrixM);

      const resolveEntry = () =>
        this.getOrBuildGeometryEntry(
          item.guid,
          item.snapshot.sourceAssetGuid,
          item.snapshot.sourceVersion,
          bodyRevision,
          asset,
          maxWaveHeightM,
          world,
        );

      const boundZoneGuid =
        item.snapshot.binding.kind === 'bound' ? item.snapshot.binding.zoneGuid : undefined;
      const assignedZoneGuid = this.assignBodyZoneGuid(
        item,
        boundZoneGuid,
        zonesByGuid,
        constantSurfaceYM,
        constantDepthM,
        maxWaveHeightM,
        resolveEntry,
      );

      let memoSurface: CollectedBodySurfaceGeometry | undefined;
      const getSurfaceGeometry = (): CollectedBodySurfaceGeometry => {
        if (memoSurface === undefined) {
          memoSurface = this.buildSurfaceGeometry(
            asset,
            worldMatrixM,
            assignedZoneGuid,
            constantSurfaceYM,
            constantDepthM,
            maxWaveHeightM,
            resolveEntry()?.geometry,
          );
        }
        return memoSurface;
      };

      const getRuntimeWaterInfoViews = () => {
        const entry = resolveEntry();
        if (!entry) return undefined;
        if (entry.waterInfoViews !== undefined) return entry.waterInfoViews ?? undefined;
        const waterView = entry.geometry.waterInfoMesh
          ? waterDependencyMeshView(entry.geometry.waterInfoMesh)
          : undefined;
        if (!waterView) {
          entry.waterInfoViews = null;
          return undefined;
        }
        const dilatedView = entry.geometry.dilatedWaterInfoMesh
          ? waterDependencyMeshView(entry.geometry.dilatedWaterInfoMesh)
          : undefined;
        entry.waterInfoViews = { waterView, dilatedView };
        return entry.waterInfoViews;
      };

      const renderVisible = asset.renderOptions?.visible !== false;
      const record: CollectedWaterBodyRecord = {
        guid: item.guid,
        sourceAssetGuid: item.snapshot.sourceAssetGuid,
        sourceKey: `${item.snapshot.sourceAssetGuid}@${item.snapshot.sourceVersion}:r${bodyRevision}`,
        bodyRevision,
        entityNum: item.entityNum,
        entityHandle: item.entityHandle,
        snapshot: item.snapshot,
        fromWaterSystem: item.fromWaterSystem,
        renderVisible,
        asset,
        worldMatrixM,
        positionM: freezeVec3(
          Number(worldMatrixM[12] ?? 0),
          Number(worldMatrixM[13] ?? 0),
          Number(worldMatrixM[14] ?? 0),
        ),
        waveSet,
        maxWaveHeightM,
        constantSurfaceYM,
        constantDepthM,
        constantVelocityMps,
        boundZoneGuid,
        assignedZoneGuid,
        getSurfaceGeometry,
        getRuntimeWaterInfoViews,
      };
      bodiesByGuid.set(item.guid, record);
      if (item.entityNum !== undefined) bodiesByEntityNum.set(item.entityNum, record);
      if (renderVisible) visibleBodies.push(record);
    }

    for (const key of this.bodyGeometryCache.keys()) {
      if (!liveGuids.has(key)) this.bodyGeometryCache.delete(key);
    }
    visibleBodies.sort((a, b) => a.guid.localeCompare(b.guid));
    return { bodiesByGuid, bodiesByEntityNum, visibleBodies };
  }
}
