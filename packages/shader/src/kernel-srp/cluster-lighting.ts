// Kernel-level Clustered Lighting (froxel light culling) binner and GPU payload packer.
// Mirrors `@forgeax/engine-render` `cluster-binner.ts` (Bevy / idTech6 log-z froxel math)
// and `@forgeax/engine-shader` `standard-cluster.wgsl` / `cluster-texture-data.wgsl`.
//
// Produces:
//   1. `storageWords` (`group(2) binding(16)` `s_cluster_data: array<u32>`) for WebGPU/Dawn + Rust `kernel-wgpu`
//   2. `fallbackTexWords` (`group(0) binding(13)` `t_cluster_data: texture_2d<u32>`, rgba32uint width=1024) for WebGL2
//   3. `stats` (`KernelClusterLightingStats`) for `standardLighting` inspection.

import { applyGroundSunIlluminance, partitionForwardLightRows } from './forward-light-rows.js';
import type { KernelViewUniform } from './shared-shaders.js';
import type { KernelStandardCameraInput, KernelStandardLightInput } from './types.js';

function copyU32Range(dst: Uint32Array, dstOffset: number, src: Uint32Array, count: number): void {
  for (let i = 0; i < count; i++) {
    dst[dstOffset + i] = src[i] as number;
  }
}

function findSpotAtlasSlot(
  spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[] | undefined,
  lightIndex: number,
): number | undefined {
  if (spotShadowSlots === undefined) return undefined;
  for (let i = 0; i < spotShadowSlots.length; i++) {
    const entry = spotShadowSlots[i];
    if (
      entry !== undefined &&
      entry.lightIndex === lightIndex &&
      entry.slot >= 0 &&
      entry.slot < 4
    ) {
      return entry.slot;
    }
  }
  return undefined;
}

