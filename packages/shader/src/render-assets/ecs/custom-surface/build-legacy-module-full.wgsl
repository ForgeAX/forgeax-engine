fn _fx_legacy_fs(_fx_uv: vec2<f32>, _fx_wn: vec3<f32>, _fx_wp: vec3<f32>, _fx_clip: vec4<f32>, _fx_wt: vec4<f32>) -> vec4<f32> {
LEGACY_FS_UV_PRELUDE
#ifdef LEGACY_FS_TANGENT_PRELUDE
  let _fx_tn = normalize(_fx_wn);
  let _fx_tt = normalize(_fx_wt.xyz);
  let _fx_tb = cross(_fx_tn, _fx_tt) * _fx_wt.w;
  let _fx_w2t = transpose(mat3x3<f32>(_fx_tt, _fx_tb, _fx_tn));
  let _fx_tvp = _fx_w2t * u_view.camera_pos_exposure.xyz;
  let _fx_tfp = _fx_w2t * _fx_wp;
  let _fx_tlp = _fx_w2t * LIGHT_POS;
#endif
LEGACY_FS_BODY
}