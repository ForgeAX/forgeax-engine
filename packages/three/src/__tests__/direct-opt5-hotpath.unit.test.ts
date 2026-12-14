import {
  type KernelError,
  type KernelSceneSource,
  type KernelStandardSceneRenderer,
  type MaterialId,
  type MeshId,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_RECEIVE_SHADOW,
  ok,
  type RenderKernelExecutionTarget,
  type RenderObjectId,
  type Result,
  type SceneDeltaWriter,
  type SceneInstanceParams,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BoxGeometry,
  Color,
  DataTexture,
  DoubleSide,
  FrontSide,
  Group,
  Matrix3,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
} from 'three/src/Three.Core.js';
import {
  cameraProjectionMatrix,
  cameraViewMatrix,
  materialReference,
  positionLocal,
  reference,
  texture,
  time,
  uniform,
  uniformArray,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import {
  type DirectNodeSurfacePlan,
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
} from '../direct/direct-node-surface';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';
import { DirectTransformCache } from '../direct/direct-transform-cache';

function packViaNodeFrameFallback(
  material: MeshBasicNodeMaterial | MeshStandardMaterial,
  plan: DirectNodeSurfacePlan,
  frameTime: number,
  out: Float32Array,
  camera?: PerspectiveCamera,
): boolean {
  const fallbackPlan: DirectNodeSurfacePlan = {
    ...plan,
    flatUniformPlan: undefined,
  };
  return packDirectNodeSurfaceExtraParams(material, fallbackPlan, frameTime, out, camera);
}

interface RecordedCommit {
  upserts: UpsertObjectInput[];
  removed: RenderObjectId[];
  transformIds: number[];
  transformMatrices: number[];
  params: SceneInstanceParams[];
}

function createMockSceneHarness(): {
  readonly sink: ThreeDirectSceneSink;
  readonly assets: ThreeDirectAssetCache;
  readonly commits: RecordedCommit[];
  readonly lastCommit: () => RecordedCommit;
} {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextObjectId = 1;
  let sceneRevision = 0;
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
      const rec: RecordedCommit = {
        upserts: [],
        removed: [],
        transformIds: [],
        transformMatrices: [],
        params: [],
      };
      const writer: SceneDeltaWriter = {
        upsertObjects(items: readonly UpsertObjectInput[]) {
          for (const it of items) {
            rec.upserts.push({ ...it });
          }
        },
        removeObjects(ids: readonly RenderObjectId[]) {
          rec.removed.push(...ids);
        },
        setTransforms(ids: Uint32Array, matrices: Float32Array, count: number) {
          for (let i = 0; i < count; i++) {
            rec.transformIds.push(ids[i] as number);
          }
          for (let i = 0; i < count * 16; i++) {
            rec.transformMatrices.push(matrices[i] as number);
          }
        },
        setInstanceParams(params: readonly SceneInstanceParams[]) {
          for (const p of params) {
            rec.params.push({ ...p });
          }
        },
        setSkinJoints() {},
      };
      cb(writer);
      commits.push(rec);
      return ok(undefined);
    },
    dispose(): void {},
  } as unknown as KernelSceneSource;

  const kernel = {
    createMesh(): Result<MeshId, KernelError> {
      return ok(nextMeshId++ as MeshId);
    },
    updateMesh(): Result<void, KernelError> {
      return ok(undefined);
    },
    destroyMesh(): Result<void, KernelError> {
      return ok(undefined);
    },
    createMaterial(): Result<MaterialId, KernelError> {
      return ok(nextMatId++ as MaterialId);
    },
    updateMaterialParams(): Result<void, KernelError> {
      return ok(undefined);
    },
    destroyMaterial(): Result<void, KernelError> {
      return ok(undefined);
    },
    registerShaderProgram(): Result<void, KernelError> {
      return ok(undefined);
    },
  } as unknown as RenderKernelExecutionTarget;

  const meshRecords = new Map<string, Record<string, unknown>>();
  const matRecords = new Map<string, Record<string, unknown>>();
  const renderer = {
    supportsScene4Bgl: true,
    supportsShaderRegister: true,
    createSceneSource(): Result<KernelSceneSource, KernelError> {
      return ok(sceneSource);
    },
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
    getMeshRecord(key: string) {
      return meshRecords.get(key);
    },
    ensureMaterial(input: { readonly key: string }): Result<MaterialId, KernelError> {
      let rec = matRecords.get(input.key);
      if (rec === undefined) {
        rec = {
          key: input.key,
          materialId: nextMatId++ as MaterialId,
        };
        matRecords.set(input.key, rec);
      }
      return ok(rec.materialId as MaterialId);
    },
    getMaterialRecord(key: string) {
      return matRecords.get(key);
    },
    updateMaterialExtraParams(): Result<void, KernelError> {
      return ok(undefined);
    },
    registerCustomShader(): Result<void, KernelError> {
      return ok(undefined);
    },
    removeMesh(): void {},
    removeMaterial(): void {},
  } as unknown as KernelStandardSceneRenderer;

  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink(kernel, renderer, assets, undefined, sceneSource);
  return {
    sink,
    assets,
    commits,
    lastCommit: () => commits[commits.length - 1] as RecordedCommit,
  };
}

