
  let _d = clamp(in.pos.z, 0.0, 1.0);
  if (__FX_TPL_0__) {
    let _v = 1.0 - _d;
    var _r = vec4<f32>(fract(_v * vec3<f32>(16777216.0, 65536.0, 256.0)), _v);
    _r = vec4<f32>(_r.x, _r.yzw - _r.xyz * (1.0 / 256.0));
    return _r;
  }
  return vec4<f32>(vec3<f32>(_d), alpha);