// Reusable procedural static mesh generators for GPU-Driven Cluster LOD:
// - `createCurvedIrregularBridgeMesh`: continuous curved irregular long bridge for Stage 1-5 & visual demos
// - `buildDesignProbeClusterLodAsset`: exact 19-cluster / 3-group (G, X, Y) 2-round reference DAG
// - Adversarial Stage 1 fixtures (flat plane, holes/openings, UV seams, ultra-thin slivers,
//   contacting thin sheets, and non-manifold counterexamples)

import { meshAttributeLayout, packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import {
  CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK,
  CLUSTER_LOD_HEADER_FLAG_LOCKED_OPEN_BOUNDARY,
  type ClusterLodClusterRecord,
  type ClusterLodGroupRecord,
  type ClusterLodLevelRecord,
  decodeClusterLodBin,
  encodeClusterLodBin,
  packClusterLodGroupFlags,
} from '@forgeax/engine-pack';
import { type MeshAsset, sha256 } from '@forgeax/engine-types';
import {
  computePositionAabb,
  computeVertexBoundingSphere,
  encloseBoundingSpheres,
} from './bounding-spheres.js';
import type { ClusterLodBuildProduct } from './types.js';

export interface CurvedIrregularBridgeOptions {
  /** Total arc span along the primary axis in world units. Default `120`. */
  readonly length?: number;
  /** Nominal bridge deck width in world units. Default `9`. */
  readonly width?: number;
  /** Central arch rise height in world units. Default `8.5`. */
  readonly archHeight?: number;
  /** Horizontal S-curve lateral amplitude in world units. Default `16`. */
  readonly curveAmplitude?: number;
  /** Multi-frequency surface stone/camber relief amplitude. Default `0.42`. */
  readonly reliefAmplitude?: number;
  /** Subdivision segments along bridge span (`>= 16`). Default `160` (`5,760` tris with `crossSegments = 18`). */
  readonly spanSegments?: number;
  /** Subdivision segments across bridge cross-section (`>= 6`). Default `18`. */
  readonly crossSegments?: number;
  /** Material slot display name. Default `'bridge-stone'`. */
  readonly materialSlotName?: string;
}

export function buildCanonicalSingleSubmeshAsset(params: {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly tangents: Float32Array;
  readonly indices: Uint32Array;
  readonly materialSlotName?: string;
}): MeshAsset {
  const vertexCount = params.positions.length / 3;
  const rawAttrs = {
    position: params.positions,
    normal: params.normals,
    uv: params.uvs,
    tangent: params.tangents,
  };
  const packed = packInterleavedVertexAttributes(rawAttrs, vertexCount);
  if (!packed.ok) {
    throw new Error(`Failed to pack procedural fixture attributes: ${packed.error.message}`);
  }

  const aabbInfo = computePositionAabb(params.positions, vertexCount);
  const aabb = new Float32Array([
    aabbInfo.min[0],
    aabbInfo.min[1],
    aabbInfo.min[2],
    aabbInfo.max[0],
    aabbInfo.max[1],
    aabbInfo.max[2],
  ]);

  return {
    kind: 'mesh',
    vertices: packed.value.vertices,
    attributeStorage: 'interleaved',
    attributes: meshAttributeLayout(packed.value.projection),
    indices: params.indices,
    aabb,
    submeshes: [
      {
        indexOffset: 0,
        indexCount: params.indices.length,
        vertexCount,
        materialSlot: 0,
        topology: 'triangle-list',
      },
    ],
    materialSlots: [{ slotName: params.materialSlotName ?? 'default-opaque' }],
  };
}

function accumulateSmoothNormalsAndTangents(
  positions: Float32Array,
  uvs: Float32Array,
  indices: Uint32Array,
): { readonly normals: Float32Array; readonly tangents: Float32Array } {
  const vertexCount = positions.length / 3;
  const normals = new Float32Array(vertexCount * 3);
  const tanAcc = new Float32Array(vertexCount * 3);

  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] as number;
    const i1 = indices[i + 1] as number;
    const i2 = indices[i + 2] as number;

    const x0 = positions[i0 * 3] as number;
    const y0 = positions[i0 * 3 + 1] as number;
    const z0 = positions[i0 * 3 + 2] as number;
    const dx1 = (positions[i1 * 3] as number) - x0;
    const dy1 = (positions[i1 * 3 + 1] as number) - y0;
    const dz1 = (positions[i1 * 3 + 2] as number) - z0;
    const dx2 = (positions[i2 * 3] as number) - x0;
    const dy2 = (positions[i2 * 3 + 1] as number) - y0;
    const dz2 = (positions[i2 * 3 + 2] as number) - z0;

    const nx = dy1 * dz2 - dz1 * dy2;
    const ny = dz1 * dx2 - dx1 * dz2;
    const nz = dx1 * dy2 - dy1 * dx2;

    for (const v of [i0, i1, i2]) {
      normals[v * 3] = (normals[v * 3] as number) + nx;
      normals[v * 3 + 1] = (normals[v * 3 + 1] as number) + ny;
      normals[v * 3 + 2] = (normals[v * 3 + 2] as number) + nz;
    }

    const du1 = (uvs[i1 * 2] as number) - (uvs[i0 * 2] as number);
    const dv1 = (uvs[i1 * 2 + 1] as number) - (uvs[i0 * 2 + 1] as number);
    const du2 = (uvs[i2 * 2] as number) - (uvs[i0 * 2] as number);
    const dv2 = (uvs[i2 * 2 + 1] as number) - (uvs[i0 * 2 + 1] as number);
    const det = du1 * dv2 - du2 * dv1;
    const inv = Math.abs(det) > 1e-10 ? 1 / det : 1;
    const tx = (dx1 * dv2 - dx2 * dv1) * inv;
    const ty = (dy1 * dv2 - dy2 * dv1) * inv;
    const tz = (dz1 * dv2 - dz2 * dv1) * inv;
    for (const v of [i0, i1, i2]) {
      tanAcc[v * 3] = (tanAcc[v * 3] as number) + tx;
      tanAcc[v * 3 + 1] = (tanAcc[v * 3 + 1] as number) + ty;
      tanAcc[v * 3 + 2] = (tanAcc[v * 3 + 2] as number) + tz;
    }
  }

  const tangents = new Float32Array(vertexCount * 4);
  for (let v = 0; v < vertexCount; v++) {
    let nx = normals[v * 3] as number;
    let ny = normals[v * 3 + 1] as number;
    let nz = normals[v * 3 + 2] as number;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-10) {
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
    } else {
      nx = 0;
      ny = 1;
      nz = 0;
    }
    normals[v * 3] = nx;
    normals[v * 3 + 1] = ny;
    normals[v * 3 + 2] = nz;

    let tx = tanAcc[v * 3] as number;
    let ty = tanAcc[v * 3 + 1] as number;
    let tz = tanAcc[v * 3 + 2] as number;
    const proj = tx * nx + ty * ny + tz * nz;
    tx -= proj * nx;
    ty -= proj * ny;
    tz -= proj * nz;
    const tLen = Math.hypot(tx, ty, tz);
    if (tLen > 1e-10) {
      tx /= tLen;
      ty /= tLen;
      tz /= tLen;
    } else {
      tx = Math.abs(nx) < 0.9 ? 1 : 0;
      ty = tx === 0 ? 1 : 0;
      tz = 0;
      const d = tx * nx + ty * ny;
      tx -= d * nx;
      ty -= d * ny;
      tz -= d * nz;
      const fl = Math.hypot(tx, ty, tz) || 1;
      tx /= fl;
      ty /= fl;
      tz /= fl;
    }
    tangents[v * 4] = tx;
    tangents[v * 4 + 1] = ty;
    tangents[v * 4 + 2] = tz;
    tangents[v * 4 + 3] = 1;
  }

  return { normals, tangents };
}

