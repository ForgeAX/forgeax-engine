import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfFillN,
  rustFfFillQuads,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { NurbsCurve, NurbsSurface } from './nurbs';
import type { PatchSide } from './nurbs-surface';
import type { EdgeResidual } from './surface-quality';

/**
 * N-sided hole filling by the midpoint scheme, solved as one plate: the
 * center O sits on the boundary's normal, n quads [O, e(k-1), c(k), e(k)] join the side
 * midpoints e and hole corners c, and all quads are faired together under penalty
 * continuity rows, outer `n . S_cross = 0` and spoke `X_l + X_r = 2 cos(2 pi / n)(1 - t) T`.
 */
export type FillBoundary =
  | {
      readonly surface: NurbsSurface;
      readonly side: PatchSide;
      /** Normalized sub-range of the side (default [0, 1]). */
      readonly range?: readonly [number, number];
    }
  /** A bare curve bounds the fill with G0 only. */
  | { readonly curve: NurbsCurve };

export interface FillOptions {
  /**
   * The hole sides in loop order (3 to 8). A side is one boundary, or an array of
   * consecutive boundaries joined G1 (face isoparm + blend end + face isoparm). A piece may
   * run either way; each must end where the next begins.
   */
  readonly boundaries: readonly (FillBoundary | readonly FillBoundary[])[];
  /** 'G1' (default) everywhere; 'G2' to the neighbours along the outer sides (spokes stay G1). */
  readonly continuity?: 'G0' | 'G1' | 'G2';
  /** Loop closure tolerance, meters (default 1e-6). */
  readonly tolerance?: number;
}

/** Residual of one outer side (against its neighbours) or spoke (between two quads). */
export interface FillResidual extends EdgeResidual {
  readonly edge: 'side' | 'spoke';
  /** Index of the side in `boundaries`; spoke k ends at the midpoint of side k. */
  readonly index: number;
}

export interface FillResult {
  /** One quad per hole corner, normals oriented with the neighbour surfaces. */
  readonly patches: readonly NurbsSurface[];
  readonly residual: readonly FillResidual[];
  /**
   * Largest angle between a quad normal and the boundary-oriented reference (the bilinear
   * blend of the normals at the quad corners), degrees, over a 41 x 41 grid per quad; a fold
   * exceeds 90 and fails with `model-degenerate`.
   */
  readonly normalSpread: number;
}

function invalid(expected: string, detail: Record<string, unknown> = {}): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

function ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFf<T>(res: KernelResult<RustFfDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

function validatePiece(piece: unknown, side: number): ModelingError | undefined {
  if (piece === null || typeof piece !== 'object')
    return invalid('each boundary has a surface and side, or a curve', { side });
  if ('curve' in piece) {
    const c = (piece as { curve?: unknown }).curve as Partial<NurbsCurve> | undefined;
    if (c === null || typeof c !== 'object' || !Array.isArray(c.points) || !Array.isArray(c.knots))
      return invalid('each boundary curve is a valid NURBS curve', { side });
    return undefined;
  }
  const b = piece as Partial<Extract<FillBoundary, { readonly surface: NurbsSurface }>>;
  const s = b.surface as Partial<NurbsSurface> | undefined;
  if (
    s === null ||
    typeof s !== 'object' ||
    !Array.isArray(s.points) ||
    !Array.isArray(s.knotsU) ||
    !Array.isArray(s.knotsV)
  )
    return invalid('each boundary has a surface and side, or a curve', { side });
  return undefined;
}

function validateFillOptions(options: FillOptions): ModelingError | undefined {
  if (options === null || typeof options !== 'object' || !Array.isArray(options.boundaries))
    return invalid('options.boundaries lists the hole sides');
  for (let i = 0; i < options.boundaries.length; i++) {
    const entry = options.boundaries[i];
    const pieces = Array.isArray(entry) ? entry : [entry];
    for (const piece of pieces) {
      const bad = validatePiece(piece, i);
      if (bad !== undefined) return bad;
    }
  }
  return undefined;
}

/**
 * @internal `fillN` with the spoke continuity rows optional: without them the quads only
 * share spoke positions (the falsifier of the simultaneous solve), and their G1 budget is not gated.
 */
export function fillQuads(
  options: FillOptions,
  spokes: boolean,
): Result<FillResult, ModelingError> {
  const bad = validateFillOptions(options);
  if (bad !== undefined) return err(bad);
  return unwrapFf(rustFfFillQuads(options, spokes));
}

/**
 * Fill an n-sided hole (3 to 8 sides) bounded by patch sides or curves with n quads that
 * meet the neighbours G1 (or G2 along the outer sides) and each other G1, solved
 * simultaneously so the spokes close around the center. Residuals are measured on the
 * result per outer side and spoke; spans grow until every G1 angle is <= 0.1 deg. A quad
 * folding against the boundary orientation is `model-degenerate`; a G1 angle still above
 * 0.1 deg after the last span count (neighbour normals that disagree at a corner) is
 * `model-precondition` with the residuals.
 */
export function fillN(options: FillOptions): Result<FillResult, ModelingError> {
  const bad = validateFillOptions(options);
  if (bad !== undefined) return err(bad);
  return unwrapFf(rustFfFillN(options));
}
