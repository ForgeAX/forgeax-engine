// Built-in UE 5.9.0 M_SimpleVolumetricCloud / VolumetricCloud.usf-aligned 3D volumetric cloud medium.
// Combines a warped 2D macro weather field, altitude-stratified cumulus + upper cirrus/anvil deck,
// exact 3x3x3 Perlin-Worley billowy base shape, 3-octave high-frequency Worley detail erosion,
// and UE 5.9.0 SkyLightCloudBottomVisibility-aligned vertical & optical self-occlusion.

fn svcHash31(p: vec3f) -> f32 {
  var q = fract(p * 0.1031);
  q += vec3f(dot(q, q.yzx + vec3f(33.33)));
  return fract((q.x + q.y) * q.z);
}

fn svcHash33(p: vec3f) -> vec3f {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += vec3f(dot(q, q.yxz + vec3f(33.33)));
  return fract((q.xxy + q.yxx) * q.zyx);
}

fn svcHash21(p: vec2f) -> f32 {
  var q = fract(vec3f(p.xyx) * 0.1031);
  q += vec3f(dot(q, q.yzx + vec3f(33.33)));
  return fract((q.x + q.y) * q.z);
}

fn svcValue2(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = svcHash21(i);
  let b = svcHash21(i + vec2f(1.0, 0.0));
  let c = svcHash21(i + vec2f(0.0, 1.0));
  let d = svcHash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn svcValue3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let n000 = svcHash31(i + vec3f(0.0, 0.0, 0.0));
  let n100 = svcHash31(i + vec3f(1.0, 0.0, 0.0));
  let n010 = svcHash31(i + vec3f(0.0, 1.0, 0.0));
  let n110 = svcHash31(i + vec3f(1.0, 1.0, 0.0));
  let n001 = svcHash31(i + vec3f(0.0, 0.0, 1.0));
  let n101 = svcHash31(i + vec3f(1.0, 0.0, 1.0));
  let n011 = svcHash31(i + vec3f(0.0, 1.0, 1.0));
  let n111 = svcHash31(i + vec3f(1.0, 1.0, 1.0));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

// Exact C0-continuous 3x3x3-neighborhood inverted 3D Worley billow field (zero integer cell seams).
fn svcWorleyBillow3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  var minDistSq = 4.0;
  for (var z = -1; z <= 1; z += 1) {
    for (var y = -1; y <= 1; y += 1) {
      for (var x = -1; x <= 1; x += 1) {
        let cell = vec3f(f32(x), f32(y), f32(z));
        let jitter = svcHash33(i + cell) * 0.78 + vec3f(0.11);
        let d = cell + jitter - f;
        minDistSq = min(minDistSq, dot(d, d));
      }
    }
  }
  return clamp(1.0 - sqrt(minDistSq), 0.0, 1.0);
}

fn svcWeatherFbm(p: vec2f) -> f32 {
  let rot = mat2x2f(0.8, 0.6, -0.6, 0.8);
  var q = p;
  let w0 = svcValue2(q);
  q = rot * q * 2.04 + vec2f(19.3, -11.7);
  let w1 = svcValue2(q);
  q = rot * q * 2.07 + vec2f(-7.1, 23.9);
  let w2 = svcValue2(q);
  q = rot * q * 2.03 + vec2f(13.7, 9.1);
  let w3 = svcValue2(q);
  return w0 * 0.48 + w1 * 0.28 + w2 * 0.15 + w3 * 0.09;
}

fn svcRemap(value: f32, oldMin: f32, oldMax: f32) -> f32 {
  return clamp((value - oldMin) / max(oldMax - oldMin, 1e-4), 0.0, 1.0);
}

fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let h = clamp(context.heightFraction, 0.0, 1.0);
  if (params.extinctionPerMeter <= 0.0 || params.coverage <= 0.0) {
    return CloudMediumSample(0.0, params.albedo, vec3f(0.0), 1.0);
  }

  let windPos = context.positionMeters - context.windOffsetMeters;
  // Wind shear tilts cumulus tops & stretches high wisps downwind for organic maritime silhouettes.
  let shearedXZ = windPos.xz + vec2f(h * 380.0, -h * 210.0);

  // Macro 2D weather coverage field stretched gently along wind streets with domain warp.
  let weatherScale = max(params.weatherScaleMeters, 1000.0);
  let windAlignedXZ = vec2f(
    shearedXZ.x * 0.80 + shearedXZ.y * 0.60,
    (-shearedXZ.x * 0.60 + shearedXZ.y * 0.80) * 1.48,
  );
  let weatherUv = windAlignedXZ / weatherScale;
  let warp = vec2f(
    svcValue2(weatherUv * 1.55 + vec2f(4.2, -2.7)) - 0.5,
    svcValue2(weatherUv * 1.55 + vec2f(-8.1, 5.4)) - 0.5,
  ) * 0.48;
  let weatherRaw = svcWeatherFbm(weatherUv + warp);
  let weatherType = svcValue2(weatherUv * 0.90 + vec2f(-12.3, 8.6));
  let anvilBias = clamp(params.anvilBias, 0.0, 1.0);
  let anvilLift = anvilBias * smoothstep(0.45, 0.84, h) * 0.16;
  let localCoverage = clamp(
    mix(weatherRaw * weatherRaw * 1.35, weatherRaw, 0.56) + (params.coverage - 0.5) * 1.25 + anvilLift,
    0.0,
    1.0,
  );

  // Optically calibrated high-altitude wind-streaked cirrus/altostratus veil (h in [0.76, 0.98]).
  // Physical extinction (~0.00052 m^-1) keeps slant optical depth translucent (tau ~ 0.15..0.55)
  // regardless of cumulus extinctionPerMeter, avoiding opaque upper-sky blankets.
  var cirrusExtinction = 0.0;
  if (anvilBias > 0.02 && h > 0.76 && h < 0.98) {
    let cirrusEnv = smoothstep(0.76, 0.85, h) * (1.0 - smoothstep(0.90, 0.98, h));
    let cirrusUv = vec2f(
      (shearedXZ.x * 0.84 + shearedXZ.y * 0.54) / (weatherScale * 0.78),
      (-shearedXZ.x * 0.54 + shearedXZ.y * 0.84) / (weatherScale * 0.18),
    );
    let cWarp = vec2f(
      svcValue2(cirrusUv * 1.7 + vec2f(3.1, -6.4)) - 0.5,
      svcValue2(cirrusUv * 1.7 + vec2f(-5.2, 2.9)) - 0.5,
    ) * 0.62;
    let cBroad = svcWeatherFbm(cirrusUv + cWarp);
    let cFiber = svcWeatherFbm(cirrusUv * vec2f(1.8, 3.6) + cWarp * 1.4 + vec2f(11.7, -4.3));
    let cFilament = cBroad * 0.62 + cFiber * 0.38;
    let cThreshold = mix(0.64, 0.46, clamp(params.coverage, 0.0, 1.0));
    let cMask = smoothstep(cThreshold, cThreshold + 0.24, cFilament);
    let cWisps = smoothstep(0.32, 0.78, cFiber);
    let extGate = clamp(params.extinctionPerMeter / 0.015, 0.0, 1.4);
    cirrusExtinction = cMask * mix(0.38, 1.0, cWisps) * cirrusEnv * anvilBias * 0.00052 * extGate;
  }

  // Lower/mid cumulus & stratocumulus deck: flat condensation base, sculpted cauliflower body, crisp top.
  let baseFade = smoothstep(0.04, 0.14, h);
  let topHeight = mix(0.50, 0.84, clamp(localCoverage * 0.72 + weatherType * 0.28 + anvilBias * 0.12, 0.0, 1.0));
  let topFade = 1.0 - smoothstep(topHeight * 0.66, topHeight, h);
  let verticalProfile = baseFade * topFade;

  var cumulusDensity = 0.0;
  if (verticalProfile > 1e-4 && localCoverage > 0.05) {
    // UE 5.9.0 M_SimpleVolumetricCloud / Schneider-Hillaire Perlin-Worley billowy cumulus base shape.
    let shapeScale = max(params.shapeScaleMeters, 200.0);
    let shapePos = vec3f(shearedXZ.x, windPos.y * 1.24, shearedXZ.y) / shapeScale;
    let p0 = svcValue3(shapePos);
    let p1 = svcValue3(shapePos * 2.04 + vec3f(11.3, 5.7, -9.1));
    let p2 = svcValue3(shapePos * 4.12 + vec3f(-6.2, 13.4, 7.8));
    let perlinFbm = p0 * 0.54 + p1 * 0.30 + p2 * 0.16;
    let w0 = svcWorleyBillow3(shapePos * 1.12 + vec3f(2.7, -1.4, 3.9));
    let w1 = svcWorleyBillow3(shapePos * 2.32 + vec3f(-8.3, 4.1, -2.5));
    let worleyFbm = w0 * 0.64 + w1 * 0.36;
    let baseShape = svcRemap(perlinFbm, (1.0 - worleyFbm) * 0.72, 1.0);
    cumulusDensity = svcRemap(baseShape * verticalProfile, 1.0 - localCoverage, 1.0);

    if (cumulusDensity > 1e-4 && detail && params.erosionStrength > 1e-4) {
      let detailScale = max(params.detailScaleMeters, 50.0);
      let curlShift = vec3f(
        (p1 - 0.5) * 0.52,
        (p2 - 0.5) * 0.34,
        (p0 - 0.5) * 0.52,
      ) * smoothstep(0.08, 0.75, h);
      let detailPos = vec3f(shearedXZ.x, windPos.y * 1.32, shearedXZ.y) / detailScale + curlShift;
      let f0 = svcWorleyBillow3(detailPos);
      let f1 = svcWorleyBillow3(detailPos * 2.15 + vec3f(7.4, -5.2, 13.1));
      let f2 = svcValue3(detailPos * 4.45 + vec3f(-9.1, 3.8, -4.7));
      let detailFbm = f0 * 0.54 + f1 * 0.30 + f2 * 0.16;
      let erosionNoise = 1.0 - detailFbm;
      // Preserve flatter condensation bases while sculpting crisp turbulent wisps into flanks & tops.
      let heightMod = mix(0.46, 1.0, smoothstep(0.08, 0.64, h));
      let erosionWeight = clamp(params.erosionStrength, 0.0, 1.0) * heightMod * 0.88;
      let eroded = svcRemap(
        cumulusDensity - erosionNoise * erosionWeight * (1.0 - cumulusDensity * 0.44),
        0.0,
        1.0,
      );
      // Crisp cauliflower silhouette concentration (reduces soft cotton-ball outer halo).
      cumulusDensity = smoothstep(0.0, 0.68, eroded) * mix(0.70, 1.12, smoothstep(0.12, 0.68, h));
    }
  }

  let cumulusExtinction = cumulusDensity * params.extinctionPerMeter;
  let extinction = max(cumulusExtinction, cirrusExtinction);
  if (extinction <= 1e-6) {
    return CloudMediumSample(0.0, params.albedo, vec3f(0.0), 1.0);
  }

  // UE 5.9.0 VolumetricCloud.usf:954 SkyLightCloudBottomVisibility + internal density occlusion:
  // keeps rain-cloud bases cool and sculpted while high cirrus wisps catch luminous dusk skylight.
  let aoStrength = clamp(params.ambientOcclusion, 0.0, 1.0);
  let heightAo = mix(1.0 - aoStrength * 0.88, 1.0, smoothstep(0.05, 0.74, h));
  let coreAo = 1.0 - clamp(cumulusDensity, 0.0, 1.0) * 0.38 * aoStrength;
  let cumulusAo = clamp(heightAo * coreAo, 0.12, 1.0);
  let cirrusWeight = clamp(cirrusExtinction / max(extinction, 1e-6), 0.0, 1.0);
  let materialAo = mix(cumulusAo, mix(0.86, 1.0, h), cirrusWeight * smoothstep(0.74, 0.84, h));

  return CloudMediumSample(extinction, clamp(params.albedo, vec3f(0.0), vec3f(1.0)), vec3f(0.0), materialAo);
}
