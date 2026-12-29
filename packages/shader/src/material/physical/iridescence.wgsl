#define_import_path forgeax_pbr::iridescence

// Physically-based thin-film Airy interference (KHR_materials_iridescence /
// Belcour & Barla 2017). `evaluateIridescenceFresnel` stays first because
// downstream shader builders slice the shared PBR library from its signature.
fn evaluateIridescenceFresnel(
  baseF0 : vec3<f32>,
  strength : f32,
  filmIor : f32,
  thicknessNanometres : f32,
) -> vec3<f32> {
  return evaluateIridescenceLayer(baseF0, strength, filmIor, thicknessNanometres, 1.0);
}

fn evaluateIridescenceLayer(
  baseF0 : vec3<f32>,
  strength : f32,
  filmIor : f32,
  thicknessNanometres : f32,
  cosTheta1 : f32,
) -> vec3<f32> {
  let safeStrength = saturate(strength);
  if (safeStrength <= 0.0 || thicknessNanometres <= 0.0) {
    return baseF0;
  }
  let airy = _iridEvalAiry(1.0, max(filmIor, 1.0), saturate(cosTheta1), max(thicknessNanometres, 0.0), saturate(baseF0));
  return saturate(mix(baseF0, airy, safeStrength));
}

fn schlickToF0(f : vec3<f32>, f90 : f32, dotNV : f32) -> vec3<f32> {
  let x = clamp(1.0 - dotNV, 0.0, 1.0);
  let x2 = x * x;
  let x5 = x2 * x2 * x;
  return saturate((f - vec3<f32>(f90 * x5)) / max(1.0 - x5, 1e-4));
}

fn evaluateIridescenceIblF0(
  baseF0 : vec3<f32>,
  f90 : f32,
  strength : f32,
  filmIor : f32,
  thicknessNanometres : f32,
  cosTheta1 : f32,
) -> vec3<f32> {
  let safeStrength = saturate(strength);
  if (safeStrength <= 0.0 || thicknessNanometres <= 0.0) {
    return baseF0;
  }
  let c = saturate(cosTheta1);
  let airy = _iridEvalAiry(1.0, max(filmIor, 1.0), c, max(thicknessNanometres, 0.0), saturate(baseF0));
  let f0Irid = schlickToF0(airy, f90, c);
  return saturate(mix(baseF0, f0Irid, safeStrength));
}

fn evaluateIridescenceDirectFresnel(
  baseF0 : vec3<f32>,
  baseFresnel : vec3<f32>,
  strength : f32,
  filmIor : f32,
  thicknessNanometres : f32,
  cosTheta1 : f32,
) -> vec3<f32> {
  let safeStrength = saturate(strength);
  if (safeStrength <= 0.0 || thicknessNanometres <= 0.0) {
    return baseFresnel;
  }
  let airy = _iridEvalAiry(1.0, max(filmIor, 1.0), saturate(cosTheta1), max(thicknessNanometres, 0.0), saturate(baseF0));
  return saturate(mix(baseFresnel, airy, safeStrength));
}

fn _iridEvalSensitivity(opd : f32, shift : vec3<f32>) -> vec3<f32> {
  // Exact CIE-1931 XYZ Gaussian sensitivity fits from Belcour & Barla (2017)
  // transformed to linear Rec.709 / sRGB.
  let phase = 6.28318530718 * opd * 1.0e-9;
  let val = vec3<f32>(5.4856e-13, 4.4201e-13, 5.2481e-13);
  let pos = vec3<f32>(1.6810e+06, 1.7953e+06, 2.2084e+06);
  let v = vec3<f32>(4.3278e+09, 9.3046e+09, 6.6121e+09);
  var xyz = val * sqrt(6.28318530718 * v) * cos(pos * phase + shift) * exp(-phase * phase * v);
  xyz.x = xyz.x + 9.7470e-14 * sqrt(6.28318530718 * 4.5282e+09) * cos(2.2399e+06 * phase + shift.x) * exp(-phase * phase * 4.5282e+09);
  xyz = xyz / 1.0685e-7;
  // Column-major XYZ -> linear Rec.709 matrix.
  let xyzToRec709 = mat3x3<f32>(
    vec3<f32>( 3.2404542, -0.9692660,  0.0556434),
    vec3<f32>(-1.5371385,  1.8760108, -0.2040259),
    vec3<f32>(-0.4985314,  0.0415560,  1.0572252),
  );
  return xyzToRec709 * xyz;
}

