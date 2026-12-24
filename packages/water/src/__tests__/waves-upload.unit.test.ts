import { describe, expect, it } from 'vitest';
import {
  buildWaterWaveUploadPlan,
  cookGerstnerWaveSet,
  WATER_BODY_DATA_STRIDE_BYTES,
  WATER_GERSTNER_WAVE_STRIDE_BYTES,
  WATER_WAVE_LWC_TILE_LENGTH_M,
  type WaterWaveUploadBody,
} from '../waves.js';

const body: WaterWaveUploadBody = {
  worldId: 0,
  worldIdentity: 'bounds-world',
  bodyGuid: 'bounds-body',
  bodyGeneration: 4,
  zoneGeneration: 3,
  waveSet: {
    inputDigest: '0'.repeat(64),
    waves: [],
    depthMaskM: 0,
    maxWaveHeightM: 0,
    timeSource: 'scene-clock',
  },
  timeSeconds: 2,
  previousTimeSeconds: 1,
  baseHeightM: 6,
  tileOriginWorldXZ: [0, 0],
  tileLengthM: WATER_WAVE_LWC_TILE_LENGTH_M,
  heightSource: { kind: 'fixed', fixedHeightM: 6, fixedDepthM: 5, fixedVelocityXZ: [2, 3] },
  supportsWaves: false,
  usesFlatSurfaceHeight: true,
  meshEdgeOverlayEnabled: false,
};

describe('Water Body wave & dynamic bounds upload', () => {
  it('appends source bounds after the existing fields and leaves an unbound row disabled', () => {
    const bounds = [13, -9, 32, 48] as const;
    const plan = buildWaterWaveUploadPlan([
      { ...body, dynamicBoundsCenterExtentXZ: bounds },
      { ...body, bodyGuid: 'unbound-body', zoneGeneration: 0 },
    ]).unwrap();
    expect(WATER_BODY_DATA_STRIDE_BYTES).toBe(128);
    expect(plan.bodyBuffer.byteLength).toBe(256);
    expect(plan.bodyData[0]?.dynamicBoundsCenterExtentXZ).toEqual(bounds);
    expect(plan.bodyData[1]).not.toHaveProperty('dynamicBoundsCenterExtentXZ');
    const view = new DataView(plan.bodyBuffer.buffer);
    expect([0, 4, 8, 12].map((offset) => view.getUint32(offset, true))).toEqual([0, 0, 4, 2]);
    expect([80, 84, 88, 92].map((offset) => view.getFloat32(offset, true))).toEqual([6, 5, 2, 3]);
    expect([96, 100, 104, 108].map((offset) => view.getUint32(offset, true))).toEqual([0, 0, 0, 0]);
    expect([112, 116, 120, 124].map((offset) => view.getFloat32(offset, true))).toEqual(bounds);
    expect(plan.bodyBuffer.slice(240, 256)).toEqual(new Uint8Array(16));
  });

  it('deduplicates shared Gerstner WaveSet ranges across multiple bodies', () => {
    const cooked = cookGerstnerWaveSet({
      kind: 'water-wave-set',
      sourceMode: 'predefined',
      inputDigest: 'waves-1',
      depthMaskM: 8,
      maxWaveHeightM: 1.5,
      timeSource: 'scene-clock',
      waves: [
        { directionXZ: [1, 0], wavelengthM: 16, amplitudeM: 0.75, steepness: 0.4 },
        { directionXZ: [0, 1], wavelengthM: 8, amplitudeM: 0.5, steepness: 0.3 },
      ],
    }).unwrap();
    const plan = buildWaterWaveUploadPlan([
      {
        ...body,
        bodyGuid: 'body-a',
        waveSetGuid: 'ws-shared',
        waveSet: cooked,
        supportsWaves: true,
      },
      {
        ...body,
        bodyGuid: 'body-b',
        waveSetGuid: 'ws-shared',
        waveSet: cooked,
        supportsWaves: true,
      },
    ]).unwrap();
    expect(plan.waves).toHaveLength(2);
    expect(plan.waveBuffer.byteLength).toBe(2 * WATER_GERSTNER_WAVE_STRIDE_BYTES);
    expect(plan.bodyData[0]?.firstWave).toBe(0);
    expect(plan.bodyData[1]?.firstWave).toBe(0);
    expect(plan.bodyData[0]?.waveCount).toBe(2);
  });

  it.each(
    [
      [0, 0, 0, 16],
      [0, 0, 16, -1],
      [0, 0, Infinity, 16],
      [Number.MAX_VALUE, 0, 16, 16],
      [0, 0, 16],
      [0, 0, Number.MIN_VALUE, 16],
    ].map((bounds) => ({ bounds })),
  )('rejects malformed or unrepresentable source bounds $bounds', ({ bounds }) => {
    expect(
      buildWaterWaveUploadPlan([
        { ...body, dynamicBoundsCenterExtentXZ: bounds } as unknown as WaterWaveUploadBody,
      ]),
    ).toMatchObject({ ok: false, error: { code: 'invalid-source' } });
  });

  it('rejects negative depthMaskM or zero-length World identity', () => {
    expect(buildWaterWaveUploadPlan([{ ...body, worldIdentity: '' }])).toMatchObject({
      ok: false,
      error: { code: 'invalid-source' },
    });
  });
});
