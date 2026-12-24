#define_import_path forgeax_material::water_surface
#import forgeax_material::single_layer_water_surface_v1::{SingleLayerWaterSurfaceInput, SingleLayerWaterSurfaceData}
#import forgeax_material::water_waves::{waterBodyHeightDepth, waterBodyVelocity, waterMaterialDrawData, waterBodyData, waterMeshWaveBodyIndex, waterMeshTileIsFar, waterWaveDepthAt, evaluateWaterWavesForward, evaluateWaterWaveShading, waterWaveDepthAttenuation, waterRoughnessWithSlopeVariance, waterMeshFarBoundaryWeight}
#import forgeax_pbr::tbn::{decodeTangentSpaceNormalRg}
#import forgeax_material::water_fluid::{waterFluidSample, waterFluidSampleUvWithSampler, waterFluidFoamUv, waterFluidFoamActive, waterFluidSharedFoamActive}
#if WATER_OCEAN_PATCH == true
#import forgeax_material::water_advanced_sampling::{oceanPatchSample, oceanPatchAdvectedSample}
#endif
#if WATER_VISUAL_NORMAL_DETAIL == true
#if WATER_SHADOW_PASS == false
#import forgeax_material::parameters::{material, NormalDetailTex}
#endif
#endif
#if WATER_SHADOW_PASS == false
#if WATER_DYNAMIC_FOAM_AVAILABLE == true
#import forgeax_view::common::{view}
#import forgeax_view::atmosphere::{view_distant_sky_light}
#endif
#endif

fn waterFresnel(normal: vec3<f32>, toCamera: vec3<f32>, exponent: f32) -> f32 {
  return 0.04 + 0.96 * pow(1.0 - saturate(dot(normal, toCamera)), exponent);
}

struct WaterSurfaceWaveSample {
  normal: vec3<f32>, compression: f32, weight: f32, slopeVariance: f32,
};

#if WATER_VISUAL_NORMAL_DETAIL == true
#if WATER_SHADOW_PASS == false
fn waterVisualNormalDetailSample(
  positionXZ: vec2<f32>,
  velocityMPerSec: vec2<f32>,
  surfaceNormalWS: vec3<f32>,
  timeSeconds: f32,
) -> vec4<f32> {
  let size = vec2<i32>(textureDimensions(NormalDetailTex));
  let domainM = max(material.BakedWaterSimSize, 0.000001);
  let velocityWS = vec3<f32>(velocityMPerSec.x, 0.0, velocityMPerSec.y);
  let projectedVelocity = velocityWS - dot(velocityWS, surfaceNormalWS) * surfaceNormalWS;
  let uv = fract((positionXZ - projectedVelocity.xz * material.WPOWaveScale * timeSeconds) / domainM);
  let pixel = uv * vec2<f32>(size) - vec2<f32>(0.5);
  let low = vec2<i32>(floor(pixel));
  let fraction = fract(pixel);
  let a = (low % size + size) % size;
  let b = (a + vec2<i32>(1)) % size;
  let top = mix(
    textureLoad(NormalDetailTex, a, 0),
    textureLoad(NormalDetailTex, vec2<i32>(b.x, a.y), 0),
    fraction.x,
  );
  let bottom = mix(
    textureLoad(NormalDetailTex, vec2<i32>(a.x, b.y), 0),
    textureLoad(NormalDetailTex, b, 0),
    fraction.x,
  );
  return mix(top, bottom, fraction.y);
}
#endif
#endif

