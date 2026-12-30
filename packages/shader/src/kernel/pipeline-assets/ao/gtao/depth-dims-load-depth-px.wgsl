
struct GtaoUniforms {
  // InvDeviceZToWorldZTransform:
  //   ortho:       (linearScale, linearBias, 0, 0)
  //   perspective: (0, 0, c0, c1) where 1 / z_view = c0 * (1 - d) + c1 * d
  inv_device_z_to_view_z: vec4<f32>,
  // ScreenToViewSpace: (scaleX, scaleY, biasX, biasY)
  screen_to_view: vec4<f32>,
  // x: fadeDistance (<= 0 disables fade), y: fadeRadius, z: 0, w: 0
  fade_params: vec4<f32>,
  // x: radius, y: thickness, z: intensity, w: frameIndex
  params: vec4<f32>,
  // x: width, y: height, z: invWidth, w: invHeight
  screen: vec4<f32>,
  // x: useGBufferNormal (0 or 1), y: sliceCount, z: stepsPerSide, w: normalEncoding (0=view, 1=view-packed, 2=world)
  flags: vec4<f32>,
  view_mat: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> u_gtao: GtaoUniforms;
#ifdef MSAA_DEPTH
@group(0) @binding(1) var gtao_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(1) var gtao_depth: texture_depth_2d;
#endif
@group(0) @binding(2) var gtao_normal: texture_2d<f32>;

fn load_depth_px(coord: vec2<i32>, dims: vec2<i32>) -> f32 {
  return textureLoad(gtao_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0);
}

fn is_sky_depth(depth: f32) -> bool {
  let zp = u_gtao.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let is_reverse_z = select(zp.x > 0.0, abs(zp.z) < abs(zp.w), is_persp);
  return select(depth >= 0.999999, depth <= 0.0, is_reverse_z);
}

fn reconstruct_view_pos(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let zp = u_gtao.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let denom = zp.z * (1.0 - depth) + zp.w * depth;
  let persp_z = select(0.0, 1.0 / denom, abs(denom) > 1e-7);
  let z_v = select(zp.x * depth + zp.y, persp_z, is_persp);
  let xy_scale = select(1.0, z_v, is_persp);
  let xy = (uv * u_gtao.screen_to_view.xy + u_gtao.screen_to_view.zw) * xy_scale;
  return vec3<f32>(xy, z_v);
}

fn reconstruct_view_normal(coord: vec2<i32>, dims: vec2<i32>, p0: vec3<f32>, d0: f32) -> vec3<f32> {
  let inv_dims = vec2<f32>(1.0) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_l = load_depth_px(coord + vec2<i32>(-1, 0), dims);
  let d_r = load_depth_px(coord + vec2<i32>( 1, 0), dims);
  let d_u = load_depth_px(coord + vec2<i32>(0, -1), dims);
  let d_d = load_depth_px(coord + vec2<i32>(0,  1), dims);
  let d_l2 = load_depth_px(coord + vec2<i32>(-2, 0), dims);
  let d_r2 = load_depth_px(coord + vec2<i32>( 2, 0), dims);
  let d_u2 = load_depth_px(coord + vec2<i32>(0, -2), dims);
  let d_d2 = load_depth_px(coord + vec2<i32>(0,  2), dims);
  // 2nd-order collinearity criterion in NDC depth (affine on any tilted plane):
  // selects the continuous side cleanly across sloping ground and depth silhouettes.
  let err_l = select(abs(2.0 * d_l - d_l2 - d0), 1e6, coord.x < 2);
  let err_r = select(abs(2.0 * d_r - d_r2 - d0), 1e6, coord.x >= dims.x - 2);
  let err_u = select(abs(2.0 * d_u - d_u2 - d0), 1e6, coord.y < 2);
  let err_d = select(abs(2.0 * d_d - d_d2 - d0), 1e6, coord.y >= dims.y - 2);
  let uv_l = (vec2<f32>(coord + vec2<i32>(-1, 0)) + 0.5) * inv_dims;
  let uv_r = (vec2<f32>(coord + vec2<i32>( 1, 0)) + 0.5) * inv_dims;
  let uv_u = (vec2<f32>(coord + vec2<i32>(0, -1)) + 0.5) * inv_dims;
  let uv_d = (vec2<f32>(coord + vec2<i32>(0,  1)) + 0.5) * inv_dims;
  let pl = reconstruct_view_pos(uv_l, d_l);
  let pr = reconstruct_view_pos(uv_r, d_r);
  let pu = reconstruct_view_pos(uv_u, d_u);
  let pd = reconstruct_view_pos(uv_d, d_d);
  let dx = select(p0 - pl, pr - p0, err_r < err_l);
  let dy = select(p0 - pu, pd - p0, err_d < err_u);
  let n = cross(dy, dx);
  let len = length(n);
  return select(vec3<f32>(0.0, 0.0, 1.0), n / len, len > 1e-6);
}

// Jimenez 2016 / 4x4 complementary spatial direction & step offset pattern:
// Every 4x4 tile visits all 16 rotation offsets uniformly so a 5-tap separable [0.5, 1, 1, 1, 0.5]
// spatial filter cancels single-frame pattern variance cleanly even when temporalBlend == 0.
fn gtao_spatial_direction(px: u32, py: u32) -> f32 {
  return (1.0 / 16.0) * f32((((px + py) & 3u) << 2u) + (px & 3u));
}

fn gtao_spatial_offset(px: u32, py: u32) -> f32 {
  return 0.25 * f32((py - px) & 3u);
}

fn gtao_temporal_rotation(frame_idx: u32) -> f32 {
  let idx = frame_idx % 6u;
  if (idx == 1u) { return 60.0 / 360.0; }
  if (idx == 2u) { return 300.0 / 360.0; }
  if (idx == 3u) { return 180.0 / 360.0; }
  if (idx == 4u) { return 240.0 / 360.0; }
  if (idx == 5u) { return 120.0 / 360.0; }
  return 0.0;
}

fn gtao_temporal_offset(frame_idx: u32) -> f32 {
  let idx = frame_idx & 3u;
  if (idx == 1u) { return 0.5; }
  if (idx == 2u) { return 0.25; }
  if (idx == 3u) { return 0.75; }
  return 0.0;
}

// Smooth radial + thickness attenuation: preserves tight contact AO (abs(v.z) <= 0.50 * thickness),
// fades C1-smoothly across curved geometry (no binary ring cliff), and strictly rejects foreground occluders
// beyond thickness (zero background halo bleed).
fn gtao_sample_weight(v: vec3<f32>, len: f32, radius: f32, thickness: f32) -> f32 {
  let dist_ratio = min(len / radius, 1.0);
  let radial_w = 1.0 - dist_ratio * dist_ratio;
  let thick_ratio = min(abs(v.z) / thickness, 1.0);
  let thick_w = 1.0 - smoothstep(0.50, 1.0, thick_ratio);
  return radial_w * thick_w;
}

fn gtao_integrate_arc(h1: f32, h2: f32, n: f32) -> f32 {
  return gtaoSliceIntegral(n, h1, h2);
}

fn sample_horizon_cos(
  max_c: f32,
  coord: vec2<i32>,
  sample_uv_raw: vec2<f32>,
  dims: vec2<i32>,
  dims_f: vec2<f32>,
  inv_dims: vec2<f32>,
  p0: vec3<f32>,
  view_dir: vec3<f32>,
  normal_v: vec3<f32>,
  view_z: f32,
  radius: f32,
  thickness: f32,
) -> f32 {
  if (any(sample_uv_raw < vec2<f32>(0.0)) || any(sample_uv_raw >= vec2<f32>(1.0))) {
    return max_c;
  }
  let sample_coord = clamp(vec2<i32>(sample_uv_raw * dims_f), vec2<i32>(0), dims - vec2<i32>(1));
  if (all(sample_coord == coord)) {
    return max_c;
  }
  let d = load_depth_px(sample_coord, dims);
  if (is_sky_depth(d)) {
    return max_c;
  }
  let uv_c = (vec2<f32>(sample_coord) + 0.5) * inv_dims;
  let v = reconstruct_view_pos(uv_c, d) - p0;
  let len = length(v);
  let plane_bias = max(1e-3 * view_z, len * 0.02);
  if (len <= 1e-4 || dot(v, normal_v) <= plane_bias) {
    return max_c;
  }
  let w = gtao_sample_weight(v, len, radius, thickness);
  if (w <= 1e-5) {
    return max_c;
  }
  let h_cos = dot(v / len, view_dir);
  return mix(max_c, max(max_c, h_cos), w);
}

@fragment
fn fs_main(in: GtaoVsOut) -> @location(0) vec4<f32> {
#ifdef MSAA_DEPTH
  let dims = vec2<i32>(textureDimensions(gtao_depth));
#else
  let dims = vec2<i32>(textureDimensions(gtao_depth, 0));
#endif
  let dims_f = max(vec2<f32>(dims), vec2<f32>(1.0));
  let inv_dims = vec2<f32>(1.0) / dims_f;
  let coord = clamp(vec2<i32>(in.uv * dims_f), vec2<i32>(0), dims - vec2<i32>(1));
  let depth0 = load_depth_px(coord, dims);
  if (is_sky_depth(depth0)) {
    return vec4<f32>(1.0, 1e4, 0.0, 1.0);
  }

  let uv0 = (vec2<f32>(coord) + 0.5) * inv_dims;
  let is_persp = (abs(u_gtao.inv_device_z_to_view_z.z) + abs(u_gtao.inv_device_z_to_view_z.w)) > 0.0;
  let p0 = reconstruct_view_pos(uv0, depth0);
  let view_z = max(-p0.z, 0.01);
  let fade_dist = u_gtao.fade_params.x;
  if (fade_dist > 0.0 && view_z >= fade_dist) {
    return vec4<f32>(1.0, view_z, 0.0, 1.0);
  }

  let radius = max(u_gtao.params.x, 0.05);
  let thickness = max(u_gtao.params.y, 0.1);
  let intensity = max(u_gtao.params.z, 0.0);
  let world_height = max(abs(u_gtao.screen_to_view.y) * select(1.0, view_z, is_persp), 1e-4);
  let raw_screen_radius = (radius * dims_f.y) / world_height;
  if (raw_screen_radius < 1.0) {
    return vec4<f32>(1.0, view_z, 0.0, 1.0);
  }
  let screen_radius = min(raw_screen_radius, 128.0);
  let view_dir = select(vec3<f32>(0.0, 0.0, 1.0), normalize(-p0), is_persp);

  var normal_v = vec3<f32>(0.0, 0.0, 1.0);
  var has_gbuf_n = false;
  if (u_gtao.flags.x > 0.5) {
    let n_dims = vec2<i32>(textureDimensions(gtao_normal, 0));
    let n_coord = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let sampled_n4 = textureLoad(gtao_normal, n_coord, 0);
    let n_mode = u32(max(u_gtao.flags.w, 0.0) + 0.5);
    if (n_mode == 1u) {
      if (sampled_n4.a > 0.01) {
        let unpacked_n = sampled_n4.xyz * 2.0 - vec3<f32>(1.0);
        if (dot(unpacked_n, unpacked_n) > 0.01) {
          normal_v = normalize(unpacked_n);
          has_gbuf_n = true;
        }
      }
    } else if (n_mode == 2u) {
      if (dot(sampled_n4.xyz, sampled_n4.xyz) > 0.01) {
        let view_n = (u_gtao.view_mat * vec4<f32>(sampled_n4.xyz, 0.0)).xyz;
        if (dot(view_n, view_n) > 0.01) {
          normal_v = normalize(view_n);
          has_gbuf_n = true;
        }
      }
    } else if (dot(sampled_n4.xyz, sampled_n4.xyz) > 0.01) {
      normal_v = normalize(sampled_n4.xyz);
      has_gbuf_n = true;
    }
  }
  if (!has_gbuf_n) {
    normal_v = reconstruct_view_normal(coord, dims, p0, depth0);
  }
  if (dot(normal_v, view_dir) < 0.0) {
    normal_v = -normal_v;
  }

  let px = u32(max(in.pos.x, 0.0));
  let py = u32(max(in.pos.y, 0.0));
  let frame_idx = u32(max(u_gtao.params.w, 0.0) + 0.5);
  let noise_rot = fract(gtao_spatial_direction(px, py) + gtao_temporal_rotation(frame_idx));
  let noise_step = fract(gtao_spatial_offset(px, py) + gtao_temporal_offset(frame_idx));
  let slice_count = clamp(u32(u_gtao.flags.y + 0.5), 2u, 4u);
  let steps = clamp(u32(u_gtao.flags.z + 0.5), 2u, 6u);
  let inv_slice_count = 1.0 / f32(slice_count);
  let inv_steps = 1.0 / f32(steps);
  let pi = 3.14159265;
  let half_pi = 1.57079633;

  var occlusion = 0.0;
  for (var s = 0u; s < slice_count; s = s + 1u) {
    let phi = (f32(s) + noise_rot) * (pi * inv_slice_count);
    let omega = vec2<f32>(cos(phi), sin(phi));
    let dir_v = vec3<f32>(omega.x, -omega.y, 0.0);
    let ortho_raw = dir_v - dot(dir_v, view_dir) * view_dir;
    let ortho_len2 = dot(ortho_raw, ortho_raw);
    let ortho_dir = select(vec3<f32>(1.0, 0.0, 0.0), ortho_raw * inverseSqrt(ortho_len2), ortho_len2 > 1e-8);
    let axis_v = normalize(cross(ortho_dir, view_dir));
    let proj_n = normal_v - axis_v * dot(normal_v, axis_v);
    let proj_n_len = max(length(proj_n), 1e-5);
    let proj_n_unit = proj_n / proj_n_len;
    let cos_n = clamp(dot(proj_n_unit, view_dir), -1.0, 1.0);
    let sin_n_slice = clamp(dot(ortho_dir, proj_n_unit), -1.0, 1.0);
    let sign_n = select(-1.0, 1.0, sin_n_slice >= 0.0);
    let n_angle = sign_n * acos(cos_n);

    // Jimenez 2016 /:
    // initialize horizon cosines to the slice tangent plane, march gap-free stratified quadratic steps
    // with per-slice phase offset, and attenuate distant/detached samples smoothly.
    var max_c1 = -sin_n_slice;
    var max_c2 = sin_n_slice;
    let slice_step_jitter = fract(noise_step + f32(s) * inv_slice_count);
    for (var st = 1u; st <= steps; st = st + 1u) {
      let frac = (f32(st) - 1.0 + slice_step_jitter + 0.125) * inv_steps;
      let step_px = 1.0 + (screen_radius - 1.0) * (frac * frac);
      let step_uv = omega * step_px * inv_dims;
      max_c1 = sample_horizon_cos(
        max_c1,
        coord,
        uv0 + step_uv,
        dims,
        dims_f,
        inv_dims,
        p0,
        view_dir,
        normal_v,
        view_z,
        radius,
        thickness,
      );
      max_c2 = sample_horizon_cos(
        max_c2,
        coord,
        uv0 - step_uv,
        dims,
        dims_f,
        inv_dims,
        p0,
        view_dir,
        normal_v,
        view_z,
        radius,
        thickness,
      );
    }

    let h1 = n_angle + clamp(acos(clamp(max_c1, -1.0, 1.0)) - n_angle, -half_pi, half_pi);
    let h2 = n_angle + clamp(-acos(clamp(max_c2, -1.0, 1.0)) - n_angle, -half_pi, half_pi);
    let open_arc = gtao_integrate_arc(n_angle - half_pi, n_angle + half_pi, n_angle);
    let slice_occ = proj_n_len * max(0.0, open_arc - gtao_integrate_arc(h2, h1, n_angle));
    occlusion = occlusion + select(slice_occ, 0.0, slice_occ < 1e-4);
  }

  let raw_ao = saturate(1.0 - occlusion * inv_slice_count);
  var shaped = saturate(pow(raw_ao, max(intensity, 0.01)));
  if (fade_dist > 0.0) {
    let fade_radius = max(u_gtao.fade_params.y, 1e-4);
    let fade_t = saturate((view_z - (fade_dist - fade_radius)) / fade_radius);
    shaped = mix(shaped, 1.0, fade_t);
  }
  return vec4<f32>(shaped, view_z, 0.0, 1.0);
}
