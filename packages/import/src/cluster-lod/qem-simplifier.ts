// Deterministic lock-boundary attribute-aware Garland-Heckbert QEM edge-collapse
// simplifier for merged Cluster LOD replacement groups (Section 02).

import { encodeDecodedPosKey } from './boundary-verifier.js';
import { DeterministicCandidateHeap } from './candidate-heap.js';
import type { HierarchyVertexPool } from './topology-domain.js';

export interface GroupSimplificationInput {
  readonly pool: HierarchyVertexPool;
  readonly mergedIndices: Uint32Array;
  readonly mergedMaterials?: Uint16Array | undefined;
  readonly targetTriangles: number;
  /** Global directed `posA:posB` keys belonging to the original open mesh silhouette. */
  readonly openSilhouetteGlobalEdges: ReadonlySet<string>;
  readonly lockOpenBoundary: boolean;
  readonly lockHardEdges: boolean;
  readonly attributeWeight: number;
  readonly meshDiagonal: number;
}

export interface GroupSimplificationOutput {
  readonly indices: Uint32Array;
  readonly triMaterials: Uint16Array;
  readonly localError: number;
  readonly extraProtectedTriangles: number;
  readonly unlockedOpenSilhouetteKeys: ReadonlySet<string>;
}

interface CollapseCandidate {
  readonly cost: number;
  readonly geomErrorSq: number;
  readonly from: number;
  readonly to: number;
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly t: number;
  readonly verFrom: number;
  readonly verTo: number;
  readonly loPos: number;
  readonly hiPos: number;
}

interface LocalGroupWorkspace {
  readonly pool: HierarchyVertexPool;
  readonly localPosCount: number;
  readonly localCoords: Float64Array;
  readonly localToGlobalPos: Int32Array;
  readonly triVerts: Int32Array;
  readonly triPos: Int32Array;
  readonly triMaterials: Uint16Array;
  readonly hasMultipleMaterials: boolean;
  readonly triActive: Uint8Array;
  readonly incidentTris: Set<number>[];
  readonly mandatoryLocked: Uint8Array;
  readonly optionalLocked: Uint8Array;
  readonly locked: Uint8Array;
  readonly protectedDirectedSegments: Set<string>;
  readonly protectedMaterialDirectedSegments: Set<string>;
  readonly unlockedOpenSilhouetteKeys: Set<string>;
  readonly quadrics: Float64Array;
  readonly quadricWeights: Float64Array;
  readonly posAlive: Uint8Array;
  readonly posVersion: Int32Array;
  readonly attrScaleSq: number;
  activeTriCount: number;
}

function addPlaneQuadric(
  quadrics: Float64Array,
  weights: Float64Array,
  lp: number,
  nx: number,
  ny: number,
  nz: number,
  d: number,
  w: number,
): void {
  const base = lp * 10;
  quadrics[base] = (quadrics[base] as number) + w * nx * nx;
  quadrics[base + 1] = (quadrics[base + 1] as number) + w * nx * ny;
  quadrics[base + 2] = (quadrics[base + 2] as number) + w * nx * nz;
  quadrics[base + 3] = (quadrics[base + 3] as number) + w * nx * d;
  quadrics[base + 4] = (quadrics[base + 4] as number) + w * ny * ny;
  quadrics[base + 5] = (quadrics[base + 5] as number) + w * ny * nz;
  quadrics[base + 6] = (quadrics[base + 6] as number) + w * ny * d;
  quadrics[base + 7] = (quadrics[base + 7] as number) + w * nz * nz;
  quadrics[base + 8] = (quadrics[base + 8] as number) + w * nz * d;
  quadrics[base + 9] = (quadrics[base + 9] as number) + w * d * d;
  weights[lp] = (weights[lp] as number) + w;
}

function evalSummedQuadric(
  quadrics: Float64Array,
  u: number,
  v: number,
  x: number,
  y: number,
  z: number,
): number {
  const bU = u * 10;
  const bV = v * 10;
  const q0 = (quadrics[bU] as number) + (quadrics[bV] as number);
  const q1 = (quadrics[bU + 1] as number) + (quadrics[bV + 1] as number);
  const q2 = (quadrics[bU + 2] as number) + (quadrics[bV + 2] as number);
  const q3 = (quadrics[bU + 3] as number) + (quadrics[bV + 3] as number);
  const q4 = (quadrics[bU + 4] as number) + (quadrics[bV + 4] as number);
  const q5 = (quadrics[bU + 5] as number) + (quadrics[bV + 5] as number);
  const q6 = (quadrics[bU + 6] as number) + (quadrics[bV + 6] as number);
  const q7 = (quadrics[bU + 7] as number) + (quadrics[bV + 7] as number);
  const q8 = (quadrics[bU + 8] as number) + (quadrics[bV + 8] as number);
  const q9 = (quadrics[bU + 9] as number) + (quadrics[bV + 9] as number);

  return (
    q0 * x * x +
    2 * q1 * x * y +
    2 * q2 * x * z +
    2 * q3 * x +
    q4 * y * y +
    2 * q5 * y * z +
    2 * q6 * y +
    q7 * z * z +
    2 * q8 * z +
    q9
  );
}

