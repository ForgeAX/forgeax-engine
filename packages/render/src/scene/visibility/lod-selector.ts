import type { MeshLodLevel } from '@forgeax/engine-types';
import type { CameraSnapshot } from '../../render-contract';

interface ProjectedHeightInput extends Pick<CameraSnapshot, 'projection'> {
  readonly radius: number;
  readonly depth: number;
  readonly fov?: number;
  readonly orthoHeight?: number;
}

export interface LodSelectorInput {
  /** Lower-detail levels in ascending detail order; LOD0 is implicit. */
  readonly levels: readonly Pick<MeshLodLevel, 'screenSize'>[];
  readonly projectedHeight: number;
  readonly previousLevel: number;
  readonly hysteresis: number;
  /** Index zero is the root and must remain the safe fallback. */
  readonly ready: readonly boolean[];
  readonly historyValid: boolean;
}

export interface LodSelection {
  readonly level: number;
  readonly confidence: number;
}

export function projectedHeight(input: ProjectedHeightInput): number {
  return sphereProjectedHeight(
    input.radius,
    input.depth,
    input.projection,
    input.fov,
    input.orthoHeight,
  );
}

/**
 * Screen size of a bounding sphere: its diameter over the view height
 * (Unreal `ScreenSize`), `r / (d tan(fov / 2))` in perspective and
 * `2r / orthoHeight` in orthographic views. `MeshLodLevel.screenSize` is
 * compared against this value. Scalar form for many numeric bounds without a
 * descriptor per instance.
 */
export function sphereProjectedHeight(
  radius: number,
  depth: number,
  projection: CameraSnapshot['projection'],
  fov: number | undefined,
  orthoHeight: number | undefined,
): number {
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(depth)) return Number.NaN;
  if (projection === 'perspective') {
    if (fov === undefined || !Number.isFinite(fov) || fov <= 0 || depth <= 0) return Number.NaN;
    return radius / (depth * Math.tan(fov / 2));
  }
  if (orthoHeight === undefined || !Number.isFinite(orthoHeight) || orthoHeight <= 0)
    return Number.NaN;
  return (2 * radius) / orthoHeight;
}

function rawLevel(levels: readonly Pick<MeshLodLevel, 'screenSize'>[], height: number): number {
  for (let index = 0; index < levels.length; index += 1) {
    const threshold = levels[index]?.screenSize;
    if (threshold !== undefined && height >= threshold) return index;
  }
  return levels.length;
}

/** Project a single numeric LOD target. The resident mesh or view owns the fallback. */
export function targetLodLevel(
  levels: LodSelectorInput['levels'],
  height: number,
  previous: number | undefined,
  hysteresis: number,
): number {
  if (!Number.isFinite(height) || height <= 0) return 0;
  const raw = rawLevel(levels, height);
  if (previous === undefined || previous < 0 || previous > levels.length) return raw;
  if (raw === previous) return previous;
  const clampedHysteresis = Math.min(Math.max(hysteresis, 0), 0.99);
  // A downgrade crosses the next lower-detail threshold; an upgrade crosses
  // the threshold that introduced the current level. These are adjacent
  // boundaries even when a frame jumps over several levels.
  const thresholdIndex =
    raw > previous ? Math.min(previous, levels.length - 1) : Math.min(previous, levels.length) - 1;
  const threshold = thresholdIndex < 0 ? levels[0]?.screenSize : levels[thresholdIndex]?.screenSize;
  if (threshold === undefined || !Number.isFinite(threshold)) return raw;
  if (raw > previous && height >= threshold * (1 - clampedHysteresis)) return previous;
  if (raw < previous && height < threshold * (1 + clampedHysteresis)) return previous;
  return raw;
}

export function selectLod(input: LodSelectorInput): LodSelection {
  if (!Number.isFinite(input.projectedHeight) || input.projectedHeight <= 0)
    return { level: 0, confidence: 1 };
  const selected = targetLodLevel(
    input.levels,
    input.projectedHeight,
    input.historyValid ? input.previousLevel : undefined,
    input.hysteresis,
  );
  for (let level = selected; level >= 0; level--)
    if (input.ready[level] === true) return { level, confidence: 1 };
  return { level: 0, confidence: 1 };
}

/** Signed screen-door coverage: zero is full; a pair shares one threshold with opposite signs. */
export interface LodDraw {
  readonly level: number;
  readonly fade: number;
}

/** Project the existing boundary band into at most two resident adjacent draws. */
export function lodDraws(
  input: Omit<LodSelectorInput, 'previousLevel' | 'historyValid'>,
): readonly LodDraw[] {
  const height = input.projectedHeight;
  if (Number.isFinite(height) && height > 0 && input.hysteresis > 0) {
    for (let level = 0; level < input.levels.length; level += 1) {
      const threshold = input.levels[level]?.screenSize;
      if (threshold === undefined) continue;
      const previous = input.levels[level - 1]?.screenSize ?? Number.POSITIVE_INFINITY;
      const next = input.levels[level + 1]?.screenSize ?? 0;
      // Midpoints bound each band; even very dense authoring never admits three levels.
      const halfWidth = Math.min(
        threshold * Math.min(input.hysteresis, 0.99),
        (previous - threshold) / 2,
        (threshold - next) / 2,
      );
      if (halfWidth <= 0 || height <= threshold - halfWidth || height >= threshold + halfWidth)
        continue;
      if (input.ready[level] !== true || input.ready[level + 1] !== true) break;
      const fade = 0.5 + (threshold - height) / (2 * halfWidth);
      return [
        { level, fade },
        { level: level + 1, fade: -fade },
      ];
    }
  }
  return [{ level: selectLod({ ...input, previousLevel: 0, historyValid: false }).level, fade: 0 }];
}
