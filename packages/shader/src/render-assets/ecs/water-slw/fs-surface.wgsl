  let _slw_dx_xz = dpdx(in.water_orig.xy);
  let _slw_dy_xz = dpdy(in.water_orig.xy);
  let _slw_dz_dx = dpdx(in.pos.z);
  let _slw_dz_dy = dpdy(in.pos.z);
  let _slw_visible = waterDynamicBoundsContains(in.water_ids.y, in.world_pos) &&
    in.water_meta.w > 0.0 &&
    !slwExcludedByVolumes(in.world_pos);
  let _slw_time_s = u_mat.extra[0u].x;
  let _slw_to_camera_vec = u_view.camera_pos_exposure.xyz - in.world_pos;
  let _slw_camera_dist_m = length(_slw_to_camera_vec);
  let _slw_to_camera = _slw_to_camera_vec / max(_slw_camera_dist_m, 1e-4);
  let _slw_bathymetry = slwFragmentDepthAndVis(in.world_pos.xz, in.water_meta.x);
  let _slw_signed_depth_m = _slw_bathymetry.x;
  let _slw_bed_visibility = _slw_bathymetry.y;
  let _slw_instant_depth_m = _slw_signed_depth_m + in.water_meta.z;
  let _slw_has_shore_bed = u_mat.extra[8u].z > 0.0 || waterInfoDescriptor.centerAndExtent.z > 0.0;
  let _slw_meniscus = select(1.0, smoothstep(-0.02, 0.015, _slw_instant_depth_m), _slw_has_shore_bed);
  let _slw_bathy_depth_m = max(_slw_instant_depth_m, 0.0);
  let _slw_wave_scale = u_mat.extra[31u].x;
  let _slw_refraction_bottom = u_mat.extra[31u].y;
  let _slw_refl_scale = u_mat.extra[31u].z;
  let _slw_ssr_enabled = u_mat.extra[31u].w > 0.5;
#ifdef WATER_SLW_COMPACT
  let _slw_macro_wave_normal = select(-raw_n, raw_n, is_front);
  let _slw_wave_compression = 0.0;
  let _slw_slope_variance = 0.0;
#else
  let _slw_wave_body = min(in.water_ids.x & 0xffffu, max(arrayLength(&waterBodyData), 1u) - 1u);
  let _slw_tile_active = (in.water_ids.x & 0x10000u) != 0u;
  let _slw_tile_far = (in.water_ids.x & 0x20000u) != 0u;
  let _slw_clock = waterBodyData[_slw_wave_body].timeAndMask;
  let _slw_phase_fs = select(
    waterBodyPhaseAtWorldPosition(_slw_wave_body, in.water_orig.xy),
    waterBodyTileOffset(_slw_wave_body, in.water_orig.zw),
    _slw_tile_active,
  );
  let _slw_depth_atten_fs = waterWaveDepthAttenuation(max(_slw_signed_depth_m, 0.0), _slw_clock.z) * _slw_wave_scale;
  let _slw_atten_fs = _slw_depth_atten_fs * select(1.0, 0.0, _slw_tile_far) * clamp(in.water_meta.y, 0.0, 1.0);
  let _slw_ps_wave = evaluateWaterWaveShading(_slw_wave_body, _slw_phase_fs, _slw_atten_fs, _slw_clock.x, _slw_dx_xz, _slw_dy_xz);
  let _slw_macro_wave_normal = select(-_slw_ps_wave.wave.normal, _slw_ps_wave.wave.normal, is_front);
  let _slw_wave_compression = _slw_ps_wave.wave.compression;
  let _slw_far_var = evaluateWaterWaveSlopeVariance(_slw_wave_body, _slw_depth_atten_fs);
  let _slw_slope_variance = select(_slw_ps_wave.slopeVariance + _slw_far_var * max(0.0, 1.0 - clamp(in.water_meta.y, 0.0, 1.0) * clamp(in.water_meta.y, 0.0, 1.0)), _slw_far_var, _slw_tile_far);
