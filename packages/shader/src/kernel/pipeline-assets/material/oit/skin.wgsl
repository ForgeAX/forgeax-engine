
const PI: f32 = 3.1415927;
__FX_TPL_0__
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
@group(0) @binding(1) var t_albedo: texture_2d<f32>;
@group(0) @binding(2) var s_albedo: sampler;
@group(0) @binding(3) var<uniform> u_scene: FallbackSceneUniform;
@group(0) @binding(4) var t_normal: texture_2d<f32>;
@group(0) @binding(5) var t_metallic_roughness: texture_2d<f32>;
@group(0) @binding(6) var t_emissive: texture_2d<f32>;
@group(0) @binding(7) var t_occlusion: texture_2d<f32>;
@group(0) @binding(8) var t_shadow_csm: texture_depth_2d_array;
@group(0) @binding(9) var s_shadow: sampler_comparison;
@group(0) @binding(10) var t_contact_mask: texture_2d<f32>;__FX_TPL_1__
@group(0) @binding(12) var t_env_cube: texture_cube<f32>;
@group(0) @binding(13) var t_cluster_data: texture_2d<u32>;
@group(0) @binding(15) var t_ssao_mask: texture_2d<f32>;
@group(0) @binding(22) var t_shadow_spot: texture_depth_2d_array;__FX_TPL_2____FX_TPL_3__

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) v_color: vec4<f32>,
  @location(5) world_b: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,__FX_TPL_4__
) -> VsOut {
__FX_TPL_5__
  let wp = model_mat * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;
  let has_vcolor = tangent.w > 1.5;
  let v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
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
__FX_TPL_17__
__FX_TPL_18__
__FX_TPL_19__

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

fn shade_uniform_pbr_oit(in: VsOut, is_front: bool) -> vec4<f32> {
  let mat_uv = fb_transform_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  if (dot(u_scene.clip_plane.xyz, u_scene.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_scene.clip_plane.xyz) + u_scene.clip_plane.w < 0.0) {
    discard;
  }
  let mat_flags = u32(max(u_draw.pbr_params.w, 0.0) + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);
  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);
  let mip_bias = clamp(u_scene.shadow_pcss_params.w, -16.0, 15.99);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, mip_bias);
  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, mip_bias).xyz;
  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, mip_bias);
  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, mip_bias).rgb;
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, mip_bias);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_col = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_draw.albedo.rgb * v_col.rgb;
  let alpha = clamp(eff_tex_a * u_draw.albedo.a * v_col.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {
    discard;
  }
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let is_unlit = (mat_flags & 8u) != 0u;
  var lit_raw = base * u_scene.camera_pos_exposure.w;
  if (!is_unlit) {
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
    if ((mat_flags & 4u) != 0u) {
      n = decode_tangent_normal(n_sample_raw, u_draw.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);
    }
    let roughness = clamp(u_draw.pbr_params.x * mr_tex.g, 0.045, 1.0);
    let metallic = clamp(u_draw.pbr_params.y * mr_tex.b, 0.0, 1.0);
    let ao = mix(1.0, occ_tex, clamp(u_draw.emissive_occ.w, 0.0, 1.0));
    let emissive = u_draw.emissive_occ.rgb * emissive_tex;

    let v_raw = u_scene.camera_pos_exposure.xyz - in.world_pos;
    let v_len = length(v_raw);
    let v_persp = select(vec3<f32>(0.0, 0.0, 1.0), v_raw / v_len, v_len > 1e-5);
    let vp_row3 = vec3<f32>(u_scene.view_proj[0].w, u_scene.view_proj[1].w, u_scene.view_proj[2].w);
    let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
    let ortho_raw = vec3<f32>(u_scene.view_proj[0].z, u_scene.view_proj[1].z, u_scene.view_proj[2].z);
    let ortho_len = length(ortho_raw);
    let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
    let v = select(v_persp, v_ortho, is_ortho);
    let ndotv = max(dot(n, v), 1e-4);
    let spec_int = f32(u_draw.light_meta.y) * 0.001;
    let f0_dielectric = vec3<f32>(0.04) * spec_int;
    let dielectric_f90 = clamp(spec_int, 0.0, 1.0);
    let spec_f90 = mix(dielectric_f90, 1.0, metallic);
    let f0 = mix(f0_dielectric, base, metallic);

    let recv_shadow = u_draw.normal_extra.w > 0.5;
    var fb_dir_shadow = 1.0;
    if (recv_shadow && u_scene.shadow_params.x > 0.5) {
      fb_dir_shadow = fb_sample_dir_shadow(in.world_pos, geom_n, in.pos.xy);
    }

    var direct = vec3<f32>(0.0);
    var primary_dir_done = false;
    let fb_cl_active = u_scene.cluster_grid.x > 0u;
    var fb_cl_dir_count: u32 = 0u;
    var fb_cl_range = vec2<u32>(0u, 0u);
    if (fb_cl_active) {
      fb_cl_dir_count = u_scene.cluster_grid.w;
      fb_cl_range = fb_cluster_cell_range(in.world_pos);
    }
    let light_count = min(u32(max(u_scene.ground_color_light_count.w, 0.0) + 0.5), 32u);
    let fb_total_iters = select(light_count, fb_cl_dir_count + fb_cl_range.y, fb_cl_active);
    let fb_filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
    let fb_extra_flags = u32(max(u_scene.shadow_pcss_params.z, 0.0) + 0.5);
    let want_solar_trans = ((fb_filter_flags & 16384u) != 0u) || ((fb_extra_flags & 2u) != 0u);
    for (var li = 0u; li < fb_total_iters; li = li + 1u) {
      var lt: FallbackLight;
      var lt_meta = vec4<u32>(0xffffffffu, 0u, 0u, 0u);
      if (fb_cl_active) {
        var cl_idx: u32 = 0u;
        if (li < fb_cl_dir_count) {
          cl_idx = fb_load_cluster_word(u_scene.cluster_tex_meta.z + li);
        } else {
          cl_idx = fb_load_cluster_word(u_scene.cluster_tex_meta.y + fb_cl_range.x + (li - fb_cl_dir_count));
        }
        lt_meta = fb_load_cluster_light_meta(cl_idx);
        if ((lt_meta.x & u_draw.light_meta.x) == 0u) {
          continue;
        }
        lt = fb_load_cluster_light(cl_idx);
      } else {
        lt_meta = u_scene.light_channels[li];
        if ((lt_meta.x & u_draw.light_meta.x) == 0u) {
          continue;
        }
        lt = u_scene.lights[li];
      }
      let kind = u32(max(lt.meta_inner_decay.x, 0.0) + 0.5);
      if (kind == 3u) {
__FX_TPL_20__
        continue;
      }
      var l_dir = vec3<f32>(0.0, 1.0, 0.0);
      var atten = 1.0;
      var dir_solar = vec3<f32>(1.0);
      if (kind == 0u) {
        let ld_len = length(lt.direction_intensity.xyz);
        l_dir = select(vec3<f32>(0.0, 1.0, 0.0), -lt.direction_intensity.xyz / ld_len, ld_len > 1e-5);
        if (!primary_dir_done) {
          primary_dir_done = true;
          if (u_scene.shadow_params.x > 0.5 && recv_shadow) {
            atten = atten * mix(1.0, fb_dir_shadow, clamp(u_scene.shadow_params.y, 0.0, 1.0));
          }
          if (want_solar_trans) {
            dir_solar = fb_eval_solar_transmittance(in.world_pos, l_dir);
          }
        }
      } else {
        let to_l = lt.position_range.xyz - in.world_pos;
        let raw_dist_sq = dot(to_l, to_l);
        let dist_sq = max(raw_dist_sq, 1e-4);
        l_dir = to_l / sqrt(dist_sq);
        let decay = lt.meta_inner_decay.z;
        let rng = lt.position_range.w;
        let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
        atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
        if (kind == 2u) {
          let sd_len = length(lt.direction_intensity.xyz);
          let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), lt.direction_intensity.xyz / sd_len, sd_len > 1e-5);
          let cos_a = dot(-l_dir, spot_dir);
          let outer_c = lt.color_outer_cos.w;
          let inner_c = max(lt.meta_inner_decay.y, outer_c + 0.001);
          atten = atten * smoothstep(outer_c, inner_c, cos_a);
          if (lt_meta.y > 0u && recv_shadow) {
            let sp_vis = fb_sample_spot_shadow(lt_meta.y - 1u, in.world_pos, geom_n);
            atten = atten * mix(1.0, sp_vis, clamp(lt.meta_inner_decay.w, 0.0, 1.0));
          }
        }
      }
      let radiance = lt.color_outer_cos.rgb * lt.direction_intensity.w * atten * dir_solar;
      direct = direct + eval_pbr_brdf(n, v, l_dir, base, f0, 1.0, roughness, metallic, ndotv) * radiance;
    }

    let hemi = mix(u_scene.ground_color_light_count.rgb, u_scene.sky_color_intensity.rgb, n.y * 0.5 + 0.5);
    let r2 = roughness * roughness;
    let off_smooth = clamp(1.0 - r2, 0.0, 1.0);
    let r_dir = normalize(mix(n, reflect(-v, n), off_smooth * (sqrt(off_smooth) + r2)));
    let sky_i = u_scene.sky_color_intensity.w;
    var env_rad = u_scene.sky_color_intensity.rgb * sky_i;
    var env_irr = hemi * sky_i;
    if (u_scene.fog_params2.y > 0.5) {
      let max_mip = max(u_scene.fog_params2.z, 0.0);
      let is_pmrem = u_scene.fog_params2.y > 1.5;
      let spec_max_mip = select(max_mip, max(max_mip - 1.0, 0.0), is_pmrem);
      let r_clamped = clamp(roughness, 0.0, 1.0);
      let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
      let ibl_scale = max(u_scene.fog_params2.w, 0.0) * max(u_draw.normal_extra.z, 0.0);
      env_rad = textureSampleLevel(t_env_cube, s_albedo, r_dir, spec_mip).rgb * ibl_scale;
      env_irr = textureSampleLevel(t_env_cube, s_albedo, n, max_mip).rgb * ibl_scale;
    }
__FX_TPL_21__    let ambient = eval_ibl_multiscatter(base, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, 1.0);
    lit_raw = (ambient + direct + emissive) * u_scene.camera_pos_exposure.w;
  }

  let lit_air = fb_apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  let hdr = select(fb_apply_fog(lit_air, in.world_pos, is_additive), lit_air, skip_fog);
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  return vec4<f32>(lit_safe, alpha);
}

@fragment
fn fs_oit(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_uniform_pbr_oit(in, is_front);
  return oit_emit_straight(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}

@fragment
fn fs_oit_premultiplied(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_uniform_pbr_oit(in, is_front);
  return oit_emit_premultiplied(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}
