#define_import_path forgeax_pbr::standard_lighting
#ifdef SHEEN_AVAILABLE
#import forgeax_pbr::sheen::{SheenLayer}
#endif
#ifdef CLEARCOAT_AVAILABLE
#import forgeax_pbr::clearcoat::{ClearcoatLayer}
#endif
#import forgeax_pbr::sky_sh_polynomial::{SkyShPolynomial, evaluateSkyPolynomial}
#import forgeax_pbr::ibl_shared::{inverseRotateEnvironment}
#import forgeax_view::common::{view, lightingChannelsMatch}
#ifdef ANISOTROPY_AVAILABLE
#import forgeax_pbr::anisotropy::{AnisotropicLobe}
#endif
#import forgeax_pbr::gbuffer::{projectDeferredReceiverChannels}
#import forgeax_pbr::brdf::{f_schlick, subsurfaceMaterial, subsurfaceTransmission, DirectLobes, directLobesRadiance, scaleDirectLobes}
#import forgeax_pbr::ibl_shared::{fresnelSchlickRoughness, standardDiffuseWeight}
#import forgeax_pbr::ibl_sampling::{box_project, projectSpecularRadiance, sampleIblRadiance, environmentScatteringFromDfg, environmentDfg, environmentReflectionDirection, environmentAnisotropicReflectionDirection}
#import forgeax_view::atmosphere::{view_apply_direct_solar}
#import forgeax_pbr::lighting_directional::{directionalTransmissionVisibility, evalDirectionalNoShadowLobes, evalDirectionalShadowFactor}
#import forgeax_pbr::lighting_light_function::{evaluatePrimaryLightFunctionAtlas}
#ifdef CLUSTER_FORWARD_AVAILABLE
#import forgeax_standard::cluster::{evaluateStandardClusterLobes}
#endif

#import forgeax_pbr::pmrem::{samplePmrem}

#ifdef TRANSMISSION_AVAILABLE
struct StandardRefraction {
  direction : vec3<f32>,
  lengthSquared : f32,
  energy : vec3<f32>,
}

fn standardRefraction(n : vec3<f32>, v : vec3<f32>, ior : f32,
    dielectricF0 : vec3<f32>, specF90 : f32, roughness : f32, factor : f32, metallic : f32,
#ifdef ENV_BRDF_LUT
    brdfLut : texture_2d<f32>, brdfSampler : sampler,
#endif
) -> StandardRefraction {
  let nLen2 = dot(n, n);
  let nSafe = select(vec3<f32>(0.0, 1.0, 0.0), n * inverseSqrt(nLen2), nLen2 > 1e-12);
  let viewDot = max(dot(nSafe, v), 0.001);
  let eta = 1.0 / max(ior, 1.0);
  let direction = refract(-v, nSafe, eta);
  let lengthSquared = dot(direction, direction);
  let ab = environmentDfg(viewDot, roughness,
#ifdef ENV_BRDF_LUT
    brdfLut, brdfSampler,
#endif
  );
  let effF90 = min(specF90, saturate(50.0 * max(dielectricF0.r, max(dielectricF0.g, dielectricF0.b))));
  let dielectric = environmentScatteringFromDfg(ab, dielectricF0, effF90);
  let fresnel = saturate(dielectric.single + dielectric.multi);
  // Total internal reflection has no transmitted energy.
  let energy = select(vec3<f32>(0.0), factor * (1.0 - metallic) * (vec3<f32>(1.0) - fresnel), lengthSquared > 1e-6);
  return StandardRefraction(direction, lengthSquared, energy);
}

