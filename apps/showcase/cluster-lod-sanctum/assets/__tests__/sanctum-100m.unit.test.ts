import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { computeTangentVec4 } from '@forgeax/engine-geometry';
import { clusterLodBeyondRootSentinel, decodeClusterLodBin } from '@forgeax/engine-pack';
import { describe, expect, it } from 'vitest';
import {
  composeSanctumInstanceMatrix,
  computeSanctum100mStats,
  computeSanctumMeshBounds,
  getSanctum100mArchetype,
  getSanctum100mCamera,
  getSanctum100mMaterial,
  SANCTUM_100M_ARCHETYPES,
  SANCTUM_100M_CAMERAS,
  SANCTUM_100M_INSTANCES,
  SANCTUM_100M_MATERIALS,
  SANCTUM_ARCHETYPE_IDS,
  SANCTUM_MATERIAL_IDS,
  type SanctumCameraPreset,
  type SanctumInstanceSpec,
  type SanctumMeshData,
} from '../shared/sanctum-100m-tier.ts';

const GENERATED_100M_DIR =
  process.env.SANCTUM_100M_GENERATED_DIR ?? '/tmp/cluster-lod-sanctum-100m-generated';
const EDGE_STRIDE = 262_144; // > max vertexCount (104,652) across all 6 100M-tier archetypes

function assertAllFinite(arr: Float32Array, label: string): void {
  for (let i = 0; i < arr.length; i++) {
    if (!Number.isFinite(arr[i] as number)) {
      throw new Error(`${label} contains non-finite value at index ${i}`);
    }
  }
}

function countConnectedComponents(vertexCount: number, indices: Uint32Array): number {
  const parent = new Int32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) parent[i] = i;

  const find = (x: number): number => {
    let cur = x;
    while ((parent[cur] as number) !== cur) {
      parent[cur] = parent[parent[cur] as number] as number;
      cur = parent[cur] as number;
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] as number;
    const b = indices[i + 1] as number;
    const c = indices[i + 2] as number;
    union(a, b);
    union(b, c);
  }

  const roots = new Set<number>();
  for (let i = 0; i < vertexCount; i++) roots.add(find(i));
  return roots.size;
}

function inspectManifoldAndWindingFast(mesh: SanctumMeshData) {
  const vertexCount = mesh.positions.length / 3;
  if (vertexCount >= EDGE_STRIDE) {
    throw new Error(`vertexCount ${vertexCount} exceeds EDGE_STRIDE ${EDGE_STRIDE}`);
  }
  const directedEdges = new Set<number>();
  let duplicateDirectedEdges = 0;
  let minArea = Number.POSITIVE_INFINITY;
  let inwardNormalTriangles = 0;
  let signedVolume6 = 0;

  for (let i = 0; i < mesh.indices.length; i += 3) {
    const a = mesh.indices[i] as number;
    const b = mesh.indices[i + 1] as number;
    const c = mesh.indices[i + 2] as number;

    const e0 = a * EDGE_STRIDE + b;
    const e1 = b * EDGE_STRIDE + c;
    const e2 = c * EDGE_STRIDE + a;
    if (directedEdges.has(e0) || directedEdges.has(e1) || directedEdges.has(e2)) {
      duplicateDirectedEdges++;
    }
    directedEdges.add(e0);
    directedEdges.add(e1);
    directedEdges.add(e2);

    const ax = mesh.positions[a * 3] as number;
    const ay = mesh.positions[a * 3 + 1] as number;
    const az = mesh.positions[a * 3 + 2] as number;
    const bx = mesh.positions[b * 3] as number;
    const by = mesh.positions[b * 3 + 1] as number;
    const bz = mesh.positions[b * 3 + 2] as number;
    const cx = mesh.positions[c * 3] as number;
    const cy = mesh.positions[c * 3 + 1] as number;
    const cz = mesh.positions[c * 3 + 2] as number;

    const fnx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const fny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const fnz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const area = 0.5 * Math.hypot(fnx, fny, fnz);
    if (area < minArea) minArea = area;

    const vnx =
      (mesh.normals[a * 3] as number) +
      (mesh.normals[b * 3] as number) +
      (mesh.normals[c * 3] as number);
    const vny =
      (mesh.normals[a * 3 + 1] as number) +
      (mesh.normals[b * 3 + 1] as number) +
      (mesh.normals[c * 3 + 1] as number);
    const vnz =
      (mesh.normals[a * 3 + 2] as number) +
      (mesh.normals[b * 3 + 2] as number) +
      (mesh.normals[c * 3 + 2] as number);
    if (fnx * vnx + fny * vny + fnz * vnz <= 0) inwardNormalTriangles++;

    signedVolume6 +=
      ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }

  let openBoundaryEdges = 0;
  for (const code of directedEdges) {
    const u = Math.floor(code / EDGE_STRIDE);
    const v = code - u * EDGE_STRIDE;
    if (!directedEdges.has(v * EDGE_STRIDE + u)) openBoundaryEdges++;
  }

  return {
    components: countConnectedComponents(vertexCount, mesh.indices),
    duplicateDirectedEdges,
    openBoundaryEdges,
    minArea,
    inwardNormalTriangles,
    enclosedVolume: signedVolume6 / 6,
  };
}

