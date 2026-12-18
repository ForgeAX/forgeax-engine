#define_import_path forgeax_pbr::sheen

struct SheenLayer {
  tint : vec3<f32>,
  roughness : f32,
#ifdef CLOTH_SHADING_MODEL
  weight : f32,
#endif
};

struct SheenLighting {
  diffuse : vec3<f32>,
  specular : vec3<f32>,
};

#ifdef CLOTH_SHADING_MODEL
// UE 5.8.1 ShadingEnergyConservation.ush:126-131 analytical Cloth directional albedo fit.
fn clothDirectionalAlbedo(roughness : f32, nDotV : f32) -> f32 {
  let r = clamp(roughness, 0.08, 1.0);
  let c = clamp(nDotV, 0.0, 1.0);
  let denom = (-0.227114 + r) * (-0.968835 + r) * ((5.38869 - 20.2835 * c) * r) - (-1.18761 - ((2.58744 - c) * c));
  return clamp(0.526422 / denom + 0.0615456, 0.0, 1.0);
}
#else
// Directional albedo fit used by Three.js MeshPhysicalMaterial for its Charlie lobe.
fn sheenAlbedo(cosine : f32, roughness : f32) -> f32 {
  let r2 = roughness * roughness;
  let inv = 1.0 / (roughness + 0.1);
  let a = -1.9362 + 1.0678 * roughness + 0.4573 * r2 - 0.8469 * inv;
  let b = -0.6014 + 0.5538 * roughness - 0.4670 * r2 - 0.1255 * inv;
  return saturate(exp(a * saturate(cosine) + b));
}
fn sheenBaseScale(tint : vec3<f32>, albedo : f32) -> f32 {
  return 1.0 - max(tint.r, max(tint.g, tint.b)) * albedo;
}
#endif

fn evaluateDirectSheen(diffuse : vec3<f32>, specular : vec3<f32>, sheen : SheenLayer,
    nv : f32, nl : f32, nh : f32, vh : f32) -> SheenLighting {
  let visibility = 1.0 / max(4.0 * (nl + nv - nl * nv), 0.001);
#ifdef CLOTH_SHADING_MODEL
  // UE ClothBxDF blends the base specular and inverse-GGX fuzz by authored coverage,
  // and attenuates diffuse by the cloth directional albedo for energy conservation.
  let r = clamp(sheen.roughness, 0.08, 1.0);
  let alpha = pow(r, 4.0);
  let ratio = alpha / mix(alpha, 1.0, nh * nh);
  let distribution = (1.0 + 4.0 * ratio * ratio) / (3.14159265 * (1.0 + 4.0 * alpha));
  let grazing = saturate(50.0 * max(sheen.tint.r, max(sheen.tint.g, sheen.tint.b)));
  let fresnel = mix(sheen.tint, vec3<f32>(grazing), pow(1.0 - saturate(vh), 5.0));
  let diffusePreservation = mix(1.0, 1.0 - clothDirectionalAlbedo(r, nv), sheen.weight);
  return SheenLighting(
    diffuse * diffusePreservation,
    mix(specular, fresnel * distribution * visibility, sheen.weight),
  );
#else
  // KHR_materials_sheen: additive colored Charlie/Neubelt scattering.
  let r = clamp(sheen.roughness, 0.07, 1.0);
  let invAlpha = 1.0 / (r * r);
  let distribution = (2.0 + invAlpha) * pow(max(1.0 - nh * nh, 0.0078125), 0.5 * invAlpha) / 6.28318531;
  // The directional albedo fit decreases with cosine throughout this roughness range.
  let scale = sheenBaseScale(sheen.tint, sheenAlbedo(min(nv, nl), r));
  return SheenLighting(diffuse * scale, specular * scale + sheen.tint * (distribution * visibility));
#endif
}

// Environment approximation driven by received irradiance; Cloth attenuates GGX
// specular by coverage and preserves diffuse energy using the UE Cloth albedo fit.
fn evaluateSheenLayer(envDiffuse : vec3<f32>, envSpecular : vec3<f32>, sheen : SheenLayer, nv : f32, irradiance : vec3<f32>) -> vec3<f32> {
#ifdef CLOTH_SHADING_MODEL
  let clothAlbedo = clothDirectionalAlbedo(sheen.roughness, nv);
  let diffusePreservation = mix(1.0, 1.0 - clothAlbedo, sheen.weight);
  return envDiffuse * diffusePreservation
    + envSpecular * (1.0 - sheen.weight)
    + irradiance * (sheen.tint * clothAlbedo * sheen.weight);
#else
  let albedo = sheenAlbedo(nv, clamp(sheen.roughness, 0.07, 1.0));
  return (envDiffuse + envSpecular) * sheenBaseScale(sheen.tint, albedo) + irradiance * sheen.tint * albedo;
#endif
}
