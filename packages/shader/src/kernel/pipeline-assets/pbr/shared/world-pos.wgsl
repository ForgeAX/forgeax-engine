__FX_TPL_5__  let _primary_only = __FX_TPL_0__;
  let _no_extra_directionals = _primary_only || __FX_TPL_3__;
  let _no_locals = _primary_only || __FX_TPL_4__;
  let _dir_count = select(s_cluster_data[10u], 1u, _primary_only);
  let _dir_offset = s_cluster_data[9u];
  for (var d = 0u; d < _dir_count; d++) {
    let i = select(s_cluster_data[_dir_offset + d], 0u, _primary_only);
    let light = s_lights[i];
__FX_TPL_1__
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
__FX_TPL_2__
    }
  }