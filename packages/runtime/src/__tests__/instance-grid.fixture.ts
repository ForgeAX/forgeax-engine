import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  Camera,
  type FrameReceipt,
  Instances,
  MeshFilter,
  MeshRenderer,
  type Renderer,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { type MaterialAsset, standardSurfaceParameters } from '@forgeax/engine-types';
import { expect } from 'vitest';
import { testAssets } from './helpers/runtime-assets';

export const INSTANCE_GRID_SIZE = 256;
const SPACING = 3.0;

/**
 * Draws one red cube `grid * grid` times through `Instances` and returns the displayed picture.
 * `sceneDirect` selects stock unlit (resident scene rows); otherwise Standard, whose emissive
 * surface keeps the packed per-instance route.
 */
export async function renderInstanceGrid(
  renderer: Renderer,
  grid: number,
  sceneDirect: boolean,
): Promise<{ readonly bytes: Uint8Array; readonly format: string; readonly bytesPerRow: number }> {
  const errors: string[] = [];
  renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(JSON.stringify(event.error));
  });
  const material = {
    kind: 'material',
    passes: [
      {
        name: 'Forward',
        program: {
          module: sceneDirect ? 'forgeax::default-unlit' : 'forgeax::default-standard-pbr',
        },
        renderState: { tags: { LightMode: 'Forward' }, queue: 2000 },
      },
    ],
    ...(sceneDirect ? {} : { parameters: standardSurfaceParameters([]) }),
    values: {
      baseColor: [0.9, 0.2, 0.2, 1],
      emissive: [0.9, 0.02, 0.02],
      metallic: 0,
      roughness: 0.5,
    },
  } as MaterialAsset;
  const transforms = new Float32Array(grid * grid * 16);
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) {
      const base = (y * grid + x) * 16;
      transforms[base + 0] = 1;
      transforms[base + 5] = 1;
      transforms[base + 10] = 1;
      transforms[base + 12] = (x - (grid - 1) / 2) * SPACING;
      transforms[base + 13] = (y - (grid - 1) / 2) * SPACING;
      transforms[base + 15] = 1;
    }
  }
  const world = new World();
  const assets = testAssets(world);
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0], scale: [0.3, 0.3, 0.3] } },
      {
        component: MeshFilter,
        data: { assetHandle: assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() },
      },
      { component: MeshRenderer, data: { materials: [assets.create(material).unwrap()] } },
      { component: Instances, data: { transforms } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 25] } },
      {
        component: Camera,
        data: {
          fov: (45 * Math.PI) / 180,
          aspect: 1,
          near: 0.1,
          far: 200,
          clearColor: [0.05, 0.05, 0.08, 1],
        },
      },
    )
    .unwrap();
  const lease = renderer.attach(world).unwrap();
  try {
    let completed = 0;
    let receipt: FrameReceipt | undefined;
    const deadline = Date.now() + 60_000;
    while (completed < 5 && Date.now() < deadline) {
      world.update(1 / 60).unwrap();
      if (completed === 4) renderer.requestObservation?.(['final-display']).unwrap();
      receipt = renderer.draw({ source: lease }).unwrap();
      (await receipt.completed).unwrap();
      if (receipt.presentation === 'ready') completed++;
      else if (receipt.preparationCompleted !== undefined)
        (await receipt.preparationCompleted).unwrap();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(completed).toBe(5);
    if (receipt === undefined) throw new Error('Missing completed frame');
    const observation = (await renderer.observe(receipt, { include: ['final-display'] }))
      .unwrap()
      .observations?.find((item) => item.domain === 'final-display');
    if (observation?.domain !== 'final-display') throw new Error('Missing display pixels');
    expect(errors).toEqual([]);
    expect(renderer.inspect().state).toBe('alive');
    return {
      bytes: observation.bytes.slice(),
      format: observation.metadata.format,
      bytesPerRow: observation.metadata.bytesPerRow,
    };
  } finally {
    lease.dispose();
  }
}

/** Every instance is drawn, including the last one past the 128-instance uniform page. */
export function expectInstanceGridPixels(
  picture: { readonly bytes: Uint8Array; readonly format: string; readonly bytesPerRow: number },
  grid: number,
): void {
  const { bytes, bytesPerRow } = picture;
  const redAt = picture.format.startsWith('bgra') ? 2 : 0;
  const isRed = (x: number, y: number): boolean => {
    const offset = y * bytesPerRow + x * 4;
    const r = bytes[offset + redAt] ?? 0;
    const g = bytes[offset + 1] ?? 0;
    const b = bytes[offset + 2 - redAt] ?? 0;
    return r > g + 30 && r > b + 30;
  };
  // Count red material pixels; comparing against guessed clear bytes could pass an empty frame.
  let redPixels = 0;
  for (let y = 0; y < INSTANCE_GRID_SIZE; y++)
    for (let x = 0; x < INSTANCE_GRID_SIZE; x++) if (isRed(x, y)) redPixels++;
  expect(redPixels).toBeGreaterThan(grid * grid * 2);
  // The last row crosses the 128-instance boundary for the 12x12 case. Its last matrix must
  // reach a distinct screen location, not duplicate the first page.
  const edge = ((grid - 1) / 2) * SPACING * 0.3;
  const ndcEdge = edge / (25 * Math.tan(Math.PI / 8));
  const lastX = Math.round(((1 + ndcEdge) * INSTANCE_GRID_SIZE) / 2);
  const lastY = Math.round(((1 - ndcEdge) * INSTANCE_GRID_SIZE) / 2);
  let lastInstancePixels = 0;
  for (let y = lastY - 3; y <= lastY + 3; y++)
    for (let x = lastX - 3; x <= lastX + 3; x++) if (isRed(x, y)) lastInstancePixels++;
  expect(lastInstancePixels).toBeGreaterThan(0);
}
