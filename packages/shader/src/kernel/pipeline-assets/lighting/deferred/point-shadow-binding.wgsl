
const PI: f32 = 3.1415927;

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

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var t_gbuf_normal: texture_2d<u32>;
@group(1) @binding(1) var t_gbuf_specular: texture_2d<u32>;
@group(1) @binding(2) var t_gbuf_albedo: texture_2d<u32>;
@group(1) @binding(3) var t_gbuf_context: texture_2d<u32>;
@group(1) @binding(4) var t_gbuf_receiver: texture_2d<u32>;
@group(1) @binding(6) var t_screen_ao: texture_2d<f32>;
@group(1) @binding(7) var s_deferred: sampler;
@group(1) @binding(8) var t_scene_depth: texture_depth_2d;
#ifdef DEFERRED_CAPSULE_SHADOWS
@group(1) @binding(13) var<storage, read> s_capsules: array<vec4<f32>>;
@group(1) @binding(14) var<storage, read> s_capsule_tiles: array<u32>;
#endif
#ifdef DEFERRED_DIRECT_DFG_LUT
@group(1) @binding(16) var t_direct_dfg_lut: texture_2d<f32>;
#endif
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
#ifndef DEFERRED_DIRECTIONAL_VSM
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
#endif
@group(2) @binding(3) var s_shadow: sampler_comparison;
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;
#ifdef DEFERRED_POINT_SHADOW
@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;
#endif
@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;
@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;
@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;
@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

#ifdef DEFERRED_SINGLE_LIGHT_SCREEN_MASK
struct DeferredSingleLightVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) light_index: u32,
};