export interface KernelClusterGridSize {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export const KERNEL_DEFAULT_CLUSTER_GRID: KernelClusterGridSize = Object.freeze({
  x: 16,
  y: 9,
  z: 24,
});

/** First 16 u32 words of `s_cluster_data` hold grid, depth, viewport, and section offsets. */
export const KERNEL_CLUSTER_HEADER_WORDS = 16;
export const KERNEL_CLUSTER_GRID_STRIDE_U32 = 2;
export const KERNEL_CLUSTER_LIGHT_INDEX_CAPACITY = 1048576;
export const KERNEL_CLUSTER_TEXTURE_WIDTH = 1024;
/** Five rgba32uint texels (20 u32 words = 80 bytes) per light in the WebGL2 fallback texture. */
export const KERNEL_CLUSTER_FALLBACK_LIGHT_TEXELS = 5;
export const KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS = KERNEL_CLUSTER_FALLBACK_LIGHT_TEXELS * 4;
/** Maximum local lights admitted into the clustered lighting table. */
export const KERNEL_CLUSTER_MAX_LIGHTS = 1024;

export interface KernelClusterLightingStats {
  readonly active: boolean;
  readonly grid: KernelClusterGridSize;
  readonly requestedLocalLights: number;
  readonly admittedLocalLights: number;
  readonly droppedLocalLights: number;
  readonly directionalCount: number;
  readonly occupied: number;
  readonly indexCount: number;
  readonly clusterEntryCapK: number | null;
  readonly droppedClusterEntries: number;
  readonly clusterGridBytes: number;
  readonly lightIndexListBytes: number;
  readonly lightDataBytes: number;
  readonly lightBoundsBytes: number;
}

export interface KernelClusterFallbackTextureMeta {
  readonly width: number;
  readonly height: number;
  readonly gridWordOffset: number;
  readonly indexWordOffset: number;
  readonly dirWordOffset: number;
  /** Optional two-float volume properties indexed by the same packed light row. */
  readonly volumeWordOffset?: number | undefined;
  /** Directional ordinal, including suns moved past the local admission limit. */
  readonly sunDirectionRow?: number;
  readonly dirCount: number;
  readonly near: number;
  readonly far: number;
  readonly logFarOverNear: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly gridX: number;
  readonly gridY: number;
  readonly gridZ: number;
  readonly active: boolean;
}

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

function f32Bits(value: number): number {
  F32_SCRATCH[0] = value;
  return U32_SCRATCH[0] ?? 0;
}

function entry(values: ArrayLike<number>, index: number): number {
  return values[index] ?? 0;
}

function rotatedLane(m: ArrayLike<number>, x: number, y: number, z: number, row: number): number {
  return entry(m, row) * x + entry(m, row + 4) * y + entry(m, row + 8) * z;
}

function cameraAxisLength(view: ArrayLike<number>, row: number): number {
  return Math.hypot(entry(view, row), entry(view, row + 4), entry(view, row + 8));
}

function clusterAxisCell(ndc: number, count: number): number {
  return Math.min(Math.max(0, Math.floor((ndc * 0.5 + 0.5) * count)), count - 1);
}

function clusterDepthSlice(
  viewZ: number,
  gridZ: number,
  near: number,
  logFarOverNear: number,
): number {
  if (viewZ >= -near || !(logFarOverNear > 0)) return 0;
  const slice = Math.floor((Math.log(-viewZ / near) / logFarOverNear) * gridZ);
  return slice <= 0 ? 0 : slice >= gridZ ? gridZ - 1 : slice;
}

/**
 * Invert column-major 4x4 `view` (rejecting singular matrices) and compute
 * `projOut = viewProj * inv(view)` without heap allocation.
 */
function deriveProjFromViewProjAndView(
  viewProj: ArrayLike<number>,
  view: ArrayLike<number>,
  invOut: Float32Array,
  projOut: Float32Array,
): Float32Array | undefined {
  const m00 = entry(view, 0);
  const m01 = entry(view, 1);
  const m02 = entry(view, 2);
  const m03 = entry(view, 3);
  const m10 = entry(view, 4);
  const m11 = entry(view, 5);
  const m12 = entry(view, 6);
  const m13 = entry(view, 7);
  const m20 = entry(view, 8);
  const m21 = entry(view, 9);
  const m22 = entry(view, 10);
  const m23 = entry(view, 11);
  const m30 = entry(view, 12);
  const m31 = entry(view, 13);
  const m32 = entry(view, 14);
  const m33 = entry(view, 15);

  const b00 = m00 * m11 - m01 * m10;
  const b01 = m00 * m12 - m02 * m10;
  const b02 = m00 * m13 - m03 * m10;
  const b03 = m01 * m12 - m02 * m11;
  const b04 = m01 * m13 - m03 * m11;
  const b05 = m02 * m13 - m03 * m12;
  const b06 = m20 * m31 - m21 * m30;
  const b07 = m20 * m32 - m22 * m30;
  const b08 = m20 * m33 - m23 * m30;
  const b09 = m21 * m32 - m22 * m31;
  const b10 = m21 * m33 - m23 * m31;
  const b11 = m22 * m33 - m23 * m32;

  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return undefined;
  const invDet = 1 / det;

  invOut[0] = (m11 * b11 - m12 * b10 + m13 * b09) * invDet;
  invOut[1] = (m02 * b10 - m01 * b11 - m03 * b09) * invDet;
  invOut[2] = (m31 * b05 - m32 * b04 + m33 * b03) * invDet;
  invOut[3] = (m22 * b04 - m21 * b05 - m23 * b03) * invDet;
  invOut[4] = (m12 * b08 - m10 * b11 - m13 * b07) * invDet;
  invOut[5] = (m00 * b11 - m02 * b08 + m03 * b07) * invDet;
  invOut[6] = (m32 * b02 - m30 * b05 - m33 * b01) * invDet;
  invOut[7] = (m20 * b05 - m22 * b02 + m23 * b01) * invDet;
  invOut[8] = (m10 * b10 - m11 * b08 + m13 * b06) * invDet;
  invOut[9] = (m01 * b08 - m00 * b10 - m03 * b06) * invDet;
  invOut[10] = (m30 * b04 - m31 * b02 + m33 * b00) * invDet;
  invOut[11] = (m21 * b02 - m20 * b04 - m23 * b00) * invDet;
  invOut[12] = (m11 * b07 - m10 * b09 - m12 * b06) * invDet;
  invOut[13] = (m00 * b09 - m01 * b07 + m02 * b06) * invDet;
  invOut[14] = (m31 * b01 - m30 * b03 - m32 * b00) * invDet;
  invOut[15] = (m20 * b03 - m21 * b01 + m22 * b00) * invDet;

  for (let col = 0; col < 4; col++) {
    const colBase = col * 4;
    const r0 = invOut[colBase] as number;
    const r1 = invOut[colBase + 1] as number;
    const r2 = invOut[colBase + 2] as number;
    const r3 = invOut[colBase + 3] as number;
    for (let row = 0; row < 4; row++) {
      const value =
        entry(viewProj, row) * r0 +
        entry(viewProj, 4 + row) * r1 +
        entry(viewProj, 8 + row) * r2 +
        entry(viewProj, 12 + row) * r3;
      if (!Number.isFinite(value)) return undefined;
      projOut[colBase + row] = value;
    }
  }
  return projOut;
}

function resolveCameraNearFarFromProj(
  proj: ArrayLike<number> | undefined,
): readonly [number, number] {
  if (proj === undefined || proj.length < 16) return [0.1, 1000];
  const m10 = proj[10] ?? 0;
  const m11 = proj[11] ?? -1;
  const m14 = proj[14] ?? 0.1;
  const m15 = proj[15] ?? 0;
  const isOrtho = Math.abs(m15 - 1) < 1e-4 && Math.abs(m11) < 1e-4;
  if (isOrtho) {
    if (Math.abs(m10) < 1e-6) return [0.1, 1000];
    if (m10 > 0) {
      // Reverse-Z ortho: m10 = 1 / (far - near), m14 = far / (far - near).
      const far = m14 / m10;
      const near = far - 1 / m10;
      const safeNear = Math.max(0.001, Math.abs(near));
      return [safeNear, Math.max(safeNear + 0.1, Math.abs(far))];
    }
    const near = m14 / m10;
    const far = near - 1 / m10;
    const safeNear = Math.max(0.001, Math.abs(near));
    return [safeNear, Math.max(safeNear + 0.1, Math.abs(far))];
  }
  if (Math.abs(m10) < 1e-6 || Math.abs(m10 + 1) < 1e-6) return [0.1, 1000];
  if (m10 > 0) {
    // Reverse-Z perspective: m10 = near / (far - near), m14 = near * far / (far - near).
    const far = m14 / m10;
    const near = m14 / (m10 + 1);
    const safeNear = Math.max(0.001, Math.abs(near));
    return [safeNear, Math.max(safeNear + 0.1, Math.abs(far))];
  }
  const near = m14 / m10;
  const far = m14 / (m10 + 1);
  const safeNear = Math.max(0.001, Math.abs(near));
  return [safeNear, Math.max(safeNear + 0.1, Math.abs(far))];
}

/** Extract camera near/far planes supporting both UE5 Reverse-Z and Standard-Z, perspective and ortho. */
export function resolveClusterCameraNearFar(
  camera: Pick<KernelStandardCameraInput, 'near' | 'far' | 'proj' | 'projection'>,
  projOverride?: ArrayLike<number>,
): readonly [number, number] {
  if (
    camera.near !== undefined &&
    Number.isFinite(camera.near) &&
    camera.near > 0 &&
    camera.far !== undefined &&
    Number.isFinite(camera.far) &&
    camera.far > camera.near
  ) {
    return [camera.near, camera.far];
  }
  return resolveCameraNearFarFromProj(projOverride ?? camera.proj);
}

/** Smallest bounding sphere of a spot light's lit sector (mirrors `spotBinningSphere`). */
function computeSpotBinningSphere(
  px: number,
  py: number,
  pz: number,
  dx: number,
  dy: number,
  dz: number,
  cosOuter: number,
  range: number,
  out: Float64Array,
): number {
  out[0] = px;
  out[1] = py;
  out[2] = pz;
  const len = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(range) || !(range > 0) || !(len > 1e-8) || !(cosOuter > 0)) {
    return range;
  }
  const cos = Math.min(cosOuter, 1);
  const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
  let offset: number;
  let radius: number;
  if (cos >= Math.SQRT1_2) {
    radius = range / (2 * cos);
    offset = radius;
  } else {
    radius = range * sin;
    offset = range * cos;
  }
  const scale = offset / len;
  out[0] = px + dx * scale;
  out[1] = py + dy * scale;
  out[2] = pz + dz * scale;
  return Math.min(range, radius * (1 + 1e-5));
}

function waterFillCapK(counts: Uint32Array, clusterCount: number, capacity: number): number {
  let high = 0;
  for (let i = 0; i < clusterCount; i++) {
    const c = counts[i] ?? 0;
    if (c > high) high = c;
  }
  let low = 0;
  while (low < high) {
    const k = low + Math.ceil((high - low) / 2);
    let total = 0;
    for (let i = 0; i < clusterCount && total <= capacity; i++) {
      total += Math.min(counts[i] ?? 0, k);
    }
    if (total <= capacity) low = k;
    else high = k - 1;
  }
  return low;
}

function nextOpenCluster(next: Int32Array, index: number): number {
  let parent = next[index] ?? index;
  while (parent !== index) {
    const sibling = next[parent] ?? parent;
    next[index] = sibling;
    index = parent;
    parent = sibling;
  }
  return index;
}

type ClusterRectLightExtras = KernelStandardLightInput & {
  readonly twoSided?: boolean | undefined;
  readonly rectTwoSided?: boolean | undefined;
  readonly sourceTextureSlot?: number | undefined;
  readonly rectSourceTextureSlot?: number | undefined;
};

const ZERO_VEC3: readonly [number, number, number] = [0, 0, 0];
const DEFAULT_RECT_RIGHT: readonly [number, number, number] = [1, 0, 0];
const DEFAULT_RECT_HALF_HEIGHT: readonly [number, number, number, number] = [0, 1, 0, 0.5];

function readClusterRectTwoSidedBit(extra: ClusterRectLightExtras): number {
  return extra.twoSided === true || extra.rectTwoSided === true ? 1 : 0;
}

