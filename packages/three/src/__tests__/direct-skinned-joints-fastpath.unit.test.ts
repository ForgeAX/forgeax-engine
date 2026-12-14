import {
  type KernelError,
  type KernelSceneSource,
  type KernelStandardSceneRenderer,
  type MaterialId,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type RenderObjectId,
  type Result,
  type SceneDeltaWriter,
  type SceneInstanceParams,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  AttachedBindMode,
  Bone,
  BoxGeometry,
  DetachedBindMode,
  Float32BufferAttribute,
  Matrix4,
  MeshStandardMaterial,
  Scene,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

interface RecordedSkinUpload {
  readonly slotOffset: number;
  readonly joints: Float32Array;
}

interface RecordedCommit {
  readonly upserts: UpsertObjectInput[];
  readonly params: SceneInstanceParams[];
}

function must<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function createSkinHarness(supportsScene4Bgl = true): {
  readonly sink: ThreeDirectSceneSink;
  readonly skinUploads: RecordedSkinUpload[];
  readonly rendererSkinUploads: RecordedSkinUpload[];
  readonly commits: RecordedCommit[];
  readonly resetFrameLog: () => void;
} {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextObjectId = 1;
  let sceneRevision = 0;
  const skinUploads: RecordedSkinUpload[] = [];
  const rendererSkinUploads: RecordedSkinUpload[] = [];
  const commits: RecordedCommit[] = [];

  const sceneSource = {
    get sceneRevision() {
      return sceneRevision;
    },
    allocateObjectId(): RenderObjectId {
      return nextObjectId++ as RenderObjectId;
    },
    releaseObjectId(_id: RenderObjectId): void {},
    updateSyncMeta(): void {},
    commitSceneDelta(cb: (writer: SceneDeltaWriter) => void): Result<void, KernelError> {
      sceneRevision += 1;
      const rec: RecordedCommit = { upserts: [], params: [] };
      const writer: SceneDeltaWriter = {
        upsertObjects(items: readonly UpsertObjectInput[]) {
          for (const it of items) rec.upserts.push({ ...it });
        },
        removeObjects() {},
        setTransforms() {},
        setInstanceParams(params: readonly SceneInstanceParams[]) {
          for (const p of params) rec.params.push({ ...p });
        },
        setSkinJoints(slotOffset: number, jointMatrices: Float32Array, jointCount?: number) {
          const count = jointCount ?? Math.floor(jointMatrices.length / 16);
          skinUploads.push({
            slotOffset,
            joints: Float32Array.from(jointMatrices.subarray(0, count * 16)),
          });
        },
      };
      cb(writer);
      commits.push(rec);
      return ok(undefined);
    },
    dispose(): void {},
  } as unknown as KernelSceneSource;

  const kernel = {
    createMesh: () => ok(nextMeshId++ as MeshId),
    updateMesh: () => ok(undefined),
    destroyMesh: () => ok(undefined),
    createMaterial: () => ok(nextMatId++ as MaterialId),
    updateMaterialParams: () => ok(undefined),
    destroyMaterial: () => ok(undefined),
    registerShaderProgram: () => ok(undefined),
  } as unknown as RenderKernelExecutionTarget;

  const meshRecords = new Map<string, Record<string, unknown>>();
  const matRecords = new Map<string, Record<string, unknown>>();
  const renderer = {
    supportsScene4Bgl,
    supportsShaderRegister: true,
    createSceneSource: () => ok(sceneSource),
    ensureMesh(input: {
      readonly key: string;
      readonly vertices: Float32Array;
      readonly indices?: Uint16Array | Uint32Array;
      readonly submeshes?: readonly Record<string, unknown>[];
      readonly boundsMin?: readonly [number, number, number];
      readonly boundsMax?: readonly [number, number, number];
    }): Result<void, KernelError> {
      if (!meshRecords.has(input.key)) {
        const indexCount = input.indices?.length ?? 0;
        const vertexCount = Math.floor(input.vertices.length / 12);
        meshRecords.set(input.key, {
          key: input.key,
          meshId: nextMeshId++ as MeshId,
          indexCount,
          vertexCount,
          isUint32Index: input.indices instanceof Uint32Array,
          boundsMin: input.boundsMin ?? [0, 0, 0],
          boundsMax: input.boundsMax ?? [0, 0, 0],
          submeshes: input.submeshes ?? [
            { firstIndex: 0, indexCount, baseVertex: 0, firstVertex: 0, vertexCount },
          ],
        });
      }
      return ok(undefined);
    },
    getMeshRecord: (key: string) => meshRecords.get(key),
    ensureMaterial(input: { readonly key: string }): Result<MaterialId, KernelError> {
      let rec = matRecords.get(input.key);
      if (rec === undefined) {
        rec = { key: input.key, materialId: nextMatId++ as MaterialId };
        matRecords.set(input.key, rec);
      }
      return ok(rec.materialId as MaterialId);
    },
    getMaterialRecord: (key: string) => matRecords.get(key),
    updateMaterialExtraParams: () => ok(undefined),
    registerCustomShader: () => ok(undefined),
    removeMesh() {},
    removeMaterial() {},
    setSkinJoints(slotOffset: number, joints: Float32Array) {
      rendererSkinUploads.push({ slotOffset, joints: Float32Array.from(joints) });
    },
  } as unknown as KernelStandardSceneRenderer;

  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink(kernel, renderer, assets, undefined, sceneSource);
  return {
    sink,
    skinUploads,
    rendererSkinUploads,
    commits,
    resetFrameLog() {
      skinUploads.length = 0;
      rendererSkinUploads.length = 0;
    },
  };
}

function createSkinnedGeometry(): BoxGeometry {
  const geo = new BoxGeometry(1, 1, 1);
  const count = geo.attributes.position?.count ?? 0;
  const skinIndex = new Uint16Array(count * 4);
  const skinWeight = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    skinWeight[i * 4] = 1;
  }
  geo.setAttribute('skinIndex', new Uint16BufferAttribute(skinIndex, 4));
  geo.setAttribute('skinWeight', new Float32BufferAttribute(skinWeight, 4));
  return geo;
}

