import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const physicalInputs = readFileSync(
  resolve(import.meta.dirname, '../material/standard-physical-inputs.wgsl'),
  'utf8',
);
const lighting = readFileSync(resolve(import.meta.dirname, '../standard-lighting.wgsl'), 'utf8');
const surface = readFileSync(resolve(import.meta.dirname, '../standard-surface.wgsl'), 'utf8');
const shader = readFileSync(resolve(import.meta.dirname, '../default-standard-pbr.wgsl'), 'utf8');

describe('standard transmission thickness scale contract', () => {
  it('converts local authored thickness through the combined local-to-world basis', () => {
    expect(shader).toContain('#ifdef SKINNING_ENABLED');
    expect(shader).toContain('@location(4) @interpolate(flat) objectBasis0 : vec4<f32>');
    expect(shader).toContain('@location(13) @interpolate(flat) objectBasis1 : vec4<f32>');
    // Scene-index Standard uses location 15 for its flat material row (and
    // probe slot/generation under PROBE_BLEND_AVAILABLE).  Keep this assertion scoped to the
    // transmission ABI: it must not claim that the unrelated scene-index
    // varying is absent from the shared source template.
    expect(shader).toMatch(
      /@location\(15\)\s+@interpolate\(flat\)\s+materialAddress\s+:\s+(?:vec3<u32>|u32)/,
    );
    expect(shader).not.toMatch(/@location\(15\)[^\n]*thickness/i);
    expect(shader).toContain(
      'standardTransmissionThickness(standardObjectToWorld(in), ray.direction,',
    );
    expect(surface).toContain(
      'mat3x3<f32>(localToWorld0, localToWorld1, localToWorld2), ray.direction',
    );
    expect(lighting).toContain('cross(objectToWorld[1], objectToWorld[2])');
    expect(lighting).toContain('cross(objectToWorld[2], objectToWorld[0])');
    expect(lighting).toContain('cross(objectToWorld[0], objectToWorld[1])');
    expect(lighting).toContain('select(1.0, determinant, abs(determinant) >= 1e-6)');
    expect(lighting).toContain('let adjugate = transpose(cofactors);');
    for (const [column, component] of ['x', 'y', 'z'].entries()) {
      expect(lighting).toContain(`(adjugate[${column}] / divisor) * refracted.${component}`);
      expect(lighting).toContain(`objectToWorld[${column}] * refractedLocal.${component}`);
    }
    expect(lighting).toMatch(/thickness \* length\(worldRefractedDirection\) \* thicknessSample/);
    expect(physicalInputs).toContain('finiteScalar(material.thickness, 0.0)');
    expect(physicalInputs).toContain('finiteScalar(thicknessSample, 1.0)');
  });
});
