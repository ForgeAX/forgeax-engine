import {
  ANTIALIAS_NONE,
  Atmosphere,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  DirectionalLight,
  Fog,
  FogModeValue,
  Materials,
  MeshRenderer,
} from '@forgeax/engine-render';
import { expect, it } from 'vitest';
import {
  addVolume,
  expectOrder,
  HEIGHT,
  meanDifference,
  paths,
  type Rect,
  scene,
  WIDTH,
} from './light-shafts.fixture';

it.each(paths)('adds radial bloom on $backend $renderPath AA $antialias', async (options) => {
  const { world, sun, box, read } = await scene(options);
  // Project the post across the near sample so the shaft lifts a dark foreground.
  box([-0.85, 1, -4], [0.3, 1.6, 0.3]);
  const off = await read();
  world.set(sun, DirectionalLight, { lightShaftBloom: true }).unwrap();
  const on = await read();
  expectOrder(on.passes, ...on.lightShafts.bloom.passNames);
  expect(on.passes).toContain('light-shaft-bloom-apply');
  expect(on.passes.some((name) => name.startsWith('light-shaft-') && name.endsWith('-taa'))).toBe(
    false,
  );
  expect(on.lightShafts.profile).not.toHaveProperty('allowTaa');
  expect(on.lightShafts).not.toHaveProperty('historyPoolSlots');
  expect(on.lightShafts.occlusion).not.toHaveProperty('taaActive');
  expect(on.lightShafts.occlusion).not.toHaveProperty('historyPoolSlots');
  expect(on.lightShafts.bloom).not.toHaveProperty('taaActive');
  expect(on.lightShafts.bloom).not.toHaveProperty('historyPoolSlots');
  const nearRect: Rect = [48, 14, 56, 22];
  const farRect: Rect = [104, 48, 128, 64];
  expect(on.mean(nearRect)).toBeGreaterThan(off.mean(nearRect));
  const near = meanDifference(off.bytes, on.bytes, off.bytesPerRow, nearRect);
  const far = meanDifference(off.bytes, on.bytes, off.bytesPerRow, farRect);
  const sky = meanDifference(off.bytes, on.bytes, off.bytesPerRow, [38, 10, 46, 18]);
  expect(sky).toBeGreaterThan(far);
  expect(near).toBeGreaterThan(2);
  expect(near).toBeGreaterThan(far * 4);
  expect(far).toBeLessThan(5);

  world.set(sun, DirectionalLight, { bloomScale: 0 }).unwrap();
  const zero = await read();
  expect(zero.lightShafts.bloom.passNames).toEqual([]);
  expect(zero.passes.filter((name) => name.startsWith('light-shaft-'))).toEqual([]);
  for (const rect of [nearRect, farRect, [0, 0, WIDTH, HEIGHT]] as const) {
    expect(meanDifference(off.bytes, zero.bytes, off.bytesPerRow, rect)).toBeLessThan(0.5);
  }
}, 120_000);

const consumers = {
  atmosphere: 'atmosphere-opaque-composition',
  analyticFog: 'analytic-fog',
  volumetricFog: 'volume-composite',
} as const;

it('skips compute-only froxel fog and its shaft mask on WebGL2', async () => {
  const s = await scene({ backend: 'webgl2' });
  const off = await s.read();
  addVolume(s);
  s.world.set(s.sun, DirectionalLight, { lightShaftOcclusion: true }).unwrap();
  const frame = await s.read();
  expect(frame.lightShafts.occlusion).toMatchObject({
    skipReason: 'no-scattering-consumer',
    consumers: { volumetricFog: false },
    passNames: [],
  });
  expect(frame.passes.filter((p) => /^(volume-|light-shaft-occlusion-)/.test(p))).toEqual([]);
  expect(
    meanDifference(off.bytes, frame.bytes, off.bytesPerRow, [0, 0, WIDTH, HEIGHT]),
  ).toBeLessThan(0.5);
}, 120_000);