function evaluateBridgeCrossSectionHeight(
  u: number,
  vSigned: number,
  archHeight: number,
  reliefAmplitude: number,
): number {
  const arch = archHeight * Math.sin(Math.PI * u) * (1 - 0.15 * Math.sin(3 * Math.PI * u));
  const absV = Math.abs(vSigned);
  const parapet = absV > 0.76 ? ((absV - 0.76) / 0.24) ** 1.6 * 0.95 : 0;
  const camber = (1 - vSigned * vSigned) * 0.22;
  const stoneDetail =
    reliefAmplitude *
    (0.55 * Math.sin(u * 47.0 + vSigned * 6.5) * Math.cos(vSigned * 11.0 - u * 19.0) +
      0.3 * Math.cos(u * 93.0 - vSigned * 14.0) +
      0.15 * Math.sin(u * 151.0 + vSigned * 23.0));
  return arch + parapet + camber + stoneDetail;
}

/**
 * Generates a continuous single-domain 3D **curved irregular long bridge** static `MeshAsset`
 * designed for near-to-far Cluster LOD cut selection, debug visualizations, and Stage 1-5 benchmarks.
 */
export function createCurvedIrregularBridgeMesh(
  options: CurvedIrregularBridgeOptions = {},
): MeshAsset {
  const length = options.length ?? 120;
  const width = options.width ?? 9;
  const archHeight = options.archHeight ?? 8.5;
  const curveAmp = options.curveAmplitude ?? 16;
  const reliefAmp = options.reliefAmplitude ?? 0.42;
  const spanSegs = Math.max(16, Math.floor(options.spanSegments ?? 160));
  const crossSegs = Math.max(6, Math.floor(options.crossSegments ?? 18));

  const cols = spanSegs + 1;
  const rows = crossSegs + 1;
  const vertexCount = cols * rows;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);

  for (let i = 0; i < cols; i++) {
    const u = i / spanSegs;
    const centerZ = (u - 0.5) * length;
    const centerX =
      curveAmp * Math.sin(u * Math.PI * 1.65 - 0.35) +
      0.22 * curveAmp * Math.cos(u * Math.PI * 3.3);
    const dCenterXDu =
      curveAmp * 1.65 * Math.PI * Math.cos(u * Math.PI * 1.65 - 0.35) -
      0.22 * curveAmp * 3.3 * Math.PI * Math.sin(u * Math.PI * 3.3);
    const dCenterZDu = length;
    const tangentLen = Math.hypot(dCenterXDu, dCenterZDu) || 1;
    const normalX = dCenterZDu / tangentLen;
    const normalZ = -dCenterXDu / tangentLen;

    const localHalfWidth =
      0.5 * width * (1 + 0.14 * Math.sin(u * Math.PI * 4.0 + 0.6) + 0.06 * Math.cos(u * 13.0));

    for (let j = 0; j < rows; j++) {
      const vFrac = j / crossSegs;
      const vSigned = vFrac * 2 - 1;
      const lateralJitter =
        j > 0 && j < crossSegs ? 0.03 * localHalfWidth * Math.sin(i * 1.7 + j * 2.3) : 0;
      const offset = vSigned * localHalfWidth + lateralJitter;

      const idx = i * rows + j;
      positions[idx * 3] = Math.fround(centerX + normalX * offset);
      positions[idx * 3 + 1] = Math.fround(
        evaluateBridgeCrossSectionHeight(u, vSigned, archHeight, reliefAmp),
      );
      positions[idx * 3 + 2] = Math.fround(centerZ + normalZ * offset);
      uvs[idx * 2] = Math.fround(u * (length / width));
      uvs[idx * 2 + 1] = Math.fround(vFrac);
    }
  }

  const indices = new Uint32Array(spanSegs * crossSegs * 6);
  let cursor = 0;
  for (let i = 0; i < spanSegs; i++) {
    for (let j = 0; j < crossSegs; j++) {
      const a = i * rows + j;
      const b = (i + 1) * rows + j;
      const c = i * rows + (j + 1);
      const d = (i + 1) * rows + (j + 1);
      if ((i + j) % 2 === 1) {
        indices[cursor++] = a;
        indices[cursor++] = b;
        indices[cursor++] = c;
        indices[cursor++] = b;
        indices[cursor++] = d;
        indices[cursor++] = c;
      } else {
        indices[cursor++] = a;
        indices[cursor++] = b;
        indices[cursor++] = d;
        indices[cursor++] = a;
        indices[cursor++] = d;
        indices[cursor++] = c;
      }
    }
  }

  const { normals, tangents } = accumulateSmoothNormalsAndTangents(positions, uvs, indices);
  return buildCanonicalSingleSubmeshAsset({
    positions,
    normals,
    uvs,
    tangents,
    indices,
    materialSlotName: options.materialSlotName ?? 'bridge-stone',
  });
}

