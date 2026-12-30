import type { AssetGuid, MaterialAsset, MaterialPass } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { resolveMaterialAsset } from '../index.js';

const guid = (value: string) => value as unknown as AssetGuid;

const pass = (name: string, module: string): MaterialPass => ({
  name,
  program: { module, vertexEntry: 'vs_main', fragmentEntry: 'fs_main' },
});

const root: MaterialAsset = {
  kind: 'material',
  passes: [pass('Forward', 'game::root'), pass('Shadow', 'game::shadow')],
  parameters: [
    { name: 'baseColor', type: 'color' },
    { name: 'roughness', type: 'f32' },
    { name: 'optionalTexture', type: 'texture', optional: true },
  ],
  values: { baseColor: [1, 1, 1, 1], roughness: 0.5 },
};

describe('MaterialAsset flat resolution (D12)', () => {
  it('resolves a flat material composed in TypeScript with its pass contract intact', () => {
    const composed: MaterialAsset = {
      ...root,
      values: { ...root.values, baseColor: [0.5, 0.5, 0.5, 1], roughness: 0.25 },
    };
    const result = resolveMaterialAsset('leaf', { leaf: composed });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.chain).toEqual(['leaf']);
      expect(result.value.asset.values).toEqual({ baseColor: [0.5, 0.5, 0.5, 1], roughness: 0.25 });
      expect(result.value.asset.passes?.map(({ name }) => name)).toEqual(['Forward', 'Shadow']);
      expect(result.value.asset.passes?.[0]?.program.module).toBe('game::root');
    }
  });

  it('treats null as an optional clear and preserves the pass contract', () => {
    const cleared: MaterialAsset = {
      ...root,
      values: { ...root.values, optionalTexture: null },
    };
    const result = resolveMaterialAsset('leaf', { leaf: cleared });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.asset.values).toEqual({ baseColor: [1, 1, 1, 1], roughness: 0.5 });
      expect(result.value.asset.passes).toEqual([
        pass('Forward', 'game::root'),
        pass('Shadow', 'game::shadow'),
      ]);
    }
  });

  it('rejects unknown values, type mismatches, and resolves valid parent inheritance', () => {
    const unknown = resolveMaterialAsset('leaf', {
      leaf: { ...root, values: { ...root.values, missing: 1 } },
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe('material-value-unknown');

    const mismatch = resolveMaterialAsset('leaf', {
      leaf: { ...root, values: { ...root.values, roughness: true } },
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe('material-value-type-mismatch');

    const child = resolveMaterialAsset('leaf', {
      root,
      leaf: {
        kind: 'material',
        parent: guid('root'),
        staticSwitches: { clearcoat: true },
        values: { roughness: 0.2 },
      },
    });
    expect(child.ok).toBe(true);
    if (child.ok) {
      expect(child.value.chain).toEqual(['root', 'leaf']);
      expect(child.value.asset.values).toEqual({ baseColor: [1, 1, 1, 1], roughness: 0.2 });
      expect(child.value.asset.staticSwitches).toEqual({ clearcoat: true });
    }
  });
});
