// Automatic ECS `Skin` component + `SkeletonAsset` -> `KernelSceneSource` joint palette sync.
// Reads joint entities' propagated `GlobalTransform`/`Transform`, multiplies by the cached
// `SkeletonAsset.inverseBindMatrices` into reusable per-entity Float32Arrays, and publishes
// the joint palette via `source.setSkinPalette(entity, palette, jointCount)`.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { Skin } from '@forgeax/engine-skinning';
import type { AssetHandle, SkeletonAsset } from '@forgeax/engine-types';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { writePoseMatrixAt } from './ecs-extract';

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

interface CachedSkeleton {
  readonly revision: number;
  readonly jointCount: number;
  readonly inverseBindMatrices: Float32Array;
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

function readSkeletonAsset(
  registry: AssetRegistryLike,
  handle: AssetHandle,
): SkeletonAsset | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<SkeletonAsset>(Number(handle));
    return readRes.ok && readRes.value.kind === 'skeleton' ? readRes.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

function multiplyColMajorMat4(
  jointWorld: Float32Array,
  ibm: Float32Array,
  ibmOffset: number,
  out: Float32Array,
  outOffset: number,
): void {
  const a00 = jointWorld[0] as number;
  const a01 = jointWorld[1] as number;
  const a02 = jointWorld[2] as number;
  const a03 = jointWorld[3] as number;
  const a10 = jointWorld[4] as number;
  const a11 = jointWorld[5] as number;
  const a12 = jointWorld[6] as number;
  const a13 = jointWorld[7] as number;
  const a20 = jointWorld[8] as number;
  const a21 = jointWorld[9] as number;
  const a22 = jointWorld[10] as number;
  const a23 = jointWorld[11] as number;
  const a30 = jointWorld[12] as number;
  const a31 = jointWorld[13] as number;
  const a32 = jointWorld[14] as number;
  const a33 = jointWorld[15] as number;
  for (let col = 0; col < 4; col++) {
    const bi = ibmOffset + col * 4;
    const b0 = ibm[bi] as number;
    const b1 = ibm[bi + 1] as number;
    const b2 = ibm[bi + 2] as number;
    const b3 = ibm[bi + 3] as number;
    const oi = outOffset + col * 4;
    out[oi] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[oi + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[oi + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[oi + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
}

function readEntityWorldMatrix(world: World, entity: EntityHandle, out: Float32Array): void {
  const gtRes = world.get(entity, GlobalTransform);
  const tRes = world.get(entity, Transform);
  writePoseMatrixAt(gtRes.ok ? gtRes.value : undefined, tRes.ok ? tRes.value : undefined, out, 0);
}

function palettesEqual(a: Float32Array, b: Float32Array, length: number): boolean {
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Synchronizes ECS `Skin` entities' skeletal joint palettes into a `KernelSceneSource`.
 */
export class EcsSkinSync {
  private readonly skeletons = new Map<number, CachedSkeleton>();
  private readonly palettes = new Map<EntityHandle, Float32Array>();
  private readonly activeSkinEntities = new Set<EntityHandle>();
  private readonly seenThisFrame = new Set<EntityHandle>();
  private readonly jointScratch = new Float32Array(16);
  private scratchPalette = new Float32Array(256 * 16);

  hasActiveSkin(entity: EntityHandle): boolean {
    return this.activeSkinEntities.has(entity);
  }

  /**
   * Updates all ECS `Skin` joint palettes for the current frame.
   * Returns entities that became skinned for the first time this frame so the caller
   * can re-upsert their render objects with `skinKey`.
   */
  sync(world: World, source: KernelSceneSource): ReadonlySet<EntityHandle> | undefined {
    const q = world.query({ read: [Skin, MeshFilter, MeshRenderer] });
    if (!q.ok) return undefined;
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return undefined;

    this.seenThisFrame.clear();
    let newlyActivated: Set<EntityHandle> | undefined;
    q.value.forEach((row) => {
      const entity = row.entity;
      const skin = row.get(Skin);
      const skelHandle = skin.skeleton as unknown as AssetHandle;
      const skelKey = Number(skelHandle);
      if (skelKey <= 0 || skin.joints.length === 0) return;

      const skel = this.resolveSkeleton(registry, skelHandle, skelKey);
      if (skel === undefined || skel.jointCount <= 0) return;

      const jointCount = Math.min(skel.jointCount, skin.joints.length);
      if (jointCount <= 0) return;

      this.seenThisFrame.add(entity);
      const needed = jointCount * 16;
      if (this.scratchPalette.length < needed) {
        this.scratchPalette = new Float32Array(needed);
      }
      for (let j = 0; j < jointCount; j++) {
        const jointEntity = skin.joints[j] as unknown as EntityHandle;
        readEntityWorldMatrix(world, jointEntity, this.jointScratch);
        multiplyColMajorMat4(
          this.jointScratch,
          skel.inverseBindMatrices,
          j * 16,
          this.scratchPalette,
          j * 16,
        );
      }
      const wasActive = this.activeSkinEntities.has(entity);
      const prevPalette = this.palettes.get(entity);
      const unchanged =
        wasActive &&
        prevPalette !== undefined &&
        prevPalette.length >= needed &&
        palettesEqual(prevPalette, this.scratchPalette, needed);
      if (!unchanged) {
        const palette = this.ensurePaletteBuffer(entity, jointCount);
        palette.set(this.scratchPalette.subarray(0, needed));
        source.setSkinPalette(entity, palette, jointCount);
      }
      if (!wasActive) {
        this.activeSkinEntities.add(entity);
        newlyActivated ??= new Set<EntityHandle>();
        newlyActivated.add(entity);
      }
    });
    this.pruneInactiveSkins();
    return newlyActivated;
  }

  private pruneInactiveSkins(): void {
    for (const entity of this.activeSkinEntities) {
      if (!this.seenThisFrame.has(entity)) {
        this.activeSkinEntities.delete(entity);
        this.palettes.delete(entity);
      }
    }
  }

  private resolveSkeleton(
    registry: AssetRegistryLike,
    handle: AssetHandle,
    key: number,
  ): CachedSkeleton | undefined {
    const revRes = registry.revision(handle);
    if (!revRes.ok) return undefined;
    const cached = this.skeletons.get(key);
    if (cached !== undefined && cached.revision === revRes.value) return cached;
    const asset = readSkeletonAsset(registry, handle);
    if (asset === undefined || asset.jointCount <= 0) return undefined;
    if (asset.inverseBindMatrices.length < asset.jointCount * 16) return undefined;
    const entry: CachedSkeleton = {
      revision: revRes.value,
      jointCount: asset.jointCount,
      inverseBindMatrices: asset.inverseBindMatrices,
    };
    this.skeletons.set(key, entry);
    return entry;
  }

  private ensurePaletteBuffer(entity: EntityHandle, jointCount: number): Float32Array {
    const needed = jointCount * 16;
    const existing = this.palettes.get(entity);
    if (existing !== undefined && existing.length >= needed) return existing;
    const next = new Float32Array(needed);
    this.palettes.set(entity, next);
    return next;
  }

  clear(): void {
    this.skeletons.clear();
    this.palettes.clear();
    this.activeSkinEntities.clear();
  }
}
