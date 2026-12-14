
const PI: f32 = 3.1415927;

__FX_TPL_0__
__FX_TPL_1__
struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};
struct LightTreeNode {
  box_min: vec3<f32>,
  skip: u32,
  box_max: vec3<f32>,
  light: u32,
};
struct SceneLightModifier {
  axis_x: vec4<f32>,
  axis_y: vec4<f32>,
  projection: vec4<f32>,
  slices: vec4<u32>,
};
struct SkyShPolynomial { coeffs: array<vec4<f32>, 7> };
struct ViewSkylightScreenShadow {
  flags: vec4<f32>,
  channels: array<vec4<u32>, 4>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(12) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(29) var forwardScreenSurface: texture_2d<f32>;
@group(0) @binding(34) var<uniform> skySh: SkyShPolynomial;
@group(0) @binding(35) var<uniform> u_view_skylight: ViewSkylightScreenShadow;
__FX_TPL_2__
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;__FX_TPL_3__
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(12) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(2) @binding(13) var s_light_modifier: sampler;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(32) var prefilterMap: texture_2d<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_4__
__FX_TPL_5__
__FX_TPL_6__
fn d_ggx(ndoth: f32, alpha_r: f32) -> f32 {
  let a2 = max(alpha_r * alpha_r, 1e-6);
  let denom = (ndoth * a2 - ndoth) * ndoth + 1.0;
  return min(a2 / max(PI * denom * denom, 1e-12), 65000.0);
}
fn v_ggx_smith_correlated(ndotv: f32, ndotl: f32, alpha_r: f32) -> f32 {
  let a2 = max(alpha_r * alpha_r, 1e-6);
  let ggx_v = ndotl * sqrt(a2 + (1.0 - a2) * ndotv * ndotv);
  let ggx_l = ndotv * sqrt(a2 + (1.0 - a2) * ndotl * ndotl);
  return 0.5 / max(ggx_v + ggx_l, 1e-5);
}
fn kernel_f_schlick(cos_theta: f32, f0: vec3<f32>, f90: f32) -> vec3<f32> {
  let u = clamp(1.0 - cos_theta, 0.0, 1.0);
  let u2 = u * u;
  return f0 + (vec3<f32>(f90) - f0) * (u2 * u2 * u);
}
fn evalDistanceAttenuation(dist_sq: f32, inv_range_sq: f32, decay: f32, min_dist_sq: f32) -> f32 {
  var win = 1.0;
  if (inv_range_sq > 0.0) {
    let r2 = dist_sq * inv_range_sq;
    let f = clamp(1.0 - r2 * r2, 0.0, 1.0);
    win = f * f;
  }
  if (decay <= 0.0) { return win; }
  return win / pow(max(dist_sq, min_dist_sq), 0.5 * decay);
}
struct PunctualSpecSource { l: vec3<f32>, energy: f32 };
fn punctual_specular_source(l: vec3<f32>, _to_l: vec3<f32>, _src: vec4<f32>, _n: vec3<f32>, _v: vec3<f32>, _a: f32) -> PunctualSpecSource {
  return PunctualSpecSource(l, 1.0);
}
fn screen_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  let idx = light_index + 1u;
  if (idx >= arrayLength(&s_light_modifiers)) { return vec3<f32>(1.0); }
  let m = s_light_modifiers[idx];
  let outgoing = world_pos - light.position_range.xyz;
  let r_term = dot(outgoing, outgoing) * m.projection.z;
  let r_fac = clamp(1.0 - r_term * r_term, 0.0, 1.0);
  let _unused_cookie = textureDimensions(t_light_cookie, 0);
  let _unused_sky = skySh.coeffs[0].x;
  return vec3<f32>(r_fac * r_fac);
}
__FX_TPL_7__
__FX_TPL_8__
__FX_TPL_9__
__FX_TPL_10__
__FX_TPL_11__
__FX_TPL_12__
__FX_TPL_13__
__FX_TPL_14__
__FX_TPL_15__
__FX_TPL_16__
__FX_TPL_17__

@fragment
fn __FX_TPL_18__(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
__FX_TPL_19__
__FX_TPL_20__
__FX_TPL_21__
  if ((mat_flags & 8u) != 0u) {
    return finalize_forward_output((base + emissive) * u_view.camera_pos_exposure.w, alpha, in.world_pos, in.pos.xy, mat_flags, true);
  }
__FX_TPL_22__
__FX_TPL_23__
}
