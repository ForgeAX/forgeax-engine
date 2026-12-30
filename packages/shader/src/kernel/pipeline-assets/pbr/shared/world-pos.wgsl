#ifdef KERNEL_TRAVERSAL_PASS_LIGHTING
  let _light_variant = KERNEL_TRAVERSAL_PASS_LIGHTING_EXPR;
  let _primary_only = (_light_variant & KERNEL_FORWARD_PRIMARY_ONLY) != 0u;
  let _no_extra_directionals = _primary_only || (_light_variant & KERNEL_FORWARD_NO_EXTRA_DIRECTIONALS) != 0u;
  let _no_locals = _primary_only || (_light_variant & KERNEL_FORWARD_NO_LOCALS) != 0u;
#else
  let _primary_only = false;
  let _no_extra_directionals = _primary_only || false;
  let _no_locals = _primary_only || false;
#endif
  let _dir_count = select(s_cluster_data[10u], 1u, _primary_only);
  let _dir_offset = s_cluster_data[9u];
  for (var d = 0u; d < _dir_count; d++) {
    let i = select(s_cluster_data[_dir_offset + d], 0u, _primary_only);
    let light = s_lights[i];
KERNEL_TRAVERSAL_DIRECTIONAL_BODY
    if (_no_extra_directionals) { break; }
  }

  if (!_no_locals && s_cluster_data[3u] != 0u) {
    var local_range = vec2<u32>(0u, s_cluster_data[3u]);
    if (s_cluster_data[0u] > 0u) {
      local_range = kernel_cluster_cell_range(in.pos.xy, in.world_pos);
    }
    let local_start = s_cluster_data[8u] + local_range.x;
    for (var j = 0u; j < local_range.y; j++) {
      let i = s_cluster_data[local_start + j];
      let light = s_lights[i];
KERNEL_TRAVERSAL_LOCAL_BODY
    }
  }