
struct FallbackDepthInstancePage {
  worlds: array<mat4x4<f32>, 128>,
};
@group(0) @binding(1) var<uniform> u_instances: FallbackDepthInstancePage;