import { describe, expect, it } from 'vitest';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../../kernel-interfaces.js';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../../kernel-primitives.js';
import { ok } from '../../kernel-primitives.js';
import { OBJ_FLAG_VISIBLE } from '../../scene-delta.js';
import { ClusterLodController, validateClusterLodAssetTables } from '../cluster-lod-controller.js';
import {
  buildClusterLodHierarchy,
  evaluateClusterLodHierarchyFilterCpu,
} from '../cluster-lod-hierarchy.js';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
  type ClusterLodAssetTables,
} from '../cluster-lod-types.js';

/**
 * Builds a valid 2-level DAG asset:
 * - 2 finest clusters (c0 near z=-10 with 6 tris, c1 far z=+10 with 6 tris)
 * - 1 group (g0, level 0, error = 2.0) consuming c0 and c1, producing coarse cluster c2 (4 tris)
 */
function makeTwoLevelBridgeTables(generation = 1): ClusterLodAssetTables {
  const groupsBytes = new Uint8Array(CLUSTER_LOD_GROUP_STRIDE_BYTES);
  const gDv = new DataView(groupsBytes.buffer);
  gDv.setFloat32(0, 0, true);
  gDv.setFloat32(4, 0, true);
  gDv.setFloat32(8, 10, true);
  gDv.setFloat32(12, 1.0, true); // sphere radius = 1
  gDv.setFloat32(16, 2.0, true); // error = 2.0
  gDv.setUint32(20, 0, true); // inputFirst = 0
  gDv.setUint32(24, 2, true); // inputCount = 2
  gDv.setUint32(28, 0, true); // level 0

  const levelsBytes = new Uint8Array(8);
  const lDv = new DataView(levelsBytes.buffer);
  lDv.setUint32(0, 0, true);
  lDv.setUint32(4, 1, true);

  const clustersBytes = new Uint8Array(3 * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  const cDv = new DataView(clustersBytes.buffer);
  // c0: producer=0, consumer=1, firstIndex=0, indexCount=18 (6 tris), z=-10
  cDv.setUint32(0, 0, true);
  cDv.setUint32(4, 1, true);
  cDv.setUint32(8, 0, true);
  cDv.setUint32(12, 18, true);
  cDv.setFloat32(24, -10, true);
  cDv.setFloat32(28, 1, true);
  // c1: producer=0, consumer=1, firstIndex=18, indexCount=18 (6 tris), z=+10
  cDv.setUint32(32, 0, true);
  cDv.setUint32(36, 1, true);
  cDv.setUint32(40, 18, true);
  cDv.setUint32(44, 18, true);
  cDv.setFloat32(56, 10, true);
  cDv.setFloat32(60, 1, true);
  // c2: producer=1, consumer=2 (beyondRoot), firstIndex=36, indexCount=12 (4 tris), z=0
  cDv.setUint32(64, 1, true);
  cDv.setUint32(68, 2, true);
  cDv.setUint32(72, 36, true);
  cDv.setUint32(76, 12, true);
  cDv.setFloat32(88, 0, true);
  cDv.setFloat32(92, 10, true);

  const inputsBytes = new Uint8Array(8);
  const inDv = new DataView(inputsBytes.buffer);
  inDv.setUint32(0, 0, true);
  inDv.setUint32(4, 1, true);

  const indices = new Uint32Array(48);
  for (let i = 0; i < 48; i++) indices[i] = i % 9;
  const fallbackIndices = new Uint32Array(36);
  for (let i = 0; i < 36; i++) fallbackIndices[i] = i % 9;

  return {
    generation,
    groupCount: 1,
    levelCount: 1,
    clusterCount: 3,
    inputCount: 2,
    vertexCount: 9,
    groupsBytes,
    levelsBytes,
    clustersBytes,
    inputsBytes,
    indices,
    fallbackIndices,
    boundsMin: [-2, -2, -12],
    boundsMax: [2, 2, 12],
    boundsSphere: [0, 0, 0, 12],
  };
}

function createMockRuntime(readbackMap?: Map<number, Uint8Array>) {
  let nextBuf = 100;
  let nextShader = 10;
  const kernel = {
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxComputeWorkgroupsPerDimension: 65535,
      maxStorageBufferBindingSize: 64 * 1024 * 1024,
      maxBufferSize: 64 * 1024 * 1024,
    }),
  } as unknown as RenderKernelExecutionTarget;
  const assets = {
    createBuffer: () => ok(nextBuf++ as BufferId),
    destroyBuffer: () => {},
    writeBuffer: () => ok(undefined),
    registerShaderProgram: () => ok(nextShader++ as ShaderProgramId),
    destroyShaderProgram: () => {},
    readBuffer: async (id: BufferId, size: number) =>
      readbackMap?.get(id)?.subarray(0, size) ?? new Uint8Array(size),
  } as unknown as KernelAssetApi;
  return { kernel, assets };
}

