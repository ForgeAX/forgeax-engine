import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  ANTIALIAS_TEMPORAL_UPSCALER,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  ScreenSpaceReflection,
  Skylight,
  TONEMAP_LINEAR,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { testAssets } from './helpers/runtime-assets';
import { createGpuRendererFixture, pixelOffset, readGpuPixels } from './post-process-gpu-fixture';

const WIDTH = 960;
const HEIGHT = 540;
const WARMUP = 48;
const SAMPLES = 12;
const EYE = [0, 2.3, 14] as const;
const LOOK = quat.fromLookAt(quat.create(), EYE, [0, 1.2, -6], [0, 1, 0]);

/** Per-pixel standard deviation of Rec. 709 luma (0..255) over the sampled frames. */
function temporalDeviation(frames: readonly Uint8Array[], x: number, y: number): number {
  let sum = 0;
  let squares = 0;
  for (const frame of frames) {
    const offset = pixelOffset(x, y, WIDTH);
    const luma =
      0.2126 * (frame[offset] ?? 0) +
      0.7152 * (frame[offset + 1] ?? 0) +
      0.0722 * (frame[offset + 2] ?? 0);
    sum += luma;
    squares += luma * luma;
  }
  const mean = sum / frames.length;
  return Math.sqrt(Math.max(0, squares / frames.length - mean * mean));
}

// ssr-lab's wet-floor shot under a held TemporalUpscaler camera. Where a reflection ends,
// the trace hits or misses per pixel by its jittered step offset; the offsets
// rotate every frame and share one temporal mean, so the settled picture must
// stop changing there. The raw per-pixel hit/miss pattern composed straight
// into scene colour is rejected by TemporalUpscaler as shading change and stays a grain
// that flickers frame to frame, and coarse hits that ignored thickness drew a
// flickering lamp halo along the thin pole below it.
it('settles the reflection edges of a held TemporalUpscaler camera on a wet floor', {
  timeout: 240_000,
}, async () => {
  const identity = 'fixture:ssr-held-edge';
  const fixture = await createGpuRendererFixture({
    width: WIDTH,
    height: HEIGHT,
    ssrIdentity: {
      sourceHead: identity,
      sourceTree: identity,
      lockSha256: identity,
      buildSha256: identity,
    },
  });
  const { renderer, device } = fixture;
  const world = new World();
  const errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const original = renderer.inspect().profile;
  try {
    renderer
      .setProfile({ ...original, renderPath: 'deferred', ambientOcclusion: { enabled: false } })
      .unwrap();
    const source = renderer.attach(world).unwrap();
    const assets = testAssets(world);
    const material = (values: Parameters<typeof Materials.standard>[0]) =>
      assets.create(Materials.standard(values)).unwrap();
    const wet = material({ baseColor: [0.05, 0.05, 0.06, 1], metallic: 0, roughness: 0.02 });
    const stone = material({ baseColor: [0.45, 0.42, 0.38, 1], roughness: 0.8 });
    const red = material({ baseColor: [0.9, 0.15, 0.1, 1], roughness: 0.6 });
    const lamp = material({ baseColor: [1, 0.9, 0.7, 1], roughness: 0.5, emissive: [60, 45, 25] });
    const ground = material({ baseColor: [0.4, 0.5, 0.25, 1], roughness: 0.9 });
    // ssr-lab's wet-floor shot: a wet slab, posts and a plinth just behind it,
    // a floating lamp, pillars, and far ground for rays passing over them.
    for (const [size, pos, mat] of [
      [[80, 0.4, 80], [0, -0.2, -20], ground],
      [[80, 8, 2], [0, 4, -14], ground],
      [[14, 0.1, 7], [0, 0.25, 6.5], wet],
      ...[-3.1, -1.9, 1.4, 2.6].map((x) => [[0.28, 6.4, 0.28], [x, 3.3, 2.7], stone] as const),
      [[1.76, 1.4, 0.96], [-0.3, 0.9, 2.5], stone],
      [[0.064, 2.4, 0.064], [0.2, 1.2, 2.9], stone],
      [[0.28, 0.48, 0.28], [0.2, 2.55, 2.9], lamp],
      ...[-4, 4].map((x) => [[0.8, 4, 0.8], [x, 2, 2.2], red] as const),
    ] as const) {
      const mesh = assets.create(createBoxGeometry(...size).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
    }
    world.spawn({ component: Skylight, data: { intensity: 0.4 } }).unwrap();
    world
      .spawn({ component: DirectionalLight, data: { direction: [0.3, -0.8, -0.5], intensity: 2 } })
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: { pos: [...EYE], quat: [LOOK[0], LOOK[1], LOOK[2], LOOK[3]] },
        },
        {
          component: Camera,
          data: {
            near: 0.1,
            far: 200,
            fov: Math.PI / 4,
            aspect: WIDTH / HEIGHT,
            tonemap: TONEMAP_LINEAR,
            antialias: ANTIALIAS_TEMPORAL_UPSCALER,
            bloom: 0,
            clearColor: [0.08, 0.12, 0.2, 1],
          },
        },
        {
          component: ScreenSpaceReflection,
          data: { maxDistance: 150, thickness: 0.1, maxRoughness: 0.45 },
        },
      )
      .unwrap();
    const draw = async () => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const receipt = await drawReadyFrame(renderer, { source });
      expect(receipt.presentation).toBe('ready');
    };
    for (let frame = 0; frame < WARMUP; frame++) await draw();
    const ssrInspection = renderer.inspect({ fields: ['ssr'] }).ssr;
    expect(ssrInspection.status, JSON.stringify(ssrInspection).slice(0, 1500)).toBe('admitted');
    const frames: Uint8Array[] = [];
    for (let frame = 0; frame < SAMPLES; frame++) {
      await draw();
      frames.push(await readGpuPixels(device, fixture.renderTarget, WIDTH, HEIGHT));
    }
    expect(errors).toEqual([]);
    // The wet floor below the horizon: reflections and where they end.
    const deviations: number[] = [];
    for (let y = Math.floor(HEIGHT * 0.62); y < HEIGHT; y++)
      for (let x = 0; x < WIDTH; x++) deviations.push(temporalDeviation(frames, x, y));
    deviations.sort((a, b) => a - b);
    const mean = deviations.reduce((sum, v) => sum + v, 0) / deviations.length;
    const flickering = deviations.filter((v) => v > 4).length;
    const p99 = deviations[Math.floor(deviations.length * 0.99)] ?? 0;
    const facts = JSON.stringify({ mean, flickering, p99, pixels: deviations.length });
    // Measured on Dawn (Apple M-series, 2026-11-28): 186 flickering pixels and a
    // mean deviation of 0.028 when the raw trace was composed and coarse hits
    // ignored thickness; 90 and 0.019 with the spatial resolve. The remainder is
    // the HDR lamp's outline.
    expect(flickering, facts).toBeLessThan(130);
    expect(mean, facts).toBeLessThan(0.024);
  } finally {
    unsubscribe();
    renderer.setProfile(original);
    renderer.dispose();
    device.destroy();
  }
});
