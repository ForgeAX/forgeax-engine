
__FX_TPL_0__
__FX_TPL_1__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_2__
__FX_TPL_3__

@fragment
fn fs_temporal(in: VsOut) -> @location(0) vec4<f32> {
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  let view_pos = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  let view_depth = max(-view_pos.z, 0.0);
  return vec4<f32>(0.0, 0.0, log2(1.0 + view_depth), 0.0);
}
