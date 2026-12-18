import { kernelMat4Invert } from '@forgeax/engine-shader/kernel-srp';
import { ok, type Result } from '@forgeax/engine-types';
import { type RayReferenceError, rayReferenceFailure } from './scene.js';
import { sdfMat4Multiply } from './sdf-geom-helpers.js';
import type { SdfMeshInstance } from './sdf-query.js';
import { type SdfPlacementBounds, SdfTransformCertificate } from './sdf-transform-certificate.js';

function isApproxIdentity(m: Float32Array, eps: number): boolean {
  for (let i = 0; i < 16; i += 1) {
    const expected = i % 5 === 0 ? 1 : 0;
    if (Math.abs(Number(m[i]) - expected) > eps) return false;
  }
  return true;
}

/** The same canonical pair feeds raw Instance words and the surface row. */
export function sdfPlacementTransform(transform: ArrayLike<number>) {
  const values = Array.from(transform);
  if (
    values.length !== 16 ||
    !values.every((value) => Number.isFinite(Math.fround(value))) ||
    values[3] !== 0 ||
    values[7] !== 0 ||
    values[11] !== 0 ||
    values[15] !== 1
  ) {
    return rayReferenceFailure('expected finite affine SDF transform');
  }
  const matrix = new Float32Array(values);
  const inverse = kernelMat4Invert(matrix, new Float32Array(16));
  const check = sdfMat4Multiply(matrix, inverse);
  if (!isApproxIdentity(check, 1e-4) || !Array.from(inverse).every(Number.isFinite)) {
    return rayReferenceFailure('singular or ill-conditioned SDF transform');
  }
  const scaleBound = Math.hypot(...[0, 1, 2, 4, 5, 6, 8, 9, 10].map((axis) => values[axis] ?? 0));
  return ok({ matrix, inverse, scaleBound });
}

export interface SdfPreparedPlacement {
  readonly matrix: Float32Array;
  readonly inverse: Float32Array;
  readonly scaleBound: number;
  readonly certificate: Result<SdfTransformCertificate, RayReferenceError>;
  readonly bounds: SdfPlacementBounds | undefined;
}

export function prepareSdfPlacements(source: readonly SdfMeshInstance[]) {
  const rows: SdfPreparedPlacement[] = [];
  for (const instance of source) {
    if (!instance) return rayReferenceFailure('missing SDF instance');
    const pose = sdfPlacementTransform(instance.transform);
    if (!pose.ok) return pose;
    const { matrix, inverse } = pose.value;
    const certificate = SdfTransformCertificate.create(matrix, inverse);
    const field = instance.field;
    const local =
      !('missing' in field) && field.policy.kind === 'sampled-visibility'
        ? field.policy.traceBounds
        : field.bounds;
    const enclosed = certificate.ok
      ? certificate.value.encloseBounds(matrix, inverse, local)
      : undefined;
    rows.push({ ...pose.value, certificate, bounds: enclosed?.ok ? enclosed.value : undefined });
  }
  return ok(rows as readonly SdfPreparedPlacement[]);
}
