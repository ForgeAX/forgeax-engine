import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type RenderObjectId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { BoxGeometry, Matrix4, Mesh, MeshStandardMaterial, Scene } from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';
import { setStatic } from '../direct/direct-static-contract';

function createSinkHarness() {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextTexId = 1;
  let nextObjId = 1;
  const meshRecords = new Map<string, unknown>();
  const slabWrites: Array<{ ids: number[]; mats: number[][] }> = [];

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
    ensureMaterial: vi.fn(() => ok(nextMatId++ as MaterialId)),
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
        setInstances: () => {},
        setSkinJoints: () => {},
      });
      slabWrites.push(batch);
      return ok(true);
    },
    dispose: () => {},
  };

  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink(
    { backendKind: 'rust-wgpu-native' } as never,
    renderer,
    assets,
    undefined,
    source as never,
  );
  return { assets, sink, slabWrites };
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

    assets.beginFrameEpoch();
    const r1 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r1.ok).toBe(true);
    expect(mesh.matrixWorld.elements).toBeInstanceOf(Float32Array);
    expect(mesh.matrixWorld.elements[12]).toBe(3);
    expect(mesh.matrixWorld.elements[13]).toBe(4);
    expect(mesh.matrixWorld.elements[14]).toBe(5);
    expect(slabWrites.at(-1)?.mats[0]?.[12]).toBe(3);

    // Direct escape write into matrixWorld.elements[12] with updateMatrices=false lands directly in slab!
    mesh.matrixWorld.elements[12] = 42;
    assets.beginFrameEpoch();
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

    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    const initialSlabView = meshA.matrixWorld.elements;
    expect(initialSlabView).toBeInstanceOf(Float32Array);

    // External replacement of entire Matrix4 triggers single-pointer guard rebind into slab
    const replaced = new Matrix4().makeTranslation(7, 8, 9);
    meshA.matrixWorld = replaced;
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).ok).toBe(true);
    expect(meshA.matrixWorld.elements).toBe(initialSlabView);
    expect(slabWrites.at(-1)?.mats[0]?.[12]).toBe(7);

    // Remove meshA -> Detach on Free copies values back into an independent Float32Array(16)
    scene.remove(meshA);
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(meshA.matrixWorld.elements).not.toBe(initialSlabView);
    expect(meshA.matrixWorld.elements).toBeInstanceOf(Float32Array);
    expect(meshA.matrixWorld.elements[12]).toBe(7);

    // Spawn meshB reusing the freed slot -> mutating old meshA.matrixWorld.elements cannot corrupt meshB!
    const meshB = new Mesh(geo, mat);
    meshB.position.set(-10, -20, -30);
    scene.add(meshB);
    assets.beginFrameEpoch();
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

    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(slabWrites.at(-1)?.ids.length).toBe(1);

    // Second frame on a purely static scene emits zero dynamic transform slab traffic!
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(slabWrites.at(-1)?.ids.length).toBe(0);
  });
});
