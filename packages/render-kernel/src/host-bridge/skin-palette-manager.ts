import {
  appendLodChainVelocityDraws,
  assembleVelocityDrawItem,
  isNonOpaqueVelocityMaterial,
  type KernelResourceKey,
  resolveMaterialVelocityCullMode,
  stepEntityVelocityPose,
  type VelocityCustomSurfaceResolution,
  type VelocityEntityExtraContext,
  type VelocityMeshRecordInput,
} from '@forgeax/engine-shader/kernel-frame';
import type * as T from '@forgeax/engine-types';
import type { KernelOwnedAssetApi } from '../contract.js';
import type { BufferId } from '../handles.js';
import type { SceneVelocityDrawItem } from '../pipeline/features/scene-velocity-feature.js';
import type { KernelBridgeSubmeshMeta } from './asset-bridge-core.js';

export {
  isNonOpaqueVelocityMaterial,
  type VelocityCustomSurfaceResolution,
  type VelocityEntityExtraContext,
  type VelocityMeshRecordInput,
};

import type { SkinningInspection } from './contracts/inspection-types.js';
import {
  type CachedSkeletonEntry,
  isMirroredWorldMatrix,
  readCachedSkeletonAsset,
} from './scene-helpers.js';
import {
  SceneVelocityData,
  type SceneVelocityStepResult,
  VelocityAlwaysActiveFlags,
} from './scene-velocity-data.js';
export const SKIN_ID_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const SKIN_VEL_UNIFORM_JOINTS = 255;
const SKIN_BUF_COPY_DST = 0x0008;
const SKIN_BUF_UNIFORM = 0x0040;
const SKIN_BUF_STORAGE = 0x0080;
function matricesDiffer1e5(a: Float32Array, b: Float32Array, floats: number): boolean {
  for (let i = 0; i < floats; i++) if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-5) return true;
  return false;
}
export type PublishedSkinPalette = Readonly<{
  matrices: Float32Array;
  jointCount: number;
  revision: number;
}>;
export type KernelSkinAlloc = Omit<PublishedSkinPalette, 'revision'> &
  Readonly<Record<'id' | 'skeletonHandle' | 'skeletonRevision', number>> &
  Readonly<Record<'key' | 'identity', string>> &
  Readonly<Record<'affinePoint' | 'dualQuaternion' | 'cpuManaged', boolean>> &
  Readonly<Record<'inverseBindMatrices' | 'jointWorlds' | 'linear', Float32Array>> &
  Record<'skinSlot' | 'jointOffset' | 'revision' | 'fallbackJoint' | 'users', number> & {
    readonly shadowCapsules?: T.SkeletonAsset['shadowCapsules'] | undefined;
    readonly joints: Uint32Array;
    dirty: boolean;
    capsules: Float32Array | undefined;
    clearSlab?: (() => void) | undefined;
    releaseRange?: (() => void) | undefined;
  };
interface SkinJointUse {
  readonly palette: KernelSkinAlloc;
  readonly slot: number;
}
type SkinVelState = Readonly<{
  bufs: readonly [BufferId, BufferId];
  cap: number;
  prev: Float32Array;
  pending: Float32Array;
}> &
  Record<'revision' | 'pendingRevision' | 'pendingFloats', number> &
  Record<'hasPrev' | 'pendingChanged' | 'prepared' | 'pendingCpuManaged', boolean> & {
    parity: 0 | 1;
  };
export type SkinVelBufferApi = Pick<
  KernelOwnedAssetApi,
  'createBuffer' | 'writeBuffer' | 'destroyBuffer'
>;
export type KernelResolvedSkin = Readonly<{
  skinSlot: number;
  skinKey?: KernelResourceKey | undefined;
  useEntityWorld: boolean;
  skinInLocalSpace: boolean;
}>;
export const KERNEL_NO_SKIN: KernelResolvedSkin = {
  skinSlot: 0,
  useEntityWorld: true,
  skinInLocalSpace: false,
};
export type KernelSkinMembershipInput = Readonly<
  Record<'affinePoint' | 'dualQuaternion', boolean>
