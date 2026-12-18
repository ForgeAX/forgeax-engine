// Near-layer Virtual Shadow Map light-space projection, integer page-grid snapping,
// conservative AABB->page-rect mapping, and deterministic CPU reference page-allocator models.

import { kernelMat4LookAt, kernelMat4Multiply, kernelMat4OrthoReverseZ } from '../math.js';
import {
  type VirtualShadowMapInvalidationKind,
  VSM_DEFAULT_FIRST_LEVEL_EXTENT,
  VSM_DEFAULT_SNAP_PAGES,
  VSM_MAX_FIRST_LEVEL_EXTENT,
  VSM_MAX_SNAP_PAGES,
  VSM_MIN_FIRST_LEVEL_EXTENT,
  VSM_PAGE_TABLE_COUNT,
  VSM_PAGE_TABLE_DIM,
  VSM_SLOT_FLAG_DIRTY,
  VSM_SLOT_FLAG_OCCUPIED,
  VSM_VIRTUAL_RESOLUTION,
} from './vsm-types.js';

export interface VsmRetainedProjectionState {
  initialized: boolean;
  projectionGeneration: number;
  lightDirX: number;
  lightDirY: number;
  lightDirZ: number;
  fullWidth: number;
  snapPages: number;
  minPageX: number;
  maxPageY: number;
  cachedCenterZ: number;
  cachedViewRadiusZ: number;
  readonly lightView: Float32Array;
  readonly ortho: Float32Array;
  readonly lightVp: Float32Array;
  readonly cullLightVp: Float32Array;
}

export function createVsmRetainedProjectionState(): VsmRetainedProjectionState {
  return {
    initialized: false,
    projectionGeneration: 0,
    lightDirX: 0,
    lightDirY: -1,
    lightDirZ: 0,
    fullWidth: 0,
    snapPages: 0,
    minPageX: 0,
    maxPageY: 0,
    cachedCenterZ: 0,
    cachedViewRadiusZ: 0,
    lightView: new Float32Array(16),
    ortho: new Float32Array(16),
    lightVp: new Float32Array(16),
    cullLightVp: new Float32Array(16),
  };
}

export function copyVsmRetainedProjectionState(
  src: VsmRetainedProjectionState,
  dst: VsmRetainedProjectionState,
): void {
  dst.initialized = src.initialized;
  dst.projectionGeneration = src.projectionGeneration;
  dst.lightDirX = src.lightDirX;
  dst.lightDirY = src.lightDirY;
  dst.lightDirZ = src.lightDirZ;
  dst.fullWidth = src.fullWidth;
  dst.snapPages = src.snapPages;
  dst.minPageX = src.minPageX;
  dst.maxPageY = src.maxPageY;
  dst.cachedCenterZ = src.cachedCenterZ;
  dst.cachedViewRadiusZ = src.cachedViewRadiusZ;
  dst.lightView.set(src.lightView);
  dst.ortho.set(src.ortho);
  dst.lightVp.set(src.lightVp);
  dst.cullLightVp.set(src.cullLightVp);
}

export function resetVsmRetainedProjectionState(state: VsmRetainedProjectionState): void {
  state.initialized = false;
  state.fullWidth = 0;
  state.snapPages = 0;
}

export interface VsmProjectionInput {
  readonly cameraPos: readonly [number, number, number];
  readonly cameraForward: readonly [number, number, number];
  readonly lightDir: readonly [number, number, number];
  readonly firstLevelExtent?: number | undefined;
  readonly snapPages?: number | undefined;
  readonly shadowDistance?: number | undefined;
}

export interface VsmProjectionResult {
  readonly fullWidth: number;
  readonly worldPerTexel: number;
  readonly worldPerPage: number;
  readonly depthSpan: number;
  readonly deltaPageX: number;
  readonly deltaPageY: number;
  readonly projectionGeneration: number;
  readonly resetReason: VirtualShadowMapInvalidationKind | undefined;
  readonly lightDir: readonly [number, number, number];
  readonly lightCameraPos: readonly [number, number, number];
  readonly lightVp: Float32Array;
  readonly cullLightVp: Float32Array;
}

