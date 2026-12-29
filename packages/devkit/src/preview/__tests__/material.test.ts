import { describe, expect, it } from 'vitest';
import {
  resourcePresentationSource,
  toolPreviewHostSource,
} from '../../host/resource-presentation-source.js';
import { executeMaterialPreview, materialSampledTextureBudgetFacts } from '../domains/material.js';

describe('material.preview sampled-texture budget', () => {
  const ownerFacts = {
    subjectDigest: 'sha256:subject',
    bindingsDigest: 'sha256:bindings',
    closureDigest: 'sha256:closure',
    sampledTextureLimit: 16,
    sampledTextureRequired: 21,
    sampledTextureTransmission: 'exceeded',
    sampledTextureConflicts: 'metallicTexture,roughnessTexture',
  };

  it('parses owner budget facts and ignores incomplete ones', () => {
    expect(materialSampledTextureBudgetFacts(ownerFacts)).toEqual({
      limit: 16,
      required: 21,
      transmission: 'exceeded',
      conflicts: ['metallicTexture', 'roughnessTexture'],
      parallax: 'none',
      warnings: [],
    });
    expect(
      materialSampledTextureBudgetFacts({ ...ownerFacts, sampledTextureConflicts: '' }),
    ).toMatchObject({ conflicts: [] });
    expect(
      materialSampledTextureBudgetFacts({ ...ownerFacts, sampledTextureTransmission: 'maybe' }),
    ).toBeUndefined();
    expect(materialSampledTextureBudgetFacts({ subjectDigest: 'sha256:subject' })).toBeUndefined();
  });

  it('warns that parallax falls back to normal mapping under shared transmission', () => {
    const facts = materialSampledTextureBudgetFacts({
      ...ownerFacts,
      sampledTextureRequired: 16,
      sampledTextureTransmission: 'shared',
      sampledTextureConflicts: '',
      sampledTextureParallax: 'normal-mapping',
    });
    expect(facts?.parallax).toBe('normal-mapping');
    expect(facts?.warnings).toEqual([
      expect.stringMatching(/parallax.*normal mapping.*shared transmission.*16-texture/),
    ]);
    expect(
      materialSampledTextureBudgetFacts({ ...ownerFacts, sampledTextureParallax: 'maybe' }),
    ).toBeUndefined();
  });

  it.each([
    [true, true],
    [false, true],
    [true, false],
  ])('checks Renderer and World readiness before the material oracle (%s, %s)', async (rendererReady, worldReady) => {
    const guid = 'mat-001';
    const result = await executeMaterialPreview({ guid } as never, {
      subject: {
        guid,
        asset: {
          kind: 'material',
          passes: [{ name: 'forward', program: { module: 'forgeax::default-standard-pbr' } }],
        },
        ownerFacts,
      },
      renderer: {
        rendererReady,
        worldReady,
        drawCalls: 1,
        nonBlackPixels: 100,
        observation: {
          subjectDigest: 'sha256:subject',
          program: 'forgeax::default-standard-pbr',
          pass: 'forward',
          bindingsDigest: 'sha256:bindings',
          closureDigest: 'sha256:closure',
        },
      } as never,
      runId: 'run-1',
    });
    if (!rendererReady || !worldReady) {
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'resource-preview-oracle-failed', detail: { phase: 'renderer' } },
      });
      return;
    }
    expect(result).toMatchObject({
      ok: true,
      value: {
        oracle: { status: 'passed' },
        sampledTextureBudget: { limit: 16, required: 21, transmission: 'exceeded' },
      },
    });
  });

  it('surfaces structured shader-compile-failed renderer errors instead of silently passing material preview', async () => {
    const guid = 'mat-water-broken';
    const result = await executeMaterialPreview({ guid } as never, {
      subject: {
        guid,
        asset: {
          kind: 'material',
          passes: [{ name: 'forward', program: { module: 'forgeax::single-layer-water' } }],
        },
        ownerFacts,
      },
      renderer: {
        rendererReady: true,
        worldReady: true,
        drawCalls: 1,
        nonBlackPixels: 4200,
        rendererErrors: [
          {
            code: 'shader-compile-failed',
            message:
              'Error while parsing WGSL: :1155:1 error: invalid character found\n#if WATER_FLUID_SIMULATION == true',
          },
        ],
        observation: {
          subjectDigest: 'sha256:subject',
          program: 'forgeax::single-layer-water',
          pass: 'forward',
          bindingsDigest: 'sha256:bindings',
          closureDigest: 'sha256:closure',
        },
      } as never,
      runId: 'run-compile-err',
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'resource-preview-oracle-failed',
        detail: {
          phase: 'oracle',
          oracle: { status: 'failed' },
          compileErrors: [
            expect.objectContaining({
              code: 'shader-compile-failed',
              message: expect.stringContaining('WATER_FLUID_SIMULATION'),
            }),
          ],
        },
      },
    });
  });

  it('wires lazy single-layer-water subsystem detection into dev/tool material preview hosts', () => {
    expect(resourcePresentationSource).toContain('async function isSingleLayerWaterPreviewAsset');
    expect(resourcePresentationSource).toContain("surface?.model === 'single-layer-water'");
    expect(resourcePresentationSource).toContain(
      "program?.module === 'forgeax::single-layer-water'",
    );
    const toolHost = toolPreviewHostSource('');
    expect(toolHost).toContain("resource?.kind === 'material'");
    expect(toolHost).toContain("import('@forgeax/engine/water/app')");
  });
});
