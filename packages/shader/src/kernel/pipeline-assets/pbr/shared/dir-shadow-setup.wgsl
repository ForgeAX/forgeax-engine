  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  var v = to_cam / max(cam_dist, 1e-5);
  if (!__FX_SIMPLE_VIEW__ && (u_view.view_flags.x & KERNEL_VIEW_FLAG_IS_ORTHO_BIT) != 0u) {
    // In reverse-Z, the third row of an orthographic view projection points toward the camera.
    let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
    let ortho_len = length(ortho_raw);
    if (ortho_len > 1e-8) {
      v = ortho_raw / ortho_len;
    }
  }
  let ndotv = max(dot(n, v), 0.001);
KERNEL_PHYSICAL_SETUP_STMT

  var direct = vec3<f32>(0.0);
#ifdef KERNEL_SEPARATE_SHEEN
  var sheen_direct = vec3<f32>(0.0);
#endif
#ifdef KERNEL_GUARD_DIRECT
  if (u_view.light_meta.x > 0u && in.obj_meta.y != 0u) {
#endif
#ifdef KERNEL_LOCAL_SHADOWS
  var dir_shadow = 1.0;
#else
  let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist, in.pos.xy), in.obj_meta.x != 0u);
#endif
#ifdef KERNEL_PHYSICAL
KERNEL_PRECOMP_PHYSICAL_STMT
#endif
  let shadow_idx = u_view.light_meta.z;

#ifdef KERNEL_PHYSICAL_EXTENDED_LIGHTS
  var contact_applied = false;
#endif
#ifdef KERNEL_SM_DIRECT_PRE_LOOP
  shadingModelPrepareDirectLighting(&sm, n, v);
#endif
#ifdef KERNEL_HAS_PRE_LOOP
KERNEL_PRE_LOOP_STMT
#endif
KERNEL_DIRECT_ACCUMULATION_STMT
#ifdef KERNEL_GUARD_DIRECT
  }
#endif