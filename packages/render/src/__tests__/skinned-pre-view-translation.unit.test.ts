import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Skin, skinVertexPosition } from '@forgeax/engine-geometry/skinning';
import {
  type BufferId,
  type KernelAssetApi,
  type KernelSceneSource,
  KernelStableViewOrigin,
  type KernelStandardRenderObjectInput,
  type MaterialId,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type SceneDeltaWriter,
  type ShaderProgramId,
  type SkinVelBufferApi,
  shiftKernelUpsertsByTranslation,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { ChildOf, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ClusterLodController } from '@forgeax/engine-shader/feature-cluster-lod';
import {
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
} from '@forgeax/engine-shader/feature-scene-velocity';
import { VirtualShadowMapController } from '@forgeax/engine-shader/feature-vsm';
import {
  type CachedMaterialRecord,
  type CachedMeshRecord,
  KernelSceneObjects,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_VISIBLE,
  resolveClusterLodConfig,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { EcsSceneBridge } from '../bridge/ecs-scene-bridge.js';
import { extractWorldViewToKernel } from '../bridge/view-extract.js';
import { Camera, perspective } from '../components/camera.js';
import { MeshFilter, MeshRenderer } from '../components/index.js';
import { Materials } from '../index.js';
import { setActiveCamera } from '../systems/active-camera.js';
import { testAssets } from './helpers/runtime-assets.js';

const identity = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);

function rig(supportsScene4Bgl: boolean, mode: 'world' | 'affine' | 'local' = 'world') {
  const world = new World();
  const assets = testAssets(world);
  const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
  const material = assets
    .create(Materials.standard({ baseColor: [1, 1, 1, 1], skinned: true }))
    .unwrap();
  const inverseBindMatrices = identity.slice();
  inverseBindMatrices[13] = -2;
  const skeleton = assets.create({ kind: 'skeleton', jointCount: 1, inverseBindMatrices }).unwrap();
  const joint = world.spawn({ component: Transform, data: {} }).unwrap();
  const root = world
    .spawn(
      { component: Transform, data: { quat: [0, Math.SQRT1_2, 0, Math.SQRT1_2] } },
      { component: MeshFilter, data: { assetHandle: mesh } },
      { component: MeshRenderer, data: { materials: [material] } },
      {
        component: Skin,
        data: {
          skeleton,
          joints: Uint32Array.of(Number(joint)),
          ...(mode === 'affine' ? { affinePoint: true } : {}),
        },
      },
    )
    .unwrap();
  const camera = world
    .spawn(
      { component: Transform, data: {} },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 3, aspect: 16 / 9, near: 0.02, far: 1200 }),
      },
    )
    .unwrap();
  setActiveCamera(world, camera);
  let row: KernelStandardRenderObjectInput | undefined;
  let buffer = 0;
  const buffers = new Map<BufferId, Float32Array>();
  const velocity: SkinVelBufferApi = {
    createBuffer: () => ok(++buffer as BufferId),
    destroyBuffer: () => ok(undefined),
    writeBuffer(id, _offset, bytes) {
      buffers.set(id, new Float32Array(bytes.slice().buffer));
      return ok(undefined);
    },
  };
  const source = {
    namespace: 'ecs',
    supportsScene4Bgl,
    hasTransparent: false,
    skinnedObjectCount: 1,
    dispose() {},
    scopeKey: (key: number) => key,
    getObjectId: () => 1,
    getObjectByObjectId: (id: number) =>
      id === 1 && row ? { world: row.worldMatrix, offset: 0 } : undefined,
    getObjectCullMode: () => 'none',
    allocateSkinRange: () => 0,
    releaseSkinRange() {},
    setSkinPalette: () => 1,
    syncIncremental(input: { upserts?: readonly KernelStandardRenderObjectInput[] }) {
      row = input.upserts?.[0] ?? row;
      return ok({ hasTransparent: false, skinnedObjectCount: 1 });
    },
    commitSceneDelta(write: (w: SceneDeltaWriter) => void) {
      write({
        slabUpsertNodes() {},
        slabFreeSlots() {},
        slabSetLocalTrs() {},
        slabComputeSkinJoints() {},
        setInstances() {},
        upsertObjects() {},
      } as unknown as SceneDeltaWriter);
      return ok(true);
    },
  } as unknown as KernelSceneSource;
  const bridge = new EcsSceneBridge<World>(source, {
    autoSyncAssets: false,
    resolveSkin: mode === 'local' ? () => ({ skinSlot: 1, skinInLocalSpace: true }) : undefined,
  });
  const step = (x: number, y: number, z: number, origin?: KernelStableViewOrigin) => {
    // The bind vertex at the origin stays one metre in front of the camera.
    world.set(joint, Transform, { pos: [x, y + 2, z - 1] }).unwrap();
    world.set(root, Transform, { pos: [x, y, z] }).unwrap();
    world.set(camera, Transform, { pos: [x, y, z] }).unwrap();
    propagateTransforms(world);
    const before = origin?.generation;
    const view = extractWorldViewToKernel(
      world,
      { width: 800, height: 450 },
      undefined,
      origin,
    ).camera;
    if (before !== origin?.generation) bridge.resetVelocityHistory();
    bridge.sync(world, { preViewTranslation: view.preViewTranslation }).unwrap();
    const [draw] = bridge.collectVelocityDraws(
      () => ({ meshId: 1, vertexCount: 24, indexCount: 36, isUint32Index: false }),
      velocity,
      supportsScene4Bgl,
    );
    bridge.notifyFrameReceipt('ready');
    if (!row || !draw) throw new Error('missing skin draw');
    return {
      view,
      row,
      draw,
      joints: draw.currJointsBuf === undefined ? undefined : buffers.get(draw.currJointsBuf),
      prev: draw.prevJointsBuf === undefined ? undefined : buffers.get(draw.prevJointsBuf),
    };
  };
  return { step, bridge };
}

