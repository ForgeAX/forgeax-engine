// Multi-level Virtual Shadow Map light-space projection, integer page-grid snapping,
// open receiver level-selection policy math, conservative AABB->page-rect mapping,
// and deterministic CPU reference page-allocator & cross-level PCF models.

import { kernelMat4LookAt, kernelMat4Multiply, kernelMat4OrthoReverseZ } from '../math.js';
import {
  computeVsmOuterPageRow,
  computeVsmTableEntries,
  type VirtualShadowMapClipmapLevelCount,
  type VirtualShadowMapCrossLevelReason,
  type VirtualShadowMapDistanceMetric,
  type VirtualShadowMapInvalidationKind,
  type VirtualShadowMapLevelId,
  type VirtualShadowMapLevelSelectionContext,
  type VirtualShadowMapLevelSelectionPolicy,
  type VirtualShadowMapLevelSummary,
  VSM_COARSE_DIM,
  VSM_DEFAULT_CLIPMAP_LEVELS,
  VSM_DEFAULT_FIRST_LEVEL_EXTENT,
  VSM_DEFAULT_MIDDLE_LEVEL_SCALE,
  VSM_DEFAULT_MIDDLE_SELECTION_RADIUS_RATIO,
  VSM_DEFAULT_NEAR_SELECTION_RADIUS_RATIO,
  VSM_DEFAULT_SNAP_PAGES,
  VSM_HARD_MAX_PHYSICAL_PAGES,
  VSM_MAX_FIRST_LEVEL_EXTENT,
  VSM_MAX_SNAP_PAGES,
  VSM_MIN_FIRST_LEVEL_EXTENT,
  VSM_PAGE_SIZE,
  VSM_PAGE_TABLE_COUNT,
  VSM_PAGE_TABLE_DIM,
  VSM_SLOT_FLAG_DIRTY,
  VSM_SLOT_FLAG_OCCUPIED,
  VSM_VIRTUAL_RESOLUTION,
} from './vsm-types.js';

export interface VsmClipmapLevelDescriptor extends VirtualShadowMapLevelSummary {
  readonly levelIndex: 0 | 1 | 2;
  readonly depthSpan: number;
  readonly snappedCenterLightXY: readonly [number, number];
  readonly lightVp: Float32Array;
}

export interface VsmRetainedProjectionState {
  initialized: boolean;
  projectionGeneration: number;
  clipmapLevels: VirtualShadowMapClipmapLevelCount;
  shadowLayerMask: number;
  middleShadowLayerMask: number;
  outerShadowLayerMask: number;
  lightDirX: number;
  lightDirY: number;
  lightDirZ: number;
  fullWidth: number;
  middleFullWidth: number;
  snapPages: number;
  minPageX: number;
  maxPageY: number;
  middleMinPageX: number;
  middleMaxPageY: number;
  coarseX: number;
  coarseY: number;
  coarseStep: number;
  coarseSide: number;
  cachedCenterZ: number;
  cachedViewRadiusZ: number;
  clipmapOriginX: number;
  clipmapOriginY: number;
  clipmapOriginZ: number;
  readonly lightView: Float32Array;
  readonly ortho: Float32Array;
  readonly lightVp: Float32Array;
  readonly middleLightVp: Float32Array;
  readonly coarseLightVp: Float32Array;
  readonly cullLightVp: Float32Array;
}

export function createVsmRetainedProjectionState(): VsmRetainedProjectionState {
  return {
    initialized: false,
    projectionGeneration: 0,
    clipmapLevels: VSM_DEFAULT_CLIPMAP_LEVELS,
    shadowLayerMask: 0xffff_ffff,
    middleShadowLayerMask: 0xffff_ffff,
    outerShadowLayerMask: 0xffff_ffff,
    lightDirX: 0,
    lightDirY: -1,
    lightDirZ: 0,
    fullWidth: 0,
    middleFullWidth: 0,
    snapPages: 0,
    minPageX: 0,
    maxPageY: 0,
    middleMinPageX: 0,
    middleMaxPageY: 0,
    coarseX: 0,
    coarseY: 0,
    coarseStep: 0,
    coarseSide: 0,
    cachedCenterZ: 0,
    cachedViewRadiusZ: 0,
    clipmapOriginX: 0,
    clipmapOriginY: 0,
    clipmapOriginZ: 0,
    lightView: new Float32Array(16),
    ortho: new Float32Array(16),
    lightVp: new Float32Array(16),
    middleLightVp: new Float32Array(16),
    coarseLightVp: new Float32Array(16),
    cullLightVp: new Float32Array(16),
  };
}

export function copyVsmRetainedProjectionState(
  src: VsmRetainedProjectionState,
  dst: VsmRetainedProjectionState,
): void {
  dst.initialized = src.initialized;
  dst.projectionGeneration = src.projectionGeneration;
  dst.clipmapLevels = src.clipmapLevels;
  dst.shadowLayerMask = src.shadowLayerMask;
  dst.middleShadowLayerMask = src.middleShadowLayerMask;
  dst.outerShadowLayerMask = src.outerShadowLayerMask;
  dst.lightDirX = src.lightDirX;
  dst.lightDirY = src.lightDirY;
  dst.lightDirZ = src.lightDirZ;
  dst.fullWidth = src.fullWidth;
  dst.middleFullWidth = src.middleFullWidth;
  dst.snapPages = src.snapPages;
  dst.minPageX = src.minPageX;
  dst.maxPageY = src.maxPageY;
  dst.middleMinPageX = src.middleMinPageX;
  dst.middleMaxPageY = src.middleMaxPageY;
  dst.cachedCenterZ = src.cachedCenterZ;
  dst.cachedViewRadiusZ = src.cachedViewRadiusZ;
  dst.clipmapOriginX = src.clipmapOriginX;
  dst.clipmapOriginY = src.clipmapOriginY;
  dst.clipmapOriginZ = src.clipmapOriginZ;
  dst.lightView.set(src.lightView);
  dst.ortho.set(src.ortho);
  dst.lightVp.set(src.lightVp);
  dst.middleLightVp.set(src.middleLightVp);
  dst.coarseX = src.coarseX;
  dst.coarseY = src.coarseY;
  dst.coarseStep = src.coarseStep;
  dst.coarseSide = src.coarseSide;
  dst.coarseLightVp.set(src.coarseLightVp);
  dst.cullLightVp.set(src.cullLightVp);
}

export function resetVsmRetainedProjectionState(state: VsmRetainedProjectionState): void {
  state.initialized = false;
  state.fullWidth = 0;
  state.middleFullWidth = 0;
  state.snapPages = 0;
  state.clipmapOriginX = 0;
  state.clipmapOriginY = 0;
  state.clipmapOriginZ = 0;
}

export interface VsmActiveLevelLayerMasks {
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly nearMask: number;
  readonly middleMask: number;
  readonly outerMask: number;
  readonly unionMask: number;
}

