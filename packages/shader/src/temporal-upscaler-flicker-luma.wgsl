@group(0) @binding(0) var temporalUpscalerScene: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(3) var flickerLumaOutput: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn temporal_upscaler_flicker_luma(@builtin(global_invocation_id) id: vec3<u32>) {
  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let p = vec2<i32>(id.xy);
  let exposure = temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x);
  textureStore(flickerLumaOutput, p, vec4<f32>(temporalUpscalerFlickerLuma(textureLoad(temporalUpscalerScene, p, 0).rgb * exposure), 0.0, 0.0, 0.0));
}