function solveOptimalQuadricPoint(
  quadrics: Float64Array,
  u: number,
  v: number,
): [number, number, number] | undefined {
  const bU = u * 10;
  const bV = v * 10;
  const a00 = (quadrics[bU] as number) + (quadrics[bV] as number);
  const a01 = (quadrics[bU + 1] as number) + (quadrics[bV + 1] as number);
  const a02 = (quadrics[bU + 2] as number) + (quadrics[bV + 2] as number);
  const b0 = -((quadrics[bU + 3] as number) + (quadrics[bV + 3] as number));
  const a11 = (quadrics[bU + 4] as number) + (quadrics[bV + 4] as number);
  const a12 = (quadrics[bU + 5] as number) + (quadrics[bV + 5] as number);
  const b1 = -((quadrics[bU + 6] as number) + (quadrics[bV + 6] as number));
  const a22 = (quadrics[bU + 7] as number) + (quadrics[bV + 7] as number);
  const b2 = -((quadrics[bU + 8] as number) + (quadrics[bV + 8] as number));

  const trace = a00 + a11 + a22;
  if (trace <= 1e-18) return undefined;

  const c00 = a11 * a22 - a12 * a12;
  const c01 = a02 * a12 - a01 * a22;
  const c02 = a01 * a12 - a02 * a11;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (Math.abs(det) <= 1e-9 * trace * trace * trace) return undefined;

  const c11 = a00 * a22 - a02 * a02;
  const c12 = a01 * a02 - a00 * a12;
  const c22 = a00 * a11 - a01 * a01;

  const x = (c00 * b0 + c01 * b1 + c02 * b2) / det;
  const y = (c01 * b0 + c11 * b1 + c12 * b2) / det;
  const z = (c02 * b0 + c12 * b1 + c22 * b2) / det;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  return [x, y, z];
}

function buildLocalWorkspace(input: GroupSimplificationInput): LocalGroupWorkspace {
  const { pool, mergedIndices } = input;
  const triCount = mergedIndices.length / 3;
  const globalToLocal = new Map<number, number>();
  const localToGlobalList: number[] = [];
  const localCoordsList: number[] = [];

  const triVerts = new Int32Array(mergedIndices.length);
  const triPos = new Int32Array(mergedIndices.length);

  for (let i = 0; i < mergedIndices.length; i++) {
    const vid = mergedIndices[i] as number;
    triVerts[i] = vid;
    const gPos = pool.posOfVertex[vid] as number;
    let lPos = globalToLocal.get(gPos);
    if (lPos === undefined) {
      lPos = localToGlobalList.length;
      globalToLocal.set(gPos, lPos);
      localToGlobalList.push(gPos);
      localCoordsList.push(
        pool.posCoords[gPos * 3] as number,
        pool.posCoords[gPos * 3 + 1] as number,
        pool.posCoords[gPos * 3 + 2] as number,
      );
    }
    triPos[i] = lPos;
  }

  const localPosCount = localToGlobalList.length;
  const incidentTris: Set<number>[] = Array.from(
    { length: localPosCount },
    () => new Set<number>(),
  );
  for (let t = 0; t < triCount; t++) {
    (incidentTris[triPos[t * 3] as number] as Set<number>).add(t);
    (incidentTris[triPos[t * 3 + 1] as number] as Set<number>).add(t);
    (incidentTris[triPos[t * 3 + 2] as number] as Set<number>).add(t);
  }

  const triMaterials =
    input.mergedMaterials !== undefined && input.mergedMaterials.length === triCount
      ? Uint16Array.from(input.mergedMaterials)
      : new Uint16Array(triCount);
  let hasMultipleMaterials = false;
  const mat0 = triMaterials[0] ?? 0;
  for (let t = 1; t < triCount; t++) {
    if ((triMaterials[t] ?? 0) !== mat0) {
      hasMultipleMaterials = true;
      break;
    }
  }
  const ws: LocalGroupWorkspace = {
    pool,
    localPosCount,
    localCoords: Float64Array.from(localCoordsList),
    localToGlobalPos: Int32Array.from(localToGlobalList),
    triVerts,
    triPos,
    triMaterials,
    hasMultipleMaterials,
    triActive: new Uint8Array(triCount).fill(1),
    incidentTris,
    mandatoryLocked: new Uint8Array(localPosCount),
    optionalLocked: new Uint8Array(localPosCount),
    locked: new Uint8Array(localPosCount),
    protectedDirectedSegments: new Set<string>(),
    protectedMaterialDirectedSegments: new Set<string>(),
    unlockedOpenSilhouetteKeys: new Set<string>(),
    quadrics: new Float64Array(localPosCount * 10),
    quadricWeights: new Float64Array(localPosCount),
    posAlive: new Uint8Array(localPosCount).fill(1),
    posVersion: new Int32Array(localPosCount),
    attrScaleSq: (input.attributeWeight * Math.max(input.meshDiagonal, 1e-3)) ** 2,
    activeTriCount: triCount,
  };

  classifyGroupBoundaryAndLocks(ws, input);
  accumulateInitialQuadrics(ws);
  return ws;
}

function classifyGroupBoundaryAndLocks(
  ws: LocalGroupWorkspace,
  input: GroupSimplificationInput,
): void {
  const directedMap = new Map<string, { t: number; e: number }>();
  for (let t = 0; t < ws.activeTriCount; t++) {
    for (let e = 0; e < 3; e++) {
      const u = ws.triPos[t * 3 + e] as number;
      const v = ws.triPos[t * 3 + ((e + 1) % 3)] as number;
      directedMap.set(`${u}->${v}`, { t, e });
    }
  }

  for (const [dKey, info] of directedMap) {
    const sep = dKey.indexOf('->');
    const u = Number(dKey.slice(0, sep));
    const v = Number(dKey.slice(sep + 2));
    const rev = directedMap.get(`${v}->${u}`);
    if (rev === undefined) {
      lockUncancelledEdge(ws, input, u, v, dKey, ws.triMaterials[info.t] ?? 0);
      continue;
    }
    const matA = ws.triMaterials[info.t] ?? 0;
    const matB = ws.triMaterials[rev.t] ?? 0;
    if (matA !== matB) {
      ws.mandatoryLocked[u] = 1;
      ws.mandatoryLocked[v] = 1;
      ws.protectedMaterialDirectedSegments.add(`${matA}:${dKey}`);
      continue;
    }
    if (input.lockHardEdges && u < v && hasSplitWedgeAcrossInternalEdge(ws, info, rev)) {
      ws.optionalLocked[u] = 1;
      ws.optionalLocked[v] = 1;
    }
  }

  for (let i = 0; i < ws.localPosCount; i++) {
    ws.locked[i] = (ws.mandatoryLocked[i] as number) | (ws.optionalLocked[i] as number) ? 1 : 0;
  }
}

