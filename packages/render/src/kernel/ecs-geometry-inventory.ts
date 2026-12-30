import { explainClusterLodDecodeFallbackReason } from '../bridge/asset-bridge';
// On-demand ECS-to-RenderKernel scene geometry provenance bridge and receipt-bound
// observation store. Reads directly from World, AssetRegistry, and EcsSceneSource
// without scene-specific name dictionaries or cross-frame stale pixel reuse.

import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  buildStandardRendererGeometryInventory,
  type ClusterLodGpuReadbackSnapshot,
  type DecodedGeometryRoutingPixels,
  type KernelStandardSceneRenderer,
  type SceneGeometryByteAmount,
  type SceneGeometryInventory,
  type SceneGeometryObjectProvenanceInput,
  type SceneGeometryReceiptIdentity,
  type StandardRendererInventoryOwner,
} from '@forgeax/engine-render-kernel';
import { Name } from '@forgeax/engine-scene';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import type { EcsSceneBridge as EcsSceneSource } from '../bridge/ecs-scene-bridge';
import { MeshFilter } from '../components/index';

const MAX_RETAINED_GEOMETRY_RECEIPTS = 16;

interface AssetSnapshotReader {
  read<T>(handleId: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryReaderLike {
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotReader } | { readonly ok: false };
}

function getWorldAssetReader(world: World): AssetRegistryReaderLike | undefined {
  const candidate = (world as { readonly assets?: unknown }).assets;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  const reg = candidate as Partial<AssetRegistryReaderLike>;
  if (typeof reg.revision !== 'function' || typeof reg.snapshot !== 'function') {
    return undefined;
  }
  return reg as AssetRegistryReaderLike;
}

function readMeshAssetAndRevision(
  world: World,
  meshKey: number,
): { readonly asset: MeshAsset | undefined; readonly revision: number } {
  const reg = getWorldAssetReader(world);
  if (reg === undefined || meshKey <= 0) return { asset: undefined, revision: 1 };
  const handle = meshKey as unknown as AssetHandle<'mesh', MeshAsset>;
  const revRes = reg.revision(handle);
  const revision = revRes.ok ? Math.max(1, revRes.value) : 1;
  let asset: MeshAsset | undefined;
  try {
    const internal = runtimeAssetRegistry(reg as never) as unknown as {
      borrow?: <T>(id: number) => { readonly ok: true; readonly value: T } | { readonly ok: false };
    };
    const borrowed = internal.borrow?.<MeshAsset>(meshKey);
    if (borrowed?.ok && borrowed.value.kind === 'mesh') {
      asset = borrowed.value;
    }
  } catch {
    // Fall back to snapshot read below.
  }
  if (asset === undefined) {
    const snap = reg.snapshot(handle);
    if (snap.ok) {
      try {
        const res = snap.value.read<MeshAsset>(meshKey);
        if (res.ok && res.value.kind === 'mesh') asset = res.value;
      } finally {
        snap.value.dispose();
      }
    }
  }
  return { asset, revision };
}

function countMeshAssetSourceTriangles(asset: MeshAsset | undefined): number | undefined {
  if (asset === undefined) return undefined;
  if (asset.submeshes.length > 0) {
    let tris = 0;
    for (const s of asset.submeshes) {
      const n = s.indexCount > 0 ? s.indexCount : s.vertexCount;
      tris += Math.floor(Math.max(0, n) / 3);
    }
    if (tris > 0) return tris;
  }
  if (asset.indices !== undefined && asset.indices.length >= 3) {
    return Math.floor(asset.indices.length / 3);
  }
  return undefined;
}

// Cluster LOD cluster `producer` is 1-based (`0` = finest leaf cluster with no producer group).
const STREAMED_LEAF_PRODUCER_SENTINEL = 0;

function countStreamedRootPackFullSourceTriangles(
  rootPack:
    | {
        readonly clusters: readonly { readonly producer: number; readonly indexCount: number }[];
      }
    | undefined,
): number | undefined {
  if (rootPack === undefined || rootPack.clusters.length === 0) return undefined;
  let leafIndices = 0;
  for (let i = 0; i < rootPack.clusters.length; i++) {
    const c = rootPack.clusters[i];
    if (c !== undefined && c.producer === STREAMED_LEAF_PRODUCER_SENTINEL) {
      leafIndices += c.indexCount;
    }
  }
  return leafIndices >= 3 ? Math.floor(leafIndices / 3) : undefined;
}

type ObjectProvenanceResolver = NonNullable<
  NonNullable<
    Parameters<typeof buildStandardRendererGeometryInventory>[1]
  >['resolveObjectProvenance']
>;

export function createEcsObjectProvenanceResolver(
  world: World | undefined,
  ecsSource: EcsSceneSource,
): ObjectProvenanceResolver | undefined {
  if (world === undefined) return undefined;
  const meshCache = new Map<
    number,
    { readonly asset: MeshAsset | undefined; readonly revision: number }
  >();
  const getMeshMeta = (meshKey: number) => {
    let hit = meshCache.get(meshKey);
    if (hit === undefined) {
      hit = readMeshAssetAndRevision(world, meshKey);
      meshCache.set(meshKey, hit);
    }
    return hit;
  };

  const buildAssetByteProvenance = (asset: MeshAsset | undefined) => {
    const gp = asset?.geometryProvenance;
    const clLen = asset?.clusterLod?.byteLength ?? 0;
    const decodedPayloadBytes =
      clLen > 0 ? clLen : (asset?.vertices.byteLength ?? 0) + (asset?.indices?.byteLength ?? 0);
    const downloadedSourceBytes: SceneGeometryByteAmount =
      gp?.downloadedSourceBytes ?? (gp?.fileBytes !== undefined ? gp.fileBytes : 'unknown');
    const decodedOrGeneratedBytes: SceneGeometryByteAmount =
      gp?.decodedOrGeneratedBytes ?? (decodedPayloadBytes > 0 ? decodedPayloadBytes : 'unknown');
    const transientInFlightPeakBytes: SceneGeometryByteAmount =
      gp?.transientInFlightPeakBytes ?? 'unknown';
    return {
      downloadedSourceBytes,
      decodedOrGeneratedBytes,
      transientInFlightPeakBytes,
      fileBytes: typeof downloadedSourceBytes === 'number' ? downloadedSourceBytes : undefined,
    };
  };

  return (objectId, obj): SceneGeometryObjectProvenanceInput | undefined => {
    const entity: EntityHandle | null = ecsSource.resolveEntityForObjectId(objectId);
    if (entity === null) return undefined;
    const entityNum = Number(entity);
    const mfRes = world.get(entity, MeshFilter);
    const meshKey = mfRes.ok && mfRes.value !== undefined ? Number(mfRes.value.assetHandle) : 0;
    const { asset, revision } = getMeshMeta(meshKey);
    const gp = asset?.geometryProvenance;
    const nameRes = world.get(entity, Name);
    const hasCluster =
      asset?.clusterLod instanceof Uint8Array || ecsSource.hasClusterLodMesh(meshKey);
    const resourceKey = meshKey > 0 ? `asset-handle:${meshKey}` : `kernel-mesh:${obj.meshId}`;
    const subIdx = Math.max(0, obj.submeshStart);
    const activeStreamSubMeta =
      meshKey > 0 ? ecsSource.activeStreaming?.getActiveSubmeshMeta(meshKey) : undefined;
    const matSlot =
      activeStreamSubMeta?.[subIdx]?.materialSlot ??
      asset?.submeshes[subIdx]?.materialSlot ??
      subIdx;
    const streamDiag =
      meshKey > 0 ? ecsSource.activeStreaming?.getAssetDiagnostics(meshKey) : undefined;
    const streamBytes =
      streamDiag !== undefined
        ? {
            fileBytes: streamDiag.totalDownloadedSourceBytes,
            downloadedSourceBytes: streamDiag.totalDownloadedSourceBytes,
            decodedOrGeneratedBytes: streamDiag.activePublishedGeometryBytes,
            transientInFlightPeakBytes: streamDiag.peakPublisherBytes,
          }
        : buildAssetByteProvenance(asset);
    const ordinaryReason = resolveEntityOrdinaryReason(
      ecsSource,
      meshKey,
      asset,
      gp?.ordinaryReason,
    );
    return {
      objectKey: `entity:${entityNum}`,
      entityId: entityNum,
      name: nameRes.ok ? nameRes.value?.value : undefined,
      category: gp?.category ?? (hasCluster ? 'cluster-mesh' : 'ordinary-mesh'),
      assetId: gp?.assetLabel ?? (meshKey > 0 ? `asset:${meshKey}` : `mesh:${obj.meshId}`),
      resourceKey,
      gpuAllocationKey: `gpu-mesh:${obj.meshId}`,
      sourceDownloadKey: gp?.sourceDownloadKey ?? `${resourceKey}@rev:${revision}`,
      assetRevision: streamDiag !== undefined ? streamDiag.publishedGeneration : revision,
      hasClusterPayload: hasCluster,
      ...streamBytes,
      sourceTrianglesOverride:
        streamDiag !== undefined
          ? (countStreamedRootPackFullSourceTriangles(
              ecsSource.activeStreaming?.getAdmittedRootPack(meshKey),
            ) ?? countMeshAssetSourceTriangles(asset))
          : countMeshAssetSourceTriangles(asset),
      ordinaryReason,
      submeshIndex: subIdx,
      materialSlot: matSlot,
      materialSlotName: asset?.materialSlots[matSlot]?.slotName,
    };
  };
}

function resolveEntityOrdinaryReason(
  ecsSource: EcsSceneSource,
  meshKey: number,
  asset: MeshAsset | undefined,
  explicitReason: string | undefined,
): string | undefined {
  if (explicitReason !== undefined) return explicitReason;
  if (asset === undefined) return undefined;
  if (meshKey > 0 && ecsSource.hasClusterLodMesh(meshKey)) return undefined;
  return explainClusterLodDecodeFallbackReason(asset);
}

export function buildEcsSceneGeometryInventory(args: {
  readonly world: World | undefined;
  readonly ecsSource: EcsSceneSource;
  readonly renderer: KernelStandardSceneRenderer;
  readonly receiptIdentity?: SceneGeometryReceiptIdentity | undefined;
  readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
  readonly routingPixels?: DecodedGeometryRoutingPixels | undefined;
  readonly clusterLodGpuReadback?: ClusterLodGpuReadbackSnapshot | undefined;
}): SceneGeometryInventory {
  const resolveObjectProvenance = createEcsObjectProvenanceResolver(args.world, args.ecsSource);
  return buildStandardRendererGeometryInventory(
    args.renderer as unknown as StandardRendererInventoryOwner,
    {
      receiptIdentity: args.receiptIdentity,
      transientInFlightPeakBytes: args.transientInFlightPeakBytes,
      routingPixels: args.routingPixels,
      clusterLodGpuReadback: args.clusterLodGpuReadback,
      resolveObjectProvenance,
    },
  );
}

export interface ReceiptLookupKey {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration?: number | undefined;
}

interface FrozenSubmittedGeometryFrame {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly width: number;
  readonly height: number;
  readonly frozenOwner: StandardRendererInventoryOwner;
  readonly provenanceByObjectId: ReadonlyMap<number, SceneGeometryObjectProvenanceInput>;
  readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
  pendingClusterGpuReadback?: Promise<ClusterLodGpuReadbackSnapshot | undefined> | undefined;
  clusterLodGpuReadback?: ClusterLodGpuReadbackSnapshot | undefined;
  routingPixels?: DecodedGeometryRoutingPixels | undefined;
  cachedInventory?: SceneGeometryInventory | undefined;
}

function freezeClusterLodInventorySnapshot(
  liveCl: StandardRendererInventoryOwner['clusterLod'],
  objectsById: ReadonlyMap<
    number,
    NonNullable<ReturnType<StandardRendererInventoryOwner['resolveDirectRowObject']>>
  >,
  meshesById: ReadonlyMap<number, unknown>,
  materialsLookup: ReadonlyMap<number, unknown>,
): NonNullable<StandardRendererInventoryOwner['clusterLod']> {
  const clController = liveCl?.controller;
  type ClAdmission = ReturnType<
    NonNullable<StandardRendererInventoryOwner['clusterLod']>['controller']['checkObjectAdmission']
  >;
  const clAssets = new Map<
    number,
    { readonly generation: number; readonly staticBufferBytes: number }
  >();
  const clAdmissions = new Map<number, ClAdmission>();
  if (clController !== undefined) {
    for (const [objId, frozenObj] of objectsById) {
      const liveClAsset = clController.getAsset(frozenObj.meshId);
      if (liveClAsset === undefined) continue;
      if (!clAssets.has(frozenObj.meshId)) {
        clAssets.set(frozenObj.meshId, {
          generation: liveClAsset.generation,
          staticBufferBytes: liveClAsset.staticBufferBytes,
        });
      }
      const meshRec = meshesById.get(frozenObj.meshId);
      if (meshRec !== undefined) {
        clAdmissions.set(
          objId,
          clController.checkObjectAdmission(
            frozenObj,
            meshRec as Parameters<typeof clController.checkObjectAdmission>[1],
            materialsLookup.get(frozenObj.materialId) as Parameters<
              typeof clController.checkObjectAdmission
            >[2],
          ),
        );
      }
    }
  }
  const m = liveCl?.lastFrameMeta;
  const frozenMeta =
    m !== undefined ? { ...m, cameraViewProj: m.cameraViewProj.slice() } : undefined;
  const livePlan = clController?.currentMainPlan;
  const frozenPlan =
    livePlan !== undefined
      ? {
          ...livePlan,
          draws: [...livePlan.draws],
          dispatches: [...livePlan.dispatches],
          failedObjectIds: [...livePlan.failedObjectIds],
        }
      : undefined;
  const frozenController = {
    currentMainPlan: frozenPlan,
    hasAsset: (meshId: number) => clAssets.has(meshId),
    getAsset: (meshId: number) => clAssets.get(meshId),
    checkObjectAdmission: (obj: { readonly meshId: number }) => {
      for (const [oid, fo] of objectsById) {
        if (fo === obj) return clAdmissions.get(oid) ?? { eligible: true };
      }
      return { eligible: clAssets.has(obj.meshId), reason: 'missing-cluster-artifact' };
    },
  } as unknown as NonNullable<StandardRendererInventoryOwner['clusterLod']>['controller'];
  return {
    lastFrameMeta: frozenMeta,
    buildMaterialsLookup: () =>
      materialsLookup as ReturnType<
        NonNullable<StandardRendererInventoryOwner['clusterLod']>['buildMaterialsLookup']
      >,
    controller: frozenController,
    diagnostics: liveCl?.diagnostics,
  };
}

function freezeRendererInventoryOwner(
  world: World | undefined,
  ecsSource: EcsSceneSource,
  renderer: KernelStandardSceneRenderer,
): {
  readonly frozenOwner: StandardRendererInventoryOwner;
  readonly provenanceByObjectId: ReadonlyMap<number, SceneGeometryObjectProvenanceInput>;
} {
  const owner = renderer as unknown as StandardRendererInventoryOwner;
  const rawRows = owner.assets.getSceneRowToObjectId?.();
  const rowCopy = rawRows !== undefined ? Uint32Array.from(rawRows) : undefined;
  const objectsById = new Map<
    number,
    NonNullable<ReturnType<StandardRendererInventoryOwner['resolveDirectRowObject']>>
  >();
  const provenanceByObjectId = new Map<number, SceneGeometryObjectProvenanceInput>();
  const resolveProv = createEcsObjectProvenanceResolver(world, ecsSource);
  const liveCl = owner.clusterLod ?? owner.slotSubs?.clusterLod;
  const materialsLookup = new Map(liveCl?.buildMaterialsLookup() ?? []);
  const meshesById = new Map();
  for (const [k, m] of owner.meshesById) {
    meshesById.set(k, { ...m, submeshes: [...m.submeshes] });
  }
  const materialMetaById = new Map(owner.materialMetaById);

  if (rowCopy !== undefined) {
    for (let i = 0; i < rowCopy.length; i++) {
      const objId = rowCopy[i] ?? 0;
      if (!objId || objectsById.has(objId)) continue;
      const liveObj = owner.resolveDirectRowObject(objId);
      if (liveObj === undefined) continue;
      const worldSlice = liveObj.world.slice(liveObj.offset, liveObj.offset + 16);
      const frozenObj = {
        ...liveObj,
        world: worldSlice,
        offset: 0,
        localBoundsMin: [...liveObj.localBoundsMin] as const,
        localBoundsMax: [...liveObj.localBoundsMax] as const,
      };
      objectsById.set(objId, frozenObj);
      const prov = resolveProv?.(objId, frozenObj);
      if (prov !== undefined) provenanceByObjectId.set(objId, prov);
    }
  }

  const frozenClusterLod = freezeClusterLodInventorySnapshot(
    liveCl,
    objectsById,
    meshesById,
    materialsLookup,
  );
  const liveDirectDraws = owner.directRowIndirect?.getLastMainDrawsBySceneRow();
  const frozenDirectDraws = liveDirectDraws !== undefined ? new Map(liveDirectDraws) : new Map();
  const liveVb = owner.visibilityBuffer ?? owner.slotSubs?.vis;
  const liveVbPlan = liveVb?.currentPlan;
  const frozenVbPlan =
    liveVbPlan !== undefined
      ? { ...liveVbPlan, rasterDraws: [...liveVbPlan.rasterDraws] }
      : undefined;
  const frozenVbDiag = liveVb?.diagnostics;

  const frozenOwner: StandardRendererInventoryOwner = {
    assets: { getSceneRowToObjectId: () => rowCopy },
    resolveDirectRowObject: (id: number) => objectsById.get(id),
    meshesById,
    materialMetaById,
    directRowIndirect: { getLastMainDrawsBySceneRow: () => frozenDirectDraws },
    clusterLod: frozenClusterLod,
    ...(frozenVbDiag !== undefined
      ? {
          visibilityBuffer: {
            diagnostics: frozenVbDiag,
            currentPlan: frozenVbPlan,
          },
        }
      : {}),
  };

  return { frozenOwner, provenanceByObjectId };
}

function buildUnavailableReceiptInventory(
  receipt: ReceiptLookupKey,
  width: number,
  height: number,
  reason: string,
): SceneGeometryInventory {
  const emptyMap = new Map();
  const emptyOwner: StandardRendererInventoryOwner = {
    assets: { getSceneRowToObjectId: () => undefined },
    resolveDirectRowObject: () => undefined,
    meshesById: emptyMap,
    materialMetaById: emptyMap,
    clusterLod: {
      lastFrameMeta: {
        width,
        height,
        cameraViewProj: new Float32Array(16),
        deferredPath: true,
        requestedClusterLod: false,
        requestedVisibilityBuffer: false,
      },
      buildMaterialsLookup: () => emptyMap,
      controller: {
        currentMainPlan: undefined,
        hasAsset: () => false,
        getAsset: () => undefined,
        checkObjectAdmission: () => ({ eligible: false, reason: 'disabled' }),
      } as never,
      diagnostics: undefined,
    },
    visibilityBuffer: {
      diagnostics: { active: false } as never,
      currentPlan: undefined,
    },
  };
  return buildStandardRendererGeometryInventory(emptyOwner, {
    receiptIdentity: {
      frameId: receipt.frameId,
      deviceGeneration: receipt.deviceGeneration,
      graphGeneration: receipt.graphGeneration ?? 0,
      status: 'unavailable',
      reason,
    },
  });
}

export class ReceiptGeometryObservationStore {
  private activeDeviceGeneration = 1;
  private latestMeta:
    | {
        readonly frameId: number;
        readonly deviceGeneration: number;
        readonly graphGeneration: number;
        readonly width: number;
        readonly height: number;
        readonly world: World | undefined;
      }
    | undefined;
  private readonly frozenEntries = new Map<number, FrozenSubmittedGeometryFrame>();

