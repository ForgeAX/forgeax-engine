  out.local_pos = pos;
  out.obj_meta = vec4<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ~bitcast<u32>(obj.params1.y), bitcast<u32>(obj.params1.x), s_instance_rows[inst]);
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  return out;
}