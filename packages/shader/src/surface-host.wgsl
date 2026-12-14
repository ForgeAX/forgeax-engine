// Canonical ForgeAX Surface Host (.wgsl)
//
// Single shared shading host for standard PBR, ECS custom surfaces, and Three.js TSL NodeMaterials.
// Canonical BindGroup contract (matches kernel-wgpu Scene4BglState):
//   @group(0) GlobalFrameUBO (camera, elapsedTime, lights, exposure/tonemap, env)
//   @group(1) MaterialUBO + material textures/samplers (dirty-written only on explicit revision)
//   @group(2) Scene slabs (objects, skin joints, instance rows, lights, shadows)
//
// Frontends provide `eval_surface(in: SurfaceVertexInput) -> SurfaceOutput`
// and optional `eval_vertex_offset(in: SurfaceVertexInput) -> vec3<f32>`.

struct SurfaceVertexInput {
  world_pos: vec3<f32>,
  world_normal: vec3<f32>,
  world_tangent: vec4<f32>,
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  vertex_color: vec4<f32>,
  front_facing: bool,
};

struct SurfaceOutput {
  base_color: vec3<f32>,
  alpha: f32,
  roughness: f32,
  metalness: f32,
  normal_ws: vec3<f32>,
  emissive: vec3<f32>,
  ao: f32,
  alpha_cutoff: f32,
  unlit: u32,
  tone_mapped: u32,
};

fn default_surface_output(in_v: SurfaceVertexInput) -> SurfaceOutput {
  var s: SurfaceOutput;
  s.base_color = vec3<f32>(1.0, 1.0, 1.0);
  s.alpha = 1.0;
  s.roughness = 0.5;
  s.metalness = 0.0;
  s.normal_ws = normalize(in_v.world_normal);
  s.emissive = vec3<f32>(0.0, 0.0, 0.0);
  s.ao = 1.0;
  s.alpha_cutoff = 0.0;
  s.unlit = 0u;
  s.tone_mapped = 1u;
  return s;
}

fn surface_aces_filmic(x: vec3<f32>) -> vec3<f32> {
  let a = 2.51;
  let b = 0.03;
  let c = 2.43;
  let d = 0.59;
  let e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn surface_linear_to_srgb(linear_rgb: vec3<f32>) -> vec3<f32> {
  let lo = linear_rgb * 12.92;
  let hi = 1.055 * pow(max(linear_rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(lo, hi, linear_rgb > vec3<f32>(0.0031308));
}

const FORGEAX_SURFACE_EVAL_HOOK_SENTINEL: u32 = 0u;

fn surface_should_discard(s: SurfaceOutput) -> bool {
  return s.alpha_cutoff > 0.0 && s.alpha < s.alpha_cutoff;
}

fn shade_surface_direct_ldr(
  s: SurfaceOutput,
  view_dir: vec3<f32>,
  sun_dir: vec3<f32>,
  sun_color: vec3<f32>,
  ambient_color: vec3<f32>,
  exposure: f32,
) -> vec4<f32> {
  var color_linear = s.base_color;
  if (s.unlit == 0u) {
    let n = normalize(s.normal_ws);
    let l = normalize(sun_dir);
    let v = normalize(view_dir);
    let h = normalize(l + v);
    let ndl = max(dot(n, l), 0.0);
    let ndh = max(dot(n, h), 0.0);
    let rough = clamp(s.roughness, 0.04, 1.0);
    let shininess = max(2.0 / (rough * rough) - 2.0, 1.0);
    let spec_lobe = pow(ndh, shininess) * (0.04 + 0.96 * s.metalness);
    let diffuse = s.base_color * (1.0 - s.metalness) * (ndl * sun_color + ambient_color * s.ao);
    let spec = mix(vec3<f32>(0.04), s.base_color, s.metalness) * spec_lobe * sun_color * ndl;
    color_linear = diffuse + spec + s.emissive;
  } else {
    color_linear = s.base_color + s.emissive;
  }
  var out_rgb = color_linear;
  if (s.tone_mapped != 0u) {
    out_rgb = surface_linear_to_srgb(surface_aces_filmic(color_linear * exposure));
  }
  return vec4<f32>(out_rgb, s.alpha);
}
