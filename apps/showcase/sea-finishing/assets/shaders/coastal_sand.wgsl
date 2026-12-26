#define_import_path sea_finishing::coastal_sand
#import forgeax_material::parameters::{material}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn hash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

fn noise(p: vec2<f32>) -> f32 {
  let cell = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(cell), hash(cell + vec2<f32>(1.0, 0.0)), u.x),
             mix(hash(cell + vec2<f32>(0.0, 1.0)), hash(cell + vec2<f32>(1.0, 1.0)), u.x), u.y);
}

fn fbm2(p: vec2<f32>) -> f32 {
  return noise(p) * 0.65 + noise(p * 2.13 + vec2<f32>(17.3, -11.7)) * 0.35;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let p = input.positionWS.xz;
  let variation = fbm2(p * material.patchScale);
  let phase = p.x * material.rippleScale + (variation - 0.5) * 6.28318530718;
  let rippleFootprint = length(vec2<f32>(dpdx(phase), dpdy(phase)));
  let rippleFilter = 1.0 - smoothstep(1.0, 3.14159265359, rippleFootprint);
  let grainUV = p * material.grainScale;
  let grainFootprint = max(length(dpdx(grainUV)), length(dpdy(grainUV)));
  let grainFilter = 1.0 - smoothstep(0.5, 1.0, grainFootprint);
  let grain = (noise(grainUV) * 2.0 - 1.0) * grainFilter;
  let detail = 1.0 + (variation * 2.0 - 1.0) * material.patchStrength
    + sin(phase) * material.rippleStrength * rippleFilter + grain * material.grainStrength;
  let wetFactor = smoothstep(0.0, 0.95, input.positionWS.y);
  let wet = mix(material.wetDarkening, 1.0, wetFactor);
  let n = normalize(input.vertexNormalWS);
  let tangent = vec3<f32>(1.0, 0.0, 0.0) - n * n.x;
  let sandNormal = normalize(n - tangent * cos(phase) * material.normalStrength * rippleFilter);
  let depth = max(0.0, -input.positionWS.y);
  let flow = input.frameTime * material.causticSpeed;
  let cell = p * material.causticScale;
  let interference = sin(cell.x + sin(cell.y + flow)) * sin(cell.y - sin(cell.x - flow));
  let caustic = pow(1.0 - abs(interference), 12.0) * material.causticStrength
    * smoothstep(0.0, 0.2, depth) * (1.0 - smoothstep(0.0, material.causticDepth, depth));
  // Subtle shell/pebble tideline band where waves meet dry sand
  let pebble = smoothstep(0.55, 0.92, noise(p * 2.6)) * smoothstep(0.1, 0.45, input.positionWS.y) * (1.0 - smoothstep(0.55, 1.25, input.positionWS.y));
  let sandColor = mix(material.color * (detail + caustic) * wet, material.rockColor * 0.92, pebble * 0.35);

  let landVariation = fbm2(p * material.noiseScale);
  let microVar = noise(p * material.noiseScale * 3.7);
  let slope = length(n.xz);
  let stone = smoothstep(material.rockSlopeRange.x, material.rockSlopeRange.y, slope + (landVariation - 0.5) * material.colorVariation);
  let green = mix(material.mossColor, material.grassColor, clamp(landVariation * 0.8 + microVar * 0.25, 0.0, 1.0));
  // Warm sun-dappled meadow highlight on flatter hilltops
  let hilltop = smoothstep(3.0, 10.0, input.positionWS.y) * (1.0 - stone);
  let meadow = mix(green, green * vec3<f32>(1.12, 1.10, 0.86), hilltop * 0.45);
  let soil = mix(meadow, material.soilColor, smoothstep(0.62, 0.98, landVariation) * (1.0 - stone));

  let weights = abs(n) / max(dot(abs(n), vec3<f32>(1.0)), 0.001);
  let xyz = input.positionWS * material.detailScale;
  let landDetail = fbm2(xyz.yz) * weights.x + fbm2(xyz.xz) * weights.y + fbm2(xyz.xy) * weights.z;
  // Layered sedimentary / coastal basalt rock strata on steep cliffs
  let strataPhase = input.positionWS.y * 2.35 + fbm2(p * 0.14) * 4.5;
  let strata = 0.86 + 0.18 * sin(strataPhase) + 0.08 * cos(strataPhase * 2.7);
  let rockShaded = material.rockColor * strata * (0.92 + landDetail * 0.22);
  let landColor = mix(soil * (1.0 + (landDetail - 0.5) * material.colorVariation), rockShaded, stone);

  // Procedural cliff/rock normal perturbation so steep island faces catch crisp sunlight
  let rockFootprint = max(length(dpdx(p * 0.65)), length(dpdy(p * 0.65)));
  let rockFilter = 1.0 - smoothstep(0.6, 2.2, rockFootprint);
  let rockBump = vec3<f32>(
    sin(xyz.z * 2.1 + xyz.y * 1.3),
    cos(strataPhase) * 0.85,
    cos(xyz.x * 2.1 - xyz.y * 1.1)
  );
  let landNormal = normalize(n + (rockBump - n * dot(rockBump, n)) * (0.06 + stone * 0.22) * rockFilter);

  let shoreHeight = input.positionWS.y + (fbm2(p * material.shoreNoiseScale) * 2.0 - 1.0) * material.shoreNoiseAmplitude;
  let coverage = smoothstep(material.shoreHeightRange.x, material.shoreHeightRange.y, shoreHeight);
  let sandRough = mix(0.24, material.sandRoughness, wetFactor);
  let landRough = mix(material.landRoughness, 0.74, stone);
  return SurfaceData(mix(sandColor, landColor, coverage), normalize(mix(sandNormal, landNormal, coverage)), 0.0,
    mix(sandRough, landRough, coverage), vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
