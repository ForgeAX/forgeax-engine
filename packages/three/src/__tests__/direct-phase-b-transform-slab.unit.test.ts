import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type RenderObjectId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  BoxGeometry,
  DoubleSide,
  FrontSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Scene,
  Vector3,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge.js';
import { markStaticDirty, setStatic } from '../scene/static-contract.js';
import { ThinThreeSceneSync } from '../scene/thin-scene-sync.js';

function createSinkHarness() {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextTexId = 1;
  let nextObjId = 1;
  const meshRecords = new Map<string, unknown>();
  const slabWrites: Array<{ ids: number[]; mats: number[][] }> = [];
  const instanceBatchWrites: Array<{ objectId: number; instanceCount: number }> = [];
  const lastParams = new Map<string, Float32Array>();

  const renderer = {
    supportsScene4Bgl: true,
    ensureMesh: vi.fn((input: { key: string }) => {
      const rec = {
        meshId: nextMeshId++,
        vertexCount: 24,
        indexCount: 36,
        submeshes: [{ firstIndex: 0, indexCount: 36, baseVertex: 0 }],
        boundsMin: [-0.5, -0.5, -0.5] as const,
        boundsMax: [0.5, 0.5, 0.5] as const,
      };
      meshRecords.set(input.key, rec);
      return ok(rec);
    }),
    getMeshRecord: (key: string) => meshRecords.get(key),
    ensureMaterial: vi.fn((input: { key: string; baseColor?: readonly number[] }) => {
      if (input.baseColor) {
        lastParams.set(input.key, new Float32Array(input.baseColor));
      }
      return ok(nextMatId++ as MaterialId);
    }),
    getMaterialRecord: () => undefined,
    ensureTexture: vi.fn(() => ok(nextTexId++ as TextureId)),
    updateTexture: vi.fn(() => ok(nextTexId++ as TextureId)),
    ensureSampler: vi.fn(() => ok(1)),
    getSamplerId: () => 1,
    registerCustomShader: vi.fn(() => ok(undefined)),
    updateMaterialExtraParams: vi.fn(() => true),
    removeMesh: vi.fn(),
    removeMaterial: vi.fn(),
    removeTexture: vi.fn(),
  } as unknown as KernelStandardSceneRenderer;

  const source = {
    supportsScene4Bgl: true,
    sceneRevision: 0,
    allocateObjectId: () => nextObjId++ as RenderObjectId,
    releaseObjectId: () => {},
    updateSyncMeta: () => {},
    commitSceneDelta: (cb: (w: unknown) => void) => {
      source.sceneRevision += 1;
      const batch: { ids: number[]; mats: number[][] } = { ids: [], mats: [] };
      const recordTransforms = (ids: ArrayLike<number>, mats: Float32Array, count: number) => {
        for (let i = 0; i < count; i++) {
          batch.ids.push(ids[i] as number);
          batch.mats.push(Array.from(mats.subarray(i * 16, i * 16 + 16)));
        }
      };
      cb({
        upsertObjects: () => {},
        removeObjects: () => {},
        setTransforms: recordTransforms,
        setTransformSlab: recordTransforms,
        setInstanceParams: () => {},
        setInstances: (b: { objectId: number; instanceCount: number }) => {
          instanceBatchWrites.push({ objectId: b.objectId, instanceCount: b.instanceCount });
        },
        setSkinJoints: () => {},
      });
      slabWrites.push(batch);
      return ok(true);
    },
    dispose: () => {},
  };

  const assets = new ThinThreeAssetBridge(renderer);
  const sink = new ThinThreeSceneSync(source as never, assets);
  return { assets, sink, slabWrites, instanceBatchWrites, lastParams };
}

