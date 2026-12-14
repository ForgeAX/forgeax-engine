// Restored from 9f09ae2490~1 & adapted to surviving Materials + render-system-extract contracts
import { STANDARD_MATERIAL_PARAM_SCHEMA, standardSurfaceParameters } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Materials } from '../materials';
import { materialNormalScale, materialStandardTextureMask } from '../render-system-extract';

describe('Materials.standard public & clearcoat contract', () => {
  it('samples only authored textures while preserving the shared Surface slot contract', () => {
    const maps = STANDARD_MATERIAL_PARAM_SCHEMA.filter(
      (parameter) => parameter.type === 'texture2d',
    );
    const base = Materials.standard({ baseColor: [1, 1, 1, 1] });
    const surfaceSlots = standardSurfaceParameters([]).filter(
      (parameter) => parameter.type === 'texture',
    );
    expect(base.parameters?.filter((parameter) => parameter.type === 'texture')).toEqual(
      surfaceSlots,
    );
    expect(
      materialStandardTextureMask(
        base.parameters,
        'forgeax::default-standard-pbr',
        base.values ?? {},
      ),
    ).toBe(0);
    for (const [index, map] of maps.entries()) {
      const material = Materials.standard({ baseColor: [1, 1, 1, 1], [map.name]: 1 });
      expect(material.values?.[map.name]).toBe(1);
      expect(
        materialStandardTextureMask(
          material.parameters,
          'forgeax::default-standard-pbr',
          material.values ?? {},
        ),
      ).toBe(2 ** index);
    }
  });

  it('publishes canonical defaults for omitted Standard numeric values', () => {
    const material = Materials.standard({ baseColor: [1, 1, 1, 1], normalTexture: 'normal' });
    expect(material.parameters?.find((p) => p.name === 'normalScale')?.default).toEqual([1, 1]);
    expect(material.parameters?.find((p) => p.name === 'occlusionStrength')?.default).toBe(1);
    expect(material.parameters?.find((p) => p.name === 'ior')?.default).toBe(1.5);
    const explicit = Materials.standard({ baseColor: [1, 1, 1, 1], normalScale: [0.5, -1] });
    expect(explicit.values?.normalScale).toEqual([0.5, -1]);
    expect(materialNormalScale(explicit.values)).toEqual([0.5, -1]);
  });

  it('keeps authored clearcoat declarations opt-in and preserves scalar clearcoat without charging map slots', () => {
    const scalarCoat = Materials.standard({
      staticSwitches: { clearcoat: true },
      baseColor: [1, 1, 1, 1],
      clearcoat: 0.75,
      clearcoatRoughness: 0.15,
    });
    expect(scalarCoat.values?.clearcoat).toBe(0.75);
    expect(scalarCoat.values?.clearcoatRoughness).toBe(0.15);
    expect(
      materialStandardTextureMask(
        scalarCoat.parameters,
        'forgeax::default-standard-pbr',
        scalarCoat.values ?? {},
      ),
    ).toBe(0);
  });
});
