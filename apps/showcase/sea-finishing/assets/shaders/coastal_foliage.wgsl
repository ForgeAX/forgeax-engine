#define_import_path sea_finishing::coastal_foliage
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
  let p = input.positionWS * material.foliageScale;
  let n = normalize(input.vertexNormalWS);
  let uv = vec2<f32>(p.x + p.y, p.z - p.y);
  let footprint = max(length(dpdx(uv)), length(dpdy(uv)));
  let filtered = 1.0 - smoothstep(0.5, 2.2, footprint);
  let leaves = (noise(uv) * 2.0 - 1.0) * filtered;
  let fineLeaves = (noise(uv * 2.3 + vec2<f32>(7.1, 3.9)) * 2.0 - 1.0) * filtered * 0.45;
  let clusters = noise(uv * 0.17);
  let perturbation = vec3<f32>(sin(p.z + p.y), cos(p.x + p.z), sin(p.y - p.x));
  let normal = normalize(n + (perturbation - n * dot(perturbation, n)) * (material.foliageNormalStrength * 1.25) * filtered);
  // Volumetric canopy shading: warm sunlit crown tops vs cool deep shaded undersides
  let upness = clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
  let canopyTint = mix(vec3<f32>(0.56, 0.68, 0.62), vec3<f32>(1.16, 1.18, 0.86), smoothstep(0.15, 0.88, upness));
  let variation = 1.0 + (leaves + fineLeaves + clusters - 0.5) * material.foliageContrast;
  let color = material.leafColor * canopyTint * variation;
  return SurfaceData(color, normal, 0.0, material.leafRoughness, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
