import { type MeshAttributeWindow, meshAttributeWindow } from '@forgeax/engine-geometry';
import type { MeshAsset } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { type ModelingError, modelingError } from './errors';
import { polygonArea } from './polygon2d';

/** One exported mesh of an asset, identified by a stable part id. */
export interface AssetPart {
  readonly id: string;
  readonly mesh: MeshAsset;
}

export interface AssetStatsOptions {
  /**
   * Optional square texel-centre grid resolution for on-demand UV analysis (`uvCoverage`,
   * `uvOverlap`, `uvOutOfRange`, `texelSpread`, `uvDegenerateTriangles`, and per-material UV
   * coverage/overlap). Omitted by default so `assetStats` reads O(parts + submeshes) counts and
   * buffer sizes without scanning vertices or rasterizing UVs.
   */
  readonly uvGridSize?: number;
  /**
   * Optional on-demand world-space degenerate triangle scan (`degenerateTriangles`).
   * Omitted/false by default so `assetStats` stays O(parts + submeshes) without per-triangle scans.
   */
  readonly checkDegenerate?: boolean;
}

/**
 * Facts of one used material slot, namespaced per part as `${partId}/${slotName}`.
 *
 * When `options.uvGridSize` is requested, also carries per-slot `uvCoverage` and `uvOverlap`.
 */
export interface AssetMaterialUv {
  readonly material: string;
  readonly triangles: number;
  readonly uvCoverage?: number;
  readonly uvOverlap?: number;
}

/**
 * Measured facts of a finished asset.
 *
 * Lightweight by default (O(parts + submeshes), zero per-triangle allocation, works on plain,
 * `interleaved`, `static-streams`, and `ArrayBuffer` attribute layouts via `meshAttributeWindow`):
 * - `parts` / `triangles` / `vertices` / `materials` / `perMaterial`
 * - `rawBytes`: real vertex and index buffers as stored.
 *
 * On-demand geometry scan (`checkDegenerate: true`, or alongside `uvGridSize`):
 * - `degenerateTriangles`: world-space zero-area / collinear triangles only (never conflated with UV).
 *
 * On-demand UV rasterization (only computed when `options.uvGridSize` is passed):
 * - `uvCoverage`: fraction of texel centres of an N x N grid over [0,1]^2 hit by at least one UV
 *   triangle. In [0, 1].
 * - `uvOverlap`: texels hit by two or more triangles divided by texels hit by one or more; 0 when
 *   nothing is hit. Shared edges do not count (top-left fill rule).
 * - `uvOutOfRange`: fraction of the summed UV triangle area lying outside [0,1]^2. In [0, 1].
 * - `texelSpread`: max / min texel density over non-degenerate triangles, density being
 *   sqrt(uvArea / worldArea). 1 when no triangle is measurable.
 * - `uvDegenerateTriangles`: UV-space zero-area / collinear triangles only.
 */
export interface AssetStats {
  readonly parts: number;
  readonly triangles: number;
  readonly vertices: number;
  readonly materials: number;
  readonly perMaterial: readonly AssetMaterialUv[];
  readonly rawBytes: number;
  readonly degenerateTriangles?: number;
  readonly uvCoverage?: number;
  readonly uvOverlap?: number;
  readonly uvOutOfRange?: number;
  readonly texelSpread?: number;
  readonly uvDegenerateTriangles?: number;
}

/**
 * Bytes of one baked map: RGBA8 texels, the packed mip chain counted with the same halving as the
 * texture writer.
 */
export function textureBytes(width: number, height: number, mips: boolean): number {
  let w = width;
  let h = height;
  let texels = w * h;
  while (mips && !(w === 1 && h === 1)) {
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
    texels += w * h;
  }
  return texels * 4;
}

/** Relative tolerance on a triangle's doubled area against its squared edge lengths. */
const DEGENERATE_RELATIVE_AREA = 1e-12;
const MIN_UV_GRID_SIZE = 8;
const MAX_UV_GRID_SIZE = 4096;

type Point = readonly [number, number];

interface HalfPlane {
  readonly axis: 0 | 1;
  readonly value: number;
  readonly keepAbove: boolean;
}

