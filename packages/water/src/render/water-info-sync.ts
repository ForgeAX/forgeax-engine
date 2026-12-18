// Single-track ECS -> Kernel WaterInfo capture sync aligned to UE 5.8 `WaterInfoRendering.cpp`
// and `FWaterViewExtension::SetupView` with 150m hysteresis sliding window and steady-state caching.
import type { World } from '@forgeax/engine-ecs';
import type { KernelError, Result } from '@forgeax/engine-render-kernel';
import type { TerrainAsset } from '@forgeax/engine-types';
import { requireWaterValue } from '../contracts.js';
import { type WaterDependencyMeshView, waterDependencyMeshView } from '../dependency-mesh.js';
import {
  WATER_SYSTEM_RESOURCE,
  type WaterBodySnapshot,
  type WaterDependencySnapshot,
  type WaterInfoFormat,
  type WaterSystem,
  type WaterZoneGroundSnapshot,
  type WaterZoneSnapshot,
  type WaterZoneTerrainProviderInput,
  type WaterZoneViewWindow,
  waterInfoZoneTransformSupported,
} from '../index.js';
import { transformPoint } from '../mesh-transforms.js';
import { resolveWaterZoneViewWindow } from '../zone-view-window.js';
import {
  WATER_INFO_DILATION_OFFSET_M,
  WATER_INFO_KERNEL_FEATURE,
  WATER_INFO_MAX_VELOCITY_M_PER_SEC,
  type WaterInfoBed,
  type WaterInfoCapture,
  type WaterInfoCaptureContext,
  type WaterInfoExecutionMode,
  type WaterInfoFrameWork,
  type WaterInfoKernelFeatureHandle,
  type WaterInfoKernelFeatureOptions,
  type WaterInfoKernelInspection,
  type WaterInfoPublished,
  type WaterInfoRefusal,
} from './water-info-kernel-feature.js';

export interface WaterInfoTriangleSource {
  readonly mesh: WaterDependencyMeshView;
  readonly worldMatrixM: readonly number[];
  readonly kind: 'water' | 'dilation';
  readonly flowXZByVertex?: Float32Array;
}

export interface WaterInfoTerrainSource {
  readonly terrain: TerrainAsset;
  readonly worldMatrixM: readonly number[];
}

export interface WaterInfoSyncHostAdapter {
  enableWaterInfo(
    options?: WaterInfoKernelFeatureOptions,
  ): Result<WaterInfoKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  readonly supportsCompute?: boolean | undefined;
}

export type WaterInfoSyncIssue =
  | { readonly kind: 'source-retry'; readonly zoneGuid: string; readonly reason: string }
  | { readonly kind: 'refused'; readonly capture: string; readonly reason: WaterInfoRefusal }
  | { readonly kind: 'feature-failed'; readonly error: KernelError };

export interface WaterInfoCaptureFacts {
  readonly zoneGuid: string;
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly sizePx: readonly [number, number];
  readonly format: WaterInfoFormat;
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  readonly groundTriangles: number;
  readonly waterTriangles: number;
  readonly dilationTriangles: number;
}

export interface WaterInfoSyncStatus {
  readonly active: boolean;
  readonly mode: WaterInfoExecutionMode;
  readonly issues: readonly WaterInfoSyncIssue[];
  readonly publishedZones: readonly string[];
  readonly captures: readonly WaterInfoCaptureFacts[];
  readonly bedReaders: number;
  readonly feature: WaterInfoKernelInspection | undefined;
}

interface ZoneCaptureItem {
  readonly zone: WaterZoneSnapshot;
  readonly capture: WaterInfoCapture;
  readonly groundGeneration?: number;
  readonly bodies: readonly WaterBodySnapshot[];
}

interface CachedZoneCapture {
  readonly revisionKey: string;
  readonly viewWindow: WaterZoneViewWindow;
  readonly item: ZoneCaptureItem;
}

