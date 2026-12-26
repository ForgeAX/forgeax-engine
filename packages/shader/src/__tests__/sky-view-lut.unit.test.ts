import { expect, it } from 'vitest';
import { compileShader } from '../../../shader-compiler/src/compile';
import {
  ATMOSPHERE_BACKGROUND_MSAA_WGSL,
  ATMOSPHERE_BACKGROUND_WGSL,
  buildSkyViewLutBackgroundWgsl,
} from '../atmosphere-source';
import { canUseSkyViewLut } from '../kernel-srp/features/sky-view-lut';

it('uses the packed perspective observer only when it is safely below the atmosphere top', () => {
  const view = new Float32Array(320);
  const m = 292;
  view[m + 3] = 6360;
  view[m + 20] = 60;
  const use = () => canUseSkyViewLut(view, m);
  expect(use()).toBe(true);
  view[230] = 1;
  expect(use()).toBe(false);
  view[230] = 0;
  view[m + 24] = 1;
  expect(use()).toBe(false);
  view[m + 24] = -1;
  view[25] = 59999;
  expect(use()).toBe(false);
  view[25] = 61000;
  expect(use()).toBe(false);
  view[m + 1] = 2;
  expect(use()).toBe(true);
  view[24] = 150000;
  expect(use()).toBe(false);
  view[m] = 150;
  expect(use()).toBe(true);
  view[26] = Number.NaN;
  expect(use()).toBe(false);
  expect(canUseSkyViewLut(new Float32Array(0), m)).toBe(false);
});

it('retains the depth guard and solar transmittance but needs multiple scattering only for ray marching', async () => {
  for (const [source, full] of [
    [ATMOSPHERE_BACKGROUND_WGSL, true],
    [buildSkyViewLutBackgroundWgsl(), false],
    [ATMOSPHERE_BACKGROUND_MSAA_WGSL, true],
    [buildSkyViewLutBackgroundWgsl(true), false],
  ] as const) {
    const result = await compileShader(source, {});
    if (!result.ok) throw result.error;
    const entry = result.value.reflection.entryPoints?.find(
      (e) => e.name === 'atmosphere_background_fs',
    );
    expect(entry?.effects.mayDiscard).toBe(true);
    expect(entry?.bindings.map((read) => read.binding).sort()).toEqual(
      full ? [0, 1, 2, 3, 4, 5] : [0, 1, 2, 3, 5],
    );
  }
});