function isRigidUniformPositiveScale(m: Float32Array, expectedScale: number): boolean {
  const s0 = Math.hypot(m[0] as number, m[1] as number, m[2] as number);
  const s1 = Math.hypot(m[4] as number, m[5] as number, m[6] as number);
  const s2 = Math.hypot(m[8] as number, m[9] as number, m[10] as number);
  if (Math.abs(s0 - expectedScale) > 1e-4) return false;
  if (Math.abs(s1 - expectedScale) > 1e-4) return false;
  if (Math.abs(s2 - expectedScale) > 1e-4) return false;

  const invSq = 1 / (expectedScale * expectedScale);
  const d01 =
    ((m[0] as number) * (m[4] as number) +
      (m[1] as number) * (m[5] as number) +
      (m[2] as number) * (m[6] as number)) *
    invSq;
  const d02 =
    ((m[0] as number) * (m[8] as number) +
      (m[1] as number) * (m[9] as number) +
      (m[2] as number) * (m[10] as number)) *
    invSq;
  const d12 =
    ((m[4] as number) * (m[8] as number) +
      (m[5] as number) * (m[9] as number) +
      (m[6] as number) * (m[10] as number)) *
    invSq;
  if (Math.abs(d01) > 1e-4 || Math.abs(d02) > 1e-4 || Math.abs(d12) > 1e-4) return false;

  const det =
    (m[0] as number) * ((m[5] as number) * (m[10] as number) - (m[6] as number) * (m[9] as number)) -
    (m[4] as number) * ((m[1] as number) * (m[10] as number) - (m[2] as number) * (m[9] as number)) +
    (m[8] as number) * ((m[1] as number) * (m[6] as number) - (m[2] as number) * (m[5] as number));
  return det > 0 && m[3] === 0 && m[7] === 0 && m[11] === 0 && m[15] === 1;
}