/** UE 5.8 `CVarWaterFallbackDepth = 3000.0f` cm (`WaterZoneActor.cpp:39-42, 771-775`). */
const FALLBACK_GROUND_DEPTH_M = 30;
const EMPTY_ISSUES: readonly WaterInfoSyncIssue[] = Object.freeze([]);

function transformWorldY(matrix: readonly number[], x: number, y: number, z: number): number {
  return (matrix[1] ?? 0) * x + (matrix[5] ?? 0) * y + (matrix[9] ?? 0) * z + (matrix[13] ?? 0);
}

export function waterInfoRasterProjection(
  context: Pick<WaterInfoCaptureContext, 'centerXZ' | 'extentXZ' | 'groundYMinM' | 'waterYMinM'>,
  captureZM: number,
) {
  const depthSpanM = Math.max(captureZM - Math.min(context.groundYMinM, context.waterYMinM), 1e-6);
  const [spanXM, spanZM] = context.extentXZ;
  const minXM = context.centerXZ[0] - spanXM * 0.5;
  const minZM = context.centerXZ[1] - spanZM * 0.5;

  return (
    outVertices: number[],
    worldPoint: readonly [number, number, number],
    flowX = 0,
    flowZ = 0,
  ) => {
    const distanceFromTopM = captureZM - Math.fround(worldPoint[1]);
    const ndcX = ((Math.fround(worldPoint[0]) - minXM) / spanXM) * 2 - 1;
    const ndcY = 1 - ((Math.fround(worldPoint[2]) - minZM) / spanZM) * 2;
    const ndcDepth01 = Math.max(0, Math.min(1, distanceFromTopM / depthSpanM));
    outVertices.push(ndcX, ndcY, ndcDepth01, distanceFromTopM, flowX, flowZ);
  };
}

export function appendWaterInfoMeshVertices(
  outVertices: number[],
  source: WaterInfoTriangleSource,
  project: ReturnType<typeof waterInfoRasterProjection>,
): void {
  if (source.worldMatrixM.length !== 16) return;
  const { position, indices, submeshes } = source.mesh;
  const flowXZ = source.flowXZByVertex;

  for (const submesh of submeshes) {
    if (
      submesh.topology !== 'triangle-list' ||
      submesh.indexOffset < 0 ||
      submesh.indexOffset + submesh.indexCount > indices.length ||
      submesh.indexCount % 3 !== 0
    ) {
      continue;
    }
    const endIndex = submesh.indexOffset + submesh.indexCount;
    for (let index = submesh.indexOffset; index < endIndex; index += 3) {
      const rollbackLength = outVertices.length;
      for (let corner = 0; corner < 3; corner++) {
        const vertexIndex = requireWaterValue(indices[index + corner]);
        const posOffset = position.offset + vertexIndex * position.stride;
        const worldPoint =
          vertexIndex < position.count
            ? transformPoint(source.worldMatrixM, [
                position.data[posOffset] ?? 0,
                position.data[posOffset + 1] ?? 0,
                position.data[posOffset + 2] ?? 0,
              ])
            : undefined;
        if (!worldPoint?.every(Number.isFinite)) {
          outVertices.length = rollbackLength;
          break;
        }
        const flowX = flowXZ ? (flowXZ[vertexIndex * 2] ?? 0) : 0;
        const flowZ = flowXZ ? (flowXZ[vertexIndex * 2 + 1] ?? 0) : 0;
        project(outVertices, worldPoint, flowX, flowZ);
      }
    }
  }
}