describe('ClusterLodController 1B CPU cut reduction (T02 motion history & T03 tier proxy)', () => {
  it('T02: keeps rigid motion history valid across distant LOD swaps in rigid-transform mode while invalidating on generation swap, mesh swap, and overflow', () => {
    const { kernel, assets } = createMockRuntime();
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    const meshA = 1 as MeshId;
    const meshB = 2 as MeshId;
    const matId = 3 as MaterialId;
    expect(ctrl.registerAsset(meshA, makeTwoLevelBridgeTables(1)).ok).toBe(true);
    expect(ctrl.registerAsset(meshB, makeTwoLevelBridgeTables(1)).ok).toBe(true);

    const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.1, 0]);
    const meshesById = new Map([
      [meshA, { meshId: meshA, vertexCount: 9, submeshes: [{}], skinned: false }],
      [meshB, { meshId: meshB, vertexCount: 9, submeshes: [{}], skinned: false }],
    ]);
    const materialsById = new Map([
      [
        matId,
        { materialId: matId, transparent: false, masked: false, canDiscard: false, input: {} },
      ],
    ]);
    const materialMetaById = new Map([
      [matId, { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 }],
    ]);

    const runStep = (opts: {
      overrideScale: number;
      motionMode: 'rigid-transform' | 'cut-signature';
      cpuMode: 'tier-proxy' | 'full-cpu-cut';
      meshId?: MeshId;
      capOverride?: number;
    }) => {
      const mId = opts.meshId ?? meshA;
      ctrl.beginFrame(true);
      const plan = ctrl.prepareView(
        {
          enabled: true,
          emitDebugMeta: false,
          view: {
            viewKey: 'main',
            isShadow: false,
            viewProjMatrix: vp,
            camWorldOrigin: [0, 0, 5],
            camWorldForward: [0, 0, -1],
            projYScale: 1,
            viewportWidth: 1280,
            viewportHeight: 720,
            near: 0.1,
            isOrthographic: false,
          },
          layerMask: 0xffff_ffff,
          overrideProjectedScale: opts.overrideScale,
          outputCapacityOverride: opts.capOverride,
          motionHistoryMode: opts.motionMode,
          cpuSelectionMode: opts.cpuMode,
          rowToObjectId: [77],
          resolveObject: (id) =>
            id === 77
              ? {
                  objectId: 77,
                  meshId: mId,
                  materialId: matId,
                  queue: CLUSTER_LOD_OPAQUE_QUEUE,
                  objFlags: OBJ_FLAG_VISIBLE,
                  layerMask: 1,
                  skinned: false,
                  world,
                  offset: 0,
                  submeshStart: 0,
                  localBoundsMin: [-2, -2, -12],
                  localBoundsMax: [2, 2, 12],
                }
              : undefined,
          meshesById: meshesById as never,
          materialsById: materialsById as never,
          materialMetaById: materialMetaById as never,
        },
        true,
      );
      ctrl.endFrame();
      return { plan, diag: ctrl.diagnostics };
    };

    // Frame 1 (fine cut: overrideScale=0.5 < error=2.0 -> 12 tris)
    const f1 = runStep({
      overrideScale: 0.5,
      motionMode: 'rigid-transform',
      cpuMode: 'tier-proxy',
    });
    expect(f1.diag?.counterSource).toBe('tier-proxy-estimate');
    expect(f1.plan.draws[0]?.cutChanged).toBe(false);

    // Frame 2 (coarse cut: overrideScale=5.0 > error=2.0 -> group 0 accepted, 4 tris!)
    // In rigid-transform mode, distant LOD cut switch must NOT invalidate whole-object rigid history!
    const f2 = runStep({
      overrideScale: 5.0,
      motionMode: 'rigid-transform',
      cpuMode: 'tier-proxy',
    });
    expect(f2.plan.draws[0]?.cutChanged).toBe(false);
    expect(f2.diag?.submittedTriangles).toBe(4);

    // Frame 3 (asset generation 1 -> 2 hot-swap): MUST invalidate motion history!
    expect(ctrl.registerAsset(meshA, makeTwoLevelBridgeTables(2)).ok).toBe(true);
    const f3 = runStep({
      overrideScale: 5.0,
      motionMode: 'rigid-transform',
      cpuMode: 'tier-proxy',
    });
    expect(f3.plan.draws[0]?.cutChanged).toBe(true);

    // Frame 4 (settles after generation swap)
    const f4 = runStep({
      overrideScale: 5.0,
      motionMode: 'rigid-transform',
      cpuMode: 'tier-proxy',
    });
    expect(f4.plan.draws[0]?.cutChanged).toBe(false);

    // Frame 5 (mesh swap / object reuse with meshB): MUST invalidate motion history!
    const f5 = runStep({
      overrideScale: 5.0,
      motionMode: 'rigid-transform',
      cpuMode: 'tier-proxy',
      meshId: meshB,
    });
    expect(f5.plan.draws[0]?.cutChanged).toBe(true);

    // Frame 6 (forced overflow cap=6 indices < 12 selected): MUST invalidate motion history!
    const f6 = runStep({
      overrideScale: 5.0,
      motionMode: 'rigid-transform',
      cpuMode: 'tier-proxy',
      meshId: meshB,
      capOverride: 6,
    });
    expect(f6.plan.draws[0]?.cutChanged).toBe(true);

    // Frame 7 (frame gap / object ID reuse after 1 unseen frame): MUST invalidate motion history!
    ctrl.beginFrame(true);
    ctrl.endFrame();
    const f7Gap = runStep({
      overrideScale: 5.0,
      motionMode: 'rigid-transform',
      cpuMode: 'tier-proxy',
      meshId: meshB,
    });
    expect(f7Gap.plan.draws[0]?.cutChanged).toBe(true);

    // Frame 8 (default V2 cut-signature mode still invalidates on LOD cut switch)
    const f8a = runStep({
      overrideScale: 0.5,
      motionMode: 'cut-signature',
      cpuMode: 'full-cpu-cut',
      meshId: meshB,
    });
    expect(f8a.diag?.counterSource).toBe('cpu-estimate');
    const f8b = runStep({
      overrideScale: 5.0,
      motionMode: 'cut-signature',
      cpuMode: 'full-cpu-cut',
      meshId: meshB,
    });
    expect(f8b.plan.draws[0]?.cutChanged).toBe(true);
  });

  it('T03: preserves V2 defaults without eager tierProxy build and lazily builds tierProxy only when requested', () => {
    const { kernel, assets } = createMockRuntime();
    const ctrl = new ClusterLodController(kernel, assets, () => true);
    const meshId = 1 as MeshId;
    const matId = 2 as MaterialId;
    const tables = { ...makeTwoLevelBridgeTables(1), maxOutputIndices: 200_000 };
    expect(ctrl.registerAsset(meshId, tables).ok).toBe(true);

    // Asset registration must NOT eagerly build tierProxy while default V2 mode is active
    const assetRec = (
      ctrl as unknown as { assetsByMeshId: Map<MeshId, { tierProxy?: unknown }> }
    ).assetsByMeshId.get(meshId);
    expect(assetRec?.tierProxy).toBeUndefined();

    // No-compute fallback path (`registerCpuOnlyAsset`) must ALSO keep tierProxy lazy!
    const cpuOnlyCtrl = new ClusterLodController(kernel, assets, () => false);
    expect(cpuOnlyCtrl.registerAsset(meshId, tables).ok).toBe(true);
    const cpuOnlyRec = (
      cpuOnlyCtrl as unknown as { assetsByMeshId: Map<MeshId, { tierProxy?: unknown }> }
    ).assetsByMeshId.get(meshId);
    expect(cpuOnlyRec?.tierProxy).toBeUndefined();

    const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.1, 0]);
    const meshesById = new Map([
      [meshId, { meshId, vertexCount: 9, submeshes: [{}], skinned: false }],
    ]);
    const materialsById = new Map([
      [
        matId,
        { materialId: matId, transparent: false, masked: false, canDiscard: false, input: {} },
      ],
    ]);
    const materialMetaById = new Map([
      [matId, { shaderProgramId: 5 as ShaderProgramId, renderStateBits: 0 }],
    ]);

    const runFrame = (opts?: {
      motionHistoryMode?: 'cut-signature' | 'rigid-transform';
      cpuSelectionMode?: 'full-cpu-cut' | 'tier-proxy';
    }) => {
      ctrl.beginFrame(true);
      const plan = ctrl.prepareView(
        {
          enabled: true,
          emitDebugMeta: false,
          view: {
            viewKey: 'main',
            isShadow: false,
            viewProjMatrix: vp,
            camWorldOrigin: [0, 0, 5],
            camWorldForward: [0, 0, -1],
            projYScale: 1,
            viewportWidth: 1280,
            viewportHeight: 720,
            near: 0.1,
            isOrthographic: false,
          },
          layerMask: 0xffff_ffff,
          ...opts,
          rowToObjectId: [99],
          resolveObject: (id) =>
            id === 99
              ? {
                  objectId: 99,
                  meshId,
                  materialId: matId,
                  queue: CLUSTER_LOD_OPAQUE_QUEUE,
                  objFlags: OBJ_FLAG_VISIBLE,
                  layerMask: 1,
                  skinned: false,
                  world,
                  offset: 0,
                  submeshStart: 0,
                  localBoundsMin: [-2, -2, -12],
                  localBoundsMax: [2, 2, 12],
                }
              : undefined,
          meshesById: meshesById as never,
          materialsById: materialsById as never,
          materialMetaById: materialMetaById as never,
        },
        true,
      );
      ctrl.endFrame();
      return plan;
    };

    // Default V2 call: preserves cut-signature + full-cpu-cut + cpu-estimate and leaves tierProxy unbuilt
    const pDefault = runFrame();
    expect(pDefault.draws[0]?.capacityTier).toBe(0);
    expect(ctrl.diagnostics?.motionHistoryMode).toBe('cut-signature');
    expect(ctrl.diagnostics?.cpuSelectionMode).toBe('full-cpu-cut');
    expect(ctrl.diagnostics?.counterSource).toBe('cpu-estimate');
    expect(assetRec?.tierProxy).toBeUndefined();

    // Opt-in tier-proxy call: lazily builds tierProxy once and reports tier-proxy-estimate
    const pProxy = runFrame({
      motionHistoryMode: 'rigid-transform',
      cpuSelectionMode: 'tier-proxy',
    });
    expect(pProxy.draws[0]?.capacityTier).toBe(0);
    expect(ctrl.diagnostics?.motionHistoryMode).toBe('rigid-transform');
    expect(ctrl.diagnostics?.cpuSelectionMode).toBe('tier-proxy');
    expect(ctrl.diagnostics?.counterSource).toBe('tier-proxy-estimate');
    expect(assetRec?.tierProxy).toBeDefined();
  });
});

