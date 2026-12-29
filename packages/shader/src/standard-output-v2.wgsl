#define_import_path forgeax_view::standard_output_v2

// Native Grade / Final output. The V1 TonemapParams ABI remains independent.
#import forgeax_view::common::{FullscreenOutput, fullscreen_triangle, ditherNoise, ditherUnorm8}
#import forgeax_view::output_encoding::{OUTPUT_GAMUT_SRGB, toOutputGamut}
#import forgeax_view::tone_mapping::{mapTone}
#import forgeax_view::smaa_blend::{smaaBlend}

// STANDARD_OUTPUT_V2_PARAMS_LAYOUT. Continuous effect values are uniforms,
// never source substitutions or shader variant axes.
struct StandardOutputV2Params {
  exposureTone: vec4<f32>, // neutral candidate, manual exposure, white point, tone mode
  whiteBalanceR: vec4<f32>,
  whiteBalanceG: vec4<f32>,
  whiteBalanceB: vec4<f32>,
  fringeLut: vec4<f32>, // red/green lens scales, start offset, LUT strength
  bloom: vec4<f32>, // intensity, radius, quantization step, premultiplied color
  vignette: vec4<f32>, // intensity, radius, softness, cosine fourth law
  vignetteColor: vec4<f32>, // rgb lens tint, explicit display gamma (0 = sRGB)
  finish: vec4<f32>, // grain intensity, grain size, sharpen, elapsed seconds
  policy: vec4<u32>, // output gamut, linear Grade seam, dither stage, finish at encoding
};

const DITHER_AT_FINISH: u32 = 1u;
const DITHER_AT_ENCODING: u32 = 2u;

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;
@group(1) @binding(0) var outputLut: texture_3d<f32>;
@group(1) @binding(1) var outputLutSampler: sampler;
@group(0) @binding(2) var<uniform> output: StandardOutputV2Params;
@group(0) @binding(3) var<uniform> candidate: vec4<f32>;
@group(0) @binding(4) var secondaryImage: texture_2d<f32>;

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> FullscreenOutput {
  return fullscreen_triangle(index);
}

