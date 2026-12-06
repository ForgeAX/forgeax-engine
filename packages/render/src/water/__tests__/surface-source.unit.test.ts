import { waterBodyOwnerKey } from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import type { RenderFeatureWaterMaterialInput } from '../../features/prepared-graphics';
import { waterGerstnerSurfaceBindings } from '../surface-source';

const key = waterBodyOwnerKey('world', 'body', 4, 3);
const input: RenderFeatureWaterMaterialInput = {
  bodyKey: key,
  bodyGeneration: 4,
  zoneGeneration: 3,
  viewIdentity: 'view',
  surfaceSource: { model: 'gerstner-fixed/1', waveSetDigest: 'a'.repeat(64) },
  programInputs: { entryPoints: [], systemInputs: { water: 'water-frame/3' } },
};

describe('Gerstner receiving frame qualification', () => {
  it('creates a reflected declarative group without private slots or wave copies', () => {
    const result = waterGerstnerSurfaceBindings({
      name: 'source',
      program: 'field',
      viewIdentity: 'view',
      source: {
        model: 'gerstner-fixed/1',
        bodyKey: key,
        bodyGeneration: 4,
        zoneGeneration: 3,
        waveSetDigest: 'a'.repeat(64),
      },
      contract: {
        bindings: 'render-material',
        systemInputs: { water: 'water-frame/3' },
        entryPoints: [],
      },
    }).unwrap();
    expect(result.values).toMatchObject({ group: 2, waterMaterial: input });
  });
});
