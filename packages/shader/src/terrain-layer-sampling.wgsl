#define_import_path forgeax_material::terrain_layer_sampling
#import forgeax_material::surface_v1::{SurfaceInput}

struct TerrainLayerSample {
  color: vec4<f32>,
  normalHeight: vec4<f32>,
  orm: vec3<f32>,
  emission: vec3<f32>,
}
// Layers repeat in Terrain-local metres, continuous across sections. The caller takes
// the position derivatives once, in uniform control flow, and scales them per layer.
fn terrain_layer(index: i32, uv: vec2<f32>, ddx: vec2<f32>, ddy: vec2<f32>) -> TerrainLayerSample {
  // The admitted roster uses -1 for the neutral layer; author indices start at 0.
  let layer = index + 1;
  return TerrainLayerSample(
    textureSampleGrad(terrainColorLayers, terrainColorLayers_sampler, uv, layer, ddx, ddy),
    textureSampleGrad(terrainNormalHeightLayers, terrainNormalHeightLayers_sampler, uv, layer, ddx, ddy),
    textureSampleGrad(terrainOrmLayers, terrainOrmLayers_sampler, uv, layer, ddx, ddy).xyz,
    textureSampleGrad(terrainEmissionLayers, terrainEmissionLayers_sampler, uv, layer, ddx, ddy).xyz,
  );
}