export function appendWaterInfoGroundVertices(
  outVertices: number[],
  { terrain, worldMatrixM }: WaterInfoTerrainSource,
  project: ReturnType<typeof waterInfoRasterProjection>,
): void {
  const { columns, rows, spacing, heights } = terrain;
  const buildRow = (row: number) =>
    Array.from({ length: columns }, (_, column) =>
      transformPoint(worldMatrixM, [
        column * spacing,
        requireWaterValue(heights[row * columns + column]),
        row * spacing,
      ]),
    );

  let currentRow = buildRow(0);
  for (let row = 0; row < rows - 1; row++) {
    const nextRow = buildRow(row + 1);
    for (let column = 0; column < columns - 1; column++) {
      const v00 = requireWaterValue(currentRow[column]);
      const v10 = requireWaterValue(currentRow[column + 1]);
      const v01 = requireWaterValue(nextRow[column]);
      const v11 = requireWaterValue(nextRow[column + 1]);
      project(outVertices, v00);
      project(outVertices, v10);
      project(outVertices, v01);
      project(outVertices, v10);
      project(outVertices, v11);
      project(outVertices, v01);
    }
    currentRow = nextRow;
  }
}

function findValidBodyMeshDependency(
  body: WaterBodySnapshot,
  field: 'waterInfoMeshGuid' | 'dilatedWaterInfoMeshGuid',
): WaterDependencySnapshot | undefined {
  const targetGuid = body.asset[field]?.toLowerCase();
  if (!targetGuid) return undefined;
  return body.dependencies.find(
    (dep) =>
      dep.kind === 'mesh' &&
      dep.field === field &&
      dep.status === 'valid' &&
      dep.guid.toLowerCase() === targetGuid,
  );
}

function decodeRiverFlowByVertex(
  body: WaterBodySnapshot,
  mesh: WaterDependencyMeshView,
): Float32Array | undefined {
  const color = body.asset.type === 'river' ? mesh.color : undefined;
  if (!color || color.count !== mesh.position.count) return undefined;
  const flowXZ = new Float32Array(color.count * 2);
  const matrix = body.worldMatrixM;

  for (let vertexIndex = 0; vertexIndex < color.count; vertexIndex++) {
    const baseOffset = color.offset + vertexIndex * color.stride;
    const red = color.data[baseOffset];
    const green = color.data[baseOffset + 1];
    if (!Number.isFinite(red) || !Number.isFinite(green)) return undefined;
    const speed = Math.max(0, Math.min(1, Number(red))) * WATER_INFO_MAX_VELOCITY_M_PER_SEC;
    const angle = Number(green) * Math.PI * 2;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const dirX = (matrix[0] ?? 0) * cosA + (matrix[8] ?? 0) * sinA;
    const dirZ = (matrix[2] ?? 0) * cosA + (matrix[10] ?? 0) * sinA;
    const dirLen = Math.hypot(dirX, dirZ);
    if (dirLen > 1e-6) {
      flowXZ[vertexIndex * 2] = (dirX / dirLen) * speed;
      flowXZ[vertexIndex * 2 + 1] = (dirZ / dirLen) * speed;
    }
  }
  return flowXZ;
}

function isTerrainProviderRenderable(provider: WaterZoneTerrainProviderInput): boolean {
  const terrain = provider.terrainAsset;
  return Boolean(
    terrain?.kind === 'terrain' && terrain.columns >= 2 && terrain.rows >= 2 && terrain.spacing > 0,
  );
}

function computeZoneCaptureRevisionKey(
  zone: WaterZoneSnapshot,
  viewWindow: WaterZoneViewWindow,
  infoBodies: readonly WaterBodySnapshot[],
  ground: WaterZoneGroundSnapshot | undefined,
): string {
  const bodySig = infoBodies
    .map((b) => `${b.guid}:${b.sceneGeneration}:${b.sourceVersion}`)
    .join(',');
  const groundSig = ground
    ? `${ground.generation}:${ground.providers.map((p) => `${p.entity}:${p.terrainVersion}`).join(',')}`
    : '0';
  return `${zone.generation}|${viewWindow.centerXZ[0]},${viewWindow.centerXZ[1]}|${viewWindow.extentXZ[0]},${viewWindow.extentXZ[1]}|${bodySig}|${groundSig}`;
}

