import { err, ok, type Result } from '@forgeax/engine-types';
import {
  rustFfFillQuads,
  rustNurbsSolveDense,
  rustSoupSurfaceDeviation,
} from '@forgeax/modeling-kernel';
import type { SideDeviation, Soup } from '../../compute/boolean-ts';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../../errors';
import { kernelErrorToModelingError } from '../../mesh-store-rust';
import type { FillOptions, FillResult } from '../../nurbs';

export function fillQuads(
  options: FillOptions,
  spokes: boolean,
): Result<FillResult, ModelingError> {
  const res = rustFfFillQuads(options, spokes);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(
        e.code as ModelingErrorCode,
        e.expected || e.message,
        e.detail,
        e.hint ?? undefined,
      ),
    );
  }
  return ok(res.value.value);
}

export function solve(
  A: Float64Array,
  B: Float64Array,
  n: number,
  m: number,
): Result<Float64Array, ModelingError> {
  const res = rustNurbsSolveDense(A, B, n, m);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(
        e.code as ModelingErrorCode,
        e.expected || e.message,
        e.detail,
        e.hint ?? undefined,
      ),
    );
  }
  return ok(res.value.value);
}

export function signedDeviation(
  from: Soup,
  to: Soup,
): { readonly inside: SideDeviation; readonly outside: SideDeviation } {
  const res = rustSoupSurfaceDeviation(
    { pos: to.points, tris: to.corners },
    { pos: from.points, tris: from.corners },
  );
  if (!res.ok) throw new Error(res.error.reason);
  return res.value.signed;
}
