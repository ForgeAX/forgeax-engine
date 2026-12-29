import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Skin, skinVertexPosition } from '@forgeax/engine-geometry/skinning';
import {
  type BufferId,
  type KernelSceneSource,
  KernelStableViewOrigin,
  type KernelStandardRenderObjectInput,
  ok,
  type SceneDeltaWriter,
  type SkinVelBufferApi,
} from '@forgeax/engine-render-kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
} from '@forgeax/engine-shader/srp-scene-velocity';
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
});