  clear(): void {
    this.latestMeta = undefined;
    this.frozenEntries.clear();
  }

  invalidateForDeviceGeneration(nextDeviceGeneration: number): void {
    if (nextDeviceGeneration !== this.activeDeviceGeneration) {
      this.clear();
      this.activeDeviceGeneration = nextDeviceGeneration;
    }
  }

  captureSubmittedFrame(args: {
    readonly frameId: number;
    readonly deviceGeneration: number;
    readonly graphGeneration: number;
    readonly width: number;
    readonly height: number;
    readonly world: World | undefined;
    readonly ecsSource: EcsSceneSource;
    readonly renderer: KernelStandardSceneRenderer;
    readonly captureGpuCounters: boolean;
    readonly freezeSnapshot?: boolean | undefined;
    readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
  }): void {
    this.invalidateForDeviceGeneration(args.deviceGeneration);
    this.latestMeta = {
      frameId: args.frameId,
      deviceGeneration: args.deviceGeneration,
      graphGeneration: args.graphGeneration,
      width: args.width,
      height: args.height,
      world: args.world,
    };

    if (!args.captureGpuCounters && args.freezeSnapshot !== true) {
      return;
    }

    const { frozenOwner, provenanceByObjectId } = freezeRendererInventoryOwner(
      args.world,
      args.ecsSource,
      args.renderer,
    );
    const pendingClusterGpuReadback = args.captureGpuCounters
      ? args.renderer.readClusterLodGpuCounters()
      : undefined;

    this.frozenEntries.set(args.frameId, {
      frameId: args.frameId,
      deviceGeneration: args.deviceGeneration,
      graphGeneration: args.graphGeneration,
      width: args.width,
      height: args.height,
      frozenOwner,
      provenanceByObjectId,
      transientInFlightPeakBytes: args.transientInFlightPeakBytes,
      pendingClusterGpuReadback,
    });

    while (this.frozenEntries.size > MAX_RETAINED_GEOMETRY_RECEIPTS) {
      const oldestKey = this.frozenEntries.keys().next().value;
      if (oldestKey === undefined) break;
      this.frozenEntries.delete(oldestKey);
    }
  }

