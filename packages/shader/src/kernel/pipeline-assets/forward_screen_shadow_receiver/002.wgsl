
const PI: f32 = 3.1415927;

__FX_TPL_0__

__FX_TPL_1__

__FX_TPL_2__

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

struct SkyShPolynomial {
  coeffs: array<vec4<f32>, 7>,
};

struct ViewSkylightScreenShadow {
  flags: vec4<f32>,
  channels: array<vec4<u32>, 4>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(12) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(29) var forwardScreenSurface: texture_2d<f32>;
@group(0) @binding(34) var<uniform> skySh: SkyShPolynomial;
@group(0) @binding(35) var<uniform> u_view_skylight: ViewSkylightScreenShadow;

@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;__FX_TPL_3__

@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(12) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(2) @binding(13) var s_light_modifier: sampler;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(32) var prefilterMap: texture_2d<f32>;

@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) @interpolate(flat) tint: vec4<f32>,
  @location(4) @interpolate(flat) obj_meta: vec3<u32>,
  @location(5) world_t: vec4<f32>,
  @location(6) v_color: vec3<f32>,
  @location(7) v_alpha: f32,
  @location(8) local_pos: vec3<f32>,
  @location(9) world_b: vec3<f32>,
};

__FX_TPL_4__
@vertex
fn vs_scene_index(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];
  var local_pos = pos;
  var local_n = normal;__FX_TPL_5__
  let model_mat = obj.world;
  let wp = model_mat * vec4<f32>(local_pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  out.local_pos = local_pos;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z) * det_sign;
  let n_len = length(wn);
  out.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  out.uv = uv;
  let has_tint = obj.params0.w > 0.0;
  out.tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  out.obj_meta = vec3<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ~bitcast<u32>(obj.params1.y), bitcast<u32>(obj.params1.x));
  let has_vcolor = tangent.w > 1.5;
  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (model_mat * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    out.world_b = cross(out.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    out.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    out.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }
  return out;
}

__FX_TPL_6__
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

fn lightingChannelsMatch(light_mask: u32, receiver_mask: u32) -> bool {
  return (light_mask & receiver_mask) != 0u;
}

fn kernel_light_in_range(_light_index: u32, _light: SceneLightGpu, _world_pos: vec3<f32>) -> bool {
  return true;
}

fn kernel_cloud_shadow(_to_light: vec3<f32>, _world_pos: vec3<f32>) -> f32 {
  return 1.0;
}

fn screen_shadow_channel(light_idx: u32) -> u32 {
  if (light_idx >= 64u) { return 0u; }
  let vec_idx = light_idx >> 4u;
  let comp_idx = (light_idx >> 2u) & 3u;
  let shift = (light_idx & 3u) * 8u;
  return (u_view_skylight.channels[vec_idx][comp_idx] >> shift) & 0xffu;
}

fn screen_spot_cookie_dir(outgoing: vec3<f32>, light_dir: vec3<f32>, roll: f32) -> vec3<f32> {
  let d_len = length(light_dir);
  let forward = select(vec3<f32>(0.0, -1.0, 0.0), light_dir / d_len, d_len > 1e-6);
  let up_ref = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(forward.y) > 0.99);
  let base_x = normalize(cross(up_ref, forward));
  let base_y = cross(forward, base_x);
  let cr = cos(roll);
  let sr = sin(roll);
  let ax = base_x * cr + base_y * sr;
  let ay = -base_x * sr + base_y * cr;
  let d = normalize(outgoing);
  return vec3<f32>(dot(d, ax), dot(d, ay), dot(d, forward));
}

fn screen_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_modifiers)) { return vec3<f32>(1.0); }
  let modifier = s_light_modifiers[index];
  let cookie_slice = modifier.slices.y;
  if (cookie_slice == 0u && modifier.projection.z == 0.0) { return vec3<f32>(1.0); }
  let outgoing = world_pos - light.position_range.xyz;
  if (dot(outgoing, outgoing) <= 1e-12) { return vec3<f32>(1.0); }
  var cookie = vec3<f32>(1.0);
  if (light.flags_meta.x == 2u && cookie_slice > 0u) {
    let dir = screen_spot_cookie_dir(outgoing, light.direction_intensity.xyz, modifier.projection.x);
    let cos_outer = max(light.color_outer_cos.w, 1e-4);
    let tan_outer = sqrt(max(1.0 - cos_outer * cos_outer, 1e-6)) / cos_outer;
    let denom = max(dir.z * tan_outer, 1e-5);
    let uv = vec2<f32>(0.5 + 0.5 * (dir.x / denom) * modifier.projection.y, 0.5 - 0.5 * (dir.y / denom));
    if (dir.z > 0.0 && uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
      cookie = textureSampleLevel(t_light_cookie, s_light_modifier, uv, cookie_slice - 1u, 0.0).rgb;
    } else {
      cookie = vec3<f32>(0.0);
    }
  }
  let range_term = dot(outgoing, outgoing) * modifier.projection.z;
  let range_factor = clamp(1.0 - range_term * range_term, 0.0, 1.0);
  return cookie * range_factor * range_factor;
}

