import { type EditMesh, FACE_FLOAT } from '../mesh';

/**
 * Shared bake cage constants, base triangle metadata shape, and floater-face helper.
 * Cage resolution, hard-edge blending, direction-field interpolation, steep-wall estimation,
 * and hovering stray analysis live in the Rust kernel (`bake/full_cage.rs`, `bake/full.rs`).
 */

/** Floater faces of a detail: the floater tag's faces and floating detail shells. */
export function floaterFaces(mesh: EditMesh, tag: string | undefined): Uint8Array {
  const out = new Uint8Array(mesh.faceHighWater);
  const t = tag === undefined ? -1 : mesh.tagNames.indexOf(tag);
  for (const f of mesh.faces()) {
    const floating = ((mesh.fFlags[f] as number) & FACE_FLOAT) !== 0;
    if (floating || (t >= 0 && mesh.hasTag(f, t))) out[f] = 1;
  }
  return out;
}

export interface BaseTriangles {
  readonly position: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  /** Per triangle: group index. */
  readonly group: Int32Array;
  readonly averaged: Float64Array;
  readonly shading: Float64Array;
  readonly face: Float64Array;
  /** Per triangle: its face carries the group's `{ face: tag }` direction tag. */
  readonly tagged: Uint8Array;
}

/** Smallest cosine between a corresponding detail triangle and the ray direction. */
export const FACING_MIN = 0.1;
