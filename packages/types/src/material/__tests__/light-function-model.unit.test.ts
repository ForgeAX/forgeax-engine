import { describe, expect, it } from 'vitest';
import type { AssetGuid } from '../../index.js';
import {
  assertMaterialAsset,
  isMaterialRootDomain,
  type MaterialAsset,
  MaterialChildContractError,
  MaterialLightFunctionContractError,
  type MaterialPass,
  type MaterialRootAsset,
} from '../asset.js';
import {
  isLightFunctionAtlasFormat,
  isLightFunctionUvMode,
  isMaterialLightFunctionDeclaration,
  LIGHT_FUNCTION_ATLAS_FORMATS,
  LIGHT_FUNCTION_BAKE_PASS_PREFIX,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  LIGHT_FUNCTION_UV_MODES,
  lightFunctionBakePassName,
} from '../light-function-model.js';
import { resolveMaterialAsset } from '../resolve.js';

function makeCookedBakePass(
  format: (typeof LIGHT_FUNCTION_ATLAS_FORMATS)[number],
  lightMode = 'LightFunctionBake',
): MaterialPass {
  return {
    name: lightFunctionBakePassName(format),
    program: { module: 'forgeax::light-function-atlas-bake' },
    renderState: { tags: { LightMode: lightMode } },
  };
}

function expectLightFunctionError(
  candidate: unknown,
  material: string,
  reason: 'surface-conflict' | 'invalid-declaration' | 'unsupported-domain',
): void {
  try {
    assertMaterialAsset(candidate, material);
    throw new Error(`expected ${material} to fail with ${reason}`);
  } catch (error) {
    expect(error).toBeInstanceOf(MaterialLightFunctionContractError);
    expect(error).toMatchObject({
      code: 'material-light-function-contract-invalid',
      detail: {
        code: 'material-light-function-contract-invalid',
        material,
        reason,
        action: 'repair-light-function-contract',
      },
    });
  }

  expect(resolveMaterialAsset(material, { [material]: candidate as MaterialAsset })).toMatchObject({
    ok: false,
    error: {
      code: 'material-light-function-contract-invalid',
      detail: {
        code: 'material-light-function-contract-invalid',
        material,
        reason,
        action: 'repair-light-function-contract',
      },
    },
  });
}