function createBoneChain(count: number): { readonly root: Bone; readonly bones: Bone[] } {
  const bones: Bone[] = [];
  for (let i = 0; i < count; i++) {
    const b = new Bone();
    b.position.set(i === 0 ? 0 : 0.25, i === 0 ? 0 : 0.5, i === 0 ? 0 : -0.1);
    if (i > 0) bones[i - 1]?.add(b);
    bones.push(b);
  }
  return { root: must(bones[0], 'root bone'), bones };
}

function computeReferenceJoints(mesh: SkinnedMesh): Float32Array {
  const skeleton = mesh.skeleton;
  const boneCount = skeleton.bones.length;
  const boneMats = skeleton.boneMatrices;
  if (boneMats === null) return new Float32Array(0);
  const out = new Float32Array(boneCount * 16);
  const tmpBind = new Matrix4();
  const tmpBone = new Matrix4();
  for (let b = 0; b < boneCount; b++) {
    tmpBind
      .copy(mesh.bindMatrixInverse)
      .multiply(tmpBone.fromArray(boneMats, b * 16))
      .multiply(mesh.bindMatrix);
    out.set(tmpBind.elements, b * 16);
  }
  return out;
}

function expectFloatArrayClose(actual: Float32Array, expected: Float32Array, eps = 1e-5): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(Math.abs((actual[i] as number) - (expected[i] as number))).toBeLessThanOrEqual(eps);
  }
}

