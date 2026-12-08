import { describe, expect, it, vi } from 'vitest';
import { SkinMaterialMismatchError } from '../errors/render';
import { Materials } from '../materials';
import { admitSkinMaterial } from '../render-system-extract-tail';

const UNSKINNED_ABI = {
  vertexInputs: [{ location: 0, semantic: 'position' as const, format: 'float32x3' as const }],
};
const SKINNED_ABI = {
  vertexInputs: [
    { location: 0, semantic: 'position' as const, format: 'float32x3' as const },
    { location: 4, semantic: 'skinIndex' as const, format: 'uint16x4' as const },
    { location: 5, semantic: 'skinWeight' as const, format: 'float32x4' as const },
  ],
};

describe('Code-authored skinned Standard and Surface materials', () => {
  it('routes non-shadow passes of Materials.standard({ skinned: true }) to forgeax::pbr-skin', () => {
    const material = Materials.standard({
      baseColor: [0.8, 0.8, 0.8, 1],
      roughness: 0.6,
      skinned: true,
    });
    expect(material.passes?.map((p) => [p.name, p.program.module])).toEqual([
      ['forward', 'forgeax::pbr-skin'],
      ['deferred', 'forgeax::pbr-skin'],
      ['shadow-caster', 'forgeax::default-shadow-caster'],
    ]);
  });

  it('routes non-shadow passes of Materials.surface({ skinned: true }) to forgeax::pbr-skin', () => {
    const material = Materials.surface({
      shadingModel: 'clear-coat',
      baseColor: [0.8, 0.2, 0.2, 1],
      roughness: 0.3,
      skinned: true,
    });
    expect(material.passes?.map((p) => [p.name, p.program.module])).toEqual([
      ['forward', 'forgeax::pbr-skin'],
      ['shadow-caster', 'forgeax::default-shadow-caster'],
    ]);
  });

  it('keeps default unskinned Materials.standard on forgeax_material::standard', () => {
    const material = Materials.standard({ baseColor: [1, 1, 1, 1] });
    expect(material.passes?.map((p) => [p.name, p.program.module])).toEqual([
      ['forward', 'forgeax_material::standard'],
      ['deferred', 'forgeax_material::standard'],
      ['shadow-caster', 'forgeax::default-shadow-caster'],
    ]);
  });

  it('rejects Skin entities when color passes lack skin inputs even if shadow-caster is skinned', () => {
    const routeError = vi.fn();
    const scope = {
      worldInternal: { _routeError: routeError },
      world: { assets: undefined },
    } as unknown as Parameters<typeof admitSkinMaterial>[0];
    const read = {
      entity: 42,
      skinSkeleton: 7,
      meshHandle: 0,
    } as unknown as Parameters<typeof admitSkinMaterial>[1];
    const unskinnedColorWithSkinnedShadow = [
      { pass: 'forward', abi: UNSKINNED_ABI },
      { pass: 'deferred', abi: UNSKINNED_ABI },
      { pass: 'shadow-caster', abi: SKINNED_ABI },
    ] as unknown as Parameters<typeof admitSkinMaterial>[3];

    expect(
      admitSkinMaterial(scope, read, 'forgeax_material::standard', unskinnedColorWithSkinnedShadow),
    ).toBe(false);
    expect(routeError).toHaveBeenCalledWith(
      expect.any(SkinMaterialMismatchError),
      expect.objectContaining({ systemName: expect.stringContaining('skin-material-mismatch') }),
    );

    routeError.mockClear();
    const skinnedColorAndShadow = [
      { pass: 'forward', abi: SKINNED_ABI },
      { pass: 'deferred', abi: SKINNED_ABI },
      { pass: 'shadow-caster', abi: SKINNED_ABI },
    ] as unknown as Parameters<typeof admitSkinMaterial>[3];
    expect(admitSkinMaterial(scope, read, 'forgeax::pbr-skin', skinnedColorAndShadow)).toBe(true);
    expect(routeError).not.toHaveBeenCalled();
  });
});
