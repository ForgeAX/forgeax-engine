// GPU cubemap filtered importance-sampled GGX specular + cosine diffuse irradiance prefilter.
// Reads a mipmapped raw cubemap (`t_raw_cube`) and writes a single face of one mip of `t_env_cube`.
// `u_prefilter`: x = face (0..5), y = roughness (<0 for diffuse irradiance), z = dstSize, w = srcMaxMip.

@group(0) @binding(0) var<uniform> u_prefilter : vec4<f32>;
@group(0) @binding(1) var t_raw_cube : texture_cube<f32>;
@group(0) @binding(2) var s_linear : sampler;

const PI : f32 = 3.14159265359;
const TWO_PI : f32 = 6.28318530718;

@vertex
fn vs_main(@builtin(vertex_index) idx : u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn _cubeFaceDir(face : u32, u : f32, v : f32) -> vec3<f32> {
  switch face {
    case 0u: { return vec3<f32>(1.0, -v, -u); }
    case 1u: { return vec3<f32>(-1.0, -v, u); }
    case 2u: { return vec3<f32>(u, 1.0, v); }
    case 3u: { return vec3<f32>(u, -1.0, -v); }
    case 4u: { return vec3<f32>(u, -v, 1.0); }
    default: { return vec3<f32>(-u, -v, -1.0); }
  }
}

fn _radicalInverseVdC(bitsIn : u32) -> f32 {
  var b = (bitsIn << 16u) | (bitsIn >> 16u);
  b = ((b & 0x55555555u) << 1u) | ((b & 0xAAAAAAAAu) >> 1u);
  b = ((b & 0x33333333u) << 2u) | ((b & 0xCCCCCCCCu) >> 2u);
  b = ((b & 0x0F0F0F0Fu) << 4u) | ((b & 0xF0F0F0F0u) >> 4u);
  b = ((b & 0x00FF00FFu) << 8u) | ((b & 0xFF00FF00u) >> 8u);
  return f32(b) * 2.3283064365386963e-10;
}

fn _hammersley(i : u32, n : u32) -> vec2<f32> {
  return vec2<f32>(f32(i) / f32(n), _radicalInverseVdC(i));
}

fn _tangentBasis(n : vec3<f32>) -> mat3x3<f32> {
  let up = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), abs(n.z) < 0.999);
  let tangent = normalize(cross(up, n));
  let bitangent = cross(n, tangent);
  return mat3x3<f32>(tangent, bitangent, n);
}

@fragment
fn fs_main(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
  let uv = pos.xy / max(u_prefilter.z, 1.0);
  let n = normalize(_cubeFaceDir(u32(u_prefilter.x + 0.5), uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0));
  let rough = u_prefilter.y;
  let srcMaxMip = max(u_prefilter.w, 0.0);

  // Diffuse cosine-weighted hemisphere irradiance E(N) / pi.
  if (rough < 0.0) {
    let basis = _tangentBasis(n);
    let sampleCount = 128u;
    let diffLod = clamp(srcMaxMip - 2.0, 1.0, srcMaxMip);
    var acc = vec3<f32>(0.0);
    for (var i = 0u; i < sampleCount; i = i + 1u) {
      let xi = _hammersley(i, sampleCount);
      let phi = TWO_PI * xi.x;
      let cosTheta = sqrt(max(1.0 - xi.y, 0.0));
      let sinTheta = sqrt(max(xi.y, 0.0));
      let localL = vec3<f32>(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta);
      let worldL = normalize(basis * localL);
      acc += textureSampleLevel(t_raw_cube, s_linear, worldL, diffLod).rgb;
    }
    let irr = clamp(acc / f32(sampleCount), vec3<f32>(0.0), vec3<f32>(65504.0));
    return vec4<f32>(irr, 1.0);
  }

  if (rough <= 0.001) {
    let baseRgb = textureSampleLevel(t_raw_cube, s_linear, n, 0.0).rgb;
    return vec4<f32>(clamp(baseRgb, vec3<f32>(0.0), vec3<f32>(65504.0)), 1.0);
  }

  let basis = _tangentBasis(n);
  let a = rough * rough;
  let a2 = max(a * a, 1e-6);
  let sampleCount = 128u;
  let srcFaceSize = exp2(srcMaxMip);
  let saTexel = 4.0 * PI / max(6.0 * srcFaceSize * srcFaceSize, 1.0);
  var sum = vec3<f32>(0.0);
  var totalWeight = 0.0;

  for (var i = 0u; i < sampleCount; i = i + 1u) {
    let xi = _hammersley(i, sampleCount);
    let phi = TWO_PI * xi.x;
    let cosTheta = sqrt(saturate((1.0 - xi.y) / (1.0 + (a2 - 1.0) * xi.y)));
    let sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
    let localH = vec3<f32>(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta);
    let h = normalize(basis * localH);
    let l = normalize(2.0 * dot(n, h) * h - n);
    let nDotL = max(dot(n, l), 0.0);
    if (nDotL > 0.0) {
      let nDotH = max(cosTheta, 1e-4);
      let denom = nDotH * nDotH * (a2 - 1.0) + 1.0;
      let d = a2 / max(PI * denom * denom, 1e-6);
      let pdf = max(d * 0.25, 1e-6);
      let saSample = 1.0 / (f32(sampleCount) * pdf);
      let lod = clamp(0.5 * log2(max(saSample / saTexel, 1.0)), 0.0, srcMaxMip);
      sum += textureSampleLevel(t_raw_cube, s_linear, l, lod).rgb * nDotL;
      totalWeight += nDotL;
    }
  }
  let outRgb = select(
    textureSampleLevel(t_raw_cube, s_linear, n, srcMaxMip).rgb,
    sum / max(totalWeight, 1e-5),
    totalWeight > 1e-5,
  );
  return vec4<f32>(clamp(outRgb, vec3<f32>(0.0), vec3<f32>(65504.0)), 1.0);
}