function collectZoneWaterTriangleSources(
  zoneGuid: string,
  infoBodies: readonly WaterBodySnapshot[],
  issues: WaterInfoSyncIssue[],
):
  | {
      readonly triangleSources: readonly WaterInfoTriangleSource[];
      readonly waterYMinM: number;
      readonly waterYMaxBaseM: number;
    }
  | undefined {
  const triangleSources: WaterInfoTriangleSource[] = [];
  let rawWaterMinY = Number.POSITIVE_INFINITY;
  let rawWaterMaxY = Number.NEGATIVE_INFINITY;

  for (const body of infoBodies) {
    const waterMesh = waterDependencyMeshView(
      findValidBodyMeshDependency(body, 'waterInfoMeshGuid')?.payload,
    );
    const flowXZ = waterMesh ? decodeRiverFlowByVertex(body, waterMesh) : undefined;
    if (!waterMesh || (body.asset.type === 'river' && !flowXZ)) {
      issues.push({ kind: 'source-retry', zoneGuid, reason: 'body-mesh-unavailable' });
      return undefined;
    }
    triangleSources.push({
      mesh: waterMesh,
      worldMatrixM: body.worldMatrixM,
      kind: 'water',
      ...(flowXZ ? { flowXZByVertex: flowXZ } : {}),
    });

    if (body.asset.dilatedWaterInfoMeshGuid) {
      const dilationMesh = waterDependencyMeshView(
        findValidBodyMeshDependency(body, 'dilatedWaterInfoMeshGuid')?.payload,
      );
      if (!dilationMesh) return undefined;
      triangleSources.push({
        mesh: dilationMesh,
        worldMatrixM: body.worldMatrixM,
        kind: 'dilation',
      });
    }

    const matrix = body.worldMatrixM;
    const waveAmpM =
      Math.hypot(matrix[1] ?? 0, matrix[5] ?? 0, matrix[9] ?? 0) * body.asset.maxWaveHeightM;
    const { position } = waterMesh;
    for (let i = 0; i < position.count; i++) {
      const off = position.offset + i * position.stride;
      const worldY = transformWorldY(
        matrix,
        position.data[off] ?? 0,
        position.data[off + 1] ?? 0,
        position.data[off + 2] ?? 0,
      );
      rawWaterMinY = Math.min(rawWaterMinY, worldY - waveAmpM);
      rawWaterMaxY = Math.max(rawWaterMaxY, worldY + waveAmpM);
    }
  }

  if (!Number.isFinite(rawWaterMinY)) {
    return { triangleSources, waterYMinM: 0, waterYMaxBaseM: 0 };
  }
  const pad = triangleSources.length > 0 && rawWaterMinY === rawWaterMaxY ? 5e-5 : 0;
  return {
    triangleSources,
    waterYMinM: rawWaterMinY - pad,
    waterYMaxBaseM: rawWaterMaxY + pad,
  };
}

function collectZoneTerrainSources(
  ground: WaterZoneGroundSnapshot | undefined,
  waterYMinM: number,
  waterYMaxBaseM: number,
): {
  readonly terrainSources: readonly WaterInfoTerrainSource[];
  readonly groundYMinM: number;
  readonly groundYMaxM: number;
} {
  let groundYMinM = Number.POSITIVE_INFINITY;
  let groundYMaxM = Number.NEGATIVE_INFINITY;
  const terrainSources: WaterInfoTerrainSource[] = [];

  for (const provider of ground?.providers ?? []) {
    const terrain = requireWaterValue(provider.terrainAsset);
    for (let row = 0; row < terrain.rows; row++) {
      const worldZ = row * terrain.spacing;
      for (let column = 0; column < terrain.columns; column++) {
        const worldY = transformWorldY(
          provider.worldMatrixM,
          column * terrain.spacing,
          requireWaterValue(terrain.heights[row * terrain.columns + column]),
          worldZ,
        );
        groundYMinM = Math.min(groundYMinM, worldY);
        groundYMaxM = Math.max(groundYMaxM, worldY);
      }
    }
    terrainSources.push({ terrain, worldMatrixM: provider.worldMatrixM });
  }

  if (!Number.isFinite(groundYMinM)) {
    return {
      terrainSources,
      groundYMinM: waterYMinM - FALLBACK_GROUND_DEPTH_M,
      groundYMaxM: waterYMaxBaseM,
    };
  }
  return { terrainSources, groundYMinM, groundYMaxM };
}

