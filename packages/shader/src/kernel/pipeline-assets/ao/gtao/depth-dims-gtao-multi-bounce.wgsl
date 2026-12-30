
struct GtaoApplyUniforms {
  inv_proj: mat4x4<f32>,
  // x: strength [0..1], y: depthSensitivity, z: useMultiBounce (0|1), w: hasGbufDiffuse (0|1)
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_apply: GtaoApplyUniforms;
@group(0) @binding(1) var scene_color: texture_2d<f32>;
@group(0) @binding(2) var ao_tex: texture_2d<f32>;
@group(0) @binding(3) var gtao_raw: texture_2d<f32>;
#ifdef MSAA_DEPTH
@group(0) @binding(4) var scene_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(4) var scene_depth: texture_depth_2d;
#endif
@group(0) @binding(5) var gbuf_diffuse: texture_2d<f32>;

//.x / Jimenez (2016) MultiBounceAO cubic fit:
// exact boundary conservation ao=0 -> 0 and ao=1 -> 1, lifting crevices with colored albedo bounce.
fn gtao_multi_bounce(ao: f32, albedo: vec3<f32>) -> vec3<f32> {
  let a = 2.0404 * albedo - vec3<f32>(0.3324);
  let b = -4.7951 * albedo + vec3<f32>(0.6417);
  let c = 2.7552 * albedo + vec3<f32>(0.6903);
  let x = saturate(ao);
  let mb = ((x * a + b) * x + c) * x;
  return saturate(max(vec3<f32>(x), mb));
}

fn is_apply_sky_depth(depth: f32) -> bool {
  let ip = u_apply.inv_proj;
  let is_persp = abs(ip[2][3]) > 1e-6;
  let is_reverse_z = select(ip[2][2] > 0.0, abs(ip[3][3]) < abs(ip[2][3] + ip[3][3]), is_persp);
  return select(depth >= 0.999999, depth <= 0.0, is_reverse_z);
}

fn apply_view_z(uv: vec2<f32>, depth: f32) -> f32 {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let view_h = u_apply.inv_proj * ndc;
  let vz = view_h.z / max(abs(view_h.w), 1e-6) * select(-1.0, 1.0, view_h.w >= 0.0);
  return max(-vz, 0.01);
}

@fragment
fn fs_main(in: GtaoVsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(scene_color, 0));
  let a_dims = vec2<i32>(textureDimensions(ao_tex, 0));
#ifdef MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(scene_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(scene_depth, 0));
#endif
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let color = textureLoad(scene_color, cp, 0);
  let strength = saturate(u_apply.params.x);
  if (strength <= 0.001) {
    return color;
  }
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth0 = textureLoad(scene_depth, dp, 0);
  if (is_apply_sky_depth(depth0)) {
    return color;
  }

  // Plane-aware 2x2 bilateral upsample from half-res AO to full-res color:
  // reconstructs full-res min-diff depth slope (dz_dx, dz_dy) so sloped floors and curved
  // spheres upsample smoothly without 2x2 stair-stepping while sharp silhouettes stay halo-free.
  let a_max = a_dims - vec2<i32>(1);
  let d_max = d_dims - vec2<i32>(1);
  let d_dims_f = max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let a_dims_f = max(vec2<f32>(a_dims), vec2<f32>(1.0));
  let inv_d_dims = vec2<f32>(1.0) / d_dims_f;
  let dp_uv = (vec2<f32>(dp) + 0.5) * inv_d_dims;
  let center_z = apply_view_z(dp_uv, depth0);

  let dp_l = clamp(dp + vec2<i32>(-1, 0), vec2<i32>(0), d_max);
  let dp_r = clamp(dp + vec2<i32>( 1, 0), vec2<i32>(0), d_max);
  let dp_u = clamp(dp + vec2<i32>(0, -1), vec2<i32>(0), d_max);
  let dp_d = clamp(dp + vec2<i32>(0,  1), vec2<i32>(0), d_max);
  let z_l = apply_view_z((vec2<f32>(dp_l) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_l, 0));
  let z_r = apply_view_z((vec2<f32>(dp_r) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_r, 0));
  let z_u = apply_view_z((vec2<f32>(dp_u) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_u, 0));
  let z_d = apply_view_z((vec2<f32>(dp_d) + 0.5) * inv_d_dims, textureLoad(scene_depth, dp_d, 0));
  let dx_l = center_z - z_l;
  let dx_r = z_r - center_z;
  let dy_u = center_z - z_u;
  let dy_d = z_d - center_z;
  let max_slope = center_z * 0.08;
  let min_dx = select(dx_l, dx_r, abs(dx_r) < abs(dx_l));
  let min_dy = select(dy_u, dy_d, abs(dy_d) < abs(dy_u));
  let slope_x = select(0.0, min_dx, abs(min_dx) <= max_slope);
  let slope_y = select(0.0, min_dy, abs(min_dy) <= max_slope);

  let hf = in.uv * a_dims_f - vec2<f32>(0.5);
  let p00 = vec2<i32>(floor(hf));
  let frac = saturate(hf - vec2<f32>(p00));
  let z_inv = max(u_apply.params.y, 1.0) / center_z;
  let max_raw_dz = center_z * 0.25;

  var ao_sum = 0.0;
  var w_sum = 0.0;
  var best_dz = 1e9;
  var best_ao = 1.0;
  for (var dy = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - frac.y, frac.y, dy == 1);
    for (var dx = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - frac.x, frac.x, dx == 1);
      let q = clamp(p00 + vec2<i32>(dx, dy), vec2<i32>(0), a_max);
      let s_ao = textureLoad(ao_tex, q, 0).r;
      let s_z = max(textureLoad(gtao_raw, q, 0).y, 0.01);
      let raw_dz = abs(s_z - center_z);
      let q_uv = (vec2<f32>(q) + 0.5) / a_dims_f;
      let q_dp = clamp(vec2<i32>(q_uv * d_dims_f), vec2<i32>(0), d_max);
      let delta_px = vec2<f32>(q_dp - dp);
      let expected_z = center_z + delta_px.x * slope_x + delta_px.y * slope_y;
      let dz = abs(s_z - expected_z) * z_inv;
      if (dz < best_dz) {
        best_dz = dz;
        best_ao = s_ao;
      }
      let edge_w = select(exp(-dz * dz * 8.0), 0.0, raw_dz > max_raw_dz || s_z > 5000.0);
      let w = wx * wy * edge_w;
      ao_sum = ao_sum + s_ao * w;
      w_sum = w_sum + w;
    }
  }
  let ao = select(best_ao, ao_sum / w_sum, w_sum > 1e-5);
  var ao_rgb = vec3<f32>(ao);
  if (u_apply.params.z > 0.5) {
    var albedo = max(color.rgb, vec3<f32>(0.0));
    albedo = albedo / (albedo + vec3<f32>(1.0));
    if (u_apply.params.w > 0.5) {
      let g_dims = vec2<i32>(textureDimensions(gbuf_diffuse, 0));
      let gp = clamp(vec2<i32>(in.uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
      albedo = saturate(textureLoad(gbuf_diffuse, gp, 0).rgb);
    }
    ao_rgb = gtao_multi_bounce(ao, albedo);
  }
  let factor = mix(vec3<f32>(1.0), ao_rgb, strength);
  return vec4<f32>(color.rgb * factor, color.a);
}