export function resolveEffectiveVsmShadowLayerMask(
  light:
    | {
        readonly shadowLayerMask?: number | undefined;
        readonly shadowCascadeLayerMasks?: readonly number[] | undefined;
      }
    | undefined,
  levelIndex = 0,
): number {
  const cascadeMasks = light?.shadowCascadeLayerMasks;
  if (cascadeMasks !== undefined && cascadeMasks.length > 0) {
    const idx = Math.min(Math.max(0, Math.trunc(levelIndex)), cascadeMasks.length - 1);
    return (cascadeMasks[idx] ?? light?.shadowLayerMask ?? 0xffff_ffff) >>> 0;
  }
  return (light?.shadowLayerMask ?? 0xffff_ffff) >>> 0;
}

/**
 * Resolves per-level effective shadow layer masks and their union across active clipmap levels
 * (`[near, outer]` for 2-level or `[near, middle, outer]` for 3-level). Shared by caster
 * admission checks, projection cache keys, and per-level regular/cluster culling.
 */
export function resolveEffectiveVsmActiveLevelMasks(
  light:
    | {
        readonly shadowLayerMask?: number | undefined;
        readonly shadowCascadeLayerMasks?: readonly number[] | undefined;
      }
    | undefined,
  clipmapLevels: VirtualShadowMapClipmapLevelCount,
): VsmActiveLevelLayerMasks {
  const nearMask = resolveEffectiveVsmShadowLayerMask(light, 0);
  if (clipmapLevels === 3) {
    const middleMask = resolveEffectiveVsmShadowLayerMask(light, 1);
    const outerMask = resolveEffectiveVsmShadowLayerMask(light, 2);
    return {
      clipmapLevels: 3,
      nearMask,
      middleMask,
      outerMask,
      unionMask: (nearMask | middleMask | outerMask) >>> 0,
    };
  }
  const outerMask = resolveEffectiveVsmShadowLayerMask(light, 1);
  return {
    clipmapLevels: 2,
    nearMask,
    middleMask: nearMask,
    outerMask,
    unionMask: (nearMask | outerMask) >>> 0,
  };
}

export interface VsmProjectionInput {
  readonly cameraPos: readonly [number, number, number];
  readonly cameraForward: readonly [number, number, number];
  readonly lightDir: readonly [number, number, number] | undefined;
  readonly shadowLayerMask?: number | undefined;
  readonly middleShadowLayerMask?: number | undefined;
  readonly outerShadowLayerMask?: number | undefined;
  readonly clipmapLevels?: VirtualShadowMapClipmapLevelCount | undefined;
  readonly firstLevelExtent?: number | undefined;
  readonly middleLevelExtent?: number | undefined;
  readonly snapPages?: number | undefined;
  readonly maxPhysicalPages?: number;
  readonly shadowDistance?: number | undefined;
}

export interface VsmProjectionResult {
  readonly shadowLayerMask: number;
  readonly middleShadowLayerMask: number;
  readonly outerShadowLayerMask: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly tableEntries: number;
  readonly outerPageRow: number;
  readonly clipmapOrigin: readonly [number, number, number];
  readonly fullWidth: number;
  readonly worldPerTexel: number;
  readonly worldPerPage: number;
  readonly middleFullWidth: number;
  readonly middleWorldPerTexel: number;
  readonly middleWorldPerPage: number;
  readonly middleDeltaPageX: number;
  readonly middleDeltaPageY: number;
  readonly middleLevelResetOnly: boolean;
  readonly outerFullWidth: number;
  readonly depthSpan: number;
  readonly coarseSide: number;
  readonly coarseDeltaX: number;
  readonly coarseDeltaY: number;
  readonly coarseWorldPerTexel: number;
  readonly deltaPageX: number;
  readonly deltaPageY: number;
  /** True when the clipmap origin jumped by at least one near-layer span (or depth budget) in comparable light space, even if the light direction also rotated on the same frame. */
  readonly cameraOriginDiscontinuity: boolean;
  readonly projectionGeneration: number;
  readonly resetReason: VirtualShadowMapInvalidationKind | undefined;
  readonly lightDir: readonly [number, number, number];
  readonly lightCameraPos: readonly [number, number, number];
  readonly lightView: Float32Array;
  readonly lightVp: Float32Array;
  readonly middleLightVp: Float32Array;
  readonly coarseLightVp: Float32Array;
  readonly cullLightVp: Float32Array;
  readonly levels: readonly VsmClipmapLevelDescriptor[];
}

const DEFAULT_RAW_LIGHT_DIR = [-0.5, -1.0, -0.3] as const;

function normalizeScaleInvariantDirection(
  x: number,
  y: number,
  z: number,
): readonly [number, number, number] | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return undefined;
  }
  const maxAbs = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (!(Number.isFinite(maxAbs) && maxAbs > 0)) {
    return undefined;
  }
  const sx = x / maxAbs;
  const sy = y / maxAbs;
  const sz = z / maxAbs;
  const unitLen = Math.hypot(sx, sy, sz);
  const rawLen = maxAbs * unitLen;
  if (!(Number.isFinite(rawLen) && rawLen > 1e-6 && Number.isFinite(unitLen) && unitLen > 0)) {
    return undefined;
  }
  return [sx / unitLen + 0, sy / unitLen + 0, sz / unitLen + 0];
}

export const VSM_DEFAULT_NORMALIZED_LIGHT_DIR: readonly [number, number, number] =
  normalizeScaleInvariantDirection(
    DEFAULT_RAW_LIGHT_DIR[0],
    DEFAULT_RAW_LIGHT_DIR[1],
    DEFAULT_RAW_LIGHT_DIR[2],
  ) ?? [0, -1, 0];

/**
 * Normalizes a directional light vector once for VSM projection matrices, orthonormal light basis,
 * directional cache-key comparison, and GPU uniforms. Cancels common positive scale by dividing by
 * `max(|x|, |y|, |z|)` prior to Euclidean normalization so collinear scaled vectors produce
 * bit-identical Float64 direction keys without introducing any angular tolerance or snapping.
 */
export function normalizeVsmLightDirection(
  raw: readonly [number, number, number] | undefined,
): readonly [number, number, number] {
  if (raw === undefined) return VSM_DEFAULT_NORMALIZED_LIGHT_DIR;
  return (
    normalizeScaleInvariantDirection(raw[0], raw[1], raw[2]) ?? VSM_DEFAULT_NORMALIZED_LIGHT_DIR
  );
}

function normalizeVec3(
  v: readonly [number, number, number],
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  const x = v[0];
  const y = v[1];
  const z = v[2];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return fallback;
  const len = Math.hypot(x, y, z);
  if (!(Number.isFinite(len) && len > 1e-6)) return fallback;
  return [x / len + 0, y / len + 0, z / len + 0];
}

function sanitizeFiniteVec3(
  v: readonly [number, number, number],
): readonly [number, number, number] {
  if (Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2])) return v;
  return [0, 0, 0];
}

function resolveLightUpAxis(dy: number): readonly [number, number, number] {
  return Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
}

function resolveCoarsePageShift(
  delta: number,
  coarseSide: number,
  resetReason: VirtualShadowMapInvalidationKind | undefined,
): number {
  if (resetReason !== undefined || delta === 0) return 0;
  return coarseSide < 4 ? coarseSide : delta;
}

