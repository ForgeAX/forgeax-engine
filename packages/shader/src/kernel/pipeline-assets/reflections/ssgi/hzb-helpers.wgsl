
struct SsgiUniforms {
  inv_device_z_to_view_z: vec4<f32>,
  screen_to_view: vec4<f32>,
  // x: width, y: height, z: halfProjScale, w: cameraFar
  resolution_params: vec4<f32>,
  // x: radius, y: expFactor, z: thickness, w: backfaceLighting
  ray_params: vec4<f32>,
  // x: sliceCount, y: stepCount, z: aoIntensity, w: giIntensity
  counts_and_intensity: vec4<f32>,
  // x: temporalDirection, y: temporalOffset, z: useScreenSpaceSampling (0|1), w: useLinearThickness (0|1)
  temporal_flags: vec4<f32>,
  // x: useGBufferNormal (0|1), y: normalEncoding (0=view, 1=view-packed, 2=world), z: isReverseZ (0|1), w: hzbMaxMip
  normal_depth_flags: vec4<f32>,
  // x: hzbMode (0=off, 1=linear-view, 2=device-depth), y: hzbMipBias, z: maxLumaClamp, w: 0
  hzb_params: vec4<f32>,
  view_mat: mat4x4<f32>,
};

struct SsgiOut {
  @location(0) ao: vec4<f32>,
  @location(1) gi: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_ssgi: SsgiUniforms;
@group(0) @binding(1) var s_linear: sampler;
@group(0) @binding(2) var t_beauty: texture_2d<f32>;
#ifdef SSGI_MSAA_DEPTH
@group(0) @binding(3) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(3) var t_depth: texture_depth_2d;
#endif
@group(0) @binding(4) var t_normal: texture_2d<f32>;

const SSGI_PI: f32 = 3.141592654;
const SSGI_HALF_PI: f32 = 1.570796327;
const SSGI_MAX_RAY: u32 = 32u;

fn safe_normalize(v: vec3<f32>) -> vec3<f32> {
  let l2 = dot(v, v);
  if (l2 > 1e-12) {
    return v * inverseSqrt(l2);
  }
  return vec3<f32>(0.0, 0.0, 1.0);
}

fn is_sky_depth(depth: f32) -> bool {
  return select(depth >= 0.999999, depth <= 1e-6, u_ssgi.normal_depth_flags.z > 0.5);
}

fn load_depth_px(coord: vec2<i32>, dims: vec2<i32>) -> f32 {
  return textureLoad(t_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0);
}

fn sample_depth_uv(uv_in: vec2<f32>, dims: vec2<i32>) -> f32 {
  let coord = vec2<i32>(floor(clamp(uv_in, vec2<f32>(0.0), vec2<f32>(0.999999)) * vec2<f32>(dims)));
  return load_depth_px(coord, dims);
}

fn reconstruct_view_pos(uv_in: vec2<f32>, depth: f32) -> vec3<f32> {
  let zp = u_ssgi.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let denom = zp.z * (1.0 - depth) + zp.w * depth;
  let persp_z = select(0.0, 1.0 / denom, abs(denom) > 1e-7);
  let z_v = select(zp.x * depth + zp.y, persp_z, is_persp);
  let xy_scale = select(1.0, z_v, is_persp);
  let xy = (uv_in * u_ssgi.screen_to_view.xy + u_ssgi.screen_to_view.zw) * xy_scale;
  return vec3<f32>(xy, z_v);
}

fn reconstruct_view_normal_from_depth(coord: vec2<i32>, dims: vec2<i32>, p0: vec3<f32>, d0: f32) -> vec3<f32> {
  let inv_dims = vec2<f32>(1.0) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_l = load_depth_px(coord + vec2<i32>(-1, 0), dims);
  let d_r = load_depth_px(coord + vec2<i32>( 1, 0), dims);
  let d_u = load_depth_px(coord + vec2<i32>(0, -1), dims);
  let d_d = load_depth_px(coord + vec2<i32>(0,  1), dims);
  let d_l2 = load_depth_px(coord + vec2<i32>(-2, 0), dims);
  let d_r2 = load_depth_px(coord + vec2<i32>( 2, 0), dims);
  let d_u2 = load_depth_px(coord + vec2<i32>(0, -2), dims);
  let d_d2 = load_depth_px(coord + vec2<i32>(0,  2), dims);
  let err_l = select(abs(2.0 * d_l - d_l2 - d0), 1e6, coord.x < 2 || is_sky_depth(d_l));
  let err_r = select(abs(2.0 * d_r - d_r2 - d0), 1e6, coord.x >= dims.x - 2 || is_sky_depth(d_r));
  let err_u = select(abs(2.0 * d_u - d_u2 - d0), 1e6, coord.y < 2 || is_sky_depth(d_u));
  let err_d = select(abs(2.0 * d_d - d_d2 - d0), 1e6, coord.y >= dims.y - 2 || is_sky_depth(d_d));
  let pl = reconstruct_view_pos((vec2<f32>(coord + vec2<i32>(-1, 0)) + 0.5) * inv_dims, d_l);
  let pr = reconstruct_view_pos((vec2<f32>(coord + vec2<i32>( 1, 0)) + 0.5) * inv_dims, d_r);
  let pu = reconstruct_view_pos((vec2<f32>(coord + vec2<i32>(0, -1)) + 0.5) * inv_dims, d_u);
  let pd = reconstruct_view_pos((vec2<f32>(coord + vec2<i32>(0,  1)) + 0.5) * inv_dims, d_d);
  let dx = select(p0 - pl, pr - p0, err_r < err_l);
  let dy = select(p0 - pu, pd - p0, err_d < err_u);
  return safe_normalize(cross(dy, dx));
}

fn sample_view_normal(uv_in: vec2<f32>, dims: vec2<i32>, p0: vec3<f32>, d0: f32, has_raw_d0: bool) -> vec3<f32> {
  if (u_ssgi.normal_depth_flags.x > 0.5) {
    let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
    let n_coord = clamp(vec2<i32>(uv_in * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let sampled_n4 = textureLoad(t_normal, n_coord, 0);
    let n_mode = u32(max(u_ssgi.normal_depth_flags.y, 0.0) + 0.5);
    var n = vec3<f32>(0.0);
    if (n_mode == 1u) {
      if (sampled_n4.a > 0.01) {
        n = sampled_n4.xyz * 2.0 - vec3<f32>(1.0);
      }
    } else if (n_mode == 2u) {
      n = (u_ssgi.view_mat * vec4<f32>(sampled_n4.xyz, 0.0)).xyz;
    } else {
      n = sampled_n4.xyz;
    }
    let l2 = dot(n, n);
    if (l2 > 0.01 && l2 < 1e12) {
      return n * inverseSqrt(l2);
    }
  }
  let coord = vec2<i32>(floor(clamp(uv_in, vec2<f32>(0.0), vec2<f32>(0.999999)) * vec2<f32>(dims)));
  let raw_d = select(load_depth_px(coord, dims), d0, has_raw_d0);
  return reconstruct_view_normal_from_depth(coord, dims, p0, raw_d);
}

fn ssgi_fast_acos_v2(value: vec2<f32>) -> vec2<f32> {
  let av = abs(value);
  let out_val = (av * (-0.156583) + vec2<f32>(SSGI_HALF_PI)) * sqrt(max(vec2<f32>(1.0) - av, vec2<f32>(0.0)));
  let x = select(SSGI_PI - out_val.x, out_val.x, value.x >= 0.0);
  let y = select(SSGI_PI - out_val.y, out_val.y, value.y >= 0.0);
  return vec2<f32>(x, y);
}

fn interleaved_gradient_noise(sc: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(sc, vec2<f32>(0.06711056, 0.00583715))));
}

fn ssgi_rand(v: vec2<f32>) -> f32 {
  return fract(sin(dot(v, vec2<f32>(12.9898, 78.233))) * 43758.5453);
}

fn ssgi_popcount32(x: u32) -> u32 {
  var v = x - ((x >> 1u) & 0x55555555u);
  v = (v & 0x33333333u) + ((v >> 2u) & 0x33333333u);
  return (((v + (v >> 4u)) & 0x0F0F0F0Fu) * 0x01010101u) >> 24u;
}

fn compute_occluded_bits(min_h: f32, max_h: f32) -> u32 {
  let start_int = u32(clamp(min_h * f32(SSGI_MAX_RAY), 0.0, 32.0));
  let angle_int = u32(clamp(ceil(max(max_h - min_h, 0.0) * f32(SSGI_MAX_RAY)), 0.0, 32.0));
  if (angle_int == 0u || start_int >= 32u) {
    return 0u;
  }
  var mask: u32 = 0xFFFFFFFFu;
  if (angle_int < 32u) {
    mask = 0xFFFFFFFFu >> (32u - angle_int);
  }
  return mask << start_int;
}

@fragment
fn fs_main(in: SsgiVsOut) -> SsgiOut {
#ifdef SSGI_MSAA_DEPTH
  let dims = vec2<i32>(textureDimensions(t_depth));
#else
  let dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let depth = sample_depth_uv(in.uv, dims);
  if (is_sky_depth(depth)) {
    return SsgiOut(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(0.0, 0.0, 0.0, 1.0));
  }

  let view_pos = reconstruct_view_pos(in.uv, depth);
  let view_normal = sample_view_normal(in.uv, dims, view_pos, depth, true);
  let view_dir = safe_normalize(-view_pos);

  let sc = in.pos.xy;
  let noise_offset = 0.25 * f32((i32(sc.y) - i32(sc.x)) & 3);
  let noise_dir = interleaved_gradient_noise(sc);
  let temporal_dir = u_ssgi.temporal_flags.x;
  let temporal_off = u_ssgi.temporal_flags.y;
  let use_screen_space = u_ssgi.temporal_flags.z > 0.5;
  let use_lin_thick = u_ssgi.temporal_flags.w > 0.5;

  let jitter_idx = temporal_dir * 0.02;
  let initial_ray_step = fract(noise_offset + temporal_off) + ssgi_rand((in.uv + vec2<f32>(jitter_idx)) * 2.0 - vec2<f32>(1.0));

  let res = max(u_ssgi.resolution_params.xy, vec2<f32>(1.0));
  let half_proj_scale = u_ssgi.resolution_params.z;
  let cam_far = max(u_ssgi.resolution_params.w, 1e-3);

  let radius = max(u_ssgi.ray_params.x, 1e-3);
  let exp_factor = max(u_ssgi.ray_params.y, 0.1);
  let thickness = max(u_ssgi.ray_params.z, 1e-4);
  let backface_lighting = max(u_ssgi.ray_params.w, 0.0);

  let slice_count = clamp(u32(round(u_ssgi.counts_and_intensity.x)), 1u, 6u);
  let step_count = clamp(u32(round(u_ssgi.counts_and_intensity.y)), 1u, 32u);
  let ao_intensity = max(u_ssgi.counts_and_intensity.z, 0.0);
  let gi_intensity = max(u_ssgi.counts_and_intensity.w, 0.0);

  var step_radius: f32;
  if (use_screen_space) {
    step_radius = radius * (res.x * 0.5) / 16.0;
  } else {
    step_radius = max(radius * half_proj_scale / max(-view_pos.z, 1e-4), f32(step_count));
  }
  step_radius = step_radius / (f32(step_count) + 1.0);
  let radius_vs = max(1.0, f32(step_count) - 1.0) * step_radius;
  let inv_radius_vs = 1.0 / max(radius_vs, 1e-5);

  var ao_acc = 0.0;
  var color_acc = vec3<f32>(0.0);
  let luma_w = vec3<f32>(0.2126, 0.7152, 0.0722);

  for (var s: u32 = 0u; s < slice_count; s = s + 1u) {
    let rotation_angle = (f32(s) + noise_dir + temporal_dir) * (SSGI_PI / f32(slice_count));
    let slice_dir = vec3<f32>(cos(rotation_angle), sin(rotation_angle), 0.0);
    let slice_texel = slice_dir.xy / res;

    let plane_normal = safe_normalize(cross(slice_dir, view_dir));
    let tangent = cross(view_dir, plane_normal);
    let projected_normal = view_normal - plane_normal * dot(view_normal, plane_normal);
    let proj_len2 = dot(projected_normal, projected_normal);
    let proj_norm = select(view_dir, projected_normal * inverseSqrt(max(proj_len2, 1e-10)), proj_len2 > 1e-10);
    let cos_n = clamp(dot(proj_norm, view_dir), -1.0, 1.0);
    let n_angle = -sign(dot(projected_normal, tangent)) * acos(cos_n);

    var occluded_bits: u32 = 0u;

    for (var side: u32 = 0u; side < 2u; side = side + 1u) {
      let dir_is_right = (side == 0u);
      let uv_dir = select(vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, -1.0), dir_is_right);
      let sampling_dir = select(-1.0, 1.0, dir_is_right);
      var prev_px = 0.0;

      for (var step_i: u32 = 0u; step_i < step_count; step_i = step_i + 1u) {
        let fi = f32(step_i);
        let offset = pow(abs(step_radius * (fi + initial_ray_step) * inv_radius_vs), exp_factor) * radius_vs;
        let cur_px = max(offset, fi + 1.0);
        let stride_px = max(cur_px - prev_px, 1.0);
        prev_px = cur_px;
        let sample_uv = in.uv + (slice_texel * cur_px) * uv_dir;

        if (sample_uv.x <= 0.0 || sample_uv.y <= 0.0 || sample_uv.x >= 1.0 || sample_uv.y >= 1.0) {
          break;
        }

        let s_sample = sample_step_view_pos(sample_uv, stride_px, dims);
        if (!s_sample.valid) {
          continue;
        }
        let s_view_pos = s_sample.view_pos;
        let delta_pos = s_view_pos - view_pos;
        let delta_len2 = dot(delta_pos, delta_pos);
        if (delta_len2 <= 1e-10) {
          continue;
        }
        let pixel_to_sample = delta_pos * inverseSqrt(delta_len2);
        let lin_thick_mult = select(1.0, saturate(-s_view_pos.z / cam_far) * 100.0, use_lin_thick);
        let back_delta = s_view_pos - view_dir * (lin_thick_mult * thickness) - view_pos;
        let pixel_to_back = safe_normalize(back_delta);

        var fb = ssgi_fast_acos_v2(clamp(vec2<f32>(dot(pixel_to_sample, view_dir), dot(pixel_to_back, view_dir)), vec2<f32>(-1.0), vec2<f32>(1.0)));
        fb = saturate((sampling_dir * (-fb) - vec2<f32>(n_angle - SSGI_HALF_PI)) / SSGI_PI);
        fb = select(fb.xy, fb.yx, dir_is_right);

        let cur_bits = compute_occluded_bits(fb.x, fb.y) & (~occluded_bits);
        occluded_bits = occluded_bits | cur_bits;
        let num_zones = ssgi_popcount32(cur_bits);

        if (num_zones > 0u) {
          let light_col = max(textureSampleLevel(t_beauty, s_linear, sample_uv, 0.0).rgb, vec3<f32>(0.0));
          if (dot(light_col, luma_w) > 0.001) {
            let ndl = saturate(dot(view_normal, pixel_to_sample));
            if (ndl > 0.001) {
              let light_n_vs = sample_view_normal(sample_uv, dims, s_view_pos, s_sample.raw_depth, !s_sample.from_hzb);
              var lndl = dot(light_n_vs, -pixel_to_sample);
              let d_val = select(abs(lndl), abs(lndl) * backface_lighting, lndl < 0.0);
              lndl = select(saturate(lndl), d_val, backface_lighting > 0.0 && dot(light_n_vs, view_dir) > 0.0);
              color_acc = color_acc + (f32(num_zones) / f32(SSGI_MAX_RAY)) * light_col * ndl * lndl;
            }
          }
        }
      }
    }

    ao_acc = ao_acc + f32(ssgi_popcount32(occluded_bits)) / f32(SSGI_MAX_RAY);
  }

  let inv_slices = 1.0 / f32(slice_count);
  let ao_out = saturate(pow(saturate(1.0 - ao_acc * inv_slices), ao_intensity));
  var gi_out = (color_acc * inv_slices) * gi_intensity;

  let max_luma = max(u_ssgi.hzb_params.z, 0.01);
  let cur_luma = dot(gi_out, luma_w);
  if (cur_luma > max_luma) {
    gi_out = gi_out * (max_luma / cur_luma);
  }

  return SsgiOut(
    vec4<f32>(ao_out, ao_out, ao_out, 1.0),
    vec4<f32>(max(gi_out, vec3<f32>(0.0)), 1.0),
  );
}
