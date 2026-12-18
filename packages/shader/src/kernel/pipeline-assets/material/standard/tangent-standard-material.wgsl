
  var local_n = normal;
  let raw_tangent = tangent;
  let has_vcolor = tangent.w > 1.5;
  let v_rgb = select(vec3<f32>(1.0), tangent.xyz, has_vcolor);
  let v_a = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  let v_rgba = vec4<f32>(v_rgb, v_a);