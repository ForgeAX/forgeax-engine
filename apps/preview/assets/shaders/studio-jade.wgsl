#define_import_path preview::studio_jade
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}

// A continuous mineral field crosses both faces and the bore of the carved stone.
fn mineral(p: vec3f) -> f32 {
  return sin(p.x*5.3 + sin(p.y*8.0 + p.z)) + 0.52*sin(dot(p,vec3f(17.0,9.2,3.0)))
    + 0.21*sin(dot(p,vec3f(-31.0,24.0,17.0)));
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let p = input.positionOS;
  let grain = mineral(p);
  let vein = exp(-9.0 * abs(grain + 0.21*sin(31.0*p.y)));
  let cloudy = smoothstep(-0.9, 0.95, grain);
  var stone = SurfaceData();
  stone.normalWS = normalize(input.vertexNormalWS);
  stone.baseColor = mix(vec3f(0.014,0.068,0.043), vec3f(0.112,0.255,0.163), cloudy)
    * (1.0 - 0.55*vein);
  stone.roughness = 0.21 + 0.09*cloudy;
  stone.occlusion = 1.0;
  stone.opacity = 1.0;
#ifdef SUBSURFACE_SHADING_MODEL
  // Cloudy inclusions scatter more strongly; dense mineral veins transmit less.
  stone.subsurface = vec4f(mix(vec3f(0.16,0.28,0.18),vec3f(0.73,1.0,0.77),cloudy)
    * (1.0 - 0.72*vein), 1.0 - 0.44*cloudy);
#endif
  return stone;
}
