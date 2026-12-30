import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BRDF_SUN_DISC_WGSL,
  buildSurfaceV1PreambleWgsl,
  CLIPPING_WGSL,
  EYE_SHADING_WGSL,
  HAIR_SHADING_WGSL,
  PHYSICAL_ANISOTROPY_WGSL,
  PHYSICAL_CLEARCOAT_WGSL,
  PHYSICAL_CLOTH_WGSL,
  PHYSICAL_IRIDESCENCE_WGSL,
  PHYSICAL_SHEEN_WGSL,
  PREINTEGRATED_SKIN_WGSL,
  STANDARD_ENV_BRDF_LUT_WGSL,
  STANDARD_GBUFFER_OUTPUT_WGSL,
  SUBSURFACE_SHADING_WGSL,
  TANGENT_FRAME32_WGSL,
  TBN_FULL_WGSL,
  TEXTURE_COORDINATES_WGSL,
  THIN_TRANSLUCENT_WGSL,
} from '../index.js';
import { analyzeCustomWgslForVisibilityShading } from '../kernel-frame/visibility-buffer/material-eligibility.js';

describe('Wave E 18 authoritative WGSL exports', () => {
  const staticModules: readonly (readonly [string, string])[] = [
    ['TANGENT_FRAME32_WGSL', TANGENT_FRAME32_WGSL],
    ['TBN_FULL_WGSL', TBN_FULL_WGSL],
    ['TEXTURE_COORDINATES_WGSL', TEXTURE_COORDINATES_WGSL],
    ['CLIPPING_WGSL', CLIPPING_WGSL],
    ['PHYSICAL_CLEARCOAT_WGSL', PHYSICAL_CLEARCOAT_WGSL],
    ['PHYSICAL_SHEEN_WGSL', PHYSICAL_SHEEN_WGSL],
    ['PHYSICAL_CLOTH_WGSL', PHYSICAL_CLOTH_WGSL],
    ['PHYSICAL_ANISOTROPY_WGSL', PHYSICAL_ANISOTROPY_WGSL],
    ['PHYSICAL_IRIDESCENCE_WGSL', PHYSICAL_IRIDESCENCE_WGSL],
    ['THIN_TRANSLUCENT_WGSL', THIN_TRANSLUCENT_WGSL],
    ['HAIR_SHADING_WGSL', HAIR_SHADING_WGSL],
    ['EYE_SHADING_WGSL', EYE_SHADING_WGSL],
    ['SUBSURFACE_SHADING_WGSL', SUBSURFACE_SHADING_WGSL],
    ['PREINTEGRATED_SKIN_WGSL', PREINTEGRATED_SKIN_WGSL],
    ['BRDF_SUN_DISC_WGSL', BRDF_SUN_DISC_WGSL],
    ['STANDARD_GBUFFER_OUTPUT_WGSL', STANDARD_GBUFFER_OUTPUT_WGSL],
    ['STANDARD_ENV_BRDF_LUT_WGSL', STANDARD_ENV_BRDF_LUT_WGSL],
  ];

  it('exports all 17 static WGSL modules free of preprocessor directives', () => {
    expect(staticModules.length).toBe(17);
    for (const [name, wgsl] of staticModules) {
      expect(wgsl.trim().length, `${name} should be non-empty`).toBeGreaterThan(40);
      expect(wgsl, `${name} must strip preprocessor directives`).not.toMatch(
        /^\s*#(?:import|define_import_path|ifdef|ifndef|if|else|endif)\b/m,
      );
    }
    expect(TANGENT_FRAME32_WGSL).toContain('fn decodeTangentFrame32(');
    expect(CLIPPING_WGSL).toContain('fn clippedByPlanes(');
    expect(CLIPPING_WGSL).toContain('fn viewClippingCap(');
    expect(PHYSICAL_CLEARCOAT_WGSL).toContain('ClearcoatLayer');
    expect(HAIR_SHADING_WGSL).toContain('hairDirectLobes');
    expect(EYE_SHADING_WGSL).toContain('eyeDirectLobes');
    expect(BRDF_SUN_DISC_WGSL).toContain('sunDiscSpecularTerms');
    expect(STANDARD_GBUFFER_OUTPUT_WGSL).toContain('struct GBufferOutput');
    expect(STANDARD_ENV_BRDF_LUT_WGSL).toContain('fn environmentDfg(');
  });

  it('builds buildSurfaceV1PreambleWgsl across opaque, mask, hash, and shadow-pass permutations without directives', () => {
    const combos = [
      {},
      { alphaMask: true },
      { alphaHash: true },
      { shadowPass: true, alphaMask: true },
      { alphaHash: true, shadowPass: true },
    ] as const;
    for (const sw of combos) {
      const wgsl = buildSurfaceV1PreambleWgsl(sw);
      expect(wgsl.length).toBeGreaterThan(200);
      expect(wgsl).not.toMatch(/^\s*#(?:import|define_import_path|ifdef|ifndef|if|else|endif)\b/m);
      expect(wgsl).toContain('struct Surface');
      expect(wgsl).toContain('fn surfaceTriplanarWeights(');
      expect(wgsl).toContain('fn surfaceSampleNormalWS(');
      expect(wgsl).toContain('fn surfacePerturbNormal(');
      expect(wgsl).not.toMatch(/\bdpdx\s*\(/);
    }
    const withDeriv = buildSurfaceV1PreambleWgsl({ fragmentDerivatives: true });
    expect(withDeriv).toContain('fn surfacePerturbNormal(');
    expect(withDeriv).toContain('dpdx(positionWS)');
    expect(withDeriv).toContain('dpdy(height)');
  });

  it('routes surfacePerturbNormal away from compute visibility shading while allowing surfaceTriplanarWeights and surfaceSampleNormalWS', () => {
    const triplanarRes = analyzeCustomWgslForVisibilityShading(`
      fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
        let w = surfaceTriplanarWeights(input.vertexNormalWS, 4.0);
        var s = default_surface_data(input);
        s.baseColor = w;
        return s;
      }
    `);
    expect(triplanarRes.eligible).toBe(true);

    const sampleNormalRes = analyzeCustomWgslForVisibilityShading(`
      fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
        var s = default_surface_data(input);
        s.normalWS = surfaceSampleNormalWS(input, vec3<f32>(0.5, 0.5, 1.0), 1.0);
        return s;
      }
    `);
    expect(sampleNormalRes.eligible).toBe(true);

    const perturbRes = analyzeCustomWgslForVisibilityShading(`
      fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
        var s = default_surface_data(input);
        s.normalWS = surfacePerturbNormal(input.vertexNormalWS, input.positionWS, input.positionWS.x, 0.5);
        return s;
      }
    `);
    expect(perturbRes.eligible).toBe(false);
  });

  it('documents every procedural_v1 WGSL function signature and surfaceSampleNormalWS in custom-surface-shaders.md', () => {
    const proceduralWgsl = readFileSync(
      fileURLToPath(new URL('../procedural_v1.wgsl', import.meta.url)),
      'utf8',
    );
    const customSurfaceDoc = readFileSync(
      fileURLToPath(new URL('../../features/custom-surface-shaders.md', import.meta.url)),
      'utf8',
    );
    const procFns = [...proceduralWgsl.matchAll(/^fn\s+(proc[A-Za-z0-9_]+)\s*\(/gm)].map(
      (m) => m[1] as string,
    );
    expect(procFns.length).toBeGreaterThanOrEqual(25);
    for (const fnName of procFns) {
      expect(
        customSurfaceDoc,
        `custom-surface-shaders.md must document signature for ${fnName}`,
      ).toContain(`fn ${fnName}(`);
    }
    expect(customSurfaceDoc).toContain('fn surfaceSampleNormalWS(');
  });
});
