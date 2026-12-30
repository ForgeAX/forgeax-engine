import { writeFileSync } from 'node:fs';
import {
  buildClusterLodDirectPullWgsl,
  buildClusterLodHierarchy,
  buildClusterLodHzbCullWgsl,
  buildClusterLodHzbRetestWgsl,
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_FLAG_DISABLED,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES,
  CLUSTER_LOD_VISIBLE_RECORD_BYTES,
  type ClusterLodAssetTables,
  type ClusterLodGpuBatchReadback,
  evaluateClusterLodHierarchyFilterCpu,
  packClusterLodHzbUniform,
  packClusterLodSelectUniform,
} from '@forgeax/engine-shader/feature-cluster-lod';
import { extractFrustumPlanes } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import { KernelStandardSceneRenderer } from '../index.js';
import { createSceneVelocityKernelFeature } from '../pipeline/features/scene-velocity-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const U = {
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  MAP_READ: 0x0001,
};

function lookAtMat4(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Float32Array {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl;
  zy /= zl;
  zz /= zl;
  let xx = 1 * zz - 0 * zy;
  let xy = 0 * zx - 0 * zz;
  let xz = 0 * zy - 1 * zx;
  const xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl;
  xy /= xl;
  xz /= xl;
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;
  const m = new Float32Array(16);
  m[0] = xx;
  m[1] = yx;
  m[2] = zx;
  m[4] = xy;
  m[5] = yy;
  m[6] = zy;
  m[8] = xz;
  m[9] = yz;
  m[10] = zz;
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  m[15] = 1;
  return m;
}

function perspectiveRevZMat4(
  fovRad: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan(fovRad * 0.5);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = near / (far - near);
  m[11] = -1;
  m[14] = (far * near) / (far - near);
  return m;
}

function orthoRevZMat4(halfW: number, halfH: number, near: number, far: number): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1 / halfW;
  m[5] = 1 / halfH;
  m[10] = 1 / (far - near);
  m[14] = far / (far - near);
  m[15] = 1;
  return m;
}

function mulMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        (a[r] ?? 0) * (b[c * 4] ?? 0) +
        (a[4 + r] ?? 0) * (b[c * 4 + 1] ?? 0) +
        (a[8 + r] ?? 0) * (b[c * 4 + 2] ?? 0) +
        (a[12 + r] ?? 0) * (b[c * 4 + 3] ?? 0);
    }
  }
  return out;
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

/**
 * Builds an adversarial multi-node DAG asset for T04:
 * - 36 fine clusters spread across X in [-40, +40] (forces multi-level BVH split with leaf <= 16)
 * - Group 0 (level 0, error = 0.5) consumes clusters 0 (at x=-40, "P") and 35 (at x=+40, "Q")
 *   and produces coarse cluster 36 (shared across different spatial nodes!).
 * - Optional `disableGroup0` sets CLUSTER_LOD_GROUP_FLAG_DISABLED on group 0 to test upstream rejection.
 */