function readClusterRectSourceSlot(extra: ClusterRectLightExtras): number {
  const raw = extra.sourceTextureSlot ?? extra.rectSourceTextureSlot ?? 0;
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) >>> 0 : 0;
}

function packFallbackTextureRectLight(
  f32: Float32Array,
  u32: Uint32Array,
  base: number,
  lt: KernelStandardLightInput,
): void {
  const pos = lt.position ?? ZERO_VEC3;
  const dir = lt.direction ?? DEFAULT_RECT_RIGHT;
  const halfW = lt.range !== undefined && Number.isFinite(lt.range) ? lt.range : 0.5;
  const rh = lt.rectHalfHeight ?? DEFAULT_RECT_HALF_HEIGHT;
  const halfH = Number.isFinite(rh[3]) ? rh[3] : 0.5;
  const extra = lt as ClusterRectLightExtras;

  f32[base] = pos[0];
  f32[base + 1] = pos[1];
  f32[base + 2] = pos[2];
  // Rect lights store half-width in `lt.range`; keep attenuation range unbounded (0) on fallback texture path.
  f32[base + 3] = 0;
  // Pack `right * halfW` into direction_intensity.xyz.
  f32[base + 4] = dir[0] * halfW;
  f32[base + 5] = dir[1] * halfW;
  f32[base + 6] = dir[2] * halfW;
  f32[base + 7] = lt.intensity;
  f32[base + 8] = lt.color[0];
  f32[base + 9] = lt.color[1];
  f32[base + 10] = lt.color[2];
  f32[base + 11] = halfH;
  f32[base + 12] = 3; // LIGHT_TYPE_RECT = 3u
  // Pack `up * halfH` into meta_inner_decay.yzw.
  f32[base + 13] = rh[0] * halfH;
  f32[base + 14] = rh[1] * halfH;
  f32[base + 15] = rh[2] * halfH;
  u32[base + 16] = (lt.lightingChannels ?? 0xffff_ffff) >>> 0;
  u32[base + 17] = 0;
  u32[base + 18] = readClusterRectTwoSidedBit(extra);
  u32[base + 19] = readClusterRectSourceSlot(extra);
}

function packFallbackTextureLight(
  f32: Float32Array,
  u32: Uint32Array,
  base: number,
  lt: KernelStandardLightInput,
  spotSlot: number | undefined,
): void {
  if (lt.kind === 'rect') {
    packFallbackTextureRectLight(f32, u32, base, lt);
    return;
  }
  const kindCode = lt.kind === 'point' ? 1 : lt.kind === 'spot' ? 2 : 0;
  const pos = lt.position;
  if (pos !== undefined) {
    f32[base] = pos[0];
    f32[base + 1] = pos[1];
    f32[base + 2] = pos[2];
  } else {
    f32[base] = 0;
    f32[base + 1] = 0;
    f32[base + 2] = 0;
  }
  f32[base + 3] = lt.range ?? 0;
  const dir = lt.direction;
  if (dir !== undefined) {
    f32[base + 4] = dir[0];
    f32[base + 5] = dir[1];
    f32[base + 6] = dir[2];
  } else {
    f32[base + 4] = 0;
    f32[base + 5] = -1;
    f32[base + 6] = 0;
  }
  f32[base + 7] = lt.intensity;
  f32[base + 8] = lt.color[0];
  f32[base + 9] = lt.color[1];
  f32[base + 10] = lt.color[2];
  const outer = lt.outerConeCos ?? 0.7;
  f32[base + 11] = outer;
  f32[base + 12] = kindCode;
  f32[base + 13] = lt.innerConeCos ?? Math.min(1, outer + 0.1);
  f32[base + 14] = lt.decay ?? 2.0;
  if (spotSlot !== undefined) {
    f32[base + 15] = lt.shadowIntensity ?? 1.0;
    u32[base + 17] = (spotSlot + 1) >>> 0;
  } else {
    f32[base + 15] = 0;
    u32[base + 17] = 0;
  }
  u32[base + 16] = lt.lightingChannels === undefined ? 0xffff_ffff : lt.lightingChannels >>> 0;
  u32[base + 18] = 0;
  u32[base + 19] = 0;
}

function isLightZeroContribution(lt: KernelStandardLightInput): boolean {
  const col = lt.color;
  const zeroColor = col[0] === 0 && col[1] === 0 && col[2] === 0;
  return (
    !(lt.intensity > 0) ||
    zeroColor ||
    (lt.lightingChannels !== undefined && lt.lightingChannels >>> 0 === 0)
  );
}

// Rect area lights store halfWidth in `lt.range` and optional attenuation reach in `lt.rectRange`.
// Point/spot/rect lights with effective range <= 0, non-finite, or >= 1e8 are unbounded in kernel shaders.
function resolveLightEffectiveRange(lt: KernelStandardLightInput): number | undefined {
  return lt.kind === 'rect' ? lt.rectRange : lt.range;
}

function isLightUnbounded(lt: KernelStandardLightInput): boolean {
  const rawRange = resolveLightEffectiveRange(lt);
  return rawRange === undefined || !Number.isFinite(rawRange) || rawRange <= 0 || rawRange >= 1e8;
}

function expandNdcBounds(ndc: Float64Array, x: number, y: number): void {
  if (x < (ndc[0] as number)) ndc[0] = x;
  if (x > (ndc[1] as number)) ndc[1] = x;
  if (y < (ndc[2] as number)) ndc[2] = y;
  if (y > (ndc[3] as number)) ndc[3] = y;
}

function projectPerspectiveSphereNdcBounds(
  vx: number,
  vy: number,
  rx: number,
  ry: number,
  minViewZ: number,
  maxViewZ: number,
  proj: ArrayLike<number>,
  outNdc: Float64Array,
): void {
  const p00 = entry(proj, 0);
  const p10 = entry(proj, 4);
  const p20 = entry(proj, 8);
  const p30 = entry(proj, 12);
  const p01 = entry(proj, 1);
  const p11 = entry(proj, 5);
  const p21 = entry(proj, 9);
  const p31 = entry(proj, 13);
  const p23 = entry(proj, 11);

  const xExtent = Math.abs(p00) * rx + Math.abs(p10) * ry;
  const yExtent = Math.abs(p01) * rx + Math.abs(p11) * ry;
  const xCenterXY = p00 * vx + p10 * vy;
  const yCenterXY = p01 * vx + p11 * vy;

  for (let face = 0; face < 2; face++) {
    const zTest = face === 0 ? minViewZ : maxViewZ;
    if (zTest > 0) continue;
    const invW = 1 / (p23 * zTest);
    const xCenter = xCenterXY + p20 * zTest + p30;
    const yCenter = yCenterXY + p21 * zTest + p31;
    const x0 = (xCenter - xExtent) * invW;
    const x1 = (xCenter + xExtent) * invW;
    const y0 = (yCenter - yExtent) * invW;
    const y1 = (yCenter + yExtent) * invW;
    expandNdcBounds(outNdc, x0, y0);
    expandNdcBounds(outNdc, x1, y1);
  }
}

