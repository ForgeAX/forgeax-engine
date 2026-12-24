
const PI: f32 = 3.141592654;
struct DrawUniform {
  world: mat4x4<f32>,
  albedo: vec4<f32>,
  emissive_occ: vec4<f32>,
  pbr_params: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  light_meta: vec4<u32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  mat_clip_plane: vec4<f32>,
};
struct FallbackLight {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  meta_inner_decay: vec4<f32>,
};
struct FallbackSceneUniform {
  view_proj: mat4x4<f32>,
  camera_pos_exposure: vec4<f32>,
  sky_color_intensity: vec4<f32>,
  ground_color_light_count: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
  fog_params2: vec4<f32>,
  clip_plane: vec4<f32>,
  cascade_vp: array<mat4x4<f32>, 4>,
  cascade_atlas_rect: array<vec4<f32>, 4>,
  cascade_splits: vec4<f32>,
  // x = texelX, y = texelY, z = depthBias, w = normalBias
  shadow_meta: vec4<f32>,
  // x = cascadeCount (0..4), y = shadowIntensity, z = filterProfile | flags, w = hasContactMask (0|1)
  shadow_params: vec4<f32>,
  lights: array<FallbackLight, 32>,
  light_channels: array<vec4<u32>, 32>,
  atmo_aerial: array<vec4<f32>, 7>,
  view_mat: mat4x4<f32>,
  cluster_grid: vec4<u32>,
  cluster_near_far_log_vp: vec4<f32>,
  cluster_tex_meta: vec4<u32>,
  direct_output_params: vec4<f32>,
  ssr_prev_view_proj: mat4x4<f32>,
  ssr_params: vec4<f32>,
  ssr_proj_meta: vec4<f32>,
  // x = tan(sunAngularRadius), y = maxPenumbraTexels, z = extraFlags (bit0 extOpaqueFog, bit1 solarTrans), w = surfaceMipBias
  shadow_pcss_params: vec4<f32>,
  clip_planes_ext: array<vec4<f32>, 5>,
  translated_world_origin: vec4<f32>,
};
__FX_TPL_0__
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
__FX_TPL_34__
@group(0) @binding(3) var<uniform> u_scene: FallbackSceneUniform;
@group(0) @binding(8) var t_shadow_csm: texture_depth_2d_array;
@group(0) @binding(9) var s_shadow: sampler_comparison;
@group(0) @binding(10) var t_contact_mask: texture_2d<f32>;__FX_TPL_1__
@group(0) @binding(12) var t_env_cube: texture_cube<f32>;
@group(0) @binding(13) var t_cluster_data: texture_2d<u32>;__FX_TPL_2__
@group(0) @binding(15) var t_ssao_mask: texture_2d<f32>;
@group(0) @binding(22) var t_shadow_spot: texture_depth_2d_array;__FX_TPL_3____FX_TPL_4____FX_TPL_5__

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) v_color: vec4<f32>,
  @location(5) world_b: vec3<f32>,
  @location(6) local_pos: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,__FX_TPL_6__
) -> VsOut {
__FX_TPL_7__
  let wp = model_mat * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  o.local_pos = pos;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;
  let has_vcolor = tangent.w > 1.5;
  let v_alpha = select(1.0, select(1.0, saturate(tangent.w - 3.0), tangent.w >= 2.5), has_vcolor);
  o.v_color = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(tangent.xyz, v_alpha), has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (model_mat * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    o.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    o.world_b = cross(o.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    o.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    o.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }
  return o;
}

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

__FX_TPL_18__

__FX_TPL_19__
__FX_TPL_20__
__FX_TPL_21__
__FX_TPL_22__
fn fb_load_cluster_texel(texel: u32) -> vec4<u32> {
  let width = max(textureDimensions(t_cluster_data).x, 1u);
  return textureLoad(t_cluster_data, vec2<i32>(i32(texel % width), i32(texel / width)), 0);
}

fn fb_load_cluster_word(word: u32) -> u32 {
  return fb_load_cluster_texel(word >> 2u)[word & 3u];
}

fn fb_load_cluster_light(index: u32) -> FallbackLight {
  let first = index * 5u;
  return FallbackLight(
    bitcast<vec4<f32>>(fb_load_cluster_texel(first)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 1u)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 2u)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 3u)),
  );
}

fn fb_load_cluster_light_meta(index: u32) -> vec4<u32> {
  return fb_load_cluster_texel(index * 5u + 4u);
}

fn fb_cluster_cell_range(world_pos: vec3<f32>) -> vec2<u32> {
  let gx = u_scene.cluster_grid.x;
  let gy = u_scene.cluster_grid.y;
  let gz = u_scene.cluster_grid.z;
  let near_z = u_scene.cluster_near_far_log_vp.x;
  let log_far = u_scene.cluster_near_far_log_vp.z;
  let clip = u_scene.view_proj * vec4<f32>(world_pos, 1.0);
  let inv_w = 1.0 / max(abs(clip.w), 1e-6);
  let ndc_x = clamp(clip.x * inv_w, -1.0, 1.0);
  let ndc_y = clamp(clip.y * inv_w, -1.0, 1.0);
  let view_z = (u_scene.view_mat * vec4<f32>(world_pos, 1.0)).z;
  let cx = clamp(u32(max(floor((ndc_x * 0.5 + 0.5) * f32(gx)), 0.0)), 0u, gx - 1u);
  let cy = clamp(u32(max(floor((ndc_y * 0.5 + 0.5) * f32(gy)), 0.0)), 0u, gy - 1u);
  var cz: u32 = 0u;
  if (view_z < -near_z && log_far > 0.0) {
    let raw_slice = floor(log(-view_z / near_z) / log_far * f32(gz));
    cz = min(u32(max(raw_slice, 0.0)), gz - 1u);
  }
  let cell = cz * gy * gx + cy * gx + cx;
  let grid_base = u_scene.cluster_tex_meta.x + cell * 2u;
  return vec2<u32>(fb_load_cluster_word(grid_base), fb_load_cluster_word(grid_base + 1u));
}

