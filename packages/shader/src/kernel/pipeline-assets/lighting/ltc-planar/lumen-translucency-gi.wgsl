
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
  // Matches UE GetTranslucencyGridZParams (SI meters: logZScale=1.0, logZOffset=1.0, endDist=80m, gridZ=32).
  let z_slice = log2(max(view_z, 0.0) + 1.0) * 5.04743757;
  let norm_z = z_slice * (1.0 / 32.0);
  if (norm_z >= 1.0) {
    return vec4<f32>(0.0);
  }

  let gi_ext = kernel_lumen_translucency_gi_extent(dims);
  let gi_w = gi_ext.x;
  let gi_h = gi_ext.y;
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
  let amb_rgb = max(amb.rgb, vec3<f32>(0.0));
  let amb_lum = dot(amb_rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let norm_amb = amb_rgb / (amb_lum + 1e-5);
  let sh_r = vec4<f32>(amb_rgb.r, dir_l1 * norm_amb.r);
  let sh_g = vec4<f32>(amb_rgb.g, dir_l1 * norm_amb.g);
  let sh_b = vec4<f32>(amb_rgb.b, dir_l1 * norm_amb.b);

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
  return vec4<f32>(irr, saturate(amb.a * fade));
}

// Reads live Lumen maxReflectionRoughness (u_lumen.refl_params.y) from the combined translucency
// RC atlas metadata row, falling back to UE 5.9 default 0.4 when only plain GI is bound.
fn kernel_lumen_refl_max_roughness() -> f32 {
  let dims = vec2<f32>(textureDimensions(t_ssao_mask, 0));
  let gi_ext = kernel_lumen_translucency_gi_extent(dims);
  if (gi_ext.z > 0.5) {
    let meta_y = select(i32(dims.y) - 1, 384, u32(dims.y) == 388u && textureLoad(t_ssao_mask, vec2<i32>(1, i32(dims.y) - 1), 0).z <= 1000.0);
    let atlas_meta = textureLoad(t_ssao_mask, vec2<i32>(0, meta_y), 0);
    if (atlas_meta.x > 0.01) {
      return max(atlas_meta.x, 0.08);
    }
  }
  return 0.4;
}

fn kernel_lumen_tr_oct_encode(dir_in: vec3<f32>) -> vec2<f32> {
  let dir = normalize(dir_in);
  let ad = abs(dir);
  let r = sqrt(max(1.0 - ad.z, 0.0));
  let x = min(ad.x, ad.y) / (max(ad.x, ad.y) + 1e-20);
  var phi = 0.04190388180291657 - 0.02513909723434835 * x;
  phi = 0.08817706647753163 + phi * x;
  phi = -0.24733373328126894 + phi * x;
  phi = 0.006157201789828021 + phi * x;
  phi = 0.6362265452740161 + phi * x;
  phi = 0.000004067585662467885 + phi * x;
  phi = select(phi, 1.0 - phi, ad.x < ad.y);
  var uv = vec2<f32>(r - phi * r, phi * r);
  if (dir.z < 0.0) {
    uv = vec2<f32>(1.0 - uv.y, 1.0 - uv.x);
  }
  uv.x *= select(1.0, -1.0, dir.x < 0.0);
  uv.y *= select(1.0, -1.0, dir.y < 0.0);
  return saturate(uv * 0.5 + vec2<f32>(0.5));
}

