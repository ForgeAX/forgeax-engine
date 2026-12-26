#define_import_path forgeax_material::default_standard_surface
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::standard_surface_maps::{SurfaceProjection, SurfaceTriplanarSamples, surfaceUv, surfaceProjection, surfaceTriplanarObjectSpace, surfaceTriplanarSamples, surfaceSample, surfaceChannel, sampleStandardBaseColor, sampleStandardAlpha, sampledStandardOpacity, resolveStandardCoverage, evaluateStandardCoverageOnly}
#import forgeax_material::surface_sampling::{sampleSurfaceTexture, surfaceTextureFootprint}
#import forgeax_pbr::tbn::{decodeTangentSpaceNormalRg, scaleTangentSpaceNormal, applyTBN, applyTBNOrDerivatives, safeNormalizeNormal, perturbBumpNormal}

// The default Surface owns only base facts. Standard's generated Material
// interface remains the source of the scalar and texture values; the
// Standard template owns physical-layer selection and lighting.
#ifdef MATERIAL_TEXTURE_COORDINATES_AVAILABLE
// Whiteout-blended triplanar tangent normals (Golus 2017): each plane's
// tangent frame is its two projection axes, so no mesh tangent is needed.
fn surfaceTriplanarNormal(samples : SurfaceTriplanarSamples, projection : SurfaceProjection, scale : vec2<f32>) -> vec3<f32> {
  let n = projection.normal;
  let x = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(samples.x.rg), scale);
  let y = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(samples.y.rg), scale);
  let z = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(samples.z.rg), scale);
  let tx = vec3<f32>(x.xy + n.zy, abs(x.z) * n.x);
  let ty = vec3<f32>(y.xy + n.zx, abs(y.z) * n.y);
  let tz = vec3<f32>(z.xy + n.xy, abs(z.z) * n.z);
  let w = projection.weights;
  return normalize(tx.zyx * w.x + ty.yzx * w.y + tz * w.z);
}

// Object-to-world normal transform: cofactor(M) = det(M) * inverse(M)^T.
#endif

fn surfaceObjectNormalToWorld(input : SurfaceInput, normalOS : vec3<f32>) -> vec3<f32> {
  let m = input.objectToWorld;
  let cofactor = mat3x3<f32>(cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1]));
  return normalize(cofactor * normalOS) * sign(dot(m[0], cofactor[0]));
}

