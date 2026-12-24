import { AssetError, err, ok, type Result } from '@forgeax/engine-types';
import earcut from 'earcut';
import type { Vec2Point } from './procedural';

export interface PolygonShape {
  readonly contour: readonly Vec2Point[];
  readonly holes?: readonly (readonly Vec2Point[])[];
}

export interface GeometryErrorContext {
  readonly operation?: string;
  readonly contourIndex?: number;
  readonly otherContourIndex?: number;
  readonly edgeIndex?: number;
  readonly otherEdgeIndex?: number;
  readonly pointIndex?: number;
  readonly minEdgeLength?: number;
  readonly bevelSize?: number;
  readonly bevelThickness?: number;
  readonly hint?: string;
}

export interface SafeOffsetPolygonResult {
  /** Per-loop offset points preserving original vertex cardinality (collapsed vertices share exact coordinates). */
  readonly ringLoops: Vec2Point[][];
  /** Deduplicated simple polygon loops ready for earcut cap triangulation. */
  readonly capLoops: Vec2Point[][];
}

export function geometryError(
  field: string,
  reason: string,
  context?: GeometryErrorContext,
): AssetError {
  const parts: string[] = [];
  if (context?.operation !== undefined) parts.push(`operation=${context.operation}`);
  if (context?.contourIndex !== undefined) parts.push(`contourIndex=${context.contourIndex}`);
  if (context?.otherContourIndex !== undefined)
    parts.push(`otherContourIndex=${context.otherContourIndex}`);
  if (context?.edgeIndex !== undefined) parts.push(`edgeIndex=${context.edgeIndex}`);
  if (context?.otherEdgeIndex !== undefined) parts.push(`otherEdgeIndex=${context.otherEdgeIndex}`);
  if (context?.pointIndex !== undefined) parts.push(`pointIndex=${context.pointIndex}`);
  if (context?.minEdgeLength !== undefined)
    parts.push(`minEdgeLength=${Number(context.minEdgeLength.toPrecision(4))}`);
  if (context?.bevelSize !== undefined) parts.push(`bevelSize=${context.bevelSize}`);
  if (context?.bevelThickness !== undefined) parts.push(`bevelThickness=${context.bevelThickness}`);
  const formattedReason = parts.length > 0 ? `${reason} (${parts.join(', ')})` : reason;
  return new AssetError({
    code: 'asset-parse-failed',
    expected: `valid procedural ${field}: ${formattedReason}`,
    ...(context?.hint !== undefined ? { hint: context.hint } : {}),
    detail: { field, value: reason, reason },
  });
}

export function area(points: readonly Vec2Point[]): number {
  return (
    points.reduce((sum, a, i) => {
      const b = points[(i + 1) % points.length] as Vec2Point;
      return sum + a.x * b.y - b.x * a.y;
    }, 0) / 2
  );
}

const cross = (a: Vec2Point, b: Vec2Point, c: Vec2Point) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function on(a: Vec2Point, b: Vec2Point, p: Vec2Point): boolean {
  return (
    cross(a, b, p) === 0 &&
    p.x >= Math.min(a.x, b.x) &&
    p.x <= Math.max(a.x, b.x) &&
    p.y >= Math.min(a.y, b.y) &&
    p.y <= Math.max(a.y, b.y)
  );
}

function intersects(a: Vec2Point, b: Vec2Point, c: Vec2Point, d: Vec2Point): boolean {
  if (
    Math.max(a.x, b.x) < Math.min(c.x, d.x) ||
    Math.max(c.x, d.x) < Math.min(a.x, b.x) ||
    Math.max(a.y, b.y) < Math.min(c.y, d.y) ||
    Math.max(c.y, d.y) < Math.min(a.y, b.y)
  )
    return false;
  return (
    on(a, b, c) ||
    on(a, b, d) ||
    on(c, d, a) ||
    on(c, d, b) ||
    (cross(a, b, c) > 0 !== cross(a, b, d) > 0 && cross(c, d, a) > 0 !== cross(c, d, b) > 0)
  );
}

export function contains(loop: readonly Vec2Point[], p: Vec2Point): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const a = loop[i] as Vec2Point,
      b = loop[j] as Vec2Point;
    if (on(a, b, p)) return false;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)
      inside = !inside;
  }
  return inside;
}

