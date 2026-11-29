#define_import_path preview::studio_stripes
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}

// A painted equatorial stripe stays on the base when the clear layer reflects the studio cards.
fn evaluate_surface(input : SurfaceInput) -> SurfaceData {
  let stripe = 1.0 - smoothstep(0.14, 0.15, abs(input.positionWS.y));
  let paint = mix(vec3<f32>(0.27, 0.012, 0.022), vec3<f32>(0.75), stripe);
  return SurfaceData(paint, input.vertexNormalWS, 0.3, 0.5, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