function evaluateProjectionResetReason(args: {
  readonly state: VsmRetainedProjectionState;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly shadowLayerMask: number;
  readonly outerShadowLayerMask: number;
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
  readonly fullWidth: number;
  readonly snapPages: number;
  readonly coarseSide: number;
  readonly coarseStep: number;
  readonly curCenterZ: number;
  readonly maxHalfDim: number;
}): VirtualShadowMapInvalidationKind | undefined {
  const { state } = args;
  if (!state.initialized) return 'cold-start';
  if (
    state.clipmapLevels !== args.clipmapLevels ||
    state.shadowLayerMask !== args.shadowLayerMask ||
    state.outerShadowLayerMask !== args.outerShadowLayerMask ||
    Math.abs(state.fullWidth - args.fullWidth) > 1e-6 ||
    state.snapPages !== args.snapPages ||
    state.coarseSide !== args.coarseSide ||
    Math.abs(state.coarseStep - args.coarseStep) > 1e-6
  ) {
    return 'config-changed';
  }
  if (args.dx !== state.lightDirX || args.dy !== state.lightDirY || args.dz !== state.lightDirZ) {
    return 'light-direction-changed';
  }
  if (
    Math.abs(args.curCenterZ - state.cachedCenterZ) + args.maxHalfDim >
    0.9 * state.cachedViewRadiusZ
  ) {
    return 'depth-range-shift';
  }
  return undefined;
}

function resolveProjectionExtent(rawExtent: number | undefined): number {
  if (rawExtent === undefined || !Number.isFinite(rawExtent)) return VSM_DEFAULT_FIRST_LEVEL_EXTENT;
  return Math.max(VSM_MIN_FIRST_LEVEL_EXTENT, Math.min(VSM_MAX_FIRST_LEVEL_EXTENT, rawExtent));
}

function resolveMiddleExtent(rawMiddle: number | undefined, firstExtent: number): number {
  const fallback = Math.min(
    VSM_MAX_FIRST_LEVEL_EXTENT,
    firstExtent * VSM_DEFAULT_MIDDLE_LEVEL_SCALE,
  );
  if (rawMiddle === undefined || !Number.isFinite(rawMiddle)) return fallback;
  return Math.max(firstExtent, Math.min(VSM_MAX_FIRST_LEVEL_EXTENT, rawMiddle));
}

function resolveProjectionSnapPages(rawSnap: number | undefined): number {
  if (rawSnap === undefined || !Number.isFinite(rawSnap)) return VSM_DEFAULT_SNAP_PAGES;
  return Math.max(1, Math.min(VSM_MAX_SNAP_PAGES, Math.trunc(rawSnap)));
}

function snapFineGridBounds(
  lx: number,
  ly: number,
  worldPerPage: number,
  snapPages: number,
): {
  readonly snappedCenterX: number;
  readonly snappedCenterY: number;
  readonly minPageX: number;
  readonly maxPageX: number;
  readonly minPageY: number;
  readonly maxPageY: number;
} {
  const halfPages = VSM_PAGE_TABLE_DIM / 2;
  const snappedCenterPageX = Math.round(lx / (worldPerPage * snapPages)) * snapPages;
  const snappedCenterPageY = Math.round(ly / (worldPerPage * snapPages)) * snapPages;
  return {
    snappedCenterX: snappedCenterPageX * worldPerPage,
    snappedCenterY: snappedCenterPageY * worldPerPage,
    minPageX: snappedCenterPageX - halfPages,
    maxPageX: snappedCenterPageX + halfPages,
    minPageY: snappedCenterPageY - halfPages,
    maxPageY: snappedCenterPageY + halfPages,
  };
}

/**
 * Computes multi-level (`2`-level `[near, outer]` or `3`-level `[near, middle, outer]`) directional
 * light orthographic Reverse-Z `[1, 0]` clipmap projections. Page marking and shadow projection
 * share identical per-level origins, world spans, page-table row offsets, integer-page scroll deltas,
 * and depth transforms.
 */
function transformAnchorByLightView(
  lv: Float32Array,
  ax: number,
  ay: number,
  az: number,
): readonly [number, number, number] {
  return [
    (lv[0] ?? 1) * ax + (lv[4] ?? 0) * ay + (lv[8] ?? 0) * az,
    (lv[1] ?? 0) * ax + (lv[5] ?? 1) * ay + (lv[9] ?? 0) * az,
    (lv[2] ?? 0) * ax + (lv[6] ?? 0) * ay + (lv[10] ?? 1) * az,
  ];
}

function computeCoarseGridMetrics(
  maxPhysicalPages: number | undefined,
  shadowDistance: number | undefined,
  fullWidth: number,
  maxFineWidth: number,
  snapPages: number,
  worldPerPage: number,
): {
  readonly coarseSide: number;
  readonly distance: number;
  readonly coarseWidth: number;
  readonly coarseStep: number;
  readonly unit: number;
} {
  const coarseSide = Math.min(
    VSM_COARSE_DIM,
    2 ** Math.floor(Math.log2(Math.max(1, maxPhysicalPages ?? 1024)) / 2),
  );
  const maxFineWorldPerPage = maxFineWidth / VSM_PAGE_TABLE_DIM;
  const distance = Number.isFinite(shadowDistance) ? (shadowDistance ?? fullWidth) : fullWidth;
  const snapMargin =
    coarseSide < 4
      ? maxFineWidth + (snapPages + 1) * maxFineWorldPerPage
      : ((maxFineWidth + snapPages * maxFineWorldPerPage) * coarseSide) / (coarseSide - 1);
  const coarseWidth = Math.max(snapMargin, 2.5 * distance);
  const coarseStep = coarseWidth / coarseSide;
  const unit = coarseSide < 4 ? worldPerPage : coarseStep;
  return { coarseSide, distance, coarseWidth, coarseStep, unit };
}