#if WATER_DEFAULT_DEFORMATION_AVAILABLE == true
fn waterSurfaceWaveSample(
  input: SingleLayerWaterSurfaceInput, waveWeight: f32,
  pixelDxXZ: vec2<f32>, pixelDyXZ: vec2<f32>,
) -> WaterSurfaceWaveSample {
  if (waterMeshTileIsFar(input.instanceIndex)) { return WaterSurfaceWaveSample(input.geometricNormalWS, 0.0, 0.0, 0.0); }
  let bodyIndex = waterMaterialDrawData.bodyIndex;
  let waveBodyIndex = waterMeshWaveBodyIndex(input.instanceIndex);
  // Gerstner Normal and its depth override exclude WPO; the velocity mask does not.
  let depth = waterWaveDepthAt(bodyIndex, input.originalPositionWS.xz, vec3<f32>(0.0));
  let clock = waterBodyData[waveBodyIndex].timeAndMask;
  let attenuation = waterWaveDepthAttenuation(select(0.0, depth.x, depth.y > 0.5), clock.z);
  let shading = evaluateWaterWaveShading(waveBodyIndex, input.wavePhaseXZ, attenuation, clock.x, pixelDxXZ, pixelDyXZ);
  let boundaryWeight = waterMeshFarBoundaryWeight(input.instanceIndex, bodyIndex, waveBodyIndex, input.originalPositionWS.xz);
  let weight = waveWeight * boundaryWeight;
  return WaterSurfaceWaveSample(mix(vec3<f32>(0.0, 1.0, 0.0), shading.wave.normal, weight),
    shading.wave.compression, weight, shading.slopeVariance * weight * weight);
}
#endif

#if WATER_SHADOW_PASS == false
#if WATER_DYNAMIC_FOAM_AVAILABLE == true
fn waterCrestFoamResponse(compression: f32) -> f32 {
  return saturate((compression - material.surfaceCrestFoamCompressionMinimum)
    / max(material.surfaceCrestFoamCompressionRange, 0.000001));
}

fn waterCrestFoamAtSurface(input: SingleLayerWaterSurfaceInput, wave: WaterSurfaceWaveSample, flow: vec2<f32>) -> f32 {
  var crest = waterCrestFoamResponse(wave.compression);
#if WATER_DEFAULT_DEFORMATION_AVAILABLE == true
  let period = material.surfaceCrestFoamPersistenceSeconds;
  if (period > 0.0 && wave.weight > 0.0 && material.surfaceCrestFoamAmount > 0.0) {
    let waveBody = waterMeshWaveBodyIndex(input.instanceIndex);
    let now = waterBodyData[waveBody].timeAndMask.x;
    let depth = waterWaveDepthAt(waterMaterialDrawData.bodyIndex, input.originalPositionWS.xz, vec3<f32>(0.0));
    let depthM = select(0.0, depth.x, depth.y > 0.5);
    let drift = flow + material.surfaceCrestFoamDriftMPerSec;
    for (var index = 1u; index <= 4u; index += 1u) {
      let age = min(now, period * f32(index) * 0.25);
      let previous = evaluateWaterWavesForward(waveBody, input.wavePhaseXZ - drift * age, depthM, now - age);
      crest = max(crest, waterCrestFoamResponse(previous.compression) * exp(-1.48 * age));
    }
  }
#endif
  return crest * wave.weight * material.surfaceCrestFoamAmount;
}

fn waterFoamCoverageResponse(coverage: f32, position: vec3<f32>) -> vec2<f32> {
  let uv = position.xz / material.foamTilingM;
  let amount = saturate(coverage);
  let opacity = textureSample(waterFoamTexture, waterFoamTexture_sampler, uv).r;
  if (material.foamScatteringFollowsCoverage > 0.5) { return vec2<f32>(amount * opacity); }
  let scattering = textureSampleLevel(waterFoamTexture, waterFoamTexture_sampler, uv, material.foamScatteringMip).r;
  return amount * saturate(vec2<f32>(opacity, scattering));
}

fn waterFoamHeightNormal(bodyIndex: u32, uv: vec2<f32>) -> vec3<f32> {
  let offset = material.foamNormalUvOffset;
  var base = 0.0;
  var x = 0.0;
  var y = 0.0;
#if WATER_FLUID_SIMULATION == true
  if (waterFluidFoamActive(bodyIndex)) {
    base = waterFluidSampleUvWithSampler(bodyIndex, uv, 3u, true, true).r;
    x = waterFluidSampleUvWithSampler(bodyIndex, uv + vec2<f32>(offset, 0.0), 3u, true, true).r;
    y = waterFluidSampleUvWithSampler(bodyIndex, uv + vec2<f32>(0.0, offset), 3u, true, true).r;
  }
#endif
  // NormalFromHeightmap returns this cross product without normalization.
  return vec3<f32>((base - x) * material.foamNormalIntensity, (base - y) * material.foamNormalIntensity, 1.0);
}
#endif
#endif

fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData {
#if WATER_DEFAULT_DEFORMATION_AVAILABLE == true
#if WATER_SHADOW_PASS == false
  // Evaluate derivatives before coverage or per-pixel water branches.
  let pixelDxXZ = dpdx(input.originalPositionWS.xz);
  let pixelDyXZ = dpdy(input.originalPositionWS.xz);
#else
  let pixelDxXZ = vec2<f32>(0.0);
  let pixelDyXZ = vec2<f32>(0.0);
#endif
#endif
  let bodyIndex = waterMaterialDrawData.bodyIndex;
  let heightDepth = waterBodyHeightDepth(bodyIndex, input.positionWS.xz, vec3<f32>(0.0));
  var depthM = heightDepth.y;
  var flowMPerSec = waterBodyVelocity(bodyIndex, input.positionWS.xz,
    input.vertexFlowXZ * material.maximumFlowVelocityMPerSec);
#if WATER_FLUID_SIMULATION == true
  let localFluid = waterFluidSample(bodyIndex, input.positionWS.xz, 0u);
  depthM = max(depthM + localFluid.b, 0.0);
#endif
  let toCamera = normalize(input.viewDirectionWS);
  let originalNormal = normalize(input.originalNormalWS);
  let tangent = normalize(input.tangentWS.xyz - originalNormal * dot(originalNormal, input.tangentWS.xyz));
  let bitangent = cross(originalNormal, tangent) * input.tangentWS.w;
  let tangentToWorld = mat3x3<f32>(tangent, bitangent, originalNormal);
  var physicalWave = WaterSurfaceWaveSample(input.geometricNormalWS, 0.0, 0.0, 0.0);
#if WATER_DEFAULT_DEFORMATION_AVAILABLE == true
#if WATER_ENABLE_WAVES == true
  physicalWave = waterSurfaceWaveSample(input, 1.0, pixelDxXZ, pixelDyXZ);
#else
#if WATER_TRANSITION_AVAILABLE == true
  let waveWeight = 1.0 - saturate(length(flowMPerSec) / material.waveVelocityMaskThresholdMPerSec);
  physicalWave = waterSurfaceWaveSample(input, waveWeight, pixelDxXZ, pixelDyXZ);
#endif
#endif
#endif
  let geometricNormal = physicalWave.normal;
  var slopeVariance = physicalWave.slopeVariance;
  var tangentNormal = transpose(tangentToWorld) * geometricNormal;
#if WATER_OCEAN_PATCH == true
#if WATER_RIVER == true
  let oceanNormal=oceanPatchAdvectedSample(input.positionWS.xz,flowMPerSec,geometricNormal,input.frameTime).xyz;
  let detailWorldNormal=vec3<f32>(oceanNormal.x*material.oceanPatchNormalStrength,oceanNormal.z,oceanNormal.y*material.oceanPatchNormalStrength);
  let detailTangentNormal=transpose(tangentToWorld)*detailWorldNormal;
  tangentNormal=normalize(vec3<f32>(tangentNormal.xy+detailTangentNormal.xy,tangentNormal.z*detailTangentNormal.z));
#else
  let oceanNormal=oceanPatchSample(input.positionWS.xz).xyz;
  let oceanWorldNormal=normalize(vec3<f32>(oceanNormal.x*material.oceanPatchNormalStrength,oceanNormal.z,oceanNormal.y*material.oceanPatchNormalStrength));
  tangentNormal=transpose(tangentToWorld)*oceanWorldNormal;
  slopeVariance = 0.0;
#endif
#endif
#if WATER_USE_NORMAL_TEXTURE == true
  // Multi-scale rotated anti-tiling detail normals (near capillary, mid swell bridge, far macro).
  let farStartM = max(material.normalFarStartM, 0.0001);
  let farRangeM = max(material.normalFarRangeM, 0.0001);
  let farWeight = saturate((input.pixelDepthM - farStartM) / farRangeM);
  let nearFade = 1.0 - saturate(input.pixelDepthM / max(farStartM + farRangeM * 0.5, 0.0001));
  let midFade = smoothstep(farStartM * 0.12, farStartM * 0.9, input.pixelDepthM) *
    (1.0 - smoothstep(farStartM + farRangeM * 0.85, farStartM + farRangeM * 4.2, input.pixelDepthM));
  let time = input.frameTime * material.normalSpeed;
  let rotA = mat2x2<f32>(vec2<f32>(0.80, -0.60), vec2<f32>(0.60, 0.80));
  let rotB = mat2x2<f32>(vec2<f32>(-0.52, -0.854166), vec2<f32>(0.854166, -0.52));
  let rotC = mat2x2<f32>(vec2<f32>(0.913545, 0.406737), vec2<f32>(-0.406737, 0.913545));
  let nearTilingM = max(material.normalTilingM, 0.0001);
  let farTilingM = max(material.distantNormalTilingM, 0.0001);
  let midTilingM = clamp(nearTilingM * 4.7, 18.0, max(48.0, farTilingM * 0.48));
  let nearUv = input.positionWS.xz / nearTilingM;
  let nearFirst = textureSample(waterNormalTexture, waterNormalTexture_sampler, nearUv + vec2<f32>(0.095, 0.062) * time).rg - vec2<f32>(0.5);
  let nearSecond = transpose(rotA) * (textureSample(waterNormalTexture, waterNormalTexture_sampler,
    (rotA * nearUv + vec2<f32>(0.4181, 0.3548)) / 1.618 + vec2<f32>(-0.082, 0.054) * time).rg - vec2<f32>(0.5));
  let nearThird = transpose(rotB) * (textureSample(waterNormalTexture, waterNormalTexture_sampler,
    (rotB * nearUv + vec2<f32>(0.864861, 0.148384)) / 1.236094 + vec2<f32>(-0.058, -0.079) * time).rg - vec2<f32>(0.5));
  let nearSample = (nearFirst + nearSecond + nearThird) / 3.0;
  let warpPhase = input.positionWS.xz * (0.0085 / max(farTilingM / 60.0, 0.5));
  let domainWarp = vec2<f32>(
    sin(warpPhase.x * 1.37 + warpPhase.y * 0.91 + time * 0.07),
    cos(warpPhase.x * 0.79 - warpPhase.y * 1.43 - time * 0.05),
  ) * 0.18;
  let midUv = input.positionWS.xz / midTilingM + domainWarp;
  let midFirst = transpose(rotC) * (textureSample(waterNormalTexture, waterNormalTexture_sampler,
    rotC * midUv + vec2<f32>(0.052, -0.036) * time).rg - vec2<f32>(0.5));
  let midSecond = transpose(rotB) * (textureSample(waterNormalTexture, waterNormalTexture_sampler,
    (rotB * midUv + vec2<f32>(0.293, 0.671)) / 1.414213 + vec2<f32>(-0.041, 0.048) * time).rg - vec2<f32>(0.5));
  let midSample = (midFirst + midSecond) * 0.5;
  let farUv = input.positionWS.xz / farTilingM + domainWarp * 0.85;
  let farFirst = transpose(rotA) * (textureSample(waterNormalTexture, waterNormalTexture_sampler,
    rotA * farUv + vec2<f32>(0.031, 0.022) * time).rg - vec2<f32>(0.5));
  let farSecond = transpose(rotC) * (textureSample(waterNormalTexture, waterNormalTexture_sampler,
    (rotC * farUv + vec2<f32>(0.4181, 0.3548)) / 1.73205 + vec2<f32>(-0.024, 0.019) * time).rg - vec2<f32>(0.5));
  let farSample = (farFirst + farSecond) * 0.5;
  let horizonGrazingMask = smoothstep(0.002, 0.045, max(dot(originalNormal, toCamera), 0.0));
  let midStrength = mix(material.normalStrength, material.distantNormalStrength, 0.45) * 0.72 * horizonGrazingMask;
  let farStrength = mix(material.distantNormalStrength * 0.75, material.distantNormalStrength * 1.15,
    waterFresnel(vec3<f32>(0.0, 1.0, 0.0), toCamera, 5.0)) * horizonGrazingMask;
  let detailOffset = nearSample * (material.normalStrength * nearFade) +
    midSample * (midStrength * midFade) +
    farSample * (farStrength * farWeight);
  tangentNormal = normalize(tangentNormal + vec3<f32>(detailOffset, 0.0));
#endif
#if WATER_RIVER == true
#if WATER_USE_FLOWMAP == true
  let depthResponse = vec2<f32>(1.0) - exp(-material.flowmapDepthDensityPerM *
    vec2<f32>(depthM + material.flowmapDepthBiasM, depthM));
  let flow = flowMPerSec * 100.0 * depthResponse.x * material.flowmapSpeed * material.flowmapFlip.xy * vec2<f32>(-1.0, 1.0);
  let flowWeight = saturate(length(flowMPerSec * depthResponse.y) / material.flowmapDetectionVelocityMPerSec);
  let riverUv = input.positionWS.xz / material.riverNormalTilingM;
  let riverTime = input.frameTime * 0.5;
  let noiseUv = input.positionWS.xz / material.flowmapTimeModulationSizeM + vec2<f32>(0.02 * riverTime);
  let phaseTime = riverTime + textureSampleLevel(waterNoiseTexture, waterNoiseTexture_sampler, noiseUv, -1.0).r * 0.25;
  let phase = fract(phaseTime);
  let phaseWeight = 1.0 - abs(2.0 * phase - 1.0);
  let firstUv = riverUv + flow * phase;
  let secondUv = fract(riverUv + flow * fract(phaseTime - 0.5)) + vec2<f32>(0.5);
  let dx = dpdx(riverUv) * 1024.0;
  let dy = dpdy(riverUv) * 1024.0;
  let mip = 0.5 * log2(max(max(dot(dx, dx), dot(dy, dy)), 1e-16));
  // Decode the sampled RG channels as a tangent-space normal.
  let firstNormal = decodeTangentSpaceNormalRg(textureSampleLevel(waterFlowNormalTexture, waterFlowNormalTexture_sampler, firstUv, mip).rg);
  let secondNormal = decodeTangentSpaceNormalRg(textureSampleLevel(waterFlowNormalTexture, waterFlowNormalTexture_sampler, secondUv, mip).rg);
  let riverNormal = mix(secondNormal, firstNormal, phaseWeight);
  let flattened = mix(riverNormal, vec3<f32>(0.0, 0.0, 1.0), material.normalFlatness);
  tangentNormal = mix(tangentNormal, flattened, flowWeight);
#endif
#endif
#if WATER_FLUID_SIMULATION == true
  tangentNormal += vec3<f32>(localFluid.rg * material.fluidNormalStrength, 0.0);
#endif
#if WATER_VISUAL_NORMAL_DETAIL == true
#if WATER_SHADOW_PASS == false
  let visualSample = waterVisualNormalDetailSample(input.positionWS.xz, flowMPerSec, geometricNormal, input.frameTime);
  let baseWorldNormal = normalize(tangentToWorld * tangentNormal);
  let visualWorldNormal = normalize(visualSample.xyz);
  let composedWorldNormal = normalize(baseWorldNormal + visualWorldNormal - vec3<f32>(0.0, 1.0, 0.0));
  tangentNormal = transpose(tangentToWorld) * composedWorldNormal;
#endif
#endif
  let normal = normalize(tangentToWorld * tangentNormal);
  let rawFacedNormal = select(-normal, normal, input.frontFacing);
  let rawReflY = 2.0 * max(dot(toCamera, rawFacedNormal), 0.0) * rawFacedNormal.y - toCamera.y;
  let minHorizonReflY = 0.002;
  let needsHorizonLift = input.frontFacing && originalNormal.y > 0.5 && toCamera.y >= 0.0 && rawReflY < minHorizonReflY;
  let horizonLift = select(
    0.0,
    saturate((minHorizonReflY - rawReflY) / max(minHorizonReflY + toCamera.y - rawReflY, 0.0001)),
    needsHorizonLift,
  );
  let facedNormal = normalize(mix(rawFacedNormal, originalNormal, horizonLift));
  var roughness = mix(material.roughness, material.fresnelRoughness, waterFresnel(facedNormal, toCamera, 5.0));
  let facing = select(0.0, 1.0, input.frontFacing);
  let normalDotCamera = dot(facedNormal, toCamera);
  let critical = saturate((material.criticalAngleDot - normalDotCamera) / material.criticalAngleWidth);
  let undersideOpacity = mix(critical, 0.0, facing);
  let undersideSpecular = mix(material.specular, 1.0, undersideOpacity);
  let refractionBase = mix(material.refractionPixelNormalStrength, material.distantRefractionPixelNormalStrength,
    saturate(input.pixelDepthM / material.refractionDistanceM));
  let bottomRefraction = mix(1.0, refractionBase, material.refractionBottomAmount);
  let bend = saturate((material.criticalAngleDot - normalDotCamera) / material.criticalAngleBendWidth);
  let refractionCritical = mix(bottomRefraction, material.lipRefraction, 1.0 - bend);
  let undersideRefraction = mix(refractionCritical, refractionBase, facing);
  // Saturation in WaterOpacityMaskFromDepth is in centimeters, before m^-1 coefficients.
  let depthMask = saturate(2.0 * max(saturate((depthM + material.opacityMaskDepthOffsetM) * 100.0),
    saturate(material.simulationWaterDepthM * 100.0)) - 1.0);
  let mask = depthMask * saturate(material.coefficientMask);
  let specular = undersideSpecular * mask;
  let specularF0 = min(0.08 * max(specular, 0.0), 0.99);
  let physicalIor = 2.0 / (1.0 - sqrt(specularF0)) - 1.0;
  let refractionPixelNormalStrength = mix(1.0, undersideRefraction, mask);
  var foamOpacity = 0.0;
  var foamScattering = 0.0;
  var foamEmissive = vec3<f32>(0.0);
#if WATER_SHADOW_PASS == false
#if WATER_DYNAMIC_FOAM_AVAILABLE == true
  let attachedPosition = mix(input.positionWS, input.originalPositionWS, material.foamAttachment);
  var fluidFoamUv = (attachedPosition.xz - material.simulationLocationM.xz) / material.waveCaptureSizeM + vec2<f32>(0.5);
  var localFluidFoam = 0.0;
#if WATER_FLUID_SIMULATION == true
  if (waterFluidFoamActive(bodyIndex)) {
    fluidFoamUv = waterFluidFoamUv(bodyIndex, attachedPosition.xz);
    localFluidFoam = waterFluidSampleUvWithSampler(bodyIndex, fluidFoamUv, 3u, false, true).r;
  }
#endif
  let foamOffset = vec3<f32>(material.foamVelocityMPerSec.x, 0.0, material.foamVelocityMPerSec.y) * input.frameTime;
  // This source follows the submitted original-grid waves through their actual WPO.
  let crestFoam = waterCrestFoamAtSurface(input, physicalWave, flowMPerSec);
  // A sky miss is encoded as far. Independent f32 depth reconstruction must not create a self-hit.
  // The meter floor and relative guard stay below a millimeter over the tested 1-50 m range.
  let depthHit = input.frontFacing && input.sceneDepthWithoutWaterM > input.pixelDepthM + max(0.00001, abs(input.pixelDepthM) * 0.000002) && input.sceneDepthWithoutWaterM < view.temporalProjection.y;
  let clearanceM = input.sceneDepthWithoutWaterM - input.pixelDepthM;
  let depthFoam = select(0.0, (1.0 - smoothstep(0.0, max(material.sceneDepthFoamWidthM, 0.000001), clearanceM)) * material.sceneDepthFoamAmount, depthHit);
  let sharedFoamActive = waterFluidSharedFoamActive(bodyIndex);
  let sharedFoamUv = (input.positionWS.xz - material.simulationLocationM.xz) / material.waveCaptureSizeM + vec2<f32>(0.5);
  let sharedFoamInside = sharedFoamActive && all(sharedFoamUv >= vec2<f32>(0.0)) && all(sharedFoamUv <= vec2<f32>(1.0));
  let sharedFoam = select(0.0, textureSample(surfaceFoamSimulationTexture, surfaceFoamSimulationSampler, sharedFoamUv).r * material.contactFoamAmount, sharedFoamInside);
  let dynamicFoam = saturate(max(max(crestFoam, depthFoam), max(sharedFoam, localFluidFoam)));
  let foamActive = (sharedFoamActive || localFluidFoam > 0.0 || material.surfaceCrestFoamAmount > 0.0 || material.sceneDepthFoamAmount > 0.0) && input.frontFacing;
  let response = select(vec2<f32>(0.0), waterFoamCoverageResponse(dynamicFoam, input.positionWS - foamOffset), foamActive);
  let depthFade = saturate((input.sceneDepthWithoutWaterM - input.pixelDepthM) / material.foamDepthMinimumM);
  let foamMask = saturate(response.x * depthFade);
  foamOpacity = 1.0 - (1.0 - foamOpacity) * (1.0 - saturate(foamMask * material.foamAmount));
  roughness += material.foamRoughness * foamMask;
  var simulationNormal = waterFoamHeightNormal(bodyIndex, fluidFoamUv);
  if (sharedFoamInside && sharedFoam >= localFluidFoam) {
    let base = textureSampleLevel(surfaceFoamSimulationTexture, surfaceFoamHeightSampler, sharedFoamUv, 0.0).r;
    let x = textureSampleLevel(surfaceFoamSimulationTexture, surfaceFoamHeightSampler, sharedFoamUv + vec2<f32>(material.foamNormalUvOffset, 0.0), 0.0).r;
    let y = textureSampleLevel(surfaceFoamSimulationTexture, surfaceFoamHeightSampler, sharedFoamUv + vec2<f32>(0.0, material.foamNormalUvOffset), 0.0).r;
    simulationNormal = vec3<f32>((base - x) * material.foamNormalIntensity, (base - y) * material.foamNormalIntensity, 1.0);
  }
  let foamUv = (input.positionWS.xz - foamOffset.xz) / material.foamTilingM;
  let staticNormal = decodeTangentSpaceNormalRg(textureSample(waterFoamNormalTexture, waterFoamNormalTexture_sampler, foamUv).rg)
    * material.foamNormalMultiplier;
  let baseNormal = normalize(vec3<f32>(tangentNormal.xy, material.foamNormalZ) * select(-1.0, 1.0, input.frontFacing));
  tangentNormal = mix(tangentNormal, baseNormal + vec3<f32>(simulationNormal.xy + staticNormal.xy, 0.0), foamOpacity);
  foamEmissive = material.foamEmissiveColor * foamOpacity * view_distant_sky_light(view);
  let foamScatter = select(response.y, foamOpacity, material.foamScatteringFollowsCoverage > 0.5);
  foamScattering = max(foamScattering, foamScatter);
#endif
#endif
  let absorption = max(material.absorptionPerM, vec3<f32>(0.0)) * facing * mask;
  let scattering = (max(material.scatteringPerM, vec3<f32>(0.0)) + foamScattering * max(material.foamScatteringPerM, vec3<f32>(0.0))) * facing * mask;
  let waterWeight = 1.0 - saturate(foamOpacity);
  let filteredRoughness = waterRoughnessWithSlopeVariance(saturate(roughness), slopeVariance * waterWeight * waterWeight);
  return SingleLayerWaterSurfaceData(facedNormal, filteredRoughness, 1.0, foamOpacity,
    absorption, scattering, physicalIor, material.phaseG, max(material.maximumOpticalDistanceM, 0.0),
    refractionPixelNormalStrength, material.refractionDepthBias, material.colorScaleBehindWater,
    material.waterAlbedo / max(material.causticsMaxIntensity, 0.00001), (undersideOpacity + foamOpacity) * mask, foamEmissive);
}
