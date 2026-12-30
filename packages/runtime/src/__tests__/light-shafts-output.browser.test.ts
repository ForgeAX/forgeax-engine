import {
  ANTIALIAS_NONE,
  ANTIALIAS_TAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  Atmosphere,
  Camera,
  DepthOfField,
  DirectionalLight,
  Fog,
  FogModeValue,
  Materials,
  MeshRenderer,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  addVolume,
  expectOrder,
  HEIGHT,
  meanDifference,
  type Rect,
  SUN_DIRECTION,
  scene,
  WIDTH,
} from './light-shafts.fixture';

it.each([
  'fast',
  'rgb',
  'fog',
] as const)('accumulates occlusion before main TAA and converges live darkness edits (%s)', async (mode) => {
  const { world, sun, box, read, step, assets } = await scene({
    backend: 'webgpu',
    renderPath: 'deferred',
    antialias: ANTIALIAS_TAA,
    aerialPerspectiveQuality: mode === 'fast' ? 'fast' : 'rgb',
  });
  if (mode !== 'fog') world.spawn({ component: Atmosphere, data: {} }).unwrap();
  world
    .spawn({
      component: Fog,
      data: { mode: FogModeValue.linear, near: 0, far: 10, color: [0.8, 0.8, 0.8] },
    })
    .unwrap();
  const wall = box([0, 0, -6], [9, 5, 0.1]);
  const black = assets.create(Materials.unlit([0, 0, 0, 1])).unwrap();
  world.set(wall, MeshRenderer, { materials: [black] }).unwrap();
  world
    .set(sun, DirectionalLight, {
      direction: [0, 0, 1],
      lightShaftOcclusion: true,
      occlusionDepthRange: 80,
      occlusionMaskDarkness: 0.04,
      lightShaftBloom: false,
    })
    .unwrap();
  const region: Rect = [59, 27, 69, 37];
  for (let i = 0; i < 136; i++) await step();
  const dark = await read();
  world.set(sun, DirectionalLight, { occlusionMaskDarkness: 0.73 }).unwrap();
  for (let i = 0; i < 32; i++) await step();
  const bright = await read();
  expect(bright.mean(region)).toBeGreaterThan(dark.mean(region) + 0.15);
  expect(bright.passes).not.toContain('light-shaft-occlusion-apply');
  expect(bright.passes).not.toContain('light-shaft-occlusion-taa');
  expectOrder(
    bright.passes,
    'light-shaft-occlusion-downsample',
    'light-shaft-occlusion-blur-2',
    mode === 'fog' ? 'analytic-fog' : 'atmosphere-opaque-composition',
    'taa-resolve',
  );
  world.set(sun, DirectionalLight, { occlusionMaskDarkness: 0.04 }).unwrap();
  for (let i = 0; i < 32; i++) await step();
  expect((await read()).mean(region)).toBeCloseTo(dark.mean(region), 2);
}, 120_000);

it('does not apply old aerial scattering when the fog pass becomes empty', async () => {
  const { world, sun, box, read, step, assets, camera } = await scene({
    backend: 'webgpu',
    renderPath: 'deferred',
    antialias: ANTIALIAS_TAA,
    aerialPerspectiveQuality: 'fast',
  });
  const sky = world.spawn({ component: Atmosphere, data: {} }).unwrap();
  world.set(camera, Camera, { far: 10000, near: 1 }).unwrap();
  world
    .set(sun, DirectionalLight, {
      direction: [0, -0.12, 1],
      intensity: 14,
      lightShaftOcclusion: true,
      occlusionMaskDarkness: 0.04,
      occlusionDepthRange: 4000,
      lightShaftBloom: false,
    })
    .unwrap();
  const wall = box([0, 0, -650], [800, 600, 12]);
  world
    .set(wall, MeshRenderer, {
      materials: [assets.create(Materials.unlit([0.2, 0.2, 0.2, 1])).unwrap()],
    })
    .unwrap();
  for (let i = 0; i < 32; i++) await step();
  const active = await read();
  expect(active.passes).not.toContain('light-shaft-occlusion-apply');
  expectOrder(
    active.passes,
    'light-shaft-occlusion-blur-2',
    'atmosphere-opaque-composition',
    'taa-resolve',
  );
  world.set(sky, Atmosphere, { aerialPerspectiveDistanceScale: 0 }).unwrap();
  for (let i = 0; i < 16; i++) await step();
  const empty = await read();
  world.set(sun, DirectionalLight, { occlusionMaskDarkness: 0.73 }).unwrap();
  for (let i = 0; i < 16; i++) await step();
  const other = await read();
  const region: Rect = [56, 24, 72, 40];
  expect(Math.abs(empty.mean(region) - other.mean(region))).toBeLessThan(0.015);
  world.set(sky, Atmosphere, { aerialPerspectiveDistanceScale: 1 }).unwrap();
  world.set(camera, Camera, { historyVersion: 1 }).unwrap();
  const restored = await read();
  expect(restored.mean(region)).toBeGreaterThan(0);
  expect(Number.isFinite(restored.mean(region))).toBe(true);
}, 120_000);

