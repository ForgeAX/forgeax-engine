// Built-in GPU Separable Gaussian & Directional Blur filter (`forgeax::proc-blur`).
// Entry points:
//   - `fs_blur`: directional blur along `params.blurDir` (e.g. brushed metal, rain streaks)
//   - `fs_blur_h`: horizontal separable Gaussian pass (1, 0)
//   - `fs_blur_v`: vertical separable Gaussian pass (0, 1)

struct ProcBlurParams {
  _textureSize : vec2<f32>,
  blurDir : vec2<f32>,
  blurRadius : f32,
  blurSamples : f32,
  _pad0 : vec2<f32>,
};

@group(0) @binding(0) var<uniform> params : ProcBlurParams;
@group(0) @binding(1) var source : texture_2d<f32>;

fn _procBlurEval(position : vec4<f32>, dirRaw : vec2<f32>) -> vec4<f32> {
  let size = vec2<f32>(textureDimensions(source, 0));
  let uv0 = position.xy / max(size, vec2<f32>(1.0));
  let radius = max(params.blurRadius, 0.0);
  if (radius <= 1e-4) {
    return procSampleWrap(source, uv0);
  }
  let dLen = length(dirRaw);
  let dir = select(vec2<f32>(1.0, 0.0), dirRaw / max(dLen, 1e-5), dLen > 1e-5);
  let halfCount = i32(clamp(floor(select(params.blurSamples, 6.0, params.blurSamples <= 0.0) + 0.5), 1.0, 16.0));
  let texelScale = dir * (radius / f32(halfCount)) / max(size, vec2<f32>(1.0));
  let sigma = max(f32(halfCount) * 0.45, 0.5);
  let invTwoSigma2 = 0.5 / (sigma * sigma);

  var acc = procSampleWrap(source, uv0);
  var wSum = 1.0;
  for (var i = 1; i <= halfCount; i = i + 1) {
    let fi = f32(i);
    let w = exp(-fi * fi * invTwoSigma2);
    let off = texelScale * fi;
    acc += (procSampleWrap(source, uv0 + off) + procSampleWrap(source, uv0 - off)) * w;
    wSum += 2.0 * w;
  }
  return acc / max(wSum, 1e-5);
}

@fragment
fn fs_blur(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  return _procBlurEval(position, params.blurDir);
}

@fragment
fn fs_blur_h(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  return _procBlurEval(position, vec2<f32>(1.0, 0.0));
}

@fragment
fn fs_blur_v(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  return _procBlurEval(position, vec2<f32>(0.0, 1.0));
}
