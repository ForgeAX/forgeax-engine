// Deferred Single-Layer Water Reflection Composite
// Combines Skylight / Prefiltered EnvCube, HZB SSR / DynamicGI reflections, split-sum EnvBRDF,
// shore depth fade, underwater transmittance, and optional 3D volumetric fog.
// Composites onto SceneColor with premultiplied additive + transmittance alpha blend (One, SrcAlpha).

struct WaterReflectionCompositeParams {
  inverseViewProj : mat4x4<f32>,
  envCubeRotation : mat4x4<f32>,
  // x = nearM, y = farM, z = isOrtho (1.0 / 0.0), w = preExposure
  projection : vec4<f32>,
  // xyz = cameraPosWS, w = envCubeMaxMip
  cameraPosAndMaxMip : vec4<f32>,
  // xy = minUV, zw = maxUV (0.55px guard band against edge clamping bleed)
  sceneNoWaterMinMaxUv : vec4<f32>,
  // x = envCubeIntensity, y = skyIntensity, z = envCubeYInverted (1.0 / 0.0), w = hasEnvCube (1.0 / 0.0)
  envParams : vec4<f32>,
  // rgb = skyTopColor, w = hasSkylight (1.0 / 0.0)
  skyTopColor : vec4<f32>,
  // rgb = skyBottomColor, w = volumetricFogMaxDist (0.0 when 3D froxel volumetric fog disabled)
  skyBottomColor : vec4<f32>,
  // x = cameraIsUnderWater (0u / 1u), y = ssrEnabled (0u / 1u),
  // z = bit0: dynamicGiEnabled, bits[16..31]: unorm16 maxReflectionRoughness (0 -> 0.4 default),
  // w = hasVolumetricFog3d (0u / 1u)
  flags : vec4<u32>,
};

struct WaterCompositeVertexOut {
  @builtin(position) position : vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_params : WaterReflectionCompositeParams;
@group(0) @binding(1) var gbufferA : texture_2d<u32>;
@group(0) @binding(2) var gbufferB : texture_2d<u32>;
@group(0) @binding(3) var waterDepthTexture : texture_depth_2d;
@group(0) @binding(4) var sceneNoWaterDepthTexture : texture_depth_2d;
@group(0) @binding(5) var waterSsrTexture : texture_2d<f32>;
@group(0) @binding(6) var envCubeTexture : texture_cube<f32>;
@group(0) @binding(7) var linearSampler : sampler;
@group(0) @binding(8) var volumetricFogTexture : texture_3d<f32>;

@vertex
fn vs_water_reflection_composite(@builtin(vertex_index) index : u32) -> WaterCompositeVertexOut {
  let x = select(-1.0, 3.0, index == 1u);
  let y = select(-1.0, 3.0, index == 2u);
  return WaterCompositeVertexOut(vec4<f32>(x, y, 0.0, 1.0));
}

fn waterCompositeFinite(value : f32) -> bool {
  return value == value && abs(value) < 3.402823e+38;
}

fn waterCompositeConvertFromDeviceZ(rawDeviceZ : f32, projection : vec4<f32>) -> f32 {
  let clampedZ = clamp(rawDeviceZ, 0.0, 1.0);
  if (projection.z >= 0.5) {
    let nearM = projection.x;
    let farM = max(projection.y, nearM + 1e-4);
    return farM - clampedZ * (farM - nearM);
  }
  let nearM = max(projection.x, 1e-4);
  let farM = max(projection.y, nearM + 0.1);
  let nearOverFar = select(0.0, nearM / farM, projection.y > nearM && projection.y < 1.0e20);
  return nearM / max(clampedZ + (1.0 - clampedZ) * nearOverFar, 1e-7);
}

// Depth-aware bilateral sampling of the opaque-behind-water depth buffer (rejects foreground taps).
fn sampleSceneDepthWithoutWaterBilateral(
  sceneNoWaterUv : vec2<f32>,
  waterDepthM : f32,
  slopeToleranceM : f32,
  projection : vec4<f32>,
) -> f32 {
  let depthSizeU = max(textureDimensions(sceneNoWaterDepthTexture, 0), vec2<u32>(1u));
  let depthSize = vec2<i32>(depthSizeU);
  let depthSizeF = vec2<f32>(depthSizeU);
  let invTexSize = vec2<f32>(1.0) / depthSizeF;
  let biasedUv = sceneNoWaterUv + vec2<f32>(0.5 / 256.0) * invTexSize;
  let position = biasedUv * depthSizeF - vec2<f32>(0.5);
  let first = vec2<i32>(floor(position));
  let fraction = fract(position);
  let maxPx = depthSize - vec2<i32>(1);

  var sceneDepthSum = 0.0;
  var weightsSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bilinearWeight = select(1.0 - fraction.x, fraction.x, x == 1) *
        select(1.0 - fraction.y, fraction.y, y == 1);
      let tapPx = clamp(first + vec2<i32>(x, y), vec2<i32>(0), maxPx);
      let tapDeviceZ = textureLoad(sceneNoWaterDepthTexture, tapPx, 0);
      let tapDepthM = waterCompositeConvertFromDeviceZ(tapDeviceZ, projection);
      // Reject taps significantly in front of the water surface, allowing screen-space depth slope tolerance.
      let bilateralWeight = select(0.0, 1.0, (tapDepthM + slopeToleranceM) >= waterDepthM);
      let w = bilinearWeight * bilateralWeight;
      if (w > 0.0) {
        weightsSum += w;
        sceneDepthSum += tapDepthM * w;
      }
    }
  }
  if (weightsSum > 1e-5) {
    return sceneDepthSum / weightsSum;
  }
  let fallbackPx = clamp(vec2<i32>(floor(sceneNoWaterUv * depthSizeF)), vec2<i32>(0), maxPx);
  return waterCompositeConvertFromDeviceZ(textureLoad(sceneNoWaterDepthTexture, fallbackPx, 0), projection);
}

