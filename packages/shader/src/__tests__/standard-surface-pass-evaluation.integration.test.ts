import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripWgslComments } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';

function source(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8');
}

function entryBody(sourceText: string, entry: string): string {
  sourceText = stripWgslComments(sourceText);
  const start = sourceText.indexOf(`fn ${entry}`);
  const end = sourceText.indexOf('\n@fragment', start + 1);
  return sourceText.slice(start, end < 0 ? sourceText.length : end);
}

describe('Standard Surface pass evaluation', () => {
  it('evaluates the selected Surface once in every rigid and skinned material pass', () => {
    for (const name of ['default-standard-pbr.wgsl', 'default-standard-pbr-skin.wgsl']) {
      const shader = source(name);
      // ShadowCaster is a shared `shadow_caster.wgsl` material entry, while
      // each Standard material template owns the forward and deferred entries.
      for (const entry of ['fs_main', 'fs_gbuffer']) {
        // Both templates share one lit forward body between fs_main, fs_opaque
        // and (rigid only) the OIT accumulation entries. The skinned template
        // shares its G-buffer body between fs_gbuffer and the visible-surface
        // `fs_gbuffer_uncovered` entry through `skinGBuffer`.
        const skinGBuffer = entry === 'fs_gbuffer' && shader.includes('fn skinGBuffer(');
        if (skinGBuffer) {
          expect(entryBody(shader, 'fs_gbuffer(')).toContain(
            'return skinGBuffer(standardParallaxInput(in), frontFacing, false).full;',
          );
          expect(entryBody(shader, 'fs_gbuffer_uncovered(')).toContain(
            'skinGBuffer(standardParallaxInput(in), frontFacing, false).full',
          );
        }
        const owner =
          entry === 'fs_gbuffer'
            ? skinGBuffer
              ? 'skinGBuffer'
              : 'standardGBuffer'
            : name === 'default-standard-pbr.wgsl'
              ? 'standardForwardLitSurface'
              : 'standardSkinForwardLit';
        const body = entryBody(shader, `${owner}(`);
        expect(body, `${name}:${owner} must exist`).toContain(`fn ${owner}`);
        const preparation = entryBody(shader, 'prepareStandardForwardSurface(');
        const evaluations = entry === 'fs_main' ? preparation : body;
        expect(
          evaluations.match(
            /(?:evaluateStandardSurface|evaluate_surface|forgeax_evaluate_surface_from_fragments)\s*\(/g,
          ),
          `${name}:${entry}`,
        ).toHaveLength(1);
        if (entry === 'fs_main') {
          const forward = entryBody(shader, 'fs_main(');
          const sampling = forward.indexOf('prepareStandardForwardSurface(');
          const rejection = forward.indexOf(
            'if (standardSurfaceRejected(prepared.surface)) { discard; }',
          );
          const lighting = forward.indexOf(`${owner}(`);
          expect(sampling).toBeGreaterThan(0);
          expect(rejection).toBeGreaterThan(sampling);
          expect(lighting).toBeGreaterThan(rejection);
          expect(preparation).toContain('shadingNormalSpread(surface.normalWS)');
          expect(preparation).not.toContain('discard;');
          expect(body).not.toContain('alphaTestSurface(surface)');
        } else expect(body).toContain('alphaTestSurface(surface)');
        if (entry === 'fs_main') expect(body).toContain('surface.opacity');
        expect(body).toContain('surface.baseColor');
        if (entry === 'fs_main' && name === 'default-standard-pbr.wgsl') {
          const raw = entryBody(shader, 'standardForwardRawLitSurface(');
          expect(raw).toContain('standardForwardShadingNormal(prepared.surface.normalWS)');
          expect(raw).toContain('standardForwardLitSurface(in, frontFacing, prepared, normal,');
        } else expect(body).toContain('surface.normalWS');
        expect(body).toContain('surface.metallic');
        expect(body).toContain('surface.roughness');
        expect(body).toContain('surface.emissive');
        if (entry === 'fs_gbuffer') {
          expect(body).toContain('encodeStandardGBuffer(');
          expect(body).toContain('encodeCompactStandardGBuffer(');
          expect(entryBody(shader, 'fs_gbuffer_compact(')).toContain(`${owner}(`);
          expect(body).toContain('evaluateStandardSpecular(physicalMaterialUvs(in),');
          expect(body).not.toContain('evaluateStandardEnvironment(');
          expect(body).not.toContain('evaluateStandardDirect(');
        }
        expect(body).toContain('surface.occlusion');
      }
    }
  });
});
