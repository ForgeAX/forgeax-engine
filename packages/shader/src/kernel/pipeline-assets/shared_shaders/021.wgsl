fn __FX_TPL_0___sphere_hit(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) { return vec2<f32>(-1.0); }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}
fn __FX_TPL_1___seg_int(ext: vec3<f32>, dist: f32) -> vec3<f32> {
  let x = ext * dist;
  let reg = (vec3<f32>(1.0) - exp(-x)) / max(ext, vec3<f32>(1e-20));
  return select(reg, dist * (vec3<f32>(1.0) - x * 0.5 + x * x / 6.0), x < vec3<f32>(0.001));
}
fn __FX_TPL_2__(hdr_in: vec3<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  let ap_scale = __FX_TPL_3__.atmo_aerial[2].z;
  if (ap_scale <= 0.0) {
    return hdr_in;
  }
  let cam = __FX_TPL_4__.camera_pos_exposure.xyz;
  let to_surface = world_pos - cam;
  let dist = length(to_surface);
  if (dist <= 1e-3) {
    return hdr_in;
  }
  let rd = to_surface / dist;
  let dist_km = dist * 0.001 * ap_scale;
  let bottom_r = max(__FX_TPL_5__.atmo_aerial[2].x, 1.0);
  let top_r = bottom_r + max(__FX_TPL_6__.atmo_aerial[2].y, 0.1);
  let pvt = __FX_TPL_7__;
  var origin = (cam - pvt) * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(vec3<f32>(0.0, bottom_r + 0.001, 0.0), origin * ((bottom_r + 0.001) / orig_len), orig_len > 1e-4);
  }
  let sun_dir = normalize(__FX_TPL_8__.atmo_aerial[0].xyz);
  let sun_int = max(__FX_TPL_9__.atmo_aerial[0].w, 0.0);
  let light_col = __FX_TPL_10__.atmo_aerial[1].rgb * sun_int;
  let sky_irradiance = select(
    vec3<f32>(dot(light_col, vec3<f32>(0.2126, 0.7152, 0.0722))),
    light_col,
    light_col.r == light_col.g && light_col.g == light_col.b,
  );
  let mu = dot(rd, sun_dir);
  let pr = 3.0 * (1.0 + mu * mu) / (16.0 * 3.141592654);
  let g = clamp(__FX_TPL_11__.atmo_aerial[1].w, -0.95, 0.95);
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * mu, 1e-4);
  let pm = (1.0 - g2) / (4.0 * 3.141592654 * denom * sqrt(denom));
  let ms = max(__FX_TPL_12__.atmo_aerial[2].w, 0.0);
  let ray_b = __FX_TPL_13__.atmo_aerial[3].xyz;
  let hr = max(__FX_TPL_14__.atmo_aerial[3].w, 1e-3);
  let mie_s = __FX_TPL_15__.atmo_aerial[4].x;
  let mie_a = __FX_TPL_16__.atmo_aerial[4].y;
  let hm = max(__FX_TPL_17__.atmo_aerial[4].z, 1e-3);
  let exp_s = __FX_TPL_18__.atmo_aerial[4].w;
  let oz_b = __FX_TPL_19__.atmo_aerial[5].xyz;
  let oz_h = __FX_TPL_20__.atmo_aerial[5].w;
  let oz_w = max(__FX_TPL_21__.atmo_aerial[6].x, 1e-3);

  let steps = select(4u, u32(__FX_TPL_22__.atmo_aerial[6].z), __FX_TPL_23__.atmo_aerial[6].z > 0.5);
  let sun_steps = select(6u, u32(__FX_TPL_24__.atmo_aerial[6].w), __FX_TPL_25__.atmo_aerial[6].w > 0.5);
  let ds = dist_km / f32(steps);
  var transmittance = vec3<f32>(1.0);
  var inscatter = vec3<f32>(0.0);
  for (var i: u32 = 0u; i < steps; i = i + 1u) {
    let sp = origin + rd * ((f32(i) + 0.5) * ds);
    let h = max(length(sp) - bottom_r, 0.0);
    let m_r = ray_b * exp(-h / hr);
    let dm = exp(-h / hm);
    let m_s = vec3<f32>(mie_s * dm);
    let m_oz = oz_b * max(0.0, 1.0 - abs(h - oz_h) / oz_w);
    let m_ext = m_r + m_s + vec3<f32>(mie_a * dm) + m_oz;
    var sun_t = vec3<f32>(1.0);
    let g_hit = __FX_TPL_26___sphere_hit(sp, sun_dir, bottom_r);
    if (g_hit.x > 0.0 && g_hit.y > 0.0) {
      sun_t = vec3<f32>(0.0);
    } else {
      let t_hit = __FX_TPL_27___sphere_hit(sp, sun_dir, top_r);
      if (t_hit.y > 0.0) {
        let s_start = max(t_hit.x, 0.0);
        let s_len = max(t_hit.y - s_start, 0.0);
        let s_ds = s_len / f32(sun_steps);
        var tau = vec3<f32>(0.0);
        for (var j: u32 = 0u; j < sun_steps; j = j + 1u) {
          let tp = sp + sun_dir * (s_start + (f32(j) + 0.5) * s_ds);
          let th = max(length(tp) - bottom_r, 0.0);
          let tdm = exp(-th / hm);
          let text = ray_b * exp(-th / hr) + vec3<f32>((mie_s + mie_a) * tdm) + oz_b * max(0.0, 1.0 - abs(th - oz_h) / oz_w);
          tau = tau + text * s_ds;
        }
        sun_t = exp(-tau);
      }
    }
    let s = (m_r * pr + m_s * pm) * sun_t + (m_r + m_s) * (ms * 0.04);
    inscatter = inscatter + transmittance * s * __FX_TPL_28___seg_int(m_ext, ds) * sky_irradiance;
    transmittance = transmittance * exp(-m_ext * ds);
  }
  let add_lum = select(inscatter * exp_s * __FX_TPL_29__.camera_pos_exposure.w, vec3<f32>(0.0), is_additive);
  return hdr_in * transmittance + add_lum;
}