fn waterCompositeReconstructWorld(uv : vec2<f32>, deviceZ : f32) -> vec3<f32> {
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, deviceZ, 1.0);
  let world = u_params.inverseViewProj * clip;
  if (!waterCompositeFinite(world.w) || abs(world.w) < 1e-8) {
    return vec3<f32>(0.0);
  }
  return world.xyz / world.w;
}

fn waterCompositeViewDirection(worldPos : vec3<f32>) -> vec3<f32> {
  if (u_params.projection.z >= 0.5) {
    let nearCenter = waterCompositeReconstructWorld(vec2<f32>(0.5), 1.0);
    let farCenter = waterCompositeReconstructWorld(vec2<f32>(0.5), 0.5);
    let orthoDir = nearCenter - farCenter;
    let orthoLen = length(orthoDir);
    return select(vec3<f32>(0.0, 1.0, 0.0), orthoDir / orthoLen, orthoLen > 1e-6);
  }
  let toCam = u_params.cameraPosAndMaxMip.xyz - worldPos;
  let dist = length(toCam);
  return select(vec3<f32>(0.0, 1.0, 0.0), toCam / dist, dist > 1e-6);
}

// Dominant off-specular reflection direction for GGX IBL (Lagarde & de Rousiers 2014, Frostbite PBR).
fn getOffSpecularPeakReflectionDir(normal : vec3<f32>, reflectionVector : vec3<f32>, roughness : f32) -> vec3<f32> {
  let a = roughness * roughness;
  let dir = mix(normal, reflectionVector, (1.0 - a) * (sqrt(max(1.0 - a, 0.0)) + a));
  let len = length(dir);
  return select(normal, dir / len, len > 1e-6);
}

