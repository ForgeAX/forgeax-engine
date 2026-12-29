import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Materials, resolveRenderQualityBudgets } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  LOCAL_EXPOSURE_INHERIT,
  LocalExposure,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('runs bilateral exposure on the HDR camera with neutral restoration and a separate Bloom branch', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const width = 256,
    height = 128;
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 2, near: 0.1, far: 100 }),
            clearColor: new Float32Array([0.008, 0.008, 0.008, 1]),
            exposure: 1,
            postProcessing: true,
            antialias: 0,
            bloom: 0,
          },
        },
        { component: LocalExposure, data: {} },
      )
      .unwrap();
    let ticket = 500;
    async function render() {
      const id = ++ticket;
      host.renderWorld(world, { width, height, readbackTicketId: id }).unwrap();
      const pixels = (await host.readbackTicket(id)).unwrap().pixels;
      const passes = host.getExecutedPassNames();
      return { passes, value: pixels[4 * (width * 64 + 128)] ?? -1 };
    }
    const neutral = await render();
    expect(neutral.passes).toContain('standard-grade');
    expect(neutral.passes.some((n) => n.startsWith('local-exposure-'))).toBe(false);
    world
      .set(entity, LocalExposure, { shadowContrastScale: 0.8, highlightContrastScale: 0.8 })
      .unwrap();
    const local = await render();
    expect(local.passes).toContain('local-exposure-grid-build');
    expect(local.passes).toContain('local-exposure-scene');
    expect(local.passes).not.toContain('local-exposure-bloom');
    expect(local.value).toBeGreaterThan(neutral.value);
    world.set(entity, Camera, { bloom: 1, bloomIntensity: 0.5, bloomThreshold: -1 }).unwrap();
    const bloom = await render();
    expect(bloom.passes).toContain('local-exposure-bloom');
    expect(bloom.value).toBeGreaterThanOrEqual(local.value);
    world.set(entity, LocalExposure, { blurredLuminanceBlend: 0 }).unwrap();
    const grid = await render();
    expect(grid.passes.filter((name) => name.startsWith('local-exposure-'))).toEqual([
      'local-exposure-grid-build',
      'local-exposure-scene',
      'local-exposure-bloom',
    ]);
    world.set(entity, LocalExposure, { blurredLuminanceBlend: 0.6 }).unwrap();
    const blurred = await render();
    expect(blurred.passes).toContain('local-exposure-blur-y');
    expect(blurred.value).toBe(bloom.value);
    world.set(entity, Camera, { bloom: 0 }).unwrap();
    world
      .set(entity, LocalExposure, { shadowContrastScale: 1, highlightContrastScale: 1 })
      .unwrap();
    const restored = await render();
    expect(restored.passes.some((n) => n.startsWith('local-exposure-'))).toBe(false);
    expect(restored.value).toBe(neutral.value);
    const quality = (shading: 'low' | 'high') =>
      resolveRenderQualityBudgets({
        resolution: 'high',
        shadows: 'off',
        ambientOcclusion: 'low',
        reflections: 'low',
        globalIllumination: 'off',
        volumetrics: 'low',
        textures: 'high',
        shading,
      });
    world
      .set(entity, LocalExposure, {
        highlightContrastScale: LOCAL_EXPOSURE_INHERIT,
        shadowContrastScale: LOCAL_EXPOSURE_INHERIT,
      })
      .unwrap();
    host.setQualityBudgets(quality('high'));
    const inherited = await render();
    expect(inherited.passes).toContain('local-exposure-scene');
    expect(inherited.value).toBe(local.value);
    host.setQualityBudgets(quality('low'));
    const low = await render();
    expect(low.passes.some((n) => n.startsWith('local-exposure-'))).toBe(false);
    expect(low.value).toBe(neutral.value);
    // A single bright pixel is absent from its full-resolution bin in the half-size grid.
    // With zero blur the base is log2(1), so the expected gain is 0.18 ** (1 - contrast).
    const pixel = (2 * Math.tan(Math.PI / 6)) / height;
    const mesh = assets.create(createBoxGeometry(pixel, pixel, 0.001).unwrap()).unwrap();
    const material = assets.create(Materials.unlit([0.5, 0.5, 0.5, 1])).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: Float32Array.of(pixel * 0.5, -pixel * 0.5, -1) } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    const point = await render();
    expect(point.value).toBeGreaterThan(neutral.value);
    world.set(entity, Camera, { exposure: 0.18 ** 0.2 }).unwrap();
    const expected = await render();
    world.set(entity, Camera, { exposure: 1 }).unwrap();
    world.set(entity, LocalExposure, { blurredLuminanceBlend: 0 }).unwrap();
    host.setQualityBudgets(quality('high'));
    const sparse = await render();
    expect(sparse.value).toBeLessThan(point.value);
    expect(Math.abs(sparse.value - expected.value)).toBeLessThanOrEqual(1);
    world.set(entity, Camera, { exposureMode: CAMERA_EXPOSURE_MODE_AUTO, bloom: 1 }).unwrap();
    const metered = await render();
    expect(metered.passes).toContain('auto-exposure-meter');
    expect(metered.passes).toContain('local-exposure-bloom');
    expect(metered.passes).not.toContain('local-exposure-log');
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
});
