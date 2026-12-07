// Focused helper controllers for `createKernelCompatRenderer` inspection, shadow lane
// attribution, instance/probe residency, and published mesh residency leases.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import {
  DynamicGeometryError,
  type FrameReceipt,
  Instances,
  inspectPointShadow,
  LightProbe,
  MeshFilter,
  MeshRenderer,
  type PointShadowInspection,
  type PreparedPublishedMeshResidency,
  type PublishedMeshPreparation,
  type PublishedMeshPreparationOptions,
  type PublishedMeshTransferReservation,
  SHADOW_ATLAS_DEFAULT_LAYERS,
  Skylight,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  type AssetHandle,
  err,
  type MaterialAsset,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { CompatProbeBlendSceneProjection } from './kernel-compat-probe-blend';

const DEFAULT_PUBLISHED_MESH_BUDGET_BYTES = 256 * 1024 * 1024;

export function buildCompatPointShadowInspection(pointShadows: number): PointShadowInspection {
  if (pointShadows <= 0) {
    return inspectPointShadow([], SHADOW_ATLAS_DEFAULT_LAYERS);
  }
  const capacity = SHADOW_ATLAS_DEFAULT_LAYERS;
  const admitted = Math.min(pointShadows, capacity);
  return Object.freeze({
    status: admitted < pointShadows ? ('over-budget' as const) : ('ready' as const),
    requested: pointShadows,
    admitted,
    shadowed: admitted,
    shadowAtlasOccupancy: admitted,
    shadowAtlasCapacity: capacity,
  });
}

