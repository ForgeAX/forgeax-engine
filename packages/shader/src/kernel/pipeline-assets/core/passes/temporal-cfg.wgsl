
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
#ifdef WITH_TEMPORAL
@group(3) @binding(1) var<storage, read> s_prev_objects: array<PrevObjectTemporalGpu>;
@group(3) @binding(2) var<uniform> u_temporal_view: TemporalViewUniform;
#endif

#ifdef DYNAMIC_GI_FILL_ONLY
#ifdef COMPACT_GBUFFER
struct DeferredGBufferOut {
  @location(0) gbuffer_a: u32,
  @location(1) gbuffer_b: u32,
  @location(2) gbuffer_c: u32,
  @location(3) gbuffer_d: u32,
};
#else
struct DeferredGBufferOut {
  @location(0) normal_packed: vec2<u32>,
  @location(1) specular_packed: u32,
  @location(2) albedo_packed: u32,
  @location(3) context_packed: vec2<u32>,
};
#endif
#else
#ifdef COMPACT_GBUFFER
struct DeferredGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) gbuffer_a: u32,
  @location(2) gbuffer_b: u32,
  @location(3) gbuffer_c: u32,
  @location(4) gbuffer_d: u32,
#ifdef COMPACT_CHANNELS
  @location(5) receiver_channels: u32,
#ifdef WITH_TEMPORAL
  @location(6) temporal: vec4<f32>,
#endif
#else
#ifdef WITH_TEMPORAL
  @location(5) temporal: vec4<f32>,
#endif
#endif
};
#else
struct DeferredGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) normal_packed: vec2<u32>,
  @location(2) specular_packed: u32,
  @location(3) albedo_packed: u32,
  @location(4) context_packed: vec2<u32>,
  @location(5) receiver_packed: vec2<u32>,
#ifdef WITH_TEMPORAL
  @location(6) temporal: vec4<f32>,
#endif
};
#endif
#endif

@fragment
fn DEFERRED_GBUFFER_ENTRY(in: VsOut, @builtin(front_facing) is_front: bool) -> DeferredGBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
DEFERRED_TEXTURE_SAMPLING_BLOCK
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha_cutoff = u_mat.pbr_params.z;
  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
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
DEFERRED_NORMAL_PERTURB_BLOCK
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
#ifdef SKIP_DISCARD
  // Single-sampled opaque deferred G-buffer surfaces output full alpha
  // unless explicitly marked transparent (1u) or no-blending (2048u).
  if ((mat_flags & (1u | 2048u)) == 0u) {
    alpha = 1.0;
  }
#else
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
#ifdef HAS_CUSTOM_SURFACE_HOOK
DEFERRED_SURFACE_INPUTS_BLOCK
DEFERRED_CUSTOM_SURFACE_HOOK
#endif
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
#ifdef OPAQUE_AFTER_COVERAGE
  // Single-sampled deferred G-buffer cutouts are opaque after coverage discard
  // unless explicitly marked transparent (1u) or no-blending (2048u).
  if ((mat_flags & (1u | 2048u)) == 0u) {
    alpha = materialOutputAlpha(alpha, 1.0);
  }
#else
  // Single-sampled deferred G-buffer surfaces are opaque after coverage discard
  // unless explicitly marked transparent (1u) or no-blending (2048u).
  if ((mat_flags & (1u | 2048u)) == 0u) {
    alpha = 1.0;
  }
#endif
  if (!is_front && u_view.clip_meta.z > 0.5 && (has_cp0 || has_cp1)) {
    let d0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w;
    let d1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w;
    let use_cp0 = has_cp0 && (!has_cp1 || d0 <= d1);
    n = -normalize(select(u_view.clip_plane1.xyz, u_view.clip_plane.xyz, use_cp0));
  }
#endif
  let skip_fog = (mat_flags & 64u) != 0u;
  let skip_inline_fog = skip_fog || ((u_view.view_flags.x & EXTERNAL_OPAQUE_FOG_FLAG) != 0u);
#ifdef WITH_TEMPORAL
DEFERRED_TEMPORAL_PACK_BLOCK
#endif
  var out: DeferredGBufferOut;
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos, false), unlit_raw, skip_inline_fog);
#ifdef DYNAMIC_GI_FILL_ONLY
    let _u_hdr_unused = unlit_hdr;
    discard;
#else
    out.hdr_emissive = vec4<f32>(kernel_sanitize_signed_hdr(unlit_hdr), alpha);
#ifdef COMPACT_GBUFFER
    out.gbuffer_a = 0u;
    out.gbuffer_b = 0u;
    out.gbuffer_c = 0u;
    out.gbuffer_d = 0u;
#ifdef COMPACT_CHANNELS
    out.receiver_channels = 0u;
#endif
#else
    out.normal_packed = vec2<u32>(0u, 0u);
    out.specular_packed = 0u;
    out.albedo_packed = 0u;
    out.context_packed = vec2<u32>(0u, 0u);
    out.receiver_packed = vec2<u32>(0u, 0u);
#endif
#ifdef WITH_TEMPORAL
    out.temporal = temporal_out;
#endif
#endif
    return out;
  }
#ifndef HAS_CUSTOM_SURFACE_HOOK
DEFERRED_SURFACE_INPUTS_BLOCK
#endif
  let ior = u_mat.physical0.w;
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = u_mat.physical3.rgb;
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  if (u_mat.physical3.w > 0.0) {
    let _gir_p = u32(max(u_mat.transmission1.w, 0.0) + 0.5);
    let _gir_ior = select(1.3, 1.0 + f32(_gir_p & 255u) / 255.0, _gir_p != 0u);
    let _gir_max = select(400.0, f32((_gir_p >> 8u) & 255u) * 8.0, _gir_p != 0u);
    let _gir_base = saturate((_gir_ior - 1.0) / (_gir_ior + 1.0));
    let _gir_ph = _gir_max * 0.018;
    let _gir_film = saturate(vec3<f32>(_gir_base) * vec3<f32>(0.5 + 0.5 * cos(_gir_ph), 0.5 + 0.5 * cos(_gir_ph + 2.0943952), 0.5 + 0.5 * cos(_gir_ph + 4.1887903)));
    f0_dielectric = saturate(mix(f0_dielectric, _gir_film, saturate(u_mat.physical3.w)));
  }
  let spec_f90 = saturate(specular_intensity);
  let clearcoat = saturate(u_mat.physical0.x);
  var emissive_out = emissive;
  if (clearcoat > 0.0) {
    let to_cam_e = u_view.camera_pos_exposure.xyz - in.world_pos;
    let v_e = to_cam_e / max(length(to_cam_e), 1e-5);
    let ndotv_e = max(dot(n, v_e), 0.001);
    let f_cc_e = 0.04 + 0.96 * pow(saturate(1.0 - ndotv_e), 5.0);
    emissive_out = emissive_out * (1.0 - clearcoat * f_cc_e);
  }
  let emissive_raw = emissive_out * u_view.camera_pos_exposure.w;
  let emissive_hdr = select(apply_view_fog(emissive_raw, in.world_pos, false), emissive_raw, skip_inline_fog);
#ifdef DYNAMIC_GI_FILL_ONLY
  let _e_hdr_unused = emissive_hdr;
#else
  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive_hdr), alpha);
#endif
DEFERRED_LIT_PACK_BLOCK
  return out;
}
