#ifdef KERNEL_SM_CUSTOM_OUTPUT
@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> KernelShadingOutput {
#else
@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
#endif
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let eff_front = is_front != ((u_view.view_flags.x & 128u) != 0u);
  let geom_n_raw = select(-in.world_n, in.world_n, eff_front);
  let geom_n_len2 = dot(geom_n_raw, geom_n_raw);
  let geom_n = select(vec3<f32>(0.0, 1.0, 0.0), geom_n_raw * inverseSqrt(geom_n_len2), geom_n_len2 > 1e-12);
  var sm: KernelShadingModelState;
  let _sm_surf = shadingModelEvaluateSurface(&sm, in, mat_uv, v_col, v_a, is_front);
  if (!_sm_surf.visible) { discard; }
  var base = _sm_surf.baseColor;
  var n = _sm_surf.normalWS;
  var roughness = _sm_surf.roughness;
#ifdef KERNEL_NON_METAL
  const metallic = 0.0;
#else
  var metallic = _sm_surf.metallic;
#endif
#ifndef KERNEL_STANDARD_PBR_ONLY
  var specular_intensity = u_mat.physical2.z;
#endif
  var ao = _sm_surf.ao;
#ifndef KERNEL_NO_FORWARD_QUANTIZATION
  if (!/*__FX_SIMPLE_VIEW__*/false && (u_view.view_flags.x & 1024u) != 0u) {
    let qn_u = round(saturate(n * 0.5 + vec3<f32>(0.5)) * 1023.0);
    n = normalize(qn_u * (2.0 / 1023.0) - vec3<f32>(1.0));
    base = round(saturate(base) * 255.0) * (1.0 / 255.0);
    roughness = max(round(roughness * 255.0) * (1.0 / 255.0), 0.045);
#ifndef KERNEL_NON_METAL
    metallic = round(metallic * 255.0) * (1.0 / 255.0);
#endif
    ao = round(ao * 255.0) * (1.0 / 255.0);
  }
#endif
  var emissive = _sm_surf.emissive;
  var alpha = _sm_surf.alpha;
  var alpha_cutoff = u_mat.pbr_params.z;
