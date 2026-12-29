
// Detects whether t_ssao_mask carries the combined Translucency GI + 2-Clipmap RC Reflection atlas:
//   - Dynamic combined atlas: px (1, dims.y - 1) = (gi_w, gi_h, 1337.0, 1.0), px (0, dims.y - 1) = (max_rough, refl_i, rc_on, 1.0)
//   - Plain Translucency Volume SH GI atlas: full dims = (gi_w, gi_h)
fn kernel_lumen_translucency_gi_extent(dims: vec2<f32>) -> vec4<f32> {
  if (dims.y >= 264.0 && dims.x >= 256.0) {
    let meta1 = textureLoad(t_ssao_mask, vec2<i32>(1, i32(dims.y) - 1), 0);
    if (meta1.z > 1000.0 && meta1.x >= 16.0 && meta1.y >= 4.0) {
      return vec4<f32>(meta1.x, meta1.y, 1.0, meta1.y);
    }
    if (u32(dims.y) == 388u) {
      return vec4<f32>(dims.x, 128.0, 1.0, 128.0);
    }
  }
  return vec4<f32>(dims.x, dims.y, 0.0, dims.y);
}

// UE 5.9.0 LumenTranslucencyVolumeShared.ush & BasePassPixelShader.usf:445-476:
// Evaluates view-frustum-aligned exponential-Z 2-Band RGB SH Translucency Volume GI
// (packed Ambient + Directional across left/right halves of the 8x4 Z-slice 2D region of t_ssao_mask)
// via DotSH(TranslucencyGISH, CalcDiffuseTransferSH(world_normal, 1)) / PI.
fn kernel_sample_lumen_translucency_gi(
  world_pos: vec3<f32>,
  world_normal: vec3<f32>,
  cam_pos: vec3<f32>,
) -> vec4<f32> {
  let dims = vec2<f32>(textureDimensions(t_ssao_mask, 0));
  if (dims.x < 16.0 || dims.y < 4.0) {
    return vec4<f32>(0.0);
  }
  let clip = u_view.view_proj * vec4<f32>(world_pos, 1.0);
  if (u_view.ssr_proj_meta.z < 0.5 && clip.w <= 1e-4) {
    return vec4<f32>(0.0);
  }
  let inv_w = 1.0 / max(abs(clip.w), 1e-5);
  let screen_uv = vec2<f32>(clip.x * inv_w * 0.5 + 0.5, 0.5 - clip.y * inv_w * 0.5);
  if (screen_uv.x < 0.0 || screen_uv.x > 1.0 || screen_uv.y < 0.0 || screen_uv.y > 1.0) {
    return vec4<f32>(0.0);
  }
  let view_z = select(
    max(clip.w, 0.0),
    distance(world_pos, cam_pos),
    u_view.ssr_proj_meta.z >= 0.5,
  );
  let gi_ext = kernel_lumen_translucency_gi_extent(dims);
  let gi_w = gi_ext.x;
  let gi_h = gi_ext.y;
  // Matches UE GetTranslucencyGridZParams (dynamic zScale encoded at dir pixel (gi_w/2, 0).a,
  // falling back to default 32 / log2(81.0) = 5.04743757 when unset).
  let encoded_z_scale = textureLoad(t_ssao_mask, vec2<i32>(i32(gi_w * 0.5), 0), 0).a;
  let z_scale = select(5.04743757, encoded_z_scale, encoded_z_scale > 0.5 && encoded_z_scale < 64.0);
  let z_slice = log2(max(view_z, 0.0) + 1.0) * z_scale;
  let norm_z = z_slice * (1.0 / 32.0);
  if (norm_z >= 1.0) {
    return vec4<f32>(0.0);
  }

  let gi_uv_scale = vec2<f32>(gi_w, gi_h) / dims;
  let grid_xy = vec2<f32>(gi_w * (1.0 / 16.0), gi_h * 0.25);
  let half_cell = vec2<f32>(0.5) / max(grid_xy, vec2<f32>(1.0));
  let local_xy = clamp(screen_uv, half_cell, vec2<f32>(1.0) - half_cell);
  let zf = clamp(z_slice - 0.5, 0.0, 31.0);
  let z0 = u32(floor(zf));
  let z1 = min(z0 + 1u, 31u);
  let tz = fract(zf);

  let uv0_amb = vec2<f32>((f32(z0 & 7u) + local_xy.x) * 0.0625, (f32(z0 >> 3u) + local_xy.y) * 0.25) * gi_uv_scale;
  let uv1_amb = vec2<f32>((f32(z1 & 7u) + local_xy.x) * 0.0625, (f32(z1 >> 3u) + local_xy.y) * 0.25) * gi_uv_scale;
  let amb = mix(
    textureSampleLevel(t_ssao_mask, s_env_cube, uv0_amb, 0.0),
    textureSampleLevel(t_ssao_mask, s_env_cube, uv1_amb, 0.0),
    tz,
  );
  let dir_off = vec2<f32>(0.5 * gi_uv_scale.x, 0.0);
  let dir_l1 = mix(
    textureSampleLevel(t_ssao_mask, s_env_cube, uv0_amb + dir_off, 0.0).xyz,
    textureSampleLevel(t_ssao_mask, s_env_cube, uv1_amb + dir_off, 0.0).xyz,
    tz,
  );

  // Decode UE FTwoBandSHVectorRGB (TranslucencyVolumeEncoding.ush:25-37).
  // UE 5.9.0 BasePassPixelShader.usf:448-489: un-premultiply by amb.a so HZB-culled froxels
  // behind walls never dim adjacent valid froxels, and compute coverage strictly from far-Z fade
  // (never amb.a * fade) so indoor wall edges never blend in unoccluded outdoor SkyLight.
  let inv_valid = select(0.0, 1.0 / max(amb.a, 1e-4), amb.a > 1e-4);
  let amb_rgb = max(amb.rgb, vec3<f32>(0.0)) * inv_valid;
  let dir_unpremult = dir_l1 * inv_valid;
  let amb_lum = dot(amb_rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let norm_amb = amb_rgb / (amb_lum + 1e-5);
  let sh_r = vec4<f32>(amb_rgb.r, dir_unpremult * norm_amb.r);
  let sh_g = vec4<f32>(amb_rgb.g, dir_unpremult * norm_amb.g);
  let sh_b = vec4<f32>(amb_rgb.b, dir_unpremult * norm_amb.b);

  // Evaluate DotSH(TranslucencyGISH, CalcDiffuseTransferSH(world_normal, 1)) / PI.
  let n_len = length(world_normal);
  let nn = select(vec3<f32>(0.0, 1.0, 0.0), world_normal / n_len, n_len > 1e-5);
  let transfer = vec4<f32>(
    0.28209479,
    -0.32573501 * nn.y,
    0.32573501 * nn.z,
    -0.32573501 * nn.x,
  );
  let irr = max(vec3<f32>(dot(sh_r, transfer), dot(sh_g, transfer), dot(sh_b, transfer)), vec3<f32>(0.0));
  let fade = saturate((1.0 - norm_z) * 16.0);
  return vec4<f32>(irr, fade);
}