describe('ThreeDirectSceneSink uploadSkinnedJoints fast paths', () => {
  it('Tier 1: double-identity detached bindMatrix/bindMatrixInverse copies boneMatrices bit-exact', () => {
    const { sink, skinUploads } = createSkinHarness();
    const scene = new Scene();
    const { root, bones } = createBoneChain(4);
    const skeleton = new Skeleton(bones);
    const mesh = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    mesh.bindMode = DetachedBindMode;
    mesh.add(root);
    mesh.bind(skeleton, new Matrix4());
    mesh.position.set(12, 3, -7);
    must(bones[1], 'bone 1').rotation.set(0.4, -0.7, 0.2);
    must(bones[2], 'bone 2').position.set(0.8, -0.3, 1.1);
    scene.add(mesh);

    const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(res.ok).toBe(true);
    expect(skinUploads).toHaveLength(1);
    const upload = must(skinUploads[0], 'upload 0');
    expect(upload.slotOffset).toBe(0);
    expect(Array.from(upload.joints)).toEqual(Array.from(computeReferenceJoints(mesh)));
  });

  it('Tier 2: attached bindMode (identity bindMatrix) uses world-space joints on 4-BGL and affine bindInv oracle on fallback', () => {
    // 4-BGL world-space fast path: uploads raw boneMatrices directly (world * world^-1 cancels).
    const { sink, skinUploads } = createSkinHarness(true);
    const scene = new Scene();
    const { root, bones } = createBoneChain(6);
    const skeleton = new Skeleton(bones);
    const mesh = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    mesh.bindMode = AttachedBindMode;
    mesh.add(root);
    mesh.bind(skeleton);
    mesh.position.set(50, 0.05, 5);
    mesh.rotation.set(0.15, 1.23, -0.35);
    mesh.scale.set(1.1, 0.95, 1.05);
    must(bones[0], 'bone 0').rotation.set(0.2, 0.5, -0.1);
    must(bones[2], 'bone 2').rotation.set(-0.6, 0.3, 0.8);
    must(bones[4], 'bone 4').scale.set(1.2, 0.8, 1.0);
    scene.add(mesh);

    const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(res.ok).toBe(true);
    expect(skinUploads).toHaveLength(1);
    const upload = must(skinUploads[0], 'upload 0');
    const rawBones = must(skeleton.boneMatrices, 'boneMatrices');
    expectFloatArrayClose(upload.joints, rawBones.subarray(0, 6 * 16), 1e-5);

    // Fallback (non-4-BGL) exercises writeAffineBindInvJoints and matches oracle bit-for-bit.
    const fb = createSkinHarness(false);
    expect(fb.sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(
      true,
    );
    expectFloatArrayClose(
      must(fb.rendererSkinUploads[0], 'fb upload 0').joints,
      computeReferenceJoints(mesh),
      1e-5,
    );
  });

  it('Tier 2 fallback: handles non-affine projective bone matrix accurately inside affine bindInv path', () => {
    const { sink, rendererSkinUploads } = createSkinHarness(false);
    const scene = new Scene();
    const { root, bones } = createBoneChain(2);
    const skeleton = new Skeleton(bones);
    const origUpdate = skeleton.update.bind(skeleton);
    skeleton.update = () => {
      origUpdate();
      const bm = must(skeleton.boneMatrices, 'boneMatrices');
      // Inject a projective bottom row on bone 1 to force per-bone mat4.multiply fallback
      bm[16 + 3] = 0.05;
      bm[16 + 7] = -0.02;
      bm[16 + 11] = 0.03;
      bm[16 + 15] = 1.25;
    };
    const mesh = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    mesh.bindMode = AttachedBindMode;
    mesh.add(root);
    mesh.bind(skeleton);
    mesh.position.set(-10, 4, 8);
    mesh.rotation.y = 0.9;
    scene.add(mesh);

    const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(res.ok).toBe(true);
    expect(rendererSkinUploads).toHaveLength(1);
    const upload = must(rendererSkinUploads[0], 'upload 0');
    expectFloatArrayClose(upload.joints, computeReferenceJoints(mesh), 1e-5);
  });

  it('Tier 3: non-identity bindMatrix & projective bindMatrixInverse match reference oracle', () => {
    const { sink, skinUploads } = createSkinHarness();
    const scene = new Scene();
    const { root, bones } = createBoneChain(3);
    const skeleton = new Skeleton(bones);
    const customBind = new Matrix4().makeRotationX(0.45).setPosition(1.5, -2.0, 0.75);
    const mesh = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    mesh.bindMode = DetachedBindMode;
    mesh.add(root);
    mesh.bind(skeleton, customBind);
    must(bones[1], 'bone 1').rotation.z = 0.7;
    scene.add(mesh);

    const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(res.ok).toBe(true);
    expect(skinUploads).toHaveLength(1);
    const upload = must(skinUploads[0], 'upload 0');
    expectFloatArrayClose(upload.joints, computeReferenceJoints(mesh), 1e-5);
  });

  it('Tier 0: shared Skeleton with identical bind matrices updates and uploads once, reusing skinSlot', () => {
    const { sink, skinUploads, commits } = createSkinHarness();
    const scene = new Scene();
    const { root, bones } = createBoneChain(4);
    const skeleton = new Skeleton(bones);
    const updateSpy = vi.spyOn(skeleton, 'update');

    const mat = new MeshStandardMaterial();
    const meshA = new SkinnedMesh(createSkinnedGeometry(), mat);
    const meshB = new SkinnedMesh(createSkinnedGeometry(), mat);
    meshA.bindMode = AttachedBindMode;
    meshB.bindMode = AttachedBindMode;
    meshA.position.set(10, 2, -4);
    meshB.position.set(10, 2, -4);
    meshA.castShadow = true;
    meshB.castShadow = true;
    meshA.add(root);
    meshA.bind(skeleton);
    meshB.bind(skeleton);
    must(bones[2], 'bone 2').rotation.y = 0.8;
    scene.add(meshA, meshB);

    const res = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.skinnedObjectCount).toBe(2);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(skinUploads).toHaveLength(1);
    expect(commits[0]?.upserts).toHaveLength(2);
    expect(commits[0]?.upserts[0]?.skinSlot).toBe(1);
    expect(commits[0]?.upserts[1]?.skinSlot).toBe(1);
    const upload = must(skinUploads[0], 'upload 0');
    expectFloatArrayClose(upload.joints, computeReferenceJoints(meshA), 1e-5);
  });

  it('Tier 0: shared Skeleton with distinct non-identity bind matrices deduplicates skeleton.update() but allocates distinct skinSlots', () => {
    const { sink, skinUploads, commits } = createSkinHarness();
    const scene = new Scene();
    const { root, bones } = createBoneChain(3);
    const skeleton = new Skeleton(bones);
    const updateSpy = vi.spyOn(skeleton, 'update');

    const mat = new MeshStandardMaterial();
    const meshA = new SkinnedMesh(createSkinnedGeometry(), mat);
    const meshB = new SkinnedMesh(createSkinnedGeometry(), mat);
    meshA.bindMode = AttachedBindMode;
    meshB.bindMode = AttachedBindMode;
    meshA.position.set(5, 0, 0);
    meshB.position.set(-15, 3, 7);
    meshA.add(root);
    meshA.bind(skeleton, new Matrix4().makeTranslation(1, 0, 0));
    meshB.bind(skeleton, new Matrix4().makeTranslation(2, 0, 0));
    must(bones[1], 'bone 1').rotation.x = 0.5;
    scene.add(meshA, meshB);

    const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(res.ok).toBe(true);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(skinUploads).toHaveLength(1);
    const bulkUpload = must(skinUploads[0], 'joint palette').joints;
    expect(commits[0]?.upserts[0]?.skinSlot).toBe(1);
    expect(commits[0]?.upserts[1]?.skinSlot).toBe(4);
    expectFloatArrayClose(bulkUpload.subarray(0, 3 * 16), computeReferenceJoints(meshA), 1e-5);
    expectFloatArrayClose(bulkUpload.subarray(3 * 16), computeReferenceJoints(meshB), 1e-5);
  });

  it('Cross-frame invalidation: clears per-frame caches so updated bone pose uploads fresh on next frame', () => {
    const { sink, skinUploads, resetFrameLog } = createSkinHarness();
    const scene = new Scene();
    const { root, bones } = createBoneChain(3);
    const skeleton = new Skeleton(bones);
    const updateSpy = vi.spyOn(skeleton, 'update');

    const mat = new MeshStandardMaterial();
    const meshA = new SkinnedMesh(createSkinnedGeometry(), mat);
    const meshB = new SkinnedMesh(createSkinnedGeometry(), mat);
    meshA.position.set(2, 1, 0);
    meshB.position.set(2, 1, 0);
    meshA.add(root);
    meshA.bind(skeleton);
    meshB.bind(skeleton);
    scene.add(meshA, meshB);

    const r1 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r1.ok).toBe(true);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(skinUploads).toHaveLength(1);
    const frame1Joints = Float32Array.from(must(skinUploads[0], 'frame 1 upload').joints);

    // Mutate bone pose on frame 2
    resetFrameLog();
    must(bones[1], 'bone 1').rotation.set(0.9, -0.4, 0.3);
    must(bones[2], 'bone 2').position.set(1.5, 0.2, -0.8);
    const r2 = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(r2.ok).toBe(true);
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(skinUploads).toHaveLength(1);
    const frame2Joints = must(skinUploads[0], 'frame 2 upload').joints;
    expectFloatArrayClose(frame2Joints, computeReferenceJoints(meshA), 1e-5);
    expect(Array.from(frame2Joints)).not.toEqual(Array.from(frame1Joints));
  });

  it('Buffer growth (>256 bones): preserves cached skinSlot and uploaded joint matrices safely', () => {
    const { sink, skinUploads, commits } = createSkinHarness();
    const scene = new Scene();
    const { root: rootSmall, bones: bonesSmall } = createBoneChain(4);
    const skelSmall = new Skeleton(bonesSmall);
    const { root: rootBig, bones: bonesBig } = createBoneChain(270);
    const skelBig = new Skeleton(bonesBig);

    const mat = new MeshStandardMaterial();
    const smallA = new SkinnedMesh(createSkinnedGeometry(), mat);
    const big = new SkinnedMesh(createSkinnedGeometry(), mat);
    const smallB = new SkinnedMesh(createSkinnedGeometry(), mat);
    smallA.position.set(1, 2, 3);
    smallB.position.set(1, 2, 3);
    big.position.set(-4, 0, 2);
    smallA.add(rootSmall);
    smallA.bind(skelSmall);
    smallB.bind(skelSmall);
    big.add(rootBig);
    big.bind(skelBig);
    scene.add(smallA, big, smallB);

    const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(res.ok).toBe(true);
    expect(skinUploads).toHaveLength(1);
    const bulkUpload = must(skinUploads[0], 'joint palette').joints;
    expect(commits[0]?.upserts).toHaveLength(3);
    expect(commits[0]?.upserts[0]?.skinSlot).toBe(1);
    expect(commits[0]?.upserts[1]?.skinSlot).toBe(5);
    expect(commits[0]?.upserts[2]?.skinSlot).toBe(1);
    expectFloatArrayClose(
      bulkUpload.subarray(0, 4 * 16),
      must(skelSmall.boneMatrices, 'small skeleton matrices'),
      1e-5,
    );
    expectFloatArrayClose(
      bulkUpload.subarray(4 * 16),
      must(skelBig.boneMatrices, 'large skeleton matrices'),
      1e-5,
    );
  });

  it('Steady-state 4-BGL SkinnedMesh skips redundant renderer.setSkinJoints and per-frame publishParams', () => {
    const { sink, skinUploads, rendererSkinUploads, commits, resetFrameLog } =
      createSkinHarness(true);
    const scene = new Scene();
    const { root, bones } = createBoneChain(3);
    const skeleton = new Skeleton(bones);
    const mesh = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    mesh.receiveShadow = true;
    mesh.add(root);
    mesh.bind(skeleton);
    scene.add(mesh);

    const r1 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(r1.ok).toBe(true);
    expect(rendererSkinUploads).toHaveLength(0);
    expect(skinUploads).toHaveLength(1);
    expect(commits[0]?.params).toHaveLength(1);
    expect(commits[0]?.params[0]?.objectParamZ).toBeUndefined();

    resetFrameLog();
    must(bones[1], 'bone 1').rotation.y = 0.35;
    const r2 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(r2.ok).toBe(true);
    expect(rendererSkinUploads).toHaveLength(0);
    expect(skinUploads).toHaveLength(1);
    expect(commits[1]?.params).toHaveLength(0);

    // Toggling receiveShadow must republish updated paramZ (0 -> -1 for world-space skinning)
    resetFrameLog();
    mesh.receiveShadow = false;
    const r3 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(r3.ok).toBe(true);
    expect(commits[2]?.params).toHaveLength(1);
    expect(commits[2]?.params[0]?.objectParamZ).toBe(-1);
  });

  it('Non-4-BGL fallback still forwards per-skeleton joints to renderer.setSkinJoints', () => {
    const { sink, skinUploads, rendererSkinUploads } = createSkinHarness(false);
    const scene = new Scene();
    const { root, bones } = createBoneChain(3);
    const skeleton = new Skeleton(bones);
    const mesh = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    mesh.add(root);
    mesh.bind(skeleton);
    scene.add(mesh);

    const res = sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true });
    expect(res.ok).toBe(true);
    expect(skinUploads).toHaveLength(0);
    expect(rendererSkinUploads).toHaveLength(1);
    expectFloatArrayClose(
      must(rendererSkinUploads[0], 'fallback upload').joints,
      computeReferenceJoints(mesh),
      1e-5,
    );
  });

  it('Steady single-material SkinnedMesh fast path updates moved transforms and preserves exact skinnedObjectCount on skinSlot shift', () => {
    const { sink, commits, resetFrameLog } = createSkinHarness(true);
    const scene = new Scene();
    const { root: rootA, bones: bonesA } = createBoneChain(3);
    const skelA = new Skeleton(bonesA);
    const meshA = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    meshA.add(rootA);
    meshA.bind(skelA);
    meshA.position.set(1, 0, 0);
    scene.add(meshA);

    // Frame 1: initial row creation
    const r1 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.value.skinnedObjectCount).toBe(1);
    expect(commits[0]?.upserts).toHaveLength(1);

    // Frame 2: steady fast path with moved mesh (no upsert, transform updated cleanly)
    resetFrameLog();
    meshA.position.set(4, 2, -1);
    const r2 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.value.skinnedObjectCount).toBe(1);
    expect(commits[1]?.upserts).toHaveLength(0);
    expect(commits[1]?.params).toHaveLength(0);

    // Frame 3: prepend a new SkinnedMesh so meshA's skinSlot shifts (1 -> 4); bailout must keep skinnedObjectCount exact
    resetFrameLog();
    const { root: rootB, bones: bonesB } = createBoneChain(3);
    const skelB = new Skeleton(bonesB);
    const meshB = new SkinnedMesh(createSkinnedGeometry(), new MeshStandardMaterial());
    meshB.add(rootB);
    meshB.bind(skelB);
    scene.children.unshift(meshB);
    meshB.parent = scene;
    const r3 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.value.skinnedObjectCount).toBe(2);
    expect(commits[2]?.upserts.some((u) => u.skinSlot === 4)).toBe(true);
  });
});