function buildZoneCaptureItem(
  worldIdentity: string,
  effectiveViewId: string,
  zone: WaterZoneSnapshot,
  viewWindow: WaterZoneViewWindow,
  infoBodies: readonly WaterBodySnapshot[],
  ground: WaterZoneGroundSnapshot | undefined,
  revisionKey: string,
  issues: WaterInfoSyncIssue[],
): ZoneCaptureItem | undefined {
  const waterSources = collectZoneWaterTriangleSources(zone.guid, infoBodies, issues);
  if (!waterSources) return undefined;
  const { triangleSources, waterYMinM, waterYMaxBaseM } = waterSources;
  const { terrainSources, groundYMinM, groundYMaxM } = collectZoneTerrainSources(
    ground,
    waterYMinM,
    waterYMaxBaseM,
  );

  const waterInfoConfig = zone.asset.waterInfo;
  const waterYMaxM =
    triangleSources.length > 0 ? waterYMaxBaseM : Math.max(waterYMaxBaseM, groundYMaxM);
  const context: WaterInfoCaptureContext = {
    centerXZ: viewWindow.centerXZ,
    extentXZ: viewWindow.extentXZ,
    widthPx: waterInfoConfig.resolution.widthPx,
    heightPx: waterInfoConfig.resolution.heightPx,
    format: waterInfoConfig.format,
    waterYMinM,
    waterYMaxM,
    groundYMinM,
    blurRadius: Math.min(16, Math.max(0, Math.round(waterInfoConfig.blurRadius))),
    sourceDigest: revisionKey,
  };

  const captureZM = Math.max(waterYMaxM, groundYMaxM) + WATER_INFO_DILATION_OFFSET_M;
  const project = waterInfoRasterProjection(context, captureZM);
  const groundVertices: number[] = [];
  const waterVertices: number[] = [];
  const dilationVertices: number[] = [];

  for (const terrainSource of terrainSources) {
    appendWaterInfoGroundVertices(groundVertices, terrainSource, project);
  }
  for (const triangleSource of triangleSources) {
    appendWaterInfoMeshVertices(
      triangleSource.kind === 'dilation' ? dilationVertices : waterVertices,
      triangleSource,
      project,
    );
  }

  const gpuFormat = waterInfoConfig.format === 'rgba32f' ? 'rgba32float' : 'rgba16float';
  return {
    zone,
    ...(ground ? { groundGeneration: ground.generation } : {}),
    bodies: infoBodies,
    capture: {
      key: JSON.stringify([effectiveViewId, worldIdentity, zone.guid, gpuFormat]),
      group: JSON.stringify([effectiveViewId, gpuFormat]),
      context,
      captureZM,
      groundVertices: new Float32Array(groundVertices),
      waterVertices: new Float32Array(waterVertices),
      dilationVertices: new Float32Array(dilationVertices),
    },
  };
}

