import { expect, it } from 'vitest';
import { readCloudComposition } from './cloud-mode0-kernels.fixture';

it('uses linear view depth only in the SLW copy and maps the full cloud view into both refraction extents', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  try {
    // The center ray stops 200 m before the cloud. An oblique corner ray
    // reaches it in the ordinary scene, but the SLW copy uses linear Z.
    const scene = {
      width: 32,
      height: 32,
      sceneMeters: 800,
      cloudMeters: 1000,
      transport: [1, 0, 0, 0] as const,
    };
    const main = await readCloudComposition(device, scene);
    expect(main[0]).toBe(1);
    expect(main[(16 * 32 + 16) * 4]).not.toBe(1);
    for (const factor of [1, 2] as const) {
      const copy = await readCloudComposition(device, { ...scene, refractionDownsample: factor });
      expect(copy[0]).toBeCloseTo(20 / 255, 3);
      const sky = await readCloudComposition(device, {
        ...scene,
        refractionDownsample: factor,
        sceneMeters: 5000,
        opacity: 0.5,
        transport: (x) => (x < 8 * factor ? [1, 0, 0, 0] : [0, 1, 0, 0]),
      });
      expect(Array.from(sky.slice(0, 4))).toEqual([1, 0, 0, 0.5]);
      expect(Array.from(sky.slice(-4))).toEqual([0, 1, 0, 0.5]);
      const finiteFarSky = await readCloudComposition(device, {
        ...scene,
        refractionDownsample: factor,
        finiteFarMeters: 400,
        clearDepthValue: 0,
        cloudMeters: 1500,
        opacity: 0.5,
        transport: [1, 0, 0, 0],
      });
      expect(Array.from(finiteFarSky.slice(0, 4))).toEqual([1, 0, 0, 0.5]);
    }
  } finally {
    device.destroy();
  }
});

it('preserves scene coverage while independently composing cloud radiance and transmittance', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  try {
    for (const opacity of [0.5, 1])
      for (const t of [0, 0.5, 1]) {
        const actual = await readCloudComposition(device, {
          width: 1,
          height: 1,
          transport: [0.25, 0.25, 0.25, t],
          opacity,
        });
        expect(actual[3]).toBe(opacity);
        expect(actual[0]).toBeCloseTo((20 / 255) * t + 0.25, 3);
        expect(actual[1]).toBeCloseTo((7 / 255) * t + 0.25, 3);
        expect(actual[2]).toBeCloseTo((240 / 255) * t + 0.25, 3);
      }
  } finally {
    device.destroy();
  }
});