// Transform the world-space ray into the object's metric before applying authored thickness.
fn standardTransmissionThickness(objectToWorld : mat3x3<f32>, refracted : vec3<f32>, thickness : f32, thicknessSample : f32) -> f32 {
  let cofactors = mat3x3<f32>(
    cross(objectToWorld[1], objectToWorld[2]),
    cross(objectToWorld[2], objectToWorld[0]),
    cross(objectToWorld[0], objectToWorld[1]),
  );
  let determinant = dot(objectToWorld[0], cofactors[0]);
  let divisor = select(1.0, determinant, abs(determinant) >= 1e-6);
  let adjugate = transpose(cofactors);
  let rawLocal =
    (adjugate[0] / divisor) * refracted.x +
      (adjugate[1] / divisor) * refracted.y +
      (adjugate[2] / divisor) * refracted.z;
  let refractedLocal = rawLocal * inverseSqrt(max(dot(rawLocal, rawLocal), 1e-12));
  let worldRefractedDirection =
    objectToWorld[0] * refractedLocal.x +
      objectToWorld[1] * refractedLocal.y +
      objectToWorld[2] * refractedLocal.z;
  return max(thickness * length(worldRefractedDirection) * thicknessSample, 0.0);
}

fn standardBeerAttenuation(color : vec3<f32>, distance : f32, worldThickness : f32) -> vec3<f32> {
  let exponent = worldThickness / max(distance, 1e-6);
  return select(vec3<f32>(1.0), pow(max(color, vec3<f32>(1e-6)), vec3<f32>(exponent)), distance > 1e-6 && worldThickness > 0.0);
}

fn sampleStandardTransmissionBackdrop(backdrop : texture_2d<f32>, backdropSampler : sampler,
    screenUv : vec2<f32>, worldPosition : vec3<f32>, worldViewProj : mat4x4<f32>,
    ray : StandardRefraction, worldThickness : f32, roughness : f32, ior : f32, maxLod : f32) -> vec3<f32> {
  let startClip = worldViewProj * vec4<f32>(worldPosition, 1.0);
  let minW = max(startClip.w * 0.25, 1e-4);
  let rawExitClip = worldViewProj * vec4<f32>(
    worldPosition + ray.direction * inverseSqrt(max(ray.lengthSquared, 1e-12)) * worldThickness, 1.0);
  // Clip the refracted segment smoothly against the near plane in 4D clip space
  // so exitClip.w never flips sign or snaps when a thick refractor approaches the camera.
  let wFrac = select(
    1.0,
    saturate((startClip.w - minW) / max(startClip.w - rawExitClip.w, 1e-6)),
    rawExitClip.w < minW,
  );
  let exitClip = mix(startClip, rawExitClip, wFrac);
  let exitUv = exitClip.xy / max(exitClip.w, 1e-6) * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  let rawDelta = select(vec2<f32>(0.0), exitUv - screenUv, ray.lengthSquared > 1e-6 && exitClip.w > 1e-6);
  // Keep interior refraction 100% linear whenever safeScreenUv + rawDelta stays inside
  // [margin, 1 - margin], and asymptotically soft-clamp only the excess into the edge
  // margin so viewport boundaries stay C1-continuous and strictly monotonic with zero seam.
  let safeScreenUv = saturate(screenUv);
  let margin = vec2<f32>(0.08);
  let room = select(safeScreenUv, vec2<f32>(1.0) - safeScreenUv, rawDelta > vec2<f32>(0.0));
  let linearRoom = max(room - margin, vec2<f32>(0.0));
  let softRoom = min(room, margin);
  let absDelta = abs(rawDelta);
  let excess = max(absDelta - linearRoom, vec2<f32>(0.0));
  let softExcess = excess * softRoom * inverseSqrt(max(softRoom * softRoom + excess * excess, vec2<f32>(1e-12)));
  let smoothMag = min(absDelta, linearRoom) + softExcess;
  let smoothDelta = select(-smoothMag, smoothMag, rawDelta >= vec2<f32>(0.0));
  let uv = saturate(safeScreenUv + smoothDelta);
  let iorRoughness = clamp(roughness, 0.0, 1.0) * clamp(ior * 2.0 - 2.0, 0.0, 1.0);
  let lod = clamp(iorRoughness * maxLod, 0.0, maxLod);
  return textureSampleLevel(backdrop, backdropSampler, uv, lod).rgb;
}

