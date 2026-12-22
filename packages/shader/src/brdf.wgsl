#define_import_path forgeax_pbr::brdf
#ifdef SHEEN_AVAILABLE
#import forgeax_pbr::sheen::{SheenLayer}
#endif
#ifdef ANISOTROPY_AVAILABLE
#import forgeax_pbr::anisotropy::{AnisotropicLobe, anisotropicDVisibility}
#endif
#ifdef CLEARCOAT_AVAILABLE
#import forgeax_pbr::clearcoat::{ClearcoatLayer}
#endif

// @forgeax/engine-shader - brdf.wgsl (M5 T-18 feat-20260512-naga-oil-composition-hmr).
//
// Cook-Torrance BRDF helpers (D_GGX + V_SmithCorrelated + F_Schlick)
// extracted from pbr.wgsl via naga_oil #define_import_path / #import
// (D-04 moduleId convention). Pure helpers, no bindings or host state -
// safe to reuse from any material shader that needs microfacet specular.

// N.H and V.H from dot products, the way Unreal builds its BxDF context:
// UE 5.8.1 BRDF.ush:24-31 (Init). With |V+L|^2 = 2 + 2 V.L the half vector never
// needs to be materialised: InvLenH = rsqrt(2 + 2 V.L), N.H = (N.L + N.V) *
// InvLenH and V.H = InvLenH + InvLenH * V.L. Inputs are the signed cosines (N.L
// and N.V unclamped). The 1e-8 floor keeps V = -L finite where Unreal divides by
// zero; it equals the old `max(dot(h, h), 1e-8)` bound on the unnormalised half
// vector. Returns (N.H, V.H), both saturated as in Unreal.
fn halfVectorTerms(nDotL : f32, nDotV : f32, vDotL : f32) -> vec2<f32> {
  let invLenH = inverseSqrt(max(2.0 + 2.0 * vDotL, 1e-8));
  return vec2<f32>(saturate((nDotL + nDotV) * invLenH), saturate(invLenH + invLenH * vDotL));
}

// Direct-lighting roughness floor. Unreal sets View.MinRoughness =
// clamp(r.MinRoughnessOverride, 0.02, 1) (SceneView.cpp:2921) and applies it to
// the roughness of every direct light before the BRDF is evaluated
// (CapsuleLightIntegrate.ush:110, MegaLightsMaterial.ush:140, Substrate.ush:3418),
// never to the environment lobe. The engine has no per-view override, so the
// default 0.02 is a constant. Callers hold alpha = roughness^2, hence the
// squared bound. Without it a roughness-0 receiver puts D(N.H = 1) = 1 / (pi *
// alpha^2) on a single texel, which a sub-pixel normal ripple turns into a glint.
const DIRECT_MIN_ROUGHNESS : f32 = 0.02;
fn directLightingAlpha(alpha : f32) -> f32 {
  return max(alpha, DIRECT_MIN_ROUGHNESS * DIRECT_MIN_ROUGHNESS);
}

fn d_ggx(nDotH : f32, a : f32) -> f32 {
  let a2 = a * a;
  let f = (nDotH * a2 - nDotH) * nDotH + 1.0;
  return min(a2 / max(3.14159265 * f * f, 1e-12), 65000.0);
}

// Unreal TwoSidedBxDF uses signed incidence for wrap and V.L for its backscatter peak.
fn thinSurfaceTransmission(signedNDotL : f32, viewDotLight : f32) -> f32 {
#ifdef TWO_SIDED_FOLIAGE
  let wrap = saturate((0.5 - signedNDotL) / 2.25);
  return wrap * d_ggx(saturate(-viewDotLight), 0.6);
#else
  return max(-signedNDotL, 0.0) / 3.14159265;
#endif
}