function resolveZoneCaptureItem(
  waterSystem: WaterSystem,
  worldIdentity: string,
  viewId: string,
  cameraPositionM: readonly [number, number, number],
  zone: WaterZoneSnapshot,
  cache: Map<string, CachedZoneCapture>,
  issues: WaterInfoSyncIssue[],
): { readonly cacheKey: string; readonly item: ZoneCaptureItem } | undefined {
  if (!waterInfoZoneTransformSupported(zone.worldMatrixM)) {
    issues.push({
      kind: 'source-retry',
      zoneGuid: zone.guid,
      reason: 'zone-transform-unsupported',
    });
    return undefined;
  }

  const boundBodies = waterSystem.snapshots(zone);
  if (waterSystem.zoneGroundQuerySnapshot(zone.guid)?.pending || boundBodies.length === 0) {
    return undefined;
  }

  const infoBodies = boundBodies.filter((body) => body.asset.flags.affectsWaterInfo);
  for (const body of infoBodies) {
    if (!findValidBodyMeshDependency(body, 'waterInfoMeshGuid')) {
      issues.push({ kind: 'source-retry', zoneGuid: zone.guid, reason: 'body-mesh-unavailable' });
      return undefined;
    }
    if (
      body.asset.dilatedWaterInfoMeshGuid &&
      !findValidBodyMeshDependency(body, 'dilatedWaterInfoMeshGuid')
    ) {
      return undefined;
    }
  }

  const ground = waterSystem.zoneGroundSnapshot(zone.guid);
  if (
    (ground && ground.zoneGeneration !== zone.generation) ||
    !(ground?.providers ?? []).every(isTerrainProviderRenderable)
  ) {
    return undefined;
  }

  const effectiveViewId = zone.asset.waterInfo.localTessellation ? viewId : 'shared';
  const cacheKey = `${effectiveViewId}\u0000${worldIdentity}\u0000${zone.guid}`;
  const cached = cache.get(cacheKey);
  const viewWindow = resolveWaterZoneViewWindow(
    zone,
    effectiveViewId,
    cameraPositionM,
    cached?.viewWindow,
  );
  const revisionKey = computeZoneCaptureRevisionKey(zone, viewWindow, infoBodies, ground);
  if (cached?.revisionKey === revisionKey) {
    return { cacheKey, item: cached.item };
  }

  const builtItem = buildZoneCaptureItem(
    worldIdentity,
    effectiveViewId,
    zone,
    viewWindow,
    infoBodies,
    ground,
    revisionKey,
    issues,
  );
  if (!builtItem) return undefined;
  cache.set(cacheKey, { revisionKey, viewWindow, item: builtItem });
  return { cacheKey, item: builtItem };
}

export class EcsWaterInfoSync {
  private handle: WaterInfoKernelFeatureHandle | undefined;
  private mode: WaterInfoExecutionMode = 'compute';
  private enabled = false;
  private issues: readonly WaterInfoSyncIssue[] = EMPTY_ISSUES;
  private activeItems: ZoneCaptureItem[] = [];
  private pendingSubmission:
    | {
        readonly waterSystem: WaterSystem;
        readonly items: readonly ZoneCaptureItem[];
        readonly work: WaterInfoFrameWork | undefined;
        readonly admittedCleanly: boolean;
      }
    | undefined;
  private bedReaders = 0;
  private servedBedReaders = 0;
  private readonly zoneCache = new Map<string, CachedZoneCapture>();

  sync(
    world: World,
    host: WaterInfoSyncHostAdapter,
    _frame: number,
    viewId: string,
    cameraOrigin: ArrayLike<number>,
  ): void {
    this.issues = EMPTY_ISSUES;
    this.servedBedReaders = this.bedReaders;
    this.bedReaders = 0;
    this.pendingSubmission = undefined;
    this.activeItems = [];

    if (!world.hasResource(WATER_SYSTEM_RESOURCE)) {
      this.zoneCache.clear();
      this.handle?.set([]);
      this.setFeatureEnabled(host, false);
      return;
    }

    const waterSystem = world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE);
    const cameraPositionM: readonly [number, number, number] = [
      Number(cameraOrigin[0] ?? 0),
      Number(cameraOrigin[1] ?? 0),
      Number(cameraOrigin[2] ?? 0),
    ];
    const collectedIssues: WaterInfoSyncIssue[] = [];
    const liveCacheKeys = new Set<string>();

    for (const zone of waterSystem.zoneSnapshots()) {
      const resolved = resolveZoneCaptureItem(
        waterSystem,
        world.identity,
        viewId,
        cameraPositionM,
        zone,
        this.zoneCache,
        collectedIssues,
      );
      if (!resolved) continue;
      liveCacheKeys.add(resolved.cacheKey);
      this.activeItems.push(resolved.item);
    }
    for (const key of this.zoneCache.keys()) {
      if (!liveCacheKeys.has(key)) this.zoneCache.delete(key);
    }

