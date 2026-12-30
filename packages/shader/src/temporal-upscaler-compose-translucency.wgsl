@group(0) @binding(0) var opaqueSceneTex: texture_2d<f32>;
@group(0) @binding(1) var separateTransTex: texture_2d<f32>;
@group(0) @binding(2) var decimateTex: texture_2d<f32>;
@group(0) @binding(3) var transAnimTex: texture_2d<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(6) var composedGcsOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var composedSceneOutput: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn temporal_upscaler_compose_translucency(@builtin(global_invocation_id) id: vec3<u32>) {
  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let p = vec2<i32>(id.xy);
  let out = temporalUpscalerComposeTranslucencyForRejection(
    opaqueSceneTex,
    separateTransTex,
    decimateTex,
    transAnimTex,
    p,
  );
  textureStore(composedGcsOutput, p, out.rejectionGcs);
  textureStore(composedSceneOutput, p, out.finalScene);
}
