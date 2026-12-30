import { describe, expect, it } from 'vitest';
import {
  emit_reflection,
  parse,
  parseReflectionWire,
  validate,
} from '../../../shader-compiler/src/naga/index';
import { PHYSICAL_IRIDESCENCE_WGSL } from '../feature-physical-iridescence.js';
import { buildKernelUniformPbrWgsl } from '../kernel/core-pipeline-wgsl.js';
import type { UniformCoatMap } from '../kernel/standard-material-slots.js';
import { UNIFORM_PBR_FLAGS_ALL } from '../kernel-frame/shared-shaders.js';
import { getCachedUniformPbrBgl } from '../kernel-frame/standard-renderer-resources.js';
import type { KernelStandardMaterialInput, TextureId } from '../kernel-frame/types.js';
import {
  admittedCoatMap,
  resolveUniformMaterialLayers,
  uniformMaterialLayersChanged,
} from '../kernel-frame/uniform-material-layers.js';
import {
  registerPhysicalMaterialWgsl,
  resetPhysicalMaterialWgsl,
} from '../physical-material-registry.js';

const textures = new Map([
  ['one', 1 as TextureId],
  ['two', 2 as TextureId],
]);
const strength = { textureKey: 'one', offset: [0, 0], scale: [1, 1], uvChannel: 0 } as const;
const both: KernelStandardMaterialInput = {
  key: 'm',
  baseColor: [1, 1, 1, 1],
  clearcoat: 0.75,
  extendedMaps: { clearcoatTexture: strength, clearcoatRoughnessTexture: { ...strength } },
};

describe('Uniform Forward physical material', () => {
  it('uses the canonical layers and rebinds on map replacement without specializing on values', () => {
    const plan = resolveUniformMaterialLayers(both, textures);
    expect(plan).toMatchObject({ bits: 1, coat: 'shared', strength: 1, roughness: 1 });
    expect(uniformMaterialLayersChanged(plan, { ...both, clearcoat: 0.6 }, textures)).toBe(false);
    expect(uniformMaterialLayersChanged(plan, { ...both, anisotropy: -0.2 }, textures)).toBe(true);
    expect(
      uniformMaterialLayersChanged(plan, { key: 'm', baseColor: [1, 1, 1, 1], sheen: 1 }, textures),
    ).toBe(true);
    expect(uniformMaterialLayersChanged(plan, both, new Map([['one', 3 as TextureId]]))).toBe(true);
    expect(
      resolveUniformMaterialLayers({ ...both, customShaderKey: 'custom' }, textures),
    ).toBeUndefined();
    expect(
      resolveUniformMaterialLayers(
        {
          ...both,
          extendedMaps: {
            clearcoatTexture: strength,
            clearcoatRoughnessTexture: { textureKey: 'two' },
          },
        },
        textures,
      )?.coat,
    ).toBe('separate');
    expect(
      resolveUniformMaterialLayers(
        {
          ...both,
          extendedMaps: {
            clearcoatTexture: strength,
            clearcoatRoughnessTexture: { ...strength, uvChannel: 1 },
          },
        },
        textures,
      )?.coat,
    ).toBe('strength');
    expect(
      resolveUniformMaterialLayers(
        { key: 'm', baseColor: [1, 1, 1, 1], clearcoatTextureKey: 'one' },
        textures,
      )?.coat,
    ).toBe('strength');
    expect(admittedCoatMap(plan, 31, UNIFORM_PBR_FLAGS_ALL)).toBe('none');
    expect(admittedCoatMap(plan, 31, 0)).toBe('shared');
  });

  const maps: UniformCoatMap[] = ['none', 'strength', 'roughness', 'shared', 'separate'];
  it.each(
    maps,
  )('compiles a coat-only material with %s maps and matching layout', async (coatMap) => {
    const code = buildKernelUniformPbrWgsl({
      layerBits: 1,
      textureMask: 0,
      coatMap,
      featureFlags: 0,
    });
    expect(code).not.toMatch(
      /__FX_(TPL_|BRDF_|COAT_|ANISO_|SHEEN_)|fn d_ggx_aniso|fn d_charlie|fn evaluateIridescenceFresnel|fb_aniso_rot/,
    );
    const count = coatMap === 'none' ? 0 : coatMap === 'separate' ? 2 : 1;
    expect(code.match(/sample_material_tex_biased\(t_coat/g) ?? []).toHaveLength(count);
    expect(code.includes(' * coat_rg.r')).toBe(
      ['strength', 'shared', 'separate'].includes(coatMap),
    );
    expect(code.includes(' * coat_rg.g')).toBe(['roughness', 'shared'].includes(coatMap));
    const module = (await validate((await parse(code)).unwrap())).unwrap();
    try {
      const reflected = parseReflectionWire(
        (await emit_reflection(module, '{}')).unwrap(),
      ).boundGlobals;
      const slots = (entries: readonly { binding: number }[]) =>
        entries
          .map((x) => x.binding)
          .filter((x) => x >= 30)
          .sort();
      const actual = slots(reflected);
      expect(actual).toHaveLength(count);
      expect(slots(getCachedUniformPbrBgl('standard', true, 0, 0, coatMap)[0] ?? [])).toEqual(
        actual,
      );
    } finally {
      module.free();
    }
  });

  it('compiles each combination including mixed layers and an unspecified shared program', async () => {
    registerPhysicalMaterialWgsl({ iridescence: PHYSICAL_IRIDESCENCE_WGSL });
    try {
      for (const group of [0, 1, 2, 3, 8, 9, 10, 11]) {
        for (const irid of [0, 16]) {
          const bits = group | irid;
          const code = buildKernelUniformPbrWgsl({
            layerBits: bits,
            textureMask: 31,
            skinned: true,
          });
          expect(code.includes('fn d_ggx_aniso')).toBe(!!(bits & 8));
          expect(code.includes('fn d_charlie')).toBe(!!(bits & 2));
          expect(code.includes('fn evaluateIridescenceFresnel')).toBe(!!irid);
          expect(code.includes('let cc_spec =')).toBe(!!(bits & 1));
          (await validate((await parse(code)).unwrap())).unwrap().free();
        }
      }
      const generic = buildKernelUniformPbrWgsl({});
      expect(generic).toContain('fn d_ggx_aniso');
      expect(generic).toContain('fn d_charlie');
      (await validate((await parse(generic)).unwrap())).unwrap().free();
    } finally {
      resetPhysicalMaterialWgsl();
    }
  });
});
