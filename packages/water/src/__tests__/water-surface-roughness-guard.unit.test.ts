import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SHADER_DIR = resolve(import.meta.dirname, '../shaders');
const WATER_SURFACE_WGSL = readFileSync(resolve(SHADER_DIR, 'water-surface.wgsl'), 'utf8');
const WATER_DEFORMATION_WGSL = readFileSync(
  resolve(SHADER_DIR, 'water-deformation-default.wgsl'),
  'utf8',
);

describe('Single-Layer Water anti-oscillation roughness and distant-wave guards', () => {
  it('forbids screen-space derivative normal-variance roughness inflation in water-surface.wgsl', () => {
    expect(WATER_SURFACE_WGSL).not.toMatch(/dpdx\s*\(\s*surfaceNormalYUp\s*\)/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/dpdy\s*\(\s*surfaceNormalYUp\s*\)/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/\bscreenRippleVar\b/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/\bnyqSlopeVar\b/);
    expect(WATER_SURFACE_WGSL).not.toMatch(/\bconservedWaterRoughness\b/);
  });

  it('keeps SLW surface roughness strictly on the Fresnel-blended base plus foam contract', () => {
    expect(WATER_SURFACE_WGSL).toMatch(
      /let\s+roughness\s*=\s*clamp\s*\(\s*mix\s*\(\s*material\.waterRoughness\s*,\s*material\.waterFresnelRoughness\s*,\s*waterFresnel\s*\)\s*\+\s*material\.foamRoughness\s*\*\s*foam\.opacityMask\s*,\s*0\.02\s*,\s*1\.0\s*,?\s*\)/,
    );
  });

  it('retains distant geometric normal and WPO camera-distance attenuation across outer QuadTree LODs', () => {
    expect(WATER_DEFORMATION_WGSL).toContain('waterDistantNormalOffsetM');
    expect(WATER_DEFORMATION_WGSL).toContain('waterDistantNormalLengthM');
    expect(WATER_DEFORMATION_WGSL).toContain('currentFarFade');
    expect(WATER_SURFACE_WGSL).toContain('fsFarFlatten');
  });
});
