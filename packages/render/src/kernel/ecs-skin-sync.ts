// Automatic ECS `Skin` component + `SkeletonAsset` -> `KernelSceneSource` joint palette sync.
//
// Meshes with the same skeleton, ordered joint list and blend mode share one palette and one
// upload. A palette slot is rebuilt only when its joint's propagated `GlobalTransform` changed:
// the changed rows are drained once per frame from the column spans, so a still character
// costs no joint reads and a moving one reads only the joints that moved.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { encodeDualQuaternionPalette, Skin } from '@forgeax/engine-geometry/skinning';
import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import { GlobalTransform } from '@forgeax/engine-scene';
import type { AssetHandle, SkeletonAsset } from '@forgeax/engine-types';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import type { SkinningInspection } from '../inspection-types';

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
  readonly shadowCapsules?: SkeletonAsset['shadowCapsules'] | undefined;
}

interface SkinValue {
  readonly skeleton: unknown;
  readonly joints: ArrayLike<unknown>;
  readonly dualQuaternion: boolean;
}

/** A published palette as the velocity writer reads it. */
export interface PublishedSkinPalette {
  readonly matrices: Float32Array;
  readonly jointCount: number;
  /** Advances whenever the published matrices change. */
  readonly revision: number;
}

interface SharedPalette extends PublishedSkinPalette {
  /** Kernel palette key, owned until the last mesh releases the palette. */
  readonly key: string;
  readonly identity: string;
  readonly skeletonKey: number;
  readonly skeleton: CachedSkeleton;
  readonly joints: Uint32Array;
  readonly dualQuaternion: boolean;
  /** Joint world matrices, kept for shadow capsules. */
  readonly jointWorlds: Float32Array;
  /** World times inverse bind, before any dual-quaternion encoding. */
  readonly linear: Float32Array;
  revision: number;
  /** First non-rigid joint of a dual-quaternion palette published linearly, else -1. */
  fallbackJoint: number;
  dirty: boolean;
  users: number;
  capsules: Float32Array | undefined;
}