export function computeNearLayerVsmProjection(
  input: VsmProjectionInput,
  state: VsmRetainedProjectionState,
): VsmProjectionResult {
  const shadowLayerMask = (input.shadowLayerMask ?? 0xffff_ffff) >>> 0;
  const middleShadowLayerMask = (input.middleShadowLayerMask ?? shadowLayerMask) >>> 0;
  const outerShadowLayerMask = (input.outerShadowLayerMask ?? shadowLayerMask) >>> 0;
  const clipmapLevels: VirtualShadowMapClipmapLevelCount = input.clipmapLevels === 3 ? 3 : 2;
  const hasMiddle = clipmapLevels === 3;
  const lightDir = normalizeVsmLightDirection(input.lightDir);
  const [dx, dy, dz] = lightDir;
  const fullWidth = resolveProjectionExtent(input.firstLevelExtent);
  const middleFullWidth = hasMiddle
    ? resolveMiddleExtent(input.middleLevelExtent, fullWidth)
    : fullWidth;
  const snapPages = resolveProjectionSnapPages(input.snapPages);

  const worldPerPage = fullWidth / VSM_PAGE_TABLE_DIM;
  const worldPerTexel = fullWidth / VSM_VIRTUAL_RESOLUTION;
  const middleWorldPerPage = middleFullWidth / VSM_PAGE_TABLE_DIM;
  const middleWorldPerTexel = middleFullWidth / VSM_VIRTUAL_RESOLUTION;
  const levelRadius = 0.5 * fullWidth;

  kernelMat4LookAt([0, 0, 0], lightDir, resolveLightUpAxis(dy), state.lightView);
  const lv = state.lightView;

  const camPos = sanitizeFiniteVec3(input.cameraPos);
  const [fx, fy, fz] = normalizeVec3(input.cameraForward, [0, 0, -1]);
  const lead = Math.min(levelRadius * 0.25, 4.0);
  const clipmapOrigin: readonly [number, number, number] = [
    camPos[0] + fx * lead,
    camPos[1] + fy * lead,
    camPos[2] + fz * lead,
  ];
  const [lx, ly, lz] = transformAnchorByLightView(
    lv,
    clipmapOrigin[0],
    clipmapOrigin[1],
    clipmapOrigin[2],
  );

  const nearGrid = snapFineGridBounds(lx, ly, worldPerPage, snapPages);
  const middleGrid = snapFineGridBounds(lx, ly, middleWorldPerPage, snapPages);
  const maxFineWidth = hasMiddle ? Math.max(fullWidth, middleFullWidth) : fullWidth;
  const { coarseSide, distance, coarseWidth, coarseStep, unit } = computeCoarseGridMetrics(
    input.maxPhysicalPages,
    input.shadowDistance,
    fullWidth,
    maxFineWidth,
    snapPages,
    worldPerPage,
  );
  const coarseX = Math.round(lx / unit);
  const coarseY = Math.round(ly / unit);

  const maxHalfDim = Math.max(0.5 * maxFineWidth, coarseWidth * 0.5);
  let cameraOriginDiscontinuity = false;
  if (state.initialized) {
    const odx = clipmapOrigin[0] - state.clipmapOriginX;
    const ody = clipmapOrigin[1] - state.clipmapOriginY;
    const odz = clipmapOrigin[2] - state.clipmapOriginZ;
    const [dlx, dly, dlz] = transformAnchorByLightView(lv, odx, ody, odz);
    const depthJumpBudget = Math.max(fullWidth, 0.9 * state.cachedViewRadiusZ - maxHalfDim);
    cameraOriginDiscontinuity =
      Math.abs(dlx) >= fullWidth ||
      Math.abs(dly) >= fullWidth ||
      (state.cachedViewRadiusZ > 0 && Math.abs(dlz) >= depthJumpBudget);
  }

  const resetReason = evaluateProjectionResetReason({
    state,
    clipmapLevels,
    shadowLayerMask,
    outerShadowLayerMask,
    dx,
    dy,
    dz,
    fullWidth,
    snapPages,
    coarseSide,
    coarseStep,
    curCenterZ: lz,
    maxHalfDim,
  });

  const middleLevelResetOnly =
    resetReason === undefined &&
    hasMiddle &&
    (Math.abs(state.middleFullWidth - middleFullWidth) > 1e-6 ||
      state.middleShadowLayerMask !== middleShadowLayerMask);

  let deltaPageX = 0;
  let deltaPageY = 0;
  let middleDeltaPageX = 0;
  let middleDeltaPageY = 0;
  if (resetReason !== undefined) {
    state.initialized = true;
    state.projectionGeneration = (state.projectionGeneration + 1) >>> 0;
    state.clipmapLevels = clipmapLevels;
    state.shadowLayerMask = shadowLayerMask;
    state.middleShadowLayerMask = middleShadowLayerMask;
    state.outerShadowLayerMask = outerShadowLayerMask;
    state.lightDirX = dx;
    state.lightDirY = dy;
    state.lightDirZ = dz;
    state.fullWidth = fullWidth;
    state.middleFullWidth = middleFullWidth;
    state.middleShadowLayerMask = middleShadowLayerMask;
    state.snapPages = snapPages;
    const shadowDist = Math.max(maxFineWidth, distance);
    state.cachedCenterZ = Math.round(lz / worldPerPage) * worldPerPage;
    state.cachedViewRadiusZ = Math.max(maxFineWidth * 2.5, shadowDist * 2.0, 64.0);
  } else {
    deltaPageX = state.minPageX - nearGrid.minPageX;
    deltaPageY = nearGrid.maxPageY - state.maxPageY;
    if (hasMiddle) {
      if (middleLevelResetOnly) {
        state.middleFullWidth = middleFullWidth;
        state.middleShadowLayerMask = middleShadowLayerMask;
      } else {
        middleDeltaPageX = state.middleMinPageX - middleGrid.minPageX;
        middleDeltaPageY = middleGrid.maxPageY - state.middleMaxPageY;
      }
    }
  }
  state.minPageX = nearGrid.minPageX;
  state.maxPageY = nearGrid.maxPageY;
  state.middleMinPageX = middleGrid.minPageX;
  state.middleMaxPageY = middleGrid.maxPageY;
  state.clipmapOriginX = clipmapOrigin[0];
  state.clipmapOriginY = clipmapOrigin[1];
  state.clipmapOriginZ = clipmapOrigin[2];

  const minZ = state.cachedCenterZ - state.cachedViewRadiusZ;
  const nearZ = state.cachedCenterZ + state.cachedViewRadiusZ;
  const depthSpan = Math.max(1e-5, nearZ - minZ);

  kernelMat4OrthoReverseZ(
    nearGrid.minPageX * worldPerPage,
    nearGrid.maxPageX * worldPerPage,
    nearGrid.minPageY * worldPerPage,
    nearGrid.maxPageY * worldPerPage,
    -nearZ,
    -minZ,
    state.ortho,
  );
  kernelMat4Multiply(state.ortho, lv, state.lightVp);

  if (hasMiddle) {
    kernelMat4OrthoReverseZ(
      middleGrid.minPageX * middleWorldPerPage,
      middleGrid.maxPageX * middleWorldPerPage,
      middleGrid.minPageY * middleWorldPerPage,
      middleGrid.maxPageY * middleWorldPerPage,
      -nearZ,
      -minZ,
      state.ortho,
    );
    kernelMat4Multiply(state.ortho, lv, state.middleLightVp);
  } else {
    state.middleLightVp.set(state.lightVp);
  }

  const coarseDeltaX = resolveCoarsePageShift(state.coarseX - coarseX, coarseSide, resetReason);
  const coarseDeltaY = resolveCoarsePageShift(coarseY - state.coarseY, coarseSide, resetReason);
  state.coarseX = coarseX;
  state.coarseY = coarseY;
  state.coarseSide = coarseSide;
  state.coarseStep = coarseStep;
  const cx = coarseX * unit;
  const cy = coarseY * unit;
  const r = coarseWidth * 0.5;
  kernelMat4OrthoReverseZ(cx - r, cx + r, cy - r, cy + r, -nearZ, -minZ, state.ortho);
  kernelMat4Multiply(state.ortho, lv, state.coarseLightVp);

  const upstreamPad = Math.max(1e5, state.cachedViewRadiusZ * 500);
  kernelMat4OrthoReverseZ(
    cx - r,
    cx + r,
    cy - r,
    cy + r,
    -(nearZ + upstreamPad),
    -minZ,
    state.ortho,
  );
  kernelMat4Multiply(state.ortho, lv, state.cullLightVp);

  const lightCameraPos: readonly [number, number, number] = [
    clipmapOrigin[0] - dx * state.cachedViewRadiusZ,
    clipmapOrigin[1] - dy * state.cachedViewRadiusZ,
    clipmapOrigin[2] - dz * state.cachedViewRadiusZ,
  ];
  const outerPageRow = computeVsmOuterPageRow(clipmapLevels);
  const tableEntries = computeVsmTableEntries(clipmapLevels);
  const coarseWorldPerTexel = coarseStep / VSM_PAGE_SIZE;

  const nearDesc: VsmClipmapLevelDescriptor = {
    level: 'near',
    levelIndex: 0,
    fullWidth,
    worldPerPage,
    worldPerTexel,
    pageDim: VSM_PAGE_TABLE_DIM,
    pageTableRowOffset: 0,
    pageTableEntryOffset: 0,
    deltaPageX,
    deltaPageY,
    depthSpan,
    snappedCenterLightXY: [nearGrid.snappedCenterX, nearGrid.snappedCenterY],
    lightVp: state.lightVp,
  };
  const outerDesc: VsmClipmapLevelDescriptor = {
    level: 'outer',
    levelIndex: 2,
    fullWidth: coarseWidth,
    worldPerPage: coarseStep,
    worldPerTexel: coarseWorldPerTexel,
    pageDim: coarseSide,
    pageTableRowOffset: outerPageRow,
    pageTableEntryOffset: outerPageRow * VSM_PAGE_TABLE_DIM,
    deltaPageX: coarseDeltaX,
    deltaPageY: coarseDeltaY,
    depthSpan,
    snappedCenterLightXY: [cx, cy],
    lightVp: state.coarseLightVp,
  };
  const levels: readonly VsmClipmapLevelDescriptor[] = hasMiddle
    ? [
        nearDesc,
        {
          level: 'middle',
          levelIndex: 1,
          fullWidth: middleFullWidth,
          worldPerPage: middleWorldPerPage,
          worldPerTexel: middleWorldPerTexel,
          pageDim: VSM_PAGE_TABLE_DIM,
          pageTableRowOffset: VSM_PAGE_TABLE_DIM,
          pageTableEntryOffset: VSM_PAGE_TABLE_COUNT,
          deltaPageX: middleDeltaPageX,
          deltaPageY: middleDeltaPageY,
          depthSpan,
          snappedCenterLightXY: [middleGrid.snappedCenterX, middleGrid.snappedCenterY],
          lightVp: state.middleLightVp,
        },
        outerDesc,
      ]
    : [nearDesc, outerDesc];

  return {
    shadowLayerMask,
    middleShadowLayerMask,
    outerShadowLayerMask,
    clipmapLevels,
    tableEntries,
    outerPageRow,
    clipmapOrigin,
    fullWidth,
    worldPerTexel,
    worldPerPage,
    middleFullWidth,
    middleWorldPerTexel,
    middleWorldPerPage,
    middleDeltaPageX,
    middleDeltaPageY,
    middleLevelResetOnly,
    outerFullWidth: coarseWidth,
    depthSpan,
    deltaPageX,
    deltaPageY,
    cameraOriginDiscontinuity,
    projectionGeneration: state.projectionGeneration,
    resetReason,
    lightDir,
    lightCameraPos,
    lightView: state.lightView,
    lightVp: state.lightVp,
    middleLightVp: state.middleLightVp,
    coarseLightVp: state.coarseLightVp,
    coarseSide,
    coarseDeltaX,
    coarseDeltaY,
    coarseWorldPerTexel,
    cullLightVp: state.cullLightVp,
    levels,
  };
}

