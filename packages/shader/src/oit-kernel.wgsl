// Weighted Blended OIT accumulation pass for RenderKernel.
// Composed directly with canonical constants, `OitOutput`, and `oitDepthWeight`
// from `packages/shader/src/oit.wgsl` (McGuire & Bavoil 2013 eq. 9).

struct OitViewUniform {
  view_proj : mat4x4<f32>,
  view : mat4x4<f32>,
  // xyz: fog color, w: fog mode (0=none, 1=exp, 2=exp2, 3=linear)
  fog_params0 : vec4<f32>,
  // x: density, y: heightFalloff, z: near, w: far
  fog_params1 : vec4<f32>,
  // x: maxOpacity, y: exposure, z: enabled (0|1), w: pad
  fog_params2 : vec4<f32>,
  // xyz: camera world pos, w: sun intensity
  cam_pos : vec4<f32>,
  // xyz: normalized toward-sun direction, w: skylight intensity
  sun_dir : vec4<f32>,
  // xyz: sun linear RGB, w: pad
  sun_color : vec4<f32>,
  // xyz: skylight ambient linear RGB, w: pad
  sky_color : vec4<f32>,
};

struct VsIn {
  @location(0) pos_rough : vec4<f32>,
  @location(1) color : vec4<f32>,
  @location(2) normal_metal : vec4<f32>,
  @location(3) emissive_mode : vec4<f32>,
};

struct VsOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) color : vec4<f32>,
  @location(1) world_pos : vec3<f32>,
  @location(2) view_depth : f32,
  @location(3) normal_metal : vec4<f32>,
  @location(4) emissive_mode : vec4<f32>,
  @location(5) roughness : f32,
};

@group(0) @binding(0) var<uniform> u_oit : OitViewUniform;

const OIT_PI : f32 = 3.14159265359;

@vertex
fn vs_main(v : VsIn) -> VsOut {
  let wp = v.pos_rough.xyz;
  let vp = u_oit.view * vec4<f32>(wp, 1.0);
  var out : VsOut;
  out.pos = u_oit.view_proj * vec4<f32>(wp, 1.0);
  out.color = v.color;
  out.world_pos = wp;
  out.view_depth = max(-vp.z, 0.0);
  out.normal_metal = v.normal_metal;
  out.emissive_mode = v.emissive_mode;
  out.roughness = v.pos_rough.w;
  return out;
}

