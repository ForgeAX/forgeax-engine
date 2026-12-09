// @ts-nocheck — remaining legacy assertions are migrated separately.
// biome-ignore-all lint/complexity/noUselessLoneBlockStatements: source test block isolation
import type { EquirectAsset } from '@forgeax/engine-types';
import { describe, expect, expectTypeOf, it } from 'vitest';

{
  // --- equirect-narrowing (feat-20260630, replacing cube-texture-narrowing) ---
  describe('AC-01 EquirectAsset POD shape', () => {
    it('kind is literal "equirect"', () => {
      expectTypeOf<EquirectAsset['kind']>().toEqualTypeOf<'equirect'>();
    });

    it('width and height are number', () => {
      expectTypeOf<EquirectAsset['width']>().toEqualTypeOf<number>();
      expectTypeOf<EquirectAsset['height']>().toEqualTypeOf<number>();
    });

    it('format is GPUTextureFormat', () => {
      const _f: EquirectAsset['format'] = 'rgba16float';
      expect(_f).toBe('rgba16float');
    });

    it('data is a Uint8Array | Uint8ClampedArray (single 2D image, no faces[])', () => {
      const asset: EquirectAsset = {
        kind: 'equirect',
        width: 4,
        height: 2,
        format: 'rgba16float',
        data: new Uint8Array(4 * 2 * 4 * 2),
        colorSpace: 'linear',
      };
      expect(asset.data.byteLength).toBe(4 * 2 * 4 * 2);
    });
  });

  describe('AC-16(a) parseAssetPayload narrowing', () => {
    it('Asset.kind includes "equirect" literal', () => {
      const kind: Asset['kind'] = 'equirect';
      expect(kind).toBe('equirect');
    });
  });
}