function lockUncancelledEdge(
  ws: LocalGroupWorkspace,
  input: GroupSimplificationInput,
  u: number,
  v: number,
  dKey: string,
  mat: number,
): void {
  const gu = ws.localToGlobalPos[u] as number;
  const gv = ws.localToGlobalPos[v] as number;
  const isOpenSilhouette = input.openSilhouetteGlobalEdges.has(`${gu}:${gv}`);
  if (!isOpenSilhouette) {
    ws.mandatoryLocked[u] = 1;
    ws.mandatoryLocked[v] = 1;
    ws.protectedDirectedSegments.add(dKey);
    if (ws.hasMultipleMaterials) ws.protectedMaterialDirectedSegments.add(`${mat}:${dKey}`);
    return;
  }
  if (input.lockOpenBoundary) {
    ws.optionalLocked[u] = 1;
    ws.optionalLocked[v] = 1;
    ws.protectedDirectedSegments.add(dKey);
    if (ws.hasMultipleMaterials) ws.protectedMaterialDirectedSegments.add(`${mat}:${dKey}`);
    return;
  }
  const ku = encodeDecodedPosKey(
    ws.localCoords[u * 3] as number,
    ws.localCoords[u * 3 + 1] as number,
    ws.localCoords[u * 3 + 2] as number,
  );
  const kv = encodeDecodedPosKey(
    ws.localCoords[v * 3] as number,
    ws.localCoords[v * 3 + 1] as number,
    ws.localCoords[v * 3 + 2] as number,
  );
  ws.unlockedOpenSilhouetteKeys.add(`${ku}->${kv}`);
}

function hasSplitWedgeAcrossInternalEdge(
  ws: LocalGroupWorkspace,
  a: { t: number; e: number },
  b: { t: number; e: number },
): boolean {
  const vA0 = ws.triVerts[a.t * 3 + a.e] as number;
  const vA1 = ws.triVerts[a.t * 3 + ((a.e + 1) % 3)] as number;
  const vB0 = ws.triVerts[b.t * 3 + b.e] as number;
  const vB1 = ws.triVerts[b.t * 3 + ((b.e + 1) % 3)] as number;
  return !ws.pool.areWedgesCompatible(vA0, vB1) || !ws.pool.areWedgesCompatible(vA1, vB0);
}

function accumulateInitialQuadrics(ws: LocalGroupWorkspace): void {
  for (let t = 0; t < ws.activeTriCount; t++) {
    const p0 = ws.triPos[t * 3] as number;
    const p1 = ws.triPos[t * 3 + 1] as number;
    const p2 = ws.triPos[t * 3 + 2] as number;
    const geom = trianglePlaneAndArea(ws.localCoords, p0, p1, p2);
    if (geom === undefined) continue;
    const [nx, ny, nz, d, area] = geom;
    addPlaneQuadric(ws.quadrics, ws.quadricWeights, p0, nx, ny, nz, d, area);
    addPlaneQuadric(ws.quadrics, ws.quadricWeights, p1, nx, ny, nz, d, area);
    addPlaneQuadric(ws.quadrics, ws.quadricWeights, p2, nx, ny, nz, d, area);

    const ps = [p0, p1, p2];
    const mat = ws.triMaterials[t] ?? 0;
    for (let e = 0; e < 3; e++) {
      const u = ps[e] as number;
      const v = ps[(e + 1) % 3] as number;
      const dKey = `${u}->${v}`;
      if (
        ws.protectedDirectedSegments.has(dKey) ||
        ws.protectedMaterialDirectedSegments.has(`${mat}:${dKey}`)
      ) {
        addBoundaryBarrierQuadric(ws, u, v, nx, ny, nz);
      }
    }
  }
}

function addBoundaryBarrierQuadric(
  ws: LocalGroupWorkspace,
  u: number,
  v: number,
  fnx: number,
  fny: number,
  fnz: number,
): void {
  const ux = ws.localCoords[u * 3] as number;
  const uy = ws.localCoords[u * 3 + 1] as number;
  const uz = ws.localCoords[u * 3 + 2] as number;
  const ex = (ws.localCoords[v * 3] as number) - ux;
  const ey = (ws.localCoords[v * 3 + 1] as number) - uy;
  const ez = (ws.localCoords[v * 3 + 2] as number) - uz;
  const edgeLenSq = ex * ex + ey * ey + ez * ez;
  let bx = ey * fnz - ez * fny;
  let by = ez * fnx - ex * fnz;
  let bz = ex * fny - ey * fnx;
  const bLen = Math.hypot(bx, by, bz);
  if (bLen <= 1e-12) return;
  bx /= bLen;
  by /= bLen;
  bz /= bLen;
  const bd = -(bx * ux + by * uy + bz * uz);
  const w = 2.0 * edgeLenSq;
  addPlaneQuadric(ws.quadrics, ws.quadricWeights, u, bx, by, bz, bd, w);
  addPlaneQuadric(ws.quadrics, ws.quadricWeights, v, bx, by, bz, bd, w);
}

