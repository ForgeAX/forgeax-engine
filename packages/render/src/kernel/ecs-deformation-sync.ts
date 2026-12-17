// Automatic ECS `Cloth` / `Flesh` control pose -> `KernelSceneSource` mesh sync.
// Each posed entity owns one dynamic mesh that shares the display mesh's indices and
// submeshes. A changed pose is evaluated on the CPU into retained storage and written into
// the existing GPU vertex buffer in place, so every pass that draws the mesh (main, shadows,
// surface data, ray tracing refit) sees the same deformed stream.

import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  createDeformationEvaluator,
  type DeformationEvaluator,
  deformationMeshSignature,
} from '@forgeax/engine-geometry';
import type { KernelResourceKey } from '@forgeax/engine-render-kernel';
import { Cloth, Flesh } from '@forgeax/engine-scene';
import type { AssetHandle, ClothAsset, FleshAsset, MeshAsset } from '@forgeax/engine-types';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import type { DeformationInspection, DeformationRejection } from '../inspection-types';
import { getReceivedAssetTableForOwner } from '../publication/received-asset-table';
import type { EcsAssetSync } from './ecs-asset-sync';

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

interface DeformedRecord {
  readonly key: KernelResourceKey;
  readonly kind: 'cloth' | 'flesh';
  readonly bindingHandle: number;
  readonly bindingRevision: number;
  readonly meshHandle: number;
  readonly meshRevision: number;
  readonly evaluator: DeformationEvaluator;
  readonly packedColorSlots?: Float32Array | undefined;
  readonly pose: Float32Array;
  /** Culling box last handed to the scene, padded so small motion does not re-upsert. */
  readonly published: Float32Array;
  poseRevision: number;
  sequence: number;
}

interface RejectedRecord {
  readonly bindingHandle: number;
  readonly bindingRevision: number;
  readonly meshHandle: number;
  readonly meshRevision: number;
  readonly reason: DeformationRejection;
}

const BOUNDS_PADDING = 0.25;

/** Whether a record was made from exactly these asset handles and revisions. */
function sameSources(
  record: Omit<RejectedRecord, 'reason'>,
  bindingHandle: number,
  bindingRevision: number,
  meshHandle: number,
  meshRevision: number,
): boolean {
  return (
    record.bindingHandle === bindingHandle &&
    record.bindingRevision === bindingRevision &&
    record.meshHandle === meshHandle &&
    record.meshRevision === meshRevision
  );
}

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as { readonly assets?: unknown }).assets;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  const reg = candidate as Partial<AssetRegistryLike>;
  if (typeof reg.revision !== 'function' || typeof reg.snapshot !== 'function') return undefined;
  return reg as AssetRegistryLike;
}