export const computeClipmapVsmProjection = computeNearLayerVsmProjection;

// ============================================================================
// Shared Open Level-Selection Policy Evaluation (CPU + WGSL Identical Formula)
// ============================================================================

export interface ResolvedVsmLevelSelectionPlan {
  readonly nearMaxDistance: number;
  readonly middleMaxDistance: number;
  readonly baseLodBias: number;
  readonly dynamicLodBias: number;
  readonly effectiveLodBias: number;
  readonly selectionOrigin: readonly [number, number, number];
  readonly distanceMetric: VirtualShadowMapDistanceMetric;
  readonly clipToNearLightVp?: boolean | undefined;
  readonly filterMarginTexels?: number | undefined;
  readonly nearValidHalfExtent?: number | undefined;
}

const VSM_UNBOUNDED_SELECTION_DISTANCE = 1e9;

function sanitizePositiveDistance(v: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(VSM_UNBOUNDED_SELECTION_DISTANCE, v));
}

function computeSafeLevelRadius(fullWidth: number, snapPages: number): number {
  const worldPerPage = fullWidth / VSM_PAGE_TABLE_DIM;
  const worldPerTexel = fullWidth / VSM_VIRTUAL_RESOLUTION;
  return Math.max(
    worldPerPage,
    0.5 * fullWidth - 0.5 * snapPages * worldPerPage - 4.0 * worldPerTexel,
  );
}

function sanitizeFilterMarginTexels(raw: number | undefined): number {
  return raw !== undefined && Number.isFinite(raw) ? Math.max(0, raw) : 2.5;
}

function computeNearLevelMarginRadii(
  firstLevelExtent: number,
  snapPages: number,
  filterMarginTexels: number | undefined,
) {
  const rawFilterMargin = sanitizeFilterMarginTexels(filterMarginTexels);
  const effectiveMarginTexels = Math.max(rawFilterMargin + 1.5, 2.5);
  const worldPerPage = firstLevelExtent / VSM_PAGE_TABLE_DIM;
  const worldPerTexel = firstLevelExtent / VSM_VIRTUAL_RESOLUTION;
  const halfSnapWorld = 0.5 * resolveProjectionSnapPages(snapPages) * worldPerPage;
  const nearValidHalfExtent = Math.max(
    worldPerPage,
    0.5 * firstLevelExtent - effectiveMarginTexels * worldPerTexel,
  );
  return {
    rawFilterMargin,
    nearValidHalfExtent,
    nearSafe: Math.max(worldPerPage, nearValidHalfExtent - halfSnapWorld),
    nearCoverRadius: nearValidHalfExtent + halfSnapWorld,
  };
}

