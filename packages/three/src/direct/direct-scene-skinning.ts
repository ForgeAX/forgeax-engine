import { mat4 } from '@forgeax/engine-math';
import { Skeleton } from 'three/src/Three.Core.js';
import { matsDiffer16At } from './direct-instanced-parity';
import { identityElements } from './direct-scene-geometry';
import type { DirectTransformCache } from './direct-transform-cache';

export interface CachedSkinSlot {
  readonly worldSpace: boolean;
  readonly bindMat: ArrayLike<number>;
  readonly bindInv: ArrayLike<number>;
  readonly boneCount: number;
  readonly boneMatsLength: number;
  readonly slot: number;
  readonly slice: Float32Array;
}

const skinMatScratch = new Float64Array(16);

export function matsEqual16(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isAffineMat4(m: ArrayLike<number>, offset = 0): boolean {
  return m[offset + 3] === 0 && m[offset + 7] === 0 && m[offset + 11] === 0 && m[offset + 15] === 1;
}

function writeAffineBindInvJoints(
  out: Float32Array,
  baseFloat: number,
  bindInv: ArrayLike<number>,
  boneMats: Float32Array,
  boneCount: number,
): void {
  const a00 = bindInv[0] as number;
  const a01 = bindInv[1] as number;
  const a02 = bindInv[2] as number;
  const a10 = bindInv[4] as number;
  const a11 = bindInv[5] as number;
  const a12 = bindInv[6] as number;
  const a20 = bindInv[8] as number;
  const a21 = bindInv[9] as number;
  const a22 = bindInv[10] as number;
  const a30 = bindInv[12] as number;
  const a31 = bindInv[13] as number;
  const a32 = bindInv[14] as number;
  for (let b = 0; b < boneCount; b++) {
    const src = b * 16;
    const dst = baseFloat + src;
    if (!isAffineMat4(boneMats, src)) {
      mat4.multiply(out, bindInv, boneMats, src, 0, dst);
      continue;
    }
    const b00 = boneMats[src] as number;
    const b01 = boneMats[src + 1] as number;
    const b02 = boneMats[src + 2] as number;
    const b10 = boneMats[src + 4] as number;
    const b11 = boneMats[src + 5] as number;
    const b12 = boneMats[src + 6] as number;
    const b20 = boneMats[src + 8] as number;
    const b21 = boneMats[src + 9] as number;
    const b22 = boneMats[src + 10] as number;
    const b30 = boneMats[src + 12] as number;
    const b31 = boneMats[src + 13] as number;
    const b32 = boneMats[src + 14] as number;
    out[dst] = a00 * b00 + a10 * b01 + a20 * b02;
    out[dst + 1] = a01 * b00 + a11 * b01 + a21 * b02;
    out[dst + 2] = a02 * b00 + a12 * b01 + a22 * b02;
    out[dst + 3] = 0;
    out[dst + 4] = a00 * b10 + a10 * b11 + a20 * b12;
    out[dst + 5] = a01 * b10 + a11 * b11 + a21 * b12;
    out[dst + 6] = a02 * b10 + a12 * b11 + a22 * b12;
    out[dst + 7] = 0;
    out[dst + 8] = a00 * b20 + a10 * b21 + a20 * b22;
    out[dst + 9] = a01 * b20 + a11 * b21 + a21 * b22;
    out[dst + 10] = a02 * b20 + a12 * b21 + a22 * b22;
    out[dst + 11] = 0;
    out[dst + 12] = a00 * b30 + a10 * b31 + a20 * b32 + a30;
    out[dst + 13] = a01 * b30 + a11 * b31 + a21 * b32 + a31;
    out[dst + 14] = a02 * b30 + a12 * b31 + a22 * b32 + a32;
    out[dst + 15] = 1;
  }
}

export function writeSkinnedJoints(
  out: Float32Array,
  baseFloat: number,
  bindInv: ArrayLike<number>,
  bindMat: ArrayLike<number>,
  boneMats: Float32Array,
  boneCount: number,
): void {
  if (!matsDiffer16At(identityElements, 0, bindMat)) {
    if (!matsDiffer16At(identityElements, 0, bindInv) && boneMats.length >= boneCount * 16) {
      out.set(boneMats.subarray(0, boneCount * 16), baseFloat);
      return;
    }
    if (isAffineMat4(bindInv)) {
      writeAffineBindInvJoints(out, baseFloat, bindInv, boneMats, boneCount);
      return;
    }
    for (let b = 0; b < boneCount; b++) {
      const src = b * 16;
      mat4.multiply(out, bindInv, boneMats, src, 0, baseFloat + src);
    }
    return;
  }
  for (let b = 0; b < boneCount; b++) {
    const src = b * 16;
    mat4.multiply(skinMatScratch, bindInv, boneMats, src, 0, 0);
    mat4.multiply(out, skinMatScratch, bindMat, 0, 0, baseFloat + src);
  }
}

export interface StandardSkeletonCache {
  boneVers: Int32Array;
  boneInverses: readonly unknown[];
  boneMatrices: Float32Array;
}

export const DEFAULT_SKELETON_UPDATE = Skeleton.prototype.update;

function writeAffineBoneInverse(
  out: Float32Array,
  dst: number,
  a: ArrayLike<number>,
  b: ArrayLike<number>,
): void {
  const a00 = a[0] as number;
  const a01 = a[1] as number;
  const a02 = a[2] as number;
  const a10 = a[4] as number;
  const a11 = a[5] as number;
  const a12 = a[6] as number;
  const a20 = a[8] as number;
  const a21 = a[9] as number;
  const a22 = a[10] as number;
  const a30 = a[12] as number;
  const a31 = a[13] as number;
  const a32 = a[14] as number;
  const b00 = b[0] as number;
  const b01 = b[1] as number;
  const b02 = b[2] as number;
  const b10 = b[4] as number;
  const b11 = b[5] as number;
  const b12 = b[6] as number;
  const b20 = b[8] as number;
  const b21 = b[9] as number;
  const b22 = b[10] as number;
  const b30 = b[12] as number;
  const b31 = b[13] as number;
  const b32 = b[14] as number;
  out[dst] = a00 * b00 + a10 * b01 + a20 * b02;
  out[dst + 1] = a01 * b00 + a11 * b01 + a21 * b02;
  out[dst + 2] = a02 * b00 + a12 * b01 + a22 * b02;
  out[dst + 3] = 0;
  out[dst + 4] = a00 * b10 + a10 * b11 + a20 * b12;
  out[dst + 5] = a01 * b10 + a11 * b11 + a21 * b12;
  out[dst + 6] = a02 * b10 + a12 * b11 + a22 * b12;
  out[dst + 7] = 0;
  out[dst + 8] = a00 * b20 + a10 * b21 + a20 * b22;
  out[dst + 9] = a01 * b20 + a11 * b21 + a21 * b22;
  out[dst + 10] = a02 * b20 + a12 * b21 + a22 * b22;
  out[dst + 11] = 0;
  out[dst + 12] = a00 * b30 + a10 * b31 + a20 * b32 + a30;
  out[dst + 13] = a01 * b30 + a11 * b31 + a21 * b32 + a31;
  out[dst + 14] = a02 * b30 + a12 * b31 + a22 * b32 + a32;
  out[dst + 15] = 1;
}

export function updateStandardSkeletonFast(
  skeleton: Skeleton,
  caches: WeakMap<Skeleton, StandardSkeletonCache>,
  transformCache: DirectTransformCache,
  epoch: number,
): void {
  const bones = skeleton.bones;
  const boneInverses = skeleton.boneInverses;
  const boneMatrices = skeleton.boneMatrices;
  if (boneMatrices === null) {
    skeleton.update();
    return;
  }
  const boneCount = bones.length;
  if (boneMatrices.length < boneCount * 16) {
    skeleton.update();
    return;
  }
  let cache = caches.get(skeleton);
  if (
    cache === undefined ||
    cache.boneVers.length !== boneCount ||
    cache.boneInverses !== boneInverses ||
    cache.boneMatrices !== boneMatrices
  ) {
    cache = {
      boneVers: new Int32Array(boneCount),
      boneInverses,
      boneMatrices,
    };
    caches.set(skeleton, cache);
  }
  const boneVers = cache.boneVers;
  let anyDirty = false;
  for (let i = 0; i < boneCount; i++) {
    const bone = bones[i];
    const inv = boneInverses[i];
    if (inv === undefined) continue;
    const ver = bone !== undefined ? transformCache.getTrackedWorldVer(bone, epoch) : 0;
    if (ver !== 0 && boneVers[i] === ver) continue;
    boneVers[i] = ver;
    anyDirty = true;
    const dst = i * 16;
    const a = bone !== undefined ? bone.matrixWorld.elements : identityElements;
    const b = inv.elements;
    if (isAffineMat4(a) && isAffineMat4(b)) {
      writeAffineBoneInverse(boneMatrices, dst, a, b);
    } else {
      mat4.multiply(boneMatrices, a, b, 0, 0, dst);
    }
  }
  if (anyDirty && skeleton.boneTexture !== null) {
    skeleton.boneTexture.needsUpdate = true;
  }
}