export function appendCompatShadowPassNames(
  basePasses: readonly string[],
  directionalCascades: number,
  pointShadows: number,
): readonly string[] {
  if (directionalCascades <= 0 && pointShadows <= 0) return basePasses;
  const prefix: string[] = [];
  for (let i = 0; i < directionalCascades; i++) {
    prefix.push(`shadowCascade${i}`);
  }
  if (directionalCascades > 0) {
    prefix.push('directional-shadow-observation');
  }
  const admittedPoint = Math.min(pointShadows, SHADOW_ATLAS_DEFAULT_LAYERS);
  for (let layer = 0; layer < admittedPoint; layer++) {
    for (let face = 0; face < 6; face++) {
      prefix.push(`point-shadow-${layer}-${face}`);
    }
  }
  const out = [...prefix];
  for (const name of basePasses) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function isDirectShadowMaterial(asset: MaterialAsset | undefined): boolean {
  if (asset === undefined || !Array.isArray(asset.passes)) return false;
  for (const pass of asset.passes) {
    const tags = pass.renderState?.tags as { readonly LightMode?: string } | undefined;
    if (tags?.LightMode === 'ShadowCaster' && pass.renderState?.depthWriteEnabled === true) {
      return true;
    }
  }
  return false;
}

function readMaterialFromWorld(
  world: World,
  fallbackAssets: AssetRegistry,
  handle: AssetHandle,
): MaterialAsset | undefined {
  const worldAssets =
    (world as unknown as { readonly assets?: AssetRegistry }).assets ?? fallbackAssets;
  const snap = worldAssets.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const res = snap.value.read<MaterialAsset>(Number(handle));
    return res.ok && res.value.kind === 'material' ? res.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

export function countWorldShadowLaneSplit(
  world: World | undefined,
  fallbackAssets: AssetRegistry,
  fallbackObjectCount: number,
): { readonly total: number; readonly claimed: number; readonly residual: number } {
  if (world === undefined) {
    return { total: fallbackObjectCount, claimed: fallbackObjectCount, residual: 0 };
  }
  const qRes = world.query({ with: [MeshFilter], read: [MeshRenderer] });
  if (!qRes.ok) {
    return { total: fallbackObjectCount, claimed: fallbackObjectCount, residual: 0 };
  }
  let total = 0;
  let residual = 0;
  qRes.value.forEach((row) => {
    if (world.hasComponent(row.entity, Visibility)) {
      const vis = world.get(row.entity, Visibility);
      if (vis.ok && vis.value.state === VisibilityStateValue.hidden) return;
    }
    total += 1;
    const mr = row.get(MeshRenderer);
    const matHandle = mr.materials[0];
    if (matHandle === undefined) return;
    const mat = readMaterialFromWorld(world, fallbackAssets, matHandle);
    if (isDirectShadowMaterial(mat)) {
      residual += 1;
    }
  });
  if (total === 0 && fallbackObjectCount > 0) {
    return { total: fallbackObjectCount, claimed: fallbackObjectCount, residual: 0 };
  }
  return { total, claimed: Math.max(0, total - residual), residual };
}

function hashFloat32Sample(arr: Float32Array): number {
  let h = 2166136261 >>> 0;
  const step = Math.max(1, Math.floor(arr.length / 64));
  for (let i = 0; i < arr.length; i += step) {
    h ^= Math.fround(arr[i] ?? 0) * 1000;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h ^ arr.length) >>> 0;
}

function readEntityWorldPosition(
  world: World,
  entity: import('@forgeax/engine-ecs').EntityHandle,
): readonly [number, number, number] {
  if (world.hasComponent(entity, GlobalTransform)) {
    const gt = world.get(entity, GlobalTransform);
    if (gt.ok && gt.value.world.length >= 15) {
      return [gt.value.world[12] ?? 0, gt.value.world[13] ?? 0, gt.value.world[14] ?? 0];
    }
  }
  if (world.hasComponent(entity, Transform)) {
    const tr = world.get(entity, Transform);
    if (tr.ok) {
      return [tr.value.pos[0] ?? 0, tr.value.pos[1] ?? 0, tr.value.pos[2] ?? 0];
    }
  }
  return [0, 0, 0];
}

export interface CompatInstanceCollectionInspection {
  readonly count: number;
  readonly uploadedBytes: number;
}

export interface CompatSceneExtrasSnapshot {
  readonly instanceCollections: readonly CompatInstanceCollectionInspection[];
  readonly instanceUploadBytes: number;
  readonly instanceCapacity: number;
  readonly probeBlend: ReturnType<CompatProbeBlendSceneProjection['inspect']> | undefined;
}

export function createCompatInstanceAndProbeTracker() {
  const instanceHashes = new Map<number, number>();
  const probeProjection = new CompatProbeBlendSceneProjection();
  let lastSnapshot: CompatSceneExtrasSnapshot = {
    instanceCollections: Object.freeze([]),
    instanceUploadBytes: 0,
    instanceCapacity: 64,
    probeBlend: undefined,
  };

  return {
    afterDraw(world: World | undefined, objectCount: number): void {
      if (world === undefined) {
        lastSnapshot = {
          instanceCollections: Object.freeze([]),
          instanceUploadBytes: 0,
          instanceCapacity: Math.max(64, objectCount),
          probeBlend: undefined,
        };
        return;
      }
      const collections: CompatInstanceCollectionInspection[] = [];
      let uploadBytes = 0;
      let totalInstances = 0;
      const seenInstanceEntities = new Set<number>();
      const iq = world.query({ read: [Instances] });
      if (iq.ok) {
        iq.value.forEach((row) => {
          const key = Number(row.entity);
          seenInstanceEntities.add(key);
          const transforms = row.get(Instances).transforms;
          const count = Math.floor(transforms.length / 16);
          totalInstances += count;
          const hash = hashFloat32Sample(transforms);
          const prev = instanceHashes.get(key);
          const bytes = prev === hash ? 0 : transforms.byteLength;
          instanceHashes.set(key, hash);
          uploadBytes += bytes;
          collections.push(Object.freeze({ count, uploadedBytes: bytes }));
        });
      }
      for (const k of [...instanceHashes.keys()]) {
        if (!seenInstanceEntities.has(k)) instanceHashes.delete(k);
      }

      const probes: Array<{
        readonly identity: string;
        readonly position: readonly [number, number, number];
        readonly radius: number;
        readonly irradiance: ArrayLike<number>;
        readonly admitted: boolean;
      }> = [];
      const pq = world.query({ read: [LightProbe] });
      if (pq.ok) {
        pq.value.forEach((row) => {
          const lp = row.get(LightProbe);
          probes.push({
            identity: `probe:${Number(row.entity)}`,
            position: readEntityWorldPosition(world, row.entity),
            radius: lp.radius,
            irradiance: lp.irradiance,
            admitted: true,
          });
        });
      }

      let probeBlend: ReturnType<CompatProbeBlendSceneProjection['inspect']> | undefined;
      if (probes.length > 0 || probeProjection.hasLocalInputs()) {
        const objects: Array<{
          readonly objectKey: number;
          readonly generation: number;
          readonly position: readonly [number, number, number];
        }> = [];
        const mq = world.query({ with: [MeshFilter, MeshRenderer] });
        if (mq.ok) {
          let slot = 0;
          mq.value.forEach((row) => {
            slot += 1;
            objects.push({
              objectKey: slot,
              generation: 1,
              position: readEntityWorldPosition(world, row.entity),
            });
          });
        }
        let sky:
          | {
              readonly available: boolean;
              readonly identity?: string;
              readonly sourceKey?: string;
              readonly irradiance: readonly [number, number, number];
              readonly fallbackReason?: string;
            }
          | undefined;
        const sq = world.query({ read: [Skylight] });
        if (sq.ok) {
          sq.value.forEach((row) => {
            if (sky !== undefined) return;
            const s = row.get(Skylight);
            const intensity = Number.isFinite(s.intensity) ? s.intensity : 1;
            sky = {
              available: true,
              identity: `skylight:${Number(row.entity)}`,
              sourceKey: `skylight:${Number(row.entity)}`,
              irradiance: [
                (s.color[0] ?? 1) * intensity,
                (s.color[1] ?? 1) * intensity,
                (s.color[2] ?? 1) * intensity,
              ],
            };
          });
        }
        probeProjection.apply({
          objects,
          probes,
          sky: sky ?? {
            available: false,
            irradiance: [0, 0, 0],
            fallbackReason: 'no-skylight',
          },
        });
        probeBlend = probes.length > 0 ? probeProjection.inspect() : undefined;
      }

      lastSnapshot = {
        instanceCollections: Object.freeze(collections),
        instanceUploadBytes: uploadBytes,
        instanceCapacity: Math.max(64, objectCount, totalInstances),
        probeBlend,
      };
    },
    snapshot(): CompatSceneExtrasSnapshot {
      return lastSnapshot;
    },
    reset(): void {
      instanceHashes.clear();
      probeProjection.reset();
      lastSnapshot = {
        instanceCollections: Object.freeze([]),
        instanceUploadBytes: 0,
        instanceCapacity: 64,
        probeBlend: undefined,
      };
    },
  };
}

function estimatePublishedMeshBytes(mesh: MeshAsset): number {
  let bytes = 0;
  if ('vertices' in mesh && mesh.vertices !== undefined) {
    bytes += mesh.vertices.byteLength;
  }
  const attrs = (
    mesh as unknown as { readonly attributes?: Record<string, { readonly byteLength?: number }> }
  ).attributes;
  if (attrs !== undefined) {
    for (const attr of Object.values(attrs)) {
      if (typeof attr?.byteLength === 'number') bytes += attr.byteLength;
    }
  }
  if (mesh.indices !== undefined && typeof mesh.indices.byteLength === 'number') {
    bytes += mesh.indices.byteLength;
  }
  return Math.max(1, bytes);
}

interface StoredPublishedMeshRecord {
  readonly key: string;
  readonly meshHandle: number;
  readonly revision: number;
  readonly bytes: number;
  readonly mesh: MeshAsset;
  readonly deviceGeneration: number;
  readonly onRetired?: ((deviceGeneration: number) => void) | undefined;
  retiredNotified: boolean;
  released: boolean;
}

export function createCompatPublishedMeshResidencyStore(params: {
  readonly budgetBytes?: number | undefined;
  readonly getGeneration: () => number;
  readonly isAlive: () => boolean;
  readonly getLastPublishedReceipt: () => FrameReceipt | undefined;
}) {
  const budgetBytes = params.budgetBytes ?? DEFAULT_PUBLISHED_MESH_BUDGET_BYTES;
  let reservedBytes = 0;
  let preparedBytes = 0;
  const records = new Map<string, StoredPublishedMeshRecord>();
  const drawnByFrame = new Map<number, ReadonlyMap<number, number>>();

  return {
    resolveMesh(handle: number, revision: number): MeshAsset | undefined {
      const rec = records.get(`${handle}:${revision}`);
      return rec !== undefined && !rec.released ? rec.mesh : undefined;
    },
    retireSupersededHandleRevisions(handle: number, activeRevision: number): void {
      const gen = params.getGeneration();
      for (const rec of records.values()) {
        if (
          rec.meshHandle === handle &&
          rec.revision < activeRevision &&
          !rec.released &&
          !rec.retiredNotified
        ) {
          rec.retiredNotified = true;
          rec.onRetired?.(gen);
        }
      }
    },
    recordFrame(frameId: number, drawnEntityMeshes: ReadonlyMap<number, number>): void {
      if (records.size === 0) return;
      drawnByFrame.set(frameId, new Map(drawnEntityMeshes));
      while (drawnByFrame.size > 16) {
        const oldest = drawnByFrame.keys().next().value;
        if (oldest === undefined) break;
        drawnByFrame.delete(oldest);
      }
    },
    reservePublishedMeshTransfer(
      bytes: number,
    ): Result<PublishedMeshTransferReservation, DynamicGeometryError> {
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        return err(
          new DynamicGeometryError(
            'dynamic-geometry-invalid',
            'mesh transfer reservation is a non-negative byte count',
            'pass a valid byte count',
          ),
        );
      }
      const used = reservedBytes + preparedBytes;
      if (used + bytes > budgetBytes) {
        return err(
          new DynamicGeometryError(
            'dynamic-geometry-budget-exceeded',
            'mesh transfer fits within dynamic geometry budget',
            'release existing meshes before reserving more bytes',
            {
              reason: 'mesh-bytes',
              used,
              requested: bytes,
              limit: budgetBytes,
              actual: used + bytes,
            },
          ),
        );
      }
      reservedBytes += bytes;
      let released = false;
      return ok({
        bytes,
        release() {
          if (released) return;
          released = true;
          reservedBytes = Math.max(0, reservedBytes - bytes);
        },
      });
    },
    async preparePublishedMeshResidency(
      input: PublishedMeshPreparation,
      _ownership?: 'received' | 'shared',
      options?: PublishedMeshPreparationOptions,
    ): Promise<Result<PreparedPublishedMeshResidency, DynamicGeometryError>> {
      if (!params.isAlive() || options?.signal?.aborted) {
        options?.reservation?.release();
        return err(
          new DynamicGeometryError(
            'dynamic-geometry-gpu-not-ready',
            'mesh preparation targets an active renderer session',
            'retry on the active session',
          ),
        );
      }
      options?.reservation?.release();
      const mesh = input.mesh as MeshAsset;
      const bytes = estimatePublishedMeshBytes(mesh);
      const generation = params.getGeneration();
      const key = `${input.meshHandle}:${input.revision}`;
      const record: StoredPublishedMeshRecord = {
        key,
        meshHandle: input.meshHandle,
        revision: input.revision,
        bytes,
        mesh,
        deviceGeneration: generation,
        onRetired: options?.onRetired,
        retiredNotified: false,
        released: false,
      };
      preparedBytes += bytes;
      records.set(key, record);
      let consumed = false;
      const isCurrent = () =>
        params.isAlive() && !record.released && params.getGeneration() === generation;
      return ok({
        source: input.source,
        epoch: input.epoch,
        meshHandle: input.meshHandle,
        revision: input.revision,
        deviceGeneration: generation,
        isCurrent,
        async release(evict = true) {
          if (!record.released) {
            record.released = true;
            preparedBytes = Math.max(0, preparedBytes - record.bytes);
            if (evict && records.get(key) === record) {
              records.delete(key);
            }
          }
        },
        consumeRecordStage(frame: FrameReceipt, entity: number) {
          if (consumed || !isCurrent() || frame.deviceGeneration !== generation) return undefined;
          const drawn = drawnByFrame.get(frame.frameId);
          if (drawn?.get(entity) !== record.meshHandle) return undefined;
          consumed = true;
          return 'cpu';
        },
        recordStageLane(frame: FrameReceipt, entity: number) {
          if (!isCurrent()) {
            return err(
              new DynamicGeometryError(
                'dynamic-geometry-gpu-not-ready',
                'published mesh residency is current',
                're-prepare on the active session',
              ),
            );
          }
          if (frame !== params.getLastPublishedReceipt()) {
            return err(
              new DynamicGeometryError(
                'dynamic-geometry-invalid',
                'receipt matches the latest published submission',
                'query recordStageLane on the active published receipt',
              ),
            );
          }
          const drawn = drawnByFrame.get(frame.frameId);
          if (drawn === undefined || !drawn.has(entity)) {
            return err(
              new DynamicGeometryError(
                'dynamic-geometry-invalid',
                'entity was submitted in the published frame',
                'verify entity is in the published scene',
              ),
            );
          }
          return ok(drawn.get(entity) === record.meshHandle ? ('cpu' as const) : undefined);
        },
      } as unknown as PreparedPublishedMeshResidency);
    },
    reset(): void {
      reservedBytes = 0;
      preparedBytes = 0;
      for (const rec of records.values()) rec.released = true;
      records.clear();
      drawnByFrame.clear();
    },
  };
}
