fn fb_sample_dir_cascade(cascade_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>, pixel_xy: vec2<f32>) -> vec2<f32> {
  let m_sh = u_scene.cascade_vp[cascade_idx];
  let normal_bias = u_scene.shadow_meta.w;
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * normal_bias, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;
  if (!in_bounds) {
    return vec2<f32>(1.0, 0.0);
  }
  let layer = i32(cascade_idx);
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_csm, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let min_uv = texel * 0.5;
  let max_uv = vec2<f32>(1.0) - texel * 0.5;
  let suv = clamp(tile_uv, min_uv, max_uv);
  let filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
  let use_plane_grad = (filter_flags & 16u) == 0u;
  let scales = u_scene.cascade_atlas_rect[cascade_idx].xyz;
  let sz_sh = scales.z;
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let nz_sh = dot(r2_sh, geom_n) / sz_sh;
  var grad = vec2<f32>(0.0);
  if (use_plane_grad) {
    let r0 = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
    let r1 = vec3<f32>(m_sh[0].y, m_sh[1].y, m_sh[2].y);
    grad = directionalReceiverGradient(r0, r1, geom_n, nz_sh, scales);
  }
SHADOW_FB_DIR_FILTER_BODY
}