function projectGeneralSphereNdcBounds(
  vx: number,
  vy: number,
  rx: number,
  ry: number,
  minViewZ: number,
  maxViewZ: number,
  proj: ArrayLike<number>,
  outNdc: Float64Array,
): void {
  const p00 = entry(proj, 0);
  const p10 = entry(proj, 4);
  const p20 = entry(proj, 8);
  const p30 = entry(proj, 12);
  const p01 = entry(proj, 1);
  const p11 = entry(proj, 5);
  const p21 = entry(proj, 9);
  const p31 = entry(proj, 13);
  const p03 = entry(proj, 3);
  const p13 = entry(proj, 7);
  const p23 = entry(proj, 11);
  const p33 = entry(proj, 15);

  const vMinX = vx - rx;
  const vMaxX = vx + rx;
  const vMinY = vy - ry;
  const vMaxY = vy + ry;
  let minW = Infinity;
  let maxW = -Infinity;

  for (let face = 0; face < 2; face++) {
    const z = face === 0 ? minViewZ : maxViewZ;
    if (z > 0) continue;
    for (let corner = 0; corner < 4; corner++) {
      const x = corner < 2 ? vMinX : vMaxX;
      const y = (corner & 1) === 0 ? vMinY : vMaxY;
      const cw = p03 * x + p13 * y + p23 * z + p33;
      if (cw < minW) minW = cw;
      if (cw > maxW) maxW = cw;
      const singular = Math.abs(cw) < 1e-10;
      const invW = 1 / cw;
      const nx = singular ? (x < 0 ? -1 : 1) : (p00 * x + p10 * y + p20 * z + p30) * invW;
      const ny = singular ? (y < 0 ? -1 : 1) : (p01 * x + p11 * y + p21 * z + p31) * invW;
      expandNdcBounds(outNdc, nx, ny);
    }
  }

  if (minW <= 1e-10 && maxW >= -1e-10) {
    outNdc[0] = -1;
    outNdc[1] = 1;
    outNdc[2] = -1;
    outNdc[3] = 1;
  }
}

/**
 * Reusable zero-steady-state-allocation clustered lighting builder owned by
 * `KernelStandardSceneRenderer`. Bins local lights into the 3D froxel grid
 * using the exact Bevy / idTech6 log-z formulas from `standard-cluster.wgsl`
 * and packs both storage-buffer and WebGL2 `rgba32uint` texture payloads.
 */
export class KernelClusterLightingBuilder {
  private clusterCounts = new Uint32Array(0);
  private clusterCursors = new Uint32Array(0);
  private clusterGrid = new Uint32Array(0);
  private lightBounds = new Int32Array(0);
  private clusterDeltas = new Int32Array(0);
  private localIndices = new Uint32Array(0);
  private dirIndices = new Uint32Array(0);
  private lightIndexList = new Uint32Array(0);
  private storageWords = new Uint32Array(KERNEL_CLUSTER_HEADER_WORDS);
  private storageWordLength = KERNEL_CLUSTER_HEADER_WORDS;
  private fallbackTexWords = new Uint32Array(KERNEL_CLUSTER_TEXTURE_WIDTH * 4);
  private fallbackTexF32 = new Float32Array(this.fallbackTexWords.buffer);
  private readonly sphereCenterScratch = new Float64Array(3);
  private readonly ndcBoundsScratch = new Float64Array(4);
  private lastStats: KernelClusterLightingStats = Object.freeze({
    active: false,
    grid: KERNEL_DEFAULT_CLUSTER_GRID,
    requestedLocalLights: 0,
    admittedLocalLights: 0,
    droppedLocalLights: 0,
    directionalCount: 0,
    occupied: 0,
    indexCount: 0,
    clusterEntryCapK: null,
    droppedClusterEntries: 0,
    clusterGridBytes: 0,
    lightIndexListBytes: 0,
    lightDataBytes: 0,
    lightBoundsBytes: 0,
  });
  private lastFallbackMeta: KernelClusterFallbackTextureMeta = Object.freeze({
    width: KERNEL_CLUSTER_TEXTURE_WIDTH,
    height: 1,
    gridWordOffset: 0,
    indexWordOffset: 0,
    dirWordOffset: 0,
    dirCount: 0,
    near: 0.1,
    far: 1000,
    logFarOverNear: Math.log(10000),
    viewportWidth: 1,
    viewportHeight: 1,
    gridX: 0,
    gridY: 0,
    gridZ: 0,
    active: false,
  });

  private readonly invViewScratch = new Float32Array(16);
  private readonly derivedProjScratch = new Float32Array(16);

  getStats(): KernelClusterLightingStats {
    return this.lastStats;
  }

  getStorageWords(): Uint32Array {
    return this.storageWords.subarray(0, this.storageWordLength);
  }

  getFallbackTextureMeta(): KernelClusterFallbackTextureMeta {
    return this.lastFallbackMeta;
  }

  getFallbackTextureBytes(height: number): Uint8Array {
    const byteLength = KERNEL_CLUSTER_TEXTURE_WIDTH * Math.max(1, height) * 16;
    return new Uint8Array(this.fallbackTexWords.buffer, 0, byteLength);
  }

  private ensureScratch(
    clusterCount: number,
    localCapacity: number,
    gridX: number,
    gridY: number,
    gridZ: number,
  ): void {
    if (this.clusterCounts.length < clusterCount) {
      this.clusterCounts = new Uint32Array(clusterCount);
      this.clusterCursors = new Uint32Array(clusterCount);
    }
    const gridWords = clusterCount * KERNEL_CLUSTER_GRID_STRIDE_U32;
    if (this.clusterGrid.length < gridWords) {
      this.clusterGrid = new Uint32Array(gridWords);
    }
    if (this.lightBounds.length < localCapacity * 6) {
      this.lightBounds = new Int32Array(Math.max(16, localCapacity) * 6);
    }
    const diffSize = (gridX + 1) * (gridY + 1) * (gridZ + 1);
    if (this.clusterDeltas.length < diffSize) {
      this.clusterDeltas = new Int32Array(diffSize);
    }
  }

  private ensureIndexList(size: number): void {
    if (this.lightIndexList.length < size) {
      let next = Math.max(256, this.lightIndexList.length);
      while (next < size) next *= 2;
      this.lightIndexList = new Uint32Array(next);
    }
  }

  private ensureStorageWords(wordCount: number): void {
    if (this.storageWords.length < wordCount) {
      let next = Math.max(KERNEL_CLUSTER_HEADER_WORDS, this.storageWords.length);
      while (next < wordCount) next *= 2;
      this.storageWords = new Uint32Array(next);
    }
  }

  private ensureFallbackTexRows(rows: number): void {
    const neededWords = Math.max(1, rows) * KERNEL_CLUSTER_TEXTURE_WIDTH * 4;
    if (this.fallbackTexWords.length < neededWords) {
      this.fallbackTexWords = new Uint32Array(neededWords);
      this.fallbackTexF32 = new Float32Array(this.fallbackTexWords.buffer);
    }
  }

  private resolveEffectiveProj(
    camera: KernelStandardCameraInput,
    view: ArrayLike<number> | undefined,
  ): ArrayLike<number> | undefined {
    if (camera.proj !== undefined && camera.proj.length >= 16) return camera.proj;
    if (view === undefined || view.length < 16 || camera.viewProj.length < 16) return undefined;
    return deriveProjFromViewProjAndView(
      camera.viewProj,
      view,
      this.invViewScratch,
      this.derivedProjScratch,
    );
  }

