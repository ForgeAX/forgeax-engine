import type { AssetError, MeshAsset, Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { meshFromInterleaved } from './box';
import { geometryError, triangulatePolygon } from './contour';
import type { Vec2Point, Vec3Point } from './procedural';

export interface PolygonRing {
  readonly v: number;
  readonly points: readonly Vec3Point[];
  readonly section: readonly (readonly Vec2Point[])[];
  /** Optional deduplicated 2D loops for end caps when bevel offsetting collapses edges. */
  readonly capSection?: readonly (readonly Vec2Point[])[];
  /** Optional 3D points matching `capSection.flat()` for end caps. */
  readonly capPoints?: readonly Vec3Point[];
}

export interface PolygonMeshOptions {
  /**
   * Maximum dihedral angle in radians between adjacent wall faces that share
   * smooth-averaged normals. Faces meeting at an angle above this threshold
   * stay crisp, and cap rims always remain crisp. Defaults to `Math.PI / 4`
   * (45 degrees). Pass `0` for fully flat-shaded walls.
   */
  readonly creaseAngleRad?: number;
  /** Whether the last ring wraps smoothly onto the first ring (closed sweeps). */
  readonly closed?: boolean;
}

const DEFAULT_CREASE_ANGLE_RAD = Math.PI / 4;
const COINCIDENT_EPS = 1e-12;

// Quad triangle-emission bitmask: 0 = absent (both edges collapsed), 1 = tri1 (a,b,c), 2 = tri2 (a,c,d), 3 = both.
const QUAD_ABSENT = 0;
const QUAD_TRI1 = 1;
const QUAD_TRI2 = 2;
const QUAD_BOTH = 3;

const sub = (a: Vec3Point, b: Vec3Point): Vec3Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const cross3 = (a: Vec3Point, b: Vec3Point): Vec3Point => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export function unit3(a: Vec3Point): Vec3Point {
  const length = Math.hypot(...a);
  return [a[0] / length, a[1] / length, a[2] / length];
}

function samePoint3(a: Vec3Point, b: Vec3Point): boolean {
  return (
    Math.abs(a[0] - b[0]) <= COINCIDENT_EPS &&
    Math.abs(a[1] - b[1]) <= COINCIDENT_EPS &&
    Math.abs(a[2] - b[2]) <= COINCIDENT_EPS
  );
}

interface WallNormalContext {
  readonly rings: readonly PolygonRing[];
  readonly quadNormals: Float64Array;
  readonly quadKinds: Uint8Array;
  readonly totalEdges: number;
  readonly rowCount: number;
  readonly closed: boolean;
  readonly smoothEnabled: boolean;
  readonly cosThreshold: number;
}

interface PackedVertexWriter {
  readonly packed: Float32Array;
  writeOff: number;
}

function writePackedVertex(
  writer: PackedVertexWriter,
  p: Vec3Point,
  nx: number,
  ny: number,
  nz: number,
  u: number,
  v: number,
): void {
  const { packed } = writer;
  const o = writer.writeOff;
  packed[o] = p[0];
  packed[o + 1] = p[1];
  packed[o + 2] = p[2];
  packed[o + 3] = nx;
  packed[o + 4] = ny;
  packed[o + 5] = nz;
  packed[o + 6] = u;
  packed[o + 7] = v;
  writer.writeOff = o + 8;
}

function collapsedWallTriangleError(contourIndex: number, edgeIndex: number): AssetError {
  return geometryError('mesh', 'collapsed wall triangle', {
    operation: 'polygonMesh',
    contourIndex,
    edgeIndex,
  });
}

function computeSingleQuadNormal(
  a: Vec3Point,
  b: Vec3Point,
  c: Vec3Point,
  d: Vec3Point,
  qIdx: number,
  contourIndex: number,
  edgeIndex: number,
  quadNormals: Float64Array,
  quadKinds: Uint8Array,
): Result<number, AssetError> {
  const lowerCollapsed = samePoint3(a, b);
  const upperCollapsed = samePoint3(c, d);
  if (lowerCollapsed && upperCollapsed) {
    quadKinds[qIdx] = QUAD_ABSENT;
    return ok(0);
  }
  const abx = b[0] - a[0],
    aby = b[1] - a[1],
    abz = b[2] - a[2];
  const acx = c[0] - a[0],
    acy = c[1] - a[1],
    acz = c[2] - a[2];
  const adx = d[0] - a[0],
    ady = d[1] - a[1],
    adz = d[2] - a[2];
  const qBase = qIdx * 9;

  if (upperCollapsed) {
    const n1x = aby * acz - abz * acy;
    const n1y = abz * acx - abx * acz;
    const n1z = abx * acy - aby * acx;
    const l1 = Math.hypot(n1x, n1y, n1z);
    if (!(l1 > 0)) return err(collapsedWallTriangleError(contourIndex, edgeIndex));
    const fn1x = n1x / l1,
      fn1y = n1y / l1,
      fn1z = n1z / l1;
    quadNormals[qBase] = fn1x;
    quadNormals[qBase + 1] = fn1y;
    quadNormals[qBase + 2] = fn1z;
    quadNormals[qBase + 6] = fn1x;
    quadNormals[qBase + 7] = fn1y;
    quadNormals[qBase + 8] = fn1z;
    quadKinds[qIdx] = QUAD_TRI1;
    return ok(3);
  }

  if (lowerCollapsed) {
    const n2x = acy * adz - acz * ady;
    const n2y = acz * adx - acx * adz;
    const n2z = acx * ady - acy * adx;
    const l2 = Math.hypot(n2x, n2y, n2z);
    if (!(l2 > 0)) return err(collapsedWallTriangleError(contourIndex, edgeIndex));
    const fn2x = n2x / l2,
      fn2y = n2y / l2,
      fn2z = n2z / l2;
    quadNormals[qBase + 3] = fn2x;
    quadNormals[qBase + 4] = fn2y;
    quadNormals[qBase + 5] = fn2z;
    quadNormals[qBase + 6] = fn2x;
    quadNormals[qBase + 7] = fn2y;
    quadNormals[qBase + 8] = fn2z;
    quadKinds[qIdx] = QUAD_TRI2;
    return ok(3);
  }

  const n1x = aby * acz - abz * acy;
  const n1y = abz * acx - abx * acz;
  const n1z = abx * acy - aby * acx;
  const n2x = acy * adz - acz * ady;
  const n2y = acz * adx - acx * adz;
  const n2z = acx * ady - acy * adx;
  const l1 = Math.hypot(n1x, n1y, n1z);
  const l2 = Math.hypot(n2x, n2y, n2z);
  if (!(l1 > 0) || !(l2 > 0)) return err(collapsedWallTriangleError(contourIndex, edgeIndex));
  const fn1x = n1x / l1,
    fn1y = n1y / l1,
    fn1z = n1z / l1;
  const fn2x = n2x / l2,
    fn2y = n2y / l2,
    fn2z = n2z / l2;
  const sx = fn1x + fn2x,
    sy = fn1y + fn2y,
    sz = fn1z + fn2z;
  const sl = Math.hypot(sx, sy, sz);
  quadNormals[qBase] = fn1x;
  quadNormals[qBase + 1] = fn1y;
  quadNormals[qBase + 2] = fn1z;
  quadNormals[qBase + 3] = fn2x;
  quadNormals[qBase + 4] = fn2y;
  quadNormals[qBase + 5] = fn2z;
  if (sl > 1e-8) {
    quadNormals[qBase + 6] = sx / sl;
    quadNormals[qBase + 7] = sy / sl;
    quadNormals[qBase + 8] = sz / sl;
  } else {
    quadNormals[qBase + 6] = fn1x;
    quadNormals[qBase + 7] = fn1y;
    quadNormals[qBase + 8] = fn1z;
  }
  quadKinds[qIdx] = QUAD_BOTH;
  return ok(6);
}

function computeWallQuadNormals(
  rings: readonly PolygonRing[],
  loopBases: Int32Array,
  loopLengths: Int32Array,
  totalEdges: number,
): Result<
  {
    readonly quadNormals: Float64Array;
    readonly quadKinds: Uint8Array;
    readonly wallVertexCount: number;
  },
  AssetError
> {
  const rowCount = rings.length - 1;
  const loopCount = loopBases.length;
  // Flat buffers for per-quad geometric normals: [fn1(3), fn2(3), qn(3)] = 9 floats per quad.
  const quadNormals = new Float64Array(rowCount * totalEdges * 9);
  const quadKinds = new Uint8Array(rowCount * totalEdges);
  let wallVertexCount = 0;

  for (let row = 0; row < rowCount; row++) {
    const lower = rings[row] as PolygonRing;
    const upper = rings[row + 1] as PolygonRing;
    for (let l = 0; l < loopCount; l++) {
      const base = loopBases[l] as number;
      const edgeCount = loopLengths[l] as number;
      for (let i = 0; i < edgeCount; i++) {
        const j = (i + 1) % edgeCount;
        const added = computeSingleQuadNormal(
          lower.points[base + i] as Vec3Point,
          lower.points[base + j] as Vec3Point,
          upper.points[base + j] as Vec3Point,
          upper.points[base + i] as Vec3Point,
          row * totalEdges + base + i,
          l,
          i,
          quadNormals,
          quadKinds,
        );
        if (!added.ok) return added;
        wallVertexCount += added.value;
      }
    }
  }
  return ok({ quadNormals, quadKinds, wallVertexCount });
}

function triangulatePolygonCaps(rings: readonly PolygonRing[]): Result<
  {
    readonly capTrianglesA: number[];
    readonly capTrianglesB: number[];
    readonly capVertexCount: number;
  },
  AssetError
> {
  const first = rings[0] as PolygonRing;
  const firstCapSection = first.capSection ?? first.section;
  const tA = triangulatePolygon(firstCapSection, 'polygonMesh');
  if (!tA.ok) return tA;
  const lastRing = rings.at(-1) as PolygonRing;
  const lastCapSection = lastRing.capSection ?? lastRing.section;
  const tB = triangulatePolygon(lastCapSection, 'polygonMesh');
  if (!tB.ok) return tB;
  return ok({
    capTrianglesA: tA.value,
    capTrianglesB: tB.value,
    capVertexCount: tA.value.length + tB.value.length,
  });
}

function findCollapsedVertexSpan(
  ringPts: readonly Vec3Point[],
  base: number,
  edgeCount: number,
  vertIdx: number,
): { readonly leftV: number; readonly rightV: number } {
  const centerPt = ringPts[base + vertIdx] as Vec3Point;
  let leftV = vertIdx;
  let steps = 0;
  while (steps < edgeCount - 1) {
    const prevV = (leftV + edgeCount - 1) % edgeCount;
    if (!samePoint3(ringPts[base + prevV] as Vec3Point, centerPt)) break;
    leftV = prevV;
    steps++;
  }
  let rightV = vertIdx;
  while (steps < edgeCount - 1) {
    const nextV = (rightV + 1) % edgeCount;
    if (!samePoint3(ringPts[base + nextV] as Vec3Point, centerPt)) break;
    rightV = nextV;
    steps++;
  }
  return { leftV, rightV };
}

function accumulateRowNormals(
  ctx: WallNormalContext,
  rowIndex: number,
  base: number,
  edgeCount: number,
  leftV: number,
  rightV: number,
  rx: number,
  ry: number,
  rz: number,
  acc: [number, number, number],
): void {
  // Visit edge before leftV, plus every edge from leftV through rightV inclusive.
  const startEdge = (leftV + edgeCount - 1) % edgeCount;
  const totalCheck = ((rightV - leftV + edgeCount) % edgeCount) + 2;
  const limit = Math.min(totalCheck, edgeCount);
  for (let step = 0; step < limit; step++) {
    const edgeIdx = (startEdge + step) % edgeCount;
    const qIdx = rowIndex * ctx.totalEdges + base + edgeIdx;
    if (ctx.quadKinds[qIdx] === QUAD_ABSENT) continue;
    const q0 = qIdx * 9 + 6;
    const cx = ctx.quadNormals[q0] as number;
    const cy = ctx.quadNormals[q0 + 1] as number;
    const cz = ctx.quadNormals[q0 + 2] as number;
    if (rx * cx + ry * cy + rz * cz >= ctx.cosThreshold) {
      acc[0] += cx;
      acc[1] += cy;
      acc[2] += cz;
    }
  }
}

function computeWallCornerNormal(
  ctx: WallNormalContext,
  cornerN: Float64Array,
  outOffset: number,
  base: number,
  edgeCount: number,
  ringIdx: number,
  vertIdx: number,
  rx: number,
  ry: number,
  rz: number,
): void {
  if (!ctx.smoothEnabled) {
    cornerN[outOffset] = rx;
    cornerN[outOffset + 1] = ry;
    cornerN[outOffset + 2] = rz;
    return;
  }
  const ringPts = (ctx.rings[ringIdx] as PolygonRing).points;
  const { leftV, rightV } = findCollapsedVertexSpan(ringPts, base, edgeCount, vertIdx);
  const prevRow = ringIdx > 0 ? ringIdx - 1 : ctx.closed ? ctx.rowCount - 1 : -1;
  const nextRow = ringIdx < ctx.rowCount ? ringIdx : ctx.closed ? 0 : -1;
  const acc: [number, number, number] = [0, 0, 0];

  if (prevRow >= 0) {
    accumulateRowNormals(ctx, prevRow, base, edgeCount, leftV, rightV, rx, ry, rz, acc);
  }
  if (nextRow >= 0 && nextRow !== prevRow) {
    accumulateRowNormals(ctx, nextRow, base, edgeCount, leftV, rightV, rx, ry, rz, acc);
  }

  const len = Math.hypot(acc[0], acc[1], acc[2]);
  if (len > 1e-8) {
    const cx = acc[0] / len;
    const cy = acc[1] / len;
    const cz = acc[2] / len;
    if (cx * rx + cy * ry + cz * rz > 1e-6) {
      cornerN[outOffset] = cx;
      cornerN[outOffset + 1] = cy;
      cornerN[outOffset + 2] = cz;
      return;
    }
  }
  cornerN[outOffset] = rx;
  cornerN[outOffset + 1] = ry;
  cornerN[outOffset + 2] = rz;
}

function triNormalsAgree(
  fnx: number,
  fny: number,
  fnz: number,
  n0x: number,
  n0y: number,
  n0z: number,
  n1x: number,
  n1y: number,
  n1z: number,
  n2x: number,
  n2y: number,
  n2z: number,
): boolean {
  return (
    fnx * n0x + fny * n0y + fnz * n0z > 1e-6 &&
    fnx * n1x + fny * n1y + fnz * n1z > 1e-6 &&
    fnx * n2x + fny * n2y + fnz * n2z > 1e-6
  );
}

function emitWallQuad(
  writer: PackedVertexWriter,
  kind: number,
  a: Vec3Point,
  b: Vec3Point,
  c: Vec3Point,
  d: Vec3Point,
  lu0: number,
  lu1: number,
  uu0: number,
  uu1: number,
  t: number,
  s: number,
  quadNormals: Float64Array,
  qBase: number,
  cornerN: Float64Array,
): void {
  const fn1x = quadNormals[qBase] as number,
    fn1y = quadNormals[qBase + 1] as number,
    fn1z = quadNormals[qBase + 2] as number;
  const fn2x = quadNormals[qBase + 3] as number,
    fn2y = quadNormals[qBase + 4] as number,
    fn2z = quadNormals[qBase + 5] as number;
  const nax = cornerN[0] as number,
    nay = cornerN[1] as number,
    naz = cornerN[2] as number;
  const nbx = cornerN[3] as number,
    nby = cornerN[4] as number,
    nbz = cornerN[5] as number;
  const ncx = cornerN[6] as number,
    ncy = cornerN[7] as number,
    ncz = cornerN[8] as number;
  const ndx = cornerN[9] as number,
    ndy = cornerN[10] as number,
    ndz = cornerN[11] as number;

  if (kind === QUAD_TRI1) {
    if (triNormalsAgree(fn1x, fn1y, fn1z, nax, nay, naz, nbx, nby, nbz, ncx, ncy, ncz)) {
      writePackedVertex(writer, a, nax, nay, naz, lu0, t);
      writePackedVertex(writer, b, nbx, nby, nbz, lu1, t);
      writePackedVertex(writer, c, ncx, ncy, ncz, uu1, s);
    } else {
      writePackedVertex(writer, a, fn1x, fn1y, fn1z, lu0, t);
      writePackedVertex(writer, b, fn1x, fn1y, fn1z, lu1, t);
      writePackedVertex(writer, c, fn1x, fn1y, fn1z, uu1, s);
    }
    return;
  }

  if (kind === QUAD_TRI2) {
    if (triNormalsAgree(fn2x, fn2y, fn2z, nax, nay, naz, ncx, ncy, ncz, ndx, ndy, ndz)) {
      writePackedVertex(writer, a, nax, nay, naz, lu0, t);
      writePackedVertex(writer, c, ncx, ncy, ncz, uu1, s);
      writePackedVertex(writer, d, ndx, ndy, ndz, uu0, s);
    } else {
      writePackedVertex(writer, a, fn2x, fn2y, fn2z, lu0, t);
      writePackedVertex(writer, c, fn2x, fn2y, fn2z, uu1, s);
      writePackedVertex(writer, d, fn2x, fn2y, fn2z, uu0, s);
    }
    return;
  }

  const smoothOk =
    triNormalsAgree(fn1x, fn1y, fn1z, nax, nay, naz, nbx, nby, nbz, ncx, ncy, ncz) &&
    triNormalsAgree(fn2x, fn2y, fn2z, nax, nay, naz, ncx, ncy, ncz, ndx, ndy, ndz);
  if (smoothOk) {
    writePackedVertex(writer, a, nax, nay, naz, lu0, t);
    writePackedVertex(writer, b, nbx, nby, nbz, lu1, t);
    writePackedVertex(writer, c, ncx, ncy, ncz, uu1, s);
    writePackedVertex(writer, a, nax, nay, naz, lu0, t);
    writePackedVertex(writer, c, ncx, ncy, ncz, uu1, s);
    writePackedVertex(writer, d, ndx, ndy, ndz, uu0, s);
  } else {
    writePackedVertex(writer, a, fn1x, fn1y, fn1z, lu0, t);
    writePackedVertex(writer, b, fn1x, fn1y, fn1z, lu1, t);
    writePackedVertex(writer, c, fn1x, fn1y, fn1z, uu1, s);
    writePackedVertex(writer, a, fn2x, fn2y, fn2z, lu0, t);
    writePackedVertex(writer, c, fn2x, fn2y, fn2z, uu1, s);
    writePackedVertex(writer, d, fn2x, fn2y, fn2z, uu0, s);
  }
}

function loopPerimeter2D(loop: readonly Vec2Point[]): number {
  let perim = 0;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i] as Vec2Point;
    const q = loop[(i + 1) % loop.length] as Vec2Point;
    perim += Math.hypot(q.x - p.x, q.y - p.y);
  }
  return perim;
}