fn sampleStandardTransmissionDispersive(
    backdrop : texture_2d<f32>, backdropSampler : sampler,
    screenUv : vec2<f32>, worldPosition : vec3<f32>, worldViewProj : mat4x4<f32>,
    objectToWorld : mat3x3<f32>, n : vec3<f32>, v : vec3<f32>,
    ray : StandardRefraction, thickness : f32, thicknessSample : f32, worldThickness : f32,
    roughness : f32, ior : f32, dispersion : f32, maxLod : f32) -> vec3<f32> {
  if (dispersion <= 1e-4) {
    return sampleStandardTransmissionBackdrop(
      backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
      ray, worldThickness, roughness, ior, maxLod,
    );
  }
  let nLen2 = dot(n, n);
  let nSafe = select(vec3<f32>(0.0, 1.0, 0.0), n * inverseSqrt(nLen2), nLen2 > 1e-12);
  let halfSpread = (ior - 1.0) * 0.025 * dispersion;
  let iorR = max(ior - halfSpread, 1.0);
  let iorB = ior + halfSpread;
  let dirR = refract(-v, nSafe, 1.0 / iorR);
  let dirB = refract(-v, nSafe, 1.0 / iorB);
  let rayR = StandardRefraction(dirR, dot(dirR, dirR), ray.energy);
  let rayB = StandardRefraction(dirB, dot(dirB, dirB), ray.energy);
  let thickR = standardTransmissionThickness(objectToWorld, dirR, thickness, thicknessSample);
  let thickB = standardTransmissionThickness(objectToWorld, dirB, thickness, thicknessSample);
  let sampleR = sampleStandardTransmissionBackdrop(
    backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
    rayR, thickR, roughness, iorR, maxLod,
  ).r;
  let sampleG = sampleStandardTransmissionBackdrop(
    backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
    ray, worldThickness, roughness, ior, maxLod,
  ).g;
  let sampleB = sampleStandardTransmissionBackdrop(
    backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
    rayB, thickB, roughness, iorB, maxLod,
  ).b;
  return vec3<f32>(sampleR, sampleG, sampleB);
}

fn sampleStandardTransmissionDispersiveAttenuated(
    backdrop : texture_2d<f32>, backdropSampler : sampler,
    screenUv : vec2<f32>, worldPosition : vec3<f32>, worldViewProj : mat4x4<f32>,
    objectToWorld : mat3x3<f32>, n : vec3<f32>, v : vec3<f32>,
    ray : StandardRefraction, thickness : f32, thicknessSample : f32, worldThickness : f32,
    roughness : f32, ior : f32, dispersion : f32, maxLod : f32,
    attenuationColor : vec3<f32>, attenuationDistance : f32) -> vec3<f32> {
  if (dispersion <= 1e-4) {
    let bg = sampleStandardTransmissionBackdrop(
      backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
      ray, worldThickness, roughness, ior, maxLod,
    );
    return bg * standardBeerAttenuation(attenuationColor, attenuationDistance, worldThickness);
  }
  let nLen2 = dot(n, n);
  let nSafe = select(vec3<f32>(0.0, 1.0, 0.0), n * inverseSqrt(nLen2), nLen2 > 1e-12);
  let halfSpread = (ior - 1.0) * 0.025 * dispersion;
  let iorR = max(ior - halfSpread, 1.0);
  let iorB = ior + halfSpread;
  let dirR = refract(-v, nSafe, 1.0 / iorR);
  let dirB = refract(-v, nSafe, 1.0 / iorB);
  let rayR = StandardRefraction(dirR, dot(dirR, dirR), ray.energy);
  let rayB = StandardRefraction(dirB, dot(dirB, dirB), ray.energy);
  let thickR = standardTransmissionThickness(objectToWorld, dirR, thickness, thicknessSample);
  let thickB = standardTransmissionThickness(objectToWorld, dirB, thickness, thicknessSample);
  let beerR = standardBeerAttenuation(attenuationColor, attenuationDistance, thickR).r;
  let beerG = standardBeerAttenuation(attenuationColor, attenuationDistance, worldThickness).g;
  let beerB = standardBeerAttenuation(attenuationColor, attenuationDistance, thickB).b;
  let sampleR = sampleStandardTransmissionBackdrop(
    backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
    rayR, thickR, roughness, iorR, maxLod,
  ).r * beerR;
  let sampleG = sampleStandardTransmissionBackdrop(
    backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
    ray, worldThickness, roughness, ior, maxLod,
  ).g * beerG;
  let sampleB = sampleStandardTransmissionBackdrop(
    backdrop, backdropSampler, screenUv, worldPosition, worldViewProj,
    rayB, thickB, roughness, iorB, maxLod,
  ).b * beerB;
  return vec3<f32>(sampleR, sampleG, sampleB);
}
#endif

