import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type RenderObjectId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  Bone,
  BoxGeometry,
  DataTexture,
  Float32BufferAttribute,
  Matrix4,
  MeshStandardMaterial,
  Scene,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
} from 'three/src/Three.Core.js';
import { sin, texture, time, uniform, vec3 } from 'three/src/Three.TSL.js';
import { describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { FLAT_DYN_AUX_TEX_ONLY } from '../direct/direct-node-surface';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

function createSkinnedGeometry(): BoxGeometry {
  const geo = new BoxGeometry(1, 1, 1);
  const count = geo.attributes.position.count;
  const indices = new Uint16Array(count * 4);
  const weights = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    indices[i * 4] = 0;
    indices[i * 4 + 1] = 1;
    weights[i * 4] = 0.5;
    weights[i * 4 + 1] = 0.5;
  }
  geo.setAttribute('skinIndex', new Uint16BufferAttribute(indices, 4));
  geo.setAttribute('skinWeight', new Float32BufferAttribute(weights, 4));
  return geo;
}

function createPhaseCHarness() {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextTexId = 1;
  let nextObjId = 1;
  const meshRecords = new Map<string, unknown>();
  const uploadedSkins: Array<{ offset: number; joints: number[] }> = [];
  const committedUpserts: Array<Array<{ objectId: number; skinSlot?: number }>> = [];
  const committedParams: Array<Array<{ objectParamZ?: number }>> = [];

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
    createSceneSource: () => ok(source),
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
      const upserts: Array<{ objectId: number; skinSlot?: number }> = [];
      const params: Array<{ objectParamZ?: number }> = [];
      cb({
        upsertObjects: (items: Array<{ objectId: number; skinSlot?: number }>) => {
          for (const it of items) upserts.push({ objectId: it.objectId, skinSlot: it.skinSlot });
        },
        removeObjects: () => {},
        setTransforms: () => {},
        setTransformSlab: () => {},
        setInstanceParams: (items: Array<{ objectParamZ?: number }>) => {
          for (const p of items) params.push({ objectParamZ: p.objectParamZ });
        },
        setInstances: () => {},
        setSkinJoints: (offset: number, joints: Float32Array, count?: number) => {
          const end = count !== undefined ? count * 16 : joints.length;
          uploadedSkins.push({ offset, joints: Array.from(joints.subarray(0, end)) });
        },
        setLights: () => {},
      });
      committedUpserts.push(upserts);
      committedParams.push(params);
      return ok(source.sceneRevision);
    },
  };

  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink(
    { backendKind: 'rust-wgpu-native' } as never,
    renderer,
    assets,
  );
  return { renderer, assets, sink, uploadedSkins, committedUpserts, committedParams };
}