it.each([
  { z: 9, error: 1 },
  { z: 0, error: 12 },
])('keeps siblings when a prerequisite fails at z=$z and error=$error', ({ z, error }) => {
  const seed = makeTwoLevelBridgeTables();
  const groupsBytes = new Uint8Array(2 * CLUSTER_LOD_GROUP_STRIDE_BYTES);
  const groups = new DataView(groupsBytes.buffer);
  for (let i = 0; i < 2; i++) {
    const offset = i * CLUSTER_LOD_GROUP_STRIDE_BYTES;
    groups.setFloat32(offset + 8, i === 0 ? z : 0, true);
    groups.setFloat32(offset + 12, 1, true);
    groups.setFloat32(offset + 16, i === 0 ? error : 2, true);
    groups.setUint32(offset + 20, i, true);
    groups.setUint32(offset + 24, i === 0 ? 1 : 62, true);
    groups.setUint32(offset + 28, i, true);
  }
  const clustersBytes = new Uint8Array(64 * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
  const clusters = new DataView(clustersBytes.buffer);
  for (let i = 0; i < 64; i++) {
    const offset = i * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    clusters.setUint32(offset, i === 1 ? 1 : i === 63 ? 2 : 0, true);
    clusters.setUint32(offset + 4, i === 0 ? 1 : i === 63 ? 3 : 2, true);
    clusters.setUint32(offset + 8, i * 3, true);
    clusters.setUint32(offset + 12, 3, true);
    clusters.setFloat32(offset + 24, i === 0 ? z : 0, true);
    clusters.setFloat32(offset + 28, 1, true);
  }
  const inputs = Uint32Array.from({ length: 63 }, (_, i) => i);
  const tables = {
    ...seed,
    groupCount: 2,
    levelCount: 2,
    levelsBytes: new Uint8Array(new Uint32Array([0, 1, 1, 1]).buffer),
    groupsBytes,
    clusterCount: 64,
    clustersBytes,
    inputCount: inputs.length,
    inputsBytes: new Uint8Array(inputs.buffer),
    indices: new Uint32Array(64 * 3),
    fallbackIndices: new Uint32Array(62 * 3),
  };
  expect(validateClusterLodAssetTables(tables).ok).toBe(true);
  const hierarchy = buildClusterLodHierarchy(tables, [
    [0, 1],
    [1, 1],
  ]);
  // Group 1 fails through its first input (near eye or larger error),
  // even though its own error alone permits replacement.
  const result = evaluateClusterLodHierarchyFilterCpu({
    tables,
    hierarchy,
    accept: new Uint8Array([1, 0, 0, 0]),
    world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    camOrigin: [0, 0, 10],
    camForward: [0, 0, -1],
    uniformScale: 1,
    near: 0.1,
    isOrthographic: false,
    viewLodScale: 1,
  });
  expect(result.visibleClusterIds.slice().sort((a, b) => a - b)).toEqual(
    Array.from(inputs).filter((id) => id !== 1),
  );
});