// --- Exact Section 09 2-Round Probe Asset (`A..O, P, Q, U, V`; Groups `G, X, Y`) ---

interface ProbeFace {
  readonly id: string;
  readonly tri: readonly [number, number, number];
}

interface ProbeEdge {
  readonly a: number;
  readonly b: number;
  readonly faces: ProbeFace[];
}

function buildProbeEdges(faces: readonly ProbeFace[], vertexCount: number): ProbeEdge[] {
  const map = new Map<number, ProbeEdge>();
  for (const face of faces) {
    for (let i = 0; i < 3; i++) {
      const a = face.tri[i] as number;
      const b = face.tri[(i + 1) % 3] as number;
      const key = Math.min(a, b) * vertexCount + Math.max(a, b);
      let entry = map.get(key);
      if (entry === undefined) {
        entry = { a, b, faces: [] };
        map.set(key, entry);
      }
      entry.faces.push(face);
    }
  }
  return [...map.values()];
}

function probeEdgeLen(
  verts: readonly { x: number; y: number; z: number }[],
  a: number,
  b: number,
): number {
  const p = verts[a] as { x: number; y: number; z: number };
  const q = verts[b] as { x: number; y: number; z: number };
  return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
}

function probeFaceArea2D(
  verts: readonly { x: number; y: number; z: number }[],
  tri: readonly [number, number, number],
): number {
  const p = verts[tri[0]] as { x: number; y: number; z: number };
  const q = verts[tri[1]] as { x: number; y: number; z: number };
  const r = verts[tri[2]] as { x: number; y: number; z: number };
  return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
}