describe('Opt5 hot-path optimizations', () => {
  describe('direct-node-surface flat uniform readers', () => {
    it('matches NodeFrame bit-for-bit across scalar/int/uint/vec/color/mat3/mat4/materialReference/time/reference', () => {
      const uFloat = uniform(0.25);
      const uInt = uniform(-7, 'int');
      const uUint = uniform(42, 'uint');
      const uVec2 = uniform(new Vector2(1.5, -2.25));
      const uVec3 = uniform(new Vector3(0.1, 0.2, 0.3));
      const uVec4 = uniform(new Vector4(0.4, 0.5, 0.6, 0.7));
      const uColor = uniform(new Color(0.8, 0.4, 0.2));
      const uMat3 = uniform(new Matrix3().set(1, 2, 3, 4, 5, 6, 7, 8, 9));
      const uMat4 = uniform(
        new Matrix4().set(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16),
      );
      const refHolder = { gain: 1.75 };
      const uObjRef = reference('gain', 'float', refHolder);
      const uMatOpacity = materialReference('opacity', 'float');

      const mat = new MeshBasicNodeMaterial();
      mat.opacity = 0.6;
      const p3 = uMat3.mul(uVec3).add(uColor);
      const p4 = uMat4.mul(uVec4);
      const scalarMix = uFloat
        .add(uInt.toFloat())
        .add(uUint.toFloat())
        .add(uVec2.x)
        .add(uVec2.y)
        .add(uObjRef)
        .add(uMatOpacity)
        .add(time);
      mat.colorNode = vec4(p3.add(p4.xyz).add(scalarMix), 1.0);

      const plan = prepareDirectNodeSurface(mat, false);
      expect(plan).toBeDefined();
      if (plan === undefined) return;
      expect(plan.flatUniformPlan).toBeDefined();
      expect(plan.flatUniformPlan?.updateNodes.length).toBe(0);
      expect((plan.flatUniformPlan?.readers.length ?? 0) > 0).toBe(true);

      const flatOut = new Float32Array(plan.extraVec4Count * 4);
      const refOut = new Float32Array(plan.extraVec4Count * 4);

      expect(packDirectNodeSurfaceExtraParams(mat, plan, 1.25, flatOut)).toBe(true);
      expect(packViaNodeFrameFallback(mat, plan, 1.25, refOut)).toBe(true);
      expect(new Uint32Array(flatOut.buffer)).toEqual(new Uint32Array(refOut.buffer));

      // Steady frame with no mutations returns false (even with negative int / NaN bit-pattern).
      expect(packDirectNodeSurfaceExtraParams(mat, plan, 1.25, flatOut)).toBe(false);

      // Mutate every single uniform type and verify bit-exact parity.
      uFloat.value = 3.5;
      uInt.value = 123456;
      uUint.value = 0x8000_0005;
      uVec2.value.set(-9.5, 4.125);
      uVec3.value.set(2.0, -3.0, 4.0);
      uVec4.value.set(0.9, 0.8, 0.7, 0.6);
      uColor.value.setRGB(0.15, 0.25, 0.95);
      uMat3.value.set(9, 8, 7, 6, 5, 4, 3, 2, 1);
      uMat4.value.makeTranslation(11, -22, 33);
      refHolder.gain = 4.25;
      mat.opacity = 0.25;

      expect(packDirectNodeSurfaceExtraParams(mat, plan, 2.5, flatOut)).toBe(true);
      expect(packViaNodeFrameFallback(mat, plan, 2.5, refOut)).toBe(true);
      expect(new Uint32Array(flatOut.buffer)).toEqual(new Uint32Array(refOut.buffer));

      // Second pack after mutation is steady again.
      expect(packDirectNodeSurfaceExtraParams(mat, plan, 2.5, flatOut)).toBe(false);
    });

    it('handles texture UV matrix, camera matrices, hybrid custom onUpdate, and uniformArray fallback', () => {
      // 1. Textured material with animated UV transform + cameraViewMatrix/cameraProjectionMatrix -> 0 NodeFrame updates!
      const tex = new DataTexture(
        new Uint8Array([255, 0, 0, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType,
      );
      tex.repeat.set(2, 3);
      tex.offset.set(0.25, 0.5);
      const texNode = texture(tex);
      texNode.setUpdateMatrix(true);
      const matTexCam = new MeshBasicNodeMaterial();
      matTexCam.colorNode = texNode
        .mul(cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(positionLocal, 1.0))))
        .add(vec4(0.1, 0.2, 0.3, 1.0));
      const texPlan = prepareDirectNodeSurface(matTexCam, false);
      expect(texPlan).toBeDefined();
      if (texPlan !== undefined) {
        expect(texPlan.flatUniformPlan).toBeDefined();
        expect(texPlan.flatUniformPlan?.updateNodes.length).toBe(0);
        const cam = new PerspectiveCamera(60, 1.5, 0.1, 100);
        cam.position.set(1, 2, 3);
        cam.updateMatrixWorld();
        cam.updateProjectionMatrix();
        const flatOut = new Float32Array(texPlan.extraVec4Count * 4);
        const refOut = new Float32Array(texPlan.extraVec4Count * 4);
        expect(packDirectNodeSurfaceExtraParams(matTexCam, texPlan, 0, flatOut, cam)).toBe(true);
        expect(packViaNodeFrameFallback(matTexCam, texPlan, 0, refOut, cam)).toBe(true);
        expect(new Uint32Array(flatOut.buffer)).toEqual(new Uint32Array(refOut.buffer));
        expect(packDirectNodeSurfaceExtraParams(matTexCam, texPlan, 0, flatOut, cam)).toBe(false);

        // Mutate texture UV offset & camera pose -> both detected bit-exact.
        tex.offset.set(0.75, 0.125);
        cam.position.set(-4, 5, 6);
        cam.updateMatrixWorld();
        expect(packDirectNodeSurfaceExtraParams(matTexCam, texPlan, 0, flatOut, cam)).toBe(true);
        expect(packViaNodeFrameFallback(matTexCam, texPlan, 0, refOut, cam)).toBe(true);
        expect(new Uint32Array(flatOut.buffer)).toEqual(new Uint32Array(refOut.buffer));
      }

      // 2. Hybrid mode: custom onRenderUpdate stays in flatUniformPlan.updateNodes while packing stays flat!
      let calls = 0;
      const customUni = uniform(1.0).onRenderUpdate(() => {
        calls += 1;
        return calls * 0.5;
      });
      const matCustom = new MeshBasicNodeMaterial();
      matCustom.colorNode = vec4(customUni, 0.0, 0.0, 1.0);
      const customPlan = prepareDirectNodeSurface(matCustom, false);
      expect(customPlan).toBeDefined();
      expect(customPlan?.flatUniformPlan).toBeDefined();
      expect((customPlan?.flatUniformPlan?.updateNodes.length ?? 0) > 0).toBe(true);
      if (customPlan !== undefined) {
        const out = new Float32Array(customPlan.extraVec4Count * 4);
        expect(packDirectNodeSurfaceExtraParams(matCustom, customPlan, 0, out)).toBe(true);
        expect(calls).toBeGreaterThan(0);
        const before = calls;
        expect(packDirectNodeSurfaceExtraParams(matCustom, customPlan, 0.1, out)).toBe(true);
        expect(calls).toBeGreaterThan(before);
      }

      // 3. UniformArray keeps its UniformArrayNode update active (via fallback or remaining updateNodes).
      const arrVals = [new Vector4(1, 0, 0, 1), new Vector4(0, 1, 0, 1)];
      const arr = uniformArray(arrVals);
      const matArr = new MeshBasicNodeMaterial();
      matArr.colorNode = arr.element(0);
      const arrPlan = prepareDirectNodeSurface(matArr, false);
      expect(arrPlan).toBeDefined();
      if (arrPlan !== undefined) {
        const hasUniformBuf = arrPlan.uniformSources.some((s) => s.kind === 'uniform-buffer');
        if (hasUniformBuf) {
          expect(arrPlan.flatUniformPlan).toBeUndefined();
        } else {
          expect((arrPlan.flatUniformPlan?.updateNodes.length ?? 0) > 0).toBe(true);
        }
        const out = new Float32Array(arrPlan.extraVec4Count * 4);
        packDirectNodeSurfaceExtraParams(matArr, arrPlan, 0, out);
        arrVals[0]?.set(0.25, 0.5, 0.75, 1.0);
        packDirectNodeSurfaceExtraParams(matArr, arrPlan, 0.1, out);
        const backing = arr.value as Float32Array;
        expect(backing[0]).toBeCloseTo(0.25, 5);
        expect(backing[1]).toBeCloseTo(0.5, 5);
        expect(backing[2]).toBeCloseTo(0.75, 5);
      }
    });
  });

  describe('DirectTransformCache per-page manual local matrix storage', () => {
    it('tracks static manual matrices, autoUpdate transitions, and sweepUnvisited swap-remove cleanly', () => {
      const cache = new DirectTransformCache();
      const staticA = new Object3D();
      staticA.matrixAutoUpdate = false;
      staticA.matrix.makeTranslation(10, 20, 30);

      const dynamicB = new Object3D();
      dynamicB.position.set(1, 2, 3);

      const staticC = new Object3D();
      staticC.matrixAutoUpdate = false;
      staticC.matrix.makeTranslation(-5, 0, 5);

      expect(cache.syncNode(staticA, null, 0, 1)).toBe(true);
      expect(cache.syncNode(dynamicB, null, 0, 1)).toBe(true);
      expect(cache.syncNode(staticC, null, 0, 1)).toBe(true);
      expect(staticA.matrixWorld.elements[12]).toBe(10);
      expect(staticC.matrixWorld.elements[12]).toBe(-5);

      // Steady frame: no recomputation for either static or dynamic nodes.
      expect(cache.syncNode(staticA, null, 0, 2)).toBe(false);
      expect(cache.syncNode(dynamicB, null, 0, 2)).toBe(false);
      expect(cache.syncNode(staticC, null, 0, 2)).toBe(false);

      // Mutating staticA.matrix triggers recomputation immediately.
      staticA.matrix.makeTranslation(99, 20, 30);
      expect(cache.syncNode(staticA, null, 0, 3)).toBe(true);
      expect(staticA.matrixWorld.elements[12]).toBe(99);
      expect(cache.syncNode(staticA, null, 0, 4)).toBe(false);

      // Round-trip autoUpdate false -> true -> false on staticA.
      staticA.matrixAutoUpdate = true;
      staticA.position.set(4, 5, 6);
      expect(cache.syncNode(staticA, null, 0, 5)).toBe(true);
      expect(staticA.matrixWorld.elements[12]).toBe(4);
      staticA.matrixAutoUpdate = false;
      staticA.matrix.makeTranslation(7, 8, 9);
      expect(cache.syncNode(staticA, null, 0, 6)).toBe(true);
      expect(staticA.matrixWorld.elements[12]).toBe(7);

      // Keep staticC alive at epoch 20 while sweeping staticA/dynamicB (swap-remove tail staticC into slot 0).
      expect(cache.syncNode(staticC, null, 0, 20)).toBe(false);
      cache.sweepUnvisited(20, 2);
      // staticC's manual matrix must have moved cleanly with its slot.
      expect(cache.syncNode(staticC, null, 0, 21)).toBe(false);
      staticC.matrix.makeTranslation(-50, 0, 5);
      expect(cache.syncNode(staticC, null, 0, 22)).toBe(true);
      expect(staticC.matrixWorld.elements[12]).toBe(-50);
    });
  });

  describe('ThreeDirectSceneSink static fast path and explicit invalidation', () => {
    it('skips steady matrix compares for static meshes while catching direct matrix & matrixWorld edits', () => {
      const { sink, lastCommit } = createMockSceneHarness();
      const scene = new Scene();
      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshStandardMaterial({ color: 0xffffff });

      const staticMesh = new Mesh(geo, mat);
      staticMesh.matrixAutoUpdate = false;
      staticMesh.matrix.makeTranslation(3, 4, 5);

      const manualWorldMesh = new Mesh(geo, mat);
      manualWorldMesh.matrixAutoUpdate = false;
      manualWorldMesh.matrixWorldAutoUpdate = false;
      manualWorldMesh.matrixWorld.makeTranslation(10, 0, 0);

      scene.add(staticMesh, manualWorldMesh);

      const opts = { shadowMapEnabled: false, updateMatrices: true };
      expect(sink.syncScene(scene, opts).ok).toBe(true);
      expect(lastCommit().upserts.length).toBe(2);
      expect(lastCommit().transformIds.length).toBe(2);

      // Steady frame: zero upserts; Phase B dynamic slab streams both active slots to Rust
      // without JS-side 16-float comparison.
      expect(sink.syncScene(scene, opts).ok).toBe(true);
      expect(lastCommit().upserts.length).toBe(0);
      expect(lastCommit().transformIds.length).toBe(2);

      // Mutate staticMesh.matrix -> caught by DirectTransformCache + slab.
      staticMesh.matrix.makeTranslation(13, 4, 5);
      expect(sink.syncScene(scene, opts).ok).toBe(true);
      const staticId = lastCommit().transformIds[0];
      const staticIdx = lastCommit().transformIds.indexOf(staticId as number);
      expect(lastCommit().transformMatrices[staticIdx * 16 + 12]).toBe(13);

      // Direct matrixWorld edit on matrixAutoUpdate=false mesh must still sync via slab view.
      staticMesh.matrixWorld.elements[13] = 44;
      expect(sink.syncScene(scene, opts).ok).toBe(true);
      expect(lastCommit().transformMatrices[staticIdx * 16 + 13]).toBe(44);

      // Mutate manualWorldMesh.matrixWorld -> slab view directly reflects the mutation.
      manualWorldMesh.matrixWorld.makeTranslation(25, 0, 0);
      expect(sink.syncScene(scene, opts).ok).toBe(true);
      const manualIdx = lastCommit().transformIds.findIndex((id) => id !== staticId);
      expect(manualIdx).toBeGreaterThanOrEqual(0);
      expect(lastCommit().transformMatrices[manualIdx * 16 + 12]).toBe(25);
    });

    it('syncs transforms changed during a secondary camera-layer pass on the next main pass', () => {
      const { sink, lastCommit } = createMockSceneHarness();
      const scene = new Scene();
      const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
      mesh.layers.set(0);
      mesh.position.set(1, 0, 0);
      scene.add(mesh);

      // Main pass (layer 0): syncs initial position x=1.
      expect(
        sink.syncScene(scene, {
          shadowMapEnabled: false,
          cameraLayerMask: 1,
          updateMatrices: true,
        }).ok,
      ).toBe(true);
      expect(lastCommit().transformMatrices[12]).toBe(1);

      // Move mesh, then run secondary pass (layer 2, shadowMapAutoUpdate=false) that skips mesh.
      mesh.position.set(42, 0, 0);
      expect(
        sink.syncScene(scene, {
          shadowMapEnabled: false,
          shadowMapAutoUpdate: false,
          cameraLayerMask: 1 << 2,
          updateMatrices: true,
        }).ok,
      ).toBe(true);
      expect(lastCommit().upserts.length).toBe(0);

      // Next main pass (layer 0): slab carries updated position x=42!
      expect(
        sink.syncScene(scene, {
          shadowMapEnabled: false,
          cameraLayerMask: 1,
          updateMatrices: true,
        }).ok,
      ).toBe(true);
      expect(lastCommit().transformIds.length).toBe(1);
      expect(lastCommit().transformMatrices[12]).toBe(42);
    });

    it('invalidates the steady single-mesh fast path on every mutable mesh/material/group property', () => {
      const { sink, lastCommit } = createMockSceneHarness();
      const scene = new Scene();
      const group = new Group();
      const geo = new BoxGeometry(1, 1, 1);
      const geo2 = new BoxGeometry(2, 2, 2);
      const mat = new MeshStandardMaterial({ color: 0x2288ff, transparent: true, opacity: 0.5 });
      const mat2 = new MeshStandardMaterial({ color: 0xff4422 });

      // Two meshes share (geo, mat) so meshB hits the steady fast path (lastCheckedEpoch === assetEpoch).
      const meshA = new Mesh(geo, mat);
      const meshB = new Mesh(geo, mat);
      meshB.receiveShadow = true;
      meshB.position.set(5, 0, 0);
      group.add(meshA, meshB);
      scene.add(group);

      const sync = () => {
        const res = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true });
        expect(res.ok).toBe(true);
        return lastCommit();
      };

      // Frame 1 & Frame 2 steady: zero upserts.
      sync();
      const steady = sync();
      expect(steady.upserts.length).toBe(0);

      // 1. castShadow mutation on meshB
      meshB.castShadow = true;
      let c = sync();
      expect(new Set(c.upserts.map((u) => u.objectId)).size).toBe(1);
      expect(c.upserts.some((u) => (u.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0)).toBe(true);

      // 2. receiveShadow mutation on meshB (updates both objFlags and paramsZ)
      meshB.receiveShadow = false;
      c = sync();
      expect(new Set(c.upserts.map((u) => u.objectId)).size).toBe(1);
      expect(c.upserts.every((u) => (u.objFlags & OBJ_FLAG_RECEIVE_SHADOW) === 0)).toBe(true);
      expect(c.params.length).toBe(1);
      expect(c.params[0]?.objectParamZ).toBe(-1);

      // 3. frustumCulled mutation on meshB
      meshB.frustumCulled = false;
      c = sync();
      expect(new Set(c.upserts.map((u) => u.objectId)).size).toBe(1);
      expect(c.upserts.every((u) => (u.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0)).toBe(true);

      // 4. layers.mask mutation on meshB
      meshB.layers.enable(3);
      c = sync();
      expect(new Set(c.upserts.map((u) => u.objectId)).size).toBe(1);
      expect(c.upserts[0]?.layerMask).toBe(meshB.layers.mask >>> 0);

      // 5. transparent renderOrder & group.renderOrder mutation (re-buckets transparent queues)
      meshB.renderOrder = -10;
      c = sync();
      expect(c.upserts.length).toBeGreaterThan(0);
      group.renderOrder = 5;
      sync();

      // 6. material.side -> DoubleSide on transparent material triggers two-pass double-side split (2 rows -> 4 rows total)
      mat.side = DoubleSide;
      c = sync();
      expect(c.upserts.length).toBeGreaterThanOrEqual(2);
      mat.side = FrontSide;
      c = sync();
      expect(c.removed.length).toBe(2);

      // 7. mirrored scale flip on meshB invalidates cached mirrored material
      meshB.scale.set(-1, 1, 1);
      c = sync();
      expect(new Set(c.upserts.map((u) => u.objectId)).size).toBe(1);
      const flippedId = c.upserts[0]?.objectId;
      const flippedIdx = c.transformIds.indexOf(flippedId as number);
      expect(flippedIdx).toBeGreaterThanOrEqual(0);
      expect(c.transformMatrices[flippedIdx * 16]).toBe(-1);

      // 8. geometry & material swap on meshB
      meshB.geometry = geo2;
      c = sync();
      expect(new Set(c.upserts.map((u) => u.objectId)).size).toBe(1);
      meshB.material = mat2;
      c = sync();
      expect(new Set(c.upserts.map((u) => u.objectId)).size).toBe(1);
    });
  });
});