// Analytical split-sum environment BRDF fit (Lazarov 2013, SIGGRAPH PBR Course).
fn envBrdfApproxLazarov(specularColor : vec3<f32>, roughness : f32, noV : f32) -> vec3<f32> {
  let c0 = vec4<f32>(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let r = roughness * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * noV)) * r.x + r.y;
  let ab = vec2<f32>(-1.04, 1.04) * a004 + r.zw;
  let f90 = clamp(50.0 * specularColor.g, 0.0, 1.0);
  return clamp(specularColor * ab.x + vec3<f32>(f90 * ab.y), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn sampleWaterEnvironmentReflection(direction : vec3<f32>, roughness : f32) -> vec3<f32> {
  var rotated = (u_params.envCubeRotation * vec4<f32>(direction, 0.0)).xyz;
  if (u_params.envParams.z >= 0.5) {
    rotated.y = -rotated.y;
  }
  let maxMip = max(u_params.cameraPosAndMaxMip.w, 0.0);
  let rClamped = clamp(roughness, 0.0, 1.0);
  let lod = clamp(rClamped * (1.7 - 0.7 * rClamped) * maxMip, 0.0, maxMip);
  let cubeSample = textureSampleLevel(envCubeTexture, linearSampler, rotated, lod).rgb;
  var radiance = vec3<f32>(0.0);
  if (u_params.envParams.w >= 0.5) {
    radiance = max(cubeSample, vec3<f32>(0.0)) * max(u_params.envParams.x, 0.0);
  } else if (u_params.skyTopColor.w >= 0.5) {
    let hemi = clamp(direction.y * 0.5 + 0.5, 0.0, 1.0);
    let sky = mix(max(u_params.skyBottomColor.rgb, vec3<f32>(0.0)), max(u_params.skyTopColor.rgb, vec3<f32>(0.0)), hemi);
    radiance = sky * max(u_params.envParams.y, 0.0);
  }
  return radiance * max(u_params.projection.w, 0.0);
}

struct DecodedWaterCompositePixel {
  valid : bool,
  reflectionsEnabled : bool,
  ssrEnabled : bool,
  normal : vec3<f32>,
  roughness : f32,
  specularColor : vec3<f32>,
  coverage : f32,
};

fn evaluateWaterReflectionComposite(
  pixel : vec2<i32>,
  positionXY : vec2<f32>,
  decoded : DecodedWaterCompositePixel,
) -> vec4<f32> {
  let viewSize = vec2<f32>(max(textureDimensions(waterDepthTexture, 0), vec2<u32>(1u)));
  let bufferUv = positionXY / viewSize;

  // Compute water depth and linear slope tolerance in uniform control flow prior to discard.
  let waterDeviceZ = textureLoad(waterDepthTexture, pixel, 0);
  let validWaterDeviceZ = waterCompositeFinite(waterDeviceZ) && waterDeviceZ > 0.0;
  let waterDepthM = select(0.0, waterCompositeConvertFromDeviceZ(waterDeviceZ, u_params.projection), validWaterDeviceZ);
  let slopeToleranceM = max(abs(dpdxFine(waterDepthM)), abs(dpdyFine(waterDepthM)));
  let ssrDims = max(vec2<i32>(textureDimensions(waterSsrTexture, 0)), vec2<i32>(1));
  let ssrMax = ssrDims - vec2<i32>(1);
  let ssrPixel = clamp(pixel, vec2<i32>(0), ssrMax);
  var ssrSample = textureLoad(waterSsrTexture, ssrPixel, 0);
  let useDynamicGi = (u_params.flags.z & 1u) != 0u;
  let rawMaxRoughQ = u_params.flags.z >> 16u;
  let dynamicGiMaxRough = max(select(f32(rawMaxRoughQ) * (1.0 / 65535.0), 0.4, rawMaxRoughQ == 0u), 0.08);
  let dynamicGiValidCenter =
    waterCompositeFinite(ssrSample.r) &&
    waterCompositeFinite(ssrSample.g) &&
    waterCompositeFinite(ssrSample.b) &&
    ssrSample.r >= 0.0 &&
    ssrSample.a > 0.0;
  if (useDynamicGi && !dynamicGiValidCenter && decoded.roughness < dynamicGiMaxRough) {
    // Wave-crest neighbor fallback: displaced crests can lift 1-2 px above the undisplaced
    // prepass silhouette; fall back to the nearest traced neighbor instead of leaking outdoor sky IBL.
    var nbOffsets = array<vec2<i32>, 6>(
      vec2<i32>(0, 1), vec2<i32>(0, 2), vec2<i32>(0, -1),
      vec2<i32>(-1, 0), vec2<i32>(1, 0), vec2<i32>(0, 3),
    );
    for (var ni = 0u; ni < 6u; ni = ni + 1u) {
      let nb = textureLoad(waterSsrTexture, clamp(ssrPixel + nbOffsets[ni], vec2<i32>(0), ssrMax), 0);
      if (nb.r >= 0.0 && nb.a > 0.0) {
        ssrSample = nb;
        break;
      }
    }
  }
  if (!decoded.valid || !validWaterDeviceZ) {
    discard;
  }

  let sceneNoWaterUv = clamp(
    bufferUv,
    u_params.sceneNoWaterMinMaxUv.xy,
    u_params.sceneNoWaterMinMaxUv.zw,
  );
  let opaqueDepthM = sampleSceneDepthWithoutWaterBilateral(
    sceneNoWaterUv,
    waterDepthM,
    slopeToleranceM,
    u_params.projection,
  );

  // Signed optical path thickness between water surface and underlying opaque depth.
  let cameraIsUnderWater = u_params.flags.x != 0u;
  let deltaDepthM = select(opaqueDepthM - waterDepthM, waterDepthM, cameraIsUnderWater);
  if (!(deltaDepthM > 0.0)) {
    discard;
  }

  let worldPos = waterCompositeReconstructWorld(bufferUv, waterDeviceZ);
  let v = waterCompositeViewDirection(worldPos);
  let nLen = length(decoded.normal);
  let n = select(vec3<f32>(0.0, 1.0, 0.0), decoded.normal / nLen, nLen > 1e-6);
  let noV = clamp(dot(n, v), 0.0, 1.0);
  let mirrorDir = reflect(-v, n);
  let r = getOffSpecularPeakReflectionDir(n, mirrorDir, decoded.roughness);

  var reflection = vec3<f32>(0.0);
  // Above-water wave back-slopes at grazing elevation can reflect slightly below horizontal (r.y < 0).
  // Physically those rays strike adjacent water waves reflecting the horizon sky, not the Skylight's
  // solid black lower hemisphere (lowerHemisphereIsSolidColor = true, [0,0,0]).
  let envReflDir = select(
    r,
    normalize(vec3<f32>(r.x, max(r.y, 0.015), r.z)),
    n.y > 0.0 && r.y < 0.015,
  );
  let envSample = sampleWaterEnvironmentReflection(envReflDir, decoded.roughness);
  if (decoded.reflectionsEnabled) {
    if (useDynamicGi && u_params.flags.y != 0u) {
      let hasValidDynamicGi =
        waterCompositeFinite(ssrSample.r) &&
        waterCompositeFinite(ssrSample.g) &&
        waterCompositeFinite(ssrSample.b) &&
        ssrSample.r >= 0.0 &&
        ssrSample.a > 0.0;
      if (decoded.roughness >= dynamicGiMaxRough || !hasValidDynamicGi) {
        // Rough/choppy water beyond maxReflectionRoughness (or untraced invalid sentinel pixel < 0)
        // falls back cleanly to prefiltered EnvCube / SkyLight IBL so choppy water never turns black.
        reflection = envSample;
      } else {
        // Traced smooth water uses DynamicGi HWRT directly (zero outdoor sky IBL leak indoors) and
        // blends smoothly into EnvCube / SkyLight IBL across the 0.12 roughness cutoff band.
        let dynamicGiRgb = max(ssrSample.rgb, vec3<f32>(0.0));
        let dynamicGiFade = clamp((dynamicGiMaxRough - decoded.roughness) / 0.12, 0.0, 1.0);
        reflection = mix(envSample, dynamicGiRgb, dynamicGiFade);
      }
    } else {
      reflection = envSample;
      if (decoded.ssrEnabled && u_params.flags.y != 0u) {
        let ssrAlpha = clamp(ssrSample.a, 0.0, 1.0);
        let ssrRgb = select(vec3<f32>(0.0), max(ssrSample.rgb, vec3<f32>(0.0)),
          waterCompositeFinite(ssrSample.r) && waterCompositeFinite(ssrSample.g) && waterCompositeFinite(ssrSample.b));
        // Premultiplied SSR over prefiltered environment reflection: SSR.rgb + env * (1 - alpha).
        reflection = ssrRgb + reflection * (1.0 - ssrAlpha);
      }
    }
  }

  // Scale reflection radiance by split-sum Fresnel EnvBRDF and material coverage.
  let envBrdfValue = envBrdfApproxLazarov(decoded.specularColor, decoded.roughness, noV) * clamp(decoded.coverage, 0.0, 1.0);
  reflection *= envBrdfValue;

  // Smooth shoreline reflection fade over the first 0.5 m of water depth: clamp(deltaDepthM * 2.0, 0, 1).
  let shoreOpacity = clamp(deltaDepthM * 2.0, 0.0, 1.0);
  reflection *= shoreOpacity;

  // Underwater camera view attenuates both surface reflection and transmitted scene radiance.
  var transmittanceToScene = vec3<f32>(1.0);
  if (cameraIsUnderWater) {
    transmittanceToScene *= vec3<f32>(1.0) - envBrdfValue;
    let waterMediumTransmittance = vec3<f32>(0.1, 0.1, 0.8);
    reflection *= waterMediumTransmittance;
    transmittanceToScene *= waterMediumTransmittance;
  }

  let oneThird = vec3<f32>(1.0 / 3.0);
  return vec4<f32>(
    max(reflection, vec3<f32>(0.0)),
    clamp(dot(oneThird, transmittanceToScene), 0.0, 1.0),
  );
}

fn decodeCompactWaterComposite(pixel : vec2<i32>) -> DecodedWaterCompositePixel {
  let gbA = textureLoad(gbufferA, pixel, 0).r;
  let gbB = textureLoad(gbufferB, pixel, 0).r;
  let isWater = compactGBufferSingleLayerWater(gbB);
  let flags = (gbA >> 30u) & 3u;
  let normal = decodeStandardGBufferNormal(vec2<u32>(gbA, 0u)).xyz;
  let unpackedB = unpack4x8unorm(gbB);
  return DecodedWaterCompositePixel(
    isWater,
    (flags & COMPACT_WATER_FLAG_REFLECTIONS) != 0u,
    (flags & COMPACT_WATER_FLAG_SSR) != 0u,
    normal,
    clamp(unpackedB.z, 0.0, 1.0),
    vec3<f32>(unpackedB.y * 0.08),
    clamp(unpackedB.x, 0.0, 1.0),
  );
}

fn decodeFullWaterComposite(pixel : vec2<i32>) -> DecodedWaterCompositePixel {
  let gbA = textureLoad(gbufferA, pixel, 0).rg;
  let gbB = textureLoad(gbufferB, pixel, 0).r;
  let isWater = fullGBufferSingleLayerWater(gbA);
  let normalRoughness = decodeStandardGBufferNormal(gbA);
  let unpackedB = unpack4x8unorm(gbB);
  return DecodedWaterCompositePixel(
    isWater,
    (gbA.y & STANDARD_GBUFFER_WATER_REFLECTIONS_BIT) != 0u,
    (gbA.y & STANDARD_GBUFFER_WATER_SSR_BIT) != 0u,
    normalRoughness.xyz,
    clamp(normalRoughness.w, 0.0, 1.0),
    vec3<f32>(unpackedB.x * 0.08),
    clamp(unpackedB.w, 0.0, 1.0),
  );
}

@fragment
fn fs_water_reflection_composite_compact(in : WaterCompositeVertexOut) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(in.position.xy);
  return evaluateWaterReflectionComposite(pixel, in.position.xy, decodeCompactWaterComposite(pixel));
}