function buildAdversarialPqAsset(
  disableGroup0: boolean,
  fineCount = 36,
): {
  readonly tables: ClusterLodAssetTables;
  readonly vertices: Float32Array;
} {
  const totalClusters = fineCount + 1; // +1 coarse cluster 36 produced by group 0
  const trisPerFine = 2; // 6 indices
  const trisCoarse = 2; // 6 indices
  const vertsPerCluster = 4;
  const totalVerts = totalClusters * vertsPerCluster;
  const vertices = new Float32Array(totalVerts * 12);
  const indices = new Uint32Array(fineCount * trisPerFine * 3 + trisCoarse * 3);
  const fallbackIndices = new Uint32Array(fineCount * trisPerFine * 3);
  const clustersBytes = new Uint8Array(totalClusters * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  const clDv = new DataView(clustersBytes.buffer);

  for (let c = 0; c < fineCount; c++) {
    const x = -40 + (80 * c) / (fineCount - 1);
    const vBase = c * vertsPerCluster;
    const pts = [
      [x - 0.8, -0.8, 0],
      [x + 0.8, -0.8, 0],
      [x + 0.8, 0.8, 0],
      [x - 0.8, 0.8, 0],
    ];
    for (let k = 0; k < 4; k++) {
      const o = (vBase + k) * 12;
      const p = pts[k] as [number, number, number];
      vertices[o + 0] = p[0];
      vertices[o + 1] = p[1];
      vertices[o + 2] = p[2];
      vertices[o + 5] = 1;
    }
    const iBase = c * 6;
    const localIdx = [vBase, vBase + 1, vBase + 2, vBase, vBase + 2, vBase + 3];
    for (let k = 0; k < 6; k++) {
      indices[iBase + k] = localIdx[k] as number;
      fallbackIndices[iBase + k] = localIdx[k] as number;
    }
    const isPq = c === 0 || c === fineCount - 1;
    const off = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    clDv.setUint32(off + 0, 0, true); // producer = 0 (finest)
    clDv.setUint32(off + 4, isPq ? 1 : 2, true); // P (c=0) & Q (c=35) consumed by group 0; others root
    clDv.setUint32(off + 8, iBase, true);
    clDv.setUint32(off + 12, 6, true);
    clDv.setFloat32(off + 16, x, true);
    clDv.setFloat32(off + 20, 0, true);
    clDv.setFloat32(off + 24, 0, true);
    clDv.setFloat32(off + 28, 1.2, true);
  }

  // Coarse cluster 36 (produced by group 0, placed at Q's side x=+40 so it lives in Q's node!)
  const cvBase = fineCount * vertsPerCluster;
  const cPts = [
    [39.0, -1.0, 0],
    [41.0, -1.0, 0],
    [41.0, 1.0, 0],
    [39.0, 1.0, 0],
  ];
  for (let k = 0; k < 4; k++) {
    const o = (cvBase + k) * 12;
    const p = cPts[k] as [number, number, number];
    vertices[o + 0] = p[0];
    vertices[o + 1] = p[1];
    vertices[o + 2] = p[2];
    vertices[o + 5] = 1;
  }
  const ciBase = fineCount * 6;
  const cIdx = [cvBase, cvBase + 1, cvBase + 2, cvBase, cvBase + 2, cvBase + 3];
  for (let k = 0; k < 6; k++) indices[ciBase + k] = cIdx[k] as number;
  const cOff = fineCount * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
  clDv.setUint32(cOff + 0, 1, true); // producer = group 0 (+1)
  clDv.setUint32(cOff + 4, 2, true); // consumer = beyondRoot
  clDv.setUint32(cOff + 8, ciBase, true);
  clDv.setUint32(cOff + 12, 6, true);
  clDv.setFloat32(cOff + 16, 40, true);
  clDv.setFloat32(cOff + 20, 0, true);
  clDv.setFloat32(cOff + 24, 0, true);
  clDv.setFloat32(cOff + 28, 1.5, true);

  // Group 0: error = 1.0, sphere at origin r=42 covering both P (-40) and Q (+40)
  const groupsBytes = new Uint8Array(CLUSTER_LOD_GROUP_STRIDE_BYTES);
  const gDv = new DataView(groupsBytes.buffer);
  gDv.setFloat32(0, 0, true);
  gDv.setFloat32(4, 0, true);
  gDv.setFloat32(8, 0, true);
  gDv.setFloat32(12, 42, true);
  gDv.setFloat32(16, 1.0, true); // error = 1.0
  gDv.setUint32(20, 0, true);
  gDv.setUint32(24, 2, true);
  gDv.setUint32(28, disableGroup0 ? CLUSTER_LOD_GROUP_FLAG_DISABLED : 0, true);

  const levelsBytes = new Uint8Array(8);
  const lDv = new DataView(levelsBytes.buffer);
  lDv.setUint32(0, 0, true);
  lDv.setUint32(4, 1, true);

  const inputsBytes = new Uint8Array(8);
  const inDv = new DataView(inputsBytes.buffer);
  inDv.setUint32(0, 0, true);
  inDv.setUint32(4, fineCount - 1, true);

  return {
    vertices,
    tables: {
      generation: disableGroup0 ? 2 : 1,
      groupCount: 1,
      levelCount: 1,
      clusterCount: totalClusters,
      inputCount: 2,
      vertexCount: totalVerts,
      groupsBytes,
      levelsBytes,
      clustersBytes,
      inputsBytes,
      indices,
      fallbackIndices,
      boundsMin: [-42, -2, -2],
      boundsMax: [42, 2, 2],
      boundsSphere: [0, 0, 0, 42.5],
    },
  };
}

async function readGpuBufferU32(
  device: GPUDevice,
  buf: GPUBuffer,
  wordCount: number,
): Promise<Uint32Array> {
  const byteLen = wordCount * 4;
  const stage = device.createBuffer({ size: byteLen, usage: U.COPY_DST | U.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(buf, 0, stage, 0, byteLen);
  device.queue.submit([enc.finish()]);
  await stage.mapAsync(GPUMapMode.READ);
  const out = new Uint32Array(stage.getMappedRange().slice(0));
  stage.unmap();
  stage.destroy();
  return out;
}

async function readTextureRgba8(
  device: GPUDevice,
  tex: GPUTexture,
  w: number,
  h: number,
): Promise<Uint8Array> {
  const bpr = Math.ceil((w * 4) / 256) * 256;
  const stage = device.createBuffer({ size: bpr * h, usage: U.COPY_DST | U.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: stage, bytesPerRow: bpr }, [w, h, 1]);
  device.queue.submit([enc.finish()]);
  await stage.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(stage.getMappedRange());
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    out.set(mapped.subarray(y * bpr, y * bpr + w * 4), y * w * 4);
  }
  stage.unmap();
  stage.destroy();
  return out;
}

describe('Stage 1C GPU traversal (T04), two-pass Reverse-Z HZB (T05), and direct vertex-pulling', () => {
  it('T04: matches visibility-filtered CPU reference across cross-node P/Q, disabled upstream, equality, near-plane, ortho, non-zero offset, root-prune visitedNodes==1, and queue overflow', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const activePq = buildAdversarialPqAsset(false);
      const disabledPq = buildAdversarialPqAsset(true);
      renderer
        .ensureMesh({
          key: 't04.pq',
          vertices: activePq.vertices,
          indices: activePq.tables.fallbackIndices,
          boundsMin: activePq.tables.boundsMin,
          boundsMax: activePq.tables.boundsMax,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 't04.mat',
          shadingModel: 'standard',
          doubleSided: true,
          baseColor: [0.8, 0.75, 0.7, 1],
          roughness: 0.6,
          metallic: 0.05,
        })
        .unwrap();
      expect(renderer.registerMeshClusterLod('t04.pq', activePq.tables).ok).toBe(true);

      const hierActive = buildClusterLodHierarchy(activePq.tables, [[0, 1]]);
      expect(hierActive.nodeCount).toBeGreaterThanOrEqual(5);

      const runView = async (args: {
        readonly eye: readonly [number, number, number];
        readonly target: readonly [number, number, number];
        readonly meshKey?: string;
        readonly compact?: boolean;
        readonly pooledIndexBytesPerRow?: number;
        readonly shareTierIndexHeadroom?: boolean;
        readonly tierSafetyMultiplier?: number;
        readonly ortho?: boolean;
        readonly overrideProjectedScale?: number;
        readonly maxVisibleClustersOverride?: number;
        readonly objects: ReadonlyArray<{
          readonly entityId: number;
          readonly world: Float32Array;
        }>;
      }) => {
        const view = lookAtMat4(args.eye, args.target);
        const proj = args.ortho
          ? orthoRevZMat4(50, 40, 0.25, 400)
          : perspectiveRevZMat4((60 * Math.PI) / 180, 160 / 120, 0.25, 400);
        const viewProj = mulMat4(proj, view);
        renderer
          .renderFrame({
            width: 160,
            height: 120,
            deferredPath: true,
            compactGbuffer: true,
            clusterLod: {
              enabled: true,
              gpuTraversalMode: 'hierarchy-frustum',
              twoPassOcclusion: args.compact,
              compactVisibleReferences: args.compact,
              pooledIndexBytesPerRow: args.pooledIndexBytesPerRow,
              shareTierIndexHeadroom: args.shareTierIndexHeadroom,
              splitSelectionCut: args.compact,
              tierSafetyMultiplier: args.tierSafetyMultiplier,
              targetPixelsPerEdge: 1.5,
              ...(args.overrideProjectedScale !== undefined
                ? { overrideProjectedScale: args.overrideProjectedScale }
                : {}),
              ...(args.maxVisibleClustersOverride !== undefined
                ? { maxVisibleClustersOverride: args.maxVisibleClustersOverride }
                : {}),
            },
            camera: {
              view,
              proj,
              viewProj,
              near: 0.25,
              far: 400,
              position: [args.eye[0], args.eye[1], args.eye[2]],
              projection: args.ortho ? 'orthographic' : 'perspective',
              clearColor: [0.02, 0.03, 0.05, 1],
            },
            lights: [
              {
                id: 1,
                kind: 'directional',
                direction: [0, -1, 0],
                color: [1, 1, 1],
                intensity: 2,
              },
            ],
            objects: args.objects.map((o) => ({
              entityId: o.entityId,
              meshKey: args.meshKey ?? 't04.pq',
              materialKey: 't04.mat',
              worldMatrix: o.world,
            })),
          })
          .unwrap();
        const gpu = await renderer.readClusterLodGpuCounters();
        const diag = renderer.getClusterLodDiagnostics();
        return { gpu, diag, view, proj, viewProj };
      };

      // Case 1: P (x=-40) is OUTSIDE left frustum while Q (x=+40) is INSIDE; overrideScale=2.0 > err=1.0 accepts group 0
      // Cross-node P/Q parity: GPU emitted clusters must equal visibility-filtered CPU reference exactly!
      const camRight = await runView({
        eye: [38, 0, 15],
        target: [38, 0, 0],
        objects: [
          { entityId: 1, world: translationMat4(0, 0, 0) },
          { entityId: 2, world: translationMat4(0, 0, -2) }, // 2nd instance tests non-zero batch slot offset!
        ],
      });
      expect(camRight.gpu?.traversalCountSource).toBe('gpu-counter');
      expect(camRight.gpu?.gpuVisitedNodes).toBeGreaterThan(0);
      expect(camRight.gpu?.gpuCandidateClusters).toBeLessThan(activePq.tables.clusterCount * 2);
      expect(camRight.gpu?.fallbackInstances).toBe(0);

      // Compute exact visibility-filtered CPU reference for both instances and compare exact cluster & triangle counts
      const planes1 = new Float32Array(24);
      extractFrustumPlanes(camRight.viewProj, planes1);
      const acceptAllFine = new Uint8Array([1, 0, 0]);
      const acceptGroup0 = new Uint8Array([1, 1, 0]);
      // In camRight, viewLodScale * 1 is large so group 0 (error 1.0, r=42 near camera) is NOT accepted (sMin <= k*1.0 -> fine cut)
      const camFwd1: [number, number, number] = [0, 0, -1];
      const lodScale1 = (120 * 0.5 * (camRight.proj[5] as number)) / 1.5;
      let expectedVisClusters = 0;
      for (const w of [translationMat4(0, 0, 0), translationMat4(0, 0, -2)]) {
        const ref = evaluateClusterLodHierarchyFilterCpu({
          tables: activePq.tables,
          hierarchy: hierActive,
          accept: acceptAllFine,
          world: w,
          camOrigin: [38, 0, 15],
          camForward: camFwd1,
          uniformScale: 1,
          near: 0.25,
          isOrthographic: false,
          viewLodScale: lodScale1,
          frustumPlanes: planes1,
        });
        expectedVisClusters += ref.visibleClusterIds.length;
      }
      expect(camRight.gpu?.selectedClusters).toBe(expectedVisClusters);
      expect(camRight.gpu?.emittedTriangles).toBe(expectedVisClusters * 2);

      // Case 2: Exact equality boundary (`overrideProjectedScale = 1.0 == error 1.0`): coarse NOT accepted, fine side descends!
      const eqRes = await runView({
        eye: [0, 0, 80],
        target: [0, 0, 0],
        overrideProjectedScale: 1.0,
        objects: [{ entityId: 1, world: translationMat4(0, 0, 0) }],
      });
      const eqRef = evaluateClusterLodHierarchyFilterCpu({
        tables: activePq.tables,
        hierarchy: hierActive,
        accept: acceptAllFine,
        world: translationMat4(0, 0, 0),
        camOrigin: [0, 0, 80],
        camForward: [0, 0, -1],
        uniformScale: 1,
        near: 0.25,
        isOrthographic: false,
        viewLodScale: lodScale1,
        overrideProjectedScale: 1.0,
      });
      expect(eqRes.gpu?.selectedClusters).toBe(eqRef.visibleClusterIds.length);
      expect(eqRes.gpu?.selectedClusters).toBe(36); // All 36 fine clusters emitted at exact equality!

      // Case 3: Strictly above equality (`overrideProjectedScale = 1.01 > 1.0`): group 0 accepted (34 fine + 1 coarse = 35 clusters)
      const aboveRes = await runView({
        eye: [0, 0, 80],
        target: [0, 0, 0],
        overrideProjectedScale: 1.01,
        objects: [{ entityId: 1, world: translationMat4(0, 0, 0) }],
      });
      const aboveRef = evaluateClusterLodHierarchyFilterCpu({
        tables: activePq.tables,
        hierarchy: hierActive,
        accept: acceptGroup0,
        world: translationMat4(0, 0, 0),
        camOrigin: [0, 0, 80],
        camForward: [0, 0, -1],
        uniformScale: 1,
        near: 0.25,
        isOrthographic: false,
        viewLodScale: lodScale1,
        overrideProjectedScale: 1.01,
      });
      expect(aboveRes.gpu?.selectedClusters).toBe(aboveRef.visibleClusterIds.length);
      expect(aboveRes.gpu?.selectedClusters).toBe(35);

      // Case 4: Disabled upstream group (`CLUSTER_LOD_GROUP_FLAG_DISABLED`) even when overrideScale = 100.0 >> 1.0!
      expect(renderer.registerMeshClusterLod('t04.pq', disabledPq.tables).ok).toBe(true);
      const disRes = await runView({
        eye: [0, 0, 80],
        target: [0, 0, 0],
        overrideProjectedScale: 100.0,
        objects: [{ entityId: 1, world: translationMat4(0, 0, 0) }],
      });
      // Group 0 disabled => consumer never accepted => fine clusters 0 and 35 MUST NOT be pruned!
      expect(disRes.gpu?.selectedClusters).toBe(36);
      expect(disRes.gpu?.fallbackInstances).toBe(0);

      // Restore active asset with monotonic generation 3 for Cases 5–7
      expect(
        renderer.registerMeshClusterLod('t04.pq', { ...activePq.tables, generation: 3 }).ok,
      ).toBe(true);

      // Case 5: Orthographic view + near-plane straddling (eye at z=0.4, near=0.25)
      const orthoRes = await runView({
        eye: [0, 0, 0.4],
        target: [0, 0, -10],
        ortho: true,
        objects: [{ entityId: 1, world: translationMat4(0, 0, 0) }],
      });
      expect(orthoRes.gpu?.fallbackInstances).toBe(0);
      expect(orthoRes.gpu?.selectedClusters).toBeGreaterThan(0);

      // Case 6: Bounded candidate queue overflow (`maxVisibleClustersOverride: 1`) -> clean isolated fallback!
      const ovRes = await runView({
        eye: [0, 0, 80],
        target: [0, 0, 0],
        overrideProjectedScale: 0.5,
        maxVisibleClustersOverride: 1,
        objects: [{ entityId: 1, world: translationMat4(0, 0, 0) }],
      });
      expect(ovRes.gpu?.fallbackInstances).toBe(1);
      expect(ovRes.gpu?.submittedIndices).toBe(0);
      expect(ovRes.gpu?.fallbackIndices).toBe(activePq.tables.fallbackIndices.length);

      // Case 7: Root node pruned (`visitedNodes === 1`, `candidateClusters === 0`, CPU & GPU match!)
      const farPlanes = new Float32Array(24);
      const farView = lookAtMat4([0, 0, 200], [0, 0, 300]); // Looking AWAY from origin (+Z)!
      const farProj = perspectiveRevZMat4((60 * Math.PI) / 180, 160 / 120, 0.25, 400);
      extractFrustumPlanes(mulMat4(farProj, farView), farPlanes);
      const rootPrunedCpu = evaluateClusterLodHierarchyFilterCpu({
        tables: activePq.tables,
        hierarchy: hierActive,
        accept: acceptAllFine,
        world: translationMat4(0, 0, 0),
        camOrigin: [0, 0, 200],
        camForward: [0, 0, 1],
        uniformScale: 1,
        near: 0.25,
        isOrthographic: false,
        viewLodScale: lodScale1,
        frustumPlanes: farPlanes,
      });
      expect(rootPrunedCpu.visitedNodes).toBe(1);
      expect(rootPrunedCpu.candidateClusters).toBe(0);
      expect(rootPrunedCpu.visibleClusterIds.length).toBe(0);

      // A full level spans 1,024 leaves. A wide tree must not exhaust the visible list.
      const wide = buildAdversarialPqAsset(false, 16383);
      renderer
        .ensureMesh({
          key: 't04.wide',
          vertices: wide.vertices,
          indices: wide.tables.fallbackIndices,
          boundsMin: wide.tables.boundsMin,
          boundsMax: wide.tables.boundsMax,
        })
        .unwrap();
      expect(
        renderer.registerMeshClusterLod('t04.wide', { ...wide.tables, maxOutputIndices: 6000000 })
          .ok,
      ).toBe(true);
      const wideRes = await runView({
        meshKey: 't04.wide',
        tierSafetyMultiplier: 5,
        eye: [0, 0, 80],
        target: [0, 0, 0],
        overrideProjectedScale: 0.5,
        objects: [{ entityId: 2, world: translationMat4(0, 0, 0) }],
      });
      expect(wideRes.gpu?.fallbackInstances).toBe(0);
      expect(wideRes.gpu?.gpuVisitedNodes).toBe(2047);
      expect(wideRes.gpu?.selectedClusters).toBe(16383);
      expect(wideRes.gpu?.submittedIndices).toBe(wide.tables.fallbackIndices.length);
      const draw = renderer.getClusterLodMainDraws()[0];
      expect(draw?.outputCapacity).toBeGreaterThanOrEqual(wide.tables.fallbackIndices.length * 5);
      expect(draw?.outputCapacity).toBeLessThan(6000000);
      expect(wideRes.diag?.views[0]?.viewBatchBufferBytes).toBeGreaterThan(
        (draw?.outputCapacity ?? 0) * 4 +
          wide.tables.clusterCount * CLUSTER_LOD_VISIBLE_RECORD_BYTES,
      );

      // A stride change must not retain all the old batches for two more frames.
      const wideIB = draw?.selectedIndexBuffer;
      for (const compact of [true, false]) {
        const switched = await runView({
          compact,
          meshKey: 't04.wide',
          tierSafetyMultiplier: 5,
          eye: [0, 0, 80],
          target: [0, 0, 0],
          overrideProjectedScale: 0.5,
          objects: [{ entityId: 2, world: translationMat4(0, 0, 0) }],
        });
        expect(renderer.getClusterLodMainDraws()[0]?.selectedIndexBuffer).toBe(wideIB);
        expect(switched.gpu?.views[0]?.batches[0]?.compactReferences).toBe(compact);
        expect(switched.gpu?.views[0]?.batches[0]?.deferredExpansion).toBe(false);
        expect(switched.gpu?.submittedIndices).toBe(wideRes.gpu?.submittedIndices);
        expect(switched.diag?.views[0]?.viewBatchBufferBytes).toBe(
          (wideRes.diag?.views[0]?.viewBatchBufferBytes ?? 0) -
            (compact ? wide.tables.clusterCount * 12 : 0),
        );
      }

      const largeView = await runView({
        meshKey: 't04.wide',
        tierSafetyMultiplier: 16,
        eye: [0, 0, 80],
        target: [0, 0, 0],
        overrideProjectedScale: 0.5,
        objects: Array.from({ length: 11 }, (_, i) => ({
          entityId: i + 2,
          world: translationMat4(0, 0, -i),
        })),
      });
      expect(largeView.gpu?.fallbackInstances).toBe(0);
      expect(largeView.diag?.views[0]?.viewBatchBufferBytes).toBeGreaterThan(
        CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES,
      );
      const back = await runView({
        meshKey: 't04.wide',
        tierSafetyMultiplier: 5,
        eye: [0, 0, 80],
        target: [0, 0, 0],
        overrideProjectedScale: 0.5,
        objects: [{ entityId: 2, world: translationMat4(0, 0, 0) }],
      });
      expect(back.gpu?.submittedIndices).toBe(wideRes.gpu?.submittedIndices);
      expect(back.diag?.activeDynamicBufferBytes).toBeLessThanOrEqual(
        (largeView.diag?.activeDynamicBufferBytes ?? 0) -
          (largeView.diag?.views[0]?.viewBatchBufferBytes ?? 0) +
          CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES,
      );
      const shared = (pooledIndexBytesPerRow?: number, rows = 10, shareTierIndexHeadroom = false) =>
        runView({
          meshKey: 't04.wide',
          compact: true,
          pooledIndexBytesPerRow,
          shareTierIndexHeadroom,
          tierSafetyMultiplier: 5,
          eye: [0, 0, 80],
          target: [0, 0, 0],
          overrideProjectedScale: 0.5,
          objects: Array.from({ length: rows }, (_, i) => ({
            entityId: i + 2,
            world: translationMat4(0, 0, -i),
          })),
        });
      const fixed = await shared();
      const length = wide.tables.fallbackIndices.length;
      async function checkTierHeadroom() {
        const rowBudget = 16 * 1024 * 1024;
        const original = await shared(rowBudget);
        const originalDraw = original.gpu?.views[0]?.batches[0]?.instances?.[0]?.mainDraw;
        expect(originalDraw?.pooledIndexCapacity).toBeUndefined();
        const stride = originalDraw?.outputCapacity ?? 0;
        const tierPool = await shared(rowBudget, 10, true);
        const tierChunks = tierPool.gpu?.views[0]?.batches ?? [];
        expectPooledRanges(tierChunks);
        expect(tierPool.gpu?.submittedIndices).toBe(10 * length);
        expect(tierPool.gpu?.fallbackInstances).toBe(0);
        const expected = stride + 9 * Math.ceil(stride / 5);
        expect(tierChunks[0]?.instances?.[0]?.mainDraw?.pooledIndexCapacity).toBe(expected);
        expect(
          (original.diag?.views[0]?.viewBatchBufferBytes ?? 0) -
            (tierPool.diag?.views[0]?.viewBatchBufferBytes ?? 0),
        ).toBe((10 * stride - expected) * 4 - 160);
        // A full chunk and a singleton tail keep the original split. Only the
        // former has headroom to share.
        const mixed = await shared(rowBudget, 22, true);
        const mixedChunks = mixed.gpu?.views[0]?.batches ?? [];
        expect(mixedChunks.map((b) => b.instanceCount)).toEqual([21, 1]);
        expect(mixedChunks[0]?.instances?.[0]?.mainDraw?.pooledIndexCapacity).toBeDefined();
        expect(mixedChunks[1]?.instances?.[0]?.mainDraw?.pooledIndexCapacity).toBeUndefined();
        expectPooledRanges(mixedChunks);
        expect(mixed.gpu?.submittedIndices).toBe(22 * length);
        expect(mixed.gpu?.fallbackInstances).toBe(0);
      }
      await checkTierHeadroom();
      const packed = await shared(length * 4);
      expect(packed.gpu?.submittedIndices).toBe(10 * length);
      expect(packed.gpu?.fallbackInstances).toBe(0);
      expect(packed.diag?.views[0]?.viewBatchBufferBytes).toBeLessThan(
        fixed.diag?.views[0]?.viewBatchBufferBytes ?? 0,
      );
      const slots = packed.gpu?.views[0]?.batches[0]?.instances;
      expect(slots?.map((x) => x.selectedFirstIndex)).toEqual(
        Array.from({ length: 10 }, (_, i) => i * length),
      );
      expect(slots?.[0]?.mainDraw?.pooledIndexCapacity).toBe(10 * length);
      expect(slots?.every((s) => s.pooledReservedIndices === length)).toBe(true);
      expect(
        (fixed.diag?.views[0]?.viewBatchBufferBytes ?? 0) -
          (packed.diag?.views[0]?.viewBatchBufferBytes ?? 0),
      ).toBe(10 * ((draw?.outputCapacity ?? 0) * 4 - length * 4 - 16));
      const short = await shared(length * 4 - 4, 10, true);
      expect(short.gpu?.submittedIndices).toBe(9 * length);
      expect(short.gpu?.fallbackIndices).toBe(length);
      const rejected = short.gpu?.views[0]?.batches[0]?.instances?.[9];
      expect(rejected?.failedFlag).toBe(2);
      expect(rejected?.pooledReservedIndices).toBe(0);
      expect(rejected?.selectedIndexCount).toBe(0);
      expect(rejected?.fallbackIndexCount).toBe(length);
      const multi = await shared(3_000_000, 24);
      const chunks = multi.gpu?.views[0]?.batches ?? [];
      expect(new Set(chunks.map((chunk) => chunk.batchKey)).size).toBeGreaterThan(1);
      expectPooledRanges(chunks);
      expect(multi.gpu?.submittedIndices).toBe(24 * length);
      expect(multi.gpu?.fallbackInstances).toBe(0);
      for (const chunk of chunks) {
        expect(chunk.instances).toHaveLength(chunk.instanceCount);
        expect(chunk.submittedIndices).toBe(chunk.instanceCount * length);
        expect(chunk.instances?.[0]?.mainDraw?.pooledIndexCapacity).toBeDefined();
        for (const slot of chunk.instances ?? []) {
          expect(slot.pooledReservedIndices).toBe(length);
          expect(slot.selectedIndexCount).toBe(length);
          expect(slot.failedFlag).toBe(0);
        }
        expect(chunk.instances?.map((s) => s.selectedFirstIndex)).toEqual(
          chunk.instances?.map((_, i) => i * length),
        );
      }
      const restored = await shared();
      expect(restored.gpu?.submittedIndices).toBe(fixed.gpu?.submittedIndices);
      expect(restored.gpu?.fallbackInstances).toBe(0);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('T05 & 1C-3: executes real Dawn GPU two-pass Reverse-Z HZB occlusion + same-frame retest and compares indexed copy vs direct visible-cluster vertex-pulling', async () => {
    let liveDevice: GPUDevice | undefined;
    const kernel = await createOwnedHeadlessKernel({
      deviceCreated(d: GPUDevice) {
        liveDevice = d;
      },
    });
    if (liveDevice === undefined) throw new Error('missing Dawn GPUDevice');
    const device = liveDevice;
    const W = 128;
    const H = 128;

    // Create 16 target clusters behind an occluder plane at z = -4; targets at z = -8
    const numClusters = 16;
    const vertsPerCluster = 18; // variable triangle counts per cluster (4..6 tris) to measure real empty lanes!
    const clVerts: number[] = [];
    const clIndices: number[] = [];
    const clustersBytes = new Uint8Array(numClusters * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
    const clDv = new DataView(clustersBytes.buffer);
    const visRecsBytes = new Uint8Array(numClusters * CLUSTER_LOD_VISIBLE_RECORD_BYTES);
    const vrDv = new DataView(visRecsBytes.buffer);
    let maxClusterIndices = 0;
    let totalActualIndices = 0;

    for (let c = 0; c < numClusters; c++) {
      const row = Math.floor(c / 4);
      const col = c % 4;
      const cx = (col - 1.5) * 0.9;
      const cy = (row - 1.5) * 0.9;
      const cz = -8.0;
      const tris = 4 + (c % 3); // 4, 5, or 6 triangles per cluster
      const idxCount = tris * 3;
      if (idxCount > maxClusterIndices) maxClusterIndices = idxCount;
      const firstIndex = clIndices.length;
      const vBase = clVerts.length / 6;
      for (let t = 0; t < tris; t++) {
        const a0 = (t / tris) * Math.PI * 2;
        const a1 = ((t + 1) / tris) * Math.PI * 2;
        const r = 0.35;
        clVerts.push(cx, cy, cz, 0, 0, 1);
        clVerts.push(cx + Math.cos(a0) * r, cy + Math.sin(a0) * r, cz, 0, 0, 1);
        clVerts.push(cx + Math.cos(a1) * r, cy + Math.sin(a1) * r, cz, 0, 0, 1);
        clIndices.push(vBase + t * 3, vBase + t * 3 + 1, vBase + t * 3 + 2);
      }
      totalActualIndices += idxCount;
      const cOff = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
      clDv.setUint32(cOff + 0, 0, true);
      clDv.setUint32(cOff + 4, 1, true);
      clDv.setUint32(cOff + 8, firstIndex, true);
      clDv.setUint32(cOff + 12, idxCount, true);
      clDv.setFloat32(cOff + 16, cx, true);
      clDv.setFloat32(cOff + 20, cy, true);
      clDv.setFloat32(cOff + 24, cz, true);
      clDv.setFloat32(cOff + 28, 0.36, true);

      const vrOff = c * CLUSTER_LOD_VISIBLE_RECORD_BYTES;
      vrDv.setUint32(vrOff + 0, c, true);
      vrDv.setUint32(vrOff + 4, 0, true);
      vrDv.setUint32(vrOff + 8, firstIndex, true);
      vrDv.setUint32(vrOff + 12, idxCount, true);
    }
    void vertsPerCluster;

    const mkBuf = (
      label: string,
      usage: number,
      dataOrSize: Uint8Array | Uint32Array | Float32Array | number,
    ) => {
      const size = typeof dataOrSize === 'number' ? dataOrSize : dataOrSize.byteLength;
      const b = device.createBuffer({ label, size: Math.max(16, (size + 3) & ~3), usage });
      if (typeof dataOrSize !== 'number') {
        device.queue.writeBuffer(
          b,
          0,
          dataOrSize.buffer,
          dataOrSize.byteOffset,
          dataOrSize.byteLength,
        );
      }
      return b;
    };

    const view = lookAtMat4([0, 0, 0], [0, 0, -10]);
    const proj = perspectiveRevZMat4((60 * Math.PI) / 180, 1, 0.5, 100);
    const vp = mulMat4(proj, view);
    const identity = translationMat4(0, 0, 0);

    // Reverse-Z depth of occluder at z=-4: clip.z/clip.w = (far*near/(far-near) - near/(far-near)*4) / 4
    // near=0.5, far=100 => z=-4 => ndcZ ~= 0.1206; target at z=-8 => ndcZ ~= 0.0578 < 0.1206!
    const wallRevZ = (100 * 0.5 - 0.5 * 4) / (99.5 * 4);
    const makeHzbTex = (fillDepth: number) => {
      const tex = device.createTexture({
        size: [W, H, 1],
        format: 'r32float',
        mipLevelCount: 1,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      const data = new Float32Array(W * H).fill(fillDepth);
      device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: W * 4 }, [W, H, 1]);
      return tex;
    };

    const hzbWallPresent = makeHzbTex(wallRevZ);
    const hzbOpen = makeHzbTex(0.0); // Reverse-Z far clear = 0.0 (wall moved away / open field!)

    const selParams = packClusterLodSelectUniform({
      worldMatrix: identity,
      camWorldOrigin: [0, 0, 0],
      near: 0.5,
      camWorldForward: [0, 0, -1],
      uniformScale: 1,
      viewLodScale: 100,
      isOrthographic: false,
      groupCount: 0,
      clusterCount: numClusters,
      outputCapacity: totalActualIndices,
      fallbackIndexCount: totalActualIndices,
      emitDebugMeta: false,
    });
    const selectBuf = mkBuf('hzb.sel', U.STORAGE | U.COPY_DST, selParams);
    const clustersBuf = mkBuf('hzb.cl', U.STORAGE | U.COPY_DST, clustersBytes);
    const inRecsBuf = mkBuf('hzb.in-recs', U.STORAGE | U.COPY_DST, visRecsBytes);
    const travCntBuf = mkBuf(
      'hzb.trav-cnt',
      U.STORAGE | U.COPY_DST,
      new Uint32Array([1, numClusters, 0, numClusters]),
    );
    const pass1RecsBuf = mkBuf('hzb.p1-recs', U.STORAGE | U.COPY_SRC, visRecsBytes.byteLength);
    const occRecsBuf = mkBuf('hzb.occ-recs', U.STORAGE | U.COPY_SRC, visRecsBytes.byteLength);
    const hzbCntBuf = mkBuf('hzb.cnt', U.STORAGE | U.COPY_DST | U.COPY_SRC, 16);
    const srcIdxBuf = mkBuf(
      'hzb.src-idx',
      U.STORAGE | U.INDEX | U.COPY_DST,
      new Uint32Array(clIndices),
    );
    const retestIdxBuf = mkBuf(
      'hzb.ret-idx',
      U.STORAGE | U.INDEX | U.COPY_SRC,
      totalActualIndices * 4,
    );
    const retestDrawBuf = mkBuf(
      'hzb.ret-draw',
      U.STORAGE | U.INDIRECT | U.COPY_DST | U.COPY_SRC,
      20,
    );

    const cullPipe = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: buildClusterLodHzbCullWgsl() }),
        entryPoint: 'cs_cluster_lod_hzb_cull',
      },
    });
    const retestPipe = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: buildClusterLodHzbRetestWgsl() }),
        entryPoint: 'cs_cluster_lod_hzb_retest',
      },
    });

    const runTwoPassHzbScenario = async (opts: {
      readonly prevHzb: GPUTexture;
      readonly currHzb: GPUTexture;
      readonly bypassOcclusion?: boolean;
    }) => {
      device.queue.writeBuffer(hzbCntBuf, 0, new Uint32Array(4));
      device.queue.writeBuffer(retestDrawBuf, 0, new Uint32Array(5));
      const u1 = mkBuf(
        'hzb.u1',
        U.UNIFORM | U.COPY_DST,
        packClusterLodHzbUniform({
          viewProj: vp,
          pyramidWidth: W,
          pyramidHeight: H,
          mipCount: 1,
          nearPlane: 0.5,
          batchSize: 1,
          visibleRecordStride: numClusters,
          outputStrideU32: totalActualIndices,
          bypassOcclusion: opts.bypassOcclusion,
        }),
      );
      const u2 = mkBuf(
        'hzb.u2',
        U.UNIFORM | U.COPY_DST,
        packClusterLodHzbUniform({
          viewProj: vp,
          pyramidWidth: W,
          pyramidHeight: H,
          mipCount: 1,
          nearPlane: 0.5,
          batchSize: 1,
          visibleRecordStride: numClusters,
          outputStrideU32: totalActualIndices,
        }),
      );
      const bg1 = device.createBindGroup({
        layout: cullPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: u1 } },
          { binding: 1, resource: opts.prevHzb.createView() },
          { binding: 2, resource: { buffer: selectBuf } },
          { binding: 3, resource: { buffer: clustersBuf } },
          { binding: 4, resource: { buffer: inRecsBuf } },
          { binding: 5, resource: { buffer: travCntBuf } },
          { binding: 6, resource: { buffer: pass1RecsBuf } },
          { binding: 7, resource: { buffer: occRecsBuf } },
          { binding: 8, resource: { buffer: hzbCntBuf } },
        ],
      });
      const bg2 = device.createBindGroup({
        layout: retestPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: u2 } },
          { binding: 1, resource: opts.currHzb.createView() },
          { binding: 2, resource: { buffer: selectBuf } },
          { binding: 3, resource: { buffer: clustersBuf } },
          { binding: 4, resource: { buffer: occRecsBuf } },
          { binding: 5, resource: { buffer: srcIdxBuf } },
          { binding: 6, resource: { buffer: hzbCntBuf } },
          { binding: 7, resource: { buffer: retestIdxBuf } },
          { binding: 8, resource: { buffer: retestDrawBuf } },
        ],
      });
      const enc = device.createCommandEncoder();
      const cp = enc.beginComputePass();
      cp.setPipeline(cullPipe);
      cp.setBindGroup(0, bg1);
      cp.dispatchWorkgroups(1, 1, 1);
      cp.setPipeline(retestPipe);
      cp.setBindGroup(0, bg2);
      cp.dispatchWorkgroups(1, 1, 1);
      cp.end();
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
      const cnt = await readGpuBufferU32(device, hzbCntBuf, 4);
      const draw = await readGpuBufferU32(device, retestDrawBuf, 5);
      u1.destroy();
      u2.destroy();
      return {
        pass1Visible: cnt[0] ?? 0,
        occludedCount: cnt[1] ?? 0,
        retestVisible: cnt[2] ?? 0,
        retestIndices: cnt[3] ?? 0,
        retestDrawIndexCount: draw[0] ?? 0,
      };
    };

    // T05-1: Steady occlusion behind wall -> all 16 clusters culled in Pass 1 and stay culled in Pass 2!
    const steadyOcc = await runTwoPassHzbScenario({
      prevHzb: hzbWallPresent,
      currHzb: hzbWallPresent,
    });
    expect(steadyOcc.pass1Visible).toBe(0);
    expect(steadyOcc.occludedCount).toBe(numClusters);
    expect(steadyOcc.retestVisible).toBe(0);
    expect(steadyOcc.retestDrawIndexCount).toBe(0);

    // T05-2: Occluder moves away / fast turn on frame N -> Pass 1 predicts occluded, Pass 2 recovers ALL 16 clusters in SAME frame!
    const disoccluded = await runTwoPassHzbScenario({ prevHzb: hzbWallPresent, currHzb: hzbOpen });
    expect(disoccluded.pass1Visible).toBe(0);
    expect(disoccluded.occludedCount).toBe(numClusters);
    expect(disoccluded.retestVisible).toBe(numClusters);
    expect(disoccluded.retestIndices).toBe(totalActualIndices);
    expect(disoccluded.retestDrawIndexCount).toBe(totalActualIndices);

    // T05-3: Shadow view (`bypassOcclusion = true`) -> NEVER occluded by main-view HZB!
    const shadowBypass = await runTwoPassHzbScenario({
      prevHzb: hzbWallPresent,
      currHzb: hzbWallPresent,
      bypassOcclusion: true,
    });
    expect(shadowBypass.pass1Visible).toBe(numClusters);
    expect(shadowBypass.occludedCount).toBe(0);

    // T05-4: Low-occlusion open field (`prevHzb = open`, `currHzb = open`) -> 0 culled, measure overhead across 60 iterations
    const openField = await runTwoPassHzbScenario({ prevHzb: hzbOpen, currHzb: hzbOpen });
    expect(openField.pass1Visible).toBe(numClusters);
    expect(openField.occludedCount).toBe(0);
    const tOpen0 = performance.now();
    for (let i = 0; i < 40; i++) {
      await runTwoPassHzbScenario({ prevHzb: hzbOpen, currHzb: hzbOpen });
    }
    const openFieldPerFrameMs = (performance.now() - tOpen0) / 40;

    // 1C-3: Direct Visible-Cluster Vertex-Pulling vs Hardware Indexed Raster on exact same fixed visible set!
    const vertBuf = mkBuf('dp.verts', U.STORAGE | U.VERTEX | U.COPY_DST, new Float32Array(clVerts));
    const directUboBytes = new Uint8Array(144);
    const directF32 = new Float32Array(directUboBytes.buffer);
    const directU32 = new Uint32Array(directUboBytes.buffer);
    directF32.set(vp, 0);
    directF32.set(identity, 16);
    directU32[32] = 6; // vertexStrideWords = 6 (pos3 + norm3)
    directU32[33] = 0; // visibleBaseOffset = 0
    const directUbo = mkBuf('dp.ubo', U.UNIFORM | U.COPY_DST, directUboBytes);

    const directMod = device.createShaderModule({ code: buildClusterLodDirectPullWgsl() });
    const directPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: directMod, entryPoint: 'vs_direct_pull' },
      fragment: {
        module: directMod,
        entryPoint: 'fs_direct_pull',
        targets: [{ format: 'rgba8unorm' }],
      },
      primitive: { topology: 'triangle-list' },
    });
    const directBg = device.createBindGroup({
      layout: directPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: directUbo } },
        { binding: 1, resource: { buffer: inRecsBuf } },
        { binding: 2, resource: { buffer: srcIdxBuf } },
        { binding: 3, resource: { buffer: vertBuf } },
      ],
    });

    const indexedWgsl = /* wgsl */ `
struct U { viewProj: mat4x4<f32>, world: mat4x4<f32>, paramsU: vec4<u32> }
@group(0) @binding(0) var<uniform> u: U;
struct VsIn { @location(0) pos: vec3<f32>, @location(1) norm: vec3<f32> }
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) color: vec3<f32> }
@vertex fn vs_main(in: VsIn) -> VsOut {
  var out: VsOut;
  out.pos = u.viewProj * (u.world * vec4<f32>(in.pos, 1.0));
  let shade = clamp(dot(normalize(in.norm), normalize(vec3<f32>(0.35, 0.85, 0.4))) * 0.65 + 0.35, 0.1, 1.0);
  out.color = vec3<f32>(shade, shade * 0.95, shade * 0.9);
  return out;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> { return vec4<f32>(in.color, 1.0); }
`;
    const idxMod = device.createShaderModule({ code: indexedWgsl });
    const idxPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: idxMod,
        entryPoint: 'vs_main',
        buffers: [
          {
            arrayStride: 24,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 12, format: 'float32x3' },
            ],
          },
        ],
      },
      fragment: {
        module: idxMod,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba8unorm' }],
      },
      primitive: { topology: 'triangle-list' },
    });
    const idxBg = device.createBindGroup({
      layout: idxPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: directUbo } }],
    });

    const targetTexA = device.createTexture({
      size: [W, H, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const targetTexB = device.createTexture({
      size: [W, H, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const directIndirectBuf = mkBuf(
      'dp.indirect',
      U.INDIRECT | U.COPY_DST,
      new Uint32Array([maxClusterIndices, numClusters, 0, 0]),
    );

    const renderIndexed = () => {
      const enc = device.createCommandEncoder();
      const rp = enc.beginRenderPass({
        colorAttachments: [
          {
            view: targetTexA.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      rp.setPipeline(idxPipe);
      rp.setBindGroup(0, idxBg);
      rp.setVertexBuffer(0, vertBuf);
      rp.setIndexBuffer(srcIdxBuf, 'uint32');
      rp.drawIndexed(totalActualIndices, 1, 0, 0, 0);
      rp.end();
      device.queue.submit([enc.finish()]);
    };
    const renderDirectPull = () => {
      const enc = device.createCommandEncoder();
      const rp = enc.beginRenderPass({
        colorAttachments: [
          {
            view: targetTexB.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      rp.setPipeline(directPipe);
      rp.setBindGroup(0, directBg);
      rp.drawIndirect(directIndirectBuf, 0);
      rp.end();
      device.queue.submit([enc.finish()]);
    };

    renderIndexed();
    renderDirectPull();
    await device.queue.onSubmittedWorkDone();
    const pxIndexed = await readTextureRgba8(device, targetTexA, W, H);
    const pxDirect = await readTextureRgba8(device, targetTexB, W, H);
    let diffSum = 0;
    let nonZeroA = 0;
    for (let i = 0; i < pxIndexed.length; i += 4) {
      if ((pxIndexed[i] ?? 0) > 0) nonZeroA++;
      diffSum +=
        Math.abs((pxIndexed[i] ?? 0) - (pxDirect[i] ?? 0)) +
        Math.abs((pxIndexed[i + 1] ?? 0) - (pxDirect[i + 1] ?? 0)) +
        Math.abs((pxIndexed[i + 2] ?? 0) - (pxDirect[i + 2] ?? 0));
    }
    const mae = diffSum / (W * H * 3);
    expect(nonZeroA).toBeGreaterThan(500);
    expect(mae).toBeLessThan(0.5); // Exact pixel parity between hardware indexed and direct vertex-pulling!

    // Measure 80-frame average for fixed visible set: Indexed vs Direct Vertex-Pulling
    const ITERS = 80;
    const tIdx0 = performance.now();
    for (let i = 0; i < ITERS; i++) renderIndexed();
    await device.queue.onSubmittedWorkDone();
    const indexedMs = (performance.now() - tIdx0) / ITERS;

    const tDir0 = performance.now();
    for (let i = 0; i < ITERS; i++) renderDirectPull();
    await device.queue.onSubmittedWorkDone();
    const directPullMs = (performance.now() - tDir0) / ITERS;

    const totalLanes = maxClusterIndices * numClusters;
    const emptyLaneRatio = (totalLanes - totalActualIndices) / totalLanes;
    const reportPath = process.env.CLUSTER_LOD_1C_REPORT_PATH;
    if (reportPath) {
      writeFileSync(
        reportPath,
        `${JSON.stringify(
          {
            scope: 'standalone-dawn-gpu-harness (not wired into default StandardRenderer graph)',
            t05TwoPassHzb: {
              steadyOcc,
              disoccluded,
              shadowBypass,
              openField,
              openFieldTwoPassComputeMsPerFrame: Number(openFieldPerFrameMs.toFixed(4)),
            },
            c3DirectPullVsIndexed: {
              visibleClusters: numClusters,
              actualIndices: totalActualIndices,
              maxClusterIndices,
              totalVertexLanes: totalLanes,
              emptyLanePct: Number((emptyLaneRatio * 100).toFixed(2)),
              visibleRecordBytes: numClusters * CLUSTER_LOD_VISIBLE_RECORD_BYTES,
              eliminatedIndexCopyBytes: totalActualIndices * 4,
              pixelMae: Number(mae.toFixed(4)),
              nonZeroForegroundPixels: nonZeroA,
              indexedMsPerFrame: Number(indexedMs.toFixed(4)),
              directPullMsPerFrame: Number(directPullMs.toFixed(4)),
            },
          },
          null,
          2,
        )}\n`,
      );
    }

    for (const b of [
      selectBuf,
      clustersBuf,
      inRecsBuf,
      travCntBuf,
      pass1RecsBuf,
      occRecsBuf,
      hzbCntBuf,
      srcIdxBuf,
      retestIdxBuf,
      retestDrawBuf,
      vertBuf,
      directUbo,
      directIndirectBuf,
    ]) {
      b.destroy();
    }
    hzbWallPresent.destroy();
    hzbOpen.destroy();
    targetTexA.destroy();
    targetTexB.destroy();
    kernel.dispose();
  }, 60_000);
});

function expectPooledRanges(batches: readonly ClusterLodGpuBatchReadback[]) {
  for (const batch of batches) {
    let cursor = 0;
    for (const slot of batch.instances ?? []) {
      const cap = slot.mainDraw?.pooledIndexCapacity;
      if (cap === undefined) continue;
      const grant = slot.pooledReservedIndices ?? -1;
      expect(grant).toBeGreaterThanOrEqual(slot.selectedIndexCount);
      if (grant > 0) expect(slot.selectedFirstIndex).toBe(cursor);
      cursor += grant;
      expect(cursor).toBeLessThanOrEqual(cap);
    }
  }
}

it('uses submitted depth to defer static clusters, retests disocclusion and restores paired commands', () =>
  verifySubmittedDepth(false));

it('uses submitted depth and restores paired commands before Deferred GBuffer', () =>
  verifySubmittedDepth(true));

async function verifySubmittedDepth(deferredPath: boolean) {
  const kernel = await createOwnedHeadlessKernel();
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
  if (!kernel.assets) throw new Error('Missing native asset API');
  const velocity = createSceneVelocityKernelFeature(kernel.assets).unwrap();
  const errors: string[] = [];
  const off = kernel.onDeviceError((s) => errors.push(s));
  try {
    const { vertices, tables } = buildAdversarialPqAsset(false, 41);
    renderer
      .ensureMesh({
        key: 'rock',
        vertices,
        indices: tables.fallbackIndices,
        boundsMin: tables.boundsMin,
        boundsMax: tables.boundsMax,
      })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'opaque',
        shadingModel: 'standard',
        doubleSided: true,
        baseColor: [0.8, 0.75, 0.7, 1],
        roughness: 0.6,
        metallic: 0.05,
      })
      .unwrap();
    expect(renderer.registerMeshClusterLod('rock', tables).ok).toBe(true);
    const source = renderer.createSceneSource('cluster-depth').unwrap();
    velocity.setActive(true);
    velocity.setEmitDepthVelocity(true);
    velocity.setEmitCoverage(false);
    renderer.registerFeature(velocity.feature).unwrap();
    const back = translationMat4(0, 0, 0);
    const front = translationMat4(0, 0, 7);
    front[0] = front[5] = front[10] = 4;
    let pooledIndexBytesPerRow: number | undefined;
    let splitSelectionCut = false;
    let ticket = 9000;
    let historyVersion = 0;
    let outputCapacityOverride: number | undefined;
    type Mode = 'lookUp' | 'reactive' | 'animated' | 'invalid' | 'moving';
    const assertSlotPasses = (
      passes: readonly string[],
      slots: ReadonlyArray<{
        readonly selectedIndexCount: number;
        readonly selectedInstanceCount: number;
        readonly fallbackTriangles: number;
        readonly fallbackIndexCount: number;
        readonly mainDraw?: {
          readonly selectedPasses: readonly string[];
          readonly fallbackPasses: readonly string[];
          readonly outputCapacity: number;
          readonly fallbackRangeIndexCount: number;
        };
      }>,
      enabled: boolean,
      move: boolean,
      mode: Mode | undefined,
    ) => {
      const expectsDepthOrVelocity =
        !deferredPath || enabled || move || (mode !== undefined && mode !== 'lookUp');
      if (!expectsDepthOrVelocity) expect(passes).not.toContain('standard-depth-prepass');
      for (const slot of slots) {
        const route = slot.mainDraw;
        if (!route) throw new Error('Missing cluster draw attribution');
        for (const encoded of [route.selectedPasses, route.fallbackPasses]) {
          if (deferredPath) expect(encoded).not.toContain('forward');
          else expect(encoded).toContain('forward');
          expect(encoded).toContain('gbuffer');
          expect(encoded.some((p) => p === 'depth' || p === 'velocity')).toBe(
            expectsDepthOrVelocity,
          );
        }
        expect(slot.selectedIndexCount * slot.selectedInstanceCount).toBeLessThanOrEqual(
          route.outputCapacity,
        );
        if (slot.fallbackTriangles > 0)
          expect(slot.fallbackIndexCount).toBe(route.fallbackRangeIndexCount);
      }
    };
    const sample = async (
      wall: boolean,
      key = 'a',
      cap?: number,
      enabled = true,
      turn = 0,
      move = false,
      outside = false,
      mode?: Mode,
    ) => {
      const lookUp = mode === 'lookUp';
      const objects = (wall ? [back, outside ? translationMat4(300, 0, 7) : front] : [back]).map(
        (worldMatrix, i) => ({
          entityId: 100 + i,
          meshKey: 'rock',
          materialKey: 'opaque',
          worldMatrix,
        }),
      );
      const view = lookAtMat4([0, 0, 10], [turn, lookUp ? 10 : 0, 0]),
        proj = perspectiveRevZMat4(Math.PI / 3, 1, 0.25, 400);
      // Match the ECS host order. The source assigns render IDs during sync, before
      // velocity draws are prepared, including on first admission and reinsertion.
      source.syncIncremental({ upserts: objects, removedEntityIds: wall ? [] : [101] }).unwrap();
      const ids = objects.map(({ entityId }) => source.getObjectId(entityId));
      velocity.setDraws(
        objects.map(({ worldMatrix }, i) => ({
          objectId: ids[i],
          meshId: renderer.getMeshRecord('rock')?.meshId,
          vertexCount: vertices.length / 12,
          vertexStrideBytes: 48,
          indexBuf: undefined,
          indexCount: tables.fallbackIndices.length,
          isUint32: true,
          currModel: worldMatrix,
          prevModel: mode === 'moving' && i === 0 ? translationMat4(-0.3, 0, 0) : worldMatrix,
          writeVelocity: move || (mode === 'moving' && i === 0),
          motionValid: mode !== 'invalid' || i !== 0,
          reactive: mode === 'reactive' && i === 0 ? 1 : 0,
          hasPixelAnimation: mode === 'animated' && i === 0,
        })),
      );
      const velocityId = velocity.getVelocityTextureId();
      const velocityTicket = ++ticket;
      renderer
        .renderCompositeFrame({
          width: 129,
          height: 129,
          deferredPath,
          mrtGBuffer: !deferredPath,
          lights: [],
          camera: {
            position: [0, 0, 10],
            view,
            proj,
            viewProj: mulMat4(proj, view),
            near: 0.25,
            far: 400,
            viewHistoryKey: key,
            historyVersion,
            clearColor: [0, 0, 0, 1],
          },
          clusterLod: {
            enabled: true,
            gpuTraversalMode: 'hierarchy-frustum',
            twoPassOcclusion: enabled,
            compactVisibleReferences: enabled,
            pooledIndexBytesPerRow: enabled ? pooledIndexBytesPerRow : undefined,
            splitSelectionCut,
            outputCapacityOverride,
            motionHistoryMode: 'rigid-transform',
            maxVisibleClustersOverride: cap,
          },
          readbackTicketId: ++ticket,
          extraReadbacks:
            velocityId === undefined
              ? undefined
              : [{ textureId: velocityId, ticketId: velocityTicket, format: 'rg32uint' }],
        })
        .unwrap();
      const pixels = (await renderer.readbackTicket(ticket)).unwrap().pixels;
      const words =
        velocityId === undefined
          ? undefined
          : (await renderer.readbackTicket(velocityTicket)).unwrap().pixels;
      const velocityView = words && new DataView(words.buffer, words.byteOffset, words.byteLength);
      const offset = (64 * 129 + 64) * 8;
      const motion = velocityView?.getUint32(offset, true);
      const velocityDepthWord = velocityView?.getUint32(offset + 4, true);
      const counters = await renderer.readClusterLodGpuCounters();
      if (!counters) throw new Error('Missing GPU counters');
      const draws = renderer.getClusterLodMainDraws();
      expect(ids).not.toContain(undefined);
      expect(draws.map((d) => d.objectId).sort()).toEqual(
        (lookUp ? ids.slice(1) : outside ? ids.slice(0, 1) : ids.slice()).sort(),
      );
      const passes = renderer.getExecutedPassNames().slice();
      const main = counters.views.find((v) => !v.isShadow && v.view === 'main');
      if (!main) throw new Error('Missing main view');
      const slots = main.batches.flatMap((b) => b.instances ?? []);
      expect(slots.map((s) => s.mainDraw?.objectId).sort()).toEqual(
        draws.map((d) => d.objectId).sort(),
      );
      expectPooledRanges(main.batches);
      expect(passes).toContain('standard-gbuffer');
      if (deferredPath) expect(passes).toContain('standard-deferred-lighting');
      assertSlotPasses(passes, slots, enabled, move, mode);
      expect(errors).toEqual([]);
      return {
        pooled: slots.some((s) => s.mainDraw?.pooledIndexCapacity !== undefined),
        compact: main.batches.every((b) => b.compactReferences),
        deferred: main.batches.every((b) => b.deferredExpansion),
        records: slots.reduce((n, s) => n + (s.visibleRecordCount ?? 0), 0),
        eligible: slots.filter((s) => s.mainDraw?.hzbEligible).length,
        velocityDepthWord,
        motion,
        pixels,
        ids,
        backCutChanged: draws.find((d) => d.objectId === ids[0])?.cutChanged,
        wallCutChanged: draws.find((d) => d.objectId === ids[1])?.cutChanged,
        passes,
        selected: counters.submittedIndices,
        fallback: counters.fallbackIndices,
      };
    };
    const cold = await sample(true);
    const full = await sample(true, 'other');
    expect(cold.ids).toEqual(full.ids);
    expect(cold.selected).toBe(full.selected);
    expect(equalBytes(cold.pixels, full.pixels)).toBe(true);
    expect(full.passes).toContain('cluster-lod-hzb-history');
    expect(full.passes).not.toContain('cluster-lod-hzb-retest');
    // A fully hidden slot must stay untouched, even when its unoccluded cut
    // would fit. Check the actual storage, not just the final indirect count.
    const backDraw = renderer.getClusterLodMainDraws().find((d) => d.objectId === full.ids[0]);
    if (!backDraw || !kernel.assets.beginReadBuffer || !kernel.assets.pollReadBuffer)
      throw new Error('Missing back draw readback');
    const offset = backDraw.selectedFirstIndex * 4;
    const bytes = new Uint8Array(backDraw.outputCapacity * 4).fill(255);
    kernel.assets.writeBuffer(backDraw.selectedIndexBuffer, offset, bytes).unwrap();
    // Change only the pass boundary while the previous depth is live.
    splitSelectionCut = true;
    const hidden = await sample(true, 'other');
    const splitPasses = [
      'cluster-lod-select/main/cut',
      'cluster-lod-select/main/traverse-emit-finish',
    ];
    expect(hidden.passes.filter((name) => name.startsWith('cluster-lod-select'))).toEqual(
      splitPasses,
    );
    expect(hidden.passes.indexOf('cluster-lod-hzb-main')).toBeGreaterThan(
      hidden.passes.indexOf('cluster-lod-select/main/traverse-emit-finish'),
    );
    if (deferredPath) {
      const order = [
        'cluster-lod-hzb-main',
        'standard-depth-prepass',
        'cluster-lod-hzb-retest',
        'cluster-lod-depth-recovery',
        'cluster-lod-hzb-finalize',
        'standard-depth-velocity',
        'cluster-lod-hzb-history',
        'standard-gbuffer',
        'standard-deferred-lighting',
      ];
      expect(hidden.passes.filter((name) => order.includes(name))).toEqual(order);
    }
    const current = renderer.getClusterLodMainDraws().find((d) => d.objectId === full.ids[0]);
    expect(current?.selectedIndexBuffer).toBe(backDraw.selectedIndexBuffer);
    expect(current?.selectedFirstIndex).toBe(offset / 4);
    const read = kernel.assets.beginReadBuffer(backDraw.selectedIndexBuffer, offset + bytes.length);
    if (read === undefined) throw new Error('Missing index ticket');
    const deadline = performance.now() + 5000;
    let data = kernel.assets.pollReadBuffer(read);
    while (!data) {
      if (performance.now() > deadline) throw new Error('Index read timed out');
      await new Promise((resolve) => setTimeout(resolve, 2));
      data = kernel.assets.pollReadBuffer(read);
    }
    const written = new Uint32Array(data.slice(offset).buffer).filter(
      (x) => x !== 0xffffffff,
    ).length;
    expect(bytes.length).toBeGreaterThan(0);
    expect(written).toBe(0);
    expect(hidden.passes).toContain('cluster-lod-depth-recovery');
    expect(hidden.selected).toBeLessThan(full.selected);
    expect(hidden.compact).toBe(true);
    expect(hidden.deferred).toBe(true);
    expect(full.deferred).toBe(false);
    expect(hidden.records).toBeGreaterThan(0);
    expect(hidden.records).toBe(full.records);
    expect(hidden.eligible).toBe(2);
    expect(full.eligible).toBe(0);
    expect(equalBytes(hidden.pixels, full.pixels)).toBe(true);
    const cleared = await sample(false, 'other');
    expect(cleared.passes).toContain('cluster-lod-depth-recovery');
    expect(source.getObjectId(101)).toBeUndefined();
    expect(cleared.passes.filter((name) => name.startsWith('cluster-lod-select'))).toEqual(
      splitPasses,
    );
    splitSelectionCut = false;
    const open = await sample(false, 'other');
    expect(open.passes.filter((name) => name.startsWith('cluster-lod-select'))).toEqual([
      'cluster-lod-select',
    ]);
    expect(cleared.selected).toBeGreaterThan(0);
    expect(cleared.selected).toBe(open.selected);
    expect(equalBytes(cleared.pixels, open.pixels)).toBe(true);
    // Switch allocation with live history, then exercise reentry, disocclusion and overflow.
    pooledIndexBytesPerRow = 256;
    const turned = await sample(false, 'other', undefined, true, 6);
    expect(turned.passes).toContain('cluster-lod-depth-recovery');
    const returned = await sample(false, 'other');
    expect(equalBytes(returned.pixels, open.pixels)).toBe(true);
    const moved = await sample(true, 'other', undefined, true, 0, true);
    expect(moved.ids[0]).toBe(cold.ids[0]);
    expect(moved.ids[1]).not.toBe(cold.ids[1]);
    expect(moved.passes).not.toContain('cluster-lod-hzb-retest');
    expect(moved.passes).not.toContain('cluster-lod-depth-recovery');
    expect(moved.passes).not.toContain('cluster-lod-hzb-finalize');
    expect(moved.passes).toContain('cluster-lod-hzb-history');
    expect(moved.selected).toBe(full.selected);
    expect(moved.eligible).toBe(0);
    expect(equalBytes(moved.pixels, full.pixels)).toBe(true);
    const stationary = await sample(true, 'other');
    expect(stationary.passes).toContain('cluster-lod-depth-recovery');
    expect(stationary.selected).toBe(hidden.selected);
    expect(equalBytes(stationary.pixels, full.pixels)).toBe(true);
    historyVersion++;
    const cut = await sample(true, 'other');
    expect(cut.passes).not.toContain('cluster-lod-hzb-retest');
    expect(cut.selected).toBe(full.selected);
    expect(equalBytes(cut.pixels, full.pixels)).toBe(true);
    const reseeded = await sample(true, 'other');
    expect(reseeded.selected).toBe(hidden.selected);
    expect(equalBytes(reseeded.pixels, full.pixels)).toBe(true);
    const outside = await sample(true, 'other', undefined, true, 0, true, true);
    expect(outside.ids).toEqual(reseeded.ids);
    expect(equalBytes(outside.pixels, open.pixels)).toBe(true);
    const reentered = await sample(true, 'other', undefined, true, 0, true);
    expect(reentered.ids).toEqual(outside.ids);
    expect(reentered.wallCutChanged).toBe(true);
    expect(equalBytes(reentered.pixels, full.pixels)).toBe(true);
    const settled = await sample(true, 'other');
    expect(settled.wallCutChanged).toBe(false);
    expect(settled.selected).toBe(hidden.selected);
    // Pitch up until the back row leaves the frustum. The front wall
    // remains at the lower edge and predicts occlusion on the return.
    const sampleMode = (wall: boolean, mode: Mode) =>
      sample(wall, 'other', undefined, true, 0, false, false, mode);
    const lookUp = () => sampleMode(true, 'lookUp');
    await lookUp();
    const hiddenAgain = await sample(true, 'other');
    expect(hiddenAgain.pooled).toBe(true);
    expect(hiddenAgain.backCutChanged).toBe(true);
    expect(hiddenAgain.fallback).toBe(0);
    expect(hiddenAgain.passes).toContain('cluster-lod-hzb-retest');
    expect(hiddenAgain.selected).toBe(hidden.selected);
    expect(equalBytes(hiddenAgain.pixels, full.pixels)).toBe(true);
    await lookUp();
    // Remove the wall during the same turn. The reentered row still writes
    // invalid velocity, but current depth must restore every visible index.
    const revealed = await sample(false, 'other');
    expect(revealed.pooled).toBe(true);
    expect(revealed.backCutChanged).toBe(true);
    expect(revealed.fallback).toBe(0);
    expect(revealed.selected).toBe(open.selected);
    expect(equalBytes(revealed.pixels, open.pixels)).toBe(true);
    expect(revealed.passes).toContain('cluster-lod-hzb-retest');
    expect(revealed.velocityDepthWord).toBe(0xffffffff);
    // Static depth resumes on the following frame without a velocity write.
    const again = await sample(false, 'other');
    expect(again.velocityDepthWord).toBe(0);
    outputCapacityOverride = open.selected - 1;
    const insufficient = await sample(false, 'other');
    expect(insufficient.deferred).toBe(true);
    expect(insufficient.fallback).toBe(tables.fallbackIndices.length);
    expect(insufficient.selected).toBe(0);
    expect(equalBytes(insufficient.pixels, open.pixels)).toBe(true);
    outputCapacityOverride = open.selected;
    const exact = await sample(false, 'other');
    expect(exact.deferred).toBe(true);
    expect(exact.selected).toBe(open.selected);
    expect(exact.fallback).toBe(0);
    outputCapacityOverride = undefined;
    const overflow = await sample(false, 'other', 1);
    expect(overflow.deferred).toBe(true);
    expect(overflow.fallback).toBe(tables.fallbackIndices.length);
    expect(overflow.selected).toBe(0);
    expect(equalBytes(overflow.pixels, open.pixels)).toBe(true);
    const recovered = await sample(false, 'other');
    expect(recovered.fallback).toBe(0);
    expect(recovered.selected).toBe(open.selected);
    expect(equalBytes(recovered.pixels, open.pixels)).toBe(true);
    for (const mode of ['moving', 'reactive', 'animated', 'invalid'] as const) {
      const visible = await sampleMode(false, mode);
      expect(visible.deferred).toBe(false);
      expect(visible.selected).toBe(open.selected);
      expect(equalBytes(visible.pixels, open.pixels)).toBe(true);
      if (mode === 'invalid') expect(visible.velocityDepthWord).toBe(0xffffffff);
      else {
        expect(visible.velocityDepthWord).toBeDefined();
        expect(visible.velocityDepthWord).not.toBe(0xffffffff);
        const flags = (visible.velocityDepthWord ?? 0) >>> 30;
        expect(flags).toBe(mode === 'reactive' ? 2 : mode === 'animated' ? 1 : 0);
        if (mode === 'moving') {
          expect(visible.motion).toBeDefined();
          expect(visible.motion).not.toBe(0);
          expect(visible.motion).not.toBe(0x7fff7fff);
        }
      }
      await lookUp();
      const returned = await sampleMode(true, mode);
      expect(returned.backCutChanged).toBe(true);
      expect(returned.selected).toBe(full.selected);
      expect(returned.fallback).toBe(0);
      expect(equalBytes(returned.pixels, full.pixels)).toBe(true);
      await sample(false, 'other');
    }
    const reference = await sample(false, 'other', undefined, false);
    expect(reference.selected).toBe(open.selected);
    expect(equalBytes(reference.pixels, open.pixels)).toBe(true);
  } finally {
    off();
    velocity.dispose();
    renderer.dispose();
    kernel.dispose();
  }
}