  /**
   * Bin `lights` for the current view and populate `storageWords` + `stats`.
   * Without a culling grid, forward draws still use distinct global and local
   * spans. Small planar captures cannot use cells from the main camera.
   */
  build(
    lights: readonly KernelStandardLightInput[],
    camera: KernelStandardCameraInput,
    viewportWidth: number,
    viewportHeight: number,
    maxLocalLights = KERNEL_CLUSTER_MAX_LIGHTS,
    grid: KernelClusterGridSize = KERNEL_DEFAULT_CLUSTER_GRID,
    sharedPlanarView = false,
  ): KernelClusterLightingStats {
    const view = camera.view;
    const proj = this.resolveEffectiveProj(camera, view);
    const totalLights = lights.length;

    let requestedLocal = 0;
    let dirCount = 0;
    for (let i = 0; i < totalLights; i++) {
      const lt = lights[i] as KernelStandardLightInput;
      if (lt.kind === 'directional') dirCount++;
      else requestedLocal++;
    }

    const admittedLimit = Math.max(
      0,
      Math.min(Math.floor(maxLocalLights), KERNEL_CLUSTER_MAX_LIGHTS),
    );
    const admittedLocal = Math.min(requestedLocal, admittedLimit);
    const droppedLocal = Math.max(0, requestedLocal - admittedLocal);

    const hasMatrices =
      view !== undefined && view.length >= 16 && proj !== undefined && proj.length >= 16;

    if (this.localIndices.length < admittedLocal) {
      this.localIndices = new Uint32Array(Math.max(16, admittedLocal));
    }
    if (this.dirIndices.length < dirCount) {
      this.dirIndices = new Uint32Array(Math.max(4, dirCount));
    }
    partitionForwardLightRows(lights, this.dirIndices, this.localIndices, admittedLocal);

    if (!hasMatrices || admittedLocal === 0 || (sharedPlanarView && admittedLocal <= 32)) {
      return this.buildInactive(
        grid,
        requestedLocal,
        admittedLocal,
        droppedLocal,
        dirCount,
        viewportWidth,
        viewportHeight,
      );
    }

    const gridX = Math.max(1, grid.x | 0);
    const gridY = Math.max(1, grid.y | 0);
    const gridZ = Math.max(1, grid.z | 0);
    const clusterCount = gridX * gridY * gridZ;
    this.ensureScratch(clusterCount, admittedLocal, gridX, gridY, gridZ);

    const [near, far] = resolveClusterCameraNearFar(camera, proj);
    const logFarOverNear = near > 0 && far > near ? Math.log(far / near) : 1;

    this.computeLocalLightBounds(
      lights,
      admittedLocal,
      view,
      proj,
      near,
      far,
      logFarOverNear,
      gridX,
      gridY,
      gridZ,
    );

    const attemptedTotal = this.accumulateClusterCounts(admittedLocal, gridX, gridY, gridZ);
    const capacity = KERNEL_CLUSTER_LIGHT_INDEX_CAPACITY;
    const capK =
      attemptedTotal > capacity
        ? waterFillCapK(this.clusterCounts, clusterCount, capacity)
        : undefined;

    const { reserved, occupied } = this.reserveClusterGrid(clusterCount, capK);
    this.ensureIndexList(reserved);

    if (capK !== undefined) {
      this.writeCappedClusterIndices(admittedLocal, gridX, gridY, clusterCount, reserved);
    } else if (reserved > 0) {
      this.writeUncappedClusterIndices(admittedLocal, gridX, gridY);
    }

    const gridWordCount = clusterCount * KERNEL_CLUSTER_GRID_STRIDE_U32;
    this.packUnifiedStorageBuffer(
      gridX,
      gridY,
      gridZ,
      admittedLocal,
      near,
      far,
      logFarOverNear,
      dirCount,
      gridWordCount,
      reserved,
      viewportWidth,
      viewportHeight,
    );

    return this.recordActiveBuildResults(
      grid,
      gridX,
      gridY,
      gridZ,
      requestedLocal,
      admittedLocal,
      droppedLocal,
      dirCount,
      occupied,
      reserved,
      capK,
      attemptedTotal,
      gridWordCount,
      near,
      far,
      logFarOverNear,
      viewportWidth,
      viewportHeight,
    );
  }

  private buildInactive(
    grid: KernelClusterGridSize,
    requestedLocal: number,
    admittedLocal: number,
    droppedLocal: number,
    dirCount: number,
    viewportWidth: number,
    viewportHeight: number,
  ): KernelClusterLightingStats {
    // Grid width zero disables spatial culling, not lighting. The two offsets
    // still address original scene rows, including for a reflected camera.
    const localOffset = KERNEL_CLUSTER_HEADER_WORDS + dirCount;
    this.storageWordLength = localOffset + admittedLocal;
    this.ensureStorageWords(this.storageWordLength);
    const out = this.storageWords;
    out.fill(0, 0, KERNEL_CLUSTER_HEADER_WORDS);
    if (dirCount + admittedLocal > 0) {
      out[3] = admittedLocal;
      out[8] = localOffset;
      out[9] = KERNEL_CLUSTER_HEADER_WORDS;
      out[10] = dirCount;
      copyU32Range(out, KERNEL_CLUSTER_HEADER_WORDS, this.dirIndices, dirCount);
      copyU32Range(out, localOffset, this.localIndices, admittedLocal);
    }
    this.lastFallbackMeta = Object.freeze({
      width: KERNEL_CLUSTER_TEXTURE_WIDTH,
      height: 1,
      gridWordOffset: 0,
      indexWordOffset: 0,
      dirWordOffset: 0,
      dirCount,
      near: 0.1,
      far: 1000,
      logFarOverNear: Math.log(10000),
      viewportWidth: Math.max(1, viewportWidth),
      viewportHeight: Math.max(1, viewportHeight),
      gridX: 0,
      gridY: 0,
      gridZ: 0,
      active: false,
    });
    this.lastStats = Object.freeze({
      active: false,
      grid,
      requestedLocalLights: requestedLocal,
      admittedLocalLights: admittedLocal,
      droppedLocalLights: droppedLocal,
      directionalCount: dirCount,
      occupied: 0,
      indexCount: 0,
      clusterEntryCapK: null,
      droppedClusterEntries: 0,
      clusterGridBytes: 0,
      lightIndexListBytes: 0,
      lightDataBytes: admittedLocal * 112,
      lightBoundsBytes: 0,
    });
    return this.lastStats;
  }

