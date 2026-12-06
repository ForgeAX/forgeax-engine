// Automatic ECS `MorphWeights` + `MeshAsset.morphTargets` -> `KernelSceneSource` mesh sync.
// Evaluates CPU morph target blending only when an entity's mesh revision or `MorphWeights`
// change, uploads a per-entity morphed mesh (preserving skinning attributes and recomputing
// bounds), and signals `EcsSceneSource` to re-upsert affected entities.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { meshAttributeWindow } from '@forgeax/engine-geometry';
import type { KernelResourceKey } from '@forgeax/engine-render-kernel';
import { MorphWeights } from '@forgeax/engine-scene';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import type { EcsAssetSync } from './ecs-asset-sync';

type MeshAttrKey = Parameters<typeof meshAttributeWindow>[1];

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

interface MorphedEntityRecord {
  meshHandleKey: number;
  meshRevision: number;
  weights: Float32Array;
  morphKey: string;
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

function copyFloatChannel(mesh: MeshAsset, key: MeshAttrKey): Float32Array | undefined {
  const win = meshAttributeWindow(mesh, key);
  if (win === undefined || win.count <= 0) return undefined;
  const out = new Float32Array(win.count * win.components);
  for (let i = 0; i < win.count; i++) {
    const src = win.offset + i * win.stride;
    const dst = i * win.components;
    for (let c = 0; c < win.components; c++) {
      out[dst + c] = Number(win.data[src + c] ?? 0);
    }
  }
  return out;
}

function copyUint16Channel(mesh: MeshAsset, key: MeshAttrKey): Uint16Array | undefined {
  const win = meshAttributeWindow(mesh, key);
  if (win === undefined || win.count <= 0) return undefined;
  const out = new Uint16Array(win.count * win.components);
  for (let i = 0; i < win.count; i++) {
    const src = win.offset + i * win.stride;
    const dst = i * win.components;
    for (let c = 0; c < win.components; c++) {
      out[dst + c] = Number(win.data[src + c] ?? 0);
    }
  }
  return out;
}

function weightsEqual(a: Float32Array, b: ArrayLike<number>, count: number): boolean {
  if (a.length !== count) return false;
  for (let i = 0; i < count; i++) {
    if (a[i] !== Number(b[i] ?? 0)) return false;
  }
  return true;
}

function hasNonZeroWeight(weights: ArrayLike<number>, count: number): boolean {
  for (let i = 0; i < count; i++) {
    const w = Number(weights[i] ?? 0);
    if (Number.isFinite(w) && w !== 0) return true;
  }
  return false;
}

function applyMorphChannel(
  base: Float32Array,
  targets: NonNullable<MeshAsset['morphTargets']>,
  weights: ArrayLike<number>,
  count: number,
  channel: 'position' | 'normal' | 'tangent',
): void {
  const stride = channel === 'tangent' ? 4 : 3;
  for (let t = 0; t < count; t++) {
    const w = Number(weights[t] ?? 0);
    if (!Number.isFinite(w) || w === 0) continue;
    const delta = targets[t]?.[channel];
    if (delta === undefined) continue;
    const len = Math.min(base.length, delta.length);
    if (channel === 'tangent') {
      for (let i = 0; i + 3 < len; i += stride) {
        base[i] = (base[i] ?? 0) + w * (delta[i] ?? 0);
        base[i + 1] = (base[i + 1] ?? 0) + w * (delta[i + 1] ?? 0);
        base[i + 2] = (base[i + 2] ?? 0) + w * (delta[i + 2] ?? 0);
      }
    } else {
      for (let i = 0; i < len; i++) {
        base[i] = (base[i] ?? 0) + w * (delta[i] ?? 0);
      }
    }
  }
}

function computePositionAabb(positions: Float32Array): Float32Array {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const x = positions[i] ?? 0;
    const y = positions[i + 1] ?? 0;
    const z = positions[i + 2] ?? 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return new Float32Array([-1, -1, -1, 1, 1, 1]);
  return new Float32Array([minX, minY, minZ, maxX, maxY, maxZ]);
}

function buildMorphedMeshAsset(
  base: MeshAsset,
  weights: ArrayLike<number>,
  targetCount: number,
): MeshAsset | undefined {
  const targets = base.morphTargets;
  if (targets === undefined || targets.length === 0) return undefined;
  const position = copyFloatChannel(base, 'position');
  if (position === undefined) return undefined;
  applyMorphChannel(position, targets, weights, targetCount, 'position');

  const normal = copyFloatChannel(base, 'normal');
  if (normal !== undefined) {
    applyMorphChannel(normal, targets, weights, targetCount, 'normal');
  }
  const tangent = copyFloatChannel(base, 'tangent');
  if (tangent !== undefined) {
    applyMorphChannel(tangent, targets, weights, targetCount, 'tangent');
  }
  const uv = copyFloatChannel(base, 'uv');
  const color = copyFloatChannel(base, 'color');
  const skinIndex = copyUint16Channel(base, 'skinIndex');
  const skinWeight = copyFloatChannel(base, 'skinWeight');

  return {
    ...base,
    attributeStorage: undefined,
    vertices: new Float32Array(0),
    aabb: computePositionAabb(position),
    attributes: {
      position,
      ...(normal === undefined ? {} : { normal }),
      ...(tangent === undefined ? {} : { tangent }),
      ...(uv === undefined ? {} : { uv }),
      ...(color === undefined ? {} : { color }),
      ...(skinIndex === undefined ? {} : { skinIndex }),
      ...(skinWeight === undefined ? {} : { skinWeight }),
    },
  };
}

/**
 * Synchronizes ECS `MorphWeights` entities' deformed meshes into `EcsAssetSync`.
 */
export class EcsMorphSync {
  private readonly active = new Map<EntityHandle, MorphedEntityRecord>();
  private readonly seenThisFrame = new Set<EntityHandle>();