interface PreparedInstanceBounds {
  readonly inst: SanctumInstanceSpec;
  readonly m: Float32Array;
  readonly invScaleSq: number;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

function prepareInstanceBounds(): PreparedInstanceBounds[] {
  return SANCTUM_100M_INSTANCES.map((inst) => {
    const bounds = getSanctum100mArchetype(inst.archetypeId).nominalBounds;
    return {
      inst,
      m: composeSanctumInstanceMatrix(inst),
      invScaleSq: 1 / (inst.uniformScale * inst.uniformScale),
      min: bounds.min,
      max: bounds.max,
    };
  });
}

function worldPointToLocal(
  p: readonly [number, number, number],
  item: PreparedInstanceBounds,
): [number, number, number] {
  const dx = p[0] - (item.m[12] as number);
  const dy = p[1] - (item.m[13] as number);
  const dz = p[2] - (item.m[14] as number);
  const k = item.invScaleSq;
  return [
    ((item.m[0] as number) * dx + (item.m[1] as number) * dy + (item.m[2] as number) * dz) * k,
    ((item.m[4] as number) * dx + (item.m[5] as number) * dy + (item.m[6] as number) * dz) * k,
    ((item.m[8] as number) * dx + (item.m[9] as number) * dy + (item.m[10] as number) * dz) * k,
  ];
}

function cameraClearanceToItem(
  pos: readonly [number, number, number],
  item: PreparedInstanceBounds,
): number {
  const lp = worldPointToLocal(pos, item);
  if (
    item.inst.archetypeId === 'ribbed-temple-arch' &&
    Math.abs(lp[2]) <= item.max[2] &&
    Math.abs(lp[0]) < 6.2 &&
    lp[1] >= 0 &&
    lp[1] < 15.2
  ) {
    return Math.min(6.2 - Math.abs(lp[0]), 15.2 - lp[1]) * item.inst.uniformScale;
  }
  const dx = Math.max(item.min[0] - lp[0], 0, lp[0] - item.max[0]);
  const dy = Math.max(item.min[1] - lp[1], 0, lp[1] - item.max[1]);
  const dz = Math.max(item.min[2] - lp[2], 0, lp[2] - item.max[2]);
  const outside = Math.hypot(dx, dy, dz) * item.inst.uniformScale;
  if (outside > 0) return outside;
  const insideMargin = Math.min(
    lp[0] - item.min[0],
    item.max[0] - lp[0],
    lp[1] - item.min[1],
    item.max[1] - lp[1],
    lp[2] - item.min[2],
    item.max[2] - lp[2],
  );
  return -insideMargin * item.inst.uniformScale;
}

function rayHitsItem(
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  item: PreparedInstanceBounds,
): boolean {
  const lo = worldPointToLocal(origin, item);
  const k = item.invScaleSq;
  const ld: [number, number, number] = [
    ((item.m[0] as number) * dir[0] +
      (item.m[1] as number) * dir[1] +
      (item.m[2] as number) * dir[2]) *
      k,
    ((item.m[4] as number) * dir[0] +
      (item.m[5] as number) * dir[1] +
      (item.m[6] as number) * dir[2]) *
      k,
    ((item.m[8] as number) * dir[0] +
      (item.m[9] as number) * dir[1] +
      (item.m[10] as number) * dir[2]) *
      k,
  ];
  let tmin = 0.25;
  let tmax = 950;
  for (let axis = 0; axis < 3; axis++) {
    const o = lo[axis] as number;
    const d = ld[axis] as number;
    const bMin = item.min[axis] as number;
    const bMax = item.max[axis] as number;
    if (Math.abs(d) < 1e-9) {
      if (o < bMin || o > bMax) return false;
      continue;
    }
    const invD = 1 / d;
    const t1 = (bMin - o) * invD;
    const t2 = (bMax - o) * invD;
    tmin = Math.max(tmin, Math.min(t1, t2));
    tmax = Math.min(tmax, Math.max(t1, t2));
    if (tmin > tmax) return false;
  }
  if (item.inst.archetypeId === 'ribbed-temple-arch') {
    const hx = lo[0] + ld[0] * tmin;
    const hy = lo[1] + ld[1] * tmin;
    const inOpening =
      (Math.abs(hx) < 6.4 && hy >= -0.2 && hy <= 9.8) ||
      (hy > 9.8 && Math.hypot(hx, hy - 9.8) < 6.4);
    if (inOpening) return false;
  }
  return true;
}

function estimateCameraCoverage(
  cam: SanctumCameraPreset,
  items: readonly PreparedInstanceBounds[],
): number {
  const yaw = (cam.yawDeg * Math.PI) / 180;
  const pitch = (cam.pitchDeg * Math.PI) / 180;
  const fwd: [number, number, number] = [
    -Math.sin(yaw) * Math.cos(pitch),
    Math.sin(pitch),
    -Math.cos(yaw) * Math.cos(pitch),
  ];
  const rLen = Math.hypot(fwd[2], -fwd[0]) || 1;
  const right: [number, number, number] = [-fwd[2] / rLen, 0, fwd[0] / rLen];
  const up: [number, number, number] = [
    right[1] * fwd[2] - right[2] * fwd[1],
    right[2] * fwd[0] - right[0] * fwd[2],
    right[0] * fwd[1] - right[1] * fwd[0],
  ];
  const tanY = Math.tan((cam.fovDeg * 0.5 * Math.PI) / 180);
  const tanX = tanY * (16 / 9);
  const cols = 48;
  const rows = 27;
  let hits = 0;

  for (let y = 0; y < rows; y++) {
    const ny = 1 - ((y + 0.5) / rows) * 2;
    for (let x = 0; x < cols; x++) {
      const nx = ((x + 0.5) / cols) * 2 - 1;
      const rx = fwd[0] + right[0] * nx * tanX + up[0] * ny * tanY;
      const ry = fwd[1] + right[1] * nx * tanX + up[1] * ny * tanY;
      const rz = fwd[2] + right[2] * nx * tanX + up[2] * ny * tanY;
      const rl = Math.hypot(rx, ry, rz) || 1;
      const dir: [number, number, number] = [rx / rl, ry / rl, rz / rl];
      if (items.some((item) => rayHitsItem(cam.position, dir, item))) hits++;
    }
  }
  return hits / (cols * rows);
}

describe('Ancient Canyon Sanctum 100M+ Triangle Flagship Tier', () => {
  it('builds 6 ultra-dense (140k-220k tri) watertight closed 2-manifold archetypes with outward CCW normals', () => {
    expect(SANCTUM_100M_ARCHETYPES).toHaveLength(6);
    expect(SANCTUM_100M_ARCHETYPES.map((a) => a.id)).toEqual(SANCTUM_ARCHETYPE_IDS);

    let totalUniqueTriangles = 0;
    for (const spec of SANCTUM_100M_ARCHETYPES) {
      const mesh = spec.buildMesh();
      const vertexCount = mesh.positions.length / 3;
      const triangleCount = mesh.indices.length / 3;
      totalUniqueTriangles += triangleCount;

      expect(triangleCount).toBe(spec.targetTriangles);
      expect(triangleCount).toBeGreaterThanOrEqual(140_000);
      expect(triangleCount).toBeLessThanOrEqual(220_000);
      expect(mesh.normals.length).toBe(vertexCount * 3);
      expect(mesh.uvs.length).toBe(vertexCount * 2);

      assertAllFinite(mesh.positions, `${spec.id}.positions`);
      assertAllFinite(mesh.normals, `${spec.id}.normals`);
      assertAllFinite(mesh.uvs, `${spec.id}.uvs`);

      const topo = inspectManifoldAndWindingFast(mesh);
      expect(topo.components).toBe(1);
      expect(topo.duplicateDirectedEdges).toBe(0);
      expect(topo.openBoundaryEdges).toBe(0);
      expect(topo.minArea).toBeGreaterThan(1e-5);
      expect(topo.inwardNormalTriangles).toBe(0);
      expect(topo.enclosedVolume).toBeGreaterThan(100);

      const bounds = computeSanctumMeshBounds(mesh.positions);
      expect(bounds.radius).toBeGreaterThan(5);
      expect(bounds.radius).toBeLessThan(35);

      const tangents = computeTangentVec4(mesh.positions, mesh.normals, mesh.uvs, mesh.indices);
      expect(tangents.ok).toBe(true);
    }

    expect(totalUniqueTriangles).toBeGreaterThanOrEqual(1_000_000);
  }, 30_000);

  it('places 636 rigid uniform-scale instances (>= 120 guardian statues) exceeding 100,000,000 virtual source triangles', () => {
    expect(SANCTUM_100M_MATERIALS.map((m) => m.id)).toEqual(SANCTUM_MATERIAL_IDS);
    expect(SANCTUM_100M_INSTANCES.length).toBeGreaterThanOrEqual(580);
    expect(SANCTUM_100M_INSTANCES.length).toBeLessThanOrEqual(660);

    const uniqueIds = new Set(SANCTUM_100M_INSTANCES.map((i) => i.id));
    expect(uniqueIds.size).toBe(SANCTUM_100M_INSTANCES.length);

    for (const inst of SANCTUM_100M_INSTANCES) {
      expect(getSanctum100mArchetype(inst.archetypeId).id).toBe(inst.archetypeId);
      expect(getSanctum100mMaterial(inst.materialId).id).toBe(inst.materialId);
      expect(inst.uniformScale).toBeGreaterThan(0.2);
      expect(inst.uniformScale).toBeLessThan(6.0);
      expect(inst.position.every(Number.isFinite)).toBe(true);
      expect(inst.rotationEuler.every(Number.isFinite)).toBe(true);

      const qLen = Math.hypot(...inst.rotationQuat);
      expect(qLen).toBeCloseTo(1, 5);

      const mat = composeSanctumInstanceMatrix(inst);
      expect(isRigidUniformPositiveScale(mat, inst.uniformScale)).toBe(true);
    }

    const stats = computeSanctum100mStats();
    expect(stats.totalVirtualTriangles).toBeGreaterThanOrEqual(100_000_000);
    expect(stats.archetypeCounts['guardian-relic-monolith']).toBeGreaterThanOrEqual(120);
    expect(stats.minDepthMeters).toBeLessThanOrEqual(2.5);
    expect(stats.maxDepthMeters).toBeGreaterThanOrEqual(550.0);
    expect(stats.zoneCounts.foreground).toBeGreaterThan(0);
    expect(stats.zoneCounts.midground).toBeGreaterThan(0);
    expect(stats.zoneCounts.background).toBeGreaterThan(0);

    for (const id of SANCTUM_ARCHETYPE_IDS) {
      expect(stats.archetypeCounts[id]).toBeGreaterThan(0);
    }
    for (const matId of SANCTUM_MATERIAL_IDS) {
      expect(stats.materialCounts[matId]).toBeGreaterThanOrEqual(90);
    }
  });

  it('keeps all 4 camera presets free of mesh penetration while achieving >= 95% 16:9 viewport coverage', () => {
    expect(SANCTUM_100M_CAMERAS).toHaveLength(4);
    const items = prepareInstanceBounds();

    for (const cam of SANCTUM_100M_CAMERAS) {
      expect(getSanctum100mCamera(cam.id).id).toBe(cam.id);
      expect(cam.fovDeg).toBeGreaterThanOrEqual(45);
      expect(cam.fovDeg).toBeLessThanOrEqual(65);

      let minClearance = Number.POSITIVE_INFINITY;
      for (const item of items) {
        const c = cameraClearanceToItem(cam.position, item);
        if (c < minClearance) minClearance = c;
      }
      expect(minClearance).toBeGreaterThan(1.5);

      const coverage = estimateCameraCoverage(cam, items);
      expect(coverage).toBeGreaterThanOrEqual(0.95);
    }
  });

  const hasPrebaked100mManifest = existsSync(resolve(GENERATED_100M_DIR, 'manifest.json'));

  it.skipIf(!hasPrebaked100mManifest)(
    'decodes and validates all 6 baked 100M-tier .clod binaries in /tmp/cluster-lod-sanctum-100m-generated with >= 10 DAG levels',
    () => {
      const manifestPath = resolve(GENERATED_100M_DIR, 'manifest.json');
      expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      readonly schemaVersion: number;
      readonly tier: string;
      readonly archetypeCount: number;
      readonly sceneInstanceCount: number;
      readonly sceneTotalVirtualTriangles: number;
      readonly archetypes: readonly {
        readonly id: string;
        readonly byteLength: number;
        readonly sourceTriangles: number;
        readonly coarsestTriangles: number;
        readonly levelCount: number;
        readonly openBoundaryEdges: number;
      }[];
    };

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.tier).toBe('sanctum-100m');
    expect(manifest.archetypeCount).toBe(6);
    expect(manifest.sceneTotalVirtualTriangles).toBeGreaterThanOrEqual(100_000_000);

    for (const spec of SANCTUM_100M_ARCHETYPES) {
      const entry = manifest.archetypes.find((a) => a.id === spec.id);
      expect(entry).toBeDefined();
      if (!entry) continue;

      const clodPath = resolve(GENERATED_100M_DIR, `${spec.id}.clod`);
      expect(existsSync(clodPath)).toBe(true);

      const bytes = new Uint8Array(readFileSync(clodPath));
      expect(bytes.byteLength).toBe(entry.byteLength);

      const decoded = decodeClusterLodBin(bytes);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;

      const h = decoded.value.header;
      expect(h.levelCount).toBeGreaterThanOrEqual(10);
      expect(h.levelCount).toBe(entry.levelCount);
      expect(entry.sourceTriangles).toBe(spec.targetTriangles);
      expect(entry.openBoundaryEdges).toBe(0);

      const beyondRoot = clusterLodBeyondRootSentinel(h.groupCount);
      let finestTris = 0;
      let coarsestTris = 0;
      for (const cl of decoded.value.clusters) {
        if (cl.producer === 0) finestTris += cl.indexCount / 3;
        if (cl.consumer === beyondRoot) coarsestTris += cl.indexCount / 3;
      }
      expect(finestTris).toBe(spec.targetTriangles);
      expect(coarsestTris).toBe(entry.coarsestTriangles);
    }
  });
});
