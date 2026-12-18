#ifdef WATER_SLW_VS_VARYINGS
  out.water_meta = vec4<f32>(_w_bathy.x, _w_zone_w, _w_disp_y, _w_mask);
  out.water_orig = vec4<f32>(_w_orig_world.xz, _w_tile.waveRelativeXZ);
  out.water_curr_clip = u_view.view_proj * vec4<f32>(_w_curr_world, 1.0);
  out.water_prev_clip = u_view.ssr_prev_view_proj * vec4<f32>(_w_prev_world, 1.0);
  out.water_ids = vec4<u32>(_w_packed_wave_tile, _w_body_idx, 0u, pack2x16float(_w_flow_vs));
#else
#ifdef WATER_SLW_COMPACT
  let _w_clip = slwResolveOceanClipmap(local_pos, uv);
  local_pos = vec3<f32>(_w_clip.localXZ.x, local_pos.y, _w_clip.localXZ.y);
  let _w_tile = waterMeshTileVertex(local_pos, inst);
  let _w_orig_world = (obj.world * vec4<f32>(_w_tile.position, 1.0)).xyz;
  let _w_zone_w = slwFarZoneWaveWeight(_w_clip.bodyRelXZ);
  let _w_lift = (slwSampleFluidField(_w_orig_world.xz).x + slwOceanHeight(_w_orig_world.xz)) * _w_clip.waveWeight * u_mat.extra[31u].x;
  local_pos = _w_tile.position + slwWorldDeltaToLocal(obj.world, vec3<f32>(0.0, _w_lift, 0.0));
  let _w_curr_world = _w_orig_world + vec3<f32>(0.0, _w_lift, 0.0);
  let _w_prev_world = _w_curr_world;
  let _w_bathy = slwResolveBodyDepthAndVis(0u, _w_orig_world.xz);
  let _w_flow_vs = waterBodyVelocity(0u, _w_orig_world.xz, vec2<f32>(0.0));
  let _w_disp_y = _w_lift;
  let _w_mask = 1.0;
  let _w_body_idx = 0u;
  let _w_packed_wave_tile = 0u;
#else
  let _w_clip = slwResolveOceanClipmap(local_pos, uv);
  local_pos = vec3<f32>(_w_clip.localXZ.x, local_pos.y, _w_clip.localXZ.y);
  let _w_tile = waterMeshTileVertex(local_pos, inst);
  let _w_max_bodies = max(arrayLength(&waterBodyData), 1u);
  let _w_body_idx = min(_w_tile.bodyIndex, _w_max_bodies - 1u);
  let _w_wave_body_idx = min(_w_tile.waveBodyIndex, _w_max_bodies - 1u);
  let _w_tile_active = waterMeshTileWords[15u] != 0u;
  let _w_orig_world = (obj.world * vec4<f32>(_w_tile.position, 1.0)).xyz;
  let _w_mapped = waterHeightMappingVS(_w_body_idx, _w_orig_world, vec3<f32>(0.0));
  let _w_bathy = slwResolveBodyDepthAndVis(_w_body_idx, _w_orig_world.xz);
  let _w_body = waterBodyData[_w_wave_body_idx];
  let _w_zone_w = slwFarZoneWaveWeight(_w_clip.bodyRelXZ);
  let _w_far_w = select(
    _w_zone_w * _w_clip.waveWeight * waterMeshFarBoundaryWeight(inst, _w_body_idx, _w_wave_body_idx, _w_orig_world.xz),
    0.0,
    _w_tile.far,
  );
  let _w_phase_xz = select(waterBodyPhaseAtWorldPosition(_w_wave_body_idx, _w_orig_world.xz), _w_tile.waveRelativeXZ, _w_tile_active);
  let _w_atten = waterWaveDepthAttenuation(max(_w_bathy.x, 0.0), _w_body.timeAndMask.z) * _w_far_w * u_mat.extra[31u].x;
  let _w_curr_wave = evaluateWaterWavesVertex(_w_wave_body_idx, _w_phase_xz, _w_atten, _w_body.timeAndMask.x, _w_clip.spacingM);
  let _w_prev_wave = evaluateWaterWavesVertex(_w_wave_body_idx, _w_phase_xz, _w_atten, _w_body.timeAndMask.y, _w_clip.spacingM);
  let _w_extra_y = (slwSampleFluidField(_w_orig_world.xz).x + slwOceanHeight(_w_orig_world.xz)) * _w_clip.waveWeight * u_mat.extra[31u].x;
  let _w_delta_world = (_w_mapped.worldPositionM + _w_curr_wave.displacement - _w_orig_world) + vec3<f32>(0.0, _w_extra_y, 0.0);
  let _w_prev_delta = (_w_mapped.worldPositionM + _w_prev_wave.displacement - _w_orig_world) + vec3<f32>(0.0, _w_extra_y, 0.0);
  local_pos = _w_tile.position + slwWorldDeltaToLocal(obj.world, _w_delta_world);
  local_n = slwWorldNormalToLocal(obj.world, _w_curr_wave.normal);
  let _w_curr_world = _w_orig_world + _w_delta_world;
  let _w_prev_world = _w_orig_world + _w_prev_delta;
  let _w_flow_vs = waterBodyVelocity(_w_body_idx, _w_orig_world.xz, vec2<f32>(0.0));
  let _w_disp_y = _w_delta_world.y;
  let _w_cov_ok = waterMeshCoverageContains(inst, _w_tile.coverageXZ);
  let _w_mask = select(0.0, 1.0, _w_cov_ok);
  let _w_packed_wave_tile = (_w_wave_body_idx & 0xffffu) | (select(0u, 1u, _w_tile_active) << 16u) | (select(0u, 1u, _w_tile.far) << 17u);
#endif
#endif