  getMorphedMeshKey(entity: EntityHandle): KernelResourceKey | undefined {
    return this.active.get(entity)?.morphKey;
  }

  /**
   * Evaluates morphed meshes for entities with `MorphWeights`.
   * Returns entities whose effective mesh changed this frame (morphed, updated, or restored to base).
   */
  sync(world: World, assetSync: EcsAssetSync): ReadonlySet<EntityHandle> | undefined {
    const q = world.query({ read: [MorphWeights, MeshFilter, MeshRenderer] });
    if (!q.ok) return undefined;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return undefined;

    this.seenThisFrame.clear();
    let changed: Set<EntityHandle> | undefined;
    const markChanged = (entity: EntityHandle) => {
      changed ??= new Set<EntityHandle>();
      changed.add(entity);
    };

    q.value.forEach((row) => {
      const entity = row.entity;
      const morph = row.get(MorphWeights);
      const meshHandle = row.get(MeshFilter).assetHandle;
      const meshHandleKey = Number(meshHandle);
      if (meshHandleKey <= 0 || morph.weights.length === 0) return;

      const revRes = registry.revision(meshHandle);
      if (!revRes.ok) return;
      const rev = revRes.value;
      const prev = this.active.get(entity);
      const wLen = morph.weights.length;

      if (!hasNonZeroWeight(morph.weights, wLen)) {
        if (prev !== undefined) {
          assetSync.removeSyntheticMesh(prev.morphKey);
          this.active.delete(entity);
          markChanged(entity);
        }
        return;
      }

      this.seenThisFrame.add(entity);
      if (
        prev !== undefined &&
        prev.meshHandleKey === meshHandleKey &&
        prev.meshRevision === rev &&
        weightsEqual(prev.weights, morph.weights, wLen)
      ) {
        return;
      }

      const baseMesh = readMeshAsset(registry, meshHandle);
      const targetCount = Math.min(wLen, baseMesh?.morphTargets?.length ?? 0);
      if (baseMesh === undefined || targetCount <= 0) {
        if (prev !== undefined) {
          assetSync.removeSyntheticMesh(prev.morphKey);
          this.active.delete(entity);
          markChanged(entity);
        }
        return;
      }

      const morphed = buildMorphedMeshAsset(baseMesh, morph.weights, targetCount);
      if (morphed === undefined) return;

      const morphKey = `ecs.morph:${Number(entity)}`;
      if (!assetSync.replaceSyntheticMesh(morphKey, morphed)) return;

      const copiedWeights = new Float32Array(wLen);
      for (let i = 0; i < wLen; i++) copiedWeights[i] = Number(morph.weights[i] ?? 0);
      this.active.set(entity, {
        meshHandleKey,
        meshRevision: rev,
        weights: copiedWeights,
        morphKey,
      });
      markChanged(entity);
    });

    for (const [entity, rec] of this.active) {
      if (!this.seenThisFrame.has(entity)) {
        assetSync.removeSyntheticMesh(rec.morphKey);
        this.active.delete(entity);
        markChanged(entity);
      }
    }

    return changed;
  }

  clear(assetSync?: EcsAssetSync): void {
    if (assetSync !== undefined) {
      for (const rec of this.active.values()) {
        assetSync.removeSyntheticMesh(rec.morphKey);
      }
    }
    this.active.clear();
    this.seenThisFrame.clear();
  }
}
