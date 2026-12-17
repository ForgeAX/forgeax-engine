
__FX_TPL_0__

__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@vertex
fn vs_position_only(
  @location(0) pos: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> @invariant @builtin(position) vec4<f32> {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[obj_idx];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  return u_view.view_proj * wp;
}