  private computeLocalLightBounds(
    lights: readonly KernelStandardLightInput[],
    localWrite: number,
    view: ArrayLike<number>,
    proj: ArrayLike<number>,
    near: number,
    far: number,
    logFarOverNear: number,
    gridX: number,
    gridY: number,
    gridZ: number,
  ): void {
    const viewScaleX = cameraAxisLength(view, 0);
    const viewScaleY = cameraAxisLength(view, 1);
    const viewScaleZ = cameraAxisLength(view, 2);
    const perspectiveWOnlyZ =
      Math.abs(entry(proj, 3)) < 1e-6 &&
      Math.abs(entry(proj, 7)) < 1e-6 &&
      Math.abs(entry(proj, 15)) < 1e-6 &&
      Math.abs(entry(proj, 11)) >= 1e-5;

    for (let li = 0; li < localWrite; li++) {
      const srcIndex = this.localIndices[li] as number;
      const lt = lights[srcIndex] as KernelStandardLightInput;
      this.computeSingleLightBounds(
        lt,
        li * 6,
        view,
        proj,
        viewScaleX,
        viewScaleY,
        viewScaleZ,
        perspectiveWOnlyZ,
        near,
        far,
        logFarOverNear,
        gridX,
        gridY,
        gridZ,
      );
    }
  }

  private computeSingleLightBounds(
    lt: KernelStandardLightInput,
    at: number,
    view: ArrayLike<number>,
    proj: ArrayLike<number>,
    viewScaleX: number,
    viewScaleY: number,
    viewScaleZ: number,
    perspectiveWOnlyZ: boolean,
    near: number,
    far: number,
    logFarOverNear: number,
    gridX: number,
    gridY: number,
    gridZ: number,
  ): void {
    const bounds = this.lightBounds;

    // Zero-radiance or masked-off lights occupy zero cluster cells.
    if (isLightZeroContribution(lt)) {
      bounds[at] = -1;
      return;
    }

    if (isLightUnbounded(lt)) {
      bounds[at] = 0;
      bounds[at + 1] = 0;
      bounds[at + 2] = 0;
      bounds[at + 3] = gridX - 1;
      bounds[at + 4] = gridY - 1;
      bounds[at + 5] = gridZ - 1;
      return;
    }

    const pos = lt.position;
    let cx = pos !== undefined ? pos[0] : 0;
    let cy = pos !== undefined ? pos[1] : 0;
    let cz = pos !== undefined ? pos[2] : 0;
    let radius = resolveLightEffectiveRange(lt) as number;
    if (lt.kind === 'rect') {
      // `rectAreaRangeFactor` evaluates spherical windowing from `lightPos`; add a tiny margin for FP rounding.
      radius = radius * (1 + 1e-4);
    }

    if (lt.kind === 'spot') {
      const dir = lt.direction;
      const centerScratch = this.sphereCenterScratch;
      radius = computeSpotBinningSphere(
        cx,
        cy,
        cz,
        dir !== undefined ? dir[0] : 0,
        dir !== undefined ? dir[1] : -1,
        dir !== undefined ? dir[2] : 0,
        lt.outerConeCos ?? 0.7,
        radius,
        centerScratch,
      );
      cx = centerScratch[0] as number;
      cy = centerScratch[1] as number;
      cz = centerScratch[2] as number;
    }

    const vx = rotatedLane(view, cx, cy, cz, 0) + entry(view, 12);
    const vy = rotatedLane(view, cx, cy, cz, 1) + entry(view, 13);
    const vz = rotatedLane(view, cx, cy, cz, 2) + entry(view, 14);
    const rx = radius * viewScaleX;
    const ry = radius * viewScaleY;
    const rz = radius * viewScaleZ;
    const minViewZ = vz - rz;
    const maxViewZ = Math.min(vz + rz, -1e-5);

    if (minViewZ > maxViewZ || minViewZ > -near || maxViewZ < -far) {
      bounds[at] = -1;
      return;
    }

    const ndc = this.ndcBoundsScratch;
    ndc[0] = Infinity;
    ndc[1] = -Infinity;
    ndc[2] = Infinity;
    ndc[3] = -Infinity;

    if (perspectiveWOnlyZ) {
      projectPerspectiveSphereNdcBounds(vx, vy, rx, ry, minViewZ, maxViewZ, proj, ndc);
    } else {
      projectGeneralSphereNdcBounds(vx, vy, rx, ry, minViewZ, maxViewZ, proj, ndc);
    }

    this.storeClampedLightBounds(
      at,
      ndc,
      minViewZ,
      maxViewZ,
      near,
      logFarOverNear,
      gridX,
      gridY,
      gridZ,
    );
  }

  private storeClampedLightBounds(
    at: number,
    ndc: Float64Array,
    minViewZ: number,
    maxViewZ: number,
    near: number,
    logFarOverNear: number,
    gridX: number,
    gridY: number,
    gridZ: number,
  ): void {
    const bounds = this.lightBounds;
    const x0 = Math.max(ndc[0] as number, -1);
    const x1 = Math.min(ndc[1] as number, 1);
    const y0 = Math.max(ndc[2] as number, -1);
    const y1 = Math.min(ndc[3] as number, 1);

    if (x0 > x1 || y0 > y1 || x0 > 1 || x1 < -1 || y0 > 1 || y1 < -1) {
      bounds[at] = -1;
      return;
    }

    bounds[at] = clusterAxisCell(x0, gridX);
    bounds[at + 1] = clusterAxisCell(y0, gridY);
    bounds[at + 2] = clusterDepthSlice(maxViewZ, gridZ, near, logFarOverNear);
    bounds[at + 3] = clusterAxisCell(x1, gridX);
    bounds[at + 4] = clusterAxisCell(y1, gridY);
    bounds[at + 5] = clusterDepthSlice(minViewZ, gridZ, near, logFarOverNear);
  }

  private accumulateClusterCounts(
    localWrite: number,
    gridX: number,
    gridY: number,
    gridZ: number,
  ): number {
    // 3D difference-volume prefix sum for per-cluster occupancy counts.
    const diffX = gridX + 1;
    const diffY = gridY + 1;
    const diffRow = diffX * diffY;
    this.stampDifferenceVolume(localWrite, diffX, diffRow, gridZ);
    return this.integrateDifferenceVolume(gridX, gridY, gridZ, diffX, diffRow);
  }

  private stampDifferenceVolume(
    localWrite: number,
    diffX: number,
    diffRow: number,
    gridZ: number,
  ): void {
    const deltas = this.clusterDeltas;
    const bounds = this.lightBounds;
    deltas.fill(0, 0, diffRow * (gridZ + 1));

    for (let li = 0; li < localWrite; li++) {
      const at = li * 6;
      const minX = bounds[at] ?? -1;
      if (minX < 0) continue;
      const y0 = (bounds[at + 1] ?? 0) * diffX;
      const z0 = (bounds[at + 2] ?? 0) * diffRow;
      const endX = (bounds[at + 3] ?? -1) + 1;
      const y1 = ((bounds[at + 4] ?? -1) + 1) * diffX;
      const z1 = ((bounds[at + 5] ?? -1) + 1) * diffRow;
      deltas[z0 + y0 + minX] = (deltas[z0 + y0 + minX] ?? 0) + 1;
      deltas[z0 + y0 + endX] = (deltas[z0 + y0 + endX] ?? 0) - 1;
      deltas[z0 + y1 + minX] = (deltas[z0 + y1 + minX] ?? 0) - 1;
      deltas[z0 + y1 + endX] = (deltas[z0 + y1 + endX] ?? 0) + 1;
      deltas[z1 + y0 + minX] = (deltas[z1 + y0 + minX] ?? 0) - 1;
      deltas[z1 + y0 + endX] = (deltas[z1 + y0 + endX] ?? 0) + 1;
      deltas[z1 + y1 + minX] = (deltas[z1 + y1 + minX] ?? 0) + 1;
      deltas[z1 + y1 + endX] = (deltas[z1 + y1 + endX] ?? 0) - 1;
    }
  }

