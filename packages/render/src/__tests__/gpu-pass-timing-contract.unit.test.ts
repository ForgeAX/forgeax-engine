import { describe, expect, it } from 'vitest';
import { parseGpuPassTimingTicks } from '../record/gpu-pass-timing/parser.js';

describe('GPU pass timing contract', () => {
  it('parses decimal string ticks without exposing BigInt and accepts equal ticks as zero', () => {
    expect(
      parseGpuPassTimingTicks({
        beginningTick: '900719925474099300',
        endTick: '900719925474099303',
        timestampPeriodNanoseconds: 0.5,
      }),
    ).toMatchObject({
      ok: true,
      value: {
        status: 'measured',
        beginningTick: '900719925474099300',
        endTick: '900719925474099303',
        durationNanoseconds: 1.5,
      },
    });
    expect(
      parseGpuPassTimingTicks({
        beginningTick: '44',
        endTick: '44',
        timestampPeriodNanoseconds: 2,
      }),
    ).toMatchObject({
      ok: true,
      value: { status: 'measured', durationNanoseconds: 0, timerResolution: 'equal-ticks' },
    });
  });

  it('rejects non-positive periods, reversed ticks, and unsafe duration conversion', () => {
    for (const period of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        parseGpuPassTimingTicks({
          beginningTick: '1',
          endTick: '2',
          timestampPeriodNanoseconds: period,
        }),
      ).toMatchObject({ ok: false, error: { code: 'timestamp-period-unavailable' } });
    }
    expect(
      parseGpuPassTimingTicks({
        beginningTick: '12',
        endTick: '11',
        timestampPeriodNanoseconds: 1,
      }),
    ).toMatchObject({ ok: false, error: { code: 'timestamp-range-invalid' } });
    expect(
      parseGpuPassTimingTicks({
        beginningTick: '0',
        endTick: '999999999999999999999999999999',
        timestampPeriodNanoseconds: 1,
      }),
    ).toMatchObject({ ok: false, error: { code: 'timestamp-range-invalid' } });
  });
});