struct SkylightUniforms {
  intensity : f32,
  // Scalar tint lanes preserve the host uniform offsets.
  colorR : f32,
  colorG : f32,
  colorB : f32,
  rotation : vec4<f32>,
  // xyz: global diffuse scale; w: deferred reflection environment index.
  diffuseScale : vec4<f32>,
  diffuseRotation : vec4<f32>,
  ambientIrradiance : vec4<f32>,
  // xyz: downward diffuse scale (groundColor * intensity); w > 0.5 enables the hemisphere.
  ground : vec4<f32>,
};

// Hemisphere ambient (Three.js HemisphereLight): lerp the downward ground scale
// to the sky scale by world normal.y. Disabled, the sky scale is uniform.
fn skylightHemisphereScale(sky : SkylightUniforms, skyScale : vec3<f32>, normal : vec3<f32>) -> vec3<f32> {
  return select(skyScale, mix(sky.ground.xyz, skyScale, normal.y * 0.5 + 0.5), sky.ground.w > 0.5);
}

fn sampleSkylightDiffuse(
  sky : SkylightUniforms, normal : vec3<f32>,
  skySh : SkyShPolynomial,
) -> vec3<f32> {
  let probe = sky.intensity < 0.0;
  let rotation = select(sky.rotation, sky.diffuseRotation, probe);
  let tint = vec3<f32>(sky.colorR, sky.colorG, sky.colorB);
  let scale = select(tint * sky.intensity, sky.diffuseScale.xyz, probe);
  return evaluateSkyPolynomial(skySh, inverseRotateEnvironment(normal, rotation))
    * skylightHemisphereScale(sky, scale, normal);
}

// The host binds one reflection environment per receiver. A negative intensity
// identifies a local capture with optional box projection, using the packed
// center and extents instead of the fallback environment tint and rotation.
fn sampleStandardReflectionRadiance(
  sky : SkylightUniforms, worldPosition : vec3<f32>, reflectionDirection : vec3<f32>, roughness : f32,
  prefilterMap : texture_2d<f32>, prefilterSampler : sampler,
) -> vec3<f32> {
  if (view.fogSky.w >= 1048576.0) { return vec3<f32>(0.0); }
  let tint = vec3<f32>(sky.colorR, sky.colorG, sky.colorB);
  if (sky.intensity < 0.0) {
    var direction = reflectionDirection;
    if (sky.rotation.w > 0.5) {
      direction = box_project(worldPosition, direction, tint, sky.rotation.xyz);
    }
    return samplePmrem(prefilterMap, prefilterSampler, direction, roughness) * (-sky.intensity - 1.0);
  }
  return sampleIblRadiance(reflectionDirection, roughness, sky.rotation, prefilterMap, prefilterSampler)
    * tint * sky.intensity;
}

fn evaluateStandardClearcoatReflection(
  sky : SkylightUniforms, position : vec3<f32>, normal : vec3<f32>, direction : vec3<f32>, roughness : f32,
  prefilterMap : texture_2d<f32>, prefilterSampler : sampler,
#ifdef ENV_BRDF_LUT
  brdfLut : texture_2d<f32>, brdfSampler : sampler,
#endif
) -> vec3<f32> {
  let reflection = environmentReflectionDirection(normal, direction, roughness);
  let radiance = sampleStandardReflectionRadiance(sky, position, reflection, roughness,
    prefilterMap, prefilterSampler);
  return projectSpecularRadiance(radiance, normal, direction, roughness, vec3<f32>(0.04),
#ifdef ENV_BRDF_LUT
    brdfLut, brdfSampler,
#endif
  );
}

