// @forgeax/engine-geometry - Flat 2D filled triangulated shape mesh on XY plane (+Z normal).

import { type AssetError, err, type MeshAsset, type Result } from '@forgeax/engine-types';
import { geometryError, preparePolygon, triangulatePolygon } from './contour';
import { createPrimitiveAttributes, finishPrimitiveMesh, set2, set3 } from './primitive-attributes';
import type { Vec2Point } from './procedural';

export interface ShapeGeometryOptions {
  /** Optional cutout hole loops strictly inside `contour`. */
  readonly holes?: readonly (readonly Vec2Point[])[];
  /** Scale applied to planar XY vertex UVs (default `1`). */
  readonly uvScale?: number;
}

/**
 * Build a flat, single-sided triangulated `MeshAsset` on the XY plane (`z = 0`, `+Z` normal)
 * from a 2D contour (and optional cutout `holes`). Computes valid tangents and AABB.
 */
export function createShapeGeometry(
  contour: readonly Vec2Point[],
  options: ShapeGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const uvScale = options.uvScale ?? 1;
  if (!Number.isFinite(uvScale) || uvScale <= 0) {
    return err(
      geometryError('uvScale', 'must be positive and finite', {
        operation: 'createShapeGeometry',
      }),
    );
  }
  const shape = preparePolygon({ contour, holes: options.holes ?? [] }, 'createShapeGeometry');
  if (!shape.ok) return shape;

  const loops = shape.value;
  const triangles = triangulatePolygon(loops, 'createShapeGeometry');
  if (!triangles.ok) return triangles;

  const flat = loops.flat();
  const vertexCount = flat.length;
  const attrs = createPrimitiveAttributes(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const p = flat[i] as Vec2Point;
    set3(attrs.position, i, p.x, p.y, 0);
    set3(attrs.normal, i, 0, 0, 1);
    set2(attrs.uv, i, p.x * uvScale, p.y * uvScale);
  }

  return finishPrimitiveMesh(attrs, new Uint32Array(triangles.value));
}