function probeCollapseStep(
  verts: readonly { x: number; y: number; z: number }[],
  faces: readonly ProbeFace[],
  locked: ReadonlySet<number>,
): readonly ProbeFace[] | undefined {
  const incident = new Map<number, ProbeFace[]>();
  const adjacent = new Map<number, Set<number>>();
  for (const face of faces) {
    for (const a of face.tri) {
      if (!incident.has(a)) {
        incident.set(a, []);
        adjacent.set(a, new Set());
      }
      incident.get(a)?.push(face);
      for (const b of face.tri) {
        if (a !== b) adjacent.get(a)?.add(b);
      }
    }
  }

  let best:
    | {
        readonly from: number;
        readonly to: number;
        readonly cost: number;
      }
    | undefined;

  for (const [from, neighbors] of adjacent) {
    if (locked.has(from)) continue;
    for (const to of neighbors) {
      const cost = probeEdgeLen(verts, from, to);
      if (best !== undefined && best.cost <= cost) continue;
      let sharedNb = 0;
      for (const n of neighbors) {
        if (adjacent.get(to)?.has(n)) sharedNb += 1;
      }
      if (sharedNb !== 2) continue;

      const valid = (incident.get(from) ?? []).every(({ tri }) => {
        if (tri.includes(to)) return true;
        const nextTri: [number, number, number] = [
          tri[0] === from ? to : tri[0],
          tri[1] === from ? to : tri[1],
          tri[2] === from ? to : tri[2],
        ];
        return probeFaceArea2D(verts, nextTri) > 0.025;
      });
      if (!valid) continue;
      best = { from, to, cost };
    }
  }

  if (best === undefined) return undefined;
  const { from, to } = best;
  return faces
    .filter(({ tri }) => !(tri.includes(from) && tri.includes(to)))
    .map((f) =>
      f.tri.includes(from)
        ? {
            ...f,
            tri: [
              f.tri[0] === from ? to : f.tri[0],
              f.tri[1] === from ? to : f.tri[1],
              f.tri[2] === from ? to : f.tri[2],
            ] as const,
          }
        : f,
    );
}

function simplifyProbePatch(
  verts: readonly { x: number; y: number; z: number }[],
  fine: readonly ProbeFace[],
  locked: ReadonlySet<number>,
): readonly ProbeFace[] {
  let cur = fine;
  while (cur.length > fine.length / 2) {
    const next = probeCollapseStep(verts, cur, locked);
    if (next === undefined) break;
    cur = next;
  }
  return cur;
}

function isConnectedProbeSide(
  side: readonly ProbeFace[],
  adj: ReadonlyMap<ProbeFace, readonly ProbeFace[]>,
): boolean {
  if (side.length === 0) return false;
  const members = new Set(side);
  const reached = new Set<ProbeFace>([side[0] as ProbeFace]);
  for (const f of reached) {
    for (const nb of adj.get(f) ?? []) {
      if (members.has(nb)) reached.add(nb);
    }
  }
  return reached.size === side.length;
}

function repartitionProbeFaces(
  verts: readonly { x: number; y: number; z: number }[],
  faces: readonly ProbeFace[],
): ProbeFace[] {
  const adj = new Map<ProbeFace, ProbeFace[]>(faces.map((f) => [f, []]));
  const interior = buildProbeEdges(faces, verts.length).filter((e) => e.faces.length === 2);
  for (const e of interior) {
    adj.get(e.faces[0] as ProbeFace)?.push(e.faces[1] as ProbeFace);
    adj.get(e.faces[1] as ProbeFace)?.push(e.faces[0] as ProbeFace);
  }

  let best: { cost: number; first: Set<ProbeFace> } | undefined;
  for (let step = 0; step < 36; step++) {
    const theta = (step * Math.PI) / 36;
    const scored = faces
      .map(
        (f) =>
          [
            f,
            f.tri.reduce(
              (s, id) =>
                s +
                (verts[id] as { x: number; y: number; z: number }).x * Math.cos(theta) +
                (verts[id] as { x: number; y: number; z: number }).y * Math.sin(theta),
              0,
            ),
          ] as const,
      )
      .sort((a, b) => a[1] - b[1])
      .map((s) => s[0]);
    const left = scored.slice(0, faces.length / 2);
    const right = scored.slice(faces.length / 2);
    if (!isConnectedProbeSide(left, adj) || !isConnectedProbeSide(right, adj)) continue;
    const first = new Set(left);
    const cut = interior.filter(
      (e) => first.has(e.faces[0] as ProbeFace) !== first.has(e.faces[1] as ProbeFace),
    );
    const cost = cut.reduce((s, e) => s + probeEdgeLen(verts, e.a, e.b), 0);
    if (best === undefined || cost < best.cost) best = { cost, first };
  }
  if (best === undefined) throw new Error('No connected cut found for probe patch');
  return faces.map((f) => ({ tri: f.tri, id: best.first.has(f) ? 'P' : 'Q' }));
}

export interface DesignProbeClusterLodBundle extends ClusterLodBuildProduct {
  readonly clusterNames: readonly string[];
  readonly groupMnihMembers: readonly string[];
  selectReferenceIndices(acceptG: boolean, acceptX: boolean, acceptY: boolean): Uint32Array;
}

/**
 * Builds the exact Section 09 2-round, 19-cluster (`A..O, P, Q, U, V`), 3-group (`G, X, Y`)
 * `ClusterLodBin v1` asset matching `cluster-lod-geometry.mjs` and `cluster-lod-design-probe.mjs`.
 */
