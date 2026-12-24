// Priority-ordered 2D XZ overlap subtraction for EcsWaterSync so higher-priority bodies
// (explicit overlapPriority, then river > lake > custom > ocean) cleanly cut out lower-priority
// water meshes without double alpha-blending or wave poke-through.

import cdt2d from 'cdt2d';
import { differenceD, FillRule, type PathD, type PathsD } from 'clipper2-ts';
import {
  requireWaterValue,
  type Vec2,
  type WaterBodyAsset,
  type WaterBodyType,
} from '../contracts.js';

const WATER_BODY_TYPE_RANK: Readonly<Record<WaterBodyType, number>> = {
  river: 3,
  lake: 2,
  custom: 1,
  ocean: 0,
};

export type WorldBoundsXZ = readonly [minX: number, minZ: number, maxX: number, maxZ: number];

export interface WaterBodyWorldFootprint {
  readonly outer: readonly Vec2[];
  readonly holes: readonly (readonly Vec2[])[];
  readonly boundsXZ: WorldBoundsXZ;
}

export interface ClippableWaterMesh {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
}

export function computeWaterBodyRenderPriority(asset: WaterBodyAsset): number {
  const explicit = Number.isFinite(asset.overlapPriority) ? asset.overlapPriority : 0;
  return explicit * 4 + (WATER_BODY_TYPE_RANK[asset.type] ?? 0);
}

export function boundsXZOverlap(a: WorldBoundsXZ, b: WorldBoundsXZ): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

function transformRingToWorldXZ(ring: readonly Vec2[], worldMatrix: ArrayLike<number>): Vec2[] {
  const m0 = Number(worldMatrix[0] ?? 1);
  const m2 = Number(worldMatrix[2] ?? 0);
  const m8 = Number(worldMatrix[8] ?? 0);
  const m10 = Number(worldMatrix[10] ?? 1);
  const m12 = Number(worldMatrix[12] ?? 0);
  const m14 = Number(worldMatrix[14] ?? 0);
  const out: Vec2[] = new Array(ring.length);
  for (let i = 0; i < ring.length; i++) {
    const pt = requireWaterValue(ring[i]);
    out[i] = [m0 * pt[0] + m8 * pt[1] + m12, m2 * pt[0] + m10 * pt[1] + m14];
  }
  return out;
}

function ringBoundsXZ(ring: readonly Vec2[]): WorldBoundsXZ {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const pt = requireWaterValue(ring[i]);
    if (pt[0] < minX) minX = pt[0];
    if (pt[0] > maxX) maxX = pt[0];
    if (pt[1] < minZ) minZ = pt[1];
    if (pt[1] > maxZ) maxZ = pt[1];
  }
  return [minX, minZ, maxX, maxZ];
}

export function extractBodyWorldFootprint(
  asset: WaterBodyAsset,
  worldMatrix: ArrayLike<number>,
): WaterBodyWorldFootprint | undefined {
  const rawOuter = asset.geometrySnapshot?.queryFootprint.outer ?? asset.queryFootprint;
  if (!rawOuter || rawOuter.length < 3) return undefined;
  const outer = transformRingToWorldXZ(rawOuter, worldMatrix);
  const rawHoles = asset.geometrySnapshot?.queryFootprint.holes ?? [];
  const holes: Vec2[][] = [];
  for (let i = 0; i < rawHoles.length; i++) {
    const h = rawHoles[i];
    if (h && h.length >= 3) holes.push(transformRingToWorldXZ(h, worldMatrix));
  }
  return { outer, holes, boundsXZ: ringBoundsXZ(outer) };
}

function twiceSignedAreaXZ(ring: readonly Vec2[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = requireWaterValue(ring[i]);
    const b = requireWaterValue(ring[(i + 1) % ring.length]);
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area;
}

function orientRingXZ(ring: readonly Vec2[], positiveArea: boolean): PathD {
  const area = twiceSignedAreaXZ(ring);
  const reverse = positiveArea ? area < 0 : area > 0;
  const out: PathD = new Array(ring.length);
  for (let i = 0; i < ring.length; i++) {
    const pt = requireWaterValue(ring[reverse ? ring.length - 1 - i : i]);
    out[i] = { x: pt[0], y: pt[1] };
  }
  return out;
}

function pointInRingXZ(px: number, pz: number, ring: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = requireWaterValue(ring[i]);
    const b = requireWaterValue(ring[j]);
    const intersects =
      a[1] > pz !== b[1] > pz && px < ((b[0] - a[0]) * (pz - a[1])) / (b[1] - a[1] || 1e-12) + a[0];
    if (intersects) inside = !inside;
  }
  return inside;
}

