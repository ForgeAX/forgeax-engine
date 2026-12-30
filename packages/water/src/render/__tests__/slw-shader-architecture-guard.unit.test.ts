import { readFileSync } from 'node:fs';
import { createShaderProgramCompiler } from '@forgeax/engine-shader-compiler';
import { describe, expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../content.js';
import { createWaterMaterialAsset } from '../../material-family.js';
import { compileSingleLayerWaterProgramSet } from '../slw-material-lowering.js';

describe('Single-Layer Water shader architecture guardrails', () => {
  it('keeps all SLW WGSL in packages/water/src/shaders/slw/*.wgsl and uses the macro-driven ShadingModel contract with zero inline WGSL hooks or post-lowering monkey-patches', () => {
    const loweringSource = readFileSync(
      new URL('../slw-material-lowering.ts', import.meta.url),
      'utf8',
    );
    const embeddedSource = readFileSync(
      new URL('../../shaders/embedded.ts', import.meta.url),
      'utf8',
    );

    // Part 1: all SLW helper & ShadingModel modules live in real .wgsl files imported via ?raw
    for (const rel of [
      'scene-sampling.wgsl',
      'medium-transport.wgsl',
      'caustics.wgsl',
      'shading-model.wgsl',
    ]) {
      const wgslSrc = readFileSync(new URL(`../../shaders/slw/${rel}`, import.meta.url), 'utf8');
      expect(wgslSrc).not.toContain('__FX_TPL_');
      expect(wgslSrc).not.toContain('__FX_RTPL_');
      expect(embeddedSource).toContain(`./slw/${rel}?raw`);
    }

    expect(loweringSource).not.toContain('SLW_HELPERS_WGSL');
    expect(loweringSource).not.toContain('buildSlwSceneSamplingWgsl');
    expect(loweringSource).not.toContain('/* wgsl */');
    expect(loweringSource).not.toMatch(/^\s*fn\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/m);
    expect(loweringSource.split('\n').length).toBeLessThan(700);

    // Part 2: zero post-lowering string monkey-patching AND zero TS code-snippet hook injection
    for (const forbidden of [
      'specializeSlwShadingModelWgsl',
      'stripBalancedWgslBlocks',
      'stripSecondOccurrence',
      'fsSurfaceWgsl',
      'fsSpecularOverrideWgsl',
      'fsDirectLightingPreLoopWgsl',
      'fsDirectLightingDeltaWgsl',
      'fsDirectionalLightingDeltaWgsl',
      'fsPlanarReflectionWgsl',
      'fsIndirectLightingWgsl',
      'fsFinishLightingWgsl',
      'fsOutputPreambleWgsl',
      'fsReturnTypeWgsl',
      'fsReturnWgsl',
      'vsExtraVaryingsWgsl',
      'vsClipOverrideWgsl',
    ]) {
      expect(loweringSource).not.toContain(forbidden);
    }

    expect(loweringSource).toContain('return buildKernel4BglCustomSurfaceWgsl({');
    expect(loweringSource).toContain('shadingModel: {');
    expect(loweringSource).toContain("'KERNEL_SHADING_MODEL'");
    expect(loweringSource).toContain("'KERNEL_SM_DIR_LIGHT'");
    expect(loweringSource).toContain("'KERNEL_SM_PLANAR_REFLECTION'");
    expect(loweringSource).toContain("'KERNEL_SM_CUSTOM_OUTPUT'");
  });

  it('compiles all 5 SLW variants across vertex modes and forwardExtras modes cleanly through Naga with macro-driven ShadingModel pruning', async () => {
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const compile = createShaderProgramCompiler();

    for (const vertexMode of ['auto', 'quadtree', 'static-mesh'] as const) {
      for (const forwardExtras of [true, false]) {
        const programs = compileSingleLayerWaterProgramSet({
          asset: mat,
          vertexMode,
          forwardExtras,
        });
        const variants: readonly (readonly [string, string])[] =
          vertexMode === 'quadtree' && forwardExtras
            ? [
                ['forward', programs.forwardWgsl],
                ['deferred-full', programs.deferredFullWgsl],
                ['deferred-full-temporal', programs.deferredFullTemporalWgsl],
                ['deferred-compact', programs.deferredCompactWgsl],
                ['deferred-compact-temporal', programs.deferredCompactTemporalWgsl],
              ]
            : [['forward', programs.forwardWgsl]];

        for (const [label, wgsl] of variants) {
          expect(wgsl).toContain('const metallic = 0.0;');
          expect(wgsl).toContain('const is_transparent = false;');
          expect(wgsl).toContain('shadingModelEvaluateVertex(');
          expect(wgsl).toContain('shadingModelEvaluateSurface(');
          expect(wgsl).toContain('shadingModelOnDirectionalLight(');
          expect(wgsl).toContain('shadingModelSamplePlanarReflection(');
          expect(wgsl).toContain('shadingModelResolveIndirect(');
          expect(wgsl).toContain('shadingModelFinishLighting(');
          expect(wgsl).toContain('slwProjectFarPlanarPos(');
          expect(wgsl).toContain('slwPlanarReflectionFrustumFade(');
          expect(wgsl).not.toContain('_rp_base.a > 0.0 && metallic > 0.0');
          expect(wgsl).not.toContain('(u_view.view_flags.x & 1024u) != 0u');
          expect(wgsl).not.toContain('if (!skip_fog && is_transparent)');
          expect(wgsl).not.toContain('unitNormalSpread(geom_n)');
          expect(wgsl).not.toContain('if (kind == 0u)');

          const compiled = await compile(wgsl, {
            id: `slw-arch-guard-${vertexMode}-${forwardExtras ? 'extras' : 'noextras'}-${label}`,
            renderEntries: { vertex: 'vs_main', fragment: 'fs_main' },
          });
          expect(compiled.ok, `${vertexMode}/${forwardExtras}/${label} failed Naga`).toBe(true);
        }
      }
    }
  }, 45_000);
});
