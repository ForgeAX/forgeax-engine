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

#ifndef CLOTH_SHADING_MODEL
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
  let visibility = 0.25 / max(nl + nv - nl * nv, 0.0001);
#ifdef CLOTH_SHADING_MODEL
  // UE ClothBxDF blends the base specular and inverse-GGX fuzz by authored coverage.
  let alpha = pow(clamp(sheen.roughness, 0.08, 1.0), 4.0);
  let ratio = alpha / mix(alpha, 1.0, nh * nh);
  let distribution = (1.0 + 4.0 * ratio * ratio) / (3.14159265 * (1.0 + 4.0 * alpha));
  let grazing = saturate(50.0 * sheen.tint.g);
  let fresnel = mix(sheen.tint, vec3<f32>(grazing), pow(1.0 - saturate(vh), 5.0));
  return SheenLighting(diffuse, mix(specular, fresnel * distribution * visibility, sheen.weight));
#else
  // KHR_materials_sheen: additive colored Charlie/Neubelt scattering.
  let r = clamp(sheen.roughness, 0.07, 1.0);
  let invAlpha = 1.0 / (r * r);
  let distribution = (2.0 + invAlpha) * pow(max(1.0 - nh * nh, 0.0078125), 0.5 * invAlpha) / 6.28318531;
  // The directional albedo fit decreases with cosine throughout this roughness range.
  let scale = sheenBaseScale(sheen.tint, sheenAlbedo(min(nv, nl), r));
  return SheenLighting(diffuse * scale, specular * scale + sheen.tint * (distribution * saturate(visibility)));
#endif
}

// Broad environment approximation, driven by the received irradiance.
fn evaluateSheenLayer(base : vec3<f32>, sheen : SheenLayer, nv : f32, irradiance : vec3<f32>) -> vec3<f32> {
#ifdef CLOTH_SHADING_MODEL
  let grazing = pow(1.0 - saturate(nv), 2.0) * (1.0 - 0.5 * clamp(sheen.roughness, 0.04, 1.0));
  return base * (1.0 - 0.5 * sheen.weight * grazing) + irradiance * (sheen.tint * sheen.weight) * grazing;
#else
  let albedo = sheenAlbedo(nv, clamp(sheen.roughness, 0.07, 1.0));
  return base * sheenBaseScale(sheen.tint, albedo) + irradiance * sheen.tint * albedo;
#endif
}
