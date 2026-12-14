
__FX_TPL_0__
@group(0) @binding(11) var guideOutTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var decisionOutTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(13) var responseOutTex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn tsr_translucent_response(@builtin(global_invocation_id) id: vec3<u32>) {
  if (f32(id.x) >= params.inputSize.x || f32(id.y) >= params.inputSize.y) { return; }
  let pixel = vec2<i32>(id.xy);
  let out = evalTsrTranslucentResponse(pixel);
  textureStore(guideOutTex, pixel, out.guide);
  textureStore(decisionOutTex, pixel, out.decision);
  textureStore(responseOutTex, pixel, out.response);
}
