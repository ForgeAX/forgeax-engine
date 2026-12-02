import { type MaterialAsset, standardSurfaceParameters } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { createMaterialPackCooker } from '../pack-cooker';

it('publishes an inline-reflection sibling for a cooked Standard forward program', async () => {
  const root: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([]),
    passes: [
      {
        name: 'forward',
        program: {
          module: 'forgeax_material::standard',
          moduleSlots: { surface: 'forgeax_material::default_standard_surface' },
        },
      },
      {
        name: 'shadow-caster',
        program: {
          module: 'forgeax::default-shadow-caster',
          moduleSlots: { surface: 'forgeax_material::default_standard_surface' },
        },
      },
    ],
  };
  const cooked = await createMaterialPackCooker().cook({ guid: 'reflecting-floor', source: root });
  const sources = Object.values(cooked.artifacts).map((artifact) =>
    new TextDecoder().decode(artifact.bytes),
  );
  // Without this sibling a wet floor built from a Pack material can never reflect:
  // the frame admits SSR and finds no program that traces it.
  const reflecting = sources.filter((text) => text.includes('forwardSsrOpaque'));
  expect(reflecting.length).toBeGreaterThan(0);
  // The plain programs stay free of the trace and its two view textures.
  expect(sources.some((text) => !text.includes('forwardSsrOpaque'))).toBe(true);
  // Shadow and depth programs never carry it.
  for (const text of reflecting) expect(text).toContain('forwardSsrColor');
}, 240_000);