function minLoopEdgeLength(loop: readonly Vec2Point[]): number {
  let minLen = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i] as Vec2Point;
    const b = loop[(i + 1) % loop.length] as Vec2Point;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < minLen) minLen = len;
  }
  return Number.isFinite(minLen) ? minLen : 0;
}

function removeCollinearPoints(
  loop: Vec2Point[],
  index: number,
  operation: string,
): Result<void, AssetError> {
  // Earcut drops collinear boundary vertices. Remove them once here so caps
  // and walls retain the same boundary topology; reject backtracking edges.
  for (let i = 0; i < loop.length; i++) {
    const a = loop[(i + loop.length - 1) % loop.length] as Vec2Point;
    const b = loop[i] as Vec2Point;
    const c = loop[(i + 1) % loop.length] as Vec2Point;
    if (cross(a, b, c) !== 0) continue;
    if ((b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y) <= 0)
      return err(
        geometryError('contour', 'boundary edges must not backtrack', {
          operation,
          contourIndex: index,
          edgeIndex: i,
          pointIndex: i,
        }),
      );
    if (loop.length > 3) {
      loop.splice(i, 1);
      i = -1;
    }
  }
  return ok(undefined);
}

function findSelfIntersection(
  loop: readonly Vec2Point[],
): { readonly edgeIndex: number; readonly otherEdgeIndex: number } | undefined {
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i] as Vec2Point;
    const b = loop[(i + 1) % loop.length] as Vec2Point;
    for (let j = i + 1; j < loop.length; j++) {
      if (j === i + 1 || (j + 1) % loop.length === i) continue;
      if (intersects(a, b, loop[j] as Vec2Point, loop[(j + 1) % loop.length] as Vec2Point)) {
        return { edgeIndex: i, otherEdgeIndex: j };
      }
    }
  }
  return undefined;
}

function findLoopPairIntersection(
  loopA: readonly Vec2Point[],
  loopB: readonly Vec2Point[],
): { readonly edgeIndex: number; readonly otherEdgeIndex: number } | undefined {
  for (let a = 0; a < loopA.length; a++) {
    for (let b = 0; b < loopB.length; b++) {
      if (
        intersects(
          loopA[a] as Vec2Point,
          loopA[(a + 1) % loopA.length] as Vec2Point,
          loopB[b] as Vec2Point,
          loopB[(b + 1) % loopB.length] as Vec2Point,
        )
      ) {
        return { edgeIndex: a, otherEdgeIndex: b };
      }
    }
  }
  return undefined;
}

function prepareSingleLoop(
  source: readonly Vec2Point[],
  index: number,
  operation: string,
): Result<Vec2Point[], AssetError> {
  const loop = source.map((p) => ({ x: p.x, y: p.y }));
  if (loop.length > 1 && loop[0]?.x === loop.at(-1)?.x && loop[0]?.y === loop.at(-1)?.y) loop.pop();
  const badPointIndex = loop.findIndex((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y));
  if (loop.length < 3 || badPointIndex >= 0)
    return err(
      geometryError('contour', 'needs at least three finite points', {
        operation,
        contourIndex: index,
        ...(badPointIndex >= 0 ? { pointIndex: badPointIndex } : {}),
      }),
    );
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i] as Vec2Point;
    const b = loop[(i + 1) % loop.length] as Vec2Point;
    if (a.x === b.x && a.y === b.y)
      return err(
        geometryError('contour', 'repeated adjacent point', {
          operation,
          contourIndex: index,
          edgeIndex: i,
          pointIndex: i,
          minEdgeLength: 0,
          hint: 'remove duplicate adjacent points or build the contour with createShape2D().getPoints()',
        }),
      );
  }
  const collinear = removeCollinearPoints(loop, index, operation);
  if (!collinear.ok) return collinear;
  const selfHit = findSelfIntersection(loop);
  if (selfHit !== undefined)
    return err(
      geometryError('contour', 'must not self-intersect', {
        operation,
        contourIndex: index,
        edgeIndex: selfHit.edgeIndex,
        otherEdgeIndex: selfHit.otherEdgeIndex,
        minEdgeLength: minLoopEdgeLength(loop),
        hint: 'ensure contour edges form a simple non-crossing polygon without figure-8 crossings',
      }),
    );
  const loopArea = area(loop);
  if (loopArea === 0)
    return err(
      geometryError('contour', 'area must be non-zero', {
        operation,
        contourIndex: index,
        minEdgeLength: minLoopEdgeLength(loop),
      }),
    );
  if (loopArea > 0 !== (index === 0)) loop.reverse();
  return ok(loop);
}

