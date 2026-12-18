var sh_clip = u_view.cascade_vp[0] * wp;
  let sh_is_ortho = abs(u_view.cascade_vp[0][3].w - 1.0) < 0.01 && abs(u_view.cascade_vp[0][2].w) < 1e-4;
  if (sh_is_ortho) {
    sh_clip.z = min(sh_clip.z, sh_clip.w);
  }
  out.pos = sh_clip;