function emitWallStrips(
  ctx: WallNormalContext,
  writer: PackedVertexWriter,
  loopBases: Int32Array,
  loopLengths: Int32Array,
): void {
  const cornerN = new Float64Array(12);
  const loopCount = loopBases.length;

  for (let row = 0; row < ctx.rowCount; row++) {
    const lower = ctx.rings[row] as PolygonRing;
    const upper = ctx.rings[row + 1] as PolygonRing;
    const t = lower.v;
    const s = upper.v;
    for (let l = 0; l < loopCount; l++) {
      const base = loopBases[l] as number;
      const edgeCount = loopLengths[l] as number;
      const lowerPerim = loopPerimeter2D(lower.section[l] as readonly Vec2Point[]);
      const upperPerim = loopPerimeter2D(upper.section[l] as readonly Vec2Point[]);
      const invLowerPerim = lowerPerim > 0 ? 1 / lowerPerim : 0;
      const invUpperPerim = upperPerim > 0 ? 1 / upperPerim : 0;
      let lowerDist = 0;
      let upperDist = 0;

      for (let i = 0; i < edgeCount; i++) {
        const j = (i + 1) % edgeCount;
        const a = lower.points[base + i] as Vec3Point;
        const b = lower.points[base + j] as Vec3Point;
        const c = upper.points[base + j] as Vec3Point;
        const d = upper.points[base + i] as Vec3Point;
        const lowerEdge = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        const upperEdge = Math.hypot(c[0] - d[0], c[1] - d[1], c[2] - d[2]);
        const lu0 = lowerDist * invLowerPerim;
        const lu1 = (lowerDist + lowerEdge) * invLowerPerim;
        const uu0 = upperDist * invUpperPerim;
        const uu1 = (upperDist + upperEdge) * invUpperPerim;
        lowerDist += lowerEdge;
        upperDist += upperEdge;

        const qIdx = row * ctx.totalEdges + base + i;
        const kind = ctx.quadKinds[qIdx] as number;
        if (kind === QUAD_ABSENT) continue;

        const qBase = qIdx * 9;
        const qnx = ctx.quadNormals[qBase + 6] as number;
        const qny = ctx.quadNormals[qBase + 7] as number;
        const qnz = ctx.quadNormals[qBase + 8] as number;

        computeWallCornerNormal(ctx, cornerN, 0, base, edgeCount, row, i, qnx, qny, qnz);
        computeWallCornerNormal(ctx, cornerN, 3, base, edgeCount, row, j, qnx, qny, qnz);
        computeWallCornerNormal(ctx, cornerN, 6, base, edgeCount, row + 1, j, qnx, qny, qnz);
        computeWallCornerNormal(ctx, cornerN, 9, base, edgeCount, row + 1, i, qnx, qny, qnz);

        emitWallQuad(
          writer,
          kind,
          a,
          b,
          c,
          d,
          lu0,
          lu1,
          uu0,
          uu1,
          t,
          s,
          ctx.quadNormals,
          qBase,
          cornerN,
        );
      }
    }
  }
}