fn evaluate_standard_surface(sourceInput : SurfaceInput, materialValue : MaterialParameters) -> SurfaceData {
  var input = sourceInput;
#ifdef FLAT_SHADING_AVAILABLE
  input.vertexNormalWS = select(input.vertexNormalWS, input.geometricNormalWS, materialValue.flatShading != 0u);
#endif
#ifdef TRIPLANAR_PROJECTION_AVAILABLE
  let triplanar = standardUsesTriplanarProjection();
#else
  let triplanar = false;
#endif
#ifdef MATERIAL_TEXTURE_COORDINATES_AVAILABLE
  let projection = surfaceProjection(input, materialValue);
#else
  let projection = SurfaceProjection();
#endif
#ifdef EYE_SHADING_MODEL
  let region = materialValue.irisRegion;
  let radius = max(region.z, 1e-5);
  let radial = (input.uv0 - region.xy) / radius;
  let plane = surfaceObjectNormalToWorld(input, vec3f(0.0, 0.0, 1.0));
  let normalWS = normalize(input.vertexNormalWS);
  let mask = (1.0 - smoothstep(0.94, 1.0, length(radial))) * step(0.0, dot(plane, normalWS));
  var irisInput = input;
#ifndef RAY_SURFACE_CONTEXT
  // Convert displacement in the iris plane into the signed UV0 chart,
  // including mirrored charts and the model's world scale.
  let dx = dpdx(input.positionWS);
  let dy = dpdy(input.positionWS);
  let ux = dpdx(input.uv0);
  let uy = dpdy(input.uv0);
  let area = dot(cross(dx, dy), plane);
  let uvArea = ux.x * uy.y - ux.y * uy.x;
  let ray = refract(-normalize(input.viewDirectionWS), normalWS, 1.0 / max(1.0, materialValue.ior));
  if abs(area) > 1e-15 && abs(uvArea) > 1e-16 && mask > 0.0 {
    let scale = sqrt(abs(area / uvArea));
    let depth = saturate(materialValue.irisDepth) * radius * scale * max(0.0, 1.0 - dot(radial, radial));
    let shift = ray * depth / max(0.15, -dot(ray, plane));
    let offset = (ux * dot(cross(shift, dy), plane)
               + uy * dot(cross(dx, shift), plane)) / area;
    irisInput.uv0 += offset * min(1.0, radius / max(length(offset), 1e-6)) * mask;
  }
#endif
  let baseSample = sampleStandardBaseColor(irisInput, materialValue, triplanar, projection);
#else
  let baseSample = sampleStandardBaseColor(input, materialValue, triplanar, projection);
#endif
  var metallicRoughnessSample = vec4<f32>(1.0);
#ifdef METALLIC_ROUGHNESS_TEXTURE_AVAILABLE
  if (standardUsesMetallicRoughnessTexture()) {
  metallicRoughnessSample = surfaceSample(metallicRoughnessTexture, metallicRoughnessTexture_sampler, input, triplanar, projection, materialValue.metallicRoughnessTextureCoordinatesTransform, materialValue.metallicRoughnessTextureCoordinatesMetadata, materialValue.metallicRoughnessTextureCoordinatesRotation);
  }
#endif
  // Each independent map replaces only its packed source. Scalar factors
  // still multiply the selected texel, and missing maps remain neutral.
  var metallicSample = metallicRoughnessSample;
  var roughnessSample = metallicRoughnessSample;
#ifdef METALLIC_TEXTURE_AVAILABLE
  if (standardUsesMetallicTexture()) {
    if (standardReusesMetallicTextureFromMetallicRoughnessTexture()) {
      metallicSample = metallicRoughnessSample;
    } else {
      metallicSample = surfaceSample(metallicTexture, metallicTexture_sampler, input, triplanar, projection, materialValue.metallicTextureCoordinatesTransform, materialValue.metallicTextureCoordinatesMetadata, materialValue.metallicTextureCoordinatesRotation);
    }
  }
#endif
#ifdef ROUGHNESS_TEXTURE_AVAILABLE
  if (standardUsesRoughnessTexture()) {
    if (standardReusesRoughnessTextureFromBaseColorTexture()) {
      roughnessSample = baseSample;
    } else if (standardReusesRoughnessTextureFromMetallicRoughnessTexture()) {
      roughnessSample = metallicRoughnessSample;
    } else if (standardReusesRoughnessTextureFromMetallicTexture()) {
      roughnessSample = metallicSample;
    } else {
      roughnessSample = surfaceSample(roughnessTexture, roughnessTexture_sampler, input, triplanar, projection, materialValue.roughnessTextureCoordinatesTransform, materialValue.roughnessTextureCoordinatesMetadata, materialValue.roughnessTextureCoordinatesRotation);
    }
  }
#endif
  let alpha = sampleStandardAlpha(input, materialValue, triplanar, projection, baseSample,
    true, metallicRoughnessSample, metallicSample);
#ifdef TWO_SIDED_NORMAL_FLIP_AVAILABLE
  let faceDirection = select(1.0, select(-1.0, 1.0, input.frontFacing), materialValue.twoSidedNormalFlip != 0u);
#else
  let faceDirection = select(-1.0, 1.0, input.frontFacing);
#endif
  var normal = safeNormalizeNormal(input.vertexNormalWS) * faceDirection;
  var usesNormal = false;
#ifdef NORMAL_TEXTURE_AVAILABLE
#ifndef RAY_SURFACE_CONTEXT
  let normalPosDx = dpdx(input.positionWS);
  let normalPosDy = dpdy(input.positionWS);
  let normalUvForGrad = surfaceUv(input, materialValue.normalTextureCoordinatesTransform, materialValue.normalTextureCoordinatesMetadata, materialValue.normalTextureCoordinatesRotation) * materialValue.normalTextureCoordinatesMetadata.zw;
  let normalUvDx = dpdx(normalUvForGrad);
  let normalUvDy = dpdy(normalUvForGrad);
#endif
  if (standardUsesNormalTexture()) {
  let transform = materialValue.normalTextureCoordinatesTransform;
  let metadata = materialValue.normalTextureCoordinatesMetadata;
  let rotation = materialValue.normalTextureCoordinatesRotation;
  if (triplanar) {
    let triplanarNormal = surfaceTriplanarNormal(
      surfaceTriplanarSamples(normalTexture, normalTexture_sampler, projection, transform, metadata, rotation),
      projection, materialValue.normalScale);
    normal = select(triplanarNormal, surfaceObjectNormalToWorld(input, triplanarNormal),
      surfaceTriplanarObjectSpace(materialValue)) * faceDirection;
  } else {
    let normalSample = sampleSurfaceTexture(normalTexture, normalTexture_sampler,
      surfaceUv(input, transform, metadata, rotation) * metadata.zw, surfaceTextureFootprint(input, transform, metadata), input.materialTextureMipBias);
#ifdef OBJECT_SPACE_NORMAL_AVAILABLE
    let objectSpaceNormal = standardUsesObjectSpaceNormal();
#else
    let objectSpaceNormal = false;
#endif
    if (objectSpaceNormal) {
      // Three r184 OBJECTSPACE_NORMALMAP: RGB carries the full object normal.
      let normalOS = vec3<f32>((normalSample.rg * 2.0 - 1.0) * materialValue.normalScale, normalSample.b * 2.0 - 1.0);
      normal = surfaceObjectNormalToWorld(input, normalOS) * faceDirection;
    } else {
      let decodedTn = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(normalSample.rg), materialValue.normalScale);
#ifndef RAY_SURFACE_CONTEXT
      normal = applyTBNOrDerivatives(input.vertexNormalWS, input.tangentWS,
        normalPosDx, normalPosDy, normalUvDx, normalUvDy, decodedTn) * faceDirection;
#else
      normal = applyTBN(input.vertexNormalWS, input.tangentWS, decodedTn) * faceDirection;
#endif
    }
  }
  usesNormal = true;
  }