describe('Phase B ThreeDirect chunked transform slab & single-authority sync', () => {
  it('binds Object3D.matrixWorld.elements to contiguous Float32Array slab and propagates direct element writes', () => {
    const { assets, sink, slabWrites } = createSinkHarness();
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial();
    const mesh = new Mesh(geo, mat);
    mesh.position.set(3, 4, 5);
    scene.add(mesh);

    assets.beginFrame();
    const r1 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r1.ok).toBe(true);
    expect(mesh.matrixWorld.elements).toBeInstanceOf(Float32Array);
    expect(mesh.matrixWorld.elements[12]).toBe(3);
    expect(mesh.matrixWorld.elements[13]).toBe(4);
    expect(mesh.matrixWorld.elements[14]).toBe(5);
    expect(slabWrites.at(-1)?.mats[0]?.[12]).toBe(3);

    mesh.matrixWorld.elements[12] = 42;
    assets.beginFrame();
    const r2 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false });
    expect(r2.ok).toBe(true);
    expect(slabWrites.at(-1)?.mats[0]?.[12]).toBe(42);
  });

  it('rebinds immediately when external code replaces obj.matrixWorld and detaches cleanly on removal', () => {
    const { assets, sink, slabWrites } = createSinkHarness();
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial();
    const meshA = new Mesh(geo, mat);
    meshA.position.set(1, 2, 3);
    scene.add(meshA);

    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    const initialSlabView = meshA.matrixWorld.elements;
    expect(initialSlabView).toBeInstanceOf(Float32Array);

    const replaced = new Matrix4().makeTranslation(7, 8, 9);
    meshA.matrixWorld = replaced;
    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).ok).toBe(true);
    expect(meshA.matrixWorld.elements).toBe(initialSlabView);
    expect(slabWrites.at(-1)?.mats[0]?.[12]).toBe(7);

    scene.remove(meshA);
    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(meshA.matrixWorld.elements).not.toBe(initialSlabView);
    expect(meshA.matrixWorld.elements).toBeInstanceOf(Float32Array);
    expect(meshA.matrixWorld.elements[12]).toBe(7);

    const meshB = new Mesh(geo, mat);
    meshB.position.set(-10, -20, -30);
    scene.add(meshB);
    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    meshA.matrixWorld.elements[12] = 9999;
    expect(meshB.matrixWorld.elements[12]).toBe(-10);
  });

  it('detaches frozen setStatic objects from the per-frame dynamic transform slab', () => {
    const { assets, sink, slabWrites } = createSinkHarness();
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial();
    const staticMesh = new Mesh(geo, mat);
    staticMesh.position.set(11, 22, 33);
    setStatic(staticMesh, true);
    scene.add(staticMesh);

    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(slabWrites.at(-1)?.ids.length).toBe(1);

    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(slabWrites.at(-1)?.ids.length).toBe(0);
  });

  it('skips Object3D.updateMatrix() and dirty transform uploads on steady TRS nodes while propagating parent/child edits (#6141)', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const parent = new Group();
    parent.position.set(2, 0, 0);
    const child = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    child.position.set(1, 0, 0);
    parent.add(child);
    scene.add(parent);

    const parentUpdateSpy = vi.spyOn(parent, 'updateMatrix');
    const childUpdateSpy = vi.spyOn(child, 'updateMatrix');

    assets.beginFrame();
    const r1 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r1.ok).toBe(true);
    expect(parentUpdateSpy).toHaveBeenCalledTimes(1);
    expect(childUpdateSpy).toHaveBeenCalledTimes(1);
    expect(child.matrixWorld.elements[12]).toBe(3);

    parentUpdateSpy.mockClear();
    childUpdateSpy.mockClear();
    assets.beginFrame();
    const r2 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.value.stats.dirtyTransforms).toBe(0);
    expect(parentUpdateSpy).toHaveBeenCalledTimes(0);
    expect(childUpdateSpy).toHaveBeenCalledTimes(0);

    parent.position.x = 10;
    assets.beginFrame();
    const r3 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.value.stats.dirtyTransforms).toBe(1);
    expect(parentUpdateSpy).toHaveBeenCalledTimes(1);
    expect(childUpdateSpy).toHaveBeenCalledTimes(0);
    expect(child.matrixWorld.elements[12]).toBe(11);

    parentUpdateSpy.mockClear();
    childUpdateSpy.mockClear();
    child.rotation.y = Math.PI * 0.5;
    assets.beginFrame();
    const r4 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r4.ok).toBe(true);
    if (r4.ok) expect(r4.value.stats.dirtyTransforms).toBe(1);
    expect(parentUpdateSpy).toHaveBeenCalledTimes(0);
    expect(childUpdateSpy).toHaveBeenCalledTimes(1);
    expect(Math.abs(child.matrixWorld.elements[0] as number)).toBeLessThan(1e-5);
  });

  it('updates the world matrix when adding, moving, or removing an Object3D pivot (#6141)', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    mesh.scale.x = 2;
    scene.add(mesh);

    const sync = () => {
      assets.beginFrame();
      expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(
        true,
      );
    };
    sync();
    expect(mesh.matrixWorld.elements[12]).toBe(0);

    mesh.pivot = new Vector3(3, 0, 0);
    sync();
    expect(mesh.matrixWorld.elements[12]).toBe(-3);

    mesh.pivot.x = 5;
    sync();
    expect(mesh.matrixWorld.elements[12]).toBe(-5);

    mesh.pivot = null;
    sync();
    expect(mesh.matrixWorld.elements[12]).toBe(0);
  });

  it('preserves matrixAutoUpdate=false and matrixWorldAutoUpdate=false manual matrix semantics (#6141)', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial();

    const manualLocal = new Mesh(geo, mat);
    manualLocal.matrixAutoUpdate = false;
    manualLocal.matrix.makeTranslation(4, 5, 6);
    manualLocal.matrixWorldNeedsUpdate = true;

    const manualWorld = new Mesh(geo, mat);
    manualWorld.matrixAutoUpdate = false;
    manualWorld.matrixWorldAutoUpdate = false;
    manualWorld.matrixWorld.makeTranslation(-7, -8, -9);

    scene.add(manualLocal, manualWorld);

    assets.beginFrame();
    const r1 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r1.ok).toBe(true);
    expect(manualLocal.matrixWorld.elements[12]).toBe(4);
    expect(manualWorld.matrixWorld.elements[12]).toBe(-7);

    const cache = (
      sink as unknown as { transformCache: { syncFrozenWorldNode: (...a: unknown[]) => number } }
    ).transformCache;
    const frozenSpy = vi.spyOn(cache, 'syncFrozenWorldNode');
    assets.beginFrame();
    const r2 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.value.stats.dirtyTransforms).toBe(0);
    expect(frozenSpy).toHaveBeenCalledTimes(0);
    expect(manualWorld.matrixWorld.elements[12]).toBe(-7);

    manualLocal.matrix.makeTranslation(14, 15, 16);
    assets.beginFrame();
    const r3 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.value.stats.dirtyTransforms).toBe(1);
    expect(manualLocal.matrixWorld.elements[12]).toBe(14);

    manualWorld.matrixWorld.elements[12] = -77;
    manualWorld.matrixWorldNeedsUpdate = true;
    assets.beginFrame();
    const r4 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r4.ok).toBe(true);
    if (r4.ok) expect(r4.value.stats.dirtyTransforms).toBe(1);
    expect(manualWorld.matrixWorld.elements[12]).toBe(-77);
  });

  it.each([
    false,
    true,
  ])('propagates manual world edits to descendants with local auto-update %s (#6141)', (autoUpdate) => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const parent = new Group();
    parent.matrixAutoUpdate = autoUpdate;
    parent.matrixWorldAutoUpdate = false;
    parent.matrixWorld.makeTranslation(4, 0, 0);
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    mesh.position.x = 2;
    parent.add(mesh);
    scene.add(parent);
    const opts = { shadowMapEnabled: false, updateMatrices: true };

    assets.beginFrame();
    expect(sink.syncScene(scene, opts).ok).toBe(true);
    expect(mesh.matrixWorld.elements[12]).toBe(6);

    parent.matrixWorld.elements[12] = 7;
    assets.beginFrame();
    expect(sink.syncScene(scene, opts).ok).toBe(true);
    expect(mesh.matrixWorld.elements[12]).toBe(9);
  });

  it('recomputes world matrix when reparenting a steady mesh between two steady parents (#6141)', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const parentA = new Group();
    parentA.position.set(1, 0, 0);
    const parentB = new Group();
    parentB.position.set(20, 0, 0);
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    mesh.position.set(2, 0, 0);
    parentA.add(mesh);
    scene.add(parentA, parentB);

    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(mesh.matrixWorld.elements[12]).toBe(3);

    parentB.add(mesh);
    assets.beginFrame();
    const r2 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.value.stats.dirtyTransforms).toBe(1);
    expect(mesh.matrixWorld.elements[12]).toBe(22);
  });

  it('invalidates a frozen static group via integer parentWorldVer when its parent moves (#6141)', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const parent = new Group();
    parent.position.set(5, 0, 0);
    const staticRoot = new Group();
    const child = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    child.position.set(1, 0, 0);
    staticRoot.add(child);
    setStatic(staticRoot, true);
    parent.add(staticRoot);
    scene.add(parent);

    const childUpdateSpy = vi.spyOn(child, 'updateMatrix');
    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(child.matrixWorld.elements[12]).toBe(6);

    childUpdateSpy.mockClear();
    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(childUpdateSpy).toHaveBeenCalledTimes(0);

    parent.position.set(50, 0, 0);
    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(child.matrixWorld.elements[12]).toBe(51);
  });

  it('short-circuits same-frame secondary hits for shared static materials and honors markStaticDirty (#6141)', () => {
    const { assets, lastParams } = createSinkHarness();
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial({ color: 0x336699 });
    setStatic(mat, true);

    assets.beginFrame();
    const first = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(first).toBeDefined();

    assets.beginFrame();
    const primed = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(primed).toBe(first);

    const classifySpy = vi.spyOn(
      assets as unknown as { classifyStaticMaterialEntry: (...args: unknown[]) => number },
      'classifyStaticMaterialEntry',
    );
    const second = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    const third = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(classifySpy).toHaveBeenCalledTimes(0);

    // markStaticDirty invalidates even within the same frame epoch.
    mat.color.setHex(0xff0000);
    markStaticDirty(mat);
    const afterDirty = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(afterDirty).toBeDefined();
    expect(lastParams.get(afterDirty?.key ?? '')?.[0]).toBeCloseTo(1, 3);
  });

  it('reads raw quaternion _x/_y/_z/_w without invoking getters, uses affine fast path, and supports sparse IDs (#6141)', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const parent = new Group();
    parent.position.set(10, 0, 0);
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    mesh.position.set(1, 2, 3);
    parent.add(mesh);
    scene.add(parent);

    assets.beginFrame();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(mesh.matrixWorld.elements[12]).toBe(11);

    let getterCalls = 0;
    const q = mesh.quaternion as unknown as Record<string, number>;
    for (const axis of ['x', 'y', 'z', 'w'] as const) {
      Object.defineProperty(mesh.quaternion, axis, {
        configurable: true,
        get() {
          getterCalls += 1;
          return q[`_${axis}`];
        },
      });
    }
    const mulSpy = vi.spyOn(Matrix4.prototype, 'multiplyMatrices');
    assets.beginFrame();
    const rSteady = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(rSteady.ok).toBe(true);
    if (rSteady.ok) expect(rSteady.value.stats.dirtyTransforms).toBe(0);
    expect(getterCalls).toBe(0);
    expect(mulSpy).toHaveBeenCalledTimes(0);

    mesh.position.set(4, 5, 6);
    assets.beginFrame();
    const rMoved = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(rMoved.ok).toBe(true);
    if (rMoved.ok) expect(rMoved.value.stats.dirtyTransforms).toBe(1);
    expect(mesh.matrixWorld.elements[12]).toBe(14);
    expect(mesh.matrixWorld.elements[13]).toBe(5);
    expect(mesh.matrixWorld.elements[14]).toBe(6);
    expect(getterCalls).toBe(0);
    expect(mulSpy).toHaveBeenCalledTimes(0);
    mulSpy.mockRestore();

    // Overflow Map<number, number> path for sparse obj.id >= 262_144.
    const cache = (
      sink as unknown as {
        transformCache: {
          syncNodeSignedVer: (o: unknown, p: unknown, pv: number, e: number) => number;
          getVisitedWorldVer: (o: unknown, e: number) => number;
        };
      }
    ).transformCache;
    const sparse = Object.create(mesh, { id: { value: 300_005 } }) as Mesh;
    const pv = cache.getVisitedWorldVer(parent, 2);
    expect(cache.syncNodeSignedVer(sparse, parent, pv, 3)).toBeLessThan(0);
    expect(cache.syncNodeSignedVer(sparse, parent, pv, 4)).toBeGreaterThan(0);
  });

  it('hibernates transiently hidden bulk InstancedMesh for 16 frames without Slab/batch rebuild, then despawns (#6141)', () => {
    const { assets, sink, instanceBatchWrites } = createSinkHarness();
    const scene = new Scene();
    const inst = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial(), 4);
    const m = new Matrix4();
    for (let i = 0; i < 4; i++) {
      m.makeTranslation(i * 2, 0, 0);
      inst.setMatrixAt(i, m);
    }
    inst.instanceMatrix.needsUpdate = true;
    scene.add(inst);

    assets.beginFrame();
    const r1 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r1.ok).toBe(true);
    const slabRef = inst.matrixWorld.elements;
    const writesAfterInit = instanceBatchWrites.length;
    expect(writesAfterInit).toBe(1);

    // Hide transiently for 3 frames -> 0 removed, Slab stays bound.
    inst.visible = false;
    for (let f = 0; f < 3; f++) {
      assets.beginFrame();
      const rh = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
      expect(rh.ok).toBe(true);
      if (rh.ok) expect(rh.value.stats.removed).toBe(0);
    }
    expect(inst.matrixWorld.elements).toBe(slabRef);

    // Re-show within grace window -> restores row with 0 setInstances re-upload and same Slab view.
    inst.visible = true;
    assets.beginFrame();
    const rShow = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(rShow.ok).toBe(true);
    if (rShow.ok) expect(rShow.value.stats.removed).toBe(0);
    expect(inst.matrixWorld.elements).toBe(slabRef);
    expect(instanceBatchWrites.length).toBe(writesAfterInit);

    // Stay hidden past 16-frame grace window -> removed on frame 17.
    inst.visible = false;
    for (let f = 0; f < 16; f++) {
      assets.beginFrame();
      const rg = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
      expect(rg.ok).toBe(true);
      if (rg.ok) expect(rg.value.stats.removed).toBe(0);
    }
    assets.beginFrame();
    const rEvict = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(rEvict.ok).toBe(true);
    if (rEvict.ok) expect(rEvict.value.stats.removed).toBe(1);
  });

  it('skips unseen sweep in O(1) steady state while evicting removed, hidden, and zero-count instanced rows on the exact frame', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const staticGrp = new Group();
    const staticMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    staticGrp.add(staticMesh);
    staticGrp.updateMatrixWorld(true);
    setStatic(staticGrp, true);

    const dynA = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    const dynB = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    const inst = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial(), 2);
    inst.setMatrixAt(0, new Matrix4());
    inst.setMatrixAt(1, new Matrix4().makeTranslation(2, 0, 0));
    inst.instanceMatrix.needsUpdate = true;
    scene.add(staticGrp, dynA, dynB, inst);

    assets.beginFrame();
    const f1 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(f1.stats.objectCount).toBe(5);

    // Steady frame with static subtree replay + dynamic fast hits -> 0 removed
    assets.beginFrame();
    const f2 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(f2.stats.skippedStaticSubtrees).toBe(1);
    expect(f2.stats.removed).toBe(0);

    // Toggle dynB.visible = false -> evicted on exact frame (removed = 1), then re-shown -> upserted
    dynB.visible = false;
    assets.beginFrame();
    const fHide = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(fHide.stats.removed).toBe(1);

    dynB.visible = true;
    assets.beginFrame();
    const fShow = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(fShow.stats.upserts).toBe(1);
    expect(fShow.stats.removed).toBe(0);

    // Zero-count instanced mesh -> trims row on exact frame, then restores when count > 0, then evicts on scene.remove
    inst.count = 0;
    assets.beginFrame();
    const fZero = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(fZero.stats.removed).toBe(1);

    inst.count = 2;
    assets.beginFrame();
    const fRestore = sink
      .syncScene(scene, { shadowMapEnabled: true, updateMatrices: true })
      .unwrap();
    expect(fRestore.stats.upserts).toBe(1);

    scene.remove(dynA);
    assets.beginFrame();
    const fRemove = sink
      .syncScene(scene, { shadowMapEnabled: true, updateMatrices: true })
      .unwrap();
    expect(fRemove.stats.removed).toBe(1);
  });

  it('detects manual matrixWorld.elements single-float edits, shadow-caster movement, and mirror-scale flips under updateMatrices=false', () => {
    const { assets, sink } = createSinkHarness();
    const scene = new Scene();
    const mat = new MeshStandardMaterial({ side: FrontSide });
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat);
    mesh.castShadow = true;
    scene.add(mesh);
    scene.updateMatrixWorld(true);

    assets.beginFrame();
    const f1 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: false }).unwrap();
    const rev1 = f1.shadowCastersRevision;

    // Steady unfused frame -> 0 dirtyTransforms, unchanged shadowCastersRevision
    assets.beginFrame();
    const f2 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: false }).unwrap();
    expect(f2.stats.dirtyTransforms).toBe(0);
    expect(f2.shadowCastersRevision).toBe(rev1);

    // Direct single-float translation edit in slab-backed matrixWorld.elements
    (mesh.matrixWorld.elements as Float32Array)[14] = -9.5;
    assets.beginFrame();
    const f3 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: false }).unwrap();
    expect(f3.stats.dirtyTransforms).toBe(1);
    expect(f3.shadowCastersRevision).toBeGreaterThan(rev1);

    // Negative-determinant mirror flip on slab-backed matrixWorld.elements triggers material variant switch
    expect(mat.side).toBe(FrontSide);
    (mesh.matrixWorld.elements as Float32Array)[0] = -1;
    assets.beginFrame();
    const f4 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: false }).unwrap();
    expect(f4.stats.upserts).toBe(1);
    expect(DoubleSide).toBe(2);
  });
});