for (const consumer of ['atmosphere', 'analyticFog', 'volumetricFog'] as const) {
  // Full atmosphere and the froxel integral use the single-sample path.
  const cases = paths.filter(
    (p) =>
      (consumer === 'analyticFog' || p.antialias === ANTIALIAS_NONE) &&
      (consumer !== 'volumetricFog' || p.backend === 'webgpu'),
  );
  it.each(
    cases,
  )(`${consumer} occludes only inscattering on $backend $renderPath AA $antialias`, async (options) => {
    const s = await scene(options);
    const { world, sun, camera, assets, box, read } = s;
    // Put an opaque patch across the origin. Its front face has constant view depth.
    const atmosphere = consumer === 'atmosphere';
    const distance = atmosphere ? 1500 : 5;
    const intensity = atmosphere ? 200 : 3;
    world
      .set(camera, Camera, { far: atmosphere ? 10000 : 100, near: atmosphere ? 1 : 0.1 })
      .unwrap();
    world
      .set(sun, DirectionalLight, {
        direction: [0, -0.12, 1],
        intensity,
        occlusionDepthRange: distance * 10,
      })
      .unwrap();
    const wall = box([0, 0, -distance], [distance, distance * 0.72, distance * 0.02]);
    const black = assets.create(Materials.unlit([0, 0, 0, 1])).unwrap();
    const white = assets.create(Materials.unlit([1, 1, 1, 1])).unwrap();
    const medium =
      consumer === 'volumetricFog'
        ? addVolume(s)
        : atmosphere
          ? world.spawn({ component: Atmosphere, data: {} }).unwrap()
          : world
              .spawn({
                component: Fog,
                data: { mode: FogModeValue.linear, near: 0, far: 10, color: [0.8, 0.8, 0.8] },
              })
              .unwrap();
    const roi: Rect = [59, 27, 69, 37];
    const probe = async (darkness: number, enabled = true) => {
      world
        .set(sun, DirectionalLight, {
          lightShaftOcclusion: enabled,
          occlusionMaskDarkness: darkness,
        })
        .unwrap();
      // L = S + T * surface. Black measures scattering S, white minus black measures T.
      world.set(wall, MeshRenderer, { materials: [black] }).unwrap();
      const dark = await read();
      world.set(wall, MeshRenderer, { materials: [white] }).unwrap();
      const bright = await read();
      const scattering = dark.mean(roi);
      const transmitted = ([0, 1, 2] as const).map((c) => bright.mean(roi, c) - dark.mean(roi, c));
      return { dark, bright, scattering, transmitted };
    };
    const off = await probe(0.05, false);
    const neutral = await probe(1);
    for (const key of ['dark', 'bright'] as const) {
      expect(
        meanDifference(off[key].bytes, neutral[key].bytes, off[key].bytesPerRow, [
          0,
          0,
          WIDTH,
          HEIGHT,
        ]),
      ).toBeLessThan(0.5);
    }
    expect(neutral.dark.lightShafts.occlusion.passNames).toEqual([]);
    const half = await probe(0.5);
    const deep = await probe(0.05);
    expect(neutral.scattering).toBeGreaterThan(half.scattering + 0.001);
    expect(half.scattering).toBeGreaterThan(deep.scattering + 0.001);
    for (const t of neutral.transmitted) {
      expect(t).toBeGreaterThan(0.05);
      expect(t).toBeLessThan(0.999);
    }
    if (consumer === 'analyticFog' && options.renderPath === 'forward') {
      // The neutral path uses opaque_vertex_fog. Double fog would square T.
      expect(neutral.dark.passes).not.toContain('analytic-fog');
    }
    for (const sample of [half, deep]) {
      const frame = sample.dark;
      expect(frame.lightShafts.occlusion).toMatchObject({
        status: 'active',
        consumers: { [consumer]: true },
      });
      expect(frame.passes).toContain('light-shaft-occlusion-blur-2');
      expect(frame.passes).not.toContain('light-shaft-occlusion-finish');
      expectOrder(frame.passes, ...frame.lightShafts.occlusion.passNames, consumers[consumer]);
      for (const [i, t] of sample.transmitted.entries()) {
        expect(Math.abs(t - (neutral.transmitted[i] ?? Number.NaN))).toBeLessThan(0.015);
      }
      if (consumer !== 'volumetricFog') {
        // Sky just outside the blocker. A volume may itself scatter along a sky ray.
        const sky: Rect = [94, 18, 102, 26];
        expect(neutral.dark.mean(sky)).toBeGreaterThan(0);
        expect(
          meanDifference(neutral.dark.bytes, frame.bytes, frame.bytesPerRow, sky),
        ).toBeLessThan(0.5);
      }
    }
    world.despawn(medium).unwrap();
    const empty = await read();
    expect(empty.lightShafts.occlusion).toMatchObject({
      skipReason: 'no-scattering-consumer',
      passNames: [],
      consumers: { atmosphere: false, analyticFog: false, volumetricFog: false },
    });
    expect(empty.passes.filter((p) => p.startsWith('light-shaft-occlusion-'))).toEqual([]);
  }, 120_000);
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  it.each([
    'rgb',
    'fast',
  ] as const)(`isolates directional fog scatter and transmission on ${backend} %s`, async (aerialPerspectiveQuality) => {
    const { world, sun, assets, box, read } = await scene({ backend, aerialPerspectiveQuality });
    world.spawn({ component: Atmosphere, data: {} }).unwrap();
    const fog = world
      .spawn({
        component: Fog,
        data: {
          density: 0.14,
          heightFalloff: 0,
          color: [0, 0, 0],
          skyOpacity: 1,
        },
      })
      .unwrap();
    world
      .set(sun, DirectionalLight, {
        direction: [0, -0.2, 1],
        lightShaftOcclusion: true,
        occlusionDepthRange: 100,
      })
      .unwrap();
    const wall = box([0, 0, -5], [14, 4, 0.2]);
    const black = assets.create(Materials.unlit([0, 0, 0, 1])).unwrap();
    const white = assets.create(Materials.unlit([1, 1, 1, 1])).unwrap();
    const cone: Rect = [60, 20, 68, 26];
    const side: Rect = [116, 20, 124, 26];
    const sky: Rect = [60, 3, 68, 7];
    const probe = async (material: typeof black, sunScatter: number) => {
      world.set(wall, MeshRenderer, { materials: [material] }).unwrap();
      world.set(fog, Fog, { sunScatter }).unwrap();
      return read();
    };
    // HeightFogCommon.ush integrates the directional term only beyond
    // DirectionalInscatteringStartDistance. The default is 100 m, so the
    // 5 m receiver must not gain directional scatter even with the lobe on.
    const atDefaultStart = await probe(black, 0);
    const beforeStart = await probe(black, 1);
    expect(beforeStart.mean(cone)).toBe(atDefaultStart.mean(cone));
    // Exercise occlusion with the original from-eye, cosine-to-the-eighth lobe.
    world
      .set(fog, Fog, {
        directionalInscatteringStartDistance: 0,
        directionalInscatteringExponent: 8,
        sunScatter: 0,
      })
      .unwrap();
    let previous = Infinity;
    let transmission: number[] | undefined;
    for (const darkness of [1, 0.5, 0.05]) {
      world.set(sun, DirectionalLight, { occlusionMaskDarkness: darkness }).unwrap();
      if (darkness === 1) world.set(wall, MeshRenderer, { materials: [black] }).unwrap();
      const defaults = darkness === 1 ? await read() : undefined;
      const base = await probe(black, 0);
      if (defaults) expect(base.linear).toEqual(defaults.linear);
      const reference = await probe(white, 0);
      const dark = await probe(black, 1);
      const bright = await probe(white, 1);
      // Subtract the unmodified atmosphere at the same mask strength.
      const gain = (area: Rect) => dark.mean(area) - base.mean(area);
      expect(gain(cone)).toBeLessThan(previous - 0.02);
      expect(gain(cone)).toBeGreaterThan(0);
      previous = gain(cone);
      transmission ??= ([0, 1, 2] as const).map(
        (c) => reference.mean(cone, c) - base.mean(cone, c),
      );
      for (const c of [0, 1, 2] as const) {
        const t = transmission[c] ?? Number.NaN;
        expect(t).toBeGreaterThan(0.3);
        expect(t).toBeLessThan(0.7);
        expect(Math.abs(bright.mean(cone, c) - dark.mean(cone, c) - t)).toBeLessThan(0.01);
      }
      expect(dark.passes).toContain(consumers.atmosphere);
      if (darkness === 1) {
        expect(gain(cone)).toBeGreaterThan(0.2);
        expect(gain(cone)).toBeGreaterThan(5 * Math.abs(gain(side)));
        expect(gain(sky)).toBeGreaterThan(0.1);
        world.set(fog, Fog, { skyOpacity: 0 }).unwrap();
        const clear = await probe(black, 0);
        const lit = await probe(black, 1);
        expect(lit.mean(sky)).toBe(clear.mean(sky));
        world.set(fog, Fog, { skyOpacity: 1 }).unwrap();
      } else {
        expectOrder(dark.passes, 'light-shaft-occlusion-blur-2', consumers.atmosphere);
      }
    }
  }, 120_000);

  it.each([
    'manual',
    'auto',
  ] as const)(`keeps a 100,000 lux sky detailed with %s exposure on ${backend}`, async (source) => {
    const { world, camera, sun, read } = await scene({ backend });
    world.spawn({ component: Atmosphere, data: {} }).unwrap();
    world.set(sun, DirectionalLight, { intensity: 100_000 }).unwrap();
    const daylightGain = 1 / 5000;
    // The histogram meters the whole sky. Limit log2(gain) to protect the sunlit region.
    world
      .set(camera, Camera, {
        exposure: daylightGain,
        ...(source === 'auto'
          ? {
              exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
              compensationEv: 0,
              rangeEv: [-18, Math.log2(daylightGain)],
            }
          : {}),
      })
      .unwrap();
    // Let the previous frame publish the eye adaptation buffer.
    await read();
    const off = await read();
    world.set(sun, DirectionalLight, { lightShaftBloom: true }).unwrap();
    const on = await read();
    expect(on.lightShafts.bloom.exposureSource).toBe(source);
    if (source === 'auto') expect(on.passes.some((p) => p.includes('auto-exposure'))).toBe(true);
    const near: Rect = [48, 14, 56, 22];
    expect(on.mean(near)).toBeGreaterThan(off.mean(near) * 1.01);
    // Exclude the solar disc. A white sky cannot retain this much headroom.
    let clipped = 0;
    for (let y = 14; y < 22; y++)
      for (let x = 48; x < 56; x++) {
        const i = y * on.bytesPerRow + x * 4;
        if (Math.min(...on.bytes.subarray(i, i + 3)) >= 250) clipped++;
      }
    expect(clipped).toBeLessThan(8);
    expect(meanDifference(on.bytes, off.bytes, on.bytesPerRow, near)).toBeGreaterThan(0.5);
    if (source === 'auto') {
      // A cap in exposed space makes the inverse gain visible in the HDR contribution.
      world.set(sun, DirectionalLight, { bloomMaxBrightness: 0.1 }).unwrap();
      const capped = await read();
      world.set(camera, Camera, { compensationEv: 1 }).unwrap();
      await read();
      const biased = await read();
      expect(biased.mean(near)).toBeGreaterThan(off.mean(near));
      expect(biased.mean(near)).toBeLessThan(capped.mean(near));
    }
  }, 120_000);

  it(`moves only the radial origin and preserves both additive lights on ${backend}`, async () => {
    const { world, sun, box, read } = await scene({ backend });
    const diffuse = Materials.standard({ baseColor: [0.7, 0.7, 0.7, 1], roughness: 1 });
    box([0, -1.1, -5], [18, 0.2, 12], diffuse);
    box([0, -0.3, -4], [0.6, 1.4, 0.6], diffuse);
    world
      .set(sun, DirectionalLight, { castShadow: true, shadowDistance: 15, bloomTint: [1, 0, 0] })
      .unwrap();
    const left: Rect = [39, 11, 45, 17];
    const right: Rect = [83, 11, 89, 17];
    const mirror = [-0.35, -0.3, 0.89];
    const off = await read();
    world.set(sun, DirectionalLight, { lightShaftBloom: true }).unwrap();
    const first = await read();
    world.set(sun, DirectionalLight, { lightShaftOverrideDirection: mirror }).unwrap();
    const shifted = await read();
    expect(first.mean(left, 0)).toBeGreaterThan(shifted.mean(left, 0) + 0.05);
    expect(shifted.mean(right, 0)).toBeGreaterThan(first.mean(right, 0) + 0.05);
    // Red-only bloom leaves green as an independent view of the lit floor and shadow.
    world.set(sun, DirectionalLight, { castShadow: false }).unwrap();
    const unshadowed = await read();
    let shadowPixels = 0;
    let litPixels = 0;
    let maxChange = 0;
    for (let y = 49; y < 63; y++)
      for (let x = 8; x < 120; x++) {
        const g = first.pixel(x, y)[1];
        if (unshadowed.pixel(x, y)[1] - g > 0.025) shadowPixels++;
        if (g > 0.05) litPixels++;
        maxChange = Math.max(maxChange, Math.abs(g - shifted.pixel(x, y)[1]));
      }
    expect(shadowPixels).toBeGreaterThan(5);
    expect(litPixels).toBeGreaterThan(50);
    expect(maxChange).toBeLessThan(0.005);

    world
      .set(sun, DirectionalLight, {
        castShadow: true,
        lightShaftOverrideDirection: [0, 0, 0],
        lightShaftBloom: false,
      })
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: mirror,
          castShadow: false,
          lightShaftBloom: true,
          bloomTint: [0, 0, 1],
        },
      })
      .unwrap();
    const second = await read();
    world.set(sun, DirectionalLight, { lightShaftBloom: true }).unwrap();
    const both = await read();
    expect(both.lightShafts.bloom.activeLightCount).toBe(2);
    expectOrder(
      both.passes,
      'light-shaft-bloom-apply',
      'light-shaft-bloom-1-downsample',
      'light-shaft-bloom-1-apply',
    );
    expect(first.mean(left, 0)).toBeGreaterThan(off.mean(left, 0) + 0.05);
    expect(second.mean(right, 2)).toBeGreaterThan(off.mean(right, 2) + 0.05);
    expect(both.mean(left, 0)).toBeCloseTo(first.mean(left, 0), 2);
    expect(both.mean(right, 2)).toBeCloseTo(second.mean(right, 2), 2);
  }, 120_000);
}
