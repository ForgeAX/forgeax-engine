// UE 5.9 PrefilterPlanarReflectionPS (Engine/Shaders/Private/PlanarReflectionShaders.usf:21-109):
// Depth-aware vertical Gaussian prefilter on the mirrored planar capture.
// Reflections close to the mirror plane remain sharp (contact fidelity), while
// reflections further from the plane scatter vertically up to KernelRadiusY.

struct VsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  var out: VsOut;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

struct PlanarDepthPrefilterUniform {
  inv_view_proj: mat4x4<f32>,
  // xyz: mirrored camera world position, w: KernelRadiusY in texels
  cam_pos_radius: vec4<f32>,
  // xyz: unit reflection plane normal, w: plane distance (dot(n, P) + d = 0)
  plane: vec4<f32>,
  // x: InvPrefilterRoughnessDistance (1/m), y: width, z: height, w: invHeight
  params: vec4<f32>,
};

@group(0) @binding(0) var t_scene_color: texture_2d<f32>;
@group(0) @binding(1) var t_scene_depth: texture_depth_2d;
@group(0) @binding(2) var s_linear: sampler;
@group(0) @binding(3) var<uniform> u_prefilter: PlanarDepthPrefilterUniform;

const PI: f32 = 3.14159265359;

fn gaussian_weight_1d(u: f32, kernel_radius: f32) -> f32 {
  let two_r_sq = max(2.0 * kernel_radius * kernel_radius, 1e-6);
  return exp(-(u * u) / two_r_sq) / sqrt(PI * two_r_sq);
}

fn sample_ray_distance(uv: vec2<f32>, depth_dims: vec2<i32>, cam_pos: vec3<f32>) -> f32 {
  let px = clamp(vec2<i32>(uv * vec2<f32>(depth_dims)), vec2<i32>(0), depth_dims - vec2<i32>(1));
  let raw_depth = textureLoad(t_scene_depth, px, 0);
  // Reverse-Z sky / clear depth == 0.0 -> far infinity.
  if (raw_depth <= 1e-6) {
    return 1e6;
  }
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, raw_depth, 1.0);
  let wp_h = u_prefilter.inv_view_proj * ndc;
  if (abs(wp_h.w) <= 1e-6) {
    return 1e6;
  }
  let wp = wp_h.xyz / wp_h.w;
  return length(wp - cam_pos);
}

fn planar_ray_dir(uv: vec2<f32>, cam_pos: vec3<f32>) -> vec3<f32> {
  let mid_h = u_prefilter.inv_view_proj * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.5, 1.0);
  let mid_wp = mid_h.xyz / select(1.0, mid_h.w, abs(mid_h.w) > 1e-6);
  return normalize(mid_wp - cam_pos);
}

fn planar_ray_crosses_plane(denom: f32, cam_side: f32) -> bool {
  return (cam_side < 0.0 && denom > 0.0) || (cam_side > 0.0 && denom < 0.0);
}

