import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

/**
 * A mini-game host hands the renderer a canvas object that is not a DOM canvas and has no
 * events. The kernel that owns the device presents to its WebGL2 context all the same.
 */
it('presents to a host canvas that is not a DOM canvas and reports its lost context', {
  timeout: 120_000,
}, async () => {
  const element = document.createElement('canvas');
  element.width = element.height = 64;
  document.body.append(element);
  const hostCanvas = {
    get width() {
      return element.width;
    },
    set width(value: number) {
      element.width = value;
    },
    get height() {
      return element.height;
    },
    set height(value: number) {
      element.height = value;
    },
    getContext: (kind: string, attributes?: unknown) =>
      element.getContext(kind, attributes as WebGLContextAttributes),
  };
  expect(hostCanvas instanceof HTMLCanvasElement).toBe(false);
  const created = await createKernelCompatRenderer(hostCanvas as never, {
    renderBackend: 'webgl2',
  });
  if (!created.ok) throw created.error;
  const { renderer, assets } = created.value;
  try {
    expect(created.value.kernelRenderer.kernelBackendKind).toBe('rust-wgpu-wasm');
    expect(renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');
    const world = new World({ assets });
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const material = assets.create(Materials.unlit([0.8, 0.1, 0.2, 1])).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, -3] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform },
        {
          component: Camera,
          data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20, tonemap: 0 },
        },
      )
      .unwrap();
    const attached = renderer.attach(world);
    if (!attached.ok) throw attached.error;
    const request = { source: attached.value };
    world.update(1 / 60).unwrap();
    for (let frame = 0; frame < 60; frame++) await drawReadyFrame(renderer, request);
    const receipt = await drawReadyFrame(renderer, request, ['final-display']);
    const observed = await renderer.observe(receipt, { include: ['final-display'] });
    if (!observed.ok) throw observed.error;
    const image = observed.value.observations?.find((value) => value.domain === 'final-display');
    if (!image) throw new Error('Missing completed display');
    // The box is red: many pixels are strongly red.
    let redPixels = 0;
    for (let offset = 0; offset < image.bytes.length; offset += 4) {
      const red = image.bytes[offset] ?? 0;
      // Linear 0.8 red over 0.1 green, encoded or not: red clearly leads.
      if (red > 120 && red > 1.8 * (image.bytes[offset + 1] ?? 255)) redPixels += 1;
    }
    expect(redPixels).toBeGreaterThan(16);

    const extension = element.getContext('webgl2')?.getExtension('WEBGL_lose_context');
    if (!extension) throw new Error('Actual WebGL context-loss extension required');
    extension.loseContext();
    // Nothing tells a canvas without events; the next frame asks its context.
    renderer.draw(request);
    await expect.poll(() => renderer.state()).toBe('device-lost');
  } finally {
    await renderer.dispose();
    element.remove();
  }
});
