__FX_TPL_0__
__FX_TPL_1__
__FX_TPL_2__
__FX_TPL_3__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
@group(3) @binding(1) var<storage, read> s_prev_objects: array<PrevObjectTemporalGpu>;
@group(3) @binding(2) var<uniform> u_temporal_view: TemporalViewUniform;
@group(3) @binding(7) var<storage, read> visibleSurfaceRows: array<u32>;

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

struct DeferredVisibleSurfaceGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) normal_packed: vec2<u32>,
  @location(2) specular_packed: u32,
  @location(3) albedo_packed: u32,
  @location(4) context_packed: vec2<u32>,
  @location(5) receiver_packed: vec2<u32>,
  @location(6) visible_surface: vec4<u32>,
  @location(7) temporal: vec4<f32>,
};

@fragment
fn __FX_TPL_14__(__FX_TPL_15__) -> DeferredVisibleSurfaceGBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  // Freeze triangle geometric normal before clipping or alpha discard so authored
  // shading normals never tilt the visible-surface geometric normal.
  let raw_tri_geom = surfaceGeometryNormal(dpos_dx, dpos_dy, vec3<f32>(0.0));
  let tri_geom_n = raw_tri_geom * select(-1.0, 1.0, is_front);
  let vs_valid = in.vs_meta.x != 0u && dot(raw_tri_geom, raw_tri_geom) > 0.0;
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
__FX_TPL_16__
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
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
__FX_TPL_17__
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  let lod_fade = bitcast<f32>(in.obj_meta.z);
  if (lod_fade != 0.0 && abs(lod_fade) < 1.0) {
    let lod_noise = fract(52.9829189 * fract(dot(floor(in.pos.xy), vec2<f32>(0.06711056, 0.00583715))));
    if (lod_fade > 0.0 && lod_noise < lod_fade) { discard; }
    if (lod_fade < 0.0 && lod_noise >= -lod_fade) { discard; }
  }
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
  let curr_clip_f = u_temporal_view.curr_vp * vec4<f32>(in.world_pos, 1.0);
  let temporal_out = packSceneTemporalV1WithValidity(
    curr_clip_f,
    curr_clip_f - in.clip_delta,
    u_temporal_view.temporal_projection,
    f32(in.vs_meta.y & 1u),
    (in.vs_meta.y & 2u) == 0u,
  );
  let visible_surface_out = __FX_TPL_18__;
  var out: DeferredVisibleSurfaceGBufferOut;
  if ((mat_flags & 8u) != 0u) {
    out.hdr_emissive = vec4<f32>(kernel_sanitize_signed_hdr(base * u_view.camera_pos_exposure.w), alpha);
    out.normal_packed = vec2<u32>(0u, 0u);
    out.specular_packed = 0u;
    out.albedo_packed = 0u;
    out.context_packed = vec2<u32>(0u, 0u);
    out.receiver_packed = vec2<u32>(0u, 0u);
    out.visible_surface = visible_surface_out;
    out.temporal = temporal_out;
    return out;
  }
  let roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.04), normal_spread), 0.04, 1.0);
  let metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let specular_intensity = max(u_mat.physical2.z, 0.0);
  let ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = max(u_mat.physical3.rgb, vec3<f32>(0.0));
  let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let spec_f90 = clamp(specular_intensity, 0.0, 1.0);
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;
  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive * u_view.camera_pos_exposure.w), alpha);
  out.normal_packed = encodeStandardGBufferNormal(n, roughness, ao, false);
  out.specular_packed = encodeStandardReflectance(f0_dielectric, spec_f90);
  out.albedo_packed = encodeStandardReflectance(base, metallic);
  let sss_profile = pack4x8unorm(clamp(u_mat.subsurface, vec4<f32>(0.0), vec4<f32>(1.0)));
  out.context_packed = vec2<u32>(select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u), sss_profile);
  let receiver_n = select(geom_n, raw_tri_geom, dot(raw_tri_geom, raw_tri_geom) > 0.0);
  out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(receiver_n), in.obj_meta.y);
  out.visible_surface = visible_surface_out;
  out.temporal = temporal_out;
  return out;
}
