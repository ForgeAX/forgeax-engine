import { describe, expect, it } from 'vitest';
import {
  buildWaterWaveUploadPlan,
  cookGerstnerWaveSet,
  WATER_BODY_DATA_STRIDE_BYTES,
  WATER_GERSTNER_WAVE_STRIDE_BYTES,
  WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC,
  WATER_WAVE_DEFAULT_FIXED_DEPTH_M,
  WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M,
  WATER_WAVE_UPLOAD_CAPACITY,
  type WaterWaveUploadBody,
} from '../waves.js';

const baseBody: WaterWaveUploadBody = {
  bodyKey: 'bounds-body',
  bodyType: 'lake',
  waterZoneIndex: 3,
  bodyFlags: 5,
  targetWaveMaskDepthM: 20.48,
  fixedZHeightM: 6,
  fixedWaterDepthM: 5,
  maxFlowVelocityMPerSec: 12.8,
  fixedVelocityMPerSec: [2, 0, 3],
  zOffsetM: 0.25,
  timeSeconds: 2,
  prevTimeSeconds: 1,
};

describe('Water Body GPU WaterBodyData (64B) & deduplicated Gerstner WaveData (32B) upload', () => {
  it('reserves row 0 as the safety null entry and packs 64-byte WaterBodyData rows at 1-based render indices', () => {
    const plan = buildWaterWaveUploadPlan([
      baseBody,
      { ...baseBody, bodyKey: 'unbound-body', waterZoneIndex: -1, bodyFlags: 0 },
    ]).unwrap();

    expect(WATER_BODY_DATA_STRIDE_BYTES).toBe(64);
    expect(plan.bodyDataBytes.byteLength).toBe(3 * 64);

    const view = new DataView(
      plan.bodyDataBytes.buffer,
      plan.bodyDataBytes.byteOffset,
      plan.bodyDataBytes.byteLength,
    );
    // Row 0: reserved null entry (waterZoneIndex = -1, safety depth defaults)
    expect(view.getInt32(0, true)).toBe(-1);
    expect(view.getFloat32(16, true)).toBeCloseTo(WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M, 4);
    expect(view.getFloat32(24, true)).toBeCloseTo(WATER_WAVE_DEFAULT_FIXED_DEPTH_M, 4);
    expect(view.getFloat32(28, true)).toBeCloseTo(WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC, 4);

    // Row 1: baseBody
    const row1 = 64;
    expect([0, 4, 8, 12].map((o) => view.getInt32(row1 + o, true))).toEqual([3, 0, 0, 5]);
    expect([16, 20, 24, 28].map((o) => view.getFloat32(row1 + o, true))).toEqual([
      Math.fround(20.48),
      6,
      5,
      Math.fround(12.8),
    ]);
    expect([32, 36, 40, 44].map((o) => view.getFloat32(row1 + o, true))).toEqual([2, 0, 3, 0.25]);
    expect([48, 52, 56, 60].map((o) => view.getFloat32(row1 + o, true))).toEqual([2, 1, 0, 0]);

    // Row 2: unbound-body
    expect(view.getInt32(128, true)).toBe(-1);
  });

  it('deduplicates shared Gerstner WaveSet ranges across multiple wave-supporting bodies and suppresses waves on rivers', () => {
    const cooked = cookGerstnerWaveSet({
      inputDigest: 'waves-1',
      maxWaveHeightM: 1.5,
      timeSource: 'scene-clock',
      waves: [
        { directionXZ: [1, 0], wavelengthM: 16, amplitudeM: 0.75, steepness: 0.4 },
        { directionXZ: [0, 1], wavelengthM: 8, amplitudeM: 0.5, steepness: 0.3 },
      ],
    });
    const plan = buildWaterWaveUploadPlan([
      { ...baseBody, bodyKey: 'body-a', bodyType: 'ocean', waveSet: cooked },
      { ...baseBody, bodyKey: 'body-b', bodyType: 'lake', waveSet: cooked },
      { ...baseBody, bodyKey: 'river-c', bodyType: 'river', waveSet: cooked },
    ]).unwrap();

    expect(plan.totalWaves).toBe(2);
    expect(plan.waveDataBytes.byteLength).toBe(2 * WATER_GERSTNER_WAVE_STRIDE_BYTES);
    expect(plan.placementsByKey.get('body-a')).toMatchObject({
      bodyRenderIndex: 1,
      waveDataIndex: 0,
      numWaves: 2,
      effectiveMaxWaveHeightM: cooked.maxWaveHeightM,
    });
    expect(plan.placementsByKey.get('body-b')).toMatchObject({
      bodyRenderIndex: 2,
      waveDataIndex: 0,
      numWaves: 2,
      effectiveMaxWaveHeightM: cooked.maxWaveHeightM,
    });
    expect(plan.placementsByKey.get('river-c')).toMatchObject({
      bodyRenderIndex: 3,
      waveDataIndex: 0,
      numWaves: 0,
      effectiveMaxWaveHeightM: 0,
    });
  });

  it('rejects distinct Gerstner spectra exceeding GPU wave upload capacity', () => {
    const manyDistinctBodies: WaterWaveUploadBody[] = Array.from({ length: 17 }, (_, idx) => ({
      ...baseBody,
      bodyKey: `ocean-${idx}`,
      bodyType: 'ocean',
      waveSet: cookGerstnerWaveSet({
        inputDigest: `distinct-spectrum-${idx}`,
        maxWaveHeightM: 1,
        timeSource: 'scene-clock',
        waves: Array.from({ length: WATER_WAVE_UPLOAD_CAPACITY }, (_, w) => ({
          directionXZ: [1, 0] as const,
          wavelengthM: 10 + w,
          amplitudeM: 0.1,
          steepness: 0.2,
        })),
      }),
    }));

    expect(buildWaterWaveUploadPlan(manyDistinctBodies)).toMatchObject({
      ok: false,
      error: { code: 'wave-upload-capacity-exceeded' },
    });
  });
});
