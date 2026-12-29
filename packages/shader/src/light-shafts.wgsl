struct LightShaftsOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) index : u32) -> LightShaftsOutput {
  let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return LightShaftsOutput(vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0), uv);
}

struct LightShaftParams {
  originAndAspect : vec4<f32>,       // Sun UV in screen widths, aspect
  invAspectAndUvMin : vec4<f32>,     // Inverse aspect, first texel center
  uvMaxAndDepth : vec4<f32>,         // Last texel center, near, far (<= 0 for infinity)
  // x=invDepthRange, y=bloomScale, z=bloomMaxBrightness, w=occlusionMaskDarkness (Occlusion) or oneOverPreExposure (Bloom)
  lightShaftParams : vec4<f32>,
  bloomTintAndThreshold : vec4<f32>,
  blurAndExposure : vec4<f32>,       // Pass fraction, taps, manual exposure, auto enabled
};
@group(0) @binding(0) var<uniform> params : LightShaftParams;

#ifdef LIGHT_SHAFTS_DOWNSAMPLE
#ifdef LIGHT_SHAFTS_STAGE_OCCLUSION_DOWNSAMPLE
#ifdef LIGHT_SHAFTS_MSAA_DEPTH
@group(0) @binding(1) var sceneDepth : texture_depth_multisampled_2d;
#else
@group(0) @binding(1) var sceneDepth : texture_depth_2d;
#endif
#endif
#ifdef LIGHT_SHAFTS_STAGE_BLOOM_DOWNSAMPLE
@group(0) @binding(1) var sceneColor : texture_2d<f32>;
#ifdef LIGHT_SHAFTS_MSAA_DEPTH
@group(0) @binding(2) var sceneDepth : texture_depth_multisampled_2d;
#else
@group(0) @binding(2) var sceneDepth : texture_depth_2d;
#endif
@group(0) @binding(3) var<uniform> autoExposure : vec4<f32>;
#endif
#else
@group(0) @binding(1) var sourceTex : texture_2d<f32>;
@group(0) @binding(2) var linearSampler : sampler;
#ifdef LIGHT_SHAFTS_STAGE_BLOOM_APPLY
@group(0) @binding(3) var<uniform> autoExposure : vec4<f32>;
#endif
#endif

#ifdef LIGHT_SHAFTS_EXPOSURE
fn effectiveExposure() -> f32 {
  let rawExposure = select(max(params.blurAndExposure.z, 1e-6), max(autoExposure.x, 1e-6),
    params.blurAndExposure.w > 0.5 && autoExposure.y > 0.5);
  return rawExposure * max(params.lightShaftParams.w, 1e-6);
}
#endif

#ifdef LIGHT_SHAFTS_DOWNSAMPLE
fn linearDepth(raw : f32) -> f32 {
  if (raw <= 0.0) { return 2.0 / max(params.lightShaftParams.x, 1e-7); }
  let near = params.uvMaxAndDepth.z;
  let far = params.uvMaxAndDepth.w;
  let invFar = select(0.0, 1.0 / far, far > near);
  return near / max(raw + (1.0 - raw) * (near * invFar), 1e-7);
}

fn depthMask(raw : f32) -> f32 {
  let d = linearDepth(raw);
  let invR = params.lightShaftParams.x;
#ifdef LIGHT_SHAFTS_STAGE_OCCLUSION_DOWNSAMPLE
  return saturate(d * invR);
#else
  return saturate((d - 0.5 / invR) * invR);
#endif
}

#ifdef LIGHT_SHAFTS_MSAA_DEPTH
fn pixelMask(p : vec2<i32>) -> f32 {
  // Each sample can belong to a different surface, including sky.
  return 0.25 * (
    depthMask(textureLoad(sceneDepth, p, 0)) +
    depthMask(textureLoad(sceneDepth, p, 1)) +
    depthMask(textureLoad(sceneDepth, p, 2)) +
    depthMask(textureLoad(sceneDepth, p, 3))
  );
}
#else
fn pixelMask(p : vec2<i32>) -> f32 {
  return depthMask(textureLoad(sceneDepth, p, 0));
}
#endif

#ifdef LIGHT_SHAFTS_STAGE_OCCLUSION_DOWNSAMPLE
fn filteredMask(uv : vec2<f32>) -> f32 {
  let size = vec2<i32>(textureDimensions(sceneDepth));
  let invFirstCenter = 0.5 / max(params.invAspectAndUvMin.zw, vec2<f32>(1e-6));
  let targetSize = vec2<i32>(floor(invFirstCenter + vec2<f32>(0.5)));
  if ((size.x >= targetSize.x * 2 || size.y >= targetSize.y * 2) && size.x >= 2 && size.y >= 2) {
    let base = clamp(
      vec2<i32>(floor(uv * vec2<f32>(size) - vec2<f32>(0.5))),
      vec2<i32>(0),
      size - vec2<i32>(2),
    );
    return 0.25 * (
      pixelMask(base) +
      pixelMask(base + vec2<i32>(1, 0)) +
      pixelMask(base + vec2<i32>(0, 1)) +
      pixelMask(base + vec2<i32>(1, 1))
    );
  }
  let p = clamp(vec2<i32>(uv * vec2<f32>(size)), vec2<i32>(0), size - vec2<i32>(1));
  return pixelMask(p);
}
#endif