#endif
  // UE 5.8 M_Water_Master (water-surface.wgsl): 3-tap Golden Ratio near normal + 2-tap Golden Ratio distant normal with camera-distance fade.
  let _slw_near_tiling_m = max(u_mat.extra[4u].w, 0.5);
  let _slw_far_tiling_m = max(u_mat.extra[5u].x, 1.0);
  let _slw_normal_speed = u_mat.extra[5u].y;
  let _slw_far_start_m = max(u_mat.extra[11u].z, 0.0001);
  let _slw_far_range_m = max(u_mat.extra[11u].w, 0.0001);
  let _slw_far_blend = clamp((_slw_camera_dist_m - _slw_far_start_m) / _slw_far_range_m, 0.0, 1.0);
  let _slw_near_fade = 1.0 - clamp(_slw_camera_dist_m / (_slw_far_start_m + _slw_far_range_m * 0.5), 0.0, 1.0);
  let _slw_flow_advection = slwFragmentVelocity(in.world_pos.xz, unpack2x16float(in.water_ids.w)) * (_slw_time_s * 0.06);
  let _slw_norm_time = _slw_time_s * _slw_normal_speed;
  let _slw_near_uv = (in.world_pos.xz - _slw_flow_advection) / _slw_near_tiling_m;
  let _slw_normal_near_a = textureSample(waterNormalTexture, waterInfoSampler, _slw_near_uv + vec2<f32>(0.1) * _slw_norm_time).rg;
  let _slw_normal_near_b = textureSample(waterNormalTexture, waterInfoSampler, (_slw_near_uv + vec2<f32>(0.4181, 0.3548)) / 1.618 + vec2<f32>(-0.1) * _slw_norm_time).rg;
  let _slw_normal_near_c = textureSample(waterNormalTexture, waterInfoSampler, (_slw_near_uv + vec2<f32>(0.864861, 0.148384)) / 1.236094 + vec2<f32>(-0.1, 0.1) * _slw_norm_time).rg;
  let _slw_normal_near_xy = ((_slw_normal_near_a + _slw_normal_near_b + _slw_normal_near_c) / 3.0 - vec2<f32>(0.5)) * 2.0;
  let _slw_far_uv = (in.world_pos.xz - _slw_flow_advection * 0.5) / _slw_far_tiling_m;
  let _slw_normal_far_a = textureSample(waterNormalTexture, waterInfoSampler, _slw_far_uv + vec2<f32>(0.035) * _slw_norm_time).rg;
  let _slw_normal_far_b = textureSample(waterNormalTexture, waterInfoSampler, (_slw_far_uv + vec2<f32>(0.4181, 0.3548)) / 1.618 + vec2<f32>(-0.028, 0.021) * _slw_norm_time).rg;
  let _slw_normal_far_xy = ((_slw_normal_far_a + _slw_normal_far_b) * 0.5 - vec2<f32>(0.5)) * 2.0;
  let _slw_horizon_mask = smoothstep(0.008, 0.12, max(_slw_to_camera.y, 0.0));
  let _slw_foot_m = max(length(dpdx(in.world_pos.xz)), length(dpdy(in.world_pos.xz)));
  let _slw_near_nyq = 1.0 - smoothstep(0.03, 0.14, _slw_foot_m / _slw_near_tiling_m);
  let _slw_far_nyq = 1.0 - smoothstep(0.015, 0.06, _slw_foot_m / _slw_far_tiling_m);
  let _slw_normal_mod = (1.0 - clamp(u_mat.extra[12u].w, 0.0, 1.0) * 0.5) * smoothstep(0.0, 0.35, _slw_bathy_depth_m + 0.05) * clamp(_slw_wave_scale, 0.0, 1.0);
  let _slw_far_fresnel = 0.04 + 0.96 * pow(1.0 - clamp(_slw_to_camera.y, 0.0, 1.0), 5.0);
  let _slw_far_strength = mix(u_mat.extra[5u].w * 0.65, u_mat.extra[5u].w, _slw_far_fresnel) * select(1.0, _slw_horizon_mask, is_front);
  let _slw_ripple_xy = (_slw_normal_near_xy * (u_mat.extra[5u].z * _slw_near_fade * _slw_near_nyq) + _slw_normal_far_xy * (_slw_far_strength * _slw_far_blend * _slw_far_nyq)) * _slw_normal_mod;
  let _slw_fluid_sample = slwSampleFluidField(in.world_pos.xz);
  let _slw_ocean_slope = slwOceanSlope(in.world_pos.xz);
  let _slw_geom_normal = normalize(select(-raw_n, raw_n, is_front));
  let _slw_face_sign = select(-1.0, 1.0, is_front);
  let _slw_raw_normal = normalize(vec3<f32>(
    _slw_macro_wave_normal.x + (_slw_ripple_xy.x - _slw_fluid_sample.z + _slw_ocean_slope.x) * _slw_face_sign,
    _slw_macro_wave_normal.y,
    _slw_macro_wave_normal.z + (_slw_ripple_xy.y - _slw_fluid_sample.w + _slw_ocean_slope.y) * _slw_face_sign,
  ));
  let _slw_raw_refl_y = 2.0 * max(dot(_slw_to_camera, _slw_raw_normal), 0.0) * _slw_raw_normal.y - _slw_to_camera.y;
  let _slw_min_refl_y = 0.004;
  let _slw_horizon_lift = select(
    0.0,
    clamp((_slw_min_refl_y - _slw_raw_refl_y) / max(_slw_min_refl_y + _slw_to_camera.y - _slw_raw_refl_y, 1e-4), 0.0, 1.0),
    is_front && _slw_geom_normal.y > 0.5 && _slw_to_camera.y >= 0.0 && _slw_raw_refl_y < _slw_min_refl_y,
  );
  n = normalize(mix(_slw_raw_normal, vec3<f32>(0.0, 1.0, 0.0), _slw_horizon_lift));
  let _slw_ndotv = clamp(dot(n, _slw_to_camera), 0.02, 1.0);
  let _slw_ior = max(u_mat.extra[2u].w, 1.01);
  let _slw_fresnel_root = (_slw_ior - 1.0) / (_slw_ior + 1.0);
  let _slw_f0 = _slw_fresnel_root * _slw_fresnel_root;
  let _slw_fresnel = _slw_f0 + (1.0 - _slw_f0) * pow(1.0 - _slw_ndotv, 5.0);
  let _slw_base_roughness = mix(u_mat.extra[4u].x, max(u_mat.extra[4u].x, u_mat.extra[4u].y), pow(1.0 - _slw_ndotv, 4.0) * _slw_far_blend);
  let _slw_water_roughness = clamp(waterRoughnessWithSlopeVariance(_slw_base_roughness, _slw_slope_variance), 0.02, 1.0);
  let _slw_near_m = max(u_view.ssr_proj_meta.x, 1e-4);
  let _slw_far_m = max(u_view.ssr_proj_meta.y, _slw_near_m + 0.1);
  let _slw_is_ortho = u_view.ssr_proj_meta.z > 0.5;
  let _slw_surface_depth_m = kernel_ssr_linear_depth(clamp(in.pos.z, 1e-7, 1.0), _slw_near_m, _slw_far_m, _slw_is_ortho);
  let _slw_has_depth_snapshot = u_mat.extra[0u].z > 0.5;
  let _slw_orig_sample = waterSceneSample(in.pos.xy);
  let _slw_orig_hit = _slw_has_depth_snapshot && _slw_orig_sample.rawDepth > 0.0 && _slw_orig_sample.rawDepth < in.pos.z;
  let _slw_orig_depth_m = select(_slw_surface_depth_m + _slw_bathy_depth_m / max(_slw_ndotv, 0.18), kernel_ssr_linear_depth(_slw_orig_sample.rawDepth, _slw_near_m, _slw_far_m, _slw_is_ortho), _slw_orig_hit);
  let _slw_thickness_m = max(0.0, _slw_orig_depth_m - _slw_surface_depth_m);
  let _slw_right_row = vec3<f32>(u_view.view_proj[0].x, u_view.view_proj[1].x, u_view.view_proj[2].x);
  let _slw_up_row = vec3<f32>(u_view.view_proj[0].y, u_view.view_proj[1].y, u_view.view_proj[2].y);
  let _slw_proj_scale = vec2<f32>(max(length(_slw_right_row), 1e-4), max(length(_slw_up_row), 1e-4));
  let _slw_n_delta = _slw_geom_normal - normalize(mix(_slw_macro_wave_normal, n, 0.25));
  let _slw_viewport_offset = vec2<f32>(dot(_slw_right_row, _slw_n_delta), -dot(_slw_up_row, _slw_n_delta)) / _slw_proj_scale;
  let _slw_refract_scale = (1.0 - 1.0 / _slw_ior) * u_mat.extra[4u].z * clamp(_slw_thickness_m * 0.65, 0.0, 2.2) / max(_slw_surface_depth_m, 0.5);
  let _slw_backdrop_dims = vec2<f32>(max(textureDimensions(t_scene_backdrop, 0), vec2<u32>(1u)));
  let _slw_active_rect = slwActiveSubViewportRectPx(_slw_backdrop_dims);
  let _slw_active_span = max(_slw_active_rect.zw - _slw_active_rect.xy, vec2<f32>(1.0));
  let _slw_offset_px = clamp(_slw_viewport_offset * _slw_refract_scale * _slw_refraction_bottom * 0.5 * _slw_active_span, vec2<f32>(-48.0), vec2<f32>(48.0));
  var _slw_behind = _slw_orig_sample;
  if (_slw_has_depth_snapshot) {
    _slw_behind = waterRefractedSceneSample(
      _slw_orig_sample,
      vec3<f32>(in.pos.xy, clamp(in.pos.z - u_mat.extra[6u].y, 0.0, 1.0)),
      vec2<f32>(_slw_dz_dx, _slw_dz_dy),
      _slw_offset_px,
    );
  }
  let _slw_behind_hit = _slw_has_depth_snapshot && _slw_behind.rawDepth > 0.0 && _slw_behind.rawDepth < in.pos.z;
  let _slw_behind_ndc = vec4<f32>(_slw_behind.uv.x * 2.0 - 1.0, 1.0 - _slw_behind.uv.y * 2.0, _slw_behind.rawDepth, 1.0);
  let _slw_behind_world_h = u_view.inv_view_proj * _slw_behind_ndc;
  let _slw_behind_world = _slw_behind_world_h.xyz / select(1.0, _slw_behind_world_h.w, abs(_slw_behind_world_h.w) > 1e-7);
  let _slw_behind_depth_m = select(_slw_surface_depth_m + _slw_bathy_depth_m / max(_slw_ndotv, 0.18), kernel_ssr_linear_depth(_slw_behind.rawDepth, _slw_near_m, _slw_far_m, _slw_is_ortho), _slw_behind_hit);
  let _slw_max_optical_m = max(u_mat.extra[3u].w, 1.0);
  let _slw_underwater_face = !is_front && u_view.camera_pos_exposure.y < in.world_pos.y;
  // UE 5.8 SingleLayerWaterShading.ush:160, 191-198: underwater post-process owns camera-to-surface absorption (no double Beer-Lambert);
  // water-to-air transmission opens inside Snell's window (cos(theta_c) = sqrt(1 - 1/ior^2)) and transitions to TIR outside.
  let _slw_raw_volume_depth_m = clamp(
    select(max(0.0, _slw_behind_depth_m - _slw_surface_depth_m), 0.0, _slw_underwater_face),
    0.0,
    _slw_max_optical_m,
  );
  let _slw_volume_depth_m = select(
    mix(_slw_max_optical_m, _slw_raw_volume_depth_m, clamp(_slw_refraction_bottom, 0.0, 1.0)),
    0.0,
    _slw_underwater_face,
  );
  let _slw_light_distance_m = select(
    clamp(select(_slw_bathy_depth_m, max(0.0, in.world_pos.y - _slw_behind_world.y), _slw_behind_hit), 0.0, _slw_max_optical_m),
    0.0,
    _slw_underwater_face,
  );
  let _slw_foam_tiling_m = max(u_mat.extra[6u].x, 1.0);
  let _slw_foam_uv1 = in.world_pos.xz / _slw_foam_tiling_m + vec2<f32>(_slw_time_s * 0.018, _slw_time_s * -0.014);
  let _slw_foam_uv2 = in.world_pos.xz / (_slw_foam_tiling_m * 0.47) + vec2<f32>(_slw_time_s * -0.012, _slw_time_s * 0.016);
  // UE 5.9.0 M_Water_Master (water-surface.wgsl:109-116): multiply dual-scale porous Worley samples
  // with direct power contrast so dark pores stay open water and straight seawalls break into natural wisps
  // rather than saturating to a solid 1.0 ribbon.
  let _slw_foam_a = textureSample(waterFoamTexture, waterInfoSampler, _slw_foam_uv1).r;
  let _slw_foam_b = textureSample(waterFoamTexture, waterInfoSampler, _slw_foam_uv2).r;
  let _slw_porous_raw = clamp(_slw_foam_a * mix(0.28, 1.35, _slw_foam_b), 0.0, 1.0);
  let _slw_porous = clamp(pow(max(_slw_porous_raw, 1e-4), max(u_mat.extra[11u].x, 0.25)) * u_mat.extra[11u].y, 0.0, 1.0);
  // UE 5.9.0 M_Water_Master (water-surface.wgsl:307-310): attenuate shoreline/contact foam within the
  // 8 cm contact fade band (`foamDepthMinimumM = 0.08 m`) and multiply porous foam coverage so Worley
  // pores remain genuinely open water rather than an unbroken opaque contour ribbon.
  let _slw_shore_width_m = max(u_mat.extra[10u].y, 0.05);
  let _slw_shore_amount = u_mat.extra[10u].x * u_mat.extra[6u].z;
  let _slw_bathy_fade = clamp(_slw_bathy_depth_m / 0.08, 0.0, 1.0);
  let _slw_depth_fade = clamp(_slw_volume_depth_m / 0.08, 0.0, 1.0);
  let _slw_bathy_shore = select(0.0, (1.0 - smoothstep(0.0, _slw_shore_width_m, _slw_bathy_depth_m)) * _slw_bathy_fade * _slw_shore_amount * clamp(_slw_refraction_bottom, 0.0, 1.0), _slw_has_shore_bed);
  let _slw_depth_shore = select(0.0, (1.0 - smoothstep(0.0, _slw_shore_width_m, _slw_volume_depth_m)) * _slw_depth_fade * _slw_shore_amount * clamp(_slw_refraction_bottom, 0.0, 1.0), _slw_behind_hit && is_front);
  let _slw_crest_mask = smoothstep(u_mat.extra[7u].y, u_mat.extra[7u].y + max(u_mat.extra[7u].z, 0.05), _slw_wave_compression) * u_mat.extra[7u].x * u_mat.extra[6u].z;
  let _slw_foam_drive = clamp(max(max(max(clamp(max(_slw_bathy_shore, _slw_depth_shore), 0.0, 1.0), _slw_crest_mask), _slw_fluid_sample.y), slwOceanFoam(in.world_pos.xz)), 0.0, 1.0);
  let _slw_foam_pattern = clamp(_slw_porous + u_mat.extra[10u].z * 0.12, 0.0, 1.0);
  let _slw_foam_cov = clamp(pow(_slw_foam_pattern * _slw_foam_drive, u_mat.extra[10u].w), 0.0, 0.92) * _slw_meniscus;
  let _slw_foam_normal = textureSample(waterNormalTexture, waterInfoSampler, _slw_foam_uv1 * 1.5).xyz * 2.0 - vec3<f32>(1.0);
  if (!_slw_visible) {
    discard;
  }
  if (_slw_meniscus * in.water_meta.w <= 1e-3) {
    discard;
  }
  n = normalize(mix(n, normalize(vec3<f32>(n.x + _slw_foam_normal.x * 0.35, n.y, n.z + _slw_foam_normal.y * 0.35)), _slw_foam_cov));
  roughness = clamp(mix(_slw_water_roughness, u_mat.extra[6u].w, _slw_foam_cov), 0.02, 1.0);
  metallic = 0.0;
  let _slw_sigma_s = max(u_mat.extra[2u].xyz, vec3<f32>(0.0));
  let _slw_sigma_t = max(u_mat.extra[1u].xyz, vec3<f32>(0.0)) + _slw_sigma_s;
  let _slw_transmittance_view = exp(-_slw_sigma_t * _slw_volume_depth_m);
  let _slw_transmittance_light = exp(-_slw_sigma_t * _slw_light_distance_m);
  let _slw_scatter_int = clamp(_slw_sigma_s * (vec3<f32>(1.0) - _slw_transmittance_view) / max(_slw_sigma_t, vec3<f32>(1e-5)), vec3<f32>(0.0), vec3<f32>(1.0));
  let _slw_phase_g = clamp(u_mat.extra[1u].w, -0.95, 0.95);
  let _slw_color_scale = max(u_mat.extra[3u].xyz, vec3<f32>(0.0));
  let _slw_cos_crit = sqrt(max(1.0 - 1.0 / (_slw_ior * _slw_ior), 0.0));
  let _slw_snell_open = smoothstep(_slw_cos_crit - 0.02, _slw_cos_crit + 0.03, _slw_ndotv);
  let _slw_transmit_open = select(
    (1.0 - _slw_fresnel * _slw_refl_scale),
    _slw_snell_open * (1.0 - _slw_f0),
    _slw_underwater_face,
  ) * (1.0 - _slw_foam_cov);
  // UE 5.8 SingleLayerWaterShading.ush:234: out-scattering loses (1 - EnvBrdf) only when crossing from water to an above-water camera.
  let _slw_scatter_open = select(1.0 - _slw_fresnel * _slw_refl_scale, 1.0, _slw_underwater_face) * (1.0 - _slw_foam_cov);
  let _slw_bed_mask = select(select(_slw_bed_visibility, 0.0, _slw_has_depth_snapshot && !_slw_behind_hit), 1.0, _slw_underwater_face);
  let _slw_transmitted = _slw_behind.color * _slw_bed_mask / max(u_view.camera_pos_exposure.w, 1e-4) * _slw_transmittance_view * _slw_transmittance_light * _slw_color_scale * _slw_transmit_open * select(_slw_refraction_bottom, 1.0, _slw_underwater_face);
  let _slw_tir_bounce = select(
    vec3<f32>(0.0),
    (1.0 - _slw_snell_open) * (max(u_mat.extra[13u].xyz, vec3<f32>(0.02)) + _slw_sigma_s / max(_slw_sigma_t, vec3<f32>(1e-5)) * 0.25) * _slw_color_scale * (1.0 - _slw_foam_cov),
    _slw_underwater_face,
  );
  let _slw_refl_dir = normalize(reflect(-_slw_to_camera, n));
  // Drive single-ray Forward SSR from the smooth macro wave normal + subtle ripple perturbation so reflections flow with waves without frosted-glass pixel breakup.
  let _slw_ssr_n = normalize(mix(_slw_macro_wave_normal, n, 0.22));
  let _slw_ssr_dir = normalize(reflect(-_slw_to_camera, _slw_ssr_n));
  var _slw_screen_refl = vec4<f32>(0.0);
  if (is_front && _slw_refl_scale > 0.001 && _slw_has_depth_snapshot && _slw_ssr_enabled && u_view.ssr_params.x > 0.5 && _slw_base_roughness < u_view.ssr_params.w) {
    _slw_screen_refl = slwTraceScreenSpaceReflection(in.world_pos, _slw_ssr_dir, _slw_base_roughness, _slw_near_m, _slw_far_m, _slw_is_ortho, _slw_active_rect, _slw_backdrop_dims, in.pos.xy);
  }
  // UE 5.9.0 SingleLayerWaterComposite.usf:250-252: ShoreOpacity = saturate(DeltaDepth * 0.02f) (cm -> 2.0 in m)
  // softens reflections across shallow water-to-object contact seams.
  let _slw_shore_opacity = select(1.0, clamp(_slw_volume_depth_m * 2.0, 0.0, 1.0), _slw_behind_hit && is_front);
  let _slw_fresnel_rough = _slw_f0 + (max(1.0 - roughness, _slw_f0) - _slw_f0) * pow(1.0 - _slw_ndotv, 5.0);
  let _slw_sky_intensity = max(u_view.sky_color_intensity.w, 0.0) * select(0.0, 1.0, u_view.env_meta.x <= 0.0);
  let _slw_sky_grad = mix(u_view.ground_color_bias.rgb * 0.35, u_view.sky_color_intensity.rgb, smoothstep(-0.08, 0.45, _slw_refl_dir.y)) * _slw_sky_intensity;
  let _slw_fallback_refl = select(vec3<f32>(0.0), mix(_slw_sky_grad, _slw_screen_refl.rgb, _slw_screen_refl.a) * _slw_fresnel_rough * (1.0 - _slw_foam_cov) * _slw_refl_scale * _slw_shore_opacity, u_view.env_meta.x <= 0.0);
  let _slw_sky_scattering = _slw_scatter_int * (u_view.sky_color_intensity.rgb * _slw_sky_intensity * 0.25) * _slw_scatter_open;
  // UE 5.9.0 BasePassPixelShader.usf:1735: clear water has zero Lambertian surface diffuse; only foam carries diffuse BaseColor.
  base = vec3<f32>(0.93, 0.96, 0.99) * _slw_foam_cov;
  emissive = _slw_transmitted + _slw_tir_bounce + _slw_fallback_refl + _slw_sky_scattering;
  alpha = clamp(_slw_meniscus * in.water_meta.w, 0.0, 1.0);
