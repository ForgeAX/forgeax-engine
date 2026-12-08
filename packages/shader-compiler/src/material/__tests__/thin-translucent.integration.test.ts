import {
  type MaterialAsset,
  type MaterialPass,
  standardSurfaceParameters,
} from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import {
  buildMaterialSourceCatalog,
  collectMaterialSources,
  cookMaterialAsset,
  materialShaderSourceRoots,
} from '../../index.js';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT } from '../variant-context.js';

const roots = materialShaderSourceRoots();
const sources = collectMaterialSources(roots, roots).then((collected) =>
  buildMaterialSourceCatalog({
    ...collected,
    project: [
      ...collected.project,
      {
        path: 'assets/striped-pane.wgsl',
        source: `#define_import_path test::striped_pane
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput, SurfaceLighting}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var pane = SurfaceData();
  pane.normalWS = normalize(input.vertexNormalWS);
  pane.opacity = 1.0;
  pane.roughness = 0.14;
  pane.occlusion = 1.0;
  pane.thinSheet = vec4f(1.0, 0.8, 0.5, step(0.0, input.positionWS.x));
  return pane;
}
fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec3<f32> {
  return lighting.color * (0.7 + 0.3 * abs(input.vertexNormalWS.y));
}`,
      },
    ],
  }).unwrap(),
);

it.each([
  'mesh',
  'skinned',
] as const)('cooks distinct thin-sheet lobes for a custom %s Surface', async (geometry) => {
  const pass = (stage: 'filter' | 'radiance'): MaterialPass => ({
    name: `thin-${stage}`,
    program: {
      module: geometry === 'mesh' ? 'forgeax_material::standard' : 'forgeax::pbr-skin',
      moduleSlots: { surface: 'test::striped_pane' },
    },
    renderState: { tags: { LightMode: 'Forward', ThinTranslucent: stage } },
  });
  const pane: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([
      { name: 'transmittanceColor', type: 'vec3' },
      { name: 'surfaceCoverage', type: 'f32' },
      { name: 'coatingOpacity', type: 'f32' },
    ]),
    passes: [pass('filter'), pass('radiance')],
  };
  const cooked = (
    await cookMaterialAsset({
      material: 'pane',
      table: { pane },
      sources: await sources,
      context: { ...DEFAULT_MATERIAL_VARIANT_CONTEXT, geometry },
    })
  ).unwrap();
  const [filter, radiance] = cooked.passes;
  expect(filter?.compile.wgsl).toContain('thinSheetTransmission');
  expect(filter?.compile.wgsl).not.toContain('thinSheetRadiance');
  expect(filter?.compile.wgsl).not.toMatch(/=\s*finish_surface\w*\(/u);
  expect(radiance?.compile.wgsl).toContain('thinSheetRadiance');
  expect(radiance?.compile.wgsl).toMatch(/=\s*finish_surface\w*\(/u);
  expect(radiance?.compile.wgsl).not.toContain('thinSheetTransmission');
}, 30_000);
