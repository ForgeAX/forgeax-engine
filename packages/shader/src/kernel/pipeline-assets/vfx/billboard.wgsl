
struct GpuParticle {
  pos_age: vec4<f32>,
  vel_life: vec4<f32>,
  color: vec4<f32>,
  size_flags: vec4<f32>,
};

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
@group(0) @binding(1) var<storage, read> particles: array<GpuParticle>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
  );
  let p = particles[iid];
  var out: VsOut;
  if (p.vel_life.w <= 0.0 || p.size_flags.x <= 0.0) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.uv = vec2<f32>(0.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  let c = corners[vid % 6u];
  let life_t = clamp(p.pos_age.w / max(p.vel_life.w, 1e-4), 0.0, 1.0);
  let size = p.size_flags.x * mix(1.0, max(p.size_flags.y, 0.0), life_t);
  let world_pos =
    p.pos_age.xyz +
    u_vfx.cam_right.xyz * (c.x * size) +
    u_vfx.cam_up.xyz * (c.y * size);
  out.pos = u_vfx.view_proj * vec4<f32>(world_pos, 1.0);
  out.uv = c * 0.5 + 0.5;
  let alpha_fade = select(1.0, 1.0 - life_t, p.size_flags.z > 0.5);
  let vfx_pre_exp = select(1.0, u_vfx.cam_right.w, u_vfx.cam_right.w > 0.0);
  out.color = vec4<f32>(p.color.rgb * vfx_pre_exp, p.color.a * alpha_fade);
  return out;
}
__FX_TPL_0__