__FX_TPL_17__

__FX_TPL_18__

@fragment
fn fs_forward_sun_shadow(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let surface_mip_bias = clamp(u_view.surface_mip_bias.x + bitcast<f32>(u_view.view_flags.z), -16.0, 15.99);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, surface_mip_bias);
  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, mat_uv, surface_mip_bias).xyz;
  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, mat_uv, surface_mip_bias);
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, mat_uv, surface_mip_bias);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, mat_uv, surface_mip_bias).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.04), normal_spread), 0.04, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;__FX_TPL_19__
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618034);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
__FX_TPL_20__
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_transparent && !is_no_blending) {
    alpha = 1.0;
  }
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let apply_inline_fog = !skip_fog && (is_transparent || (u_view.view_flags.x & __FX_TPL_21__u) == 0u);
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(unlit_raw, apply_view_fog(unlit_raw, in.world_pos, is_additive), apply_inline_fog);
    let unlit_out = select(unlit_hdr, unlit_hdr * alpha, is_premul);
    return vec4<f32>(kernel_sanitize_signed_hdr(unlit_out), alpha);
  }

  let screen_dims = vec2<i32>(textureDimensions(forwardScreenSurface, 0));
  let screen_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max(screen_dims - vec2<i32>(1), vec2<i32>(0)));
  let screen_vis = textureLoad(forwardScreenSurface, screen_px, 0);

__FX_TPL_22__

  let base_diff = base * (1.0 - transmission);
  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let sky_i = max(u_view.sky_color_intensity.w, 0.0);
  let base_hemi_irr = hemi * sky_i;
  let hemi_kd = eval_dielectric_diffuse_kd(f0_dielectric, dielectric_f90, roughness, metallic, ndotv);
  let screen_ao = select(
    1.0,
    mix(1.0, screen_vis.a, clamp(u_view_skylight.flags.z, 0.0, 1.0)),
    u_view_skylight.flags.y > 0.5 && u_view_skylight.flags.z > 0.0,
  );
  let eff_ao = ao * screen_ao;
  var ambient = base_diff * hemi_kd * base_hemi_irr * eff_ao;
  if (u_view.env_meta.x > 0.0) {
    let ibl_scale = u_view.env_meta.x * max(u_mat.normal_extra.z, 0.0);
    // Off-specular peak direction for GGX IBL (UE 5.8.1 GetOffSpecularPeakReflectionDir).
    let r2 = roughness * roughness;
    let off_smooth = clamp(1.0 - r2, 0.0, 1.0);
    let off_lerp = off_smooth * (sqrt(off_smooth) + r2);
    let r_dir = normalize(mix(n, reflect(-v, n), off_lerp));
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    // CubeUV 2D PMREM lookup matching ibl-sampling.wgsl / ecs-env-sync.ts (Y-flipped).
    let r_dir_pmrem = vec3<f32>(r_dir_rot.x, -r_dir_rot.y, r_dir_rot.z);
    let env_rad = samplePmrem(prefilterMap, s_env_cube, r_dir_pmrem, roughness) * ibl_scale;
    // Full 9-coefficient L0-L2 spherical harmonics irradiance matching shaders.ts, with PMREM diffuse fallback.
    let n_pmrem = vec3<f32>(n_rot.x, -n_rot.y, n_rot.z);
    var env_irr = samplePmrem(prefilterMap, s_env_cube, n_pmrem, 1.0) * ibl_scale;
    let use_sky_sh = skySh.coeffs[6].w > 0.5;
    if (use_sky_sh || u_view.env_sky_sh[6].w > 0.5) {
      var sh = u_view.env_sky_sh;
      if (use_sky_sh) { sh = skySh.coeffs; }
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(dot(sh[0], _sh_lin), dot(sh[1], _sh_lin), dot(sh[2], _sh_lin));
      let _sh_b = vec3<f32>(dot(sh[3], _sh_quad), dot(sh[4], _sh_quad), dot(sh[5], _sh_quad));
      env_irr = max(_sh_a + _sh_b + sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale;
    }
    ambient = ambient + eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, eff_ao, env_rad, env_irr, 1.0);
  } else {
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    if (sky_i > 0.0 && !sky_irradiance_only) {
      let solid_rad = u_view.sky_color_intensity.rgb * sky_i;
      ambient = eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, eff_ao, solid_rad, base_hemi_irr, 1.0);
    }
  }
  let lit_raw = (ambient + direct + emissive) * u_view.camera_pos_exposure.w;
  let fogged = select(lit_raw, apply_view_fog(lit_raw, in.world_pos, is_additive), apply_inline_fog);
  let out_rgb = select(fogged, fogged * alpha, is_premul);
  return vec4<f32>(kernel_sanitize_hdr(out_rgb), alpha);
}
