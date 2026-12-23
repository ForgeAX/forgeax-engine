import { describe, expect, it } from 'vitest';
import { srgbChannelToLinear, srgbToLinear } from '../color-space.js';

describe('srgbToLinear', () => {
  it('converts #rgb and #rrggbb hex strings to 3-channel linear RGB tuples', () => {
    const shortRgb = srgbToLinear('#f80');
    expect(shortRgb).toHaveLength(3);
    expect(shortRgb[0]).toBeCloseTo(srgbChannelToLinear(1), 6);
    expect(shortRgb[1]).toBeCloseTo(srgbChannelToLinear(0x88 / 255), 6);
    expect(shortRgb[2]).toBeCloseTo(0, 6);

    const fullRgb = srgbToLinear('#ff9238');
    expect(fullRgb).toHaveLength(3);
    expect(fullRgb[0]).toBeCloseTo(1, 6);
    expect(fullRgb[1]).toBeCloseTo(srgbChannelToLinear(0x92 / 255), 6);
    expect(fullRgb[2]).toBeCloseTo(srgbChannelToLinear(0x38 / 255), 6);

    const spreadRgba: [number, number, number, number] = [...srgbToLinear('#ff9238'), 1];
    expect(spreadRgba).toHaveLength(4);
    expect(spreadRgba[3]).toBe(1);
  });

  it('converts #rrggbbaa hex strings to 4-channel linear RGBA tuples with linear alpha pass-through', () => {
    const rgba = srgbToLinear('#ff923880');
    expect(rgba).toHaveLength(4);
    expect(rgba[0]).toBeCloseTo(1, 6);
    expect(rgba[1]).toBeCloseTo(srgbChannelToLinear(0x92 / 255), 6);
    expect(rgba[2]).toBeCloseTo(srgbChannelToLinear(0x38 / 255), 6);
    expect(rgba[3]).toBeCloseTo(0x80 / 255, 6);
  });

  it('supports runtime string variables and numeric tuples and throws RangeError on invalid hex lengths', () => {
    const dynamicHex: string = '#22e6ff';
    const dynamicLinear = srgbToLinear(dynamicHex);
    expect(dynamicLinear).toHaveLength(3);

    const tuple3 = srgbToLinear([1, 0.5, 0] as const);
    expect(tuple3).toHaveLength(3);
    expect(tuple3[1]).toBeCloseTo(srgbChannelToLinear(0.5), 6);

    const tuple4 = srgbToLinear([1, 0.5, 0, 0.25] as const);
    expect(tuple4).toHaveLength(4);
    expect(tuple4[3]).toBe(0.25);

    expect(() => srgbToLinear('#1234')).toThrow(RangeError);
  });
});
