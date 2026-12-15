struct DrawArgs {
  index_count: u32,
  instance_count: atomic<u32>,
  first_index: u32,
  base_vertex: u32,
  first_instance: u32,
};
@group(0) @binding(5) var<storage, read_write> s_args: array<DrawArgs>;
@group(0) @binding(6) var<storage, read> s_slot_draw: array<u32>;
@group(0) @binding(7) var<storage, read_write> s_visible: array<u32>;