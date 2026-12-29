import { type AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { geometryError, type Vec3Point } from './geometry-error';
import { type MeshAttributeWindow, meshAttributeWindow } from './mesh-storage';

const cross3 = (a: Vec3Point, b: Vec3Point): Vec3Point => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

import { decodeTangentFrame32 } from './tangent-frame32';

/** Triangle-list data in mesh-local coordinates and draw order. */
export interface MeshTriangleData {
  readonly triangleIndex: number;
  readonly indices: readonly [number, number, number];
  readonly centroid: Vec3Point;
  readonly area: number;
  readonly normal: Vec3Point | null;
  readonly tangentW: readonly [number, number, number] | null;
}

function invalid(field: string, reason: string) {
  return err(geometryError(field, reason, { operation: 'readMeshTriangles' }));
}

function point(window: MeshAttributeWindow, vertex: number): Vec3Point {
  const offset = window.offset + vertex * window.stride;
  return [
    window.data[offset] as number,
    window.data[offset + 1] as number,
    window.data[offset + 2] as number,
  ];
}

function face(a: Vec3Point, b: Vec3Point, c: Vec3Point) {
  const [x, y, z] = cross3(
    [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
    [c[0] - a[0], c[1] - a[1], c[2] - a[2]],
  );
  const doubleArea = Math.hypot(x, y, z);
  const centroid: Vec3Point = [
    (a[0] + b[0] + c[0]) / 3,
    (a[1] + b[1] + c[1]) / 3,
    (a[2] + b[2] + c[2]) / 3,
  ];
  const normal: Vec3Point | null =
    doubleArea === 0 ? null : [x / doubleArea, y / doubleArea, z / doubleArea];
  return { centroid, area: doubleArea / 2, normal };
}

function tangentReader(mesh: MeshAsset, count: number) {
  const frame = meshAttributeWindow(mesh, 'tangentFrame');
  if (frame) {
    if (frame.count !== count) return undefined;
    const scratch: number[] = [];
    return (i: number) => {
      decodeTangentFrame32(frame.data[frame.offset + i * frame.stride] as number, scratch);
      return scratch[6] as number;
    };
  }
  const t = meshAttributeWindow(mesh, 'tangent');
  if (!t) return null;
  if (t.count !== count || t.components !== 4) return undefined;
  return (i: number) => t.data[t.offset + i * t.stride + 3] as number;
}

function offset(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function resolveTriangleRange(
  mesh: MeshAsset,
  submeshIndex: number,
  firstTriangle: number,
  triangleCount: number | undefined,
): Result<
  { readonly position: MeshAttributeWindow; readonly start: number; readonly count: number },
  AssetError
> {
  const sub = mesh.submeshes[submeshIndex];
  if (!offset(submeshIndex) || !sub || sub.topology !== 'triangle-list')
    return invalid('submeshIndex', 'expected a triangle-list submesh');
  const position = meshAttributeWindow(mesh, 'position');
  if (!position || position.components !== 3 || !offset(position.count))
    return invalid('position', 'expected xyz vertices');
  const { indices } = mesh;
  const start = indices === undefined ? 0 : sub.indexOffset;
  const corners = indices === undefined ? sub.vertexCount : sub.indexCount;
  if (
    !offset(start) ||
    !offset(corners / 3) ||
    start + corners > (indices?.length ?? position.count)
  )
    return invalid('submesh', 'invalid triangle-list range');
  const count = triangleCount ?? corners / 3 - firstTriangle;
  if (!offset(firstTriangle) || !offset(count) || firstTriangle + count > corners / 3)
    return invalid('range', 'triangle range outside submesh');
  return ok({ position, start, count });
}

function readTriangleRow(
  indices: MeshAsset['indices'],
  position: MeshAttributeWindow,
  w: ((i: number) => number) | null,
  start: number,
  triangleIndex: number,
): Result<MeshTriangleData, AssetError> {
  const i = start + 3 * triangleIndex;
  const a = indices?.[i] ?? i;
  const b = indices?.[i + 1] ?? i + 1;
  const c = indices?.[i + 2] ?? i + 2;
  if (Math.max(a, b, c) >= position.count)
    return invalid('indices', 'vertex outside position channel');
  return ok({
    triangleIndex,
    indices: [a, b, c],
    ...face(point(position, a), point(position, b), point(position, c)),
    tangentW: w === null ? null : [w(a), w(b), w(c)],
  });
}

/** Read a zero-based range from one triangle-list submesh, without expanding the full mesh.
 * An omitted count includes the remaining triangles. */
export function readMeshTriangles(
  mesh: MeshAsset,
  submeshIndex = 0,
  firstTriangle = 0,
  triangleCount?: number,
): Result<readonly MeshTriangleData[], AssetError> {
  const range = resolveTriangleRange(mesh, submeshIndex, firstTriangle, triangleCount);
  if (!range.ok) return range;
  const { position, start, count } = range.value;
  const w = tangentReader(mesh, position.count);
  if (w === undefined) return invalid('tangent', 'expected one tangent per position');
  const rows: MeshTriangleData[] = [];
  for (let t = firstTriangle; t < firstTriangle + count; t++) {
    const row = readTriangleRow(mesh.indices, position, w, start, t);
    if (!row.ok) return row;
    rows.push(row.value);
  }
  return ok(rows);
}
