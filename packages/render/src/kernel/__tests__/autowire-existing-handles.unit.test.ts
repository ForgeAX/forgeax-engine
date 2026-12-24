import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  type BufferId,
  type CullId,
  type DynamicTextureId,
  FrameRecorder,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type MaterialId,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type SamplerId,
  SceneDeltaWriter,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_TSR,
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO_UE,
  Camera,
  DirectionalLight,
  perspective,
  ScreenSpaceReflection,
  VolumetricFog,
} from '../../index';
import { createKernelRenderHost } from '../kernel-render-host';

function createCountingMockKernel(): {
  readonly kernel: RenderKernelExecutionTarget;
  readonly counts: { shaders: number; buffers: number };
} {
  let nextId = 1;
  let nextCull = 1;
  const counts = { shaders: 0, buffers: 0 };

  const assets: KernelAssetApi & KernelOwnedAssetApi = {
    createMesh: () => ok(nextId++ as MeshId),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    createBuffer: () => {
      counts.buffers += 1;
      return ok(nextId++ as BufferId);
    },
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createMaterial: () => ok(nextId++ as MaterialId),
    destroyMaterial: () => ok(undefined),
    registerShaderProgram: () => {
      counts.shaders += 1;
      return ok(nextId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as DynamicTextureId),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
  };

  const kernel: RenderKernelExecutionTarget = {
    backendKind: 'wgpu-native',
    supportsScene4Bgl: true,
    assets,
    beginSceneDelta: () => new SceneDeltaWriter(),
    commitSceneDelta: () => ok(1),
    cull: () => ok({ cullId: nextCull++ as CullId, visibleCount: 0 }),
    beginFrame: (frameId, width, height) => ok(new FrameRecorder(frameId, width, height)),
    submitFrame: (rec) =>
      ok({
        frameId: rec.frameId,
        sceneRevision: 1,
        commandCount: 0,
        drawCount: 0,
        passCount: 0,
        transientTexturesReused: 0,
        transientTexturesCreated: 0,
      }),
    dispose: () => {},
  };

  return { kernel, counts };
}

describe('KernelRenderHost autowire adoption of pre-enabled features', () => {
  it('adopts explicitly enabled features without recompiling shaders or recreating buffers on subsequent frames', () => {
    const { kernel, counts } = createCountingMockKernel();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();

    try {
      host.enableAtmosphereSky().unwrap();
      host.enableTsr({ renderScale: 1.0 }).unwrap();
      host.enableAutoExposure().unwrap();
      host.enableSsr().unwrap();
      host.enableVolumetricFog().unwrap();

      const world = new World({ assets: new AssetRegistry() });
      const sun = world
        .spawn({
          component: DirectionalLight,
          data: { direction: new Float32Array([0.3, -0.8, 0.2]), intensity: 3 },
        })
        .unwrap();
      world.spawn({ component: Atmosphere, data: {} }).unwrap();
      world
        .spawn({
          component: ScreenSpaceReflection,
          data: { maxDistance: 16, thickness: 0.15, maxRoughness: 0.5 },
        })
        .unwrap();
      world
        .spawn({
          component: VolumetricFog,
          data: { light: sun, maxDistance: 60 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 2, 5]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 16 / 9, near: 0.1, far: 100 }),
              antialias: ANTIALIAS_TSR,
              exposureMode: CAMERA_EXPOSURE_MODE_AUTO_UE,
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 128, height: 72, deltaSeconds: 1 / 60 }).unwrap();
      const shadersAfterFrame0 = counts.shaders;
      const buffersAfterFrame0 = counts.buffers;

      for (let f = 1; f <= 5; f++) {
        host
          .renderWorld(world, {
            width: 128,
            height: 72,
            deltaSeconds: 1 / 60,
            elapsedSeconds: f / 60,
          })
          .unwrap();
      }

      expect(counts.shaders).toBe(shadersAfterFrame0);
      expect(counts.buffers).toBe(buffersAfterFrame0);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