function validateHoleRelations(
  loops: readonly (readonly Vec2Point[])[],
  operation: string,
): Result<void, AssetError> {
  const outer = loops[0] as readonly Vec2Point[];
  for (let i = 1; i < loops.length; i++) {
    const hole = loops[i] as readonly Vec2Point[];
    if (!contains(outer, hole[0] as Vec2Point))
      return err(
        geometryError('holes', 'holes must lie strictly inside contour', {
          operation,
          contourIndex: i,
          pointIndex: 0,
        }),
      );
    for (let j = 0; j < i; j++) {
      const other = loops[j] as readonly Vec2Point[];
      if (j > 0 && (contains(other, hole[0] as Vec2Point) || contains(hole, other[0] as Vec2Point)))
        return err(
          geometryError('holes', 'nested holes are not a material domain', {
            operation,
            contourIndex: i,
          }),
        );
      const hit = findLoopPairIntersection(hole, other);
      if (hit !== undefined)
        return err(
          geometryError('holes', 'boundaries must not touch or intersect', {
            operation,
            contourIndex: i,
            edgeIndex: hit.edgeIndex,
            otherEdgeIndex: hit.otherEdgeIndex,
          }),
        );
    }
  }
  return ok(undefined);
}

/** Copy and orient material on the left: outer CCW, holes CW. No input mutation. */
export function preparePolygon(
  shape: PolygonShape,
  operation = 'preparePolygon',
): Result<Vec2Point[][], AssetError> {
  const input = [shape.contour, ...(shape.holes ?? [])];
  if (input.reduce((n, loop) => n + loop.length, 0) > 4096)
    return err(geometryError('contour', 'at most 4096 total contour points', { operation }));
  const loops: Vec2Point[][] = [];
  for (const [index, source] of input.entries()) {
    const prepared = prepareSingleLoop(source, index, operation);
    if (!prepared.ok) return prepared;
    loops.push(prepared.value);
  }
  const holeCheck = validateHoleRelations(loops, operation);
  if (!holeCheck.ok) return holeCheck;
  return ok(loops);
}

export function triangulatePolygon(
  loops: readonly (readonly Vec2Point[])[],
  operation = 'triangulatePolygon',
): Result<number[], AssetError> {
  const flat: number[] = [],
    holes: number[] = [];
  for (const [index, loop] of loops.entries()) {
    if (index > 0) holes.push(flat.length / 2);
    for (const p of loop) flat.push(p.x, p.y);
  }
  const triangles = earcut(flat, holes, 2);
  const expected = loops.reduce((sum, loop) => sum + area(loop), 0);
  let actual = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = (triangles[i] as number) * 2,
      b = (triangles[i + 1] as number) * 2,
      c = (triangles[i + 2] as number) * 2;
    actual +=
      (((flat[b] as number) - (flat[a] as number)) *
        ((flat[c + 1] as number) - (flat[a + 1] as number))) /
        2 -
      (((flat[b + 1] as number) - (flat[a + 1] as number)) *
        ((flat[c] as number) - (flat[a] as number))) /
        2;
  }
  if (!(expected > 0) || !Number.isFinite(actual) || Math.abs(actual - expected) > expected * 1e-8)
    return err(
      geometryError('contour', 'triangulation must cover the complete material domain', {
        operation,
        contourIndex: 0,
      }),
    );
  return ok(triangles);
}

interface ActiveOffsetEdge {
  readonly origEdgeIdx: number;
  readonly origLen: number;
  readonly tx: number;
  readonly ty: number;
  readonly nx: number;
  readonly ny: number;
  readonly c: number;
  startVerts: number[];
}

const MITER_LIMIT = 3.0;

interface OffsetErrorBase {
  readonly operation: string;
  readonly bevelSize: number;
  readonly bevelThickness?: number;
}

