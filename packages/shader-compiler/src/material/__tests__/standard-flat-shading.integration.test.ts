import { DEFAULT_STANDARD_PBR_PARAM_SCHEMA } from '@forgeax/engine-shader';
import { type MaterialAsset, standardSurfaceParameters } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { cookForwardPass } from './standard-forward.fixture.js';

it.each([
  'forgeax_material::standard',
  'forgeax::pbr-skin',
])('cooks optional flat normals with clearcoat in the %s Forward shader', async (module) => {
  expect(DEFAULT_STANDARD_PBR_PARAM_SCHEMA.some((field) => field.name === 'flatShading')).toBe(
    false,
  );
  expect(standardSurfaceParameters([]).some((field) => field.name === 'flatShading')).toBe(false);
  const source: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([
      { name: 'flatShading', type: 'u32', default: 0 },
      { name: 'clearcoat', type: 'f32', default: 1 },
      { name: 'clearcoatRoughness', type: 'f32', default: 0.1 },
      { name: 'clearcoatNormalScale', type: 'f32', default: 1 },
    ]),
    passes: [{ name: 'forward', program: { module } }],
    staticSwitches: { clearcoat: true },
    values: { flatShading: 1 },
  };
  const pass = await cookForwardPass(source, module === 'forgeax::pbr-skin' ? 'skinned' : 'mesh');
  expect(pass.compile.wgsl).toMatch(/\.vertexNormalWS = select\([^;]+\.flatShading != 0u/);
  expect(pass.compile.wgsl).toContain('.clearcoat');
}, 120_000);
