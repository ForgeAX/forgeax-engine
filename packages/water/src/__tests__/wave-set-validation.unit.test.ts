import { describe, expect, it } from 'vitest';
import {
  cookWaterAsset,
  SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS,
  validateWaterAsset,
} from '../validate.js';

describe('WaveSet field-level validation diagnostics', () => {
  it('surfaces exact amplitudeMinM default vs amplitudeMaxM constraint when amplitudeMaxM is lowered alone', () => {
    const raw = {
      kind: 'water-wave-set',
      maxWaveHeightM: 1.0,
      timeSource: 'scene-clock',
      waveSource: {
        kind: 'generated',
        seed: 42,
        generatorConfig: { amplitudeMaxM: 0.026 },
      },
    };
    const validated = validateWaterAsset(raw);
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.error.code).toBe('invalid-source');
      expect(validated.error.expected).toBe(
        `waveSource.generatorConfig.amplitudeMinM (default ${SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS.amplitudeMinM}) must be <= amplitudeMaxM (0.026)`,
      );
    }

    const cooked = cookWaterAsset({
      kind: 'water-wave-set',
      waveSource: {
        kind: 'generated',
        seed: 42,
        generatorConfig: { amplitudeMaxM: 0.026 },
      },
    });
    expect(cooked.ok).toBe(false);
    if (!cooked.ok) {
      expect(cooked.error.code).toBe('invalid-source');
      expect(cooked.error.expected).toContain(
        `amplitudeMinM (default ${SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS.amplitudeMinM}) must be <= amplitudeMaxM (0.026)`,
      );
    }
  });

  it('surfaces exact wavelength, count, steepness, maxWaveHeightM, timeSource, and predefined wave diagnostics', () => {
    const badWavelength = validateWaterAsset({
      kind: 'water-wave-set',
      maxWaveHeightM: 1.0,
      timeSource: 'scene-clock',
      waveSource: {
        kind: 'generated',
        generatorConfig: { wavelengthMaxM: 2.0 },
      },
    });
    expect(badWavelength.ok).toBe(false);
    if (!badWavelength.ok) {
      expect(badWavelength.error.expected).toBe(
        `waveSource.generatorConfig.wavelengthMinM (default ${SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS.wavelengthMinM}) must be <= wavelengthMaxM (2)`,
      );
    }

    const badCount = validateWaterAsset({
      kind: 'water-wave-set',
      maxWaveHeightM: 1.0,
      timeSource: 'scene-clock',
      waveSource: {
        kind: 'generated',
        generatorConfig: { count: 0 },
      },
    });
    expect(badCount.ok).toBe(false);
    if (!badCount.ok) {
      expect(badCount.error.expected).toContain('waveSource.generatorConfig.count (0)');
    }

    const badSteepness = validateWaterAsset({
      kind: 'water-wave-set',
      maxWaveHeightM: 1.0,
      timeSource: 'scene-clock',
      waveSource: {
        kind: 'generated',
        generatorConfig: { smallWaveSteepness: -0.2 },
      },
    });
    expect(badSteepness.ok).toBe(false);
    if (!badSteepness.ok) {
      expect(badSteepness.error.expected).toBe(
        'waveSource.generatorConfig.smallWaveSteepness (-0.2) must be >= 0',
      );
    }

    const badMaxHeight = validateWaterAsset({
      kind: 'water-wave-set',
      maxWaveHeightM: -1,
      timeSource: 'scene-clock',
      waveSource: { kind: 'generated' },
    });
    expect(badMaxHeight.ok).toBe(false);
    if (!badMaxHeight.ok) {
      expect(badMaxHeight.error.expected).toContain('WaveSet.maxWaveHeightM');
    }

    const badTimeSource = validateWaterAsset({
      kind: 'water-wave-set',
      maxWaveHeightM: 1,
      timeSource: 'realtime',
      waveSource: { kind: 'generated' },
    });
    expect(badTimeSource.ok).toBe(false);
    if (!badTimeSource.ok) {
      expect(badTimeSource.error.expected).toContain(
        "WaveSet.timeSource must be 'fixed-step' or 'scene-clock'",
      );
    }

    const badPredefined = validateWaterAsset({
      kind: 'water-wave-set',
      maxWaveHeightM: 1,
      timeSource: 'fixed-step',
      waveSource: {
        kind: 'predefined',
        waves: [{ directionXZ: [1, 0], wavelengthM: 0, amplitudeM: 0.2, steepness: 0.3 }],
      },
    });
    expect(badPredefined.ok).toBe(false);
    if (!badPredefined.ok) {
      expect(badPredefined.error.expected).toContain('waveSource.waves[0].wavelengthM');
    }
  });
});
