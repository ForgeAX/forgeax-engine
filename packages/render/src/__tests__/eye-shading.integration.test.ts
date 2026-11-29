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
  const files = await collectMaterialSources(roots, roots);
  sources = buildMaterialSourceCatalog({
    ...files,
    project: [
      ...files.project,
      {
        path: 'custom-iris.wgsl',
        source: `
#define_import_path eye_test::iris
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = SurfaceData();
  s.baseColor = vec3f(0.3);
  s.normalWS = input.vertexNormalWS;
  s.roughness = 0.2;
  s.opacity = 1.0;
  s.iris = vec4f(input.vertexNormalWS, input.uv0.x);
  return s;
}`,
      },
    ],
  }).unwrap();
});

it.each([
  'mesh',
  'skinned',
] as const)('cooks the opaque eye on %s with an ordinary shadow pass', async (geometry) => {
  const eye = Materials.surface({ shadingModel: 'eye' });
  const [forward, shadow] = eye.passes ?? [];
  if (!forward || !shadow) throw new Error('Missing eye passes');
  const color =
    geometry === 'mesh'
      ? forward
      : { ...forward, program: { ...forward.program, module: 'forgeax::pbr-skin' } };
  const result = (
    await cookMaterialAsset({
      material: 'eye',
      table: { eye: { ...eye, passes: [color, shadow] } },
      sources,
      context: { ...DEFAULT_MATERIAL_VARIANT_CONTEXT, geometry },
    })
  ).unwrap();
  expect(result.passes.map((p) => p.pass)).toEqual(['forward', 'shadow-caster']);
  expect(result.passes[0]?.compile.wgsl).toContain('eyeCaustic');
  expect(result.passes[0]?.compile.wgsl).not.toMatch(/let viewDirectionWS = vec3\(0f\)/);
  expect(result.passes[1]?.compile.wgsl).not.toContain('eyeCaustic');
}, 60000);

it('accepts a custom iris surface and validates the stock geometry inputs', async () => {
  const root = Materials.surface({
    shadingModel: 'eye',
    surfaceModule: 'eye_test::iris',
    parameters: [],
    values: {},
  });
  const result = (
    await cookMaterialAsset({ material: 'eye', table: { eye: root }, sources })
  ).unwrap();
  expect(result.passes[0]?.compile.wgsl).toContain('eyeCaustic');
  expect(() => Materials.surface({ shadingModel: 'eye', irisRegion: [0, 0, 0] })).toThrow();
  expect(() => Materials.surface({ shadingModel: 'eye', irisDepth: -1 })).toThrow();
}, 60000);
