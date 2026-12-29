import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_MSAA,
  ANTIALIAS_NONE,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  TONEMAP_ACES_FILMIC,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, onTestFinished } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

import { readPixel } from './oit.fixture';

export const WIDTH = 128;
export const HEIGHT = 64;
/** Outgoing sun direction: the sun sits up and left, about u 0.33, v 0.21. */
export const SUN_DIRECTION = [0.35, -0.3, 0.89] as const;

/** Mean absolute 8-bit difference over a pixel rectangle of two final-display images. */
export function meanDifference(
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

export type Rect = readonly [number, number, number, number];
export const paths = [
  { backend: 'webgpu', renderPath: 'forward', antialias: ANTIALIAS_NONE },
  { backend: 'webgpu', renderPath: 'forward', antialias: ANTIALIAS_MSAA },
  { backend: 'webgpu', renderPath: 'deferred', antialias: ANTIALIAS_NONE },
  { backend: 'webgl2', renderPath: 'forward', antialias: ANTIALIAS_NONE },
] as const;

export interface SceneOptions {
  backend: 'webgpu' | 'webgl2';
  renderPath?: 'forward' | 'deferred';
  antialias?: number;
  aerialPerspectiveQuality?: 'rgb' | 'fast';
  blurPasses?: number;
  numSamples?: number;
  firstPassDistance?: number;
}

export async function scene({
  backend,
  renderPath = 'forward',
  antialias = ANTIALIAS_NONE,
  aerialPerspectiveQuality = 'rgb',
  blurPasses,
  numSamples,
  firstPassDistance,
}: SceneOptions) {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  document.body.append(canvas);
  const host = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    renderBackend: backend,
    standardProfile: {
      ...DEFAULT_STANDARD_PROFILE,
      renderPath,
      ambientOcclusion: { enabled: false },
      atmosphere: { aerialPerspectiveQuality },
      lightShafts: {
        ...(blurPasses === undefined ? {} : { blurPasses }),
        ...(numSamples === undefined ? {} : { numSamples }),
        ...(firstPassDistance === undefined ? {} : { firstPassDistance }),
      },
    },
    bundler: { shaderManifestUrl: '/shaders/manifest.json' },
  });
  if (!host.ok) {
    canvas.remove();
    throw host.error;
  }
  const { renderer, assets } = host.value;
  const world = new World({ assets });
  const releaseTransforms = registerPropagateTransforms(world);
  const errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  onTestFinished(async () => {
    unsubscribe();
    releaseTransforms();
    try {
      await renderer.dispose();
    } finally {
      canvas.remove();
    }
  });
  const initialized = await host.value.initialization;
  if (!initialized.ok) throw initialized.error;
  expect(renderer.inspect().capabilities.backendKind).toBe(
    backend === 'webgpu' ? backend : 'wgpu-webgl2',
  );
  const sun = world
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
          antialias,
          bloom: 0,
          clearColor: [1.2, 1.1, 0.9, 1],
        },
      },
    )
    .unwrap();
  const attached = renderer.attach(world);
  if (!attached.ok) throw attached.error;
  const lease = attached.value;
  onTestFinished(() => lease.dispose());
  const box = (
    pos: [number, number, number],
    size: [number, number, number],
    material = Materials.unlit([0.02, 0.02, 0.02, 1]),
  ) =>
    world
      .spawn(
        { component: Transform, data: { pos } },
        {
          component: MeshFilter,
          data: { assetHandle: assets.create(createBoxGeometry(...size).unwrap()).unwrap() },
        },
        { component: MeshRenderer, data: { materials: [assets.create(material).unwrap()] } },
      )
      .unwrap();

  const step = async () => {
    world.update(1 / 60).unwrap();
    await drawReadyFrame(renderer, { source: lease });
  };
  const captureFrame = async () => {
    world.update(1 / 60).unwrap();
    const receipt = await drawReadyFrame(renderer, { source: lease }, [
      'linear-hdr',
      'final-display',
    ]);
    const capture = await renderer.observe(receipt, { include: ['linear-hdr', 'final-display'] });
    if (!capture.ok) throw capture.error;
    expect(errors).toEqual([]);
    return capture.value.observations;
  };
  const read = async () => {
    const observations = await captureFrame();
    const image = observations?.find((entry) => entry.domain === 'final-display');
    const hdr = observations?.find((entry) => entry.domain === 'linear-hdr');
    if (!image || !hdr) throw new Error('missing display or HDR readback');
    const linear = hdr.bytes.slice();
    const pixel = (x: number, y: number) => readPixel(linear, hdr.metadata, x, y);
    const mean = ([x0, y0, x1, y1]: Rect, channel?: 0 | 1 | 2) => {
      let sum = 0;
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const rgb = pixel(x, y);
          sum += channel === undefined ? (rgb[0] + rgb[1] + rgb[2]) / 3 : rgb[channel];
        }
      return sum / ((x1 - x0) * (y1 - y0));
    };
    const { perFramePassNames, lightShafts } = renderer.inspect();
    return {
      bytes: image.bytes.slice(),
      linear,
      bytesPerRow: image.metadata.bytesPerRow,
      pixel,
      mean,
      passes: [...perFramePassNames],
      lightShafts,
    };
  };
  return { world, assets, camera, sun, box, read, step };
}

export type Scene = Awaited<ReturnType<typeof scene>>;

export function expectOrder(passes: readonly string[], ...expected: string[]) {
  let last = -1;
  for (const name of expected) {
    const index = passes.indexOf(name);
    expect(index, `Expected ${name} after slot ${last} in ${passes.join(', ')}`).toBeGreaterThan(
      last,
    );
    last = index;
  }
}

export function addVolume({ world, sun }: Scene) {
  return world
    .spawn({
      component: VolumetricFog,
      data: {
        light: sun,
        boundsMin: [-8, -8, -12],
        boundsMax: [8, 8, 1],
        extinction: [0.1, 0.1, 0.1],
        albedo: [0.6, 0.6, 0.6],
        emission: [0.05, 0.05, 0.05],
        maxDistance: 16,
        sampling: VolumetricFogSamplingValue.uniform,
      },
    })
    .unwrap();
}
