#define_import_path sea_finishing::hand_skin
#import forgeax_material::parameters::{material}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn hash3(p: vec3<f32>) -> f32 {
  return fract(sin(dot(p, vec3<f32>(127.1, 311.7, 74.7))) * 43758.5453);
}

fn noise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(hash3(i), hash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x);
  let b = mix(hash3(i + vec3<f32>(0.0, 1.0, 0.0)), hash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x);
  let c = mix(hash3(i + vec3<f32>(0.0, 0.0, 1.0)), hash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x);
  let d = mix(hash3(i + vec3<f32>(0.0, 1.0, 1.0)), hash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x);
  return mix(mix(a, b, u.y), mix(c, d, u.y), u.z);
}

fn jointMask(p: vec3<f32>) -> f32 {
  let wrist = (p.y - material.wristCenter) / material.wristWidth;
  let knuckle = (p.y - material.knuckleCenter) / material.knuckleWidth;
  return clamp(exp(-wrist*wrist) + exp(-knuckle*knuckle), 0.0, 1.0);
}

fn fold(p: vec3<f32>) -> f32 {
  let warp = noise3(p * material.mottleScale * 3.0) * material.wrinkleWarp;
  let phase = p.y * material.wrinkleScale + p.x * material.wrinkleScale * 0.12 + warp * 6.28318530718;
  let broken = smoothstep(0.35, 0.7, noise3(p * material.mottleScale * 5.0 + vec3<f32>(17.0, 3.0, 11.0)));
  return pow(0.5 + 0.5 * sin(phase), 12.0) * jointMask(p) * broken;
}

fn height(p: vec3<f32>, poreFilter: f32, foldFilter: f32) -> f32 {
  return (noise3(p * material.poreScale) - 0.5) * material.poreHeight * poreFilter
    - fold(p) * material.wrinkleHeight * foldFilter;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let p = input.positionOS;
  let footprint = max(length(dpdx(p)), length(dpdy(p)));
  let poreFilter = 1.0 - smoothstep(0.3, 1.0, footprint * material.poreScale);
  let foldFilter = 1.0 - smoothstep(1.0, 3.14159265359, footprint * material.wrinkleScale);
  let mottling = noise3(p * material.mottleScale);
  let pores = (noise3(p * material.poreScale) - 0.5) * poreFilter;
  let crease = fold(p) * foldFilter;
  let palm = 1.0 - smoothstep(-0.012, 0.012, p.z);
  let base = mix(material.skinBase, material.palmColor, palm * material.palmStrength);
  let warmth = jointMask(p) * material.warmStrength;
  let color = mix(base, material.warmColor, warmth)
    * (1.0 + (mottling - 0.5) * material.mottleStrength + pores * material.poreColorStrength - crease * material.wrinkleColorStrength);
  let e = material.normalEpsilon;
  let gradient = vec3<f32>(
    height(p + vec3<f32>(e, 0.0, 0.0), poreFilter, foldFilter) - height(p - vec3<f32>(e, 0.0, 0.0), poreFilter, foldFilter),
    height(p + vec3<f32>(0.0, e, 0.0), poreFilter, foldFilter) - height(p - vec3<f32>(0.0, e, 0.0), poreFilter, foldFilter),
    height(p + vec3<f32>(0.0, 0.0, e), poreFilter, foldFilter) - height(p - vec3<f32>(0.0, 0.0, e), poreFilter, foldFilter)
  ) / (2.0 * e);
  let n = normalize(input.vertexNormalWS);
  let worldGradient = input.objectToWorld * gradient;
  let normal = normalize(n - (worldGradient - n * dot(n, worldGradient)) * material.normalStrength);
  let roughness = clamp(material.roughness + (mottling - 0.5) * material.roughnessVariation, 0.0, 1.0);
  return SurfaceData(color, normal, 0.0, roughness, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
