#define_import_path forgeax_pbr::iridescence

// Bounded RGB thin-film Fresnel approximation.  Thickness is deliberately
// not clamped to min/max order: the glTF contract permits inverted bounds and
// the caller supplies the authored interval verbatim.
fn evaluateIridescenceFresnel(
  baseF0 : vec3<f32>,
  strength : f32,
  filmIor : f32,
  thicknessNanometres : f32,
) -> vec3<f32> {
  let safeStrength = saturate(strength);
  let safeIor = max(filmIor, 1.0);
  let base = saturate((safeIor - 1.0) / (safeIor + 1.0));
  let phase = thicknessNanometres * 0.018;
  let spectral = vec3<f32>(
    0.5 + 0.5 * cos(phase),
    0.5 + 0.5 * cos(phase + 2.0943952),
    0.5 + 0.5 * cos(phase + 4.1887903),
  );
  let film = saturate(vec3<f32>(base) * spectral);
  return saturate(mix(baseF0, film, safeStrength));
}