> & {
  readonly skeleton: number;
  readonly joints: ArrayLike<number>;
};
function multiplyColMajorAt(
  a: ArrayLike<number>,
  ao: number,
  b: Float32Array,
  bo: number,
  out: Float32Array,
  o: number,
): void {
  for (let col = 0; col < 4; col++) {
    const bi = bo + col * 4;
    const b0 = b[bi] as number;
    const b1 = b[bi + 1] as number;
    const b2 = b[bi + 2] as number;
    const b3 = b[bi + 3] as number;
    const oi = o + col * 4;
    for (let row = 0; row < 4; row++) {
      out[oi + row] =
        (a[ao + row] as number) * b0 +
        (a[ao + 4 + row] as number) * b1 +
        (a[ao + 8 + row] as number) * b2 +
        (a[ao + 12 + row] as number) * b3;
    }
  }
}
function palettesEqualExact(a: Float32Array, b: Float32Array, length: number): boolean {
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function samePaletteJoints(joints: Uint32Array, input: ArrayLike<number>, count: number): boolean {
  if (joints.length !== count) return false;
  for (let j = 0; j < count; j++) if (joints[j] !== Number(input[j])) return false;
  return true;
}
function buildPaletteIdentity(
  skeletonHandle: number,
  affinePoint: boolean,
  dualQuaternion: boolean,
  cpuManaged: boolean,
  joints: ArrayLike<number>,
  count: number,
): string {
  let id = `${skeletonHandle}:${affinePoint ? 'ap' : 'ws'}:${dualQuaternion ? 'dq' : 'lb'}:${cpuManaged ? 'c' : 's'}`;
  for (let j = 0; j < count; j++) id += `,${Number(joints[j])}`;
  return id;
}
function transformCapsuleEndpoints(
  m: Float32Array,
  o: number,
  shapes: ArrayLike<number>,
  s: number,
  out: Float32Array,
  d: number,
): void {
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
  const maxScale = Math.sqrt(
    Math.max(
      m0 * m0 + m1 * m1 + m2 * m2,
      m4 * m4 + m5 * m5 + m6 * m6,
      m8 * m8 + m9 * m9 + m10 * m10,
    ),
  );
  for (let p = 0; p < 2; p++) {
    const px = shapes[s + p * 3] as number;
    const py = shapes[s + p * 3 + 1] as number;
    const pz = shapes[s + p * 3 + 2] as number;
    out[d + p * 4] = m0 * px + m4 * py + m8 * pz + m12;
    out[d + p * 4 + 1] = m1 * px + m5 * py + m9 * pz + m13;
    out[d + p * 4 + 2] = m2 * px + m6 * py + m10 * pz + m14;
  }
  out[d + 3] = Math.max(0, (shapes[s + 6] as number) * maxScale);
  out[d + 7] = 0;
}
function writeSharedPaletteCapsules(palette: KernelSkinAlloc): void {
  const sc = palette.shadowCapsules;
  if (!sc || sc.joints.length === 0 || sc.shapes.length < sc.joints.length * 7) {
    palette.capsules = undefined;
    return;
  }
  const capCount = sc.joints.length;
  let out = palette.capsules;
  if (!out || out.length !== capCount * 8) out = new Float32Array(capCount * 8);
  let valid = 0;
  for (let ci = 0; ci < capCount; ci++) {
    const jIdx = sc.joints[ci] as number;
    if (jIdx >= palette.jointCount) continue;
    transformCapsuleEndpoints(palette.jointWorlds, jIdx * 16, sc.shapes, ci * 7, out, valid * 8);
    valid += 1;
  }
  palette.capsules = valid === 0 ? undefined : out;
}
export class KernelSkinPaletteManager {
  readonly skeletonCache = new Map<number, CachedSkeletonEntry>();
  private readonly worldSpaceSkins = new Set<number>();
  private readonly entityPalettes = new Map<number, KernelSkinAlloc>();
  private readonly palettes = new Map<string, KernelSkinAlloc>();
  private readonly jointUses = new Map<number, SkinJointUse[]>();
  private readonly dirty: KernelSkinAlloc[] = [];
  private readonly freeKeys: string[] = [];
  private readonly customSkins = new Set<number>();
  private readonly velocityStates = new Map<number, SkinVelState>();
  private retainedAssets: SkinVelBufferApi | undefined;
  private scratchPalette = new Float32Array(64 * 16);
  private readonly jointScratch = new Float32Array(16);
  private reboundEntities: Set<number> | undefined;
  private nextPaletteId = 0;
  private nextKey = 0;
  private jointReads = 0;
  private paletteBuilds = 0;
  private uploads = 0;
  get(eNum: number): KernelSkinAlloc | undefined {
    return this.entityPalettes.get(eNum);
  }
  get activeCount(): number {
    return this.entityPalettes.size + this.customSkins.size;
  }
  get hasCpuJointUses(): boolean {
    return this.jointUses.size > 0;
  }
  get hasDirtyCpuPalettes(): boolean {
    return this.dirty.length > 0;
  }
  hasEntity(eNum: number): boolean {
    return this.entityPalettes.has(eNum) || this.customSkins.has(eNum);
  }
  hasActiveSkin(entity: unknown): boolean {
    return this.hasEntity(Number(entity));
  }
  hasJoint(jointEntityNum: number): boolean {
    return this.jointUses.has(jointEntityNum);
  }
  skinKeyOf(entity: unknown): string | undefined {
    return this.entityPalettes.get(Number(entity))?.key;
  }
  publishedPalette(entity: unknown): PublishedSkinPalette | undefined {
    const p = this.entityPalettes.get(Number(entity));
    return !p || p.revision === 0 ? undefined : p;
  }
  getWorldCapsules(
    entity: unknown,
    readJointWorld?: (jNum: number, out: Float32Array) => void,
  ): Float32Array | undefined {
    const p = this.entityPalettes.get(Number(entity));
    if (!p) return undefined;
    if (!p.cpuManaged && readJointWorld) this.evalGpuCapsules(p, readJointWorld);
    return p.capsules;
  }
  private evalGpuCapsules(
    p: KernelSkinAlloc,
    readJointWorld: (jNum: number, out: Float32Array) => void,
  ): void {
    const sc = p.shadowCapsules;
    if (!sc?.joints.length || sc.shapes.length < sc.joints.length * 7) {
      p.capsules = undefined;
      return;
    }
    let out = p.capsules;
    if (!out || out.length !== sc.joints.length * 8) out = new Float32Array(sc.joints.length * 8);
    let valid = 0;
    for (let ci = 0; ci < sc.joints.length; ci++) {
      const jIdx = sc.joints[ci] as number;
      if (jIdx >= p.jointCount) continue;
      readJointWorld(p.joints[jIdx] ?? 0, this.jointScratch);
      transformCapsuleEndpoints(this.jointScratch, 0, sc.shapes, ci * 7, out, valid * 8);
      valid += 1;
    }
    p.capsules =
      valid === 0 ? undefined : valid * 8 === out.length ? out : out.subarray(0, valid * 8);
  }
  isWorldSpaceSkin(eNum: number): boolean {
    return this.worldSpaceSkins.has(eNum);
  }
  trackedEntityNums(): readonly number[] {
    if (this.customSkins.size === 0) return [...this.entityPalettes.keys()];
    return [...this.entityPalettes.keys(), ...this.customSkins];
  }
  forEachTrackedEntity(fn: (eNum: number) => void): void {
    for (const eNum of this.entityPalettes.keys()) fn(eNum);
    for (const eNum of this.customSkins) fn(eNum);
  }
  takeReboundEntities(): ReadonlySet<number> | undefined {
    return this.reboundEntities;
  }
  beginFrame(): void {
    this.jointReads = 0;
    this.paletteBuilds = 0;
    this.uploads = 0;
    this.reboundEntities = undefined;
  }
  private recordRebound(eNum: number): void {
    this.reboundEntities ??= new Set<number>();
    this.reboundEntities.add(eNum);
  }
  private markDirty(palette: KernelSkinAlloc): void {
    if (palette.dirty) return;
    palette.dirty = true;
    this.dirty.push(palette);
  }
  pollSkeletons(reg: Parameters<typeof readCachedSkeletonAsset>[1]): number[] | undefined {
    if (this.skeletonCache.size === 0) return undefined;
    let staleKeys: number[] | undefined;
    this.skeletonCache.forEach((cached, key) => {
      const rr = reg?.revision?.(key as unknown as T.AssetHandle);
      if (rr?.ok && rr.value === cached.revision) return;
      staleKeys ??= [];
      staleKeys.push(key);
    });
    if (staleKeys === undefined) return undefined;
    let invalidated: number[] | undefined;
    for (let i = 0; i < staleKeys.length; i++) {
      const key = staleKeys[i] as number;
      this.skeletonCache.delete(key);
      let unbind: number[] | undefined;
      for (const [eNum, palette] of this.entityPalettes) {
        if (palette.skeletonHandle === key) {
          unbind ??= [];
          unbind.push(eNum);
        }
      }
      if (unbind !== undefined) {
        invalidated ??= [];
        for (let j = 0; j < unbind.length; j++) {
          const eNum = unbind[j] as number;
          this.unbindEntity(eNum);
          invalidated.push(eNum);
        }
      }
    }
    return invalidated;
  }
  pruneUnusedSkeletons(): void {
    if (this.skeletonCache.size === 0) return;
    const used = new Set<number>();
    for (const p of this.palettes.values()) used.add(p.skeletonHandle);
    for (const key of this.skeletonCache.keys()) {
      if (!used.has(key)) this.skeletonCache.delete(key);
    }
  }
  moveJoint(jointEntityNum: number, worlds: ArrayLike<number>, offset: number): void {
    const uses = this.jointUses.get(jointEntityNum);
    if (!uses) return;
    for (const use of uses) {
      const { palette, slot } = use;
      const o = slot * 16;
      for (let k = 0; k < 16; k++) palette.jointWorlds[o + k] = worlds[offset + k] ?? 0;
      multiplyColMajorAt(palette.jointWorlds, o, palette.inverseBindMatrices, o, palette.linear, o);
      this.jointReads += 1;
      this.markDirty(palette);
    }
  }
  drainJointSpan(
    entities: ArrayLike<unknown>,
    length: number,
    getWorlds: () => ArrayLike<number>,
  ): void {
    let worlds: ArrayLike<number> | undefined;
    for (let i = 0; i < length; i++) {
      const jNum = Number(entities[i]);
      if (!this.jointUses.has(jNum)) continue;
      worlds ??= getWorlds();
      this.moveJoint(jNum, worlds, i * 16);
    }
  }
  private releasePalette(palette: KernelSkinAlloc): void {
    palette.users -= 1;
    if (palette.users > 0) return;
    this.palettes.delete(palette.identity);
    if (palette.cpuManaged) {
      this.freeKeys.push(palette.key);
      for (let j = 0; j < palette.jointCount; j++) {
        const jNum = palette.joints[j] ?? 0;
        const uses = this.jointUses.get(jNum);
        if (!uses) continue;
        for (let i = uses.length - 1; i >= 0; i--) {
          if (uses[i]?.palette === palette) uses.splice(i, 1);
        }
        if (uses.length === 0) this.jointUses.delete(jNum);
      }
    } else {
      palette.clearSlab?.();
      palette.releaseRange?.();
    }
  }
  getActiveJointEntityNums(): ReadonlySet<number> {
    const out = new Set<number>();
    for (const p of this.palettes.values()) {
      if (p.cpuManaged || p.users <= 0) continue;
      for (let j = 0; j < p.jointCount; j++) {
        const jNum = p.joints[j];
        if (jNum !== undefined) out.add(jNum);
      }
    }
    return out;
  }
  unbindEntity(eNum: number): boolean {
    this.worldSpaceSkins.delete(eNum);
    const hadCustom = this.customSkins.delete(eNum);
    const palette = this.entityPalettes.get(eNum);
    if (palette) {
      this.entityPalettes.delete(eNum);
      this.releasePalette(palette);
      this.recordRebound(eNum);
    }
    return Boolean(palette) || hadCustom;
  }
  removeEntity(eNum: number): boolean {
    const had = this.unbindEntity(eNum);
    const st = this.velocityStates.get(eNum);
    if (st) {
      this.retainedAssets?.destroyBuffer(st.bufs[0]);
      this.retainedAssets?.destroyBuffer(st.bufs[1]);
      this.velocityStates.delete(eNum);
    }
    return had;
  }
  private applyCustomBinding(
    eNum: number,
    custom: {
      readonly skinKey?: KernelResourceKey;
      readonly skinSlot?: number;
      readonly skinInLocalSpace?: boolean;
    },
  ): KernelResolvedSkin {
    const prev = this.entityPalettes.get(eNum);
    if (prev) {
      this.entityPalettes.delete(eNum);
      this.releasePalette(prev);
    }
    const local = custom.skinInLocalSpace === true;
    if (local) this.worldSpaceSkins.delete(eNum);
    else this.worldSpaceSkins.add(eNum);
    this.customSkins.add(eNum);
    return {
      skinSlot: custom.skinSlot ?? 0,
      skinKey: custom.skinKey,
      useEntityWorld: local,
      skinInLocalSpace: local,
    };
  }
  private createSharedPalette(
    identity: string,
    jc: number,
    skRev: number,
    sk: CachedSkeletonEntry,
    info: KernelSkinMembershipInput,
    cpuManaged: boolean,
    params: {
      readonly allocateSkinRange: (jc: number) => number;
      readonly releaseSkinRange?: ((off: number, jc: number) => void) | undefined;
      readonly bindSlabJoints: (
        slabKey: number,
        joints: readonly number[],
        off: number,
        ibms: Float32Array,
      ) => void;
      readonly clearSlabJoints: (slabKey: number) => void;
      readonly readJointWorld: (jointEntityNum: number, out: Float32Array) => void;
    },
  ): KernelSkinAlloc {
    const id = ++this.nextPaletteId;
    const floats = cpuManaged ? jc * 16 : 0;
    const joints = new Uint32Array(jc);
    for (let j = 0; j < jc; j++) joints[j] = Number(info.joints[j]);
    const palette: KernelSkinAlloc = {
      id,
      key: cpuManaged ? (this.freeKeys.pop() ?? `ecs-skin:${++this.nextKey}`) : `slab-skin:${id}`,
      identity,
      skeletonHandle: info.skeleton,
      skeletonRevision: skRev,
      inverseBindMatrices: sk.inverseBindMatrices,
      shadowCapsules: sk.shadowCapsules,
      joints,
      jointCount: jc,
      affinePoint: info.affinePoint,
      dualQuaternion: info.dualQuaternion,
      cpuManaged,
      jointWorlds: new Float32Array(floats),
      linear: new Float32Array(floats),
      matrices: new Float32Array(floats),
      skinSlot: 0,
      jointOffset: 0,
      revision: 0,
      fallbackJoint: -1,
      dirty: false,
      users: 0,
      capsules: undefined,
    };
    if (cpuManaged) {
      for (let j = 0; j < jc; j++) {
        const jNum = joints[j] ?? 0;
        const o = j * 16;
        params.readJointWorld(jNum, this.jointScratch);
        palette.jointWorlds.set(this.jointScratch, o);
        multiplyColMajorAt(palette.jointWorlds, o, sk.inverseBindMatrices, o, palette.linear, o);
        this.jointReads += 1;
        const uses = this.jointUses.get(jNum);
        if (!uses) this.jointUses.set(jNum, [{ palette, slot: j }]);
        else uses.push({ palette, slot: j });
      }
      this.markDirty(palette);
    } else {
      const off = params.allocateSkinRange(jc);
      palette.jointOffset = off;
      palette.skinSlot = off + 1;
      palette.clearSlab = () => params.clearSlabJoints(-id);
      const relRange = params.releaseSkinRange;
      if (relRange) palette.releaseRange = () => relRange(off, jc);
      params.bindSlabJoints(-id, Array.from(joints), off, sk.inverseBindMatrices);
    }
    this.palettes.set(identity, palette);
    return palette;
  }
  private matchesPaletteBinding(
    current: KernelSkinAlloc | undefined,
    info: KernelSkinMembershipInput,
    skRev: number,
    cpuManaged: boolean,
    jc: number,
  ): current is KernelSkinAlloc {
    if (!current) return false;
    return (
      current.skeletonHandle === info.skeleton &&
      current.skeletonRevision === skRev &&
      current.affinePoint === info.affinePoint &&
      current.dualQuaternion === info.dualQuaternion &&
      current.cpuManaged === cpuManaged &&
      samePaletteJoints(current.joints, info.joints, jc)
    );
  }
  private toResolvedSkin(
    palette: KernelSkinAlloc,
    cpuManaged: boolean,
    affinePoint: boolean,
    localSpaceOnPvt = false,
  ): KernelResolvedSkin {
    const skinInLocalSpace = localSpaceOnPvt && !affinePoint;
    if (cpuManaged) {
      return { skinSlot: 0, skinKey: palette.key, useEntityWorld: affinePoint, skinInLocalSpace };
    }
    return { skinSlot: palette.skinSlot, useEntityWorld: affinePoint, skinInLocalSpace };
  }
  private readSkeletonRevision(
    skeleton: number,
    reg: Parameters<typeof readCachedSkeletonAsset>[1],
  ): number | undefined {
    const rr = reg?.revision?.(skeleton as unknown as T.AssetHandle);
    if (reg?.revision && !rr?.ok) return undefined;
    return rr?.ok && typeof rr.value === 'number' ? rr.value : 0;
  }
  private markSkinSpace(eNum: number, affinePoint: boolean): void {
    this.customSkins.delete(eNum);
    if (affinePoint) this.worldSpaceSkins.delete(eNum);
    else this.worldSpaceSkins.add(eNum);
  }
  tryReuseEntityBinding(
    eNum: number,
    supportsScene4Bgl: boolean,
    skeleton: number,
    affinePoint: boolean,
    dualQuaternion: boolean,
    joints: ArrayLike<number>,
    reg: Parameters<typeof readCachedSkeletonAsset>[1],
    localSpaceOnPvt = false,
  ): KernelResolvedSkin | undefined {
    const current = this.entityPalettes.get(eNum);
    if (!current || !(skeleton > 0) || joints.length === 0) return undefined;
    const cpuManaged = dualQuaternion || !supportsScene4Bgl;
    if (
      current.skeletonHandle !== skeleton ||
      current.affinePoint !== affinePoint ||
      current.dualQuaternion !== dualQuaternion ||
      current.cpuManaged !== cpuManaged
    ) {
      return undefined;
    }
    const skRev = this.readSkeletonRevision(skeleton, reg);
    if (skRev === undefined || current.skeletonRevision !== skRev) return undefined;
    const sk = readCachedSkeletonAsset(
      this.skeletonCache,
      reg,
      skeleton as unknown as T.AssetHandle,
      skeleton,
      skRev,
    );
    if (!sk) return undefined;
    const skJoints = sk.jointCount ?? Math.floor(sk.inverseBindMatrices.length / 16);
    const jc = Math.min(skJoints, joints.length);
    if (jc <= 0 || !samePaletteJoints(current.joints, joints, jc)) return undefined;
    this.markSkinSpace(eNum, affinePoint);
    return this.toResolvedSkin(current, cpuManaged, affinePoint, localSpaceOnPvt);
  }
  private readSkeletonJointCount(sk: CachedSkeletonEntry, jointLength: number): number {
    return Math.min(sk.jointCount ?? Math.floor(sk.inverseBindMatrices.length / 16), jointLength);
  }
  private installResolvedPalette(
    eNum: number,
    current: KernelSkinAlloc | undefined,
    info: KernelSkinMembershipInput,
    skRev: number,
    sk: CachedSkeletonEntry,
    jc: number,
    cpuManaged: boolean,
    params: Parameters<KernelSkinPaletteManager['resolveEntityBinding']>[0],
  ): KernelResolvedSkin {
    if (this.matchesPaletteBinding(current, info, skRev, cpuManaged, jc)) {
      return this.toResolvedSkin(current, cpuManaged, info.affinePoint, params.localSpaceOnPvt);
    }
    const identity = buildPaletteIdentity(
      info.skeleton,
      info.affinePoint,
      info.dualQuaternion,
      cpuManaged,
      info.joints,
      jc,
    );
    const palette =
      this.palettes.get(identity) ??
      this.createSharedPalette(identity, jc, skRev, sk, info, cpuManaged, params);
    if (current) this.releasePalette(current);
    palette.users += 1;
    this.entityPalettes.set(eNum, palette);
    this.recordRebound(eNum);
    return this.toResolvedSkin(palette, cpuManaged, info.affinePoint, params.localSpaceOnPvt);
  }
  resolveEntityBinding(params: {
    readonly eNum: number;
    readonly supportsScene4Bgl: boolean;
    readonly custom:
      | {
          readonly skinKey?: KernelResourceKey;
          readonly skinSlot?: number;
          readonly skinInLocalSpace?: boolean;
        }
      | undefined;
    readonly info: KernelSkinMembershipInput | undefined;
    readonly reg: Parameters<typeof readCachedSkeletonAsset>[1];
    readonly allocateSkinRange: (jc: number) => number;
    readonly releaseSkinRange?: ((off: number, jc: number) => void) | undefined;
    readonly bindSlabJoints: (
      slabKey: number,
      joints: readonly number[],
      off: number,
      ibms: Float32Array,
    ) => void;
    readonly clearSlabJoints: (slabKey: number) => void;
    readonly readJointWorld: (jointEntityNum: number, out: Float32Array) => void;
    readonly localSpaceOnPvt?: boolean | undefined;
  }): KernelResolvedSkin {
    const { eNum, custom, info } = params;
    if (custom?.skinSlot !== undefined || custom?.skinKey !== undefined) {
      const resolved = this.applyCustomBinding(eNum, custom);
      return params.localSpaceOnPvt && !resolved.useEntityWorld
        ? { ...resolved, skinInLocalSpace: true }
        : resolved;
    }
    if (!info || !(info.skeleton > 0) || info.joints.length === 0) {
      this.removeEntity(eNum);
      return KERNEL_NO_SKIN;
    }
    const skRev = this.readSkeletonRevision(info.skeleton, params.reg);
    const sk =
      skRev !== undefined
        ? readCachedSkeletonAsset(
            this.skeletonCache,
            params.reg,
            info.skeleton as unknown as T.AssetHandle,
            info.skeleton,
            skRev,
          )
        : undefined;
    const jc = sk ? this.readSkeletonJointCount(sk, info.joints.length) : 0;
    if (skRev === undefined || !sk || jc <= 0) {
      this.removeEntity(eNum);
      return KERNEL_NO_SKIN;
    }
    this.markSkinSpace(eNum, info.affinePoint);
    return this.installResolvedPalette(
      eNum,
      this.entityPalettes.get(eNum),
      info,
      skRev,
      sk,
      jc,
      info.dualQuaternion || !params.supportsScene4Bgl,
      params,
    );
  }
  drainChangedGlobalQuery(
    q:
      | {
          readonly ok: boolean;
          readonly value?: {
            markObserved(): void;
            spans():
              | {
                  readonly ok: true;
                  readonly value: Iterable<{
                    readonly entities: ArrayLike<unknown>;
                    readonly length: number;
                    get(c: never): { readonly world: ArrayLike<number> };
                  }>;
                }
              | { readonly ok: false };
            forEach(
              fn: (row: {
                readonly entity: unknown;
                get(c: never): { readonly world: ArrayLike<number> };
              }) => void,
            ): void;
          };
        }
      | undefined,
    gtComp: unknown,
  ): void {
    if (!q?.ok || !q.value) return;
    if (!this.hasCpuJointUses) {
      q.value.markObserved();
      return;
    }
    const spans = q.value.spans();
    if (!spans.ok) {
      q.value.forEach((row) => {
        this.moveJoint(Number(row.entity), row.get(gtComp as never).world, 0);
      });
      return;
    }
    for (const s of spans.value) {
      this.drainJointSpan(s.entities, s.length, () => s.get(gtComp as never).world);
    }
  }
  syncStandaloneCpu<TEntity>(params: {
    readonly reg: Parameters<typeof readCachedSkeletonAsset>[1];
    readonly epoch: number;
    readonly prevEpoch: number;
    readonly gtComp: unknown;
    readonly gtMovesQ: Parameters<KernelSkinPaletteManager['drainChangedGlobalQuery']>[0];
    readonly skinsForEach: (fn: (entity: TEntity) => void) => void;
    readonly editsForEach: (fn: (entity: TEntity) => void) => void;
    readonly editsMarkObserved: () => void;
    readonly readMembership: (entity: TEntity) => KernelSkinMembershipInput | undefined;
    readonly readJointWorld: (jNum: number, out: Float32Array) => void;
    readonly setSkinPalette: (
      k: KernelResourceKey,
      m: Float32Array,
      c: number,
      encoding?: 'linear',
    ) => number;
    readonly encodeDqs: (palette: Float32Array, jointCount: number) => number;
  }): { readonly nextEpoch: number; readonly rebound: ReadonlySet<TEntity> | undefined } {
    this.beginFrame();
    const skelChanged = this.pollSkeletons(params.reg) !== undefined;
    this.drainChangedGlobalQuery(params.gtMovesQ, params.gtComp);
    const bind = (entity: TEntity): void => {
      this.resolveEntityBinding({
        eNum: Number(entity),
        supportsScene4Bgl: false,
        custom: undefined,
        info: params.readMembership(entity),
        reg: params.reg,
        allocateSkinRange: () => 0,
        bindSlabJoints: () => {},
        clearSlabJoints: () => {},
        readJointWorld: params.readJointWorld,
      });
    };
    if (skelChanged || params.epoch !== params.prevEpoch) {
      const seen = new Set<number>();
      params.skinsForEach((entity) => {
        seen.add(Number(entity));
        bind(entity);
      });
      params.editsMarkObserved();
      for (const eNum of this.trackedEntityNums()) {
        if (!seen.has(eNum)) this.unbindEntity(eNum);
      }
      this.pruneUnusedSkeletons();
    } else {
      params.editsForEach((entity) => {
        bind(entity);
      });
    }
    this.flushCpuPalettes(params.setSkinPalette, params.encodeDqs);
    return {
      nextEpoch: params.epoch,
      rebound: this.takeReboundEntities() as ReadonlySet<TEntity> | undefined,
    };
  }
  flushCpuPalettes(
    setSkinPalette: (
      k: KernelResourceKey,
      m: Float32Array,
      c: number,
      encoding?: 'linear',
    ) => number,
    encodeDqs: (palette: Float32Array, jointCount: number) => number,
  ): boolean {
    const dirty = this.dirty;
    for (let i = 0; i < dirty.length; i++) {
      const palette = dirty[i] as KernelSkinAlloc;
      palette.dirty = false;
      if (palette.users === 0 || !palette.cpuManaged) continue;
      this.paletteBuilds += 1;
      writeSharedPaletteCapsules(palette);
      const floats = palette.jointCount * 16;
      let next = palette.linear;
      if (palette.dualQuaternion) {
        if (this.scratchPalette.length < floats) this.scratchPalette = new Float32Array(floats);
        this.scratchPalette.set(palette.linear);
        palette.fallbackJoint = encodeDqs(this.scratchPalette, palette.jointCount);
        next = this.scratchPalette;
      } else {
        palette.fallbackJoint = -1;
      }
      if (palette.revision > 0 && palettesEqualExact(palette.matrices, next, floats)) continue;
      for (let i = 0; i < floats; i++) palette.matrices[i] = next[i] ?? 0;
      palette.revision += 1;
      // A DQS palette may temporarily contain matrices. Only a linear binding is stable.
      palette.skinSlot = setSkinPalette(
        palette.key,
        palette.matrices,
        palette.jointCount,
        palette.dualQuaternion ? undefined : 'linear',
      );
      this.uploads += 1;
    }
    this.dirty.length = 0;
    return this.uploads > 0;
  }
  inspect = (): SkinningInspection | undefined => {
    const skinned = this.entityPalettes.size + this.customSkins.size;
    if (skinned === 0) return undefined;
    let dualQuaternion = 0;
    const linearFallback: { entity: number; joint: number }[] = [];
    for (const [entity, palette] of this.entityPalettes) {
      if (!palette.dualQuaternion) continue;
      if (palette.fallbackJoint < 0) dualQuaternion += 1;
      else linearFallback.push({ entity, joint: palette.fallbackJoint });
    }
    return {
      skinned,
      palettes: this.palettes.size + this.customSkins.size,
      dualQuaternion,
      linearFallback,
      lastSync: {
        jointReads: this.jointReads,
        paletteBuilds: this.paletteBuilds,
        uploads: this.uploads,
      },
    };
  };
  private ensureVelState(
    eNum: number,
    jc: number,
    assets: SkinVelBufferApi,
    supportsCompute: boolean,
  ): SkinVelState | undefined {
    const minJ = supportsCompute ? jc : SKIN_VEL_UNIFORM_JOINTS;
    const ex = this.velocityStates.get(eNum);
    if (ex && ex.cap >= minJ) return ex;
    if (ex) {
      assets.destroyBuffer(ex.bufs[0]);
      assets.destroyBuffer(ex.bufs[1]);
      this.velocityStates.delete(eNum);
    }
    const cap = supportsCompute ? Math.max(jc, 32) : SKIN_VEL_UNIFORM_JOINTS;
    const usage = (supportsCompute ? SKIN_BUF_STORAGE : SKIN_BUF_UNIFORM) | SKIN_BUF_COPY_DST;
    const b0 = assets.createBuffer({ size: cap * 64, usage, label: `vel.skin.${eNum}.a` });
    if (!b0.ok) return undefined;
    const b1 = assets.createBuffer({ size: cap * 64, usage, label: `vel.skin.${eNum}.b` });
    if (!b1.ok) {
      assets.destroyBuffer(b0.value);
      return undefined;
    }
    const st: SkinVelState = {
      bufs: [b0.value, b1.value],
      cap,
      parity: 0,
      prev: new Float32Array(cap * 16),
      pending: new Float32Array(cap * 16),
      hasPrev: false,
      revision: 0,
      pendingRevision: 0,
      pendingFloats: 0,
      pendingChanged: false,
      prepared: false,
      pendingCpuManaged: false,
    };
    this.velocityStates.set(eNum, st);
    return st;
  }
  private writeVelPaletteSlot(
    buf: BufferId,
    assets: SkinVelBufferApi,
    matrices: Float32Array,
    jc: number,
    supportsCompute: boolean,
  ): void {
    const uploadJ = supportsCompute ? jc : SKIN_VEL_UNIFORM_JOINTS;
    const floats = uploadJ * 16;
    if (uploadJ === jc && matrices.length >= floats) {
      assets.writeBuffer(buf, 0, new Uint8Array(matrices.buffer, matrices.byteOffset, floats * 4));
      return;
    }
    if (this.scratchPalette.length < floats) this.scratchPalette = new Float32Array(floats);
    for (let i = 0, n = jc * 16; i < n; i++) this.scratchPalette[i] = matrices[i] ?? 0;
    for (let j = jc; j < uploadJ; j++) this.scratchPalette.set(SKIN_ID_MAT4, j * 16);
    const bytes = new Uint8Array(
      this.scratchPalette.buffer,
      this.scratchPalette.byteOffset,
      floats * 4,
    );
    assets.writeBuffer(buf, 0, bytes);
  }
  prepareVelocityDraw(
    eNum: number,
    palette: KernelSkinAlloc,
    assets: SkinVelBufferApi,
    supportsCompute: boolean,
    readJointWorld: (jointEntityNum: number, out: Float32Array) => void,
  ):
    | {
        readonly currJointsBuf: BufferId;
        readonly sceneJointOffset?: number;
        readonly prevJointsBuf: BufferId;
        readonly jointCount: number;
        readonly moved: boolean;
      }
    | undefined {
    this.retainedAssets = assets;
    const jc = supportsCompute
      ? palette.jointCount
      : Math.min(palette.jointCount, SKIN_VEL_UNIFORM_JOINTS);
    if (jc <= 0) return undefined;
    const st = this.ensureVelState(eNum, jc, assets, supportsCompute);
    if (!st) return undefined;
    const floats = jc * 16;
    let matrices: Float32Array;
    let changed: boolean;
    if (palette.cpuManaged) {
      if (palette.revision === 0) return undefined;
      matrices = palette.matrices;
      changed = st.hasPrev && st.revision !== palette.revision;
    } else {
      matrices = st.pending;
      for (let j = 0; j < jc; j++) {
        readJointWorld(palette.joints[j] ?? 0, this.jointScratch);
        multiplyColMajorAt(
          this.jointScratch,
          0,
          palette.inverseBindMatrices,
          j * 16,
          matrices,
          j * 16,
        );
      }
      changed = st.hasPrev && matricesDiffer1e5(matrices, st.prev, floats);
    }
    const prevIdx = st.parity;
    const currIdx = (st.parity ^ 1) as 0 | 1;
    let currBuf: BufferId;
    const prevBuf = st.bufs[prevIdx];
    if (!st.hasPrev) {
      this.writeVelPaletteSlot(prevBuf, assets, matrices, jc, supportsCompute);
      currBuf = prevBuf;
    } else if (changed) {
      currBuf = st.bufs[currIdx];
      this.writeVelPaletteSlot(currBuf, assets, matrices, jc, supportsCompute);
    } else {
      currBuf = prevBuf;
    }
    st.pendingRevision = palette.revision;
    st.pendingFloats = floats;
    st.pendingChanged = changed;
    st.pendingCpuManaged = palette.cpuManaged;
    st.prepared = true;
    return {
      // The CPU copy remains the transactional history for the next frame.
      // For scene-backed draws the raster position must use the published slab.
      ...(!palette.cpuManaged && supportsCompute ? { sceneJointOffset: palette.jointOffset } : {}),
      currJointsBuf: currBuf,
      prevJointsBuf: prevBuf,
      jointCount: jc,
      moved: changed,
    };
  }
  finishVelocity(submitted: boolean): void {
    for (const [k, st] of this.velocityStates) {
      if (!st.prepared) {
        if (submitted) {
          this.retainedAssets?.destroyBuffer(st.bufs[0]);
          this.retainedAssets?.destroyBuffer(st.bufs[1]);
          this.velocityStates.delete(k);
        }
        continue;
      }
      if (submitted) {
        if (!st.hasPrev) {
          st.hasPrev = true;
          st.revision = st.pendingRevision;
          if (!st.pendingCpuManaged) st.prev.set(st.pending.subarray(0, st.pendingFloats), 0);
        } else if (st.pendingChanged) {
          st.parity = (st.parity ^ 1) as 0 | 1;
          st.revision = st.pendingRevision;
          if (!st.pendingCpuManaged) st.prev.set(st.pending.subarray(0, st.pendingFloats), 0);
        }
      }
      st.prepared = false;
    }
  }
  pruneVelocityStates(seen?: ReadonlySet<number>): void {
    for (const [k, st] of this.velocityStates) {
      if (seen?.has(k)) continue;
      this.retainedAssets?.destroyBuffer(st.bufs[0]);
      this.retainedAssets?.destroyBuffer(st.bufs[1]);
      this.velocityStates.delete(k);
    }
  }
  resetVelocity(): void {
    this.pruneVelocityStates();
  }
  clear(disposeAll = false): void {
    for (const palette of this.palettes.values()) {
      if (palette.cpuManaged) {
        if (!disposeAll) this.freeKeys.push(palette.key);
      } else {
        palette.clearSlab?.();
        palette.releaseRange?.();
      }
    }
    if (disposeAll) {
      this.freeKeys.length = 0;
      this.nextKey = 0;
    }
    for (const c of [
      this.worldSpaceSkins,
      this.entityPalettes,
      this.palettes,
      this.jointUses,
      this.customSkins,
      this.skeletonCache,
    ]) {
      c.clear();
    }
    this.dirty.length = 0;
    this.reboundEntities = undefined;
    this.jointReads = this.paletteBuilds = this.uploads = 0;
    this.resetVelocity();
  }
}
export interface VelocitySkinDrawContext {
  readonly manager: KernelSkinPaletteManager;
  readonly assets: SkinVelBufferApi;
  readonly supportsCompute: boolean;
  readonly preViewTranslation?: readonly [number, number, number] | undefined;
  readonly readJointWorld: (jointEntityNum: number, out: Float32Array) => void;
}
export type VelocityInstances =
  | readonly SceneVelocityDrawItem[]
  | {
      readonly count: number;
      readonly resolveDraw: (ordinal: number, section: number) => SceneVelocityDrawItem | undefined;
    };

type VelocitySubmeshRange = {
  section?: number;
  objectId?: number | undefined;
  firstIndex: number;
  indexCount: number;
  cullMode?: 'back' | 'front' | 'none' | undefined;
};

function resolveSubmeshVelocityCull<TMat>(
  submeshIndex: number,
  mat: TMat | undefined,
  admittedCull: ((submesh: number) => VelocitySubmeshRange['cullMode']) | undefined,
  currModel: Float32Array | undefined,
  isSkinned: boolean | undefined,
): VelocitySubmeshRange['cullMode'] {
  const admitted = admittedCull?.(submeshIndex);
  if (admitted !== undefined) return admitted;
  if (currModel === undefined) return undefined;
  return resolveVelocityCullMode(
    resolveMaterialVelocityCullMode(mat as T.MaterialAsset | undefined),
    currModel,
    isSkinned === true,
  );
}

function appendSubmeshVelocityRange(
  ranges: VelocitySubmeshRange[],
  section: number,
  firstIndex: number,
  indexCount: number,
  objectIdForSection: ((index: number) => number | undefined) | undefined,
  cullMode: VelocitySubmeshRange['cullMode'],
): void {
  const prev = ranges[ranges.length - 1];
  const objectId = objectIdForSection?.(section);
  // An unresolved cluster section needs its own member lookup, even if adjacent.
  if (objectIdForSection && objectId === undefined) {
    ranges.push({ firstIndex, indexCount, section, cullMode });
  } else if (
    prev &&
    prev.objectId === objectId &&
    prev.cullMode === cullMode &&
    prev.firstIndex + prev.indexCount === firstIndex
  ) {
    prev.indexCount += indexCount;
  } else {
    ranges.push({ firstIndex, indexCount, objectId, cullMode });
  }
}

export function resolveOpaqueVelocitySubmeshRanges<TMat>(
  subs: readonly KernelBridgeSubmeshMeta[] | undefined,
  defs: readonly (number | undefined)[] | undefined,
  matHandles: readonly number[],
  readMat: (h: number) => TMat | undefined,
  isExtraNonOpaque: (m: TMat) => boolean,
  objectIdForSection?: ((index: number) => number | undefined) | undefined,
  admittedCull?: (submesh: number) => VelocitySubmeshRange['cullMode'],
  currModel?: Float32Array,
  isSkinned?: boolean,
): readonly VelocitySubmeshRange[] | undefined {
  const resolveMat = (slot: number) => {
    const mh = Number(matHandles[slot] ?? defs?.[slot] ?? 0);
    return mh > 0 ? readMat(mh) : undefined;
  };
  const isExcl = (m: TMat | undefined) =>
    (m !== undefined && isExtraNonOpaque(m)) || isNonOpaqueVelocityMaterial(m);
  if (!subs || subs.length <= 1)
    return isExcl(resolveMat(subs?.[0]?.materialSlotIndex ?? 0)) ? [] : undefined;
  let skipped = false;
  const ranges: VelocitySubmeshRange[] = [];
  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i];
    if (!sub || sub.indexCount <= 0) continue;
    const mat = resolveMat(sub.materialSlotIndex ?? i);
    if (isExcl(mat)) {
      skipped = true;
      continue;
    }
    const firstIndex = sub.firstIndex ?? sub.firstElement;
    const cullMode = resolveSubmeshVelocityCull(i, mat, admittedCull, currModel, isSkinned);
    appendSubmeshVelocityRange(ranges, i, firstIndex, sub.indexCount, objectIdForSection, cullMode);
  }
  return skipped || objectIdForSection !== undefined || ranges.length > 1 ? ranges : undefined;
}
// The admitted material already includes the front-face flip. Only infer it for unadmitted rows.
export function resolveVelocityCullMode(
  cullMode: 'back' | 'front' | 'none' | undefined,
  currModel: Float32Array,
  isSkinned: boolean,
): 'back' | 'front' | 'none' {
  const base = cullMode ?? 'back';
  if (base === 'none' || isSkinned) return base;
  if (isMirroredWorldMatrix(currModel)) {
    return base === 'front' ? 'back' : 'front';
  }
  return base;
}

