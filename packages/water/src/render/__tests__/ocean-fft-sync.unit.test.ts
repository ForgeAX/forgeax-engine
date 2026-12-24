import { World } from '@forgeax/engine-ecs';
import type { TextureId } from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type {
  WaterOceanFftInput,
  WaterOceanFftKernelFeatureHandle,
} from '../ocean-fft-kernel-feature';
import {
  EcsWaterOceanSync,
  WATER_OCEAN_FFT_RESOURCE,
  type WaterOceanFftWorldState,
  type WaterOceanSyncHostAdapter,
} from '../water-ocean-sync';

function createFakeOceanHost() {
  let validOutput = false;
  let lastInput: WaterOceanFftInput | undefined;
  const enabledCalls: boolean[] = [];

  const handle: WaterOceanFftKernelFeatureHandle = {
    mode: 'compute',
    feature: {
      name: 'kernel.water-ocean-fft',
      stage: 'before-shadow',
      enabled: false,
      install: () => ok(undefined),
    },
    set(input) {
      lastInput = input;
      if (input && !input.paused) {
        validOutput = true;
      }
      return ok(undefined);
    },
    output() {
      return {
        normalHeight: 11 as TextureId,
        displacement: 12 as TextureId,
        spectrum: 13 as TextureId,
        size: 64,
        domainLengthM: 200,
        valid: validOutput,
      };
    },
    inspect: () => ({
      mode: 'compute',
      size: 64,
      bytes: 64 * 64 * 64,
      spectrumBuilds: validOutput ? 1 : 0,
      transforms: validOutput && !lastInput?.paused ? 1 : 0,
    }),
    dispose() {},
  };

  const host: WaterOceanSyncHostAdapter = {
    supportsCompute: true,
    enableWaterOceanFft: () => ok(handle),
    setFeatureEnabled(_name, enabled) {
      enabledCalls.push(enabled);
      return true;
    },
    waterOceanNoise: () => 21 as TextureId,
    readbackTicket: async () => ok({ width: 1, height: 1, pixels: new Uint8Array(4) }),
  };

  return { host, enabledCalls, getLastInput: () => lastInput };
}

const SAMPLE_STATE: WaterOceanFftWorldState = {
  config: {
    fftResolution: 64,
    domainLengthM: 200,
    normalDomainSizeM: 200,
    gravityMPerSec2: 9.81,
    phillipsAmplitude: 0.0002,
    windAngleDegrees: 30,
    windSpeedMPerSec: 12,
    windAlignment: 2,
    timeScale: 1,
  },
  timeSeconds: 1.5,
  revision: 1,
};

describe('EcsWaterOceanSync UE 5.8 consumer-gated FFT sleep', () => {
  it('auto-pauses FFT compute passes when 0 consumers read the field and resumes on published()', () => {
    const world = new World();
    world.insertResource(WATER_OCEAN_FFT_RESOURCE, SAMPLE_STATE);
    const { host, getLastInput } = createFakeOceanHost();
    const sync = new EcsWaterOceanSync();

    sync.sync(world, host, 1);
    expect(sync.status().active).toBe(true);
    expect(getLastInput()?.paused).toBe(false);

    sync.sync(world, host, 2);
    expect(sync.status().active).toBe(false);
    expect(getLastInput()?.paused).toBe(true);

    const field = sync.published('water-ocean-fft');
    expect(field).toEqual({ texture: 11, domainLengthM: 200 });
    expect(sync.status().active).toBe(true);
    expect(getLastInput()?.paused).toBe(false);

    sync.sync(world, host, 3);
    expect(sync.status().active).toBe(true);
    expect(getLastInput()?.paused).toBe(false);
  });
});