function buildClipPaths(footprints: readonly WaterBodyWorldFootprint[]): PathsD {
  const paths: PathsD = [];
  for (let i = 0; i < footprints.length; i++) {
    const fp = footprints[i] as WaterBodyWorldFootprint;
    if (fp.outer.length < 3) continue;
    paths.push(orientRingXZ(fp.outer, true));
    for (let h = 0; h < fp.holes.length; h++) {
      const hole = fp.holes[h];
      if (hole && hole.length >= 3) paths.push(orientRingXZ(hole, false));
    }
  }
  return paths;
}

function triangulateClippedLoops(
  outer: readonly Vec2[],
  holes: readonly (readonly Vec2[])[],
): { readonly points: readonly Vec2[]; readonly triangles: readonly [number, number, number][] } {
  if (holes.length === 0 && outer.length === 3) {
    return { points: outer, triangles: [[0, 1, 2]] };
  }
  const points: Vec2[] = [];
  const edges: [number, number][] = [];
  const appendLoop = (ring: readonly Vec2[]) => {
    const base = points.length;
    for (let i = 0; i < ring.length; i++) {
      points.push(requireWaterValue(ring[i]));
      edges.push([base + i, base + ((i + 1) % ring.length)]);
    }
  };
  appendLoop(outer);
  for (let h = 0; h < holes.length; h++) appendLoop(requireWaterValue(holes[h]));
  const triangles = cdt2d(points, edges, {
    delaunay: true,
    interior: true,
    exterior: false,
  }) as [number, number, number][];
  return { points, triangles };
}

function worldXZOfVertex(
  vertices: Float32Array,
  vertexIndex: number,
  worldMatrix: ArrayLike<number>,
): Vec2 {
  const base = vertexIndex * 12;
  const x = vertices[base] ?? 0;
  const y = vertices[base + 1] ?? 0;
  const z = vertices[base + 2] ?? 0;
  const wx =
    Number(worldMatrix[0] ?? 1) * x +
    Number(worldMatrix[4] ?? 0) * y +
    Number(worldMatrix[8] ?? 0) * z +
    Number(worldMatrix[12] ?? 0);
  const wz =
    Number(worldMatrix[2] ?? 0) * x +
    Number(worldMatrix[6] ?? 0) * y +
    Number(worldMatrix[10] ?? 1) * z +
    Number(worldMatrix[14] ?? 0);
  return [wx, wz];
}

function pushInterpolatedVertex(
  outVerts: number[],
  srcVerts: Float32Array,
  i0: number,
  i1: number,
  i2: number,
  w0: number,
  w1: number,
  w2: number,
): number {
  const idx = outVerts.length / 12;
  const o0 = i0 * 12;
  const o1 = i1 * 12;
  const o2 = i2 * 12;
  for (let k = 0; k < 12; k++) {
    outVerts.push(
      (srcVerts[o0 + k] ?? 0) * w0 + (srcVerts[o1 + k] ?? 0) * w1 + (srcVerts[o2 + k] ?? 0) * w2,
    );
  }
  const nBase = idx * 12 + 3;
  const nx = outVerts[nBase] ?? 0;
  const ny = outVerts[nBase + 1] ?? 1;
  const nz = outVerts[nBase + 2] ?? 0;
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen > 1e-6) {
    outVerts[nBase] = nx / nLen;
    outVerts[nBase + 1] = ny / nLen;
    outVerts[nBase + 2] = nz / nLen;
  } else {
    outVerts[nBase] = 0;
    outVerts[nBase + 1] = 1;
    outVerts[nBase + 2] = 0;
  }
  return idx;
}

