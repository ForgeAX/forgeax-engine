import { err, ok, type Result } from '@forgeax/engine-types';
import { type ModelingError, modelingError } from './errors';

/** Weight profile over the normalized distance `x = 1 - d / radius`. */
export type FalloffCurve = 'smooth' | 'linear' | 'sharp' | 'constant';

/** `euclidean`: straight-line distance; `connected`: shortest path along edges (surface-geodesic). */
export type FalloffDistance = 'euclidean' | 'connected';

/**
 * Soft selection: selected vertices have weight 1; other vertices closer than `radius`
 * to a selected vertex get `curve(1 - d / radius)`, all others 0.
 */
export interface Falloff {
  /** Influence radius in meters (> 0). */
  readonly radius: number;
  /** Default 'smooth' (3x^2 - 2x^3). */
  readonly curve?: FalloffCurve;
  /** Default 'euclidean'. */
  readonly distance?: FalloffDistance;
}

const VALID_CURVES: ReadonlySet<string> = new Set(['smooth', 'linear', 'sharp', 'constant']);

export function checkFalloff(falloff: Falloff): Result<Required<Falloff>, ModelingError> {
  const radius = falloff?.radius;
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0) {
    return err(
      modelingError('model-invalid-argument', 'falloff.radius is a finite length > 0', {
        radius,
      }),
    );
  }
  const curve = falloff.curve ?? 'smooth';
  if (!VALID_CURVES.has(curve)) {
    return err(
      modelingError(
        'model-invalid-argument',
        "falloff.curve is 'smooth', 'linear', 'sharp' or 'constant'",
        { curve },
      ),
    );
  }
  const distance = falloff.distance ?? 'euclidean';
  if (distance !== 'euclidean' && distance !== 'connected') {
    return err(
      modelingError('model-invalid-argument', "falloff.distance is 'euclidean' or 'connected'", {
        distance,
      }),
    );
  }
  return ok({ radius, curve, distance });
}