fn kernel_lumen_sample_tr_rc_clipmap(
  world_pos: vec3<f32>,
  cam_pos: vec3<f32>,
  refl_dir: vec3<f32>,
  spacing: f32,
  y_offset: f32,
  inv_dims: vec2<f32>,
) -> vec4<f32> {
  let half_ext = spacing * 4.0;
  let origin = floor((cam_pos - vec3<f32>(half_ext)) / spacing) * spacing;
  let f = (world_pos - origin) / spacing - vec3<f32>(0.5);
  if (f.x < 0.0 || f.x > 7.0 || f.y < 0.0 || f.y > 7.0 || f.z < 0.0 || f.z > 7.0) {
    return vec4<f32>(0.0);
  }
  let base = vec3<i32>(floor(f));
  let frac = fract(f);
  // UE 5.9.0 LumenTranslucencyRadianceCache.cpp:40: ReprojectionRadiusScale = 10.
  let reproj_radius = 10.0 * spacing;
  let reproj_r2 = reproj_radius * reproj_radius;
  var rad_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let trilin = wx * wy * wz;
        if (trilin <= 1e-4) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(7));
        let probe_pos = origin + (vec3<f32>(lc) + vec3<f32>(0.5)) * spacing;
        let oc = world_pos - probe_pos;
        let b = dot(oc, refl_dir);
        let disc = b * b - (dot(oc, oc) - reproj_r2);
        var sample_dir = refl_dir;
        if (disc > 0.0) {
          let t_exit = max(-b + sqrt(disc), 0.0);
          let v = oc + refl_dir * t_exit;
          let v_len = length(v);
          if (v_len > 1e-4) {
            sample_dir = v / v_len;
          }
        }
        let p_idx = u32(lc.z * 64 + lc.y * 8 + lc.x);
        let tile_xy = vec2<f32>(f32(p_idx & 31u), f32(p_idx >> 5u));
        let oct_uv = kernel_lumen_tr_oct_encode(sample_dir);
        let px = tile_xy * 8.0 + vec2<f32>(1.0) + oct_uv * 6.0;
        let tap = textureSampleLevel(t_ssao_mask, s_env_cube, vec2<f32>(px.x, y_offset + px.y) * inv_dims, 0.0);
        if (tap.a > 0.01) {
          let w = trilin * saturate(tap.a);
          rad_sum += max(tap.rgb, vec3<f32>(0.0)) * w;
          w_sum += w;
        }
      }
    }
  }
  if (w_sum <= 1e-4) {
    return vec4<f32>(0.0);
  }
  let edge = min(min(f.x, 7.0 - f.x), min(min(f.y, 7.0 - f.y), min(f.z, 7.0 - f.z)));
  let fade = smoothstep(0.0, 1.0, edge);
  return vec4<f32>(rad_sum / w_sum, fade);
}

// UE 5.9.0 LumenTranslucencyRadianceCache.cpp:13-53 & ForwardLightingCommon.ush:469-495:
// Evaluates parallax-corrected World-Space Radiance Cache glossy reflections for non-front-layer
// translucency (glass back faces, multi-layer glazing, translucent behind glass) and OIT surfaces.
fn kernel_sample_lumen_translucency_rc_refl(
  world_pos: vec3<f32>,
  cam_pos: vec3<f32>,
  refl_dir: vec3<f32>,
  _roughness: f32,
) -> vec4<f32> {
  let dims = vec2<f32>(textureDimensions(t_ssao_mask, 0));
  let gi_ext = kernel_lumen_translucency_gi_extent(dims);
  if (gi_ext.z < 0.5) {
    return vec4<f32>(0.0);
  }
  let rc_y0 = gi_ext.w;
  let inv_dims = vec2<f32>(1.0) / dims;
  let c0 = kernel_lumen_sample_tr_rc_clipmap(world_pos, cam_pos, refl_dir, 2.5, rc_y0, inv_dims);
  if (c0.a >= 0.99) {
    return c0;
  }
  let c1 = kernel_lumen_sample_tr_rc_clipmap(world_pos, cam_pos, refl_dir, 7.5, rc_y0 + 128.0, inv_dims);
  if (c0.a <= 1e-4) {
    return c1;
  }
  if (c1.a <= 1e-4) {
    return c0;
  }
  return vec4<f32>(mix(c1.rgb, c0.rgb, c0.a), max(c0.a, c1.a));
}