struct StandardEnvironment {
  diffuse : vec3<f32>,
  specular : vec3<f32>,
  diffuseWeight : vec3<f32>,
  lowFrequency : vec3<f32>,
  // RGB: directional single scattering; A: energy available to multiple scattering.
  response : vec4<f32>,
};

struct StandardDiffuseIrradiance {
  front : vec3<f32>,
  back : vec3<f32>,
};

fn sampleStandardDiffuseIrradiance(
  sky : SkylightUniforms, normal : vec3<f32>, transmission : vec3<f32>,
  skySh : SkyShPolynomial,
) -> StandardDiffuseIrradiance {
  let front = sampleSkylightDiffuse(sky, normal, skySh);
  var back = vec3<f32>(0.0);
  if (any(transmission > vec3<f32>(0.0))) {
    back = sampleSkylightDiffuse(sky, -normal, skySh);
  }
  return StandardDiffuseIrradiance(front, back);
}

fn evaluateStandardEnvironment(
  worldPosition : vec3<f32>, normal : vec3<f32>, direction : vec3<f32>, reflectionNormal : vec3<f32>,
  albedo : vec3<f32>, transmission : vec3<f32>, metallic : f32, roughness : f32, f0 : vec3<f32>, dielectricSpecular : vec4<f32>, metallicF0 : vec3<f32>,
  sky : SkylightUniforms,
  ambientIrradiance : vec3<f32>, irradiance : StandardDiffuseIrradiance,
  prefilterMap : texture_2d<f32>, prefilterSampler : sampler,
#ifdef ANISOTROPY_AVAILABLE
  isAnisotropic : bool,
#endif
#ifdef ENV_BRDF_LUT
  brdfLut : texture_2d<f32>, irradianceSampler : sampler,
#endif
) -> StandardEnvironment {
#ifdef ANISOTROPY_AVAILABLE
  let reflectionDirection = select(
    environmentReflectionDirection(reflectionNormal, direction, roughness),
    environmentAnisotropicReflectionDirection(reflectionNormal, direction, roughness),
    isAnisotropic,
  );
#else
  let reflectionDirection = environmentReflectionDirection(reflectionNormal, direction, roughness);
#endif
  let specular = sampleStandardReflectionRadiance(sky, worldPosition, reflectionDirection, roughness,
    prefilterMap, prefilterSampler);
  return evaluateStandardEnvironmentFromRadiance(normal, direction, albedo, transmission, metallic, roughness,
    f0, dielectricSpecular, metallicF0, ambientIrradiance, irradiance, specular,
#ifdef ENV_BRDF_LUT
    brdfLut, irradianceSampler,
#endif
  );
}

fn evaluateStandardEnvironmentFromRadiance(
  normal : vec3<f32>, direction : vec3<f32>,
  albedo : vec3<f32>, transmission : vec3<f32>, metallic : f32, roughness : f32, f0 : vec3<f32>,
  dielectricSpecular : vec4<f32>, metallicF0 : vec3<f32>,
  ambientIrradiance : vec3<f32>, irradiance : StandardDiffuseIrradiance,
  specular : vec3<f32>,
#ifdef ENV_BRDF_LUT
  brdfLut : texture_2d<f32>, irradianceSampler : sampler,
#endif
) -> StandardEnvironment {
  let fresnel = fresnelSchlickRoughness(max(dot(normal, direction), 0.0), f0, roughness);
  let ab = environmentDfg(max(dot(normal, direction), 0.001), roughness,
#ifdef ENV_BRDF_LUT
    brdfLut, irradianceSampler,
#endif
  );
  // Fdez-Aguera is nonlinear in F0. Evaluate each material constituent before
  // mixing; pure metals always have F90 = 1.0, while dielectrics carry specularWeight.
  let dielectric = environmentScatteringFromDfg(ab, dielectricSpecular.rgb, dielectricSpecular.a);
  let metal = environmentScatteringFromDfg(ab, metallicF0, 1.0);
  let single = mix(dielectric.single, metal.single, metallic);
  let multi = mix(dielectric.multi, metal.multi, metallic);
  let kD = max(vec3<f32>(0.0), vec3<f32>(1.0) - dielectric.single - dielectric.multi) * (1.0 - metallic);
  // Broad multiple scattering follows the same low-frequency irradiance as
  // diffuse and remains independent of the directional reflection signal.
  // Keep subsurface IBL energy-conserving (bounded <= 1 in a white furnace and
  // reducing smoothly to base albedo as opacity -> 1).
  let sssSkyScatter = (vec3<f32>(1.0) - albedo) * subsurfaceMaterial.color * (0.5 * (1.0 - subsurfaceMaterial.opacity));
  let skyAlbedo = select(albedo + sssSkyScatter, albedo, subsurfaceMaterial.preintegrated);
  let diffuseWeight = kD * skyAlbedo + select(multi, vec3<f32>(0.0), view.fogSky.w >= 2097152.0);
  let lowFrequency = diffuseWeight * irradiance.front;
  var diffuse = lowFrequency;
  diffuse += ambientIrradiance * skyAlbedo * (1.0 - metallic) * 0.3183098861837907;
  // Transmission albedo already carries (1 - metallic).
  diffuse += (vec3<f32>(1.0) - fresnel) * irradiance.back * transmission;
  return StandardEnvironment(diffuse, specular * single, diffuseWeight, lowFrequency,
    vec4<f32>(single, dielectric.missingEnergy));
}

