// Material-classification coverage stage for thin-geometry detection.
// Reads Deferred GBuffer attachments directly when active, with on-demand forward material override.
@group(0) @binding(0) var materialClassTex: texture_2d<f32>;
@group(0) @binding(1) var gbufNormalTex: texture_2d<u32>;
@group(0) @binding(2) var gbufSpecularTex: texture_2d<u32>;
@group(0) @binding(3) var gbufContextTex: texture_2d<u32>;
@group(0) @binding(4) var<uniform> thinParams: TemporalUpscalerThinParams;
@group(0) @binding(5) var currentCoverageOut: texture_storage_2d<rgba8unorm, write>;

fn temporalUpscalerDecodeDeferredGbufferMaterialClass(p: vec2<i32>, mode: u32) -> u32 {
  if (mode == 2u) {
    let normMax = max(vec2<i32>(textureDimensions(gbufNormalTex)) - vec2<i32>(1), vec2<i32>(0));
    let specMax = max(vec2<i32>(textureDimensions(gbufSpecularTex)) - vec2<i32>(1), vec2<i32>(0));
    let normA = textureLoad(gbufNormalTex, clamp(p, vec2<i32>(0), normMax), 0).r;
    if (normA == 0u) {
      return TEMPORAL_UPSCALER_MAT_NONE_OR_SKY;
    }
    let specWord = textureLoad(gbufSpecularTex, clamp(p, vec2<i32>(0), specMax), 0).r;
    let model = (specWord >> 24u) & 15u;
    if (model == 6u) {
      return TEMPORAL_UPSCALER_MAT_FOLIAGE;
    }
    if (model == 0u) {
      return TEMPORAL_UPSCALER_MAT_UNLIT;
    }
    return TEMPORAL_UPSCALER_MAT_REGULAR_LIT;
  }
  let normMax = max(vec2<i32>(textureDimensions(gbufNormalTex)) - vec2<i32>(1), vec2<i32>(0));
  let ctxMax = max(vec2<i32>(textureDimensions(gbufContextTex)) - vec2<i32>(1), vec2<i32>(0));
  let norm = textureLoad(gbufNormalTex, clamp(p, vec2<i32>(0), normMax), 0).rg;
  if ((norm.x & 0x40000000u) == 0u) {
    return TEMPORAL_UPSCALER_MAT_NONE_OR_SKY;
  }
  let ctxY = textureLoad(gbufContextTex, clamp(p, vec2<i32>(0), ctxMax), 0).g;
  let factor = norm.y >> 24u;
  let hasSubsurfaceBit = (norm.y & (1u << 18u)) != 0u;
  let hasSubsurfaceProfile = (ctxY & 0x00ffffffu) != 0u && (ctxY >> 24u) != 0u;
  if (factor > 0u && !hasSubsurfaceBit && !hasSubsurfaceProfile) {
    return TEMPORAL_UPSCALER_MAT_FOLIAGE;
  }
  return TEMPORAL_UPSCALER_MAT_REGULAR_LIT;
}

@compute @workgroup_size(8, 8)
fn temporal_upscaler_measure_coverage(@builtin(global_invocation_id) id: vec3<u32>) {
  if (any(id.xy >= thinParams.inputSize)) {
    return;
  }
  let p = vec2<i32>(id.xy);
  if ((thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_HAS_MATERIAL_INPUT) == 0u) {
    textureStore(currentCoverageOut, p, vec4<f32>(0.0, 0.0, 0.0, 0.0));
    return;
  }
  let matMax = max(vec2<i32>(textureDimensions(materialClassTex)) - vec2<i32>(1), vec2<i32>(0));
  let matSample = textureLoad(materialClassTex, clamp(p, vec2<i32>(0), matMax), 0);
  var matClass = TEMPORAL_UPSCALER_MAT_NONE_OR_SKY;
  if (thinParams.gbufferMode == 0u || matSample.g > 0.5) {
    matClass = u32(round(clamp(matSample.r, 0.0, 1.0) * 255.0));
  } else {
    matClass = temporalUpscalerDecodeDeferredGbufferMaterialClass(p, thinParams.gbufferMode);
  }
  let flag = temporalUpscalerEncodeThinMaterialFlag(matClass, thinParams.shadingRange);
  let cov = temporalUpscalerEncodeThinMaterialCoverage(flag);
  let isUnclassified = matClass == TEMPORAL_UPSCALER_MAT_UNCLASSIFIED_CUSTOM;
  textureStore(
    currentCoverageOut,
    p,
    vec4<f32>(cov, f32(matClass) * (1.0 / 255.0), select(0.0, 1.0, isUnclassified), 1.0),
  );
}
