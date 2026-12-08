#define_import_path forgeax_material::texture_coordinates

// CPU-owned coefficients are shared by color, coverage, displacement and rays.
// Offsets do not affect derivatives; keep the linear operation independently usable.
fn materialUvLinear(source : vec2<f32>, transform : vec4<f32>, rotation : vec4<f32>) -> vec2<f32> {
  let scaled = source * transform.zw;
  return vec2<f32>(scaled.x * rotation.x - scaled.y * rotation.y,
    scaled.x * rotation.y + scaled.y * rotation.x);
}

// KHR_texture_transform offset plus the authored scroll velocity (rotation.zw,
// UV per second) at render elapsed seconds. fract keeps the term bounded; the
// whole-UV period it drops is invisible through a repeating sampler.
fn materialUvOffset(transform : vec4<f32>, rotation : vec4<f32>, seconds : f32) -> vec2<f32> {
  return transform.xy + fract(rotation.zw * seconds);
}