function resolveEntityVelocityCull<TEntry>(
  eNum: number,
  entry: TEntry,
  currModel: Float32Array,
  isSkinned: boolean,
  extra: VelocityEntityExtraContext<TEntry> | undefined,
): 'back' | 'front' | 'none' {
  return (
    extra?.admittedCull?.(eNum, 0) ??
    resolveVelocityCullMode(extra?.getCullMode?.(eNum, entry), currModel, isSkinned)
  );
}

function resolveEntityVelocitySurfaceAndLod<TEntry>(
  eNum: number,
  entry: TEntry,
  skinCtx: VelocitySkinDrawContext | undefined,
  resolveCustomSurface:
    | ((
        eNum: number,
        entry: TEntry,
        mode: 'rigid' | 'skinned',
      ) => VelocityCustomSurfaceResolution | undefined)
    | undefined,
  extra: VelocityEntityExtraContext<TEntry> | undefined,
) {
  const alloc = skinCtx?.manager.get(eNum);
  const skinDraw =
    alloc && skinCtx
      ? skinCtx.manager.prepareVelocityDraw(
          eNum,
          alloc,
          skinCtx.assets,
          skinCtx.supportsCompute,
          skinCtx.readJointWorld,
        )
      : undefined;
  const customVel = resolveCustomSurface?.(eNum, entry, skinDraw ? 'skinned' : 'rigid');
  const lodChain =
    !skinDraw && customVel?.spec === undefined
      ? extra?.resolveGpuDrivenLodChain?.(eNum, entry)
      : undefined;
  const worldSkin = skinDraw !== undefined && !alloc?.affinePoint;
  const useClusterObjectId = !skinDraw && customVel?.spec === undefined;
  return { alloc, skinDraw, customVel, lodChain, worldSkin, useClusterObjectId };
}