    if (host.supportsCompute === false) this.mode = 'raster';
    if (this.activeItems.length > 0 && !this.handle) {
      const featureResult =
        host.supportsCompute === undefined
          ? host.enableWaterInfo()
          : host.enableWaterInfo({ supportsCompute: host.supportsCompute });
      if (featureResult.ok) {
        this.handle = featureResult.value;
        this.mode = featureResult.value.mode;
      } else {
        collectedIssues.push({ kind: 'feature-failed', error: featureResult.error });
      }
    }
    if (!this.handle) {
      this.issues = collectedIssues;
      return;
    }

    const admission = this.handle.set(this.activeItems.map((entry) => entry.capture));
    for (const refused of admission.refused) {
      collectedIssues.push({ kind: 'refused', capture: refused.key, reason: refused.reason });
    }
    this.issues = collectedIssues;
    this.pendingSubmission = {
      waterSystem,
      items: this.activeItems,
      work: this.handle.frameWork(),
      admittedCleanly: admission.refused.length === 0,
    };
    this.setFeatureEnabled(host, this.activeItems.length > 0);
  }

  submitted(_frameId: number): void {
    const pending = this.pendingSubmission;
    this.pendingSubmission = undefined;
    this.handle?.submitted();
    if (!pending?.admittedCleanly || !pending.work) return;
    const renderedGroups = new Set(pending.work.groups);
    for (const item of pending.items) {
      if (!renderedGroups.has(item.capture.group)) continue;
      if (item.groundGeneration !== undefined) {
        pending.waterSystem.acceptZoneGround(item.zone.guid, item.groundGeneration);
      }
      for (const body of item.bodies) {
        if (pending.waterSystem.snapshot(body.guid)?.sceneGeneration === body.sceneGeneration) {
          pending.waterSystem.clearDirty(body.guid);
        }
      }
    }
  }

  published(zoneGuid: string): WaterInfoPublished | undefined {
    if (!this.enabled) return undefined;
    const matchingItem = this.activeItems.find((item) => item.zone.guid === zoneGuid);
    return matchingItem ? this.handle?.published(matchingItem.capture.key) : undefined;
  }

  bed(zoneGuid: string): WaterInfoBed | undefined {
    const bedDescriptor = this.published(zoneGuid)?.bed;
    if (bedDescriptor !== undefined) this.bedReaders++;
    return bedDescriptor;
  }

  status(): WaterInfoSyncStatus {
    return {
      active: this.enabled,
      mode: this.mode,
      issues: this.issues,
      publishedZones: this.activeItems
        .filter((item) => this.handle?.published(item.capture.key))
        .map((item) => item.zone.guid),
      captures: this.activeItems.map(({ zone, capture }) => ({
        zoneGuid: zone.guid,
        centerXZ: capture.context.centerXZ,
        extentXZ: capture.context.extentXZ,
        sizePx: [capture.context.widthPx, capture.context.heightPx],
        format: capture.context.format,
        waterYMinM: capture.context.waterYMinM,
        waterYMaxM: capture.context.waterYMaxM,
        groundYMinM: capture.context.groundYMinM,
        groundTriangles: capture.groundVertices.length / 18,
        waterTriangles: capture.waterVertices.length / 18,
        dilationTriangles: capture.dilationVertices.length / 18,
      })),
      bedReaders: Math.max(this.bedReaders, this.servedBedReaders),
      feature: this.handle?.inspect(),
    };
  }

  private setFeatureEnabled(host: WaterInfoSyncHostAdapter, enabled: boolean): void {
    if (this.enabled !== enabled) {
      host.setFeatureEnabled(WATER_INFO_KERNEL_FEATURE, enabled);
      this.enabled = enabled;
    }
  }
}
