// Built-in GPU Seamless 3x3 Scharr Height-to-Normal filter (`forgeax::proc-height-to-normal`).
// Outputs tangent-space OpenGL normal map (`rgba8unorm`, linear) matching ForgeAX TBN convention:
//   tn = normalize(vec3(-dH/du, -dH/dv, 1.0)), resolution-normalized to 512px reference scale.

struct ProcNormalParams {
  _textureSize : vec2<f32>,
  normalStrength : f32,
  _pad0 : f32,
};

@group(0) @binding(0) var<uniform> params : ProcNormalParams;
@group(0) @binding(1) var height : texture_2d<f32>;

@fragment
fn fs_height_to_normal(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(height, 0));
  let p = vec2<i32>(position.xy);

  let hTL = procLoadWrap(height, p + vec2<i32>(-1, -1), size).r;
  let hT  = procLoadWrap(height, p + vec2<i32>( 0, -1), size).r;
  let hTR = procLoadWrap(height, p + vec2<i32>( 1, -1), size).r;
  let hL  = procLoadWrap(height, p + vec2<i32>(-1,  0), size).r;
  let hR  = procLoadWrap(height, p + vec2<i32>( 1,  0), size).r;
  let hBL = procLoadWrap(height, p + vec2<i32>(-1,  1), size).r;
  let hB  = procLoadWrap(height, p + vec2<i32>( 0,  1), size).r;
  let hBR = procLoadWrap(height, p + vec2<i32>( 1,  1), size).r;

  // Scharr 3x3 derivatives (sum of positive weights = 16 -> divide by 32 for central-diff parity).
  let scale = params.normalStrength * (f32(size.x) / 512.0) / 16.0;
  let dx = ((3.0 * hTR + 10.0 * hR + 3.0 * hBR) - (3.0 * hTL + 10.0 * hL + 3.0 * hBL)) * scale;
  let dy = ((3.0 * hBL + 10.0 * hB + 3.0 * hBR) - (3.0 * hTL + 10.0 * hT + 3.0 * hTR)) * scale;

  let n = normalize(vec3<f32>(-dx, -dy, 1.0));
  return vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0);
}