function emitCapTriangles(
  writer: PackedVertexWriter,
  rings: readonly PolygonRing[],
  capTrianglesA: readonly number[],
  capTrianglesB: readonly number[],
): void {
  const first = rings[0] as PolygonRing;
  for (const [end, ring, triangles] of [
    [false, first, capTrianglesA],
    [true, rings.at(-1) as PolygonRing, capTrianglesB],
  ] as const) {
    const capSec = ring.capSection ?? ring.section;
    const capPts = ring.capPoints ?? ring.points;
    const flat = capSec.flat();
    for (let i = 0; i < triangles.length; i += 3) {
      const i0 = triangles[i] as number;
      const i1 = triangles[i + 1] as number;
      const i2 = triangles[i + 2] as number;
      const o0 = end ? i0 : i2;
      const o1 = i1;
      const o2 = end ? i2 : i0;
      const p0 = capPts[o0] as Vec3Point;
      const p1 = capPts[o1] as Vec3Point;
      const p2 = capPts[o2] as Vec3Point;
      const n = unit3(cross3(sub(p1, p0), sub(p2, p0)));
      const uv0 = flat[o0] as Vec2Point;
      const uv1 = flat[o1] as Vec2Point;
      const uv2 = flat[o2] as Vec2Point;
      writePackedVertex(writer, p0, n[0], n[1], n[2], uv0.x, uv0.y);
      writePackedVertex(writer, p1, n[0], n[1], n[2], uv1.x, uv1.y);
      writePackedVertex(writer, p2, n[0], n[1], n[2], uv2.x, uv2.y);
    }
  }
}

