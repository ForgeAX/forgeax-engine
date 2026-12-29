import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import { createDebugDrawSource, type DebugDrawSource } from '@forgeax/engine-render/debug-draw';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { testAssets } from './helpers/runtime-assets';

const SIZE = 96;
const GREEN = [0, 1, 0] as const;

/**
 * A lit plane and an orange unit box at the origin, seen from (0, 1.5, 5), rendered by a
 * renderer whose kernel owns the device, with `source` bound as its overlay line source.
 * `green()` draws one frame and counts the pixels the overlay's pure green covers.
 */
async function overlayScene(
  source: DebugDrawSource,
  depthMode: 'less-equal' | 'always' = 'less-equal',
) {
  const created = await createKernelCompatRenderer(null, {
    renderPlugins: [standard3dBrowserPlugin()],
    deviceOwner: 'kernel',
    width: SIZE,
    height: SIZE,
    bundler: { shaderManifestUrl: '/shaders/manifest.json' },
  });
  if (!created.ok) throw created.error;
  const host = created.value;
  (await host.initialization).unwrap();
  const errors: unknown[] = [];
  host.renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const world = new World();
  const assets = testAssets(world);
  const material = (baseColor: [number, number, number, number]) =>
    assets.create(Materials.standard({ baseColor, metallic: 0, roughness: 0.8 })).unwrap();
  world
    .spawn(
      {
        component: Transform,
        data: { pos: [0, -1, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
      },
      {
        component: MeshFilter,
        data: { assetHandle: assets.create(createPlaneGeometry(8, 8).unwrap()).unwrap() },
      },
      { component: MeshRenderer, data: { materials: [material([0.8, 0.8, 0.8, 1])] } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      {
        component: MeshFilter,
        data: { assetHandle: assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap() },
      },
      { component: MeshRenderer, data: { materials: [material([1, 0.45, 0.1, 1])] } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 1.5, 5] } },
      {
        component: Camera,
        data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50, antialias: 0, bloom: 0 },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: { castShadow: false, direction: [-0.3, -1, -0.5], color: [1, 1, 1], intensity: 3 },
    })
    .unwrap();
  const lease = host.renderer.attach(world).unwrap();
  host.kernelRenderer.host.bindOverlayLineSource(source, { depthMode }).unwrap();
  return {
    errors,
    async green(): Promise<number> {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const receipt = await drawReadyFrame(host.renderer, { source: lease }, ['linear-hdr']);
      const hdr = (await host.renderer.observe(receipt, { include: ['linear-hdr'] }))
        .unwrap()
        .observations?.find((entry) => entry.domain === 'linear-hdr');
      if (hdr === undefined) throw new Error('missing live HDR');
      const view = new DataView(hdr.bytes.buffer, hdr.bytes.byteOffset, hdr.bytes.byteLength);
      const at = (x: number, y: number, channel: number) =>
        halfFloat.f16ToF32(
          view.getUint16(y * hdr.metadata.bytesPerRow + (x * 4 + channel) * 2, true),
        );
      let count = 0;
      for (let y = 0; y < SIZE; y++)
        for (let x = 0; x < SIZE; x++)
          if (at(x, y, 1) > 0.6 && at(x, y, 0) < 0.2 && at(x, y, 2) < 0.2) count += 1;
      return count;
    },
    async dispose() {
      lease.dispose();
      (await host.renderer.dispose()).unwrap();
    },
  };
}

it('draws staged lines for one frame and nothing on an empty frame', {
  timeout: 120_000,
}, async () => {
  const source = createDebugDrawSource();
  const scene = await overlayScene(source);
  try {
    for (let frame = 0; frame < 3; frame++) expect(await scene.green()).toBe(0);
    // In front of the box, across the view.
    source.line([-2, 1, 2], [2, 1, 2], GREEN);
    source.aabb([-0.75, -0.75, 1.5], [0.75, 0.75, 2], GREEN);
    const drawn = await scene.green();
    expect(drawn).toBeGreaterThan(40);
    // Immediate mode: a frame with nothing staged leaves no overlay behind.
    expect(await scene.green()).toBe(0);
    source.line([-2, 1, 2], [2, 1, 2], GREEN);
    source.aabb([-0.75, -0.75, 1.5], [0.75, 0.75, 2], GREEN);
    expect(await scene.green()).toBe(drawn);
    expect(scene.errors).toEqual([]);
  } finally {
    await scene.dispose();
  }
});

it('hides a line inside the box under less-equal and shows it under always', {
  timeout: 120_000,
}, async () => {
  const counts: Record<string, number> = {};
  for (const depthMode of ['less-equal', 'always'] as const) {
    const source = createDebugDrawSource();
    const scene = await overlayScene(source, depthMode);
    try {
      await scene.green();
      // Through the centre of the unit box: every fragment lies behind its front face.
      source.line([-0.4, 0, 0], [0.4, 0, 0], GREEN);
      counts[depthMode] = await scene.green();
      expect(scene.errors).toEqual([]);
    } finally {
      await scene.dispose();
    }
  }
  expect(counts['less-equal']).toBe(0);
  expect(counts.always).toBeGreaterThan(4);
});

it('truncates at the vertex cap and draws in full again once the batch fits', {
  timeout: 120_000,
}, async () => {
  // Room for one line (two vertices).
  const source = createDebugDrawSource({ initialVertexCapacity: 2, maxVertexCapacity: 2 });
  const scene = await overlayScene(source);
  const upper = () => source.line([-2, 1.6, 2], [2, 1.6, 2], GREEN);
  const lower = () => source.line([-2, 0.4, 2], [2, 0.4, 2], GREEN);
  try {
    await scene.green();
    upper();
    const one = await scene.green();
    expect(one).toBeGreaterThan(20);
    // Two lines against a cap of one: the second is dropped, the frame still completes.
    upper();
    lower();
    expect(await scene.green()).toBe(one);
    // The same source keeps working on the same device afterwards.
    lower();
    expect(await scene.green()).toBeGreaterThan(20);
    upper();
    expect(await scene.green()).toBe(one);
    expect(scene.errors).toEqual([]);
  } finally {
    await scene.dispose();
  }
});
