
struct Raster {
  a: vec4<f32>, // x = height of the capture plane, m
};
@group(0) @binding(0) var<uniform> u: Raster;

struct VertexInput {
  @location(0) position: vec4<f32>,
  @location(1) flow: vec2<f32>,
};

struct VsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) captureDepth: f32,
  @location(1) flow: vec2<f32>,
};

@vertex
fn vs_main(input: VertexInput) -> VsOut {
  var out: VsOut;
  out.position = vec4<f32>(input.position.xyz, 1.0);
  out.captureDepth = input.position.w;
  out.flow = input.flow;
  return out;
}

// R height in meters (capture plane minus captureDepth), GB flow (x, z) in m/s, A covered.
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(u.a.x - in.captureDepth, in.flow, 1.0);
}
