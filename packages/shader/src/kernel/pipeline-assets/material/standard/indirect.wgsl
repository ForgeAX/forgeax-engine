
  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v = select(v_persp, select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8), is_ortho);
  let ndotv = max(dot(n, v), 0.001);
  let ior = select(max(u_mat.physical0.w, 1.0), 1.333, __FX_TPL_0__);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * specular_color, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let spec_f90 = mix(clamp(specular_intensity, 0.0, 1.0), 1.0, metallic);
  var f0 = mix(f0_dielectric, base, metallic);
  let base_diff = base * (1.0 - transmission_factor) * (1.0 - diff_trans_factor);
  let _direct_dfg = __FX_TPL_1__;
  let ms_comp = vec3<f32>(1.0) + f0 * max(1.0 / max(_direct_dfg.x + _direct_dfg.y, 1e-4) - 1.0, 0.0);
  var direct_diffuse = vec3<f32>(0.0);
  var direct_specular = vec3<f32>(0.0);
  var min_shadow_vis = 1.0;
__FX_TPL_2__
__FX_TPL_3__
__FX_TPL_4__