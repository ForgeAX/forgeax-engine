import type { MaterialPass, MaterialRootAsset } from '@forgeax/engine-types';
import { beforeAll, expect, it } from 'vitest';
import { cookMaterialAsset } from '../../../shader-compiler/src/material/cook';
import {
  collectMaterialSources,
  materialShaderSourceRoots,
} from '../../../shader-compiler/src/material/pack-cooker';
import {
  buildMaterialSourceCatalog,
  type MaterialSourceCatalog,
} from '../../../shader-compiler/src/material/source-catalog';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT } from '../../../shader-compiler/src/material/variant-context';
import { Materials } from '../materials';

let sources: MaterialSourceCatalog;
beforeAll(async () => {
  const roots = materialShaderSourceRoots();
  const collected = await collectMaterialSources(roots, roots);
  sources = buildMaterialSourceCatalog({
    ...collected,
    project: [
      ...collected.project,
      {
        path: 'strand-flow.wgsl',
        source: `
#define_import_path hair_test::flow
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = SurfaceData();
  s.baseColor = vec3f(0.15);
  s.roughness = 0.4;
  s.normalWS = input.vertexNormalWS;
  s.hairTangentWS = normalize(vec3f(1.0, input.uv0.y, 0.0));
  s.opacity = input.uv0.x;
  s.alphaClipThreshold = 0.5;
  return s;
}`,
      },
    ],
  }).unwrap();
});

it.each([
  'mesh',
  'skinned',
] as const)('cooks hair fiber scattering only in the %s color pass', async (geometry) => {
  const root = Materials.surface({ shadingModel: 'hair', alphaCutoff: 0.48 });
  const [forward, shadow] = root.passes ?? [];
  if (!forward || !shadow) throw new Error('Missing projected hair passes');
  const colorPass: MaterialPass =
    geometry === 'skinned'
      ? { ...forward, program: { ...forward.program, module: 'forgeax::pbr-skin' } }
      : forward;
  const asset: MaterialRootAsset = { ...root, passes: [colorPass, shadow] };
  const result = (
    await cookMaterialAsset({
      material: 'cards',
      table: { cards: asset },
      sources,
      context: { ...DEFAULT_MATERIAL_VARIANT_CONTEXT, geometry },
    })
  ).unwrap();
  expect(result.passes.map((entry) => entry.pass)).toEqual(['forward', 'shadow-caster']);
  expect(result.passes[0]?.compile.wgsl).toContain('hairScattering');
  expect(result.passes[1]?.compile.wgsl).not.toContain('hairScattering');
  expect(result.passes[1]?.compile.wgsl).toContain('discard');
}, 60000);

it('cooks a custom per-pixel fiber direction with the same cutout in the shadow pass', async () => {
  const root = Materials.surface({
    shadingModel: 'hair',
    surfaceModule: 'hair_test::flow',
    alphaClip: true,
    parameters: [],
    values: {},
  });
  const program = (
    await cookMaterialAsset({ material: 'flow', table: { flow: root }, sources })
  ).unwrap();
  expect(program.passes[0]?.compile.wgsl).toContain('hairScattering');
  expect(program.passes[1]?.compile.wgsl).toContain('discard');
}, 60000);
