import { World } from '@forgeax/engine-ecs';
import type { FrameReceipt } from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  type CreateKernelCompatRendererOptions,
  createKernelCompatRenderer,
} from '../../createKernelCompatRenderer';
import { buildPcssScene } from '../helpers/portable-pcss';

const SIZE = 128;
const FRAMES = 60;

/** Renders the moving shadowed scene headless and returns the last completed display picture. */
async function renderMovingScene(options: CreateKernelCompatRendererOptions) {
  const created = await createKernelCompatRenderer(null, {
    ...options,
    renderPlugins: [standard3dBrowserPlugin()],
    width: SIZE,
    height: SIZE,
  });
  if (!created.ok) throw created.error;
  const { renderer, kernelRenderer } = created.value;
  try {
    const errors: unknown[] = [];
    renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    const world = new World();
    const { caster } = buildPcssScene(world);
    const lease = renderer.attach(world).unwrap();
    let completed = 0;
    let receipt: FrameReceipt | undefined;
    const deadline = Date.now() + 90_000;
    while (completed < FRAMES && Date.now() < deadline) {
      // Every admitted frame carries a transform edit, so shadow and scene rows keep changing.
      world.set(caster, Transform, { pos: [1 + Math.sin(completed * 0.2), 2.5, 0] }).unwrap();
      propagateTransforms(world);
      world.update(1 / 60).unwrap();
      if (completed === FRAMES - 1) renderer.requestObservation?.(['final-display']).unwrap();
      receipt = renderer.draw({ source: lease }).unwrap();
      (await receipt.completed).unwrap();
      if (receipt.presentation === 'ready') {
        completed++;
      } else if (receipt.preparationCompleted !== undefined) {
        (await receipt.preparationCompleted).unwrap();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(completed).toBe(FRAMES);
    expect(errors).toEqual([]);
    if (receipt === undefined) throw new Error('Missing completed frame');
    const observation = (await renderer.observe(receipt, { include: ['final-display'] }))
      .unwrap()
      .observations?.find((item) => item.domain === 'final-display');
    if (observation?.domain !== 'final-display') throw new Error('Missing display pixels');
    lease.dispose();
    return {
      executor: kernelRenderer.kernelBackendKind,
      format: observation.metadata.format,
      bytesPerRow: observation.metadata.bytesPerRow,
      pixels: observation.bytes.slice(),
    };
  } finally {
    expect((await renderer.dispose()).ok).toBe(true);
  }
}

it('renders headless in Node through the WASM kernel owning its Dawn device', {
  timeout: 240_000,
}, async () => {
  const owned = await renderMovingScene({});
  expect(owned).toMatchObject({ executor: 'rust-wgpu-wasm' });

  let lit = 0;
  let dark = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const offset = y * owned.bytesPerRow + x * 4;
      const luma =
        (owned.pixels[offset] ?? 0) +
        (owned.pixels[offset + 1] ?? 0) +
        (owned.pixels[offset + 2] ?? 0);
      if (luma > 300) lit++;
      else if (luma < 120) dark++;
    }
  }
  // The picture must show both the lit ground and the moving caster's shadow.
  expect(lit).toBeGreaterThan(SIZE * SIZE * 0.2);
  expect(dark).toBeGreaterThan(16);
});
