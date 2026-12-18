  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  // Reverse-Z orthographic projection maps near -> 1 and far -> 0, so +row2(view_proj) points toward the camera.
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 0.001);
__FX_TPL_0__

__FX_TPL_1__
__FX_TPL_2__  let shadow_idx = u_view.light_meta.z;

  var direct = vec3<f32>(0.0);__FX_TPL_3__
__FX_TPL_4__
__FX_TPL_5__    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    var dir_solar_trans = vec3<f32>(1.0);__FX_TPL_6__
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);__FX_TPL_15__
      spec_l = l;
__FX_TPL_7____FX_TPL_8__
      atten = atten * kernel_cloud_shadow(l, in.world_pos);
    } else {
      let to_light = light.position_range.xyz - in.world_pos;
      let raw_dist_sq = dot(to_light, to_light);
      let rng = light.position_range.w;
      if (rng > 0.0 && rng < 1e8 && raw_dist_sq >= rng * rng) {
        continue;
      }
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l = to_light / dist;__FX_TPL_15__
      var spot_cos = 1.0;
      let outer_cos = light.color_outer_cos.w;
      if (kind == 2u) {
        let spot_dir = normalize(light.direction_intensity.xyz);
        spot_cos = dot(-l, spot_dir);
        if (spot_cos <= outer_cos) {
          continue;
        }
      }
      spec_l = l;
__FX_TPL_9____FX_TPL_10__
      if (kind == 2u) {
        let cos_theta = spot_cos;
__FX_TPL_11__
        atten = atten * cone;
      }
      if (atten <= 0.0) {
        continue;
      }__FX_TPL_12__
    }
    let light_mod = kernel_light_modulation(i, light, in.world_pos);
    if (!any(light_mod > vec3<f32>(0.0))) {
      continue;
    }__FX_TPL_13__
    if (atten > 0.0) {
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * light_mod * dir_solar_trans;
      direct = direct + __FX_TPL_14__ * radiance;
    }
  }