function appendOpaqueVelocityDraws(
  draws: SceneVelocityDrawItem[],
  base: SceneVelocityDrawItem,
  ranges: readonly VelocitySubmeshRange[] | undefined,
): void {
  if (ranges === undefined) {
    draws.push(base);
    return;
  }
  for (const range of ranges) {
    draws.push({
      ...base,
      ...range,
      cullMode: range.cullMode ?? base.cullMode,
    });
  }
}

function appendInstanceVelocityDraws(
  draws: SceneVelocityDrawItem[],
  instances: VelocityInstances,
  ranges: readonly VelocitySubmeshRange[] | undefined,
): void {
  if (!('resolveDraw' in instances)) {
    for (const member of instances) appendOpaqueVelocityDraws(draws, member, ranges);
    return;
  }
  for (let i = 0; i < instances.count; i++) {
    if (!ranges) {
      const member = instances.resolveDraw(i, 0);
      if (member) draws.push(member);
      continue;
    }
    for (const range of ranges) {
      const member = instances.resolveDraw(i, range.section ?? 0);
      if (member)
        draws.push({
          ...member,
          firstIndex: range.firstIndex,
          indexCount: range.indexCount,
          cullMode: member.cullMode ?? range.cullMode,
        });
    }
  }
}

function pruneUnseenVelocityStates(
  velocityPrev: Map<number, Float32Array>,
  preparedPoses: Map<number, Float32Array> | undefined,
  seen: ReadonlySet<number>,
  skinCtx: VelocitySkinDrawContext | undefined,
): void {
  const destination = preparedPoses ?? velocityPrev;
  for (const k of destination.keys()) if (!seen.has(k)) destination.delete(k);
  if (!preparedPoses) skinCtx?.manager.pruneVelocityStates(seen);
}