fn _iridEvalAiry(
  outsideIor : f32,
  eta2 : f32,
  cosTheta1 : f32,
  thinFilmThickness : f32,
  baseF0 : vec3<f32>,
) -> vec3<f32> {
  // Force iridescenceIor -> outsideIor when thinFilmThickness -> 0.
  let iridIor = mix(outsideIor, eta2, smoothstep(0.0, 0.03, thinFilmThickness));
  // Snell's law: cosine of refraction angle inside the thin film.
  let sinTheta2Sq = (outsideIor / iridIor) * (outsideIor / iridIor) * max(1.0 - cosTheta1 * cosTheta1, 0.0);
  let cosTheta2Sq = 1.0 - sinTheta2Sq;
  if (cosTheta2Sq <= 0.0) {
    return vec3<f32>(1.0);
  }
  let cosTheta2 = sqrt(cosTheta2Sq);

  // First interface (outside -> film) Fresnel reflectance and phase shift.
  let k0 = (iridIor - outsideIor) / (iridIor + outsideIor);
  let f0First = k0 * k0;
  let om1 = 1.0 - cosTheta1;
  let om1_5 = om1 * om1 * om1 * om1 * om1;
  let r12 = f0First + (1.0 - f0First) * om1_5;
  let t121 = 1.0 - r12;
  let phi12 = select(0.0, 3.14159265359, iridIor < outsideIor);
  let phi21 = 3.14159265359 - phi12;

  // Second interface (film -> base material) effective IOR & Schlick Fresnel.
  let sqrtF0 = sqrt(clamp(baseF0, vec3<f32>(0.0), vec3<f32>(0.9999)));
  let baseIor = (vec3<f32>(1.0) + sqrtF0) / max(vec3<f32>(1.0) - sqrtF0, vec3<f32>(1e-4));
  let k23 = (baseIor - vec3<f32>(iridIor)) / (baseIor + vec3<f32>(iridIor));
  let f0Second = k23 * k23;
  let om2 = 1.0 - cosTheta2;
  let om2_5 = om2 * om2 * om2 * om2 * om2;
  let r23 = f0Second + (vec3<f32>(1.0) - f0Second) * om2_5;
  let phi23 = select(vec3<f32>(0.0), vec3<f32>(3.14159265359), baseIor < vec3<f32>(iridIor));

  // Optical path difference (nm) and total round-trip phase shift.
  let opd = 2.0 * iridIor * thinFilmThickness * cosTheta2;
  let phi = vec3<f32>(phi21) + phi23;

  // Compound Airy reflectance (m = 0 DC term + m = 1, 2 spectral interference terms).
  let r123 = clamp(vec3<f32>(r12) * r23, vec3<f32>(1e-5), vec3<f32>(0.9999));
  let rSqrt = sqrt(r123);
  let rs = (t121 * t121) * r23 / (vec3<f32>(1.0) - r123);

  let c0 = vec3<f32>(r12) + rs;
  var color = c0;

  var cm = rs - vec3<f32>(t121);
  // m = 1
  cm = cm * rSqrt;
  var sm = 2.0 * _iridEvalSensitivity(opd, phi);
  color = color + cm * sm;
  // m = 2
  cm = cm * rSqrt;
  sm = 2.0 * _iridEvalSensitivity(2.0 * opd, 2.0 * phi);
  color = color + cm * sm;

  return max(color, vec3<f32>(0.0));
}
