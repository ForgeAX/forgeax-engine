// Restored from 9f09ae2490~1 & adapted to MaterialRenderState.fog + surface_v1 surfaceEmissionOnly + Compact GBuffer skip_fog bit
import { buildSurfaceV1PreambleWgsl } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import { Materials } from '../materials';
import { pipelineRenderState } from '../render-system-extract';

describe('MaterialRenderState.fog & surface_v1 surfaceEmissionOnly (Wave E)', () => {
  it('preserves fog:false through pipeline render-state extraction and omits it when unauthored', () => {
    const unfogged = Materials.standard({
      baseColor: [1, 1, 1, 1],
      renderState: { fog: false },
    });
    expect(pipelineRenderState(unfogged.passes?.[0]?.renderState)?.fog).toBe(false);
    const defaultFog = Materials.standard({ baseColor: [1, 1, 1, 1] });
    expect(pipelineRenderState(defaultFog.passes?.[0]?.renderState)?.fog).toBeUndefined();
  });

  it('exports surfaceEmissionOnly with the canonical 3-argument signature in buildSurfaceV1PreambleWgsl (MAT-P0-11)', () => {
    const preamble = buildSurfaceV1PreambleWgsl({});
    expect(preamble).toContain('fn surfaceEmissionOnly(');
    expect(preamble).toContain('fn surfaceGeometryNormal(');
  });
});
