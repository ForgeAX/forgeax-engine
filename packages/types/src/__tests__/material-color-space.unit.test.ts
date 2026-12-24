import { describe, expect, it } from 'vitest';
import {
  kelvinToLinearRgb,
  linearChannelToSrgb,
  materialValuesToLinearRuntime,
  srgbChannelToLinear,
  srgbToLinear,
} from '../index.js';
import { authoredColorToLinear } from '../material/color-space.js';

describe('material color-space contract', () => {
  it('implements the IEC 61966-2-1 transfer-function breakpoints', () => {
    expect(srgbChannelToLinear(0.04045)).toBeCloseTo(0.0031308, 7);
    expect(linearChannelToSrgb(0.0031308)).toBeCloseTo(0.04045, 5);
    expect(srgbChannelToLinear(0.5)).toBeCloseTo(0.2140411405, 9);
  });

  it('applies authored declarations over the shader color vocabulary per field', () => {
    const values = { tint: [0.5, 0.25, 0.1, 0.4], data: [0.5, 0.25, 0.1, 0.4] };
    const schema = [
      { name: 'tint', type: 'color' },
      { name: 'data', type: 'color' },
    ];
    const runtime = materialValuesToLinearRuntime(values, schema, undefined, [
      { name: 'data', type: 'vec4' },
    ]);
    expect(runtime.tint).toEqual(authoredColorToLinear(values.tint));
    expect(runtime.data).toBe(values.data);
  });

  it('round-trips every 8-bit sRGB channel within half an LSB', () => {
    for (let byte = 0; byte <= 255; byte += 1) {
      const encoded = byte / 255;
      const roundTrip = linearChannelToSrgb(srgbChannelToLinear(encoded));
      expect(Math.abs(roundTrip - encoded) * 255).toBeLessThanOrEqual(0.5);
    }
  });

  it('decodes RGB while preserving alpha and extra data lanes', () => {
    const runtime = authoredColorToLinear([0.5, 0.25, 0.04045, 0.37, 9]);
    expect(runtime[0]).toBeCloseTo(0.2140411405, 9);
    expect(runtime[1]).toBeCloseTo(0.0508760882, 9);
    expect(runtime[2]).toBeCloseTo(0.0031308, 7);
    expect(runtime[3]).toBe(0.37);
    expect(runtime[4]).toBe(9);
  });

  it('defaults authored color parameters to sRGB without mutating asset values', () => {
    const authored = { baseColor: [0.5, 0.25, 0.75, 0.4], roughness: 0.5 } as const;
    const runtime = materialValuesToLinearRuntime(authored, [
      { name: 'baseColor', type: 'color' },
      { name: 'roughness', type: 'f32' },
    ]);

    expect(runtime.baseColor).toEqual([
      srgbChannelToLinear(0.5),
      srgbChannelToLinear(0.25),
      srgbChannelToLinear(0.75),
      0.4,
    ]);
    expect(runtime.roughness).toBe(0.5);
    expect(authored.baseColor).toEqual([0.5, 0.25, 0.75, 0.4]);
  });

  it('honors an explicit linear MaterialAsset override', () => {
    const authored = { baseColor: [0.5, 0.25, 0.75, 0.4] } as const;
    const runtime = materialValuesToLinearRuntime(
      authored,
      [{ name: 'baseColor', type: 'color' }],
      'linear',
    );
    expect(runtime.baseColor).toEqual(authored.baseColor);
    expect(runtime.baseColor).not.toBe(authored.baseColor);
  });

  it('lets an explicit MaterialAsset color space override inherited parameter metadata', () => {
    const authored = { baseColor: [0.5, 0.25, 0.75, 0.4] } as const;
    const runtime = materialValuesToLinearRuntime(
      authored,
      [{ name: 'baseColor', type: 'color', colorSpace: 'srgb' }],
      'linear',
    );
    expect(runtime.baseColor).toEqual(authored.baseColor);
  });

  it('only treats numeric vectors as colors when their schema says so', () => {
    const runtime = materialValuesToLinearRuntime(
      { emissive: [0.5, 0.25, 0.75], uvScale: [0.5, 0.25] },
      [
        { name: 'emissive', type: 'vec3', colorSpace: 'srgb' },
        { name: 'uvScale', type: 'vec2' },
      ],
    );
    expect(runtime.emissive).toEqual([
      srgbChannelToLinear(0.5),
      srgbChannelToLinear(0.25),
      srgbChannelToLinear(0.75),
    ]);
    expect(runtime.uvScale).toEqual([0.5, 0.25]);
  });

  it('converts Kelvin color temperature to UE 5.9 Planckian linear BT.709 RGB', () => {
    const d65 = kelvinToLinearRgb(6500);
    expect(d65[0]).toBeCloseTo(1.0, 1);
    expect(d65[1]).toBeCloseTo(1.0, 1);
    expect(d65[2]).toBeCloseTo(1.0, 1);

    // 2400K warm tungsten/lantern: strong red, low green, minimal blue
    const warm = kelvinToLinearRgb(2400);
    expect(warm[0]).toBeGreaterThan(warm[1] * 2.0);
    expect(warm[1]).toBeGreaterThan(warm[2] * 3.0);
    expect(warm[2]).toBeGreaterThanOrEqual(0);

    // 10000K cool skylight: blue exceeds red
    const cool = kelvinToLinearRgb(10000);
    expect(cool[2]).toBeGreaterThan(cool[0]);

    // Clamps out-of-range Kelvin safely
    expect(kelvinToLinearRgb(100)).toEqual(kelvinToLinearRgb(1000));
    expect(kelvinToLinearRgb(50000)).toEqual(kelvinToLinearRgb(15000));
  });

  it('decodes sRGB hex strings and tuples into linear RGB/RGBA via srgbToLinear', () => {
    const warmHex = srgbToLinear('#ff9238');
    expect(warmHex).toHaveLength(3);
    expect(warmHex[0]).toBeCloseTo(1.0, 6);
    expect(warmHex[1]).toBeCloseTo(srgbChannelToLinear(0x92 / 255), 6);
    expect(warmHex[2]).toBeCloseTo(srgbChannelToLinear(0x38 / 255), 6);

    const shortHex = srgbToLinear('#f80');
    expect(shortHex).toEqual(srgbToLinear('#ff8800'));

    const rgbaHex = srgbToLinear('#ff800080');
    expect(rgbaHex).toHaveLength(4);
    expect(rgbaHex[3]).toBeCloseTo(0x80 / 255, 6);

    expect(srgbToLinear([0.5, 0.25, 0.75, 0.4])).toEqual([
      srgbChannelToLinear(0.5),
      srgbChannelToLinear(0.25),
      srgbChannelToLinear(0.75),
      0.4,
    ]);
  });
});
