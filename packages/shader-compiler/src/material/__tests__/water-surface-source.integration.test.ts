import { expect, it } from 'vitest';
import { cookMaterialAsset } from '../cook.js';
import { collectMaterialSources, materialShaderSourceRoots } from '../pack-cooker.js';
import { buildMaterialSourceCatalog } from '../source-catalog.js';

it('cooks public optical imports with the certified shared Water frame instead of private bindings', async () => {
  const roots = materialShaderSourceRoots();
  const records = await collectMaterialSources(roots, roots);
  const sources = buildMaterialSourceCatalog({
    roots,
    engine: records.engine,
    project: [
      ...records.project,
      {
        path: 'probe/surface-field.wgsl',
        source: `#define_import_path probe::surface_field
#import forgeax_material::single_layer_water_surface_v1::{SingleLayerWaterSurfaceInput, SingleLayerWaterSurfaceData}
#import forgeax_material::water_waves::{evaluateWaterWavesForward, waterMaterialDrawData}
#import forgeax_optics::interface::{refractInterface, intersectOpticalPlane, opticalMappedArea, opticalRelativeConcentration}
fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData {
  let uv = input.positionWS.xz;
  let body = waterMaterialDrawData.bodyIndex;
  let basePos = vec3<f32>(uv.x, 0.0, uv.y);
  let wave = evaluateWaterWavesForward(body, uv, 10.0, 0.0);
  let samplePos = basePos + wave.displacement;
  let tangentU = normalize(vec3<f32>(1.0, -wave.normal.x / max(wave.normal.y, 1e-4), 0.0));
  let tangentV = normalize(vec3<f32>(0.0, -wave.normal.z / max(wave.normal.y, 1e-4), 1.0));
  let ray = refractInterface(vec3<f32>(0.0, -1.0, 0.0), wave.normal, 1.0, 1.333);
  let hit = intersectOpticalPlane(samplePos, ray.direction, vec3<f32>(0.0, -5.0, 0.0),
    vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), vec2<f32>(10.0), 0.00001);
  let metric = mat2x2<f32>(vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0));
  let area = opticalMappedArea(tangentU, tangentV, metric);
  let concentration = opticalRelativeConcentration(1.0, area.receiverAreaSqM, 1.0, 1.0);
  return SingleLayerWaterSurfaceData(
    wave.normal,
    0.02,
    1.0,
    0.0,
    vec3<f32>(0.1),
    vec3<f32>(0.05 + abs(hit.coordinatesM.x) * 0.001),
    1.30990195,
    0.225,
    1.15,
    0.0,
    vec3<f32>(1.0),
    vec3<f32>(0.85),
    0.0,
    vec3<f32>(concentration.value * 0.01)
  );
}`,
      },
    ],
  }).unwrap();
  const result = await cookMaterialAsset({
    material: 'field',
    sources,
    table: {
      field: {
        kind: 'material',
        parameters: [],
        surface: {
          model: 'single-layer-water',
          module: 'probe::surface_field',
        },
        passes: [
          {
            name: 'Forward',
            program: { module: 'forgeax::single-layer-water' },
          },
        ],
      },
    },
  });
  expect(result.ok, result.ok ? '' : result.error.message).toBe(true);
  if (!result.ok) throw result.error;
  const forward = result.value.passes[0];
  expect(forward?.abi.systemInputs).toEqual({ water: 'water-frame/3' });
  const reads = forward?.compile.reflection.entryPoints?.find(
    (point) => point.stage === 'fragment',
  )?.bindings;
  expect(reads).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ group: 1, binding: 1 }),
      expect.objectContaining({ group: 1, binding: 2 }),
      expect.objectContaining({ group: 1, binding: 6 }),
    ]),
  );
});
