
  let _sky_spec = select(sky_col * sky_i, vec3<f32>(0.0), (u_view.view_flags.x & 256u) != 0u);
  var env_rad = _sky_spec;
  var env_irr = hemi_irr;
  let _spec_irr = env_irr;
  var env_cc = env_rad;
  if (u_view.env_meta.x > 0.0) {
    let ibl_s = u_view.env_meta.x * u_mat.normal_extra.z;
    env_rad = samplePmrem(prefilterMap, s_env_cube, vec3<f32>(r_dir.x, -r_dir.y, r_dir.z), roughness) * ibl_s;
    env_cc = samplePmrem(prefilterMap, s_env_cube, vec3<f32>(cc_r_dir.x, -cc_r_dir.y, cc_r_dir.z), clearcoat_rough) * ibl_s;
  }