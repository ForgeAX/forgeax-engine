import type {
  KernelPrimitiveTopology,
  KernelSceneMatrixPages,
  KernelSceneMatrixSlot,
  KernelTransformSlab,
} from '@forgeax/engine-render-kernel';
import {
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_RECEIVE_SHADOW,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
} from '@forgeax/engine-render-kernel';
import type { Material, Object3D } from 'three/src/Three.Core.js';
import { type InstancedMesh, Matrix4 } from 'three/src/Three.Core.js';
import type { DirectMaterialEntry, ThreeDirectAssetCache } from './direct-asset-cache';
import type { CollectedThreeLights } from './direct-camera-env';
import type { FastObject3D, TrackedRow } from './direct-scene-state';

// Non-finite inputs retain the IEEE behavior of a full matrix product.
export function finiteMatrix(values: ArrayLike<number>, offset: number): boolean {
  let sum = 0;
  for (let k = 0; k < 16; k++) sum += values[offset + k] as number;
  return Number.isFinite(sum);
}

export const identityElements = new Float64Array(new Matrix4().elements);

export function buildSpriteBillboardMatrix(
  spriteWorld: ArrayLike<number>,
  cameraWorld: ArrayLike<number> | undefined,
  rotation: number,
  centerX: number,
  centerY: number,
  out: Float64Array,
  sizeAttenuation = true,
  cameraIsOrthographic = false,
): void {
  let sx = Math.hypot(spriteWorld[0] as number, spriteWorld[1] as number, spriteWorld[2] as number);
  let sy = Math.hypot(spriteWorld[4] as number, spriteWorld[5] as number, spriteWorld[6] as number);
  const rx0 = cameraWorld !== undefined ? (cameraWorld[0] as number) : 1;
  const rx1 = cameraWorld !== undefined ? (cameraWorld[1] as number) : 0;
  const rx2 = cameraWorld !== undefined ? (cameraWorld[2] as number) : 0;
  const rLen = Math.hypot(rx0, rx1, rx2) || 1;
  const ux0 = cameraWorld !== undefined ? (cameraWorld[4] as number) : 0;
  const ux1 = cameraWorld !== undefined ? (cameraWorld[5] as number) : 1;
  const ux2 = cameraWorld !== undefined ? (cameraWorld[6] as number) : 0;
  const uLen = Math.hypot(ux0, ux1, ux2) || 1;
  const fx0 = cameraWorld !== undefined ? (cameraWorld[8] as number) : 0;
  const fx1 = cameraWorld !== undefined ? (cameraWorld[9] as number) : 0;
  const fx2 = cameraWorld !== undefined ? (cameraWorld[10] as number) : 1;
  const fLen = Math.hypot(fx0, fx1, fx2) || 1;
  if (!sizeAttenuation && !cameraIsOrthographic && cameraWorld !== undefined) {
    const dx = (cameraWorld[12] as number) - (spriteWorld[12] as number);
    const dy = (cameraWorld[13] as number) - (spriteWorld[13] as number);
    const dz = (cameraWorld[14] as number) - (spriteWorld[14] as number);
    const viewDepth = (dx * fx0 + dy * fx1 + dz * fx2) / fLen;
    if (viewDepth > 1e-5) {
      sx *= viewDepth;
      sy *= viewDepth;
    }
  }

  const rnx = rx0 / rLen;
  const rny = rx1 / rLen;
  const rnz = rx2 / rLen;
  const unx = ux0 / uLen;
  const uny = ux1 / uLen;
  const unz = ux2 / uLen;
  const cos = rotation === 0 ? 1 : Math.cos(rotation);
  const sin = rotation === 0 ? 0 : Math.sin(rotation);

  const ax = (rnx * cos + unx * sin) * sx;
  const ay = (rny * cos + uny * sin) * sx;
  const az = (rnz * cos + unz * sin) * sx;
  const bx = (-rnx * sin + unx * cos) * sy;
  const by = (-rny * sin + uny * cos) * sy;
  const bz = (-rnz * sin + unz * cos) * sy;
  const ox = (0.5 - centerX) * ax + (0.5 - centerY) * bx;
  const oy = (0.5 - centerX) * ay + (0.5 - centerY) * by;
  const oz = (0.5 - centerX) * az + (0.5 - centerY) * bz;

  out[0] = ax;
  out[1] = ay;
  out[2] = az;
  out[3] = 0;
  out[4] = bx;
  out[5] = by;
  out[6] = bz;
  out[7] = 0;
  out[8] = fx0 / fLen;
  out[9] = fx1 / fLen;
  out[10] = fx2 / fLen;
  out[11] = 0;
  out[12] = (spriteWorld[12] as number) + ox;
  out[13] = (spriteWorld[13] as number) + oy;
  out[14] = (spriteWorld[14] as number) + oz;
  out[15] = 1;
}