@fragment
fn fs_main(input : LightShaftsOutput) -> @location(0) vec4<f32> {
#ifdef LIGHT_SHAFTS_STAGE_BLOOM_DOWNSAMPLE
  let deltaOrigin = params.originAndAspect.xy - input.uv * params.invAspectAndUvMin.xy;
  let distSq = dot(deltaOrigin, deltaOrigin);
  if (distSq >= 0.25) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
#endif
  let uvMin = params.invAspectAndUvMin.zw;
  let uvMax = params.uvMaxAndDepth.xy;
  let n = clamp((input.uv - uvMin) / max(uvMax - uvMin, vec2<f32>(1e-6)), vec2<f32>(0.0), vec2<f32>(1.0));
  let e = 1.0 - 8.0 * n.x * (1.0 - n.x) * n.y * (1.0 - n.y);
  let edgeMask = e * e * e * e;
#ifdef LIGHT_SHAFTS_STAGE_OCCLUSION_DOWNSAMPLE
  let mask = filteredMask(input.uv);
  return vec4<f32>(max(mask, edgeMask), 1.0, 1.0, 1.0);
#else
  // LightShaftShader.usf samples both deferred scene textures with PointClamp.
  // Keep the depth test tied to the exact radiance sample at occluder edges.
  let size = vec2<i32>(textureDimensions(sceneColor));
  let pixel = clamp(vec2<i32>(input.uv * vec2<f32>(size)), vec2<i32>(0), size - 1);
  let mask = pixelMask(pixel);
  let scene = textureLoad(sceneColor, pixel, 0).rgb;
  let color = max(scene, vec3<f32>(0.0)) * effectiveExposure();
  let luminance = max(dot(color, vec3<f32>(0.3, 0.59, 0.11)), 6.10352e-5);
  let adjusted = clamp(luminance - params.bloomTintAndThreshold.w, 0.0, params.lightShaftParams.z);
  let bloomColor = (2.0 * params.lightShaftParams.y) * (color / luminance) * adjusted;
  let originMask = 1.0 - 2.0 * sqrt(distSq);
  let rgb = bloomColor * mask * (1.0 - edgeMask) * originMask * originMask;
  return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(65504.0)), 1.0);
#endif
}
#endif

#ifdef LIGHT_SHAFTS_FINISH
fn finishOcclusion(blurred : f32, deltaOrigin : vec2<f32>) -> vec4<f32> {
  let o1 = mix(saturate(params.lightShaftParams.w), 1.0, blurred * blurred);
  let distMask = saturate(length(deltaOrigin) * 0.2);
  let finalOcc = saturate(mix(o1, 1.0, distMask));
  return vec4<f32>(finalOcc, 1.0, 1.0, 1.0);
}
#endif

#ifdef LIGHT_SHAFTS_BLUR
@fragment
fn fs_main(input : LightShaftsOutput) -> @location(0) vec4<f32> {
  let aspectUv = input.uv * params.invAspectAndUvMin.xy;
  let deltaOrigin = params.originAndAspect.xy - aspectUv;
  // The host scales the fraction exponentially between passes.
  let blurVector = deltaOrigin * params.blurAndExposure.x;
  let uvMin = params.invAspectAndUvMin.zw;
  let uvMax = params.uvMaxAndDepth.xy;
#ifdef LIGHT_SHAFTS_BLUR_SCALAR
  var sum = 0.0;
#else
  var sum = vec3<f32>(0.0);
#endif
#ifdef LIGHT_SHAFTS_FIXED_12_SAMPLES
  const count = 12u;
#else
  let count = clamp(u32(round(params.blurAndExposure.y)), 4u, 32u);
#endif
  let invCount = 1.0 / f32(count);
  let stepUv = (blurVector * invCount) * params.originAndAspect.zw;
  for (var i = 0u; i < count; i++) {
    let sampleUv = clamp(input.uv + stepUv * f32(i), uvMin, uvMax);
    let tap = textureSampleLevel(sourceTex, linearSampler, sampleUv, 0.0);
#ifdef LIGHT_SHAFTS_BLUR_SCALAR
    sum += tap.r;
#else
    sum += tap.rgb;
#endif
  }
#ifdef LIGHT_SHAFTS_STAGE_BLUR_OCCLUSION_FINISH
  return finishOcclusion(sum * invCount, deltaOrigin);
#else
#ifdef LIGHT_SHAFTS_BLUR_SCALAR
  return vec4<f32>(sum * invCount, 1.0, 1.0, 1.0);
#else
  return vec4<f32>(sum * invCount, 1.0);
#endif
#endif
}
#endif

#ifdef LIGHT_SHAFTS_STAGE_OCCLUSION_FINISH
@fragment
fn fs_main(input : LightShaftsOutput) -> @location(0) vec4<f32> {
  let uv = clamp(input.uv, params.invAspectAndUvMin.zw, params.uvMaxAndDepth.xy);
  let blurred = textureSampleLevel(sourceTex, linearSampler, uv, 0.0).r;
  return finishOcclusion(blurred, params.originAndAspect.xy - input.uv * params.invAspectAndUvMin.xy);
}
#endif

#ifdef LIGHT_SHAFTS_STAGE_BLOOM_APPLY
@fragment
fn fs_main(input : LightShaftsOutput) -> @location(0) vec4<f32> {
  let uv = clamp(input.uv, params.invAspectAndUvMin.zw, params.uvMaxAndDepth.xy);
  let shaftExposed = max(textureSampleLevel(sourceTex, linearSampler, uv, 0.0).rgb, vec3<f32>(0.0));
  // Apply BloomTint in the final composite pass (UE 5.9 ApplyLightShaftsPixelMain)
  // to preserve rg11b10ufloat precision across the radial blur chain.
  let contribution = min((shaftExposed * params.bloomTintAndThreshold.rgb) / effectiveExposure(), vec3<f32>(65504.0));
  return vec4<f32>(contribution, 1.0);
}
#endif
