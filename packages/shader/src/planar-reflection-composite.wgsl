#import forgeax_pbr::planar_reflection::{PlanarReflectionUniform, samplePlanarGlossy}
#ifdef PLANAR_PACKED_GBUFFER
#import forgeax_pbr::gbuffer::{standardGBufferValid, decodeStandardGBufferNormal, decodeStandardReflectance, decodeStandardGBufferReflectance}
#endif

struct PlanarUniforms {
  inv_view_proj: mat4x4<f32>,
  inv_view: mat4x4<f32>,
  refl_view_proj: mat4x4<f32>,
  // xyz: camera pos, w: normalMode (0=view, 1=view-packed, 2=world)
  cam_mode: vec4<f32>,
  // xyz: unit plane normal, w: plane distance
  plane: vec4<f32>,
  // x: distFadeStart, y: distFadeEnd, z: cosAngleFadeEnd, w: cosAngleFadeStart
  fade: vec4<f32>,
  // x: distortion, y: intensity, z: maxRoughness, w: enabled
  params: vec4<f32>,
  // x: mipLevelCount, y: exposure, z: 0, w: 0
  mip_exposure: vec4<f32>,
  // xyz: fogColor, w: fogMode
  fog_params0: vec4<f32>,
  // x: density, y: heightFalloff, z: near, w: far
  fog_params1: vec4<f32>,
  // x: maxOpacity, yzw: unused
  fog_params2: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_planar: PlanarUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
#ifdef PLANAR_MSAA_DEPTH
@group(0) @binding(2) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(2) var t_depth: texture_depth_2d;
#endif
#ifdef PLANAR_PACKED_GBUFFER
@group(0) @binding(3) var t_normal_packed: texture_2d<u32>;
@group(0) @binding(4) var t_gbuf_albedo: texture_2d<u32>;
@group(0) @binding(5) var t_planar: texture_2d<f32>;
@group(0) @binding(6) var s_lin: sampler;
@group(0) @binding(7) var t_gbuf_specular: texture_2d<u32>;
#else
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(5) var t_planar: texture_2d<f32>;
@group(0) @binding(6) var s_lin: sampler;
@group(0) @binding(7) var t_diffuse: texture_2d<f32>;
#endif

fn eval_display_fog_factor(world_pos: vec3<f32>) -> f32 {
  let fog_mode = u32(max(u_planar.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return 0.0;
  }
  let delta = world_pos - u_planar.cam_mode.xyz;
  let dist = length(delta);
  let density = max(u_planar.fog_params1.x, 0.0);
  let falloff = max(u_planar.fog_params1.y, 0.0);
  let f_near = u_planar.fog_params1.z;
  let f_far = max(u_planar.fog_params1.w, f_near + 0.001);
  let max_op = saturate(u_planar.fog_params2.x);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let rho = density * exp(clamp(-falloff * u_planar.cam_mode.y, -60.0, 60.0));
    let t_h = clamp(falloff * delta.y, -60.0, 60.0);
    let h_int = select((1.0 - exp(-t_h)) / t_h, 1.0 - t_h * 0.5 + t_h * t_h / 6.0, abs(t_h) < 0.001);
    fog_f = 1.0 - exp(-clamp(rho * dist * h_int, 0.0, 80.0));
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = saturate((dist - f_near) / (f_far - f_near));
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  return saturate(fog_f) * max_op;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  if (u_planar.params.w < 0.5) {
    return base_col;
  }

#ifdef PLANAR_MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return base_col;
  }

#ifdef PLANAR_PACKED_GBUFFER
  let n_dims = vec2<i32>(textureDimensions(t_normal_packed, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let packed_n = textureLoad(t_normal_packed, np, 0).rg;
  if (!standardGBufferValid(packed_n)) {
    return base_col;
  }
  let nr = decodeStandardGBufferNormal(packed_n);
  let world_n = nr.xyz;
  let roughness = saturate(nr.w);
  let a_dims = vec2<i32>(textureDimensions(t_gbuf_albedo, 0));
  let ap = clamp(vec2<i32>(in.uv * vec2<f32>(a_dims)), vec2<i32>(0), a_dims - vec2<i32>(1));
  let albedo_metallic = decodeStandardReflectance(textureLoad(t_gbuf_albedo, ap, 0).r);
  let albedo = albedo_metallic.rgb;
  let metallic = saturate(albedo_metallic.a);
  let s_dims = vec2<i32>(textureDimensions(t_gbuf_specular, 0));
  let sp = clamp(vec2<i32>(in.uv * vec2<f32>(s_dims)), vec2<i32>(0), s_dims - vec2<i32>(1));
  let refl_dec = decodeStandardGBufferReflectance(albedo_metallic, textureLoad(t_gbuf_specular, sp, 0).r, packed_n);
  let surface_f0 = refl_dec.response.rgb;
#else
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    return base_col;
  }

  let n_mode = u32(u_planar.cam_mode.w + 0.5);
  var world_n = raw_n;
  if (n_mode == 0u) {
    world_n = (u_planar.inv_view * vec4<f32>(raw_n, 0.0)).xyz;
  } else if (n_mode == 1u) {
    world_n = (u_planar.inv_view * vec4<f32>(raw_n * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  }
  let wn_len = length(world_n);
  if (wn_len < 1e-4) {
    return base_col;
  }
  world_n = world_n / wn_len;

  let r_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let rp = clamp(vec2<i32>(in.uv * vec2<f32>(r_dims)), vec2<i32>(0), r_dims - vec2<i32>(1));
  let mr = textureLoad(t_metal_rough, rp, 0);
  let metallic = saturate(mr.r);
  let roughness = saturate(mr.g);
  let diff_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
  let diff_p = clamp(vec2<i32>(in.uv * vec2<f32>(diff_dims)), vec2<i32>(0), diff_dims - vec2<i32>(1));
  let albedo = textureLoad(t_diffuse, diff_p, 0).rgb;
  let surface_f0 = mix(vec3<f32>(0.04), albedo, metallic);
#endif

  let mip_count = max(u_planar.mip_exposure.x, 1.0);
  let is_mipped = mip_count > 1.0;
  let max_rough = max(u_planar.params.z, 0.05);
  if (!is_mipped && roughness >= max_rough) {
    return base_col;
  }

  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = u_planar.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);

  let plane_n = u_planar.plane.xyz;
  let plane_dist = abs(dot(plane_n, wp) + u_planar.plane.w);
  let dist_fade = 1.0 - smoothstep(u_planar.fade.x, max(u_planar.fade.y, u_planar.fade.x + 1e-4), plane_dist);
  if (dist_fade <= 1e-4) {
    return base_col;
  }

  let n_align = dot(world_n, plane_n);
  let angle_fade = smoothstep(u_planar.fade.z, max(u_planar.fade.w, u_planar.fade.z + 1e-4), n_align);
  if (angle_fade <= 1e-4) {
    return base_col;
  }

  let view_dir = normalize(u_planar.cam_mode.xyz - wp);
  let distortion = u_planar.params.x;
  var has_lookup = false;
  var lookup_uv = vec2<f32>(0.5);
  let normal_tilt_sq = dot(world_n - plane_n, world_n - plane_n);
  let eff_distortion = distortion * smoothstep(2.0e-6, 1.0e-5, normal_tilt_sq);
  if (eff_distortion > 1e-5) {
    let probe = u_planar.refl_view_proj * vec4<f32>(wp + reflect(-view_dir, world_n) * eff_distortion, 1.0);
    if (probe.w > 1e-4) {
      lookup_uv = vec2<f32>(probe.x / probe.w * 0.5 + 0.5, 0.5 - probe.y / probe.w * 0.5);
      has_lookup = true;
    }
  }
  if (!has_lookup) {
    let clip = u_planar.refl_view_proj * vec4<f32>(wp, 1.0);
    if (clip.w <= 1e-4) {
      return base_col;
    }
    let r_ndc = clip.xyz / clip.w;
    lookup_uv = vec2<f32>(r_ndc.x * 0.5 + 0.5, 0.5 - r_ndc.y * 0.5);
  }
  let edge_dist = min(min(lookup_uv.x, 1.0 - lookup_uv.x), min(lookup_uv.y, 1.0 - lookup_uv.y));
  let edge_fade = smoothstep(0.0, 0.03, edge_dist);
  if (edge_fade <= 0.0) {
    return base_col;
  }

  let rough_fade = select(1.0 - smoothstep(0.2, max(max_rough, 0.3), roughness), 1.0, is_mipped);
  let ndotv = saturate(dot(world_n, view_dir));
  let f0 = surface_f0;
  let fresnel = f0 + (vec3<f32>(1.0) - f0) * pow(1.0 - ndotv, 5.0);
  let weight = saturate(dist_fade * angle_fade * rough_fade * edge_fade * u_planar.params.y);

  let planar_u = PlanarReflectionUniform(
    u_planar.refl_view_proj,
    u_planar.plane,
    vec4<f32>(u_planar.params.w, distortion, mip_count, 0.0),
    vec4<f32>(0.0),
  );
  let refl_sample = samplePlanarGlossy(planar_u, t_planar, s_lin, lookup_uv, world_n, view_dir, roughness);
  let refl_cov = saturate(refl_sample.a);
  let refl_col = select(vec3<f32>(0.0), max(refl_sample.rgb, vec3<f32>(0.0)) / max(refl_cov, 1e-4), refl_cov > 1e-4);
  let refl_weight = weight * refl_cov;
  let fog_f = eval_display_fog_factor(wp);
  let t_view = 1.0 - fog_f;
  let fog_inscatter = u_planar.fog_params0.rgb * u_planar.mip_exposure.y * fog_f;
  let lit_fogged = base_col.rgb - fog_inscatter;
  let refl_fogged = refl_col * fresnel * t_view;
  let out_rgb = mix(lit_fogged, refl_fogged, refl_weight) + fog_inscatter;
  return vec4<f32>(out_rgb, base_col.a);
}
