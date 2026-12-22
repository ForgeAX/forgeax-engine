import { describe, expect, it } from 'vitest';
import { Materials } from '../host-bridge/contracts/materials.js';

const SIMPLE_SURFACE_WGSL = /* wgsl */ `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  s.baseColor = vec3<f32>(0.25, 0.55, 0.2);
  return s;
}
`;

describe('Materials.surface top-level shading-model fields with surfaceWgsl', () => {
  it('accepts diffuseTransmission & diffuseTransmissionColor on two-sided-foliage with surfaceWgsl', () => {
    const mat = Materials.surface({
      shadingModel: 'two-sided-foliage',
      diffuseTransmission: 0.72,
      diffuseTransmissionColor: [0.3, 0.85, 0.18],
      surfaceWgsl: SIMPLE_SURFACE_WGSL,
    });
    expect(mat.staticSwitches?.twoSidedFoliage).toBe(true);
    expect(mat.staticSwitches?.diffuseTransmission).toBe(true);
    expect(mat.values?.diffuseTransmission).toBeCloseTo(0.72, 5);
    expect(mat.values?.diffuseTransmissionColor).toEqual([0.3, 0.85, 0.18]);
    expect(mat.passes?.[0]?.renderState?.cullMode).toBe('none');
  });

  it('accepts clearcoat & clearcoatRoughness on clear-coat with surfaceWgsl', () => {
    const mat = Materials.surface({
      shadingModel: 'clear-coat',
      clearcoat: 0.85,
      clearcoatRoughness: 0.12,
      surfaceWgsl: SIMPLE_SURFACE_WGSL,
    });
    expect(mat.staticSwitches?.clearcoat).toBe(true);
    expect(mat.values?.clearcoat).toBeCloseTo(0.85, 5);
    expect(mat.values?.clearcoatRoughness).toBeCloseTo(0.12, 5);
  });

  it('accepts clothWeight, sheenColor, sheenRoughness on cloth with surfaceWgsl and lets explicit values override', () => {
    const mat = Materials.surface({
      shadingModel: 'cloth',
      clothWeight: 0.9,
      sheenColor: [0.8, 0.6, 0.4],
      sheenRoughness: 0.42,
      surfaceWgsl: SIMPLE_SURFACE_WGSL,
      values: { sheenRoughness: 0.35 },
    });
    expect(mat.staticSwitches?.cloth).toBe(true);
    expect(mat.staticSwitches?.sheen).toBe(true);
    expect(mat.values?.clothWeight).toBeCloseTo(0.9, 5);
    expect(mat.values?.sheenColor).toEqual([0.8, 0.6, 0.4]);
    expect(mat.values?.sheenRoughness).toBeCloseTo(0.35, 5);
  });
});