function normalizeVec3(
  v: readonly [number, number, number],
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!(len > 1e-6)) return fallback;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function evaluateProjectionResetReason(
  state: VsmRetainedProjectionState,
  dx: number,
  dy: number,
  dz: number,
  fullWidth: number,
  snapPages: number,
  curCenterZ: number,
  levelRadius: number,
): VirtualShadowMapInvalidationKind | undefined {
  if (!state.initialized) return 'cold-start';
  if (Math.abs(state.fullWidth - fullWidth) > 1e-6 || state.snapPages !== snapPages) {
    return 'config-changed';
  }
  const dirDot = state.lightDirX * dx + state.lightDirY * dy + state.lightDirZ * dz;
  if (dirDot < 0.99999) {
    return 'light-direction-changed';
  }
  if (Math.abs(curCenterZ - state.cachedCenterZ) + levelRadius > 0.9 * state.cachedViewRadiusZ) {
    return 'depth-range-shift';
  }
  return undefined;
}

function resolveProjectionExtent(rawExtent: number | undefined): number {
  if (rawExtent === undefined || !Number.isFinite(rawExtent)) return VSM_DEFAULT_FIRST_LEVEL_EXTENT;
  return Math.max(VSM_MIN_FIRST_LEVEL_EXTENT, Math.min(VSM_MAX_FIRST_LEVEL_EXTENT, rawExtent));
}

function resolveProjectionSnapPages(rawSnap: number | undefined): number {
  if (rawSnap === undefined || !Number.isFinite(rawSnap)) return VSM_DEFAULT_SNAP_PAGES;
  return Math.max(1, Math.min(VSM_MAX_SNAP_PAGES, Math.trunc(rawSnap)));
}

/**
 * Computes the near-layer directional light orthographic Reverse-Z `[1, 0]` projection,
 * snapping light-space XY boundaries to integer page units so camera movement translates
 * resident physical slots by exact integer `(deltaPageX, deltaPageY)` with zero sub-texel drift.
 */
