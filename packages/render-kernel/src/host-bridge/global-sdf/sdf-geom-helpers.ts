import { kernelMat4Multiply } from '@forgeax/engine-shader/kernel-srp';
import { err, type MeshDistanceField, ok, type Result } from '@forgeax/engine-types';

export type FieldVec3 = readonly [number, number, number];
export type { MeshDistanceField };

export const MESH_GEOMETRIC_DISTANCE_FIELD_CODEC = {
  name: 'mesh-distance-field',
  version: '5',
  profile: 'geometric/6',
} as const;

export function sdfMat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  return kernelMat4Multiply(a, b, new Float32Array(16));
}

export function distanceFieldTexel(
  field: Pick<MeshDistanceField, 'dimensions' | 'bricks' | 'values'>,
  x: number,
  y: number,
  z: number,
): number {
  const [nx, ny] = field.dimensions;
  const brick =
    (Math.floor(z / 4) * Math.ceil(ny / 4) + Math.floor(y / 4)) * Math.ceil(nx / 4) +
    Math.floor(x / 4);
  const offset = field.bricks[brick];
  if (offset === undefined) throw new RangeError('distance-field brick outside validated volume');
  const value = field.values[offset + ((z % 4) * 4 + (y % 4)) * 4 + (x % 4)];
  if (value === undefined) throw new RangeError('distance-field sample outside validated payload');
  return value;
}

export function validateMeshDistanceField(
  field: MeshDistanceField,
): Result<void, { readonly code: 'distance-field-invalid'; readonly message: string }> {
  const policy = field.policy;
  if (
    !policy ||
    (policy.kind !== 'signed-solid' &&
      policy.kind !== 'two-sided' &&
      policy.kind !== 'sampled-visibility')
  ) {
    return err({ code: 'distance-field-invalid', message: 'unknown distance-field policy' });
  }
  const maxAxis = policy.kind === 'sampled-visibility' ? 128 : 68;
  const dimsOk =
    field.dimensions.length === 3 &&
    field.dimensions.every((v) => Number.isInteger(v) && v >= 3 && v <= maxAxis);
  const coordsOk =
    /^[a-f0-9]{64}$/.test(field.meshDigest) &&
    field.origin.length === 3 &&
    field.bounds.min.length === 3 &&
    field.bounds.max.length === 3 &&
    Number.isFinite(field.spacing) &&
    field.spacing > 0 &&
    field.bricks.length > 0 &&
    field.values.length >= 64;
  if (!dimsOk || !coordsOk) {
    return err({ code: 'distance-field-invalid', message: 'invalid distance-field payload' });
  }
  return ok(undefined);
}
