#define_import_path orchid_station::petal
#import forgeax_material::parameters::{material}
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}

// Mottling is anchored to the modeled flower, including when the station moves.
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let p = input.positionOS.xy * material.spotsPerMeter;
  let warped = p + 0.21 * sin(p.yx * vec2f(0.72, 0.53));
  let cell = floor(warped);
  let jitter = fract(sin(vec2f(dot(cell, vec2f(21.3, 7.1)), dot(cell, vec2f(9.7, 17.3)))) * 437.7);
  let offset = (fract(warped) - 0.5 - 0.34 * (jitter - 0.5)) * vec2f(1.0, 1.48);
  let pigment = 1.0 - smoothstep(0.12, 0.28, length(offset));
  var surface: SurfaceData;
  surface.baseColor = mix(material.ground.rgb, material.pigment.rgb, pigment);
  surface.normalWS = input.vertexNormalWS;
  surface.roughness = material.roughness;
  surface.occlusion = 1.0;
  surface.opacity = 1.0;
#ifdef SUBSURFACE_SHADING_MODEL
  surface.subsurface = mix(vec4f(1.0), vec4f(0.62, 0.25, 0.44, 0.8), pigment);
#endif
  return surface;
}
