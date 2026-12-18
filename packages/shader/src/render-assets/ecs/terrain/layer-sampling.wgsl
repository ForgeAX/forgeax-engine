
struct TerrainLayerSample {
  color: vec4<f32>,
  normalHeight: vec4<f32>,
  orm: vec3<f32>,
  emission: vec3<f32>,
};

fn _trn_layer(index: i32, uv: vec2<f32>, ddx: vec2<f32>, ddy: vec2<f32>) -> TerrainLayerSample {
  let layer = max(0, index + 1);
  return TerrainLayerSample(
    textureSampleGrad(terrainColorLayers, terrainLayerSampler, uv, layer, ddx, ddy),
    textureSampleGrad(terrainNormalHeightLayers, terrainLayerSampler, uv, layer, ddx, ddy),
    textureSampleGrad(terrainOrmLayers, terrainLayerSampler, uv, layer, ddx, ddy).xyz,
    textureSampleGrad(terrainEmissionLayers, terrainLayerSampler, uv, layer, ddx, ddy).xyz,
  );
}

fn _trn_authored_weights(uv: vec2<f32>) -> vec4<f32> {
  let control_size = vec2<f32>(textureDimensions(t_albedo, 0));
  let control_uv = (clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * (control_size - vec2<f32>(1.0)) + vec2<f32>(0.5)) / max(control_size, vec2<f32>(1.0));
  return textureSampleLevel(t_albedo, s_albedo, control_uv, 0.0);
}