function velocityTranslation(pvt: VelocitySkinDrawContext['preViewTranslation']) {
  if (!pvt) return undefined;
  const translated = SKIN_ID_MAT4.slice();
  translated[12] = pvt[0] || 0;
  translated[13] = pvt[1] || 0;
  translated[14] = pvt[2] || 0;
  return translated;
}

function outsideRigidVelocityView<TEntry extends { readonly meshHandle: number }>(
  eNum: number,
  entry: TEntry,
  eff: KernelResourceKey,
  pose: Float32Array,
  surface: ReturnType<typeof resolveEntityVelocitySurfaceAndLod>,
  extra: VelocityEntityExtraContext<TEntry> | undefined,
): boolean {
  if (
    !extra?.outsideView ||
    surface.alloc ||
    surface.lodChain ||
    eff !== entry.meshHandle ||
    surface.customVel?.spec ||
    surface.customVel?.hasAnimatedMotion
  )
    return false;
  return extra.outsideView(eNum, entry, pose) && !extra.hasUntrackedDisplacement?.(eNum, entry);
}

export interface VelocityCollectionOptions {
  readonly movingOnly?: boolean | undefined;
  readonly fullScan?: boolean | undefined;
  readonly didInstanceMove?: ((eNum: number) => boolean) | undefined;
}

