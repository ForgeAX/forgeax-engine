
  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v = select(v_persp, select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8), is_ortho);
  let ndotv = max(dot(n, v), 0.001);
  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
#ifdef STD_UNIFORM_COAT_DIELECTRIC
  var f0_dielectric = u_mat.extra[7].xyz;
#else
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * specular_color, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
#endif
  var f0_metallic = base;
  var f0_dielectric_ibl = f0_dielectric;
  var f0_metallic_ibl = f0_metallic;
  let spec_f90 = mix(saturate(specular_intensity), 1.0, metallic);
  var f0 = mix(f0_dielectric, f0_metallic, metallic);
#ifdef STD_TWO_SIDED_FOLIAGE
  let base_diff = base * (1.0 - transmission_factor);
#else
  let base_diff = base * (1.0 - transmission_factor) * (1.0 - diff_trans_factor);
#endif
#ifdef STD_SHARE_DFG
  let shared_dfg = directDfgTerms(roughness, ndotv);
#endif
  let _direct_ess = STD_DIRECT_ENERGY_EXPR;
  var ms_comp = vec3<f32>(1.0) + f0 * max(1.0 / max(_direct_ess, 1e-4) - 1.0, 0.0);
  var direct_diffuse = vec3<f32>(0.0);
  var direct_specular = vec3<f32>(0.0);
  var min_shadow_vis = 1.0;
