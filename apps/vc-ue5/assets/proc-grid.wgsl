#define_import_path vc_ue5::proc_grid
#import forgeax_material::parameters::{material}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

// The integral of a +1/-1 square wave is a triangle wave with period two.
fn checkerIntegral(p: vec2f) -> vec2f {
  return 1.0 - abs(2.0 * fract(0.5 * p) - 1.0);
}

// Accumulate joint length over whole cells and the final partial cell.
fn jointIntegral(p: vec2f, width: f32) -> vec2f {
  let x = p + 0.5 * width;
  return floor(x) * width + min(fract(x), vec2f(width));
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let cell = max(material.cellMeters, 0.001);
  let width = clamp(material.lineMeters / cell, 0.0, 1.0);
#ifdef RAY_SURFACE_CONTEXT
  let span = vec2f(input.uvFootprint0.x / cell);
#else
  let span = fwidth(input.uv0 / cell);
#endif
  // Reduce the phase before evaluating the endpoints to keep precision far
  // from the origin. Fully unresolved cells converge to their mean coverage.
  let p = 2.0 * fract(input.uv0 / (2.0 * cell));
  let size = max(span, vec2f(0.0001));
  let lo = p - 0.5 * size;
  let hi = p + 0.5 * size;
  let signMean = clamp((checkerIntegral(hi) - checkerIntegral(lo)) / size, vec2f(-1.0), vec2f(1.0));
  let check = 0.5 - 0.5 * signMean.x * signMean.y;
  let joint = clamp((jointIntegral(hi, width) - jointIntegral(lo, width)) / size, vec2f(0.0), vec2f(1.0));
  let line = 1.0 - (1.0 - joint.x) * (1.0 - joint.y);
  let base = mix(mix(material.checkerOne, material.checkerTwo, check), material.lineColor, line);
  let rough = mix(mix(material.roughOne, material.roughTwo, check), material.roughLine, line);
  return SurfaceData(vec3f(base), input.vertexNormalWS, line, rough, vec3f(0.0), 1.0, 1.0, 0.0, 0.0);
}