  async resolveObservationForReceipt(args: {
    readonly frameId: number;
    readonly deviceGeneration: number;
    readonly graphGeneration: number;
    readonly routingPixels: DecodedGeometryRoutingPixels;
  }): Promise<boolean> {
    if (args.deviceGeneration !== this.activeDeviceGeneration) return false;
    const entry = this.frozenEntries.get(args.frameId);
    if (entry === undefined || entry.graphGeneration !== args.graphGeneration) {
      return false;
    }
    const gpuSnap =
      entry.pendingClusterGpuReadback !== undefined
        ? await entry.pendingClusterGpuReadback
        : entry.clusterLodGpuReadback;
    entry.pendingClusterGpuReadback = undefined;
    if (
      args.deviceGeneration !== this.activeDeviceGeneration ||
      !this.frozenEntries.has(args.frameId)
    ) {
      return false;
    }
    entry.clusterLodGpuReadback = gpuSnap;
    entry.routingPixels = args.routingPixels;
    entry.cachedInventory = undefined;
    return true;
  }

  private buildFromFrozenEntry(
    frozen: FrozenSubmittedGeometryFrame,
    requested: ReceiptLookupKey,
    transientOverride?: SceneGeometryByteAmount,
    explicitRouting?: DecodedGeometryRoutingPixels,
    explicitGpu?: ClusterLodGpuReadbackSnapshot,
  ): SceneGeometryInventory {
    if (
      requested.graphGeneration !== undefined &&
      requested.graphGeneration !== frozen.graphGeneration
    ) {
      return buildUnavailableReceiptInventory(
        requested,
        frozen.width,
        frozen.height,
        'graph-generation-mismatch',
      );
    }
    const useCache = explicitRouting === undefined && explicitGpu === undefined;
    if (useCache && frozen.cachedInventory !== undefined) return frozen.cachedInventory;
    const inv = buildStandardRendererGeometryInventory(frozen.frozenOwner, {
      receiptIdentity: {
        frameId: frozen.frameId,
        deviceGeneration: frozen.deviceGeneration,
        graphGeneration: frozen.graphGeneration,
        status: 'matched',
      },
      transientInFlightPeakBytes: transientOverride ?? frozen.transientInFlightPeakBytes,
      routingPixels: explicitRouting ?? frozen.routingPixels,
      clusterLodGpuReadback: explicitGpu ?? frozen.clusterLodGpuReadback,
      resolveObjectProvenance: (id) => frozen.provenanceByObjectId.get(id),
    });
    if (useCache) frozen.cachedInventory = inv;
    return inv;
  }