it('stabilizes both additive shaft colors through native TAA and settles cleanly across a live shutdown', async () => {
  const { world, sun, read, step } = await scene({
    backend: 'webgpu',
    renderPath: 'deferred',
    antialias: ANTIALIAS_TAA,
  });
  world.set(sun, DirectionalLight, { lightShaftBloom: false, bloomTint: [1, 0, 0] }).unwrap();
  const other = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.35, -0.3, 0.89],
        castShadow: false,
        lightShaftBloom: false,
        bloomTint: [0, 0, 1],
      },
    })
    .unwrap();
  for (let i = 0; i < 32; i++) await step();
  const base = await read();
  world.set(sun, DirectionalLight, { lightShaftBloom: true }).unwrap();
  world.set(other, DirectionalLight, { lightShaftBloom: true }).unwrap();
  for (let i = 0; i < 16; i++) await step();
  const on = await read();
  expectOrder(
    on.passes,
    'light-shaft-bloom-downsample',
    'light-shaft-bloom-blur-2',
    'light-shaft-bloom-apply',
    'light-shaft-bloom-1-downsample',
    'light-shaft-bloom-1-blur-2',
    'light-shaft-bloom-1-apply',
    'taa-resolve',
  );
  const left: Rect = [39, 11, 45, 17],
    right: Rect = [83, 11, 89, 17];
  expect(on.mean(left, 0)).toBeGreaterThan(base.mean(left, 0) + 0.05);
  expect(on.mean(right, 2)).toBeGreaterThan(base.mean(right, 2) + 0.05);
  world.set(sun, DirectionalLight, { bloomScale: 0 }).unwrap();
  world.set(other, DirectionalLight, { bloomScale: 0 }).unwrap();
  for (let i = 0; i < 96; i++) await step();
  const released = await read();
  expect(released.passes).not.toContain('light-shaft-bloom-apply');
  expect(released.mean(left, 0)).toBeCloseTo(base.mean(left, 0), 2);
  expect(released.mean(right, 2)).toBeCloseTo(base.mean(right, 2), 2);
}, 120_000);

it.each([
  { backend: 'webgpu', renderPath: 'forward', antialias: ANTIALIAS_TAA },
  { backend: 'webgpu', renderPath: 'deferred', antialias: ANTIALIAS_TEMPORAL_UPSCALER },
] as const)('orders shaft passes around volume, DoF and temporal resolve on $renderPath', async (options) => {
  const s = await scene(options);
  const { world, sun, box, camera, read } = s;
  box([0, 0, -5], [1, 2, 1]);
  addVolume(s);
  world.spawn({ component: Atmosphere, data: {} }).unwrap();
  world
    .addComponent(camera, {
      component: DepthOfField,
      data: { focusDistance: 4, fStop: 2, maxRadiusPixels: 8 },
    })
    .unwrap();
  world.set(sun, DirectionalLight, { lightShaftOcclusion: true }).unwrap();
  await read();
  const before = await read();
  world.set(sun, DirectionalLight, { lightShaftBloom: true }).unwrap();
  await read();
  const {
    passes,
    lightShafts: { occlusion, bloom },
  } = await read();
  expect(occlusion.passNames).not.toContain('light-shaft-occlusion-taa');
  expect(bloom.passNames).not.toContain('light-shaft-bloom-taa');
  expect(passes).not.toContain('light-shaft-occlusion-apply');
  expect(passes.some((name) => name.startsWith('light-shaft-') && name.endsWith('-taa'))).toBe(
    false,
  );
  const native = options.antialias === ANTIALIAS_TAA;
  expectOrder(
    passes,
    ...occlusion.passNames,
    'atmosphere-opaque-composition',
    'volume-composite',
    ...bloom.passNames,
    'dof-coc',
    'dof-composite',
    ...(native ? ['taa-resolve'] : ['temporal-upscaler-analyze', 'temporal-upscaler-reconstruct']),
  );
  const firstTemporalIndex = passes.findIndex(
    (name) => name === 'taa-resolve' || name.startsWith('temporal-upscaler-analyze'),
  );
  expect(firstTemporalIndex).toBeGreaterThan(-1);
  expect(passes.indexOf(bloom.passNames.at(-1) ?? '')).toBeLessThan(firstTemporalIndex);
  // Allow unrelated copies already in the baseline, including readback.
  const copies = (names: readonly string[]) => names.filter((name) => /copy|blit/i.test(name));
  expect(copies(passes)).toEqual(copies(before.passes));
  expect(
    passes
      .slice(passes.indexOf('volume-composite') + 1, passes.indexOf('dof-coc'))
      .filter((name) => name.startsWith('light-shaft-')),
  ).toEqual(bloom.passNames);
}, 120_000);