function trianglePlaneAndArea(
  coords: Float64Array,
  p0: number,
  p1: number,
  p2: number,
): [number, number, number, number, number] | undefined {
  const ax = coords[p0 * 3] as number;
  const ay = coords[p0 * 3 + 1] as number;
  const az = coords[p0 * 3 + 2] as number;
  const abx = (coords[p1 * 3] as number) - ax;
  const aby = (coords[p1 * 3 + 1] as number) - ay;
  const abz = (coords[p1 * 3 + 2] as number) - az;
  const acx = (coords[p2 * 3] as number) - ax;
  const acy = (coords[p2 * 3 + 1] as number) - ay;
  const acz = (coords[p2 * 3 + 2] as number) - az;
  const cx = aby * acz - abz * acy;
  const cy = abz * acx - abx * acz;
  const cz = abx * acy - aby * acx;
  const norm = Math.hypot(cx, cy, cz);
  if (norm <= 1e-22) return undefined;
  const nx = cx / norm;
  const ny = cy / norm;
  const nz = cz / norm;
  const d = -(nx * ax + ny * ay + nz * az);
  return [nx, ny, nz, d, 0.5 * norm];
}

function chooseBestUnlockedPlacement(
  ws: LocalGroupWorkspace,
  from: number,
  to: number,
): {
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly t: number;
  readonly qVal: number;
} {
  const fx = ws.localCoords[from * 3] as number;
  const fy = ws.localCoords[from * 3 + 1] as number;
  const fz = ws.localCoords[from * 3 + 2] as number;
  const tx = ws.localCoords[to * 3] as number;
  const ty = ws.localCoords[to * 3 + 1] as number;
  const tz = ws.localCoords[to * 3 + 2] as number;
  const mx = 0.5 * (fx + tx);
  const my = 0.5 * (fy + ty);
  const mz = 0.5 * (fz + tz);

  const trials: { px: number; py: number; pz: number; t: number }[] = [
    { px: mx, py: my, pz: mz, t: 0.5 },
    { px: tx, py: ty, pz: tz, t: 1 },
    { px: fx, py: fy, pz: fz, t: 0 },
  ];

  const solved = solveOptimalQuadricPoint(ws.quadrics, from, to);
  if (solved !== undefined) {
    const dx = tx - fx;
    const dy = ty - fy;
    const dz = tz - fz;
    const edgeLenSq = dx * dx + dy * dy + dz * dz;
    const distMidSq = (solved[0] - mx) ** 2 + (solved[1] - my) ** 2 + (solved[2] - mz) ** 2;
    if (edgeLenSq > 1e-20 && distMidSq <= 0.64 * edgeLenSq) {
      const rawT =
        ((solved[0] - fx) * dx + (solved[1] - fy) * dy + (solved[2] - fz) * dz) / edgeLenSq;
      trials.unshift({
        px: solved[0],
        py: solved[1],
        pz: solved[2],
        t: Math.max(0, Math.min(1, rawT)),
      });
    }
  }

  let best = trials[0] as { px: number; py: number; pz: number; t: number };
  let bestVal = Number.POSITIVE_INFINITY;
  for (const tr of trials) {
    const val = Math.max(
      0,
      evalSummedQuadric(
        ws.quadrics,
        from,
        to,
        Math.fround(tr.px),
        Math.fround(tr.py),
        Math.fround(tr.pz),
      ),
    );
    if (val < bestVal) {
      bestVal = val;
      best = tr;
    }
  }
  return {
    px: Math.fround(best.px),
    py: Math.fround(best.py),
    pz: Math.fround(best.pz),
    t: best.t,
    qVal: bestVal,
  };
}

function buildEdgeCandidate(
  ws: LocalGroupWorkspace,
  a: number,
  b: number,
): CollapseCandidate | undefined {
  if (a === b || ws.posAlive[a] === 0 || ws.posAlive[b] === 0) return undefined;
  const lockA = ws.locked[a] === 1;
  const lockB = ws.locked[b] === 1;
  if (lockA && lockB) return undefined;

  const loPos = Math.min(a, b);
  const hiPos = Math.max(a, b);
  let from = loPos;
  let to = hiPos;
  if (lockA) {
    from = b;
    to = a;
  } else if (lockB) {
    from = a;
    to = b;
  }

  const sharedAttrPenalty = computeSharedEdgeAttributePenalty(ws, from, to);
  if (sharedAttrPenalty < 0) return undefined;

  let px: number;
  let py: number;
  let pz: number;
  let t: number;
  let qVal: number;
  if (ws.locked[to] === 1) {
    px = Math.fround(ws.localCoords[to * 3] as number);
    py = Math.fround(ws.localCoords[to * 3 + 1] as number);
    pz = Math.fround(ws.localCoords[to * 3 + 2] as number);
    t = 1;
    qVal = Math.max(0, evalSummedQuadric(ws.quadrics, from, to, px, py, pz));
  } else {
    const placed = chooseBestUnlockedPlacement(ws, from, to);
    px = placed.px;
    py = placed.py;
    pz = placed.pz;
    t = placed.t;
    qVal = placed.qVal;
  }

  const wSum = Math.max(
    (ws.quadricWeights[from] as number) + (ws.quadricWeights[to] as number),
    1e-18,
  );
  const geomErrorSq = qVal / wSum;
  const edgeLenSq =
    ((ws.localCoords[to * 3] as number) - (ws.localCoords[from * 3] as number)) ** 2 +
    ((ws.localCoords[to * 3 + 1] as number) - (ws.localCoords[from * 3 + 1] as number)) ** 2 +
    ((ws.localCoords[to * 3 + 2] as number) - (ws.localCoords[from * 3 + 2] as number)) ** 2;

  const cost = geomErrorSq + sharedAttrPenalty + 1e-6 * edgeLenSq;
  return {
    cost,
    geomErrorSq,
    from,
    to,
    px,
    py,
    pz,
    t,
    verFrom: ws.posVersion[from] as number,
    verTo: ws.posVersion[to] as number,
    loPos,
    hiPos,
  };
}