const UNIT_SQUARE: readonly HalfPlane[] = [
  { axis: 0, value: 0, keepAbove: true },
  { axis: 0, value: 1, keepAbove: false },
  { axis: 1, value: 0, keepAbove: true },
  { axis: 1, value: 1, keepAbove: false },
];

function square(x: number): number {
  return x * x;
}

function isInside(p: Point, h: HalfPlane): boolean {
  return h.keepAbove ? p[h.axis] >= h.value : p[h.axis] <= h.value;
}

function crossing(a: Point, b: Point, h: HalfPlane): Point {
  const t = (h.value - a[h.axis]) / (b[h.axis] - a[h.axis]);
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

/** Area of a UV triangle inside the unit square by Sutherland-Hodgman clipping. */
function clippedUnitArea(a: Point, b: Point, c: Point): number {
  let poly: Point[] = [a, b, c];
  for (const h of UNIT_SQUARE) {
    const next: Point[] = [];
    for (let i = 0; i < poly.length; i++) {
      const cur = poly[i] as Point;
      const prev = poly[(i + poly.length - 1) % poly.length] as Point;
      const curIn = isInside(cur, h);
      const prevIn = isInside(prev, h);
      if (curIn) {
        if (!prevIn) next.push(crossing(prev, cur, h));
        next.push(cur);
      } else if (prevIn) {
        next.push(crossing(prev, cur, h));
      }
    }
    poly = next;
    if (poly.length < 3) return 0;
  }
  return polygonArea(poly);
}

/**
 * Marks every texel centre of an n x n grid over [0,1]^2 covered by the UV triangle. Counts
 * saturate at 2. A centre exactly on an edge belongs to exactly one of two triangles sharing that
 * edge (top-left rule), so a shared edge never produces overlap.
 */
function rasterize(grid: Uint8Array, n: number, a: Point, b: Point, c: Point): void {
  const twice = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (twice === 0 || !Number.isFinite(twice)) return;
  const [p, q, r] = twice > 0 ? [a, b, c] : [a, c, b];
  const edges = [
    [p, q],
    [q, r],
    [r, p],
  ].map(([f, t]) => {
    const f0 = f as Point;
    const t0 = t as Point;
    const dy = t0[1] - f0[1];
    const topLeft = dy > 0 || (dy === 0 && t0[0] < f0[0]);
    return { fx: f0[0], fy: f0[1], dx: t0[0] - f0[0], dy, topLeft };
  });
  const minX = Math.min(p[0], q[0], r[0]);
  const maxX = Math.max(p[0], q[0], r[0]);
  const minY = Math.min(p[1], q[1], r[1]);
  const maxY = Math.max(p[1], q[1], r[1]);
  const i0 = Math.max(0, Math.ceil(minX * n - 0.5));
  const i1 = Math.min(n - 1, Math.floor(maxX * n - 0.5));
  const j0 = Math.max(0, Math.ceil(minY * n - 0.5));
  const j1 = Math.min(n - 1, Math.floor(maxY * n - 0.5));
  for (let j = j0; j <= j1; j++) {
    const y = (j + 0.5) / n;
    for (let i = i0; i <= i1; i++) {
      const x = (i + 0.5) / n;
      let inside = true;
      for (const e of edges) {
        const side = e.dx * (y - e.fy) - e.dy * (x - e.fx);
        if (side < 0 || (side === 0 && !e.topLeft)) {
          inside = false;
          break;
        }
      }
      const index = j * n + i;
      if (inside && (grid[index] ?? 0) < 2) grid[index] = (grid[index] ?? 0) + 1;
    }
  }
}

function gridCoverage(grid: Uint8Array): { readonly coverage: number; readonly overlap: number } {
  let covered = 0;
  let doubled = 0;
  for (const count of grid) {
    if (count >= 1) covered++;
    if (count >= 2) doubled++;
  }
  return {
    coverage: covered / grid.length,
    overlap: covered === 0 ? 0 : doubled / covered,
  };
}

function invalid(reason: string, detail: Record<string, unknown> = {}): ModelingError {
  return modelingError(
    'model-invalid-argument',
    'asset parts with readable position streams, triangle topologies and in-range submeshes (and finite uv0 when uvGridSize is requested)',
    { reason, ...detail },
  );
}

interface MaterialAccumulator {
  triangles: number;
  readonly grid?: Uint8Array;
}

interface Accumulator {
  readonly gridSize?: number;
  readonly grid?: Uint8Array;
  readonly checkDegenerate: boolean;
  readonly materials: Map<string, MaterialAccumulator>;
  triangles: number;
  uvArea: number;
  uvInsideArea: number;
  degenerate: number;
  uvDegenerate: number;
  minDensity: number;
  maxDensity: number;
}

function validFloatWindow(
  attrView: MeshAttributeWindow | undefined,
  expectedComponents: number,
  expectedCount?: number,
): attrView is MeshAttributeWindow & { readonly data: Float32Array } {
  if (attrView === undefined) return false;
  if (!(attrView.data instanceof Float32Array)) return false;
  if (attrView.components !== expectedComponents) return false;
  if (!Number.isInteger(attrView.count) || attrView.count <= 0) return false;
  if (expectedCount !== undefined && attrView.count !== expectedCount) return false;
  return (
    attrView.offset + (attrView.count - 1) * attrView.stride + expectedComponents <=
    attrView.data.length
  );
}

function allFiniteWindow(attrView: MeshAttributeWindow & { readonly data: Float32Array }): boolean {
  const { data, offset, stride, components, count } = attrView;
  for (let i = 0; i < count; i++) {
    const base = offset + i * stride;
    for (let c = 0; c < components; c++) {
      if (!Number.isFinite(data[base + c])) return false;
    }
  }
  return true;
}

function measureTriangle(
  pos: MeshAttributeWindow & { readonly data: Float32Array },
  uv: (MeshAttributeWindow & { readonly data: Float32Array }) | undefined,
  ia: number,
  ib: number,
  ic: number,
  acc: Accumulator,
  material: MaterialAccumulator,
): void {
  const pd = pos.data;
  const ba = pos.offset + ia * pos.stride;
  const bb = pos.offset + ib * pos.stride;
  const bc = pos.offset + ic * pos.stride;
  const ax = pd[ba] as number;
  const ay = pd[ba + 1] as number;
  const az = pd[ba + 2] as number;
  const e1x = (pd[bb] as number) - ax;
  const e1y = (pd[bb + 1] as number) - ay;
  const e1z = (pd[bb + 2] as number) - az;
  const e2x = (pd[bc] as number) - ax;
  const e2y = (pd[bc + 1] as number) - ay;
  const e2z = (pd[bc + 2] as number) - az;
  const cx = e1y * e2z - e1z * e2y;
  const cy = e1z * e2x - e1x * e2z;
  const cz = e1x * e2y - e1y * e2x;
  const worldTwice = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const worldSq =
    e1x * e1x +
    e1y * e1y +
    e1z * e1z +
    e2x * e2x +
    e2y * e2y +
    e2z * e2z +
    square(e2x - e1x) +
    square(e2y - e1y) +
    square(e2z - e1z);

  const worldDegenerate = worldTwice <= DEGENERATE_RELATIVE_AREA * worldSq;
  if (worldDegenerate) acc.degenerate++;
  if (uv === undefined || acc.gridSize === undefined || acc.grid === undefined) return;

  const ud = uv.data;
  const uaBase = uv.offset + ia * uv.stride;
  const ubBase = uv.offset + ib * uv.stride;
  const ucBase = uv.offset + ic * uv.stride;
  const ua: Point = [ud[uaBase] as number, ud[uaBase + 1] as number];
  const ub: Point = [ud[ubBase] as number, ud[ubBase + 1] as number];
  const uc: Point = [ud[ucBase] as number, ud[ucBase + 1] as number];
  const du0 = ub[0] - ua[0];
  const du1 = ub[1] - ua[1];
  const dv0 = uc[0] - ua[0];
  const dv1 = uc[1] - ua[1];
  const uvTwice = Math.abs(du0 * dv1 - du1 * dv0);
  const uvSq =
    square(du0) + square(du1) + square(dv0) + square(dv1) + square(dv0 - du0) + square(dv1 - du1);

  acc.uvArea += uvTwice / 2;
  acc.uvInsideArea += clippedUnitArea(ua, ub, uc);
  rasterize(acc.grid, acc.gridSize, ua, ub, uc);
  if (material.grid !== undefined) rasterize(material.grid, acc.gridSize, ua, ub, uc);
  const uvDegenerate = uvTwice <= DEGENERATE_RELATIVE_AREA * uvSq;
  if (uvDegenerate) acc.uvDegenerate++;
  if (worldDegenerate || uvDegenerate) return;
  const density = Math.sqrt(uvTwice / worldTwice);
  if (density < acc.minDensity) acc.minDensity = density;
  if (density > acc.maxDensity) acc.maxDensity = density;
}

function scanTriangles(
  part: AssetPart,
  start: number,
  span: number,
  step: 1 | 3,
  posWindow: MeshAttributeWindow & { readonly data: Float32Array },
  uvWindow: (MeshAttributeWindow & { readonly data: Float32Array }) | undefined,
  acc: Accumulator,
  material: MaterialAccumulator,
): ModelingError | undefined {
  const { indices } = part.mesh;
  const vertexCount = posWindow.count;
  // Absolute area and UV coverage are independent of strip winding.
  for (let k = start; k + 2 < start + span; k += step) {
    const ia = indices === undefined ? k : indices[k];
    const ib = indices === undefined ? k + 1 : indices[k + 1];
    const ic = indices === undefined ? k + 2 : indices[k + 2];
    if (
      ia === undefined ||
      ib === undefined ||
      ic === undefined ||
      !(ia >= 0 && ia < vertexCount && ib >= 0 && ib < vertexCount && ic >= 0 && ic < vertexCount)
    ) {
      return invalid('index-out-of-range', { part: part.id });
    }
    measureTriangle(posWindow, uvWindow, ia, ib, ic, acc, material);
  }
  return undefined;
}

function measureSubmeshes(
  part: AssetPart,
  acc: Accumulator,
  posWindow: MeshAttributeWindow & { readonly data: Float32Array },
  uvWindow: (MeshAttributeWindow & { readonly data: Float32Array }) | undefined,
): Result<number, ModelingError> {
  const { mesh } = part;
  const vertexCount = posWindow.count;
  const indexed = mesh.indices !== undefined;
  const total = mesh.indices?.length ?? vertexCount;
  let runningVertexOffset = 0;

  for (const sub of mesh.submeshes) {
    if (sub.topology !== 'triangle-list' && sub.topology !== 'triangle-strip') {
      return err(invalid('topology', { part: part.id, topology: sub.topology }));
    }
    const slot = mesh.materialSlots[sub.materialSlot];
    if (slot === undefined) return err(invalid('material-slot', { part: part.id }));
    const key = `${part.id}/${slot.slotName}`;
    let material = acc.materials.get(key);
    if (material === undefined) {
      material =
        acc.gridSize === undefined
          ? { triangles: 0 }
          : { triangles: 0, grid: new Uint8Array(acc.gridSize * acc.gridSize) };
      acc.materials.set(key, material);
    }
    const span = indexed ? sub.indexCount : sub.vertexCount;
    const start = indexed ? sub.indexOffset : runningVertexOffset;
    if (!indexed) runningVertexOffset += span;
    if (!validSubmeshRange(start, span, total)) {
      return err(invalid('submesh-range', { part: part.id }));
    }
    if (sub.topology === 'triangle-list' && span % 3 !== 0) {
      return err(invalid('triangle-list-count', { part: part.id }));
    }
    const subTriangles = sub.topology === 'triangle-list' ? span / 3 : Math.max(0, span - 2);
    acc.triangles += subTriangles;
    material.triangles += subTriangles;
    if (acc.checkDegenerate || acc.gridSize !== undefined) {
      const issue = scanTriangles(
        part,
        start,
        span,
        sub.topology === 'triangle-list' ? 3 : 1,
        posWindow,
        uvWindow,
        acc,
        material,
      );
      if (issue !== undefined) return err(issue);
    }
  }
  return ok(vertexCount);
}

function validSubmeshRange(start: number, span: number, total: number): boolean {
  return (
    Number.isInteger(start) &&
    Number.isInteger(span) &&
    start >= 0 &&
    span >= 0 &&
    start + span <= total
  );
}

function measurePart(part: AssetPart, acc: Accumulator): Result<number, ModelingError> {
  const { mesh } = part;
  const posWindow = meshAttributeWindow(mesh, 'position');
  if (!validFloatWindow(posWindow, 3)) {
    return err(invalid('position-stream', { part: part.id }));
  }
  const vertexCount = posWindow.count;
  const needTriangleScan = acc.checkDegenerate || acc.gridSize !== undefined;
  if (needTriangleScan && !allFiniteWindow(posWindow)) {
    return err(invalid('position-stream', { part: part.id }));
  }
  let uvWindow: (MeshAttributeWindow & { readonly data: Float32Array }) | undefined;
  if (acc.gridSize !== undefined) {
    const rawUv = meshAttributeWindow(mesh, 'uv');
    if (!validFloatWindow(rawUv, 2, vertexCount) || !allFiniteWindow(rawUv)) {
      return err(invalid('uv0-stream', { part: part.id }));
    }
    uvWindow = rawUv;
  }
  if (mesh.submeshes.length === 0) return err(invalid('no-submeshes', { part: part.id }));
  return measureSubmeshes(part, acc, posWindow, uvWindow);
}

/**
 * Measures a finished asset made of one or more exported parts.
 *
 * Lightweight by default: O(parts + submeshes) with zero per-triangle allocation, reading counts
 * directly through `meshAttributeWindow` (supports plain, `interleaved`, `static-streams`, and
 * `ArrayBuffer` layouts). Pass `{ checkDegenerate: true }` for on-demand streaming world-space
 * degeneracy counts, or `{ uvGridSize }` for on-demand UV coverage/overlap/outOfRange/texelSpread
 * and separate `uvDegenerateTriangles` analysis.
 */
export function assetStats(
  parts: readonly AssetPart[],
  options: AssetStatsOptions = {},
): Result<AssetStats, ModelingError> {
  const gridSize = options.uvGridSize;
  if (
    gridSize !== undefined &&
    (!Number.isInteger(gridSize) || gridSize < MIN_UV_GRID_SIZE || gridSize > MAX_UV_GRID_SIZE)
  ) {
    return err(invalid('uv-grid-size', { value: gridSize }));
  }
  if (parts.length === 0) return err(invalid('no-parts'));
  const checkDegenerate = options.checkDegenerate === true;
  const acc: Accumulator = {
    ...(gridSize === undefined ? {} : { gridSize, grid: new Uint8Array(gridSize * gridSize) }),
    checkDegenerate,
    materials: new Map<string, MaterialAccumulator>(),
    triangles: 0,
    uvArea: 0,
    uvInsideArea: 0,
    degenerate: 0,
    uvDegenerate: 0,
    minDensity: Number.POSITIVE_INFINITY,
    maxDensity: 0,
  };
  let vertices = 0;
  let rawBytes = 0;
  for (const part of parts) {
    const partResult = measurePart(part, acc);
    if (!partResult.ok) return partResult;
    vertices += partResult.value;
    rawBytes += part.mesh.vertices.byteLength + (part.mesh.indices?.byteLength ?? 0);
  }
  if (acc.grid === undefined) {
    const perMaterial: AssetMaterialUv[] = [...acc.materials].map(([material, entry]) => ({
      material,
      triangles: entry.triangles,
    }));
    return ok({
      parts: parts.length,
      triangles: acc.triangles,
      vertices,
      materials: acc.materials.size,
      perMaterial,
      rawBytes,
      ...(checkDegenerate ? { degenerateTriangles: acc.degenerate } : {}),
    });
  }
  const texelSpread =
    acc.maxDensity > 0 && acc.minDensity > 0 ? acc.maxDensity / acc.minDensity : 1;
  const whole = gridCoverage(acc.grid);
  const outside = acc.uvArea > 0 ? (acc.uvArea - acc.uvInsideArea) / acc.uvArea : 0;
  const perMaterial: AssetMaterialUv[] = [...acc.materials].map(([material, raster]) => {
    const own = gridCoverage(raster.grid as Uint8Array);
    return {
      material,
      triangles: raster.triangles,
      uvCoverage: own.coverage,
      uvOverlap: own.overlap,
    };
  });
  return ok({
    parts: parts.length,
    triangles: acc.triangles,
    vertices,
    materials: acc.materials.size,
    uvCoverage: whole.coverage,
    uvOverlap: whole.overlap,
    uvOutOfRange: Math.min(1, Math.max(0, outside)),
    perMaterial,
    texelSpread,
    degenerateTriangles: acc.degenerate,
    uvDegenerateTriangles: acc.uvDegenerate,
    rawBytes,
  });
}
