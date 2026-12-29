// Built-in GPU Texture-Driven Directional Warp filter (`forgeax::proc-directional-warp`).
// Displaces `source` lookup UV along `warpAngle` proportional to `driver.r - 0.5` (or 2D RG when warpMode > 0.5).

struct ProcWarpParams {
  _textureSize : vec2<f32>,
  warpStrength : f32,
  warpAngle : f32,
  warpMode : f32,
  _pad0 : f32,
  _pad1 : f32,
  _pad2 : f32,
};

@group(0) @binding(0) var<uniform> params : ProcWarpParams;
@group(0) @binding(1) var source : texture_2d<f32>;
@group(0) @binding(2) var driver : texture_2d<f32>;

@fragment
fn fs_directional_warp(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<f32>(textureDimensions(source, 0));
  let uv0 = position.xy / max(size, vec2<f32>(1.0));
  let drv = procSampleWrap(driver, uv0);
  var delta : vec2<f32>;
  if (params.warpMode > 0.5) {
    delta = (drv.rg - vec2<f32>(0.5)) * params.warpStrength;
  } else {
    let dir = vec2<f32>(cos(params.warpAngle), sin(params.warpAngle));
    delta = dir * ((drv.r - 0.5) * params.warpStrength);
  }
  return procSampleWrap(source, uv0 + delta);
}