function bevelOffsetError(
  reason: string,
  base: OffsetErrorBase,
  extra: Omit<GeometryErrorContext, 'operation' | 'bevelSize' | 'bevelThickness'>,
): AssetError {
  return geometryError('bevel', reason, {
    operation: base.operation,
    bevelSize: base.bevelSize,
    ...(base.bevelThickness !== undefined ? { bevelThickness: base.bevelThickness } : {}),
    ...extra,
  });
}

function computeOffsetScale(
  loops: readonly (readonly Vec2Point[])[],
  distance: number,
): { readonly globalMinEdge: number; readonly absDist: number; readonly edgeMinEps: number } {
  let maxAbsCoord = 0;
  let globalMinEdge = Infinity;
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i] as Vec2Point;
      const b = loop[(i + 1) % loop.length] as Vec2Point;
      const ax = Math.abs(a.x);
      const ay = Math.abs(a.y);
      if (ax > maxAbsCoord) maxAbsCoord = ax;
      if (ay > maxAbsCoord) maxAbsCoord = ay;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < globalMinEdge) globalMinEdge = len;
    }
  }
  const absDist = Math.abs(distance);
  const coordScale = Math.max(maxAbsCoord, absDist);
  return { globalMinEdge, absDist, edgeMinEps: Math.max(1e-7, coordScale * 1e-5) };
}

function buildActiveOffsetEdges(loop: readonly Vec2Point[], distance: number): ActiveOffsetEdge[] {
  const n = loop.length;
  const active: ActiveOffsetEdge[] = [];
  for (let i = 0; i < n; i++) {
    const a = loop[i] as Vec2Point;
    const b = loop[(i + 1) % n] as Vec2Point;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const origLen = Math.hypot(dx, dy);
    const tx = dx / origLen;
    const ty = dy / origLen;
    const nx = -ty;
    const ny = tx;
    active.push({
      origEdgeIdx: i,
      origLen,
      tx,
      ty,
      nx,
      ny,
      c: a.x * nx + a.y * ny + distance,
      startVerts: [i],
    });
  }
  return active;
}

function computeOffsetVertices(
  active: ActiveOffsetEdge[],
  loop: readonly Vec2Point[],
  absDist: number,
  contourIndex: number,
  loopMinEdge: number,
  errBase: OffsetErrorBase,
): Result<{ readonly merged: boolean; readonly vertices: Vec2Point[] }, AssetError> {
  const m = active.length;
  const vertices = new Array<Vec2Point>(m);
  for (let k = 0; k < m; k++) {
    const prev = active[(k - 1 + m) % m] as ActiveOffsetEdge;
    const curr = active[k] as ActiveOffsetEdge;
    const det = prev.nx * curr.ny - prev.ny * curr.nx;
    if (Math.abs(det) <= 1e-9) {
      const dotN = prev.nx * curr.nx + prev.ny * curr.ny;
      if (dotN > 0) {
        const nextIdx = (k + 1) % m;
        const next = active[nextIdx] as ActiveOffsetEdge;
        next.startVerts = [...curr.startVerts, ...next.startVerts];
        active.splice(k, 1);
        return ok({ merged: true, vertices });
      }
      return err(
        bevelOffsetError('offset pinches contour between opposite edges', errBase, {
          contourIndex,
          edgeIndex: curr.origEdgeIdx,
          minEdgeLength: loopMinEdge,
          hint: 'reduce bevelSize below half the minimum wall thickness or use bevelMode: "outset"',
        }),
      );
    }

    let vx = (prev.c * curr.ny - curr.c * prev.ny) / det;
    let vy = (prev.nx * curr.c - curr.nx * prev.c) / det;

    // Clamp sharp acute miters (< ~45 deg interior angle) to avoid spikes shooting across the body.
    const dotT = prev.tx * curr.tx + prev.ty * curr.ty;
    if (dotT < -0.7) {
      const ref = loop[curr.startVerts[0] as number] as Vec2Point;
      const ddx = vx - ref.x;
      const ddy = vy - ref.y;
      const dist = Math.hypot(ddx, ddy);
      const maxMiter = MITER_LIMIT * absDist;
      if (dist > maxMiter) {
        const scale = maxMiter / dist;
        vx = ref.x + ddx * scale;
        vy = ref.y + ddy * scale;
      }
    }
    vertices[k] = { x: vx, y: vy };
  }
  return ok({ merged: false, vertices });
}