interface JointUse {
  readonly palette: SharedPalette;
  readonly slot: number;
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

function compileQueries(world: World) {
  const skins = world.query({ read: [Skin, MeshFilter, MeshRenderer] });
  const skinEdits = world.query({ read: [Skin, MeshFilter, MeshRenderer], changed: [Skin] });
  const jointMoves = world.query({ read: [GlobalTransform], changed: [GlobalTransform] });
  const jointRead = world.query({ read: [GlobalTransform] });
  if (!skins.ok || !skinEdits.ok || !jointMoves.ok || !jointRead.ok) return undefined;
  return {
    world,
    skins: skins.value,
    skinEdits: skinEdits.value,
    jointMoves: jointMoves.value,
    jointRead: jointRead.value,
  };
}

type SkinQueries = NonNullable<ReturnType<typeof compileQueries>>;

/** `out[o..] = a[ao..] * b[bo..]`, column-major 4x4. */
function multiplyColMajorMat4(
  a: ArrayLike<number>,
  ao: number,
  b: Float32Array,
  bo: number,
  out: Float32Array,
  o: number,
): void {
  const a00 = a[ao] as number;
  const a01 = a[ao + 1] as number;
  const a02 = a[ao + 2] as number;
  const a03 = a[ao + 3] as number;
  const a10 = a[ao + 4] as number;
  const a11 = a[ao + 5] as number;
  const a12 = a[ao + 6] as number;
  const a13 = a[ao + 7] as number;
  const a20 = a[ao + 8] as number;
  const a21 = a[ao + 9] as number;
  const a22 = a[ao + 10] as number;
  const a23 = a[ao + 11] as number;
  const a30 = a[ao + 12] as number;
  const a31 = a[ao + 13] as number;
  const a32 = a[ao + 14] as number;
  const a33 = a[ao + 15] as number;
  for (let col = 0; col < 4; col++) {
    const bi = bo + col * 4;
    const b0 = b[bi] as number;
    const b1 = b[bi + 1] as number;
    const b2 = b[bi + 2] as number;
    const b3 = b[bi + 3] as number;
    const oi = o + col * 4;
    out[oi] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[oi + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[oi + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[oi + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
}

function palettesEqual(a: Float32Array, b: Float32Array, length: number): boolean {
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameJoints(joints: Uint32Array, skinJoints: ArrayLike<unknown>, count: number): boolean {
  if (joints.length !== count) return false;
  for (let j = 0; j < count; j++) {
    if (joints[j] !== (skinJoints[j] as number)) return false;
  }
  return true;
}

function paletteIdentity(
  skeletonKey: number,
  dualQuaternion: boolean,
  joints: ArrayLike<unknown>,
  count: number,
): string {
  let identity = `${skeletonKey}:${dualQuaternion ? 'dq' : 'lb'}`;
  for (let j = 0; j < count; j++) identity += `,${joints[j] as number}`;
  return identity;
}

/** World-space shadow capsules of a palette's skeleton; undefined when none apply. */
function writeCapsules(palette: SharedPalette): void {
  const sc = palette.skeleton.shadowCapsules;
  if (sc === undefined || sc.joints.length === 0 || sc.shapes.length < sc.joints.length * 7) {
    palette.capsules = undefined;
    return;
  }
  const capCount = sc.joints.length;
  let out = palette.capsules;
  if (out === undefined || out.length !== capCount * 8) out = new Float32Array(capCount * 8);
  const m = palette.jointWorlds;
  let valid = 0;
  for (let ci = 0; ci < capCount; ci++) {
    const jIdx = sc.joints[ci] as number;
    if (jIdx >= palette.jointCount) continue;
    const o = jIdx * 16;
    const m0 = m[o] as number;
    const m1 = m[o + 1] as number;
    const m2 = m[o + 2] as number;
    const m4 = m[o + 4] as number;
    const m5 = m[o + 5] as number;
    const m6 = m[o + 6] as number;
    const m8 = m[o + 8] as number;
    const m9 = m[o + 9] as number;
    const m10 = m[o + 10] as number;
    const m12 = m[o + 12] as number;
    const m13 = m[o + 13] as number;
    const m14 = m[o + 14] as number;
    const s = ci * 7;
    const ax = sc.shapes[s] as number;
    const ay = sc.shapes[s + 1] as number;
    const az = sc.shapes[s + 2] as number;
    const bx = sc.shapes[s + 3] as number;
    const by = sc.shapes[s + 4] as number;
    const bz = sc.shapes[s + 5] as number;
    const r = sc.shapes[s + 6] as number;
    const maxScale = Math.sqrt(
      Math.max(
        m0 * m0 + m1 * m1 + m2 * m2,
        m4 * m4 + m5 * m5 + m6 * m6,
        m8 * m8 + m9 * m9 + m10 * m10,
      ),
    );
    const d = valid * 8;
    out[d] = m0 * ax + m4 * ay + m8 * az + m12;
    out[d + 1] = m1 * ax + m5 * ay + m9 * az + m13;
    out[d + 2] = m2 * ax + m6 * ay + m10 * az + m14;
    out[d + 3] = Math.max(0, r * maxScale);
    out[d + 4] = m0 * bx + m4 * by + m8 * bz + m12;
    out[d + 5] = m1 * bx + m5 * by + m9 * bz + m13;
    out[d + 6] = m2 * bx + m6 * by + m10 * bz + m14;
    out[d + 7] = 0;
    valid += 1;
  }
  palette.capsules = valid === 0 ? undefined : out;
}

/**
 * Synchronizes ECS `Skin` entities' skeletal joint palettes into a `KernelSceneSource`.
 */
export class EcsSkinSync {
  private queries: SkinQueries | undefined;
  private structureEpoch = -1;
  private readonly skeletons = new Map<number, CachedSkeleton>();
  private readonly meshPalettes = new Map<EntityHandle, SharedPalette>();
  private readonly palettes = new Map<string, SharedPalette>();
  private readonly jointUses = new Map<EntityHandle, JointUse[]>();
  private readonly dirty: SharedPalette[] = [];
  private readonly seen = new Set<EntityHandle>();
  private readonly usedSkeletons = new Set<number>();
  private readonly freeKeys: string[] = [];
  private nextKey = 0;
  private rebound: Set<EntityHandle> | undefined;
  private encodeScratch = new Float32Array(64 * 16);
  private jointReads = 0;
  private paletteBuilds = 0;
  private uploads = 0;

  get activeCount(): number {
    return this.meshPalettes.size;
  }

  hasActiveSkin(entity: EntityHandle): boolean {
    return this.meshPalettes.has(entity);
  }

  /** Kernel palette key the entity's render objects bind. */
  skinKeyOf(entity: EntityHandle): string | undefined {
    return this.meshPalettes.get(entity)?.key;
  }

  publishedPalette(entity: EntityHandle): PublishedSkinPalette | undefined {
    const palette = this.meshPalettes.get(entity);
    return palette === undefined || palette.revision === 0 ? undefined : palette;
  }

  getWorldCapsules(entity: EntityHandle): Float32Array | undefined {
    return this.meshPalettes.get(entity)?.capsules;
  }

  /**
   * Updates skin palettes for the current frame. Returns the entities whose palette key
   * changed this frame, so the caller can re-upsert their render objects.
   */
  sync(world: World, source: KernelSceneSource): ReadonlySet<EntityHandle> | undefined {
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) return undefined;
    if (this.queries?.world !== world) {
      this.clear();
      this.queries = compileQueries(world);
    }
    const queries = this.queries;
    if (queries === undefined) return undefined;
    this.jointReads = 0;
    this.paletteBuilds = 0;
    this.uploads = 0;
    this.rebound = undefined;
    this.pollSkeletons(registry);
    // Drain moved joints before binding: a palette created below reads current joints once.
    this.drainJointMoves(queries);
    const epoch = world.getStructureEpoch();
    if (epoch !== this.structureEpoch) {
      this.structureEpoch = epoch;
      this.reconcile(queries, registry);
    } else {
      queries.skinEdits.forEach((row) => {
        this.bindMesh(queries, registry, row.entity, row.get(Skin));
      });
    }
    this.flush(source);
    return this.rebound;
  }

  /** Facts about published palettes; absent when no skin is active. */
  inspect(): SkinningInspection | undefined {
    if (this.meshPalettes.size === 0) return undefined;
    let dualQuaternion = 0;
    const linearFallback: { entity: number; joint: number }[] = [];
    for (const [entity, palette] of this.meshPalettes) {
      if (!palette.dualQuaternion) continue;
      if (palette.fallbackJoint < 0) dualQuaternion += 1;
      else linearFallback.push({ entity: Number(entity), joint: palette.fallbackJoint });
    }
    return {
      skinned: this.meshPalettes.size,
      palettes: this.palettes.size,
      dualQuaternion,
      linearFallback,
      lastSync: {
        jointReads: this.jointReads,
        paletteBuilds: this.paletteBuilds,
        uploads: this.uploads,
      },
    };
  }

  clear(): void {
    for (const palette of this.palettes.values()) this.freeKeys.push(palette.key);
    this.queries = undefined;
    this.structureEpoch = -1;
    this.skeletons.clear();
    this.meshPalettes.clear();
    this.palettes.clear();
    this.jointUses.clear();
    this.dirty.length = 0;
  }

  /** Membership after a structural change: bind every skin, release the rest. */
  private reconcile(queries: SkinQueries, registry: AssetRegistryLike): void {
    this.seen.clear();
    queries.skins.forEach((row) => {
      this.seen.add(row.entity);
      this.bindMesh(queries, registry, row.entity, row.get(Skin));
    });
    queries.skinEdits.markObserved();
    for (const entity of this.meshPalettes.keys()) {
      if (!this.seen.has(entity)) this.unbindMesh(entity);
    }
    const used = this.usedSkeletons;
    used.clear();
    for (const palette of this.palettes.values()) used.add(palette.skeletonKey);
    for (const key of this.skeletons.keys()) {
      if (!used.has(key)) this.skeletons.delete(key);
    }
  }

  /** A replaced or removed skeleton releases its palettes; the next reconcile rebinds. */
  private pollSkeletons(registry: AssetRegistryLike): void {
    for (const [key, cached] of this.skeletons) {
      const rev = registry.revision(key as unknown as AssetHandle);
      if (rev.ok && rev.value === cached.revision) continue;
      this.skeletons.delete(key);
      for (const [entity, palette] of this.meshPalettes) {
        if (palette.skeletonKey === key) this.unbindMesh(entity);
      }
      this.structureEpoch = -1;
    }
  }

  private bindMesh(
    queries: SkinQueries,
    registry: AssetRegistryLike,
    entity: EntityHandle,
    skin: SkinValue,
  ): void {
    const skeletonKey = Number(skin.skeleton);
    const skeleton =
      skeletonKey > 0 && skin.joints.length > 0
        ? this.resolveSkeleton(registry, skeletonKey)
        : undefined;
    const jointCount =
      skeleton === undefined ? 0 : Math.min(skeleton.jointCount, skin.joints.length);
    const current = this.meshPalettes.get(entity);
    if (skeleton === undefined || jointCount <= 0) {
      if (current !== undefined) this.unbindMesh(entity);
      return;
    }
    if (
      current !== undefined &&
      current.skeletonKey === skeletonKey &&
      current.dualQuaternion === skin.dualQuaternion &&
      sameJoints(current.joints, skin.joints, jointCount)
    ) {
      return;
    }
    const identity = paletteIdentity(skeletonKey, skin.dualQuaternion, skin.joints, jointCount);
    const palette =
      this.palettes.get(identity) ??
      this.createPalette(queries, identity, skeletonKey, skeleton, skin, jointCount);
    if (current !== undefined) this.release(current);
    palette.users += 1;
    this.meshPalettes.set(entity, palette);
    this.rebound ??= new Set<EntityHandle>();
    this.rebound.add(entity);
  }

  /** The entity's render objects are upserted again so they stop binding the released key. */
  private unbindMesh(entity: EntityHandle): void {
    const palette = this.meshPalettes.get(entity);
    if (palette === undefined) return;
    this.meshPalettes.delete(entity);
    this.release(palette);
    this.rebound ??= new Set<EntityHandle>();
    this.rebound.add(entity);
  }

  private createPalette(
    queries: SkinQueries,
    identity: string,
    skeletonKey: number,
    skeleton: CachedSkeleton,
    skin: SkinValue,
    jointCount: number,
  ): SharedPalette {
    const floats = jointCount * 16;
    const palette: SharedPalette = {
      key: this.freeKeys.pop() ?? `ecs-skin:${++this.nextKey}`,
      identity,
      skeletonKey,
      skeleton,
      joints: new Uint32Array(jointCount),
      jointCount,
      dualQuaternion: skin.dualQuaternion,
      jointWorlds: new Float32Array(floats),
      linear: new Float32Array(floats),
      matrices: new Float32Array(floats),
      revision: 0,
      fallbackJoint: -1,
      dirty: false,
      users: 0,
      capsules: undefined,
    };
    for (let j = 0; j < jointCount; j++) {
      const joint = skin.joints[j] as EntityHandle;
      palette.joints[j] = joint as unknown as number;
      const world = queries.jointRead.at(joint)?.get(GlobalTransform).world;
      const o = j * 16;
      if (world === undefined) {
        palette.jointWorlds[o] = 1;
        palette.jointWorlds[o + 5] = 1;
        palette.jointWorlds[o + 10] = 1;
        palette.jointWorlds[o + 15] = 1;
      } else {
        palette.jointWorlds.set(world, o);
      }
      multiplyColMajorMat4(
        palette.jointWorlds,
        o,
        skeleton.inverseBindMatrices,
        o,
        palette.linear,
        o,
      );
      this.jointReads += 1;
      const uses = this.jointUses.get(joint);
      if (uses === undefined) this.jointUses.set(joint, [{ palette, slot: j }]);
      else uses.push({ palette, slot: j });
    }
    this.palettes.set(identity, palette);
    this.markDirty(palette);
    return palette;
  }

  private release(palette: SharedPalette): void {
    palette.users -= 1;
    if (palette.users > 0) return;
    this.palettes.delete(palette.identity);
    this.freeKeys.push(palette.key);
    for (let j = 0; j < palette.jointCount; j++) {
      const joint = palette.joints[j] as unknown as EntityHandle;
      const uses = this.jointUses.get(joint);
      if (uses === undefined) continue;
      for (let i = uses.length - 1; i >= 0; i--) {
        if (uses[i]?.palette === palette) uses.splice(i, 1);
      }
      if (uses.length === 0) this.jointUses.delete(joint);
    }
  }

  /** Copy each moved joint's world matrix into the palettes that use it. */
  private drainJointMoves(queries: SkinQueries): void {
    if (this.jointUses.size === 0) {
      queries.jointMoves.markObserved();
      return;
    }
    const spans = queries.jointMoves.spans();
    if (!spans.ok) {
      queries.jointMoves.forEach((row) => {
        const uses = this.jointUses.get(row.entity);
        if (uses !== undefined) this.moveJoint(uses, row.get(GlobalTransform).world, 0);
      });
      return;
    }
    for (const span of spans.value) {
      const entities = span.entities;
      let worlds: ArrayLike<number> | undefined;
      for (let i = 0; i < span.length; i++) {
        const uses = this.jointUses.get(entities[i] as EntityHandle);
        if (uses === undefined) continue;
        worlds ??= span.get(GlobalTransform).world;
        this.moveJoint(uses, worlds, i * 16);
      }
    }
  }

  private moveJoint(uses: readonly JointUse[], worlds: ArrayLike<number>, offset: number): void {
    for (const use of uses) {
      const palette = use.palette;
      const o = use.slot * 16;
      const dst = palette.jointWorlds;
      for (let k = 0; k < 16; k++) dst[o + k] = worlds[offset + k] as number;
      multiplyColMajorMat4(dst, o, palette.skeleton.inverseBindMatrices, o, palette.linear, o);
      this.jointReads += 1;
      this.markDirty(palette);
    }
  }

  private markDirty(palette: SharedPalette): void {
    if (palette.dirty) return;
    palette.dirty = true;
    this.dirty.push(palette);
  }

  /** Encode, compare and upload each palette that changed this frame. */
  private flush(source: KernelSceneSource): void {
    for (const palette of this.dirty) {
      palette.dirty = false;
      if (palette.users === 0) continue;
      this.paletteBuilds += 1;
      writeCapsules(palette);
      const floats = palette.jointCount * 16;
      let next = palette.linear;
      if (palette.dualQuaternion) {
        if (this.encodeScratch.length < floats) this.encodeScratch = new Float32Array(floats);
        this.encodeScratch.set(palette.linear);
        palette.fallbackJoint = encodeDualQuaternionPalette(this.encodeScratch, palette.jointCount);
        next = this.encodeScratch;
      }
      if (palette.revision > 0 && palettesEqual(palette.matrices, next, floats)) continue;
      const matrices = palette.matrices;
      for (let i = 0; i < floats; i++) matrices[i] = next[i] as number;
      palette.revision += 1;
      source.setSkinPalette(palette.key, palette.matrices, palette.jointCount);
      this.uploads += 1;
    }
    this.dirty.length = 0;
  }

  private resolveSkeleton(registry: AssetRegistryLike, key: number): CachedSkeleton | undefined {
    const cached = this.skeletons.get(key);
    if (cached !== undefined) return cached;
    const handle = key as unknown as AssetHandle;
    const revRes = registry.revision(handle);
    if (!revRes.ok) return undefined;
    const asset = readSkeletonAsset(registry, handle);
    if (asset === undefined || asset.jointCount <= 0) return undefined;
    if (asset.inverseBindMatrices.length < asset.jointCount * 16) return undefined;
    const entry: CachedSkeleton = {
      revision: revRes.value,
      jointCount: asset.jointCount,
      inverseBindMatrices: asset.inverseBindMatrices,
      shadowCapsules: asset.shadowCapsules,
    };
    this.skeletons.set(key, entry);
    return entry;
  }
}
