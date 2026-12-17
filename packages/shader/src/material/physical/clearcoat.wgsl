#define_import_path forgeax_pbr::clearcoat

// Clearcoat is the terminal physical layer (UE 5.8.1 ClearCoatBxDF).
// Direct lights evaluate GGX + Vis_Kelemen with F0=0.04 and attenuate lower
// layers per light by 1 - clearcoat * F(VoH). IBL and emissive attenuate lower
// layers by the roughness-integrated DFG directional albedo 0.04 * dfg.x + dfg.y.
struct ClearcoatLayer {
  factor : f32,
  roughness : f32,
  alpha : f32,
  normal : vec3<f32>,
};

struct ClearcoatDirect {
  baseScale : f32,
  coatSpecular : f32,
};

fn visKelemen(vDotH : f32) -> f32 {
  return 1.0 / (4.0 * vDotH * vDotH + 1e-5);
}

fn clearcoatFresnelSchlick(vDotH : f32) -> f32 {
  let u = 1.0 - saturate(vDotH);
  let u2 = u * u;
  return 0.04 + 0.96 * u2 * u2 * u;
}

fn clearcoatDggx(nDotH : f32, alpha : f32) -> f32 {
  let a = max(alpha, 0.0004);
  let a2 = a * a;
  let f = (nDotH * a2 - nDotH) * nDotH + 1.0;
  return min(a2 / max(3.14159265 * f * f, 1e-12), 65000.0);
}

fn evaluateClearcoatDirect(
  coat : ClearcoatLayer,
  viewDir : vec3<f32>,
  lightDir : vec3<f32>,
  dEnergy : f32,
) -> ClearcoatDirect {
  let factor = saturate(coat.factor);
  if (factor <= 0.0) {
    return ClearcoatDirect(1.0, 0.0);
  }
  let signedNoL = dot(coat.normal, lightDir);
  let signedNoV = dot(coat.normal, viewDir);
  let vDotL = dot(viewDir, lightDir);
  let invLenH = inverseSqrt(max(2.0 + 2.0 * vDotL, 1e-8));
  let nDotH = saturate((signedNoL + signedNoV) * invLenH);
  let vDotH = saturate(invLenH + invLenH * vDotL);
  let f = clearcoatFresnelSchlick(vDotH);
  let baseScale = 1.0 - factor * f;
  let nDotL = max(signedNoL, 0.0);
  let coatSpecular = select(
    0.0,
    factor * clearcoatDggx(nDotH, coat.alpha) * dEnergy * visKelemen(vDotH) * f * nDotL,
    nDotL > 0.0,
  );
  return ClearcoatDirect(baseScale, coatSpecular);
}

fn evaluateClearcoatDirectFromTerms(
  coat : ClearcoatLayer,
  nDotL : f32,
  nDotH : f32,
  vDotH : f32,
  dEnergy : f32,
) -> ClearcoatDirect {
  let factor = saturate(coat.factor);
  if (factor <= 0.0) {
    return ClearcoatDirect(1.0, 0.0);
  }
  let f = clearcoatFresnelSchlick(vDotH);
  let baseScale = 1.0 - factor * f;
  let coatSpecular = select(
    0.0,
    factor * clearcoatDggx(nDotH, coat.alpha) * dEnergy * visKelemen(vDotH) * f * nDotL,
    nDotL > 0.0,
  );
  return ClearcoatDirect(baseScale, coatSpecular);
}

fn clearcoatIblFresnel(dfg : vec2<f32>, clearcoatFactor : f32) -> f32 {
  let fCoat = clamp(0.04 * dfg.x + dfg.y, 0.0, 1.0);
  return saturate(clearcoatFactor) * fCoat;
}

fn evaluateClearcoatFresnel(viewCosine : f32, clearcoatFactor : f32) -> f32 {
  return saturate(clearcoatFactor) * clearcoatFresnelSchlick(viewCosine);
}

fn evaluateClearcoatLayer(
  baseRadiance : vec3<f32>,
  coatRadiance : vec3<f32>,
  viewCosine : f32,
  clearcoatFactor : f32,
) -> vec3<f32> {
  let fresnel = evaluateClearcoatFresnel(viewCosine, clearcoatFactor);
  let attenuatedBase = baseRadiance * (1.0 - fresnel);
  return attenuatedBase + coatRadiance * saturate(clearcoatFactor);
}

fn evaluateClearcoatIblLayer(
  baseRadiance : vec3<f32>,
  coatRadiance : vec3<f32>,
  dfg : vec2<f32>,
  clearcoatFactor : f32,
) -> vec3<f32> {
  let fresnel = clearcoatIblFresnel(dfg, clearcoatFactor);
  return baseRadiance * (1.0 - fresnel) + coatRadiance * saturate(clearcoatFactor);
}
