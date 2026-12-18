  if ((__FX_TPL_0__.view_flags.x & 32u) != 0u) {
    let p_eye = dot(__FX_TPL_1__.clip_plane, vec4<f32>(fog_origin, 1.0));
    let p_surf = dot(__FX_TPL_2__.clip_plane, vec4<f32>(world_pos, 1.0));
    let t_hit = clamp(p_eye / min(p_eye - p_surf, -1e-20), 0.0, 1.0);
    fog_origin = mix(fog_origin, world_pos, t_hit);
  }