  private integrateDifferenceVolume(
    gridX: number,
    gridY: number,
    gridZ: number,
    diffX: number,
    diffRow: number,
  ): number {
    const deltas = this.clusterDeltas;
    const counts = this.clusterCounts;
    let attemptedTotal = 0;
    let cell = 0;
    for (let z = 0; z < gridZ; z++) {
      for (let y = 0; y < gridY; y++) {
        let index = z * diffRow + y * diffX;
        let rowSum = 0;
        for (let x = 0; x < gridX; x++, index++, cell++) {
          rowSum += deltas[index] ?? 0;
          let count = rowSum;
          if (y > 0) count += deltas[index - diffX] ?? 0;
          if (z > 0) count += deltas[index - diffRow] ?? 0;
          if (y > 0 && z > 0) count -= deltas[index - diffRow - diffX] ?? 0;
          deltas[index] = count;
          counts[cell] = count;
          attemptedTotal += count;
        }
      }
    }
    return attemptedTotal;
  }

  private reserveClusterGrid(
    clusterCount: number,
    capK: number | undefined,
  ): { reserved: number; occupied: number } {
    const counts = this.clusterCounts;
    const gridOut = this.clusterGrid;
    const cursors = this.clusterCursors;
    let reserved = 0;
    let occupied = 0;
    for (let ci = 0; ci < clusterCount; ci++) {
      const base = ci * 2;
      const rawCount = counts[ci] ?? 0;
      const count = capK === undefined ? rawCount : Math.min(rawCount, capK);
      gridOut[base] = reserved;
      gridOut[base + 1] = count;
      cursors[ci] = reserved;
      reserved += count;
      if (count > 0) occupied++;
    }
    return { reserved, occupied };
  }

  private writeCappedClusterIndices(
    localWrite: number,
    gridX: number,
    gridY: number,
    clusterCount: number,
    reserved: number,
  ): void {
    // Capped membership write: keep lowest light indices per cluster.
    const deltas = this.clusterDeltas;
    const gridOut = this.clusterGrid;
    deltas[clusterCount] = clusterCount;
    for (let c = clusterCount - 1; c >= 0; c--) {
      deltas[c] = (gridOut[c * 2 + 1] ?? 0) === 0 ? (deltas[c + 1] ?? clusterCount) : c;
    }

    let remaining = reserved;
    const bounds = this.lightBounds;
    for (let li = 0; li < localWrite && remaining > 0; li++) {
      const at = li * 6;
      if ((bounds[at] ?? -1) < 0) continue;
      remaining = this.writeSingleLightCappedIndices(
        at,
        this.localIndices[li] as number,
        gridX,
        gridY,
        remaining,
      );
    }
  }

  private writeSingleLightCappedIndices(
    at: number,
    srcIndex: number,
    gridX: number,
    gridY: number,
    remaining: number,
  ): number {
    const deltas = this.clusterDeltas;
    const gridOut = this.clusterGrid;
    const cursors = this.clusterCursors;
    const bounds = this.lightBounds;
    const indexList = this.lightIndexList;
    const x0 = bounds[at] ?? 0;
    const y0 = bounds[at + 1] ?? 0;
    const z0 = bounds[at + 2] ?? 0;
    const x1 = bounds[at + 3] ?? -1;
    const y1 = bounds[at + 4] ?? -1;
    const z1 = bounds[at + 5] ?? -1;

    for (let z = z0; z <= z1 && remaining > 0; z++) {
      for (let y = y0; y <= y1 && remaining > 0; y++) {
        const row = (z * gridY + y) * gridX;
        const end = row + x1;
        for (
          let c = nextOpenCluster(deltas, row + x0);
          c <= end;
          c = nextOpenCluster(deltas, c + 1)
        ) {
          const cur = cursors[c] ?? 0;
          indexList[cur] = srcIndex;
          const nextCur = cur + 1;
          cursors[c] = nextCur;
          remaining--;
          if (nextCur === (gridOut[c * 2] ?? 0) + (gridOut[c * 2 + 1] ?? 0)) {
            deltas[c] = nextOpenCluster(deltas, c + 1);
          }
        }
      }
    }
    return remaining;
  }

  private writeUncappedClusterIndices(localWrite: number, gridX: number, gridY: number): void {
    const cursors = this.clusterCursors;
    const bounds = this.lightBounds;
    const indexList = this.lightIndexList;

    for (let li = 0; li < localWrite; li++) {
      const at = li * 6;
      const x0 = bounds[at] ?? -1;
      if (x0 < 0) continue;
      const y0 = bounds[at + 1] ?? 0;
      const z0 = bounds[at + 2] ?? 0;
      const x1 = bounds[at + 3] ?? -1;
      const y1 = bounds[at + 4] ?? -1;
      const z1 = bounds[at + 5] ?? -1;
      const srcIndex = this.localIndices[li] as number;
      for (let z = z0; z <= z1; z++) {
        let row = (z * gridY + y0) * gridX;
        for (let y = y0; y <= y1; y++, row += gridX) {
          for (let c = row + x0; c <= row + x1; c++) {
            const cur = cursors[c] ?? 0;
            indexList[cur] = srcIndex;
            cursors[c] = cur + 1;
          }
        }
      }
    }
  }

  private packUnifiedStorageBuffer(
    gridX: number,
    gridY: number,
    gridZ: number,
    admittedLocal: number,
    near: number,
    far: number,
    logFarOverNear: number,
    dirWrite: number,
    gridWordCount: number,
    reserved: number,
    viewportWidth: number,
    viewportHeight: number,
  ): void {
    // Pack unified storage buffer: [header(16) | dirIndices | clusterGrid | lightIndexList].
    const dirWordOffset = KERNEL_CLUSTER_HEADER_WORDS;
    const gridWordOffset = dirWordOffset + dirWrite;
    const indexWordOffset = gridWordOffset + gridWordCount;
    const totalStorageWords = indexWordOffset + reserved;

    this.ensureStorageWords(totalStorageWords);
    const out = this.storageWords;
    out[0] = gridX;
    out[1] = gridY;
    out[2] = gridZ;
    out[3] = admittedLocal;
    out[4] = f32Bits(near);
    out[5] = f32Bits(far);
    out[6] = f32Bits(logFarOverNear);
    out[7] = gridWordOffset;
    out[8] = indexWordOffset;
    out[9] = dirWordOffset;
    out[10] = dirWrite;
    out[11] = f32Bits(Math.max(1, viewportWidth));
    out[12] = f32Bits(Math.max(1, viewportHeight));
    out[13] = 0;
    out[14] = 0;
    out[15] = 0;
    if (dirWrite > 0) {
      copyU32Range(out, dirWordOffset, this.dirIndices, dirWrite);
    }
    copyU32Range(out, gridWordOffset, this.clusterGrid, gridWordCount);
    if (reserved > 0) {
      copyU32Range(out, indexWordOffset, this.lightIndexList, reserved);
    }
    this.storageWordLength = totalStorageWords;
  }