export function computeInstancedLocalBounds(
  mesh: InstancedMesh,
  baseMin: readonly [number, number, number],
  baseMax: readonly [number, number, number],
  count: number,
): {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
} {
  const bb = mesh.boundingBox;
  if (bb !== null && Number.isFinite(bb.min.x) && Number.isFinite(bb.max.x)) {
    return {
      min: [bb.min.x, bb.min.y, bb.min.z],
      max: [bb.max.x, bb.max.y, bb.max.z],
    };
  }
  const cx = (baseMin[0] + baseMax[0]) * 0.5;
  const cy = (baseMin[1] + baseMax[1]) * 0.5;
  const cz = (baseMin[2] + baseMax[2]) * 0.5;
  const hx = Math.abs(baseMax[0] - baseMin[0]) * 0.5;
  const hy = Math.abs(baseMax[1] - baseMin[1]) * 0.5;
  const hz = Math.abs(baseMax[2] - baseMin[2]) * 0.5;
  const arr = mesh.instanceMatrix.array;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const o = i * 16;
    const m0 = arr[o] as number;
    const m1 = arr[o + 1] as number;
    const m2 = arr[o + 2] as number;
    const m4 = arr[o + 4] as number;
    const m5 = arr[o + 5] as number;
    const m6 = arr[o + 6] as number;
    const m8 = arr[o + 8] as number;
    const m9 = arr[o + 9] as number;
    const m10 = arr[o + 10] as number;
    const tx = m0 * cx + m4 * cy + m8 * cz + (arr[o + 12] as number);
    const ty = m1 * cx + m5 * cy + m9 * cz + (arr[o + 13] as number);
    const tz = m2 * cx + m6 * cy + m10 * cz + (arr[o + 14] as number);
    const ex = Math.abs(m0) * hx + Math.abs(m4) * hy + Math.abs(m8) * hz;
    const ey = Math.abs(m1) * hx + Math.abs(m5) * hy + Math.abs(m9) * hz;
    const ez = Math.abs(m2) * hx + Math.abs(m6) * hy + Math.abs(m10) * hz;
    if (tx - ex < minX) minX = tx - ex;
    if (ty - ey < minY) minY = ty - ey;
    if (tz - ez < minZ) minZ = tz - ez;
    if (tx + ex > maxX) maxX = tx + ex;
    if (ty + ey > maxY) maxY = ty + ey;
    if (tz + ez > maxZ) maxZ = tz + ez;
  }
  if (!Number.isFinite(minX)) return { min: baseMin, max: baseMax };
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

export function updateSkinnedShadowKeepSphere(
  active: boolean,
  lights: CollectedThreeLights,
  out: { x: number; y: number; z: number; radius: number },
): void {
  if (!active) {
    out.radius = -1;
    return;
  }
  const { directional, point, spot } = lights;
  for (let i = 0; i < point.length; i++) {
    if (point[i]?.castShadow) {
      out.radius = -1;
      return;
    }
  }
  for (let i = 0; i < spot.length; i++) {
    if (spot[i]?.castShadow) {
      out.radius = -1;
      return;
    }
  }
  let dirShadow: (typeof directional)[number] | undefined;
  for (let i = 0; i < directional.length; i++) {
    const l = directional[i];
    if (!l?.castShadow) continue;
    if (dirShadow !== undefined) {
      out.radius = -1;
      return;
    }
    dirShadow = l;
  }
  if (dirShadow === undefined) {
    out.radius = 0;
    return;
  }
  const cam = dirShadow.shadow?.camera as
    | {
        left?: number;
        right?: number;
        top?: number;
        bottom?: number;
        near?: number;
        far?: number;
      }
    | undefined;
  if (cam === undefined) {
    out.radius = -1;
    return;
  }
  const te = dirShadow.target.matrixWorld.elements;
  const pe = dirShadow.matrixWorld.elements;
  out.x = ((te[12] as number) + (pe[12] as number)) * 0.5;
  out.y = ((te[13] as number) + (pe[13] as number)) * 0.5;
  out.z = ((te[14] as number) + (pe[14] as number)) * 0.5;
  const halfX = Math.max(Math.abs(cam.left ?? 50), Math.abs(cam.right ?? 50));
  const halfY = Math.max(Math.abs(cam.top ?? 50), Math.abs(cam.bottom ?? 50));
  const dx = (pe[12] as number) - (te[12] as number);
  const dy = (pe[13] as number) - (te[13] as number);
  const dz = (pe[14] as number) - (te[14] as number);
  const halfSpan = Math.max(
    Math.hypot(dx, dy, dz) * 0.5,
    Math.max(0, (cam.far ?? 200) - (cam.near ?? 0.5)) * 0.5,
  );
  out.radius = Math.hypot(halfX, halfY, halfSpan);
}