export function computeNearLayerVsmProjection(
  input: VsmProjectionInput,
  state: VsmRetainedProjectionState,
): VsmProjectionResult {
  const [dx, dy, dz] = normalizeVec3(input.lightDir, [-0.5, -1.0, -0.3]);
  const fullWidth = resolveProjectionExtent(input.firstLevelExtent);
  const snapPages = resolveProjectionSnapPages(input.snapPages);

  const worldPerPage = fullWidth / VSM_PAGE_TABLE_DIM;
  const worldPerTexel = fullWidth / VSM_VIRTUAL_RESOLUTION;
  const levelRadius = 0.5 * fullWidth;

  const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  kernelMat4LookAt([0, 0, 0], [dx, dy, dz], up, state.lightView);
  const lv = state.lightView;

  const [fx, fy, fz] = normalizeVec3(input.cameraForward, [0, 0, -1]);
  const lead = Math.min(levelRadius * 0.25, 4.0);
  const anchorX = input.cameraPos[0] + fx * lead;
  const anchorY = input.cameraPos[1] + fy * lead;
  const anchorZ = input.cameraPos[2] + fz * lead;

  const lx = (lv[0] ?? 1) * anchorX + (lv[4] ?? 0) * anchorY + (lv[8] ?? 0) * anchorZ;
  const ly = (lv[1] ?? 0) * anchorX + (lv[5] ?? 1) * anchorY + (lv[9] ?? 0) * anchorZ;
  const lz = (lv[2] ?? 0) * anchorX + (lv[6] ?? 0) * anchorY + (lv[10] ?? 1) * anchorZ;

  const halfPages = VSM_PAGE_TABLE_DIM / 2;
  const snappedCenterPageX = Math.round(lx / (worldPerPage * snapPages)) * snapPages;
  const snappedCenterPageY = Math.round(ly / (worldPerPage * snapPages)) * snapPages;
  const minPageX = snappedCenterPageX - halfPages;
  const maxPageX = snappedCenterPageX + halfPages;
  const minPageY = snappedCenterPageY - halfPages;
  const maxPageY = snappedCenterPageY + halfPages;

  const resetReason = evaluateProjectionResetReason(
    state,
    dx,
    dy,
    dz,
    fullWidth,
    snapPages,
    lz,
    levelRadius,
  );

  let deltaPageX = 0;
  let deltaPageY = 0;
  if (resetReason !== undefined) {
    state.initialized = true;
    state.projectionGeneration = (state.projectionGeneration + 1) >>> 0;
    state.lightDirX = dx;
    state.lightDirY = dy;
    state.lightDirZ = dz;
    state.fullWidth = fullWidth;
    state.snapPages = snapPages;
    const shadowDist = Math.max(fullWidth, input.shadowDistance ?? fullWidth);
    state.cachedCenterZ = Math.round(lz / worldPerPage) * worldPerPage;
    state.cachedViewRadiusZ = Math.max(fullWidth * 2.5, shadowDist * 2.0, 64.0);
  } else {
    deltaPageX = state.minPageX - minPageX;
    deltaPageY = maxPageY - state.maxPageY;
  }
  state.minPageX = minPageX;
  state.maxPageY = maxPageY;

  const minX = minPageX * worldPerPage;
  const maxX = maxPageX * worldPerPage;
  const minY = minPageY * worldPerPage;
  const maxY = maxPageY * worldPerPage;
  const minZ = state.cachedCenterZ - state.cachedViewRadiusZ;
  const nearZ = state.cachedCenterZ + state.cachedViewRadiusZ;
  const depthSpan = Math.max(1e-5, nearZ - minZ);

  kernelMat4OrthoReverseZ(minX, maxX, minY, maxY, -nearZ, -minZ, state.ortho);
  kernelMat4Multiply(state.ortho, lv, state.lightVp);

  const upstreamPad = Math.max(1e5, state.cachedViewRadiusZ * 500);
  kernelMat4OrthoReverseZ(minX, maxX, minY, maxY, -(nearZ + upstreamPad), -minZ, state.ortho);
  kernelMat4Multiply(state.ortho, lv, state.cullLightVp);

  const lightCameraPos: readonly [number, number, number] = [
    anchorX - dx * state.cachedViewRadiusZ,
    anchorY - dy * state.cachedViewRadiusZ,
    anchorZ - dz * state.cachedViewRadiusZ,
  ];

  return {
    fullWidth,
    worldPerTexel,
    worldPerPage,
    depthSpan,
    deltaPageX,
    deltaPageY,
    projectionGeneration: state.projectionGeneration,
    resetReason,
    lightDir: [dx, dy, dz],
    lightCameraPos,
    lightVp: state.lightVp,
    cullLightVp: state.cullLightVp,
  };
}

export interface VsmPageRect {
  readonly minPageX: number;
  readonly minPageY: number;
  readonly maxPageX: number;
  readonly maxPageY: number;
}

const FULL_LAYER_PAGE_RECT: VsmPageRect = {
  minPageX: 0,
  minPageY: 0,
  maxPageX: VSM_PAGE_TABLE_DIM - 1,
  maxPageY: VSM_PAGE_TABLE_DIM - 1,
};

function areAabbCoordsFinite(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): boolean {
  return Number.isFinite(minX + minY + minZ + maxX + maxY + maxZ);
}

function matAt(m: ArrayLike<number>, idx: number): number {
  return m[idx] ?? 0;
}

function clampPageCoord(texelCoord: number): number {
  return Math.max(0, Math.min(VSM_PAGE_TABLE_DIM - 1, Math.floor(texelCoord / 128)));
}

/**
 * Projects a world-space AABB `[minX, minY, minZ, maxX, maxY, maxZ]` into a conservative
 * integer `[0..127]^2` virtual page rectangle under orthographic Reverse-Z `lightVp`.
 * Upstream blockers (`maxNdcZ > 1.0`) remain valid due to near-plane pancaking; only AABBs
 * completely beyond the Reverse-Z far plane (`maxNdcZ < 0.0`) or outside XY `[0, 1]` return `undefined`.
 */