describe('world-space skin pre-view translation', () => {
  it.each([
    true,
    false,
  ])('matches color, depth and previous velocity with storage=%s', (storage) => {
    const { step, bridge } = rig(storage);
    let previous: Float32Array | undefined;
    let previousJoint: Float32Array | undefined;
    for (const [x, y, z] of [
      [10, 5, -3],
      [16345.92, 0, 0],
      [16384, 0, 0],
      [16385, 0, 0],
      [16419.27, 0, 0],
      [18648.42, 0, 0],
      [7462, 18, -17091],
      [7462.25, 18, -17091.3],
      [7462.25, 18, -17091.3],
      [16345.92, 0, 0],
      [10, 5, -3],
    ] as const) {
      const { view, row, draw, joints, prev } = step(x, y, z);
      const shift = view.preViewTranslation;
      expect(Boolean(shift)).toBe(Math.hypot(x, y, z) > 16384);
      const model = identity.slice();
      if (shift) model.set([x ? -x : 0, y ? -y : 0, z ? -z : 0], 12);
      expect(row.worldMatrix).toEqual(model);
      expect(Array.from(row.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual(
        shift ? [0, 0, 0] : [Math.fround(x), Math.fround(y), Math.fround(z)],
      );
      expect(row.frustumCulled).toBe(false);
      expect(Boolean(row.skinInLocalSpace)).toBe(Boolean(shift));
      expect(draw.currModel).toEqual(model);
      expect(draw.prevModel).toEqual(previous ?? model);
      expect(draw.currJointsBuf).toBeDefined();
      expect(draw.prevJointsBuf).toBeDefined();
      if (!joints) throw new Error('missing current joints');
      expect(joints.slice(12, 15)).toEqual(Float32Array.of(x, y, z - 1));
      expect(prev).toEqual(previousJoint ?? joints);
      // A normalized one-joint blend must place the vertex on the optical axis.
      const vp = view.viewProj;
      const clip = [0, 1, 2, 3].map((k) => {
        let value = Number(vp[12 + k]);
        for (let i = 0; i < 3; i++) {
          const translation = row.skinInLocalSpace ? Number(row.worldMatrix[12 + i]) : 0;
          value += Number(vp[4 * i + k]) * (Number(joints[12 + i]) + translation);
        }
        return value;
      });
      expect(clip[0]).toBeCloseTo(0, 2);
      expect(clip[1]).toBeCloseTo(0, 2);
      expect(clip[2]).toBeCloseTo(0.02, 4);
      expect(clip[3]).toBeCloseTo(1, 4);
      previous = model;
      previousJoint = joints;
    }
    bridge.dispose();
  });

  it('pairs the residual eye with world joints and rejects old velocity on a basis change', () => {
    const { step, bridge } = rig(true);
    const origin = new KernelStableViewOrigin();
    let previous: ReturnType<typeof step> | undefined;
    for (const x of [16383, 16385, 16384, 16385.25, 16385.25, 16641, 16640, 16318, 16385]) {
      const frame = step(x, 18, -3, origin);
      const { view, row, draw, joints, prev } = frame;
      const shift = view.preViewTranslation ?? [0, 0, 0];
      expect(Array.from(row.worldMatrix.slice(12, 15))).toEqual(shift);
      expect(Array.from(row.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([
        x + Number(shift[0]),
        18 + Number(shift[1]),
        -3 + Number(shift[2]),
      ]);
      expect(draw.currModel).toEqual(row.worldMatrix);
      const same = previous && previous.view.historyVersion === view.historyVersion;
      expect(draw.prevModel).toEqual(same ? previous?.draw.currModel : draw.currModel);
      expect(prev).toEqual(same ? previous?.joints : joints);
      if (!joints || !view.view) throw new Error('missing current skin or view');
      const eyeSpace = [0, 1, 2].map(
        (i) => Number(joints[12 + i]) + Number(shift[i]) + Number(view.view?.[12 + i]),
      );
      expect(eyeSpace).toEqual([0, 0, -1]);
      previous = frame;
    }
    bridge.dispose();
  });

  it('applies model translation once for both velocity frames and palette formats', () => {
    for (const code of [SCENE_VELOCITY_SKINNED_WGSL, SCENE_VELOCITY_SKINNED_UNIFORM_WGSL]) {
      for (const frame of ['curr', 'prev']) {
        expect(code).toContain(`vec4<f32>(${frame}Blended[3].xyz, 1.0)`);
        expect(code).toContain(`${frame}Skin = u_vel.${frame}Model * affine;`);
      }
    }
  });

  it('shifts the weighted world position once, retaining non-unit weights in both frames', () => {
    const { step, bridge } = rig(true);
    const rounded = Float32Array.from([1, 1, 13, 7], (w) => w / 22);
    for (const weights of [rounded, Float32Array.of(0.5, 0, 0, 0)]) {
      const f = Math.fround;
      const blend = (x: number) => weights.reduce((a, w) => f(a + f(w * x)), 0);
      const sum = blend(1);
      expect(sum).not.toBe(1);
      let previous: number | undefined;
      for (const x of [16384, 16385, 18648.42, 16384, 10]) {
        const { row, draw, joints, prev } = step(x, 0, 0);
        if (!joints || !prev) throw new Error('missing skin palettes');
        const origin = x > 16384 ? -f(x) : 0;
        const expected = f(blend(f(x)) + origin);
        // Evaluate the two existing shader branches for a bind vertex at zero.
        const projected = (palette: Float32Array, model: Float32Array, point = false) =>
          f(blend(Number(palette[12])) + Number(model[12]) * (point ? 1 : 1 - sum));
        expect(projected(joints, row.worldMatrix, row.skinInLocalSpace)).toBe(expected);
        // Both frames use the same mode. A nonzero previous translation still
        // needs the affine branch on the first frame back at the global origin.
        if (draw.currModel[12] || draw.prevModel[12]) expect(draw.skinInLocalSpace).toBe(true);
        const velocityX = (palette: Float32Array, model: Float32Array) =>
          projected(palette, model, draw.skinInLocalSpace);
        expect(velocityX(joints, draw.currModel)).toBe(expected);
        if (previous !== undefined) expect(velocityX(prev, draw.prevModel)).toBe(previous);
        previous = expected;
        if (sum === 0.5) {
          const vertex = new Float64Array(4);
          expect(
            skinVertexPosition(vertex, new Float32Array(3), new Uint16Array(4), weights, joints, 0),
          ).toBe(true);
          expect(vertex[3]).toBe(0.5);
          expect(Number(vertex[0]) + origin).toBe(expected);
        }
      }
    }
    bridge.dispose();
  });

  it.each([
    [true, 'affine'],
    [true, 'local'],
    [false, 'affine'],
    [false, 'local'],
  ] as const)('keeps the rotated entity transform with storage=%s for %s bindings', (storage, mode) => {
    const { step, bridge } = rig(storage, mode);
    let previous: Float32Array | undefined;
    for (const x of [16385, 16386, 10]) {
      const { row, draw } = step(x, 0, 0);
      expect(row.worldMatrix[0]).toBeCloseTo(0);
      expect(row.worldMatrix[2]).toBeCloseTo(-1);
      expect(row.worldMatrix[12]).toBe(x > 16384 ? 0 : x);
      expect(Boolean(row.skinInLocalSpace)).toBe(mode === 'local');
      expect(draw.currModel).toEqual(row.worldMatrix);
      if (previous) expect(draw.prevModel).toEqual(previous);
      previous = row.worldMatrix.slice();
      expect(draw.currJointsBuf !== undefined).toBe(mode === 'affine');
      // `Skin.affinePoint` already embeds the entity transform in the joint palette, so
      // both color (`row.skinInLocalSpace === false`) and velocity (`draw.skinInLocalSpace !== true`)
      // must take the translation-correction branch rather than left-multiplying by `currModel`.
      expect(Boolean(draw.skinInLocalSpace)).toBe(false);
    }
    bridge.dispose();
  });

  it('re-emits shadowBoundsMatrix on own and ancestor Transform edits without per-frame scanning', () => {
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const material = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], skinned: true }))
      .unwrap();
    const skeleton = assets
      .create({ kind: 'skeleton', jointCount: 1, inverseBindMatrices: identity.slice() })
      .unwrap();
    const parent = world.spawn({ component: Transform, data: { pos: [10, 0, 0] } }).unwrap();
    const joint = world
      .spawn({ component: Transform, data: {} }, { component: ChildOf, data: { parent } })
      .unwrap();
    const child = world
      .spawn(
        { component: Transform, data: {} },
        { component: ChildOf, data: { parent } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
        { component: Skin, data: { skeleton, joints: Uint32Array.of(Number(joint)) } },
      )
      .unwrap();

    const upsertsLog: (readonly KernelStandardRenderObjectInput[])[] = [];
    let latestRow: KernelStandardRenderObjectInput | undefined;
    let frameUpserts = 0;
    const source = {
      namespace: 'ecs',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 1,
      dispose() {},
      scopeKey: (key: number) => key,
      getObjectId: () => 1,
      getObjectByObjectId: () =>
        latestRow ? { world: latestRow.worldMatrix, offset: 0 } : undefined,
      getObjectCullMode: () => 'none',
      allocateSkinRange: () => 0,
      releaseSkinRange() {},
      setSkinPalette: () => 1,
      syncIncremental(input: { upserts?: readonly KernelStandardRenderObjectInput[] }) {
        const batch = input.upserts ?? [];
        upsertsLog.push(batch);
        frameUpserts += batch.length;
        if (batch[0]) latestRow = batch[0];
        return ok({ hasTransparent: false, skinnedObjectCount: 1 });
      },
      commitSceneDelta(write: (w: SceneDeltaWriter) => void) {
        write({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints() {},
          setInstances() {},
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(true);
      },
    } as unknown as KernelSceneSource;

    const bridge = new EcsSceneBridge<World>(source, { autoSyncAssets: false });
    try {
      // Frame 1: initial sync emits identity worldMatrix + parent world shadowBoundsMatrix [10, 0, 0].
      frameUpserts = 0;
      bridge.sync(world).unwrap();
      expect(frameUpserts).toBe(1);
      expect(Array.from(latestRow?.worldMatrix ?? [])).toEqual(Array.from(identity));
      expect(Array.from(latestRow?.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([10, 0, 0]);

      // Frame 2: idle frame emits zero upserts (no per-frame cache scan).
      frameUpserts = 0;
      bridge.sync(world).unwrap();
      expect(frameUpserts).toBe(0);

      // Frame 3: moving the ChildOf ancestor propagates GlobalTransform -> fresh shadowBoundsMatrix.
      frameUpserts = 0;
      world.set(parent, Transform, { pos: [45, 2, -8] }).unwrap();
      bridge.sync(world).unwrap();
      expect(frameUpserts).toBe(1);
      expect(Array.from(latestRow?.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([45, 2, -8]);

      // Frame 4: moving the skinned entity's own Transform updates shadowBoundsMatrix to [50, 2, -8].
      frameUpserts = 0;
      world.set(child, Transform, { pos: [5, 0, 0] }).unwrap();
      bridge.sync(world).unwrap();
      expect(frameUpserts).toBe(1);
      expect(Array.from(latestRow?.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([50, 2, -8]);

      // Frame 5: second idle frame after edits emits zero upserts.
      frameUpserts = 0;
      bridge.sync(world).unwrap();
      expect(frameUpserts).toBe(0);
      expect(upsertsLog.length).toBe(3);
    } finally {
      bridge.dispose();
    }
  });

  it('shifts multi-submesh shadowBoundsMatrix once without mutating shared matrices and feeds VSM culling & invalidation under non-retained PVT', () => {
    const sharedWorld = identity.slice();
    const sharedBounds = identity.slice();
    sharedBounds.set([16385, 4, -20], 12);
    const sub0: KernelStandardRenderObjectInput = {
      entityId: 101,
      meshKey: 1,
      materialKey: 1,
      worldMatrix: sharedWorld,
      shadowBoundsMatrix: sharedBounds,
      skinSlot: 1,
      skinInLocalSpace: true,
    };
    const sub1: KernelStandardRenderObjectInput = {
      entityId: 102,
      meshKey: 1,
      materialKey: 2,
      worldMatrix: sharedWorld,
      shadowBoundsMatrix: sharedBounds,
      skinSlot: 1,
      skinInLocalSpace: true,
    };
    shiftKernelUpsertsByTranslation([sub0, sub1], [-16385, -4, 20]);
    // Shared source matrices remain untouched; both submesh rows share one single-shifted copy at origin.
    expect(Array.from(sharedWorld.slice(12, 15))).toEqual([0, 0, 0]);
    expect(Array.from(sharedBounds.slice(12, 15))).toEqual([16385, 4, -20]);
    expect(sub0.worldMatrix).toBe(sub1.worldMatrix);
    expect(sub0.shadowBoundsMatrix).toBe(sub1.shadowBoundsMatrix);
    expect(Array.from(sub0.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([0, 0, 0]);

    // End-to-end: real EcsSceneBridge under non-retained PVT (x=16385, ChildOf parent) ->
    // KernelSceneObjects -> VirtualShadowMapController regularDraws & invalidation bounds near origin.
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const material = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], skinned: true }))
      .unwrap();
    const skeleton = assets
      .create({ kind: 'skeleton', jointCount: 1, inverseBindMatrices: identity.slice() })
      .unwrap();
    const parent = world.spawn({ component: Transform, data: { pos: [16385, 0, 0] } }).unwrap();
    const joint = world.spawn({ component: Transform, data: { pos: [16385, 0, 0] } }).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: ChildOf, data: { parent } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
        { component: Skin, data: { skeleton, joints: Uint32Array.of(Number(joint)) } },
      )
      .unwrap();

    const emittedBatches: (readonly KernelStandardRenderObjectInput[])[] = [];
    const source = {
      namespace: 'ecs',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 1,
      dispose() {},
      scopeKey: (key: number) => key,
      getObjectId: () => 1,
      getObjectByObjectId: () => undefined,
      getObjectCullMode: () => 'none',
      allocateSkinRange: () => 0,
      releaseSkinRange() {},
      setSkinPalette: () => 1,
      syncIncremental(input: { upserts?: readonly KernelStandardRenderObjectInput[] }) {
        emittedBatches.push(input.upserts ?? []);
        return ok({ hasTransparent: false, skinnedObjectCount: 1 });
      },
      commitSceneDelta(write: (w: SceneDeltaWriter) => void) {
        write({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints() {},
          setInstances() {},
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(true);
      },
    } as unknown as KernelSceneSource;

    const bridge = new EcsSceneBridge<World>(source, { autoSyncAssets: false });
    const objects = new KernelSceneObjects();
    let nextId = 1;
    const kernel = {
      supportsCompute: () => true,
      supportsStorageTexture: () => true,
      deviceLimits: () => ({
        maxStorageBuffersPerShaderStage: 8,
        maxStorageBufferBindingSize: 134217728,
        maxBufferSize: 268435456,
      }),
    } as unknown as RenderKernelExecutionTarget;
    const release = () => ok(undefined);
    const vsmAssets = {
      createBuffer: () => ok(nextId++ as BufferId),
      writeBuffer: release,
      destroyBuffer: release,
      destroyShaderProgram: release,
      registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    } as unknown as KernelAssetApi;
    const clusterController = new ClusterLodController(kernel, vsmAssets, () => true);
    const vsm = new VirtualShadowMapController(kernel, vsmAssets);
    try {
      // Frame 1: non-retained PVT shifts world x=16385 to origin [0, 0, 0].
      bridge.sync(world, { preViewTranslation: [-16385, 0, 0] }).unwrap();
      const row1 = emittedBatches.at(-1)?.[0];
      expect(row1).toBeDefined();
      expect(Array.from(row1?.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([0, 0, 0]);

      const meshId = 1 as MeshId;
      const materialId = 2 as MaterialId;
      const bounds = {
        boundsMin: [-0.5, -0.5, -0.5] as const,
        boundsMax: [0.5, 0.5, 0.5] as const,
      };
      objects.begin();
      const sceneRow = objects.update(
        row1 as KernelStandardRenderObjectInput,
        meshId,
        materialId,
        bounds,
        OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
        2000,
        1,
        true,
      );
      expect(
        Array.from(
          objects.dynamicShadowChanges.boxes.subarray(0, objects.dynamicShadowChanges.boxCount * 6),
        ),
      ).toEqual([-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);

      const cachedMesh: CachedMeshRecord = {
        meshId,
        skinned: true,
        vertexCount: 3,
        indexCount: 3,
        isUint32Index: false,
        vertexStrideBytes: 80,
        boundsMin: [-0.5, -0.5, -0.5],
        boundsMax: [0.5, 0.5, 0.5],
        submeshes: [
          { firstIndex: 0, indexCount: 3, baseVertex: 0, firstVertex: 0, vertexCount: 3 },
        ],
      };
      const cachedMat: CachedMaterialRecord = {
        materialId,
        input: { key: 'skin-pvt', baseColor: [1, 1, 1, 1] },
        params: new Float32Array([1, 1, 1, 1, 0, 0, 0]),
        transparent: false,
        masked: false,
        canDiscard: false,
        unlit: false,
        skinned: true,
        queue: 2000,
        baseColor: [1, 1, 1, 1],
        emissive: [0, 0, 0],
        roughness: 1,
        metallic: 0,
        baseColorTexId: undefined,
      };
      const vsmBaseInput = {
        options: { enabled: true, maxPhysicalPages: 256, maxRasterWindows: 4 },
        supportsCompute: true,
        deferredPath: true,
        isMsaa: false,
        hdrFormat: 'rgba16float' as const,
        viewWidth: 128,
        viewHeight: 128,
        camera: { position: [0, 2, 5] as const, viewProj: identity },
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [0.2, -0.9, 0.3] as const,
            color: [1, 1, 1] as const,
            intensity: 3,
            castShadow: true,
            shadowDistance: 80,
          },
        ],
        shadowLightIdx: 0,
        hasContactShadow: false,
        defaultWhiteTexture: 1 as TextureId,
        defaultMaterialSampler: 1 as SamplerId,
        rowToObjectId: [sceneRow.objectId],
        resolveObject: (id: number) => (id === sceneRow.objectId ? sceneRow : undefined),
        meshesById: new Map([[meshId, cachedMesh]]),
        materialsByKey: new Map([['skin-pvt', cachedMat]]),
        materialsById: new Map([[materialId, cachedMat]]),
        materialMetaById: new Map([
          [materialId, { shaderProgramId: 1 as ShaderProgramId, renderStateBits: 0 }],
        ]),
        clusterController,
        clusterConfig: resolveClusterLodConfig(false),
      };
      const plan = vsm.prepareFrame(vsmBaseInput);
      expect(plan).toBeDefined();
      expect(plan?.regularDraws).toHaveLength(1);
      expect(plan?.regularDraws[0]?.skinned).toBe(true);
      vsm.commitPreparedFrame();

      // Frame 2: parent moves +2 m along X -> old box [-0.5, 0.5] and new box [1.5, 2.5],
      // queued into retained VSM invalidation rects without losing regularDraw admission.
      objects.dynamicShadowChanges.reset();
      world.set(parent, Transform, { pos: [16387, 0, 0] }).unwrap();
      bridge.sync(world, { preViewTranslation: [-16385, 0, 0] }).unwrap();
      const row2 = emittedBatches.at(-1)?.[0];
      expect(Array.from(row2?.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([2, 0, 0]);
      objects.begin();
      objects.update(
        row2 as KernelStandardRenderObjectInput,
        meshId,
        materialId,
        bounds,
        OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
        2000,
        1,
        true,
      );
      const changedBoxes = Array.from(
        objects.dynamicShadowChanges.boxes.subarray(0, objects.dynamicShadowChanges.boxCount * 6),
      );
      expect(changedBoxes).toEqual([
        -0.5, -0.5, -0.5, 0.5, 0.5, 0.5, 1.5, -0.5, -0.5, 2.5, 0.5, 0.5,
      ]);
      vsm.capturePendingShadowBounds(true, [
        objects.staticShadowChanges,
        objects.dynamicShadowChanges,
      ]);
      const plan2 = vsm.prepareFrame(vsmBaseInput);
      expect(plan2).toBeDefined();
      expect(plan2?.regularDraws).toHaveLength(1);
      expect(vsm.diagnostics.invalidationReasons).toContain('bounds-update');
      expect(vsm.diagnostics.invalidRectCount).toBeGreaterThanOrEqual(2);
      vsm.discardPreparedFrame();
    } finally {
      vsm.dispose();
      clusterController.dispose();
      bridge.dispose();
    }
  });

  it.each([
    true,
    false,
  ])('keeps slab-only rigid bodies out of reemit during mixed rigid + skinned frames (rigidsFirst=%s)', (rigidsFirst) => {
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const rigidMat = assets.create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] })).unwrap();
    const skinMat = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], skinned: true }))
      .unwrap();
    const skeleton = assets
      .create({ kind: 'skeleton', jointCount: 1, inverseBindMatrices: identity.slice() })
      .unwrap();

    const spawnRigids = () =>
      Array.from({ length: 8 }, (_, idx) =>
        world
          .spawn(
            { component: Transform, data: { pos: [idx * 2, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: mesh } },
            { component: MeshRenderer, data: { materials: [rigidMat] } },
          )
          .unwrap(),
      );
    const spawnSkinned = () => {
      const parent = world.spawn({ component: Transform, data: { pos: [10, 0, 0] } }).unwrap();
      const joint = world.spawn({ component: Transform, data: { pos: [10, 0, 0] } }).unwrap();
      const child = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: ChildOf, data: { parent } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [skinMat] } },
          { component: Skin, data: { skeleton, joints: Uint32Array.of(Number(joint)) } },
        )
        .unwrap();
      return { parent, child };
    };

    const rigids = rigidsFirst ? spawnRigids() : [];
    const { parent, child } = spawnSkinned();
    if (!rigidsFirst) rigids.push(...spawnRigids());

    let frameUpserts = 0;
    let lastBatch: readonly KernelStandardRenderObjectInput[] = [];
    const source = {
      namespace: 'ecs',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 1,
      dispose() {},
      scopeKey: (key: number) => key,
      getObjectId: () => 1,
      getObjectByObjectId: () => undefined,
      getObjectCullMode: () => 'none',
      allocateSkinRange: () => 0,
      releaseSkinRange() {},
      setSkinPalette: () => 1,
      syncIncremental(input: { upserts?: readonly KernelStandardRenderObjectInput[] }) {
        lastBatch = input.upserts ?? [];
        frameUpserts += lastBatch.length;
        return ok({ hasTransparent: false, skinnedObjectCount: 1 });
      },
      commitSceneDelta(write: (w: SceneDeltaWriter) => void) {
        write({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints() {},
          setInstances() {},
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(true);
      },
    } as unknown as KernelSceneSource;

    const bridge = new EcsSceneBridge<World>(source, { autoSyncAssets: false });
    try {
      const runSync = () => {
        frameUpserts = 0;
        lastBatch = [];
        bridge.sync(world).unwrap();
        return frameUpserts;
      };
      // Frame 1: initial sync emits all 9 renderables.
      expect(runSync()).toBe(9);
      // Frame 2: idle -> 0 upserts.
      expect(runSync()).toBe(0);
      // Frame 3: moving 8 rigid bodies stays on slab-only fast path -> 0 upserts.
      for (let i = 0; i < rigids.length; i++) {
        world
          .set(rigids[i] as (typeof rigids)[number], Transform, { pos: [i * 2 + 1, 0, 0] })
          .unwrap();
      }
      expect(runSync()).toBe(0);
      // Frame 4: moving 8 rigid bodies + 1 skinned child re-emits ONLY the skinned child (1, not 9!).
      for (let i = 0; i < rigids.length; i++) {
        world
          .set(rigids[i] as (typeof rigids)[number], Transform, { pos: [i * 2 + 2, 0, 0] })
          .unwrap();
      }
      world.set(child, Transform, { pos: [3, 0, 0] }).unwrap();
      expect(runSync()).toBe(1);
      expect(Array.from(lastBatch[0]?.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([13, 0, 0]);
      // Frame 5: moving 8 rigid bodies again -> 0 upserts.
      for (let i = 0; i < rigids.length; i++) {
        world
          .set(rigids[i] as (typeof rigids)[number], Transform, { pos: [i * 2 + 3, 0, 0] })
          .unwrap();
      }
      expect(runSync()).toBe(0);
      // Frame 6: ancestor-only move updates skinned child bounds -> 1 upsert.
      world.set(parent, Transform, { pos: [25, 1, -4] }).unwrap();
      expect(runSync()).toBe(1);
      expect(Array.from(lastBatch[0]?.shadowBoundsMatrix?.slice(12, 15) ?? [])).toEqual([
        28, 1, -4,
      ]);
      // Frame 7: idle -> 0 upserts.
      expect(runSync()).toBe(0);
    } finally {
      bridge.dispose();
    }
  });

  it('rebases retained shadowBoundsWorld across stableViewOrigin generations via KernelSceneObjects.rebaseView', () => {
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const mat = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], skinned: true }))
      .unwrap();
    const skeleton = assets
      .create({ kind: 'skeleton', jointCount: 1, inverseBindMatrices: identity.slice() })
      .unwrap();
    const parent = world.spawn({ component: Transform, data: { pos: [16385, 0, 0] } }).unwrap();
    const joint = world.spawn({ component: Transform, data: { pos: [16385, 0, 0] } }).unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [16385, 0, 0] } },
        { component: Camera, data: { fov: 60, near: 0.02, far: 200 } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: ChildOf, data: { parent } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
        { component: Skin, data: { skeleton, joints: Uint32Array.of(Number(joint)) } },
      )
      .unwrap();

    const objects = new KernelSceneObjects();
    const bounds = {
      boundsMin: [-0.5, -0.5, -0.5] as const,
      boundsMax: [0.5, 0.5, 0.5] as const,
    };
    const meshId = 1 as MeshId;
    const materialId = 1 as MaterialId;
    let latestRow: ReturnType<typeof applyUpsert> | undefined;
    let rebaseCalls = 0;
    let lastUpsertCount = 0;

    const applyUpsert = (
      obj: KernelStandardRenderObjectInput,
      translation: readonly [number, number, number] | undefined,
    ) => {
      const worldMat = Float32Array.from(obj.worldMatrix);
      const sbMat = obj.shadowBoundsMatrix ? Float32Array.from(obj.shadowBoundsMatrix) : undefined;
      if (translation) {
        for (let i = 0; i < 3; i++) {
          worldMat[12 + i] = (worldMat[12 + i] ?? 0) + (translation[i] ?? 0);
          if (sbMat) sbMat[12 + i] = (sbMat[12 + i] ?? 0) + (translation[i] ?? 0);
        }
      }
      const row = objects.update(
        { ...obj, worldMatrix: worldMat, ...(sbMat ? { shadowBoundsMatrix: sbMat } : {}) },
        meshId,
        materialId,
        bounds,
        OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
        2000,
        1,
        true,
      );
      if (translation) {
        row.absoluteOrigin = [
          obj.worldMatrix[12] ?? 0,
          obj.worldMatrix[13] ?? 0,
          obj.worldMatrix[14] ?? 0,
        ];
        if (obj.shadowBoundsMatrix) {
          row.shadowBoundsOrigin = [
            obj.shadowBoundsMatrix[12] ?? 0,
            obj.shadowBoundsMatrix[13] ?? 0,
            obj.shadowBoundsMatrix[14] ?? 0,
          ];
        }
      } else {
        row.absoluteOrigin = undefined;
        row.shadowBoundsOrigin = undefined;
      }
      return row;
    };

    const source = {
      namespace: 'ecs',
      supportsScene4Bgl: true,
      hasTransparent: false,
      skinnedObjectCount: 1,
      internalObjects: objects,
      dispose() {},
      scopeKey: (key: number) => key,
      getObjectId: () => 1,
      getObjectByObjectId: () => undefined,
      getObjectCullMode: () => 'none',
      allocateSkinRange: () => 0,
      releaseSkinRange() {},
      setSkinPalette: () => 1,
      syncIncremental(input: {
        preViewTranslation?: readonly [number, number, number];
        upserts?: readonly KernelStandardRenderObjectInput[];
      }) {
        objects.begin();
        if (input.preViewTranslation) {
          rebaseCalls++;
          objects.rebaseView(input.preViewTranslation);
        }
        lastUpsertCount = input.upserts?.length ?? 0;
        for (const u of input.upserts ?? []) latestRow = applyUpsert(u, input.preViewTranslation);
        return ok({ hasTransparent: false, skinnedObjectCount: 1 });
      },
      commitSceneDelta(write: (w: SceneDeltaWriter) => void) {
        write({
          slabUpsertNodes() {},
          slabFreeSlots() {},
          slabSetLocalTrs() {},
          slabComputeSkinJoints() {},
          setInstances() {},
          upsertObjects() {},
        } as unknown as SceneDeltaWriter);
        return ok(true);
      },
    } as unknown as KernelSceneSource;

    const bridge = new EcsSceneBridge<World>(source, { autoSyncAssets: false });
    try {
      const origin = new KernelStableViewOrigin();
      const resolvePvt = (x: number) => {
        world.set(camera, Transform, { pos: [x, 0, 0] }).unwrap();
        propagateTransforms(world);
        return extractWorldViewToKernel(world, { width: 800, height: 450 }, undefined, origin)
          .camera.preViewTranslation;
      };
      const pvt1 = resolvePvt(16385);
      expect(pvt1).toBeDefined();
      bridge.sync(world, { preViewTranslation: pvt1, stableViewOrigin: true }).unwrap();
      expect(latestRow).toBeDefined();
      expect(lastUpsertCount).toBe(1);
      expect(Array.from(latestRow?.shadowBoundsWorld?.slice(12, 15) ?? [])).toEqual([
        Math.fround(16385 + (pvt1?.[0] ?? 0)),
        0,
        0,
      ]);
      expect(rebaseCalls).toBe(1);

      // Crossing into a new origin generation rebases shadowBoundsWorld without re-emitting the stationary row.
      const pvt2 = resolvePvt(16641);
      expect(pvt2).not.toEqual(pvt1);
      bridge.sync(world, { preViewTranslation: pvt2, stableViewOrigin: true }).unwrap();
      expect(rebaseCalls).toBe(2);
      expect(lastUpsertCount).toBe(0);
      expect(Array.from(latestRow?.shadowBoundsWorld?.slice(12, 15) ?? [])).toEqual([
        Math.fround(16385 + (pvt2?.[0] ?? 0)),
        0,
        0,
      ]);

      // Moving the parent under the new generation updates old and new shadow boxes in the rebased frame.
      objects.dynamicShadowChanges.reset();
      world.set(parent, Transform, { pos: [16387, 0, 0] }).unwrap();
      bridge.sync(world, { preViewTranslation: pvt2, stableViewOrigin: true }).unwrap();
      const oldX = Math.fround(16385 + (pvt2?.[0] ?? 0));
      const newX = Math.fround(16387 + (pvt2?.[0] ?? 0));
      expect(Array.from(latestRow?.shadowBoundsWorld?.slice(12, 15) ?? [])).toEqual([newX, 0, 0]);
      expect(
        Array.from(
          objects.dynamicShadowChanges.boxes.subarray(0, objects.dynamicShadowChanges.boxCount * 6),
        ),
      ).toEqual([
        oldX - 0.5,
        -0.5,
        -0.5,
        oldX + 0.5,
        0.5,
        0.5,
        newX - 0.5,
        -0.5,
        -0.5,
        newX + 0.5,
        0.5,
        0.5,
      ]);
    } finally {
      bridge.dispose();
    }
  });
});
