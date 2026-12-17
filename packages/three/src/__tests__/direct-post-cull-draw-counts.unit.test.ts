import {
  type FrameSubmitReceipt,
  KernelSceneSource,
  type KernelStandardSceneRenderer,
  type MaterialId,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type SceneDeltaWriter,
  type SceneInstancedBatchInput,
} from '@forgeax/engine-render-kernel';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  Bone,
  BoxGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Skeleton,
  SkinnedMesh,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { ThreeDirectKernelHost } from '../direct/direct-renderer-host';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

function createSinkTestHarness() {
  let nextId = 1;
  let skinOff = 0;
  let rev = 0;
  const committedBatches: SceneInstancedBatchInput[][] = [];
  const committedRemovals: number[][] = [];
  const committedUpserts: number[][] = [];
  const meshRecords = new Map<string | number, unknown>();
  const matRecords = new Map<string | number, unknown>();
  let curBatches: SceneInstancedBatchInput[] = [];
  let curRemoved: number[] = [];
  let curUpserts: number[] = [];

  const writerHost = {
    supportsScene4Bgl: true,
    allocateRenderObjectId: () => nextId++,
    allocateSkinRange: (jointCount: number) => {
      const o = skinOff;
      skinOff += jointCount;
      return o;
    },
    releaseSkinRange: () => {},
    getSceneRevision: () => rev,
    bumpShadowCastersRevision: () => {},
    commitPartitionedDelta: (write: (w: SceneDeltaWriter) => void) => {
      curBatches = [];
      curRemoved = [];
      curUpserts = [];
      const proxyWriter = {
        removeObjects: (ids: readonly number[]) => curRemoved.push(...ids),
        upsertObjects: (objs: readonly { readonly objectId: number }[]) =>
          curUpserts.push(...objs.map((o) => o.objectId)),
        setTransforms: () => {},
        setInstanceParams: () => {},
        setInstances: (b: SceneInstancedBatchInput) => curBatches.push(b),
        setSkinJoints: () => {},
        setLights: () => {},
        setEnvironment: () => {},
        setElapsedSeconds: () => {},
        setDeltaSeconds: () => {},
        finish: () => new Uint8Array(0),
      } as unknown as SceneDeltaWriter;
      write(proxyWriter);
      committedBatches.push(curBatches);
      committedRemovals.push(curRemoved);
      committedUpserts.push(curUpserts);
      rev += 1;
      return ok(true);
    },
    resolveObjectBinding: () => undefined,
    collectFallbackDrawForObject: () => undefined,
    ensureMesh: (input: {
      key: string | number;
      submeshes?: readonly unknown[];
      boundsMin?: readonly [number, number, number];
      boundsMax?: readonly [number, number, number];
    }) => {
      const id = nextId++;
      meshRecords.set(input.key, {
        meshId: id,
        submeshes: input.submeshes ?? [
          { firstIndex: 0, indexCount: 36, baseVertex: 0, firstVertex: 0, vertexCount: 24 },
        ],
        boundsMin: input.boundsMin ?? [-1, -1, -1],
        boundsMax: input.boundsMax ?? [1, 1, 1],
      });
      return ok(id);
    },
    getMeshRecord: (key: string | number) => meshRecords.get(key),
    ensureTexture: () => ok(nextId++),
    ensureSampler: () => ok(nextId++),
    ensureMaterial: (input: { key: string | number; queue?: number; alphaMode?: string }) => {
      const id = nextId++;
      matRecords.set(input.key, {
        materialId: id,
        queue: input.queue ?? (input.alphaMode === 'blend' ? 3000 : 2000),
      });
      return ok(id);
    },
    ensureMaterialWithParams: (input: {
      key: string | number;
      queue?: number;
      alphaMode?: string;
    }) => {
      const id = nextId++;
      matRecords.set(input.key, {
        materialId: id,
        queue: input.queue ?? (input.alphaMode === 'blend' ? 3000 : 2000),
      });
      return ok(id);
    },
    getMaterialRecord: (key: string | number) => matRecords.get(key),
    getTextureId: () => undefined,
    registerCustomShader: () => ok(nextId++),
    setSkinPalette: () => 1,
    removeMesh: () => {},
    removeMaterial: () => {},
    removeTexture: () => {},
    removeSampler: () => {},
    unregisterSceneSource: () => {},
  };

  let sceneSourceRef: KernelSceneSource | undefined;
  const kernel = {
    backendKind: 'rust-wgpu-native',
    assets: {
      createMesh: () => ok(nextId++ as MeshId),
      destroyMesh: () => ok(undefined),
      createMaterial: () => ok(nextId++ as MaterialId),
      destroyMaterial: () => ok(undefined),
      createTexture: () => ok(nextId++),
      destroyTexture: () => ok(undefined),
      createSampler: () => ok(nextId++),
      destroySampler: () => ok(undefined),
      createShaderProgram: () => ok(nextId++),
      destroyShaderProgram: () => ok(undefined),
      createBuffer: () => ok(nextId++),
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
      updateBuffer: () => ok(undefined),
    },
  } as unknown as RenderKernelExecutionTarget;

  const renderer = {
    ...writerHost,
    supportsScene4Bgl: true,
    setSkinJoints: () => {},
    createSceneSource: (ns: string) => {
      sceneSourceRef = new KernelSceneSource(ns, writerHost);
      return ok(sceneSourceRef);
    },
  } as unknown as KernelStandardSceneRenderer;

  const assets = new ThreeDirectAssetCache(renderer, undefined, kernel.assets);
  const sink = new ThreeDirectSceneSink(kernel, renderer, assets);
  return {
    sink,
    assets,
    committedBatches,
    committedRemovals,
    committedUpserts,
  };
}

