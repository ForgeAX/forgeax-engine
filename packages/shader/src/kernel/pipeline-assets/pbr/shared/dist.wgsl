fn __FX_TPL_0__(hdr_in: vec3<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  let fog_mode = u32(max(__FX_TPL_1__.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  var fog_origin = __FX_TPL_2__.camera_pos_exposure.xyz;
__FX_TPL_3__  let delta = world_pos - fog_origin;
  __FX_TPL_4__
  let density = max(__FX_TPL_5__.fog_params1.x, 0.0);
  let falloff = max(__FX_TPL_6__.fog_params1.y, 0.0);
  let f_near = __FX_TPL_7__.fog_params1.z;
  let f_far = max(__FX_TPL_8__.fog_params1.w, f_near + 0.001);
  let max_op = clamp(__FX_TPL_9__.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let rho = density * exp(clamp(-falloff * fog_origin.y, -60.0, 60.0));
    let t_h = clamp(falloff * delta.y, -60.0, 60.0);
    let h_int = select((1.0 - exp(-t_h)) / t_h, 1.0 - t_h * 0.5 + t_h * t_h / 6.0, abs(t_h) < 0.001);
    fog_f = 1.0 - exp(-clamp(rho * dist * h_int, 0.0, 80.0));
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = clamp(fog_f, 0.0, 1.0) * max_op;
  // UE ExponentialHeightFog & Three.js fog_fragment: additive-blended surfaces fade toward
  // black (hdr_in * (1 - fog_f)) instead of adding fog in-scatter luminance.
  let fog_hdr = select(
    __FX_TPL_10__.fog_params0.rgb * __FX_TPL_11__.camera_pos_exposure.w,
    vec3<f32>(0.0),
    is_additive,
  );
  return mix(hdr_in, fog_hdr, fog_f);
}