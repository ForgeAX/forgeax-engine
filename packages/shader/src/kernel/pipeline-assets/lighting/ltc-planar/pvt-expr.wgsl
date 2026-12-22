
fn __FX_TPL_0___sphere_hit(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) { return vec2<f32>(-1.0); }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}

fn __FX_TPL_1__(world_pos: vec3<f32>, to_sun: vec3<f32>) -> vec3<f32> {
  if (__FX_TPL_2__.atmo_aerial[2].x <= 0.0) {
    return vec3<f32>(1.0);
  }
  let ground = __FX_TPL_2__.atmo_aerial[6].yzw;
  if (__FX_SIMPLE_VIEW__ || ground.x >= 0.0) { return ground; }
  let bottom_r = __FX_TPL_3__.atmo_aerial[2].x;
  let top_r = bottom_r + __FX_TPL_4__.atmo_aerial[2].y;
  let pvt = __FX_TPL_5__;
  var origin = (world_pos - pvt) * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(
      vec3<f32>(0.0, bottom_r + 0.001, 0.0),
      origin * ((bottom_r + 0.001) / orig_len),
      orig_len > 1e-4,
    );
  }
  let g_hit = __FX_TPL_6___sphere_hit(origin, to_sun, bottom_r);
  if (g_hit.x > 0.0 && g_hit.y > 0.0) {
    return vec3<f32>(0.0);
  }
  let t_hit = __FX_TPL_7___sphere_hit(origin, to_sun, top_r);
  if (t_hit.y <= 0.0) {
    return vec3<f32>(1.0);
  }
  let ray_b = __FX_TPL_8__.atmo_aerial[3].xyz;
  let hr = __FX_TPL_9__.atmo_aerial[3].w;
  let mie_ext = __FX_TPL_10__.atmo_aerial[4].x + __FX_TPL_11__.atmo_aerial[4].y;
  let hm = __FX_TPL_12__.atmo_aerial[4].z;
  let oz_b = __FX_TPL_13__.atmo_aerial[5].xyz;
  let oz_h = __FX_TPL_14__.atmo_aerial[5].w;
  let oz_w = __FX_TPL_15__.atmo_aerial[6].x;
  let sun_steps = select(16u, u32(__FX_TPL_16__.atmo_aerial[6].w), __FX_TPL_17__.atmo_aerial[6].w > 0.5);
  let s_start = max(t_hit.x, 0.0);
  let s_len = max(t_hit.y - s_start, 0.0);
  let s_ds = s_len / f32(sun_steps);
  var tau = vec3<f32>(0.0);
  for (var j: u32 = 0u; j < sun_steps; j = j + 1u) {
    let tp = origin + to_sun * (s_start + (f32(j) + 0.5) * s_ds);
    let th = max(length(tp) - bottom_r, 0.0);
    let t_ext =
      ray_b * exp(-th / hr) +
      vec3<f32>(mie_ext * exp(-th / hm)) +
      oz_b * max(0.0, 1.0 - abs(th - oz_h) / oz_w);
    tau = tau + t_ext * s_ds;
  }
  return exp(-tau);
}