@vertex
fn vs_standard_deferred_single(@builtin(vertex_index) idx: u32, @builtin(instance_index) inst: u32) -> DeferredSingleLightVsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: DeferredSingleLightVsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  o.light_index = inst;
  return o;
}
#else
@vertex
fn vs_standard_deferred(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
#endif

fn deferred_thin_surface_transmission(signed_ndotl: f32, vdotl: f32, is_two_sided_foliage: bool) -> f32 {
  if (is_two_sided_foliage) {
    let wrap = saturate((0.5 - signed_ndotl) / 2.25);
    return wrap * d_ggx(saturate(-vdotl), 0.6);
  }
  return max(-signed_ndotl, 0.0) * (1.0 / PI);
}

@fragment
fn DEFERRED_FRAGMENT_ENTRY(in: DEFERRED_VS_INPUT) -> DEFERRED_RETURN_TYPE {
  let px = vec2<i32>(in.pos.xy);
  let is_compact = (u_view.view_flags.x & 1024u) != 0u;
  let packed_normal = textureLoad(t_gbuf_normal, px, 0).rg;
  let b_word = textureLoad(t_gbuf_specular, px, 0).r;
  let compact_shading_model = (b_word >> 24u) & 15u;
  if (is_compact) {
    if (!compactGBufferLit(b_word)) {
      return DEFERRED_ZERO_RETURN;
    }
  } else if (!standardGBufferValid(packed_normal) || fullGBufferSingleLayerWater(packed_normal)) {
    return DEFERRED_ZERO_RETURN;
  }
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return DEFERRED_ZERO_RETURN;
  }
  let dims = vec2<f32>(textureDimensions(t_gbuf_normal, 0));
  let uv_px = in.pos.xy / max(dims, vec2<f32>(1.0));
  let ndc = vec4<f32>(uv_px.x * 2.0 - 1.0, 1.0 - uv_px.y * 2.0, depth, 1.0);
  let world_h = u_view.inv_view_proj * ndc;
  let world_pos = world_h.xyz / max(abs(world_h.w), 1e-6) * select(-1.0, 1.0, world_h.w >= 0.0);

  let compact_no_aux = (u_view.view_flags.x & 4096u) != 0u;
  let ctx_words = textureLoad(t_gbuf_context, px, 0).rg;
  var n: vec3<f32>;
  var roughness: f32;
  var mat_ao: f32;
  var base: vec3<f32>;
  var metallic: f32;
  var f0_dielectric: vec3<f32>;
  var dielectric_f90: f32;
  var spec_f90: f32;
  var f0: vec3<f32>;
  var recv_shadow = true;
  var skip_fog = false;
  var probe_row = 0u;
  var geom_n: vec3<f32>;
  var light_channels = 0xffffffffu;
  var sss_profile = 0u;
  var diffuse_trans = vec4<f32>(0.0);
  var is_two_sided_foliage = false;
  var colored_sss_active = false;
  var colored_sss_preintegrated = false;
  var colored_sss_color = vec3<f32>(0.0);
  var colored_sss_opacity = 0.0;
  var clearcoat_factor = 0.0;
  var clearcoat_rough = 0.045;
  if (is_compact) {
    let a_word = packed_normal.x;
    n = decodeStandardGBufferNormal(vec2<u32>(a_word, 0u)).xyz;
    let b_u = unpack4x8unorm(b_word);
    let c_u = unpack4x8unorm(textureLoad(t_gbuf_albedo, px, 0).r);
    metallic = b_u.r;
    f0_dielectric = vec3<f32>(b_u.g * 0.08);
    roughness = max(b_u.b, 0.04);
    base = decodeCompactBaseColor(c_u.rgb);
    mat_ao = c_u.a;
    f0 = mix(f0_dielectric, base, metallic);
    dielectric_f90 = saturate(f0_dielectric.g * 50.0);
    spec_f90 = mix(dielectric_f90, 1.0, metallic);
    let obj_flags = (a_word >> 30u) & 3u;
    recv_shadow = (obj_flags & 1u) != 0u;
    skip_fog = (obj_flags & 2u) != 0u;
    probe_row = 0u;
    geom_n = n;
    let custom_d = ctx_words.r;
    if (compact_shading_model == COMPACT_SUBSURFACE_PROFILE) {
      sss_profile = custom_d;
    } else if (compact_shading_model == COMPACT_CLEAR_COAT) {
      let cc_u = unpack4x8unorm(custom_d);
      clearcoat_factor = cc_u.x;
      clearcoat_rough = clamp(cc_u.y, 0.045, 1.0);
    } else if (compact_shading_model == COMPACT_TWO_SIDED_FOLIAGE) {
      diffuse_trans = decodeCompactDiffuseTransmission(b_word, custom_d);
      is_two_sided_foliage = ((b_word >> 24u) & COMPACT_TWO_SIDED_FOLIAGE_WRAP_BIT) != 0u;
    } else if (compactGBufferColoredSubsurface(b_word)) {
      let sss_u = unpack4x8unorm(custom_d);
      colored_sss_active = true;
      const COMPACT_PREINTEGRATED_SKIN: u32 = 3u;
      colored_sss_preintegrated = compact_shading_model == COMPACT_PREINTEGRATED_SKIN || compactGBufferPreintegratedSkin(b_word);
      colored_sss_color = sss_u.rgb * sss_u.rgb;
      colored_sss_opacity = sss_u.a;
    }
    if (!compact_no_aux) {
      light_channels = textureLoad(t_gbuf_receiver, px, 0).r;
    }
  } else {
    let nr = decodeStandardGBufferNormal(packed_normal);
    n = nr.xyz;
    roughness = max(nr.w, 0.04);
    mat_ao = standardGBufferOcclusion(packed_normal);
    let albedo_metallic = decodeStandardReflectance(textureLoad(t_gbuf_albedo, px, 0).r);
    base = albedo_metallic.rgb;
    metallic = albedo_metallic.a;
    let refl = decodeStandardGBufferReflectance(albedo_metallic, b_word, packed_normal);
    f0_dielectric = refl.dielectricSpecular.rgb;
    dielectric_f90 = refl.dielectricSpecular.a;
    spec_f90 = mix(dielectric_f90, 1.0, metallic);
    f0 = refl.response.rgb;
    let ctx = ctx_words.r;
    recv_shadow = (ctx & STANDARD_GBUFFER_NO_RECEIVE_BIT) == 0u;
    skip_fog = (ctx & 0x100000u) != 0u;
    probe_row = ctx & 0x0fffffu;
    let recv_raw = textureLoad(t_gbuf_receiver, px, 0).rg;
    geom_n = decodeStandardReceiverNormal(recv_raw.x);
    light_channels = recv_raw.y;
    if ((packed_normal.y & (STANDARD_GBUFFER_SUBSURFACE_BIT | STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT)) != 0u) {
      let sss_u = unpack4x8unorm(ctx_words.g);
      colored_sss_active = true;
      colored_sss_preintegrated = (packed_normal.y & STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT) != 0u;
      colored_sss_color = sss_u.rgb * sss_u.rgb;
      colored_sss_opacity = sss_u.a;
    } else if ((packed_normal.y & (STANDARD_GBUFFER_SINGLE_LAYER_WATER_BIT | STANDARD_GBUFFER_CLEAR_COAT_BIT)) == STANDARD_GBUFFER_CLEAR_COAT_BIT) {
      let cc_u = unpack4x8unorm(ctx_words.g);
      clearcoat_factor = cc_u.x;
      clearcoat_rough = clamp(cc_u.y, 0.045, 1.0);
    } else {
      sss_profile = ctx_words.g;
      diffuse_trans = decodeStandardDiffuseTransmission(packed_normal.y, ctx_words.g);
      is_two_sided_foliage = diffuse_trans.a > 0.0 && (packed_normal.y & STANDARD_GBUFFER_TWO_SIDED_FOLIAGE_BIT) != 0u;
    }
  }

  let diffuse_to_subsurface = !colored_sss_active && standardSubsurfaceActive(sss_profile);
  let trans_albedo = diffuse_trans.a * (1.0 - metallic) * diffuse_trans.rgb;
  let front_diff_base = select(base * (1.0 - diffuse_trans.a), base, is_two_sided_foliage);
  let diffuse_albedo = select(front_diff_base, vec3<f32>(1.0), diffuse_to_subsurface);

  let ao_dims = textureDimensions(t_screen_ao, 0);
#ifdef DEFERRED_SINGLE_LIGHT_SCREEN_MASK
  let screen_ao = 1.0;
#else
  let screen_ao = select(
    1.0,
    textureLoad(t_screen_ao, clamp(px, vec2<i32>(0), vec2<i32>(ao_dims) - vec2<i32>(1)), 0).r,
    ao_dims.x > 1u || ao_dims.y > 1u,
  );
#endif
  let ao = min(mat_ao, screen_ao);
  if (colored_sss_active) {
#ifdef DEFERRED_PREINTEGRATED_SKIN
    // Subsurface direct backscatter uses material AO only (matching Forward); screen-space AO applies to indirect lighting.
    setSubsurfaceMaterial(colored_sss_color, colored_sss_opacity, mat_ao, colored_sss_preintegrated);
#else
    /* subsurface plugin disabled */
#endif
  }

  let to_cam = u_view.camera_pos_exposure.xyz - world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 0.001);