struct StandardDirect {
  radiance : vec3<f32>,
  // The reflected-diffuse part of `radiance`: what a Surface's `finish_surface`
  // receives as direct diffuse, and what Deferred SSS reads.
  diffuse : vec3<f32>,
};

// Direct lighting evaluates each light once and accumulates its components.
// Forward consumes their sum; Deferred SSS also consumes reflected diffuse.
// Only material entry points that consume ordinary Subsurface import a raw shadow map.
fn prepareSubsurfaceSolar(worldPosition: vec3f, viewZ: f32, layerBase: u32, receiveShadows: bool) {
  if (subsurfaceMaterial.enabled && !subsurfaceMaterial.preintegrated && receiveShadows) {
    subsurfaceMaterial.solarOptical = directionalTransmissionVisibility(worldPosition, -viewZ,
      layerBase, subsurfaceMaterial.opacity);
  }
}

fn evaluateStandardDirectLobes(
  worldPosition : vec3<f32>, ndc : vec3<f32>, viewZ : f32, pixel : vec2<f32>,
  normal : vec3<f32>, direction : vec3<f32>, albedo : vec3<f32>,
  transmission : vec3<f32>, metallic : f32, alpha : f32, f0 : vec3<f32>, shadow : f32,
  receiveShadows : bool, receiverChannels : u32,
  sunChannels : u32, projectedChannels : bool,
  useDirectDfgLut: bool,
#ifdef ANISOTROPY_AVAILABLE
  anisotropic : AnisotropicLobe,
#endif
#ifdef SHEEN_AVAILABLE
  sheen : SheenLayer,
#endif
#ifdef CLEARCOAT_AVAILABLE
  clearcoat : ClearcoatLayer,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  var direct = DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
  if (lightingChannelsMatch(sunChannels, receiverChannels)) {
    let solar = evalDirectionalNoShadowLobes(normal, direction, albedo, metallic, alpha, f0, transmission,
    useDirectDfgLut,
#ifdef ANISOTROPY_AVAILABLE
    anisotropic,
#endif
#ifdef SHEEN_AVAILABLE
    sheen,
#endif
#ifdef CLEARCOAT_AVAILABLE
    clearcoat,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
    let sunLightFunction = evaluatePrimaryLightFunctionAtlas(worldPosition);
    let solarFactor = view_apply_direct_solar(view, vec3<f32>(shadow), worldPosition) * sunLightFunction;
    direct = scaleDirectLobes(solar, solarFactor);
    if (subsurfaceMaterial.enabled) {
      let l = normalize(-view.lightDir);
      let optical = subsurfaceMaterial.solarOptical;
      let visibility = select(mix(1.0, optical, 1.0 - view.splitPlanes[1].w), shadow, subsurfaceMaterial.preintegrated);
      let flux = subsurfaceTransmission(dot(normal, l), dot(direction, l), optical) * view.lightColor;
      direct.radiance += flux * view_apply_direct_solar(view, vec3f(visibility), worldPosition) * sunLightFunction;
    }
  }
#ifdef CLUSTER_FORWARD_AVAILABLE
  let local = evaluateStandardClusterLobes(ndc, pixel, viewZ, worldPosition, normal, direction,
    albedo, metallic, alpha, f0, transmission, false, receiveShadows, receiverChannels, projectedChannels,
    useDirectDfgLut,
#ifdef ANISOTROPY_AVAILABLE
    anisotropic,
#endif
#ifdef SHEEN_AVAILABLE
    sheen,
#endif
#ifdef CLEARCOAT_AVAILABLE
    clearcoat,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
  direct.radiance += local.radiance;
  direct.diffuse += local.diffuse;
  direct.specular += local.specular;
#endif
  return direct;
}

fn evaluateStandardDirect(
  worldPosition : vec3<f32>, ndc : vec3<f32>, viewZ : f32, pixel : vec2<f32>,
  normal : vec3<f32>, direction : vec3<f32>, albedo : vec3<f32>,
  transmission : vec3<f32>, metallic : f32, alpha : f32, f0 : vec3<f32>, shadow : f32,
  receiveShadows : bool, receiverChannels : u32,
  useDirectDfgLut: bool,
#ifdef ANISOTROPY_AVAILABLE
  anisotropic : AnisotropicLobe,
#endif
#ifdef SHEEN_AVAILABLE
  sheen : SheenLayer,
#endif
#ifdef CLEARCOAT_AVAILABLE
  clearcoat : ClearcoatLayer,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> StandardDirect {
  let lobes = evaluateStandardDirectLobes(worldPosition, ndc, viewZ, pixel, normal, direction, albedo, transmission, metallic, alpha, f0, shadow, receiveShadows, receiverChannels, view.lightingChannels, false, useDirectDfgLut,
#ifdef ANISOTROPY_AVAILABLE
    anisotropic,
#endif
#ifdef SHEEN_AVAILABLE
    sheen,
#endif
#ifdef CLEARCOAT_AVAILABLE
    clearcoat,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
);
  return StandardDirect(directLobesRadiance(lobes), lobes.diffuse);
}

// Deferred variant: `splitDiffuse` is a per-pixel G-buffer fact there.
fn evaluateStandardDirectSplit(
  worldPosition : vec3<f32>, ndc : vec3<f32>, viewZ : f32, pixel : vec2<f32>,
  normal : vec3<f32>, direction : vec3<f32>, albedo : vec3<f32>,
  transmission : vec3<f32>, metallic : f32, alpha : f32, f0 : vec3<f32>, shadow : f32,
  receiveShadows : bool, receiverChannels : u32, splitDiffuse : bool,
  channelProjection : u32, channelsAlreadyPacked : bool,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> StandardDirect {
  let projectedChannels = channelProjection != 0u;
  let packedChannels = select(receiverChannels, projectDeferredReceiverChannels(receiverChannels, channelProjection), projectedChannels && !channelsAlreadyPacked);
  let sunChannels = select(view.lightingChannels, (channelProjection >> 17u) & 7u, projectedChannels);
  let lobes = evaluateStandardDirectLobes(worldPosition, ndc, viewZ, pixel, normal, direction, albedo, transmission, metallic, alpha, f0, shadow, receiveShadows, packedChannels, sunChannels, projectedChannels, useDirectDfgLut,
#ifdef ANISOTROPY_AVAILABLE
    AnisotropicLobe(),
#endif
#ifdef SHEEN_AVAILABLE
    SheenLayer(),
#endif
#ifdef CLEARCOAT_AVAILABLE
    ClearcoatLayer(),
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
);
  return StandardDirect(select(directLobesRadiance(lobes), lobes.specular, splitDiffuse),
    select(vec3<f32>(0.0), lobes.diffuse, splitDiffuse));
}