export function computeConservativeLightPageRect(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  lightVp: ArrayLike<number>,
  padTexels = 2.0,
): VsmPageRect | undefined {
  if (!areAabbCoordsFinite(minX, minY, minZ, maxX, maxY, maxZ)) {
    return FULL_LAYER_PAGE_RECT;
  }
  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  const cz = 0.5 * (minZ + maxZ);
  const ex = 0.5 * Math.abs(maxX - minX);
  const ey = 0.5 * Math.abs(maxY - minY);
  const ez = 0.5 * Math.abs(maxZ - minZ);

  const m0 = matAt(lightVp, 0);
  const m1 = matAt(lightVp, 1);
  const m2 = matAt(lightVp, 2);
  const m4 = matAt(lightVp, 4);
  const m5 = matAt(lightVp, 5);
  const m6 = matAt(lightVp, 6);
  const m8 = matAt(lightVp, 8);
  const m9 = matAt(lightVp, 9);
  const m10 = matAt(lightVp, 10);

  const ndcCx = m0 * cx + m4 * cy + m8 * cz + matAt(lightVp, 12);
  const ndcCy = m1 * cx + m5 * cy + m9 * cz + matAt(lightVp, 13);
  const ndcCz = m2 * cx + m6 * cy + m10 * cz + matAt(lightVp, 14);

  const ndcEx = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
  const ndcEy = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
  const ndcEz = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;

  if (ndcCz + ndcEz < -1e-4) return undefined;

  const texMinX = ((ndcCx - ndcEx) * 0.5 + 0.5) * VSM_VIRTUAL_RESOLUTION - padTexels;
  const texMaxX = ((ndcCx + ndcEx) * 0.5 + 0.5) * VSM_VIRTUAL_RESOLUTION + padTexels;
  const texMinY = (0.5 - (ndcCy + ndcEy) * 0.5) * VSM_VIRTUAL_RESOLUTION - padTexels;
  const texMaxY = (0.5 - (ndcCy - ndcEy) * 0.5) * VSM_VIRTUAL_RESOLUTION + padTexels;

  const outsideX = texMaxX < 0 || texMinX >= VSM_VIRTUAL_RESOLUTION;
  const outsideY = texMaxY < 0 || texMinY >= VSM_VIRTUAL_RESOLUTION;
  if (outsideX || outsideY) return undefined;

  return {
    minPageX: clampPageCoord(texMinX),
    minPageY: clampPageCoord(texMinY),
    maxPageX: clampPageCoord(texMaxX),
    maxPageY: clampPageCoord(texMaxY),
  };
}

// ============================================================================
// CPU Reference Oracles for 1D Cross-Page Probe & 2D Multi-Frame Page Allocator
// ============================================================================

export interface Vsm1dProbeFaultOptions {
  readonly skipClear?: boolean | undefined;
  readonly useAtomicMin?: boolean | undefined;
  readonly allowWriteToReadOnlyHit?: boolean | undefined;
}

export interface Vsm1dProbeResult {
  readonly table: readonly [number, number, number, number];
  readonly requestsMask: number;
  readonly redrawMask: number;
  readonly overflowMask: number;
  readonly indirectArgs: readonly [number, number, number, number];
  readonly slot0SampleDepth: number;
  readonly slot1SampleDepth: number;
  /** `0 = lit`, `1 = shadow`, `2 = explicit fallback`. */
  readonly tapResults: readonly [number, number, number, number];
}

const _probeF32 = new Float32Array(1);
const _probeU32 = new Uint32Array(_probeF32.buffer);

function floatToComparableBits(depth: number): number {
  if (!Number.isFinite(depth) || depth <= 0) return 0;
  _probeF32[0] = Math.min(1.0, depth) + 0.0;
  return (_probeU32[0] as number) >>> 0;
}

function bitsToFloat(bits: number): number {
  _probeU32[0] = bits >>> 0;
  return _probeF32[0] as number;
}

