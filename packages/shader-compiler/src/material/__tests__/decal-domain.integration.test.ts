import type { MaterialAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { createMaterialPackCooker } from '../pack-cooker';

it('cooks an inherited projector as data and preserves its exact texture and parent dependencies', async () => {
  const base = '019fca53-7400-7000-8000-000000000451';
  const texture = '019fca53-7400-7000-8000-000000000452';
  const leaf = '019fca53-7400-7000-8000-000000000453';
  const source: MaterialAsset = { kind: 'material', parent: base, values: { roughness: 0.15 } };
  const root: MaterialAsset = {
    kind: 'material',
    domain: 'decal',
    parameters: [
      { name: 'roughness', type: 'f32' },
      { name: 'normalTexture', type: 'texture' },
    ],
    values: { roughness: 0.8, normalTexture: texture },
  };
  const result = await createMaterialPackCooker().cook({
    guid: leaf,
    source,
    table: { [base]: root },
  });
  expect(result.payload).toMatchObject({
    domain: 'decal',
    values: { normalTexture: texture, roughness: 0.15 },
  });
  expect([...result.refs].sort()).toEqual([base, texture].sort());
  expect(result.artifacts).toEqual({});
});
