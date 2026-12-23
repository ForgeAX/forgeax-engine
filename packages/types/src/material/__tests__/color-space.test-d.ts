import { describe, expectTypeOf, it } from 'vitest';
import { srgbToLinear } from '../color-space.js';

describe('srgbToLinear return-type precision', () => {
  it('narrows #rgb and #rrggbb hex literals to 3-channel RGB tuples', () => {
    const shortRgb = srgbToLinear('#f80');
    expectTypeOf(shortRgb).toEqualTypeOf<[number, number, number]>();

    const fullRgb = srgbToLinear('#ff9238');
    expectTypeOf(fullRgb).toEqualTypeOf<[number, number, number]>();

    const bareRgb = srgbToLinear('ff9238');
    expectTypeOf(bareRgb).toEqualTypeOf<[number, number, number]>();

    const trimmedRgb = srgbToLinear(' #ff9238 ');
    expectTypeOf(trimmedRgb).toEqualTypeOf<[number, number, number]>();

    const spreadRgba: [number, number, number, number] = [...srgbToLinear('#ff9238'), 1];
    expectTypeOf(spreadRgba).toEqualTypeOf<[number, number, number, number]>();

    const rgbUnion = srgbToLinear('#ff9238' as '#ff9238' | '#22e6ff');
    expectTypeOf(rgbUnion).toEqualTypeOf<[number, number, number]>();
  });

  it('narrows #rrggbbaa hex literals to 4-channel RGBA tuples', () => {
    const fullRgba = srgbToLinear('#ff9238cc');
    expectTypeOf(fullRgba).toEqualTypeOf<[number, number, number, number]>();

    const bareRgba = srgbToLinear('ff9238cc');
    expectTypeOf(bareRgba).toEqualTypeOf<[number, number, number, number]>();
  });

  it('preserves the RGB | RGBA union for non-literal strings, mixed unions, and numeric tuples', () => {
    const dynamic: string = '#ff9238';
    expectTypeOf(srgbToLinear(dynamic)).toEqualTypeOf<
      [number, number, number] | [number, number, number, number]
    >();

    const templated = `#ff${dynamic}` as `#ff${string}`;
    expectTypeOf(srgbToLinear(templated)).toEqualTypeOf<
      [number, number, number] | [number, number, number, number]
    >();

    const mixedUnion = srgbToLinear('#ff9238' as '#ff9238' | '#ff9238cc');
    expectTypeOf(mixedUnion).toEqualTypeOf<
      [number, number, number] | [number, number, number, number]
    >();

    expectTypeOf(srgbToLinear([1, 0.5, 0] as const)).toEqualTypeOf<[number, number, number]>();
    expectTypeOf(srgbToLinear([1, 0.5, 0, 0.5] as const)).toEqualTypeOf<
      [number, number, number, number]
    >();
  });
});
