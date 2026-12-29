// Built-in GPU Seamless Multi-Radius 8-Direction Horizon AO filter (`forgeax::proc-height-to-ao`).
// Evaluates true hemisphere horizon occlusion over the heightfield so mortar joints, brick seams,
// cracks, and weave gaps receive physically grounded cavity shadowing.

struct ProcAoParams {
  _textureSize : vec2<f32>,
  aoRadius : f32,
  aoStrength : f32,
  aoBias : f32,
  _pad0 : f32,
  _pad1 : f32,
  _pad2 : f32,
};

@group(0) @binding(0) var<uniform> params : ProcAoParams;
@group(0) @binding(1) var height : texture_2d<f32>;

@fragment
fn fs_height_to_ao(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(height, 0));
  let fsize = vec2<f32>(size);
  let p = vec2<i32>(position.xy);
  let h0 = procLoadWrap(height, p, size).r;

  let radiusPx = max(params.aoRadius, 1.0) * (fsize.x / 512.0);
  let strength = max(params.aoStrength, 0.0);
  let bias = max(params.aoBias, 0.002);

  var dirs = array<vec2<f32>, 8>(
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.70710678, 0.70710678),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(-0.70710678, 0.70710678),
    vec2<f32>(-1.0, 0.0),
    vec2<f32>(-0.70710678, -0.70710678),
    vec2<f32>(0.0, -1.0),
    vec2<f32>(0.70710678, -0.70710678),
  );

  var occSum = 0.0;
  for (var d = 0; d < 8; d = d + 1) {
    let dir = dirs[d];
    var maxSinH = 0.0;
    for (var s = 1; s <= 4; s = s + 1) {
      let frac = f32(s) * 0.25;
      let distPx = max(radiusPx * frac, f32(s));
      let sampleP = p + vec2<i32>(round(dir * distPx));
      let hs = procLoadWrap(height, sampleP, size).r;
      let dh = (hs - h0) - bias;
      if (dh > 0.0) {
        let horiz = distPx / max(fsize.x * 0.06, 1.0);
        let sinH = dh / sqrt(dh * dh + horiz * horiz);
        let falloff = 1.0 - frac * 0.65;
        maxSinH = max(maxSinH, sinH * falloff);
      }
    }
    occSum += maxSinH;
  }

  let ao = clamp(1.0 - (occSum * 0.125) * strength, 0.05, 1.0);
  return vec4<f32>(ao, ao, ao, 1.0);
}