__FX_TPL_23__

__FX_TPL_24__
@fragment
fn __FX_TPL_25__(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
__FX_TPL_35__
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);

__FX_ALPHA_HASH__
  if (dot(u_scene.clip_plane.xyz, u_scene.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_scene.clip_plane.xyz) + u_scene.clip_plane.w < 0.0) {
    discard;
  }
  for (var _fci: u32 = 0u; _fci < 5u; _fci = _fci + 1u) {
    let _fcp = u_scene.clip_planes_ext[_fci];
    if (dot(_fcp.xyz, _fcp.xyz) > 0.0 && dot(in.world_pos, _fcp.xyz) + _fcp.w < 0.0) {
      discard;
    }
  }
  if (dot(u_draw.mat_clip_plane.xyz, u_draw.mat_clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_draw.mat_clip_plane.xyz) + u_draw.mat_clip_plane.w < 0.0) {
    discard;
  }
__FX_TPL_36__
__FX_DRAW_BASE__
  let fb_filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
  let fb_extra_flags = u32(max(u_scene.shadow_pcss_params.z, 0.0) + 0.5);
  let external_opaque_fog = __FX_TPL_26__;
__FX_LIGHT_BEGIN__
__FX_TPL_44__
  var n = geom_n;
__FX_TPL_37__
  let fb_normal_spread = __FX_TPL_38__;
  var roughness = clamp(specularAntiAliasedRoughness(max(u_draw.pbr_params.x * mr_tex.g, 0.045), fb_normal_spread), 0.045, 1.0);
  let metallic = saturate(u_draw.pbr_params.y * mr_tex.b);
__FX_TPL_27__
  var ao = mix(1.0, occ_tex, u_draw.emissive_occ.w);
__FX_TPL_28__
  let emissive = u_draw.emissive_occ.rgb * emissive_tex;

  let v_raw = u_scene.camera_pos_exposure.xyz - in.world_pos;
  let v_len = length(v_raw);
  let v_persp = select(vec3<f32>(0.0, 0.0, 1.0), v_raw / v_len, v_len > 1e-5);
  let vp_row3 = vec3<f32>(u_scene.view_proj[0].w, u_scene.view_proj[1].w, u_scene.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  // Reverse-Z orthographic projection maps near -> 1 and far -> 0, so +row2(view_proj) points toward the camera.
  let ortho_raw = vec3<f32>(u_scene.view_proj[0].z, u_scene.view_proj[1].z, u_scene.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 1e-4);
  let spec_int = f32(u_draw.light_meta.y) * 0.001;
  let fb_kd_f0_d = vec3<f32>(u_draw.physical3.w);
  var f0_dielectric = fb_kd_f0_d;
__FX_TPL_39__
  let dielectric_f90 = saturate(spec_int);
  let spec_f90 = mix(dielectric_f90, 1.0, metallic);
  let f0 = mix(f0_dielectric, base, metallic);
__FX_TPL_40__
  __FX_UNIFORM_DFG_SETUP__
  let fb_kd_omm = max(1.0 - metallic, 0.0);

  let recv_shadow = u_draw.normal_extra.w > 0.5;
  var fb_dir_shadow = 1.0;
  if (recv_shadow && u_scene.shadow_params.x > 0.5) {
    fb_dir_shadow = fb_sample_dir_shadow(in.world_pos, geom_n, in.pos.xy);
  }
__FX_TPL_29__

  var direct = vec3<f32>(0.0);
__FX_TPL_43__

  let hemi = mix(u_scene.ground_color_light_count.rgb, u_scene.sky_color_intensity.rgb, n.y * 0.5 + 0.5);
  let r2 = roughness * roughness;
  var fb_ibl_n = n;
__FX_TPL_41__
  let off_smooth = saturate(1.0 - r2);
  let off_lerp = off_smooth * (sqrt(off_smooth) + r2);
  let r_dir = normalize(mix(fb_ibl_n, reflect(-v, fb_ibl_n), off_lerp));
  let sky_i = u_scene.sky_color_intensity.w;
  var env_rad = u_scene.sky_color_intensity.rgb * sky_i;
  var env_irr = hemi * sky_i;
  if (u_scene.fog_params2.y > 0.5) {
    let max_mip = u_scene.fog_params2.z;
    let is_pmrem = u_scene.fog_params2.y > 1.5;
    let spec_max_mip = select(max_mip, max(max_mip - 1.0, 0.0), is_pmrem);
    let r_clamped = saturate(roughness);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let ibl_scale = u_scene.fog_params2.w * u_draw.normal_extra.z;
    env_rad = textureSampleLevel(t_env_cube, s_albedo, r_dir, spec_mip).rgb * ibl_scale;
    env_irr = textureSampleLevel(t_env_cube, s_albedo, n, max_mip).rgb * ibl_scale;
  }
__FX_TPL_32____FX_TPL_33__
  var ambient = sum_ibl(eval_ibl_multiscatter_dfg(base, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, env_irr, __FX_UNIFORM_DFG__));
  var emissive_out = emissive;
__FX_TPL_42__
  lit_raw = (ambient + direct + emissive_out) * fb_exposure;

  }

__FX_OUTPUT__
}
