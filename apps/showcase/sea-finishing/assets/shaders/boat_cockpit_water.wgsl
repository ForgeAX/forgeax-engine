#define_import_path sea_finishing::boat_cockpit_water
#import forgeax_material::parameters::{material}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex, surfaceEmissionOnly}

fn poolRipple(xz: vec2<f32>, clock: f32) -> f32 {
  let p = xz * material.rippleScale;
  return (sin(p.x * 0.71 + p.y * 0.64 + clock) + sin(-p.x * 0.43 + p.y * 1.08 - clock * 0.83)) * 0.5;
}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  let clock = input.frameTime * material.rippleSpeed;
  let depth = material.levelM + dot(material.slope, input.positionOS.xz);
  let ripple = poolRipple(input.positionOS.xz, clock) * material.rippleAmplitude * smoothstep(0.0, 0.02, depth);
  var out = surfaceVertex(input);
  out.positionOS.y += material.surfaceOffsetM + max(0.0, depth + ripple);
  out.normalOS = normalize(vec3<f32>(-material.slope.x, 1.0, -material.slope.y));
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let localXZ = input.positionOS.xz;
  let depth = material.levelM + dot(material.slope, localXZ);
  let clock = input.frameTime * material.rippleSpeed;
  let ripple = poolRipple(localXZ, clock);
  let wet = smoothstep(0.0, material.opacityDepthM, depth);
  let normal = normalize(input.vertexNormalWS + vec3<f32>(ripple * 0.045, 0.0, cos(localXZ.y * material.rippleScale - clock) * 0.035) * wet);
  let toCamera = normalize(input.viewDirectionWS);
  let fresnel = 0.02 + 0.98 * pow(1.0 - clamp(dot(normal, toCamera), 0.0, 1.0), 5.0);
  let sunDir = normalize(-material.sunDirection);
  let specular = pow(max(dot(normal, normalize(toCamera + sunDir)), 0.0), 90.0) * 0.32;
  let color = mix(material.waterTint, material.reflectionTint, fresnel) + material.sunRadiance * specular;
  let opacity = wet * min(0.8, material.maxOpacity + fresnel * 0.25);
  return surfaceEmissionOnly(input, color, opacity);
}