@fragment
fn fs_water_reflection_composite_full(in : WaterCompositeVertexOut) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(in.position.xy);
  return evaluateWaterReflectionComposite(pixel, in.position.xy, decodeFullWaterComposite(pixel));
}

// Apply camera->water-surface 3D integrated froxel volumetric fog to both the already-shaded
// water body (dst * out.a) and water reflections (out.rgb) in one blend pass (One, SrcAlpha):
// final = (dst * trans + refl) * fogTrans + fogInscatter.
fn applyWaterVolumetricFog3d(
  compositeOut : vec4<f32>,
  pixel : vec2<i32>,
  positionXY : vec2<f32>,
) -> vec4<f32> {
  let cameraIsUnderWater = u_params.flags.x != 0u;
  let maxDist = u_params.skyBottomColor.w;
  if (cameraIsUnderWater || u_params.flags.w == 0u || !(maxDist > 1e-3)) {
    return compositeOut;
  }
  let viewSize = vec2<f32>(max(textureDimensions(waterDepthTexture, 0), vec2<u32>(1u)));
  let bufferUv = clamp(positionXY / viewSize, vec2<f32>(0.0), vec2<f32>(1.0));
  let waterDeviceZ = textureLoad(waterDepthTexture, pixel, 0);
  let waterDepthM = waterCompositeConvertFromDeviceZ(waterDeviceZ, u_params.projection);
  let nearZ = max(u_params.projection.x, 0.05);
  let span = max(maxDist - nearZ, 1e-3);
  let normZ = clamp((waterDepthM - nearZ) / span, 0.0, 1.0);
  let sliceU = pow(normZ, 0.666666667);
  let volDims = max(vec3<f32>(textureDimensions(volumetricFogTexture, 0)), vec3<f32>(1.0));
  let halfTex = vec3<f32>(0.5) / volDims;
  let sliceCoord = sliceU * volDims.z;
  let texZ = (sliceCoord - 0.5) / volDims.z;
  let uvw = clamp(vec3<f32>(bufferUv, texZ), halfTex, vec3<f32>(1.0) - halfTex);
  var fogSample = textureSampleLevel(volumetricFogTexture, linearSampler, uvw, 0.0);
  fogSample = mix(vec4<f32>(0.0, 0.0, 0.0, 1.0), fogSample, clamp(sliceCoord, 0.0, 1.0));
  let fogTrans = clamp(fogSample.a, 0.0, 1.0);
  let fogInscatter = max(fogSample.rgb, vec3<f32>(0.0)) * max(u_params.projection.w, 0.0);
  return vec4<f32>(
    compositeOut.rgb * fogTrans + fogInscatter,
    compositeOut.a * fogTrans,
  );
}

@fragment
fn fs_water_reflection_composite_compact_volfog(in : WaterCompositeVertexOut) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(in.position.xy);
  let outColor = evaluateWaterReflectionComposite(pixel, in.position.xy, decodeCompactWaterComposite(pixel));
  return applyWaterVolumetricFog3d(outColor, pixel, in.position.xy);
}

@fragment
fn fs_water_reflection_composite_full_volfog(in : WaterCompositeVertexOut) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(in.position.xy);
  let outColor = evaluateWaterReflectionComposite(pixel, in.position.xy, decodeFullWaterComposite(pixel));
  return applyWaterVolumetricFog3d(outColor, pixel, in.position.xy);
}
