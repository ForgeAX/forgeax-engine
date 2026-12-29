import { describe, expect, it } from 'vitest';
import {
  fastCompositionEntry,
  prepareFastComposition,
} from '../kernel-srp/atmosphere-composition-bindings.js';

function perspective() {
  const view = new Float32Array(352);
  view[25] = 12;
  view.set([0.008, 0.05, 0.9], 287);
  return view;
}

describe('Fast aerial perspective composition', () => {
  it('packs the translated density at the eye only when it is shared by all segments', () => {
    const view = perspective();
    for (const y of [-10000, -25, 0, 13, 10000]) {
      view[25] = y;
      const before = view.slice();
      expect(prepareFastComposition(view)).toBe('fast-height');
      before[325] =
        (before[287] ?? 0) *
        Math.exp(Math.max(-125 * Math.LN2, Math.min(126 * Math.LN2, -(before[288] ?? 0) * y)));
      expect(view).toEqual(before);
    }
    expect(fastCompositionEntry('fast-height', false)).toBe('atmosphere_packed_fast_height_fs');
    expect(fastCompositionEntry('fast-height', true)).toBe('atmosphere_fast_height_fs');
  });
  it.each([
    ['orthographic', 230, 1],
    ['linear', 289, -1],
    ['exp2', 287, -0.01],
    ['disabled', 289, 0],
    ['sky only', 321, 1],
    ['exclusion', 322, -4],
    ['scatter', 324, 0.2],
    ['mirror', 351, 1],
  ] as const)('keeps the full path for %s', (_, slot, value) => {
    const view = perspective();
    view[slot] = value;
    expect(prepareFastComposition(view)).toBe('fast');
    expect(view[325]).toBe(0);
  });
});