function resolveTwoLevelSelectionPlan(args: {
  readonly firstLevelExtent: number;
  readonly clipmapOrigin: readonly [number, number, number];
  readonly decl:
    | Exclude<VirtualShadowMapLevelSelectionPolicy, (...a: never[]) => unknown>
    | undefined;
  readonly metric: VirtualShadowMapDistanceMetric;
  readonly margins: ReturnType<typeof computeNearLevelMarginRadii>;
  readonly baseLodBias: number;
  readonly dynBias: number;
  readonly effectiveLodBias: number;
  readonly biasScale: number;
  readonly dynamicBudgetEnabled: boolean;
}): ResolvedVsmLevelSelectionPlan {
  const { margins, decl } = args;
  if (decl?.nearRadiusRatio !== undefined) {
    const nearBase =
      Math.min(margins.nearSafe, Math.max(0, decl.nearRadiusRatio * args.firstLevelExtent)) *
      args.biasScale;
    return {
      nearMaxDistance: nearBase,
      middleMaxDistance: nearBase,
      baseLodBias: args.baseLodBias,
      dynamicLodBias: args.dynBias,
      effectiveLodBias: args.effectiveLodBias,
      selectionOrigin: args.clipmapOrigin,
      distanceMetric: args.metric,
      clipToNearLightVp: false,
      filterMarginTexels: margins.rawFilterMargin,
      nearValidHalfExtent: margins.nearValidHalfExtent,
    };
  }
  const useDefaultContinuousDynamicTwoLevel =
    args.dynamicBudgetEnabled && decl?.distanceMetric === undefined && args.baseLodBias <= 0;
  if (useDefaultContinuousDynamicTwoLevel) {
    const nearBase = margins.nearCoverRadius * args.biasScale;
    return {
      nearMaxDistance: nearBase,
      middleMaxDistance: nearBase,
      baseLodBias: args.baseLodBias,
      dynamicLodBias: args.dynBias,
      effectiveLodBias: args.effectiveLodBias,
      selectionOrigin: args.clipmapOrigin,
      distanceMetric: 'light-xy-chebyshev',
      clipToNearLightVp: true,
      filterMarginTexels: margins.rawFilterMargin,
      nearValidHalfExtent: margins.nearValidHalfExtent,
    };
  }
  if (args.effectiveLodBias <= 0) {
    return {
      nearMaxDistance: VSM_UNBOUNDED_SELECTION_DISTANCE,
      middleMaxDistance: VSM_UNBOUNDED_SELECTION_DISTANCE,
      baseLodBias: args.baseLodBias,
      dynamicLodBias: args.dynBias,
      effectiveLodBias: args.effectiveLodBias,
      selectionOrigin: args.clipmapOrigin,
      distanceMetric: args.metric,
      clipToNearLightVp: false,
      filterMarginTexels: margins.rawFilterMargin,
      nearValidHalfExtent: margins.nearValidHalfExtent,
    };
  }
  const nearBase =
    Math.min(margins.nearSafe, VSM_DEFAULT_MIDDLE_SELECTION_RADIUS_RATIO * args.firstLevelExtent) *
    args.biasScale;
  return {
    nearMaxDistance: nearBase,
    middleMaxDistance: nearBase,
    baseLodBias: args.baseLodBias,
    dynamicLodBias: args.dynBias,
    effectiveLodBias: args.effectiveLodBias,
    selectionOrigin: args.clipmapOrigin,
    distanceMetric: args.metric,
    clipToNearLightVp: false,
    filterMarginTexels: margins.rawFilterMargin,
    nearValidHalfExtent: margins.nearValidHalfExtent,
  };
}

export function resolveVirtualShadowMapLevelSelection(input: {
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly firstLevelExtent: number;
  readonly middleLevelExtent: number;
  readonly outerLevelExtent: number;
  readonly snapPages: number;
  readonly shadowDistance: number;
  readonly cameraPosition: readonly [number, number, number];
  readonly cameraForward: readonly [number, number, number];
  readonly clipmapOrigin: readonly [number, number, number];
  readonly policy?: VirtualShadowMapLevelSelectionPolicy | undefined;
  readonly dynamicLodBias?: number | undefined;
  readonly dynamicBudgetEnabled?: boolean | undefined;
  readonly filterMarginTexels?: number | undefined;
}): ResolvedVsmLevelSelectionPlan {
  const dynBias =
    input.dynamicLodBias !== undefined && Number.isFinite(input.dynamicLodBias)
      ? Math.max(0, input.dynamicLodBias)
      : 0;
  const decl =
    input.policy !== undefined && typeof input.policy === 'object' ? input.policy : undefined;
  const baseLodBias =
    decl?.resolutionLodBias !== undefined && Number.isFinite(decl.resolutionLodBias)
      ? Math.max(0, decl.resolutionLodBias)
      : 0;
  const effectiveLodBias = baseLodBias + dynBias;
  const ctx: VirtualShadowMapLevelSelectionContext = {
    clipmapLevels: input.clipmapLevels,
    firstLevelExtent: input.firstLevelExtent,
    middleLevelExtent: input.middleLevelExtent,
    outerLevelExtent: input.outerLevelExtent,
    shadowDistance: input.shadowDistance,
    cameraPosition: input.cameraPosition,
    cameraForward: input.cameraForward,
    clipmapOrigin: input.clipmapOrigin,
    baseLodBias,
    dynamicLodBias: dynBias,
    effectiveLodBias,
  };

  if (typeof input.policy === 'function') {
    const custom = input.policy(ctx);
    const nearDist = sanitizePositiveDistance(custom.nearMaxDistance, 0);
    const midDist = Math.max(
      nearDist,
      sanitizePositiveDistance(custom.middleMaxDistance, nearDist),
    );
    const orig = custom.selectionOrigin
      ? sanitizeFiniteVec3(custom.selectionOrigin)
      : input.clipmapOrigin;
    const metric: VirtualShadowMapDistanceMetric =
      custom.distanceMetric === 'light-xy-chebyshev' ? 'light-xy-chebyshev' : 'radial-3d';
    return {
      nearMaxDistance: nearDist,
      middleMaxDistance: input.clipmapLevels === 3 ? midDist : nearDist,
      baseLodBias,
      dynamicLodBias: dynBias,
      effectiveLodBias,
      selectionOrigin: orig,
      distanceMetric: metric,
    };
  }

  const margins = computeNearLevelMarginRadii(
    input.firstLevelExtent,
    input.snapPages,
    input.filterMarginTexels,
  );
  const metric: VirtualShadowMapDistanceMetric =
    decl?.distanceMetric === 'light-xy-chebyshev' ? 'light-xy-chebyshev' : 'radial-3d';
  const nearSafe = margins.nearSafe;
  const biasScale = 2 ** -effectiveLodBias;

  if (input.clipmapLevels === 2) {
    return resolveTwoLevelSelectionPlan({
      firstLevelExtent: input.firstLevelExtent,
      clipmapOrigin: input.clipmapOrigin,
      decl,
      metric,
      margins,
      baseLodBias,
      dynBias,
      effectiveLodBias,
      biasScale,
      dynamicBudgetEnabled: input.dynamicBudgetEnabled === true,
    });
  }

  const middleSafe = computeSafeLevelRadius(input.middleLevelExtent, input.snapPages);
  const nearRatio =
    decl?.nearRadiusRatio !== undefined && Number.isFinite(decl.nearRadiusRatio)
      ? Math.max(0, decl.nearRadiusRatio)
      : VSM_DEFAULT_NEAR_SELECTION_RADIUS_RATIO;
  const middleRatio =
    decl?.middleRadiusRatio !== undefined && Number.isFinite(decl.middleRadiusRatio)
      ? Math.max(0, decl.middleRadiusRatio)
      : VSM_DEFAULT_MIDDLE_SELECTION_RADIUS_RATIO;

  const nearMaxDistance = Math.min(nearSafe, input.firstLevelExtent * nearRatio) * biasScale;
  const middleMaxDistance = Math.max(
    nearMaxDistance,
    Math.min(middleSafe, input.middleLevelExtent * middleRatio) * biasScale,
  );
  return {
    nearMaxDistance,
    middleMaxDistance,
    baseLodBias,
    dynamicLodBias: dynBias,
    effectiveLodBias,
    selectionOrigin: input.clipmapOrigin,
    distanceMetric: metric,
  };
}

