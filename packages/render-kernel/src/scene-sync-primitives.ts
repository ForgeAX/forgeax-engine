// Self-describing retained-scene matrix, camera reverse-Z, Euler environment rotation,
// directional CSM / punctual lighting, joint skinning, sprite billboard, instanced bounds,
// and slab-backed draw-row reconciliation primitives (zero Three.js dependency).

import type {
  KernelSceneSource,
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelStandardLightInput,
  KernelStandardRenderObjectInput,
  KernelStandardSkylightInput,
  KernelTonemapMode,
} from '@forgeax/engine-shader/kernel-frame';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
} from '@forgeax/engine-shader/kernel-frame';
import { ok, type Result } from '@forgeax/engine-types';
import {
  canBlendReduceOpaqueAlpha,
  type LooseProps,
  stripUndefinedProps,
} from './asset-primitives.js';
import type { KernelError } from './errors.js';
import type { MaterialId, MeshId, RenderObjectId } from './handles.js';
import {
  INSTANCES_FLAG_HAS_COLORS,
  INSTANCES_FLAG_WRITE_INSTANCE_INDEX,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_RECEIVE_SHADOW,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  type SceneInstancedBatchInput,
  type SceneInstanceParams,
  type UpsertObjectInput,
} from './scene-delta.js';
import type { KernelTransformSlab, KernelTransformSlabSlot } from './scene-objects.js';

export type Vec3Tuple = [number, number, number];
export type Vec4Tuple = readonly [number, number, number, number];
export type RotationRows3x3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export const IDENTITY_MAT4_F32 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const SHADOW_BIAS_MAT4 = new Float32Array([
  0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, -1, 0, 0.5, 0.5, 1, 1,
]);

const TONEMAP_CODE_MAP: Readonly<Record<number, KernelTonemapMode>> = {
  1: 'linear',
  2: 'reinhard',
  3: 'cineon',
  4: 'aces',
  6: 'agx',
  7: 'neutral',
};

export function mapNumericTonemapMode(code: number): KernelTonemapMode {
  return TONEMAP_CODE_MAP[code] ?? 'none';
}

export function isIdentityMat4(m: ArrayLike<number>): boolean {
  return (
    m[0] === 1 &&
    m[5] === 1 &&
    m[10] === 1 &&
    m[15] === 1 &&
    m[12] === 0 &&
    m[13] === 0 &&
    m[14] === 0 &&
    m[1] === 0 &&
    m[2] === 0 &&
    m[4] === 0 &&
    m[6] === 0 &&
    m[8] === 0 &&
    m[9] === 0
  );
}

export function isAffineMat4(m: ArrayLike<number>): boolean {
  return m[3] === 0 && m[7] === 0 && m[11] === 0 && m[15] === 1;
}

export function matricesDiffer16(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  return (
    a[12] !== b[12] ||
    a[13] !== b[13] ||
    a[14] !== b[14] ||
    a[0] !== b[0] ||
    a[5] !== b[5] ||
    a[10] !== b[10] ||
    a[1] !== b[1] ||
    a[2] !== b[2] ||
    a[4] !== b[4] ||
    a[6] !== b[6] ||
    a[8] !== b[8] ||
    a[9] !== b[9] ||
    a[3] !== b[3] ||
    a[7] !== b[7] ||
    a[11] !== b[11] ||
    a[15] !== b[15]
  );
}

export function determinantMat3(m: ArrayLike<number>): number {
  const m0 = Number(m[0] ?? 0);
  const m1 = Number(m[1] ?? 0);
  const m2 = Number(m[2] ?? 0);
  const m4 = Number(m[4] ?? 0);
  const m5 = Number(m[5] ?? 0);
  const m6 = Number(m[6] ?? 0);
  const m8 = Number(m[8] ?? 0);
  const m9 = Number(m[9] ?? 0);
  const m10 = Number(m[10] ?? 0);
  return m0 * (m5 * m10 - m6 * m9) - m4 * (m1 * m10 - m2 * m9) + m8 * (m1 * m6 - m2 * m5);
}

