
  let _view_planes = array<vec4<f32>, 6>(
    u_view.clip_plane,
    u_view.clip_plane1,
    u_view.clip_planes_ext[0],
    u_view.clip_planes_ext[1],
    u_view.clip_planes_ext[2],
    u_view.clip_planes_ext[3],
  );
  var _view_plane_cnt = 0.0;
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 1e-12) { _view_plane_cnt = 1.0; }
  if (dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 1e-12) { _view_plane_cnt = 2.0; }
  if (dot(u_view.clip_planes_ext[0].xyz, u_view.clip_planes_ext[0].xyz) > 1e-12) { _view_plane_cnt = 3.0; }
  if (dot(u_view.clip_planes_ext[1].xyz, u_view.clip_planes_ext[1].xyz) > 1e-12) { _view_plane_cnt = 4.0; }
  if (dot(u_view.clip_planes_ext[2].xyz, u_view.clip_planes_ext[2].xyz) > 1e-12) { _view_plane_cnt = 5.0; }
  if (dot(u_view.clip_planes_ext[3].xyz, u_view.clip_planes_ext[3].xyz) > 1e-12) { _view_plane_cnt = 6.0; }
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618034);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let _alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let _alpha_fw = fwidth(alpha);
  let _view_clip_ctrl = vec4<f32>(_view_plane_cnt, u_view.clip_meta.x, 1.0, u_view.clip_meta.z);
  __FX_TPL_0__(in.world_pos, __FX_TPL_1__, _view_planes, _view_clip_ctrl);
  applyLocalClipping(in.world_pos, __FX_TPL_2__, u_mat.clip_planes, u_mat.clip_control);__FX_TPL_3__
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  let _is_a2c = (mat_flags & 512u) != 0u && (u_view.view_flags.x & 128u) != 0u;
  if (__FX_TPL_4__) {
    if (_is_a2c && !__FX_TPL_5__) {
      alpha = smoothstep(alpha_cutoff, alpha_cutoff + max(_alpha_fw, 1e-4), alpha);
      if (alpha <= 0.0) { discard; }
    } else if (alpha <= alpha_cutoff) {
      discard;
    }
  }
  if (__FX_TPL_6__ && alpha < _alpha_hash_t) {
    discard;
  }