// Cloud view ABI. Positions are in meters and stored reconstruction distances are in kilometers.
// Matrices operate on camera-relative coordinates to keep sub-meter precision in flight.
struct CloudFrame {
  inv_view_proj: mat4x4f,   // no temporal AA jitter
  inv_scene: mat4x4f,       // matches the rasterized depth buffer
  prev_view_proj: mat4x4f,  // previous view from this frame's relative origin
  camera: vec4f,            // absolute XYZ, material time
  planet: vec4f,            // absolute center, radius
  layer: vec4f,             // bottom altitude, height, entry limit, trace limit
  clip: vec4f,              // start distance, trace limit mode, shadow distance, stop threshold
  sampling: vec4f,          // min count, max count, clamp count, inverse ramp length
  shadow: vec4f,            // shadow count, conservative skip, slice depth, slice bias
  ground: vec4f,            // albedo, sky bottom visibility
  scene: vec4f,             // size, reciprocal size
  trace: vec4f,             // size, reciprocal size
  output: vec4f,            // reconstruction or direct trace size, reciprocal size
  phase: vec4f,             // pixel offset, trace divisor, full divisor
  view: vec4f,              // mode (-1 direct), upsampling, orthographic, reflection
  jitter: vec4f,            // trace UV offset, frame mod 8, STBN enabled
  history: vec4f,           // valid, exposure ratio, prior width and height
  limits: vec4f,            // reprojection minimum km, disocclusion limit km, box clamp, forward shading
  compose: vec4f,           // full-to-volume scale, sampling footprint, padding
  light: vec4f,             // solar, diffuse sky, local, opaque shadow
  transport: vec4f,         // AP, fog late, fog on all pixels, holdout
  exposure: vec4f,          // pre-exposure, 1/pre-exposure, empty corners, scene near distance
};
@group(0) @binding(0) var<uniform> cloud: CloudFrame;

struct CloudVertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> CloudVertex {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return CloudVertex(vec4f(p * 2.0 - 1.0, 0.0, 1.0), vec2f(p.x, 1.0 - p.y));
}

const CLOUD_MAX_KM = 65504.0;
const CLOUD_CLEAR = vec4f(0.0, 0.0, 0.0, 1.0);
