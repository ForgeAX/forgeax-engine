import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type RenderObjectId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  BoxGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Scene,
} from 'three/src/Three.Core.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge';
import {
  configureStaticAuditTestHooks,
  markStaticDirty,
  setStatic,
  setStaticAuditMode,
} from '../scene/static-contract';
import { ThinThreeSceneSync } from '../scene/thin-scene-sync';

function createHarness() {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextTexId = 1;
  let nextObjId = 1;
  const meshRecords = new Map<string, unknown>();
  const upsertsPerFrame: number[] = [];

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
      let upserts = 0;
      cb({
        upsertObjects: (rows: unknown[]) => {
          upserts += rows.length;
        },
        removeObjects: () => {},
        setTransforms: () => {},
        setTransformSlab: () => {},
        setInstanceParams: () => {},
        setInstances: () => {},
        setSkinJoints: () => {},
      });
      upsertsPerFrame.push(upserts);
      return ok(true);
    },
    dispose: () => {},
  };

  const assets = new ThinThreeAssetBridge(renderer);
  const sink = new ThinThreeSceneSync(source as never, assets);
  return {
    assets,
    sink,
    upsertsPerFrame,
    sync(scene: Scene) {
      assets.beginFrame();
      const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
      if (!res.ok) throw res.error;
      return res.value;
    },
  };
}

describe('setStatic / markStaticDirty / setStaticAuditMode contract', () => {
  afterEach(() => {
    setStaticAuditMode('off');
    configureStaticAuditTestHooks();
  });

  it('skips frozen static subtrees & InstancedMesh in O(1), refreshes on markStaticDirty, and never mutates userData', () => {
    const h = createHarness();
    const scene = new Scene();
    const group = new Group();
    group.userData.tag = 'retained';
    const child = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    const inst = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial(), 2);
    inst.setMatrixAt(0, new Matrix4().makeTranslation(-1, 0, 0));
    inst.setMatrixAt(1, new Matrix4().makeTranslation(1, 0, 0));
    group.add(child, inst);
    scene.add(group);
    setStatic(group);
    expect(Object.keys(group.userData)).toEqual(['tag']);

    setStaticAuditMode('strict');
    const f1 = h.sync(scene);
    expect(f1.stats.upserts).toBe(2);

    const f2 = h.sync(scene);
    expect(f2.stats.upserts).toBe(0);
    expect(f2.stats.skippedStaticSubtrees).toBe(1);

    // Strict audit catches silent descendant transform mutation without markStaticDirty.
    child.position.set(5, 0, 0);
    expect(() => h.sync(scene)).toThrow(/mutated transform/);

    markStaticDirty(group);
    expect(() => h.sync(scene)).not.toThrow();

    // Sample audit reports via hook without throwing.
    const violations: string[] = [];
    setStaticAuditMode('sample');
    configureStaticAuditTestHooks({ sampleBudget: 4, onViolation: (d) => violations.push(d) });
    child.visible = false;
    expect(() => h.sync(scene)).not.toThrow();
    expect(violations).toHaveLength(1);
  });
});
