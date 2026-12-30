
fn default_surface_data(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    u_mat.albedo.rgb * input.vertexColor.rgb,
    input.vertexNormalWS,
    saturate(u_mat.pbr_params.y),
    clamp(u_mat.pbr_params.x, 0.045, 1.0),
    u_mat.emissive_occ.rgb,
    1.0,
    saturate(u_mat.albedo.a * input.vertexColor.a),
    u_mat.pbr_params.z,
    0.0,
#ifdef SURFACE_V1_EYE
    vec4<f32>(0.0, 0.0, 1.0, 0.0),
#endif
#ifdef SURFACE_V1_HAIR
    input.tangentWS.xyz,
#endif
#ifdef SURFACE_V1_THIN_TRANSLUCENT
    vec4<f32>(1.0),
#endif
#ifdef SURFACE_V1_SUBSURFACE
    vec4<f32>(1.0),
#endif
  );
}