function countDistinctChartsAtPos(ws: LocalGroupWorkspace, lp: number): number[] {
  const reps: number[] = [];
  for (const t of ws.incidentTris[lp] as Set<number>) {
    if (ws.triActive[t] === 0) continue;
    const v = vertexOfPosInTriangle(ws, t, lp);
    if (!reps.some((r) => ws.pool.areWedgesCompatible(r, v))) {
      reps.push(v);
    }
  }
  return reps;
}

function computeSharedEdgeAttributePenalty(
  ws: LocalGroupWorkspace,
  from: number,
  to: number,
): number {
  const shared: number[] = [];
  for (const t of ws.incidentTris[from] as Set<number>) {
    if (ws.triActive[t] !== 0 && (ws.incidentTris[to] as Set<number>).has(t)) shared.push(t);
  }
  if (shared.length === 0 || shared.length > 2) return -1;
  if (
    shared.length === 2 &&
    (ws.triMaterials[shared[0] as number] ?? 0) !== (ws.triMaterials[shared[1] as number] ?? 0)
  ) {
    return -1;
  }

  const fromCharts = countDistinctChartsAtPos(ws, from);
  if (fromCharts.length > 2) return -1;
  if (fromCharts.length === 2 && shared.length < 2) return -1;
  if (fromCharts.length === 2) {
    const s0 = vertexOfPosInTriangle(ws, shared[0] as number, from);
    const s1 = vertexOfPosInTriangle(ws, shared[1] as number, from);
    if (ws.pool.areWedgesCompatible(s0, s1)) return -1;
  }

  let distSqSum = 0;
  for (const t of shared) {
    const vF = vertexOfPosInTriangle(ws, t, from);
    const vT = vertexOfPosInTriangle(ws, t, to);
    distSqSum += ws.pool.attributeDistanceSq(vF, vT);
  }
  return (distSqSum / shared.length) * ws.attrScaleSq;
}

function vertexOfPosInTriangle(ws: LocalGroupWorkspace, t: number, lp: number): number {
  if (ws.triPos[t * 3] === lp) return ws.triVerts[t * 3] as number;
  if (ws.triPos[t * 3 + 1] === lp) return ws.triVerts[t * 3 + 1] as number;
  return ws.triVerts[t * 3 + 2] as number;
}

function collectActiveNeighbors(ws: LocalGroupWorkspace, lp: number): Set<number> {
  const out = new Set<number>();
  for (const t of ws.incidentTris[lp] as Set<number>) {
    if (ws.triActive[t] === 0) continue;
    for (let e = 0; e < 3; e++) {
      const p = ws.triPos[t * 3 + e] as number;
      if (p !== lp) out.add(p);
    }
  }
  return out;
}

function passesLinkAndBoundaryCondition(
  ws: LocalGroupWorkspace,
  from: number,
  to: number,
): number[] | undefined {
  const incFrom = ws.incidentTris[from] as Set<number>;
  const incTo = ws.incidentTris[to] as Set<number>;
  const sharedTris: number[] = [];
  const thirdVertices = new Set<number>();

  for (const t of incFrom) {
    if (ws.triActive[t] === 0 || !incTo.has(t)) continue;
    sharedTris.push(t);
    for (let e = 0; e < 3; e++) {
      const p = ws.triPos[t * 3 + e] as number;
      if (p !== from && p !== to) thirdVertices.add(p);
    }
  }
  if (sharedTris.length === 0 || sharedTris.length > 2) return undefined;

  const nbFrom = collectActiveNeighbors(ws, from);
  const nbTo = collectActiveNeighbors(ws, to);
  let commonCount = 0;
  for (const w of nbFrom) {
    if (nbTo.has(w)) {
      commonCount += 1;
      if (!thirdVertices.has(w)) return undefined;
    }
  }
  if (commonCount !== sharedTris.length) return undefined;
  if (!preservesLocalBoundaryAndManifold(ws, from, to, sharedTris)) return undefined;
  return sharedTris;
}

function collectAffectedOneRingTris(
  ws: LocalGroupWorkspace,
  from: number,
  to: number,
): Set<number> {
  const affectedTris = new Set<number>();
  for (const t of ws.incidentTris[from] as Set<number>) {
    if (ws.triActive[t] !== 0) affectedTris.add(t);
  }
  for (const t of ws.incidentTris[to] as Set<number>) {
    if (ws.triActive[t] !== 0) affectedTris.add(t);
  }
  return affectedTris;
}

function recordDirectedTriangleEdges(
  counts: Map<string, number>,
  p0: number,
  p1: number,
  p2: number,
  rejectDuplicates: boolean,
): boolean {
  const ps = [p0, p1, p2];
  for (let e = 0; e < 3; e++) {
    const k = `${ps[e]}->${ps[(e + 1) % 3]}`;
    const next = (counts.get(k) ?? 0) + 1;
    if (rejectDuplicates && next > 1) return false;
    counts.set(k, next);
  }
  return true;
}

function preservesProtectedSegments(
  protectedSet: ReadonlySet<string>,
  beforeUncancelled: ReadonlyMap<string, number>,
  afterUncancelled: ReadonlyMap<string, number>,
): boolean {
  for (const [k, count] of beforeUncancelled) {
    if (protectedSet.has(k) && afterUncancelled.get(k) !== count) return false;
  }
  for (const [k, count] of afterUncancelled) {
    if (protectedSet.has(k) && beforeUncancelled.get(k) !== count) return false;
  }
  return true;
}

