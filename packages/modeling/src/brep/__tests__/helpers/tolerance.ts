import { ok, type Result } from '@forgeax/engine-types';
import type { ModelingError } from '../../../errors';
import { brepFail } from '../../types';
import { TOL_FLOOR, type ToleranceModel, type ToleranceOptions } from '../../validate';

export { TOL_FLOOR, type ToleranceModel, type ToleranceOptions };

export function defaultTolerance(diag: number): ToleranceModel {
  const scale = Math.max(1, diag);
  return { tol: Math.max(TOL_FLOOR, 1e-6 * scale), maxTol: 1e-4 * scale };
}

export function resolveTolerance(
  diag: number,
  options: ToleranceOptions = {},
): Result<ToleranceModel, ModelingError> {
  const base = defaultTolerance(diag);
  const tol = options.tol ?? base.tol;
  const maxTol = options.maxTol ?? base.maxTol;
  if (!Number.isFinite(tol) || !Number.isFinite(maxTol) || tol < TOL_FLOOR || maxTol < tol) {
    return brepFail('brep-bad-argument', 'finite tol >= 1e-9 and maxTol >= tol', { tol, maxTol });
  }
  return ok({ tol, maxTol });
}
