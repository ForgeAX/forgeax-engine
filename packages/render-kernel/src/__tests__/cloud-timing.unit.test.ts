import { describe, expect, it } from 'vitest';
import {
  type GpuPassTimingFrame,
  type GpuPassTimingMeasuredEntry,
  SkyPass,
} from '../gpu-pass-timing';
import { summarizeSkyGpuPassTiming } from '../host-bridge/contracts/render-contract-types';

function timing(rows: readonly [string, number, number, number?][]): GpuPassTimingFrame {
  const passes: GpuPassTimingMeasuredEntry[] = rows.map(
    ([passName, start, end, viewId = 1], executionIndex) => ({
      status: 'measured',
      passName,
      viewId,
      executionIndex,
      passKind: 'raster',
      measurementSource: 'pass-boundary',
      beginningTick: String(start * 1000),
      endTick: String(end * 1000),
      durationNanoseconds: (end - start) * 1000,
    }),
  );
  return {
    frameId: 25,
    deviceGeneration: 1,
    graphGeneration: 3,
    timestampPeriodNanoseconds: 1,
    passCapacity: 64,
    executedPassCount: rows.length,
    measuredPassCount: rows.length,
    droppedPassCount: 0,
    measuredPassNanoseconds: passes.reduce((s, p) => s + p.durationNanoseconds, 0),
    passes,
    backendKind: 'webgpu',
    schemaVersion: '1.0',
  };
}

describe('cloud timestamp groups', () => {
  it('counts the three main intervals once and keeps depth, shadows, capture and fog separate', () => {
    const value = summarizeSkyGpuPassTiming(
      timing([
        [SkyPass.cloudDepthChecker, 0, 25],
        [SkyPass.cloudTrace, 25, 4525],
        [SkyPass.cloudReconstruction, 4515, 4625],
        [SkyPass.cloudRefraction, 4625, 4675],
        [SkyPass.cloudResolve, 4700, 5100],
        ['cloud-shadow-0-trace', 5100, 5200],
        ['cloud-sky-ao-filter', 5200, 5300],
        ['kernel.atmosphere-sky.ibl-cloud-face-0', 5300, 5600],
        ['kernel.atmosphere-sky.ibl-pmrem-m3-f0', 5600, 5800],
        ['volume-scatter', 5800, 6300],
        ['atmosphere-background + atmosphere-opaque-composition', 6300, 6400],
        ['temporal-upscaler-reconstruct', 6400, 8400],
      ]),
    );
    expect(value.mainCloud).toEqual({ status: 'ready', passCount: 3, milliseconds: 5 });
    expect(value.cloudDepth).toMatchObject({ milliseconds: 0.025 });
    expect(value.cloudShadow).toMatchObject({ milliseconds: 0.1 });
    expect(value.cloudSkyAO).toMatchObject({ milliseconds: 0.1 });
    expect(value.skyCapture).toMatchObject({ milliseconds: 0.5 });
    expect(value.volumetricFog).toMatchObject({ milliseconds: 0.5 });
    expect(value.cloud).toMatchObject({ milliseconds: 5.575 });
    expect(value.completeSky).toMatchObject({ milliseconds: 6.375 });
  });
  it('charges aerial capture to its cloud producer and excludes a standalone lower hemisphere', () => {
    const lower: [string, number, number] = ['kernel.atmosphere-sky.ibl-lower-hemisphere-0', 0, 40];
    const skyOnly = summarizeSkyGpuPassTiming(timing([lower]));
    expect(skyOnly.cloud).toEqual({ status: 'unavailable', reason: 'no-selected-passes' });
    expect(skyOnly.skyCapture).toMatchObject({ passCount: 1, milliseconds: 0.04 });
    const captured = summarizeSkyGpuPassTiming(
      timing([
        lower,
        ['kernel.atmosphere-sky.ibl-cloud-lut-aerial-360', 50, 80],
        ['kernel.atmosphere-sky.ibl-cloud-face-0', 70, 120],
        ['kernel.atmosphere-sky.ibl-cloud-compose-0', 120, 150],
      ]),
    );
    expect(captured.cloud).toMatchObject({ passCount: 3, milliseconds: 0.1 });
    expect(captured.skyCapture).toMatchObject({ passCount: 4, milliseconds: 0.14 });
    expect(captured.mainCloud.status).toBe('unavailable');
  });
  it('attributes the high-quality aerial pass only to the inclusive cloud group', () => {
    const groups = summarizeSkyGpuPassTiming(
      timing([
        [SkyPass.cloudTrace, 0, 3600],
        [SkyPass.cloudAerialPerspective, 3600, 3850],
        [SkyPass.cloudReconstruction, 3850, 4050],
        [SkyPass.cloudResolve, 4050, 4400],
      ]),
    );
    expect(groups.mainCloud).toEqual({ status: 'ready', passCount: 3, milliseconds: 4.15 });
    expect(groups.cloud).toEqual({ status: 'ready', passCount: 4, milliseconds: 4.4 });
    expect(groups.completeSky).toEqual(groups.cloud);
  });

  it('rejects incomplete, ambiguous, zero and dropped measurements', () => {
    const partial = timing([[SkyPass.cloudTrace, 0, 5]]);
    expect(summarizeSkyGpuPassTiming(partial).mainCloud.status).toBe('unavailable');
    const mixed = timing([
      [SkyPass.cloudTrace, 0, 5],
      [SkyPass.cloudReconstruction, 5, 6],
      [SkyPass.cloudResolve, 6, 7],
      [SkyPass.cloudTrace, 8, 9, 2],
    ]);
    expect(summarizeSkyGpuPassTiming(mixed).mainCloud.status).toBe('unavailable');
    expect(summarizeSkyGpuPassTiming(mixed, 1).mainCloud.status).toBe('ready');
    expect(summarizeSkyGpuPassTiming({ ...mixed, droppedPassCount: 1 }).cloud.status).toBe(
      'unavailable',
    );
    const zero = timing([
      [SkyPass.cloudTrace, 0, 5],
      [SkyPass.cloudReconstruction, 5, 5],
      [SkyPass.cloudResolve, 6, 7],
    ]);
    expect(summarizeSkyGpuPassTiming(zero).mainCloud).toEqual({
      status: 'unavailable',
      reason: 'timestamp-resolution',
    });
  });
});
