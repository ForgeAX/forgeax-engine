#define_import_path forgeax_pbr::anisotropy

struct AnisotropicLobe {
  tangent : vec3<f32>,
  bitangent : vec3<f32>,
  geomBitangent : vec3<f32>,
  alpha : vec2<f32>,
  viewOnAxes : vec2<f32>,
  viewMask : f32,
  strength : f32,
};

// UE 5.8.1 ShadingCommon.ush / BRDF.ush dual-basis anisotropy:
// 1. Construct a strict unit-orthonormal geometric basis (geomT, geomB, geomN)
//    for IBL bent-normal fiber direction (geomBitangent), unaffected by
//    high-frequency normal-map ripples. Without explicit vertex tangents, derive
//    from uvB first (latitude/meridian bitangent) so trapezoidal UV-sphere quads
//    avoid diagonal du/dy sawtooth faceting.
// 2. Orthonormalize against shading normal `normal` via Gram-Schmidt for direct
//    BRDF (tangent, bitangent, normal) so D_GGXaniso / Vis_SmithJointAniso
//    satisfy (T.H)^2 + (B.H)^2 + (N.H)^2 == 1 with zero grazing fireflies.
// Preserves anisotropyTexture RG+B direction/strength and signed Standard strength.
fn prepareAnisotropicLobe(
  normal : vec3<f32>,
  geomNormal : vec3<f32>,
  tangent : vec4<f32>,
  hasVertexTangent : bool,
  dposDx : vec3<f32>,
  dposDy : vec3<f32>,
  duvDx : vec2<f32>,
  duvDy : vec2<f32>,
  view : vec3<f32>,
  alpha : f32,
  direction : vec2<f32>,
  strength : f32,
  rotation : f32,
) -> AnisotropicLobe {
  let magnitude = saturate(abs(strength));
  if (magnitude == 0.0 || alpha >= 1.0) {
    return AnisotropicLobe();
  }
  let gLen2 = dot(geomNormal, geomNormal);
  let geomN = select(normal, geomNormal * inverseSqrt(gLen2), gLen2 > 1e-12);
  let hasWt = hasVertexTangent && abs(tangent.w) > 1e-4 && dot(tangent.xyz, tangent.xyz) > 1e-6;
  var geomT = vec3<f32>(1.0, 0.0, 0.0);
  var geomB = vec3<f32>(0.0, 1.0, 0.0);
  var tHand = 1.0;
  if (hasWt) {
    tHand = select(-1.0, 1.0, tangent.w >= 0.0);
    let gProjT = tangent.xyz - geomN * dot(tangent.xyz, geomN);
    let gProjTLen2 = dot(gProjT, gProjT);
    if (gProjTLen2 > 1e-8) {
      geomT = gProjT * inverseSqrt(gProjTLen2);
      let gRawB = cross(geomN, geomT) * tHand;
      let gRawBLen2 = dot(gRawB, gRawB);
      geomB = select(vec3<f32>(0.0, 1.0, 0.0), gRawB * inverseSqrt(gRawBLen2), gRawBLen2 > 1e-12);
    } else {
      let gUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geomN.y) > 0.99);
      geomT = normalize(cross(gUp, geomN));
      geomB = normalize(cross(geomN, geomT));
    }
  } else {
    let frameSign = select(-1.0, 1.0, dot(cross(dposDx, dposDy), geomN) >= 0.0);
    let q1perp = cross(dposDy, geomN) * frameSign;
    let q0perp = cross(geomN, dposDx) * frameSign;
    let uvT = q1perp * duvDx.x + q0perp * duvDy.x;
    let uvB = q1perp * duvDx.y + q0perp * duvDy.y;
    let uvBLen2 = dot(uvB, uvB);
    let uvTLen2 = dot(uvT, uvT);
    if (uvBLen2 > 1e-20) {
      let rawB = uvB * inverseSqrt(uvBLen2);
      let gProjB = rawB - geomN * dot(rawB, geomN);
      let gProjBLen2 = dot(gProjB, gProjB);
      if (gProjBLen2 > 1e-8) {
        geomB = gProjB * inverseSqrt(gProjBLen2);
        tHand = select(-1.0, 1.0, dot(cross(geomB, geomN), uvT) >= 0.0);
        let gRawT = cross(geomB, geomN) * tHand;
        let gRawTLen2 = dot(gRawT, gRawT);
        geomT = select(vec3<f32>(1.0, 0.0, 0.0), gRawT * inverseSqrt(gRawTLen2), gRawTLen2 > 1e-12);
      } else {
        let gUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geomN.y) > 0.99);
        geomT = normalize(cross(gUp, geomN));
        geomB = normalize(cross(geomN, geomT));
      }
    } else if (uvTLen2 > 1e-20) {
      let rawT = uvT * inverseSqrt(uvTLen2);
      let gProjT = rawT - geomN * dot(rawT, geomN);
      let gProjTLen2 = dot(gProjT, gProjT);
      if (gProjTLen2 > 1e-8) {
        geomT = gProjT * inverseSqrt(gProjTLen2);
        geomB = normalize(cross(geomN, geomT));
      } else {
        let gUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geomN.y) > 0.99);
        geomT = normalize(cross(gUp, geomN));
        geomB = normalize(cross(geomN, geomT));
      }
    } else {
      let gUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geomN.y) > 0.99);
      geomT = normalize(cross(gUp, geomN));
      geomB = normalize(cross(geomN, geomT));
    }
  }
  var baseT = geomT;
  var baseB = geomB;
  let projB = geomB - normal * dot(geomB, normal);
  let projBLen2 = dot(projB, projB);
  if (projBLen2 > 1e-8) {
    baseB = projB * inverseSqrt(projBLen2);
    let rawT = cross(baseB, normal) * tHand;
    let rawTLen2 = dot(rawT, rawT);
    baseT = select(geomT, rawT * inverseSqrt(rawTLen2), rawTLen2 > 1e-12);
  } else {
    let fallbackUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(normal.y) > 0.99);
    let fbT = cross(fallbackUp, normal);
    let fbTLen2 = dot(fbT, fbT);
    baseT = select(vec3<f32>(1.0, 0.0, 0.0), fbT * inverseSqrt(fbTLen2), fbTLen2 > 1e-12);
    let fbB = cross(normal, baseT);
    let fbBLen2 = dot(fbB, fbB);
    baseB = select(vec3<f32>(0.0, 1.0, 0.0), fbB * inverseSqrt(fbBLen2), fbBLen2 > 1e-12);
  }
  let rotationPeriodic = rotation - floor(rotation * (1.0 / 3.14159265) + 0.25) * 3.14159265;
  let c = cos(rotationPeriodic);
  let s = sin(rotationPeriodic);
  let rotatedRaw = vec2<f32>(c * direction.x - s * direction.y, s * direction.x + c * direction.y);
  let rotLen2 = dot(rotatedRaw, rotatedRaw);
  let rotated = select(vec2<f32>(1.0, 0.0), rotatedRaw * inverseSqrt(rotLen2), rotLen2 > 1e-12);
  let axis = normalize(baseT * rotated.x + baseB * rotated.y);
  let otherAxis = cross(normal, axis);
  let geomAxis = normalize(geomT * rotated.x + geomB * rotated.y);
  let geomOtherAxis = cross(geomN, geomAxis);
  // A negative Standard value exchanges the wide and narrow axes. glTF and
  // Three author nonnegative strength. Keep the Khronos roughness mapping.
  let wideAxis = select(otherAxis, axis, strength >= 0.0);
  let narrowAxis = cross(normal, wideAxis);
  let geomNarrowAxis = select(geomAxis, geomOtherAxis, strength >= 0.0);
  let widths = vec2<f32>(mix(alpha, 1.0, magnitude * magnitude), alpha);
  let viewOnAxes = vec2<f32>(dot(view, wideAxis), dot(view, narrowAxis));
  let viewMask = length(vec3<f32>(widths * viewOnAxes, max(dot(normal, view), 1e-5)));
  return AnisotropicLobe(wideAxis, narrowAxis, geomNarrowAxis, widths, viewOnAxes, viewMask, magnitude);
}

