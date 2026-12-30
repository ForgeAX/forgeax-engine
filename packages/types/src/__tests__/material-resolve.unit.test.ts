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

  it('resolves parent-child inheritance with values, null clears, staticSwitches, and multi-level chains', () => {
    const childId = '11111111-1111-4111-8111-111111111111';
    const grandId = '22222222-2222-4222-8222-222222222222';
    const baseRoot: MaterialAsset = {
      ...root,
      parameters: [...(root.parameters ?? []), { name: 'glow', type: 'f32', optional: true }],
      staticSwitches: { clearcoat: false, specularAa: true },
      values: { ...root.values, glow: 0.5 },
    };
    const result = resolveMaterialAsset(grandId, {
      [rootId]: baseRoot,
      [childId]: {
        kind: 'material',
        parent: rootGuid,
        staticSwitches: { clearcoat: true },
        values: { clearcoat: 0.8, glow: null },
      },
      [grandId]: {
        kind: 'material',
        parent: childId,
        values: { clearcoatRoughness: 0.12 },
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.chain).toEqual([rootId, childId, grandId]);
      expect(result.value.asset.staticSwitches).toEqual({ clearcoat: true, specularAa: true });
      expect(result.value.asset.values).toEqual({
        ironColor: [0.4, 0.45, 0.47, 1],
        clearcoat: 0.8,
        clearcoatRoughness: 0.12,
      });
    }
  });

  it('rejects missing parents, circular chains, forbidden child fields, and chains deeper than max depth', () => {
    expect(
      resolveMaterialAsset('orphan', {
        orphan: { kind: 'material', parent: 'missing-parent' },
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'material-parent-not-found',
        detail: { leaf: 'orphan', missingParent: 'missing-parent' },
      },
    });

    expect(
      resolveMaterialAsset('a', {
        a: { kind: 'material', parent: 'b' },
        b: { kind: 'material', parent: 'a' },
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'material-circular-inheritance',
        detail: { leaf: 'a', chain: ['a', 'b', 'a'] },
      },
    });

    expect(
      resolveMaterialAsset('bad-child', {
        [rootId]: root,
        'bad-child': {
          kind: 'material',
          parent: rootId,
          passes: root.passes,
          parameters: root.parameters,
        } as unknown as MaterialAsset,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'material-child-contract-invalid',
        detail: { material: 'bad-child', parent: rootId, forbidden: ['passes', 'parameters'] },
      },
    });

    const deepTable: Record<string, MaterialAsset> = { [rootId]: root };
    let prev = rootId;
    for (let i = 1; i <= 9; i++) {
      const id = `level-${i}`;
      deepTable[id] = { kind: 'material', parent: prev };
      prev = id;
    }
    expect(resolveMaterialAsset('level-8', deepTable).ok).toBe(true);
    expect(resolveMaterialAsset('level-9', deepTable)).toMatchObject({
      ok: false,
      error: {
        code: 'material-inheritance-depth-exceeded',
        detail: { leaf: 'level-9', maxDepth: 8 },
      },
    });
  });
});
