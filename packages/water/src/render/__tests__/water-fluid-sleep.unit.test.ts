import { World } from '@forgeax/engine-ecs';
import { Collider, ColliderShapeValue } from '@forgeax/engine-physics';
import type {
  BufferId,
  KernelAssetApi,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  registerWaterSceneComponents,
  SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS,
  WaterShallowCollider,
} from '../../index.js';
import { createWaterFluidKernelFeature, type WaterFluidFrameInput } from '../fluid-kernel-feature';
import { waterShallowColliders } from '../water-fluid-sync';

interface CapturedComputePass {
  name: string;
  when?: () => boolean;
  encode: (pass: { dispatch: () => void }) => void;
  prepare?: (frame: unknown, resources: unknown) => void;
}

function createSleepTestHarness() {
  let textureCounter = 0;
  let shaderCounter = 0;
  const assets: KernelAssetApi = {
    createMesh: () => ok(1 as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(++textureCounter as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(1 as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(1 as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(1 as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(++shaderCounter as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(1 as never),
    destroyMaterial: () => ok(undefined),
  };

  const handle = createWaterFluidKernelFeature(assets, {
    supportsCompute: true,
    supportsStorageTexture: true,
  }).unwrap();

  const capturedComputePasses: CapturedComputePass[] = [];
  const fakeBuilder = {
    importTexture: () => ok(1 as never),
    addComputePass: (name: string, spec: CapturedComputePass) => {
      capturedComputePasses.push({ ...spec, name });
      return ok(undefined);
    },
    addRasterPass: () => ok(undefined),
  };
  handle.feature.install(fakeBuilder as never, {} as never).unwrap();

  const sb = {
    bindUniformSlice() {
      return sb;
    },
    bindTexture() {
      return sb;
    },
    bindStorageTexture() {
      return sb;
    },
    bindSampler() {
      return sb;
    },
    bindStorageBuffer() {
      return sb;
    },
    finish: () => 1,
  };
  const fakeResources = {
    writeUniform: () => ({ offset: 0, length: 64 }),
    beginBindingSet: () => sb,
    bindTexture() {},
    bindStorageTexture() {},
  };

  const runActivePasses = (): string[] => {
    const active = capturedComputePasses.filter((pass) => pass.when?.() === true);
    for (const pass of active) {
      pass.prepare?.({}, fakeResources);
      pass.encode({ dispatch: vi.fn() });
    }
    return active.map((pass) => pass.name);
  };

  return { handle, runActivePasses };
}

describe('Shallow water idle GPU sleep and WaterShallowCollider resolution', () => {
  it('gates GPU compute passes when paused or empty so sleeping shallow-water instances run 0 GPU passes', () => {
    const { handle, runActivePasses } = createSleepTestHarness();
    const baseFrame: WaterFluidFrameInput = {
      key: 'sleep-fluid',
      bodyGuid: 'body-sleep',
      centerXZ: [0, 0],
      extentXZ: [24, 24],
      resolution: [16, 16],
      deltaSeconds: 1 / 60,
      flatRestDepthM: 2,
      useWaterInfoTexture: false,
    };
    expect(handle.setFrames([baseFrame], () => undefined)).toEqual({ ok: true, value: 1 });
    expect(handle.hasScheduledSteps()).toBe(true);
    expect(runActivePasses().length).toBeGreaterThan(0);

    expect(handle.setFrames([{ ...baseFrame, paused: true }], () => undefined)).toEqual({
      ok: true,
      value: 1,
    });
    expect(handle.hasScheduledSteps()).toBe(false);
    expect(handle.inspect().instances[0]?.scheduledSubsteps).toBe(0);
    expect(runActivePasses()).toEqual([]);

    expect(handle.setFrames([], () => undefined)).toEqual({ ok: true, value: 0 });
    expect(handle.hasScheduledSteps()).toBe(false);
    expect(runActivePasses()).toEqual([]);
    handle.dispose();
  });

  it('defaults remainActiveForSeconds to 15.0s and wakes on impact or collider', () => {
    expect(SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS).toBe(15.0);
    const { handle, runActivePasses } = createSleepTestHarness();
    const frameWithImpact: WaterFluidFrameInput = {
      key: 'fadeout-fluid',
      bodyGuid: 'body-fadeout',
      centerXZ: [0, 0],
      extentXZ: [24, 24],
      resolution: [16, 16],
      deltaSeconds: 1 / 60,
      flatRestDepthM: 2,
      useWaterInfoTexture: false,
      impacts: [{ positionM: [0, 0, 0], velocityMps: [0, -3, 0], radiusM: 1.5 }],
      colliders: [{ shape: 'sphere', positionM: [0, 0, 0], radiusM: 1.0 }],
    };
    expect(handle.setFrames([frameWithImpact], () => undefined)).toEqual({ ok: true, value: 1 });
    const active = runActivePasses();
    expect(active.length).toBeGreaterThan(0);

    handle.setFrames([], () => undefined);
    expect(runActivePasses()).toEqual([]);
    handle.dispose();
  });

  it('resolves active WaterShallowColliders from ECS world transforms and attached Collider shapes', () => {
    const world = new World();
    const dispose = registerWaterSceneComponents(world);
    world.components.register(Collider).unwrap();
    world.components.register(GlobalTransform).unwrap();
    try {
      const makeWorldMatrix = (x: number, y: number, z: number) =>
        new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);

      const nearEntity = world
        .spawn(
          { component: WaterShallowCollider, data: { enabled: true } },
          { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 1.25 } },
          { component: GlobalTransform, data: { world: makeWorldMatrix(5, 0, -4) } },
        )
        .unwrap();
      world
        .spawn(
          { component: WaterShallowCollider, data: { enabled: false } },
          { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 1 } },
          { component: GlobalTransform, data: { world: makeWorldMatrix(200, 0, 200) } },
        )
        .unwrap();

      const resolved = waterShallowColliders(world);
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.entity).toBe(Number(nearEntity));
      expect(resolved[0]?.positionM).toEqual([5, 0, -4]);
      expect(resolved[0]?.radiusM).toBeCloseTo(1.25, 5);
    } finally {
      dispose();
    }
  });
});
