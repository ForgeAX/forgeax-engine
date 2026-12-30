// Typed ShadingModel contract shared between the 4-BGL core pipeline and
// macro-driven shading model WGSL modules (e.g., Single-Layer Water, mediums, hair, eye).

struct KernelShadingSurface {
  visible: bool,
  baseColor: vec3<f32>,
  normalWS: vec3<f32>,
  roughness: f32,
  metallic: f32,
  f0Dielectric: vec3<f32>,
  dielectricF90: f32,
  ao: f32,
  emissive: vec3<f32>,
  alpha: f32,
};

struct KernelShadingIndirectInput {
  worldPos: vec3<f32>,
  n: vec3<f32>,
  v: vec3<f32>,
  ndotv: f32,
  roughness: f32,
  ao: f32,
  isFront: bool,
  hasEnv: bool,
  dynamicGiOpaqueGi: bool,
  baseDiff: vec3<f32>,
  f0Dielectric: vec3<f32>,
  dielectricF90: f32,
  surfaceDfg: vec2<f32>,
  baseHemiRaw: vec3<f32>,
  baseHemiIrr: vec3<f32>,
  envIrrOut: vec3<f32>,
  probeIrr: vec3<f32>,
  probeBlend: f32,
  dynamicGiTrGi: vec4<f32>,
  planarRefl: vec4<f32>,
};
