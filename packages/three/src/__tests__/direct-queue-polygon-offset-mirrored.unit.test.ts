import {
  type KernelError,
  type KernelSceneSource,
  type KernelStandardMaterialInput,
  type KernelStandardSceneRenderer,
  type MaterialId,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type RenderObjectId,
  type Result,
  type SceneDeltaWriter,
  type SceneInstancedBatchInput,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  AdditiveBlending,
  Bone,
  BoxGeometry,
  Float32BufferAttribute,
  FrontSide,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Scene,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import {
  type DirectMaterialEntry,
  existingMaterialStructureMatches,
  extractMaterialProps,
  type ThreeMaterialLike,
} from '../direct/direct-material-packing';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

interface RecordedCommit {
  readonly upserts: UpsertObjectInput[];
  readonly batches: SceneInstancedBatchInput[];
}

function createDirectSinkHarness(options?: {
  readonly backendKind?: RenderKernelExecutionTarget['backendKind'];
  readonly supportsScene4Bgl?: boolean;
}) {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextObjectId = 1;
  let sceneRevision = 0;
  const commits: RecordedCommit[] = [];
  const materialInputsById = new Map<MaterialId, KernelStandardMaterialInput>();
  const ensuredMaterialInputs: KernelStandardMaterialInput[] = [];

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
      const rec: RecordedCommit = { upserts: [], batches: [] };
      const writer: SceneDeltaWriter = {
        upsertObjects(items: readonly UpsertObjectInput[]) {
          for (const it of items) rec.upserts.push({ ...it });
        },
        removeObjects() {},
        setTransforms() {},
        setInstanceParams() {},
        setInstances(batch: SceneInstancedBatchInput) {
          rec.batches.push({ ...batch });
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
    backendKind: options?.backendKind ?? 'webgpu',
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
    supportsScene4Bgl: options?.supportsScene4Bgl ?? true,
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
          boundsMin: input.boundsMin ?? [-1, -1, -1],
          boundsMax: input.boundsMax ?? [1, 1, 1],
          submeshes: input.submeshes ?? [
            { firstIndex: 0, indexCount, baseVertex: 0, firstVertex: 0, vertexCount },
          ],
        });
      }
      return ok(undefined);
    },
    getMeshRecord: (key: string) => meshRecords.get(key),
    ensureMaterial(input: KernelStandardMaterialInput): Result<MaterialId, KernelError> {
      ensuredMaterialInputs.push(input);
      let rec = matRecords.get(String(input.key));
      const queue =
        input.queue ??
        (input.transparent === true || input.alphaMode === 'blend' || input.additive === true
          ? 3000
          : input.alphaMode === 'mask'
            ? 2450
            : 2000);
      if (rec === undefined) {
        const materialId = nextMatId++ as MaterialId;
        rec = { key: input.key, materialId, queue };
        matRecords.set(String(input.key), rec);
      } else {
        rec.queue = queue;
      }
      const materialId = rec.materialId as MaterialId;
      materialInputsById.set(materialId, input);
      return ok(materialId);
    },
    getMaterialRecord: (key: string) => matRecords.get(key),
    updateMaterialExtraParams: () => ok(undefined),
    registerCustomShader: () => ok(undefined),
    removeMesh() {},
    removeMaterial() {},
    setSkinJoints() {},
  } as unknown as KernelStandardSceneRenderer;

  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink(kernel, renderer, assets, undefined, sceneSource);
  return {
    sink,
    assets,
    commits,
    materialInputsById,
    ensuredMaterialInputs,
    resetCommits() {
      commits.length = 0;
    },
  };
}

