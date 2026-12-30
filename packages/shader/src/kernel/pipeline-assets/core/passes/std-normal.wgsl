
const PI: f32 = 3.141592654;

@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct GBufferOut {
  @location(0) normal_out: vec4<f32>,
  @location(1) diffuse_out: vec4<f32>,
  @location(2) metal_rough_out: vec4<f32>,
  @location(3) roughness_out: vec4<f32>,
#ifdef WRITES_FRAG_DEPTH
  @builtin(frag_depth) depth: f32,
#endif
};

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> GBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
#ifdef SKIP_ALBEDO
  let tex = vec4<f32>(1.0);
#else
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
#endif
#ifdef SKIP_MR
  let mr_tex = vec4<f32>(1.0);
#else
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
#endif
#ifdef SKIP_OCCLUSION
  let occ_tex = 1.0;
  let eff_tex_a = tex.a;
#else
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
#endif
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
  var alpha_cutoff = u_mat.pbr_params.z;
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
#ifndef SKIP_NORMAL
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }
#endif
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(u_mat.pbr_params.x * mr_tex.g, normal_spread), 0.045, 1.0);
  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b);
  var specular_intensity = u_mat.physical2.z;
  var ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);
  var emissive = u_mat.emissive_occ.rgb;
#ifdef WRITES_FRAG_DEPTH
  var frag_depth_out: f32 = in.pos.z;
#endif
CUSTOM_SURFACE_HOOK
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
#ifndef SKIP_LOD_FADE
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
#endif
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let _unused_emissive_ref = emissive.x * 0.0;
  let vn_raw = (u_view.view_mat * vec4<f32>(n, 0.0)).xyz;
  let vn_len = length(vn_raw);
  let vn = select(vec3<f32>(0.0, 0.0, 1.0), vn_raw / vn_len, vn_len > 1e-6);
  let n_mode = u32(max(u_view.env_meta.w, 0.0) + 0.5);
  var n_encoded = vn;
  if (n_mode == 1u) {
    n_encoded = vn * 0.5 + vec3<f32>(0.5);
  } else if (n_mode == 2u) {
    n_encoded = n;
  }
  var out: GBufferOut;
  out.normal_out = vec4<f32>(n_encoded, 1.0 + _unused_emissive_ref);
  out.diffuse_out = vec4<f32>(saturate(base), alpha);
  let q_roughness = round(roughness * 255.0) / 255.0;
  let gb_ior = u_mat.physical0.w;
  let gb_ior_r = (gb_ior - 1.0) / (gb_ior + 1.0);
  let gb_f0_s = min(gb_ior_r * gb_ior_r, 1.0) * clamp(specular_intensity, 0.0, 2.0);
  out.metal_rough_out = vec4<f32>(metallic, q_roughness, ao, saturate(gb_f0_s / 0.16));
  out.roughness_out = vec4<f32>(q_roughness, q_roughness, q_roughness, saturate(specular_intensity));
#ifdef WRITES_FRAG_DEPTH
  out.depth = frag_depth_out;
#endif
  return out;
}
