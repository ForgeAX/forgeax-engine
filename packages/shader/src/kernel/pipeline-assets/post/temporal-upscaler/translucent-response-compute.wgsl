
@group(0) @binding(6) var decimateOutTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7) var responseOutTex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn temporal_upscaler_translucent_response(@builtin(global_invocation_id) id: vec3<u32>) {
  if (f32(id.x) >= params.inputSize.x || f32(id.y) >= params.inputSize.y) { return; }
  let pixel = vec2<i32>(id.xy);
  let out = evalTemporalUpscalerTranslucentResponse(pixel);
  textureStore(decimateOutTex, pixel, out.decimate);
  textureStore(responseOutTex, pixel, out.response);
}