function validatePackedTriangles(packed: Float32Array): Result<void, AssetError> {
  for (let a = 0; a < packed.length; a += 24) {
    const b = a + 8;
    const c = b + 8;
    const abx = (packed[b] as number) - (packed[a] as number);
    const aby = (packed[b + 1] as number) - (packed[a + 1] as number);
    const abz = (packed[b + 2] as number) - (packed[a + 2] as number);
    const acx = (packed[c] as number) - (packed[a] as number);
    const acy = (packed[c + 1] as number) - (packed[a + 1] as number);
    const acz = (packed[c + 2] as number) - (packed[a + 2] as number);
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const size = Math.hypot(nx, ny, nz);
    if (
      !Number.isFinite(size) ||
      size === 0 ||
      nx * (packed[a + 3] as number) +
        ny * (packed[a + 4] as number) +
        nz * (packed[a + 5] as number) <=
        0 ||
      nx * (packed[b + 3] as number) +
        ny * (packed[b + 4] as number) +
        nz * (packed[b + 5] as number) <=
        0 ||
      nx * (packed[c + 3] as number) +
        ny * (packed[c + 4] as number) +
        nz * (packed[c + 5] as number) <=
        0
    )
      return err(
        geometryError('mesh', 'triangle collapses, reverses or overflows in f32', {
          operation: 'polygonMesh',
        }),
      );
  }
  return ok(undefined);
}