function findEarliestCollapsedEdge(
  active: readonly ActiveOffsetEdge[],
  vertices: readonly Vec2Point[],
  edgeMinEps: number,
): number {
  const m = active.length;
  let worstIdx = -1;
  let earliestTime = Infinity;
  let worstProj = Infinity;
  for (let k = 0; k < m; k++) {
    const edge = active[k] as ActiveOffsetEdge;
    const vStart = vertices[k] as Vec2Point;
    const vEnd = vertices[(k + 1) % m] as Vec2Point;
    const projLen = (vEnd.x - vStart.x) * edge.tx + (vEnd.y - vStart.y) * edge.ty;
    if (projLen <= edgeMinEps) {
      const denom = edge.origLen - projLen;
      const collapseTime = denom > 1e-12 ? edge.origLen / denom : 0;
      if (
        collapseTime < earliestTime - 1e-12 ||
        (Math.abs(collapseTime - earliestTime) <= 1e-12 && projLen < worstProj)
      ) {
        earliestTime = collapseTime;
        worstProj = projLen;
        worstIdx = k;
      }
    }
  }
  return worstIdx;
}

function offsetSingleLoop(
  loop: readonly Vec2Point[],
  contourIndex: number,
  distance: number,
  absDist: number,
  edgeMinEps: number,
  errBase: OffsetErrorBase,
): Result<{ readonly ringLoop: Vec2Point[]; readonly capLoop: Vec2Point[] }, AssetError> {
  const n = loop.length;
  const loopMinEdge = minLoopEdgeLength(loop);
  const active = buildActiveOffsetEdges(loop, distance);

  let vertices: Vec2Point[] = [];
  for (let iter = 0; iter <= n; iter++) {
    const m = active.length;
    if (m < 3) {
      return err(
        bevelOffsetError('offset collapses contour to fewer than 3 edges', errBase, {
          contourIndex,
          minEdgeLength: loopMinEdge,
          hint: 'reduce bevelSize or use bevelMode: "outset" on narrow contours',
        }),
      );
    }

    const vertRes = computeOffsetVertices(
      active,
      loop,
      absDist,
      contourIndex,
      loopMinEdge,
      errBase,
    );
    if (!vertRes.ok) return vertRes;
    if (vertRes.value.merged) continue;
    vertices = vertRes.value.vertices;

    const worstIdx = findEarliestCollapsedEdge(active, vertices, edgeMinEps);
    if (worstIdx === -1) break;

    const nextIdx = (worstIdx + 1) % m;
    const collapsed = active[worstIdx] as ActiveOffsetEdge;
    const next = active[nextIdx] as ActiveOffsetEdge;
    next.startVerts = [...collapsed.startVerts, ...next.startVerts];
    active.splice(worstIdx, 1);
  }

  if (
    active.length < 3 ||
    vertices.length !== active.length ||
    vertices.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))
  ) {
    return err(
      bevelOffsetError('offset collapses contour', errBase, {
        contourIndex,
        minEdgeLength: loopMinEdge,
      }),
    );
  }

  // Preserve loop winding: outer must stay CCW (area > 0), holes CW (area < 0).
  const capArea = area(vertices);
  if ((contourIndex === 0 && !(capArea > 0)) || (contourIndex > 0 && !(capArea < 0))) {
    return err(
      bevelOffsetError('offset inverts or collapses contour area', errBase, {
        contourIndex,
        minEdgeLength: loopMinEdge,
        hint: 'reduce bevelSize below half the minimum contour thickness or switch bevelMode',
      }),
    );
  }

  const ringLoop = new Array<Vec2Point>(n);
  for (let k = 0; k < active.length; k++) {
    const pt = vertices[k] as Vec2Point;
    for (const origIdx of (active[k] as ActiveOffsetEdge).startVerts) {
      ringLoop[origIdx] = pt;
    }
  }
  return ok({ ringLoop, capLoop: vertices });
}

