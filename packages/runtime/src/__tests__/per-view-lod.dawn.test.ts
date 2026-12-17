// Mesh level of detail with several views in one frame, through the public Renderer: one mesh
// whose root level is red and lower level green, seen by two CameraViews side by side, one near
// and one far. Each view draws the level its own camera selects.
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder, createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  CameraView,
  DEFAULT_STANDARD_PROFILE,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';

const SIZE = 128;

async function run(distances: readonly [number, number]) {
  const target = offscreenCanvas(SIZE);
  const built = await createKernelCompatRenderer(target.canvas, {
    standardProfile: { ...DEFAULT_STANDARD_PROFILE },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const renderer = built.value.renderer;
  try {
    const world = new World();
    const assets = testAssets(world);
    // Root level is red, the lower level green.
    const mesh = (low: boolean) => {
      const base = createPlaneGeometry(2, 2, low ? 1 : 4, low ? 1 : 4).unwrap();
      const count = (base.attributes.position as Float32Array).length / 3;
      const color = Float32Array.from({ length: count * 4 }, (_, i) =>
        i % 4 === (low ? 1 : 0) || i % 4 === 3 ? 1 : 0,
      );
      if (base.indices === undefined) throw new Error('Missing indices');
      return createMeshBuilder({ attributes: { ...base.attributes, color }, indices: base.indices })
        .build()
        .unwrap();
    };
    const lower = assets.create(mesh(true)).unwrap();
    const root = assets
      .create({ ...mesh(false), lods: [{ mesh: lower, screenSize: 0.5 }], lodHysteresis: 0.05 })
      .unwrap();
    const material = assets
      .create(Materials.unlit([1, 1, 1, 1], { renderState: { cullMode: 'none' } }))
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: root } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    distances.forEach((z, index) => {
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, z] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 0.5, near: 0.1, far: 500 }),
              clearColor: [0, 0, 0, 1],
            },
          },
          { component: CameraView, data: { viewport: [index * 0.5, 0, 0.5, 1], order: index } },
        )
        .unwrap();
    });
    const lease = renderer.attach(world);
    if (!lease.ok) throw lease.error;
    for (let index = 0; index < 8; index++) {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const last = index === 7;
      const frame = await drawReadyFrame(
        renderer,
        { source: lease.value },
        last ? ['final-display'] : undefined,
      );
      if (!last) continue;
      const observed = await renderer.observe(frame, { include: ['final-display'] });
      if (!observed.ok) throw observed.error;
      const image = observed.value.observations?.find((o) => o.domain === 'final-display');
      if (image === undefined) throw new Error('no picture');
      const bgra = image.metadata.format.startsWith('bgra');
      const sums = [
        [0, 0],
        [0, 0],
      ] as [[number, number], [number, number]];
      for (let y = 0; y < SIZE; y++)
        for (let x = 0; x < SIZE; x++) {
          const i = y * image.metadata.bytesPerRow + x * 4;
          const half = sums[x < SIZE / 2 ? 0 : 1];
          half[0] += image.bytes[i + (bgra ? 2 : 0)] ?? 0;
          half[1] += image.bytes[i + 1] ?? 0;
        }
      return sums.map(([r, g]) => (r + g === 0 ? 'empty' : r > g ? 'root' : 'lower'));
    }
    throw new Error('unreachable');
  } finally {
    renderer.dispose();
    target.destroy();
  }
}

it('selects the mesh level of each camera view for that view', { timeout: 180_000 }, async () => {
  // Whichever camera was spawned first, the near view shows the root level and the far one the
  // lower level.
  expect(await run([3, 60])).toEqual(['root', 'lower']);
  expect(await run([60, 3])).toEqual(['lower', 'root']);
});
