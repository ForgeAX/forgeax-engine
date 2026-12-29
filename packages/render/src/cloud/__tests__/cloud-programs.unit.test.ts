import type { KernelPipelineTargets } from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { describe, expect, it } from 'vitest';
import {
  cloudComposeWgsl,
  cloudDepthWgsl,
  cloudReconstructWgsl,
  cloudTraceWgsl,
  cloudVolumeWgsl,
} from '../kernel-wgsl';
import { volumeLayer } from './volume.fixture';

const targets = { extras: {}, extraMeta: {} } as unknown as KernelPipelineTargets;

describe('production cloud programs', () => {
  it('parses and validates the actual module links for PS, CS, reconstruction and composition', async () => {
    const wasm = await ensureReady();
    const failures: string[] = [];
    function check(label: string, source: string) {
      try {
        const valid = wasm.validate(wasm.parse(source));
        valid.free();
      } catch (e) {
        failures.push(`${label}: ${String(e)}`);
      }
    }
    for (const kind of ['checker', 'half', 'quarter'] as const) check(kind, cloudDepthWgsl(kind));
    for (const minMax of [false, true]) {
      check(`reconstruct-${minMax}`, cloudReconstructWgsl(minMax));
      check(
        `refraction-${minMax}`,
        cloudComposeWgsl({ minMax, msaaDepth: false, water: false, refraction: true }, targets),
      );
      for (const msaaDepth of [false, true]) {
        for (const water of [false, true]) {
          check(
            `compose-${[minMax, msaaDepth, water]}`,
            cloudComposeWgsl({ minMax, msaaDepth, water }, targets),
          );
        }
      }
    }
    for (const octaves of [0, 1, 2] as const) {
      const layer = volumeLayer({
        advanced: true,
        octaves,
        conservative: true,
        emptySpaceSkipping: true,
        ground: true,
        grayscale: octaves === 0,
        raymarchShadow: octaves > 0,
        perSamplePhase: octaves === 2,
        overrideAO: true,
      });
      check('empty-space', cloudVolumeWgsl(layer.material, 'empty'));
      check('capture', cloudVolumeWgsl(layer.material, 'capture'));
      for (const [compute, minMax, direct, emptySpace] of [
        [false, false, false, false],
        [false, false, true, false],
        [true, false, false, false],
        [true, true, false, true],
      ] as const) {
        check(
          `trace-${[octaves, compute, minMax, direct, emptySpace]}`,
          cloudTraceWgsl(layer.material, { compute, minMax, direct, emptySpace }, targets),
        );
      }
    }
    expect(failures).toEqual([]);
  });
});