#ifdef DEFERRED_DIRECT_DFG_LUT
  let _dfg = deferred_direct_dfg(roughness, ndotv, !is_compact && (packed_normal.x & STANDARD_GBUFFER_V2_DIRECT_DFG_BIT) != 0u);
#else
  let _dfg = env_approximate_dfg(roughness, ndotv);
#endif
  let _ess = max(_dfg.x + _dfg.y, 1e-4);
  let ms_comp = vec3<f32>(1.0) + f0 * (1.0 / _ess - 1.0);
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
    saturate((f0 - base * metallic) / max(kd_one_minus_m, 1e-4)),
    kd_one_minus_m > 1e-3,
  );
  let shadow_idx = u_view.light_meta.z;
  let transmits = diffuse_trans.a > 0.0;

  var direct_diff_irr = vec3<f32>(0.0);
  var direct_spec = vec3<f32>(0.0);
  var direct_area = vec3<f32>(0.0);
  var direct_trans = vec3<f32>(0.0);
  var contact_applied = false;
#ifdef DEFERRED_SINGLE_LIGHT_SCREEN_MASK
  let lf_screen_mask = textureLoad(t_screen_ao, clamp(px, vec2<i32>(0), vec2<i32>(ao_dims) - vec2<i32>(1)), 0).rgb;
  if (!any(lf_screen_mask > vec3<f32>(0.0))) {
    return DEFERRED_ZERO_RETURN;
  }
  for (var _single_iter: u32 = 0u; _single_iter < 1u; _single_iter = 1u) {
    let i = in.light_index;
    if (i >= arrayLength(&s_lights)) {
      break;
    }
    let light = s_lights[i];
#else
  let _cl_active = s_cluster_data[0u] > 0u;
  var _cl_dir_count: u32 = 0u;
  var _cl_dir_offset: u32 = 16u;
  var _cl_idx_offset: u32 = 16u;
  var _cl_range = vec2<u32>(0u, 0u);
  if (_cl_active) {
    _cl_dir_count = s_cluster_data[10u];
    _cl_dir_offset = s_cluster_data[9u];
    _cl_idx_offset = s_cluster_data[8u];
    _cl_range = kernel_cluster_cell_range(in.pos.xy, world_pos);
  }
  let _cl_total = _cl_dir_count + _cl_range.y;
  var i_at: u32 = 0u;
  loop {
    var i: u32 = 0u;
    if (_cl_active) {
      if (i_at >= _cl_total) { break; }
      if (i_at < _cl_dir_count) {
        i = s_cluster_data[_cl_dir_offset + i_at];
      } else {
        i = s_cluster_data[_cl_idx_offset + _cl_range.x + (i_at - _cl_dir_count)];
      }
      i_at = i_at + 1u;
    } else {
      if (i_at == 0xffffffffu) { break; }
      let i_node = s_light_tree[i_at];
      let i_node_in = all(world_pos >= i_node.box_min) && all(world_pos <= i_node.box_max);
      var i_next = select(i_node.skip, i_at + 1u, i_node_in && i_node.light == 0xffffffffu);
      if (i_next <= i_at) {
        i_next = 0xffffffffu;
      }
      i_at = i_next;
      if (!i_node_in || i_node.light == 0xffffffffu) {
        continue;
      }
      i = i_node.light;
    }
    if (kernel_light_is_deferred_screen_space(i)) {
      continue;
    }
    let light = s_lights[i];
#endif
    if (!lightingChannelsMatch(light.flags_meta.w, light_channels)) {
      continue;
    }
    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    var sss_trans_vis = 1.0;
    var dir_solar_trans = vec3<f32>(1.0);
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, world_pos)) {
        continue;
      }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = light.extra;
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
      let two_sided = (light.flags_meta.z & 1u) != 0u;
      rect_color = eval_rect_area_ltc_standard(
        n, v, world_pos, diffuse_albedo, f0, spec_f90, roughness, metallic,
        light.position_range.xyz, half_w, half_h, lcol, two_sided,
      );
      if (diffuse_to_subsurface) {
        let rect_diff_irr = eval_rect_area_ltc_diffuse(
          n, v, world_pos, vec3<f32>(1.0), metallic,
          light.position_range.xyz, half_w, half_h, lcol, two_sided,
        );
#ifdef DEFERRED_SINGLE_LIGHT_SCREEN_MASK
        direct_diff_irr = direct_diff_irr + rect_diff_irr * (lf_screen_mask * kernel_light_modifiers_only(i, light, world_pos));
#else
        direct_diff_irr = direct_diff_irr + rect_diff_irr * kernel_light_modulation(i, light, world_pos);
#endif
        rect_color = max(rect_color - rect_diff_irr, vec3<f32>(0.0));
      }
      if (transmits) {
        rect_color = rect_color + eval_rect_area_ltc_diffuse(
          -n, v, world_pos, trans_albedo, 0.0,
          light.position_range.xyz, half_w, half_h, lcol, two_sided,
        );
      }
      if (!any(rect_color > vec3<f32>(0.0))) {
        continue;
      }
    } else if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      spec_l = l;
