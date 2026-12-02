import { type Mat4Like, mat4 } from '@forgeax/engine-math';
import { isFiniteBounds3 } from '@forgeax/engine-types';

/**
 * Inputs owned by the render extract/persistent-scene boundary. Bounds are
 * deliberately derived here instead of being added to the author-facing
 * `Instances` component or written back to a Pack asset.
 */
export interface DerivedInstancesUnionBoundsInput {
  readonly meshAabb: ArrayLike<number> | undefined;
  readonly entityWorld: ArrayLike<number>;
  readonly entityWorldOffset?: number;
  readonly transforms: ArrayLike<number> | undefined;
}

function finiteMatrix(matrix: ArrayLike<number>, offset = 0): matrix is Mat4Like {
  if (matrix.length - offset < 16) return false;
  for (let index = 0; index < 16; index += 1) {
    if (!Number.isFinite(matrix[offset + index] as number)) return false;
  }
  return true;
}

function isAffine(matrix: ArrayLike<number>): boolean {
  return (
    (matrix[3] as number) === 0 &&
    (matrix[7] as number) === 0 &&
    (matrix[11] as number) === 0 &&
    (matrix[15] as number) === 1
  );
}

function includeBox(
  out: Float32Array,
  candidate: ArrayLike<number>,
  initialized: boolean,
): boolean {
  for (let i = 0; i < 3; i += 1) {
    const lo = candidate[i] as number;
    const hi = candidate[i + 3] as number;
    if (!initialized || lo < (out[i] as number)) out[i] = lo;
    if (!initialized || hi > (out[i + 3] as number)) out[i + 3] = hi;
  }
  return true;
}

/** Transform an AABB without per-instance arrays or corner tuples. */
function transformAabb(
  out: Float32Array,
  local: ArrayLike<number>,
  matrix: ArrayLike<number>,
): boolean {
  const minX = local[0] as number,
    minY = local[1] as number,
    minZ = local[2] as number;
  const maxX = local[3] as number,
    maxY = local[4] as number,
    maxZ = local[5] as number;

  if (isAffine(matrix)) {
    const cx = (minX + maxX) * 0.5,
      cy = (minY + maxY) * 0.5,
      cz = (minZ + maxZ) * 0.5;
    const ex = (maxX - minX) * 0.5,
      ey = (maxY - minY) * 0.5,
      ez = (maxZ - minZ) * 0.5;
    for (let axis = 0; axis < 3; axis += 1) {
      const m0 = matrix[axis] as number,
        m1 = matrix[axis + 4] as number,
        m2 = matrix[axis + 8] as number;
      const center = m0 * cx + m1 * cy + m2 * cz + (matrix[axis + 12] as number);
      const extent = Math.abs(m0) * ex + Math.abs(m1) * ey + Math.abs(m2) * ez;
      out[axis] = center - extent;
      out[axis + 3] = center + extent;
    }
    return isFiniteBounds3(out);
  }

  // Projective/non-affine matrices need the reference corner route. A w
  // interval crossing zero is unbounded, so explicitly return no-cull rather
  // than pretending the finite corner samples enclose the volume.
  let minW = Number.POSITIVE_INFINITY,
    maxW = Number.NEGATIVE_INFINITY;
  out[0] = out[1] = out[2] = Number.POSITIVE_INFINITY;
  out[3] = out[4] = out[5] = Number.NEGATIVE_INFINITY;
  for (let corner = 0; corner < 8; corner += 1) {
    const x = (corner & 1) === 0 ? minX : maxX;
    const y = (corner & 2) === 0 ? minY : maxY;
    const z = (corner & 4) === 0 ? minZ : maxZ;
    const w =
      (matrix[3] as number) * x +
      (matrix[7] as number) * y +
      (matrix[11] as number) * z +
      (matrix[15] as number);
    if (!Number.isFinite(w)) return false;
    if (w < minW) minW = w;
    if (w > maxW) maxW = w;
    if (minW <= 0 && maxW >= 0) return false;
    for (let axis = 0; axis < 3; axis += 1) {
      const projected =
        ((matrix[axis] as number) * x +
          (matrix[axis + 4] as number) * y +
          (matrix[axis + 8] as number) * z +
          (matrix[axis + 12] as number)) /
        w;
      if (!Number.isFinite(projected)) return false;
      if (projected < (out[axis] as number)) out[axis] = projected;
      if (projected > (out[axis + 3] as number)) out[axis + 3] = projected;
    }
  }
  return isFiniteBounds3(out);
}

const composedScratch = mat4.create();
const transformedScratch = new Float32Array(6);

/**
 * Derive the world-space AABB enclosing every instance of a mesh.
 *
 * `undefined` is a conservative signal: the caller must skip CPU culling
 * when an input is missing, malformed, or empty. This prevents an empty
 * `Instances` row from becoming a synthetic identity draw/bounds candidate.
 */
export function deriveInstancesUnionBounds(
  input: DerivedInstancesUnionBoundsInput,
): Float32Array | undefined {
  return writeInstancesUnionBounds(
    undefined,
    input.meshAabb,
    input.entityWorld,
    input.transforms,
    input.entityWorldOffset,
  );
}

/** Scene culling lends its own six words; detached extraction takes ownership of a new result. */
export function writeInstancesUnionBounds(
  output: Float32Array | undefined,
  meshAabb: ArrayLike<number> | undefined,
  entityWorld: ArrayLike<number>,
  transforms: ArrayLike<number> | undefined,
  entityWorldOffset = 0,
): Float32Array | undefined {
  if (
    !isFiniteBounds3(meshAabb) ||
    !finiteMatrix(entityWorld, entityWorldOffset) ||
    transforms === undefined
  ) {
    return undefined;
  }
  if (transforms.length === 0 || transforms.length % 16 !== 0) return undefined;
  const local = meshAabb;
  const union = output ?? new Float32Array(6);
  const composed = composedScratch;
  const transformed = transformedScratch;
  let initialized = false;
  for (let offset = 0; offset < transforms.length; offset += 16) {
    if (!finiteMatrix(transforms, offset)) return undefined;
    mat4.multiply(composed, entityWorld, transforms, offset, entityWorldOffset);
    if (!finiteMatrix(composed) || !transformAabb(transformed, local, composed)) return undefined;
    initialized = includeBox(union, transformed, initialized);
  }
  return initialized && isFiniteBounds3(union) ? union : undefined;
}

export interface InstanceBoundsCacheInspection {
  readonly hits: number;
  readonly misses: number;
  readonly derives: number;
  readonly invalidations: number;
}