export function buildDesignProbeClusterLodAsset(): DesignProbeClusterLodBundle {
  const columns = 5;
  const rows = 3;
  const side = 4;
  const stride = columns * side + 1;
  const names = Array.from({ length: columns * rows }, (_, i) => String.fromCharCode(65 + i));
  const verts = Array.from({ length: stride * (rows * side + 1) }, (_, id) => {
    const i = id % stride;
    const j = Math.floor(id / stride);
    const x = i + (i > 0 && i < columns * side ? 0.23 * Math.sin(1.6 * j + i) : 0);
    const y = j + (j > 0 && j < rows * side ? 0.22 * Math.cos(1.3 * i - j) : 0);
    const z = 1.65 * Math.sin(x * 0.45 - 0.7) * Math.cos(y * 0.44) + 0.36 * Math.cos(y - x * 0.62);
    return { x, y, z };
  });

  const original: ProbeFace[] = [];
  for (let y = 0; y < rows * side; y++) {
    for (let x = 0; x < columns * side; x++) {
      const id = names[Math.floor(x / side) + columns * Math.floor(y / side)] as string;
      const a = x + y * stride;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      const quadFaces: [number, number, number][] =
        (x + y) % 2
          ? [
              [a, b, c],
              [b, d, c],
            ]
          : [
              [a, b, d],
              [a, d, c],
            ];
      for (const tri of quadFaces) original.push({ id, tri });
    }
  }

  const seams = buildProbeEdges(original, verts.length).filter(
    (e) => e.faces.length === 2 && (e.faces[0] as ProbeFace).id !== (e.faces[1] as ProbeFace).id,
  );
  const groupG = ['M'];
  while (groupG.length < 4) {
    const scores = new Map<string, number>();
    for (const { a, b, faces } of seams) {
      const p = (faces[0] as ProbeFace).id;
      const q = (faces[1] as ProbeFace).id;
      if (groupG.includes(p) === groupG.includes(q)) continue;
      const other = groupG.includes(p) ? q : p;
      scores.set(other, (scores.get(other) ?? 0) + probeEdgeLen(verts, a, b));
    }
    const ranked = [...scores].sort((a, b) => b[1] - a[1]);
    groupG.push((ranked[0] as [string, number])[0]);
  }

  const fineG = original.filter((f) => groupG.includes(f.id));
  const outsideG = original.filter((f) => !groupG.includes(f.id));
  const boundaryG = buildProbeEdges(fineG, verts.length).filter((e) => e.faces.length === 1);
  const lockedG = new Set<number>(boundaryG.flatMap((e) => [e.a, e.b]));
  const simplifiedG = simplifyProbePatch(verts, fineG, lockedG);
  const parentsG = repartitionProbeFaces(verts, simplifiedG);

  const level1Faces = [...outsideG, ...parentsG];
  const reduceSecondRound = (ids: readonly string[], outId: string): ProbeFace[] => {
    const patch = level1Faces.filter((f) => ids.includes(f.id));
    const rim = buildProbeEdges(patch, verts.length).filter((e) => e.faces.length === 1);
    const locked = new Set<number>(rim.flatMap((e) => [e.a, e.b]));
    return simplifyProbePatch(verts, patch, locked).map((f) => ({ id: outId, tri: f.tri }));
  };

  const leftU = reduceSecondRound(['P', 'C'], 'U');
  const rightV = reduceSecondRound(['Q', 'D'], 'V');
  const candidates = [...original, ...parentsG, ...leftU, ...rightV];

  const positions = new Float32Array(verts.length * 3);
  const uvs = new Float32Array(verts.length * 2);
  for (let v = 0; v < verts.length; v++) {
    positions[v * 3] = Math.fround((verts[v] as { x: number; y: number; z: number }).x);
    positions[v * 3 + 1] = Math.fround((verts[v] as { x: number; y: number; z: number }).y);
    positions[v * 3 + 2] = Math.fround((verts[v] as { x: number; y: number; z: number }).z);
    uvs[v * 2] = Math.fround(
      (verts[v] as { x: number; y: number; z: number }).x / (columns * side),
    );
    uvs[v * 2 + 1] = Math.fround(
      (verts[v] as { x: number; y: number; z: number }).y / (rows * side),
    );
  }
  const finestIndices = Uint32Array.from(original.flatMap((f) => f.tri));
  const { normals, tangents } = accumulateSmoothNormalsAndTangents(positions, uvs, finestIndices);
  const baseMesh = buildCanonicalSingleSubmeshAsset({
    positions,
    normals,
    uvs,
    tangents,
    indices: finestIndices,
    materialSlotName: 'probe-bridge',
  });
  const vertexBytes = new Uint8Array(
    baseMesh.vertices.buffer.slice(
      baseMesh.vertices.byteOffset,
      baseMesh.vertices.byteOffset + baseMesh.vertices.byteLength,
    ),
  );

  const clusterNames = [...names, 'P', 'Q', 'U', 'V'];
  const nameToIndex = new Map<string, number>(clusterNames.map((n, idx) => [n, idx]));
  const producerMap: Record<string, number> = { P: 1, Q: 1, U: 2, V: 3 };
  const consumerMap: Record<string, number> = { P: 2, C: 2, Q: 3, D: 3 };

  const sourceList: number[] = [];
  const clusters: ClusterLodClusterRecord[] = [];
  for (const name of clusterNames) {
    const list = candidates.filter((f) => f.id === name).flatMap((f) => f.tri);
    const firstIndex = sourceList.length;
    sourceList.push(...list);
    clusters.push({
      producer: producerMap[name] ?? 0,
      consumer: groupG.includes(name) ? 1 : (consumerMap[name] ?? 4),
      firstIndex,
      indexCount: list.length,
      bounds: computeVertexBoundingSphere(positions, list),
    });
  }

  const gInputs = groupG.map((n) => nameToIndex.get(n) as number);
  const xInputs = [nameToIndex.get('P') as number, nameToIndex.get('C') as number];
  const yInputs = [nameToIndex.get('Q') as number, nameToIndex.get('D') as number];

  const sphereG = encloseBoundingSpheres(
    gInputs.map((i) => (clusters[i] as ClusterLodClusterRecord).bounds),
  );
  const sphereX = encloseBoundingSpheres([
    sphereG,
    (clusters[nameToIndex.get('C') as number] as ClusterLodClusterRecord).bounds,
  ]);
  const sphereY = encloseBoundingSpheres([
    sphereG,
    (clusters[nameToIndex.get('D') as number] as ClusterLodClusterRecord).bounds,
  ]);

  const groups: ClusterLodGroupRecord[] = [
    {
      sphere: sphereG,
      error: 8.0,
      inputFirst: 0,
      inputCount: gInputs.length,
      flags: packClusterLodGroupFlags(0, 0),
    },
    {
      sphere: sphereX,
      error: 12.0,
      inputFirst: gInputs.length,
      inputCount: xInputs.length,
      flags: packClusterLodGroupFlags(1, 0),
    },
    {
      sphere: sphereY,
      error: 12.0,
      inputFirst: gInputs.length + xInputs.length,
      inputCount: yInputs.length,
      flags: packClusterLodGroupFlags(1, 0),
    },
  ];
  const levels: ClusterLodLevelRecord[] = [
    { firstGroup: 0, groupCount: 1 },
    { firstGroup: 1, groupCount: 2 },
  ];
  const inputs = Uint32Array.from([...gInputs, ...xInputs, ...yInputs]);
  const aabb = computePositionAabb(positions, verts.length);

  const encoded = encodeClusterLodBin({
    flags: CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK | CLUSTER_LOD_HEADER_FLAG_LOCKED_OPEN_BOUNDARY,
    attributeMask: 0x0f,
    vertexStrideBytes: 48,
    vertexCount: verts.length,
    sourceGeometryDigest: `sha256:${sha256(vertexBytes)}`,
    builderConfigDigest: `sha256:${sha256('design-probe-2-round-v1')}`,
    boundsSphere: computeVertexBoundingSphere(
      positions,
      Array.from({ length: verts.length }, (_, i) => i),
    ),
    boundsMin: aabb.min,
    boundsMax: aabb.max,
    groups,
    levels,
    clusters,
    inputs,
    vertexBytes,
    indices: Uint32Array.from(sourceList),
    fallbackIndices: finestIndices,
  });
  if (!encoded.ok) {
    throw new Error(`Probe encode failed: ${encoded.error.code} (${encoded.error.actual})`);
  }
  const decoded = decodeClusterLodBin(encoded.value, { sourceKey: 'design-probe-bridge' });
  if (!decoded.ok) {
    throw new Error(`Probe decode failed: ${decoded.error.code} (${decoded.error.actual})`);
  }

  const selectReferenceIndices = (
    acceptG: boolean,
    acceptX: boolean,
    acceptY: boolean,
  ): Uint32Array => {
    if (!acceptG) return finestIndices;
    let faces = level1Faces;
    if (acceptX) faces = [...faces.filter((f) => f.id !== 'P' && f.id !== 'C'), ...leftU];
    if (acceptY) faces = [...faces.filter((f) => f.id !== 'Q' && f.id !== 'D'), ...rightV];
    return Uint32Array.from(faces.flatMap((f) => f.tri));
  };

  return {
    asset: decoded.value,
    bytes: encoded.value,
    report: {
      sourceKey: 'design-probe-bridge',
      finestTriangleCount: 480,
      coarsestTriangleCount: 352,
      baseVertexCount: verts.length,
      totalVertexCount: verts.length,
      synthesizedVertexCount: 0,
      clusterCount: clusters.length,
      groupCount: groups.length,
      levelCount: levels.length,
      extraProtectedTriangles: 0,
      openBoundaryEdgeCount: 64,
      hardAttributeEdgeCount: 0,
      levels: [
        {
          level: 0,
          groupCount: 1,
          inputClusterCount: 4,
          outputClusterCount: 2,
          inputTriangleCount: 128,
          outputTriangleCount: 64,
          maxGroupError: 8,
        },
        {
          level: 1,
          groupCount: 2,
          inputClusterCount: 4,
          outputClusterCount: 2,
          inputTriangleCount: 128,
          outputTriangleCount: 64,
          maxGroupError: 12,
        },
      ],
    },
    clusterNames,
    groupMnihMembers: groupG,
    selectReferenceIndices,
  };
}