function preservesLocalBoundaryAndManifold(
  ws: LocalGroupWorkspace,
  from: number,
  to: number,
  sharedTris: readonly number[],
): boolean {
  const sharedSet = new Set<number>(sharedTris);
  const affectedTris = collectAffectedOneRingTris(ws, from, to);
  const beforeDir = new Map<string, number>();
  const afterDir = new Map<string, number>();

  for (const t of affectedTris) {
    const p0 = ws.triPos[t * 3] as number;
    const p1 = ws.triPos[t * 3 + 1] as number;
    const p2 = ws.triPos[t * 3 + 2] as number;
    recordDirectedTriangleEdges(beforeDir, p0, p1, p2, false);
    if (sharedSet.has(t)) continue;
    const a0 = p0 === from ? to : p0;
    const a1 = p1 === from ? to : p1;
    const a2 = p2 === from ? to : p2;
    if (a0 === a1 || a1 === a2 || a2 === a0) return false;
    if (!recordDirectedTriangleEdges(afterDir, a0, a1, a2, true)) return false;
  }

  if (
    !preservesProtectedSegments(
      ws.protectedDirectedSegments,
      computeNetUncancelled(beforeDir),
      computeNetUncancelled(afterDir),
    )
  ) {
    return false;
  }
  if (ws.protectedMaterialDirectedSegments.size === 0) return true;

  const beforeMatDir = new Map<string, number>();
  const afterMatDir = new Map<string, number>();
  for (const t of affectedTris) {
    const mat = ws.triMaterials[t] ?? 0;
    const p0 = ws.triPos[t * 3] as number;
    const p1 = ws.triPos[t * 3 + 1] as number;
    const p2 = ws.triPos[t * 3 + 2] as number;
    recordMatDirectedEdges(beforeMatDir, mat, p0, p1, p2);
    if (sharedSet.has(t)) continue;
    const a0 = p0 === from ? to : p0;
    const a1 = p1 === from ? to : p1;
    const a2 = p2 === from ? to : p2;
    recordMatDirectedEdges(afterMatDir, mat, a0, a1, a2);
  }
  return preservesProtectedSegments(
    ws.protectedMaterialDirectedSegments,
    computeMatNetUncancelled(beforeMatDir),
    computeMatNetUncancelled(afterMatDir),
  );
}

