import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  type BufferId,
  type CullId,
  type DynamicTextureId,
  FrameRecorder,
  type FrameSubmitReceipt,
  type KernelAssetApi,
  type KernelCullSummary,
  type KernelOwnedAssetApi,
  type KernelStandardCameraInput,
  type MaterialId,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type SamplerId,
  SceneDeltaWriter,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_TEMPORAL_UPSCALER,
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  ScreenSpaceReflection,
  VolumetricFog,
} from '../../index';
import { createKernelRenderHost, type KernelRenderWorldOptions } from '../kernel-render-host';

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

  const recorder = new FrameRecorder();
  let frameId = 0;
  const kernel: RenderKernelExecutionTarget = {
    backendKind: 'rust-wgpu-native',
    supportsScene4Bgl: true,
    assets,
    beginSceneDelta: () => new SceneDeltaWriter(),
    commitSceneDelta: () => ok(1),
    cull: () =>
      ok({
        cullId: nextCull++ as CullId,
        candidateCount: 0,
        visibleOpaqueCount: 0,
        visibleMaskedCount: 0,
        visibleTransparentCount: 0,
        visibleShadowCasterCount: 0,
        visibleBoundsMin: [0, 0, 0],
        visibleBoundsMax: [0, 0, 0],
        visibleLights: [],
      } satisfies KernelCullSummary),
    beginFrame: (id) => {
      frameId = id;
      recorder.reset();
      return ok(recorder);
    },
    submitFrame: () =>
      ok({
        frameId,
        sceneRevision: 1,
        status: 'ready',
        submittedPassCount: 0,
        mergedPassCount: 0,
        submittedDrawCount: 0,
        submittedIndirectCount: 0,
        pendingPipelineCount: 0,
        firstMissingObjectId: 0,
        firstMissingSubmesh: 0,
        poolTextureCount: 0,
        poolAllocations: 0,
        poolReuses: 0,
        resolvedPhysicalCommands: new Uint32Array(0),
        submittedBitmap: new Uint32Array(0),
      } satisfies FrameSubmitReceipt),
  };

  return { kernel, counts };
}

