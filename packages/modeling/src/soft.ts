import { err, ok, type Result } from '@forgeax/engine-types';
import { type ModelingError, modelingError } from './errors';
import type { Falloff } from './falloff';
import type { Axis, Tuple3 } from './geom';

/** Options of `translate`, `rotate` and `scale` that turn them into soft (proportional) edits. */
export interface SoftOptions {
  /** Move nearby unselected vertices by their falloff weight (proportional editing). */
  readonly falloff?: Falloff;
  /** Mirror the selection and the transform across the plane x = 0. */
  readonly symmetry?: 'x';
}

/** A rigid edit whose amount scales with a vertex weight in [0, 1]. */
export type WeightedTransform =
  | { readonly kind: 'translate'; readonly offset: Tuple3 }
  | {
      readonly kind: 'rotate';
      readonly axis: Axis;
      readonly degrees: number;
      readonly pivot: Tuple3;
    }
  | { readonly kind: 'scale'; readonly factor: Tuple3; readonly pivot: Tuple3 };

export function checkTransform(t: WeightedTransform): Result<WeightedTransform, ModelingError> {
  const finite = (v: readonly number[]) =>
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((c) => typeof c === 'number' && Number.isFinite(c));
  if (t.kind === 'translate' && !finite(t.offset)) {
    return err(
      modelingError('model-invalid-argument', 'offset is three finite numbers', {
        offset: t.offset,
      }),
    );
  }
  if ((t.kind === 'rotate' || t.kind === 'scale') && !finite(t.pivot)) {
    return err(
      modelingError('model-invalid-argument', 'pivot is three finite numbers', { pivot: t.pivot }),
    );
  }
  if (t.kind === 'rotate' && !Number.isFinite(t.degrees)) {
    return err(
      modelingError('model-invalid-argument', 'degrees is a finite angle', { degrees: t.degrees }),
    );
  }
  return ok(t);
}