function cameraVp(cam: PerspectiveCamera): Float32Array {
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();
  const vp = new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  return new Float32Array(vp.elements);
}

describe('P0-1 / P0-2 / P0-3 DirectSceneSink & DirectKernelHost', () => {
  it('batches transparent InstancedMesh and InstancedBufferGeometry as single rows without row explosion', () => {
    const { sink, assets, committedBatches } = createSinkTestHarness();
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);

    const transInstMat = new MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
    });
    const inst = new InstancedMesh(geo, transInstMat, 40);
    const m = new Matrix4();
    for (let i = 0; i < 40; i++) {
      m.makeTranslation(i, 0, -10);
      inst.setMatrixAt(i, m);
    }
    scene.add(inst);

    const ibg = new InstancedBufferGeometry();
    ibg.index = geo.index;
    ibg.attributes.position = geo.attributes.position;
    ibg.attributes.normal = geo.attributes.normal;
    ibg.attributes.uv = geo.attributes.uv;
    ibg.setAttribute('aOffset', new InstancedBufferAttribute(new Float32Array(25 * 3), 3));
    ibg.instanceCount = 25;
    const ibgMat = new MeshStandardNodeMaterial({ transparent: true, opacity: 0.6 });
    const ibgMesh = new Mesh(ibg, ibgMat);
    ibgMesh.position.set(0, 1, -15);
    scene.add(ibgMesh);

    const cam = new PerspectiveCamera(60, 1, 0.5, 200);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, -10);
    const vp = cameraVp(cam);

    assets.beginFrameEpoch();
    const r1 = sink.syncScene(scene, {
      shadowMapEnabled: false,
      updateMatrices: true,
      cameraMatrixWorld: cam.matrixWorld.elements,
      cameraProjectionMatrix: cam.projectionMatrix.elements,
      cameraViewProj: vp,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    // 1 row for 40-instance InstancedMesh + 1 row for 25-instance InstancedBufferGeometry = 2 objects (NOT 65!)
    expect(r1.value.stats.objectCount).toBe(2);
    expect(r1.value.hasTransparent).toBe(true);
    expect(committedBatches.at(-1)?.map((b) => b.instanceCount)).toEqual([40, 25]);

    // Moving the InstancedBufferGeometry must re-submit batch so parent_world * batch matrices recomputes.
    ibgMesh.position.set(5, 1, -15);
    assets.beginFrameEpoch();
    const r2 = sink.syncScene(scene, {
      shadowMapEnabled: false,
      updateMatrices: true,
      cameraMatrixWorld: cam.matrixWorld.elements,
      cameraProjectionMatrix: cam.projectionMatrix.elements,
      cameraViewProj: vp,
    });
    expect(r2.ok).toBe(true);
    expect(committedBatches.at(-1)?.map((b) => b.instanceCount)).toEqual([25]);
  });

  it('keeps retained slots alive when off-frustum, skips SkinnedMesh skeleton.update(), and preserves shadow casters within shadow reach', () => {
    const { sink, assets, committedRemovals, committedUpserts } = createSinkTestHarness();
    const scene = new Scene();
    const sun = new DirectionalLight(0xffffff, 2);
    sun.castShadow = true;
    sun.shadow.camera.far = 50; // shadow radius around cam = 50*1.5 + 32 = 107
    scene.add(sun);

    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial();

    const nearShadowOffscreen = new Mesh(geo, mat);
    nearShadowOffscreen.castShadow = true;
    nearShadowOffscreen.position.set(0, 0, 40); // behind cam (z=0 looking -Z), within shadow reach 107

    const farShadowOffscreen = new Mesh(geo, mat);
    farShadowOffscreen.castShadow = true;
    farShadowOffscreen.position.set(0, 0, 400); // behind cam & outside shadow reach

    const noShadowOffscreen = new Mesh(geo, mat);
    noShadowOffscreen.castShadow = false;
    noShadowOffscreen.position.set(0, 0, 40);

    const noCullMesh = new Mesh(geo, mat);
    noCullMesh.frustumCulled = false;
    noCullMesh.position.set(0, 0, 400);

    const bone = new Bone();
    const skel = new Skeleton([bone]);
    const skGeo = new BoxGeometry(1, 1, 1);
    skGeo.setAttribute('skinIndex', new Float32BufferAttribute(new Float32Array(24 * 4), 4));
    skGeo.setAttribute(
      'skinWeight',
      new Float32BufferAttribute(new Float32Array(24 * 4).fill(0.25), 4),
    );
    const skelMesh = new SkinnedMesh(skGeo, mat);
    skelMesh.add(bone);
    skelMesh.bind(skel);
    skelMesh.position.set(0, 0, 50); // behind cam
    const skelUpdateSpy = vi.spyOn(skel, 'update');

    scene.add(nearShadowOffscreen, farShadowOffscreen, noShadowOffscreen, noCullMesh, skelMesh);

    const cam = new PerspectiveCamera(60, 1, 0.5, 200);
    cam.position.set(0, 0, 0);
    cam.lookAt(0, 0, -20);
    const vp = cameraVp(cam);

    // Frame 1: registers all retained slots and warms once.
    assets.beginFrameEpoch();
    const f1 = sink.syncScene(scene, {
      shadowMapEnabled: true,
      updateMatrices: true,
      cameraMatrixWorld: cam.matrixWorld.elements,
      cameraProjectionMatrix: cam.projectionMatrix.elements,
      cameraViewProj: vp,
    });
    expect(f1.ok && f1.value.stats.objectCount).toBe(5);
    expect(skelUpdateSpy).toHaveBeenCalledTimes(1);

    // Frame 2: ordinary meshes defer frustum & shadow culling to Rust single authority (4 synced),
    // while off-frustum non-shadow SkinnedMesh skips skeleton.update() WITHOUT despawning!
    skelUpdateSpy.mockClear();
    assets.beginFrameEpoch();
    const f2 = sink.syncScene(scene, {
      shadowMapEnabled: true,
      updateMatrices: true,
      cameraMatrixWorld: cam.matrixWorld.elements,
      cameraProjectionMatrix: cam.projectionMatrix.elements,
      cameraViewProj: vp,
    });
    expect(f2.ok && f2.value.stats.objectCount).toBe(4);
    expect(committedRemovals.at(-1)?.length).toBe(0);
    expect(committedUpserts.at(-1)?.length).toBe(0);
    expect(skelUpdateSpy).not.toHaveBeenCalled();

    // Frame 3: turn camera +Z so skelMesh enters frustum -> auto-resyncs skeleton with 0 respawns!
    cam.lookAt(0, 0, 50);
    const vpTurn = cameraVp(cam);
    assets.beginFrameEpoch();
    const f3 = sink.syncScene(scene, {
      shadowMapEnabled: true,
      updateMatrices: true,
      cameraMatrixWorld: cam.matrixWorld.elements,
      cameraProjectionMatrix: cam.projectionMatrix.elements,
      cameraViewProj: vpTurn,
    });
    expect(f3.ok && f3.value.stats.objectCount).toBe(5);
    expect(committedUpserts.at(-1)?.length).toBe(0);
    expect(skelUpdateSpy).toHaveBeenCalledTimes(1);

    // Reflector / secondary pass with preserveReflectors=true disables JS frustum culling.
    assets.beginFrameEpoch();
    const fRefl = sink.syncScene(scene, {
      shadowMapEnabled: true,
      updateMatrices: true,
      preserveReflectors: true,
      cameraMatrixWorld: cam.matrixWorld.elements,
      cameraProjectionMatrix: cam.projectionMatrix.elements,
      cameraViewProj: vp,
    });
    expect(fRefl.ok && fRefl.value.stats.objectCount).toBe(5);
  });

  it('reports post-cull submittedSceneDrawCount / submittedTriangleCount instead of pre-cull sync counts in lastFrameCounts()', () => {
    const receiptSync: FrameSubmitReceipt = {
      frameId: 1,
      sceneRevision: 1,
      status: 'ready',
      submittedPassCount: 1,
      mergedPassCount: 0,
      submittedDrawCount: 4,
      submittedSceneDrawCount: 2,
      submittedTriangleCount: 36,
      submittedIndirectCount: 0,
      pendingPipelineCount: 0,
      firstMissingObjectId: 0,
      firstMissingSubmesh: 0,
      poolTextureCount: 0,
      poolAllocations: 0,
      poolReuses: 0,
      resolvedPhysicalCommands: new Uint32Array(0),
      submittedBitmap: new Uint32Array(0),
    };

    let lastCompletedFrameId = 41;
    const statsSpy = vi.fn(() =>
      ok({
        lastCompletedFrameId,
        lastSceneDrawCount: 5,
        lastTriangleCount: 180,
      }),
    );

    const host = Object.create(ThreeDirectKernelHost.prototype) as ThreeDirectKernelHost & {
      kernel: { getThreadStats: typeof statsSpy };
      lastSubmitWasAsync: boolean;
      lastSubmittedAsyncFrameId: number;
      cachedAsyncCountsFrameId: number;
      lastFrameRenderCounts: { readonly calls: number; readonly triangles: number };
      lastSyncStats: { objectCount: number; triangleCount: number };
    };
    host.kernel = { getThreadStats: statsSpy };
    host.lastSyncStats = { objectCount: 999, triangleCount: 99999 };
    host.lastSubmitWasAsync = false;
    host.lastFrameRenderCounts = {
      calls: receiptSync.submittedSceneDrawCount ?? receiptSync.submittedDrawCount,
      triangles: receiptSync.submittedTriangleCount ?? 0,
    };
    expect(host.lastFrameCounts()).toEqual({ calls: 2, triangles: 36 });
    expect(statsSpy).not.toHaveBeenCalled();

    // Async receipts retain their own counts until telemetry identifies the completed frame.
    host.lastSubmitWasAsync = true;
    host.lastSubmittedAsyncFrameId = 42;
    host.cachedAsyncCountsFrameId = -1;
    expect(host.lastFrameCounts()).toEqual({ calls: 2, triangles: 36 });
    lastCompletedFrameId = 42;
    expect(host.lastFrameCounts()).toEqual({ calls: 5, triangles: 180 });
    expect(host.lastFrameCounts()).toEqual({ calls: 5, triangles: 180 });
    expect(statsSpy).toHaveBeenCalledTimes(2);
  });
});
