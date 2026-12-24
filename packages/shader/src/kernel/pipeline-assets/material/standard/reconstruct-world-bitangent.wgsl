__FX_TPL_0__
fn kernel_reconstruct_world_bitangent(world_n: vec3<f32>, world_t: vec4<f32>) -> vec3<f32> {
  return cross(world_n, world_t.xyz) * world_t.w;
}