export function multiplyMat4AtOffsets(
  out: Float32Array,
  outOffset: number,
  a: ArrayLike<number>,
  aOffset: number,
  b: ArrayLike<number>,
  bOffset: number,
): void {
  const a00 = Number(a[aOffset]);
  const a10 = Number(a[aOffset + 1]);
  const a20 = Number(a[aOffset + 2]);
  const a30 = Number(a[aOffset + 3]);
  const a01 = Number(a[aOffset + 4]);
  const a11 = Number(a[aOffset + 5]);
  const a21 = Number(a[aOffset + 6]);
  const a31 = Number(a[aOffset + 7]);
  const a02 = Number(a[aOffset + 8]);
  const a12 = Number(a[aOffset + 9]);
  const a22 = Number(a[aOffset + 10]);
  const a32 = Number(a[aOffset + 11]);
  const a03 = Number(a[aOffset + 12]);
  const a13 = Number(a[aOffset + 13]);
  const a23 = Number(a[aOffset + 14]);
  const a33 = Number(a[aOffset + 15]);
  for (let col = 0; col < 4; col++) {
    const bi = bOffset + col * 4;
    const b0 = Number(b[bi]);
    const b1 = Number(b[bi + 1]);
    const b2 = Number(b[bi + 2]);
    const b3 = Number(b[bi + 3]);
    const oi = outOffset + col * 4;
    out[oi] = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3;
    out[oi + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3;
    out[oi + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3;
    out[oi + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3;
  }
}

function isAffineAtOffset(m: ArrayLike<number>, offset: number): boolean {
  return m[offset + 3] === 0 && m[offset + 7] === 0 && m[offset + 11] === 0 && m[offset + 15] === 1;
}

export function multiplyAffineOrFullMat4(
  out: Float32Array,
  outOffset: number,
  a: ArrayLike<number>,
  aOffset: number,
  b: ArrayLike<number>,
  bOffset: number,
): void {
  if (!isAffineAtOffset(a, aOffset) || !isAffineAtOffset(b, bOffset)) {
    multiplyMat4AtOffsets(out, outOffset, a, aOffset, b, bOffset);
    return;
  }
  const a00 = Number(a[aOffset]);
  const a10 = Number(a[aOffset + 1]);
  const a20 = Number(a[aOffset + 2]);
  const a01 = Number(a[aOffset + 4]);
  const a11 = Number(a[aOffset + 5]);
  const a21 = Number(a[aOffset + 6]);
  const a02 = Number(a[aOffset + 8]);
  const a12 = Number(a[aOffset + 9]);
  const a22 = Number(a[aOffset + 10]);
  const a03 = Number(a[aOffset + 12]);
  const a13 = Number(a[aOffset + 13]);
  const a23 = Number(a[aOffset + 14]);

  const b00 = Number(b[bOffset]);
  const b10 = Number(b[bOffset + 1]);
  const b20 = Number(b[bOffset + 2]);
  const b01 = Number(b[bOffset + 4]);
  const b11 = Number(b[bOffset + 5]);
  const b21 = Number(b[bOffset + 6]);
  const b02 = Number(b[bOffset + 8]);
  const b12 = Number(b[bOffset + 9]);
  const b22 = Number(b[bOffset + 10]);
  const b03 = Number(b[bOffset + 12]);
  const b13 = Number(b[bOffset + 13]);
  const b23 = Number(b[bOffset + 14]);

  out[outOffset] = a00 * b00 + a01 * b10 + a02 * b20;
  out[outOffset + 1] = a10 * b00 + a11 * b10 + a12 * b20;
  out[outOffset + 2] = a20 * b00 + a21 * b10 + a22 * b20;
  out[outOffset + 3] = 0;

  out[outOffset + 4] = a00 * b01 + a01 * b11 + a02 * b21;
  out[outOffset + 5] = a10 * b01 + a11 * b11 + a12 * b21;
  out[outOffset + 6] = a20 * b01 + a21 * b11 + a22 * b21;
  out[outOffset + 7] = 0;

  out[outOffset + 8] = a00 * b02 + a01 * b12 + a02 * b22;
  out[outOffset + 9] = a10 * b02 + a11 * b12 + a12 * b22;
  out[outOffset + 10] = a20 * b02 + a21 * b12 + a22 * b22;
  out[outOffset + 11] = 0;

  out[outOffset + 12] = a00 * b03 + a01 * b13 + a02 * b23 + a03;
  out[outOffset + 13] = a10 * b03 + a11 * b13 + a12 * b23 + a13;
  out[outOffset + 14] = a20 * b03 + a21 * b13 + a22 * b23 + a23;
  out[outOffset + 15] = 1;
}

const skinScratch16 = new Float32Array(16);
const matScratchA = new Float32Array(16);
const matScratchB = new Float32Array(16);

export function writeSkinnedJointMatrices(
  out: Float32Array,
  baseOffset: number,
  bindInverse: ArrayLike<number>,
  bindMatrix: ArrayLike<number>,
  boneMatrices: Float32Array,
  boneCount: number,
): void {
  const identityBind = isIdentityMat4(bindMatrix);
  if (identityBind && isIdentityMat4(bindInverse) && boneMatrices.length >= boneCount * 16) {
    out.set(boneMatrices.subarray(0, boneCount * 16), baseOffset);
    return;
  }
  for (let b = 0; b < boneCount; b++) {
    if (identityBind) {
      multiplyAffineOrFullMat4(out, baseOffset + b * 16, bindInverse, 0, boneMatrices, b * 16);
    } else {
      multiplyAffineOrFullMat4(skinScratch16, 0, boneMatrices, b * 16, bindMatrix, 0);
      multiplyAffineOrFullMat4(out, baseOffset + b * 16, bindInverse, 0, skinScratch16, 0);
    }
  }
}

export function computeSpriteBillboardMatrix<
  TOut extends Float32Array | Float64Array = Float32Array,
>(
  worldElements: ArrayLike<number>,
  centerX: number,
  centerY: number,
  rotation: number,
  sizeAttenuation: boolean,
  cameraWorld: ArrayLike<number> | undefined,
  isOrthographic: boolean,
  out: TOut,
): TOut {
  let sx = Math.hypot(
    Number(worldElements[0] ?? 1),
    Number(worldElements[1] ?? 0),
    Number(worldElements[2] ?? 0),
  );
  let sy = Math.hypot(
    Number(worldElements[4] ?? 0),
    Number(worldElements[5] ?? 1),
    Number(worldElements[6] ?? 0),
  );
  const wx = Number(worldElements[12] ?? 0);
  const wy = Number(worldElements[13] ?? 0);
  const wz = Number(worldElements[14] ?? 0);
  const cam = cameraWorld ?? IDENTITY_MAT4_F32;
  const rx0 = Number(cam[0]);
  const rx1 = Number(cam[1]);
  const rx2 = Number(cam[2]);
  const rLen = Math.hypot(rx0, rx1, rx2) || 1;
  const ux0 = Number(cam[4]);
  const ux1 = Number(cam[5]);
  const ux2 = Number(cam[6]);
  const uLen = Math.hypot(ux0, ux1, ux2) || 1;
  const fx0 = Number(cam[8]);
  const fx1 = Number(cam[9]);
  const fx2 = Number(cam[10]);
  const fLen = Math.hypot(fx0, fx1, fx2) || 1;
  if (!sizeAttenuation && !isOrthographic && cameraWorld !== undefined) {
    const viewDepth =
      ((Number(cam[12]) - wx) * fx0 + (Number(cam[13]) - wy) * fx1 + (Number(cam[14]) - wz) * fx2) /
      fLen;
    if (viewDepth > 1e-5) {
      sx *= viewDepth;
      sy *= viewDepth;
    }
  }
  const cosR = rotation === 0 ? 1 : Math.cos(rotation);
  const sinR = rotation === 0 ? 0 : Math.sin(rotation);
  const ax = ((rx0 / rLen) * cosR + (ux0 / uLen) * sinR) * sx;
  const ay = ((rx1 / rLen) * cosR + (ux1 / uLen) * sinR) * sx;
  const az = ((rx2 / rLen) * cosR + (ux2 / uLen) * sinR) * sx;
  const bx = (-(rx0 / rLen) * sinR + (ux0 / uLen) * cosR) * sy;
  const by = (-(rx1 / rLen) * sinR + (ux1 / uLen) * cosR) * sy;
  const bz = (-(rx2 / rLen) * sinR + (ux2 / uLen) * cosR) * sy;
  const ox = 0.5 - centerX;
  const oy = 0.5 - centerY;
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
  out[12] = wx + ox * ax + oy * bx;
  out[13] = wy + ox * ay + oy * by;
  out[14] = wz + ox * az + oy * bz;
  out[15] = 1;
  return out;
}

export function computeInstancedWorldBounds(
  instanceMatrices: ArrayLike<number>,
  instanceCount: number,
  localMin: readonly [number, number, number],
  localMax: readonly [number, number, number],
): { readonly min: Vec3Tuple; readonly max: Vec3Tuple } {
  if (instanceCount <= 0) {
    return {
      min: [localMin[0], localMin[1], localMin[2]],
      max: [localMax[0], localMax[1], localMax[2]],
    };
  }
  const cx = (localMin[0] + localMax[0]) * 0.5;
  const cy = (localMin[1] + localMax[1]) * 0.5;
  const cz = (localMin[2] + localMax[2]) * 0.5;
  const ex = (localMax[0] - localMin[0]) * 0.5;
  const ey = (localMax[1] - localMin[1]) * 0.5;
  const ez = (localMax[2] - localMin[2]) * 0.5;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < instanceCount; i++) {
    const o = i * 16;
    const m0 = Number(instanceMatrices[o]);
    const m1 = Number(instanceMatrices[o + 1]);
    const m2 = Number(instanceMatrices[o + 2]);
    const m4 = Number(instanceMatrices[o + 4]);
    const m5 = Number(instanceMatrices[o + 5]);
    const m6 = Number(instanceMatrices[o + 6]);
    const m8 = Number(instanceMatrices[o + 8]);
    const m9 = Number(instanceMatrices[o + 9]);
    const m10 = Number(instanceMatrices[o + 10]);
    const tx = m0 * cx + m4 * cy + m8 * cz + Number(instanceMatrices[o + 12]);
    const ty = m1 * cx + m5 * cy + m9 * cz + Number(instanceMatrices[o + 13]);
    const tz = m2 * cx + m6 * cy + m10 * cz + Number(instanceMatrices[o + 14]);
    const rx = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
    const ry = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
    const rz = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;
    if (tx - rx < minX) minX = tx - rx;
    if (ty - ry < minY) minY = ty - ry;
    if (tz - rz < minZ) minZ = tz - rz;
    if (tx + rx > maxX) maxX = tx + rx;
    if (ty + ry > maxY) maxY = ty + ry;
    if (tz + rz > maxZ) maxZ = tz + rz;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function multiplyQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): [number, number, number, number] {
  return [
    a[0] * b[3] + a[3] * b[0] + a[1] * b[2] - a[2] * b[1],
    a[1] * b[3] + a[3] * b[1] + a[2] * b[0] - a[0] * b[2],
    a[2] * b[3] + a[3] * b[2] + a[0] * b[1] - a[1] * b[0],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function composeEulerQuaternion(
  rx: number,
  ry: number,
  rz: number,
  order: string,
): [number, number, number, number] {
  const qx: [number, number, number, number] = [Math.sin(rx * 0.5), 0, 0, Math.cos(rx * 0.5)];
  const qy: [number, number, number, number] = [0, Math.sin(ry * 0.5), 0, Math.cos(ry * 0.5)];
  const qz: [number, number, number, number] = [0, 0, Math.sin(rz * 0.5), Math.cos(rz * 0.5)];
  const axisMap: Record<string, [number, number, number, number]> = { X: qx, Y: qy, Z: qz };
  const first = axisMap[order[0] ?? 'X'] ?? qx;
  const second = axisMap[order[1] ?? 'Y'] ?? qy;
  const third = axisMap[order[2] ?? 'Z'] ?? qz;
  return multiplyQuat(multiplyQuat(first, second), third);
}

export function computeEulerEnvironmentRotation(
  rot?: {
    readonly x?: number;
    readonly y?: number;
    readonly z?: number;
    readonly order?: string;
  } | null,
): {
  readonly rotationRows?: RotationRows3x3;
  readonly rotationQuat?: Vec4Tuple;
  readonly rotationKey?: string;
} {
  const rx = rot?.x ?? 0;
  const ry = rot?.y ?? 0;
  const rz = rot?.z ?? 0;
  if (
    !Number.isFinite(rx + ry + rz) ||
    (Math.abs(rx) < 1e-7 && Math.abs(ry) < 1e-7 && Math.abs(rz) < 1e-7)
  ) {
    return {};
  }
  const q = composeEulerQuaternion(rx, ry, rz, rot?.order ?? 'XYZ');
  const [x, y, z, w] = q;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  // Column-major 3x3 entries matching Matrix4.elements [0,1,2, 4,5,6, 8,9,10]
  const rows: RotationRows3x3 = [
    1 - (yy + zz),
    xy + wz,
    xz - wy,
    xy - wz,
    1 - (xx + zz),
    yz + wx,
    xz + wy,
    yz - wx,
    1 - (xx + yy),
  ];
  if (rows.every((v, idx) => Math.abs(v - (idx % 4 === 0 ? 1 : 0)) < 1e-6)) return {};
  return {
    rotationRows: rows,
    rotationQuat: [-x, -y, -z, w],
    rotationKey: rows.map((v) => Math.round(v * 1e5)).join(','),
  };
}

export function isOpenGlProjectionMatrix(
  isPerspective: boolean,
  isOrthographic: boolean,
  elements: ArrayLike<number>,
  near: number,
  far: number,
): boolean {
  const invSpan = 1 / (far - near);
  for (const idx of [2, 3, 6, 7] as const) {
    if (Math.abs(Number(elements[idx] ?? 0)) > 1e-6) return false;
  }
  if (isPerspective) {
    return (
      near > 0 &&
      Math.abs(Number(elements[11] ?? 0) + 1) <= 1e-6 &&
      Math.abs(Number(elements[15] ?? 0)) <= 1e-6 &&
      Math.abs(Number(elements[14] ?? 0) + 2 * far * near * invSpan) <= 2e-4 * far * near * invSpan
    );
  }
  return (
    isOrthographic &&
    Math.abs(Number(elements[11] ?? 0)) <= 1e-6 &&
    Math.abs(Number(elements[15] ?? 0) - 1) <= 1e-6 &&
    Math.abs(Number(elements[10] ?? 0) + 2 * invSpan) <= 2e-4 * invSpan
  );
}

const projScratch = new Float32Array(16);
const viewScratch = new Float32Array(16);

export interface GenericCameraExtractLike {
  readonly parent: object | null;
  readonly matrixWorldAutoUpdate: boolean;
  readonly coordinateSystem: number;
  readonly projectionMatrix: { readonly elements: ArrayLike<number> };
  readonly matrixWorldInverse: { readonly elements: ArrayLike<number> };
  readonly matrixWorld: { readonly elements: ArrayLike<number> };
  readonly layers: { readonly mask: number };
  readonly near?: number;
  readonly far?: number;
  readonly fov?: number;
  readonly aspect?: number;
  readonly isPerspectiveCamera?: boolean;
  readonly isOrthographicCamera?: boolean;
  updateMatrixWorld(): void;
}

export interface ExtractStandardCameraOptions {
  readonly backgroundColor?:
    | { readonly r: number; readonly g: number; readonly b: number }
    | undefined;
  readonly clearColor: { readonly r: number; readonly g: number; readonly b: number };
  readonly clearAlpha: number;
  readonly toneMapping: number;
  readonly toneMappingExposure: number;
  readonly isRenderTarget: boolean;
  readonly clearColorOp?: 'clear' | 'load' | undefined;
  readonly clearDepthOp?: 'clear' | 'load' | undefined;
  readonly viewport?: Vec4Tuple | undefined;
  readonly scissor?: Vec4Tuple | undefined;
  readonly clippingPlane?: Vec4Tuple | undefined;
  readonly honorMaterialToneMapped?: boolean | undefined;
  readonly outputColorSpace?: 'srgb' | 'display-p3' | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly ao?: KernelStandardCameraInput['ao'] | undefined;
  readonly bloom?: KernelStandardCameraInput['bloom'] | undefined;
  readonly fxaa?: boolean | undefined;
  readonly outputEffects?: KernelStandardCameraInput['outputEffects'] | undefined;
  readonly motionBlur?: KernelStandardCameraInput['motionBlur'] | undefined;
}

function computeCameraReverseZMatrices(
  camera: GenericCameraExtractLike,
  vpOut: Float32Array,
): void {
  if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
  for (let i = 0; i < 16; i++) projScratch[i] = Number(camera.projectionMatrix.elements[i]);
  if (camera.coordinateSystem !== 2001) {
    for (const k of [2, 6, 10, 14] as const) {
      projScratch[k] = 0.5 * ((projScratch[k] ?? 0) + (projScratch[k + 1] ?? 0));
    }
  }
  for (const k of [2, 6, 10, 14] as const) {
    projScratch[k] = (projScratch[k + 1] ?? 0) - (projScratch[k] ?? 0);
  }
  for (let i = 0; i < 16; i++) viewScratch[i] = Number(camera.matrixWorldInverse.elements[i]);
  kernelMat4Multiply(projScratch, viewScratch, vpOut);
}

export function buildKernelStandardCameraInput(
  camera: GenericCameraExtractLike,
  vpOut: Float32Array,
  options: ExtractStandardCameraOptions,
): KernelStandardCameraInput {
  computeCameraReverseZMatrices(camera, vpOut);
  const posMat = camera.matrixWorldAutoUpdate
    ? camera.matrixWorld.elements
    : kernelMat4Invert(viewScratch, matScratchA);
  const clearAlpha = options.backgroundColor ? 1 : options.clearAlpha;
  const premul = options.isRenderTarget ? 1 : clearAlpha;
  const srcColor = options.backgroundColor ?? options.clearColor;
  const fov =
    camera.isPerspectiveCamera && typeof camera.fov === 'number'
      ? (camera.fov * Math.PI) / 180
      : undefined;
  return stripUndefinedProps<KernelStandardCameraInput>({
    viewProj: vpOut,
    view: viewScratch,
    proj: projScratch,
    position: [Number(posMat[12]), Number(posMat[13]), Number(posMat[14])],
    near: camera.near,
    far: camera.far,
    fov,
    aspect: camera.aspect,
    projection: camera.isOrthographicCamera ? 'orthographic' : 'perspective',
    clearColor: [srcColor.r * premul, srcColor.g * premul, srcColor.b * premul, clearAlpha],
    clearColorOp: options.clearColorOp,
    clearDepthOp: options.clearDepthOp,
    viewport: options.viewport,
    scissor: options.scissor,
    clippingPlane: options.clippingPlane,
    exposure:
      options.isRenderTarget || options.toneMapping === 0 ? 1.0 : options.toneMappingExposure,
    tonemap: options.isRenderTarget ? 'none' : mapNumericTonemapMode(options.toneMapping),
    honorMaterialToneMapped:
      !options.isRenderTarget && options.honorMaterialToneMapped ? true : undefined,
    outputColorSpace: options.outputColorSpace,
    premultipliedAlpha: options.premultipliedAlpha,
    cullMask: camera.layers.mask >>> 0,
    sampleCount: options.sampleCount,
    ao: options.ao,
    bloom: options.bloom,
    fxaa: options.fxaa,
    outputEffects: options.outputEffects,
    motionBlur: options.motionBlur,
  });
}

export function extractFogFromSceneRecord(fog: unknown): KernelStandardFogInput | undefined {
  if (!fog || typeof fog !== 'object') return undefined;
  const f = fog as {
    isFog?: boolean;
    isFogExp2?: boolean;
    color?: { r: number; g: number; b: number };
    near?: number;
    far?: number;
    density?: number;
  };
  if (!f.color) return undefined;
  if (f.isFog && typeof f.near === 'number' && typeof f.far === 'number') {
    return { mode: 'linear', color: [f.color.r, f.color.g, f.color.b], near: f.near, far: f.far };
  }
  if (f.isFogExp2 && typeof f.density === 'number') {
    return { mode: 'exp2', color: [f.color.r, f.color.g, f.color.b], density: f.density };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Directional CSM, Punctual, RectArea & Skylight Extraction Primitives
// ---------------------------------------------------------------------------

export interface OrthoShadowCameraLike {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly near: number;
  readonly far: number;
  readonly zoom: number;
  readonly up: { readonly x: number; readonly y: number; readonly z: number };
  readonly layers: { readonly mask: number };
}

export interface GenericDirectionalLightLike {
  readonly castShadow: boolean;
  readonly intensity: number;
  readonly color: { readonly r: number; readonly g: number; readonly b: number };
  readonly matrixWorld: { readonly elements: ArrayLike<number> };
  readonly target: {
    readonly matrixWorld: { readonly elements: ArrayLike<number> };
    updateMatrixWorld(): void;
  };
  readonly userData?: Record<string, unknown>;
  readonly shadow?: {
    readonly bias?: number;
    readonly normalBias?: number;
    readonly intensity?: number;
    readonly mapSize?: { readonly x?: number; readonly y?: number };
    readonly camera?: OrthoShadowCameraLike;
    readonly matrix?: { elements: number[] | Float32Array };
    readonly autoUpdate?: boolean;
    needsUpdate?: boolean;
    /** @internal */
    readonly _dynShadowOnly?: boolean;
  };
}

export interface GenericPointLightLike {
  readonly castShadow: boolean;
  readonly intensity: number;
  readonly distance: number;
  readonly decay: number;
  readonly color: { readonly r: number; readonly g: number; readonly b: number };
  readonly matrixWorld: { readonly elements: ArrayLike<number> };
  readonly shadow?: {
    readonly bias?: number;
    readonly normalBias?: number;
    readonly intensity?: number;
    readonly camera?: {
      readonly near?: number;
      readonly far?: number;
      readonly layers: { readonly mask: number };
    };
    readonly autoUpdate?: boolean;
    needsUpdate?: boolean;
  };
}

export interface GenericSpotLightLike extends GenericPointLightLike {
  readonly angle: number;
  readonly penumbra: number;
  readonly map?: { readonly magFilter?: number } | null;
  readonly iesMap?: unknown;
  readonly target: {
    readonly matrixWorld: { readonly elements: ArrayLike<number> };
    updateMatrixWorld(): void;
  };
}

export interface GenericRectLightLike {
  readonly intensity: number;
  readonly width: number;
  readonly height: number;
  readonly color: { readonly r: number; readonly g: number; readonly b: number };
  readonly matrixWorld: { readonly elements: ArrayLike<number> };
}

export interface GenericHemisphereLightLike {
  readonly intensity: number;
  readonly color: { readonly r: number; readonly g: number; readonly b: number };
  readonly groundColor: { readonly r: number; readonly g: number; readonly b: number };
  readonly matrixWorld: { readonly elements: ArrayLike<number> };
}

const csmScratch = [
  new Float32Array(16),
  new Float32Array(16),
  new Float32Array(16),
  new Float32Array(16),
] as const;

function resolveShadowLayerMask(
  shadowCamera?: { readonly layers: { readonly mask: number } },
  cameraMask?: number,
): number | undefined {
  if (!shadowCamera) return cameraMask === undefined ? undefined : cameraMask >>> 0;
  const sm = shadowCamera.layers.mask >>> 0;
  if (cameraMask !== undefined && (sm & 0xffff_fffe) === 0) return cameraMask >>> 0;
  return sm;
}

function isShadowOnlyDirectional(light: GenericDirectionalLightLike): boolean {
  if (light.color.r <= 1e-6 && light.color.g <= 1e-6 && light.color.b <= 1e-6) return true;
  return light.userData?.shadowOnly === true;
}

function computeOrthoHalfExtent(cam?: OrthoShadowCameraLike): number | undefined {
  if (!cam || cam.right <= cam.left || cam.top <= cam.bottom || cam.far <= cam.near) {
    return undefined;
  }
  const zoom = cam.zoom > 0 && Number.isFinite(cam.zoom) ? cam.zoom : 1;
  return Math.max(cam.right - cam.left, cam.top - cam.bottom) / (2 * zoom);
}

function computeLightTargetDirection(light: {
  readonly matrixWorld: { readonly elements: ArrayLike<number> };
  readonly target: {
    readonly matrixWorld: { readonly elements: ArrayLike<number> };
    updateMatrixWorld(force?: boolean): void;
    updateWorldMatrix?: (updateParents: boolean, updateChildren: boolean) => void;
  };
}): {
  readonly eye: Vec3Tuple;
  readonly tgt: Vec3Tuple;
  readonly dir: Vec3Tuple;
  readonly len: number;
} {
  if (typeof light.target.updateWorldMatrix === 'function') {
    light.target.updateWorldMatrix(true, false);
  } else {
    light.target.updateMatrixWorld();
  }
  const le = light.matrixWorld.elements;
  const te = light.target.matrixWorld.elements;
  const eye: Vec3Tuple = [Number(le[12]), Number(le[13]), Number(le[14])];
  const tgt: Vec3Tuple = [Number(te[12]), Number(te[13]), Number(te[14])];
  const dx = tgt[0] - eye[0];
  const dy = tgt[1] - eye[1];
  const dz = tgt[2] - eye[2];
  const len = Math.hypot(dx, dy, dz);
  const dir: Vec3Tuple = len > 1e-5 ? [dx / len, dy / len, dz / len] : [0, -1, 0];
  return { eye, tgt, dir, len };
}

function computeDirectionalShadowVp(
  cam: OrthoShadowCameraLike | undefined,
  ld: ReturnType<typeof computeLightTargetDirection>,
  out: Float32Array,
): Float32Array | undefined {
  if (
    !cam ||
    computeOrthoHalfExtent(cam) === undefined ||
    !Number.isFinite(cam.left + cam.right + cam.bottom + cam.top + cam.near + cam.far)
  ) {
    return undefined;
  }
  const zoom = cam.zoom > 0 && Number.isFinite(cam.zoom) ? cam.zoom : 1;
  const dxH = (cam.right - cam.left) / (2 * zoom);
  const dyH = (cam.top - cam.bottom) / (2 * zoom);
  const cx = (cam.right + cam.left) * 0.5;
  const cy = (cam.top + cam.bottom) * 0.5;
  let up: Vec3Tuple = [0, 0, 1];
  if (Math.abs(ld.dir[1]) <= 0.999) {
    const upLenSq = cam.up.x * cam.up.x + cam.up.y * cam.up.y + cam.up.z * cam.up.z;
    up = upLenSq < 1e-6 ? [0, 1, 0] : [cam.up.x, cam.up.y, cam.up.z];
  }
  kernelMat4LookAt(ld.eye, ld.tgt, up, matScratchA);
  // Three's OrthographicCamera makeOrthographic(left, right, top, bottom, near, far) with WebGPU Reverse-Z (far, near):
  kernelMat4OrthoReverseZ(cx - dxH, cx + dxH, cy - dyH, cy + dyH, cam.near, cam.far, matScratchB);
  kernelMat4Multiply(matScratchB, matScratchA, out);
  return out;
}

export function planDirectionalCsm<T extends GenericDirectionalLightLike>(
  directionals: readonly T[],
):
  | {
      readonly primary: T;
      readonly pHalf: number | undefined;
      readonly auxiliaries: { light: T; halfExtent: number }[];
    }
  | undefined {
  const primary =
    directionals.find((d) => d.castShadow && d.intensity > 0 && !isShadowOnlyDirectional(d)) ??
    directionals.find((d) => d.castShadow && d.intensity > 0);
  if (!primary) return undefined;
  const pLd = computeLightTargetDirection(primary);
  const pHalf = computeOrthoHalfExtent(primary.shadow?.camera);
  const auxiliaries: { light: T; halfExtent: number }[] = [];
  if (pHalf !== undefined && pLd.len > 1e-5) {
    for (const d of directionals) {
      if (
        d === primary ||
        !d.castShadow ||
        d.intensity <= 0 ||
        (d.shadow?.intensity ?? 1) <= 0 ||
        (d.shadow as { _dynShadowOnly?: boolean } | undefined)?._dynShadowOnly === true ||
        !isShadowOnlyDirectional(d)
      ) {
        continue;
      }
      const ah = computeOrthoHalfExtent(d.shadow?.camera);
      if (ah === undefined || ah <= pHalf * 1.05) continue;
      const aLd = computeLightTargetDirection(d);
      const dot = aLd.dir[0] * pLd.dir[0] + aLd.dir[1] * pLd.dir[1] + aLd.dir[2] * pLd.dir[2];
      if (aLd.len > 1e-5 && dot > 0.999) auxiliaries.push({ light: d, halfExtent: ah });
    }
    auxiliaries.sort((a, b) => a.halfExtent - b.halfExtent);
    if (auxiliaries.length > 3) auxiliaries.length = 3;
  }
  return { primary, pHalf, auxiliaries };
}

function buildPrimaryCsmCascades<T extends GenericDirectionalLightLike>(
  plan: NonNullable<ReturnType<typeof planDirectionalCsm<T>>>,
  cameraMask?: number,
) {
  const pLd = computeLightTargetDirection(plan.primary);
  const pVp = computeDirectionalShadowVp(plan.primary.shadow?.camera, pLd, csmScratch[0]);
  if (!pVp || !plan.auxiliaries.length || plan.pHalf === undefined) {
    return { pVp, cascades: undefined };
  }
  const vps: Float32Array[] = [pVp];
  const pos: Vec3Tuple[] = [pLd.eye];
  const splits: number[] = [plan.pHalf];
  const masks: number[] = [
    resolveShadowLayerMask(plan.primary.shadow?.camera, cameraMask) ?? 0xffff_ffff,
  ];
  plan.auxiliaries.forEach((aux, idx) => {
    const ld = computeLightTargetDirection(aux.light);
    const vp = computeDirectionalShadowVp(
      aux.light.shadow?.camera,
      ld,
      csmScratch[(idx + 1) as 1 | 2 | 3],
    );
    if (vp) {
      vps.push(vp);
      pos.push(ld.eye);
      splits.push(aux.halfExtent);
      masks.push(resolveShadowLayerMask(aux.light.shadow?.camera, cameraMask) ?? 0xffff_ffff);
    }
  });
  return {
    pVp,
    cascades:
      vps.length > 1
        ? {
            cascadeCount: vps.length,
            shadowCascadeVps: vps,
            shadowCascadePositions: pos,
            shadowCascadeSplits: splits,
            shadowCascadeLayerMasks: masks,
          }
        : undefined,
  };
}

function extractShadowBiasProps(
  shadow?: {
    readonly bias?: number;
    readonly normalBias?: number;
    readonly intensity?: number;
    readonly camera?: { readonly layers: { readonly mask: number } };
  },
  cameraMask?: number,
) {
  const bias = shadow?.bias ?? 0;
  const normalBias = shadow?.normalBias ?? 0;
  return {
    shadowIntensity: shadow?.intensity ?? 1,
    shadowLayerMask: resolveShadowLayerMask(shadow?.camera, cameraMask),
    shadowBias: bias || normalBias ? -bias : undefined,
    shadowNormalBias: bias || normalBias ? normalBias : undefined,
  };
}

function buildSingleDirectionalLightInput(
  d: GenericDirectionalLightLike,
  id: number,
  isPrimary: boolean,
  csm: ReturnType<typeof buildPrimaryCsmCascades> | undefined,
  cameraMask: number | undefined,
  shadowFilter: 1 | 6 | undefined,
): { readonly item: KernelStandardLightInput; readonly cast: boolean } {
  const ld = computeLightTargetDirection(d);
  const vp = isPrimary ? csm?.pVp : undefined;
  const cast = Boolean(isPrimary && vp);
  if (cast && vp && d.shadow?.matrix) {
    kernelMat4Multiply(SHADOW_BIAS_MAT4, vp, matScratchA);
    for (let i = 0; i < 16; i++) d.shadow.matrix.elements[i] = matScratchA[i] ?? 0;
  }
  const cam = d.shadow?.camera;
  const mapSize =
    cast && d.shadow?.mapSize ? Math.max(d.shadow.mapSize.x ?? 0, d.shadow.mapSize.y ?? 0) : 0;
  const dist = cam
    ? Math.max(4, Math.abs(cam.right - cam.left), Math.abs(cam.top - cam.bottom))
    : 24;
  return {
    cast,
    item: stripUndefinedProps<KernelStandardLightInput>({
      id,
      kind: 'directional',
      position: ld.eye,
      direction: ld.dir,
      color: [d.color.r, d.color.g, d.color.b],
      intensity: isShadowOnlyDirectional(d) ? 0 : d.intensity,
      castShadow: cast,
      cascadeCount: cast ? csm?.cascades?.cascadeCount : undefined,
      shadowDistance: dist,
      shadowTarget: ld.tgt,
      shadowBiasMode: 'constant',
      shadowFilter,
      shadowMapSize: mapSize > 0 ? mapSize : undefined,
      shadowViewProj: vp,
      ...extractShadowBiasProps(d.shadow, cameraMask),
      ...(cast && csm?.cascades ? csm.cascades : {}),
    }),
  };
}

function isLightInCameraLayer(
  light: { readonly layers?: { readonly mask: number } },
  cameraMask?: number,
): boolean {
  if (cameraMask === undefined || light.layers === undefined) return true;
  return ((light.layers.mask >>> 0) & (cameraMask >>> 0)) !== 0;
}

export function appendDirectionalLightInputs<T extends GenericDirectionalLightLike>(
  directionals: readonly T[],
  shadowsEnabled: boolean,
  out: KernelStandardLightInput[],
  state: { id: number; slot: number },
  cameraMask?: number,
  shadowMapType?: number,
): T | undefined {
  const visibleDirs =
    cameraMask === undefined
      ? directionals
      : directionals.filter((d) =>
          isLightInCameraLayer(d as { layers?: { mask: number } }, cameraMask),
        );
  const plan = shadowsEnabled ? planDirectionalCsm(visibleDirs) : undefined;
  const csm = plan ? buildPrimaryCsmCascades(plan, cameraMask) : undefined;
  if (csm?.pVp) state.slot = csm.cascades?.cascadeCount ?? 1;
  const shadowFilter: 1 | 6 | undefined =
    shadowMapType === 0 ? 1 : shadowMapType === 1 ? 6 : undefined;
  let primaryShadowLight: T | undefined;
  for (const d of visibleDirs) {
    const built = buildSingleDirectionalLightInput(
      d,
      state.id++,
      d === plan?.primary,
      csm,
      cameraMask,
      shadowFilter,
    );
    if (built.cast) primaryShadowLight = d;
    out.push(built.item);
  }
  return primaryShadowLight;
}

function appendSpotLightInputs(
  spots: readonly GenericSpotLightLike[],
  shadowsEnabled: boolean,
  out: KernelStandardLightInput[],
  state: { id: number; slot: number },
  cameraMask: number | undefined,
  onInvalidSpotMap: (reason: 'mag' | 'ies') => never,
): void {
  for (const s of spots) {
    if (!isLightInCameraLayer(s as { layers?: { mask: number } }, cameraMask)) continue;
    if (s.map && s.map.magFilter !== 1006) onInvalidSpotMap('mag');
    if (s.iesMap != null) onInvalidSpotMap('ies');
    const ld = computeLightTargetDirection(s);
    const cast = shadowsEnabled && s.castShadow && s.intensity > 0 && state.slot < 4;
    out.push(
      stripUndefinedProps<KernelStandardLightInput>({
        id: state.id++,
        kind: 'spot',
        position: ld.eye,
        direction: ld.dir,
        color: [s.color.r, s.color.g, s.color.b],
        intensity: s.intensity,
        range: s.distance > 0 ? s.distance : 1e9,
        outerConeCos: Math.cos(s.angle),
        innerConeCos: Math.cos(s.angle * (1 - s.penumbra)),
        decay: s.decay,
        castShadow: cast,
        cascadeCount: cast ? ++state.slot : 0,
        shadowNear: s.shadow?.camera?.near,
        shadowTarget: ld.tgt,
        shadowDistance: s.shadow?.camera?.far ?? (s.distance > 0 ? s.distance : 40),
        ...extractShadowBiasProps(s.shadow, cameraMask),
      }),
    );
  }
}

function appendRectLightInputs(
  rects: readonly GenericRectLightLike[],
  out: KernelStandardLightInput[],
  state: { id: number; slot: number },
  cameraMask: number | undefined,
): void {
  for (let i = 0; i < rects.length && out.length < 48; i++) {
    const r = rects[i];
    if (
      !r ||
      !isLightInCameraLayer(r as { layers?: { mask: number } }, cameraMask) ||
      r.intensity <= 0 ||
      r.width <= 0 ||
      r.height <= 0
    ) {
      continue;
    }
    const re = r.matrixWorld.elements;
    const rx = Number(re[0]);
    const ry = Number(re[1]);
    const rz = Number(re[2]);
    const rLen = Math.hypot(rx, ry, rz) || 1;
    const ux = Number(re[4]);
    const uy = Number(re[5]);
    const uz = Number(re[6]);
    const uLen = Math.hypot(ux, uy, uz) || 1;
    const rawRange = (r as { readonly range?: unknown }).range;
    out.push({
      id: state.id++,
      kind: 'rect',
      position: [Number(re[12]), Number(re[13]), Number(re[14])],
      direction: [rx / rLen, ry / rLen, rz / rLen],
      range: r.width * 0.5,
      ...(typeof rawRange === 'number' && Number.isFinite(rawRange) && rawRange > 0
        ? { rectRange: rawRange }
        : {}),
      rectHalfHeight: [ux / uLen, uy / uLen, uz / uLen, r.height * 0.5],
      color: [r.color.r, r.color.g, r.color.b],
      intensity: r.intensity,
      castShadow: false,
    });
  }
}

export function appendPunctualAndRectLightInputs(
  points: readonly GenericPointLightLike[],
  spots: readonly GenericSpotLightLike[],
  rects: readonly GenericRectLightLike[],
  shadowsEnabled: boolean,
  out: KernelStandardLightInput[],
  state: { id: number; slot: number },
  cameraMask: number | undefined,
  onInvalidSpotMap: (reason: 'mag' | 'ies') => never,
): void {
  for (const p of points) {
    if (!isLightInCameraLayer(p as { layers?: { mask: number } }, cameraMask)) continue;
    const pe = p.matrixWorld.elements;
    const cast = shadowsEnabled && p.castShadow && p.intensity > 0 && state.slot < 4;
    out.push(
      stripUndefinedProps<KernelStandardLightInput>({
        id: state.id++,
        kind: 'point',
        position: [Number(pe[12]), Number(pe[13]), Number(pe[14])],
        color: [p.color.r, p.color.g, p.color.b],
        intensity: p.intensity,
        range: p.distance > 0 ? p.distance : 1e9,
        decay: p.decay,
        castShadow: cast,
        cascadeCount: cast ? ++state.slot : 0,
        shadowNear: p.shadow?.camera?.near,
        shadowDistance: p.shadow?.camera?.far ?? (p.distance > 0 ? p.distance : 40),
        ...extractShadowBiasProps(p.shadow, cameraMask),
      }),
    );
  }
  appendSpotLightInputs(spots, shadowsEnabled, out, state, cameraMask, onInvalidSpotMap);
  appendRectLightInputs(rects, out, state, cameraMask);
}

export function buildStandardSkylightInput(
  ambients: readonly {
    readonly intensity: number;
    readonly color: { r: number; g: number; b: number };
    readonly layers?: { readonly mask: number };
  }[],
  hemispheres: readonly GenericHemisphereLightLike[],
  envIrradiance?: {
    readonly sky: readonly [number, number, number];
    readonly ground: readonly [number, number, number];
    readonly intensity: number;
  },
  cameraMask?: number,
): KernelStandardSkylightInput {
  const sky: Vec3Tuple = [0, 0, 0];
  const gnd: Vec3Tuple = [0, 0, 0];
  const hemiDir: [number, number, number, number] = [0, 0, 0, 0];
  const invPi = 1 / Math.PI;
  let activeLights = 0;
  for (const a of ambients) {
    if (!isLightInCameraLayer(a, cameraMask)) continue;
    activeLights += 1;
    const s = a.intensity * invPi;
    sky[0] += a.color.r * s;
    sky[1] += a.color.g * s;
    sky[2] += a.color.b * s;
    gnd[0] += a.color.r * s;
    gnd[1] += a.color.g * s;
    gnd[2] += a.color.b * s;
  }
  for (const h of hemispheres) {
    if (!isLightInCameraLayer(h as { layers?: { mask: number } }, cameraMask)) continue;
    activeLights += 1;
    const s = h.intensity * invPi;
    sky[0] += h.color.r * s;
    sky[1] += h.color.g * s;
    sky[2] += h.color.b * s;
    gnd[0] += h.groundColor.r * s;
    gnd[1] += h.groundColor.g * s;
    gnd[2] += h.groundColor.b * s;
    const he = h.matrixWorld.elements;
    const hx = Number(he[12]);
    const hy = Number(he[13]);
    const hz = Number(he[14]);
    const len = Math.hypot(hx, hy, hz);
    if (len > 1e-6 && h.intensity > 0) {
      hemiDir[0] += (hx / len) * h.intensity;
      hemiDir[1] += (hy / len) * h.intensity;
      hemiDir[2] += (hz / len) * h.intensity;
      hemiDir[3] += h.intensity;
    }
  }
  let hasEnv = false;
  if (envIrradiance && envIrradiance.intensity > 0) {
    const ei = envIrradiance.intensity;
    sky[0] += envIrradiance.sky[0] * ei;
    sky[1] += envIrradiance.sky[1] * ei;
    sky[2] += envIrradiance.sky[2] * ei;
    gnd[0] += envIrradiance.ground[0] * ei;
    gnd[1] += envIrradiance.ground[1] * ei;
    gnd[2] += envIrradiance.ground[2] * ei;
    hasEnv = true;
  }
  if (!hasEnv && activeLights === 0) {
    return { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 };
  }
  const dirLen = hemiDir[3] > 0 ? Math.hypot(hemiDir[0], hemiDir[1], hemiDir[2]) : 0;
  return stripUndefinedProps<KernelStandardSkylightInput>({
    skyColor: sky,
    groundColor: gnd,
    intensity: 1,
    irradianceOnly: hasEnv ? undefined : true,
    direction:
      dirLen > 1e-6 ? [hemiDir[0] / dirLen, hemiDir[1] / dirLen, hemiDir[2] / dirLen] : undefined,
  });
}

export interface ShadowCasterFlagLightLike {
  castShadow: boolean;
  intensity?: number;
  shadow?: {
    autoUpdate?: boolean;
    needsUpdate?: boolean;
    /** @internal */
    _dynShadowOnly?: boolean;
  };
}

function scanPunctualShadowCasters(
  punctuals: readonly ShadowCasterFlagLightLike[],
  pending: ShadowCasterFlagLightLike[],
): { hasCaster: boolean; anyAuto: boolean; needsUpd: boolean } {
  let hasCaster = false;
  let anyAuto = false;
  let needsUpd = false;
  for (const light of punctuals) {
    if (!light.castShadow || (light.intensity ?? 0) <= 0) continue;
    if (light.shadow?.needsUpdate) {
      pending.push(light);
      needsUpd = true;
    }
    hasCaster = true;
    if (light.shadow?.autoUpdate !== false) anyAuto = true;
  }
  return { hasCaster, anyAuto, needsUpd };
}

export function evaluateShadowCasterUpdateFlags<TD extends GenericDirectionalLightLike>(
  directionals: readonly TD[],
  punctuals: readonly ShadowCasterFlagLightLike[],
  shadowsEnabled: boolean,
  shadowAutoUpdate: boolean | undefined,
  pending: ShadowCasterFlagLightLike[],
): { readonly skipShadowRender: boolean; readonly forceRevisionBump: boolean } {
  pending.length = 0;
  if (!shadowsEnabled || shadowAutoUpdate === false) {
    return {
      skipShadowRender: shadowsEnabled && shadowAutoUpdate === false,
      forceRevisionBump: false,
    };
  }
  const plan = planDirectionalCsm(directionals);
  const slotted = new Set<TD>(plan ? [plan.primary, ...plan.auxiliaries.map((a) => a.light)] : []);
  let { hasCaster, anyAuto, needsUpd } = scanPunctualShadowCasters(punctuals, pending);
  for (const dir of directionals) {
    if (!dir.castShadow || dir.intensity <= 0) continue;
    if (dir.shadow?.needsUpdate) pending.push(dir as ShadowCasterFlagLightLike);
    if (!slotted.has(dir)) {
      if (dir.shadow?._dynShadowOnly && dir.shadow.needsUpdate) needsUpd = true;
      continue;
    }
    hasCaster = true;
    if (dir.shadow?.autoUpdate !== false) anyAuto = true;
    if (dir.shadow?.needsUpdate) needsUpd = true;
  }
  return { skipShadowRender: hasCaster && !anyAuto && !needsUpd, forceRevisionBump: needsUpd };
}

// ---------------------------------------------------------------------------
// Retained Draw-Row & Transform Slab Reconciliation Primitives
// ---------------------------------------------------------------------------

export interface RetainedRowState {
  objectId: RenderObjectId;
  entityId: number;
  meshId: MeshId;
  submeshIndex: number;
  materialId: MaterialId;
  objFlags: number;
  queue: number;
  layerMask: number;
  skinSlot: number;
  paramZ: number;
  boundsMin: readonly [number, number, number];
  boundsMax: readonly [number, number, number];
  customMatrix: boolean;
  isTransmission?: boolean | undefined;
  transmissionBack?: boolean | undefined;
  prevMat: Float32Array;
  prevMatF64: Float64Array;
  slabSlot?: KernelTransformSlabSlot | undefined;
}

export interface RetainedMaterialFlagLike {
  readonly key: string;
  readonly materialId: MaterialId;
  readonly transparent: boolean;
  readonly masked: boolean;
  readonly fog: boolean;
  readonly queue: number;
  readonly blendState?: GPUBlendState | undefined;
  readonly hasTransmission: boolean;
  readonly hasRoughTransmission: boolean;
  readonly stencilWrite: boolean;
  readonly stencilRef: number;
}

export interface RetainedObjectTrackState<TObj = unknown, TGeo = unknown, TMat = unknown> {
  obj: TObj;
  rows: RetainedRowState[];
  lastSeenEpoch: number;
  triangleCount: number;
  liveCount: number;
  groupOrder?: number | undefined;
  rawGeo?: TGeo | null | undefined;
  rowSrcMats?: TMat[] | undefined;
  transparent?: boolean;
  unfoggedOpaque?: boolean;
  customBlend?: boolean;
  alphaReducing?: boolean;
  hasTransmission?: boolean;
  hasRoughTransmission?: boolean;
  stencilRef?: number | undefined;
  skinned?: boolean;
  hasSpecialFlags?: boolean;
  instCount?: number | undefined;
  instMatrixAttribute?: object | undefined;
  instColorAttribute?: object | undefined;
  instMatVer?: number | undefined;
  instColVer?: number | undefined;
  hiddenFrames?: number;
  staticSubtree?: { lastReplayedEpoch: number; evicted?: boolean } | undefined;
  fastGeo?: TGeo | undefined;
  fastRtGeo?: unknown;
  fastMat?: TMat | undefined;
  fastRtMat?: unknown;
  fastMirrored?: boolean | undefined;
  fastPreserveOpaqueAlpha?: boolean | undefined;
  fastUvChannel?: number | undefined;
  fastKind?: 0 | 1 | 2 | undefined;
  fastCast?: boolean | undefined;
  fastRecv?: boolean | undefined;
  fastFrustum?: boolean | undefined;
  fastMask?: number | undefined;
  lastSyncedWorldVer?: number | undefined;
  liveIdx?: number | undefined;
}

export interface RetainedDesiredDraw<TMat = unknown> {
  readonly subIdx: number;
  readonly mat: RetainedMaterialFlagLike;
  readonly srcMat: TMat;
  readonly transmissionBack?: boolean | undefined;
  readonly customMat?: Float32Array | undefined;
  readonly color?: Vec3Tuple | undefined;
  readonly meshId?: MeshId | undefined;
  readonly geoKey?: string | undefined;
}

export interface RetainedDeltaCommitInput {
  readonly upserts: UpsertObjectInput[];
  readonly removed: RenderObjectId[];
  readonly paramGroups: SceneInstanceParams[];
  readonly instancedBatches: SceneInstancedBatchInput[];
  readonly fallbackUpserts: KernelStandardRenderObjectInput[];
  readonly staticIds: number[];
  readonly staticMats: number[];
  readonly skinOffset: number;
  readonly skinnedCount: number;
  readonly dirtyTransforms: number;
  readonly hasTransparent?: boolean | undefined;
  readonly publishLights?: boolean | undefined;
  readonly deferCommitDelta?: boolean | undefined;
}

export function createRetainedObjectUpsert(
  row: RetainedRowState,
  renderOrder: number,
): UpsertObjectInput {
  return {
    objectId: row.objectId,
    meshId: row.meshId,
    submeshStart: row.submeshIndex,
    submeshCount: 1,
    materialId: row.materialId,
    layerMask: row.layerMask,
    objFlags: row.objFlags,
    skinSlot: row.skinSlot,
    queue: row.queue,
    entityOrder: renderOrder & 0xffff,
    localBoundsMin: row.boundsMin,
    localBoundsMax: row.boundsMax,
  };
}

export function bindRetainedRowTransformSlab(
  matrixWorldHost: { elements: ArrayLike<number> },
  row: RetainedRowState,
  customMat: Float32Array | undefined,
  isStatic: boolean,
  castShadow: boolean,
  transformSlab: KernelTransformSlab,
  staticIds: number[],
  staticMats: number[],
): { readonly shadowBumped: boolean; readonly dirty: boolean } {
  const m16 = customMat ?? matrixWorldHost.elements;
  const dirty = matricesDiffer16(row.prevMat, m16);
  let shadowBumped = false;
  if (dirty) {
    for (let k = 0; k < 16; k++) row.prevMat[k] = Number(m16[k]);
    if (castShadow) shadowBumped = true;
  }
  if (isStatic) {
    if (row.slabSlot) {
      transformSlab.free(row.slabSlot, row.customMatrix ? undefined : matrixWorldHost);
      row.slabSlot = undefined;
    }
    staticIds.push(row.objectId);
    for (let k = 0; k < 16; k++) staticMats.push(Number(m16[k]));
    return { shadowBumped, dirty: true };
  }
  if (customMat) {
    if (!row.slabSlot) row.slabSlot = transformSlab.allocate(row.objectId, customMat);
    else row.slabSlot.view.set(customMat);
    row.customMatrix = true;
    return { shadowBumped, dirty };
  }
  row.customMatrix = false;
  if (!row.slabSlot) {
    row.slabSlot = transformSlab.allocate(row.objectId, matrixWorldHost.elements);
    matrixWorldHost.elements = row.slabSlot.view;
  } else if (matrixWorldHost.elements !== row.slabSlot.view) {
    for (let k = 0; k < 16; k++) row.slabSlot.view[k] = Number(matrixWorldHost.elements[k]);
    matrixWorldHost.elements = row.slabSlot.view;
  }
  return { shadowBumped, dirty };
}

export function trimRetainedObjectRows(
  rows: RetainedRowState[],
  matrixWorldHost: { elements: ArrayLike<number> },
  targetLen: number,
  transformSlab: KernelTransformSlab,
  source: KernelSceneSource | undefined,
  removed: RenderObjectId[],
): void {
  for (let i = targetLen; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (row.slabSlot) {
      transformSlab.free(row.slabSlot, row.customMatrix ? undefined : matrixWorldHost);
    }
    source?.releaseObjectId(row.objectId);
    removed.push(row.objectId);
  }
  rows.length = targetLen;
}

export function recordRetainedMaterialFlags<TObj>(
  state: RetainedObjectTrackState<TObj>,
  mat: RetainedMaterialFlagLike,
): void {
  if (mat.transparent) {
    state.transparent = true;
    state.hasSpecialFlags = true;
  } else if (!mat.fog) {
    state.unfoggedOpaque = true;
    state.hasSpecialFlags = true;
  }
  if (mat.blendState) {
    state.customBlend = true;
    state.hasSpecialFlags = true;
    if (canBlendReduceOpaqueAlpha(mat.blendState)) state.alphaReducing = true;
  }
  if (mat.hasTransmission) {
    state.hasTransmission = true;
    state.hasSpecialFlags = true;
  }
  if (mat.hasRoughTransmission) {
    state.hasRoughTransmission = true;
    state.hasSpecialFlags = true;
  }
  if (mat.stencilWrite) {
    state.stencilRef = mat.stencilRef;
    state.hasSpecialFlags = true;
  }
}

export function computeRetainedRowFlags(
  cast: boolean,
  recv: boolean,
  frustumCulled: boolean,
  ptsBillboard: boolean,
  transparent: boolean,
  masked: boolean,
  keepCustomShadowQueue = false,
  transmissive = false,
): number {
  const effectiveCast = cast && (!transparent || masked || keepCustomShadowQueue || transmissive);
  return (
    OBJ_FLAG_VISIBLE |
    (effectiveCast ? OBJ_FLAG_CAST_SHADOW : 0) |
    (recv ? OBJ_FLAG_RECEIVE_SHADOW : 0) |
    (frustumCulled && !ptsBillboard ? OBJ_FLAG_FRUSTUM_CULLED : 0) |
    (transparent ? OBJ_FLAG_TRANSPARENT : 0) |
    (masked ? OBJ_FLAG_MASKED : 0)
  );
}

export function pushFallbackRenderRows(
  fallbackUpserts: KernelStandardRenderObjectInput[],
  objectNumericId: number,
  matrixWorldElements: ArrayLike<number>,
  row: RetainedRowState,
  geoKey: string,
  matKey: string,
  subIdx: number,
  customMat: Float32Array | undefined,
  instanced:
    | {
        readonly count: number;
        readonly matrices: ArrayLike<number>;
        readonly colors?: ArrayLike<number> | undefined;
      }
    | undefined,
  isSkin: boolean,
  skinWorldSpace: boolean,
  mask: number,
  cast: boolean,
  recv: boolean,
  queue: number,
  color?: Vec3Tuple,
): void {
  const mv =
    customMat ??
    (row.slabSlot ? row.slabSlot.view : new Float32Array(Array.from(matrixWorldElements)));
  if (!instanced) {
    fallbackUpserts.push(
      stripUndefinedProps<KernelStandardRenderObjectInput>({
        entityId: row.entityId,
        meshKey: geoKey,
        materialKey: matKey,
        submeshIndex: subIdx,
        worldMatrix: new Float32Array(mv),
        tint: color ? [color[0], color[1], color[2], 1] : undefined,
        layerMask: mask,
        castShadow: cast,
        receiveShadow: recv,
        queue,
        skinKey: isSkin ? `skin-${objectNumericId}` : undefined,
        skinInLocalSpace: isSkin && !skinWorldSpace,
      }),
    );
    return;
  }
  const cArr = instanced.colors;
  for (let k = 0; k < instanced.count; k++) {
    const wm = new Float32Array(16);
    multiplyMat4AtOffsets(wm, 0, mv, 0, instanced.matrices, k * 16);
    const tint = cArr
      ? ([
          Number(cArr[k * 3] ?? 1),
          Number(cArr[k * 3 + 1] ?? 1),
          Number(cArr[k * 3 + 2] ?? 1),
          1,
        ] as const)
      : undefined;
    fallbackUpserts.push(
      stripUndefinedProps<KernelStandardRenderObjectInput>({
        entityId: row.entityId * 10000 + k,
        meshKey: geoKey,
        materialKey: matKey,
        submeshIndex: subIdx,
        worldMatrix: wm,
        tint,
        layerMask: mask,
        castShadow: cast,
        receiveShadow: recv,
        queue,
      }),
    );
  }
}

export function buildInstancedBatchInputs(
  rows: readonly RetainedRowState[],
  count: number,
  matrixArray: Float32Array,
  colorArray: Float32Array | undefined,
  paramZ: number,
  outBatches: SceneInstancedBatchInput[],
): void {
  const flags = INSTANCES_FLAG_WRITE_INSTANCE_INDEX | (colorArray ? INSTANCES_FLAG_HAS_COLORS : 0);
  const matrices = matrixArray.subarray(0, count * 16);
  const colors = colorArray ? colorArray.subarray(0, count * 3) : undefined;
  for (const row of rows) {
    outBatches.push(
      stripUndefinedProps<SceneInstancedBatchInput>({
        objectId: row.objectId,
        instanceCount: count,
        paramZ,
        flags,
        matrices,
        colors,
      }),
    );
  }
}

export function commitRetainedSceneDelta(
  source: KernelSceneSource,
  transformSlab: KernelTransformSlab,
  frameSkinJoints: Float32Array,
  prevFallbackIds: Set<number>,
  input: RetainedDeltaCommitInput,
  lights: readonly KernelStandardLightInput[],
  forceShadowBump: boolean,
): { readonly result: Result<number, KernelError>; readonly nextFallbackIds: Set<number> } {
  if (source.supportsScene4Bgl === false && typeof source.syncIncremental === 'function') {
    const removedEntityIds = Array.from(prevFallbackIds).filter(
      (id) => !input.fallbackUpserts.some((u) => u.entityId === id),
    );
    const fb = source.syncIncremental(
      stripUndefinedProps<Parameters<NonNullable<KernelSceneSource['syncIncremental']>>[0]>({
        upserts: input.fallbackUpserts,
        removedEntityIds,
        lights: input.publishLights === false ? undefined : lights,
      }),
    );
    const nextIds = new Set(input.fallbackUpserts.map((u) => u.entityId));
    return { result: fb.ok ? ok(0) : fb, nextFallbackIds: nextIds };
  }
  const reportedDirty = input.dirtyTransforms;
  const committed = source.commitSceneDelta(
    (writer) => {
      if (input.removed.length) writer.removeObjects(input.removed);
      if (input.upserts.length) writer.upsertObjects(input.upserts);
      transformSlab.writeToDelta(writer);
      if (input.staticIds.length > 0) {
        writer.setTransforms(
          new Uint32Array(input.staticIds),
          new Float32Array(input.staticMats),
          input.staticIds.length,
        );
      }
      if (input.paramGroups.length) writer.setInstanceParams(input.paramGroups);
      for (const batch of input.instancedBatches) writer.setInstances(batch);
      if (input.skinOffset > 0) writer.setSkinJoints(0, frameSkinJoints, input.skinOffset);
    },
    {
      lights: input.publishLights === false ? undefined : lights,
      deferCommit: input.deferCommitDelta,
      meta: {
        hasTransparent: Boolean(input.hasTransparent),
        skinnedObjectCount: input.skinnedCount,
        shadowCastersChanged:
          input.upserts.length > 0 ||
          input.removed.length > 0 ||
          input.skinOffset > 0 ||
          forceShadowBump,
        upserts: input.upserts.length,
        dirtyTransforms: reportedDirty,
        removed: input.removed.length,
      },
    },
  );
  return {
    result: committed.ok ? ok(reportedDirty) : committed,
    nextFallbackIds: prevFallbackIds,
  };
}

export type LooseCameraInput = LooseProps<KernelStandardCameraInput>;

import type { KernelPrimitiveTopology } from './index.js';

export interface RetainedTransparentSortEntry<TObj = unknown, TGeo = unknown, TMat = unknown> {
  readonly row: RetainedRowState;
  readonly obj: TObj;
  readonly geo: TGeo | null;
  readonly mat: TMat;
  readonly z: number;
  readonly groupOrder: number;
  readonly passOrder: number;
}

export interface RetainedFrameAccumulator<TMat = unknown, TObj = unknown, TGeo = unknown>
  extends RetainedDeltaCommitInput {
  upserts: UpsertObjectInput[];
  upsertByOid: Map<number, UpsertObjectInput>;
  removed: RenderObjectId[];
  paramGroups: SceneInstanceParams[];
  fallbackUpserts: KernelStandardRenderObjectInput[];
  transItems: RetainedTransparentSortEntry<TObj, TGeo, TMat>[];
  staticIds: number[];
  staticMats: number[];
  skinOffset: number;
  skinnedCount: number;
  dirtyTransforms: number;
  instRemoved: number;
  triTotal: number;
  objTotal: number;
  hasTransparent?: boolean;
  hasUnfogged?: boolean;
  hasCustomBlend?: boolean;
  hasAlphaRed?: boolean;
  hasTrans?: boolean;
  hasRoughTrans?: boolean;
  stencilRef?: number | undefined;
}

export function accumulateRetainedObjectFlags<TMat, TObj, TGeo>(
  acc: RetainedFrameAccumulator<TMat, TObj, TGeo>,
  state: RetainedObjectTrackState<TObj>,
): void {
  if (state.transparent) acc.hasTransparent = true;
  if (state.unfoggedOpaque) acc.hasUnfogged = true;
  if (state.customBlend) acc.hasCustomBlend = true;
  if (state.alphaReducing) acc.hasAlphaRed = true;
  if (state.hasTransmission) acc.hasTrans = true;
  if (state.hasRoughTransmission) acc.hasRoughTrans = true;
  if (state.stencilRef !== undefined) acc.stencilRef ??= state.stencilRef;
  if (state.skinned) acc.skinnedCount += 1;
  acc.triTotal += state.triangleCount;
  acc.objTotal += state.liveCount;
}

export function classifyGenericRenderTopology(
  record: Record<string, unknown>,
  primaryMat: Record<string, unknown>,
  worldMatrixElements: ArrayLike<number>,
): {
  readonly isSp: boolean;
  readonly isSkin: boolean;
  readonly isInst: boolean;
  readonly ptsBb: boolean;
  readonly wireframe: boolean;
  readonly topo: KernelPrimitiveTopology;
  readonly mir: boolean;
} {
  const isSp = record.isSprite === true;
  const isSkin = record.isSkinnedMesh === true;
  const isInst = record.isInstancedMesh === true;
  const isPts = record.isPoints === true;
  const wireframe = !isSp && !isPts && !record.isLine && primaryMat.wireframe === true;
  const baseTopo: KernelPrimitiveTopology = record.isLine
    ? record.isLineSegments || record.isLineLoop
      ? 'line-list'
      : 'line-strip'
    : isPts
      ? 'point-list'
      : 'triangle-list';
  const pointSize = typeof primaryMat.size === 'number' ? primaryMat.size : 1;
  const ptsBb = Boolean(
    isPts &&
      primaryMat.isPointsMaterial &&
      !primaryMat.isPointsNodeMaterial &&
      (primaryMat.map != null || primaryMat.sizeAttenuation !== false || pointSize > 1),
  );
  const topo: KernelPrimitiveTopology = ptsBb
    ? 'triangle-list'
    : wireframe
      ? 'line-list'
      : baseTopo;
  const mir =
    topo === 'triangle-list' && !isSp && !isPts && determinantMat3(worldMatrixElements) < 0;
  return { isSp, isSkin, isInst, ptsBb, wireframe, topo, mir };
}

export function buildBatchedSubmeshDraws<
  TMat,
  TEntry extends RetainedMaterialFlagLike & { readonly key: string },
>(
  instances: readonly { active: boolean; visible: boolean; geometryIndex: number }[],
  submeshCount: number,
  parentWorldElements: ArrayLike<number>,
  matrixTexData: Float32Array | undefined,
  colorTexData: Float32Array | undefined,
  primaryMat: TMat,
  matEntry: TEntry,
): RetainedDesiredDraw<TMat>[] {
  const desired: RetainedDesiredDraw<TMat>[] = [];
  for (let i = 0; i < instances.length; i += 1) {
    const info = instances[i];
    if (
      !info?.active ||
      !info.visible ||
      info.geometryIndex < 0 ||
      info.geometryIndex + 1 >= submeshCount
    ) {
      continue;
    }
    const worldMat = new Float32Array(16);
    if (matrixTexData)
      multiplyMat4AtOffsets(worldMat, 0, parentWorldElements, 0, matrixTexData, i * 16);
    else worldMat.set(parentWorldElements);
    const color: Vec3Tuple | undefined = colorTexData
      ? [colorTexData[i * 4] ?? 1, colorTexData[i * 4 + 1] ?? 1, colorTexData[i * 4 + 2] ?? 1]
      : undefined;
    desired.push({
      subIdx: info.geometryIndex + 1,
      mat: matEntry,
      srcMat: primaryMat,
      customMat: worldMat,
      color,
    });
  }
  return desired;
}

export interface RetainedRowReconcileFlags {
  readonly isInst: boolean;
  readonly isSkin: boolean;
  readonly skinSlot: number;
  readonly skinWS: boolean;
  readonly ptsBb: boolean;
  readonly cast: boolean;
  readonly recv: boolean;
  readonly paramZ: number;
  readonly mask: number;
  readonly isStatic: boolean;
  readonly frustumCulled: boolean;
  readonly renderOrder: number;
  readonly groupOrder?: number | undefined;
  readonly objectNumericId: number;
  readonly hasTransparentSort: boolean;
  readonly cameraWorld?: ArrayLike<number> | undefined;
  readonly cameraWorldInverse?: ArrayLike<number> | undefined;
  readonly cameraProjection?: ArrayLike<number> | undefined;
  readonly instancedFallback?:
    | {
        readonly count: number;
        readonly matrices: ArrayLike<number>;
        readonly colors?: ArrayLike<number> | undefined;
      }
    | undefined;
}

export function projectRetainedClipZ(
  worldMat: ArrayLike<number>,
  rawGeo: unknown,
  camViewInv: ArrayLike<number> | undefined,
  camProj: ArrayLike<number> | undefined,
  camWorld: ArrayLike<number> | undefined,
): number {
  const geo = rawGeo as
    | {
        boundingSphere?: { center: { x: number; y: number; z: number } } | null;
        computeBoundingSphere?: () => void;
      }
    | null
    | undefined;
  if (geo && geo.boundingSphere === null && typeof geo.computeBoundingSphere === 'function') {
    geo.computeBoundingSphere();
  }
  const c = geo?.boundingSphere?.center;
  const cx = c ? c.x : 0;
  const cy = c ? c.y : 0;
  const cz = c ? c.z : 0;
  const wx =
    (worldMat[0] as number) * cx +
    (worldMat[4] as number) * cy +
    (worldMat[8] as number) * cz +
    (worldMat[12] as number);
  const wy =
    (worldMat[1] as number) * cx +
    (worldMat[5] as number) * cy +
    (worldMat[9] as number) * cz +
    (worldMat[13] as number);
  const wz =
    (worldMat[2] as number) * cx +
    (worldMat[6] as number) * cy +
    (worldMat[10] as number) * cz +
    (worldMat[14] as number);
  const ww =
    (worldMat[3] as number) * cx +
    (worldMat[7] as number) * cy +
    (worldMat[11] as number) * cz +
    (worldMat[15] as number);
  if (camViewInv && camProj) {
    const p2 = camProj[2] as number;
    const p6 = camProj[6] as number;
    const vz =
      (camViewInv[2] as number) * wx +
      (camViewInv[6] as number) * wy +
      (camViewInv[10] as number) * wz +
      (camViewInv[14] as number) * ww;
    const vw =
      (camViewInv[3] as number) * wx +
      (camViewInv[7] as number) * wy +
      (camViewInv[11] as number) * wz +
      (camViewInv[15] as number) * ww;
    if (p2 === 0 && p6 === 0) {
      return (camProj[10] as number) * vz + (camProj[14] as number) * vw;
    }
    const vx =
      (camViewInv[0] as number) * wx +
      (camViewInv[4] as number) * wy +
      (camViewInv[8] as number) * wz +
      (camViewInv[12] as number) * ww;
    const vy =
      (camViewInv[1] as number) * wx +
      (camViewInv[5] as number) * wy +
      (camViewInv[9] as number) * wz +
      (camViewInv[13] as number) * ww;
    return p2 * vx + p6 * vy + (camProj[10] as number) * vz + (camProj[14] as number) * vw;
  }
  const cw = camWorld ?? IDENTITY_MAT4_F32;
  return -(
    (wx - (cw[12] as number)) * (cw[8] as number) +
    (wy - (cw[13] as number)) * (cw[9] as number) +
    (wz - (cw[14] as number)) * (cw[10] as number)
  );
}

function didRetainedBoundsChange(
  row: RetainedRowState,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
): boolean {
  return (
    row.boundsMin[0] !== boundsMin[0] ||
    row.boundsMin[1] !== boundsMin[1] ||
    row.boundsMin[2] !== boundsMin[2] ||
    row.boundsMax[0] !== boundsMax[0] ||
    row.boundsMax[1] !== boundsMax[1] ||
    row.boundsMax[2] !== boundsMax[2]
  );
}

function hasRetainedRowDrawStateChanged<TMat>(
  row: RetainedRowState,
  meshId: MeshId,
  desired: RetainedDesiredDraw<TMat>,
  flags: number,
  queue: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  rf: RetainedRowReconcileFlags,
): boolean {
  const matEntry = desired.mat;
  const checkQueueChange =
    !matEntry.transparent || queue >= 3900 || row.queue >= 3900 || row.queue < 3000;
  return (
    row.meshId !== meshId ||
    row.submeshIndex !== desired.subIdx ||
    row.materialId !== matEntry.materialId ||
    row.objFlags !== flags ||
    (checkQueueChange && row.queue !== queue) ||
    row.layerMask !== rf.mask ||
    row.skinSlot !== rf.skinSlot ||
    didRetainedBoundsChange(row, boundsMin, boundsMax)
  );
}

function syncSingleRetainedRow<TMat, TObj, TGeo>(
  row: RetainedRowState,
  meshId: MeshId,
  desired: RetainedDesiredDraw<TMat>,
  flags: number,
  queue: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  rf: RetainedRowReconcileFlags,
  acc: RetainedFrameAccumulator<TMat, TObj, TGeo>,
): boolean {
  const matEntry = desired.mat;
  row.isTransmission = matEntry.hasTransmission;
  row.transmissionBack = desired.transmissionBack === true;
  const changed = hasRetainedRowDrawStateChanged(
    row,
    meshId,
    desired,
    flags,
    queue,
    boundsMin,
    boundsMax,
    rf,
  );
  let shadowBumped = false;
  if (changed) {
    Object.assign(row, {
      meshId,
      submeshIndex: desired.subIdx,
      materialId: matEntry.materialId,
      objFlags: flags,
      queue,
      layerMask: rf.mask,
      skinSlot: rf.skinSlot,
      boundsMin,
      boundsMax,
    });
    const upsert = createRetainedObjectUpsert(row, rf.renderOrder);
    acc.upserts.push(upsert);
    acc.upsertByOid.set(row.objectId, upsert);
    if (rf.cast) shadowBumped = true;
  }
  if (changed || row.paramZ !== rf.paramZ || desired.color) {
    row.paramZ = rf.paramZ;
    acc.paramGroups.push({
      rows: [
        {
          objectId: row.objectId,
          skinSlot: rf.skinSlot || (matEntry.transparent && !rf.isSkin ? row.objectId : 0),
        },
      ],
      colors: desired.color ? new Float32Array(desired.color) : undefined,
      objectParamZ: rf.paramZ,
    });
  }
  return shadowBumped;
}

function resizeRetainedObjectRows<
  TMat,
  TObj extends { readonly matrixWorld: { elements: ArrayLike<number> } },
  TGeo,
>(
  state: RetainedObjectTrackState<TObj, TGeo, TMat>,
  desiredLen: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  transformSlab: KernelTransformSlab,
  source: KernelSceneSource,
  nextEntityId: () => number,
  removed: RenderObjectId[],
): void {
  if (state.rows.length > desiredLen) {
    trimRetainedObjectRows(
      state.rows,
      state.obj.matrixWorld,
      desiredLen,
      transformSlab,
      source,
      removed,
    );
  }
  while (state.rows.length < desiredLen) {
    const prevMat = new Float32Array(16);
    state.rows.push({
      objectId: source.allocateObjectId(),
      entityId: nextEntityId(),
      meshId: 0 as MeshId,
      submeshIndex: -1,
      materialId: 0 as MaterialId,
      objFlags: 0,
      queue: 0,
      layerMask: 0,
      skinSlot: -1,
      paramZ: 99,
      boundsMin,
      boundsMax,
      customMatrix: false,
      prevMat,
      prevMatF64: new Float64Array(prevMat.buffer, 0, 8),
    });
  }
}

function resolveRetainedRowQueue(
  row: RetainedRowState,
  matTransparent: boolean,
  matQueue: number,
  keepCustomShadowQueue: boolean,
): number {
  if (!matTransparent || keepCustomShadowQueue) return matQueue;
  return row.queue >= 3000 && row.queue < 3900 ? row.queue : 3000;
}

function enqueueTransparentRetainedSortItem<TMat, TObj, TGeo>(
  obj: TObj,
  row: RetainedRowState,
  draw: RetainedDesiredDraw<TMat>,
  rawGeo: TGeo | null,
  baseMat: ArrayLike<number>,
  cachedBaseClipZ: number | undefined,
  groupOrder: number,
  passOrder: number,
  rf: RetainedRowReconcileFlags,
  acc: RetainedFrameAccumulator<TMat, TObj, TGeo>,
): number | undefined {
  let nextBaseClipZ = cachedBaseClipZ;
  if (nextBaseClipZ === undefined && !draw.customMat) {
    nextBaseClipZ = projectRetainedClipZ(
      baseMat,
      rawGeo,
      rf.cameraWorldInverse,
      rf.cameraProjection,
      rf.cameraWorld,
    );
  }
  const z = draw.customMat
    ? projectRetainedClipZ(
        draw.customMat,
        rawGeo,
        rf.cameraWorldInverse,
        rf.cameraProjection,
        rf.cameraWorld,
      )
    : (nextBaseClipZ as number);
  acc.transItems.push({
    row,
    obj,
    geo: rawGeo,
    mat: draw.srcMat,
    z,
    groupOrder,
    passOrder,
  });
  return nextBaseClipZ;
}

export function reconcileRetainedObjectRows<
  TMat,
  TObj extends { readonly matrixWorld: { elements: ArrayLike<number> } },
  TGeo,
>(
  obj: TObj,
  state: RetainedObjectTrackState<TObj, TGeo, TMat>,
  geo: {
    readonly key: string;
    readonly meshId: MeshId;
    readonly boundsMin: readonly [number, number, number];
    readonly boundsMax: readonly [number, number, number];
  },
  rawGeo: TGeo | null,
  desired: readonly RetainedDesiredDraw<TMat>[],
  defaultCustomMat: Float32Array | undefined,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  rf: RetainedRowReconcileFlags,
  source: KernelSceneSource,
  transformSlab: KernelTransformSlab,
  nextEntityId: () => number,
  acc: RetainedFrameAccumulator<TMat, TObj, TGeo>,
): { readonly shadowBumped: boolean; readonly anyMatrixDirty: boolean } {
  resizeRetainedObjectRows(
    state,
    desired.length,
    geo.boundsMin,
    geo.boundsMax,
    transformSlab,
    source,
    nextEntityId,
    acc.removed,
  );
  const groupOrder = rf.groupOrder ?? 0;
  const rowSrcMats = state.rowSrcMats ?? [];
  rowSrcMats.length = desired.length;
  Object.assign(state, {
    groupOrder,
    rawGeo,
    rowSrcMats,
    transparent: false,
    unfoggedOpaque: false,
    customBlend: false,
    alphaReducing: false,
    hasTransmission: false,
    hasRoughTransmission: false,
    stencilRef: undefined,
    hasSpecialFlags: Boolean(state.skinned),
  });
  const baseMat = defaultCustomMat ?? obj.matrixWorld.elements;
  let cachedBaseClipZ: number | undefined;
  let shadowBumped = false;
  let anyMatrixDirty = false;
  for (let i = 0; i < desired.length; i += 1) {
    const draw = desired[i];
    const row = state.rows[i];
    if (!draw || !row) continue;
    rowSrcMats[i] = draw.srcMat;
    const matEntry = draw.mat;
    recordRetainedMaterialFlags(state, matEntry);
    const keepCustomShadowQueue = rf.cast && matEntry.queue >= 3900;
    const flags = computeRetainedRowFlags(
      rf.cast,
      rf.recv,
      rf.frustumCulled,
      rf.ptsBb,
      matEntry.transparent,
      matEntry.masked,
      keepCustomShadowQueue,
      matEntry.hasTransmission,
    );
    const queue = resolveRetainedRowQueue(
      row,
      matEntry.transparent,
      matEntry.queue,
      keepCustomShadowQueue,
    );
    const rowCustomMat = draw.customMat ?? defaultCustomMat;
    if (matEntry.transparent && !keepCustomShadowQueue) {
      cachedBaseClipZ = enqueueTransparentRetainedSortItem(
        obj,
        row,
        draw,
        rawGeo,
        baseMat,
        cachedBaseClipZ,
        groupOrder,
        i,
        rf,
        acc,
      );
    }
    const slabRes = bindRetainedRowTransformSlab(
      obj.matrixWorld,
      row,
      rowCustomMat,
      rf.isStatic,
      rf.cast,
      transformSlab,
      acc.staticIds,
      acc.staticMats,
    );
    if (slabRes.shadowBumped) shadowBumped = true;
    if (slabRes.dirty) {
      anyMatrixDirty = true;
      if (i === 0 || draw.customMat !== undefined) acc.dirtyTransforms += 1;
    }
    const rowMeshId = draw.meshId ?? geo.meshId;
    if (syncSingleRetainedRow(row, rowMeshId, draw, flags, queue, boundsMin, boundsMax, rf, acc)) {
      shadowBumped = true;
    }
    if (!source.supportsScene4Bgl) {
      pushFallbackRenderRows(
        acc.fallbackUpserts,
        rf.objectNumericId,
        obj.matrixWorld.elements,
        row,
        draw.geoKey ?? geo.key,
        matEntry.key,
        draw.subIdx,
        rowCustomMat,
        rf.instancedFallback,
        rf.isSkin,
        rf.skinWS,
        rf.mask,
        rf.cast,
        rf.recv,
        queue,
        draw.color,
      );
    }
  }
  return { shadowBumped, anyMatrixDirty };
}

function markSeenOrEvictStatic<TObj>(
  state: RetainedObjectTrackState<TObj>,
  currentEpoch: number,
): boolean {
  const seen =
    state.lastSeenEpoch === currentEpoch || state.staticSubtree?.lastReplayedEpoch === currentEpoch;
  if (seen) {
    state.hiddenFrames = 0;
    return true;
  }
  if (state.staticSubtree) state.staticSubtree.evicted = true;
  return false;
}

const HIBERNATE_GRACE_FRAMES = 16;
const MAX_HIBERNATED_ROWS = 2048;

function shouldSkipSecondaryPassSweep<TObj, TGeo, TMat>(
  isSecondaryPass: boolean,
  state: RetainedObjectTrackState<TObj, TGeo, TMat>,
  cameraLayerMask: number,
): boolean {
  if (!isSecondaryPass || state.hiddenFrames) return false;
  const firstRow = state.rows[0];
  return (
    firstRow !== undefined &&
    firstRow.layerMask !== 0 &&
    (firstRow.layerMask & cameraLayerMask) === 0
  );
}

function canHibernateUnseenInstancedState<TObj, TGeo, TMat>(
  sceneChanged: boolean,
  state: RetainedObjectTrackState<TObj, TGeo, TMat>,
  hibernatedRows: number,
): boolean {
  return (
    !sceneChanged &&
    state.instCount !== undefined &&
    (state.hiddenFrames ?? 0) < HIBERNATE_GRACE_FRAMES &&
    hibernatedRows + state.rows.length <= MAX_HIBERNATED_ROWS
  );
}

function hideTemporarilyUnseenInstancedState<
  TMat,
  TObj extends { readonly renderOrder: number },
  TGeo,
>(
  state: RetainedObjectTrackState<TObj, TGeo, TMat>,
  shadowMapAutoUpdate: boolean,
  acc: RetainedFrameAccumulator<TMat, TObj, TGeo>,
): boolean {
  state.hiddenFrames = (state.hiddenFrames ?? 0) + 1;
  if (state.hiddenFrames !== 1) return false;
  let shadowBumped = false;
  for (let r = 0; r < state.rows.length; r++) {
    const row = state.rows[r] as RetainedRowState;
    if (row.objFlags === 0 && row.layerMask === 0) continue;
    if ((row.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0 && shadowMapAutoUpdate) {
      shadowBumped = true;
    }
    row.objFlags = 0;
    row.layerMask = 0;
    const upsert = createRetainedObjectUpsert(row, state.obj.renderOrder);
    acc.upserts.push(upsert);
    acc.upsertByOid.set(row.objectId, upsert);
  }
  return shadowBumped;
}

export function sweepUnseenRetainedObjects<
  TMat,
  TObj extends {
    readonly matrixWorld: { elements: ArrayLike<number> };
    readonly renderOrder: number;
  },
  TGeo,
>(
  tracked: Map<number, RetainedObjectTrackState<TObj>>,
  currentEpoch: number,
  sceneChanged: boolean,
  hasOverrideMaterial: boolean,
  shadowMapAutoUpdate: boolean,
  cameraLayerMask: number,
  transformSlab: KernelTransformSlab,
  source: KernelSceneSource | undefined,
  acc: RetainedFrameAccumulator<TMat, TObj, TGeo>,
): boolean {
  const isSecondaryPass = !sceneChanged && !hasOverrideMaterial && !shadowMapAutoUpdate;
  let shadowBumped = false;
  let hibernatedRows = 0;
  for (const [id, state] of tracked) {
    if (markSeenOrEvictStatic(state, currentEpoch)) continue;
    if (shouldSkipSecondaryPassSweep(isSecondaryPass, state, cameraLayerMask)) continue;
    if (canHibernateUnseenInstancedState(sceneChanged, state, hibernatedRows)) {
      hibernatedRows += state.rows.length;
      if (hideTemporarilyUnseenInstancedState(state, shadowMapAutoUpdate, acc)) {
        shadowBumped = true;
      }
      continue;
    }
    trimRetainedObjectRows(
      state.rows,
      state.obj.matrixWorld,
      0,
      transformSlab,
      source,
      acc.removed,
    );
    tracked.delete(id);
    shadowBumped = true;
  }
  return shadowBumped;
}

export function sweepUnseenRetainedStateList<
  TMat,
  TObj extends {
    readonly id: number;
    readonly matrixWorld: { elements: ArrayLike<number> };
    readonly renderOrder: number;
  },
  TGeo,
>(
  liveStates: RetainedObjectTrackState<TObj, TGeo, TMat>[],
  onEvictState: (state: RetainedObjectTrackState<TObj, TGeo, TMat>, index: number) => void,
  currentEpoch: number,
  sceneChanged: boolean,
  hasOverrideMaterial: boolean,
  shadowMapAutoUpdate: boolean,
  cameraLayerMask: number,
  transformSlab: KernelTransformSlab,
  source: KernelSceneSource | undefined,
  acc: RetainedFrameAccumulator<TMat, TObj, TGeo>,
): boolean {
  const isSecondaryPass = !sceneChanged && !hasOverrideMaterial && !shadowMapAutoUpdate;
  let shadowBumped = false;
  let hibernatedRows = 0;
  for (let i = liveStates.length - 1; i >= 0; i--) {
    const state = liveStates[i] as RetainedObjectTrackState<TObj, TGeo, TMat>;
    if (markSeenOrEvictStatic(state, currentEpoch)) continue;
    if (shouldSkipSecondaryPassSweep(isSecondaryPass, state, cameraLayerMask)) continue;
    if (canHibernateUnseenInstancedState(sceneChanged, state, hibernatedRows)) {
      hibernatedRows += state.rows.length;
      if (hideTemporarilyUnseenInstancedState(state, shadowMapAutoUpdate, acc)) {
        shadowBumped = true;
      }
      continue;
    }
    trimRetainedObjectRows(
      state.rows,
      state.obj.matrixWorld,
      0,
      transformSlab,
      source,
      acc.removed,
    );
    onEvictState(state, i);
    shadowBumped = true;
  }
  return shadowBumped;
}

function writeNormalizedFrustumPlane(
  out: Float64Array,
  off: number,
  a: number,
  b: number,
  c: number,
  d: number,
): void {
  const len = Math.hypot(a, b, c);
  const inv = len > 1e-12 ? 1 / len : 1;
  out[off] = a * inv;
  out[off + 1] = b * inv;
  out[off + 2] = c * inv;
  out[off + 3] = d * inv;
}

export function extractWebGpuFrustumPlanesInto(m: ArrayLike<number>, out: Float64Array): void {
  const m0 = m[0] as number;
  const m1 = m[1] as number;
  const m2 = m[2] as number;
  const m3 = m[3] as number;
  const m4 = m[4] as number;
  const m5 = m[5] as number;
  const m6 = m[6] as number;
  const m7 = m[7] as number;
  const m8 = m[8] as number;
  const m9 = m[9] as number;
  const m10 = m[10] as number;
  const m11 = m[11] as number;
  const m12 = m[12] as number;
  const m13 = m[13] as number;
  const m14 = m[14] as number;
  const m15 = m[15] as number;
  writeNormalizedFrustumPlane(out, 0, m3 + m0, m7 + m4, m11 + m8, m15 + m12);
  writeNormalizedFrustumPlane(out, 4, m3 - m0, m7 - m4, m11 - m8, m15 - m12);
  writeNormalizedFrustumPlane(out, 8, m3 + m1, m7 + m5, m11 + m9, m15 + m13);
  writeNormalizedFrustumPlane(out, 12, m3 - m1, m7 - m5, m11 - m9, m15 - m13);
  writeNormalizedFrustumPlane(out, 16, m2, m6, m10, m14);
  writeNormalizedFrustumPlane(out, 20, m3 - m2, m7 - m6, m11 - m10, m15 - m14);
}

export function isObjectWorldSphereOutsideFrustum(
  obj: unknown,
  rawGeo: unknown,
  world: ArrayLike<number>,
  planes: Float64Array,
): boolean {
  const bearer = obj as {
    boundingSphere?: { center: { x: number; y: number; z: number }; radius: number } | null;
    computeBoundingSphere?: () => void;
  };
  let sphere = bearer.boundingSphere;
  if (sphere === null && typeof bearer.computeBoundingSphere === 'function') {
    bearer.computeBoundingSphere();
    sphere = bearer.boundingSphere;
  }
  if (sphere === undefined) {
    const geo = rawGeo as typeof bearer | undefined;
    if (geo && geo.boundingSphere === null && typeof geo.computeBoundingSphere === 'function') {
      geo.computeBoundingSphere();
    }
    sphere = geo?.boundingSphere;
  }
  if (!sphere || !Number.isFinite(sphere.radius) || sphere.radius < 0) return false;
  const lx = sphere.center.x;
  const ly = sphere.center.y;
  const lz = sphere.center.z;
  const m0 = world[0] as number;
  const m1 = world[1] as number;
  const m2 = world[2] as number;
  const m4 = world[4] as number;
  const m5 = world[5] as number;
  const m6 = world[6] as number;
  const m8 = world[8] as number;
  const m9 = world[9] as number;
  const m10 = world[10] as number;
  const cx = m0 * lx + m4 * ly + m8 * lz + (world[12] as number);
  const cy = m1 * lx + m5 * ly + m9 * lz + (world[13] as number);
  const cz = m2 * lx + m6 * ly + m10 * lz + (world[14] as number);
  const maxScaleSq = Math.max(
    m0 * m0 + m1 * m1 + m2 * m2,
    m4 * m4 + m5 * m5 + m6 * m6,
    m8 * m8 + m9 * m9 + m10 * m10,
  );
  const negR = -(sphere.radius * Math.sqrt(maxScaleSq));
  for (let p = 0; p < 24; p += 4) {
    if (
      (planes[p] as number) * cx +
        (planes[p + 1] as number) * cy +
        (planes[p + 2] as number) * cz +
        (planes[p + 3] as number) <
      negR
    ) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Paged SoA Fused Single-Pass Transform Propagation Cache
// ---------------------------------------------------------------------------

const TRS_STRIDE = 14;
const META_STRIDE = 4;
const TF_PAGE_SHIFT = 6;
const TF_PAGE_SIZE = 1 << TF_PAGE_SHIFT;
const TF_PAGE_MASK = TF_PAGE_SIZE - 1;
const MAX_DENSE_TRANSFORM_NODE_ID = 262_144;

export interface TransformWritableMatrixLike {
  elements: { [index: number]: number; readonly length: number };
  copy?(source: unknown): unknown;
  multiplyMatrices?(a: unknown, b: unknown): unknown;
  invert?(): unknown;
}

export interface TransformPropagatableNodeLike {
  readonly id: number;
  readonly parent?: TransformPropagatableNodeLike | null | undefined;
  matrixAutoUpdate?: boolean | undefined;
  readonly matrixWorldAutoUpdate?: boolean | undefined;
  matrixWorldNeedsUpdate?: boolean | undefined;
  readonly position?: { readonly x: number; readonly y: number; readonly z: number } | undefined;
  readonly quaternion?:
    | {
        /** @internal */
        readonly _x?: number;
        /** @internal */
        readonly _y?: number;
        /** @internal */
        readonly _z?: number;
        /** @internal */
        readonly _w?: number;
        readonly x: number;
        readonly y: number;
        readonly z: number;
        readonly w: number;
      }
    | undefined;
  readonly scale?: { readonly x: number; readonly y: number; readonly z: number } | undefined;
  readonly pivot?:
    | { readonly x: number; readonly y: number; readonly z: number }
    | null
    | undefined;
  readonly children?: { readonly length: number } | undefined;
  readonly matrix?: TransformWritableMatrixLike | undefined;
  readonly matrixWorld: TransformWritableMatrixLike;
  updateMatrix?(): void;
  updateMatrixWorld(force?: boolean): void;
  readonly isCamera?: boolean | undefined;
  readonly isSkinnedMesh?: boolean | undefined;
  readonly matrixWorldInverse?: TransformWritableMatrixLike | undefined;
  readonly bindMode?: string | undefined;
  readonly bindMatrix?: TransformWritableMatrixLike | undefined;
  readonly bindMatrixInverse?: TransformWritableMatrixLike | undefined;
}

class RetainedTransformPage {
  readonly trs = new Float64Array(TF_PAGE_SIZE * TRS_STRIDE);
  readonly meta = new Int32Array(TF_PAGE_SIZE * META_STRIDE);
  readonly manualLocal: (Float64Array | undefined)[] = new Array<Float64Array | undefined>(
    TF_PAGE_SIZE,
  );
  readonly manualWorld: (Float64Array | undefined)[] = new Array<Float64Array | undefined>(
    TF_PAGE_SIZE,
  );
  readonly ids: number[] = [];
}

function writeComposedAffineAndMul(
  me: { [index: number]: number },
  pe: ArrayLike<number>,
  we: { [index: number]: number },
  px: number,
  py: number,
  pz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  const b00 = (1 - (yy + zz)) * sx;
  const b10 = (xy + wz) * sx;
  const b20 = (xz - wy) * sx;
  const b01 = (xy - wz) * sy;
  const b11 = (1 - (xx + zz)) * sy;
  const b21 = (yz + wx) * sy;
  const b02 = (xz + wy) * sz;
  const b12 = (yz - wx) * sz;
  const b22 = (1 - (xx + yy)) * sz;

  me[0] = b00;
  me[1] = b10;
  me[2] = b20;
  me[3] = 0;
  me[4] = b01;
  me[5] = b11;
  me[6] = b21;
  me[7] = 0;
  me[8] = b02;
  me[9] = b12;
  me[10] = b22;
  me[11] = 0;
  me[12] = px;
  me[13] = py;
  me[14] = pz;
  me[15] = 1;

  const a00 = pe[0] as number;
  const a10 = pe[1] as number;
  const a20 = pe[2] as number;
  const a01 = pe[4] as number;
  const a11 = pe[5] as number;
  const a21 = pe[6] as number;
  const a02 = pe[8] as number;
  const a12 = pe[9] as number;
  const a22 = pe[10] as number;

  we[0] = a00 * b00 + a01 * b10 + a02 * b20;
  we[1] = a10 * b00 + a11 * b10 + a12 * b20;
  we[2] = a20 * b00 + a21 * b10 + a22 * b20;
  we[3] = 0;
  we[4] = a00 * b01 + a01 * b11 + a02 * b21;
  we[5] = a10 * b01 + a11 * b11 + a12 * b21;
  we[6] = a20 * b01 + a21 * b11 + a22 * b21;
  we[7] = 0;
  we[8] = a00 * b02 + a01 * b12 + a02 * b22;
  we[9] = a10 * b02 + a11 * b12 + a12 * b22;
  we[10] = a20 * b02 + a21 * b12 + a22 * b22;
  we[11] = 0;
  we[12] = a00 * px + a01 * py + a02 * pz + (pe[12] as number);
  we[13] = a10 * px + a11 * py + a12 * pz + (pe[13] as number);
  we[14] = a20 * px + a21 * py + a22 * pz + (pe[14] as number);
  we[15] = 1;
}

function writeMultipliedAffineMat4(
  out: { [index: number]: number },
  a: ArrayLike<number>,
  b: ArrayLike<number>,
): void {
  const a00 = a[0] as number;
  const a10 = a[1] as number;
  const a20 = a[2] as number;
  const a01 = a[4] as number;
  const a11 = a[5] as number;
  const a21 = a[6] as number;
  const a02 = a[8] as number;
  const a12 = a[9] as number;
  const a22 = a[10] as number;

  const b00 = b[0] as number;
  const b10 = b[1] as number;
  const b20 = b[2] as number;
  const b01 = b[4] as number;
  const b11 = b[5] as number;
  const b21 = b[6] as number;
  const b02 = b[8] as number;
  const b12 = b[9] as number;
  const b22 = b[10] as number;
  const b03 = b[12] as number;
  const b13 = b[13] as number;
  const b23 = b[14] as number;

  out[0] = a00 * b00 + a01 * b10 + a02 * b20;
  out[1] = a10 * b00 + a11 * b10 + a12 * b20;
  out[2] = a20 * b00 + a21 * b10 + a22 * b20;
  out[3] = 0;
  out[4] = a00 * b01 + a01 * b11 + a02 * b21;
  out[5] = a10 * b01 + a11 * b11 + a12 * b21;
  out[6] = a20 * b01 + a21 * b11 + a22 * b21;
  out[7] = 0;
  out[8] = a00 * b02 + a01 * b12 + a02 * b22;
  out[9] = a10 * b02 + a11 * b12 + a12 * b22;
  out[10] = a20 * b02 + a21 * b12 + a22 * b22;
  out[11] = 0;
  out[12] = a00 * b03 + a01 * b13 + a02 * b23 + (a[12] as number);
  out[13] = a10 * b03 + a11 * b13 + a12 * b23 + (a[13] as number);
  out[14] = a20 * b03 + a21 * b13 + a22 * b23 + (a[14] as number);
  out[15] = 1;
}

function copyMat4Elements16(dst: { [index: number]: number }, src: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) dst[i] = src[i] as number;
}

function propagateFallbackWorldMatrix(
  obj: TransformPropagatableNodeLike,
  parent: TransformPropagatableNodeLike | null,
): void {
  if (obj.matrixWorldAutoUpdate === false || !obj.matrix) return;
  if (parent === null) {
    copyMat4Elements16(obj.matrixWorld.elements, obj.matrix.elements);
    return;
  }
  const pe = parent.matrixWorld.elements;
  const me = obj.matrix.elements;
  if (isAffineMat4(pe) && isAffineMat4(me)) {
    writeMultipliedAffineMat4(obj.matrixWorld.elements, pe, me);
    return;
  }
  if (typeof obj.matrixWorld.multiplyMatrices === 'function') {
    obj.matrixWorld.multiplyMatrices(parent.matrixWorld, obj.matrix);
    return;
  }
  multiplyMat4AtOffsets(matScratchA, 0, pe, 0, me, 0);
  copyMat4Elements16(obj.matrixWorld.elements, matScratchA);
}

function updateDerivedInverseMatrices(obj: TransformPropagatableNodeLike): void {
  if (obj.isCamera === true && obj.matrixWorldInverse) {
    const copied = obj.matrixWorldInverse.copy?.(obj.matrixWorld) as
      | { invert?: () => void }
      | undefined;
    copied?.invert?.();
  }
  if (obj.isSkinnedMesh === true && obj.bindMatrixInverse) {
    const src = obj.bindMode === 'detached' ? obj.bindMatrix : obj.matrixWorld;
    if (src) {
      const copied = obj.bindMatrixInverse.copy?.(src) as { invert?: () => void } | undefined;
      copied?.invert?.();
    }
  }
}

function doesCachedPivotMatch(
  trs: Float64Array,
  tBase: number,
  pv: TransformPropagatableNodeLike['pivot'],
): boolean {
  if (pv == null) return trs[tBase + 10] === 0;
  return (
    trs[tBase + 10] === 1 &&
    trs[tBase + 11] === pv.x &&
    trs[tBase + 12] === pv.y &&
    trs[tBase + 13] === pv.z
  );
}

function storeCachedPivot(
  trs: Float64Array,
  tBase: number,
  pv: TransformPropagatableNodeLike['pivot'],
): void {
  if (pv == null) {
    trs[tBase + 10] = 0;
    trs[tBase + 11] = 0;
    trs[tBase + 12] = 0;
    trs[tBase + 13] = 0;
  } else {
    trs[tBase + 10] = 1;
    trs[tBase + 11] = pv.x;
    trs[tBase + 12] = pv.y;
    trs[tBase + 13] = pv.z;
  }
}

export class RetainedTransformCache {
  private readonly slotById = new Uint32Array(MAX_DENSE_TRANSFORM_NODE_ID);
  private readonly overflowSlots = new Map<number, number>();
  private readonly pages: RetainedTransformPage[] = [];
  private readonly defaultUpdateMatrix?: ((...args: never[]) => unknown) | undefined;
  private readonly chainScratch: TransformPropagatableNodeLike[] = [];
  private maxDenseId = -1;
  private size = 0;
  private visitedEpoch = -1;
  private visitedCount = 0;
  private worldVerCounter = 1;
  lastWorldVer = 0;

  constructor(defaultUpdateMatrix?: ((...args: never[]) => unknown) | undefined) {
    this.defaultUpdateMatrix = defaultUpdateMatrix;
  }

  private lookupSlot(id: number): number | undefined {
    if (id >= 0 && id < MAX_DENSE_TRANSFORM_NODE_ID) {
      const raw = this.slotById[id] as number;
      return raw === 0 ? undefined : raw - 1;
    }
    return this.overflowSlots.get(id);
  }

  private indexSlot(id: number, slot: number | undefined): void {
    if (id >= 0 && id < MAX_DENSE_TRANSFORM_NODE_ID) {
      this.slotById[id] = slot === undefined ? 0 : slot + 1;
      if (slot !== undefined && id > this.maxDenseId) this.maxDenseId = id;
    } else if (slot === undefined) {
      this.overflowSlots.delete(id);
    } else {
      this.overflowSlots.set(id, slot);
    }
  }

  private allocSlot(id: number): number {
    const slot = this.size++;
    const local = slot & TF_PAGE_MASK;
    if (local === 0) this.pages.push(new RetainedTransformPage());
    const page = this.pages[slot >>> TF_PAGE_SHIFT] as RetainedTransformPage;
    page.ids[local] = id;
    page.manualLocal[local] = undefined;
    page.manualWorld[local] = undefined;
    this.indexSlot(id, slot);
    return slot;
  }

  private advanceWorldVersion(meta: Int32Array, mBase: number): number {
    let nextVer = (this.worldVerCounter + 1) & 0x3fffffff;
    if (nextVer === 0) nextVer = 1;
    this.worldVerCounter = nextVer;
    meta[mBase + 3] = nextVer;
    this.lastWorldVer = nextVer;
    return nextVer;
  }

  private captureOrCompareManualSlot(
    slots: (Float64Array | undefined)[],
    page: RetainedTransformPage,
    local: number,
    elements: ArrayLike<number>,
    invalidateTrs: boolean,
  ): boolean {
    let saved = slots[local];
    if (saved === undefined) {
      if (invalidateTrs) page.trs[local * TRS_STRIDE] = Number.NaN;
      saved = new Float64Array(16);
      for (let k = 0; k < 16; k++) saved[k] = elements[k] as number;
      slots[local] = saved;
      return true;
    }
    if (!matricesDiffer16(saved, elements)) return false;
    for (let k = 0; k < 16; k++) saved[k] = elements[k] as number;
    return true;
  }

  private syncFrozenWorldNode(
    obj: TransformPropagatableNodeLike,
    page: RetainedTransformPage,
    local: number,
    meta: Int32Array,
    mBase: number,
    parentId: number,
    parentWorldVer: number,
    isNew: boolean,
  ): number {
    const hasChildren = (obj.children?.length ?? 0) > 0;
    const worldChanged = hasChildren
      ? this.captureOrCompareManualSlot(
          page.manualWorld,
          page,
          local,
          obj.matrixWorld.elements,
          false,
        )
      : false;
    if (!isNew && !worldChanged && !obj.matrixWorldNeedsUpdate) {
      const ver = meta[mBase + 3] as number;
      this.lastWorldVer = ver;
      return ver;
    }
    obj.matrixWorldNeedsUpdate = false;
    meta[mBase + 1] = parentId;
    meta[mBase + 2] = parentWorldVer;
    return -this.advanceWorldVersion(meta, mBase);
  }

  private syncManualTransformNode(
    obj: TransformPropagatableNodeLike,
    parent: TransformPropagatableNodeLike | null,
    page: RetainedTransformPage,
    local: number,
    meta: Int32Array,
    mBase: number,
    parentId: number,
    parentWorldVer: number,
    parentChanged: boolean,
    isNew: boolean,
  ): number {
    if (obj.matrixWorldAutoUpdate === false) {
      if (page.manualLocal[local] === undefined) page.trs[local * TRS_STRIDE] = Number.NaN;
      return this.syncFrozenWorldNode(
        obj,
        page,
        local,
        meta,
        mBase,
        parentId,
        parentWorldVer,
        isNew,
      );
    }
    const manualLocalChanged = obj.matrix
      ? this.captureOrCompareManualSlot(page.manualLocal, page, local, obj.matrix.elements, true)
      : false;
    if (!manualLocalChanged && !parentChanged && !obj.matrixWorldNeedsUpdate) {
      const ver = meta[mBase + 3] as number;
      this.lastWorldVer = ver;
      return ver;
    }
    propagateFallbackWorldMatrix(obj, parent);
    if (obj.isCamera === true || obj.isSkinnedMesh === true) {
      updateDerivedInverseMatrices(obj);
    }
    obj.matrixWorldNeedsUpdate = false;
    meta[mBase + 1] = parentId;
    meta[mBase + 2] = parentWorldVer;
    return -this.advanceWorldVersion(meta, mBase);
  }

  private applyAutoWorldTransform(
    obj: TransformPropagatableNodeLike,
    parent: TransformPropagatableNodeLike | null,
    px: number,
    py: number,
    pz: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
    sx: number,
    sy: number,
    sz: number,
    trsChanged: boolean,
  ): void {
    const canFast =
      obj.matrix !== undefined &&
      obj.pivot == null &&
      (this.defaultUpdateMatrix === undefined || obj.updateMatrix === this.defaultUpdateMatrix);
    if (canFast && parent !== null && obj.matrixWorldAutoUpdate !== false) {
      const pe = parent.matrixWorld.elements;
      const me = obj.matrix.elements;
      if (isAffineMat4(pe)) {
        if (trsChanged || obj.matrixWorldNeedsUpdate) {
          writeComposedAffineAndMul(
            me,
            pe,
            obj.matrixWorld.elements,
            px,
            py,
            pz,
            qx,
            qy,
            qz,
            qw,
            sx,
            sy,
            sz,
          );
        } else {
          writeMultipliedAffineMat4(obj.matrixWorld.elements, pe, me);
        }
        return;
      }
      obj.updateMatrix?.();
      propagateFallbackWorldMatrix(obj, parent);
      return;
    }
    if (trsChanged || obj.matrixWorldNeedsUpdate) {
      obj.updateMatrix?.();
    }
    propagateFallbackWorldMatrix(obj, parent);
  }

  syncNode(
    obj: TransformPropagatableNodeLike,
    parent: TransformPropagatableNodeLike | null,
    parentWorldVer: number,
    epoch: number,
  ): boolean {
    return this.syncNodeSignedVer(obj, parent, parentWorldVer, epoch) < 0;
  }

  private checkAndStoreTrs(
    page: RetainedTransformPage,
    local: number,
    p: NonNullable<TransformPropagatableNodeLike['position']>,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
    s: NonNullable<TransformPropagatableNodeLike['scale']>,
    pv: TransformPropagatableNodeLike['pivot'],
    isNew: boolean,
  ): boolean {
    const trs = page.trs;
    const tBase = local * TRS_STRIDE;
    const changed =
      isNew ||
      trs[tBase + 3] !== qx ||
      trs[tBase + 4] !== qy ||
      trs[tBase + 5] !== qz ||
      trs[tBase + 6] !== qw ||
      trs[tBase] !== p.x ||
      trs[tBase + 1] !== p.y ||
      trs[tBase + 2] !== p.z ||
      trs[tBase + 7] !== s.x ||
      trs[tBase + 8] !== s.y ||
      trs[tBase + 9] !== s.z ||
      !doesCachedPivotMatch(trs, tBase, pv);
    if (changed) {
      if (Number.isNaN(trs[tBase])) page.manualLocal[local] = undefined;
      trs[tBase] = p.x;
      trs[tBase + 1] = p.y;
      trs[tBase + 2] = p.z;
      trs[tBase + 3] = qx;
      trs[tBase + 4] = qy;
      trs[tBase + 5] = qz;
      trs[tBase + 6] = qw;
      trs[tBase + 7] = s.x;
      trs[tBase + 8] = s.y;
      trs[tBase + 9] = s.z;
      storeCachedPivot(trs, tBase, pv);
    }
    return changed;
  }

  private syncAutoTrsNode(
    obj: TransformPropagatableNodeLike,
    parent: TransformPropagatableNodeLike | null,
    page: RetainedTransformPage,
    local: number,
    meta: Int32Array,
    mBase: number,
    parentId: number,
    parentWorldVer: number,
    parentChanged: boolean,
    isNew: boolean,
    p: NonNullable<TransformPropagatableNodeLike['position']>,
    q: NonNullable<TransformPropagatableNodeLike['quaternion']>,
    s: NonNullable<TransformPropagatableNodeLike['scale']>,
  ): number {
    const qx = q._x !== undefined ? q._x : q.x;
    const qy = q._y !== undefined ? q._y : q.y;
    const qz = q._z !== undefined ? q._z : q.z;
    const qw = q._w !== undefined ? q._w : q.w;
    const trsChanged = this.checkAndStoreTrs(page, local, p, qx, qy, qz, qw, s, obj.pivot, isNew);
    if (obj.matrixWorldAutoUpdate === false) {
      if (trsChanged || obj.matrixWorldNeedsUpdate) obj.updateMatrix?.();
      return this.syncFrozenWorldNode(
        obj,
        page,
        local,
        meta,
        mBase,
        parentId,
        parentWorldVer,
        isNew,
      );
    }
    if (page.manualWorld[local] !== undefined) page.manualWorld[local] = undefined;
    if (!trsChanged && !parentChanged && !obj.matrixWorldNeedsUpdate) {
      const ver = meta[mBase + 3] as number;
      this.lastWorldVer = ver;
      return ver;
    }
    this.applyAutoWorldTransform(
      obj,
      parent,
      p.x,
      p.y,
      p.z,
      qx,
      qy,
      qz,
      qw,
      s.x,
      s.y,
      s.z,
      trsChanged,
    );
    if (obj.isCamera === true || obj.isSkinnedMesh === true) {
      updateDerivedInverseMatrices(obj);
    }
    obj.matrixWorldNeedsUpdate = false;
    meta[mBase + 1] = parentId;
    meta[mBase + 2] = parentWorldVer;
    return -this.advanceWorldVersion(meta, mBase);
  }

  syncNodeSignedVer(
    obj: TransformPropagatableNodeLike,
    parent: TransformPropagatableNodeLike | null,
    parentWorldVer: number,
    epoch: number,
  ): number {
    const id = obj.id;
    const previous = this.lookupSlot(id);
    const isNew = previous === undefined;
    const slot = previous ?? this.allocSlot(id);
    const page = this.pages[slot >>> TF_PAGE_SHIFT] as RetainedTransformPage;
    const local = slot & TF_PAGE_MASK;
    const meta = page.meta;
    const mBase = local << 2;
    if (this.visitedEpoch !== epoch) {
      this.visitedEpoch = epoch;
      this.visitedCount = 0;
    }
    if (meta[mBase] !== epoch) {
      meta[mBase] = epoch;
      this.visitedCount += 1;
    }
    const parentId = parent !== null ? parent.id : -1;
    const parentChanged =
      isNew || meta[mBase + 1] !== parentId || meta[mBase + 2] !== parentWorldVer;
    const p = obj.position;
    const q = obj.quaternion;
    const s = obj.scale;
    if (obj.matrixAutoUpdate === false || !p || !q || !s || !obj.matrix) {
      if (
        !isNew &&
        !obj.matrixWorldNeedsUpdate &&
        obj.matrixWorldAutoUpdate === false &&
        (obj.children?.length ?? 0) === 0
      ) {
        const ver = meta[mBase + 3] as number;
        this.lastWorldVer = ver;
        return ver;
      }
      return this.syncManualTransformNode(
        obj,
        parent,
        page,
        local,
        meta,
        mBase,
        parentId,
        parentWorldVer,
        parentChanged,
        isNew,
      );
    }
    return this.syncAutoTrsNode(
      obj,
      parent,
      page,
      local,
      meta,
      mBase,
      parentId,
      parentWorldVer,
      parentChanged,
      isNew,
      p,
      q,
      s,
    );
  }

  getVisitedWorldVer(obj: TransformPropagatableNodeLike, epoch: number): number {
    const slot = this.lookupSlot(obj.id);
    if (slot === undefined) return 0;
    const page = this.pages[slot >>> TF_PAGE_SHIFT] as RetainedTransformPage;
    const mBase = (slot & TF_PAGE_MASK) << 2;
    return page.meta[mBase] === epoch ? (page.meta[mBase + 3] as number) : 0;
  }

  // A traversal version only proves matrix content for automatically maintained transforms.
  getTrackedWorldVer(
    obj: TransformPropagatableNodeLike,
    epoch: number,
    visitedVersion?: number,
  ): number {
    if (obj.matrixAutoUpdate === false || obj.matrixWorldAutoUpdate === false) return 0;
    return visitedVersion ?? this.getVisitedWorldVer(obj, epoch);
  }

  /**
   * Ensures `obj` and any unvisited ancestors (e.g., hidden Bone containers or dynamic nodes
   * inside a replayed static subtree) have up-to-date `matrixWorld`s for `epoch`.
   */
  ensureWorldChainSynced(obj: TransformPropagatableNodeLike, epoch: number): number {
    const existingVer = this.getVisitedWorldVer(obj, epoch);
    if (existingVer !== 0) return existingVer;
    const chain = this.chainScratch;
    chain.length = 0;
    let cur: TransformPropagatableNodeLike | null | undefined = obj;
    let parentVer = 0;
    while (cur != null) {
      const v = this.getVisitedWorldVer(cur, epoch);
      if (v !== 0) {
        parentVer = v;
        break;
      }
      chain.push(cur);
      cur = cur.parent;
    }
    let parentNode: TransformPropagatableNodeLike | null = cur ?? null;
    for (let i = chain.length - 1; i >= 0; i--) {
      const node = chain[i] as TransformPropagatableNodeLike;
      this.syncNodeSignedVer(node, parentNode, parentVer, epoch);
      parentVer = this.lastWorldVer;
      parentNode = node;
    }
    chain.length = 0;
    return parentVer;
  }

  sweepUnvisited(epoch: number, graceEpochs = 4): void {
    if (graceEpochs >= 0 && this.visitedEpoch === epoch && this.visitedCount === this.size) {
      return;
    }
    const minEpoch = epoch - graceEpochs;
    for (let slot = this.size - 1; slot >= 0; slot--) {
      const page = this.pages[slot >>> TF_PAGE_SHIFT] as RetainedTransformPage;
      const local = slot & TF_PAGE_MASK;
      if ((page.meta[local * META_STRIDE] as number) >= minEpoch) continue;
      this.indexSlot(page.ids[local] as number, undefined);
      const tail = --this.size;
      const last = this.pages[tail >>> TF_PAGE_SHIFT] as RetainedTransformPage;
      const lastLocal = tail & TF_PAGE_MASK;
      if (tail !== slot) {
        const id = last.ids[lastLocal] as number;
        this.indexSlot(id, slot);
        page.ids[local] = id;
        page.manualLocal[local] = last.manualLocal[lastLocal];
        page.manualWorld[local] = last.manualWorld[lastLocal];
        for (let k = 0; k < META_STRIDE; k++) {
          page.meta[local * META_STRIDE + k] = last.meta[lastLocal * META_STRIDE + k] as number;
        }
        for (let k = 0; k < TRS_STRIDE; k++) {
          page.trs[local * TRS_STRIDE + k] = last.trs[lastLocal * TRS_STRIDE + k] as number;
        }
      }
      last.manualLocal[lastLocal] = undefined;
      last.manualWorld[lastLocal] = undefined;
      last.ids.pop();
      if (lastLocal === 0) this.pages.pop();
    }
  }

  dispose(): void {
    if (this.maxDenseId >= 0) {
      this.slotById.fill(0, 0, this.maxDenseId + 1);
      this.maxDenseId = -1;
    }
    this.pages.length = 0;
    this.size = 0;
    this.visitedEpoch = -1;
    this.visitedCount = 0;
    this.overflowSlots.clear();
  }
}

function doesAffineBone12Match(snap: Float32Array, b: number, e: ArrayLike<number>): boolean {
  const rotOk =
    snap[b] === e[0] &&
    snap[b + 1] === e[1] &&
    snap[b + 2] === e[2] &&
    snap[b + 3] === e[4] &&
    snap[b + 4] === e[5] &&
    snap[b + 5] === e[6];
  if (!rotOk) return false;
  return (
    snap[b + 6] === e[8] &&
    snap[b + 7] === e[9] &&
    snap[b + 8] === e[10] &&
    snap[b + 9] === e[12] &&
    snap[b + 10] === e[13] &&
    snap[b + 11] === e[14]
  );
}

function writeAffineBone12(snap: Float32Array, b: number, e: ArrayLike<number>): void {
  snap[b] = Number(e[0]);
  snap[b + 1] = Number(e[1]);
  snap[b + 2] = Number(e[2]);
  snap[b + 3] = Number(e[4]);
  snap[b + 4] = Number(e[5]);
  snap[b + 5] = Number(e[6]);
  snap[b + 6] = Number(e[8]);
  snap[b + 7] = Number(e[9]);
  snap[b + 8] = Number(e[10]);
  snap[b + 9] = Number(e[12]);
  snap[b + 10] = Number(e[13]);
  snap[b + 11] = Number(e[14]);
}

export function matchOrCaptureAffineBone12(
  snap: Float32Array,
  valid: Uint8Array,
  idx: number,
  e: ArrayLike<number>,
): boolean {
  if (e[3] !== 0 || e[7] !== 0 || e[11] !== 0 || e[15] !== 1) {
    valid[idx] = 0;
    return false;
  }
  const b = idx * 12;
  if (valid[idx] === 1 && doesAffineBone12Match(snap, b, e)) return true;
  writeAffineBone12(snap, b, e);
  valid[idx] = 1;
  return false;
}