DEFERRED_DIRECTIONAL_SHADOW_BODY
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && recv_shadow) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(px, vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }
#ifdef DEFERRED_CAPSULE_SHADOWS
DEFERRED_CAPSULE_SHADOW_CALL
#endif
      if ((u_view.view_flags.x & DEFERRED_SOLAR_TRANSMITTANCE_FLAG) != 0u && u_view.shadow_pcss_params.w >= -0.5 && i == u32(u_view.shadow_pcss_params.w + 0.5)) {
        dir_solar_trans = kernel_eval_solar_transmittance(world_pos, l);
      }
      let cloud_sh = kernel_cloud_shadow(l, world_pos);
      atten = atten * cloud_sh;
      sss_trans_vis = sss_trans_vis * cloud_sh;
    } else {
      let to_light = light.position_range.xyz - world_pos;
      let raw_dist_sq = dot(to_light, to_light);
      let range = light.position_range.w;
      if (range > 0.0 && range < 1e8 && raw_dist_sq >= range * range) {
        continue;
      }
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l = to_light / dist;
      let ps = punctual_specular_source(l, to_light, light.source_ext, n, v, roughness * roughness);
      spec_l = ps.l;
      spec_energy = ps.energy;
      let extra = light.extra;
      let decay = extra.y;
      let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
      if (kind == 2u) {
        let sd_len = length(light.direction_intensity.xyz);
        let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
        let cos_theta = dot(-l, spot_dir);
        let outer_cos = light.color_outer_cos.w;
        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);
        atten = atten * cone;
      }
      if (atten > 0.0 && recv_shadow && (light.flags_meta.y & 1u) != 0u && u_view.light_meta.y != 0u) {
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_layer = u32(p_cast.x);
            let p_sh_int = saturate(extra.z);
            let p_near = max(p_cast.z, 0.02);
            let p_far = max(p_cast.w, p_near + 0.5);
            let p_has_bias = light.direction_intensity.z > 0.5;
            let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
            let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
            let p_sh = sample_point_shadow_pcf(p_layer, light.position_range.xyz, p_near, p_far, world_pos, geom_n, p_bias, p_nbias, in.pos.xy);
            atten = atten * mix(1.0, p_sh, p_sh_int);
          }
        } else if (kind == 2u) {
          let spot_slot = spot_shadow_for(i);
          if (spot_slot >= 0) {
            let sp_sh = decode_light_shadow_params(extra);
            let sp = sample_spot_shadow_pcf(u32(spot_slot), world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);
            if (sp.y > 0.5) {
              atten = atten * mix(1.0, sp.x, sp_sh.x);
            }
          }
        }
      }
    }
    if (kind == 3u || (light.direction_intensity.w > 0.0 && (atten > 0.0 || (colored_sss_active && !colored_sss_preintegrated)))) {
#ifdef DEFERRED_SINGLE_LIGHT_SCREEN_MASK
      let light_mod = (lf_screen_mask * kernel_light_modifiers_only(i, light, world_pos));
#else
      let light_mod = kernel_light_modulation(i, light, world_pos);
#endif
      if (kind == 3u) {
        var rect_vis = 1.0;
        if (recv_shadow && (light.flags_meta.y & 1u) != 0u && u_view.light_meta.y != 0u) {
          let r_slot = spot_shadow_for(i);
          if (r_slot >= 0) {
            let r_to = light.position_range.xyz - world_pos;
            let r_dir = r_to * inverseSqrt(max(dot(r_to, r_to), 1e-8));
            let rp = sample_spot_shadow_pcf(u32(r_slot), world_pos, geom_n, r_dir, u_view.ground_color_bias.w, 0.04, in.pos.xy);
            if (rp.y > 0.5) {
              rect_vis = rp.x;
            }
          }
        }
        direct_area = direct_area + rect_color * light_mod * rect_vis;
      } else if (any(light_mod > vec3<f32>(0.0))) {
        let unshadowed_radiance = light.color_outer_cos.rgb * light.direction_intensity.w * light_mod * dir_solar_trans;
        let radiance = unshadowed_radiance * atten;
        if (atten > 0.0) {
          let brdf = eval_pbr_brdf_split(n, v, l, spec_l, spec_energy, f0, spec_f90, roughness, ndotv, ms_comp, kd_f0_d, kd_one_minus_m);
          var cc_atten = 1.0;
          var cc_spec_rad = vec3<f32>(0.0);
          if (clearcoat_factor > 0.0) {
            let cc_ndl = max(dot(n, l), 0.0);
            if (cc_ndl > 0.0) {
              let cc_h_raw = v + spec_l;
              let cc_h_len2 = dot(cc_h_raw, cc_h_raw);
              if (cc_h_len2 > 1e-8) {
                let cc_h = cc_h_raw * inverseSqrt(cc_h_len2);
                let cc_ndh = max(dot(n, cc_h), 0.0);
                let cc_vdh = max(dot(v, cc_h), 0.0);
                let cc_a = max(clearcoat_rough * clearcoat_rough, 0.0016);
                let cc_a2 = cc_a * cc_a;
                let cc_denom = cc_ndh * cc_ndh * (cc_a2 - 1.0) + 1.0;
                let cc_d = cc_a2 / max(PI * cc_denom * cc_denom, 1e-7);
                let cc_vis = 0.25 / max(cc_vdh * cc_vdh, 1e-4);
                let cc_om = 1.0 - cc_vdh;
                let cc_f5 = cc_om * cc_om * cc_om * cc_om * cc_om;
                let cc_f = 0.04 + 0.96 * cc_f5;
                cc_atten = 1.0 - clearcoat_factor * cc_f;
                cc_spec_rad = vec3<f32>(clearcoat_factor * cc_f * cc_d * cc_vis * cc_ndl * spec_energy) * radiance;
              }
            }
          }
          direct_diff_irr = direct_diff_irr + brdf.diffuse_irr * (radiance * cc_atten);
          direct_spec = direct_spec + brdf.specular * (radiance * cc_atten) + cc_spec_rad;
          if (transmits) {
            let thin_t = deferred_thin_surface_transmission(dot(n, l), dot(v, l), is_two_sided_foliage);
            direct_trans = direct_trans + trans_albedo * thin_t * radiance;
          }
        }
        if (colored_sss_active) {
          let use_trans = !colored_sss_preintegrated && kind == 0u && sss_trans_vis > atten;
          let sss_atten = select(atten, sss_trans_vis, use_trans);
          let sss_optical = select(1.0, sss_trans_vis, use_trans);
          if (sss_atten > 0.0) {
#ifdef DEFERRED_PREINTEGRATED_SKIN
            direct_trans = direct_trans + subsurfaceTransmission(dot(n, l), dot(v, l), sss_optical) * unshadowed_radiance * sss_atten;
#else
            direct_trans = direct_trans + vec3<f32>(0.0) * unshadowed_radiance * sss_atten;
#endif
          }
        }
      }
    }
  }

  var indirect_diff_irr = vec3<f32>(0.0);
  var indirect_specular = vec3<f32>(0.0);
  var spec_env_response = vec3<f32>(0.0);
