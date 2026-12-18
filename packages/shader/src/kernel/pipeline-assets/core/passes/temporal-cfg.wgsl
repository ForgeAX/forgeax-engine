
__FX_TPL_0__
__FX_TPL_1__
__FX_TPL_2__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;__FX_TPL_3__

__FX_TPL_4__

__FX_TPL_5__
__FX_TPL_6__

__FX_TPL_7__

__FX_TPL_8__

__FX_TPL_9__

__FX_TPL_10__

__FX_TPL_11__

__FX_TPL_12__

__FX_TPL_13__

__FX_TPL_14__
__FX_TPL_15__
__FX_TPL_16__
__FX_TPL_17__

@fragment
fn __FX_TPL_18__(in: VsOut, @builtin(front_facing) is_front: bool) -> DeferredGBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
__FX_TPL_19__
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
__FX_TPL_20__
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  var _vc_any = false;
  var _vc_all = true;
  var _vc_cnt = 0u;
  if (has_cp0) {
    let _o = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  if (has_cp1) {
    let _o = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  for (var _vci: u32 = 0u; _vci < 4u; _vci = _vci + 1u) {
    let _vcp = u_view.clip_planes_ext[_vci];
    if (dot(_vcp.xyz, _vcp.xyz) > 0.0) {
      let _o = dot(in.world_pos, _vcp.xyz) + _vcp.w < 0.0;
      _vc_any = _vc_any || _o;
      _vc_all = _vc_all && _o;
      _vc_cnt = _vc_cnt + 1u;
    }
  }
  if (_vc_cnt > 0u && select(_vc_any, _vc_all, u_view.clip_meta.x > 0.5)) {
    discard;
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  if (!is_front && u_view.clip_meta.z > 0.5 && (has_cp0 || has_cp1)) {
    let d0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w;
    let d1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w;
    let use_cp0 = has_cp0 && (!has_cp1 || d0 <= d1);
    n = -normalize(select(u_view.clip_plane1.xyz, u_view.clip_plane.xyz, use_cp0));
  }
  let skip_fog = (mat_flags & 64u) != 0u;
  let skip_inline_fog = skip_fog || ((u_view.view_flags.x & __FX_TPL_21__u) != 0u);__FX_TPL_22__
  var out: DeferredGBufferOut;
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos, false), unlit_raw, skip_inline_fog);
    out.hdr_emissive = vec4<f32>(kernel_sanitize_signed_hdr(unlit_hdr), alpha);
__FX_TPL_23__
    return out;
  }
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.04), normal_spread), 0.04, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));__FX_TPL_24__
  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = max(u_mat.physical3.rgb, vec3<f32>(0.0));
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  if (u_mat.physical3.w > 0.0) {
    let _gir_p = u32(max(u_mat.transmission1.w, 0.0) + 0.5);
    let _gir_ior = select(1.3, 1.0 + f32(_gir_p & 255u) / 255.0, _gir_p != 0u);
    let _gir_max = select(400.0, f32((_gir_p >> 8u) & 255u) * 8.0, _gir_p != 0u);
    let _gir_base = clamp((_gir_ior - 1.0) / (_gir_ior + 1.0), 0.0, 1.0);
    let _gir_ph = _gir_max * 0.018;
    let _gir_film = clamp(vec3<f32>(_gir_base) * vec3<f32>(0.5 + 0.5 * cos(_gir_ph), 0.5 + 0.5 * cos(_gir_ph + 2.0943952), 0.5 + 0.5 * cos(_gir_ph + 4.1887903)), vec3<f32>(0.0), vec3<f32>(1.0));
    f0_dielectric = clamp(mix(f0_dielectric, _gir_film, clamp(u_mat.physical3.w, 0.0, 1.0)), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let spec_f90 = clamp(specular_intensity, 0.0, 1.0);
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;
  let clearcoat = clamp(u_mat.physical0.x, 0.0, 1.0);
  var emissive_out = emissive;
  if (clearcoat > 0.0) {
    let to_cam_e = u_view.camera_pos_exposure.xyz - in.world_pos;
    let v_e = to_cam_e / max(length(to_cam_e), 1e-5);
    let ndotv_e = max(dot(n, v_e), 0.001);
    let f_cc_e = 0.04 + 0.96 * pow(clamp(1.0 - ndotv_e, 0.0, 1.0), 5.0);
    emissive_out = emissive_out * (1.0 - clearcoat * f_cc_e);
  }
  let emissive_raw = emissive_out * u_view.camera_pos_exposure.w;
  let emissive_hdr = select(apply_view_fog(emissive_raw, in.world_pos, false), emissive_raw, skip_inline_fog);
  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive_hdr), alpha);
__FX_TPL_25__
  return out;
}