export function computeVirtualShadowMapReceiverDistance(
  receiverWorldPos: readonly [number, number, number],
  selectionOrigin: readonly [number, number, number],
  metric: VirtualShadowMapDistanceMetric,
  lightView?: ArrayLike<number> | undefined,
): number {
  const dx = receiverWorldPos[0] - selectionOrigin[0];
  const dy = receiverWorldPos[1] - selectionOrigin[1];
  const dz = receiverWorldPos[2] - selectionOrigin[2];
  if (metric === 'light-xy-chebyshev' && lightView !== undefined) {
    const lx = (lightView[0] ?? 1) * dx + (lightView[4] ?? 0) * dy + (lightView[8] ?? 0) * dz;
    const ly = (lightView[1] ?? 0) * dx + (lightView[5] ?? 1) * dy + (lightView[9] ?? 0) * dz;
    return Math.max(Math.abs(lx), Math.abs(ly));
  }
  return Math.hypot(dx, dy, dz);
}

function matRowDot4(m: ArrayLike<number>, row: number, x: number, y: number, z: number): number {
  return (
    Number(m[row] || 0) * x +
    Number(m[row + 4] || 0) * y +
    Number(m[row + 8] || 0) * z +
    Number(m[row + 12] || 0)
  );
}

function isReceiverInsideNearLightVp(
  receiverWorldPos: readonly [number, number, number],
  nearLightVp: ArrayLike<number>,
  filterMarginTexels: number | undefined,
): boolean {
  if (nearLightVp.length < 16) return true;
  const [x, y, z] = receiverWorldPos;
  const cw = Math.max(1e-5, matRowDot4(nearLightVp, 3, x, y, z));
  const uvX = (matRowDot4(nearLightVp, 0, x, y, z) / cw) * 0.5 + 0.5;
  const uvY = 0.5 - (matRowDot4(nearLightVp, 1, x, y, z) / cw) * 0.5;
  const ndcZ = matRowDot4(nearLightVp, 2, x, y, z) / cw;
  const marginUv =
    Math.max(sanitizeFilterMarginTexels(filterMarginTexels) + 1.5, 2.5) / VSM_VIRTUAL_RESOLUTION;
  const inUv = uvX >= marginUv && uvX <= 1.0 - marginUv && uvY >= marginUv && uvY <= 1.0 - marginUv;
  return inUv && ndcZ >= 0.0 && ndcZ <= 1.0;
}

export function selectVirtualShadowMapClipmapLevel(
  receiverWorldPos: readonly [number, number, number],
  plan: Pick<
    ResolvedVsmLevelSelectionPlan,
    | 'nearMaxDistance'
    | 'middleMaxDistance'
    | 'selectionOrigin'
    | 'distanceMetric'
    | 'clipToNearLightVp'
    | 'filterMarginTexels'
  >,
  clipmapLevels: VirtualShadowMapClipmapLevelCount,
  lightView?: ArrayLike<number> | undefined,
  nearLightVp?: ArrayLike<number> | undefined,
): VirtualShadowMapLevelId {
  if (
    plan.clipToNearLightVp === true &&
    nearLightVp !== undefined &&
    !isReceiverInsideNearLightVp(receiverWorldPos, nearLightVp, plan.filterMarginTexels)
  ) {
    return clipmapLevels === 3 ? 'middle' : 'outer';
  }
  const dist = computeVirtualShadowMapReceiverDistance(
    receiverWorldPos,
    plan.selectionOrigin,
    plan.distanceMetric,
    lightView,
  );
  if (dist <= plan.nearMaxDistance) return 'near';
  if (clipmapLevels === 3 && dist <= plan.middleMaxDistance) return 'middle';
  return 'outer';
}