fn encodeSrgb(color: vec3<f32>) -> vec3<f32> {
  let low = color * 12.92;
  let high = 1.055 * pow(max(color, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(high, low, color <= vec3<f32>(0.0031308));
}

fn decodeSrgb(color: vec3<f32>) -> vec3<f32> {
  return select(
    pow((color + 0.055) / 1.055, vec3<f32>(2.4)),
    color / 12.92,
    color <= vec3<f32>(0.04045),
  );
}

fn sampleScene(uv: vec2<f32>) -> vec4<f32> {
  let center = textureSampleLevel(source, sourceSampler, uv, 0.0);
  if (all(output.fringeLut.xy == vec2<f32>(0.0))) { return center; }
  // The same UE lens-space model as LensEffects; Bloom samples the unshifted
  // scene independently and is added only after this scene-color lookup.
  let lens = uv * 2.0 - 1.0;
  let pull = sign(lens) * saturate(abs(lens) - output.fringeLut.z);
  let redUv = (lens - pull * output.fringeLut.x) * 0.5 + 0.5;
  let greenUv = (lens - pull * output.fringeLut.y) * 0.5 + 0.5;
  return vec4<f32>(
    textureSampleLevel(source, sourceSampler, redUv, 0.0).r,
    textureSampleLevel(source, sourceSampler, greenUv, 0.0).g,
    center.b, center.a,
  );
}

fn sampleBloom(uv: vec2<f32>) -> vec3<f32> {
  return output.bloom.x * textureSampleLevel(secondaryImage, sourceSampler, uv, 0.0).rgb;
}

fn exposeScene(scene: vec3<f32>) -> vec3<f32> {
  // Working Rec.709 can be negative for valid wide-gamut colors. Bound
  // binary16 magnitude here; the selected output gamut owns the LDR clamp.
  // Multiply by `candidate.x * oneOverPreExposure` so `SceneColor = L * P_N` cancels `P_N` algebraically.
  let oneOverPreExposure = select(1.0, output.exposureTone.x, output.exposureTone.x > 0.0);
  let bounded = clamp(scene, vec3<f32>(-65504.0), vec3<f32>(65504.0));
  return bounded * (max(candidate.x, 0.0) * oneOverPreExposure);
}

fn gradeToneMode() -> u32 {
  return u32(output.exposureTone.w);
}

fn gradeScene(scene: vec3<f32>) -> vec3<f32> {
  let exposed = exposeScene(scene);
  return vec3<f32>(
    dot(output.whiteBalanceR.xyz, exposed),
    dot(output.whiteBalanceG.xyz, exposed),
    dot(output.whiteBalanceB.xyz, exposed),
  );
}

fn linearSource(scene: vec4<f32>, bloom: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  var color = scene.rgb;
  if (output.bloom.w != 0.0) {
    let a = saturate(scene.a);
    if (a <= 0.0) { return vec3<f32>(0.0); }
    color /= a;
  }
  // PostProcessCommon.ush: VignetteSpace and ComputeVignetteMask. Apply the
  // cosine-fourth falloff to both scene radiance and bloom before tone mapping.
  if (output.vignette.w != 0.0 && output.vignette.x > 0.0) {
    let extent = vec2<f32>(textureDimensions(source));
    let offset = (uv * 2.0 - 1.0) * extent * output.vignette.x;
    let cos2 = 1.0 / (1.0 + 2.0 * dot(offset, offset) / dot(extent, extent));
    color = (color + bloom) * mix(output.vignetteColor.rgb, vec3<f32>(1.0), cos2 * cos2);
    return gradeScene(color);
  }
  return gradeScene(color + bloom);
}

fn gradeSource(scene: vec4<f32>, bloom: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  return mapTone(linearSource(scene, bloom, uv), output.exposureTone.y, output.exposureTone.z,
    gradeToneMode(), output.policy.x);
}

fn gradeLut(color: vec3<f32>) -> vec3<f32> {
  let size = f32(textureDimensions(outputLut).x);
  let encoded = encodeSrgb(saturate(color));
  let uvw = encoded * ((size - 1.0) / size) + 0.5 / size;
  let mapped = decodeSrgb(textureSampleLevel(outputLut, outputLutSampler, uvw, 0.0).rgb);
  return mix(color, mapped, output.fringeLut.w);
}

fn luma(color: vec3<f32>) -> f32 { return dot(color, vec3<f32>(0.299, 0.587, 0.114)); }

fn hash12(position: vec2<f32>) -> f32 {
  var p = fract(vec3<f32>(position.x, position.y, position.x) * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

fn finishNoise(color: vec3<f32>, position: vec2<f32>) -> vec3<f32> {
  var result = color;
  if (output.finish.x > 0.0) {
    let pixel = floor((position - 0.5) / max(output.finish.y, 1.0)) + 0.5;
    let seed = pixel + fract(output.finish.w * vec2<f32>(7.31, 3.17)) * vec2<f32>(311.7, 173.3);
    let grain = hash12(seed) + hash12(seed + 57.3) - 1.0;
    let light = luma(result);
    let weight = mix(1.0, 0.30, smoothstep(0.25, 0.9, light))
      * (0.35 + 0.65 * smoothstep(0.0, 0.08, light));
    result += grain * output.finish.x * weight;
  }
  if (output.policy.z == DITHER_AT_FINISH) {
    result = ditherUnorm8(result, position);
  }
  return result;
}

fn finishGrade(color: vec3<f32>, alpha: f32, input: FullscreenOutput) -> vec4<f32> {
  var linear = color;
  if (output.vignette.x != 0.0 && output.vignette.w == 0.0) {
    let distance = length((input.uv - 0.5) * 2.0);
    let vignette = smoothstep(output.vignette.y,
      output.vignette.y + max(output.vignette.z, 0.0001), distance) * output.vignette.x;
    linear = mix(color, output.vignetteColor.rgb, vignette);
  }
  if (output.policy.y != 0u) { return vec4<f32>(linear, alpha); }
  return encodeGrade(linear, alpha, input);
}

fn ditherFilmic(encoded: vec3<f32>, alpha: f32, position: vec2<f32>) -> vec4<f32> {
  // Never inject nonzero RGB into fully transparent black/sub-code pixels (including
  // the strictly positive Filmic sigmoid toe at linear=0): premultiplied WebGPU canvas
  // readback unpremultiplies (1/255, 1/255, 1/255, 0) into (255, 255, 255, 0) speckles.
  if (alpha <= 0.0 && all(encoded < vec3<f32>(0.5 / 255.0))) {
    return vec4<f32>(0.0);
  }
  let u = 2.0 * ditherNoise(position) - 1.0;
  let noise = sign(u) * (1.0 - sqrt(saturate(1.0 - abs(u))));
  // Match the undithered UNORM8 alpha at half-code ties on every backend.
  let coverage = select(alpha, floor(saturate(alpha) * 255.0 + 0.5) / 255.0, output.policy.w != 0u);
  return vec4<f32>(encoded + noise * output.bloom.z, coverage);
}

fn encodeGrade(linear: vec3<f32>, alpha: f32, input: FullscreenOutput) -> vec4<f32> {
  let gamut = toOutputGamut(linear, output.policy.x);
  if (output.vignetteColor.w > 0.0) {
    return finishGradeEncoding(pow(saturate(gamut), vec3<f32>(1.0 / output.vignetteColor.w)), alpha, input);
  }
  return finishGradeEncoding(saturate(encodeSrgb(gamut)), alpha, input);
}

fn finishGradeEncoding(rgb: vec3<f32>, alpha: f32, input: FullscreenOutput) -> vec4<f32> {
  var encoded = vec4<f32>(rgb, alpha);
  if (output.policy.z == DITHER_AT_ENCODING) {
    let dithered = ditherUnorm8(encoded.rgb, input.position.xy);
    if (output.bloom.w != 0.0) {
      return vec4<f32>(saturate(dithered) * alpha, alpha);
    }
    return vec4<f32>(dithered, encoded.a);
  }
  // Preserve sub-code values until the UNORM store. The inverse triangular
  // CDF gives one signed code of support and a shared offset for neutral RGB.
  if (output.policy.z == DITHER_AT_FINISH && output.bloom.z > 0.0 &&
      output.bloom.w == 0.0 && output.finish.x == 0.0) {
    return ditherFilmic(encoded.rgb, alpha, input.position.xy);
  }
  let hasFinishNoise = output.finish.x > 0.0 || output.policy.z == DITHER_AT_FINISH;
  if (output.policy.w != 0u && (output.bloom.w == 0.0 || hasFinishNoise)) {
    // Match the UNORM8 store/load boundary on GLSL ES 3.00 as well.
    if (output.bloom.w != 0.0) {
      let pm = floor(saturate(vec4<f32>(encoded.rgb * alpha, alpha)) * 255.0 + 0.5) / 255.0;
      if (pm.a <= 0.0) { return vec4<f32>(0.0); }
      let straight = saturate(pm.rgb / pm.a);
      return vec4<f32>(saturate(finishNoise(straight, input.position.xy)) * pm.a, pm.a);
    }
    encoded = floor(saturate(encoded) * 255.0 + 0.5) / 255.0;
    encoded = vec4<f32>(finishNoise(encoded.rgb, input.position.xy), encoded.a);
  }
  if (output.bloom.w != 0.0) {
    return vec4<f32>(saturate(encoded.rgb) * alpha, alpha);
  }
  return encoded;
}

@fragment fn fs_encode(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let linear = textureSampleLevel(source, sourceSampler, input.uv, 0.0);
  return encodeGrade(linear.rgb, saturate(linear.a), input);
}

@fragment fn fs_smaa_encode(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let linear = smaaBlend(source, secondaryImage, vec2<i32>(input.position.xy));
  return encodeGrade(linear.rgb, saturate(linear.a), input);
}

// Opaque sRGB outputs share the exposure, curve and alpha contract with fs_grade.
fn gradeSrgb(input: FullscreenOutput) -> vec4<f32> {
  let scene = textureSampleLevel(source, sourceSampler, input.uv, 0.0);
  let linear = mapTone(exposeScene(scene.rgb), output.exposureTone.y,
    output.exposureTone.z, gradeToneMode(), OUTPUT_GAMUT_SRGB);
  return vec4<f32>(saturate(encodeSrgb(linear)), saturate(scene.a));
}

// PostProcessTonemap.usf::ColorLookupTable. The volume already includes the
// requested display encoding, so only output quantization remains.
fn gradeLogFilmic(input: FullscreenOutput, bloom: vec3<f32>) -> vec4<f32> {
  let scene = sampleScene(input.uv);
  let hdr = max(linearSource(scene, bloom, input.uv) * output.exposureTone.y, vec3<f32>(0.0));
  let black = 0.18 * exp2(-14.0 * (444.0 / 1023.0));
  let coord = saturate(log2(1.0 + hdr / black) / 14.0);
  let size = f32(textureDimensions(outputLut).x);
  let uvw = (coord * (size - 1.0) + 0.5) / size;
  let encoded = textureSampleLevel(outputLut, outputLutSampler, uvw, 0.0).rgb;
  return finishGradeEncoding(encoded, saturate(scene.a), input);
}

@fragment fn fs_grade_filmic_lut_bloom(input: FullscreenOutput) -> @location(0) vec4<f32> {
  return gradeLogFilmic(input, sampleBloom(input.uv));
}

@fragment fn fs_grade_filmic_lut_gamma(input: FullscreenOutput) -> @location(0) vec4<f32> {
  return gradeLogFilmic(input, vec3<f32>(0.0));
}

// Only the bounded sRGB lattice has six stops and an encoded UNORM8 store.
@fragment fn fs_grade_filmic_lut(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let scene = textureSampleLevel(source, sourceSampler, input.uv, 0.0);
  let exposed = exposeScene(scene.rgb) * output.exposureTone.y;
  let coord = log2(vec3<f32>(1.0) + exposed * 63.0) * (1.0 / 6.0);
  let size = f32(textureDimensions(outputLut).x);
  let uvw = (coord * (size - 1.0) + 0.5) / size;
  let encoded = textureSampleLevel(outputLut, outputLutSampler, uvw, 0.0).rgb;
  return vec4<f32>(ditherUnorm8(encoded, input.position.xy), saturate(scene.a));
}

@fragment fn fs_grade_srgb(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let encoded = gradeSrgb(input);
  return vec4<f32>(ditherUnorm8(encoded.rgb, input.position.xy), encoded.a);
}

@fragment fn fs_grade_srgb_filmic(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let encoded = gradeSrgb(input);
  return ditherFilmic(encoded.rgb, encoded.a, input.position.xy);
}

@fragment fn fs_grade(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let scene = sampleScene(input.uv);
  return finishGrade(gradeSource(scene, vec3<f32>(0.0), input.uv), saturate(scene.a), input);
}

@fragment fn fs_grade_lut(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let scene = sampleScene(input.uv);
  return finishGrade(gradeLut(gradeSource(scene, vec3<f32>(0.0), input.uv)), saturate(scene.a), input);
}

@fragment fn fs_grade_bloom(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let scene = sampleScene(input.uv);
  return finishGrade(gradeSource(scene, sampleBloom(input.uv), input.uv), saturate(scene.a), input);
}

@fragment fn fs_grade_lut_bloom(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let scene = sampleScene(input.uv);
  return finishGrade(gradeLut(gradeSource(scene, sampleBloom(input.uv), input.uv)), saturate(scene.a), input);
}

fn filterEncoded(uv: vec2<f32>, fxaa: bool) -> vec4<f32> {
  let center = textureSampleLevel(source, sourceSampler, uv, 0.0);
  if (!fxaa && output.finish.z == 0.0) { return center; }
  let texel = 1.0 / vec2<f32>(textureDimensions(source));
  let nw = textureSampleLevel(source, sourceSampler, uv + texel * vec2<f32>(-1.0, -1.0), 0.0).rgb;
  let ne = textureSampleLevel(source, sourceSampler, uv + texel * vec2<f32>(1.0, -1.0), 0.0).rgb;
  let sw = textureSampleLevel(source, sourceSampler, uv + texel * vec2<f32>(-1.0, 1.0), 0.0).rgb;
  let se = textureSampleLevel(source, sourceSampler, uv + texel * vec2<f32>(1.0, 1.0), 0.0).rgb;
  let light = vec4<f32>(luma(nw), luma(ne), luma(sw), luma(se));
  let centerLight = luma(center.rgb);
  let minimum = min(centerLight, min(min(light.x, light.y), min(light.z, light.w)));
  let maximum = max(centerLight, max(max(light.x, light.y), max(light.z, light.w)));
  let contrast = maximum - minimum;
  var color = center.rgb;
  if (fxaa && contrast > max(0.0312, maximum * 0.10)) {
    var direction = vec2<f32>(-(light.x + light.y - light.z - light.w),
      light.x + light.z - light.y - light.w);
    let reduce = max(dot(light, vec4<f32>(0.03125)), 0.0078125);
    direction = clamp(direction / (min(abs(direction.x), abs(direction.y)) + reduce),
      vec2<f32>(-8.0), vec2<f32>(8.0)) * texel;
    let a = 0.5 * (
      textureSampleLevel(source, sourceSampler, uv - direction / 6.0, 0.0).rgb
      + textureSampleLevel(source, sourceSampler, uv + direction / 6.0, 0.0).rgb);
    let b = a * 0.5 + 0.25 * (
      textureSampleLevel(source, sourceSampler, uv - direction * 0.5, 0.0).rgb
      + textureSampleLevel(source, sourceSampler, uv + direction * 0.5, 0.0).rgb);
    let filteredLight = luma(b);
    color = select(b, a, filteredLight < minimum || filteredLight > maximum);
  }
  if (output.finish.z != 0.0) {
    color += (center.rgb - (nw + ne + sw + se) * 0.25) * output.finish.z
      * (1.0 - smoothstep(0.04, 0.22, contrast));
  }
  return vec4<f32>(color, center.a);
}

fn finishEncoded(color: vec4<f32>, position: vec2<f32>) -> vec4<f32> {
  if (output.bloom.w == 0.0) { return vec4<f32>(finishNoise(color.rgb, position), color.a); }
  if (color.a <= 0.0) { return vec4<f32>(0.0); }
  let straight = saturate(color.rgb / color.a);
  return vec4<f32>(saturate(finishNoise(straight, position)) * color.a, color.a);
}

@fragment fn fs_final(input: FullscreenOutput) -> @location(0) vec4<f32> {
  return finishEncoded(filterEncoded(input.uv, false), input.position.xy);
}

@fragment fn fs_final_fxaa(input: FullscreenOutput) -> @location(0) vec4<f32> {
  return finishEncoded(filterEncoded(input.uv, true), input.position.xy);
}

// FXAA and sharpen use the scene texel grid. Noise belongs to the display grid.
@fragment fn fs_scene_fxaa(input: FullscreenOutput) -> @location(0) vec4<f32> {
  return filterEncoded(input.uv, true);
}

@fragment fn fs_spatial_finish(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let color = textureSampleLevel(source, sourceSampler, input.uv, 0.0);
  return finishEncoded(color, input.position.xy);
}
