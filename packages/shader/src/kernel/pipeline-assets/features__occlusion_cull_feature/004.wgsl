
struct Stats { ran: vec4<f32> };
struct Aabb { lo: vec4<f32>, hi: vec4<f32> };
struct Bounds { header: vec4<u32>, rows: array<Aabb> };
struct DrawArgs {
  index_count: u32,
  instance_count: atomic<u32>,
  first_index: u32,
  base_vertex: u32,
  first_instance: u32,
};
@group(0) @binding(0) var<uniform> u: Stats;
@group(0) @binding(1) var<storage, read> s_bounds: Bounds;
@group(0) @binding(2) var<storage, read_write> s_first: array<DrawArgs>;
@group(0) @binding(3) var<storage, read_write> s_retest: array<DrawArgs>;
@group(0) @binding(4) var t_stats: texture_storage_2d<r32float, write>;
@compute @workgroup_size(1)
fn cs_main() {
  let counter = s_bounds.header.w;
  var rejected = 0u;
  var culled = 0u;
  if (u.ran.x > 0.5 && counter != 0xffffffffu) {
    rejected = atomicLoad(&s_first[counter].instance_count);
    culled = atomicLoad(&s_retest[counter].instance_count);
  }
  textureStore(t_stats, vec2<i32>(0, 0), vec4<f32>(f32(s_bounds.header.y), 0.0, 0.0, 1.0));
  textureStore(t_stats, vec2<i32>(1, 0), vec4<f32>(f32(rejected), 0.0, 0.0, 1.0));
  textureStore(t_stats, vec2<i32>(2, 0), vec4<f32>(f32(culled), 0.0, 0.0, 1.0));
  textureStore(t_stats, vec2<i32>(3, 0), vec4<f32>(u.ran.x, 0.0, 0.0, 1.0));
}
