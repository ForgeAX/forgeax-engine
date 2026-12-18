
__FX_TPL_0__
__FX_TPL_1__
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  let d = clamp(in.pos.z, 0.0, 1.0);
  return vec4<f32>(d, d, d, 1.0);
}
