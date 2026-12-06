import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_NONE,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  LightShafts,
  Materials,
  MeshFilter,
  MeshRenderer,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

const WIDTH = 128;
const HEIGHT = 64;
/** Outgoing sun direction: the sun sits up and left, about u 0.33, v 0.21. */
const SUN_DIRECTION = [0.35, -0.3, 0.89] as const;

/** Mean absolute 8-bit difference over a pixel rectangle of two final-display images. */
function meanDifference(
  a: Uint8Array,
  b: Uint8Array,
  bytesPerRow: number,
  [x0, y0, x1, y1]: readonly [number, number, number, number],
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++)
      for (let c = 0; c < 3; c++) {
        const i = y * bytesPerRow + x * 4 + c;
        sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
        count++;
      }
  return sum / count;
}

it.each([
  'forward',
  'deferred',
] as const)('keeps an open sky far from the sun unchanged by light shafts on $0', async (renderPath) => {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  document.body.append(canvas);
  const host = await createKernelCompatRenderer(canvas, {
    standardProfile: {
      ...DEFAULT_STANDARD_PROFILE,
      renderPath,
      ambientOcclusion: { enabled: false },
    },
  });
  if (!host.ok) throw host.error;
  const { renderer, assets } = host.value;
  const world = new World({ assets });
  const releaseTransforms = registerPropagateTransforms(world);
  const errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  try {
    const initialized = await host.value.initialization;
    if (!initialized.ok) throw initialized.error;
    // A dark post below the sun so the frame has geometry; the bright clear
    // color is open sky (reverse-Z depth 0) everywhere else.
    world
      .spawn(
        { component: Transform, data: { pos: [-1.2, -0.6, -4] } },
        {
          component: MeshFilter,
          data: { assetHandle: assets.create(createBoxGeometry(0.3, 1.6, 0.3).unwrap()).unwrap() },
        },
        {
          component: MeshRenderer,
          data: { materials: [assets.create(Materials.unlit([0.02, 0.02, 0.02, 1])).unwrap()] },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [...SUN_DIRECTION], intensity: 3, castShadow: false },
      })
      .unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: {} },
        {
          component: Camera,
          data: {
            fov: Math.PI / 3,
            aspect: WIDTH / HEIGHT,
            near: 0.1,
            far: 100,
            tonemap: TONEMAP_ACES_FILMIC,
            antialias: ANTIALIAS_NONE,
            bloom: 0,
            clearColor: [1.2, 1.1, 0.9, 1],
          },
        },
      )
      .unwrap();
    const lease = renderer.attach(world).unwrap();
    try {
      const read = async () => {
        world.update(1 / 60).unwrap();
        const receipt = await drawReadyFrame(renderer, { source: lease }, ['final-display']);
        const capture = await renderer.observe(receipt, { include: ['final-display'] });
        if (!capture.ok) throw capture.error;
        const image = capture.value.observations?.find((entry) => entry.domain === 'final-display');
        if (image === undefined) throw new Error('missing final display readback');
        return { bytes: image.bytes.slice(), bytesPerRow: image.metadata.bytesPerRow };
      };
      const off = await read();
      world.addComponent(camera, { component: LightShafts, data: {} }).unwrap();
      const on = await read();
      expect(errors).toEqual([]);
      expect(renderer.inspect().perFramePassNames).toContain('standard-light-shafts');
      // Bottom-right block, about 1.4 screen heights from the projected sun.
      const far = meanDifference(off.bytes, on.bytes, off.bytesPerRow, [104, 48, 128, 64]);
      // Open sky just right of and below the sun, inside the falloff radius.
      const near = meanDifference(off.bytes, on.bytes, off.bytesPerRow, [48, 14, 56, 22]);
      expect(far).toBeLessThan(0.5);
      expect(near).toBeGreaterThan(2);
    } finally {
      lease.dispose();
    }
  } finally {
    unsubscribe();
    releaseTransforms();
    try {
      await renderer.dispose();
    } finally {
      canvas.remove();
    }
  }
}, 120_000);