// --- Stage 1 Adversarial Geometry Fixture Generators ---

export function createFlatPlaneClusterMesh(cols = 32, rows = 32): MeshAsset {
  const vc = (cols + 1) * (rows + 1);
  const positions = new Float32Array(vc * 3);
  const uvs = new Float32Array(vc * 2);
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= cols; i++) {
      const idx = j * (cols + 1) + i;
      positions[idx * 3] = (i / cols - 0.5) * 20;
      positions[idx * 3 + 1] = 0;
      positions[idx * 3 + 2] = (j / rows - 0.5) * 20;
      uvs[idx * 2] = i / cols;
      uvs[idx * 2 + 1] = j / rows;
    }
  }
  const indices = new Uint32Array(cols * rows * 6);
  let k = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const a = j * (cols + 1) + i;
      const b = a + 1;
      const c = a + (cols + 1);
      const d = c + 1;
      indices[k++] = a;
      indices[k++] = c;
      indices[k++] = b;
      indices[k++] = b;
      indices[k++] = c;
      indices[k++] = d;
    }
  }
  const { normals, tangents } = accumulateSmoothNormalsAndTangents(positions, uvs, indices);
  return buildCanonicalSingleSubmeshAsset({ positions, normals, uvs, tangents, indices });
}

export function createPerforatedPlateWithHolesMesh(cols = 36, rows = 24): MeshAsset {
  const vc = (cols + 1) * (rows + 1);
  const positions = new Float32Array(vc * 3);
  const uvs = new Float32Array(vc * 2);
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= cols; i++) {
      const u = i / cols;
      const v = j / rows;
      const idx = j * (cols + 1) + i;
      positions[idx * 3] = Math.fround((u - 0.5) * 30);
      positions[idx * 3 + 1] = Math.fround(1.2 * Math.sin(u * Math.PI * 2) * Math.cos(v * Math.PI));
      positions[idx * 3 + 2] = Math.fround((v - 0.5) * 20);
      uvs[idx * 2] = Math.fround(u);
      uvs[idx * 2 + 1] = Math.fround(v);
    }
  }

  const tris: number[] = [];
  const isHoleCell = (i: number, j: number): boolean =>
    (i >= 7 && i < 13 && j >= 7 && j < 16) || (i >= 22 && i < 29 && j >= 8 && j < 17);

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      if (isHoleCell(i, j)) continue;
      const a = j * (cols + 1) + i;
      const b = a + 1;
      const c = a + (cols + 1);
      const d = c + 1;
      tris.push(a, c, b, b, c, d);
    }
  }

  const indices = Uint32Array.from(tris);
  const { normals, tangents } = accumulateSmoothNormalsAndTangents(positions, uvs, indices);
  return buildCanonicalSingleSubmeshAsset({ positions, normals, uvs, tangents, indices });
}

