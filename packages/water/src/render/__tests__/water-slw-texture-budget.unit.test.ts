import { describe, expect, it } from 'vitest';
import { createWaterMaterialAsset } from '../../material-family.js';
import {
  compileSingleLayerWaterProgramSet,
  countSlwSchemaFixedFragmentTextures,
} from '../slw-material-lowering.js';
import {
  buildWaterSlwMaterialLayout,
  hasSlwStorageSupport,
  WATER_MATERIAL_GROUP1_SLOTS,
} from '../wave-material.js';

function countFragmentSampledTextures(
  layout: readonly { readonly visibility: string; readonly kind: string }[],
): number {
  let count = 0;
  for (const entry of layout) {
    if (entry.visibility !== 'vertex' && entry.kind.startsWith('texture')) {
      count += 1;
    }
  }
  return count;
}

describe('Single-Layer Water sampled texture stage budget (16-texture WebGPU GPUs)', () => {
  it('omits inactive fluid/ocean/oceanFoam textures so default SLW stays within 16 fragment textures', () => {
    const asset = createWaterMaterialAsset({ kind: 'ocean' });
    const compiled = compileSingleLayerWaterProgramSet({
      asset,
      staticSwitches: {
        waterBakedSimulation: false,
        waterFluidSimulation: false,
        waterOceanPatch: false,
      },
      forwardExtras: false,
    });

    const fragTex = countFragmentSampledTextures(compiled.customMaterialLayout);
    // Group 2 uses 8 fragment sampled textures on 16-texture GPUs (incl. point shadow).
    expect(fragTex).toBe(6);
    expect(countSlwSchemaFixedFragmentTextures(asset)).toBe(6);
    expect(8 + fragTex).toBeLessThanOrEqual(16);

    const bindings = new Set(compiled.customMaterialLayout.map((e) => e.binding));
    expect(bindings.has(WATER_MATERIAL_GROUP1_SLOTS.fluidTexture)).toBe(false);
    expect(bindings.has(WATER_MATERIAL_GROUP1_SLOTS.oceanTexture)).toBe(false);
    expect(bindings.has(WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture)).toBe(false);
    expect(compiled.forwardWgsl).not.toContain('var waterFluidTexture');
    expect(compiled.forwardWgsl).not.toContain('var waterOceanPatchTexture');
    expect(compiled.forwardWgsl).not.toContain('var waterOceanFoamTexture');
  });

  it('keeps single-feature ocean patch or fluid simulation within 16 fragment textures', () => {
    const oceanAsset = createWaterMaterialAsset({ kind: 'ocean' });
    const withOcean = compileSingleLayerWaterProgramSet({
      asset: oceanAsset,
      staticSwitches: { waterOceanPatch: true },
      forwardExtras: false,
    });
    expect(countFragmentSampledTextures(withOcean.customMaterialLayout)).toBe(7);
    expect(8 + countFragmentSampledTextures(withOcean.customMaterialLayout)).toBeLessThanOrEqual(
      16,
    );

    const withFluid = compileSingleLayerWaterProgramSet({
      asset: oceanAsset,
      staticSwitches: { waterFluidSimulation: true },
      forwardExtras: false,
    });
    expect(countFragmentSampledTextures(withFluid.customMaterialLayout)).toBe(7);
    expect(8 + countFragmentSampledTextures(withFluid.customMaterialLayout)).toBeLessThanOrEqual(
      16,
    );
  });

  it('accounts for waterOceanFoamTexture and extra user schema textures in fixed texture budget count', () => {
    const base = createWaterMaterialAsset({ kind: 'ocean' });
    const withFoamAndExtra = {
      ...base,
      parameters: [
        ...(base.parameters ?? []),
        { name: 'waterOceanFoamTexture', type: 'texture' as const },
        { name: 'customCausticsLutTexture', type: 'texture' as const },
      ],
    };

    expect(countSlwSchemaFixedFragmentTextures(withFoamAndExtra)).toBe(8);
    const compiled = compileSingleLayerWaterProgramSet({
      asset: withFoamAndExtra,
      staticSwitches: {
        waterBakedSimulation: false,
        waterFluidSimulation: false,
        waterOceanPatch: false,
      },
      forwardExtras: false,
    });
    expect(countFragmentSampledTextures(compiled.customMaterialLayout)).toBe(8);
    expect(compiled.forwardWgsl).toContain('var waterOceanFoamTexture');
    expect(compiled.forwardWgsl).toContain('var customCausticsLutTexture');
  });

  it('gates SLW GPU support cleanly on 4-BGL and >= 4 storage buffers per stage', () => {
    expect(
      hasSlwStorageSupport({ supportsScene4Bgl: true, maxStorageBuffersPerShaderStage: 8 }),
    ).toBe(true);
    expect(
      hasSlwStorageSupport({ supportsScene4Bgl: true, maxStorageBuffersPerShaderStage: 4 }),
    ).toBe(true);
    expect(
      hasSlwStorageSupport({ supportsScene4Bgl: true, maxStorageBuffersPerShaderStage: 3 }),
    ).toBe(false);
    expect(
      hasSlwStorageSupport({ supportsScene4Bgl: false, maxStorageBuffersPerShaderStage: 8 }),
    ).toBe(false);
  });

  it('preserves full WATER_MATERIAL_FRAME_LAYOUT when buildWaterSlwMaterialLayout omits options', () => {
    const full = buildWaterSlwMaterialLayout();
    const bindings = new Set(full.map((e) => e.binding));
    expect(bindings.has(WATER_MATERIAL_GROUP1_SLOTS.fluidTexture)).toBe(true);
    expect(bindings.has(WATER_MATERIAL_GROUP1_SLOTS.oceanTexture)).toBe(true);
    expect(bindings.has(WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture)).toBe(true);
  });
});
