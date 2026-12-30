import { describe, expect, it } from 'vitest';
import { packAnalyticFogViewUniform } from '../kernel-frame/analytic-fog-pass.js';
import {
  fastCompositionEntry,
  prepareFastComposition,
} from '../kernel-frame/atmosphere-composition-bindings.js';
import {
  createInitialAtmosphereState,
  packAtmosphereComposeViewUniform,
  packAtmosphereViewUniform,
} from '../kernel-frame/features/atmosphere-sky-view.js';
import { writeFogUniform } from '../kernel-frame/shared-shaders.js';
import type { KernelStandardPipelineFrame } from '../kernel-frame/types.js';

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
    ['startDistance', 348, 25],
    ['mirror', 351, 1],
  ] as const)('keeps the full path for %s', (_, slot, value) => {
    const view = perspective();
    view[slot] = value;
    expect(prepareFastComposition(view)).toBe('fast');
    expect(view[325]).toBe(0);
  });

  it('packs exponential fog startDistance without leaking linear near/far and converts AP start once to km', () => {
    const baseFrame = {
      width: 64,
      height: 64,
      camera: { position: [0, 2, 0] as const, viewProj: new Float32Array(16) },
      lights: [],
    };
    const inv = new Float32Array(16);
    const sun: [number, number, number] = [0, 1, 0];
    const state = createInitialAtmosphereState({});
    for (const startM of [0, 60, 85, 100, 500]) {
      state.aerialPerspectiveStartDepth = startM;
      const out = new Float32Array(352);
      packAtmosphereViewUniform(
        out,
        baseFrame as unknown as KernelStandardPipelineFrame,
        state,
        inv,
        sun,
      );
      expect(out[314]).toBeCloseTo(startM * 0.001, 6);
    }

    for (const startDistance of [0, 25, 100]) {
      const expFog = {
        mode: 'exp' as const,
        color: [0, 0, 0] as const,
        density: 0.002,
        heightFalloff: 0.02,
        near: 28,
        far: 240,
        startDistance,
      };
      const frame = { ...baseFrame, fog: expFog } as unknown as KernelStandardPipelineFrame;
      const composeOut = new Float32Array(352);
      packAtmosphereComposeViewUniform(composeOut, frame, state, inv, sun, true);
      expect(composeOut[348]).toBe(startDistance);

      const analyticOut = new Float32Array(352);
      packAnalyticFogViewUniform(analyticOut, frame, inv);
      expect(analyticOut[348]).toBe(startDistance);

      const sharedOut = new Float32Array(12);
      writeFogUniform(sharedOut, 0, expFog);
      expect(sharedOut[6]).toBe(startDistance);
    }

    for (const mode of ['linear', 'exp2'] as const) {
      const fog = {
        mode,
        color: [0, 0, 0] as const,
        density: 0.002,
        near: 28,
        far: 240,
        startDistance: 25,
      };
      const frame = { ...baseFrame, fog } as unknown as KernelStandardPipelineFrame;
      const composeOut = new Float32Array(352);
      packAtmosphereComposeViewUniform(composeOut, frame, state, inv, sun, true);
      expect(composeOut[348]).toBe(0);
      const analyticOut = new Float32Array(352);
      packAnalyticFogViewUniform(analyticOut, frame, inv);
      expect(analyticOut[348]).toBe(0);
    }
  });

  it('packs primary and secondary sun disk half-angles from light sourceAngle', () => {
    const state = createInitialAtmosphereState({});
    const out = new Float32Array(392);
    const inv = new Float32Array(16);
    const sun: [number, number, number] = [0, 1, 0];
    const frame = {
      width: 64,
      height: 64,
      camera: { position: [0, 2, 0] as const, viewProj: new Float32Array(16) },
      lights: [
        {
          id: 0,
          kind: 'directional',
          direction: [0, -1, 0],
          color: [1, 1, 1],
          intensity: 10,
          atmosphereSunLightIndex: 0,
          sourceAngle: 2.0,
        },
        {
          id: 1,
          kind: 'directional',
          direction: [0.5, -0.5, 0],
          color: [1, 1, 1],
          intensity: 2,
          atmosphereSunLightIndex: 1,
          sourceAngle: 0,
        },
      ],
    } as unknown as KernelStandardPipelineFrame;

    packAtmosphereViewUniform(out, frame, state, inv, sun, false);
    expect(out[317]).toBeCloseTo(Math.PI / 180, 8);
    expect(out[355]).toBe(0);

    packAtmosphereViewUniform(out, frame, state, inv, sun, true);
    expect(out[317]).toBe(0);
    expect(out[355]).toBe(0);
  });
});