export function readMaterialUvChannel(material: unknown): number {
  if (typeof material !== 'object' || material === null) return 0;
  const m = material as {
    readonly map?: { readonly channel?: number } | null;
    readonly alphaMap?: { readonly channel?: number } | null;
    readonly normalMap?: { readonly channel?: number } | null;
    readonly roughnessMap?: { readonly channel?: number } | null;
    readonly metalnessMap?: { readonly channel?: number } | null;
    readonly emissiveMap?: { readonly channel?: number } | null;
    readonly aoMap?: { readonly channel?: number } | null;
  };
  const ch =
    m.map?.channel ??
    m.alphaMap?.channel ??
    m.normalMap?.channel ??
    m.roughnessMap?.channel ??
    m.metalnessMap?.channel ??
    m.emissiveMap?.channel ??
    m.aoMap?.channel ??
    0;
  return ch > 0 && ch <= 3 ? ch : 0;
}

export function isDiscardMaskedMaterial(mat: DirectMaterialEntry): boolean {
  return !mat.transparent && (mat.masked || mat.alphaHash || mat.canDiscard === true);
}

export function computeMeshFlags(obj: Object3D, mat: DirectMaterialEntry): number {
  return (
    OBJ_FLAG_VISIBLE |
    (obj.castShadow ? OBJ_FLAG_CAST_SHADOW : 0) |
    (obj.receiveShadow ? OBJ_FLAG_RECEIVE_SHADOW : 0) |
    (obj.frustumCulled ? OBJ_FLAG_FRUSTUM_CULLED : 0) |
    (mat.transparent ? OBJ_FLAG_TRANSPARENT : 0) |
    (isDiscardMaskedMaterial(mat) ? OBJ_FLAG_MASKED : 0)
  );
}

export function warmSubtreeShaders(assets: ThreeDirectAssetCache, root: Object3D): number {
  assets.beginFrameEpoch();
  let warmed = 0;
  const walk = (obj: Object3D): void => {
    const fast = obj as FastObject3D;
    const isLine = fast.isLine === true;
    const isPoints = fast.isPoints === true;
    if ((fast.isMesh === true || isLine || isPoints) && fast.geometry !== undefined) {
      const topology: KernelPrimitiveTopology = isPoints
        ? 'point-list'
        : isLine
          ? fast.isLineSegments === true
            ? 'line-list'
            : 'line-strip'
          : 'triangle-list';
      const skinned = fast.isSkinnedMesh === true;
      const geo = fast.geometry;
      const rawMat = fast.material;
      const mats = Array.isArray(rawMat) ? rawMat : rawMat !== undefined ? [rawMat] : [];
      for (let i = 0; i < mats.length; i++) {
        const m = mats[i] as Material | undefined;
        if (m === undefined || m.visible === false) continue;
        assets.warmMaterialShadersOnly(m, skinned, topology, geo);
      }
      warmed += 1;
    }
    const children = obj.children;
    for (let i = 0; i < children.length; i++) {
      walk(children[i] as Object3D);
    }
  };
  walk(root);
  return warmed;
}

/**
 * Binds a dynamic object's `matrixWorld.elements` directly onto the chunked contiguous
 * `KernelTransformSlab` (`2048 slots * 64 B = 128 KiB/chunk`).
 * Steady-state path is a single pointer comparison (`obj.matrixWorld.elements !== slot.view`).
 */
export function bindDynamicRowTransformSlab(
  slab: KernelTransformSlab,
  matrixPages: KernelSceneMatrixPages<Float64Array>,
  row: TrackedRow,
  obj: Object3D,
): void {
  const existing = row.slabSlot;
  if (existing !== undefined && !existing.freed) {
    if ((obj.matrixWorld.elements as ArrayLike<number>) !== existing.view) {
      existing.view.set(obj.matrixWorld.elements);
      (obj.matrixWorld as { elements: ArrayLike<number> }).elements = existing.view;
    }
    if (existing.objectId !== row.objectId) {
      slab.rebindObjectId(existing, row.objectId);
    }
    row.slabOwner = obj;
    return;
  }
  const slot = slab.allocate(row.objectId, obj.matrixWorld.elements);
  (obj.matrixWorld as { elements: ArrayLike<number> }).elements = slot.view;
  if (row.slot >= 0) {
    matrixPages.remove(row as unknown as KernelSceneMatrixSlot<Float64Array>);
    row.slot = -1;
  }
  row.slabSlot = slot;
  row.slabOwner = obj;
  row.world = slot.view;
  row.offset = 0;
}
