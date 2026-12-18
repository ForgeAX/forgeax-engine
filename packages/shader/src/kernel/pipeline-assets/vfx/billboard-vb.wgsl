
struct VfxRenderUniforms {
  view_proj: mat4x4<f32>,
  cam_right: vec4<f32>,
  cam_up: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vfx: VfxRenderUniforms;

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @location(0) pos_age: vec4<f32>,
  @location(1) vel_life: vec4<f32>,
  @location(2) color: vec4<f32>,
  @location(3) size_flags: vec4<f32>,
) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
  );
  var out: VsOut;
  if (vel_life.w <= 0.0 || size_flags.x <= 0.0) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.uv = vec2<f32>(0.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  let c = corners[vid % 6u];
  let life_t = clamp(pos_age.w / max(vel_life.w, 1e-4), 0.0, 1.0);
  let size = size_flags.x * mix(1.0, max(size_flags.y, 0.0), life_t);
  let world_pos =
    pos_age.xyz +
    u_vfx.cam_right.xyz * (c.x * size) +
    u_vfx.cam_up.xyz * (c.y * size);
  out.pos = u_vfx.view_proj * vec4<f32>(world_pos, 1.0);
  out.uv = c * 0.5 + 0.5;
  let alpha_fade = select(1.0, 1.0 - life_t, size_flags.z > 0.5);
  let vfx_pre_exp = select(1.0, u_vfx.cam_right.w, u_vfx.cam_right.w > 0.0);
  out.color = vec4<f32>(color.rgb * vfx_pre_exp, color.a * alpha_fade);
  return out;
}
__FX_TPL_0__