describe('Light Function material model contracts', () => {
  it('includes light-function in MaterialRootDomain while keeping volume excluded', () => {
    expect(isMaterialRootDomain('surface')).toBe(true);
    expect(isMaterialRootDomain('decal')).toBe(true);
    expect(isMaterialRootDomain('light-function')).toBe(true);
    expect(isMaterialRootDomain('post-process')).toBe(true);
    expect(isMaterialRootDomain('volume')).toBe(false);
    expect(isMaterialRootDomain('unknown')).toBe(false);
  });

  it('exposes closed Atlas format and UV mode unions with runtime guards', () => {
    expect(LIGHT_FUNCTION_ATLAS_FORMATS).toEqual(['rgba8unorm', 'r8unorm', 'rgba16float']);
    expect(LIGHT_FUNCTION_UV_MODES).toEqual(['repeat', 'clamp']);

    for (const format of LIGHT_FUNCTION_ATLAS_FORMATS) {
      expect(isLightFunctionAtlasFormat(format)).toBe(true);
      expect(lightFunctionBakePassName(format)).toBe(`${LIGHT_FUNCTION_BAKE_PASS_PREFIX}${format}`);
    }
    expect(isLightFunctionAtlasFormat('bgra8unorm')).toBe(false);
    expect(isLightFunctionAtlasFormat('rgba32float')).toBe(false);
    expect(isLightFunctionAtlasFormat(null)).toBe(false);

    for (const mode of LIGHT_FUNCTION_UV_MODES) {
      expect(isLightFunctionUvMode(mode)).toBe(true);
    }
    expect(isLightFunctionUvMode('mirror')).toBe(false);
    expect(isLightFunctionUvMode(0)).toBe(false);
  });

  it('validates MaterialLightFunctionDeclaration shape strictly', () => {
    expect(isMaterialLightFunctionDeclaration({ module: 'demo::lf_clouds' })).toBe(true);
    expect(
      isMaterialLightFunctionDeclaration({ module: 'demo::lf_clouds', atlasCompatible: false }),
    ).toBe(true);
    expect(
      isMaterialLightFunctionDeclaration({ module: 'demo::lf_clouds', atlasCompatible: true }),
    ).toBe(true);
    expect(
      isMaterialLightFunctionDeclaration({ module: 'demo::lf_clouds', atlasCompatible: 'no' }),
    ).toBe(false);
    expect(isMaterialLightFunctionDeclaration({ module: '' })).toBe(false);
    expect(isMaterialLightFunctionDeclaration({ module: 'demo::lf_clouds', extra: true })).toBe(
      false,
    );
    expect(isMaterialLightFunctionDeclaration(null)).toBe(false);
    expect(isMaterialLightFunctionDeclaration('demo::lf_clouds')).toBe(false);
  });

  it('admits an explicit flat Light Function material and preserves authored values', () => {
    const root: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_flicker' },
      parameters: [
        { name: 'intensity', type: 'f32', default: 1.0 },
        { name: 'tint', type: 'vec3', default: [1, 1, 1] },
      ],
      values: { intensity: 0.8 },
    };
    const variant: MaterialAsset = {
      ...root,
      values: { intensity: 1.5, tint: [1, 0.5, 0.2] },
    };

    expect(() => assertMaterialAsset(root, 'root-lf')).not.toThrow();
    expect(() => assertMaterialAsset(variant, 'variant-lf')).not.toThrow();

    const resolvedRoot = resolveMaterialAsset('root-lf', { 'root-lf': root });
    expect(resolvedRoot.ok).toBe(true);
    if (resolvedRoot.ok) {
      expect(resolvedRoot.value.asset.domain).toBe('light-function');
      expect(resolvedRoot.value.asset.lightFunction).toEqual({ module: 'demo::lf_flicker' });
      expect(resolvedRoot.value.asset.values).toEqual({ intensity: 0.8 });
    }

    const resolvedVariant = resolveMaterialAsset('variant-lf', {
      'variant-lf': variant,
    });
    expect(resolvedVariant.ok).toBe(true);
    if (resolvedVariant.ok) {
      expect(resolvedVariant.value.asset.domain).toBe('light-function');
      expect(resolvedVariant.value.asset.lightFunction).toEqual({ module: 'demo::lf_flicker' });
      expect(resolvedVariant.value.asset.values).toEqual({
        intensity: 1.5,
        tint: [1, 0.5, 0.2],
      });
    }
  });

  it('rejects surface conflicts for lightFunction and light-function domain with surface-conflict', () => {
    expectLightFunctionError(
      {
        kind: 'material',
        domain: 'light-function',
        surface: { model: 'standard', module: 'demo::custom_surface' },
        lightFunction: { module: 'demo::lf_clouds' },
      },
      'conflict-both',
      'surface-conflict',
    );
    expectLightFunctionError(
      {
        kind: 'material',
        domain: 'light-function',
        surface: { model: 'standard', module: 'demo::custom_surface' },
      },
      'conflict-domain-only',
      'surface-conflict',
    );
    expectLightFunctionError(
      {
        kind: 'material',
        surface: { model: 'standard', module: 'demo::custom_surface' },
        lightFunction: { module: 'demo::lf_clouds' },
      },
      'conflict-no-domain',
      'surface-conflict',
    );
    expectLightFunctionError(
      {
        kind: 'material',
        domain: 'surface',
        surface: { model: 'standard', module: 'demo::custom_surface' },
        lightFunction: { module: 'demo::lf_clouds' },
      },
      'conflict-surface-domain',
      'surface-conflict',
    );
  });

  it('requires bidirectional consistency between domain light-function and lightFunction', () => {
    expectLightFunctionError(
      {
        kind: 'material',
        lightFunction: { module: 'demo::lf_clouds' },
      },
      'missing-domain',
      'unsupported-domain',
    );

    for (const domain of ['surface', 'decal', 'post-process'] as const) {
      expectLightFunctionError(
        {
          kind: 'material',
          domain,
          lightFunction: { module: 'demo::lf_clouds' },
        },
        `wrong-domain-${domain}`,
        'unsupported-domain',
      );
    }

    expectLightFunctionError(
      {
        kind: 'material',
        domain: 'light-function',
      },
      'missing-declaration',
      'invalid-declaration',
    );

    expectLightFunctionError(
      {
        kind: 'material',
        domain: 'light-function',
        lightFunction: { module: '' },
      },
      'malformed-declaration',
      'invalid-declaration',
    );
  });

  it('rejects staticSwitches, particleInputs, and subsurfaceProfile on light-function materials', () => {
    const base = {
      kind: 'material' as const,
      domain: 'light-function' as const,
      lightFunction: { module: 'demo::lf_clouds' },
    };

    expectLightFunctionError(
      { ...base, staticSwitches: { alphaClipping: true } },
      'lf-static-switches',
      'invalid-declaration',
    );
    expectLightFunctionError(
      {
        ...base,
        particleInputs: [{ name: 'life', type: 'f32', visibility: 'fragment', lane: 0 }],
      },
      'lf-particle-inputs',
      'invalid-declaration',
    );
    expectLightFunctionError(
      { ...base, subsurfaceProfile: 'skin-profile' },
      'lf-subsurface-profile',
      'invalid-declaration',
    );
  });

  it('allows only cooked LightFunctionBake passes and rejects authored passes', () => {
    const cookedRoot: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_clouds' },
      passes: [
        makeCookedBakePass('rgba8unorm'),
        makeCookedBakePass('r8unorm'),
        makeCookedBakePass('rgba16float'),
        {
          name: LIGHT_FUNCTION_SCREEN_PASS_NAME,
          program: { module: 'forgeax_material::light_function_screen' },
          renderState: { tags: { LightMode: 'LightFunctionScreen' } },
        },
      ],
    };
    expect(() => assertMaterialAsset(cookedRoot, 'cooked-lf')).not.toThrow();
    const resolvedCooked = resolveMaterialAsset('cooked-lf', { 'cooked-lf': cookedRoot });
    expect(resolvedCooked.ok).toBe(true);
    if (resolvedCooked.ok) {
      expect(resolvedCooked.value.asset.domain).toBe('light-function');
      expect(resolvedCooked.value.asset.passes).toHaveLength(4);
    }

    const base = {
      kind: 'material' as const,
      domain: 'light-function' as const,
      lightFunction: { module: 'demo::lf_clouds' },
    };

    expectLightFunctionError(
      {
        ...base,
        passes: [{ name: 'forward', program: { module: 'core/pbr' } }],
      },
      'lf-authored-pass',
      'invalid-declaration',
    );

    expectLightFunctionError(
      {
        ...base,
        passes: [makeCookedBakePass('rgba8unorm', 'Forward')],
      },
      'lf-wrong-light-mode',
      'invalid-declaration',
    );

    expectLightFunctionError(
      {
        ...base,
        passes: [
          {
            name: 'light-function-bake:bgra8unorm',
            program: { module: 'forgeax::light-function-atlas-bake' },
            renderState: { tags: { LightMode: 'LightFunctionBake' } },
          },
        ],
      },
      'lf-invalid-bake-format',
      'invalid-declaration',
    );

    expectLightFunctionError(
      {
        ...base,
        passes: [
          makeCookedBakePass('rgba8unorm'),
          { name: 'forward', program: { module: 'core/pbr' } },
        ],
      },
      'lf-mixed-passes',
      'invalid-declaration',
    );

    expectLightFunctionError({ ...base, passes: [] }, 'lf-empty-passes', 'invalid-declaration');
  });

  it('resolves parent-bearing Light Function children and rejects root-owned overrides', () => {
    const root: MaterialRootAsset = {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'demo::lf_base' },
      parameters: [{ name: 'intensity', type: 'f32', default: 1.0 }],
      values: { intensity: 1.0 },
    };
    const validChild: MaterialAsset = {
      kind: 'material',
      parent: 'root-lf',
      values: { intensity: 1.5 },
    };
    expect(() => assertMaterialAsset(validChild, 'child-lf')).not.toThrow();

    const resolved = resolveMaterialAsset('child-lf', {
      'root-lf': root,
      'child-lf': validChild,
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.chain).toEqual(['root-lf', 'child-lf']);
      expect(resolved.value.asset.domain).toBe('light-function');
      expect(resolved.value.asset.lightFunction).toEqual({ module: 'demo::lf_base' });
      expect(resolved.value.asset.values).toEqual({ intensity: 1.5 });
    }

    const forbiddenChild = {
      kind: 'material' as const,
      parent: 'root-lf' as unknown as AssetGuid,
      lightFunction: { module: 'demo::lf_other' },
      values: { intensity: 1.5 },
    };
    try {
      assertMaterialAsset(forbiddenChild, 'bad-child-lf');
      throw new Error('expected child contract failure');
    } catch (error) {
      expect(error).toBeInstanceOf(MaterialChildContractError);
      expect(error).toMatchObject({
        code: 'material-child-contract-invalid',
        detail: {
          code: 'material-child-contract-invalid',
          material: 'bad-child-lf',
          parent: 'root-lf',
          forbidden: ['lightFunction'],
          action: 'remove-forbidden-fields',
        },
      });
    }
  });
});