function readAsset<T extends { readonly kind: string }>(
  registry: AssetRegistryLike,
  handle: number,
  kind: T['kind'],
): T | undefined {
  const snap = registry.snapshot(handle as AssetHandle);
  if (!snap.ok) return undefined;
  try {
    const res = snap.value.read<T>(handle);
    return res.ok && res.value.kind === kind ? res.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

function writePaddedBounds(out: Float32Array, bounds: ArrayLike<number>): void {
  for (let axis = 0; axis < 3; axis++) {
    const lo = bounds[axis] ?? 0;
    const hi = bounds[axis + 3] ?? 0;
    const pad = Math.max((hi - lo) * BOUNDS_PADDING, 1e-3);
    out[axis] = lo - pad;
    out[axis + 3] = hi + pad;
  }
}

function applyPackedColorSlots(vertices: Float32Array, packedColorSlots: Float32Array): void {
  const vertexCount = packedColorSlots.length >>> 2;
  for (let i = 0; i < vertexCount; i++) {
    const src = i * 4;
    const dst = i * 12 + 8;
    vertices[dst] = packedColorSlots[src] ?? 1;
    vertices[dst + 1] = packedColorSlots[src + 1] ?? 1;
    vertices[dst + 2] = packedColorSlots[src + 2] ?? 1;
    vertices[dst + 3] = packedColorSlots[src + 3] ?? 4;
  }
}

function escapes(published: ArrayLike<number>, bounds: ArrayLike<number>): boolean {
  for (let axis = 0; axis < 3; axis++) {
    if ((bounds[axis] ?? 0) < (published[axis] ?? 0)) return true;
    if ((bounds[axis + 3] ?? 0) > (published[axis + 3] ?? 0)) return true;
  }
  return false;
}

/**
 * Synchronizes `Cloth` / `Flesh` control poses into per-entity dynamic meshes.
 */
export class EcsDeformationSync {
  private readonly active = new Map<EntityHandle, DeformedRecord>();

  get activeCount(): number {
    return this.active.size + this.rejected.size;
  }
  private readonly rejected = new Map<EntityHandle, RejectedRecord>();
  private readonly seenThisFrame = new Set<EntityHandle>();
  private readonly changed = new Set<EntityHandle>();
  private uploads = 0;

  getDeformedMeshKey(entity: EntityHandle): KernelResourceKey | undefined {
    return this.active.get(entity)?.key;
  }

  /** Reason the entity is not drawn from its pose, if it was rejected. */
  rejectionOf(entity: EntityHandle): DeformationRejection | undefined {
    return this.rejected.get(entity)?.reason;
  }

  /** Display vertices of a posed entity in the kernel layout, for inspection and tests. */
  verticesOf(entity: EntityHandle): Float32Array | undefined {
    return this.active.get(entity)?.evaluator.vertices;
  }

  /** Detached facts for renderer inspection; undefined when no cloth or flesh entity has been seen. */
  inspect(): DeformationInspection | undefined {
    if (this.active.size === 0 && this.rejected.size === 0 && this.uploads === 0) return undefined;
    return {
      posed: this.active.size,
      uploads: this.uploads,
      rejected: Array.from(this.rejected, ([entity, rec]) => ({
        entity: Number(entity),
        reason: rec.reason,
      })),
    };
  }

  /**
   * Evaluate changed poses. Returns entities whose effective mesh key or culling bounds changed
   * and therefore need a scene upsert; a pose that stays inside its published bounds returns none.
   */
  sync(world: World, assetSync: EcsAssetSync): ReadonlySet<EntityHandle> | undefined {
    const hasCloth = world.components.resolve(Cloth.name) !== undefined;
    const hasFlesh = world.components.resolve(Flesh.name) !== undefined;
    if (!hasCloth && !hasFlesh) {
      if (this.active.size === 0 && this.rejected.size === 0) return undefined;
    }
    const registry = getWorldAssetRegistry(world);
    this.seenThisFrame.clear();
    this.changed.clear();
    if (registry !== undefined) {
      if (hasCloth) this.syncKind(world, registry, assetSync, 'cloth', hasFlesh);
      if (hasFlesh) this.syncKind(world, registry, assetSync, 'flesh', hasCloth);
    }
    for (const [entity, rec] of this.active) {
      if (this.seenThisFrame.has(entity)) continue;
      assetSync.removeSyntheticMesh(rec.key);
      this.active.delete(entity);
      this.changed.add(entity);
    }
    for (const entity of this.rejected.keys()) {
      if (!this.seenThisFrame.has(entity)) this.rejected.delete(entity);
    }
    return this.changed.size > 0 ? this.changed : undefined;
  }

  private syncKind(
    world: World,
    registry: AssetRegistryLike,
    assetSync: EcsAssetSync,
    kind: 'cloth' | 'flesh',
    otherRegistered: boolean,
  ): void {
    const component = kind === 'cloth' ? Cloth : Flesh;
    const other = kind === 'cloth' ? Flesh : Cloth;
    const q = world.query({ with: [component, MeshFilter, MeshRenderer] });
    if (!q.ok) return;
    const spans = q.value.spans();
    if (!spans.ok) return;
    const read = world[worldRead];
    const exclusive = otherRegistered ? other : undefined;
    const received = getReceivedAssetTableForOwner(registry as unknown as object);
    for (const span of spans.value) {
      for (let row = 0; row < span.length; row++) {
        const entity = span.entities[row] as EntityHandle;
        this.seenThisFrame.add(entity);
        const bindingHandle = read.getFieldValue(entity, component, 'asset') ?? 0;
        const meshHandle = read.getFieldValue(entity, MeshFilter, 'assetHandle') ?? 0;
        const bindingRev = registry.revision(bindingHandle as AssetHandle);
        const meshRev = registry.revision(meshHandle as AssetHandle);
        const bindingRevision = bindingRev.ok
          ? (received?.sourceRevisionOf(bindingHandle) ?? bindingRev.value)
          : -1;
        const meshRevision = meshRev.ok ? meshRev.value : -1;
        const rec = this.recordFor(
          world,
          registry,
          assetSync,
          entity,
          kind,
          exclusive,
          bindingHandle,
          bindingRevision,
          meshHandle,
          meshRevision,
        );
        if (rec !== undefined) this.publishPose(world, assetSync, entity, component, rec);
      }
    }
  }

  /**
   * The entity's live record for these sources: the current one when they are unchanged, a new
   * one when they changed, or none when they are rejected.
   */
  private recordFor(
    world: World,
    registry: AssetRegistryLike,
    assetSync: EcsAssetSync,
    entity: EntityHandle,
    kind: 'cloth' | 'flesh',
    exclusive: Component | undefined,
    bindingHandle: number,
    bindingRevision: number,
    meshHandle: number,
    meshRevision: number,
  ): DeformedRecord | undefined {
    const current = this.active.get(entity);
    if (current !== undefined) {
      if (
        current.kind === kind &&
        sameSources(current, bindingHandle, bindingRevision, meshHandle, meshRevision)
      )
        return current;
      assetSync.removeSyntheticMesh(current.key);
      this.active.delete(entity);
      this.changed.add(entity);
    }
    const prior = this.rejected.get(entity);
    if (
      prior !== undefined &&
      sameSources(prior, bindingHandle, bindingRevision, meshHandle, meshRevision)
    )
      return undefined;
    const created =
      exclusive !== undefined && world.hasComponent(entity, exclusive)
        ? ('cloth-and-flesh-on-one-entity' as const)
        : this.create(
            registry,
            assetSync,
            entity,
            kind,
            bindingHandle,
            bindingRevision,
            meshHandle,
            meshRevision,
          );
    if (typeof created === 'string') {
      this.rejected.set(entity, {
        bindingHandle,
        bindingRevision,
        meshHandle,
        meshRevision,
        reason: created,
      });
      return undefined;
    }
    this.rejected.delete(entity);
    this.active.set(entity, created);
    this.changed.add(entity);
    return created;
  }

  /** Evaluates and uploads the entity's pose when its pose row has changed. */
  private publishPose(
    world: World,
    assetSync: EcsAssetSync,
    entity: EntityHandle,
    component: Component,
    rec: DeformedRecord,
  ): void {
    const read = world[worldRead];
    const poseRevision = read.getFieldValue(entity, component, 'poseRevision') ?? 0;
    const sequence = read.getFieldValue(entity, component, 'sequence') ?? 0;
    if (rec.poseRevision === poseRevision && rec.sequence === sequence) return;
    rec.poseRevision = poseRevision;
    rec.sequence = sequence;
    // A pose published for another asset revision is stale: keep the last valid pose.
    if (poseRevision !== rec.bindingRevision) return;
    if (read.copyArray(entity, component, 'positions', rec.pose) !== rec.pose.length) return;
    if (!rec.evaluator.evaluate(rec.pose)) return;
    if (rec.packedColorSlots !== undefined) {
      applyPackedColorSlots(rec.evaluator.vertices, rec.packedColorSlots);
    }
    const bounds = rec.evaluator.bounds;
    const outside = escapes(rec.published, bounds);
    if (outside) writePaddedBounds(rec.published, bounds);
    if (assetSync.updateDynamicMeshVertices(rec.key, rec.evaluator.vertices, rec.published)) {
      this.uploads += 1;
      if (outside) this.changed.add(entity);
    }
  }

  private create(
    registry: AssetRegistryLike,
    assetSync: EcsAssetSync,
    entity: EntityHandle,
    kind: 'cloth' | 'flesh',
    bindingHandle: number,
    bindingRevision: number,
    meshHandle: number,
    meshRevision: number,
  ): DeformedRecord | DeformationRejection {
    if (bindingRevision < 0) return 'binding-asset-unavailable';
    if (meshRevision < 0) return 'display-mesh-unavailable';
    const binding = readAsset<ClothAsset | FleshAsset>(registry, bindingHandle, kind);
    if (binding === undefined) return 'binding-asset-unavailable';
    const mesh = readAsset<MeshAsset>(registry, meshHandle, 'mesh');
    if (mesh === undefined) return 'display-mesh-unavailable';
    if (deformationMeshSignature(mesh) !== binding.meshSignature) return 'display-mesh-mismatch';
    if (!mesh.attributes.normal || !mesh.attributes.tangent || !mesh.attributes.uv)
      return 'display-mesh-layout-unsupported';
    const packed:
      | { readonly restVertices: Float32Array; readonly packedColorSlots?: Float32Array }
      | undefined =
      typeof assetSync.packDeformableMeshVertices === 'function'
        ? assetSync.packDeformableMeshVertices(mesh)
        : (() => {
            const legacy = assetSync.packStaticMeshVertices(mesh);
            return legacy === undefined ? undefined : { restVertices: legacy };
          })();
    if (packed === undefined) return 'display-mesh-layout-unsupported';
    const evaluator = createDeformationEvaluator(binding, packed.restVertices);
    if (evaluator === undefined) return 'display-mesh-mismatch';
    if (packed.packedColorSlots !== undefined) {
      applyPackedColorSlots(evaluator.vertices, packed.packedColorSlots);
    }
    const key = `ecs.deform:${Number(entity)}`;
    const published = new Float32Array(6);
    writePaddedBounds(published, evaluator.bounds);
    if (!assetSync.replaceDynamicMesh(key, mesh, evaluator.vertices, published))
      return 'mesh-upload-failed';
    return {
      key,
      kind,
      bindingHandle,
      bindingRevision,
      meshHandle,
      meshRevision,
      evaluator,
      packedColorSlots: packed.packedColorSlots,
      pose: new Float32Array(evaluator.nodeCount * 3),
      published,
      // Force the first comparison to read the current pose row.
      poseRevision: -1,
      sequence: -1,
    };
  }

  clear(assetSync?: EcsAssetSync): void {
    if (assetSync !== undefined) {
      for (const rec of this.active.values()) assetSync.removeSyntheticMesh(rec.key);
    }
    this.active.clear();
    this.rejected.clear();
    this.seenThisFrame.clear();
    this.changed.clear();
  }
}
