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
        path: 'skin-mask.wgsl',
        source: `
#define_import_path skin_study::mask
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = SurfaceData();
  s.normalWS = input.vertexNormalWS;
  s.baseColor = vec3f(0.5);
  s.roughness = 0.43;
  s.opacity = 1.0;
  s.subsurface = vec4f(1.0, 0.6, 0.4, input.uv0.x);
  return s;
}`,
      },
    ],
  }).unwrap();
});

it.each([
  'mesh',
  'skinned',
] as const)('cooks standard and painted scatter through %s passes', async (geometry) => {
  const skin =
    geometry === 'mesh'
      ? Materials.surface({ shadingModel: 'preintegrated-skin', baseColor: [1, 1, 1, 1] })
      : Materials.surface({
          shadingModel: 'preintegrated-skin',
          surfaceModule: 'skin_study::mask',
          parameters: [],
          values: {},
        });
  expect(skin.values?.subsurfaceOpacity).toBe(0.35);
  expect(skin.staticSwitches?.subsurfaceDiffusion).toBe(false);
  const passes = skin.passes?.map((pass) =>
    geometry === 'skinned' && pass.name !== 'shadow-caster'
      ? { ...pass, program: { ...pass.program, module: 'forgeax::pbr-skin' } }
      : pass,
  );
  if (!passes) throw new Error('Missing passes');
  const result = (
    await cookMaterialAsset({
      material: 'skin',
      table: { skin: { ...skin, passes } },
      sources,
      context: { ...DEFAULT_MATERIAL_VARIANT_CONTEXT, geometry },
    })
  ).unwrap();
  expect(result.passes.map((pass) => pass.pass)).toContain('deferred');
  expect(result.passes.find((pass) => pass.pass === 'forward')?.compile.wgsl).toContain(
    'preintegratedSkinTransfer',
  );
}, 60000);

it('rejects invalid optical spread and direct model switch authoring', () => {
  expect(() =>
    Materials.surface({
      shadingModel: 'preintegrated-skin',
      baseColor: [1, 1, 1, 1],
      subsurfaceOpacity: NaN,
    }),
  ).toThrow(/subsurfaceOpacity/);
  expect(() =>
    Materials.standard({ baseColor: [1, 1, 1, 1], staticSwitches: { preintegratedSkin: true } }),
  ).toThrow(/Materials.surface/);
});