function recordMatDirectedEdges(
  counts: Map<string, number>,
  mat: number,
  p0: number,
  p1: number,
  p2: number,
): void {
  const ps = [p0, p1, p2];
  for (let e = 0; e < 3; e++) {
    const k = `${mat}:${ps[e]}->${ps[(e + 1) % 3]}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
}

function computeMatNetUncancelled(dirCounts: ReadonlyMap<string, number>): Map<string, number> {
  const net = new Map<string, number>();
  for (const [mKey, count] of dirCounts) {
    const colon = mKey.indexOf(':');
    const mat = mKey.slice(0, colon);
    const dKey = mKey.slice(colon + 1);
    const sep = dKey.indexOf('->');
    const rev = `${mat}:${dKey.slice(sep + 2)}->${dKey.slice(0, sep)}`;
    const diff = count - (dirCounts.get(rev) ?? 0);
    if (diff > 0) net.set(mKey, diff);
  }
  return net;
}

function computeNetUncancelled(dirCounts: ReadonlyMap<string, number>): Map<string, number> {
  const net = new Map<string, number>();
  for (const [dKey, count] of dirCounts) {
    const sep = dKey.indexOf('->');
    const rev = `${dKey.slice(sep + 2)}->${dKey.slice(0, sep)}`;
    const diff = count - (dirCounts.get(rev) ?? 0);
    if (diff > 0) net.set(dKey, diff);
  }
  return net;
}

function triangleNormalAndQuality(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
):
  | { readonly nx: number; readonly ny: number; readonly nz: number; readonly quality: number }
  | undefined {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const bcx = cx - bx;
  const bcy = cy - by;
  const bcz = cz - bz;

  const crx = aby * acz - abz * acy;
  const cry = abz * acx - abx * acz;
  const crz = abx * acy - aby * acx;
  const area2 = Math.hypot(crx, cry, crz);
  const sumEdgeSq =
    abx * abx +
    aby * aby +
    abz * abz +
    acx * acx +
    acy * acy +
    acz * acz +
    bcx * bcx +
    bcy * bcy +
    bcz * bcz;
  if (area2 <= 1e-20 || sumEdgeSq <= 1e-24) return undefined;

  const quality = (2 * Math.sqrt(3) * area2) / sumEdgeSq;
  return { nx: crx / area2, ny: cry / area2, nz: crz / area2, quality };
}

function passesGeometricFlipAndQualityCheck(
  ws: LocalGroupWorkspace,
  cand: CollapseCandidate,
  sharedTris: readonly number[],
): boolean {
  const sharedSet = new Set<number>(sharedTris);
  const checkTris = new Set<number>();
  for (const t of ws.incidentTris[cand.from] as Set<number>) {
    if (ws.triActive[t] !== 0 && !sharedSet.has(t)) checkTris.add(t);
  }
  if (ws.locked[cand.to] === 0) {
    for (const t of ws.incidentTris[cand.to] as Set<number>) {
      if (ws.triActive[t] !== 0 && !sharedSet.has(t)) checkTris.add(t);
    }
  }

  for (const t of checkTris) {
    const p0 = ws.triPos[t * 3] as number;
    const p1 = ws.triPos[t * 3 + 1] as number;
    const p2 = ws.triPos[t * 3 + 2] as number;
    const before = triangleNormalAndQuality(
      ws.localCoords[p0 * 3] as number,
      ws.localCoords[p0 * 3 + 1] as number,
      ws.localCoords[p0 * 3 + 2] as number,
      ws.localCoords[p1 * 3] as number,
      ws.localCoords[p1 * 3 + 1] as number,
      ws.localCoords[p1 * 3 + 2] as number,
      ws.localCoords[p2 * 3] as number,
      ws.localCoords[p2 * 3 + 1] as number,
      ws.localCoords[p2 * 3 + 2] as number,
    );
    if (before === undefined) return false;

    const coordsAfter = (lp: number): [number, number, number] =>
      lp === cand.from || lp === cand.to
        ? [cand.px, cand.py, cand.pz]
        : [
            ws.localCoords[lp * 3] as number,
            ws.localCoords[lp * 3 + 1] as number,
            ws.localCoords[lp * 3 + 2] as number,
          ];
    const c0 = coordsAfter(p0);
    const c1 = coordsAfter(p1);
    const c2 = coordsAfter(p2);
    const after = triangleNormalAndQuality(
      c0[0],
      c0[1],
      c0[2],
      c1[0],
      c1[1],
      c1[2],
      c2[0],
      c2[1],
      c2[2],
    );
    if (after === undefined) return false;

    const dot = before.nx * after.nx + before.ny * after.ny + before.nz * after.nz;
    if (dot < 0.25) return false;
    const minAllowedQuality = Math.min(2e-4, 0.4 * before.quality);
    if (after.quality < minAllowedQuality) return false;
  }
  return true;
}

function applyEdgeCollapse(
  ws: LocalGroupWorkspace,
  cand: CollapseCandidate,
  sharedTris: readonly number[],
): void {
  const { from, to, px, py, pz, t } = cand;
  const sharedPairs: { vFrom: number; vTo: number }[] = sharedTris.map((st) => ({
    vFrom: vertexOfPosInTriangle(ws, st, from),
    vTo: vertexOfPosInTriangle(ws, st, to),
  }));

  const existingToWedges: number[] = [];
  for (const st of ws.incidentTris[to] as Set<number>) {
    if (ws.triActive[st] === 0) continue;
    const vt = vertexOfPosInTriangle(ws, st, to);
    if (!existingToWedges.includes(vt)) existingToWedges.push(vt);
  }

  for (const st of sharedTris) {
    ws.triActive[st] = 0;
    ws.activeTriCount -= 1;
  }
  ws.posAlive[from] = 0;

  let globalPosTo = ws.localToGlobalPos[to] as number;
  const toMoved =
    px !== (ws.localCoords[to * 3] as number) ||
    py !== (ws.localCoords[to * 3 + 1] as number) ||
    pz !== (ws.localCoords[to * 3 + 2] as number);
  if (toMoved) {
    ws.localCoords[to * 3] = px;
    ws.localCoords[to * 3 + 1] = py;
    ws.localCoords[to * 3 + 2] = pz;
    globalPosTo = ws.pool.allocatePositionClass(px, py, pz);
    ws.localToGlobalPos[to] = globalPosTo;
  }

  const bFrom = from * 10;
  const bTo = to * 10;
  for (let k = 0; k < 10; k++) {
    ws.quadrics[bTo + k] = (ws.quadrics[bTo + k] as number) + (ws.quadrics[bFrom + k] as number);
  }
  ws.quadricWeights[to] = (ws.quadricWeights[to] as number) + (ws.quadricWeights[from] as number);

  updateSurvivingCornerVertices(
    ws,
    from,
    to,
    t,
    globalPosTo,
    toMoved,
    sharedPairs,
    existingToWedges,
  );
}

function updateSurvivingCornerVertices(
  ws: LocalGroupWorkspace,
  from: number,
  to: number,
  t: number,
  globalPosTo: number,
  toMoved: boolean,
  sharedPairs: readonly { vFrom: number; vTo: number }[],
  existingToWedges: readonly number[],
): void {
  const chartCache: { repOldVid: number; newVid: number }[] = [];

  const resolveNewVertex = (oldVid: number, wasFrom: boolean): number => {
    for (const entry of chartCache) {
      if (ws.pool.areWedgesCompatible(entry.repOldVid, oldVid)) return entry.newVid;
    }
    if (!toMoved) {
      if (!wasFrom) return oldVid;
      const match = existingToWedges.find((vt) => ws.pool.areWedgesCompatible(vt, oldVid));
      if (match !== undefined) {
        chartCache.push({ repOldVid: oldVid, newVid: match });
        return match;
      }
    }
    const pair = findBestAttributePair(ws, oldVid, wasFrom, sharedPairs, existingToWedges);
    const created = ws.pool.interpolateAndAppend(pair.vFrom, pair.vTo, t, globalPosTo);
    chartCache.push({ repOldVid: oldVid, newVid: created });
    return created;
  };

  for (const tri of ws.incidentTris[from] as Set<number>) {
    if (ws.triActive[tri] === 0) continue;
    (ws.incidentTris[to] as Set<number>).add(tri);
    for (let e = 0; e < 3; e++) {
      if (ws.triPos[tri * 3 + e] === from) {
        ws.triPos[tri * 3 + e] = to;
        ws.triVerts[tri * 3 + e] = resolveNewVertex(ws.triVerts[tri * 3 + e] as number, true);
      }
    }
  }

  if (toMoved) {
    for (const tri of ws.incidentTris[to] as Set<number>) {
      if (ws.triActive[tri] === 0) continue;
      for (let e = 0; e < 3; e++) {
        const curVid = ws.triVerts[tri * 3 + e] as number;
        if (
          ws.triPos[tri * 3 + e] === to &&
          (ws.pool.posOfVertex[curVid] as number) !== globalPosTo
        ) {
          ws.triVerts[tri * 3 + e] = resolveNewVertex(curVid, false);
        }
      }
    }
  }
  (ws.incidentTris[from] as Set<number>).clear();
}

function findBestAttributePair(
  ws: LocalGroupWorkspace,
  oldVid: number,
  wasFrom: boolean,
  sharedPairs: readonly { vFrom: number; vTo: number }[],
  existingToWedges: readonly number[],
): { readonly vFrom: number; readonly vTo: number } {
  for (const sp of sharedPairs) {
    const probe = wasFrom ? sp.vFrom : sp.vTo;
    if (ws.pool.areWedgesCompatible(probe, oldVid)) return sp;
  }
  if (wasFrom) {
    const fallbackTo = existingToWedges[0] ?? sharedPairs[0]?.vTo ?? oldVid;
    return { vFrom: oldVid, vTo: fallbackTo };
  }
  const fallbackFrom = sharedPairs[0]?.vFrom ?? oldVid;
  return { vFrom: fallbackFrom, vTo: oldVid };
}

function refreshOneRingCandidates(
  ws: LocalGroupWorkspace,
  heap: DeterministicCandidateHeap<CollapseCandidate>,
  center: number,
): void {
  const ring = collectActiveNeighbors(ws, center);
  ws.posVersion[center] = (ws.posVersion[center] as number) + 1;
  for (const nb of ring) {
    ws.posVersion[nb] = (ws.posVersion[nb] as number) + 1;
  }

  const ringArr = [...ring].sort((a, b) => a - b);
  for (const nb of ringArr) {
    const c = buildEdgeCandidate(ws, center, nb);
    if (c !== undefined) heap.push(c);
  }
  const seenPairs = new Set<string>();
  for (const nb of ringArr) {
    const secondRing = [...collectActiveNeighbors(ws, nb)].sort((a, b) => a - b);
    for (const nb2 of secondRing) {
      if (nb2 === center) continue;
      const lo = Math.min(nb, nb2);
      const hi = Math.max(nb, nb2);
      const key = `${lo}:${hi}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const c = buildEdgeCandidate(ws, lo, hi);
      if (c !== undefined) heap.push(c);
    }
  }
}

