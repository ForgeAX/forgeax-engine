
__FX_TPL_0__
__FX_TPL_1__
__FX_TPL_2__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
@group(3) @binding(1) var<storage, read> s_prev_objects: array<PrevObjectTemporalGpu>;
@group(3) @binding(2) var<uniform> u_temporal_view: TemporalViewUniform;

__FX_TPL_3__
__FX_TPL_4__
__FX_TPL_5__

@fragment
fn fs_temporal(in: VsOut) -> @location(0) vec4<f32> {
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  let curr_clip_f = u_temporal_view.curr_vp * vec4<f32>(in.world_pos, 1.0);
  return packSceneTemporalV1WithValidity(
    curr_clip_f,
    curr_clip_f - in.clip_delta,
    u_temporal_view.temporal_projection,
    f32(in.temporal_flags & 1u),
    (in.temporal_flags & 2u) == 0u,
  );
}
