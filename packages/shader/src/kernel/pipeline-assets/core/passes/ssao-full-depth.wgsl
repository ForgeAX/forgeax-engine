
struct AoUniform {
  // UE-style InvDeviceZToWorldZTransform + ScreenToViewSpace precomputed on CPU.
  inv_device_z_to_view_z: vec4<f32>,
  screen_to_view: vec4<f32>,
  params: vec4<f32>, // [radius, intensity, inv_w, inv_h]
  extra: vec4<f32>,  // [samples, bias, width, height]
  extra2: vec4<f32>, // [thickness, 0, 0, 0]
};
@group(0) @binding(0) var t_depth: texture_depth_2d;
@group(0) @binding(1) var<uniform> u_ao: AoUniform;

__FX_TPL_0__

__FX_TPL_1__

fn load_depth_px(px: vec2<i32>, dims: vec2<i32>) -> f32 {
  let c = clamp(px, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  return textureLoad(t_depth, c, 0);
}

fn view_pos_from_depth(uv: vec2<f32>, d: f32) -> vec3<f32> {
  let zp = u_ao.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let denom = zp.z * (1.0 - d) + zp.w * d;
  let persp_z = select(0.0, 1.0 / denom, abs(denom) > 1e-7);
  let z_v = select(zp.x * d + zp.y, persp_z, is_persp);
  let xy_scale = select(1.0, z_v, is_persp);
  let xy = (uv * u_ao.screen_to_view.xy + u_ao.screen_to_view.zw) * xy_scale;
  return vec3<f32>(xy, z_v);
}

__FX_TPL_2__

@fragment
fn fs_ssao_full_depth(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(max(1, i32(u_ao.extra.z)), max(1, i32(u_ao.extra.w)));
  let dims_f = vec2<f32>(dims);
  let inv_dims = vec2<f32>(1.0) / dims_f;
  let px = clamp(vec2<i32>(in.uv * dims_f), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let d0 = load_depth_px(px, dims);
  if (d0 <= 0.0) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let uv0 = (vec2<f32>(px) + 0.5) * inv_dims;
  let is_persp = (abs(u_ao.inv_device_z_to_view_z.z) + abs(u_ao.inv_device_z_to_view_z.w)) > 0.0;
  let p0 = view_pos_from_depth(uv0, d0);
  let radius = max(0.05, u_ao.params.x);
  let view_z = max(abs(p0.z), 0.2);
  let world_height = max(abs(u_ao.screen_to_view.y) * select(1.0, view_z, is_persp), 1e-4);
  let raw_screen_rad_px = (radius * dims_f.y) / world_height;
  if (raw_screen_rad_px < 1.0) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let screen_rad_px = min(raw_screen_rad_px, max(dims_f.y * 0.08, 1.0));
  let du = inv_dims.x;
  let dv = inv_dims.y;
  let p_r = view_pos_from_depth(uv0 + vec2<f32>(du, 0.0), load_depth_px(px + vec2<i32>(1, 0), dims));
  let p_l = view_pos_from_depth(uv0 - vec2<f32>(du, 0.0), load_depth_px(px - vec2<i32>(1, 0), dims));
  let p_d = view_pos_from_depth(uv0 + vec2<f32>(0.0, dv), load_depth_px(px + vec2<i32>(0, 1), dims));
  let p_u = view_pos_from_depth(uv0 - vec2<f32>(0.0, dv), load_depth_px(px - vec2<i32>(0, 1), dims));
  let dx = select(p0 - p_l, p_r - p0, abs(p_r.z - p0.z) < abs(p_l.z - p0.z));
  let dy = select(p0 - p_u, p_d - p0, abs(p_d.z - p0.z) < abs(p_u.z - p0.z));
  let raw_n = cross(dy, dx);
  let n_len = length(raw_n);
  if (n_len < 1e-6) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let n = raw_n / n_len;

  let thickness = max(0.05, select(1.5, u_ao.extra2.x, u_ao.extra2.x > 0.0));
  let intensity = clamp(u_ao.params.y, 0.0, 2.0);
  let bias = max(0.005, u_ao.extra.y);
  let sample_count = clamp(i32(u_ao.extra.x + 0.5), 4, 16);
  let noise = fract(52.9829189 * fract(dot(vec2<f32>(px) + 0.5, vec2<f32>(0.06711056, 0.00583715))));

  var occ = 0.0;
  for (var i: i32 = 0; i < sample_count; i = i + 1) {
    let fi = (f32(i) + 0.5) / f32(sample_count);
    let turns = noise + f32(i) * 0.38196601;
    let r_px = 1.0 + (screen_rad_px - 1.0) * sqrt(fi);
    let suv = uv0 + ssao_cos_sin_turns(turns) * r_px * inv_dims;
    if (any(suv < vec2<f32>(0.0)) || any(suv >= vec2<f32>(1.0))) {
      continue;
    }
    let spx = clamp(vec2<i32>(suv * dims_f), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
    if (all(spx == px)) {
      continue;
    }
    let sd = load_depth_px(spx, dims);
    if (sd <= 0.0) {
      continue;
    }
    let sp = view_pos_from_depth((vec2<f32>(spx) + 0.5) * inv_dims, sd);
    let diff = sp - p0;
    let dist = length(diff);
    if (dist > 1e-4 && dist < radius && abs(diff.z) < thickness) {
      let dir = diff / dist;
      let ndotd = max(dot(n, dir) - bias, 0.0);
      let falloff = 1.0 - (dist / radius);
      occ = occ + ndotd * falloff * falloff;
    }
  }
  let ao = clamp(1.0 - (occ / f32(sample_count)) * intensity * 2.4, 0.15, 1.0);
  return vec4<f32>(ao, ao, ao, 1.0);
}
