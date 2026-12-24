// Stateless penumbra-scaled plane-aware bilateral filter for Hardware Ray-Traced
// primary directional light shadows.
// - Deep interior (unanimous neighborhood) and tight near-contact blockers (penumbra < 0.4 px)
//   bypass spatial blur for razor-sharp contact shadows and zero bleed across thin folds.
// - Distant blockers smoothly denoise solar disk penumbras using plane distance against the
//   reconstructed geometric normal.

struct HwrtDirShadowUniform {
  inv_view_proj: mat4x4<f32>,
  cam_pos_proj11: vec4<f32>,
  light_dir_sin_ang: vec4<f32>,
  screen_meta: vec4<f32>,
  proj_meta: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_sh: HwrtDirShadowUniform;
@group(0) @binding(1) var t_raw: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var out_mask: texture_storage_2d<rgba8unorm, write>;

fn hwshf_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}

fn hwshf_world_pos(pixel: vec2<i32>, dims: vec2<f32>, d: f32) -> vec3<f32> {
  let uv = (vec2<f32>(pixel) + vec2<f32>(0.5)) / dims;
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, d, 1.0);
  let wp = u_sh.inv_view_proj * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6) * select(-1.0, 1.0, wp.w >= 0.0);
}

fn hwshf_reconstruct_normal(
  pixel: vec2<i32>,
  idims: vec2<i32>,
  dims: vec2<f32>,
  d_c: f32,
  p_c: vec3<f32>,
  is_ortho: bool,
) -> vec3<f32> {
  let p_l = clamp(pixel + vec2<i32>(-1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_r = clamp(pixel + vec2<i32>(1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_u = clamp(pixel + vec2<i32>(0, -1), vec2<i32>(0), idims - vec2<i32>(1));
  let p_d = clamp(pixel + vec2<i32>(0, 1), vec2<i32>(0), idims - vec2<i32>(1));
  let dl = textureLoad(t_depth, p_l, 0);
  let dr = textureLoad(t_depth, p_r, 0);
  let du = textureLoad(t_depth, p_u, 0);
  let dd = textureLoad(t_depth, p_d, 0);
  let use_r = abs(dr - d_c) < abs(dl - d_c);
  let use_d = abs(dd - d_c) < abs(du - d_c);
  let dx = select(p_c - hwshf_world_pos(p_l, dims, dl), hwshf_world_pos(p_r, dims, dr) - p_c, use_r);
  let dy = select(p_c - hwshf_world_pos(p_u, dims, du), hwshf_world_pos(p_d, dims, dd) - p_c, use_d);
  let n_raw = cross(dy, dx);
  let n_len = length(n_raw);
  if (n_len <= 1e-8) {
    return vec3<f32>(0.0, 1.0, 0.0);
  }
  var n = n_raw / n_len;
  if (!is_ortho && dot(n, u_sh.cam_pos_proj11.xyz - p_c) < 0.0) {
    n = -n;
  }
  return n;
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims_u = textureDimensions(out_mask);
  if (gid.x >= dims_u.x || gid.y >= dims_u.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  let c_raw = textureLoad(t_raw, px, 0);
  if (c_raw.a < 0.5 || u_sh.proj_meta.w < 0.5) {
    textureStore(out_mask, px, vec4<f32>(1.0, 1.0, 1.0, 1.0));
    return;
  }
  let sin_theta_max = max(u_sh.light_dir_sin_ang.w, 0.0);
  if (sin_theta_max <= 1e-5) {
    textureStore(out_mask, px, vec4<f32>(c_raw.r, 1.0, 1.0, 1.0));
    return;
  }

  let idims = vec2<i32>(dims_u);
  let dims = vec2<f32>(dims_u);
  let depth_dims_u = textureDimensions(t_depth, 0);
  let depth_idims = vec2<i32>(depth_dims_u);
  let depth_dims = vec2<f32>(depth_dims_u);
  let depth_scale = depth_dims / max(dims, vec2<f32>(1.0));

  // Fast 3x3 stride-2 probe to detect local penumbra edges and estimate blocker distance.
  var min_v = c_raw.r;
  var max_v = c_raw.r;
  var max_blocker_norm = select(0.0, c_raw.g, c_raw.r < 0.5);
  for (var py = -1; py <= 1; py = py + 1) {
    for (var px_o = -1; px_o <= 1; px_o = px_o + 1) {
      if (px_o == 0 && py == 0) {
        continue;
      }
      let sp = clamp(px + vec2<i32>(px_o * 2, py * 2), vec2<i32>(0), idims - vec2<i32>(1));
      let s = textureLoad(t_raw, sp, 0);
      if (s.a > 0.5) {
        min_v = min(min_v, s.r);
        max_v = max(max_v, s.r);
        if (s.r < 0.5) {
          max_blocker_norm = max(max_blocker_norm, s.g);
        }
      }
    }
  }
  // Unanimous fully lit or fully shadowed interior: zero blur cost.
  if (max_v - min_v < 0.01) {
    textureStore(out_mask, px, vec4<f32>(c_raw.r, 1.0, 1.0, 1.0));
    return;
  }

  let d_px = clamp(vec2<i32>((vec2<f32>(px) + vec2<f32>(0.5)) * depth_scale), vec2<i32>(0), depth_idims - vec2<i32>(1));
  let d_c = textureLoad(t_depth, d_px, 0);
  if (d_c <= 0.0) {
    textureStore(out_mask, px, vec4<f32>(1.0, 1.0, 1.0, 1.0));
    return;
  }
  let near = max(u_sh.proj_meta.x, 1e-4);
  let far = max(u_sh.proj_meta.y, near + 0.1);
  let is_ortho = u_sh.proj_meta.z > 0.5;
  let pos_c = hwshf_world_pos(d_px, depth_dims, d_c);
  let geom_n = hwshf_reconstruct_normal(d_px, depth_idims, depth_dims, d_c, pos_c, is_ortho);
  let view_dist = select(
    length(pos_c - u_sh.cam_pos_proj11.xyz),
    hwshf_linear_depth(d_c, near, far, true),
    is_ortho,
  );

  let blocker_dist = max_blocker_norm * 16.0;
  let world_penumbra = blocker_dist * sin_theta_max;
  let px_per_meter = 0.5 * dims.y * max(u_sh.cam_pos_proj11.w, 0.5) / max(view_dist, 0.05);
  let penumbra_px = clamp(world_penumbra * px_per_meter, 0.0, 6.0);

  // Near-contact blockers (e.g. thin cloth folds, wall corners): keep 100% razor-sharp!
  if (penumbra_px < 0.4) {
    textureStore(out_mask, px, vec4<f32>(c_raw.r, 1.0, 1.0, 1.0));
    return;
  }

  let step_px = clamp(penumbra_px * 0.45, 0.5, 2.2);
  let inv_two_sigma2 = 0.5 / max(penumbra_px * penumbra_px * 0.3, 0.5);
  let plane_tol = clamp(0.01 + 0.004 * view_dist, 0.01, 0.08);
  let inv_plane_tol2 = 1.0 / (plane_tol * plane_tol);
  let z_c = hwshf_linear_depth(d_c, near, far, is_ortho);
  let inv_z_c = 1.0 / max(z_c, 0.05);

  var sum_vis = c_raw.r;
  var sum_w = 1.0;
  for (var oy = -2; oy <= 2; oy = oy + 1) {
    for (var ox = -2; ox <= 2; ox = ox + 1) {
      if (ox == 0 && oy == 0) {
        continue;
      }
      let off_px = vec2<i32>(round(vec2<f32>(f32(ox), f32(oy)) * step_px));
      let sp = clamp(px + off_px, vec2<i32>(0), idims - vec2<i32>(1));
      let s_raw = textureLoad(t_raw, sp, 0);
      if (s_raw.a < 0.5) {
        continue;
      }
      let s_dpx = clamp(vec2<i32>((vec2<f32>(sp) + vec2<f32>(0.5)) * depth_scale), vec2<i32>(0), depth_idims - vec2<i32>(1));
      let s_d = textureLoad(t_depth, s_dpx, 0);
      if (s_d <= 0.0) {
        continue;
      }
      let s_z = hwshf_linear_depth(s_d, near, far, is_ortho);
      let rel_z = abs(s_z - z_c) * inv_z_c;
      if (rel_z > 0.025) {
        continue;
      }
      let s_pos = hwshf_world_pos(s_dpx, depth_dims, s_d);
      let dp = dot(s_pos - pos_c, geom_n);
      let w_plane = exp(-(dp * dp) * inv_plane_tol2) * exp(-(rel_z * rel_z) * 2500.0);
      let dxy = vec2<f32>(sp - px);
      let w_spatial = exp(-dot(dxy, dxy) * inv_two_sigma2);
      let w = w_spatial * w_plane;
      sum_vis += s_raw.r * w;
      sum_w += w;
    }
  }
  textureStore(out_mask, px, vec4<f32>(sum_vis / max(sum_w, 1e-5), 1.0, 1.0, 1.0));
}