  private queryExplicitReceipt(
    requested: ReceiptLookupKey,
    args: {
      readonly ecsSource: EcsSceneSource;
      readonly renderer: KernelStandardSceneRenderer;
      readonly fallbackWorld: World | undefined;
      readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
      readonly explicitRoutingPixels?: DecodedGeometryRoutingPixels | undefined;
      readonly explicitClusterLodGpuReadback?: ClusterLodGpuReadbackSnapshot | undefined;
    },
  ): SceneGeometryInventory {
    const defW = this.latestMeta?.width ?? 1;
    const defH = this.latestMeta?.height ?? 1;
    if (requested.deviceGeneration !== this.activeDeviceGeneration) {
      return buildUnavailableReceiptInventory(requested, defW, defH, 'device-generation-mismatch');
    }
    const frozen = this.frozenEntries.get(requested.frameId);
    if (frozen !== undefined) {
      return this.buildFromFrozenEntry(
        frozen,
        requested,
        args.transientInFlightPeakBytes,
        args.explicitRoutingPixels,
        args.explicitClusterLodGpuReadback,
      );
    }
    const m = this.latestMeta;
    const isLatest =
      m !== undefined &&
      requested.frameId === m.frameId &&
      (requested.graphGeneration === undefined || requested.graphGeneration === m.graphGeneration);
    if (!isLatest || m === undefined) {
      return buildUnavailableReceiptInventory(
        requested,
        defW,
        defH,
        'receipt-expired-or-untracked',
      );
    }
    return buildEcsSceneGeometryInventory({
      world: args.fallbackWorld ?? m.world,
      ecsSource: args.ecsSource,
      renderer: args.renderer,
      receiptIdentity: {
        frameId: m.frameId,
        deviceGeneration: m.deviceGeneration,
        graphGeneration: m.graphGeneration,
        status: 'matched',
      },
      transientInFlightPeakBytes: args.transientInFlightPeakBytes,
      routingPixels: args.explicitRoutingPixels,
      clusterLodGpuReadback: args.explicitClusterLodGpuReadback,
    });
  }

  queryInventory(args: {
    readonly ecsSource: EcsSceneSource;
    readonly renderer: KernelStandardSceneRenderer;
    readonly fallbackWorld: World | undefined;
    readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
    readonly receipt?: ReceiptLookupKey | undefined;
    readonly explicitRoutingPixels?: DecodedGeometryRoutingPixels | undefined;
    readonly explicitClusterLodGpuReadback?: ClusterLodGpuReadbackSnapshot | undefined;
  }): SceneGeometryInventory {
    if (args.receipt !== undefined) return this.queryExplicitReceipt(args.receipt, args);
    if (this.latestMeta !== undefined) {
      return this.queryExplicitReceipt(
        {
          frameId: this.latestMeta.frameId,
          deviceGeneration: this.latestMeta.deviceGeneration,
          graphGeneration: this.latestMeta.graphGeneration,
        },
        args,
      );
    }
    return buildEcsSceneGeometryInventory({
      world: args.fallbackWorld,
      ecsSource: args.ecsSource,
      renderer: args.renderer,
      transientInFlightPeakBytes: args.transientInFlightPeakBytes,
      routingPixels: args.explicitRoutingPixels,
      clusterLodGpuReadback: args.explicitClusterLodGpuReadback,
    });
  }
}
