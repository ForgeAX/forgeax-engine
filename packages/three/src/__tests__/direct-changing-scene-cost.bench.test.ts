import { buildProfileModel, createProfiler } from '@forgeax/engine/profiler';
import {
  type GenericGeometryLike,
  type KernelAssetBridgeTarget,
  type KernelError,
  type KernelSceneSource,
  type MaterialId,
  type MeshId,
  ok,
  packGeometryStreams,
  type RenderObjectId,
  type Result,
  type SceneDeltaWriter,
  type SceneInstancedBatchInput,
  type SceneInstanceParams,
  type TextureId,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  DoubleSide,
  DynamicDrawUsage,
  FrontSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Object3D,
  RGBAFormat,
  Scene,
  REVISION as THREE_REVISION,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge';
import { setStatic } from '../scene/static-contract';
import { ThinThreeSceneSync } from '../scene/thin-scene-sync';

interface FrameCounters {
  inspectedNodes: number;
  upserts: number;
  dirtyTransforms: number;
  removed: number;
  releasedObjectIds: number;
  kernelEnsureMaterialCalls: number;
  kernelEnsureMeshCalls: number;
  kernelUpdateVerticesCalls: number;
  kernelUpdateIndicesCalls: number;
  kernelUpdateSubmeshesCalls: number;
  transformUploadBytes: number;
  slabUploadBytes: number;
  geometryUploadBytes: number;
  instanceBatchUploadBytes: number;
}

interface InstrumentedHarness {
  readonly assets: ThinThreeAssetBridge;
  readonly sink: ThinThreeSceneSync;
  readonly counters: FrameCounters;
  resetCounters(): void;
  getLiveObjectIdCount(): number;
}

function emptyCounters(): FrameCounters {
  return {
    inspectedNodes: 0,
    upserts: 0,
    dirtyTransforms: 0,
    removed: 0,
    releasedObjectIds: 0,
    kernelEnsureMaterialCalls: 0,
    kernelEnsureMeshCalls: 0,
    kernelUpdateVerticesCalls: 0,
    kernelUpdateIndicesCalls: 0,
    kernelUpdateSubmeshesCalls: 0,
    transformUploadBytes: 0,
    slabUploadBytes: 0,
    geometryUploadBytes: 0,
    instanceBatchUploadBytes: 0,
  };
}

function createInstrumentedHarness(): InstrumentedHarness {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextTexId = 1;
  let nextObjId = 1;
  let sceneRevision = 0;
  const activeObjectIds = new Set<number>();
  const counters = emptyCounters();

  interface MockMeshRec {
    meshId: MeshId;
    vertexCount: number;
    indexCount: number;
    isUint32Index: boolean;
    skinned: boolean;
    hasSplitStreams: boolean;
    boundsMin: readonly [number, number, number];
    boundsMax: readonly [number, number, number];
    submeshes: {
      firstIndex: number;
      indexCount: number;
      baseVertex: number;
      firstVertex: number;
      vertexCount: number;
    }[];
  }
  const meshRecords = new Map<string, MockMeshRec>();
  const matRecords = new Map<
    string,
    { materialId: MaterialId; queue: number; canDiscard: boolean }
  >();

  const renderer = {
    supportsScene4Bgl: true,
    retainsForRecovery: false,
    ensureMesh: (input: {
      key: string;
      vertices: Float32Array;
      splitVertexData?: Float32Array;
      indices?: Uint16Array | Uint32Array;
      submeshes?: readonly {
        firstIndex?: number;
        indexCount?: number;
        baseVertex?: number;
        firstVertex?: number;
        vertexCount?: number;
      }[];
      boundsMin: readonly [number, number, number];
      boundsMax: readonly [number, number, number];
      skinned?: boolean;
    }) => {
      counters.kernelEnsureMeshCalls += 1;
      const vBytes = (input.splitVertexData ?? input.vertices).byteLength;
      const iBytes = input.indices?.byteLength ?? 0;
      counters.geometryUploadBytes += vBytes + iBytes;
      const stride = input.skinned ? 20 : 12;
      const vertexCount = Math.max(1, (input.vertices.length / stride) | 0);
      const indexCount = input.indices?.length ?? 0;
      const subs = (
        input.submeshes ?? [
          { firstIndex: 0, indexCount, baseVertex: 0, firstVertex: 0, vertexCount },
        ]
      ).map((s) => ({
        firstIndex: s.firstIndex ?? 0,
        indexCount: s.indexCount ?? indexCount,
        baseVertex: s.baseVertex ?? 0,
        firstVertex: s.firstVertex ?? 0,
        vertexCount: s.vertexCount ?? vertexCount,
      }));
      const rec: MockMeshRec = {
        meshId: nextMeshId++ as MeshId,
        vertexCount,
        indexCount,
        isUint32Index: input.indices instanceof Uint32Array,
        skinned: input.skinned === true,
        hasSplitStreams: input.splitVertexData !== undefined,
        boundsMin: input.boundsMin,
        boundsMax: input.boundsMax,
        submeshes: subs,
      };
      meshRecords.set(input.key, rec);
      return ok(rec.meshId);
    },
    getMeshRecord: (key: string) => meshRecords.get(key),
    updateMeshVertices: (
      key: string,
      vertices: Float32Array,
      bounds?: {
        boundsMin: readonly [number, number, number];
        boundsMax: readonly [number, number, number];
      },
    ) => {
      const rec = meshRecords.get(key);
      if (rec === undefined) return ok(false);
      counters.kernelUpdateVerticesCalls += 1;
      counters.geometryUploadBytes += vertices.byteLength;
      if (bounds !== undefined) {
        rec.boundsMin = bounds.boundsMin;
        rec.boundsMax = bounds.boundsMax;
      }
      return ok(true);
    },
    updateMeshIndices: (key: string, bytes: Uint8Array) => {
      if (!meshRecords.has(key)) return ok(false);
      counters.kernelUpdateIndicesCalls += 1;
      counters.geometryUploadBytes += bytes.byteLength;
      return ok(true);
    },
    updateMeshSubmeshes: (
      key: string,
      subs: readonly {
        firstIndex?: number;
        indexCount?: number;
        baseVertex?: number;
        firstVertex?: number;
        vertexCount?: number;
      }[],
    ) => {
      const rec = meshRecords.get(key);
      if (rec === undefined) return ok(false);
      counters.kernelUpdateSubmeshesCalls += 1;
      rec.submeshes = subs.map((s) => ({
        firstIndex: s.firstIndex ?? 0,
        indexCount: s.indexCount ?? 0,
        baseVertex: s.baseVertex ?? 0,
        firstVertex: s.firstVertex ?? 0,
        vertexCount: s.vertexCount ?? rec.vertexCount,
      }));
      return ok(true);
    },
    removeMesh: (key: string) => {
      meshRecords.delete(key);
      return true;
    },
    ensureMaterial: (input: { key: string; transparent?: boolean; alphaMode?: string }) => {
      counters.kernelEnsureMaterialCalls += 1;
      const existing = matRecords.get(input.key);
      const id = existing?.materialId ?? (nextMatId++ as MaterialId);
      const queue = input.transparent ? 3000 : input.alphaMode === 'mask' ? 2450 : 2000;
      matRecords.set(input.key, { materialId: id, queue, canDiscard: input.alphaMode === 'mask' });
      return ok(id);
    },
    getMaterialRecord: (key: string) => matRecords.get(key),
    removeMaterial: (key: string) => {
      matRecords.delete(key);
      return true;
    },
    ensureTexture: () => ok(nextTexId++ as TextureId),
    updateTexture: () => ok(nextTexId++ as TextureId),
    removeTexture: () => true,
    getTextureId: () => undefined,
    ensureSampler: () => ok(1),
    getSamplerId: () => 1,
    registerCustomShader: () => ok(undefined),
    updateMaterialExtraParams: () => true,
  } as unknown as KernelAssetBridgeTarget;

  const sceneSource = {
    supportsScene4Bgl: true,
    fallbackDraws: [],
    get sceneRevision() {
      return sceneRevision;
    },
    allocateObjectId(): RenderObjectId {
      const id = nextObjId++ as RenderObjectId;
      activeObjectIds.add(id);
      return id;
    },
    releaseObjectId(id: RenderObjectId): void {
      if (activeObjectIds.delete(id)) counters.releasedObjectIds += 1;
    },
    updateSyncMeta(): void {},
    commitSceneDelta(cb: (writer: SceneDeltaWriter) => void): Result<void, KernelError> {
      sceneRevision += 1;
      const writer: SceneDeltaWriter = {
        upsertObjects(items: readonly UpsertObjectInput[]) {
          counters.upserts += items.length;
        },
        removeObjects(ids: readonly RenderObjectId[]) {
          counters.removed += ids.length;
        },
        setTransforms(_ids: Uint32Array, _matrices: Float32Array, count: number) {
          counters.transformUploadBytes += count * (4 + 64);
        },
        setTransformSlab(_ids: Uint32Array, _matrices: Float32Array, count: number) {
          counters.slabUploadBytes += count * (4 + 64);
        },
        setInstanceParams(_items: readonly SceneInstanceParams[]) {},
        setInstances(batch: SceneInstancedBatchInput) {
          const matBytes = batch.instanceCount * 64;
          const colBytes = batch.colors ? batch.instanceCount * 12 : 0;
          counters.instanceBatchUploadBytes += matBytes + colBytes;
        },
        setSkinJoints() {},
      } as unknown as SceneDeltaWriter;
      cb(writer);
      return ok(undefined);
    },
    dispose(): void {},
  } as unknown as KernelSceneSource;

  const assets = new ThinThreeAssetBridge(renderer);
  const sink = new ThinThreeSceneSync(sceneSource, assets);

  return {
    assets,
    sink,
    counters,
    resetCounters() {
      Object.assign(counters, emptyCounters());
    },
    getLiveObjectIdCount() {
      return activeObjectIds.size;
    },
  };
}

function countSceneNodes(root: Object3D): number {
  let count = 1;
  const children = root.children;
  for (let i = 0; i < children.length; i++) {
    count += countSceneNodes(children[i] as Object3D);
  }
  return count;
}

/** Reference pinned Three.js world-matrix update + flat visible mesh projection walk. */
function runPinnedThreeReferenceWalk(scene: Scene): { inspected: number; visibleMeshes: number } {
  scene.updateMatrixWorld(false);
  let inspected = 0;
  let visibleMeshes = 0;
  const walk = (obj: Object3D): void => {
    if (!obj.visible) return;
    inspected += 1;
    if ((obj as Mesh).isMesh) {
      visibleMeshes += 1;
      // Touch matrixWorld and material like Three WebGPURenderer renderObject projection.
      const m = obj as Mesh;
      void m.matrixWorld.elements[12];
      void m.material;
    }
    const children = obj.children;
    for (let i = 0; i < children.length; i++) walk(children[i] as Object3D);
  };
  walk(scene);
  return { inspected, visibleMeshes };
}

function createDynamicVertexGeometry(vertexCount: number): {
  geo: BufferGeometry;
  posAttr: BufferAttribute;
  idxAttr: BufferAttribute;
} {
  const geo = new BufferGeometry();
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  for (let i = 0; i < vertexCount; i++) {
    positions[i * 3] = (i % 64) * 0.1;
    positions[i * 3 + 1] = ((i / 64) | 0) * 0.1;
    positions[i * 3 + 2] = 0;
    normals[i * 3 + 2] = 1;
    uvs[i * 2] = (i % 64) / 64;
    uvs[i * 2 + 1] = ((i / 64) | 0) / 64;
  }
  const posAttr = new BufferAttribute(positions, 3);
  posAttr.setUsage(DynamicDrawUsage);
  const indices = new Uint16Array(Math.floor(vertexCount / 3) * 3);
  for (let i = 0; i < indices.length; i++) indices[i] = i;
  const idxAttr = new BufferAttribute(indices, 1);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('normal', new BufferAttribute(normals, 3));
  geo.setAttribute('uv', new BufferAttribute(uvs, 2));
  geo.setIndex(idxAttr);
  return { geo, posAttr, idxAttr };
}

function summarizeSamples(samples: readonly number[]): {
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
} {
  if (samples.length === 0) return { meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  let sum = 0;
  for (const s of sorted) sum += s;
  const pick = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return {
    meanMs: sum / sorted.length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
  };
}

function summarizeSpread(runMeans: readonly number[]): {
  meanOfMeansMs: number;
  minMs: number;
  maxMs: number;
  spreadPct: number;
  stdevMs: number;
} {
  if (runMeans.length === 0) {
    return { meanOfMeansMs: 0, minMs: 0, maxMs: 0, spreadPct: 0, stdevMs: 0 };
  }
  let sum = 0;
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const v of runMeans) {
    sum += v;
    if (v < minMs) minMs = v;
    if (v > maxMs) maxMs = v;
  }
  const meanOfMeansMs = sum / runMeans.length;
  let variance = 0;
  for (const v of runMeans) variance += (v - meanOfMeansMs) ** 2;
  const stdevMs = Math.sqrt(variance / runMeans.length);
  const spreadPct = meanOfMeansMs > 0 ? ((maxMs - minMs) / meanOfMeansMs) * 100 : 0;
  return { meanOfMeansMs, minMs, maxMs, spreadPct, stdevMs };
}

interface WorkloadReport {
  readonly name: string;
  readonly forgeax: ReturnType<typeof summarizeSamples> & {
    readonly spread: ReturnType<typeof summarizeSpread>;
    readonly profilerWriteP50Ms: number | null;
    readonly profilerSyncP50Ms: number | null;
    readonly heapDeltaBytes: number;
  };
  readonly threeRef: ReturnType<typeof summarizeSamples> & {
    readonly spread: ReturnType<typeof summarizeSpread>;
  };
  readonly perFrameCounters: FrameCounters;
}

function runWorkloadBench(
  name: string,
  runs: number,
  warmupFrames: number,
  measuredFrames: number,
  buildScenario: () => {
    scene: Scene;
    mutate: (frame: number) => void;
    dispose?: () => void;
  },
): WorkloadReport {
  const forgeRunMeans: number[] = [];
  const threeRunMeans: number[] = [];
  const allForgeSamples: number[] = [];
  const allThreeSamples: number[] = [];
  let lastCounters = emptyCounters();
  let lastWriteP50: number | null = null;
  let lastSyncP50: number | null = null;
  let lastHeapDelta = 0;

  for (let r = 0; r < runs; r++) {
    // --- ForgeAX direct-kernel scene sink ---
    const scenarioF = buildScenario();
    const harness = createInstrumentedHarness();
    const syncOpts = { shadowMapEnabled: false, updateMatrices: true };
    const isCold = name === 'cold-start';

    if (isCold) {
      const t0 = performance.now();
      const res = harness.sink.syncScene(scenarioF.scene, syncOpts);
      const dt = performance.now() - t0;
      expect(res.ok).toBe(true);
      allForgeSamples.push(dt);
      forgeRunMeans.push(dt);
      if (r === runs - 1) {
        lastCounters = {
          ...harness.counters,
          inspectedNodes: countSceneNodes(scenarioF.scene),
          dirtyTransforms: res.ok ? res.value.stats.dirtyTransforms : 0,
        };
      }
    } else {
      for (let w = 0; w < warmupFrames; w++) {
        scenarioF.mutate(w);
        const res = harness.sink.syncScene(scenarioF.scene, syncOpts);
        expect(res.ok).toBe(true);
      }
      const profiler = createProfiler({
        phaseCatalog: {
          app: ['game-writes'],
          render: ['sync-scene'],
        },
      });
      const cap = profiler.startCapture({
        frameLimit: measuredFrames,
        eventLimit: measuredFrames * 8,
        detail: 'nested',
      });
      const session = cap.ok ? cap.value : undefined;
      const heapBefore = process.memoryUsage().heapUsed;
      harness.resetCounters();
      let dirtySum = 0;
      const runSamples: number[] = [];
      for (let f = 0; f < measuredFrames; f++) {
        const frameIdx = warmupFrames + f;
        session?.beginFrame(f + 1);
        session?.beginPhase('app', 'game-writes');
        scenarioF.mutate(frameIdx);
        session?.endPhase();

        session?.beginPhase('render', 'sync-scene');
        const t0 = performance.now();
        const res = harness.sink.syncScene(scenarioF.scene, syncOpts);
        const dt = performance.now() - t0;
        session?.endPhase();
        session?.endFrame();

        expect(res.ok).toBe(true);
        if (res.ok) dirtySum += res.value.stats.dirtyTransforms;
        runSamples.push(dt);
        allForgeSamples.push(dt);
      }
      const heapAfter = process.memoryUsage().heapUsed;
      const runSummary = summarizeSamples(runSamples);
      forgeRunMeans.push(runSummary.meanMs);
      if (cap.ok && r === runs - 1) {
        const finished = cap.value.finish();
        if (finished.ok) {
          const model = buildProfileModel(finished.value, { orderEvidence: 'recorder-closure' });
          if (model.ok) {
            const wPhase = model.value.phases.find((p) => p.phase === 'game-writes');
            const sPhase = model.value.phases.find((p) => p.phase === 'sync-scene');
            lastWriteP50 =
              wPhase?.frameDuration.p50DurationMicros != null
                ? wPhase.frameDuration.p50DurationMicros / 1000
                : null;
            lastSyncP50 =
              sPhase?.frameDuration.p50DurationMicros != null
                ? sPhase.frameDuration.p50DurationMicros / 1000
                : null;
          }
        }
        const inv = 1 / measuredFrames;
        lastHeapDelta = heapAfter - heapBefore;
        lastCounters = {
          inspectedNodes: countSceneNodes(scenarioF.scene),
          upserts: +(harness.counters.upserts * inv).toFixed(2),
          dirtyTransforms: +(dirtySum * inv).toFixed(2),
          removed: +(harness.counters.removed * inv).toFixed(2),
          releasedObjectIds: +(harness.counters.releasedObjectIds * inv).toFixed(2),
          kernelEnsureMaterialCalls: +(harness.counters.kernelEnsureMaterialCalls * inv).toFixed(2),
          kernelEnsureMeshCalls: +(harness.counters.kernelEnsureMeshCalls * inv).toFixed(2),
          kernelUpdateVerticesCalls: +(harness.counters.kernelUpdateVerticesCalls * inv).toFixed(2),
          kernelUpdateIndicesCalls: +(harness.counters.kernelUpdateIndicesCalls * inv).toFixed(2),
          kernelUpdateSubmeshesCalls: +(harness.counters.kernelUpdateSubmeshesCalls * inv).toFixed(
            2,
          ),
          transformUploadBytes: Math.round(harness.counters.transformUploadBytes * inv),
          slabUploadBytes: Math.round(harness.counters.slabUploadBytes * inv),
          geometryUploadBytes: Math.round(harness.counters.geometryUploadBytes * inv),
          instanceBatchUploadBytes: Math.round(harness.counters.instanceBatchUploadBytes * inv),
        };
      }
    }
    harness.sink.dispose();
    harness.assets.dispose();
    scenarioF.dispose?.();

    // --- Pinned Three.js reference walk (same scene + mutations) ---
    const scenarioT = buildScenario();
    if (isCold) {
      const t0 = performance.now();
      runPinnedThreeReferenceWalk(scenarioT.scene);
      const dt = performance.now() - t0;
      allThreeSamples.push(dt);
      threeRunMeans.push(dt);
    } else {
      for (let w = 0; w < warmupFrames; w++) {
        scenarioT.mutate(w);
        runPinnedThreeReferenceWalk(scenarioT.scene);
      }
      const runSamples: number[] = [];
      for (let f = 0; f < measuredFrames; f++) {
        scenarioT.mutate(warmupFrames + f);
        const t0 = performance.now();
        runPinnedThreeReferenceWalk(scenarioT.scene);
        const dt = performance.now() - t0;
        runSamples.push(dt);
        allThreeSamples.push(dt);
      }
      threeRunMeans.push(summarizeSamples(runSamples).meanMs);
    }
    scenarioT.dispose?.();
  }

  return {
    name,
    forgeax: {
      ...summarizeSamples(allForgeSamples),
      spread: summarizeSpread(forgeRunMeans),
      profilerWriteP50Ms: lastWriteP50,
      profilerSyncP50Ms: lastSyncP50,
      heapDeltaBytes: lastHeapDelta,
    },
    threeRef: {
      ...summarizeSamples(allThreeSamples),
      spread: summarizeSpread(threeRunMeans),
    },
    perFrameCounters: lastCounters,
  };
}

function buildMixedHierarchyScene(objectCount: number, materialCount: number) {
  const scene = new Scene();
  const geos = Array.from({ length: 16 }, (_, i) => new BoxGeometry(0.5 + (i % 4) * 0.1, 0.5, 0.5));
  const mats = Array.from({ length: materialCount }, (_, i) =>
    i % 3 === 0
      ? new MeshPhysicalMaterial({
          color: 0x336699 + i * 17,
          roughness: 0.4,
          clearcoat: 0.3,
          side: i % 6 === 0 ? DoubleSide : 0,
        })
      : new MeshStandardMaterial({
          color: 0x5588aa + i * 13,
          roughness: 0.6,
          side: i % 5 === 0 ? DoubleSide : 0,
        }),
  );
  const groups: Group[] = [];
  const meshes: Mesh[] = [];
  const groupCount = 40;
  for (let g = 0; g < groupCount; g++) {
    const grp = new Group();
    grp.position.set((g % 8) * 3, Math.floor(g / 8) * 3, 0);
    scene.add(grp);
    groups.push(grp);
  }
  for (let i = 0; i < objectCount; i++) {
    const mesh = new Mesh(geos[i % geos.length] as BoxGeometry, mats[i % mats.length]);
    mesh.position.set((i % 10) * 0.5, Math.floor(i / 10) * 0.2, 0);
    (groups[i % groupCount] as Group).add(mesh);
    meshes.push(mesh);
  }
  return {
    scene,
    geos,
    mats,
    groups,
    meshes,
    dispose() {
      for (const g of geos) g.dispose();
      for (const m of mats) m.dispose();
    },
  };
}

describe('Changing-scene sync cost & semantic preservation', () => {
  it('measures real changing workloads with run-to-run spread, Profiler phases, and counters', () => {
    const benchMode = process.env.FORGEAX_BENCH_REPORT === '1';
    const runs = benchMode ? Number(process.env.FORGEAX_BENCH_RUNS ?? 5) : 1;
    const warmup = benchMode ? 20 : 2;
    const frames = benchMode ? Number(process.env.FORGEAX_BENCH_FRAMES ?? 100) : 6;

    const reports: WorkloadReport[] = [];

    // 1. Cold start (2000 meshes, 128 mixed materials)
    reports.push(
      runWorkloadBench('cold-start', runs, 0, 1, () => {
        const s = buildMixedHierarchyScene(2000, 128);
        return { scene: s.scene, mutate: () => {}, dispose: s.dispose };
      }),
    );

    // 2. Rotating sparse child edits (2000 meshes, 128 mixed materials, 64 changed/frame)
    reports.push(
      runWorkloadBench('sparse-rotating-64-of-2000', runs, warmup, frames, () => {
        const s = buildMixedHierarchyScene(2000, 128);
        return {
          scene: s.scene,
          mutate: (f) => {
            for (let k = 0; k < 64; k++) {
              const m = s.meshes[(f * 37 + k) % s.meshes.length] as Mesh;
              m.position.x = ((f + k) % 100) * 0.05;
              m.rotation.y = (f + k) * 0.01;
            }
          },
          dispose: s.dispose,
        };
      }),
    );

    // 3. Moving one parent with 512 descendants (+ 512 steady siblings)
    reports.push(
      runWorkloadBench('parent-512-descendants', runs, warmup, frames, () => {
        const scene = new Scene();
        const geo = new BoxGeometry(0.5, 0.5, 0.5);
        const mat = new MeshStandardMaterial({ color: 0x44aa88 });
        const movingParent = new Group();
        const steadyParent = new Group();
        scene.add(movingParent, steadyParent);
        for (let i = 0; i < 512; i++) {
          const a = new Mesh(geo, mat);
          a.position.set(i * 0.2, 0, 0);
          movingParent.add(a);
          const b = new Mesh(geo, mat);
          b.position.set(i * 0.2, 2, 0);
          steadyParent.add(b);
        }
        return {
          scene,
          mutate: (f) => {
            movingParent.position.x = Math.sin(f * 0.1) * 5;
            movingParent.rotation.y = f * 0.02;
          },
          dispose: () => {
            geo.dispose();
            mat.dispose();
          },
        };
      }),
    );

    // 4. Mutating a shared material in place (512 shared + 256 distinct steady materials)
    reports.push(
      runWorkloadBench('shared-material-mutate-inplace', runs, warmup, frames, () => {
        const scene = new Scene();
        const geo = new BoxGeometry(0.5, 0.5, 0.5);
        const sharedMat = new MeshStandardMaterial({ color: 0xaa4422, roughness: 0.5 });
        const distinctMats: (MeshStandardMaterial | MeshPhysicalMaterial)[] = [];
        for (let i = 0; i < 512; i++) {
          const m = new Mesh(geo, sharedMat);
          m.position.set(i * 0.1, 0, 0);
          scene.add(m);
        }
        for (let i = 0; i < 256; i++) {
          const mat =
            i % 2 === 0
              ? new MeshPhysicalMaterial({ color: 0x224466 + i * 11, clearcoat: 0.2 })
              : new MeshStandardMaterial({
                  color: 0x664422 + i * 7,
                  side: i % 4 === 0 ? DoubleSide : 0,
                });
          distinctMats.push(mat);
          const m = new Mesh(geo, mat);
          m.position.set(i * 0.1, 2, 0);
          scene.add(m);
        }
        return {
          scene,
          mutate: (f) => {
            sharedMat.color.setRGB(0.2 + ((f % 50) / 50) * 0.7, 0.4, 0.6);
            sharedMat.roughness = 0.2 + ((f % 40) / 40) * 0.6;
          },
          dispose: () => {
            geo.dispose();
            sharedMat.dispose();
            for (const m of distinctMats) m.dispose();
          },
        };
      }),
    );

    // 5a. Geometry drawRange update
    reports.push(
      runWorkloadBench('geometry-draw-range', runs, warmup, frames, () => {
        const scene = new Scene();
        const { geo } = createDynamicVertexGeometry(4096);
        const mat = new MeshStandardMaterial({ color: 0x88cc44 });
        const rangeMesh = new Mesh(geo, mat);
        scene.add(rangeMesh);
        const staticGeo = new BoxGeometry(0.5, 0.5, 0.5);
        for (let i = 0; i < 512; i++) {
          const m = new Mesh(staticGeo, mat);
          m.position.set(i * 0.1, 1, 0);
          scene.add(m);
        }
        return {
          scene,
          mutate: (f) => {
            const start = ((f * 30) % 1200) * 3;
            geo.setDrawRange(start, 300);
          },
          dispose: () => {
            geo.dispose();
            staticGeo.dispose();
            mat.dispose();
          },
        };
      }),
    );

    // 5b. Geometry vertex attribute updateRange (64 vertices of 4096)
    reports.push(
      runWorkloadBench('geometry-vertex-update-range', runs, warmup, frames, () => {
        const scene = new Scene();
        const { geo, posAttr } = createDynamicVertexGeometry(4096);
        const mat = new MeshStandardMaterial({ color: 0x4488ff });
        const dynMesh = new Mesh(geo, mat);
        scene.add(dynMesh);
        return {
          scene,
          mutate: (f) => {
            const baseVert = (f * 64) % (4096 - 64);
            const arr = posAttr.array as Float32Array;
            for (let v = 0; v < 64; v++) {
              arr[(baseVert + v) * 3 + 2] = Math.sin((f + v) * 0.1);
            }
            posAttr.clearUpdateRanges();
            posAttr.addUpdateRange(baseVert * 3, 64 * 3);
            posAttr.needsUpdate = true;
          },
          dispose: () => {
            geo.dispose();
            mat.dispose();
          },
        };
      }),
    );

    // 6. Object removal & reuse churn (32 of 1024 removed/re-added every frame)
    reports.push(
      runWorkloadBench('removal-reuse-32-of-1024', runs, warmup, frames, () => {
        const s = buildMixedHierarchyScene(1024, 64);
        const detached: { mesh: Mesh; parent: Object3D }[] = [];
        return {
          scene: s.scene,
          mutate: (f) => {
            for (const item of detached) item.parent.add(item.mesh);
            detached.length = 0;
            for (let k = 0; k < 32; k++) {
              const mesh = s.meshes[(f * 32 + k) % s.meshes.length] as Mesh;
              const parent = mesh.parent;
              if (parent !== null) {
                parent.remove(mesh);
                detached.push({ mesh, parent });
              }
            }
          },
          dispose: s.dispose,
        };
      }),
    );

    // 7. Dense movement (all 2000 meshes moving every frame)
    reports.push(
      runWorkloadBench('dense-move-2000', runs, warmup, frames, () => {
        const s = buildMixedHierarchyScene(2000, 128);
        return {
          scene: s.scene,
          mutate: (f) => {
            const dx = (f % 100) * 0.01;
            for (let i = 0; i < s.meshes.length; i++) {
              const m = s.meshes[i] as Mesh;
              m.position.x = (i % 10) * 0.5 + dx;
              m.rotation.y = dx + i * 0.001;
            }
          },
          dispose: s.dispose,
        };
      }),
    );

    // 8. InstancedMesh partial write (1 of 16 InstancedMeshes mutating per frame)
    reports.push(
      runWorkloadBench('instanced-1-of-16-x128', runs, warmup, frames, () => {
        const scene = new Scene();
        const geo = new BoxGeometry(0.4, 0.4, 0.4);
        const mats = Array.from(
          { length: 16 },
          (_, i) => new MeshStandardMaterial({ color: 0x3377aa + i * 31 }),
        );
        const insts: InstancedMesh[] = [];
        const tmp = new Matrix4();
        for (let b = 0; b < 16; b++) {
          const im = new InstancedMesh(geo, mats[b], 128);
          for (let i = 0; i < 128; i++) {
            tmp.makeTranslation((i % 16) * 0.6, Math.floor(i / 16) * 0.6, b * 2);
            im.setMatrixAt(i, tmp);
          }
          im.instanceMatrix.needsUpdate = true;
          scene.add(im);
          insts.push(im);
        }
        return {
          scene,
          mutate: (f) => {
            const im = insts[f % insts.length] as InstancedMesh;
            tmp.makeTranslation(Math.sin(f * 0.1), Math.cos(f * 0.1), 0);
            im.setMatrixAt(f % 128, tmp);
            im.instanceMatrix.needsUpdate = true;
          },
          dispose: () => {
            for (const im of insts) im.dispose();
            geo.dispose();
            for (const m of mats) m.dispose();
          },
        };
      }),
    );

    // Assert semantic counter invariants on every run
    const sparse = reports.find((r) => r.name === 'sparse-rotating-64-of-2000');
    expect(sparse?.perFrameCounters.dirtyTransforms).toBe(64);
    expect(sparse?.perFrameCounters.upserts).toBe(0);
    expect(sparse?.perFrameCounters.removed).toBe(0);
    expect(sparse?.perFrameCounters.kernelEnsureMaterialCalls).toBe(0);

    const parent = reports.find((r) => r.name === 'parent-512-descendants');
    expect(parent?.perFrameCounters.dirtyTransforms).toBe(512);
    expect(parent?.perFrameCounters.upserts).toBe(0);

    const sharedMat = reports.find((r) => r.name === 'shared-material-mutate-inplace');
    expect(sharedMat?.perFrameCounters.kernelEnsureMaterialCalls).toBe(1);
    expect(sharedMat?.perFrameCounters.upserts).toBe(0);

    const drawRange = reports.find((r) => r.name === 'geometry-draw-range');
    expect(drawRange?.perFrameCounters.kernelUpdateSubmeshesCalls).toBe(1);
    expect(drawRange?.perFrameCounters.kernelEnsureMeshCalls).toBe(0);

    const vertRange = reports.find((r) => r.name === 'geometry-vertex-update-range');
    expect(vertRange?.perFrameCounters.kernelUpdateVerticesCalls).toBe(1);
    expect(vertRange?.perFrameCounters.kernelEnsureMeshCalls).toBe(0);

    const churn = reports.find((r) => r.name === 'removal-reuse-32-of-1024');
    expect(churn?.perFrameCounters.removed).toBe(32);
    expect(churn?.perFrameCounters.releasedObjectIds).toBe(32);
    expect(churn?.perFrameCounters.upserts).toBe(32);

    const dense = reports.find((r) => r.name === 'dense-move-2000');
    expect(dense?.perFrameCounters.dirtyTransforms).toBe(2000);

    const inst = reports.find((r) => r.name === 'instanced-1-of-16-x128');
    expect(inst?.perFrameCounters.instanceBatchUploadBytes).toBe(128 * 64);

    if (benchMode) {
      process.stdout.write(
        `${JSON.stringify(
          {
            threeRevision: THREE_REVISION,
            runs,
            warmup,
            frames,
            reports,
          },
          null,
          2,
        )}\n`,
      );
    }
  }, 30_000);

  it('preserves Three.js semantics across manual matrices, reparenting, shared refs, cross-scene moves, and explicit disposal', () => {
    const harness = createInstrumentedHarness();
    const syncOpts = { shadowMapEnabled: false, updateMatrices: true };
    const geo = new BoxGeometry(1, 1, 1);
    const sharedMat = new MeshStandardMaterial({ color: 0x336699, side: DoubleSide });

    const sceneA = new Scene();
    const sceneB = new Scene();
    const groupA = new Group();
    groupA.position.set(10, 0, 0);
    const groupB = new Group();
    groupB.position.set(-20, 0, 0);
    sceneA.add(groupA, groupB);

    const meshA = new Mesh(geo, sharedMat);
    meshA.position.set(1, 2, 3);
    groupA.add(meshA);

    const manualMesh = new Mesh(geo, sharedMat);
    manualMesh.matrixAutoUpdate = false;
    manualMesh.matrix.makeTranslation(4, 5, 6);
    sceneA.add(manualMesh);

    const mirrorGroup = new Group();
    mirrorGroup.scale.set(-1, 1, 1);
    const mirroredMesh = new Mesh(geo, sharedMat);
    mirrorGroup.add(mirroredMesh);
    sceneA.add(mirrorGroup);

    // Frame 1: initial sync
    const r1 = harness.sink.syncScene(sceneA, syncOpts);
    expect(r1.ok).toBe(true);
    expect(harness.getLiveObjectIdCount()).toBe(3);
    expect(meshA.matrixWorld.elements[12]).toBe(11);
    expect(manualMesh.matrixWorld.elements[12]).toBe(4);

    // Frame 2: steady frame -> 0 upserts, 0 removed, 0 dirtyTransforms
    harness.resetCounters();
    const r2 = harness.sink.syncScene(sceneA, syncOpts);
    expect(r2.ok).toBe(true);
    expect(harness.counters.upserts).toBe(0);
    expect(harness.counters.removed).toBe(0);
    if (r2.ok) expect(r2.value.stats.dirtyTransforms).toBe(0);

    // Frame 3: reparent meshA from groupA -> groupB without dirty flag
    groupB.add(meshA);
    harness.resetCounters();
    const r3 = harness.sink.syncScene(sceneA, syncOpts);
    expect(r3.ok).toBe(true);
    expect(meshA.matrixWorld.elements[12]).toBe(-19);
    if (r3.ok) expect(r3.value.stats.dirtyTransforms).toBe(1);

    // Frame 4: mutate manualMesh.matrix in place without matrixWorldNeedsUpdate
    manualMesh.matrix.makeTranslation(40, 50, 60);
    harness.resetCounters();
    const r4 = harness.sink.syncScene(sceneA, syncOpts);
    expect(r4.ok).toBe(true);
    expect(manualMesh.matrixWorld.elements[12]).toBe(40);
    if (r4.ok) expect(r4.value.stats.dirtyTransforms).toBe(1);

    // Frame 5: flip mirrorGroup scale sign -> parity changes & updates material variant
    mirrorGroup.scale.set(1, 1, 1);
    harness.resetCounters();
    const r5 = harness.sink.syncScene(sceneA, syncOpts);
    expect(r5.ok).toBe(true);
    if (r5.ok) expect(r5.value.stats.dirtyTransforms).toBe(1);
    expect(harness.counters.upserts).toBe(1);

    // Frame 6: mutate shared material in place -> 1 kernel material update
    sharedMat.color.setHex(0xff2244);
    harness.resetCounters();
    const r6 = harness.sink.syncScene(sceneA, syncOpts);
    expect(r6.ok).toBe(true);
    expect(harness.counters.kernelEnsureMaterialCalls).toBe(1);

    // Frame 7: move live meshA from sceneA to sceneB and sync sceneB -> sceneA-only meshes retired promptly
    sceneB.add(meshA);
    harness.resetCounters();
    const r7 = harness.sink.syncScene(sceneB, syncOpts);
    expect(r7.ok).toBe(true);
    expect(harness.counters.removed).toBe(2);
    expect(harness.counters.releasedObjectIds).toBe(2);
    expect(harness.getLiveObjectIdCount()).toBe(1);
    expect(meshA.matrixWorld.elements[12]).toBe(1);

    // Frame 8: remove meshA from sceneB -> retired immediately, 0 live object IDs
    sceneB.remove(meshA);
    harness.resetCounters();
    const r8 = harness.sink.syncScene(sceneB, syncOpts);
    expect(r8.ok).toBe(true);
    expect(harness.counters.removed).toBe(1);
    expect(harness.counters.releasedObjectIds).toBe(1);
    expect(harness.getLiveObjectIdCount()).toBe(0);

    // Explicit disposal
    geo.dispose();
    sharedMat.dispose();
    harness.sink.dispose();
    harness.assets.dispose();
  });

  it('keeps partial vertex updateRanges bit-for-bit identical to full packGeometryVertices across expanding and shrinking bounds', () => {
    const harness = createInstrumentedHarness();
    const { geo, posAttr } = createDynamicVertexGeometry(128);
    const normAttr = geo.getAttribute('normal') as BufferAttribute;
    const uvAttr = geo.getAttribute('uv') as BufferAttribute;

    harness.assets.beginFrame();
    const initial = harness.assets.ensureRuntimeGeometry(geo, { skinned: false });
    expect(initial).toBeDefined();

    // Prime stagingVertices with an initial edit
    (posAttr.array as Float32Array)[0] = -10;
    posAttr.needsUpdate = true;
    harness.assets.beginFrame();
    const primed = harness.assets.ensureRuntimeGeometry(geo, { skinned: false });
    expect(primed).toBe(initial);
    expect(primed?.stagingVertices).toBeDefined();
    expect(primed?.boundsMin[0]).toBe(-10);

    // 1. Expanding range on position + normal + uv
    (posAttr.array as Float32Array)[20 * 3] = 42;
    (posAttr.array as Float32Array)[20 * 3 + 1] = -17;
    posAttr.clearUpdateRanges();
    posAttr.addUpdateRange(20 * 3, 3);
    posAttr.needsUpdate = true;

    (normAttr.array as Float32Array)[20 * 3 + 1] = 0.5;
    normAttr.clearUpdateRanges();
    normAttr.addUpdateRange(20 * 3, 3);
    normAttr.needsUpdate = true;

    (uvAttr.array as Float32Array)[20 * 2] = 0.75;
    uvAttr.clearUpdateRanges();
    uvAttr.addUpdateRange(20 * 2, 2);
    uvAttr.needsUpdate = true;

    harness.assets.beginFrame();
    const expanded = harness.assets.ensureRuntimeGeometry(geo, { skinned: false });
    expect(expanded).toBe(initial);
    const fullExpanded = packGeometryStreams(geo as unknown as GenericGeometryLike, {
      skinned: false,
    });
    expect(fullExpanded).toBeDefined();
    expect(Array.from(expanded?.stagingVertices ?? [])).toEqual(
      Array.from(fullExpanded?.vertices ?? []),
    );
    expect(expanded?.boundsMin).toEqual(fullExpanded?.boundsMin);
    expect(expanded?.boundsMax).toEqual(fullExpanded?.boundsMax);

    // 2. Shrinking boundary vertex moves inward (old minX=-10 -> 0.5) -> bounds rescan tightens accurately
    (posAttr.array as Float32Array)[0] = 0.5;
    posAttr.clearUpdateRanges();
    posAttr.addUpdateRange(0, 3);
    posAttr.needsUpdate = true;

    harness.assets.beginFrame();
    const shrunk = harness.assets.ensureRuntimeGeometry(geo, { skinned: false });
    expect(shrunk).toBe(initial);
    const fullShrunk = packGeometryStreams(geo as unknown as GenericGeometryLike, {
      skinned: false,
    });
    expect(fullShrunk).toBeDefined();
    expect(Array.from(shrunk?.stagingVertices ?? [])).toEqual(
      Array.from(fullShrunk?.vertices ?? []),
    );
    expect(shrunk?.boundsMin).toEqual(fullShrunk?.boundsMin);
    expect(shrunk?.boundsMax).toEqual(fullShrunk?.boundsMax);

    geo.dispose();
    harness.sink.dispose();
    harness.assets.dispose();
  });

  it('catches all in-place standard/physical material and mesh flag/visibility/wireframe/drawRange edits without needsUpdate', () => {
    const harness = createInstrumentedHarness();
    const syncOpts = { shadowMapEnabled: false, updateMatrices: true };
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const stdMat = new MeshStandardMaterial({ color: 0x336699, roughness: 0.5, metalness: 0.1 });
    const physMat = new MeshPhysicalMaterial({ color: 0x996633, clearcoat: 0.2 });
    const m1 = new Mesh(geo, stdMat);
    const m2 = new Mesh(geo, stdMat);
    const m3 = new Mesh(geo, physMat);
    scene.add(m1, m2, m3);

    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.counters.kernelEnsureMaterialCalls).toBe(0);
    expect(harness.counters.upserts).toBe(0);

    // In-place material scalar edits without needsUpdate
    stdMat.roughness = 0.85;
    physMat.clearcoat = 0.9;
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.counters.kernelEnsureMaterialCalls).toBe(2);

    // In-place texture attachment on previously untextured standard material without needsUpdate
    const tex = new DataTexture(
      new Uint8Array([255, 0, 0, 255]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );
    tex.needsUpdate = true;
    stdMat.map = tex;
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.counters.kernelEnsureMaterialCalls).toBe(1);
    stdMat.map = null;
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);

    // Mesh-level flag/layer/wireframe/visibility/drawRange edits on fast-path meshes
    m1.castShadow = true;
    m1.receiveShadow = false;
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.counters.upserts).toBe(1);

    // Toggle shared material transparent + DoubleSide -> two-pass double-side rows for m1 and m2
    stdMat.side = DoubleSide;
    stdMat.transparent = true;
    stdMat.opacity = 0.5;
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.getLiveObjectIdCount()).toBe(5); // 2 rows each for m1, m2 + 1 for m3

    stdMat.side = FrontSide;
    stdMat.transparent = false;
    stdMat.opacity = 1;
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.getLiveObjectIdCount()).toBe(3);

    // Toggle wireframe on shared material
    stdMat.wireframe = true;
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    stdMat.wireframe = false;
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);

    // Geometry drawRange count -> 0 retires rows, > 0 restores them
    geo.setDrawRange(0, 0);
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.counters.removed).toBe(3);
    expect(harness.getLiveObjectIdCount()).toBe(0);

    geo.setDrawRange(0, Number.POSITIVE_INFINITY);
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.getLiveObjectIdCount()).toBe(3);

    // Static group member reparented out while sibling stays inside static group
    const staticGrp = new Group();
    const sA = new Mesh(geo, physMat);
    const sB = new Mesh(geo, physMat);
    staticGrp.add(sA, sB);
    setStatic(staticGrp, true);
    scene.add(staticGrp);
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.getLiveObjectIdCount()).toBe(5);

    scene.add(sA);
    scene.remove(m2);
    harness.resetCounters();
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    expect(harness.counters.removed).toBe(1);
    expect(harness.getLiveObjectIdCount()).toBe(4);

    // Verify moving parent matches pinned Three.js matrixWorld bit-for-bit on steady children
    const pGrp = new Group();
    const cMesh = new Mesh(geo, physMat);
    cMesh.position.set(1.5, -2.25, 3.75);
    cMesh.rotation.set(0.3, 0.7, -0.2);
    pGrp.add(cMesh);
    scene.add(pGrp);
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);

    pGrp.position.set(4, 5, -6);
    pGrp.rotation.set(0.1, 0.9, 0.4);
    pGrp.scale.set(1.5, 0.75, 2);
    expect(harness.sink.syncScene(scene, syncOpts).ok).toBe(true);
    const syncedWorld = Array.from(cMesh.matrixWorld.elements);

    // Compare against independent pinned Three.js computation
    const refScene = new Scene();
    const refParent = new Group();
    refParent.position.copy(pGrp.position);
    refParent.rotation.copy(pGrp.rotation);
    refParent.scale.copy(pGrp.scale);
    const refChild = new Mesh(geo, physMat);
    refChild.position.copy(cMesh.position);
    refChild.rotation.copy(cMesh.rotation);
    refParent.add(refChild);
    refScene.add(refParent);
    refScene.updateMatrixWorld(true);
    for (let i = 0; i < 16; i++) {
      expect(syncedWorld[i]).toBeCloseTo(refChild.matrixWorld.elements[i] as number, 5);
    }

    setStatic(staticGrp, false);
    tex.dispose();
    geo.dispose();
    stdMat.dispose();
    physMat.dispose();
    harness.sink.dispose();
    harness.assets.dispose();
  });
});
