import { ok, type Result } from '@forgeax/engine-types';
import { type RayReferenceError, rayReferenceFailure } from './scene.js';
import {
  distanceFieldTexel,
  type MeshDistanceField,
  validateMeshDistanceField,
} from './sdf-geom-helpers.js';

/** Private packed storage captured by an exact asset-version owner. */
export class SdfFieldUpload {
  readonly #words: Uint32Array;
  private constructor(
    readonly field: MeshDistanceField,
    words: Uint32Array,
  ) {
    this.#words = words;
  }

  static capture(field: MeshDistanceField): Result<SdfFieldUpload, RayReferenceError> {
    if (!validateMeshDistanceField(field).ok)
      return rayReferenceFailure('invalid or incomplete SDF payload');
    const words = packGeometricField(field, 4_194_304);
    return words === null
      ? rayReferenceFailure('SDF sample memory exceeds 16 MiB', true)
      : ok(new SdfFieldUpload(field, words));
  }

  get length(): number {
    return this.#words.length;
  }

  copyInto(target: Uint32Array, offset: number): void {
    target.set(this.#words, offset);
  }
}

/** Geometric uploads stay linear f32; storage indirection does not alter their GPU decoder. */
export function packGeometricField(field: MeshDistanceField, maxWords: number): Uint32Array | null {
  const [nx, ny, nz] = field.dimensions,
    count = nx * ny * nz;
  if (count > maxWords) return null;
  const values = new Float32Array(count);
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++)
        values[(z * ny + y) * nx + x] = distanceFieldTexel(field, x, y, z);
  return new Uint32Array(values.buffer);
}
