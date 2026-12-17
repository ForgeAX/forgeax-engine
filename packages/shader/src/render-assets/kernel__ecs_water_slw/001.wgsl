@group(1) @binding(__FX_RTPL_0__) var<storage, read> waterBodyData: array<WaterBodyData>;
@group(1) @binding(__FX_RTPL_1__) var<storage, read> waterGerstnerWaves: array<WaterGerstnerWave>;
@group(1) @binding(__FX_RTPL_2__) var<storage, read> waterMeshTileWords: array<u32>;
@group(1) @binding(__FX_RTPL_3__) var<storage, read> waterBakedDescriptors: array<WaterBakedDescriptor>;
@group(1) @binding(__FX_RTPL_4__) var<storage, read> waterBakedSamples: array<vec4<f32>>;