export interface VsmPageRect {
  readonly minPageX: number;
  readonly minPageY: number;
  readonly maxPageX: number;
  readonly maxPageY: number;
  /** True when this invalidation came from a static shadow caster (invalidates both static & dynamic slices). */
  readonly isStatic?: boolean | undefined;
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
// CPU Reference Oracles for 1D Cross-Page Probe & Multi-Level Clipmap Allocator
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

function buildInvalidPageMask(rects: readonly VsmPageRect[] | undefined, size: number): Uint8Array {
  const mask = new Uint8Array(size);
  if (rects === undefined) return mask;
  for (const r of rects) {
    for (let y = r.minPageY; y <= r.maxPageY; y++) {
      for (let x = r.minPageX; x <= r.maxPageX; x++) {
        const idx = y * VSM_PAGE_TABLE_DIM + x;
        if (idx >= 0 && idx < size) mask[idx] = 1;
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
      buildInvalidPageMask(input.invalidatedRects, VSM_PAGE_TABLE_COUNT),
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

export interface VsmMultiLevelFootprintSample {
  readonly wantedLevel: VirtualShadowMapLevelId;
  readonly sampledLevel: VirtualShadowMapLevelId | null;
  readonly crossLevelReason: VirtualShadowMapCrossLevelReason;
}

/**
 * Evaluates single-level PCF footprint resolution across `[near, middle?, outer]` against a
 * unified `pageTable`, verifying that write/read mappings never mix taps across levels and
 * precisely classifying cross-level fallback reasons.
 */
function evaluateSingleCandidateFootprint(
  lvl: VirtualShadowMapLevelId,
  fp:
    | {
        readonly inBounds: boolean;
        readonly centerPage: readonly [number, number];
        readonly tapPages: readonly (readonly [number, number])[];
      }
    | undefined,
  side: number,
  row: number,
  pageTable: Uint32Array,
): 'ok' | VirtualShadowMapCrossLevelReason {
  if (!fp?.inBounds) {
    return lvl === 'outer' ? 'outside-clipmap' : 'out-of-bounds';
  }
  const [cx, cy] = fp.centerPage;
  if (cx < 0 || cx >= side || cy < 0 || cy >= side) return 'out-of-bounds';
  if ((pageTable[(row + cy) * VSM_PAGE_TABLE_DIM + cx] ?? 0) === 0) {
    return 'center-page-missing';
  }
  for (const [tx, ty] of fp.tapPages) {
    if (tx < 0 || tx >= side || ty < 0 || ty >= side) return 'filter-neighbor-incomplete';
    if ((pageTable[(row + ty) * VSM_PAGE_TABLE_DIM + tx] ?? 0) === 0) {
      return 'filter-neighbor-incomplete';
    }
  }
  return 'ok';
}

export function resolveVsmSingleLevelFootprint(input: {
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly coarseSide: number;
  readonly wantedLevel: VirtualShadowMapLevelId;
  readonly pageTable: Uint32Array;
  readonly footprintsByLevel: Readonly<
    Record<
      VirtualShadowMapLevelId,
      | {
          readonly inBounds: boolean;
          readonly centerPage: readonly [number, number];
          readonly tapPages: readonly (readonly [number, number])[];
        }
      | undefined
    >
  >;
}): VsmMultiLevelFootprintSample {
  const outerRow = computeVsmOuterPageRow(input.clipmapLevels);
  const candidates: readonly VirtualShadowMapLevelId[] =
    input.clipmapLevels === 3 ? ['near', 'middle', 'outer'] : ['near', 'outer'];
  const startIdx = Math.max(0, candidates.indexOf(input.wantedLevel));
  let firstFailReason: VirtualShadowMapCrossLevelReason | undefined;

  for (let i = startIdx; i < candidates.length; i++) {
    const lvl = candidates[i] as VirtualShadowMapLevelId;
    const side = lvl === 'outer' ? input.coarseSide : VSM_PAGE_TABLE_DIM;
    const row = lvl === 'near' ? 0 : lvl === 'middle' ? VSM_PAGE_TABLE_DIM : outerRow;
    const status = evaluateSingleCandidateFootprint(
      lvl,
      input.footprintsByLevel[lvl],
      side,
      row,
      input.pageTable,
    );
    if (status === 'ok') {
      return {
        wantedLevel: input.wantedLevel,
        sampledLevel: lvl,
        crossLevelReason:
          i === startIdx ? 'exact-wanted' : (firstFailReason ?? 'center-page-missing'),
      };
    }
    if (status === 'outside-clipmap') {
      return {
        wantedLevel: input.wantedLevel,
        sampledLevel: null,
        crossLevelReason: 'outside-clipmap',
      };
    }
    if (firstFailReason === undefined) firstFailReason = status;
  }

  return {
    wantedLevel: input.wantedLevel,
    sampledLevel: null,
    crossLevelReason: 'unmapped',
  };
}

const VSM_PROFILE_KEYS = new Set([
  'enabled',
  'clipmapLevels',
  'firstLevelExtent',
  'middleLevelExtent',
  'snapPages',
  'maxPhysicalPages',
  'maxPoolBytes',
  'maxRasterWindows',
  'maxWindowClusterIndices',
  'fineClusterReferences',
  'debugMode',
  'attributionStats',
  'disablePageRectBoundsConvergence',
  'levelSelectionPolicy',
  'dynamicBudget',
  'smrt',
  'separateStaticCache',
]);

const VSM_DEBUG_MODES = new Set([
  'vsm-pages',
  'vsm-slots',
  'vsm-invalidation',
  'vsm-fallback',
  'vsm-wanted-level',
  'vsm-sampled-level',
  'vsm-cross-level-reason',
]);

const VSM_DYNAMIC_BUDGET_KEYS = new Set([
  'enabled',
  'loadLimit',
  'maxLodBias',
  'overBudgetLerp',
  'recoveryLerp',
  'recoveryDelayFrames',
  'maxFeedbackAgeFrames',
]);

const VSM_LEVEL_POLICY_KEYS = new Set([
  'kind',
  'nearRadiusRatio',
  'middleRadiusRatio',
  'resolutionLodBias',
  'distanceMetric',
]);

function isPlainVsmRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isFiniteInRange(v: unknown, lo: number, hi: number): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
}

function isOptionalIntInRange(v: unknown, lo: number, hi: number): boolean {
  return v === undefined || (Number.isInteger(v) && isFiniteInRange(v, lo, hi));
}

function validateVirtualShadowMapBudgets(vsm: Record<string, unknown>): string | undefined {
  if (!isOptionalIntInRange(vsm.maxPhysicalPages, 1, VSM_HARD_MAX_PHYSICAL_PAGES))
    return `RenderProfile.virtualShadowMap.maxPhysicalPages must be an integer in [1, ${VSM_HARD_MAX_PHYSICAL_PAGES}]`;
  if (
    vsm.maxPoolBytes !== undefined &&
    (!Number.isInteger(vsm.maxPoolBytes) || (vsm.maxPoolBytes as number) < 65536)
  )
    return 'RenderProfile.virtualShadowMap.maxPoolBytes must be an integer >= 65536';
  if (vsm.fineClusterReferences !== undefined && typeof vsm.fineClusterReferences !== 'boolean')
    return 'RenderProfile.virtualShadowMap.fineClusterReferences must be boolean';
  if (!isOptionalIntInRange(vsm.maxRasterWindows, 1, 256))
    return 'RenderProfile.virtualShadowMap.maxRasterWindows must be an integer in [1, 256]';
  if (
    vsm.maxWindowClusterIndices !== undefined &&
    (!Number.isInteger(vsm.maxWindowClusterIndices) || (vsm.maxWindowClusterIndices as number) < 12)
  )
    return 'RenderProfile.virtualShadowMap.maxWindowClusterIndices must be an integer >= 12';
  return undefined;
}

function validateVirtualShadowMapPolicyAndDynamicBudget(
  vsm: Record<string, unknown>,
): string | undefined {
  if (vsm.clipmapLevels !== undefined && vsm.clipmapLevels !== 2 && vsm.clipmapLevels !== 3)
    return 'RenderProfile.virtualShadowMap.clipmapLevels must be 2 or 3';
  if (vsm.middleLevelExtent !== undefined && !isFiniteInRange(vsm.middleLevelExtent, 1, 8192))
    return 'RenderProfile.virtualShadowMap.middleLevelExtent must be in [1, 8192]';
  if (vsm.attributionStats !== undefined && typeof vsm.attributionStats !== 'boolean')
    return 'RenderProfile.virtualShadowMap.attributionStats must be boolean';
  if (
    vsm.disablePageRectBoundsConvergence !== undefined &&
    typeof vsm.disablePageRectBoundsConvergence !== 'boolean'
  )
    return 'RenderProfile.virtualShadowMap.disablePageRectBoundsConvergence must be boolean';
  const pol = vsm.levelSelectionPolicy;
  if (pol !== undefined && typeof pol !== 'function') {
    if (!isPlainVsmRecord(pol) || Object.keys(pol).some((k) => !VSM_LEVEL_POLICY_KEYS.has(k)))
      return 'RenderProfile.virtualShadowMap.levelSelectionPolicy is invalid';
  }
  const dyn = vsm.dynamicBudget;
  if (dyn !== undefined && typeof dyn !== 'boolean') {
    if (!isPlainVsmRecord(dyn) || Object.keys(dyn).some((k) => !VSM_DYNAMIC_BUDGET_KEYS.has(k)))
      return 'RenderProfile.virtualShadowMap.dynamicBudget is invalid';
  }
  return undefined;
}

export function validateVirtualShadowMapProfile(vsm: unknown): string | undefined {
  if (vsm === undefined || typeof vsm === 'boolean') return undefined;
  if (!isPlainVsmRecord(vsm) || Object.keys(vsm).some((key) => !VSM_PROFILE_KEYS.has(key)))
    return 'RenderProfile.virtualShadowMap must be a boolean or valid VirtualShadowMap options object';
  if (vsm.enabled !== undefined && typeof vsm.enabled !== 'boolean')
    return 'RenderProfile.virtualShadowMap.enabled must be boolean';
  if (vsm.firstLevelExtent !== undefined && !isFiniteInRange(vsm.firstLevelExtent, 1, 8192))
    return 'RenderProfile.virtualShadowMap.firstLevelExtent must be in [1, 8192]';
  if (!isOptionalIntInRange(vsm.snapPages, 1, 64))
    return 'RenderProfile.virtualShadowMap.snapPages must be an integer in [1, 64]';
  if (
    vsm.debugMode !== undefined &&
    (typeof vsm.debugMode !== 'string' || !VSM_DEBUG_MODES.has(vsm.debugMode))
  )
    return 'RenderProfile.virtualShadowMap.debugMode must be a valid VSM debug mode';
  return (
    validateVirtualShadowMapPolicyAndDynamicBudget(vsm) ?? validateVirtualShadowMapBudgets(vsm)
  );
}
