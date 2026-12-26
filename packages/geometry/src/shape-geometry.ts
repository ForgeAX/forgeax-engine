// @forgeax/engine-geometry - Flat or watertight-subdivided 2D filled triangulated shape mesh on XY plane (+Z normal).

import { type AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { geometryError, preparePolygon, triangulatePolygon } from './contour';
import { createPrimitiveAttributes, finishPrimitiveMesh, set2, set3 } from './primitive-attributes';
import type { Vec2Point } from './procedural';

const MAX_SUBDIVISION_PASSES = 8;
const MAX_SUBDIVIDED_TRIANGLES = 65_536;

export interface ShapeGeometryOptions {
  /** Optional cutout hole loops strictly inside `contour`. */
  readonly holes?: readonly (readonly Vec2Point[])[];
  /** Scale applied to planar XY vertex UVs (default `1`). */
  readonly uvScale?: number;
  /**
   * Optional maximum triangle edge length in meters (`> 0`). When set, applies watertight
   * edge-midpoint refinement (zero T-junctions) so the filled silhouette can be smoothly bent
   * or cupped in 3D via `displaceGeometry`.
   */
  readonly maxEdgeLength?: number;
  /**
   * When `true`, normalizes vertex UVs across the contour AABB into `[0, 1]^2` (then scales by
   * `uvScale`) instead of using raw XY coordinates (default `false`).
   */
  readonly normalizeUvs?: boolean;
}

function edgeMidpointIndex(
  a: number,
  b: number,
  points: Vec2Point[],
  splitMap: Map<string, number>,
): number {
  const key = a < b ? `${a}:${b}` : `${b}:${a}`;
  const existing = splitMap.get(key);
  if (existing !== undefined) return existing;
  const pa = points[a] as Vec2Point;
  const pb = points[b] as Vec2Point;
  const idx = points.length;
  points.push({ x: (pa.x + pb.x) * 0.5, y: (pa.y + pb.y) * 0.5 });
  splitMap.set(key, idx);
  return idx;
}

function splitOneEdgeTriangle(out: number[], a: number, b: number, c: number, mab: number): void {
  out.push(a, mab, c, mab, b, c);
}

function splitTwoEdgeTriangle(
  out: number[],
  a: number,
  b: number,
  c: number,
  mab: number,
  mbc: number,
  points: readonly Vec2Point[],
): void {
  const pa = points[a] as Vec2Point;
  const pc = points[c] as Vec2Point;
  const pmab = points[mab] as Vec2Point;
  const pmbc = points[mbc] as Vec2Point;
  const d1 = (pmab.x - pc.x) ** 2 + (pmab.y - pc.y) ** 2;
  const d2 = (pmbc.x - pa.x) ** 2 + (pmbc.y - pa.y) ** 2;
  out.push(mab, b, mbc);
  if (d1 <= d2) {
    out.push(a, mab, c, mab, mbc, c);
  } else {
    out.push(a, mab, mbc, a, mbc, c);
  }
}

function refineTrianglePass(
  points: Vec2Point[],
  indices: readonly number[],
  maxEdgeSq: number,
): { readonly indices: number[]; readonly splitAny: boolean } {
  const splitMap = new Map<string, number>();
  const triCount = indices.length / 3;
  for (let t = 0; t < triCount; t++) {
    const o = t * 3;
    const i0 = indices[o] as number;
    const i1 = indices[o + 1] as number;
    const i2 = indices[o + 2] as number;
    const edges: readonly (readonly [number, number])[] = [
      [i0, i1],
      [i1, i2],
      [i2, i0],
    ];
    for (const [u, v] of edges) {
      const pu = points[u] as Vec2Point;
      const pv = points[v] as Vec2Point;
      const dx = pu.x - pv.x;
      const dy = pu.y - pv.y;
      if (dx * dx + dy * dy > maxEdgeSq) {
        edgeMidpointIndex(u, v, points, splitMap);
      }
    }
  }
  if (splitMap.size === 0) return { indices: Array.from(indices), splitAny: false };

  const lookup = (u: number, v: number) => splitMap.get(u < v ? `${u}:${v}` : `${v}:${u}`);
  const out: number[] = [];
  for (let t = 0; t < triCount; t++) {
    const o = t * 3;
    const i0 = indices[o] as number;
    const i1 = indices[o + 1] as number;
    const i2 = indices[o + 2] as number;
    const m01 = lookup(i0, i1);
    const m12 = lookup(i1, i2);
    const m20 = lookup(i2, i0);
    const mask =
      (m01 !== undefined ? 1 : 0) | (m12 !== undefined ? 2 : 0) | (m20 !== undefined ? 4 : 0);
    if (mask === 0) out.push(i0, i1, i2);
    else if (mask === 7) {
      const a = m01 as number;
      const b = m12 as number;
      const c = m20 as number;
      out.push(i0, a, c, a, i1, b, c, b, i2, a, b, c);
    } else if (mask === 1) splitOneEdgeTriangle(out, i0, i1, i2, m01 as number);
    else if (mask === 2) splitOneEdgeTriangle(out, i1, i2, i0, m12 as number);
    else if (mask === 4) splitOneEdgeTriangle(out, i2, i0, i1, m20 as number);
    else if (mask === 3)
      splitTwoEdgeTriangle(out, i0, i1, i2, m01 as number, m12 as number, points);
    else if (mask === 6)
      splitTwoEdgeTriangle(out, i1, i2, i0, m12 as number, m20 as number, points);
    else splitTwoEdgeTriangle(out, i2, i0, i1, m20 as number, m01 as number, points);
  }
  return { indices: out, splitAny: true };
}

function subdivideShapeWatertight(
  points: Vec2Point[],
  indices: number[],
  maxEdgeLength: number,
): number[] {
  const maxEdgeSq = maxEdgeLength * maxEdgeLength;
  let current = indices;
  for (let pass = 0; pass < MAX_SUBDIVISION_PASSES; pass++) {
    if (current.length / 3 >= MAX_SUBDIVIDED_TRIANGLES) break;
    const next = refineTrianglePass(points, current, maxEdgeSq);
    current = next.indices;
    if (!next.splitAny) break;
  }
  return current;
}

function validateShapeOptions(options: ShapeGeometryOptions): Result<
  {
    readonly uvScale: number;
    readonly maxEdgeLength: number | undefined;
    readonly normalizeUvs: boolean;
  },
  AssetError
> {
  const uvScale = options.uvScale ?? 1;
  if (!Number.isFinite(uvScale) || uvScale <= 0) {
    return err(
      geometryError('uvScale', 'must be positive and finite', {
        operation: 'createShapeGeometry',
      }),
    );
  }
  if (
    options.maxEdgeLength !== undefined &&
    (!Number.isFinite(options.maxEdgeLength) || options.maxEdgeLength <= 0)
  ) {
    return err(
      geometryError('maxEdgeLength', 'must be positive and finite', {
        operation: 'createShapeGeometry',
      }),
    );
  }
  return ok({
    uvScale,
    maxEdgeLength: options.maxEdgeLength,
    normalizeUvs: options.normalizeUvs === true,
  });
}

function computeUvMapping(
  points: readonly Vec2Point[],
  normalizeUvs: boolean,
): {
  readonly minX: number;
  readonly minY: number;
  readonly invSpanX: number;
  readonly invSpanY: number;
} {
  if (!normalizeUvs || points.length === 0) {
    return { minX: 0, minY: 0, invSpanX: 1, invSpanY: 1 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX,
    minY,
    invSpanX: maxX - minX > 1e-8 ? 1 / (maxX - minX) : 1,
    invSpanY: maxY - minY > 1e-8 ? 1 / (maxY - minY) : 1,
  };
}

/**
 * Build a flat (or watertight-subdivided), single-sided triangulated `MeshAsset` on the XY plane
 * (`z = 0`, `+Z` normal) from a 2D contour (and optional cutout `holes`). Computes valid tangents
 * and AABB. Pass `maxEdgeLength` to refine interior triangles for smooth 3D bending via `displaceGeometry`.
 */
export function createShapeGeometry(
  contour: readonly Vec2Point[],
  options: ShapeGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const valid = validateShapeOptions(options);
  if (!valid.ok) return valid;
  const { uvScale, maxEdgeLength, normalizeUvs } = valid.value;

  const shape = preparePolygon({ contour, holes: options.holes ?? [] }, 'createShapeGeometry');
  if (!shape.ok) return shape;

  const loops = shape.value;
  const triangles = triangulatePolygon(loops, 'createShapeGeometry');
  if (!triangles.ok) return triangles;

  const points: Vec2Point[] = loops.flat();
  const finalIndices =
    maxEdgeLength !== undefined
      ? subdivideShapeWatertight(points, triangles.value, maxEdgeLength)
      : triangles.value;

  const { minX, minY, invSpanX, invSpanY } = computeUvMapping(points, normalizeUvs);
  const vertexCount = points.length;
  const attrs = createPrimitiveAttributes(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const p = points[i] as Vec2Point;
    set3(attrs.position, i, p.x, p.y, 0);
    set3(attrs.normal, i, 0, 0, 1);
    const u = normalizeUvs ? (p.x - minX) * invSpanX : p.x;
    const v = normalizeUvs ? (p.y - minY) * invSpanY : p.y;
    set2(attrs.uv, i, u * uvScale, v * uvScale);
  }

  return finishPrimitiveMesh(attrs, new Uint32Array(finalIndices));
}