function velocityItemNeedsVelocityPass(item: SceneVelocityDrawItem): boolean {
  return (
    item.writeVelocity || !item.motionValid || item.reactive > 0 || item.hasPixelAnimation === true
  );
}

function computeEntityAlwaysActiveFlags(
  hasSkinAlloc: boolean,
  customVel: VelocityCustomSurfaceResolution | undefined,
  matProps: ReturnType<NonNullable<VelocityEntityExtraContext<unknown>['resolveVelocityMaterial']>>,
  untrackedDisp: boolean,
  hasLodOrOverride: boolean,
): number {
  let flags: number = VelocityAlwaysActiveFlags.None;
  if (hasSkinAlloc) flags |= VelocityAlwaysActiveFlags.Skinned;
  if (customVel?.spec !== undefined || customVel?.hasAnimatedMotion === true) {
    flags |= VelocityAlwaysActiveFlags.CustomSurface;
  }
  if ((matProps?.reactive ?? 0) > 0 || matProps?.hasPixelAnimation === true) {
    flags |= VelocityAlwaysActiveFlags.ReactiveOrAnimated;
  }
  if (untrackedDisp) flags |= VelocityAlwaysActiveFlags.UntrackedDisplacement;
  if (hasLodOrOverride) flags |= VelocityAlwaysActiveFlags.GpuOverrideOrLod;
  return flags;
}

