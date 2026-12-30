
struct TaaUniforms {
  inv_curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  // x: blendFactor, y: varianceGamma, z: historyValid (0 or 1), w: stationaryFlag
  params: vec4<f32>,
  // xy: invResolution, z: near, w: finiteFar (0.0 signals infinite Reverse-Z)
  screen: vec4<f32>,
  // x: prevPreExposureCorrection (<= 0 defaults to 1.0), yzw: reserved
  pre_exposure: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_taa: TaaUniforms;
@group(0) @binding(1) var t_curr: texture_2d<f32>;
@group(0) @binding(2) var t_hist: texture_2d<f32>;
#ifdef MSAA_DEPTH
@group(0) @binding(3) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(3) var t_depth: texture_depth_2d;
#endif
@group(0) @binding(4) var s_lin: sampler;

fn rgb_to_ycocg(c: vec3<f32>) -> vec3<f32> {
  let y = 0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
  let co = 0.5 * c.r - 0.5 * c.b;
  let cg = -0.25 * c.r + 0.5 * c.g - 0.25 * c.b;
  return vec3<f32>(y, co, cg);
}

fn ycocg_to_rgb(c: vec3<f32>) -> vec3<f32> {
  let r = c.x + c.y - c.z;
  let g = c.x + c.z;
  let b = c.x - c.y - c.z;
  return max(vec3<f32>(r, g, b), vec3<f32>(0.0));
}

fn luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn reinhard_tonemap(c: vec3<f32>) -> vec3<f32> {
  return c / (1.0 + luma(max(c, vec3<f32>(0.0))));
}

fn reinhard_inverse(c: vec3<f32>) -> vec3<f32> {
  return c / max(1.0 - luma(c), 1e-4);
}

// Infinite-far-safe Reverse-Z linear depth (finite far > 0 vs infinite far == 0).
fn taa_linear_reverse_z(device_z: f32, near_p: f32, finite_far: f32) -> f32 {
  if (finite_far <= 0.0) {
    return near_p / max(device_z, 1e-6);
  }
  return (near_p * finite_far) / max(near_p + device_z * (finite_far - near_p), 1e-6);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_curr, 0));
  let px = clamp(vec2<i32>(in.uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  let curr_rgba = textureSampleLevel(t_curr, s_lin, in.uv, 0.0);
  let curr_rgb = max(curr_rgba.rgb, vec3<f32>(0.0));

  if (u_taa.params.z < 0.5) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }

#ifdef MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  var closest_depth = textureLoad(t_depth, dp, 0);
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let sp = clamp(dp + vec2<i32>(dx, dy), vec2<i32>(0), d_dims - vec2<i32>(1));
      closest_depth = max(closest_depth, textureLoad(t_depth, sp, 0));
    }
  }

  let ndc_curr = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, closest_depth, 1.0);
  let wp_h = u_taa.inv_curr_vp * ndc_curr;
  // Homogeneous reprojection handles both finite points and infinite Reverse-Z sky (wp_h.w == 0)
  // without dividing by zero or producing Infinity/Infinity NaN.
  let sign_w = select(1.0, -1.0, wp_h.w < 0.0);
  let prev_clip = u_taa.prev_vp * (wp_h * sign_w);
  if (prev_clip.w <= 1e-4) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }
  let prev_ndc = prev_clip.xy / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);

  if (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }

  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
      let sp = clamp(px + vec2<i32>(ox, oy), vec2<i32>(0), dims - vec2<i32>(1));
      let s_rgb = reinhard_tonemap(max(textureLoad(t_curr, sp, 0).rgb, vec3<f32>(0.0)));
      let s_ycc = rgb_to_ycocg(s_rgb);
      m1 = m1 + s_ycc;
      m2 = m2 + s_ycc * s_ycc;
    }
  }
  let mean = m1 / 9.0;
  let variance = max(m2 / 9.0 - mean * mean, vec3<f32>(0.0));
  let sigma = sqrt(variance);
  let gamma = max(u_taa.params.y, 0.5);
  let box_min = mean - sigma * gamma;
  let box_max = mean + sigma * gamma;

  let pre_exp_corr = select(1.0, u_taa.pre_exposure.x, u_taa.pre_exposure.x > 0.0);
  var hist_raw = vec3<f32>(0.0);
  if (u_taa.params.w > 0.5) {
    let h_dims = vec2<i32>(textureDimensions(t_hist, 0));
    let h_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), h_dims - vec2<i32>(1));
    hist_raw = min(max(textureLoad(t_hist, h_px, 0).rgb, vec3<f32>(0.0)) * pre_exp_corr, vec3<f32>(65504.0));
    if (all(abs(hist_raw - curr_rgb) < vec3<f32>(1e-5))) {
      return vec4<f32>(curr_rgb, curr_rgba.a);
    }
  } else {
    hist_raw = min(max(textureSampleLevel(t_hist, s_lin, prev_uv, 0.0).rgb, vec3<f32>(0.0)) * pre_exp_corr, vec3<f32>(65504.0));
  }
  let hist_ycc = clamp(rgb_to_ycocg(reinhard_tonemap(hist_raw)), box_min, box_max);
  let curr_ycc = rgb_to_ycocg(reinhard_tonemap(curr_rgb));

  let blend = clamp(u_taa.params.x, 0.0, 0.96);
  let resolved_ycc = mix(curr_ycc, hist_ycc, blend);
  let resolved_rgb = reinhard_inverse(ycocg_to_rgb(resolved_ycc));
  return vec4<f32>(resolved_rgb, curr_rgba.a);
}
