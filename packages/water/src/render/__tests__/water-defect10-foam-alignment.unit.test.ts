import { readFileSync } from 'node:fs';
import { PackageId } from '@forgeax/engine-pack/guid';
import { createShaderProgramCompiler } from '@forgeax/engine-shader-compiler';
import type { MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../content.js';
import {
  createWaterMaterialAsset,
  createWaterMaterialFamilyClosure,
  WATER_BASE_PARAMETERS,
  WATER_MATERIAL_SOURCE_KEYS,
} from '../../material-family.js';
import {
  compileSingleLayerWaterProgramSet,
  packSingleLayerWaterMaterialParameters,
  WATER_SLW_USER_BINDING_SLOTS,
} from '../slw-material-lowering.js';
import { WATER_MATERIAL_GROUP1_SLOTS } from '../wave-material.js';

describe('SLW Procedural Textures and Surface Foam Uniform Alignment', () => {
  it('purges CPU 512x512 Worley/FBM texture synthesis and FALLBACK_GERSTNER_SPECS from water-surface-sync', () => {
    const syncSource = readFileSync(new URL('../water-surface-sync.ts', import.meta.url), 'utf8');
    expect(syncSource).not.toContain('buildDefaultPorousFoamRgba');
    expect(syncSource).not.toContain('buildDefaultWaterNormalRgba');
    expect(syncSource).not.toContain('FALLBACK_GERSTNER_SPECS');
    expect(syncSource).not.toContain('foamEmissiveColor');
  });

  it('compiles SLW 4-BGL shader variants with dedicated @group(1) texture/sampler slots and zero t_emissive hijack', () => {
    const pkg = PackageId.parse('019fc0e7-2200-7000-8000-000000000099');
    if (!pkg.ok) throw new Error('invalid test package id');
    const closure = createWaterMaterialFamilyClosure(pkg.value);
    const oceanMat = closure.assetsBySourceKey[WATER_MATERIAL_SOURCE_KEYS.ocean] as MaterialAsset;

    const programs = compileSingleLayerWaterProgramSet({
      asset: oceanMat,
      vertexMode: 'quadtree',
    });
    expect(programs.forwardWgsl).toContain(
      `@group(1) @binding(${WATER_MATERIAL_GROUP1_SLOTS.foamTexture}) var waterFoamTexture: texture_2d<f32>;`,
    );
    expect(programs.forwardWgsl).toContain(
      `@group(1) @binding(${WATER_MATERIAL_GROUP1_SLOTS.normalTexture}) var waterNormalTexture: texture_2d<f32>;`,
    );
    expect(programs.forwardWgsl).toContain(
      `@group(1) @binding(${WATER_SLW_USER_BINDING_SLOTS.riverFlowNormalTexture}) var riverFlowNormalTexture: texture_2d<f32>;`,
    );
    expect(programs.forwardWgsl).not.toContain('t_emissive');
  });

  it('packs Surface Foam & WaterSurface numeric parameters into 16-byte aligned u_mat.extra vec4 slots', () => {
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
      overrides: {
        waterRoughness: 0.035,
        waterSpecular: 0.24,
        absorptionScale: 9.5,
      },
    });
    const programs = compileSingleLayerWaterProgramSet({ asset: mat });
    const packed = packSingleLayerWaterMaterialParameters(programs.paramSlots, mat.values ?? {});
    expect(packed.byteLength % 16).toBe(0);

    const roughnessSlot = programs.paramSlots.find((s) => s.name === 'waterRoughness');
    const specularSlot = programs.paramSlots.find((s) => s.name === 'waterSpecular');
    const absorptionScaleSlot = programs.paramSlots.find((s) => s.name === 'absorptionScale');
    expect(roughnessSlot).toBeDefined();
    expect(specularSlot).toBeDefined();
    expect(absorptionScaleSlot).toBeDefined();
    expect(packed[(roughnessSlot?.slotIndex ?? 0) * 4]).toBeCloseTo(0.035, 5);
    expect(packed[(specularSlot?.slotIndex ?? 0) * 4]).toBeCloseTo(0.24, 5);
    expect(packed[(absorptionScaleSlot?.slotIndex ?? 0) * 4]).toBeCloseTo(9.5, 5);
  });

  it('enforces unconditional directional volume lighting, sky diffuse GI restoration, upper-hemisphere crest normal, wave-crest convergence foam driver, and Naga-valid 4-BGL variants', async () => {
    expect(WATER_BASE_PARAMETERS.foamEmissive).toEqual([0, 0, 0]);
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const set = compileSingleLayerWaterProgramSet({ asset: mat, vertexMode: 'quadtree' });
    const setNoExtras = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
      forwardExtras: false,
    });

    expect(set.forwardWgsl).not.toContain('slwEvalDirectionalVolumeLighting(');
    expect(set.forwardWgsl).toContain('(*sm).vdir += slwEvaluateLightPhase(');
    expect(set.forwardWgsl).toContain('slwResolveSkyDiffuseIrradiance(');
    expect(set.forwardWgsl).toContain(
      'let wpoCrest = max((waveEval.displacement.y - 0.48) / 0.48, 0.0);',
    );
    expect(set.forwardWgsl).not.toContain(
      'else if (!input.frontFacing && dot(surfaceNormalYUp, viewDirWS) < 0.0)',
    );

    const compile = createShaderProgramCompiler();
    for (const [label, wgsl] of [
      ['forward', set.forwardWgsl],
      ['forward-no-extras', setNoExtras.forwardWgsl],
      ['deferred-full', set.deferredFullWgsl],
      ['deferred-full-temporal', set.deferredFullTemporalWgsl],
      ['deferred-compact', set.deferredCompactWgsl],
      ['deferred-compact-temporal', set.deferredCompactTemporalWgsl],
    ] as const) {
      const res = await compile(wgsl, {
        id: label,
        renderEntries: { vertex: 'vs_main', fragment: 'fs_main' },
      });
      if (!res.ok) {
        throw new Error(`Naga failed on ${label}: ${JSON.stringify(res.error)}`);
      }
    }
  }, 30_000);
});