fn oit_apply_fog(hdr_in : vec3<f32>, world_pos : vec3<f32>, exposure : f32) -> vec3<f32> {
  let fog_mode = u32(max(u_oit.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  let dist = length(world_pos - u_oit.cam_pos.xyz);
  let density = max(u_oit.fog_params1.x, 0.0);
  let falloff = max(u_oit.fog_params1.y, 0.0);
  let f_near = u_oit.fog_params1.z;
  let f_far = max(u_oit.fog_params1.w, f_near + 0.001);
  let max_op = clamp(u_oit.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let h_scale = exp(-max(world_pos.y, 0.0) * falloff);
    fog_f = 1.0 - exp(-dist * density * h_scale);
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = clamp(fog_f, 0.0, 1.0) * max_op;
  let fog_hdr = u_oit.fog_params0.rgb * exposure;
  return mix(hdr_in, fog_hdr, fog_f);
}

fn oit_eval_pbr(
  base_rgb : vec3<f32>,
  world_pos : vec3<f32>,
  raw_normal : vec3<f32>,
  metallic : f32,
  roughness_in : f32,
  emissive : vec3<f32>,
  front_facing : bool,
) -> vec3<f32> {
  let n_len = length(raw_normal);
  var n = select(vec3<f32>(0.0, 1.0, 0.0), raw_normal / max(n_len, 1e-6), n_len > 1e-5);
  if (!front_facing) {
    n = -n;
  }
  let v = normalize(u_oit.cam_pos.xyz - world_pos);
  let ndv = max(dot(n, v), 1e-4);
  let rough = clamp(roughness_in, 0.04, 1.0);
  let a = rough * rough;
  let a2 = a * a;
  let f0 = mix(vec3<f32>(0.04), base_rgb, metallic);
  let diffuse_albedo = base_rgb * (1.0 - metallic);

  var radiance = emissive;

  // Primary directional sun GGX + Lambert direct contribution.
  let sun_int = max(u_oit.cam_pos.w, 0.0);
  if (sun_int > 0.0) {
    let l = normalize(u_oit.sun_dir.xyz);
    let ndl = max(dot(n, l), 0.0);
    if (ndl > 0.0) {
      let h = normalize(v + l);
      let ndh = max(dot(n, h), 0.0);
      let vdh = max(dot(v, h), 0.0);
      let denom_d = ndh * ndh * (a2 - 1.0) + 1.0;
      let d_ggx = a2 / max(OIT_PI * denom_d * denom_d, 1e-6);
      let vis_v = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
      let vis_l = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
      let vis = 0.5 / max(vis_v + vis_l, 1e-5);
      let u = 1.0 - vdh;
      let u2 = u * u;
      let fresnel = f0 + (vec3<f32>(1.0) - f0) * (u2 * u2 * u);
      let spec = min(d_ggx * vis, 65000.0) * fresnel;
      let diff = diffuse_albedo / OIT_PI;
      radiance += (diff + spec) * (u_oit.sun_color.rgb * sun_int * ndl);
    }
  }

  // Skylight hemisphere indirect diffuse + specular Fresnel approximation.
  let sky_int = max(u_oit.sun_dir.w, 0.0);
  if (sky_int > 0.0) {
    let hemi = 0.5 + 0.5 * n.y;
    let ambient_rgb = u_oit.sky_color.rgb * sky_int * mix(0.35, 1.0, hemi);
    let u_v = 1.0 - ndv;
    let u_v2 = u_v * u_v;
    let f_env = f0 + (max(vec3<f32>(1.0 - rough), f0) - f0) * (u_v2 * u_v2 * u_v);
    radiance += (diffuse_albedo * (vec3<f32>(1.0) - f_env) + f_env) * ambient_rgb;
  }

  return max(radiance, vec3<f32>(0.0));
}

@fragment
fn fs_oit(in : VsOut, @builtin(front_facing) front_facing : bool) -> OitOutput {
  let a = clamp(in.color.a, 0.0, 1.0);
  if (!(a > 1e-4) || u_oit.fog_params2.z < 0.5) {
    discard;
  }
  let exposure = max(u_oit.fog_params2.y, 0.0);
  let mode = u32(max(in.emissive_mode.w, 0.0) + 0.5);
  let is_premul = (mode & 1u) != 0u;
  let is_lit = (mode & 2u) != 0u;

  let shaded = select(
    in.color.rgb,
    oit_eval_pbr(
      in.color.rgb,
      in.world_pos,
      in.normal_metal.xyz,
      clamp(in.normal_metal.w, 0.0, 1.0),
      in.roughness,
      in.emissive_mode.xyz,
      front_facing,
    ),
    is_lit,
  );
  let rgb = oit_apply_fog(shaded * exposure, in.world_pos, exposure);

  // Canonical McGuire-Bavoil eq.(9) from `packages/shader/src/oit.wgsl`.
  let w = a * oitDepthWeight(in.view_depth) * OIT_STORAGE_SCALE;
  let premul = select(rgb * a, rgb, is_premul);

  // Shared blend state across both MRT targets (WebGPU & WebGL2 compatible):
  // color: ONE + ONE, alpha: ZERO + ONE_MINUS_SRC_ALPHA.
  // accum (rgba16float): rgb = sum(premul * w), a = prod(1 - a).
  // weight (r16float): r = sum(a * w).
  var out : OitOutput;
  out.accum = vec4<f32>(premul * w, a);
  out.weight = vec4<f32>(a * w, 0.0, 0.0, a);
  return out;
}