function rasterize1dProbeTriangles(
  pool: Uint32Array,
  table: readonly [number, number, number, number],
  redrawMask: number,
  faults: Vsm1dProbeFaultOptions | undefined,
): void {
  const allowRoHit = faults?.allowWriteToReadOnlyHit === true;
  const useMin = faults?.useAtomicMin === true;
  for (const triDepth of [0.75, 0.25]) {
    const depthBits = floatToComparableBits(triDepth);
    for (let x = 0; x < 512; x++) {
      const page = x >>> 7;
      const entry = table[page] ?? 0;
      const writable = allowRoHit || (redrawMask & (1 << page)) !== 0;
      if (entry === 0 || !writable) continue;
      const physIdx = (entry - 1) * 128 + (x & 127);
      const prev = pool[physIdx] ?? 0;
      pool[physIdx] = useMin ? Math.min(prev, depthBits) : Math.max(prev, depthBits);
    }
  }
}

function evaluate1dProbeTaps(
  taps: readonly [number, number, number, number],
  table: readonly [number, number, number, number],
  pool: Uint32Array,
): readonly [number, number, number, number] {
  const tapResults: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const x = taps[i] as number;
    const entry = table[x >>> 7] ?? 0;
    if (entry === 0) {
      tapResults[i] = 2;
      continue;
    }
    const z = bitsToFloat(pool[(entry - 1) * 128 + (x & 127)] ?? 0);
    tapResults[i] = z > 0.625 ? 1 : 0;
  }
  return tapResults;
}

/**
 * Exact CPU reference of the 4-virtual-page, 2-physical-slot cross-page boundary probe
 * (`taps = [127, 128, 129, 384]`, initial `table = [2, 0, 0, 0]`, slot 1 = `0.5`, slot 0 stale = `0.875`,
 * two triangles at `0.75` and `0.25`, receiver depth `0.625`).
 */
export function simulateVsm1dCrossPageProbe(faults?: Vsm1dProbeFaultOptions): Vsm1dProbeResult {
  const taps = [127, 128, 129, 384] as const;
  const table: [number, number, number, number] = [2, 0, 0, 0];
  const pool = new Uint32Array(2 * 128);
  pool.fill(floatToComparableBits(0.875), 0, 128);
  pool.fill(floatToComparableBits(0.5), 128, 256);

  let requestsMask = 0;
  for (const t of taps) requestsMask |= 1 << (t >>> 7);

  let redrawMask = 0;
  let overflowMask = 0;
  for (let p = 0; p < 4; p++) {
    const bit = 1 << p;
    if ((requestsMask & bit) === 0 || table[p] !== 0) continue;
    if (redrawMask !== 0) {
      overflowMask |= bit;
    } else {
      table[p] = 1;
      redrawMask = bit;
    }
  }
  const indirectArgs: readonly [number, number, number, number] = [
    3,
    redrawMask !== 0 ? 2 : 0,
    0,
    0,
  ];

  if (redrawMask !== 0 && faults?.skipClear !== true) {
    pool.fill(0, 0, 128);
  }
  if (indirectArgs[1] > 0) {
    rasterize1dProbeTriangles(pool, table, redrawMask, faults);
  }

  return {
    table,
    requestsMask,
    redrawMask,
    overflowMask,
    indirectArgs,
    slot0SampleDepth: bitsToFloat(pool[0] ?? 0),
    slot1SampleDepth: bitsToFloat(pool[128] ?? 0),
    tapResults: evaluate1dProbeTaps(taps, table, pool),
  };
}

export interface VsmCpuCacheSlot {
  stateFlags: number;
  pageX: number;
  pageY: number;
  lastRequestedFrame: number;
  allocGeneration: number;
}

function buildInvalidPageMask(rects: readonly VsmPageRect[] | undefined): Uint8Array {
  const mask = new Uint8Array(VSM_PAGE_TABLE_COUNT);
  if (rects === undefined) return mask;
  for (const r of rects) {
    for (let y = r.minPageY; y <= r.maxPageY; y++) {
      for (let x = r.minPageX; x <= r.maxPageX; x++) {
        mask[y * VSM_PAGE_TABLE_DIM + x] = 1;
      }
    }
  }
  return mask;
}