#endif
// Bump reconstruction uses fragment derivatives. Ray hits use the explicit
// footprint from SurfaceInput for the supported material maps.
#ifndef RAY_SURFACE_CONTEXT
#ifdef BUMP_TEXTURE_AVAILABLE
  if (!usesNormal && standardUsesBumpTexture()) {
    let uv = surfaceUv(input, materialValue.bumpTextureCoordinatesTransform, materialValue.bumpTextureCoordinatesMetadata, materialValue.bumpTextureCoordinatesRotation) * materialValue.bumpTextureCoordinatesMetadata.zw;
    let dx = dpdx(uv);
    let dy = dpdy(uv);
    let gradX = dx * exp2(input.materialTextureMipBias);
    let gradY = dy * exp2(input.materialTextureMipBias);
    let height = textureSampleGrad(bumpTexture, bumpTexture_sampler, uv, gradX, gradY).r;
    let heightX = textureSampleGrad(bumpTexture, bumpTexture_sampler, uv + dx, gradX, gradY).r;
    let heightY = textureSampleGrad(bumpTexture, bumpTexture_sampler, uv + dy, gradX, gradY).r;
    normal = perturbBumpNormal(input.positionWS, normal,
      materialValue.bumpScale * vec2<f32>(heightX - height, heightY - height), faceDirection);
  }
#endif
#endif
  var emissiveSample = vec4<f32>(1.0);
