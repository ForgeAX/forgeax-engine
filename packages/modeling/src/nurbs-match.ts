import { ok, type Result } from '@forgeax/engine-types';
import { rustNurbsMatchSurfaces } from '@forgeax/modeling-kernel';
import type { ModelingError } from './errors';
import { type NurbsSurface, unwrapNurbsResult } from './nurbs';
import type { Continuity, PatchSide } from './nurbs-surface';
import { type EdgeResidual, measureEdge } from './surface-quality';

/**
 * Boundary matching (G0 to G3 matching): move the control rows of patch `a`
 * next to `sideA` so it meets `b`'s `sideB` with G0 to G3 continuity. Both sides are made
 * compatible along the edge first (same degree and knots, exact); then rows 0..level
 * of `a` (counted from the edge) are set from `b`'s cross-edge derivatives under a
 * constant reparametrization chosen to move `a` least. No other control point changes.
 */
export type MatchLevel = Continuity;

export interface MatchOptions {
  readonly level: MatchLevel;
  /** 'a' (default) moves only `a`; 'both' moves both patches toward a common edge. */
  readonly modify?: 'a' | 'both';
  /** Keep `a`'s edge row (and `b`'s, with 'both') where it is; match only the derivatives. */
  readonly lockPosition?: boolean;
  /**
   * Continuity `a`'s opposite side must keep (its rows stay fixed): default 'G0', the
   * opposite edge does not move; 'none' lets the match move it.
   */
  readonly opposite?: MatchLevel | 'none';
  /**
   * Spread the last matched row's displacement over the free rows behind it, fading
   * linearly to zero (0, the default: only the matched rows move; 1: across all free rows).
   */
  readonly influence?: number;
  /** Residual samples along the edge (default 32). */
  readonly samples?: number;
  /**
   * Where the constant reparametrization is fit: 'fit' (default) to every control column,
   * 'ends' to the two end columns only, so a side whose ends lie on fixed curves (pieces of
   * the same feature lines as the master's adjacent sides) keeps them exactly.
   */
  readonly scale?: 'fit' | 'ends';
}

export interface MatchResult {
  readonly a: NurbsSurface;
  readonly b: NurbsSurface;
  /** Measured on the result along the edge. */
  readonly residual: EdgeResidual;
  /** Control rows of `a` that changed, counted from the edge. */
  readonly rows: number;
}

/**
 * Match `a`'s `sideA` to `b`'s `sideB` (see the module comment). Fails with
 * `model-precondition` when `a` lacks the rows or degree the level needs, when the
 * patches fold over at the edge, or for rational patches.
 */
export function matchSurfaces(
  a: NurbsSurface,
  sideA: PatchSide,
  b: NurbsSurface,
  sideB: PatchSide,
  options: MatchOptions,
): Result<MatchResult, ModelingError> {
  const matched = unwrapNurbsResult(rustNurbsMatchSurfaces(a, sideA, b, sideB, options));
  if (!matched.ok) return matched;
  const outA = matched.value.a as NurbsSurface;
  const outB = (options.modify ?? 'a') === 'both' ? (matched.value.b as NurbsSurface) : b;
  const residual = measureEdge(outA, sideA, outB, sideB, options.samples ?? 32);
  if (!residual.ok) return residual;
  return ok({ a: outA, b: outB, residual: residual.value, rows: matched.value.rows });
}