it.each([
  'webgpu',
  'webgl2',
] as const)('reduces temporal variance behind a fine grating through main TAA on %s', async (backend) => {
  async function variance(antialias: number) {
    const { world, sun, camera, box, read, step } = await scene({
      backend,
      antialias,
    });
    world
      .set(sun, DirectionalLight, { direction: [0, 0, 1], lightShaftBloom: true, bloomScale: 1 })
      .unwrap();
    // One pixel bars at a three pixel pitch. The ROI lies beyond the last bar.
    const pitch = (4 * Math.tan(Math.PI / 6) * 2) / HEIGHT;
    for (let i = -4; i <= 4; i++) box([3 * i * pitch, 0, -4], [pitch, 3, 0.02]);
    const roi: Rect = [80, 24, 96, 40];
    const samples: number[][] = [];
    const warmup = 64;
    const windowSize = 16;
    for (let i = 0; i < warmup + windowSize; i++) {
      world
        .set(camera, Transform, { pos: [pitch * 0.45 * Math.sin(((i % 4) * Math.PI) / 2), 0, 0] })
        .unwrap();
      if (i < warmup) {
        await step();
        continue;
      }
      const frame = await read();
      const { bloom } = frame.lightShafts;
      expect(bloom).not.toHaveProperty('taaActive');
      expect(bloom).not.toHaveProperty('historyPoolSlots');
      expect(frame.lightShafts).not.toHaveProperty('historyPoolSlots');
      expect(bloom.extent).toEqual({ width: WIDTH / 2, height: HEIGHT / 2 });
      expect(frame.passes).not.toContain('light-shaft-bloom-taa');
      if (antialias === ANTIALIAS_TAA) {
        expectOrder(frame.passes, ...bloom.passNames, 'taa-resolve');
      } else {
        expect(frame.passes).not.toContain('taa-resolve');
      }
      const values: number[] = [];
      for (let y = roi[1]; y < roi[3]; y++)
        for (let x = roi[0]; x < roi[2]; x++) values.push(frame.pixel(x, y)[1]);
      samples.push(values);
    }
    // Average per-pixel temporal variance, excluding the static spatial gradient.
    const count = (roi[2] - roi[0]) * (roi[3] - roi[1]);
    let total = 0;
    let brightness = 0;
    for (let j = 0; j < count; j++) {
      const mean = samples.reduce((sum, row) => sum + (row[j] ?? Number.NaN), 0) / samples.length;
      brightness += mean;
      for (const row of samples) total += ((row[j] ?? Number.NaN) - mean) ** 2;
    }
    // A missing shaft over the clear sky would also have low variance.
    expect(brightness / count).toBeGreaterThan(1.1);
    let steps = 0;
    for (let i = 1; i < samples.length; i++) {
      for (let j = 0; j < count; j++) {
        steps += ((samples[i]?.[j] ?? Number.NaN) - (samples[i - 1]?.[j] ?? Number.NaN)) ** 2;
      }
    }
    return {
      flicker: steps / (count * (samples.length - 1)),
      settled: total / (count * samples.length),
    };
  }
  const raw = await variance(ANTIALIAS_NONE);
  const filtered = await variance(ANTIALIAS_TAA);
  expect(raw.settled).toBeGreaterThan(0);
  const diagnostics = JSON.stringify({ raw, filtered });
  expect(filtered.flicker, diagnostics).toBeLessThan(raw.flicker);
  expect(filtered.settled, diagnostics).toBeLessThan(raw.settled);
}, 120_000);