function buildRequestedPageMask(pages: readonly (readonly [number, number])[]): Uint8Array {
  const mask = new Uint8Array(VSM_PAGE_TABLE_COUNT);
  for (const [px, py] of pages) {
    if (px >= 0 && px < VSM_PAGE_TABLE_DIM && py >= 0 && py < VSM_PAGE_TABLE_DIM) {
      mask[py * VSM_PAGE_TABLE_DIM + px] = 1;
    }
  }
  return mask;
}

export class VsmCpuPageCacheSimulator {
  readonly maxSlots: number;
  readonly pageTable = new Uint32Array(VSM_PAGE_TABLE_COUNT);
  readonly writableMask = new Uint8Array(VSM_PAGE_TABLE_COUNT);
  readonly slots: readonly VsmCpuCacheSlot[];
  frameIndex = 0;
  projectionGeneration = 1;

  constructor(maxSlots: number) {
    this.maxSlots = Math.max(1, Math.trunc(maxSlots));
    this.slots = Array.from({ length: this.maxSlots }, () => ({
      stateFlags: 0,
      pageX: 0,
      pageY: 0,
      lastRequestedFrame: 0,
      allocGeneration: 0,
    }));
  }

  private shiftAndInvalidateSlots(
    projectionReset: boolean,
    deltaPageX: number,
    deltaPageY: number,
    invalidMask: Uint8Array,
  ): void {
    for (let s = 0; s < this.maxSlots; s++) {
      const slot = this.slots[s] as VsmCpuCacheSlot;
      if ((slot.stateFlags & VSM_SLOT_FLAG_OCCUPIED) === 0) continue;
      if (projectionReset || slot.allocGeneration !== this.projectionGeneration) {
        slot.stateFlags = 0;
        continue;
      }
      const nx = slot.pageX + deltaPageX;
      const ny = slot.pageY + deltaPageY;
      if (nx < 0 || nx >= VSM_PAGE_TABLE_DIM || ny < 0 || ny >= VSM_PAGE_TABLE_DIM) {
        slot.stateFlags = 0;
        continue;
      }
      slot.pageX = nx;
      slot.pageY = ny;
      if (invalidMask[ny * VSM_PAGE_TABLE_DIM + nx] !== 0) {
        slot.stateFlags |= VSM_SLOT_FLAG_DIRTY;
      }
    }
  }

  private classifyResidentSlots(reqMask: Uint8Array): {
    readonly emptySlots: number[];
    readonly evictableSlots: number[];
    readonly hitCount: number;
    readonly invalidatedRedrawCount: number;
  } {
    const emptySlots: number[] = [];
    const evictableSlots: number[] = [];
    let hitCount = 0;
    let invalidatedRedrawCount = 0;

    for (let s = 0; s < this.maxSlots; s++) {
      const slot = this.slots[s] as VsmCpuCacheSlot;
      if ((slot.stateFlags & VSM_SLOT_FLAG_OCCUPIED) === 0) {
        emptySlots.push(s);
        continue;
      }
      const pIdx = slot.pageY * VSM_PAGE_TABLE_DIM + slot.pageX;
      if (reqMask[pIdx] === 0) {
        evictableSlots.push(s);
        continue;
      }
      this.pageTable[pIdx] = s + 1;
      slot.lastRequestedFrame = this.frameIndex;
      if ((slot.stateFlags & VSM_SLOT_FLAG_DIRTY) !== 0) {
        slot.stateFlags &= ~VSM_SLOT_FLAG_DIRTY;
        this.writableMask[pIdx] = 1;
        invalidatedRedrawCount += 1;
      } else {
        hitCount += 1;
      }
    }

    evictableSlots.sort((a, b) => {
      const sa = this.slots[a] as VsmCpuCacheSlot;
      const sb = this.slots[b] as VsmCpuCacheSlot;
      return sa.lastRequestedFrame !== sb.lastRequestedFrame
        ? sa.lastRequestedFrame - sb.lastRequestedFrame
        : a - b;
    });
    return { emptySlots, evictableSlots, hitCount, invalidatedRedrawCount };
  }