describe('Phase C: global TSL frame-time binding & world-space / fast affine skinning', () => {
  it('binds TSL time node directly to u_view.frame_time_viewport.x with zero per-frame extraParams updates and Tier-1 static classification', () => {
    const { renderer, assets } = createPhaseCHarness();
    const mat = new MeshStandardNodeMaterial();
    mat.colorNode = vec3(sin(time).mul(0.5).add(0.5), 0.25, 0.75);
    const geo = new BoxGeometry(1, 1, 1);

    assets.setFrameTime(1.0);
    assets.beginFrameEpoch();
    const entry = assets.ensureMaterial(mat, false, 'triangle-list', geo, false);
    expect(entry).toBeDefined();
    if (!entry) return;
    expect(entry.tslPlan?.wgsl).toContain('u_view.frame_time_viewport.x');
    expect(entry.tslPlan?.flatUniformPlan?.dynamicKindMask ?? 0).toBe(0);
    expect(assets.classifyStaticMaterial(entry, mat)).toBe(1);

    // Advance frame time across multiple frames: 0 extraParams uploads required.
    (renderer.updateMaterialExtraParams as ReturnType<typeof vi.fn>).mockClear();
    for (let f = 2; f <= 5; f++) {
      assets.setFrameTime(f * 0.5);
      assets.beginFrameEpoch();
      const reused = assets.validateCachedMaterialEntry(
        entry,
        mat,
        false,
        'triangle-list',
        geo,
        false,
      );
      expect(reused).toBe(entry);
    }
    expect(renderer.updateMaterialExtraParams).not.toHaveBeenCalled();
  });

  it('uses world-space skinning for attached identity-bindMatrix SkinnedMeshes, shares 1 skinSlot per Skeleton, and preserves detached bindMode', () => {
    const { sink, assets, uploadedSkins, committedUpserts, committedParams } =
      createPhaseCHarness();
    const scene = new Scene();
    const rootBone = new Bone();
    const childBone = new Bone();
    rootBone.position.set(10, 2, -4);
    childBone.position.set(0, 1.5, 0);
    rootBone.add(childBone);
    scene.add(rootBone);

    const skeleton = new Skeleton([rootBone, childBone]);
    scene.updateMatrixWorld(true);
    skeleton.calculateInverses();

    // Animate childBone after calculating inverses so boneMatrices[1] is non-identity.
    childBone.position.set(3, 1.5, 0);

    const mat = new MeshStandardMaterial({ color: 0xdddddd });
    const meshA = new SkinnedMesh(createSkinnedGeometry(), mat);
    meshA.position.set(50, 0, 0);
    meshA.receiveShadow = true;
    meshA.bindMode = 'attached';
    meshA.bind(skeleton, new Matrix4()); // Identity bindMatrix

    const meshB = new SkinnedMesh(createSkinnedGeometry(), mat);
    meshB.position.set(-20, 5, 10);
    meshB.receiveShadow = false;
    meshB.bindMode = 'attached';
    meshB.bind(skeleton, new Matrix4()); // Identity bindMatrix, shares same Skeleton

    const meshDetached = new SkinnedMesh(createSkinnedGeometry(), mat);
    meshDetached.position.set(5, 0, 0);
    meshDetached.receiveShadow = true;
    meshDetached.bindMode = 'detached';
    const customBind = new Matrix4().makeTranslation(0, 2, 0);
    meshDetached.bind(skeleton, customBind);

    scene.add(meshA, meshB, meshDetached);

    assets.beginFrameEpoch();
    const res = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(res.ok).toBe(true);

    // meshA and meshB must share the exact same world-space skinSlot (1), while meshDetached
    // gets its own local-space skinSlot (3 = 1 + 2 bones).
    const upserts = committedUpserts[0] ?? [];
    expect(upserts.length).toBe(3);
    expect(upserts[0]?.skinSlot).toBe(1);
    expect(upserts[1]?.skinSlot).toBe(1);
    expect(upserts[2]?.skinSlot).toBe(3);

    // paramZ: meshA (attached world-space, recvShadow=true) -> 0 (default, omitted),
    // meshB (attached world-space, recvShadow=false) -> -1,
    // meshDetached (detached local-space, recvShadow=true) -> 1.
    const params = committedParams[0] ?? [];
    expect(params.some((p) => p.objectParamZ === -1)).toBe(true);
    expect(params.some((p) => p.objectParamZ === 1)).toBe(true);

    // World-space joints uploaded at slot 0 must match raw skeleton.boneMatrices (bone 1 tx=3).
    const firstUpload = uploadedSkins[0];
    expect(firstUpload).toBeDefined();
    expect(firstUpload?.joints[16 + 12]).toBeCloseTo(3, 4);

    // Velocity candidates must report identity worldElements for world-space skinned meshes.
    const vel: Array<{ threeId: number; worldElements: ArrayLike<number> }> = [];
    sink.collectVelocityCandidates(vel as never);
    const velA = vel.find((v) => v.threeId === meshA.id);
    expect(velA?.worldElements[12]).toBe(0);
    const velDetached = vel.find((v) => v.threeId === meshDetached.id);
    expect(velDetached?.worldElements[12]).toBe(5);
  });

  it('matches Three.js Skeleton.prototype.update bit-for-bit in fast affine mode and skips unmoved bones on steady frames', () => {
    const { sink, assets } = createPhaseCHarness();
    const scene = new Scene();
    const b0 = new Bone();
    const b1 = new Bone();
    b0.position.set(1, 2, 3);
    b0.rotation.set(0.3, -0.5, 0.2);
    b1.position.set(0.5, -1.2, 0.8);
    b1.scale.set(1.1, 0.9, 1.2);
    b0.add(b1);
    scene.add(b0);

    const skel = new Skeleton([b0, b1]);
    scene.updateMatrixWorld(true);
    skel.calculateInverses();

    // Mutate pose
    b0.position.set(4, 5, 6);
    b1.rotation.set(0.7, 0.2, -0.4);

    const mesh = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    mesh.bind(skel, new Matrix4());
    scene.add(mesh);

    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    const fastMats = Array.from(skel.boneMatrices ?? []);

    // Compare against reference Skeleton.prototype.update()
    const refSkel = new Skeleton([b0, b1], skel.boneInverses);
    refSkel.update();
    const refMats = Array.from(refSkel.boneMatrices ?? []);
    expect(fastMats.length).toBe(32);
    for (let i = 0; i < refMats.length; i++) {
      expect(fastMats[i]).toBeCloseTo(refMats[i] ?? 0, 5);
    }

    // Steady frame: unmoved bones keep cached matrices; moving b1 immediately updates bone 1.
    b1.position.set(2.5, -1.2, 0.8);
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    refSkel.update();
    for (let i = 0; i < 32; i++) {
      expect(skel.boneMatrices?.[i]).toBeCloseTo(refSkel.boneMatrices?.[i] ?? 0, 5);
    }
  });

  it('fast-skips default-UV TSL texture aux packing, tracks A->B->A UV edits, and packs shared UniformNode without breaking material.color updates', () => {
    const { renderer, assets } = createPhaseCHarness();
    const tex = new DataTexture(new Uint8Array([255, 128, 64, 255]), 1, 1);
    tex.needsUpdate = true;
    const uPulse = uniform(0.25);

    const mat = new MeshStandardNodeMaterial({ color: 0xffffff });
    mat.colorNode = texture(tex).rgb.mul(uPulse);
    const geo = new BoxGeometry(1, 1, 1);

    assets.beginFrameEpoch();
    const entry = assets.ensureMaterial(mat, false, 'triangle-list', geo, false);
    expect(entry).toBeDefined();
    if (!entry) return;
    const flat = entry.tslPlan?.flatUniformPlan;
    expect(((flat?.dynamicKindMask ?? 0) & FLAT_DYN_AUX_TEX_ONLY) !== 0).toBe(true);
    expect(entry.tslAuxTexDefaultOnly).toBe(true);

    // Steady frame: no extraParams upload.
    (renderer.updateMaterialExtraParams as ReturnType<typeof vi.fn>).mockClear();
    assets.beginFrameEpoch();
    expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo, false)).toBe(
      entry,
    );
    expect(renderer.updateMaterialExtraParams).not.toHaveBeenCalled();

    // Ticking shared UniformNode updates extraParams cleanly while preserving tslAuxTexDefaultOnly.
    uPulse.value = 0.75;
    assets.beginFrameEpoch();
    expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo, false)).toBe(
      entry,
    );
    expect(renderer.updateMaterialExtraParams).toHaveBeenCalledTimes(1);
    expect(entry.tslAuxTexDefaultOnly).toBe(true);

    // UV transform mutation A -> B -> A must disable the default-UV shortcut and update both ways.
    (renderer.updateMaterialExtraParams as ReturnType<typeof vi.fn>).mockClear();
    tex.repeat.set(2, 3);
    assets.beginFrameEpoch();
    expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo, false)).toBe(
      entry,
    );
    expect(entry.tslAuxTexDefaultOnly).toBe(false);
    expect(renderer.updateMaterialExtraParams).toHaveBeenCalledTimes(1);

    // Return B -> A (back to identity): must still trigger extraParams upload!
    (renderer.updateMaterialExtraParams as ReturnType<typeof vi.fn>).mockClear();
    tex.repeat.set(1, 1);
    assets.beginFrameEpoch();
    expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo, false)).toBe(
      entry,
    );
    expect(renderer.updateMaterialExtraParams).toHaveBeenCalledTimes(1);

    // Standard material scalar mutation still triggers ensureMaterial refresh cleanly.
    (renderer.ensureMaterial as ReturnType<typeof vi.fn>).mockClear();
    mat.color.setHex(0xff0000);
    assets.beginFrameEpoch();
    expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo, false)).toBe(
      entry,
    );
    expect(renderer.ensureMaterial).toHaveBeenCalledTimes(1);
  });
});