function copyVertex(
  outVerts: number[],
  remap: Int32Array,
  srcVerts: Float32Array,
  srcIdx: number,
): number {
  const existing = remap[srcIdx] ?? -1;
  if (existing >= 0) return existing;
  const dstIdx = outVerts.length / 12;
  remap[srcIdx] = dstIdx;
  const base = srcIdx * 12;
  for (let k = 0; k < 12; k++) outVerts.push(srcVerts[base + k] ?? 0);
  return dstIdx;
}

function emitClippedTrianglePieces(
  clipped: PathsD,
  p0: Vec2,
  p1: Vec2,
  p2: Vec2,
  i0: number,
  i1: number,
  i2: number,
  srcVerts: Float32Array,
  outVerts: number[],
  outIndices: number[],
): void {
  const denom = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
  if (Math.abs(denom) <= 1e-10) return;
  const invDenom = 1 / denom;

  const outers: Vec2[][] = [];
  const holes: Vec2[][] = [];
  for (let p = 0; p < clipped.length; p++) {
    const path = clipped[p];
    if (!path || path.length < 3) continue;
    const ring: Vec2[] = path.map((pt) => [pt.x, pt.y]);
    const area = twiceSignedAreaXZ(ring);
    if (Math.abs(area) <= 1e-8) continue;
    if (area > 0) outers.push(ring);
    else holes.push(ring);
  }

  for (let o = 0; o < outers.length; o++) {
    const outer = requireWaterValue(outers[o]);
    const assignedHoles: Vec2[][] = [];
    for (let h = 0; h < holes.length; h++) {
      const hole = requireWaterValue(holes[h]);
      const probe = hole[0];
      if (probe && pointInRingXZ(probe[0], probe[1], outer)) assignedHoles.push(hole);
    }
    const triResult = triangulateClippedLoops(outer, assignedHoles);
    const localIndices: number[] = new Array(triResult.points.length);
    for (let v = 0; v < triResult.points.length; v++) {
      const pt = requireWaterValue(triResult.points[v]);
      const w1 = ((pt[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (pt[1] - p0[1])) * invDenom;
      const w2 = ((p1[0] - p0[0]) * (pt[1] - p0[1]) - (pt[0] - p0[0]) * (p1[1] - p0[1])) * invDenom;
      const w0 = 1 - w1 - w2;
      localIndices[v] = pushInterpolatedVertex(outVerts, srcVerts, i0, i1, i2, w0, w1, w2);
    }
    for (let t = 0; t < triResult.triangles.length; t++) {
      const tri = requireWaterValue(triResult.triangles[t]);
      const aPt = requireWaterValue(triResult.points[tri[0]]);
      const bPt = requireWaterValue(triResult.points[tri[1]]);
      const cPt = requireWaterValue(triResult.points[tri[2]]);
      // Upward +Y normal in right-handed XZ requires (b - a) x (c - a) having y > 0:
      // y = (b.z - a.z)*(c.x - a.x) - (b.x - a.x)*(c.z - a.z).
      const yCross = (bPt[1] - aPt[1]) * (cPt[0] - aPt[0]) - (bPt[0] - aPt[0]) * (cPt[1] - aPt[1]);
      if (Math.abs(yCross) <= 1e-10) continue;
      const va = requireWaterValue(localIndices[tri[0]]);
      const vb = requireWaterValue(localIndices[tri[1]]);
      const vc = requireWaterValue(localIndices[tri[2]]);
      if (yCross > 0) outIndices.push(va, vb, vc);
      else outIndices.push(va, vc, vb);
    }
  }
}

function triangleTouchesAnyBounds(
  p0: Vec2,
  p1: Vec2,
  p2: Vec2,
  footprints: readonly WaterBodyWorldFootprint[],
): boolean {
  const minX = Math.min(p0[0], p1[0], p2[0]);
  const maxX = Math.max(p0[0], p1[0], p2[0]);
  const minZ = Math.min(p0[1], p1[1], p2[1]);
  const maxZ = Math.max(p0[1], p1[1], p2[1]);
  for (let i = 0; i < footprints.length; i++) {
    const b = (footprints[i] as WaterBodyWorldFootprint).boundsXZ;
    if (!(maxX <= b[0] || minX >= b[2] || maxZ <= b[1] || minZ >= b[3])) return true;
  }
  return false;
}

/**
 * Subtracts higher-priority water body footprints (in world XZ) from a lower-priority mesh.
 * Unoverlapped triangles are preserved verbatim; straddling triangles are clipped cleanly with
 * barycentrically interpolated attributes and upward +Y CCW winding.
 */
export function clipWaterMeshByHigherBodies(
  mesh: ClippableWaterMesh,
  bodyWorldMatrix: ArrayLike<number>,
  higherFootprints: readonly WaterBodyWorldFootprint[],
): ClippableWaterMesh {
  if (higherFootprints.length === 0 || mesh.indices.length < 3) return mesh;
  const clipPaths = buildClipPaths(higherFootprints);
  if (clipPaths.length === 0) return mesh;

  const srcVerts = mesh.vertices;
  const srcIndices = mesh.indices;
  const vertCount = Math.floor(srcVerts.length / 12);
  const remap = new Int32Array(vertCount).fill(-1);
  const outVerts: number[] = [];
  const outIndices: number[] = [];
  let modified = false;

  for (let t = 0; t + 2 < srcIndices.length; t += 3) {
    const i0 = srcIndices[t] as number;
    const i1 = srcIndices[t + 1] as number;
    const i2 = srcIndices[t + 2] as number;
    const p0 = worldXZOfVertex(srcVerts, i0, bodyWorldMatrix);
    const p1 = worldXZOfVertex(srcVerts, i1, bodyWorldMatrix);
    const p2 = worldXZOfVertex(srcVerts, i2, bodyWorldMatrix);
    if (!triangleTouchesAnyBounds(p0, p1, p2, higherFootprints)) {
      outIndices.push(
        copyVertex(outVerts, remap, srcVerts, i0),
        copyVertex(outVerts, remap, srcVerts, i1),
        copyVertex(outVerts, remap, srcVerts, i2),
      );
      continue;
    }
    const triPath = orientRingXZ([p0, p1, p2], true);
    const clipped = differenceD([triPath], clipPaths, FillRule.NonZero, 6);
    modified = true;
    if (clipped.length === 0) continue;
    emitClippedTrianglePieces(clipped, p0, p1, p2, i0, i1, i2, srcVerts, outVerts, outIndices);
  }

  if (!modified) return mesh;
  return {
    vertices: Float32Array.from(outVerts),
    indices: Uint32Array.from(outIndices),
  };
}

/**
 * Builds a subdivided static ocean grid (for oceans without an island cutout that overlap
 * higher-priority lakes/rivers so those footprints can be subtracted cleanly with zero bleed).
 */
export function buildSubdividedOceanGridMesh(
  centerX: number,
  centerZ: number,
  innerSpanX: number,
  innerSpanZ: number,
  waterY: number,
): ClippableWaterMesh {
  const halfX = Math.max(8, innerSpanX * 0.5);
  const halfZ = Math.max(8, innerSpanZ * 0.5);
  const cellM = Math.max(1.5, Math.min(8, Math.max(innerSpanX, innerSpanZ) / 36));
  const segX = Math.max(4, Math.min(48, Math.ceil(innerSpanX / cellM)));
  const segZ = Math.max(4, Math.min(48, Math.ceil(innerSpanZ / cellM)));
  const cols = segX + 1;
  const rows = segZ + 1;
  const vertices = new Float32Array(cols * rows * 12);
  for (let iz = 0; iz <= segZ; iz++) {
    const z = centerZ - halfZ + (innerSpanZ * iz) / segZ;
    for (let ix = 0; ix <= segX; ix++) {
      const x = centerX - halfX + (innerSpanX * ix) / segX;
      const base = (iz * cols + ix) * 12;
      vertices[base] = x;
      vertices[base + 1] = waterY;
      vertices[base + 2] = z;
      vertices[base + 4] = 1;
      vertices[base + 6] = x;
      vertices[base + 7] = z;
      vertices[base + 8] = 1;
      vertices[base + 11] = 1;
    }
  }
  const indices = new Uint32Array(segX * segZ * 6);
  let cursor = 0;
  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iz * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      // CCW upward (+Y) normal: (c - a) x (b - a) = (0,+dz) x (+dx,0) => +Y.
      indices[cursor++] = a;
      indices[cursor++] = c;
      indices[cursor++] = b;
      indices[cursor++] = b;
      indices[cursor++] = c;
      indices[cursor++] = d;
    }
  }
  return { vertices, indices };
}
