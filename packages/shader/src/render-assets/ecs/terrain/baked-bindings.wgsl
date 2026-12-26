@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(7) var terrainColorLayers: texture_2d_array<f32>;
@group(1) @binding(8) var terrainNormalHeightLayers: texture_2d_array<f32>;
@group(1) @binding(9) var terrainOrmLayers: texture_2d_array<f32>;
@group(1) @binding(10) var terrainEmissionLayers: texture_2d_array<f32>;
@group(1) @binding(11) var terrainLayerSampler: sampler;