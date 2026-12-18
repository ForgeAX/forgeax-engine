import type { KernelResourceKey } from '@forgeax/engine-shader/kernel-srp';
import type * as T from '@forgeax/engine-types';
import type { KernelOwnedAssetApi } from '../contract.js';
import type { BufferId } from '../handles.js';
import type {
  SceneVelocityCustomSurfaceSpec,
  SceneVelocityDrawItem,
} from '../pipeline/features/scene-velocity-feature.js';
import type { SkinningInspection } from './contracts/inspection-types.js';
import { type CachedSkeletonEntry, readCachedSkeletonAsset } from './scene-helpers.js';

export const SKIN_ID_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const SKIN_VEL_UNIFORM_JOINTS = 255;
const SKIN_BUF_COPY_DST = 0x0008;
const SKIN_BUF_UNIFORM = 0x0040;
const SKIN_BUF_STORAGE = 0x0080;

function matricesDiffer1e5(a: Float32Array, b: Float32Array, floats: number): boolean {
  for (let i = 0; i < floats; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-5) return true;
  }
  return false;
}

export interface PublishedSkinPalette {
  readonly matrices: Float32Array;
  readonly jointCount: number;
  readonly revision: number;
}

export interface KernelSkinAlloc extends PublishedSkinPalette {
  readonly id: number;
  readonly key: string;
  readonly identity: string;
  readonly skeletonHandle: number;
  readonly skeletonRevision: number;
  readonly inverseBindMatrices: Float32Array;
  readonly shadowCapsules?: T.SkeletonAsset['shadowCapsules'] | undefined;
  readonly joints: Uint32Array;
  readonly jointCount: number;
  readonly affinePoint: boolean;
  readonly dualQuaternion: boolean;
  readonly cpuManaged: boolean;
  readonly jointWorlds: Float32Array;
  readonly linear: Float32Array;
  readonly matrices: Float32Array;
  skinSlot: number;
  jointOffset: number;
  revision: number;
  fallbackJoint: number;
  dirty: boolean;
  users: number;
  capsules: Float32Array | undefined;
  clearSlab?: (() => void) | undefined;
  releaseRange?: (() => void) | undefined;
}

interface SkinJointUse {
  readonly palette: KernelSkinAlloc;
  readonly slot: number;
}

interface SkinVelState {
  readonly bufs: readonly [BufferId, BufferId];
  readonly cap: number;
  parity: 0 | 1;
  readonly prev: Float32Array;
  hasPrev: boolean;
  revision: number;
  settled: boolean;
}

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

export interface KernelSkinMembershipInput {
  readonly skeleton: number;
  readonly affinePoint: boolean;
  readonly dualQuaternion: boolean;
  readonly joints: ArrayLike<number>;
}