// Anisotropic GGX NDF times height-correlated Smith visibility. Project the
// half vector from V+L so every light shares the same view terms and basis.
fn anisotropicDVisibility(
  lobe : AnisotropicLobe, light : vec3<f32>, viewDotLight : f32,
  nDotV : f32, nDotL : f32, nDotH : f32,
) -> f32 {
  if (nDotL <= 0.0) { return 0.0; }
  let lightOnAxes = vec2<f32>(dot(light, lobe.tangent), dot(light, lobe.bitangent));
  let halfOnAxes = (lobe.viewOnAxes + lightOnAxes) * inverseSqrt(max(2.0 + 2.0 * viewDotLight, 1e-8));
  let q = vec3<f32>(halfOnAxes / lobe.alpha, nDotH);
  let q2 = max(dot(q, q), 1e-8);
  let distribution = min(1.0 / max(3.14159265 * lobe.alpha.x * lobe.alpha.y * q2 * q2, 1e-12), 65000.0);
  let lightMask = nDotV * length(vec3<f32>(lobe.alpha * lightOnAxes, nDotL));
  return distribution * (0.5 / max(nDotL * lobe.viewMask + lightMask, 1e-5));
}

// Approximate the elliptical environment convolution with one prefiltered
// sample, bending around the geometric anisotropic bitangent (UE 5.8.1
// ModifyGGXAnisotropicNormalRoughness / Filament KHR_materials_anisotropy).
fn anisotropicReflectionNormal(
  normal : vec3<f32>, view : vec3<f32>, roughness : f32, lobe : AnisotropicLobe,
) -> vec3<f32> {
  if (lobe.strength == 0.0) { return normal; }
  let anisoTangent = cross(lobe.geomBitangent, view);
  let bentRaw = cross(anisoTangent, lobe.geomBitangent);
  let lengthSquared = dot(bentRaw, bentRaw);
  if (lengthSquared < 1e-8) { return normal; }
  let keep = saturate(1.0 - lobe.strength * (1.0 - roughness));
  let keep2 = keep * keep;
  let bent = mix(bentRaw * inverseSqrt(lengthSquared), normal, keep2 * keep2);
  let bentLengthSquared = dot(bent, bent);
  if (bentLengthSquared < 1e-8) { return normal; }
  return bent * inverseSqrt(bentLengthSquared);
}
