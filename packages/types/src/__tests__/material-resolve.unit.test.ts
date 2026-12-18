import { describe, expect, it } from 'vitest';
import type { AssetGuid } from '../index.js';
import type { MaterialAsset } from '../material/asset.js';
import { deriveStandardLayerPlan } from '../material/index.js';
import { resolveMaterialAsset } from '../material/resolve.js';

const rootGuid = new Uint8Array(16) as AssetGuid;
const rootId = '00000000-0000-0000-0000-000000000000';
const root: MaterialAsset = {
  kind: 'material',
  passes: [{ name: 'forward', program: { module: 'standard' } }],
  parameters: [
    { name: 'ironColor', type: 'color' as const },
    { name: 'clearcoat', type: 'f32' as const },
    { name: 'clearcoatRoughness', type: 'f32' as const },
  ],
  values: { ironColor: [0.4, 0.45, 0.47, 1], clearcoat: 0, clearcoatRoughness: 0 },
};

describe('Material flat contract resolution', () => {
  it('preserves the declared parameter contract and strips cleared optional values', () => {
    const flat: MaterialAsset = {
      ...root,
      parameters: [...(root.parameters ?? []), { name: 'glow', type: 'f32', optional: true }],
      values: { ...root.values, clearcoat: 0, glow: null },
    };
    const result = resolveMaterialAsset('flat', { flat });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.chain).toEqual(['flat']);
      expect(result.value.asset.parameters).toEqual(flat.parameters);
      expect(result.value.asset.values).toEqual({
        ironColor: [0.4, 0.45, 0.47, 1],
        clearcoat: 0,
        clearcoatRoughness: 0,
      });
      expect(deriveStandardLayerPlan(result.value.asset.parameters ?? [])).toMatchObject({
        mode: 'physical',
        layers: [{ name: 'clearcoat' }],
      });
    }
  });

  it('looks up only the requested material in a mixed asset source', () => {
    const visited: string[] = [];
    const result = resolveMaterialAsset('root', (id) => {
      visited.push(id);
      return id === 'root' ? root : undefined;
    });
    expect(result).toEqual(resolveMaterialAsset('root', { root }));
    expect(visited).toEqual(['root']);
    expect(resolveMaterialAsset('root', () => ({ kind: 'scene', entities: {} }))).toMatchObject({
      ok: false,
      error: { code: 'material-not-found', detail: { material: 'root' } },
    });
  });

  it('reports the same missing material for a name inherited from Object', () => {
    const missing = resolveMaterialAsset('constructor', () => undefined);
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'material-not-found', detail: { material: 'constructor' } },
    });
    expect(resolveMaterialAsset('constructor', {})).toEqual(missing);
  });

  it('rejects a value that is not declared by the material parameters', () => {
    const result = resolveMaterialAsset('flat', {
      flat: {
        ...root,
        values: { ...root.values, unregisteredLayerFactor: 0 },
      },
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'material-value-unknown',
        detail: { parameter: 'unregisteredLayerFactor' },
      },
    });
  });

  it('explicitly rejects legacy parent-bearing materials without silent fallback', () => {
    const result = resolveMaterialAsset('legacy-child', {
      [rootId]: root,
      'legacy-child': {
        kind: 'material',
        parent: rootGuid,
        values: { clearcoat: 0 },
      } as unknown as MaterialAsset,
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'material-parent-unsupported',
        detail: {
          material: 'legacy-child',
          parent: rootId,
          action: 'inline-material',
        },
      },
    });
  });
});
