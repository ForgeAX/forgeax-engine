@group(0) @binding(20) var<storage, read> reprojectionFieldBuffer: array<vec4<u32>>;
fn temporalUpscalerHasReprojectionFieldBuffer() -> bool { let vp = max(vec2<u32>(params.inputSize), vec2<u32>(1u)); return arrayLength(&reprojectionFieldBuffer) >= vp.x * vp.y; }
fn temporalUpscalerLoadReprojectionField(p: vec2<i32>) -> vec4<u32> {
  let vp = max(vec2<i32>(params.inputSize), vec2<i32>(1));
  let cp = clamp(p, vec2<i32>(0), vp - vec2<i32>(1));
  let idx = u32(cp.y) * u32(vp.x) + u32(cp.x);
  if (idx >= arrayLength(&reprojectionFieldBuffer)) { return vec4<u32>(0u); }
  return reprojectionFieldBuffer[idx];
}
// Lean specialized 16x8 compute TemporalUpscaler reconstruction for scenes without optional
// coverage or secondary-reactivity textures (0 B LDS without half-output, 1,024 B with).
// Reads scene directly through GPU L1/L2 (eliminating LDS pack/unpack and first barrier)
// and omits full-res temporalOutput write because temporal-upscaler-dilate persists input-res history.
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var dilated: texture_2d<f32>;
@group(0) @binding(2) var previousColor: texture_2d<f32>;
@group(0) @binding(3) var previousTemporal: texture_2d<f32>;
@group(0) @binding(4) var previousMetadata: texture_2d<f32>;
@group(0) @binding(5) var decision: texture_2d<f32>;
@group(0) @binding(6) var secondary: texture_2d<f32>;
@group(0) @binding(7) var coverage: texture_2d<f32>;
@group(0) @binding(8) var spatial: texture_2d<f32>;
@group(0) @binding(9) var resurrectedColor: texture_2d<f32>;
@group(0) @binding(10) var resurrectedMetadata: texture_2d<f32>;
@group(0) @binding(11) var dilatedEdge: texture_2d<f32>;
@group(0) @binding(12) var linearSampler: sampler;
@group(0) @binding(13) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(14) var colorOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(15) var metadataOutput: texture_storage_2d<rgba8unorm, write>;

fn temporalUpscalerCoverageGeometry(center: vec2<i32>, radius: i32, origin: vec2<i32>, column: u32) -> TemporalUpscalerGeometry {
  return TemporalUpscalerGeometry(vec4<f32>(0.0, 0.0, -1.0, 0.0), false);
}

fn temporalUpscalerCachedScene(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> {
  return textureLoad(scene, p, 0);
}

fn temporalUpscalerLoadInputDecision(p: vec2<i32>) -> vec4<f32> { return textureLoad(decision, p, 0); }
fn temporalUpscalerLoadInputDilated(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilated, p, 0); }
fn temporalUpscalerLoadInputDilatedEdge(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilatedEdge, p, 0); }
fn temporalUpscalerLoadInputDilatedEdgeB(p: vec2<i32>) -> f32 { return textureLoad(dilatedEdge, p, 0).b; }
fn temporalUpscalerLoadInputSpatial(p: vec2<i32>) -> vec4<f32> { return textureLoad(spatial, p, 0); }

fn temporalUpscalerSecondaryReactive(center: vec2<i32>, origin: vec2<i32>, cached: bool) -> f32 {
  return 0.0;
}

@compute @workgroup_size(16, 8)
fn temporal_upscaler_reconstruct(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let size = textureDimensions(colorOutput);
  let samplePixel = min(id.xy, size - vec2<u32>(1u));
  let input = temporalUpscalerReconstructionInput(samplePixel, size);
  let inside = all(id.xy < size);
  // TEMPORAL_UPSCALER_RECONSTRUCTION_EDGE_GUARD
  let result = temporalUpscalerReconstruct(input, size, vec2<i32>(0), vec2<i32>(0), vec2<i32>(0), false);
  if (inside) {
    let pixel = vec2<i32>(id.xy);
    textureStore(colorOutput, pixel, result.color);
    textureStore(metadataOutput, pixel, result.metadata);
  }
  temporalUpscalerPublishHalf(id.xy, lane, size, result.color);
}