function stepEntityVelocityFromSource(
  velocityHistory: Map<number, Float32Array> | SceneVelocityData,
  eNum: number,
  pose: Float32Array,
  preparedPoses: Map<number, Float32Array> | undefined,
): SceneVelocityStepResult {
  if (velocityHistory instanceof SceneVelocityData) {
    return velocityHistory.stepEntity(eNum, pose);
  }
  const res = stepEntityVelocityPose(velocityHistory, eNum, pose, preparedPoses);
  return {
    currModel: res.currModel,
    prevModel: res.prevModel,
    moved: res.moved,
    settling: false,
    emitVelocity: res.moved,
  };
}

function pushVelocityDraws(
  out: SceneVelocityDrawItem[],
  items: readonly SceneVelocityDrawItem[],
  movingOnly: boolean,
  isOutside: boolean,
): void {
  if (isOutside) return;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as SceneVelocityDrawItem;
    if (!movingOnly || velocityItemNeedsVelocityPass(item)) out.push(item);
  }
}

function emitEntityVelocityDraws<TEntry extends { readonly meshHandle: number }>(
  eNum: number,
  entry: TEntry,
  rec: VelocityMeshRecordInput,
  eff: KernelResourceKey,
  curr: Float32Array,
  ctx: {
    readonly scopeKey: (k: KernelResourceKey) => KernelResourceKey;
    readonly getMeshRec: (k: KernelResourceKey) => VelocityMeshRecordInput | undefined;
    readonly velocityHistory: Map<number, Float32Array> | SceneVelocityData;
    readonly sceneData: SceneVelocityData | undefined;
    readonly skinCtx: VelocitySkinDrawContext | undefined;
    readonly getRenderLayers: ((eNum: number) => number | undefined) | undefined;
    readonly resolveCustomSurface:
      | ((
          eNum: number,
          entry: TEntry,
          mode: 'rigid' | 'skinned',
        ) => VelocityCustomSurfaceResolution | undefined)
      | undefined;
    readonly resolveObjectId: ((eNum: number, entry: TEntry) => number | undefined) | undefined;
    readonly extra: VelocityEntityExtraContext<TEntry> | undefined;
    readonly resolveInstances:
      | ((
          entity: number,
          base: SceneVelocityDrawItem,
          settling?: boolean,
        ) => VelocityInstances | undefined)
      | undefined;
    readonly preparedPoses: Map<number, Float32Array> | undefined;
    readonly collectionOptions: VelocityCollectionOptions | undefined;
    readonly translated: Float32Array | undefined;
    readonly writeAllStatic: boolean;
    readonly movingOnly: boolean;
    readonly seen: Set<number> | undefined;
    readonly draws: SceneVelocityDrawItem[];
    readonly entityDraws: SceneVelocityDrawItem[];
  },
): void {
  const surface = resolveEntityVelocitySurfaceAndLod(
    eNum,
    entry,
    ctx.skinCtx,
    ctx.resolveCustomSurface,
    ctx.extra,
  );
  const { alloc, skinDraw, customVel, lodChain, worldSkin } = surface;
  const pose = worldSkin ? (ctx.translated ?? SKIN_ID_MAT4) : curr;
  const step = stepEntityVelocityFromSource(ctx.velocityHistory, eNum, pose, ctx.preparedPoses);
  const { currModel, prevModel, moved, settling } = step;
  const isOutside = outsideRigidVelocityView(eNum, entry, eff, pose, surface, ctx.extra);
  const writeVelocity = ctx.movingOnly
    ? step.emitVelocity || ctx.writeAllStatic
    : moved || ctx.writeAllStatic;
  const applyTranslation = worldSkin && (ctx.translated !== undefined || moved);
  const cullMode = resolveEntityVelocityCull(eNum, entry, currModel, Boolean(skinDraw), ctx.extra);
  const matProps = ctx.extra?.resolveVelocityMaterial?.(eNum, entry);
  if (lodChain !== undefined) {
    ctx.seen?.add(eNum);
    ctx.entityDraws.length = 0;
    appendLodChainVelocityDraws(
      ctx.entityDraws,
      lodChain,
      ctx.scopeKey,
      ctx.getMeshRec,
      currModel,
      prevModel,
      writeVelocity,
      ctx.getRenderLayers?.(eNum),
      cullMode,
      matProps,
    );
    pushVelocityDraws(ctx.draws, ctx.entityDraws, ctx.movingOnly, isOutside);
    ctx.sceneData?.recordEvaluatedEntity(eNum, {
      moved,
      alwaysActiveFlags: VelocityAlwaysActiveFlags.GpuOverrideOrLod,
    });
    return;
  }
  const untrackedDisp = ctx.extra?.hasUntrackedDisplacement?.(eNum, entry) === true;
  const opaqueRanges = ctx.extra?.resolveOpaqueSubmeshRanges?.(
    eNum,
    entry,
    currModel,
    Boolean(skinDraw),
  );
  if (opaqueRanges?.length === 0) {
    ctx.sceneData?.stageSkip(eNum);
    return;
  }
  ctx.seen?.add(eNum);
  const objectId =
    opaqueRanges === undefined && surface.useClusterObjectId
      ? ctx.resolveObjectId?.(eNum, entry)
      : undefined;
  const baseItem = assembleVelocityDrawItem(
    rec,
    currModel,
    prevModel,
    writeVelocity,
    applyTranslation || Boolean(alloc?.affinePoint),
    skinDraw,
    customVel,
    ctx.getRenderLayers?.(eNum),
    objectId,
    cullMode,
    untrackedDisp,
    matProps,
    applyTranslation,
  );
  const members =
    isOutside && ctx.sceneData === undefined
      ? undefined
      : ctx.resolveInstances?.(eNum, baseItem, settling);
  ctx.entityDraws.length = 0;
  if (members) appendInstanceVelocityDraws(ctx.entityDraws, members, opaqueRanges);
  else appendOpaqueVelocityDraws(ctx.entityDraws, baseItem, opaqueRanges);
  pushVelocityDraws(ctx.draws, ctx.entityDraws, ctx.movingOnly, isOutside);
  if (ctx.sceneData !== undefined) {
    const instanceMoved =
      members !== undefined && ctx.collectionOptions?.didInstanceMove?.(eNum) === true;
    ctx.sceneData.recordEvaluatedEntity(eNum, {
      moved: moved || skinDraw?.moved === true || instanceMoved,
      alwaysActiveFlags: computeEntityAlwaysActiveFlags(
        Boolean(alloc),
        customVel,
        matProps,
        untrackedDisp,
        eff !== entry.meshHandle,
      ),
    });
  }
}