function seedAllCandidates(
  ws: LocalGroupWorkspace,
  heap: DeterministicCandidateHeap<CollapseCandidate>,
): void {
  const edgeSet = new Set<string>();
  for (let t = 0; t < ws.triActive.length; t++) {
    if (ws.triActive[t] === 0) continue;
    for (let e = 0; e < 3; e++) {
      const a = ws.triPos[t * 3 + e] as number;
      const b = ws.triPos[t * 3 + ((e + 1) % 3)] as number;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      edgeSet.add(`${lo}:${hi}`);
    }
  }
  const sorted = [...edgeSet].sort();
  for (const key of sorted) {
    const sep = key.indexOf(':');
    const a = Number(key.slice(0, sep));
    const b = Number(key.slice(sep + 1));
    const cand = buildEdgeCandidate(ws, a, b);
    if (cand !== undefined) heap.push(cand);
  }
}

export function simplifyGroupMesh(input: GroupSimplificationInput): GroupSimplificationOutput {
  const ws = buildLocalWorkspace(input);
  const heap = new DeterministicCandidateHeap<CollapseCandidate>();
  seedAllCandidates(ws, heap);

  let maxErrorSq = 0;
  const target = Math.max(1, input.targetTriangles);

  while (ws.activeTriCount > target && heap.size > 0) {
    const cand = heap.pop() as CollapseCandidate;
    if (ws.posAlive[cand.from] === 0 || ws.posAlive[cand.to] === 0) continue;
    if (
      cand.verFrom !== (ws.posVersion[cand.from] as number) ||
      cand.verTo !== (ws.posVersion[cand.to] as number)
    ) {
      continue;
    }
    const sharedTris = passesLinkAndBoundaryCondition(ws, cand.from, cand.to);
    if (sharedTris === undefined) continue;
    if (!passesGeometricFlipAndQualityCheck(ws, cand, sharedTris)) continue;

    if (cand.geomErrorSq > maxErrorSq) maxErrorSq = cand.geomErrorSq;
    applyEdgeCollapse(ws, cand, sharedTris);
    refreshOneRingCandidates(ws, heap, cand.to);
  }

  const outIndices = new Uint32Array(ws.activeTriCount * 3);
  const outMaterials = new Uint16Array(ws.activeTriCount);
  let cursor = 0;
  let triWrite = 0;
  let extraProtectedTriangles = 0;
  for (let t = 0; t < ws.triActive.length; t++) {
    if (ws.triActive[t] === 0) continue;
    outIndices[cursor] = ws.triVerts[t * 3] as number;
    outIndices[cursor + 1] = ws.triVerts[t * 3 + 1] as number;
    outIndices[cursor + 2] = ws.triVerts[t * 3 + 2] as number;
    outMaterials[triWrite++] = ws.triMaterials[t] ?? 0;
    cursor += 3;

    const p0 = ws.triPos[t * 3] as number;
    const p1 = ws.triPos[t * 3 + 1] as number;
    const p2 = ws.triPos[t * 3 + 2] as number;
    const touchesOptionalOnly =
      (ws.optionalLocked[p0] === 1 && ws.mandatoryLocked[p0] === 0) ||
      (ws.optionalLocked[p1] === 1 && ws.mandatoryLocked[p1] === 0) ||
      (ws.optionalLocked[p2] === 1 && ws.mandatoryLocked[p2] === 0);
    if (touchesOptionalOnly) extraProtectedTriangles += 1;
  }

  return {
    indices: outIndices,
    triMaterials: outMaterials,
    localError: Math.fround(Math.sqrt(Math.max(0, maxErrorSq))),
    extraProtectedTriangles,
    unlockedOpenSilhouetteKeys: ws.unlockedOpenSilhouetteKeys,
  };
}
