#define_import_path sea_finishing::coastal_land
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

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let p = input.positionWS;
  let n = normalize(input.vertexNormalWS);
  let variation = noise(p.xz * material.noiseScale);
  let slope = length(n.xz);
  let stone = smoothstep(material.rockSlopeRange.x, material.rockSlopeRange.y, slope + (variation - 0.5) * material.colorVariation);
  let green = mix(material.mossColor, material.grassColor, variation);
  let soil = mix(green, material.soilColor, smoothstep(0.65, 1.0, variation) * (1.0 - stone));
  let weights = abs(n) / max(dot(abs(n), vec3<f32>(1.0)), 0.001);
  let detail = noise(p.yz * material.detailScale) * weights.x + noise(p.xz * material.detailScale) * weights.y + noise(p.xy * material.detailScale) * weights.z;
  let color = mix(soil, material.rockColor, stone) * (1.0 + (detail - 0.5) * material.colorVariation);
  return SurfaceData(color, n, 0.0, material.landRoughness, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