export function buildVelocityDrawsFromGlobalSlabs<
  TEntry extends { readonly meshHandle: number } = { readonly meshHandle: number },
>(
  entries: Iterable<[number, TEntry]>,
  isActiveEntity: (eNum: number) => boolean,
  getSlotMatrix: (eNum: number) => Float32Array | undefined,
  getOverrideMesh: (eNum: number) => KernelResourceKey | undefined,
  scopeKey: (k: KernelResourceKey) => KernelResourceKey,
  getMeshRec: (k: KernelResourceKey) => VelocityMeshRecordInput | undefined,
  velocityHistory: Map<number, Float32Array> | SceneVelocityData,
  skinCtx?: VelocitySkinDrawContext,
  getRenderLayers?: (eNum: number) => number | undefined,
  resolveCustomSurface?: (
    eNum: number,
    entry: TEntry,
    mode: 'rigid' | 'skinned',
  ) => VelocityCustomSurfaceResolution | undefined,
  resolveObjectId?: (eNum: number, entry: TEntry) => number | undefined,
  extra?: VelocityEntityExtraContext<TEntry>,
  resolveInstances?: (
    entity: number,
    base: SceneVelocityDrawItem,
    settling?: boolean,
  ) => VelocityInstances | undefined,
  preparedPoses?: Map<number, Float32Array>,
  collectionOptions?: VelocityCollectionOptions,
): SceneVelocityDrawItem[] {
  const sceneData = velocityHistory instanceof SceneVelocityData ? velocityHistory : undefined;
  const movingOnly = collectionOptions?.movingOnly === true;
  const fullScan = collectionOptions?.fullScan !== false;
  sceneData?.beginCollection(fullScan);
  const draws: SceneVelocityDrawItem[] = [];
  const entityDraws: SceneVelocityDrawItem[] = [];
  const seen = sceneData === undefined || fullScan ? new Set<number>() : undefined;
  const ctx = {
    scopeKey,
    getMeshRec,
    velocityHistory,
    sceneData,
    skinCtx,
    getRenderLayers,
    resolveCustomSurface,
    resolveObjectId,
    extra,
    resolveInstances,
    preparedPoses,
    collectionOptions,
    translated: velocityTranslation(skinCtx?.preViewTranslation),
    writeAllStatic: extra?.writeAllStaticVelocity === true,
    movingOnly,
    seen,
    draws,
    entityDraws,
  };

  for (const [eNum, entry] of entries) {
    if (!isActiveEntity(eNum) || extra?.shouldSkipEntity?.(eNum, entry)) {
      sceneData?.stageSkip(eNum);
      continue;
    }
    const curr = getSlotMatrix(eNum);
    if (!curr) {
      sceneData?.stageSkip(eNum);
      continue;
    }
    const eff = getOverrideMesh(eNum) ?? entry.meshHandle;
    const rec = getMeshRec(scopeKey(eff)) ?? getMeshRec(eff);
    if (!rec) {
      sceneData?.stageSkip(eNum);
      continue;
    }
    emitEntityVelocityDraws(eNum, entry, rec, eff, curr, ctx);
  }
  if (sceneData !== undefined) {
    if (fullScan && seen !== undefined) sceneData.stagePruneUnseen(seen);
  } else if (seen !== undefined) {
    pruneUnseenVelocityStates(
      velocityHistory as Map<number, Float32Array>,
      preparedPoses,
      seen,
      skinCtx,
    );
  }
  return draws;
}
