import { err, ok, type Result } from '@forgeax/engine-types';
import { rustBrepShapeSurfaces } from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from '../errors';
import type { NurbsSurface } from '../nurbs';
import type { Point2 } from '../primitives';
import { unwrapBrepDomain } from './ops';
import { precheckJsShape } from './structure';
import { brepError, type Shape } from './types';

/**
 * One face patch. It has the shape of the kernel's `NamedSurface`, so the list goes straight into
 * `checkSurfaceQuality`, `highlightLines`, `surfaceDeviation` and the other surface views.
 */
export interface ShapePatch {
  readonly name: string;
  readonly surface: NurbsSurface;
  /** Boundary loops of the regions trimmed away, in the normalized domain ([0, 1] x [0, 1]). */
  readonly trims?: readonly (readonly Point2[])[];
}

/** Exact NURBS views of Shape faces, with the source face index for every emitted patch. */
export interface ShapeSurfaces {
  readonly surfaces: ShapePatch[];
  readonly faces: number[];
  readonly skipped: { readonly face: number; readonly reason: string }[];
}

/** Circular carrier spans are split into exact rational arcs no wider than this angle. */
export interface ShapeSurfacesOptions {
  readonly arcDegrees?: 90 | 120;
}

/**
 * Convert analytic carriers and rectangular NURBS domains exactly into NURBS patches. Full periodic turns
 * are split into arcs of at most `arcDegrees`. Curved inner trims are sampled polylines; NURBS carrier trims
 * and non-rectangular outer boundaries are not masked because `trims` only represents removed regions.
 */
export function shapeSurfaces(
  shape: Shape,
  options: ShapeSurfacesOptions = {},
): Result<ShapeSurfaces, ModelingError> {
  if (options === null || typeof options !== 'object') {
    return err(modelingError('model-invalid-argument', 'options is an object', { options }));
  }
  const arcDegrees = options.arcDegrees ?? 90;
  if (arcDegrees !== 90 && arcDegrees !== 120) {
    return err(modelingError('model-invalid-argument', 'arcDegrees is 90 or 120', { arcDegrees }));
  }
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  const res = unwrapBrepDomain(rustBrepShapeSurfaces(shape, { arcDegrees }));
  if (!res.ok) return res;
  return ok({
    surfaces: [...res.value.surfaces] as ShapePatch[],
    faces: [...res.value.faces],
    skipped: [...res.value.skipped],
  });
}
