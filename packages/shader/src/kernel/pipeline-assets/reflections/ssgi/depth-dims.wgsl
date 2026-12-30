
struct SsgiTemporalUniforms {
  inv_view_proj: mat4x4<f32>,
  prev_view_proj: mat4x4<f32>,
  // x: blendWeight (0 when history invalid), y: hasVelocity (0|1), z: isReverseZ (0|1), w: varianceGamma
  params: vec4<f32>,
  // x: width, y: height, z: invWidth, w: invHeight
  screen: vec4<f32>,
};

struct SsgiOut {
  @location(0) ao: vec4<f32>,
  @location(1) gi: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_temp: SsgiTemporalUniforms;
@group(0) @binding(1) var s_linear: sampler;
@group(0) @binding(2) var t_cur_ao: texture_2d<f32>;
@group(0) @binding(3) var t_cur_gi: texture_2d<f32>;
@group(0) @binding(4) var t_hist_ao: texture_2d<f32>;
@group(0) @binding(5) var t_hist_gi: texture_2d<f32>;
#ifdef SSGI_MSAA_DEPTH
@group(0) @binding(6) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(6) var t_depth: texture_depth_2d;
#endif
@group(0) @binding(7) var t_velocity: texture_2d<f32>;

@fragment
fn fs_main(in: SsgiVsOut) -> SsgiOut {
  let c_dims = vec2<i32>(textureDimensions(t_cur_ao, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let cur_ao = textureLoad(t_cur_ao, px, 0).r;
  let cur_gi = textureLoad(t_cur_gi, px, 0).rgb;

  let blend = clamp(u_temp.params.x, 0.0, 0.96);
  if (blend <= 1e-4) {
    return SsgiOut(vec4<f32>(cur_ao, cur_ao, cur_ao, 1.0), vec4<f32>(cur_gi, 1.0));
  }

#ifdef SSGI_MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let d_px = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, d_px, 0);
  let is_sky = select(depth >= 0.999999, depth <= 1e-6, u_temp.params.z > 0.5);
  if (is_sky) {
    return SsgiOut(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(0.0, 0.0, 0.0, 1.0));
  }

  var prev_uv = in.uv;
  if (u_temp.params.y > 0.5) {
    let v_dims = vec2<i32>(textureDimensions(t_velocity, 0));
    let v_px = clamp(vec2<i32>(in.uv * vec2<f32>(v_dims)), vec2<i32>(0), v_dims - vec2<i32>(1));
    let vel = textureLoad(t_velocity, v_px, 0).xy;
    prev_uv = in.uv - vel;
  } else {
    let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, depth, 1.0);
    let wp_h = u_temp.inv_view_proj * ndc;
    let wp = wp_h.xyz / max(abs(wp_h.w), 1e-6);
    let prev_clip = u_temp.prev_view_proj * vec4<f32>(wp, 1.0);
    if (prev_clip.w <= 1e-5) {
      return SsgiOut(vec4<f32>(cur_ao, cur_ao, cur_ao, 1.0), vec4<f32>(cur_gi, 1.0));
    }
    let prev_ndc = prev_clip.xyz / prev_clip.w;
    prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  }

  if (prev_uv.x <= 0.0 || prev_uv.y <= 0.0 || prev_uv.x >= 1.0 || prev_uv.y >= 1.0) {
    return SsgiOut(vec4<f32>(cur_ao, cur_ao, cur_ao, 1.0), vec4<f32>(cur_gi, 1.0));
  }

  // 3x3 neighborhood variance box (Karis/Salvi) for ghost-free AO + GI clamping.
  var ao_m1 = 0.0;
  var ao_m2 = 0.0;
  var gi_m1 = vec3<f32>(0.0);
  var gi_m2 = vec3<f32>(0.0);
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let sp = clamp(px + vec2<i32>(dx, dy), vec2<i32>(0), c_dims - vec2<i32>(1));
      let s_ao = textureLoad(t_cur_ao, sp, 0).r;
      let s_gi = textureLoad(t_cur_gi, sp, 0).rgb;
      ao_m1 = ao_m1 + s_ao;
      ao_m2 = ao_m2 + s_ao * s_ao;
      gi_m1 = gi_m1 + s_gi;
      gi_m2 = gi_m2 + s_gi * s_gi;
    }
  }
  let inv9 = 1.0 / 9.0;
  let gamma = max(u_temp.params.w, 0.5);
  let ao_mean = ao_m1 * inv9;
  let ao_std = sqrt(max(ao_m2 * inv9 - ao_mean * ao_mean, 0.0));
  let gi_mean = gi_m1 * inv9;
  let gi_std = sqrt(max(gi_m2 * inv9 - gi_mean * gi_mean, vec3<f32>(0.0)));

  let hist_ao = clamp(
    textureSampleLevel(t_hist_ao, s_linear, prev_uv, 0.0).r,
    max(ao_mean - gamma * ao_std, 0.0),
    min(ao_mean + gamma * ao_std, 1.0),
  );
  let hist_gi = clamp(
    textureSampleLevel(t_hist_gi, s_linear, prev_uv, 0.0).rgb,
    max(gi_mean - gamma * gi_std, vec3<f32>(0.0)),
    gi_mean + gamma * gi_std,
  );

  let out_ao = mix(cur_ao, hist_ao, blend);
  let out_gi = mix(cur_gi, hist_gi, blend);
  return SsgiOut(vec4<f32>(out_ao, out_ao, out_ao, 1.0), vec4<f32>(out_gi, 1.0));
}