export function createUvSeamedTubeMesh(radialSegs = 28, axialSegs = 32): MeshAsset {
  const cols = radialSegs + 1;
  const rows = axialSegs + 1;
  const vc = cols * rows;
  const positions = new Float32Array(vc * 3);
  const normals = new Float32Array(vc * 3);
  const uvs = new Float32Array(vc * 2);
  const tangents = new Float32Array(vc * 4);

  for (let j = 0; j < rows; j++) {
    const v = j / axialSegs;
    const radius = 3.0 + 0.45 * Math.sin(v * Math.PI * 3);
    const z = (v - 0.5) * 36;
    for (let i = 0; i < cols; i++) {
      const wrappedI = i === radialSegs ? 0 : i;
      const theta = (wrappedI / radialSegs) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const idx = j * cols + i;
      positions[idx * 3] = Math.fround(radius * cosT);
      positions[idx * 3 + 1] = Math.fround(radius * sinT);
      positions[idx * 3 + 2] = Math.fround(z);
      normals[idx * 3] = Math.fround(cosT);
      normals[idx * 3 + 1] = Math.fround(sinT);
      normals[idx * 3 + 2] = 0;
      uvs[idx * 2] = Math.fround(i / radialSegs);
      uvs[idx * 2 + 1] = Math.fround(v * 3);
      tangents[idx * 4] = Math.fround(-sinT);
      tangents[idx * 4 + 1] = Math.fround(cosT);
      tangents[idx * 4 + 2] = 0;
      tangents[idx * 4 + 3] = 1;
    }
  }

  const indices = new Uint32Array(radialSegs * axialSegs * 6);
  let k = 0;
  for (let j = 0; j < axialSegs; j++) {
    for (let i = 0; i < radialSegs; i++) {
      const a = j * cols + i;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices[k++] = a;
      indices[k++] = b;
      indices[k++] = c;
      indices[k++] = b;
      indices[k++] = d;
      indices[k++] = c;
    }
  }
  return buildCanonicalSingleSubmeshAsset({ positions, normals, uvs, tangents, indices });
}

