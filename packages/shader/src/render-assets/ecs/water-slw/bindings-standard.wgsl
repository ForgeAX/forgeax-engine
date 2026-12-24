@group(1) @binding(1) var<storage, read> waterBodyData: array<WaterBodyData>;
@group(1) @binding(2) var<storage, read> waterGerstnerWaves: array<WaterGerstnerWave>;
@group(1) @binding(7) var<storage, read> waterMeshTileWords: array<u32>;
@group(1) @binding(8) var<storage, read> waterBakedDescriptors: array<WaterBakedDescriptor>;
@group(1) @binding(9) var<storage, read> waterBakedSamples: array<vec4<f32>>;
