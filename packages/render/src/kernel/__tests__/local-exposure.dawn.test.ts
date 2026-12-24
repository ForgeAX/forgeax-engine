import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { Camera, LocalExposure, perspective } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('runs bilateral exposure on the HDR camera with neutral restoration and a separate Bloom branch', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const width = 256,
    height = 128;
  const host = KernelRenderHost.create(kernel, { headless: true }).unwrap();
  try {
    const world = new World({ assets: new AssetRegistry() });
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
    world.set(entity, Camera, { bloom: 0 }).unwrap();
    world
      .set(entity, LocalExposure, { shadowContrastScale: 1, highlightContrastScale: 1 })
      .unwrap();
    const restored = await render();
    expect(restored.passes.some((n) => n.startsWith('local-exposure-'))).toBe(false);
    expect(restored.value).toBe(neutral.value);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
});
