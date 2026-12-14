
struct SkinUniformTask {
  joints: array<mat4x4<f32>, 255>,
  state: vec4<u32>,
};
@group(0) @binding(1) var<uniform> u_skin: SkinUniformTask;

fn fb_depth_load_bone(idx: u32) -> mat4x4<f32> {
  return u_skin.joints[min(idx, 254u)];
}