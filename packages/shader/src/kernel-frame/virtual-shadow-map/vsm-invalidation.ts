// Per-clipmap-level projection, culling, and bounded invalidation budgets for VSM.
// Projects scene and cluster-admission bounds onto each active clipmap level before
// evaluating per-level overflow so outer-edge churn degrades only the affected level
// without wiping cached near or middle pages.

import type { DirectRowIndirectObjectInfo } from '../direct-row-indirect.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE } from '../scene-delta.js';
import {
  computeConservativeLightPageRect,
  type VsmClipmapLevelDescriptor,
  type VsmPageRect,
  type VsmProjectionResult,
} from './vsm-math.js';
import {
  VSM_FRAME_FLAG_DIRTY_MIDDLE,
  VSM_FRAME_FLAG_DIRTY_NEAR,
  VSM_FRAME_FLAG_DIRTY_OUTER,
  VSM_MAX_INVALID_BOXES,
  VSM_MAX_INVALID_RECTS,
  VSM_PAGE_TABLE_DIM,
} from './vsm-types.js';

// Level indices are always near (0), middle (1), outer (2). Admission bits and UBO dirty
// flags have distinct wire layouts, including the two-level (near/outer) path.
const ADMITTED_LEVEL_BITS = [1, 4, 2] as const;
const DIRTY_LEVEL_FLAGS = [
  VSM_FRAME_FLAG_DIRTY_NEAR,
  VSM_FRAME_FLAG_DIRTY_MIDDLE,
  VSM_FRAME_FLAG_DIRTY_OUTER,
] as const;
const VISIBLE_SHADOW_CASTER_FLAGS = OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW;

export interface VsmClusterCacheKey {
  readonly enabled: boolean;
  readonly target: number | undefined;
  readonly maxShadowInstances: number | undefined;
  readonly admitted: ReadonlyMap<number, number>;
  readonly inFrustum: ReadonlyMap<number, number>;
}

export function createVsmCasterBounds() {
  return {
    min: [0, 0, 0] as [number, number, number],
    max: [0, 0, 0] as [number, number, number],
  };
}

export function transformVsmWorldAabb(
  localMin: readonly [number, number, number],
  localMax: readonly [number, number, number],
  world: ArrayLike<number>,
  off: number,
  bounds = createVsmCasterBounds(),
) {
  const cx = 0.5 * (localMin[0] + localMax[0]);
  const cy = 0.5 * (localMin[1] + localMax[1]);
  const cz = 0.5 * (localMin[2] + localMax[2]);
  const ex = 0.5 * Math.abs(localMax[0] - localMin[0]);
  const ey = 0.5 * Math.abs(localMax[1] - localMin[1]);
  const ez = 0.5 * Math.abs(localMax[2] - localMin[2]);
  const m0 = world[off] ?? 1;
  const m1 = world[off + 1] ?? 0;
  const m2 = world[off + 2] ?? 0;
  const m4 = world[off + 4] ?? 0;
  const m5 = world[off + 5] ?? 1;
  const m6 = world[off + 6] ?? 0;
  const m8 = world[off + 8] ?? 0;
  const m9 = world[off + 9] ?? 0;
  const m10 = world[off + 10] ?? 1;
  const wcx = m0 * cx + m4 * cy + m8 * cz + (world[off + 12] ?? 0);
  const wcy = m1 * cx + m5 * cy + m9 * cz + (world[off + 13] ?? 0);
  const wcz = m2 * cx + m6 * cy + m10 * cz + (world[off + 14] ?? 0);
  const wex = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
  const wey = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
  const wez = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;
  bounds.min[0] = wcx - wex;
  bounds.min[1] = wcy - wey;
  bounds.min[2] = wcz - wez;
  bounds.max[0] = wcx + wex;
  bounds.max[1] = wcy + wey;
  bounds.max[2] = wcz + wez;
  return bounds;
}

export function transformVsmObjectBounds(
  obj: Pick<
    DirectRowIndirectObjectInfo,
    'localBoundsMin' | 'localBoundsMax' | 'world' | 'offset' | 'shadowBoundsWorld'
  >,
  bounds = createVsmCasterBounds(),
) {
  return transformVsmWorldAabb(
    obj.localBoundsMin,
    obj.localBoundsMax,
    obj.shadowBoundsWorld ?? obj.world,
    obj.shadowBoundsWorld !== undefined ? 0 : obj.offset,
    bounds,
  );
}

const _filterBounds = createVsmCasterBounds();

/**
 * Conservative XY (+ Reverse-Z far plane only) clipmap-level intersection check for
 * already-admitted cluster shadow casters. Never clips upstream sun-side +Z casters
 * or non-finite/non-frustum-culled objects.
 */