function multiplyColMajorAt(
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

function palettesEqualExact(a: Float32Array, b: Float32Array, length: number): boolean {
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function samePaletteJoints(joints: Uint32Array, input: ArrayLike<number>, count: number): boolean {
  if (joints.length !== count) return false;
  for (let j = 0; j < count; j++) {
    if (joints[j] !== Number(input[j])) return false;
  }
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
  const [m0, m1, m2] = [m[o] as number, m[o + 1] as number, m[o + 2] as number];
  const [m4, m5, m6] = [m[o + 4] as number, m[o + 5] as number, m[o + 6] as number];
  const [m8, m9, m10] = [m[o + 8] as number, m[o + 9] as number, m[o + 10] as number];
  const [m12, m13, m14] = [m[o + 12] as number, m[o + 13] as number, m[o + 14] as number];
  const [ax, ay, az] = [shapes[s] as number, shapes[s + 1] as number, shapes[s + 2] as number];
  const [bx, by, bz] = [shapes[s + 3] as number, shapes[s + 4] as number, shapes[s + 5] as number];
  const maxScale = Math.sqrt(
    Math.max(
      m0 * m0 + m1 * m1 + m2 * m2,
      m4 * m4 + m5 * m5 + m6 * m6,
      m8 * m8 + m9 * m9 + m10 * m10,
    ),
  );
  out[d] = m0 * ax + m4 * ay + m8 * az + m12;
  out[d + 1] = m1 * ax + m5 * ay + m9 * az + m13;
  out[d + 2] = m2 * ax + m6 * ay + m10 * az + m14;
  out[d + 3] = Math.max(0, (shapes[s + 6] as number) * maxScale);
  out[d + 4] = m0 * bx + m4 * by + m8 * bz + m12;
  out[d + 5] = m1 * bx + m5 * by + m9 * bz + m13;
  out[d + 6] = m2 * bx + m6 * by + m10 * bz + m14;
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
    return [...this.entityPalettes.keys()];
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
    let invalidated: number[] | undefined;
    for (const [key, cached] of [...this.skeletonCache]) {
      const rr = reg?.revision?.(key as unknown as T.AssetHandle);
      if (rr?.ok && rr.value === cached.revision) continue;
      this.skeletonCache.delete(key);
      for (const [eNum, palette] of [...this.entityPalettes]) {
        if (palette.skeletonHandle === key) {
          this.unbindEntity(eNum);
          invalidated ??= [];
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
    for (const key of [...this.skeletonCache.keys()]) {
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

  private resolveValidatedSkeleton(
    info: KernelSkinMembershipInput,
    reg: Parameters<typeof readCachedSkeletonAsset>[1],
  ): { readonly sk: CachedSkeletonEntry; readonly skRev: number; readonly jc: number } | undefined {
    const skH = info.skeleton as unknown as T.AssetHandle;
    const rr = reg?.revision?.(skH);
    if (reg?.revision && !rr?.ok) return undefined;
    const skRev = rr?.ok && typeof rr.value === 'number' ? rr.value : 0;
    const sk = readCachedSkeletonAsset(this.skeletonCache, reg, skH, info.skeleton, skRev);
    if (!sk) return undefined;
    const skJoints = sk.jointCount ?? Math.floor(sk.inverseBindMatrices.length / 16);
    const jc = Math.min(skJoints, info.joints.length);
    return jc > 0 ? { sk, skRev, jc } : undefined;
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
  ): KernelResolvedSkin {
    return {
      skinSlot: cpuManaged ? 0 : palette.skinSlot,
      ...(cpuManaged ? { skinKey: palette.key } : {}),
      useEntityWorld: affinePoint,
      skinInLocalSpace: false,
    };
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
  }): KernelResolvedSkin {
    const { eNum, custom, info } = params;
    if (custom?.skinSlot !== undefined || custom?.skinKey !== undefined) {
      return this.applyCustomBinding(eNum, custom);
    }
    if (!info || !(info.skeleton > 0) || info.joints.length === 0) {
      this.removeEntity(eNum);
      return KERNEL_NO_SKIN;
    }
    const resolved = this.resolveValidatedSkeleton(info, params.reg);
    if (!resolved) {
      this.removeEntity(eNum);
      return KERNEL_NO_SKIN;
    }
    this.customSkins.delete(eNum);
    if (info.affinePoint) this.worldSpaceSkins.delete(eNum);
    else this.worldSpaceSkins.add(eNum);
    const cpuManaged = info.dualQuaternion || !params.supportsScene4Bgl;
    const current = this.entityPalettes.get(eNum);
    if (this.matchesPaletteBinding(current, info, resolved.skRev, cpuManaged, resolved.jc)) {
      return this.toResolvedSkin(current, cpuManaged, info.affinePoint);
    }
    const identity = buildPaletteIdentity(
      info.skeleton,
      info.affinePoint,
      info.dualQuaternion,
      cpuManaged,
      info.joints,
      resolved.jc,
    );
    const palette =
      this.palettes.get(identity) ??
      this.createSharedPalette(
        identity,
        resolved.jc,
        resolved.skRev,
        resolved.sk,
        info,
        cpuManaged,
        params,
      );
    if (current) this.releasePalette(current);
    palette.users += 1;
    this.entityPalettes.set(eNum, palette);
    this.recordRebound(eNum);
    return this.toResolvedSkin(palette, cpuManaged, info.affinePoint);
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
    readonly setSkinPalette: (k: KernelResourceKey, m: Float32Array, c: number) => number;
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
    setSkinPalette: (k: KernelResourceKey, m: Float32Array, c: number) => number,
    encodeDqs: (palette: Float32Array, jointCount: number) => number,
  ): boolean {
    for (const palette of this.dirty) {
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
      palette.skinSlot = setSkinPalette(palette.key, palette.matrices, palette.jointCount);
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
      hasPrev: false,
      revision: 0,
      settled: false,
    };
    this.velocityStates.set(eNum, st);
    return st;
  }

  private writeVelPalette(
    st: SkinVelState,
    assets: SkinVelBufferApi,
    matrices: Float32Array,
    jc: number,
    supportsCompute: boolean,
  ): void {
    const uploadJ = supportsCompute ? jc : SKIN_VEL_UNIFORM_JOINTS;
    const floats = uploadJ * 16;
    if (this.scratchPalette.length < floats) this.scratchPalette = new Float32Array(floats);
    for (let i = 0, n = jc * 16; i < n; i++) this.scratchPalette[i] = matrices[i] ?? 0;
    for (let j = jc; j < uploadJ; j++) this.scratchPalette.set(SKIN_ID_MAT4, j * 16);
    const bytes = new Uint8Array(
      this.scratchPalette.buffer,
      this.scratchPalette.byteOffset,
      floats * 4,
    );
    assets.writeBuffer(st.bufs[st.parity], 0, bytes);
    st.parity = st.parity === 0 ? 1 : 0;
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
    if (palette.cpuManaged) {
      if (palette.revision === 0) return undefined;
      let moved = false;
      if (!st.hasPrev) {
        this.writeVelPalette(st, assets, palette.matrices, jc, supportsCompute);
        this.writeVelPalette(st, assets, palette.matrices, jc, supportsCompute);
        st.hasPrev = true;
        st.settled = true;
      } else if (st.revision !== palette.revision) {
        this.writeVelPalette(st, assets, palette.matrices, jc, supportsCompute);
        st.settled = false;
        moved = true;
      } else if (!st.settled) {
        this.writeVelPalette(st, assets, palette.matrices, jc, supportsCompute);
        st.settled = true;
      }
      st.revision = palette.revision;
      const currIdx = st.parity === 0 ? 1 : 0;
      return {
        currJointsBuf: st.bufs[currIdx],
        prevJointsBuf: st.bufs[st.parity],
        jointCount: jc,
        moved,
      };
    }
    const floats = jc * 16;
    const linear = new Float32Array(floats);
    for (let j = 0; j < jc; j++) {
      readJointWorld(palette.joints[j] ?? 0, this.jointScratch);
      multiplyColMajorAt(this.jointScratch, 0, palette.inverseBindMatrices, j * 16, linear, j * 16);
    }
    let moved = false;
    if (!st.hasPrev) {
      this.writeVelPalette(st, assets, linear, jc, supportsCompute);
      this.writeVelPalette(st, assets, linear, jc, supportsCompute);
      st.hasPrev = true;
      st.settled = true;
    } else if (matricesDiffer1e5(linear, st.prev, floats)) {
      this.writeVelPalette(st, assets, linear, jc, supportsCompute);
      st.settled = false;
      moved = true;
    } else if (!st.settled) {
      this.writeVelPalette(st, assets, linear, jc, supportsCompute);
      st.settled = true;
    }
    st.prev.set(linear, 0);
    const currIdx = st.parity === 0 ? 1 : 0;
    return {
      currJointsBuf: st.bufs[currIdx],
      prevJointsBuf: st.bufs[st.parity],
      jointCount: jc,
      moved,
    };
  }

  pruneVelocityStates(seen: ReadonlySet<number>): void {
    for (const [k, st] of this.velocityStates) {
      if (!seen.has(k)) {
        this.retainedAssets?.destroyBuffer(st.bufs[0]);
        this.retainedAssets?.destroyBuffer(st.bufs[1]);
        this.velocityStates.delete(k);
      }
    }
  }

  resetVelocity(): void {
    for (const st of this.velocityStates.values()) {
      this.retainedAssets?.destroyBuffer(st.bufs[0]);
      this.retainedAssets?.destroyBuffer(st.bufs[1]);
    }
    this.velocityStates.clear();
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
    this.worldSpaceSkins.clear();
    this.entityPalettes.clear();
    this.palettes.clear();
    this.jointUses.clear();
    this.dirty.length = 0;
    this.customSkins.clear();
    this.reboundEntities = undefined;
    this.jointReads = 0;
    this.paletteBuilds = 0;
    this.uploads = 0;
    this.resetVelocity();
    this.skeletonCache.clear();
  }
}

export interface VelocitySkinDrawContext {
  readonly manager: KernelSkinPaletteManager;
  readonly assets: SkinVelBufferApi;
  readonly supportsCompute: boolean;
  readonly readJointWorld: (jointEntityNum: number, out: Float32Array) => void;
}

export interface VelocityCustomSurfaceResolution {
  readonly spec?: SceneVelocityCustomSurfaceSpec | undefined;
  readonly materialReplaced: boolean;
  readonly hasAnimatedMotion: boolean;
}

export interface VelocityEntityExtraContext<TEntry> {
  readonly writeAllStaticVelocity?: boolean;
  readonly shouldSkipEntity?: (eNum: number, entry: TEntry) => boolean;
  readonly hasUntrackedDisplacement?: (eNum: number, entry: TEntry) => boolean;
  readonly getCullMode?: (eNum: number, entry: TEntry) => 'back' | 'front' | 'none' | undefined;
  readonly resolveGpuDrivenLodChain?: (
    eNum: number,
    entry: TEntry,
  ) =>
    | { readonly allMeshKeys: readonly number[]; readonly activeMeshKeys: ReadonlySet<number> }
    | undefined;
}

export type VelocityMeshRecordInput = Readonly<
  Record<'meshId' | 'vertexCount' | 'indexCount', number>
> & {
  readonly isUint32Index: boolean;
  readonly skinned?: boolean;
  readonly hasSplitStreams?: boolean;
  readonly hasExternalVb?: boolean;
  readonly vertexStrideBytes?: number;
};

function resolveVelocityVb0Stride(rec: VelocityMeshRecordInput): number | undefined {
  const s =
    rec.hasSplitStreams === true && rec.hasExternalVb !== true ? 12 : (rec.vertexStrideBytes ?? 12);
  return s > 12 ? s : undefined;
}

export function isNonOpaqueVelocityMaterial(mat: unknown): boolean {
  if (!mat || typeof mat !== 'object') return false;
  const m = mat as {
    readonly queue?: unknown;
    readonly alphaMode?: unknown;
    readonly values?: Readonly<Record<string, unknown>>;
    readonly passes?: readonly {
      readonly queue?: unknown;
      readonly renderState?: {
        readonly queue?: unknown;
        readonly depthWriteEnabled?: boolean;
        readonly blend?: unknown;
      };
    }[];
  };
  const p0 = m.passes?.[0];
  const rs = p0?.renderState;
  const q = [m.queue, p0?.queue, rs?.queue].find((v): v is number => typeof v === 'number');
  if (q !== undefined && q >= 3000) return true;
  if (m.alphaMode === 'blend' || m.alphaMode === 'premultiplied') return true;
  if (rs && (rs.depthWriteEnabled === false || rs.blend !== undefined)) return true;
  return typeof m.values?.transmission === 'number' && m.values.transmission > 0;
}

function assembleVelocityDrawItem(
  rec: VelocityMeshRecordInput,
  currModel: Float32Array,
  prevModel: Float32Array,
  moved: boolean,
  affinePoint: boolean,
  skinDraw: ReturnType<KernelSkinPaletteManager['prepareVelocityDraw']>,
  customVel: VelocityCustomSurfaceResolution | undefined,
  renderLayers: number | undefined,
  objectId?: number | undefined,
  cullMode?: 'back' | 'front' | 'none' | undefined,
  untrackedDisp = false,
): SceneVelocityDrawItem {
  const useId = Boolean(skinDraw) && !affinePoint;
  const vertexStrideBytes = resolveVelocityVb0Stride(rec);
  return {
    meshId: rec.meshId as never,
    ...(vertexStrideBytes !== undefined ? { vertexStrideBytes } : {}),
    vertexCount: rec.vertexCount,
    indexBuf: undefined,
    indexCount: rec.indexCount,
    isUint32: rec.isUint32Index,
    currModel: useId ? SKIN_ID_MAT4 : currModel,
    prevModel: useId ? SKIN_ID_MAT4 : prevModel,
    writeVelocity:
      moved ||
      untrackedDisp ||
      skinDraw?.moved === true ||
      customVel?.materialReplaced === true ||
      customVel?.hasAnimatedMotion === true,
    motionValid: !untrackedDisp && customVel?.materialReplaced !== true,
    reactive: 0,
    ...(objectId !== undefined ? { objectId } : {}),
    ...(renderLayers !== undefined ? { renderLayers } : {}),
    ...(cullMode !== undefined && cullMode !== 'back' ? { cullMode } : {}),
    ...(customVel?.spec !== undefined ? { customSurfaceVelocity: customVel.spec } : {}),
    ...(skinDraw
      ? {
          currJointsBuf: skinDraw.currJointsBuf,
          prevJointsBuf: skinDraw.prevJointsBuf,
          jointCount: skinDraw.jointCount,
        }
      : {}),
  };
}
function appendLodChainVelocityDraws(
  draws: SceneVelocityDrawItem[],
  lodChain: {
    readonly allMeshKeys: readonly KernelResourceKey[];
    readonly activeMeshKeys: ReadonlySet<KernelResourceKey>;
  },
  scopeKey: (k: KernelResourceKey) => KernelResourceKey,
  getMeshRec: (k: KernelResourceKey) => VelocityMeshRecordInput | undefined,
  currModel: Float32Array,
  prevModel: Float32Array,
  movedOrAll: boolean,
  renderLayers: number | undefined,
  cullMode: 'none' | 'front' | 'back' | undefined,
): void {
  for (const mk of lodChain.allMeshKeys) {
    const lRec = getMeshRec(scopeKey(mk)) ?? getMeshRec(mk);
    if (!lRec) continue;
    const baseItem = assembleVelocityDrawItem(
      lRec,
      currModel,
      prevModel,
      movedOrAll,
      false,
      undefined,
      undefined,
      renderLayers,
      undefined,
      cullMode,
    );
    draws.push({
      ...baseItem,
      instanceCount: lodChain.activeMeshKeys.has(mk) ? 1 : 0,
      useIndirect: true,
    });
  }
}

function stepEntityVelocityPose(
  velocityPrev: Map<number, Float32Array>,
  eNum: number,
  curr: Float32Array,
): { readonly currModel: Float32Array; readonly prevModel: Float32Array; readonly moved: boolean } {
  let prev = velocityPrev.get(eNum);
  let moved = false;
  if (!prev) {
    prev = new Float32Array(curr);
    velocityPrev.set(eNum, prev);
  } else {
    moved = matricesDiffer1e5(curr, prev, 16);
  }
  const currModel = new Float32Array(curr);
  const prevModel = new Float32Array(prev);
  prev.set(curr);
  return { currModel, prevModel, moved };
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
  const cullMode = extra?.getCullMode?.(eNum, entry);
  const lodChain =
    !skinDraw && customVel?.spec === undefined
      ? extra?.resolveGpuDrivenLodChain?.(eNum, entry)
      : undefined;
  return { alloc, skinDraw, customVel, cullMode, lodChain };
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
  velocityPrev: Map<number, Float32Array>,
  skinCtx?: VelocitySkinDrawContext,
  getRenderLayers?: (eNum: number) => number | undefined,
  resolveCustomSurface?: (
    eNum: number,
    entry: TEntry,
    mode: 'rigid' | 'skinned',
  ) => VelocityCustomSurfaceResolution | undefined,
  resolveObjectId?: (eNum: number, entry: TEntry) => number | undefined,
  extra?: VelocityEntityExtraContext<TEntry>,
): SceneVelocityDrawItem[] {
  const draws: SceneVelocityDrawItem[] = [];
  const seen = new Set<number>();
  for (const [eNum, entry] of entries) {
    if (!isActiveEntity(eNum) || extra?.shouldSkipEntity?.(eNum, entry)) continue;
    const curr = getSlotMatrix(eNum);
    const eff = getOverrideMesh(eNum) ?? entry.meshHandle;
    const rec = curr === undefined ? undefined : (getMeshRec(scopeKey(eff)) ?? getMeshRec(eff));
    if (!curr || !rec) continue;
    seen.add(eNum);
    const { currModel, prevModel, moved } = stepEntityVelocityPose(velocityPrev, eNum, curr);
    const { alloc, skinDraw, customVel, cullMode, lodChain } = resolveEntityVelocitySurfaceAndLod(
      eNum,
      entry,
      skinCtx,
      resolveCustomSurface,
      extra,
    );
    if (lodChain !== undefined) {
      appendLodChainVelocityDraws(
        draws,
        lodChain,
        scopeKey,
        getMeshRec,
        currModel,
        prevModel,
        moved || extra?.writeAllStaticVelocity === true,
        getRenderLayers?.(eNum),
        cullMode,
      );
      continue;
    }
    const untrackedDisp = extra?.hasUntrackedDisplacement?.(eNum, entry) === true;
    draws.push(
      assembleVelocityDrawItem(
        rec,
        currModel,
        prevModel,
        moved || extra?.writeAllStaticVelocity === true,
        Boolean(alloc?.affinePoint),
        skinDraw,
        customVel,
        getRenderLayers?.(eNum),
        !skinDraw && customVel?.spec === undefined ? resolveObjectId?.(eNum, entry) : undefined,
        cullMode,
        untrackedDisp,
      ),
    );
  }
  for (const k of velocityPrev.keys()) if (!seen.has(k)) velocityPrev.delete(k);
  skinCtx?.manager.pruneVelocityStates(seen);
  return draws;
}