it.each([
  'webgpu',
  'webgl2',
] as const)('keeps fused occlusion finish, 12-tap unroll and bloom early-out within 1 LSB on %s', async (backend) => {
  async function runVariant(blurPasses: number, numSamples: number) {
    const s = await scene({
      backend,
      antialias: ANTIALIAS_TAA,
      blurPasses,
      numSamples,
      firstPassDistance: 0.01,
    });
    s.world.spawn({ component: Atmosphere, data: {} }).unwrap();
    const blocker = s.box([0, 0, -5], [14, 9, 0.2]);
    s.world
      .set(s.sun, DirectionalLight, {
        direction: [...SUN_DIRECTION],
        lightShaftOcclusion: true,
        occlusionMaskDarkness: 0.08,
        occlusionDepthRange: 50,
      })
      .unwrap();
    await s.step();
    return { ...s, blocker };
  }

  const standalone = await runVariant(0, 12);
  const fused12 = await runVariant(1, 12);
  const fused16 = await runVariant(1, 16);
  const f0 = await standalone.read();
  const f12 = await fused12.read();
  const f16 = await fused16.read();

  expect(f0.passes).toContain('light-shaft-occlusion-finish');
  expect(f12.passes).toContain('light-shaft-occlusion-blur-0');
  expect(f12.passes).not.toContain('light-shaft-occlusion-finish');
  const maskPasses = ['light-shaft-occlusion-downsample', 'light-shaft-occlusion-blur-0'];
  expect(f12.passes).not.toContain('light-shaft-occlusion-taa');
  expect(f12.passes).not.toContain('light-shaft-occlusion-apply');
  expectOrder(f12.passes, ...maskPasses, 'atmosphere-opaque-composition', 'taa-resolve');
  expect(f12.lightShafts.occlusion.passNames).toEqual(maskPasses);

  const interior: Rect = [54, 24, 74, 40];
  expect(meanDifference(f0.bytes, f12.bytes, f0.bytesPerRow, interior)).toBeLessThan(0.5);
  expect(meanDifference(f16.bytes, f12.bytes, f16.bytesPerRow, interior)).toBeLessThan(0.5);

  // Despawn foreground blocker so sky is exposed, then verify Bloom early-out (distSq >= 0.25) & TAA zero-area bypass
  standalone.world.despawn(standalone.blocker).unwrap();
  standalone.world
    .set(standalone.sun, DirectionalLight, {
      lightShaftOcclusion: false,
      lightShaftBloom: false,
      bloomScale: 0.8,
    })
    .unwrap();
  await standalone.step();
  const bloomOff = await standalone.read();
  standalone.world
    .set(standalone.sun, DirectionalLight, {
      lightShaftBloom: true,
    })
    .unwrap();
  for (let i = 0; i < 7; i++) await standalone.step();
  const bloomOn = await standalone.read();
  const outsideRadius: Rect = [104, 24, 126, 60];
  const nearOrigin: Rect = [38, 10, 48, 18];
  expect(
    meanDifference(bloomOff.bytes, bloomOn.bytes, bloomOff.bytesPerRow, outsideRadius),
  ).toBeLessThan(0.5);
  expect(
    meanDifference(bloomOff.bytes, bloomOn.bytes, bloomOff.bytesPerRow, nearOrigin),
  ).toBeGreaterThan(1.0);
}, 120_000);

