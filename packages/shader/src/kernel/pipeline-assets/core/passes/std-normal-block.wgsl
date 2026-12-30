
@fragment
fn FORWARD_FS_ENTRY(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
STANDARD_UV_SETUP
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
STANDARD_SAMPLE_BLOCK
#ifdef DEFAULT_OPAQUE
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb;
#else
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
  var alpha_cutoff = u_mat.pbr_params.z;
#endif
STANDARD_NORMAL_BASIS
  var n = geom_n;
STANDARD_NORMAL_BLOCK
  // (GeometricSpecularAA) & forgeax_pbr::specular_aa:
  // specular AA uses geometric normal spread with half weight from @forgeax/engine-shader,
  // zeroed on flat-shaded faces where screen-space derivatives across triangles are discontinuous.
  let normal_spread = STANDARD_NORMAL_SPREAD;
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.045), normal_spread), 0.045, 1.0);
#ifdef KERNEL_NON_METAL
  var metallic = 0.0;
#else
  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b);
#endif
#ifndef KERNEL_STANDARD_PBR_ONLY
  var specular_intensity = u_mat.physical2.z;
#endif
  var ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);
FORWARD_QUANTIZE_BLOCK
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
CUSTOM_SURFACE_HOOK
FORWARD_ALPHA_BLOCK
#ifndef DEFAULT_OPAQUE
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
#endif
FORWARD_BODY_TAIL