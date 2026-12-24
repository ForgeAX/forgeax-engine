  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  var v = to_cam / max(cam_dist, 1e-5);
  if (!__FX_SIMPLE_VIEW__ && (u_view.view_flags.x & __FX_TPL_5__u) != 0u) {
    // In reverse-Z, the third row of an orthographic view projection points toward the camera.
    let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
    let ortho_len = length(ortho_raw);
    if (ortho_len > 1e-8) {
      v = ortho_raw / ortho_len;
    }
  }
  let ndotv = max(dot(n, v), 0.001);
__FX_TPL_0__

  var direct = vec3<f32>(0.0);__FX_SHEEN_ACCUMULATOR__
__FX_DIRECT_BEGIN____FX_TPL_1__
__FX_TPL_2__  let shadow_idx = u_view.light_meta.z;

__FX_TPL_3__
__FX_PRE_LOOP____FX_TPL_4____FX_DIRECT_END__