it('suppresses static fine-foliage occlusion jitter through main TAA and applies pre-TAA bloom edits cleanly', async () => {
  const s = await scene({
    backend: 'webgpu',
    renderPath: 'deferred',
    antialias: ANTIALIAS_TAA,
  });
  s.world.spawn({ component: Atmosphere, data: {} }).unwrap();
  s.world
    .set(s.sun, DirectionalLight, {
      direction: [0, 0, 1],
      intensity: 8,
      lightShaftOcclusion: true,
      occlusionMaskDarkness: 0.05,
      occlusionDepthRange: 60,
      lightShaftBloom: false,
      bloomScale: 1.0,
      bloomMaxBrightness: 12,
    })
    .unwrap();
  // Fine foliage bars across the central solar disc; sample the projected radial shaft streak beyond the bars
  const pitch = (4 * Math.tan(Math.PI / 6) * 2) / HEIGHT;
  for (let i = -4; i <= 4; i++) {
    s.box([2.5 * i * pitch, 0, -4], [0.85 * pitch, 2.8, 0.02]);
  }
  for (let i = 0; i < 96; i++) await s.step();
  const occFrames: Uint8Array[] = [];
  let bytesPerRow = WIDTH * 4;
  for (let i = 0; i < 16; i++) {
    const f = await s.read();
    bytesPerRow = f.bytesPerRow;
    occFrames.push(f.bytes);
  }
  const shaftRoi: Rect = [84, 20, 108, 44];
  let occAdjDiff = 0;
  for (let i = 1; i < occFrames.length; i++) {
    occAdjDiff += meanDifference(
      occFrames[i - 1] as Uint8Array,
      occFrames[i] as Uint8Array,
      bytesPerRow,
      shaftRoi,
    );
  }
  expect(occAdjDiff / (occFrames.length - 1)).toBeLessThan(1.0);

  // Enable pre-temporal Bloom (after-transparent order before taa-resolve) on normal-width occluders and verify live edits
  s.world.set(s.sun, DirectionalLight, { lightShaftBloom: true }).unwrap();
  for (let i = 0; i < 16; i++) await s.step();
  const settled = await s.read();
  expect(
    settled.passes.some((name) => name.startsWith('light-shaft-') && name.endsWith('-taa')),
  ).toBe(false);
  expect(settled.passes).not.toContain('light-shaft-occlusion-apply');
  expectOrder(
    settled.passes,
    'light-shaft-occlusion-downsample',
    'light-shaft-occlusion-blur-2',
    'atmosphere-opaque-composition',
    'light-shaft-bloom-downsample',
    'light-shaft-bloom-blur-2',
    'light-shaft-bloom-apply',
    'taa-resolve',
  );

  // Live parameter & manual exposure edits without touching Camera.historyVersion must not produce a flash
  s.world
    .set(s.sun, DirectionalLight, {
      bloomScale: 1.05,
      occlusionMaskDarkness: 0.07,
      bloomTint: [1, 0.96, 0.9],
    })
    .unwrap();
  const edited1 = await s.read();
  const edited2 = await s.read();
  expect(meanDifference(settled.bytes, edited1.bytes, bytesPerRow, shaftRoi)).toBeLessThan(8.0);
  expect(meanDifference(edited1.bytes, edited2.bytes, bytesPerRow, shaftRoi)).toBeLessThan(8.0);

  // Manual exposure adjustment uses PreExposure / HistoryPreExposureCorrection without spike
  s.world.set(s.camera, Camera, { exposure: 1.08 }).unwrap();
  const exp1 = await s.read();
  const exp2 = await s.read();
  expect(meanDifference(exp1.bytes, exp2.bytes, bytesPerRow, shaftRoi)).toBeLessThan(8.0);
}, 120_000);