export function vsmObjectIntersectsLevelXy(
  obj: Pick<
    DirectRowIndirectObjectInfo,
    'objFlags' | 'localBoundsMin' | 'localBoundsMax' | 'world' | 'offset' | 'shadowBoundsWorld'
  >,
  levelVp: ArrayLike<number>,
): boolean {
  if ((obj.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0) return true;
  const b = transformVsmObjectBounds(obj, _filterBounds);
  return (
    computeConservativeLightPageRect(
      b.min[0],
      b.min[1],
      b.min[2],
      b.max[0],
      b.max[1],
      b.max[2],
      levelVp,
      4,
    ) !== undefined
  );
}

function resolveFiniteCasterBounds(
  resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined,
  id: number,
  bounds: ReturnType<typeof createVsmCasterBounds>,
): DirectRowIndirectObjectInfo | undefined {
  const obj = resolveObject(id);
  if (!obj || (obj.objFlags & VISIBLE_SHADOW_CASTER_FLAGS) !== VISIBLE_SHADOW_CASTER_FLAGS) {
    return undefined;
  }
  transformVsmObjectBounds(obj, bounds);
  if (
    !Number.isFinite(
      bounds.min[0] + bounds.min[1] + bounds.min[2] + bounds.max[0] + bounds.max[1] + bounds.max[2],
    )
  ) {
    return undefined;
  }
  return obj;
}

/**
 * Diffs committed vs next cluster shadow admission, emitting per-level invalidation rects
 * only for casters present in `cullLightVp` on both frames (or losing cluster asset eligibility
 * in place). Returns `true` when full invalidation fallback is required.
 */
export function diffVsmClusterAdmission(args: {
  readonly previous: VsmClusterCacheKey;
  readonly next: VsmClusterCacheKey;
  readonly proj: VsmProjectionResult;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly isClusterAssetEligible: (obj: DirectRowIndirectObjectInfo) => boolean;
  readonly addBounds: (
    proj: VsmProjectionResult,
    changedLevels: number,
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ) => boolean;
}): boolean {
  const { previous, next, proj, resolveObject, isClusterAssetEligible, addBounds } = args;
  if (previous.enabled !== next.enabled || previous.target !== next.target) return true;
  const bounds = createVsmCasterBounds();
  for (const [id, mask] of previous.admitted) {
    const nextMask = next.admitted.get(id) ?? 0;
    if ((mask ^ nextMask) === 0) continue;
    const obj = resolveFiniteCasterBounds(resolveObject, id, bounds);
    if (!obj) return true;
    const dropped = mask & ~nextMask;
    const gained = nextMask & ~mask;
    let inBoth =
      (dropped & (next.inFrustum.get(id) ?? 0)) | (gained & (previous.inFrustum.get(id) ?? 0));
    if (dropped !== 0 && !isClusterAssetEligible(obj)) inBoth |= dropped;
    if (inBoth !== 0 && !addBounds(proj, inBoth, bounds.min, bounds.max)) return true;
  }
  for (const [id, mask] of next.admitted) {
    if (previous.admitted.has(id)) continue;
    const inBoth = mask & (previous.inFrustum.get(id) ?? 0);
    if (inBoth === 0) continue;
    if (!resolveFiniteCasterBounds(resolveObject, id, bounds)) return true;
    if (!addBounds(proj, inBoth, bounds.min, bounds.max)) return true;
  }
  return false;
}

export type VsmPerLevelRectBuckets = readonly [VsmPageRect[], VsmPageRect[], VsmPageRect[]];

export function vsmDirtyFlagForLevelIndex(levelIndex: 0 | 1 | 2): number {
  return DIRTY_LEVEL_FLAGS[levelIndex];
}

function appendProjectedLevelRect(
  dest: VsmPageRect[],
  level: VsmClipmapLevelDescriptor,
  isStatic: boolean,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): void {
  const scale = VSM_PAGE_TABLE_DIM / level.pageDim;
  const r = computeConservativeLightPageRect(
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    level.lightVp,
    2 * scale,
  );
  if (r === undefined) return;
  dest.push({
    minPageX: Math.floor(r.minPageX / scale),
    minPageY: level.pageTableRowOffset + Math.floor(r.minPageY / scale),
    maxPageX: Math.floor(r.maxPageX / scale),
    maxPageY: level.pageTableRowOffset + Math.floor(r.maxPageY / scale),
    isStatic,
  });
}

export function projectSceneInvalidationsByLevel(
  proj: VsmProjectionResult,
  boxes: readonly number[],
  isStaticFlags: readonly boolean[],
  outRows: VsmPerLevelRectBuckets,
): void {
  outRows[0].length = 0;
  outRows[1].length = 0;
  outRows[2].length = 0;
  for (let i = 0; i < boxes.length; i += 6) {
    const isStatic = isStaticFlags[i / 6] ?? true;
    const minX = boxes[i] ?? 0;
    const minY = boxes[i + 1] ?? 0;
    const minZ = boxes[i + 2] ?? 0;
    const maxX = boxes[i + 3] ?? 0;
    const maxY = boxes[i + 4] ?? 0;
    const maxZ = boxes[i + 5] ?? 0;
    for (const level of proj.levels) {
      appendProjectedLevelRect(
        outRows[level.levelIndex],
        level,
        isStatic,
        minX,
        minY,
        minZ,
        maxX,
        maxY,
        maxZ,
      );
    }
  }
}

export function appendSceneInvalidations(
  proj: VsmProjectionResult,
  boxes: readonly number[],
  rects: VsmPageRect[],
  isStaticFlags: readonly boolean[],
  skipDirtyMask = 0,
): void {
  for (let i = 0; i < boxes.length; i += 6) {
    const isStatic = isStaticFlags[i / 6] ?? true;
    const minX = boxes[i] ?? 0;
    const minY = boxes[i + 1] ?? 0;
    const minZ = boxes[i + 2] ?? 0;
    const maxX = boxes[i + 3] ?? 0;
    const maxY = boxes[i + 4] ?? 0;
    const maxZ = boxes[i + 5] ?? 0;
    for (const level of proj.levels) {
      if ((skipDirtyMask & DIRTY_LEVEL_FLAGS[level.levelIndex]) !== 0) continue;
      appendProjectedLevelRect(rects, level, isStatic, minX, minY, minZ, maxX, maxY, maxZ);
    }
  }
}

/** Per-preparation scratch only. Recomputed from committed masks on discard/retry. */
export class VsmAdmissionChanges {
  private readonly rows: [VsmPageRect[], VsmPageRect[], VsmPageRect[]] = [[], [], []];
  private checked = 0;

  /** True when at least one changed admission box projected into an active clipmap level. */
  get hasInvalidations(): boolean {
    return this.rows[0].length !== 0 || this.rows[1].length !== 0 || this.rows[2].length !== 0;
  }

  get changed(): boolean {
    return this.checked !== 0;
  }

  reset(): void {
    this.checked = 0;
    this.rows[0].length = 0;
    this.rows[1].length = 0;
    this.rows[2].length = 0;
  }

  add(
    proj: VsmProjectionResult,
    changedLevels: number,
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ): boolean {
    let hasNonOverflowed = false;
    for (const level of proj.levels) {
      const i = level.levelIndex;
      if (
        (changedLevels & ADMITTED_LEVEL_BITS[i]) !== 0 &&
        this.rows[i].length <= VSM_MAX_INVALID_BOXES
      ) {
        hasNonOverflowed = true;
        break;
      }
    }
    if (!hasNonOverflowed) return true;
    // Bound CPU scanning even when many changed casters project outside all levels.
    if (++this.checked > VSM_MAX_INVALID_RECTS) return false;
    for (const level of proj.levels) {
      const i = level.levelIndex;
      if ((changedLevels & ADMITTED_LEVEL_BITS[i]) === 0) continue;
      const dest = this.rows[i];
      // One extra entry beyond VSM_MAX_INVALID_BOXES proves per-level overflow; never upload it.
      if (dest.length > VSM_MAX_INVALID_BOXES) continue;
      appendProjectedLevelRect(dest, level, true, min[0], min[1], min[2], max[0], max[1], max[2]);
    }
    return true;
  }

  overflowMask(
    proj: VsmProjectionResult,
    sceneCounts: number | readonly [number, number, number],
  ): number {
    let mask = 0;
    for (const { levelIndex: i } of proj.levels) {
      const sceneCount = typeof sceneCounts === 'number' ? sceneCounts : sceneCounts[i];
      if (this.rows[i].length + sceneCount > VSM_MAX_INVALID_BOXES) {
        mask |= DIRTY_LEVEL_FLAGS[i];
      }
    }
    return mask;
  }

  appendTo(proj: VsmProjectionResult, rects: VsmPageRect[], skipDirtyMask: number): void {
    for (const { levelIndex: i } of proj.levels) {
      if ((skipDirtyMask & DIRTY_LEVEL_FLAGS[i]) === 0) {
        rects.push(...this.rows[i]);
      }
    }
  }
}
