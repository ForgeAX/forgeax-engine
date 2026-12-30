#ifdef KERNEL_UNIFORM_LOCALS
  let fb_cl_active = u_scene.cluster_grid.x > 0u;
#else
  let fb_cl_active = false;
#endif
  let fb_dir_count = u_scene.cluster_grid.w;
  if (fb_dir_count > 0u) {
    let li = 0u;
KERNEL_UNIFORM_DIRECTIONAL_BODY
  }
#ifdef KERNEL_UNIFORM_EXTRA_DIRECTIONALS
KERNEL_UNIFORM_EXTRA_DIRECTIONALS_STMT
#endif
#ifdef KERNEL_UNIFORM_LOCALS
KERNEL_UNIFORM_LOCAL_BODY
#endif