function makeSkinnedBox(material: MeshStandardMaterial | MeshStandardMaterial[]): SkinnedMesh {
  const geo = new BoxGeometry(1, 1, 1);
  const count = geo.attributes.position.count;
  const skinIndices = new Uint16Array(count * 4);
  const skinWeights = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    skinWeights[i * 4] = 1;
  }
  geo.setAttribute('skinIndex', new Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute('skinWeight', new Float32BufferAttribute(skinWeights, 4));
  const mesh = new SkinnedMesh(geo, material);
  const root = new Bone();
  mesh.add(root);
  mesh.bind(new Skeleton([root]));
  mesh.updateMatrixWorld(true);
  return mesh;
}

describe('Three.js direct Wave A fixes (DTL-P0-3, DTL-P0-1, V2P-P0-5)', () => {
  describe('DTL-P0-3: transparent SkinnedMesh queue preservation', () => {
    it('keeps transparent and additive SkinnedMeshes in queue >= 3000 while clamping opaque SkinnedMeshes to 2451..2490', () => {
      const harness = createDirectSinkHarness();
      const scene = new Scene();

      const opaqueMat = new MeshStandardMaterial({ color: 0x4488cc });
      const maskedMat = new MeshStandardMaterial({ color: 0x44cc88, alphaTest: 0.5 });
      const transparentMat = new MeshStandardMaterial({
        color: 0xcc4488,
        transparent: true,
        opacity: 0.5,
      });
      const additiveMat = new MeshStandardMaterial({
        color: 0xffffff,
        blending: AdditiveBlending,
      });

      const opaqueSkinned = makeSkinnedBox(opaqueMat);
      const maskedSkinned = makeSkinnedBox(maskedMat);
      const transparentSkinned = makeSkinnedBox(transparentMat);
      const additiveSkinned = makeSkinnedBox(additiveMat);

      scene.add(opaqueSkinned, maskedSkinned, transparentSkinned, additiveSkinned);
      scene.updateMatrixWorld(true);

      const out = harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      expect(out.hasTransparent).toBe(true);
      expect(out.skinnedObjectCount).toBe(4);

      const upserts = harness.commits.flatMap((c) => c.upserts);
      expect(upserts.length).toBeGreaterThanOrEqual(4);

      const byMat = (mat: MeshStandardMaterial) => {
        const entry = harness.assets.ensureMaterial(mat, true, 'triangle-list');
        expect(entry).toBeDefined();
        const latest = [...upserts].reverse().find((u) => u.materialId === entry?.materialId);
        expect(latest).toBeDefined();
        return latest;
      };

      const opaqueUpsert = byMat(opaqueMat);
      const maskedUpsert = byMat(maskedMat);
      const transparentUpsert = byMat(transparentMat);
      const additiveUpsert = byMat(additiveMat);

      expect(opaqueUpsert?.queue).toBeGreaterThanOrEqual(2451);
      expect(opaqueUpsert?.queue).toBeLessThanOrEqual(2490);
      expect(maskedUpsert?.queue).toBeGreaterThanOrEqual(2451);
      expect(maskedUpsert?.queue).toBeLessThanOrEqual(2490);

      expect(transparentUpsert?.queue).toBeGreaterThanOrEqual(3000);
      expect(additiveUpsert?.queue).toBeGreaterThanOrEqual(3000);
    });

    it('keeps a single transparent SkinnedMesh in queue >= 3000 without opaque clamping', () => {
      const harness = createDirectSinkHarness();
      const scene = new Scene();
      const transparentMat = new MeshStandardMaterial({
        color: 0x00ffff,
        transparent: true,
        opacity: 0.4,
      });
      const mesh = makeSkinnedBox(transparentMat);
      scene.add(mesh);
      scene.updateMatrixWorld(true);

      const out = harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      expect(out.hasTransparent).toBe(true);
      const upserts = harness.commits.flatMap((c) => c.upserts);
      expect(upserts).toHaveLength(1);
      expect(upserts[0]?.queue).toBe(3000);
    });
  });

  describe('DTL-P0-1: Three.js polygonOffset Reverse-Z depthBias plumbing', () => {
    it('packs Reverse-Z negated depthBias and depthBiasSlopeScale when polygonOffset is enabled and omits them when disabled', () => {
      const disabled = new MeshStandardMaterial({
        polygonOffset: false,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4,
      });
      const disabledProps = extractMaterialProps(disabled);
      expect(disabledProps.depthBias).toBeUndefined();
      expect(disabledProps.depthBiasSlopeScale).toBeUndefined();

      const zeroOffset = new MeshStandardMaterial({
        polygonOffset: true,
        polygonOffsetFactor: 0,
        polygonOffsetUnits: 0,
      });
      const zeroProps = extractMaterialProps(zeroOffset);
      expect(zeroProps.depthBias).toBeUndefined();
      expect(zeroProps.depthBiasSlopeScale).toBeUndefined();

      const decal = new MeshStandardMaterial({
        polygonOffset: true,
        polygonOffsetFactor: -1.5,
        polygonOffsetUnits: -4,
      });
      const decalProps = extractMaterialProps(decal);
      expect(decalProps.depthBias).toBe(4);
      expect(decalProps.depthBiasSlopeScale).toBe(1.5);

      const pushed = new MeshStandardMaterial({
        polygonOffset: true,
        polygonOffsetFactor: 2,
        polygonOffsetUnits: 2.6,
      });
      const pushedProps = extractMaterialProps(pushed);
      expect(pushedProps.depthBias).toBe(-3);
      expect(pushedProps.depthBiasSlopeScale).toBe(-2);
    });

    it('detects in-place polygonOffset mutations and forwards Reverse-Z depthBias into KernelStandardMaterialInput and fallback draws', () => {
      const harness = createDirectSinkHarness();
      const mat = new MeshStandardMaterial({
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -3,
      });
      const entry = harness.assets.ensureMaterial(mat, false, 'triangle-list');
      expect(entry).toBeDefined();
      const firstInput = harness.materialInputsById.get(entry?.materialId as MaterialId);
      expect(firstInput?.depthBias).toBe(3);
      expect(firstInput?.depthBiasSlopeScale).toBe(1);

      expect(
        existingMaterialStructureMatches(
          entry as DirectMaterialEntry,
          mat as unknown as ThreeMaterialLike,
          false,
          undefined,
        ),
      ).toBe(true);

      // Mutating polygonOffsetFactor / Units / flag in place invalidates cached raster structure.
      mat.polygonOffsetUnits = -6;
      mat.needsUpdate = true;
      expect(
        existingMaterialStructureMatches(
          entry as DirectMaterialEntry,
          mat as unknown as ThreeMaterialLike,
          false,
          undefined,
        ),
      ).toBe(false);

      harness.assets.beginFrameEpoch();
      const updated = harness.assets.ensureMaterial(mat, false, 'triangle-list');
      expect(updated).toBeDefined();
      const updatedInput = harness.materialInputsById.get(updated?.materialId as MaterialId);
      expect(updatedInput?.depthBias).toBe(6);
      expect(updatedInput?.depthBiasSlopeScale).toBe(1);

      // Disabling polygonOffset clears both depthBias fields.
      mat.polygonOffset = false;
      mat.needsUpdate = true;
      harness.assets.beginFrameEpoch();
      const cleared = harness.assets.ensureMaterial(mat, false, 'triangle-list');
      const clearedInput = harness.materialInputsById.get(cleared?.materialId as MaterialId);
      expect(clearedInput?.depthBias).toBeUndefined();
      expect(clearedInput?.depthBiasSlopeScale).toBeUndefined();

      // WebGL2 fallback draw path forwards depthBias & depthBiasSlopeScale on KernelUniformFallbackDraw.
      const fallbackHarness = createDirectSinkHarness({ supportsScene4Bgl: false });
      const scene = new Scene();
      const fbMat = new MeshStandardMaterial({
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -5,
      });
      const mesh = new Mesh(new BoxGeometry(1, 1, 1), fbMat);
      scene.add(mesh);
      scene.updateMatrixWorld(true);
      const out = fallbackHarness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      expect(out.fallbackDraws).toHaveLength(1);
      expect(out.fallbackDraws[0]?.depthBias).toBe(5);
      expect(out.fallbackDraws[0]?.depthBiasSlopeScale).toBe(2);
    });
  });

  describe('V2P-P0-5: InstancedMesh mirrored matrix reflection parity', () => {
    it('routes mirrored InstancedMesh (parent scale.x = -1) to the mirrored material variant on both per-row and native batch paths', () => {
      for (const backendKind of ['webgpu', 'rust-wgpu-native'] as const) {
        const harness = createDirectSinkHarness({ backendKind });
        const scene = new Scene();
        const geo = new BoxGeometry(1, 1, 1);
        const mat = new MeshStandardMaterial({ color: 0xdddddd, side: FrontSide });

        const singleMirrored = new Mesh(geo, mat);
        singleMirrored.scale.set(-1, 1, 1);
        const inst = new InstancedMesh(geo, mat, 2);
        inst.setMatrixAt(0, new Matrix4().makeTranslation(-2, 0, 0));
        inst.setMatrixAt(1, new Matrix4().makeTranslation(2, 0, 0));
        inst.instanceMatrix.needsUpdate = true;
        inst.scale.set(-1, 1, 1);

        scene.add(singleMirrored, inst);
        scene.updateMatrixWorld(true);

        harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
        const upserts = harness.commits.flatMap((c) => c.upserts);
        expect(upserts.length).toBeGreaterThanOrEqual(2);

        const singleMatId = upserts[0]?.materialId as MaterialId;
        const singleInput = harness.materialInputsById.get(singleMatId);
        expect(singleInput?.mirroredFrontFace).toBe(true);
        expect(singleInput?.cullMode).toBe('front');

        // Every InstancedMesh row must share the exact same mirrored material variant as single Mesh.
        for (let i = 1; i < upserts.length; i++) {
          const instMatId = upserts[i]?.materialId as MaterialId;
          expect(instMatId).toBe(singleMatId);
          const instInput = harness.materialInputsById.get(instMatId);
          expect(instInput?.mirroredFrontFace).toBe(true);
          expect(instInput?.cullMode).toBe('front');
        }

        // Flipping parent scale back to positive updates InstancedMesh to the non-mirrored material variant.
        harness.resetCommits();
        inst.scale.set(1, 1, 1);
        scene.updateMatrixWorld(true);
        harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();

        const flippedUpserts = harness.commits.flatMap((c) => c.upserts);
        expect(flippedUpserts.length).toBeGreaterThanOrEqual(1);
        for (const u of flippedUpserts) {
          const input = harness.materialInputsById.get(u.materialId);
          expect(input?.mirroredFrontFace).toBe(false);
          expect(input?.cullMode).toBe('back');
        }
      }
    });

    it('handles per-instance negative determinants, parent/instance cancellation, and mixed-parity transitions', () => {
      const harness = createDirectSinkHarness({ backendKind: 'rust-wgpu-native' });
      const scene = new Scene();
      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshStandardMaterial({ color: 0xeeeeee, side: FrontSide });
      const inst = new InstancedMesh(geo, mat, 2);

      // Frame 1: Mixed parity (instance 0 positive, instance 1 mirrored) -> per-row with distinct materials.
      inst.setMatrixAt(0, new Matrix4().makeScale(1, 1, 1));
      inst.setMatrixAt(1, new Matrix4().makeScale(-1, 1, 1));
      inst.instanceMatrix.needsUpdate = true;
      scene.add(inst);
      scene.updateMatrixWorld(true);

      harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      const frame1Upserts = harness.commits.flatMap((c) => c.upserts);
      expect(frame1Upserts).toHaveLength(2);
      const row0Input = harness.materialInputsById.get(frame1Upserts[0]?.materialId as MaterialId);
      const row1Input = harness.materialInputsById.get(frame1Upserts[1]?.materialId as MaterialId);
      expect(row0Input?.mirroredFrontFace).toBe(false);
      expect(row0Input?.cullMode).toBe('back');
      expect(row1Input?.mirroredFrontFace).toBe(true);
      expect(row1Input?.cullMode).toBe('front');

      // Frame 2: Both instances mirrored + parent mirrored -> det(-1) * det(-1) = +1 (non-mirrored batch!).
      harness.resetCommits();
      inst.setMatrixAt(0, new Matrix4().makeScale(-1, 1, 1));
      inst.setMatrixAt(1, new Matrix4().makeScale(-1, 1, 1));
      inst.instanceMatrix.needsUpdate = true;
      inst.scale.set(-1, 1, 1);
      scene.updateMatrixWorld(true);

      harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      const frame2Upserts = harness.commits.flatMap((c) => c.upserts);
      const frame2Batches = harness.commits.flatMap((c) => c.batches);
      expect(frame2Batches.some((b) => b.instanceCount === 2)).toBe(true);
      const batchRow = frame2Upserts[frame2Upserts.length - 1];
      const batchInput = harness.materialInputsById.get(batchRow?.materialId as MaterialId);
      expect(batchInput?.mirroredFrontFace).toBe(false);
      expect(batchInput?.cullMode).toBe('back');

      // Frame 3: Parent back to +1 while both instances remain -1 -> uniform mirrored batch!
      harness.resetCommits();
      inst.scale.set(1, 1, 1);
      scene.updateMatrixWorld(true);

      harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      const frame3Upserts = harness.commits.flatMap((c) => c.upserts);
      expect(frame3Upserts).toHaveLength(1);
      const mirroredBatchInput = harness.materialInputsById.get(
        frame3Upserts[0]?.materialId as MaterialId,
      );
      expect(mirroredBatchInput?.mirroredFrontFace).toBe(true);
      expect(mirroredBatchInput?.cullMode).toBe('front');
    });

    it('propagates mirrored parity on transparent mixed-to-uniform per-row transition and WebGL2 fallback draws', () => {
      // Transparent InstancedMesh stays on per-row 4-BGL path; verify mixed -> uniform updates row 1 back to normal.
      const harness = createDirectSinkHarness({ backendKind: 'webgpu' });
      const scene = new Scene();
      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshStandardMaterial({
        color: 0x33aaff,
        transparent: true,
        opacity: 0.6,
        side: FrontSide,
      });
      const inst = new InstancedMesh(geo, mat, 2);
      inst.setMatrixAt(0, new Matrix4().makeScale(1, 1, 1));
      inst.setMatrixAt(1, new Matrix4().makeScale(-1, 1, 1));
      inst.instanceMatrix.needsUpdate = true;
      scene.add(inst);
      scene.updateMatrixWorld(true);

      harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      const rowMatByObj = new Map<RenderObjectId, MaterialId>();
      for (const u of harness.commits.flatMap((c) => c.upserts)) {
        rowMatByObj.set(u.objectId, u.materialId);
      }
      expect(rowMatByObj.size).toBe(2);
      const ids = [...rowMatByObj.values()];
      expect(harness.materialInputsById.get(ids[0] as MaterialId)?.mirroredFrontFace).toBe(false);
      expect(harness.materialInputsById.get(ids[1] as MaterialId)?.mirroredFrontFace).toBe(true);

      // Flip instance 1 back to positive scale: row 1 MUST be upserted with non-mirrored material.
      harness.resetCommits();
      inst.setMatrixAt(1, new Matrix4().makeScale(1, 1, 1));
      inst.instanceMatrix.needsUpdate = true;
      scene.updateMatrixWorld(true);
      harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      for (const u of harness.commits.flatMap((c) => c.upserts)) {
        rowMatByObj.set(u.objectId, u.materialId);
      }
      for (const matId of rowMatByObj.values()) {
        expect(harness.materialInputsById.get(matId)?.mirroredFrontFace).toBe(false);
      }

      // Fallback WebGL2 path with mixed parity sets cullMode & mirroredFrontFace per instance draw.
      const fbHarness = createDirectSinkHarness({ supportsScene4Bgl: false });
      const fbScene = new Scene();
      const fbInst = new InstancedMesh(geo, new MeshStandardMaterial({ side: FrontSide }), 2);
      fbInst.setMatrixAt(0, new Matrix4().makeScale(1, 1, 1));
      fbInst.setMatrixAt(1, new Matrix4().makeScale(-1, 1, 1));
      fbInst.instanceMatrix.needsUpdate = true;
      fbScene.add(fbInst);
      fbScene.updateMatrixWorld(true);
      const fbOut = fbHarness.sink.syncScene(fbScene, { shadowMapEnabled: false }).unwrap();
      expect(fbOut.fallbackDraws).toHaveLength(2);
      expect(fbOut.fallbackDraws[0]?.cullMode).toBe('back');
      expect(fbOut.fallbackDraws[0]?.mirroredFrontFace).toBeUndefined();
      expect(fbOut.fallbackDraws[1]?.cullMode).toBe('front');
      expect(fbOut.fallbackDraws[1]?.mirroredFrontFace).toBe(true);
    });

    it('routes mirrored and mixed-parity multi-group InstancedMesh submeshes to matching material variants', () => {
      const harness = createDirectSinkHarness({ backendKind: 'rust-wgpu-native' });
      const scene = new Scene();
      const geo = new BoxGeometry(1, 1, 1);
      const mats = Array.from({ length: 6 }, () => new MeshStandardMaterial({ side: FrontSide }));
      const inst = new InstancedMesh(geo, mats, 2);
      inst.setMatrixAt(0, new Matrix4().makeTranslation(-1, 0, 0));
      inst.setMatrixAt(1, new Matrix4().makeTranslation(1, 0, 0));
      inst.instanceMatrix.needsUpdate = true;
      inst.scale.set(-1, 1, 1);
      scene.add(inst);
      scene.updateMatrixWorld(true);

      // Uniform mirrored multi-group batch: 6 submesh rows, all mirrored.
      const liveRows = new Map<RenderObjectId, UpsertObjectInput>();
      harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      const batchUpserts = harness.commits.flatMap((c) => c.upserts);
      expect(batchUpserts).toHaveLength(6);
      for (const u of batchUpserts) {
        liveRows.set(u.objectId, u);
        const inp = harness.materialInputsById.get(u.materialId);
        expect(inp?.mirroredFrontFace).toBe(true);
        expect(inp?.cullMode).toBe('front');
      }

      // Mixed parity multi-group: 6 submeshes x 2 instances = 12 live rows (inst 0 mirrored via parent, inst 1 un-mirrored via double negation).
      harness.resetCommits();
      inst.setMatrixAt(1, new Matrix4().makeScale(-1, 1, 1));
      inst.instanceMatrix.needsUpdate = true;
      scene.updateMatrixWorld(true);
      harness.sink.syncScene(scene, { shadowMapEnabled: false }).unwrap();
      for (const u of harness.commits.flatMap((c) => c.upserts)) {
        liveRows.set(u.objectId, u);
      }
      expect(liveRows.size).toBe(12);
      const bySubmesh = new Map<number, { mirrored: number; normal: number }>();
      for (const row of liveRows.values()) {
        const sub = row.submeshStart ?? 0;
        const counts = bySubmesh.get(sub) ?? { mirrored: 0, normal: 0 };
        const isMirrored =
          harness.materialInputsById.get(row.materialId)?.mirroredFrontFace === true;
        if (isMirrored) counts.mirrored += 1;
        else counts.normal += 1;
        bySubmesh.set(sub, counts);
      }
      expect(bySubmesh.size).toBe(6);
      for (let g = 0; g < 6; g++) {
        expect(bySubmesh.get(g)).toEqual({ mirrored: 1, normal: 1 });
      }
    });
  });
});
