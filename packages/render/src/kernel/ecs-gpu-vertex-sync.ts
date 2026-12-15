// Consumer binding for `GpuMeshVertexSource`, `Cloth`, and `Flesh` GPU-produced vertex buffers.
// Allocates one per-entity synthetic mesh sharing the MeshAsset's indices/submeshes and overrides
// its slot-0 GPU vertex buffer via `KernelSceneSource.setMeshExternalVertexBuffer`, so opaque,
// transparent, GBuffer, depth, shadow, and Hit Proxy draws all consume the live deformed vertices
// with zero per-frame CPU vertex copies or scene-delta churn.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { BufferId, KernelResourceKey, KernelSceneSource } from '@forgeax/engine-render-kernel';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { GpuMeshVertexSource } from '../components/gpu-mesh-vertex-source';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import {
  CLOTH_FEATURE,
  Cloth,
  deformationResource,
  FLESH_FEATURE,
  Flesh,
} from '../deformation/component';
import type { EcsAssetSync } from './ecs-asset-sync';

export type GpuVertexBufferResolver = (feature: string, resource: string) => BufferId | undefined;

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

interface ActiveGpuVertexRecord {
  meshHandleKey: number;
  meshRevision: number;
  bufferId: BufferId;
  readonly syntheticKey: string;
}

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as { readonly assets?: unknown }).assets;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  const reg = candidate as Partial<AssetRegistryLike>;
  if (typeof reg.revision !== 'function' || typeof reg.snapshot !== 'function') {
    return undefined;
  }
  return reg as AssetRegistryLike;
}

function readMeshAsset(registry: AssetRegistryLike, handle: AssetHandle): MeshAsset | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<MeshAsset>(Number(handle));
    return readRes.ok && readRes.value.kind === 'mesh' ? readRes.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

export class EcsGpuVertexSync {
  private readonly active = new Map<EntityHandle, ActiveGpuVertexRecord>();

  get activeCount(): number {
    return this.active.size;
  }
  private readonly seenThisFrame = new Set<EntityHandle>();
  private resolver: GpuVertexBufferResolver | undefined;

  setResolver(resolver: GpuVertexBufferResolver | undefined): void {
    this.resolver = resolver;
  }

  getMeshKey(entity: EntityHandle): KernelResourceKey | undefined {
    return this.active.get(entity)?.syntheticKey;
  }

  hasActiveSource(entity: EntityHandle): boolean {
    return this.active.has(entity);
  }

  /**
   * Synchronizes entities with `GpuMeshVertexSource`, `Cloth`, or `Flesh` to their live feature
   * output `BufferId`. Returns entities whose effective mesh key changed this frame.
   */
  sync(
    world: World,
    source: KernelSceneSource,
    assetSync: EcsAssetSync,
  ): ReadonlySet<EntityHandle> | undefined {
    const resolver = this.resolver;
    const registry = getWorldAssetRegistry(world);
    this.seenThisFrame.clear();
    let changed: Set<EntityHandle> | undefined;
    const markChanged = (entity: EntityHandle) => {
      changed ??= new Set<EntityHandle>();
      changed.add(entity);
    };

    const visitEntity = (
      entity: EntityHandle,
      meshHandle: AssetHandle,
      feature: string,
      resource: string,
    ): void => {
      if (resolver === undefined || registry === undefined) return;
      const meshHandleKey = Number(meshHandle);
      if (meshHandleKey <= 0) return;
      const bufferId = resolver(feature, resource);
      if (bufferId === undefined) return;
      const revRes = registry.revision(meshHandle);
      if (!revRes.ok) return;
      const rev = revRes.value;
      this.seenThisFrame.add(entity);

      const prev = this.active.get(entity);
      if (prev !== undefined && prev.meshHandleKey === meshHandleKey && prev.meshRevision === rev) {
        if (prev.bufferId !== bufferId) {
          source.setMeshExternalVertexBuffer(prev.syntheticKey, bufferId);
          prev.bufferId = bufferId;
        }
        return;
      }

      const baseMesh = readMeshAsset(registry, meshHandle);
      if (baseMesh === undefined) return;
      const syntheticKey = `ecs.gpu-vb:${Number(entity)}`;
      if (!assetSync.replaceSyntheticMesh(syntheticKey, baseMesh)) return;
      source.setMeshExternalVertexBuffer(syntheticKey, bufferId);
      this.active.set(entity, {
        meshHandleKey,
        meshRevision: rev,
        bufferId,
        syntheticKey,
      });
      markChanged(entity);
    };

    if (resolver !== undefined && registry !== undefined) {
      if (world.components.resolve(GpuMeshVertexSource.name)) {
        const q = world.query({ read: [GpuMeshVertexSource, MeshFilter, MeshRenderer] });
        if (q.ok) {
          q.value.forEach((row) => {
            const src = row.get(GpuMeshVertexSource);
            visitEntity(row.entity, row.get(MeshFilter).assetHandle, src.feature, src.resource);
          });
        }
      }
      if (world.components.resolve(Cloth.name)) {
        const q = world.query({ read: [Cloth, MeshFilter, MeshRenderer] });
        if (q.ok) {
          q.value.forEach((row) => {
            if (this.seenThisFrame.has(row.entity)) return;
            visitEntity(
              row.entity,
              row.get(MeshFilter).assetHandle,
              CLOTH_FEATURE,
              deformationResource(world.identity, row.entity),
            );
          });
        }
      }
      if (world.components.resolve(Flesh.name)) {
        const q = world.query({ read: [Flesh, MeshFilter, MeshRenderer] });
        if (q.ok) {
          q.value.forEach((row) => {
            if (this.seenThisFrame.has(row.entity)) return;
            visitEntity(
              row.entity,
              row.get(MeshFilter).assetHandle,
              FLESH_FEATURE,
              deformationResource(world.identity, row.entity),
            );
          });
        }
      }
    }

    for (const [entity, rec] of this.active) {
      if (!this.seenThisFrame.has(entity)) {
        source.setMeshExternalVertexBuffer(rec.syntheticKey, undefined);
        assetSync.removeSyntheticMesh(rec.syntheticKey);
        this.active.delete(entity);
        markChanged(entity);
      }
    }

    return changed;
  }

  clear(source?: KernelSceneSource, assetSync?: EcsAssetSync): void {
    if (assetSync !== undefined) {
      for (const rec of this.active.values()) {
        source?.setMeshExternalVertexBuffer(rec.syntheticKey, undefined);
        assetSync.removeSyntheticMesh(rec.syntheticKey);
      }
    }
    this.active.clear();
    this.seenThisFrame.clear();
  }
}
