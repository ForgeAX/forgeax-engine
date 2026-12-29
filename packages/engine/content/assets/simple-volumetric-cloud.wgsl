// Built-in 3D volumetric cloud medium aligned with UE 5.9.0 M_SimpleVolumetricCloud and
// VolumetricCloud.usf:
//   - Smooth quintic improved gradient Perlin noise (2D macro weather & 3D base/detail)
//   - Exact C0-continuous 3x3x3 inverted Worley billow & detail erosion (no cell seams)
//   - Isotropic domain-warped 2D weather coverage + smooth vertical altitude profile + upper anvil veil
//   - Height-scaled coordinate warp + linear edge-weighted erosion + near-camera distance fade
//   - Exact VolumetricCloud.usf:954 bottom-to-top skylight visibility gradient

fn svcHashU32(x: u32) -> u32 {
  var h = x;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

fn svcHashCell2(i: vec2i) -> u32 {
  let hx = bitcast<u32>(i.x) * 374761393u;
  let hy = bitcast<u32>(i.y) * 668265263u;
  return svcHashU32(hx ^ hy);
}

fn svcHashCell3(i: vec3i) -> u32 {
  let hx = bitcast<u32>(i.x) * 374761393u;
  let hy = bitcast<u32>(i.y) * 668265263u;
  let hz = bitcast<u32>(i.z) * 2147483647u;
  return svcHashU32((hx ^ hy) ^ hz);
}

fn svcHash33(i: vec3i) -> vec3f {
  let h0 = svcHashCell3(i);
  let h1 = svcHashU32(h0 ^ 0x9e3779b9u);
  let h2 = svcHashU32(h1 ^ 0x85ebca6bu);
  return vec3f(f32(h0 & 0x00ffffffu), f32(h1 & 0x00ffffffu), f32(h2 & 0x00ffffffu)) * (1.0 / 16777216.0);
}

fn svcQuintic2(f: vec2f) -> vec2f {
  return f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
}

fn svcQuintic3(f: vec3f) -> vec3f {
  return f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
}

fn svcGrad2(hash: u32, p: vec2f) -> f32 {
  let h = hash & 7u;
  let u = select(p.y, p.x, h < 4u);
  let v = select(p.x, p.y, h < 4u);
  let s0 = select(u, -u, (h & 1u) != 0u);
  let s1 = select(v, -v, (h & 2u) != 0u);
  return select((s0 + s1) * 0.70710678, s0, h < 4u);
}

// Ken Perlin's improved 12-edge 3D gradient dot product.
fn svcGrad3(hash: u32, p: vec3f) -> f32 {
  let h = hash & 15u;
  let u = select(p.y, p.x, h < 8u);
  let v = select(select(p.z, p.x, h == 12u || h == 14u), p.y, h < 4u);
  return select(u, -u, (h & 1u) != 0u) + select(v, -v, (h & 2u) != 0u);
}

fn svcPerlin2(p: vec2f) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let u = svcQuintic2(f);
  // Evaluate each lattice gradient once. Keep X as the low bit so the
  // interpolation order stays X, Y, Z when evaluating a volume slice.
  var corners: vec4f;
  for (var k = 0; k < 4; k++) {
    let offset = vec2i(k & 1, k >> 1);
    corners[k] = svcGrad2(svcHashCell2(i + offset), f - vec2f(offset));
  }
  return mix(mix(corners.x, corners.y, u.x), mix(corners.z, corners.w, u.x), u.y);
}