#ifndef DEFERRED_SINGLE_LIGHT_SCREEN_MASK
  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = u_view.env_meta.x > 0.0;
  let sky_i = u_view.sky_color_intensity.w;
  let _probe_eval = eval_view_light_probes(world_pos, n);
  let probe_blend = select(0.0, _probe_eval.w, probe_row > 0u);
  let probe_irr = _probe_eval.rgb;
  let base_hemi_irr = mix(hemi * sky_i, probe_irr, probe_blend);
  let _ems = saturate(1.0 - _dfg.x - _dfg.y);
  let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * dielectric_f90);
  let _multi_d = environmentMultiScattering(_single_d, _ems, f0_dielectric);
  let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
  let _multi_m = environmentMultiScattering(_single_m, _ems, base);
  let _single = mix(_single_d, _single_m, metallic);
  let _multi = mix(_multi_d, _multi_m, metallic);
  let _r2 = roughness * roughness;
  let _def_off_s = saturate(1.0 - _r2);
  let r_dir = normalize(mix(n, reflect(-v, n), _def_off_s * (sqrt(_def_off_s) + _r2)));
  let _spec_ao = saturate(pow(max(ndotv + ao, 0.0), _r2) - 1.0 + ao)
    * standardHorizonSpecularOcclusion(r_dir, geom_n);
  let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
  spec_env_response = _single * _spec_ao + _multi * ao;

  let _dynamic_gi_op_gi = (u_view.subsurface_profile_meta.w & 4u) != 0u;
  let _dynamic_gi_op_refl = (u_view.subsurface_profile_meta.w & 8u) != 0u;
  let _diff_ao = kernel_ao_multi_bounce(ao, diffuse_albedo * (1.0 - metallic));
  indirect_diff_irr = select(_kd * base_hemi_irr * _diff_ao, vec3<f32>(0.0), _dynamic_gi_op_gi);
  let _rp_def = eval_scene_reflection_probes(world_pos, r_dir, roughness);
  let planar_refl = samplePlanarReflection(
    u_planar_reflection, t_planar_reflection, s_env_cube, world_pos, n, v, roughness,
  );
  let _cc_r2_shared = clearcoat_rough * clearcoat_rough;
  let _cc_off_shared = saturate(1.0 - _cc_r2_shared);
  let _cc_r_dir_shared = normalize(mix(n, reflect(-v, n), _cc_off_shared * (sqrt(_cc_off_shared) + _cc_r2_shared)));
  var _cc_env_rad = vec3<f32>(0.0);
  if (has_env) {
    let ibl_scale = u_view.env_meta.x;
    let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));
    let is_pmrem = u_view.env_meta.z > 0.5;
    let spec_max_mip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), is_pmrem);
    let r_clamped = saturate(roughness);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    let env_rad_sky = textureSampleLevel(t_env_cube, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale * _env_tint;
    var env_rad = mix(env_rad_sky, _rp_def.rgb, _rp_def.a);
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
    if (_dynamic_gi_op_refl) {
      env_rad = planar_refl.rgb;
    }
    if (clearcoat_factor > 0.0) {
      let _cc_c = saturate(clearcoat_rough);
      let _cc_mip = clamp(_cc_c * (1.7 - 0.7 * _cc_c) * spec_max_mip, 0.0, spec_max_mip);
      let _cct = 2.0 * cross(_eqi, _cc_r_dir_shared);
      let _cc_rot = _cc_r_dir_shared + _er.w * _cct + cross(_eqi, _cct);
      let _cc_sky = textureSampleLevel(t_env_cube, s_env_cube, _cc_rot, _cc_mip).rgb * ibl_scale * _env_tint;
      let _rp_cc = eval_scene_reflection_probes(world_pos, _cc_r_dir_shared, clearcoat_rough);
      let _planar_cc = samplePlanarReflection(
        u_planar_reflection, t_planar_reflection, s_env_cube, world_pos, n, v, clearcoat_rough,
      );
      _cc_env_rad = mix(_cc_sky, _rp_cc.rgb, _rp_cc.a);
      _cc_env_rad = _planar_cc.rgb + _cc_env_rad * (1.0 - _planar_cc.a);
      if (_dynamic_gi_op_refl) {
        _cc_env_rad = _planar_cc.rgb;
      }
    }
    var env_irr_raw = textureSampleLevel(t_env_cube, s_env_cube, n_rot, u_view.env_meta.y).rgb * ibl_scale * _env_tint;
    if (u_view.env_sky_sh[6].w > 0.5) {
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(
        dot(u_view.env_sky_sh[0], _sh_lin),
        dot(u_view.env_sky_sh[1], _sh_lin),
        dot(u_view.env_sky_sh[2], _sh_lin),
      );
      let _sh_b = vec3<f32>(
        dot(u_view.env_sky_sh[3], _sh_quad),
        dot(u_view.env_sky_sh[4], _sh_quad),
        dot(u_view.env_sky_sh[5], _sh_quad),
      );
      env_irr_raw = max(_sh_a + _sh_b + u_view.env_sky_sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale * _env_tint;
    }
    let env_irr = select(mix(env_irr_raw, probe_irr, probe_blend), vec3<f32>(0.0), _dynamic_gi_op_gi);
    var _spec_irr = env_irr;
    if (_rp_def.a > 0.0 && metallic > 0.0 && !_dynamic_gi_op_gi && probe_blend < 0.999) {
      let _rp_diff = eval_scene_reflection_probes(world_pos, n, 1.0);
      _spec_irr = mix(_spec_irr, _rp_diff.rgb, _rp_def.a * (1.0 - probe_blend) * metallic);
    }
    indirect_specular = env_rad * _single * _spec_ao + _spec_irr * _multi * ao;
    //SH/cubemap sky diffuse replaces fallback hemisphere fill (never double-count).
    indirect_diff_irr = _kd * env_irr * _diff_ao;
    if (transmits && !_dynamic_gi_op_gi) {
      //backlit sky irradiance at -N.
      let _back_n_rot = -n_rot;
      var back_irr_raw = textureSampleLevel(t_env_cube, s_env_cube, _back_n_rot, u_view.env_meta.y).rgb * ibl_scale * _env_tint;
      if (u_view.env_sky_sh[6].w > 0.5) {
        let _bsh_lin = vec4<f32>(_back_n_rot, 1.0);
        let _bsh_quad = _back_n_rot.xyzz * _back_n_rot.yzzx;
        let _bsh_diff = _back_n_rot.x * _back_n_rot.x - _back_n_rot.y * _back_n_rot.y;
        let _bsh_a = vec3<f32>(
          dot(u_view.env_sky_sh[0], _bsh_lin),
          dot(u_view.env_sky_sh[1], _bsh_lin),
          dot(u_view.env_sky_sh[2], _bsh_lin),
        );
        let _bsh_b = vec3<f32>(
          dot(u_view.env_sky_sh[3], _bsh_quad),
          dot(u_view.env_sky_sh[4], _bsh_quad),
          dot(u_view.env_sky_sh[5], _bsh_quad),
        );
        back_irr_raw = max(_bsh_a + _bsh_b + u_view.env_sky_sh[6].xyz * _bsh_diff, vec3<f32>(0.0)) * ibl_scale * _env_tint;
      }
      let _back_probe = eval_view_light_probes(world_pos, -n);
      let back_probe_blend = select(0.0, _back_probe.w, probe_row > 0u);
      let back_irr = mix(back_irr_raw, _back_probe.rgb, back_probe_blend);
      direct_trans = direct_trans + trans_albedo * back_irr * ao;
    }
  } else {
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    if ((sky_i > 0.0 || probe_blend > 0.0 || _rp_def.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      var solid_rad = mix(u_view.sky_color_intensity.rgb * sky_i, _rp_def.rgb, _rp_def.a);
      solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
      if (_dynamic_gi_op_refl) {
        solid_rad = planar_refl.rgb;
      }
      let _solid_irr = select(base_hemi_irr, vec3<f32>(0.0), _dynamic_gi_op_gi);
      var _solid_spec_irr = _solid_irr;
      if (_rp_def.a > 0.0 && metallic > 0.0 && !_dynamic_gi_op_gi && probe_blend < 0.999) {
        let _rp_diff = eval_scene_reflection_probes(world_pos, n, 1.0);
        _solid_spec_irr = mix(_solid_spec_irr, _rp_diff.rgb, _rp_def.a * (1.0 - probe_blend) * metallic);
      }
      indirect_specular = solid_rad * _single * _spec_ao + _solid_spec_irr * _multi * ao;
      if (clearcoat_factor > 0.0) {
        let _rp_cc = eval_scene_reflection_probes(world_pos, _cc_r_dir_shared, clearcoat_rough);
        let _planar_cc = samplePlanarReflection(
          u_planar_reflection, t_planar_reflection, s_env_cube, world_pos, n, v, clearcoat_rough,
        );
        _cc_env_rad = mix(u_view.sky_color_intensity.rgb * sky_i, _rp_cc.rgb, _rp_cc.a);
        _cc_env_rad = _planar_cc.rgb + _cc_env_rad * (1.0 - _planar_cc.a);
        if (_dynamic_gi_op_refl) {
          _cc_env_rad = _planar_cc.rgb;
        }
      }
    }
    if (transmits && !_dynamic_gi_op_gi) {
      let back_hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(-n, hemi_up) * 0.5 + 0.5) * sky_i;
      let _back_probe = eval_view_light_probes(world_pos, -n);
      let back_probe_blend = select(0.0, _back_probe.w, probe_row > 0u);
      let back_irr = mix(back_hemi, _back_probe.rgb, back_probe_blend);
      direct_trans = direct_trans + trans_albedo * back_irr * ao;
    }
  }
  if (clearcoat_factor > 0.0) {
    let _cc_dfg = env_approximate_dfg(clearcoat_rough, ndotv);
    let _cc_f = saturate(0.04 * _cc_dfg.x + _cc_dfg.y);
    let _cc_ao = saturate(pow(max(ndotv + ao, 0.0), _cc_r2_shared) - 1.0 + ao)
      * standardHorizonSpecularOcclusion(_cc_r_dir_shared, geom_n);
    let _cc_atten = 1.0 - clearcoat_factor * _cc_f;
    indirect_diff_irr = indirect_diff_irr * _cc_atten;
    indirect_specular = indirect_specular * _cc_atten + _cc_env_rad * (_cc_f * _cc_ao * clearcoat_factor);
    spec_env_response = spec_env_response * _cc_atten + vec3<f32>(clearcoat_factor * _cc_f * _cc_ao);
  }
  if (colored_sss_active && !colored_sss_preintegrated) {
    // Energy-conserving subsurface sky scatter bounded <= 1 in a white furnace
    // and matching Forward `standard-lighting.wgsl`.
    let _sss_sky_w = 0.5 * (1.0 - colored_sss_opacity);
    direct_trans = direct_trans + (vec3<f32>(1.0) - diffuse_albedo) * colored_sss_color * _sss_sky_w * indirect_diff_irr;
  }
#endif
#ifdef DEFERRED_UNFOGGED_OPAQUE
  let skip_inline_fog = true;
#else
  let skip_inline_fog = skip_fog || ((u_view.view_flags.x & DEFERRED_EXTERNAL_OPAQUE_FOG_FLAG) != 0u);
#endif
DEFERRED_FINAL_RETURN_BODY
}
