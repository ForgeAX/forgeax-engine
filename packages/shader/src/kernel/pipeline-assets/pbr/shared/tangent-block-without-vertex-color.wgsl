  let wt = (__FX_TPL_0__ * vec4<f32>(tangent.xyz, 0.0)).xyz;
  let t_len = length(wt);
  let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
  let t_w = select(1.0, tangent.w, abs(tangent.w) > 0.5) * det_sign;
  out.world_t = vec4<f32>(t_norm, t_w);
  out.world_b = cross(out.world_n, t_norm) * t_w;