fn svcPerlin3(p: vec3f) -> f32 {
  let i = vec3i(floor(p));
  let f = fract(p);
  let u = svcQuintic3(f);
  var corners: array<f32, 8>;
  for (var k = 0; k < 8; k++) {
    let offset = vec3i(k & 1, (k >> 1) & 1, k >> 2);
    corners[k] = svcGrad3(svcHashCell3(i + offset), f - vec3f(offset));
  }
  let nx00 = mix(corners[0], corners[1], u.x);
  let nx10 = mix(corners[2], corners[3], u.x);
  let nx01 = mix(corners[4], corners[5], u.x);
  let nx11 = mix(corners[6], corners[7], u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

// Exact C0-continuous 3x3x3 inverted F1 3D Worley billow field (zero integer cell seams).
fn svcWorleyBillow3(p: vec3f) -> f32 {
  let i = vec3i(floor(p));
  let f = fract(p);
  var minDistSq = 4.0;
  for (var z = -1; z <= 1; z += 1) {
    for (var y = -1; y <= 1; y += 1) {
      for (var x = -1; x <= 1; x += 1) {
        let offset = vec3i(x, y, z);
        let jitter = svcHash33(i + offset) * 0.8 + vec3f(0.1);
        let d = vec3f(f32(x), f32(y), f32(z)) + jitter - f;
        minDistSq = min(minDistSq, dot(d, d));
      }
    }
  }
  return clamp(1.0 - sqrt(minDistSq), 0.0, 1.0);
}

// 4-octave isotropic rotated gradient Perlin fBM matching the reference layout spectral weights.
fn svcWeatherFbm(p: vec2f) -> f32 {
  let rot = mat2x2f(0.8, 0.6, -0.6, 0.8);
  var q = p;
  let w0 = svcPerlin2(q);
  q = rot * q * 2.02 + vec2f(19.3, -11.7);
  let w1 = svcPerlin2(q);
  q = rot * q * 2.03 + vec2f(-7.1, 23.9);
  let w2 = svcPerlin2(q);
  q = rot * q * 2.01 + vec2f(13.7, 9.1);
  let w3 = svcPerlin2(q);
  return w0 * 0.64 + w1 * 0.21 + w2 * 0.10 + w3 * 0.05;
}

fn svcRemap(value: f32, oldMin: f32, oldMax: f32) -> f32 {
  return clamp((value - oldMin) / max(oldMax - oldMin, 1e-4), 0.0, 1.0);
}

fn evaluateVolume(context: VolumeContext, params: VolumeParameters, conservative: vec4f) -> VolumeSample {
  let h = clamp(context.heightFraction, 0.0, 1.0);
  if (params.extinctionPerMeter <= 0.0 || params.coverage <= 0.0) {
    return VolumeSample(vec3f(0.0), clamp(params.albedo, vec3f(0.0), vec3f(1.0)), vec3f(0.0), 1.0);
  }

  let windPos = context.positionMeters - context.timeSeconds * params.windVelocity;
  let coverage = clamp(params.coverage, 0.0, 1.0);
  let anvilBias = clamp(params.anvilBias, 0.0, 1.0);
  let weatherScale = max(params.weatherScaleMeters, 1000.0);

  // Isotropic 2D domain-warped macro weather coverage & cloud-type variation.
  let weatherUv = windPos.xz / weatherScale;
  let weatherWarp = vec2f(
    svcPerlin2(weatherUv * 1.15 + vec2f(4.2, -2.7)),
    svcPerlin2(weatherUv * 1.15 + vec2f(-8.1, 5.4)),
  ) * 0.42;
  let weatherField = clamp(0.5 + 0.95 * svcWeatherFbm(weatherUv + weatherWarp), 0.0, 1.0);
  let weatherType = clamp(0.5 + 0.78 * svcPerlin2(weatherUv * 0.72 + vec2f(-12.3, 8.6)), 0.0, 1.0);
  let coverageThreshold = 0.69 - coverage * 0.48;
  let localCoverage = smoothstep(coverageThreshold, coverageThreshold + 0.37, weatherField);

  // Smooth shell top/bottom taper so clouds never clip hard against h = 0 or h = 1.
  let shellGate = smoothstep(0.0, 0.03, h) * (1.0 - smoothstep(0.95, 1.0, h));

  // Lower/mid cumulus & stratocumulus vertical altitude envelope.
  let baseFade = smoothstep(0.03, 0.14, h);
  let topHeight = mix(0.46, 0.84, clamp(localCoverage * 0.62 + weatherType * 0.38, 0.0, 1.0));
  let topFade = 1.0 - smoothstep(topHeight * 0.48, topHeight, h);
  let verticalProfile = baseFade * topFade * shellGate;

  // Optically soft isotropic upper anvil / high-altitude wispy veil controlled by anvilBias.
  var cirrusDensity = 0.0;
  if (anvilBias > 0.02 && h > 0.62 && h < 0.97) {
    let cirrusEnv = smoothstep(0.62, 0.78, h) * (1.0 - smoothstep(0.86, 0.97, h));
    let cirrusUv = (windPos.xz + vec2f(h * 160.0, -h * 90.0)) / (weatherScale * 0.72);
    let cirrusWarp = vec2f(
      svcPerlin2(cirrusUv * 1.35 + vec2f(3.1, -6.4)),
      svcPerlin2(cirrusUv * 1.35 + vec2f(-5.2, 2.9)),
    ) * 0.48;
    let cirrusField = clamp(0.5 + 0.95 * svcWeatherFbm(cirrusUv + cirrusWarp), 0.0, 1.0);
    let cirrusThreshold = mix(0.62, 0.42, coverage);
    let cirrusMask = smoothstep(cirrusThreshold, cirrusThreshold + 0.34, cirrusField);
    cirrusDensity = cirrusMask * cirrusEnv * anvilBias * 0.24;
  }

  var cumulusDensity = 0.0;
  if (verticalProfile > 1e-4 && localCoverage > 1e-3) {
    // Perlin-Worley billowy cumulus base shape with UE-proportioned vertical frequency ratio
    // (medium.wgsl:123 & reference-textures.ts:151): 3-octave quintic Perlin carved by 3x3x3 Worley.
    let shapeScale = max(params.shapeScaleMeters, 200.0);
    let shapePos = vec3f(windPos.x, windPos.y * 1.85, windPos.z) / shapeScale;
    let p0 = svcPerlin3(shapePos);
    let p1 = svcPerlin3(shapePos * 2.03 + vec3f(11.3, 5.7, -9.1));
    let p2 = svcPerlin3(shapePos * 4.07 + vec3f(-6.2, 13.4, 7.8));
    let perlinFbm = clamp(0.5 + 0.85 * (p0 * 0.54 + p1 * 0.30 + p2 * 0.16), 0.0, 1.0);
    let worleyBase = svcWorleyBillow3(shapePos * 1.65 + vec3f(2.7, -1.4, 3.9));
    let baseShape = svcRemap(perlinFbm, (1.0 - worleyBase) * 0.68, 1.0);
    cumulusDensity = svcRemap(baseShape * verticalProfile, 1.0 - localCoverage, 1.0);

    // Height-scaled coordinate warp + multi-frequency Worley-Perlin linear edge erosion (no step sharpening).
    if (cumulusDensity > 1e-4 && detail && params.erosionStrength > 1e-4) {
      let detailScale = max(params.detailScaleMeters, 50.0);
      let heightScale = 0.05 + h * 0.95;
      let hWarp = 2.0 * abs(heightScale - 0.5);
      let warpOffset = vec3f(p1, p2, p0) * 0.52 * vec3f(heightScale, hWarp * hWarp, heightScale);
      let detailPos = vec3f(windPos.x, windPos.y * 1.65, windPos.z) / detailScale + warpOffset;
      let wDetail = svcWorleyBillow3(detailPos);
      let pFine1 = clamp(0.5 + 0.82 * svcPerlin3(detailPos * 2.15 + vec3f(-9.1, 3.8, -4.7)), 0.0, 1.0);
      let pFine2 = clamp(0.5 + 0.82 * svcPerlin3(detailPos * 4.35 + vec3f(7.4, -5.2, 13.1)), 0.0, 1.0);
      let detailFbm = wDetail * 0.56 + pFine1 * 0.28 + pFine2 * 0.16;
      let erosionWeight = clamp(params.erosionStrength, 0.0, 1.0) * mix(0.42, 0.92, smoothstep(0.06, 0.60, h));
      let erosionAmt = (1.0 - detailFbm) * erosionWeight * (1.0 - cumulusDensity * 0.34);
      cumulusDensity = svcRemap(cumulusDensity, erosionAmt, 1.0);
    }
  }

  // Smooth near-camera distance fade over 0..500 m (matches cloud_distance_fade).
  let distanceFade = min(1.0, length(context.cameraRelativeMeters) * 0.002);
  let extinction = max(cumulusDensity, cirrusDensity) * params.extinctionPerMeter * distanceFade;
  if (extinction <= 1e-6) {
    return VolumeSample(vec3f(0.0), clamp(params.albedo, vec3f(0.0), vec3f(1.0)), vec3f(0.0), 1.0);
  }

  // Exact UE 5.9.0 VolumetricCloud.usf:954 SkyLightCloudBottomVisibility + CloudSampleNormAltitudeInLayer.
  let skyLightBottomVisibility = 1.0 - clamp(params.ambientOcclusion, 0.0, 1.0);
  let materialAo = saturate(skyLightBottomVisibility + h);

  return VolumeSample(
    vec3f(extinction),
    clamp(params.albedo, vec3f(0.0), vec3f(1.0)),
    vec3f(0.0),
    materialAo,
  );
}
