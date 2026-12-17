import {
  KernelSceneSource,
  type KernelStandardSceneRenderer,
  ok,
  type RenderKernelExecutionTarget,
  type SceneDeltaWriter,
  type SceneInstancedBatchInput,
} from '@forgeax/engine-render-kernel';
import {
  BoxGeometry,
  Color,
  DataTexture,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PointLight,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
} from 'three/src/Three.Core.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { type DirectNodeSurfacePlan, snapshotSurfaceRoots } from '../direct/direct-node-surface';
import { packDirectNodeSurfaceExtraParams } from '../direct/direct-node-surface-packer';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';
import {
  configureStaticAuditTestHooks,
  markStaticDirty,
  setStatic,
  setStaticAuditMode,
} from '../direct/direct-static-contract';

function createSinkHarness() {
  let nextId = 1;
  let rev = 0;
  const committedRemoved: number[][] = [];
  const committedUpserts: { readonly objectId: number; readonly objFlags: number }[][] = [];
  const committedBatches: SceneInstancedBatchInput[][] = [];
  const updatedExtraParams: string[] = [];
  const updatedMaterialScalars: string[] = [];
  const updatedTextures: string[] = [];
  let forceNewTextureIdOnUpdate = false;
  const meshRecords = new Map<string | number, unknown>();
  const matRecords = new Map<string | number, unknown>();
  const texRecords = new Map<string | number, number>();

  const writerHost = {
    supportsScene4Bgl: true,
    allocateRenderObjectId: () => nextId++,
    allocateSkinRange: () => 0,
    releaseSkinRange: () => {},
    getSceneRevision: () => rev,
    bumpShadowCastersRevision: () => {},
    commitPartitionedDelta: (write: (w: SceneDeltaWriter) => void) => {
      const curRemoved: number[] = [];
      const curUpserts: { readonly objectId: number; readonly objFlags: number }[] = [];
      const curBatches: SceneInstancedBatchInput[] = [];
      const proxyWriter = {
        removeObjects: (ids: readonly number[]) => curRemoved.push(...ids),
        upsertObjects: (
          objs: readonly { readonly objectId: number; readonly objFlags: number }[],
        ) => {
          for (const o of objs) curUpserts.push({ objectId: o.objectId, objFlags: o.objFlags });
        },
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
      committedRemoved.push(curRemoved);
      committedUpserts.push(curUpserts);
      committedBatches.push(curBatches);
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
        boundsMin: input.boundsMin ?? [-0.5, -0.5, -0.5],
        boundsMax: input.boundsMax ?? [0.5, 0.5, 0.5],
      });
      return ok(id);
    },
    getMeshRecord: (key: string | number) => meshRecords.get(key),
    ensureTexture: (input: { key: string | number }) => {
      const existing = texRecords.get(input.key);
      if (existing !== undefined) return ok(existing);
      const id = nextId++;
      texRecords.set(input.key, id);
      return ok(id);
    },
    updateTexture: (input: { key: string | number }) => {
      updatedTextures.push(String(input.key));
      const existing = texRecords.get(input.key);
      if (existing !== undefined && !forceNewTextureIdOnUpdate) return ok(existing);
      const id = nextId++;
      texRecords.set(input.key, id);
      return ok(id);
    },
    ensureSampler: () => ok(nextId++),
    ensureMaterial: (input: { key: string | number; queue?: number; alphaMode?: string }) => {
      if (matRecords.has(input.key)) {
        updatedMaterialScalars.push(String(input.key));
        return ok((matRecords.get(input.key) as { materialId: number }).materialId);
      }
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
      if (matRecords.has(input.key)) {
        updatedMaterialScalars.push(String(input.key));
        return ok((matRecords.get(input.key) as { materialId: number }).materialId);
      }
      const id = nextId++;
      matRecords.set(input.key, {
        materialId: id,
        queue: input.queue ?? (input.alphaMode === 'blend' ? 3000 : 2000),
      });
      return ok(id);
    },
    updateMaterialExtraParams: (key: string | number) => {
      updatedExtraParams.push(String(key));
      return true;
    },
    getMaterialRecord: (key: string | number) => matRecords.get(key),
    getTextureId: () => undefined,
    getSamplerId: () => undefined,
    registerCustomShader: () => ok(nextId++),
    setSkinPalette: () => 1,
    removeMesh: () => {},
    removeMaterial: () => {},
    removeTexture: () => {},
    removeSampler: () => {},
    unregisterSceneSource: () => {},
  };

  const kernel = {
    backendKind: 'rust-wgpu-native',
  } as unknown as RenderKernelExecutionTarget;
  const renderer = writerHost as unknown as KernelStandardSceneRenderer;
  const sceneSource = new KernelSceneSource(
    'three',
    writerHost as unknown as ConstructorParameters<typeof KernelSceneSource>[1],
  );
  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink(kernel, renderer, assets, undefined, sceneSource);

  const camera = new PerspectiveCamera(60, 1, 0.1, 200);
  camera.position.set(0, 0, 20);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const viewProj = new Float32Array(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements,
  );

  const sync = (scene: Scene, useFrustum = true) => {
    const res = sink.syncScene(scene, {
      shadowMapEnabled: false,
      updateMatrices: true,
      cameraMatrixWorld: camera.matrixWorld.elements,
      cameraProjectionMatrix: camera.projectionMatrix.elements,
      cameraViewProj: useFrustum ? viewProj : undefined,
      viewportWidth: 640,
      viewportHeight: 480,
      pixelRatio: 1,
    });
    expect(res.ok).toBe(true);
    return res;
  };

  return {
    assets,
    sink,
    sync,
    camera,
    committedRemoved,
    committedUpserts,
    committedBatches,
    updatedExtraParams,
    updatedMaterialScalars,
    updatedTextures,
    setForceNewTextureIdOnUpdate: (v: boolean) => {
      forceNewTextureIdOnUpdate = v;
    },
  };
}