function validateOffsetTopology(
  capLoops: readonly (readonly Vec2Point[])[],
  globalMinEdge: number,
  errBase: OffsetErrorBase,
): Result<void, AssetError> {
  for (let l = 0; l < capLoops.length; l++) {
    const hit = findSelfIntersection(capLoops[l] as readonly Vec2Point[]);
    if (hit !== undefined) {
      return err(
        bevelOffsetError('offset produces self-intersecting contour', errBase, {
          contourIndex: l,
          edgeIndex: hit.edgeIndex,
          otherEdgeIndex: hit.otherEdgeIndex,
          minEdgeLength: globalMinEdge,
          hint: 'reduce bevelSize so opposing contour walls do not cross',
        }),
      );
    }
  }

  const holeBevelHint =
    'reduce bevelSize below half the minimum wall/mullion thickness (2 * bevelSize < gap), or use bevelMode: "outset"';
  const outerCap = capLoops[0] as readonly Vec2Point[];
  for (let i = 1; i < capLoops.length; i++) {
    const hole = capLoops[i] as readonly Vec2Point[];
    if (!contains(outerCap, hole[0] as Vec2Point)) {
      return err(
        bevelOffsetError('offset pushes hole outside outer contour', errBase, {
          contourIndex: i,
          pointIndex: 0,
          minEdgeLength: globalMinEdge,
          hint: holeBevelHint,
        }),
      );
    }
    for (let j = 0; j < i; j++) {
      const other = capLoops[j] as readonly Vec2Point[];
      if (
        j > 0 &&
        (contains(other, hole[0] as Vec2Point) || contains(hole, other[0] as Vec2Point))
      ) {
        return err(
          bevelOffsetError('offset causes holes to overlap', errBase, {
            contourIndex: i,
            otherContourIndex: j,
            minEdgeLength: globalMinEdge,
            hint: holeBevelHint,
          }),
        );
      }
      const hit = findLoopPairIntersection(hole, other);
      if (hit !== undefined) {
        return err(
          bevelOffsetError(
            j === 0
              ? 'offset causes hole and outer contour boundaries to intersect'
              : 'offset causes adjacent hole boundaries to intersect',
            errBase,
            {
              contourIndex: i,
              ...(j > 0 ? { otherContourIndex: j } : {}),
              edgeIndex: hit.edgeIndex,
              otherEdgeIndex: hit.otherEdgeIndex,
              minEdgeLength: globalMinEdge,
              hint: holeBevelHint,
            },
          ),
        );
      }
    }
  }
  return ok(undefined);
}

/**
 * Arc-safe polygon offset (both positive inset and negative outset).
 * Clamps extreme acute miters and iteratively collapses short curved/corner
 * offset edges whose length vanishes before `distance`, preserving exact
 * ring-to-ring vertex correspondence (`ringLoops`) alongside clean simple
 * cap polygons (`capLoops`). Rejects genuine global/domain collapses or
 * self-intersections with detailed geometric diagnostics.
 */
export function offsetPolygonSafe(
  loops: Vec2Point[][],
  distance: number,
  options?: {
    readonly operation?: string;
    readonly bevelSize?: number;
    readonly bevelThickness?: number;
  },
): Result<SafeOffsetPolygonResult, AssetError> {
  if (distance === 0) {
    return ok({ ringLoops: loops, capLoops: loops });
  }
  const errBase: OffsetErrorBase = {
    operation: options?.operation ?? 'offsetPolygonSafe',
    bevelSize: options?.bevelSize ?? Math.abs(distance),
    ...(options?.bevelThickness !== undefined ? { bevelThickness: options.bevelThickness } : {}),
  };

  const { globalMinEdge, absDist, edgeMinEps } = computeOffsetScale(loops, distance);
  const ringLoops: Vec2Point[][] = [];
  const capLoops: Vec2Point[][] = [];

  for (let l = 0; l < loops.length; l++) {
    const res = offsetSingleLoop(
      loops[l] as Vec2Point[],
      l,
      distance,
      absDist,
      edgeMinEps,
      errBase,
    );
    if (!res.ok) return res;
    ringLoops.push(res.value.ringLoop);
    capLoops.push(res.value.capLoop);
  }

  const topoCheck = validateOffsetTopology(capLoops, globalMinEdge, errBase);
  if (!topoCheck.ok) return topoCheck;

  return ok({ ringLoops, capLoops });
}

/** Safe inset/outset offset returning deduplicated offset loops. */
export function insetPolygon(
  loops: Vec2Point[][],
  distance: number,
): Result<Vec2Point[][], AssetError> {
  const res = offsetPolygonSafe(loops, distance, { operation: 'insetPolygon' });
  if (!res.ok) return res;
  return ok(res.value.capLoops);
}
