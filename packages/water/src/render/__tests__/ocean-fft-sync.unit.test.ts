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
    supported: true,
    disposed: false,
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
      return true;
    },
    output() {
      return {
        valid: validOutput,
        normalHeight: 11 as TextureId,
        fftResolution: 64,
        mipLevelCount: 7,
        domainLengthM: 200,
        normalDomainSizeM: 200,
        timeSeconds: lastInput?.timeSeconds ?? 0,
        outputs: { normalHeight: 11 as TextureId },
      };
    },
    inspect: () => ({
      supported: true,
      active: lastInput !== undefined,
      scheduled: lastInput !== undefined && !lastInput.paused,
      paused: lastInput?.paused === true,
      fftResolution: 64,
      mipLevelCount: 7,
      domainLengthM: 200,
      normalDomainSizeM: 200,
      timeSeconds: lastInput?.timeSeconds ?? 0,
      revision: lastInput?.revision ?? 1,
      stepCount: validOutput && !lastInput?.paused ? 1 : 0,
      usingExternalNoise: lastInput?.noiseTexture !== undefined,
    }),
    clear() {
      lastInput = undefined;
    },
    resetForDeviceLoss() {},
    dispose() {},
  };

  const host: WaterOceanSyncHostAdapter = {
    supportsCompute: true,
    supportsStorageTexture: true,
    enableWaterOceanFft: () => ok(handle),
    setFeatureEnabled(_name, enabled) {
      enabledCalls.push(enabled);
      return true;
    },
    waterOceanNoise: () => 21 as TextureId,
  };

  return { host, enabledCalls, getLastInput: () => lastInput };
}

const SAMPLE_STATE: WaterOceanFftWorldState = {
  config: {
    fftResolution: 64,
    domainLengthM: 200,
    normalDomainSizeM: 200,
    gravityMPerSec2: 9.8,
    phillipsAmplitude: 3.0,
    windAngleDegrees: 180,
    windSpeedMPerSec: 0.55,
    windAlignment: 1,
    timeScale: 2.5,
  },
  timeSeconds: 1.5,
  revision: 1,
};

describe('EcsWaterOceanSync lazy on-demand OceanFFT sync', () => {
  it('allocates zero GPU work without demand, activates on WATER_OCEAN_FFT_RESOURCE, and honors paused state', () => {
    const world = new World();
    const { host, enabledCalls, getLastInput } = createFakeOceanHost();
    const sync = new EcsWaterOceanSync();

    sync.sync(world, host, 1);
    expect(sync.status().active).toBe(false);
    expect(getLastInput()).toBeUndefined();

    world.insertResource(WATER_OCEAN_FFT_RESOURCE, SAMPLE_STATE);
    sync.sync(world, host, 2);
    expect(sync.status().active).toBe(true);
    expect(getLastInput()?.paused).toBe(false);
    expect(sync.output()?.normalHeight).toBe(11);
    expect(enabledCalls.at(-1)).toBe(true);

    world.insertResource(WATER_OCEAN_FFT_RESOURCE, { ...SAMPLE_STATE, paused: true });
    sync.sync(world, host, 3);
    expect(getLastInput()?.paused).toBe(true);
    expect(enabledCalls.at(-1)).toBe(false);

    world.insertResource(WATER_OCEAN_FFT_RESOURCE, {
      ...SAMPLE_STATE,
      paused: false,
      timeSeconds: 2.0,
    });
    sync.sync(world, host, 4);
    expect(sync.status().active).toBe(true);
    expect(getLastInput()?.paused).toBe(false);
    expect(enabledCalls.at(-1)).toBe(true);
  });
});
