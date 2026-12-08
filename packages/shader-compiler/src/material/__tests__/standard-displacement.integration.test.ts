import { type MaterialAsset, standardSurfaceParameters } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { createMaterialPackCooker } from '../pack-cooker';
import { cookForwardPass } from './standard-forward.fixture.js';

it.each([
  'forgeax_material::standard',
  'forgeax::pbr-skin',
])('cooks displaced %s color, depth, shadow and GPU scene programs from one contract', async (module) => {
  const source: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([{ name: 'displacementTexture', type: 'texture' }]),
    passes: [
      {
        name: 'forward',
        program: { module, moduleSlots: { surface: 'forgeax_material::default_standard_surface' } },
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
  const cooked = await createMaterialPackCooker().cook({ guid: 'standard-displacement', source });
  const artifacts = Object.values(cooked.artifacts);
  expect(artifacts.length).toBeGreaterThan(0);
  const text = artifacts.map((a) => new TextDecoder().decode(a.bytes)).join('\n');
  expect(text).toContain('displaceVertex');
  expect(text).toContain('displacedNormal');
  expect(text).toContain('textureSampleLevel');
}, 120_000);

async function cookedForwardText(
  declareMode: boolean,
  declareHost = true,
  displacementMode?: number,
): Promise<string> {
  const parameters = standardSurfaceParameters([
    { name: 'normalTexture', type: 'texture' },
    { name: 'displacementTexture', type: 'texture' },
    ...(declareHost ? [{ name: 'metallicTexture', type: 'texture' } as const] : []),
  ]).filter((parameter) => declareMode || parameter.name !== 'displacementMode');
  const source: MaterialAsset = {
    kind: 'material',
    parameters,
    ...(displacementMode === undefined
      ? {}
      : {
          values: {
            displacementMode,
            normalTexture: '00000000-0000-4000-8000-000000000001',
          },
        }),
    passes: [
      {
        name: 'forward',
        program: {
          module: 'forgeax_material::standard',
          moduleSlots: { surface: 'forgeax_material::default_standard_surface' },
        },
      },
    ],
  };
  return (await cookForwardPass(source, 'mesh')).compile.wgsl;
}

it('selects cooked parallax uniformly from the cooked projection and keeps tangent and basis inputs', async () => {
  const text = await cookedForwardText(true, true, 1);
  expect(text).toContain('parallaxSourceUvOffset');
  expect(text).toContain('textureSampleGrad');
  expect(text).not.toContain('parallaxHeightTexture');
  // The march reads the height through the derived metallic host pair (naga-oil mangles the callee).
  expect(text).toMatch(/= \w*parallaxSourceUvOffset\w*\(metallicTexture, metallicTexture_sampler/);
  // Uniform compile-time selection avoids non-uniform control flow around textureSampleBias.
  expect(text).not.toContain('material.displacementMode');
  expect(text).toMatch(/@location\(3\)\s+tangent\s*:/);
  expect(text).toMatch(/objectBasis0/);
}, 120_000);

it('leaves a root without displacementMode on the unchanged vertex path', async () => {
  const text = await cookedForwardText(false);
  expect(text).not.toContain('parallaxSourceUvOffset');
  expect(text).not.toContain('material.displacementMode');
}, 120_000);

it('keeps plain normal mapping in a sparse cooked root without the metallic host pair', async () => {
  const text = await cookedForwardText(true, false, 1);
  expect(text).not.toMatch(/= \w*parallaxSourceUvOffset\w*\(/);
  expect(text).not.toContain('material.displacementMode');
}, 120_000);
