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
    const name = 'default-standard-pbr.wgsl';
    const shader = source(name);
    expect(shader).toContain('#ifdef SKINNING_ENABLED');
    expect(entryBody(shader, 'fs_gbuffer_uncovered(')).toContain(
      'standardGBuffer(standardParallaxInput(in), frontFacing, false',
    );
    // ShadowCaster is a shared `shadow_caster.wgsl` material entry, while
    // the unified Standard material template owns the forward and deferred entries.
    for (const entry of ['fs_main', 'fs_gbuffer']) {
      const owner = entry === 'fs_gbuffer' ? 'standardGBuffer' : 'standardForwardLitSurface';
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
          'if (surfaceAlphaRejected(prepared.surface.opacity, prepared.surface.alphaClipThreshold)) { discard; }',
        );
        const lighting = forward.indexOf('standardForwardRawLitSurface(');
        expect(sampling).toBeGreaterThan(0);
        expect(rejection).toBeGreaterThan(sampling);
        expect(lighting).toBeGreaterThan(rejection);
        expect(preparation).toContain('geometricNormalSpread(safeWorldNormal)');
        expect(preparation).not.toContain('shadingNormalSpread(surface.normalWS)');
        expect(preparation).not.toContain('discard;');
        expect(body).not.toContain('alphaTestSurface(surface)');
      } else expect(body).toContain('alphaTestSurface(surface)');
      if (entry === 'fs_main') expect(body).toContain('surface.opacity');
      const material = entry === 'fs_main' ? body : source('material/standard-raster-surface.wgsl');
      expect(material).toContain('surface.baseColor');
      if (entry === 'fs_main') {
        const raw = entryBody(shader, 'standardForwardRawLitSurface(');
        expect(raw).toContain('standardForwardShadingNormal(prepared.surface.normalWS)');
        expect(raw).toContain('standardForwardLitSurface(in, frontFacing, prepared, normal,');
      } else expect(material).toContain('surface.normalWS');
      expect(material).toContain('surface.metallic');
      expect(material).toContain('surface.roughness');
      expect(material).toContain('surface.emissive');
      if (entry === 'fs_gbuffer') {
        expect(body).toContain('encodeStandardDeferredSurface(surface, physicalMaterialUvs(in)');
        expect(material).toContain('encodeStandardGBuffer(');
        expect(material).toContain('encodeCompactStandardGBuffer(');
        expect(entryBody(shader, 'fs_gbuffer_compact(')).toContain(`${owner}(`);
        expect(material).toContain('evaluateStandardSpecular(uvs,');
        expect(body + material).not.toContain('evaluateStandardEnvironment(');
        expect(body + material).not.toContain('evaluateStandardDirect(');
      }
      expect(material).toContain('surface.occlusion');
    }
  });
});