describe('KernelRenderHost autowire adoption of pre-enabled features', () => {
  it('holds distant static rows while moving the eye and isolates view origins', () => {
    const { kernel, counts } = createCountingMockKernel();
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
    }).unwrap();
    const scene = () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const newEye = () =>
        world
          .spawn(
            { component: Transform, data: {} },
            {
              component: Camera,
              data: perspective({ fov: 1, aspect: 2, near: 0.08, far: 120000 }),
            },
          )
          .unwrap();
      const first = newEye();
      const mesh = assets.createOwned(createPrimitiveMesh('cube').unwrap()).unwrap();
      const mat = assets.createOwned(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
      const cube = world
        .spawn(
          { component: Transform, data: { pos: [18012, 0, -10] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      const draw = (x: number, options: Partial<KernelRenderWorldOptions> = {}) => {
        const id = options.cameraEntity ?? first;
        if (world.hasComponent(id, Camera)) world.set(id, Transform, { pos: [x, 0, 0] }).unwrap();
        propagateTransforms(world);
        let view: KernelStandardCameraInput | undefined;
        host
          .renderWorld(world, {
            width: 128,
            height: 64,
            renderPath: 'deferred',
            compactGbuffer: true,
            stablePreViewTranslation: true,
            ...options,
            onCameraExtracted: (cam) => {
              view = cam;
            },
          })
          .unwrap();
        if (!view) throw new Error('no camera extracted');
        return { ...view, rows: host.ecsSource.lastSyncStats.upserts };
      };
      return { world, first, newEye, draw, cube };
    };
    try {
      const { world, first, newEye, draw, cube } = scene();
      const a = draw(18010);
      expect(a.preViewTranslation).toEqual([-17984, 0, 0]);
      expect(a.rows).toBe(1);
      const shaders = counts.shaders;
      for (const x of [18010, 18012, 18020, 18240, 18012]) {
        const b = draw(x);
        expect(b.position[0]).toBe(x - 17984);
        expect(b.view?.[12]).toBe(17984 - x);
        expect(b.historyVersion).toBe(a.historyVersion);
        expect(b.rows).toBe(0);
      }
      const crossed = draw(18241);
      const source = host.ecsSource.rawSource;
      const row = source?.internalObjects.rows.values().next().value;
      if (!row || !source) throw new Error('missing retained cube');
      const position = () => row.world[row.offset + 12];
      expect(position()).toBe(18012 - 18240);
      expect(crossed.rows).toBe(0);
      expect(crossed.historyVersion).not.toBe(a.historyVersion);
      expect(draw(18240).rows).toBe(0);
      // A local movement and an origin change can occur in the same batch.
      const initial = Math.fround(18012.107);
      world.set(cube, Transform, { pos: [initial, 0, -10] }).unwrap();
      const moved = draw(18760);
      expect(position()).toBe(initial + (moved.preViewTranslation?.[0] ?? 0));
      // Repeatedly change precision by several orders of magnitude. Computing
      // deltas from the previously rounded matrix would lose the fractional part.
      for (const x of [1e6, 18010, 1e7, 18240]) {
        const frame = draw(x);
        expect(frame.rows).toBe(0);
        expect(frame.preViewTranslation).toBeDefined();
        expect(source.internalObjects.rows.get(row.entityId)).toBe(row);
        expect(position()).toBe(Math.fround(initial + (frame.preViewTranslation?.[0] ?? 0)));
      }
      expect(counts.shaders).toBe(shaders);
      // A user cut must survive a held origin, even at the maximum u32 version.
      world.set(first, Camera, { historyVersion: 0xffff_ffff }).unwrap();
      expect(draw(18240).historyVersion).not.toBe(crossed.historyVersion);
      expect(draw(18060, { stablePreViewTranslation: false }).historyVersion).toBe(0xffff_ffff);
      expect(draw(18010).preViewTranslation?.[0]).toBe(-17984);
      const second = newEye();
      expect(draw(18060, { cameraEntity: second }).preViewTranslation?.[0]).toBe(-18048);
      expect(draw(18010, { cameraEntity: first }).preViewTranslation?.[0]).toBe(-17984);
      const multi = draw(18060, {
        displayCameraViews: [
          {
            textureId: 1 as TextureId,
            format: 'rgba16float',
            width: 32,
            height: 32,
            pixelViewport: [0, 0, 32, 32],
          },
        ],
      });
      host.beginFrameBatch();
      try {
        expect(draw(18060, { cameraEntity: first }).preViewTranslation?.[0]).toBe(-18060);
        expect(draw(18012, { cameraEntity: second }).preViewTranslation?.[0]).toBe(-18012);
      } finally {
        host.abortFrameBatch();
      }
      host.beginFrameBatch();
      const primary = draw(18060, { cameraEntity: first });
      const secondary = draw(18012, { cameraEntity: second });
      host.endFrameBatch().unwrap();
      expect(
        [primary, secondary].map((view) => [
          view.viewHistoryKey,
          view.historyVersion,
          view.preViewTranslation?.[0],
        ]),
      ).toEqual([
        [`camera:${Number(first)}`, 0xffff_ffff, -18060],
        [`camera:${Number(second)}`, 0, -18012],
      ]);
      expect(multi.preViewTranslation?.[0]).toBe(-18060);
      expect(draw(18060).preViewTranslation?.[0]).toBe(-18048);
      expect(draw(0).preViewTranslation).toBeUndefined();
      expect(draw(0).rows).toBe(0);
      expect(position()).toBe(initial);
      expect(draw(18060).rows).toBe(1);
      world.despawn(first).unwrap();
      world.despawn(second).unwrap();
      expect(draw(18060).preViewTranslation).toBeUndefined();
      const fresh = scene();
      expect(fresh.draw(18010).preViewTranslation?.[0]).toBe(-17984);
      expect(scene().draw(18060).preViewTranslation?.[0]).toBe(-18048);
    } finally {
      host.dispose();
    }
  });

  it('adopts explicitly enabled features without recompiling shaders or recreating buffers on subsequent frames', () => {
    const { kernel, counts } = createCountingMockKernel();
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();

    try {
      host.enableAtmosphereSky().unwrap();
      host.enableTemporalUpscaler({ renderScale: 1.0 }).unwrap();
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
              antialias: ANTIALIAS_TEMPORAL_UPSCALER,
              exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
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
    }
  });
});