it('converges stationary 16-frame pixel deltas across sky, sun disc, occluder edge, and light shaft under main TAA', async () => {
  function regionFrameDeltaStats(
    frames: readonly Uint8Array[],
    bytesPerRow: number,
    [x0, y0, x1, y1]: Rect,
  ): { maxDelta: number; p99Delta: number; meanDelta: number } {
    const deltas: number[] = [];
    let sum = 0;
    let maxDelta = 0;
    for (let f = 1; f < frames.length; f++) {
      const prev = frames[f - 1] as Uint8Array;
      const curr = frames[f] as Uint8Array;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          let pxMax = 0;
          for (let c = 0; c < 3; c++) {
            const idx = y * bytesPerRow + x * 4 + c;
            const d = Math.abs((curr[idx] ?? 0) - (prev[idx] ?? 0));
            if (d > pxMax) pxMax = d;
          }
          deltas.push(pxMax);
          sum += pxMax;
          if (pxMax > maxDelta) maxDelta = pxMax;
        }
      }
    }
    deltas.sort((a, b) => a - b);
    const p99Idx = Math.min(deltas.length - 1, Math.max(0, Math.ceil(deltas.length * 0.99) - 1));
    const p99Delta = deltas[p99Idx] ?? 0;
    return {
      maxDelta,
      p99Delta,
      meanDelta: deltas.length > 0 ? sum / deltas.length : 0,
    };
  }

  async function runStationary16(
    antialias: number,
    lightShaftBloom: boolean,
    warmupFrames: number,
  ) {
    const s = await scene({
      backend: 'webgpu',
      renderPath: 'deferred',
      antialias,
    });
    s.world.spawn({ component: Atmosphere, data: {} }).unwrap();
    s.world
      .set(s.sun, DirectionalLight, {
        direction: [...SUN_DIRECTION],
        intensity: 8,
        lightShaftOcclusion: true,
        occlusionMaskDarkness: 0.05,
        occlusionDepthRange: 60,
        lightShaftBloom,
        bloomScale: 0.9,
        bloomMaxBrightness: 12,
      })
      .unwrap();
    // Occluder grating across sun direction (sun sits near x ~ 42, y ~ 13 on 128x64)
    const pitch = (4 * Math.tan(Math.PI / 6) * 2) / HEIGHT;
    for (let i = -2; i <= 2; i++) {
      s.box([-1.1 + 4.5 * i * pitch, 0.75, -4], [2.4 * pitch, 1.4, 0.04]);
    }
    for (let i = 0; i < warmupFrames; i++) await s.step();
    const frames: Uint8Array[] = [];
    let bytesPerRow = WIDTH * 4;
    for (let i = 0; i < 16; i++) {
      const f = await s.read();
      bytesPerRow = f.bytesPerRow;
      frames.push(f.bytes);
    }
    const fullScreen: Rect = [0, 0, WIDTH, HEIGHT];
    const skyRoi: Rect = [92, 4, 124, 24];
    const sunDiscRoi: Rect = [38, 10, 48, 18];
    const occluderEdgeRoi: Rect = [24, 8, 56, 30];
    const shaftRoi: Rect = [56, 18, 86, 42];
    return {
      full: regionFrameDeltaStats(frames, bytesPerRow, fullScreen),
      sky: regionFrameDeltaStats(frames, bytesPerRow, skyRoi),
      sunDisc: regionFrameDeltaStats(frames, bytesPerRow, sunDiscRoi),
      occluderEdge: regionFrameDeltaStats(frames, bytesPerRow, occluderEdgeRoi),
      shaft: regionFrameDeltaStats(frames, bytesPerRow, shaftRoi),
    };
  }

  const taaOff = await runStationary16(ANTIALIAS_NONE, true, 16);
  const taaOnOcclusion = await runStationary16(ANTIALIAS_TAA, false, 96);
  const taaOnPreBloom = await runStationary16(ANTIALIAS_TAA, true, 96);
  const summary = JSON.stringify({ taaOff, taaOnOcclusion, taaOnPreBloom });

  // Gate A: Main TAA OFF baseline has zero stationary inter-frame jitter across all pixels
  expect(taaOff.full.maxDelta, summary).toBe(0);

  // Gate B: Main TAA ON stabilizes pre-TAA Occlusion across full screen, sky, shaft, occluder edge, and grated sun disc once settled (96 frames)
  expect(taaOnOcclusion.full.p99Delta, summary).toBeLessThanOrEqual(2);
  expect(taaOnOcclusion.full.meanDelta, summary).toBeLessThan(0.25);
  expect(taaOnOcclusion.sky.p99Delta, summary).toBeLessThanOrEqual(1);
  expect(taaOnOcclusion.shaft.p99Delta, summary).toBeLessThanOrEqual(2);
  expect(taaOnOcclusion.occluderEdge.p99Delta, summary).toBeLessThanOrEqual(3);
  expect(taaOnOcclusion.sunDisc.meanDelta, summary).toBeLessThan(1.0);

  // Gate C: With pre-TAA Bloom enabled (after-transparent order, stabilized by main TAA),
  // mean inter-frame delta stays bounded across every region
  expect(taaOnPreBloom.full.meanDelta, summary).toBeLessThan(3.0);
  expect(taaOnPreBloom.sky.meanDelta, summary).toBeLessThan(2.0);
  expect(taaOnPreBloom.sunDisc.meanDelta, summary).toBeLessThan(1.5);
  expect(taaOnPreBloom.occluderEdge.meanDelta, summary).toBeLessThan(2.0);
  expect(taaOnPreBloom.shaft.meanDelta, summary).toBeLessThan(2.5);
}, 120_000);
