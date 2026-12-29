#define_import_path forgeax_material::terrain_surface_v1

// Public WGSL contract for custom Terrain `surfaceWgsl` modifiers:
//   fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface

struct TerrainSurface {
  baseColor: vec3<f32>,
  normal: vec3<f32>,
  roughness: f32,
  metallic: f32,
  ao: f32,
  emissive: vec3<f32>,
  alpha: f32,
};

struct TerrainSurfaceInput {
  worldPos: vec3<f32>,
  localPos: vec3<f32>,
  geomNormal: vec3<f32>,
  slope: f32,
  viewDir: vec3<f32>,
  time: f32,
  layerIndices: vec4<i32>,
  layerWeights: vec4<f32>,
  dominantLayer: i32,
  params: vec4<f32>,
};

fn terrainLayerWeight(in: TerrainSurfaceInput, layerIndex: i32) -> f32 {
  var w = 0.0;
  if (in.layerIndices.x == layerIndex) { w = w + in.layerWeights.x; }
  if (in.layerIndices.y == layerIndex) { w = w + in.layerWeights.y; }
  if (in.layerIndices.z == layerIndex) { w = w + in.layerWeights.z; }
  if (in.layerIndices.w == layerIndex) { w = w + in.layerWeights.w; }
  return w;
}