afterEach(() => {
  setStaticAuditMode('off');
  configureStaticAuditTestHooks(undefined);
});

describe('Direct static-retention contract (setStatic / markStaticDirty / setStaticAuditMode)', () => {
  it('skips child recursion & material validation on steady frames and cleanly despawns on removal', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const cell = new Group();
    cell.name = 'cell_0_0';
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial({ color: 0xcccccc });
    for (let i = 0; i < 8; i++) {
      const m = new Mesh(geo, mat);
      m.position.set(i - 4, 0, 0);
      cell.add(m);
    }
    scene.add(cell);
    setStatic(cell);

    // Frame 1: capture.
    h.sync(scene);
    expect(h.committedUpserts[0]?.length).toBe(8);
    expect(h.committedRemoved[0]?.length).toBe(0);

    // Steady frames: zero validateCachedMaterialEntry calls and zero removals/upserts.
    const valSpy = vi.spyOn(h.assets, 'validateCachedMaterialEntry');
    h.sync(scene);
    h.sync(scene);
    expect(valSpy).not.toHaveBeenCalled();
    expect(h.committedRemoved[1]?.length).toBe(0);
    expect(h.committedRemoved[2]?.length).toBe(0);
    expect(h.committedUpserts[1]?.length).toBe(0);
    expect(h.committedUpserts[2]?.length).toBe(0);

    // Removal from scene automatically despawns all 8 rows.
    scene.remove(cell);
    h.sync(scene);
    expect(h.committedRemoved[3]?.length).toBe(8);

    // Re-adding cleanly rebuilds all 8 rows.
    scene.add(cell);
    h.sync(scene);
    expect(h.committedUpserts[4]?.length).toBe(8);
  });

  it('observes root.visible toggle in-place without markStaticDirty or despawn/respawn', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const group = new Group();
    const m1 = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    const m2 = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    m2.position.set(2, 0, 0);
    group.add(m1, m2);
    scene.add(group);
    setStatic(group);

    h.sync(scene);
    const ids = (h.committedUpserts[0] ?? []).map((u) => u.objectId);
    expect(ids.length).toBe(2);

    // Hide root without calling markStaticDirty: rows hidden in-place, zero removals.
    group.visible = false;
    h.sync(scene);
    expect(h.committedRemoved[1]?.length).toBe(0);
    expect((h.committedUpserts[1] ?? []).map((u) => u.objectId)).toEqual(ids);
    expect((h.committedUpserts[1] ?? []).every((u) => u.objFlags === 0)).toBe(true);

    // Steady hidden frame: O(1) zero upserts, zero removals.
    h.sync(scene);
    expect(h.committedUpserts[2]?.length).toBe(0);
    expect(h.committedRemoved[2]?.length).toBe(0);

    // Show root again: same objectIds restored with non-zero flags, zero removals.
    group.visible = true;
    h.sync(scene);
    expect(h.committedRemoved[3]?.length).toBe(0);
    expect((h.committedUpserts[3] ?? []).map((u) => u.objectId)).toEqual(ids);
    expect((h.committedUpserts[3] ?? []).every((u) => u.objFlags !== 0)).toBe(true);
  });

  it('resyncs added/removed children once on markStaticDirty and auto-refreezes', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const group = new Group();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial();
    const m1 = new Mesh(geo, mat);
    group.add(m1);
    scene.add(group);
    setStatic(group);

    h.sync(scene);
    expect(h.committedUpserts[0]?.length).toBe(1);

    const m2 = new Mesh(geo, mat);
    m2.position.set(3, 0, 0);
    group.add(m2);
    markStaticDirty(group);

    h.sync(scene);
    expect(h.committedUpserts[1]?.length).toBe(1);

    // Auto-refrozen on next frame.
    const valSpy = vi.spyOn(h.assets, 'validateCachedMaterialEntry');
    h.sync(scene);
    expect(valSpy).not.toHaveBeenCalled();

    // Remove m1 and mark dirty -> m1 despawns cleanly.
    group.remove(m1);
    markStaticDirty(group);
    h.sync(scene);
    expect(h.committedRemoved[3]?.length).toBe(1);
  });

  it('classifies TSL static extraVec4Count as static while keeping uniform-node / DataTexture live', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const group = new Group();
    const geo = new BoxGeometry(1, 1, 1);

    // Static V2 TSL-like material with extraVec4Count > 0 but only material-ref/texture-matrix readers.
    const staticTslMat = new MeshStandardMaterial({ color: 0xffffff });
    const staticMesh = new Mesh(geo, staticTslMat);
    // Dynamic DataTexture material.
    const dataTex = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat, UnsignedByteType);
    const dynTexMat = new MeshStandardMaterial({ map: dataTex });
    const dynTexMesh = new Mesh(geo, dynTexMat);
    dynTexMesh.position.set(2, 0, 0);

    group.add(staticMesh, dynTexMesh);
    scene.add(group);

    // Prime entries & attach synthetic TSL plans to verify Boundary 3 exact reader classification.
    const staticEntry = h.assets.ensureMaterial(staticTslMat, false);
    expect(staticEntry).toBeDefined();
    if (staticEntry !== undefined) {
      staticEntry.tslPlan = {
        extraVec4Count: 4,
        reflectors: [],
        rootsSnapshot: snapshotSurfaceRoots(staticTslMat),
        attrSignature: 'pos:3|norm:3|uv:2',
        textures: [],
        storageBindings: [],
        storageAttrs: [],
        flatUniformPlan: {
          readers: [
            {
              dstOffset: 0,
              endOffset: 1,
              valueKind: 'float',
              source: { kind: 'material-ref', prop0: 'roughness', properties: ['roughness'] },
            },
            {
              dstOffset: 4,
              endOffset: 12,
              valueKind: 'mat3',
              source: { kind: 'texture-matrix', texSlot: 0 },
            },
            {
              dstOffset: 12,
              endOffset: 13,
              valueKind: 'float',
              source: { kind: 'texture-flipy', texSlot: 0 },
            },
          ],
          updateNodes: [],
        },
      } as unknown as DirectNodeSurfacePlan;
      staticEntry.staticDynamicFlag = undefined;
      expect(h.assets.isDynamicMaterialEntry(staticEntry, staticTslMat)).toBe(false);
      // Restore plain material entry before full syncScene capture (which has no TSL shader compiler).
      staticEntry.tslPlan = undefined;
      staticEntry.staticDynamicFlag = undefined;
    }

    const dynTslMat = new MeshStandardMaterial({ color: 0xffffff });
    const dynTslEntry = h.assets.ensureMaterial(dynTslMat, false);
    expect(dynTslEntry).toBeDefined();
    if (dynTslEntry !== undefined) {
      dynTslEntry.tslPlan = {
        extraVec4Count: 1,
        reflectors: [],
        storageBindings: [],
        flatUniformPlan: {
          readers: [
            {
              dstOffset: 0,
              endOffset: 1,
              valueKind: 'float',
              source: { kind: 'uniform-node', node: { value: 0.5 } },
            },
          ],
          updateNodes: [],
        },
      } as unknown as DirectNodeSurfacePlan;
      dynTslEntry.staticDynamicFlag = undefined;
      expect(h.assets.classifyStaticMaterial(dynTslEntry, dynTslMat)).toBe(2);
      expect(h.assets.isDynamicMaterialEntry(dynTslEntry, dynTslMat)).toBe(true);
    }

    // Per-mesh `objectRefProp` (instanceParams) stays tier 1 (static) when there are no dynamic uniform readers.
    const objRefMat = new MeshStandardMaterial({ color: 0xffffff });
    const objRefEntry = h.assets.ensureMaterial(objRefMat, false);
    expect(objRefEntry).toBeDefined();
    if (objRefEntry !== undefined) {
      objRefEntry.tslPlan = {
        extraVec4Count: 1,
        reflectors: [],
        storageBindings: [],
        objectRefProp: 'userData._nightGain',
        flatUniformPlan: {
          readers: [],
          updateNodes: [],
        },
      } as unknown as DirectNodeSurfacePlan;
      objRefEntry.staticDynamicFlag = undefined;
      expect(h.assets.classifyStaticMaterial(objRefEntry, objRefMat)).toBe(1);
    }

    // DataTexture stays tier 1 with O(1) version tracking in staticMonitoredTextures.
    const dynTexEntry = h.assets.ensureMaterial(dynTexMat, false);
    expect(dynTexEntry).toBeDefined();
    if (dynTexEntry !== undefined) {
      expect(h.assets.classifyStaticMaterial(dynTexEntry, dynTexMat)).toBe(1);
      expect(dynTexEntry.staticMonitoredTextures?.length).toBe(1);
    }

    // Freeze group: unchanged DataTexture does ZERO validateCachedMaterialEntry calls;
    // bumping dataTex.needsUpdate uploads in-place once (gpuGeneration unchanged -> 0 material revalidations);
    // changing samplerKey or recreating textureId bumps gpuGeneration and triggers validation once.
    setStatic(group);
    setStaticAuditMode('strict');
    h.sync(scene);
    const valSpy = vi.spyOn(h.assets, 'validateCachedMaterialEntry');
    h.updatedTextures.length = 0;
    h.sync(scene);
    expect(valSpy).not.toHaveBeenCalled();
    expect(h.updatedTextures.length).toBe(0);

    dataTex.needsUpdate = true;
    expect(() => h.sync(scene)).not.toThrow();
    expect(h.updatedTextures.length).toBe(1);
    expect(valSpy).not.toHaveBeenCalled();

    // Structural change (sampler wrapS changed + needsUpdate) bumps gpuGeneration -> revalidates material.
    h.updatedTextures.length = 0;
    dataTex.wrapS = RepeatWrapping;
    dataTex.needsUpdate = true;
    expect(() => h.sync(scene)).not.toThrow();
    expect(h.updatedTextures.length).toBe(1);
    expect(valSpy).toHaveBeenCalled();
    expect(valSpy.mock.calls[0]?.[1]).toBe(dynTexMat);

    // Next steady frame returns to 0 validations and 0 uploads.
    valSpy.mockClear();
    h.updatedTextures.length = 0;
    h.sync(scene);
    expect(valSpy).not.toHaveBeenCalled();
    expect(h.updatedTextures.length).toBe(0);
  });

  it('refreshes tier-2 uniform-only static materials without full validation', () => {
    const h = createSinkHarness();
    const mat = new MeshStandardMaterial({ color: 0xffffff });
    const entry = h.assets.ensureMaterial(mat, false);
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    const uNode = { value: 0.25 };
    entry.tslExtraParams = new Float32Array(4);
    entry.tslPlan = {
      extraVec4Count: 1,
      reflectors: [],
      storageBindings: [],
      frame: {},
      rootsSnapshot: snapshotSurfaceRoots(mat),
      attrSignature: 'pos:3|norm:3|uv:2',
      textures: [],
      flatUniformPlan: {
        readers: [
          {
            dstOffset: 0,
            endOffset: 1,
            valueKind: 'float',
            source: { kind: 'uniform-node', node: uNode },
          },
        ],
        updateNodes: [],
      },
    } as unknown as DirectNodeSurfacePlan;
    entry.staticDynamicFlag = undefined;
    expect(h.assets.classifyStaticMaterial(entry, mat)).toBe(2);

    // Next frame: uniform value changed -> refreshUniformOnlyStaticMaterial updates extraParams directly.
    h.assets.beginFrameEpoch();
    uNode.value = 0.75;
    h.updatedExtraParams.length = 0;
    expect(h.assets.refreshUniformOnlyStaticMaterial(entry, mat)).toBe(true);
    expect(entry.tslExtraParams[0]).toBeCloseTo(0.75);
    expect(h.updatedExtraParams.length).toBe(1);

    // Second call in the same frame is O(1) deduped.
    h.updatedExtraParams.length = 0;
    expect(h.assets.refreshUniformOnlyStaticMaterial(entry, mat)).toBe(true);
    expect(h.updatedExtraParams.length).toBe(0);
  });

  it('retains static InstancedMesh in O(1) and resyncs after markStaticDirty', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial();
    const inst = new InstancedMesh(geo, mat, 4);
    inst.count = 2;
    const m4 = new Matrix4();
    inst.setMatrixAt(0, m4.makeTranslation(-1, 0, 0));
    inst.setMatrixAt(1, m4.makeTranslation(1, 0, 0));
    scene.add(inst);
    setStatic(inst);

    h.sync(scene);
    expect(h.committedBatches[0]?.length).toBe(1);

    h.sync(scene);
    expect(h.committedBatches[1]?.length).toBe(0);
    expect(h.committedRemoved[1]?.length).toBe(0);

    inst.count = 3;
    inst.setMatrixAt(2, m4.makeTranslation(3, 0, 0));
    inst.instanceMatrix.needsUpdate = true;
    markStaticDirty(inst);

    h.sync(scene);
    expect(h.committedBatches[2]?.length).toBe(1);
    expect(h.committedBatches[2]?.[0]?.instanceCount).toBe(3);
  });

  it('fast-paths static Material validation and refreshes on markStaticDirty', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const mat = new MeshStandardMaterial({ color: 0x336699 });
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat);
    scene.add(mesh);
    setStatic(mat);

    h.sync(scene);
    const entry = h.assets.ensureMaterial(mat, false);
    expect(entry).toBeDefined();

    // Mutate color without markStaticDirty while audit is off: fast path skips scalar upload.
    mat.color = new Color(0xff0000);
    h.updatedMaterialScalars.length = 0;
    h.sync(scene);
    expect(h.updatedMaterialScalars.length).toBe(0);

    // After markStaticDirty(mat): scalar upload runs once and refreezes.
    markStaticDirty(mat);
    h.sync(scene);
    expect(h.updatedMaterialScalars.length).toBe(1);

    h.updatedMaterialScalars.length = 0;
    h.sync(scene);
    expect(h.updatedMaterialScalars.length).toBe(0);
  });

  it('keeps escape Light nodes live inside a frozen subtree', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const group = new Group();
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    const light = new PointLight(0xffffff, 2, 10);
    light.position.set(0, 3, 0);
    group.add(mesh, light);
    scene.add(group);
    setStatic(group);

    h.sync(scene);
    light.intensity = 5;
    h.sync(scene);
    // Group remains frozen while light stays in dynamicNodes (still synced cleanly without throw).
    expect(h.committedRemoved[1]?.length).toBe(0);
  });

  it('never writes to userData so shallow userData copies cannot leak static flags', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const groupA = new Group();
    groupA.userData.customTag = 'building_a';
    const meshA = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    groupA.add(meshA);
    setStatic(groupA);

    expect(Object.keys(groupA.userData)).toEqual(['customTag']);

    const groupB = new Group();
    groupB.userData = { ...groupA.userData };
    const meshB = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    meshB.position.set(2, 0, 0);
    groupB.add(meshB);
    scene.add(groupA, groupB);

    h.sync(scene);
    // Mutating groupB without markStaticDirty must NOT trigger strict audit because groupB is NOT static.
    setStaticAuditMode('strict');
    meshB.position.set(3, 0, 0);
    expect(() => h.sync(scene)).not.toThrow();
  });

  it('strict audit catches silent child/material mutations while allowing root.visible toggle and unfreeze', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const group = new Group();
    group.name = 'retained_group';
    const mat = new MeshStandardMaterial({ color: 0x888888 });
    const child = new Mesh(new BoxGeometry(1, 1, 1), mat);
    group.add(child);
    scene.add(group);
    setStatic(group);
    setStaticAuditMode('strict');

    h.sync(scene);
    // root.visible toggle is permitted without markStaticDirty.
    group.visible = false;
    expect(() => h.sync(scene)).not.toThrow();
    group.visible = true;
    expect(() => h.sync(scene)).not.toThrow();

    // Silent child transform mutation throws in strict mode.
    child.position.set(5, 0, 0);
    expect(() => h.sync(scene)).toThrow(/mutated transform/);

    // Calling markStaticDirty clears the violation.
    markStaticDirty(group);
    expect(() => h.sync(scene)).not.toThrow();

    // Silent child visibility mutation throws in strict mode.
    child.visible = false;
    expect(() => h.sync(scene)).toThrow(/mutated descendant visibility/);
    markStaticDirty(group);
    expect(() => h.sync(scene)).not.toThrow();

    // Sample mode warns without throwing.
    const violations: string[] = [];
    setStaticAuditMode('sample');
    configureStaticAuditTestHooks({ sampleBudget: 8, onViolation: (d) => violations.push(d) });
    child.visible = true;
    expect(() => h.sync(scene)).not.toThrow();
    expect(violations.length).toBe(1);

    // Unfreezing restores normal dynamic syncing with zero violations.
    setStaticAuditMode('strict');
    setStatic(group, false);
    child.position.set(9, 0, 0);
    expect(() => h.sync(scene)).not.toThrow();
  });

  it('syncs a shared dynamic DataTexture once per frame across Tier-1 & Tier-2 frozen materials', () => {
    const h = createSinkHarness();
    const scene = new Scene();
    const sharedTex = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat, UnsignedByteType);
    sharedTex.needsUpdate = true;

    const matT1 = new MeshStandardMaterial({ map: sharedTex });
    const matT2 = new MeshStandardMaterial({ map: sharedTex });
    const g1 = new Group();
    g1.add(new Mesh(new BoxGeometry(1, 1, 1), matT1));
    const g2 = new Group();
    g2.add(new Mesh(new BoxGeometry(1, 1, 1), matT2));
    scene.add(g1, g2);

    // Give matT2 a Tier-2 uniform-node plan referencing the same DataTexture.
    const uGain = { value: 1.0 };
    const entryT2 = h.assets.ensureMaterial(matT2, false);
    expect(entryT2).toBeDefined();
    if (entryT2 !== undefined) {
      entryT2.tslExtraParams = new Float32Array(4);
      entryT2.tslPlan = {
        extraVec4Count: 1,
        reflectors: [],
        storageBindings: [],
        frame: {},
        rootsSnapshot: snapshotSurfaceRoots(matT2),
        attrSignature: 'pos:3|norm:3|uv:2',
        textures: [],
        flatUniformPlan: {
          readers: [
            {
              dstOffset: 0,
              endOffset: 1,
              valueKind: 'float',
              source: { kind: 'uniform-node', node: uGain },
            },
          ],
          updateNodes: [],
        },
      } as unknown as DirectNodeSurfacePlan;
      entryT2.staticDynamicFlag = undefined;
    }

    setStatic(g1);
    setStatic(g2);
    h.sync(scene);

    const valSpy = vi.spyOn(h.assets, 'validateCachedMaterialEntry');
    h.updatedTextures.length = 0;
    h.updatedExtraParams.length = 0;

    // Frame N: sharedTex updates in-place + Tier-2 uniform changes.
    // Must upload sharedTex EXACTLY ONCE and trigger ZERO full material validations.
    sharedTex.needsUpdate = true;
    uGain.value = 2.5;
    h.sync(scene);
    expect(h.updatedTextures.length).toBe(1);
    expect(valSpy).not.toHaveBeenCalled();
    expect(entryT2?.tslExtraParams?.[0]).toBeCloseTo(2.5);
    expect(h.updatedExtraParams.length).toBe(1);

    // Frame N+1: GPU textureId recreation bumps gpuGeneration -> both materials revalidate once
    // (and trigger group rebuild since materialId changed) while texture upload still runs once.
    h.updatedTextures.length = 0;
    valSpy.mockClear();
    h.setForceNewTextureIdOnUpdate(true);
    sharedTex.needsUpdate = true;
    h.sync(scene);
    expect(h.updatedTextures.length).toBe(1);
    expect(valSpy.mock.calls.some((c) => c[1] === matT1)).toBe(true);
    expect(valSpy.mock.calls.some((c) => c[1] === matT2)).toBe(true);

    // Frame N+2: steady state returns to 0 uploads and 0 validations.
    h.setForceNewTextureIdOnUpdate(false);
    h.updatedTextures.length = 0;
    valSpy.mockClear();
    h.sync(scene);
    expect(h.updatedTextures.length).toBe(0);
    expect(valSpy).not.toHaveBeenCalled();
  });

  it('packs fusedOps uniform readers identically and skips static readers when dynamicOnly=true', () => {
    const mat = new MeshStandardMaterial({ color: 0x336699, roughness: 0.4 });
    const uFloat = { value: 1.25 };
    const uVec2 = { value: new Vector2(2.5, -3.5) };
    const uVec3 = { value: new Vector3(4, 5, 6) };
    const uVec4 = { value: new Vector4(7, 8, 9, 10) };
    const uColor = { value: new Color(0.2, 0.4, 0.8) };

    const dynReaders = [
      {
        dstOffset: 0,
        endOffset: 1,
        valueKind: 'float',
        source: { kind: 'uniform-node', node: uFloat },
      },
      {
        dstOffset: 1,
        endOffset: 3,
        valueKind: 'vec2',
        source: { kind: 'uniform-node', node: uVec2 },
      },
      { dstOffset: 3, endOffset: 4, valueKind: 'float', source: { kind: 'frame-time' } },
      {
        dstOffset: 4,
        endOffset: 7,
        valueKind: 'vec3',
        source: { kind: 'uniform-node', node: uVec3 },
      },
      {
        dstOffset: 8,
        endOffset: 12,
        valueKind: 'vec4',
        source: { kind: 'uniform-node', node: uVec4 },
      },
      {
        dstOffset: 12,
        endOffset: 15,
        valueKind: 'color',
        source: { kind: 'uniform-node', node: uColor },
      },
    ] as const;
    const staticReader = {
      dstOffset: 15,
      endOffset: 16,
      valueKind: 'float',
      source: { kind: 'material-ref', prop0: 'roughness', properties: ['roughness'] },
    } as const;

    const plan = {
      extraVec4Count: 4,
      updateNodes: [],
      frame: {},
      flatUniformPlan: {
        updateNodes: [],
        readers: [...dynReaders, staticReader],
        dynamicReaders: [...dynReaders],
      },
    } as unknown as DirectNodeSurfacePlan;

    const fullOut = new Float32Array(16);
    const dynOut = new Float32Array(16);
    expect(packDirectNodeSurfaceExtraParams(mat, plan, 12.5, fullOut)).toBe(true);
    expect(
      packDirectNodeSurfaceExtraParams(
        mat,
        plan,
        12.5,
        dynOut,
        undefined,
        1280,
        720,
        undefined,
        true,
      ),
    ).toBe(true);

    // Dynamic slots [0..14] match bit-for-bit; static slot [15] is populated in fullOut and skipped in dynOut.
    for (let i = 0; i < 15; i++) {
      expect(dynOut[i]).toBe(fullOut[i]);
    }
    expect(fullOut[0]).toBeCloseTo(1.25);
    expect(fullOut[1]).toBeCloseTo(2.5);
    expect(fullOut[2]).toBeCloseTo(-3.5);
    expect(fullOut[3]).toBeCloseTo(12.5);
    expect(fullOut[4]).toBeCloseTo(4);
    expect(fullOut[5]).toBeCloseTo(5);
    expect(fullOut[6]).toBeCloseTo(6);
    expect(fullOut[8]).toBeCloseTo(7);
    expect(fullOut[11]).toBeCloseTo(10);
    expect(fullOut[12]).toBeCloseTo(0.2);
    expect(fullOut[14]).toBeCloseTo(0.8);
    expect(fullOut[15]).toBeCloseTo(0.4);
    expect(dynOut[15]).toBe(0);

    // Second pass with unchanged values reports changed=false.
    expect(
      packDirectNodeSurfaceExtraParams(
        mat,
        plan,
        12.5,
        dynOut,
        undefined,
        1280,
        720,
        undefined,
        true,
      ),
    ).toBe(false);
  });
});
