import type { MaterialAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { createMaterialPackCooker } from '../pack-cooker';

it('cooks a flat composed projector as data and preserves its exact texture dependencies', async () => {
  const texture = '019fca53-7400-7000-8000-000000000452';
  const leaf = '019fca53-7400-7000-8000-000000000453';
  const root: MaterialAsset = {
    kind: 'material',
    domain: 'decal',
    parameters: [
      { name: 'roughness', type: 'f32' },
      { name: 'normalTexture', type: 'texture' },
    ],
    values: { roughness: 0.8, normalTexture: texture },
  };
  const source: MaterialAsset = {
    ...root,
    values: { ...root.values, roughness: 0.15 },
  };
  const result = await createMaterialPackCooker().cook({
    guid: leaf,
    source,
    table: { [leaf]: source },
  });
  expect(result.payload).toMatchObject({
    domain: 'decal',
    values: { normalTexture: texture, roughness: 0.15 },
  });
  expect([...result.refs].sort()).toEqual([texture]);
  expect(result.artifacts).toEqual({});
});