  private recordActiveBuildResults(
    grid: KernelClusterGridSize,
    gridX: number,
    gridY: number,
    gridZ: number,
    requestedLocal: number,
    admittedLocal: number,
    droppedLocal: number,
    dirWrite: number,
    occupied: number,
    reserved: number,
    capK: number | undefined,
    attemptedTotal: number,
    gridWordCount: number,
    near: number,
    far: number,
    logFarOverNear: number,
    viewportWidth: number,
    viewportHeight: number,
  ): KernelClusterLightingStats {
    const clusterGridBytes = gridWordCount * 4;
    const lightIndexListBytes = reserved * 4;
    const lightDataBytes = admittedLocal * 112;
    const lightBoundsBytes = (8 + admittedLocal * 20) * 4;

    this.lastFallbackMeta = Object.freeze({
      width: KERNEL_CLUSTER_TEXTURE_WIDTH,
      height: 1,
      gridWordOffset: 0,
      indexWordOffset: 0,
      dirWordOffset: 0,
      dirCount: dirWrite,
      near,
      far,
      logFarOverNear,
      viewportWidth: Math.max(1, viewportWidth),
      viewportHeight: Math.max(1, viewportHeight),
      gridX,
      gridY,
      gridZ,
      active: true,
    });

    this.lastStats = Object.freeze({
      active: true,
      grid,
      requestedLocalLights: requestedLocal,
      admittedLocalLights: admittedLocal,
      droppedLocalLights: droppedLocal,
      directionalCount: dirWrite,
      occupied,
      indexCount: reserved,
      clusterEntryCapK: capK ?? null,
      droppedClusterEntries: attemptedTotal - reserved,
      clusterGridBytes,
      lightIndexListBytes,
      lightDataBytes,
      lightBoundsBytes,
    });
    return this.lastStats;
  }

  private packFallbackVolumeRows(
    lights: readonly KernelStandardLightInput[],
    admitted: number,
    volumeWordOffset: number,
    totalWords: number,
  ): void {
    const f32 = this.fallbackTexF32;
    f32.fill(0, volumeWordOffset, totalWords);
    for (let i = 0; i < admitted; i++) {
      const row = this.localIndices[i] as number;
      const light = lights[row] as KernelStandardLightInput;
      const address = volumeWordOffset + 2 * row;
      f32[address] =
        light.position && !isLightZeroContribution(light)
          ? Math.max(0, light.volumetricScatteringIntensity ?? 1)
          : 0;
      f32[address + 1] = light.kind === 'rect' ? (light.rectRange ?? 0) : 0;
    }
  }

  /**
   * Pack the WebGL2 `rgba32uint` cluster texture (`width = 1024`, 4 u32 words per texel)
   * matching `packages/shader/src/cluster-texture-data.wgsl` addressing:
   *   `[lights (N * 20 words) | cluster_grid (cells * 2 words) | light_index_list | dir_indices]`.
   * Private volume passes request an optional tail of two f32 words per row
   * (scattering intensity and rectangle range). Existing offsets stay unchanged.
   */
  packFallbackTexture(
    lights: readonly KernelStandardLightInput[],
    spotShadowSlots?: readonly { readonly lightIndex: number; readonly slot: number }[],
    view?: KernelViewUniform,
    includeVolumes = false,
  ): KernelClusterFallbackTextureMeta {
    const meta = this.lastFallbackMeta;
    if (!meta.active && !includeVolumes) {
      this.ensureFallbackTexRows(1);
      this.fallbackTexWords.fill(0, 0, KERNEL_CLUSTER_TEXTURE_WIDTH * 4);
      return meta;
    }

    // All admitted local indices already refer to the source prefix. When
    // locals overflow, pack any later suns into the remaining texture rows.
    const admitted = this.lastStats.admittedLocalLights;
    const lightSlotCount = admitted + meta.dirCount;
    const prefix =
      lights.length === lightSlotCount
        ? lightSlotCount
        : (this.localIndices[admitted - 1] ?? -1) + 1;
    const lightWords = lightSlotCount * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS;
    const gridWordCount = meta.gridX * meta.gridY * meta.gridZ * KERNEL_CLUSTER_GRID_STRIDE_U32;
    // The grid and the flat lists have the same admission policy. A planar
    // view without independent cells addresses the original local light span.
    const indexWordCount = meta.active ? this.lastStats.indexCount : admitted;
    const dirWordCount = meta.dirCount;
    const gridWordOffset = lightWords;
    const indexWordOffset = gridWordOffset + gridWordCount;
    const dirWordOffset = indexWordOffset + indexWordCount;
    const volumeWordOffset = dirWordOffset + dirWordCount;
    const totalWords = volumeWordOffset + (includeVolumes ? lightSlotCount * 2 : 0);
    const rowWords = KERNEL_CLUSTER_TEXTURE_WIDTH * 4;
    const height = Math.max(1, Math.ceil(totalWords / rowWords));

    this.ensureFallbackTexRows(height);
    const u32 = this.fallbackTexWords;
    const f32 = this.fallbackTexF32;

    for (let i = 0; i < prefix; i++) {
      packFallbackTextureLight(
        f32,
        u32,
        i * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS,
        lights[i] as KernelStandardLightInput,
        findSpotAtlasSlot(spotShadowSlots, i),
      );
    }

    copyU32Range(u32, gridWordOffset, this.clusterGrid, gridWordCount);
    if (indexWordCount > 0) {
      const indices = meta.active ? this.lightIndexList : this.localIndices;
      copyU32Range(u32, indexWordOffset, indices, indexWordCount);
    }
    if (includeVolumes) {
      this.packFallbackVolumeRows(lights, admitted, volumeWordOffset, totalWords);
    }
    let next = prefix;
    const sun = view?.atmosphereSunIndex ?? -1;
    let sunDirectionRow = -1;
    for (let d = 0; d < dirWordCount; d++) {
      const source = this.dirIndices[d] as number;
      if (source < prefix) {
        u32[dirWordOffset + d] = source;
      } else {
        u32[dirWordOffset + d] = next;
        packFallbackTextureLight(
          f32,
          u32,
          next * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS,
          lights[source] as KernelStandardLightInput,
          undefined,
        );
        next++;
      }
      if (source === sun && view) {
        sunDirectionRow = d;
        const packed = u32[dirWordOffset + d] as number;
        applyGroundSunIlluminance(
          f32,
          packed * KERNEL_CLUSTER_FALLBACK_LIGHT_WORDS + 8,
          view.atmosphere,
        );
      }
    }

    this.lastFallbackMeta = Object.freeze({
      ...meta,
      width: KERNEL_CLUSTER_TEXTURE_WIDTH,
      height,
      gridWordOffset,
      indexWordOffset,
      dirWordOffset,
      volumeWordOffset: includeVolumes ? volumeWordOffset : undefined,
      sunDirectionRow,
    });
    return this.lastFallbackMeta;
  }
}