export function createUltraThinSliverRibbonMesh(spanSegs = 64, thinStrips = 8): MeshAsset {
  const vc = (spanSegs + 1) * (thinStrips + 1);
  const positions = new Float32Array(vc * 3);
  const uvs = new Float32Array(vc * 2);
  for (let j = 0; j <= thinStrips; j++) {
    for (let i = 0; i <= spanSegs; i++) {
      const u = i / spanSegs;
      const v = j / thinStrips;
      const idx = j * (spanSegs + 1) + i;
      positions[idx * 3] = Math.fround(u * 80);
      positions[idx * 3 + 1] = Math.fround(0.35 * Math.sin(u * Math.PI * 4));
      positions[idx * 3 + 2] = Math.fround(v * 0.012);
      uvs[idx * 2] = Math.fround(u);
      uvs[idx * 2 + 1] = Math.fround(v);
    }
  }
  const indices = new Uint32Array(spanSegs * thinStrips * 6);
  let k = 0;
  for (let j = 0; j < thinStrips; j++) {
    for (let i = 0; i < spanSegs; i++) {
      const a = j * (spanSegs + 1) + i;
      const b = a + 1;
      const c = a + (spanSegs + 1);
      const d = c + 1;
      indices[k++] = a;
      indices[k++] = c;
      indices[k++] = b;
      indices[k++] = b;
      indices[k++] = c;
      indices[k++] = d;
    }
  }
  const { normals, tangents } = accumulateSmoothNormalsAndTangents(positions, uvs, indices);
  return buildCanonicalSingleSubmeshAsset({ positions, normals, uvs, tangents, indices });
}

export function createContactingThinSheetsMesh(
  mode: 'shared-vertices' | 'disconnected-epsilon-gap',
): MeshAsset {
  const cols = 12;
  const rows = 12;
  const singleVc = (cols + 1) * (rows + 1);
  const gap = mode === 'shared-vertices' ? 0 : 1e-4;
  const vc = singleVc * 2;
  const positions = new Float32Array(vc * 3);
  const normals = new Float32Array(vc * 3);
  const uvs = new Float32Array(vc * 2);
  const tangents = new Float32Array(vc * 4);

  for (let layer = 0; layer < 2; layer++) {
    const ny = layer === 0 ? 1 : -1;
    const yOff = layer === 0 ? 0 : -gap;
    for (let j = 0; j <= rows; j++) {
      for (let i = 0; i <= cols; i++) {
        const idx = layer * singleVc + j * (cols + 1) + i;
        positions[idx * 3] = i - cols / 2;
        positions[idx * 3 + 1] = yOff;
        positions[idx * 3 + 2] = j - rows / 2;
        normals[idx * 3 + 1] = ny;
        uvs[idx * 2] = i / cols;
        uvs[idx * 2 + 1] = j / rows;
        tangents[idx * 4] = 1;
        tangents[idx * 4 + 3] = 1;
      }
    }
  }

  const indices = new Uint32Array(cols * rows * 12);
  let k = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const a0 = j * (cols + 1) + i;
      const b0 = a0 + 1;
      const c0 = a0 + (cols + 1);
      const d0 = c0 + 1;
      indices[k++] = a0;
      indices[k++] = c0;
      indices[k++] = b0;
      indices[k++] = b0;
      indices[k++] = c0;
      indices[k++] = d0;

      const base1 = mode === 'shared-vertices' ? 0 : singleVc;
      const a1 = base1 + a0;
      const b1 = base1 + b0;
      const c1 = base1 + c0;
      const d1 = base1 + d0;
      indices[k++] = a1;
      indices[k++] = b1;
      indices[k++] = c1;
      indices[k++] = b1;
      indices[k++] = d1;
      indices[k++] = c1;
    }
  }
  return buildCanonicalSingleSubmeshAsset({ positions, normals, uvs, tangents, indices });
}

export function createNonManifoldMeshCounterexample(
  mode: 'triple-fin-edge' | 'duplicate-directed-edge' | 'pinch-apex-vertex',
): MeshAsset {
  let coords: number[];
  let tris: number[];
  if (mode === 'triple-fin-edge') {
    coords = [0, 0, 0, 0, 0, 4, 3, 0, 2, -3, 0, 2, 0, 3, 2];
    tris = [0, 1, 2, 1, 0, 3, 0, 1, 4];
  } else if (mode === 'duplicate-directed-edge') {
    coords = [0, 0, 0, 2, 0, 0, 1, 0, 2, 1, 2, 1];
    tris = [0, 1, 2, 0, 1, 3];
  } else {
    coords = [0, 0, 0, -2, -1, -2, 2, -1, -2, -2, 1, 2, 2, 1, 2];
    tris = [0, 1, 2, 0, 3, 4];
  }

  const vc = coords.length / 3;
  const positions = Float32Array.from(coords);
  const uvs = new Float32Array(vc * 2);
  const indices = Uint32Array.from(tris);
  const { normals, tangents } = accumulateSmoothNormalsAndTangents(positions, uvs, indices);
  return buildCanonicalSingleSubmeshAsset({ positions, normals, uvs, tangents, indices });
}