  private allocateMissingPages(
    missingPages: readonly number[],
    emptySlots: readonly number[],
    evictableSlots: readonly number[],
  ): {
    readonly allocatedCount: number;
    readonly evictedCount: number;
    readonly missingCount: number;
  } {
    let allocatedCount = 0;
    let evictedCount = 0;
    let missingCount = 0;
    const availableCount = emptySlots.length + evictableSlots.length;
    for (let i = 0; i < missingPages.length; i++) {
      const p = missingPages[i] as number;
      if (i >= availableCount) {
        missingCount += 1;
        continue;
      }
      let slotIdx: number;
      if (i < emptySlots.length) {
        slotIdx = emptySlots[i] as number;
      } else {
        slotIdx = evictableSlots[i - emptySlots.length] as number;
        const victim = this.slots[slotIdx] as VsmCpuCacheSlot;
        const oldP = victim.pageY * VSM_PAGE_TABLE_DIM + victim.pageX;
        if (this.pageTable[oldP] === slotIdx + 1) this.pageTable[oldP] = 0;
        evictedCount += 1;
      }
      const slot = this.slots[slotIdx] as VsmCpuCacheSlot;
      slot.stateFlags = VSM_SLOT_FLAG_OCCUPIED;
      slot.pageX = p & 127;
      slot.pageY = p >>> 7;
      slot.lastRequestedFrame = this.frameIndex;
      slot.allocGeneration = this.projectionGeneration;
      this.pageTable[p] = slotIdx + 1;
      this.writableMask[p] = 1;
      allocatedCount += 1;
    }
    return { allocatedCount, evictedCount, missingCount };
  }

  private countBidirectionalErrors(): number {
    let errors = 0;
    for (let p = 0; p < VSM_PAGE_TABLE_COUNT; p++) {
      const entry = this.pageTable[p] ?? 0;
      if (entry === 0) continue;
      const slot = this.slots[entry - 1];
      const occupied = slot !== undefined && (slot.stateFlags & VSM_SLOT_FLAG_OCCUPIED) !== 0;
      if (!occupied || slot.pageY * VSM_PAGE_TABLE_DIM + slot.pageX !== p) {
        errors += 1;
      }
    }
    return errors;
  }

  stepFrame(input: {
    readonly requestedPages: readonly (readonly [number, number])[];
    readonly invalidatedRects?: readonly VsmPageRect[] | undefined;
    readonly deltaPageX?: number | undefined;
    readonly deltaPageY?: number | undefined;
    readonly projectionReset?: boolean | undefined;
  }): {
    readonly requestedCount: number;
    readonly hitCount: number;
    readonly allocatedCount: number;
    readonly invalidatedRedrawCount: number;
    readonly retainedUnrequestedCount: number;
    readonly evictedCount: number;
    readonly missingCount: number;
    readonly bidirectionalErrors: number;
  } {
    this.frameIndex += 1;
    const isReset = input.projectionReset === true;
    if (isReset) this.projectionGeneration += 1;
    this.pageTable.fill(0);
    this.writableMask.fill(0);

    this.shiftAndInvalidateSlots(
      isReset,
      input.deltaPageX ?? 0,
      input.deltaPageY ?? 0,
      buildInvalidPageMask(input.invalidatedRects),
    );

    const reqMask = buildRequestedPageMask(input.requestedPages);
    const classified = this.classifyResidentSlots(reqMask);

    const missingPages: number[] = [];
    let requestedCount = 0;
    for (let p = 0; p < VSM_PAGE_TABLE_COUNT; p++) {
      if (reqMask[p] === 0) continue;
      requestedCount += 1;
      if (this.pageTable[p] === 0) missingPages.push(p);
    }

    const alloc = this.allocateMissingPages(
      missingPages,
      classified.emptySlots,
      classified.evictableSlots,
    );

    return {
      requestedCount,
      hitCount: classified.hitCount,
      allocatedCount: alloc.allocatedCount,
      invalidatedRedrawCount: classified.invalidatedRedrawCount,
      retainedUnrequestedCount: Math.max(0, classified.evictableSlots.length - alloc.evictedCount),
      evictedCount: alloc.evictedCount,
      missingCount: alloc.missingCount,
      bidirectionalErrors: this.countBidirectionalErrors(),
    };
  }
}