fn sanitize_planar_sample(c: vec4<f32>) -> vec4<f32> {
  let a = select(0.0, saturate(c.a), c.a == c.a);
  let finite_rgb = select(vec3<f32>(0.0), clamp(c.rgb, vec3<f32>(0.0), vec3<f32>(65504.0)), all(c.rgb == c.rgb));
  return vec4<f32>(select(vec3<f32>(0.0), finite_rgb, a > 1e-4), a);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let width = max(u_prefilter.params.y, 1.0);
  let height = max(u_prefilter.params.z, 1.0);
  let inv_h = u_prefilter.params.w;
  let buffer_uv = min(in.uv, vec2<f32>((width - 0.5) / width, (height - 0.5) / height));
  let kernel_radius_y = min(max(u_prefilter.cam_pos_radius.w, 0.0), 40.0);

  let cam_pos = u_prefilter.cam_pos_radius.xyz;
  let plane_n = u_prefilter.plane.xyz;
  let plane_d = u_prefilter.plane.w;
  let cam_side = dot(cam_pos, plane_n) + plane_d;

  // World-space unit ray through BufferUV from the mirrored camera.
  // UE 5.9 PlanarReflectionShaders.usf:100: rays that do not travel across the
  // reflection plane into the valid half-space (below-horizon pixels) carry zero
  // valid reflection coverage (alpha = 0.0) so receivers fall back cleanly to IBL.
  let ray_dir = planar_ray_dir(buffer_uv, cam_pos);
  let denom = dot(ray_dir, plane_n);
  if (!planar_ray_crosses_plane(denom, cam_side)) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  // The UE 5.9 two-texel-step bilateral prefilter needs KernelRadiusY >= 2.0 texels so both
  // downward (0, +2, ...) and upward (-2, ...) taps participate symmetrically.
  if (kernel_radius_y < 2.0) {
    let c = textureSampleLevel(t_scene_color, s_linear, buffer_uv, 0.0);
    return sanitize_planar_sample(c);
  }

  let inv_prefilter_dist = u_prefilter.params.x;
  let depth_dims = max(vec2<i32>(textureDimensions(t_scene_depth, 0)), vec2<i32>(1));
  let raw_plane_dist = select(0.0, -cam_side / denom, abs(denom) > 1e-4);
  let center_dist_to_plane = max(raw_plane_dist, 0.0);

  let center_scene_dist = sample_ray_distance(buffer_uv, depth_dims, cam_pos);
  let center_refl_dist = max(center_scene_dist - center_dist_to_plane, 0.0);

  var acc_color = vec4<f32>(0.0);
  var acc_weight = 0.0;

  // Two texels at a time downward with bilinear half-texel offset (UE 5.9 bSearchUp = false).
  for (var yi: i32 = 0; yi < 20; yi = yi + 1) {
    let y = f32(yi * 2);
    if (y >= kernel_radius_y) {
      break;
    }
    let sample_uv = vec2<f32>(buffer_uv.x, buffer_uv.y + y * inv_h);
    let color_uv = saturate(sample_uv + vec2<f32>(0.0, 0.5 * inv_h));
    let sample_denom = dot(planar_ray_dir(color_uv, cam_pos), plane_n);
    if (!planar_ray_crosses_plane(sample_denom, cam_side)) {
      continue;
    }
    let sample_dist = sample_ray_distance(saturate(sample_uv), depth_dims, cam_pos);
    let sample_refl_dist = max(sample_dist - center_dist_to_plane, 0.0);
    let scatter_r = max(kernel_radius_y * saturate(sample_refl_dist * inv_prefilter_dist), 1.0);
    var w = gaussian_weight_1d(y, scatter_r);
    let y_pos = buffer_uv.y * height + y;
    w = w * select(0.0, 1.0, y_pos < height - 0.5);
    let safe_c = sanitize_planar_sample(textureSampleLevel(t_scene_color, s_linear, color_uv, 0.0));
    acc_color = acc_color + safe_c * w;
    acc_weight = acc_weight + w;
  }

  // Two texels at a time upward with depth masking (UE 5.9 bSearchUp = true).
  for (var yi: i32 = 1; yi <= 20; yi = yi + 1) {
    let y = -f32(yi * 2);
    if (y <= -kernel_radius_y) {
      break;
    }
    let sample_uv = vec2<f32>(buffer_uv.x, buffer_uv.y + y * inv_h);
    let clamped_uv = saturate(sample_uv);
    let sample_denom = dot(planar_ray_dir(clamped_uv, cam_pos), plane_n);
    if (!planar_ray_crosses_plane(sample_denom, cam_side)) {
      continue;
    }
    let sample_dist = sample_ray_distance(clamped_uv, depth_dims, cam_pos);
    let sample_refl_dist = max(sample_dist - center_dist_to_plane, 0.0);
    let scatter_r = max(kernel_radius_y * saturate(sample_refl_dist * inv_prefilter_dist), 1.0);
    var w = gaussian_weight_1d(y, scatter_r);
    // UE 5.9 PlanarReflectionShaders.usf:41: prevent sky/background revealed by oblique clip from leaking down.
    let depth_mask = select(0.0, 1.0, sample_refl_dist < center_refl_dist * 2.0);
    let y_pos = buffer_uv.y * height + y;
    let vp_mask = select(0.0, 1.0, y_pos > 0.5);
    w = w * depth_mask * vp_mask;
    let safe_c = sanitize_planar_sample(textureSampleLevel(t_scene_color, s_linear, clamped_uv, 0.0));
    acc_color = acc_color + safe_c * w;
    acc_weight = acc_weight + w;
  }

  if (acc_weight <= 1e-4) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  return acc_color / acc_weight;
}
