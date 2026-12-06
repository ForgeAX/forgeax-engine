import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import { createRenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { Camera, MeshFilter, MeshRenderer } from '../../../components';
import { Outline } from '../../../components/outline';
import { KernelRenderHost } from '../../../kernel/kernel-render-host';
import { Materials } from '../../../materials';
import { editorAssistance } from '../state';

it.each([0, 2])('renders detached helpers, same-frame depth and independent outlines with AA=%s', {
  timeout: 120_000,
}, async (antialias) => {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const gpuErrors: string[] = [];
  device
    .nativeDevice()
    .unwrap()
    .addEventListener('uncapturederror', (e) => {
      gpuErrors.push(e.error.message);
    });
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  let nextTicket = 7100;
  try {
    const mesh = assets.create(createBoxGeometry(1.5, 1.5, 1.5).unwrap()).unwrap();
    const material = assets.create(Materials.unlit([0.2, 0.2, 0.2, 1])).unwrap();
    const cube = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        {
          component: Camera,
          data: {
            fov: Math.PI / 3,
            aspect: 1,
            near: 0.1,
            far: 50,
            antialias,
            tonemap: 0,
            clearColor: [0, 0, 0, 1],
          },
        },
        { component: Outline, data: { entities: [cube], visibleColor: [0, 0, 1], width: 2 } },
      )
      .unwrap();
    propagateTransforms(world);
    const owner = {};
    const assistance = editorAssistance(world);
    const draw = () => {
      host.renderWorld(world, { width: 128, height: 128 }).unwrap();
    };
    const redPixels = async () => {
      const ticket = nextTicket++;
      host.renderWorld(world, { width: 128, height: 128, readbackTicketId: ticket }).unwrap();
      const img = (await host.readbackTicket(ticket)).unwrap();
      let count = 0;
      for (let i = 0; i < img.pixels.length; i += 4) {
        if (
          (img.pixels[i] ?? 0) > 200 &&
          (img.pixels[i + 1] ?? 0) < 50 &&
          (img.pixels[i + 2] ?? 0) < 50
        ) {
          count++;
        }
      }
      return count;
    };

    draw();
    expect(host.getLastEditorAssistance()).toBeUndefined();
    expect(await redPixels()).toBe(0);

    assistance.configure({ enabled: true, camera }).unwrap();
    const line = {
      kind: 'line' as const,
      start: [-0.4, 0, -1] as const,
      end: [0.4, 0, -1] as const,
      color: [1, 0, 0, 1] as const,
    };
    assistance.contribute(owner, [{ ...line, depth: 'always' }]).unwrap();
    expect(await redPixels()).toBeGreaterThan(12);

    assistance.contribute(owner, [{ ...line, depth: 'occluded' }]).unwrap();
    expect(await redPixels()).toBe(0);

    const transform = mat4.identity(mat4.create());
    transform[14] = 2;
    assistance
      .contribute(owner, [
        {
          kind: 'mesh',
          mesh,
          transform: Array.from(transform),
          color: [1, 0, 0, 1],
          depth: 'always',
          action: { kind: 'entity', entity: cube },
        },
      ])
      .unwrap();
    expect(await redPixels()).toBeGreaterThan(100);

    assistance.select([cube]).unwrap();
    draw();
    const submitted = host.getLastEditorAssistance();
    expect(submitted?.sourceIdentity).toBe(world.identity);
    expect(submitted?.views[0]?.hits.length).toBeGreaterThan(0);
    expect(Array.from(world.get(camera, Outline).unwrap().visibleColor)).toEqual([0, 0, 1]);

    for (let frame = 0; frame < 60; frame++) draw();

    assistance.clear();
    expect(await redPixels()).toBe(0);
    expect(host.getLastEditorAssistance()).toBeUndefined();
    expect(Array.from(world.get(camera, Outline).unwrap().visibleColor)).toEqual([0, 0, 1]);
    expect([...world.query({ with: [Transform] }).unwrap()]).toHaveLength(2);
    expect(gpuErrors).toEqual([]);
  } finally {
    host.dispose();
    kernel.dispose();
    assets.dispose();
  }
});
