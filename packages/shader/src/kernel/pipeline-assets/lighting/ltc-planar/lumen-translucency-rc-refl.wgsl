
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

// Reads live Lumen Reflections active flag from the combined translucency RC atlas metadata row
// (`atlas_meta.z > 0.5`) so GI=ON + Reflections=OFF falls back cleanly to translucent inline SSR
// (UE 5.9.0 ForwardLightingCommon.ush:510) while keeping opaque Screen Probe rough specular active.
fn kernel_lumen_refl_enabled() -> bool {
  let dims = vec2<f32>(textureDimensions(t_ssao_mask, 0));
  let gi_ext = kernel_lumen_translucency_gi_extent(dims);
  if (gi_ext.z > 0.5) {
    let meta_y = select(i32(dims.y) - 1, 384, u32(dims.y) == 388u && textureLoad(t_ssao_mask, vec2<i32>(1, i32(dims.y) - 1), 0).z <= 1000.0);
    return textureLoad(t_ssao_mask, vec2<i32>(0, meta_y), 0).z > 0.5;
  }
  return true;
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
  roughness: f32,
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
  // UE 5.9.0 LumenTranslucencyRadianceCache.cpp:40 & LumenRadianceCacheInterpolation.ush:335-360:
  // Single exact parallax correction against un-parallaxed atlas probes with
  // ReprojectionRadiusScale = 10.0 * sqrt(3) * spacing and solid-angle CorrectionFactor.
  let reproj_radius = 10.0 * 1.73205081 * spacing;
  let reproj_r2 = reproj_radius * reproj_radius;
  let rough_blur = saturate((roughness - 0.12) / 0.88) * 1.25;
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
        var correction_factor = 1.0;
        if (disc > 0.0) {
          let t_exit = max(-b + sqrt(disc), 0.0);
          let v = oc + refl_dir * t_exit;
          let v_len = length(v);
          let denom = reproj_radius * dot(v, refl_dir);
          if (v_len > 1e-4 && denom > 1e-4) {
            sample_dir = v / v_len;
            correction_factor = clamp((t_exit * t_exit) / denom, 0.25, 2.5);
          }
        }
        let p_idx = u32(lc.z * 64 + lc.y * 8 + lc.x);
        let tile_xy = vec2<f32>(f32(p_idx & 31u), f32(p_idx >> 5u));
        let tile_origin = vec2<f32>(tile_xy.x * 8.0, y_offset + tile_xy.y * 8.0);
        let oct_uv = kernel_lumen_tr_oct_encode(sample_dir);
        let px = tile_origin + vec2<f32>(1.0) + oct_uv * 6.0;
        var tap = textureSampleLevel(t_ssao_mask, s_env_cube, px * inv_dims, 0.0);
        if (rough_blur > 0.05) {
          let tmin = tile_origin + vec2<f32>(0.5);
          let tmax = tile_origin + vec2<f32>(7.5);
          let t0 = textureSampleLevel(t_ssao_mask, s_env_cube, clamp(px + vec2<f32>(rough_blur, rough_blur), tmin, tmax) * inv_dims, 0.0);
          let t1 = textureSampleLevel(t_ssao_mask, s_env_cube, clamp(px + vec2<f32>(-rough_blur, rough_blur), tmin, tmax) * inv_dims, 0.0);
          let t2 = textureSampleLevel(t_ssao_mask, s_env_cube, clamp(px + vec2<f32>(rough_blur, -rough_blur), tmin, tmax) * inv_dims, 0.0);
          let t3 = textureSampleLevel(t_ssao_mask, s_env_cube, clamp(px + vec2<f32>(-rough_blur, -rough_blur), tmin, tmax) * inv_dims, 0.0);
          tap = (tap + t0 + t1 + t2 + t3) * 0.2;
        }
        if (tap.a > 0.01) {
          let w = trilin * saturate(tap.a);
          rad_sum += max(tap.rgb, vec3<f32>(0.0)) * (correction_factor * w);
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
// Evaluates single-parallax + CorrectionFactor World-Space Radiance Cache glossy reflections for
// non-front-layer translucency (glass back faces, multi-layer glazing, translucent behind glass) and OIT surfaces.
fn kernel_sample_lumen_translucency_rc_refl(
  world_pos: vec3<f32>,
  cam_pos: vec3<f32>,
  refl_dir: vec3<f32>,
  roughness: f32,
) -> vec4<f32> {
  let dims = vec2<f32>(textureDimensions(t_ssao_mask, 0));
  let gi_ext = kernel_lumen_translucency_gi_extent(dims);
  if (gi_ext.z < 0.5) {
    return vec4<f32>(0.0);
  }
  let rc_y0 = gi_ext.w;
  let inv_dims = vec2<f32>(1.0) / dims;
  let c0 = kernel_lumen_sample_tr_rc_clipmap(world_pos, cam_pos, refl_dir, roughness, 3.0, rc_y0, inv_dims);
  if (c0.a >= 0.99) {
    return c0;
  }
  let c1 = kernel_lumen_sample_tr_rc_clipmap(world_pos, cam_pos, refl_dir, roughness, 12.0, rc_y0 + 128.0, inv_dims);
  if (c0.a <= 1e-4) {
    return c1;
  }
  if (c1.a <= 1e-4) {
    return c0;
  }
  return vec4<f32>(mix(c1.rgb, c0.rgb, c0.a), max(c0.a, c1.a));
}
