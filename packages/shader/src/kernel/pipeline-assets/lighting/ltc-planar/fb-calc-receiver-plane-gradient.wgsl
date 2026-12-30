
fn fb_shadow_view_depth(world_pos: vec3<f32>) -> f32 {
  let vz_row = vec3<f32>(u_scene.view_mat[0].z, u_scene.view_mat[1].z, u_scene.view_mat[2].z);
  if (dot(vz_row, vz_row) < 1e-6) {
    return length(world_pos - u_scene.camera_pos_exposure.xyz);
  }
  let view_z = (u_scene.view_mat * vec4<f32>(world_pos, 1.0)).z;
  return max(-view_z, 0.0);
}

fn fb_sample_spot_shadow(slot_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>) -> f32 {
  let m_sh = u_scene.cascade_vp[slot_idx];
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * max(u_scene.shadow_meta.w, 0.02), 1.0);
  if (sh_clip.w <= 1e-5) {
    return 1.0;
  }
  let sh_ndc = sh_clip.xyz / sh_clip.w;
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  if (tile_uv.x < 0.002 || tile_uv.x > 0.998 || tile_uv.y < 0.002 || tile_uv.y > 0.998 || sh_ndc.z < 0.0 || sh_ndc.z > 1.0) {
    return 1.0;
  }
  let encoded_layer = u32(max(u_scene.cascade_atlas_rect[slot_idx].w, 0.0) + 0.5);
  let dir_count = u32(max(u_scene.shadow_params.x, 0.0) + 0.5);
  let fallback_layer = select(0u, slot_idx - dir_count, slot_idx >= dir_count);
  let layer = i32(select(fallback_layer, encoded_layer - 1u, encoded_layer > 0u));
  let dims_px = max(vec2<f32>(textureDimensions(t_shadow_spot, 0)), vec2<f32>(1.0));
  let texel = vec2<f32>(1.0) / dims_px;
  let min_uv = texel * 0.5;
  let max_uv = vec2<f32>(1.0) - texel * 0.5;
  let suv = clamp(tile_uv, min_uv, max_uv);
  let ref_d = saturate(sh_ndc.z + max(u_scene.shadow_meta.z, 0.0005));
  var lit = 0.0;
  for (var tap = 0u; tap < 5u; tap = tap + 1u) {
    var tap_uv = suv;
    if (tap == 1u) {
      tap_uv = clamp(suv + vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 2u) {
      tap_uv = clamp(suv - vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 3u) {
      tap_uv = clamp(suv + vec2<f32>(0.0, texel.y), min_uv, max_uv);
    } else if (tap == 4u) {
      tap_uv = clamp(suv - vec2<f32>(0.0, texel.y), min_uv, max_uv);
    }
#ifdef SHADOW_GATHER_CSM
    lit = lit + shadow_sample_compare_2d_array_manual(tap_uv, layer, ref_d);
#else
    lit = lit + shadow_sample_compare_2d_array_manual(t_shadow_spot, tap_uv, layer, ref_d);
#endif
  }
  return lit * 0.2;
}

fn fb_sample_dir_shadow(world_pos: vec3<f32>, geom_n: vec3<f32>, pixel_xy: vec2<f32>) -> f32 {
#ifdef SHADOW_UNIFORM_NO_CSM
  return 1.0;
#elif SHADOW_UNIFORM_SINGLE_CSM
  let first = fb_sample_dir_cascade(0u, world_pos, geom_n, pixel_xy);
  return select(1.0, first.x, first.y > 0.5);
#else
SHADOW_FB_CASCADE_MULTI_BODY
#endif
}