fn v_smith(nDotV : f32, nDotL : f32, a : f32) -> f32 {
  let a2 = a * a;
  let gv = nDotL * sqrt(nDotV * nDotV * (1.0 - a2) + a2);
  let gl = nDotV * sqrt(nDotL * nDotL * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}

// Grazing reflectance derived from F0 (Unreal's specular occlusion). No real
// material has F0 below 2%, so a smaller value means authored "no specular":
// the grazing lobe fades with it and `specular: 0` becomes pure Lambert.
// F0 >= 0.02 keeps F90 = 1, so physically based inputs are unchanged, and
// deferred lighting derives it from the stored F0 without a new channel.
fn specularF90(f0 : vec3<f32>) -> f32 {
  return saturate(50.0 * max(f0.r, max(f0.g, f0.b)));
}

fn f_schlick(vDotH : f32, f0 : vec3<f32>) -> vec3<f32> {
  let u = 1.0 - saturate(vDotH);
  let u2 = u * u;
  let fresnel = u2 * u2 * u;
  return f0 + (vec3<f32>(specularF90(f0)) - f0) * fresnel;
}

// Dual-scale rational + Bernstein fit (g = a/(a+v), h = r/(r+sqrt(v))) to the
// Smith Height-Correlated GGX split-sum BRDF integral across [0, 1]^2
// (held-out RMS ~0.0038 vs Monte Carlo GGX; exact Fresnel at r=0 and white-furnace
// conservation). The Bernstein partition-of-unity basis with exact dyadic f32
// coefficients (multiples of 1/4096) keeps ess_loss free of catastrophic
// cancellation so Turquin 1/Ess - 1 stays accurate in f32 across all GPUs.
// Inputs use perceptual roughness. F90 and multiple-scatter remain caller-owned.
// The direct lobe consumes only energy. The full fit also uses the basis for Fresnel bias.
struct DirectDfgTerms {
  energy: f32,
  r: f32,
  v: f32,
  sv: f32,
  g: f32,
  h: f32,
};

fn directDfgTerms(roughness: f32, nDotV: f32) -> DirectDfgTerms {
  let r = saturate(roughness);
  let v = saturate(nDotV);
  let a = r * r;
  let sv = sqrt(v);
  let g = a / max(a + v, 1e-5);
  let h = r / max(r + sv, 1e-5);
  let omr = 1.0 - r;
  let omr2 = omr * omr;
  let oms = 1.0 - sv;
  let oms2 = oms * oms;
  let br = vec4<f32>(4.0 * r * omr2 * omr, 6.0 * a * omr2, 4.0 * a * r * omr, a * a);
  let bs = vec4<f32>(oms2 * oms, 3.0 * sv * oms2, 3.0 * v * oms, v * sv);
  let ess_loss =
    br.x * dot(bs, vec4<f32>(0.0556640625, -0.106201171875, -0.041259765625, 0.1103515625)) +
    br.y * dot(bs, vec4<f32>(-0.068359375, 0.1943359375, -0.07373046875, -0.340576171875)) +
    br.z * dot(bs, vec4<f32>(0.036376953125, 0.011962890625, 0.34619140625, 0.391845703125)) +
    br.w * dot(bs, vec4<f32>(-0.018310546875, 0.3056640625, 0.4658203125, 0.60791015625)) +
    dot(
      vec4<f32>(g * (1.0 - g), h * (1.0 - h), g * omr, h * omr),
      vec4<f32>(0.611572265625, -0.27978515625, -0.08154296875, 0.1259765625),
    );
  return DirectDfgTerms(saturate(1.0 - ess_loss), r, v, sv, g, h);
}

fn approximateDirectDfg(roughness: f32, nDotV: f32) -> vec2<f32> {
  return dfgFromTerms(directDfgTerms(roughness, nDotV));
}

fn dfgFromTerms(terms: DirectDfgTerms) -> vec2<f32> {
  let energy = terms.energy;
  let r = terms.r;
  let v = terms.v;
  let sv = terms.sv;
  let g = terms.g;
  let h = terms.h;
  let a = r * r;
  let h2 = h * h;
  let u = 1.0 - v;
  let u2 = u * u;
  let f5 = u2 * u2 * u;
  let bias_delta =
    u * (
      r * (5.422661 - 8.505972 * sv + 3.180477 * v) +
      a * (3.077133 - 3.356553 * r + 0.563756 * a + 4.118037 * sv - 1.485924 * v) +
      g * (-0.625405 + 0.611493 * g - 2.779054 * r + 1.770059 * a) +
      h * (-0.840801 + 2.454665 * h - 0.903527 * h2 - 4.303969 * r - 0.457661 * a)
    ) +
    f5 * (-2.773794 * r + 1.604709 * a + 0.694344 * h - 0.865551 * h2 - 0.253131 * g);
  let bias = clamp(f5 + bias_delta, 0.0, energy);
  return vec2<f32>(energy - bias, bias);
}

// The optional texture contains the original Three r184 RG16F scale/bias
// values. The resource owner supplies linear, clamp-to-edge sampling.
fn sampleDirectDfg(roughness: f32, nDotV: f32, useLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec2<f32> {
#ifdef DIRECT_DFG_LUT_AVAILABLE
  if (useLut) {
    return textureSampleLevel(directDfgLut, directDfgSampler,
      saturate(vec2<f32>(roughness, nDotV)), 0.0).rg;
  }
#endif
  return approximateDirectDfg(roughness, nDotV);
}

// UE 5.8.1 / Turquin 2019 O(1) direct-light GGX multiple-scattering excess:
// ms_comp = 1 + F0 * (1 / Ess(roughness, nDotV) - 1), returning the excess
// term F0 * max(1 / max(dfg.x + dfg.y, 1e-4) - 1, 0).
fn directMultiScatter(
  roughness : f32,
  nDotV     : f32,
  nDotL     : f32,
  F0        : vec3<f32>,
  useLut    : bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  let _unusedNoL = nDotL;
  let dfgV = sampleDirectDfg(roughness, nDotV, useLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
  let ess = max(dfgV.x + dfgV.y, 1e-4);
  return F0 * max(1.0 / ess - 1.0, 0.0);
}

// Per-pixel view-side direct specular cache hoisted outside punctual light loops.
// Stores the UE 5.8.1 / Turquin O(1) multi-scatter excess so per-light shading
// requires zero additional DFG evaluations.
struct DirectSpecularView {
  msExcess : vec3<f32>,
  roughness : f32,
  nDotV : f32,
#ifdef ANISOTROPY_AVAILABLE
  anisotropic : AnisotropicLobe,
#endif
#ifdef SHEEN_AVAILABLE
  sheen : SheenLayer,
#endif
#ifdef CLEARCOAT_AVAILABLE
  clearcoat : ClearcoatLayer,
#endif
};

fn prepareDirectSpecularView(
  alpha     : f32,
  nDotV     : f32,
  F0        : vec3<f32>,
  useLut    : bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectSpecularView {
  let roughness = sqrt(max(alpha, 0.0));
  let dfgV = sampleDirectDfg(roughness, nDotV, useLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
  let ess = max(dfgV.x + dfgV.y, 1e-4);
  let msExcess = F0 * max(1.0 / ess - 1.0, 0.0);
  return DirectSpecularView(msExcess, roughness, nDotV,
#ifdef ANISOTROPY_AVAILABLE
    AnisotropicLobe(),
#endif
#ifdef SHEEN_AVAILABLE
    SheenLayer(),
#endif
#ifdef CLEARCOAT_AVAILABLE
    ClearcoatLayer(),
#endif
  );
}

fn directMultiScatterFromView(
  ms        : DirectSpecularView,
  nDotL     : f32,
  F0        : vec3<f32>,
  useLut    : bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  let _unusedNoL = nDotL;
  let _unusedF0 = F0;
  let _unusedLut = useLut;
  return ms.msExcess;
}

// Internal component result. Transmission stays in the non-SSS specular lane,
// matching the former zero-albedo reference; only reflected Lambert is diffused.
// The total retains the original arithmetic order. Forward consumes only it,
// so the native compiler can remove component outputs and their extra products.
// Per-fragment ordinary Subsurface inputs, shared by the sun and clustered lights.
struct SubsurfaceMaterial {
  color : vec3<f32>,
  opacity : f32,
  ao : f32,
  enabled : bool,
  solarOptical : f32,
  preintegrated : bool,
};
var<private> subsurfaceMaterial : SubsurfaceMaterial;

fn setSubsurfaceMaterial(color : vec3<f32>, opacity : f32, ao : f32, preintegrated : bool) {
  subsurfaceMaterial = SubsurfaceMaterial(saturate(color), saturate(opacity), ao, true, 1.0, preintegrated);
}

#ifdef PREINTEGRATED_SKIN_SHADING_MODEL
// Begin generated preintegrated skin transfer.
const skinIntegral = array<u32, 297>(
  0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 1u, 3u, 8u, 21u, 9451578u, 20u, 7u, 2u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  0u, 0u, 0u, 0u, 0u, 0u, 1u, 1u, 2u, 4u, 6u, 9u, 16u, 25u, 42u, 3140u, 17853556u, 2114u, 38u, 20u, 8u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  1u, 1u, 2u, 2u, 3u, 5u, 7u, 9u, 13u, 17u, 24u, 33u, 46u, 1087u, 2135u, 2105464u, 27304109u, 2105460u, 2127u, 51u, 29u, 12u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  6u, 7u, 9u, 11u, 14u, 17u, 22u, 27u, 34u, 43u, 54u, 69u, 1110u, 2156u, 1053833u, 4209837u, 36755685u, 4209829u, 4217u, 1108u, 54u, 28u, 6u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  17u, 20u, 23u, 27u, 32u, 38u, 45u, 54u, 64u, 76u, 1115u, 1133u, 2178u, 1052827u, 2107578u, 7363808u, 45157656u, 7363795u, 1057952u, 3188u, 78u, 44u, 14u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  32u, 36u, 42u, 48u, 55u, 64u, 73u, 1109u, 1122u, 1137u, 1154u, 2198u, 1052845u, 1056968u, 3161320u, 11568399u, 54609222u, 11567356u, 3160259u, 5265u, 1123u, 58u, 20u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  51u, 57u, 65u, 73u, 83u, 1117u, 1129u, 1142u, 1157u, 2198u, 2217u, 1052862u, 1055958u, 2109682u, 5265682u, 16821561u, 63011183u, 16820513u, 5263585u, 1057961u, 2165u, 69u, 23u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
  75u, 83u, 1116u, 1126u, 1137u, 1150u, 1163u, 1177u, 2217u, 3259u, 1052878u, 1054948u, 1059068u, 3163416u, 8419640u, 23124318u, 72461715u, 22073663u, 7367931u, 2110653u, 5250u, 76u, 23u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
);
// End generated preintegrated skin transfer.

fn skinIntegralTexel(index: u32) -> vec3f {
  let packed = skinIntegral[index];
  return vec3f(vec3u(packed, packed >> 10u, packed >> 20u) & vec3u(1023u)) / 8184.0;
}

fn preintegratedSkinTransfer(nDotL: f32, opacity: f32) -> vec3f {
  let grid = saturate(vec2f(nDotL * 0.5 + 0.5, 1.0 - opacity)) * vec2f(32.0, 8.0);
  let cell = min(vec2u(grid), vec2u(31u, 7u));
  let fraction = grid - vec2f(cell);
  let i = cell.y * 33u + cell.x;
  return mix(mix(skinIntegralTexel(i), skinIntegralTexel(i + 1u), fraction.x),
    mix(skinIntegralTexel(i + 33u), skinIntegralTexel(i + 34u), fraction.x), fraction.y);
}

#endif

fn subsurfaceTransmission(nDotL : f32, vDotL : f32, transmittance : f32) -> vec3<f32> {
  let s = subsurfaceMaterial;
#ifdef PREINTEGRATED_SKIN_SHADING_MODEL
  if (s.preintegrated) { return s.color * preintegratedSkinTransfer(nDotL, s.opacity); }
#endif
  let inscatter = pow(saturate(-vDotL), 12.0) * mix(3.0, 0.1, s.opacity);
  let wrap = pow(saturate((nDotL + 0.5) / 1.5), 1.5) * (2.5 / 1.5);
  let backscatter = s.ao * mix(1.0, wrap, s.opacity) / (2.0 * 3.14159265);
  var tint = s.color;
  if (transmittance < 1.0) {
    // Taking normalized RGB to this power retains the original HSV value.
    let peak = max(max(tint.x, tint.y), tint.z);
    let deep = peak * pow(tint / max(peak, 1e-10), vec3f(1.0 / 0.15));
    tint = mix(deep, tint, transmittance);
  }
  return tint * mix(backscatter, 1.0, inscatter);
}

struct DirectLobes {
  radiance : vec3<f32>,
  diffuse : vec3<f32>,
  specular : vec3<f32>,
};
fn directLobesRadiance(lobes: DirectLobes) -> vec3<f32> {
  return lobes.radiance;
}
fn scaleDirectLobes(lobes: DirectLobes, factor: vec3<f32>) -> DirectLobes {
  return DirectLobes(lobes.radiance * factor, lobes.diffuse * factor, lobes.specular * factor);
}

// standardOpaqueBrdf with the view half of the multiple-scatter term hoisted.
fn standardOpaqueSpecularFromView(alpha: f32, f0: vec3<f32>,
  ms: DirectSpecularView, nDotL: f32, nDotH: f32, vDotH: f32, useLut: bool,
#ifdef ANISOTROPY_AVAILABLE
  light: vec3<f32>, viewDotLight: f32,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  var dv: f32;
#ifdef ANISOTROPY_AVAILABLE
  if (ms.anisotropic.strength > 0.0) {
    dv = anisotropicDVisibility(ms.anisotropic, light, viewDotLight, ms.nDotV, nDotL, nDotH);
  } else
#endif
  {
    dv = d_ggx(nDotH, alpha) * v_smith(ms.nDotV, nDotL, alpha);
  }
  return dv * f_schlick(vDotH, f0)
    * (vec3<f32>(1.0) + directMultiScatterFromView(ms, nDotL, f0, useLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
      directDfgLut, directDfgSampler,
#endif
    ));
}

// One evaluation for raster direct lighting and the opaque reference integrator.
// Preserves Standard's existing additive Lambert + GGX/multiple-scatter convention.
// Specular lobe of the standard opaque BRDF with an explicit D scale. `dEnergy`
// multiplies the GGX distribution only (Unreal: `D_GGX(a2, NoH) * Energy`,
// ShadingModels.ush:187-190); 1.0 is the point-light lobe.
fn standardOpaqueSpecularEnergy(alpha: f32, f0: vec3<f32>,
  nDotV: f32, nDotL: f32, nDotH: f32, vDotH: f32, dEnergy: f32, useLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return standardOpaqueSpecularWithDv(alpha, f0, nDotV, nDotL, vDotH,
    d_ggx(nDotH, alpha) * dEnergy * v_smith(nDotV, nDotL, alpha), useLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
}

fn standardOpaqueSpecularWithDv(alpha: f32, f0: vec3<f32>,
  nDotV: f32, nDotL: f32, vDotH: f32, dv: f32, useLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  let specular = dv * f_schlick(vDotH, f0)
    * (vec3<f32>(1.0) + directMultiScatter(sqrt(max(alpha, 0.0)), nDotV, nDotL, f0, useLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
      directDfgLut, directDfgSampler,
#endif
    ));
  return specular;
}

fn standardOpaqueBrdfEnergy(baseColor: vec3<f32>, metallic: f32, alpha: f32, f0: vec3<f32>,
  nDotV: f32, nDotL: f32, nDotH: f32, vDotH: f32, dEnergy: f32, useLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return (1.0 - metallic) * baseColor / 3.14159265 + standardOpaqueSpecularEnergy(alpha, f0, nDotV, nDotL, nDotH, vDotH, dEnergy, useLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
);
}

fn standardOpaqueBrdf(baseColor: vec3<f32>, metallic: f32, alpha: f32, f0: vec3<f32>,
  nDotV: f32, nDotL: f32, nDotH: f32, vDotH: f32, useLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return standardOpaqueBrdfEnergy(baseColor, metallic, alpha, f0, nDotV, nDotL, nDotH, vDotH, 1.0, useLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
}

// Unreal SphereMaxNoH, UE 5.8.1 BRDF.ush:63-137 (de Carpentier 2017, "Decima
// Engine: Advances in Lighting and AA"), with the bNewtonIteration = true branch
// (BRDF.ush:96-118). Moves L to the point of the light disc (angular radius
// asin(sinAlpha)) that maximises N.H. Inputs are the signed N.L, N.V and V.L;
// returns (N.H, V.H). The anisotropic X/Y terms are `#if 0` in Unreal and are
// not ported. sinAlpha <= 0 returns the point-light terms from halfVectorTerms.
fn sphereMaxNoH(nDotL : f32, nDotV : f32, vDotL : f32, sinAlpha : f32) -> vec2<f32> {
  if (!(sinAlpha > 0.0)) {
    return halfVectorTerms(nDotL, nDotV, vDotL);
  }
  let cosAlpha = sqrt(max(1.0 - sinAlpha * sinAlpha, 0.0));
  let roL = 2.0 * nDotL * nDotV - vDotL;
  if (roL >= cosAlpha) {
    // BRDF.ush:72-78: the reflection vector lies inside the disc.
    return vec2<f32>(1.0, abs(nDotV));
  }
  let rInvLengthT = sinAlpha * inverseSqrt(max(1.0 - roL * roL, 1e-8));
  var noTr = rInvLengthT * (nDotV - roL * nDotL);
  var voTr = rInvLengthT * (2.0 * nDotV * nDotV - 1.0 - roL * vDotL);
  // BRDF.ush:96-118: one Newton step. NxLoV = |dot(cross(N, L), V)|.
  let nxLoV = sqrt(saturate(1.0 - nDotL * nDotL - nDotV * nDotV - vDotL * vDotL + 2.0 * nDotL * nDotV * vDotL));
  let noBr = rInvLengthT * nxLoV;
  let voBr = rInvLengthT * nxLoV * 2.0 * nDotV;
  let noLVTr = nDotL * cosAlpha + nDotV + noTr;
  let voLVTr = vDotL * cosAlpha + 1.0 + voTr;
  let p = noBr * voLVTr;
  let q = noLVTr * voLVTr;
  let s = voBr * noLVTr;
  let xNum = q * (-0.5 * p + 0.25 * voBr * noLVTr);
  let xDenom = p * p + s * (s - 2.0 * p)
    + noLVTr * ((nDotL * cosAlpha + nDotV) * voLVTr * voLVTr + q * (-0.5 * (voLVTr + vDotL * cosAlpha) - 0.5));
  let twoX1 = 2.0 * xNum / max(xDenom * xDenom + xNum * xNum, 1e-30);
  let sinTheta = twoX1 * xDenom;
  let cosTheta = 1.0 - twoX1 * xNum;
  noTr = cosTheta * noTr + sinTheta * noBr;
  voTr = cosTheta * voTr + sinTheta * voBr;
  // BRDF.ush:120-134: the shifted L feeds the usual N.H / V.H build.
  let shiftedNoL = nDotL * cosAlpha + noTr;
  let shiftedVoL = vDotL * cosAlpha + voTr;
  return halfVectorTerms(shiftedNoL, nDotV, shiftedVoL);
}

// Unreal New_a2, UE 5.8.1 ShadingModels.ush:122-126 (the 3 * sqrt(a2) variant).
// `alpha` is the engine's roughness^2, so Unreal's a2 = Pow4(Roughness) is
// alpha * alpha and sqrtFast(a2) is alpha.
fn sphereNewA2(alpha : f32, sinAlpha : f32, vDotH : f32) -> f32 {
  return alpha * alpha + 0.25 * sinAlpha * (3.0 * alpha + sinAlpha) / (vDotH + 0.001);
}

// Unreal EnergyNormalization sphere branch, ShadingModels.ush:142-147:
// Energy = a2 / New_a2(a2, SphereSinAlpha, VoH). The soft-radius branch
// (ShadingModels.ush:134-137) is not ported; the engine light has no soft source.
fn sphereEnergy(alpha : f32, sinAlpha : f32, vDotH : f32) -> f32 {
  if (!(sinAlpha > 0.0)) { return 1.0; }
  return alpha * alpha / sphereNewA2(alpha, sinAlpha, vDotH);
}

// Directional sun disc: UE CapsuleLightIntegrate.ush:98 shrinks the disc with
// roughness, SphereSinAlpha = saturate(R * (1 - a)) where a = Roughness^2 (the
// engine's alpha). Returns (N.H, V.H, Energy); sunSinAlpha = sin(half angle).
fn sunDiscSpecularTerms(nDotL : f32, nDotV : f32, vDotL : f32, sunSinAlpha : f32, alpha : f32) -> vec3<f32> {
  let sinAlpha = saturate(sunSinAlpha * (1.0 - alpha));
  let terms = sphereMaxNoH(nDotL, nDotV, vDotL, sinAlpha);
  return vec3<f32>(terms, sphereEnergy(alpha, sinAlpha, terms.y));
}

fn standardDielectricF0(ior: f32) -> f32 {
  let ratio = (ior - 1.0) / (ior + 1.0);
  return ratio * ratio;
}

fn standardOpaqueF0FromDielectric(albedo: vec3<f32>, metallic: f32, specularColor: vec3<f32>, specular: f32, dielectric: f32) -> vec3<f32> {
  return mix(vec3<f32>(dielectric) * specularColor * specular, albedo, metallic);
}

fn standardOpaqueF0(albedo: vec3<f32>, metallic: f32, specularColor: vec3<f32>, specular: f32, ior: f32) -> vec3<f32> {
  return standardOpaqueF0FromDielectric(albedo, metallic, specularColor, specular, standardDielectricF0(ior));
}

#ifdef EYE_SHADING_MODEL
struct IrisLighting { plane: vec3f, mask: f32, caustic: vec3f };
var<private> irisLighting: IrisLighting;

fn prepareIris(iris: vec4f, cornea: vec3f, distance: f32) -> IrisLighting {
  let plane = iris.xyz * inverseSqrt(max(dot(iris.xyz, iris.xyz), 1e-12));
  let mask = saturate(iris.w);
  let c = mix(plane, -cornea, mask * saturate(distance));
  return IrisLighting(plane, mask, c * inverseSqrt(max(dot(c,c), 1e-12)));
}

fn eyeCaustic(l: vec3f) -> f32 {
  let power = mix(12.0, 1.0, saturate(dot(irisLighting.plane, l)));
  return 0.8 + 0.2 * (power + 1.0) * pow(saturate(dot(irisLighting.caustic, l)), power);
}

fn eyeDirectLobes(l: vec3f, corneaNoL: f32, diffuse: vec3f, specular: vec3f, flux: vec3f, f0: vec3f, voh: f32) -> DirectLobes {
  let iris = saturate(dot(irisLighting.plane, l)) * eyeCaustic(l);
  let pigment = diffuse * mix(corneaNoL, iris, irisLighting.mask) * flux * (vec3f(1.0) - f_schlick(voh, f0));
  let reflection = specular * corneaNoL * flux;
  return DirectLobes(pigment + reflection, pigment, reflection);
}
#endif

#ifdef HAIR_SHADING_MODEL
// UE conventional hair-card lobes: separable R, legacy pigment absorption,
// and material-controlled backlighting. The strand axis runs from tip to root.
struct HairFiber {
  axis: vec3f,
  pigment: vec3f,
  roughness: f32,
  backlit: f32,
};
var<private> hairFiber: HairFiber;

fn hairUnit(vector: vec3f, fallback: vec3f) -> vec3f {
  let magnitude = dot(vector, vector);
  if magnitude > 1e-10 { return vector * inverseSqrt(magnitude); }
  return fallback;
}

fn hairFresnel(cosine: f32) -> f32 {
  let f0 = (0.55 / 2.55) * (0.55 / 2.55);
  return f0 + (1.0 - f0) * pow(1.0 - saturate(cosine), 5.0);
}

fn hairGaussian(width: f32, offset: f32) -> f32 {
  let u = offset / max(width, 1e-7);
  return exp(-0.5 * u * u) / (2.50662827 * max(width, 0.01));
}

struct HairScattering { reflection: vec3f, transmission: vec3f, internalReflection: vec3f };

fn hairScattering(fiber: HairFiber, viewDir: vec3f, lightDir: vec3f) -> HairScattering {
  if dot(fiber.axis, fiber.axis) < 0.5 { return HairScattering(); }
  let sv = clamp(dot(fiber.axis, viewDir), -1.0, 1.0);
  let sl = clamp(dot(fiber.axis, lightDir), -1.0, 1.0);
  let cd = max(cos(0.5 * (asin(sv) - asin(sl))), 1e-4);
  let lp = lightDir - sl * fiber.axis;
  let vp = viewDir - sv * fiber.axis;
  let phi = clamp(dot(lp, vp) * inverseSqrt(dot(lp,lp) * dot(vp,vp) + 0.0001), -1.0, 1.0);
  let halfPhi = sqrt(0.5 + 0.5 * phi);
  let vl = clamp(dot(viewDir, lightDir), -1.0, 1.0);
  let width = pow(clamp(fiber.roughness, 1.0 / 255.0, 1.0), 2.0);
  let theta = sl + sv;
  let sinShift = sin(-0.07);
  let shift = 2.0 * sinShift * (cos(-0.07) * halfPhi * sqrt(max(0.0, 1.0 - sv * sv)) + sinShift * sv);
  let r = hairGaussian(width * 1.41421356 * halfPhi, theta - shift) * 0.25 * halfPhi
    * hairFresnel(sqrt(0.5 + 0.5 * vl)) * mix(1.0, fiber.backlit, saturate(-vl));

  let invEta = cd / (1.19 + 0.36 * cd * cd);
  let h = halfPhi * (1.0 + invEta * (0.6 - 0.8 * phi));
  let interfaceT = 1.0 - hairFresnel(cd * sqrt(max(0.0, 1.0 - h * h)));
  let opticalLength = 0.5 * sqrt(max(0.0, 1.0 - h * h * invEta * invEta)) / cd;
  let tt = hairGaussian(0.5 * width, theta - 0.035) * exp(-3.65 * phi - 3.98)
    * interfaceT * interfaceT * pow(fiber.pigment, vec3f(opticalLength)) * fiber.backlit;

  let f = hairFresnel(0.5 * cd);
  let trt = hairGaussian(2.0 * width, theta - 0.14) * exp(17.0 * phi - 16.78)
    * (1.0 - f) * (1.0 - f) * f * pow(fiber.pigment, vec3f(0.8 / cd));
  return HairScattering(vec3f(r), tt, trt);
}

fn hairDirectLobes(viewDir: vec3f, lightDir: vec3f, flux: vec3f) -> DirectLobes {
  let s = hairScattering(hairFiber, viewDir, lightDir);
  let radiance = (s.reflection + s.transmission + s.internalReflection) * flux;
  return DirectLobes(radiance, vec3f(0.0), radiance);
}
// Mesh and skinned passes use the same root-to-tip convention on both faces.
// A degenerate UV chart with no authored direction has no directional response.
fn prepareHairFiber(custom: vec3f, tangent: vec3f, uv: vec2f, position: vec3f,
                    pigment: vec3f, roughness: f32, backlit: f32) -> HairFiber {
  let ux = dpdx(uv);
  let uy = dpdy(uv);
  let determinant = ux.x * uy.y - uy.x * ux.y;
  let alongU = sign(determinant) * (dpdx(position) * uy.y - dpdy(position) * ux.y);
  let rootToTip = hairUnit(custom, hairUnit(tangent, hairUnit(alongU, vec3f(0.0))));
  return HairFiber(-rootToTip, saturate(pigment), roughness, saturate(backlit));
}

#endif
