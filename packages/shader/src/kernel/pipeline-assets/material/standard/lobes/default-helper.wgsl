
fn default_surface_data(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    u_mat.albedo.rgb * input.vertexColor.rgb,
    input.vertexNormalWS,
    clamp(u_mat.pbr_params.y, 0.0, 1.0),
    clamp(u_mat.pbr_params.x, 0.045, 1.0),
    u_mat.emissive_occ.rgb,
    1.0,
    clamp(u_mat.albedo.a * input.vertexColor.a, 0.0, 1.0),
    u_mat.pbr_params.z,
    0.0__FX_TPL_0__
  );
}
