import { expect, it } from 'vitest';
import {
  directOutputViewControl,
  encodeDirectOutputClearColor,
  encodeDirectOutputColor,
  tonemapModeToCode,
} from '../kernel-frame/output-effects.js';
import { TONEMAP_SHADER_MODE } from '../tonemap.js';

it('resolves omitted curves to Filmic (native ID 1) and keeps compatibility IDs after the native block (16..22)', () => {
  for (const [mode, id] of [
    [undefined, 1],
    ['none', 0],
    ['filmic', 1],
    ['linear', 16],
    ['reinhard', 17],
    ['reinhard-extended', 18],
    ['cineon', 19],
    ['aces', 20],
    ['agx', 21],
    ['neutral', 22],
  ] as const) {
    expect(tonemapModeToCode(mode), String(mode)).toBe(id);
    expect(directOutputViewControl({ tonemap: mode }, 'srgb').tonemapMode, String(mode)).toBe(id);
  }
  expect(tonemapModeToCode('aces-filmic')).toBe(20);
});

it('keeps Filmic clear colors distinct from the ACES approximation', () => {
  const gray = [0.18, 0.18, 0.18, 0.5] as const;
  const film = encodeDirectOutputClearColor(gray, 1, TONEMAP_SHADER_MODE.filmic, false);
  const aces = encodeDirectOutputClearColor(gray, 1, TONEMAP_SHADER_MODE.acesFilmic, false);
  expect(film[0]).toBeCloseTo(0.18, 4);
  // Three.js ACESFilmic applies the RRT/ODT fit at 0.18 / 0.6 on a neutral input.
  expect(aces[0]).toBeCloseTo(0.2131054457, 6);
  expect(film[3]).toBe(0.5);
});

it('encodes a clear like direct output for HDR colors and both destination transfer modes', () => {
  const color = [2.5, 0.125, 0.02, 0.75] as const;
  for (const tonemapMode of Object.values(TONEMAP_SHADER_MODE)) {
    for (const encodeSrgb of [false, true]) {
      const control = { tonemapMode, whitePoint: 4, exposure: 1.5, outputGamut: 0 } as const;
      const expected = encodeDirectOutputColor(color, control, { encodeSrgb });
      const clear = encodeDirectOutputClearColor(color, 1.5, tonemapMode, encodeSrgb);
      for (const [i, value] of expected.entries()) expect(clear[i]).toBeCloseTo(value, 5);
    }
  }
});

it('uses the camera white point, negotiated gamut and alpha mode for the clear', () => {
  const rgba = [1.5, 0.1, 0.25, 0.5] as const;
  const mode = TONEMAP_SHADER_MODE.reinhardExtended;
  const options = {
    whitePoint: 2,
    outputColorSpace: 'display-p3',
    premultipliedAlpha: true,
  } as const;
  const actual = encodeDirectOutputClearColor(rgba, 1, mode, true, options);
  const expected = encodeDirectOutputColor(
    rgba,
    { tonemapMode: mode, whitePoint: 2, exposure: 1, outputGamut: 1 },
    { premultipliedAlpha: true },
  );
  expect(actual).toEqual(expected);
  expect(actual[3]).toBe(0.5);
  expect(actual[0]).toBeLessThanOrEqual(0.5);
});