/** Triangle wall strips with crease-angle smooth normals, collapsed-bevel fan support, and crisp independent caps. */
export function polygonMesh(
  rings: readonly PolygonRing[],
  capped: boolean,
  options: PolygonMeshOptions = {},
): Result<MeshAsset, AssetError> {
  const first = rings[0];
  if (!first || first.points.length * rings.length > 262144)
    return err(geometryError('mesh', 'at most 262144 ring vertices', { operation: 'polygonMesh' }));
  const creaseAngleRad = options.creaseAngleRad ?? DEFAULT_CREASE_ANGLE_RAD;
  if (!Number.isFinite(creaseAngleRad) || creaseAngleRad < 0 || creaseAngleRad > Math.PI)
    return err(
      geometryError('creaseAngleRad', 'must be finite and in [0, Math.PI]', {
        operation: 'polygonMesh',
      }),
    );
  const closed = options.closed ?? false;
  const rowCount = rings.length - 1;
  const loopCount = first.section.length;

  const loopBases = new Int32Array(loopCount);
  const loopLengths = new Int32Array(loopCount);
  let totalEdges = 0;
  for (let l = 0; l < loopCount; l++) {
    loopBases[l] = totalEdges;
    const len = (first.section[l] as readonly Vec2Point[]).length;
    loopLengths[l] = len;
    totalEdges += len;
  }

  const wallRes = computeWallQuadNormals(rings, loopBases, loopLengths, totalEdges);
  if (!wallRes.ok) return wallRes;
  const { quadNormals, quadKinds, wallVertexCount } = wallRes.value;

  let capTrianglesA: number[] | undefined;
  let capTrianglesB: number[] | undefined;
  let capVertexCount = 0;
  if (capped) {
    const capRes = triangulatePolygonCaps(rings);
    if (!capRes.ok) return capRes;
    capTrianglesA = capRes.value.capTrianglesA;
    capTrianglesB = capRes.value.capTrianglesB;
    capVertexCount = capRes.value.capVertexCount;
  }

  const packed = new Float32Array((wallVertexCount + capVertexCount) * 8);
  const writer: PackedVertexWriter = { packed, writeOff: 0 };
  const ctx: WallNormalContext = {
    rings,
    quadNormals,
    quadKinds,
    totalEdges,
    rowCount,
    closed,
    smoothEnabled: creaseAngleRad > 0,
    cosThreshold: Math.cos(creaseAngleRad) - 1e-6,
  };

  emitWallStrips(ctx, writer, loopBases, loopLengths);
  if (capped && capTrianglesA !== undefined && capTrianglesB !== undefined) {
    emitCapTriangles(writer, rings, capTrianglesA, capTrianglesB);
  }

  const valid = validatePackedTriangles(packed);
  if (!valid.ok) return valid;

  const indices = new Uint32Array(packed.length / 8);
  for (let i = 0; i < indices.length; i++) indices[i] = i;
  return meshFromInterleaved(packed, indices);
}