#ifdef EMISSIVE_TEXTURE_AVAILABLE
  if (standardUsesEmissiveTexture()) {
  emissiveSample = surfaceSample(emissiveTexture, emissiveTexture_sampler, input, triplanar, projection, materialValue.emissiveTextureCoordinatesTransform, materialValue.emissiveTextureCoordinatesMetadata, materialValue.emissiveTextureCoordinatesRotation);
  }
#endif
  var occlusionSample = vec4<f32>(1.0);
#ifdef STANDARD_SURFACE_PACKED_ORM
  occlusionSample = metallicRoughnessSample;
#else
#ifdef OCCLUSION_TEXTURE_AVAILABLE
  if (standardUsesOcclusionTexture()) {
    if (standardReusesOcclusionTextureFromMetallicRoughnessTexture()) {
      occlusionSample = metallicRoughnessSample;
    } else {
    occlusionSample = surfaceSample(occlusionTexture, occlusionTexture_sampler, input, triplanar, projection, materialValue.occlusionTextureCoordinatesTransform, materialValue.occlusionTextureCoordinatesMetadata, materialValue.occlusionTextureCoordinatesRotation);
    }
  }
#endif
#endif
  let vertexColor = input.vertexColor;
  let baseColor = materialValue.baseColor.rgb * baseSample.rgb * vertexColor.rgb;
  let metallic = saturate(
#ifdef METALLIC_TEXTURE_AVAILABLE
    materialValue.metallic * surfaceChannel(metallicSample, u32(materialValue.metallicChannel)),
#else
#ifdef METALLIC_ROUGHNESS_TEXTURE_AVAILABLE
    materialValue.metallic * surfaceChannel(metallicSample, u32(materialValue.metallicChannel)),
#else
    materialValue.metallic,
#endif
#endif
  );
  let roughness = clamp(
#ifdef ROUGHNESS_TEXTURE_AVAILABLE
    materialValue.roughness * surfaceChannel(roughnessSample, u32(materialValue.roughnessChannel)),
#else
#ifdef METALLIC_ROUGHNESS_TEXTURE_AVAILABLE
    materialValue.roughness * surfaceChannel(roughnessSample, u32(materialValue.roughnessChannel)),
#else
    materialValue.roughness,
#endif
#endif
    0.04,
    1.0,
  );
  let emissive = materialValue.emissive * materialValue.emissiveIntensity * emissiveSample.rgb;
#ifdef OCCLUSION_TEXTURE_AVAILABLE
  let occlusion = saturate(1.0 + (occlusionSample.r - 1.0) * materialValue.occlusionStrength);
#else
#ifdef STANDARD_SURFACE_PACKED_ORM
  let occlusion = saturate(1.0 + (occlusionSample.r - 1.0) * materialValue.occlusionStrength);
#else
  let occlusion = 1.0;
#endif
#endif
  let coverage = resolveStandardCoverage(
    sampledStandardOpacity(materialValue.baseColor.a, vertexColor.a, baseSample.a, alpha),
    input.positionOS, materialValue);
  return SurfaceData(
    baseColor,
    normal,
    metallic,
    roughness,
    emissive,
    occlusion,
    coverage.opacity,
    coverage.clipThreshold,
    0.0,
#ifdef EYE_SHADING_MODEL
  vec4f(plane, mask),
#endif
#ifdef HAIR_SHADING_MODEL
  vec3f(0.0),
#endif
#ifdef THIN_TRANSLUCENT
    vec4f(1.0),
#endif
#ifdef SUBSURFACE_SHADING_MODEL
    vec4f(1.0),
#endif
  );
}

fn evaluate_surface(input : SurfaceInput) -> SurfaceData {
  return evaluate_standard_surface(input, material);
}

#ifdef STANDARD_STOCK_SURFACE_AVAILABLE
fn evaluate_standard_coverage(input : SurfaceInput, materialValue : MaterialParameters) -> SurfaceData {
  return evaluateStandardCoverageOnly(input, materialValue);
}
#endif
