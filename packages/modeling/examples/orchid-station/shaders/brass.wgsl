#define_import_path orchid_station::brass
#import forgeax_material::parameters::{material}
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}

// Slow color breaks and smaller streaks share the same oxidation mask.
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let p = input.positionOS * material.patinaScale;
  let streaks = sin(p.y * 1.6 + sin(p.x * 0.7 - p.z));
  let weather = 0.52 * sin(p.x + 1.3*p.z + 0.9*streaks) + 0.35*streaks
      + 0.13*sin(3.0*p.x + 2.5*p.y);
  let oxide = smoothstep(0.1, 0.55, weather);
  var surface: SurfaceData;
  surface.baseColor = mix(material.bare.rgb, material.verdigris.rgb, oxide);
  surface.normalWS = input.vertexNormalWS;
  surface.metallic = mix(material.metallic, 0.06, oxide);
  surface.roughness = mix(material.roughness, 0.86, oxide);
  surface.occlusion = 1.0;
  surface.opacity = 1.0;
  return surface;
}
