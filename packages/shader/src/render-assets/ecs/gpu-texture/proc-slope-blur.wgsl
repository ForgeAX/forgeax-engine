// Built-in GPU procedural Slope Blur filter (`forgeax::proc-slope-blur`).
// Marches along the gradient of a seamless periodic noise field (or erosion/buildup slope)
// to chip sharp geometric edges, weather stone/brick joints, or smear flaking coatings.
// mode: 0 = Min (erosion / chipping), 1 = Max (buildup / inflation), 2 = Blur (smear).

struct ProcSlopeBlurParams {
  _textureSize : vec2<f32>,
  slopeBlurIntensity : f32,
  slopeBlurMode : f32,
  slopeBlurNoiseScale : f32,
  slopeBlurSeed : f32,
  slopeBlurSamples : f32,
  _pad0 : f32,
};

@group(0) @binding(0) var<uniform> params : ProcSlopeBlurParams;
@group(0) @binding(1) var source : texture_2d<f32>;

fn _procSlopeField(uv : vec2<f32>, scale : f32, seed : f32) -> f32 {
  let per = vec2<f32>(max(floor(scale + 0.5), 2.0));
  return procFbm2Tile(uv, per, 4u, seed);
}

@fragment
fn fs_slope_blur(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<f32>(textureDimensions(source, 0));
  let uv0 = position.xy / max(size, vec2<f32>(1.0));
  let intensity = params.slopeBlurIntensity;
  let base = procSampleWrap(source, uv0);
  if (abs(intensity) <= 1e-6) {
    return base;
  }

  let scale = select(params.slopeBlurNoiseScale, 8.0, params.slopeBlurNoiseScale <= 0.0);
  let seed = params.slopeBlurSeed;
  let steps = i32(clamp(floor(select(params.slopeBlurSamples, 8.0, params.slopeBlurSamples <= 0.0) + 0.5), 2.0, 16.0));
  let mode = i32(floor(params.slopeBlurMode + 0.5));
  let eps = 1.0 / max(min(size.x, size.y), 1.0);
  let stepLen = (intensity * 0.015) / f32(steps);

  var curUv = uv0;
  var acc = base;
  var totalWeight = 1.0;

  for (var i = 1; i <= steps; i = i + 1) {
    let gx = _procSlopeField(curUv + vec2<f32>(eps, 0.0), scale, seed)
           - _procSlopeField(curUv - vec2<f32>(eps, 0.0), scale, seed);
    let gy = _procSlopeField(curUv + vec2<f32>(0.0, eps), scale, seed)
           - _procSlopeField(curUv - vec2<f32>(0.0, eps), scale, seed);
    let grad = vec2<f32>(gx, gy);
    let gLen = length(grad);
    let dir = select(vec2<f32>(0.0), grad / max(gLen, 1e-5), gLen > 1e-5);
    curUv = fract(curUv + dir * stepLen * max(gLen * 40.0, 0.25));
    let s = procSampleWrap(source, curUv);
    let w = 1.0 - f32(i) / f32(steps + 1);
    if (mode == 0) {
      acc = vec4<f32>(min(acc.x, s.x), mix(acc.yzw, s.yzw, select(0.0, 0.35, s.x < acc.x)));
    } else if (mode == 1) {
      acc = vec4<f32>(max(acc.x, s.x), mix(acc.yzw, s.yzw, select(0.0, 0.35, s.x > acc.x)));
    } else {
      acc += s * w;
      totalWeight += w;
    }
  }

  if (mode == 2) {
    return acc / max(totalWeight, 1e-5);
  }
  return acc;
}
