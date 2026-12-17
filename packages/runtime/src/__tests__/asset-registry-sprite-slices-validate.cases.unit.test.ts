// @ts-nocheck — remaining legacy assertions are migrated separately.
// biome-ignore-all lint/complexity/noUselessLoneBlockStatements: source test block isolation
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { ShaderRegistry } from '@forgeax/engine-shader';
import type { MaterialAsset } from '@forgeax/engine-types';
import { AssetError } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';

{
  // --- from asset-registry-sprite-slices-validate.test.ts ---
  function makeShaderRegistryWithSprite(): ShaderRegistry {
    const mockDevice: ShaderRegistryDevice = {
      createShaderModule() {
        return {
          ok: true,
          value: undefined,
          unwrap: () => undefined,
          unwrapOr: (d: unknown) => d,
        } as unknown as ReturnType<ShaderRegistryDevice['createShaderModule']>;
      },
    };
    const sr = new ShaderRegistry({ device: mockDevice, manifestUrl: undefined });
    // Mirror packages/shader/src/sprite.material.json paramSchema so a
    // MaterialAsset with passes[shader='forgeax::sprite'] passes the
    // generic union validation gate before reaching validateSpriteSlices.
    sr.installMaterialArtifact('forgeax::sprite', {
      source: 'fn main() {}',
      paramSchema: [
        { name: 'baseColor', type: 'color', default: [1.0, 1.0, 1.0, 1.0] },
        { name: 'texture', type: 'texture2d' },
        { name: 'sampler', type: 'sampler' },
        { name: 'region', type: 'vec4', default: [0.0, 0.0, 1.0, 1.0] },
        { name: 'pivot', type: 'vec2', default: [0.5, 0.5] },
        { name: 'flipX', type: 'f32', default: 0.0 },
        { name: 'flipY', type: 'f32', default: 0.0 },
        { name: 'slices', type: 'vec4', default: [0.0, 0.0, 0.0, 0.0] },
        { name: 'sliceMode', type: 'f32', default: 0.0 },
      ],
    });
    return sr;
  }

  function spriteAssetWithSlices(
    slices: readonly number[],
    region: readonly [number, number, number, number] = [0, 0, 1, 1],
  ): MaterialAsset {
    return {
      kind: 'material',
      passes: [
        { name: 'Sprite', program: { module: 'forgeax::sprite' }, renderState: { queue: 3000 } },
      ],
      values: {
        region,
        slices,
      },
    } as MaterialAsset;
  }

  describe.skip('validateSpriteSlices fail-fast (moved to material cook)', () => {
    it('(1) slices contains a negative number -> AssetError(asset-invalid-value)', () => {
      const reg = new AssetRegistry({ shaderRegistry: makeShaderRegistryWithSprite() });
      const asset = spriteAssetWithSlices([-0.1, 0.2, 0.2, 0.2]);
      const r = reg.catalog<MaterialAsset>(AssetGuid.random(), asset);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(AssetError);
        expect(r.error.code).toBe('asset-invalid-value');
        expect(r.error.expected).toBe(
          'values.slices: [number, number, number, number] with 0 ≤ left + right < region.zw[0] and 0 ≤ top + bottom < region.zw[1]',
        );
        expect(r.error.hint).toContain('-0.1');
      }
    });

    it('(2) slices.x + slices.z >= region.zw[0] -> AssetError(asset-invalid-value)', () => {
      const reg = new AssetRegistry({ shaderRegistry: makeShaderRegistryWithSprite() });
      // region.zw[0] = 1.0 ; left + right = 0.6 + 0.6 = 1.2 >= 1.0
      const asset = spriteAssetWithSlices([0.6, 0, 0.6, 0]);
      const r = reg.catalog<MaterialAsset>(AssetGuid.random(), asset);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(AssetError);
        expect(r.error.code).toBe('asset-invalid-value');
        // .hint inlines the offending sum + region.zw numeral so the AI user
        // can copy-paste straight into a recovery prompt (plan-strategy §R-4).
        expect(r.error.hint).toContain('1.2');
        expect(r.error.hint).toContain('1');
        expect(r.error.hint).toContain('region.z');
      }
    });

    it('(3) slices.y + slices.w >= region.zw[1] -> AssetError(asset-invalid-value)', () => {
      const reg = new AssetRegistry({ shaderRegistry: makeShaderRegistryWithSprite() });
      // region.zw[1] = 1.0 ; top + bottom = 0.6 + 0.5 = 1.1 >= 1.0
      const asset = spriteAssetWithSlices([0, 0.6, 0, 0.5]);
      const r = reg.catalog<MaterialAsset>(AssetGuid.random(), asset);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(AssetError);
        expect(r.error.code).toBe('asset-invalid-value');
        expect(r.error.hint).toContain('1.1');
        expect(r.error.hint).toContain('region.w');
      }
    });

    it('(4) slices contains NaN -> AssetError(asset-invalid-value)', () => {
      const reg = new AssetRegistry({ shaderRegistry: makeShaderRegistryWithSprite() });
      const asset = spriteAssetWithSlices([Number.NaN, 0.1, 0.1, 0.1]);
      const r = reg.catalog<MaterialAsset>(AssetGuid.random(), asset);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(AssetError);
        expect(r.error.code).toBe('asset-invalid-value');
        expect(r.error.hint).toContain('NaN');
      }
    });

    it('(5) slices contains Infinity -> AssetError(asset-invalid-value)', () => {
      const reg = new AssetRegistry({ shaderRegistry: makeShaderRegistryWithSprite() });
      const asset = spriteAssetWithSlices([0.1, Number.POSITIVE_INFINITY, 0.1, 0.1]);
      const r = reg.catalog<MaterialAsset>(AssetGuid.random(), asset);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(AssetError);
        expect(r.error.code).toBe('asset-invalid-value');
        expect(r.error.hint).toContain('Infinity');
      }
    });

    it('(6) slices length !== 4 -> AssetError(asset-invalid-value)', () => {
      const reg = new AssetRegistry({ shaderRegistry: makeShaderRegistryWithSprite() });
      const asset = spriteAssetWithSlices([0.1, 0.1, 0.1]);
      const r = reg.catalog<MaterialAsset>(AssetGuid.random(), asset);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(AssetError);
        expect(r.error.code).toBe('asset-invalid-value');
        expect(r.error.hint).toContain('length');
      }
    });
  });
}
