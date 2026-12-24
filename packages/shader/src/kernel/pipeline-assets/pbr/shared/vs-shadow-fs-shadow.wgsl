struct ShadowViewUniform { view_proj: mat4x4<f32>, light_vp: mat4x4<f32>, caster_meta: vec4<f32>, };
struct MaterialUniform {
  albedo: vec4<f32>, pbr_params: vec4<f32>, emissive_occ: vec4<f32>, normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>, uv_xform1: vec4<f32>, physical0: vec4<f32>, physical1: vec4<f32>,
  physical2: vec4<f32>, physical3: vec4<f32>, clip_control: vec4<f32>, clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>, transmission1: vec4<f32>, subsurface: vec4<f32>,
};
struct SceneObjectGpu { world: mat4x4<f32>, params0: vec4<f32>, params1: vec4<f32>, };
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
__FX_TPL_4__@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;__FX_TPL_0__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
struct VsOut { @invariant @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>, };
@vertex
fn vs_shadow(@location(0) pos: vec3<f32>, @location(2) uv: vec2<f32>,__FX_TPL_1__ @builtin(instance_index) inst: u32) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];__FX_TPL_2__
  var clip = u_view.light_vp * (__FX_TPL_3__ * vec4<f32>(pos, 1.0));
  if (u_view.caster_meta.z > 0.5) { clip.z = min(clip.z, clip.w); }
  var o: VsOut; o.pos = clip; o.uv = uv; return o;
}
@fragment
fn fs_shadow(in: VsOut) {
  let mat_uv = vec2<f32>(
    u_mat.uv_xform0.x * in.uv.x + u_mat.uv_xform0.z * in.uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * in.uv.x + u_mat.uv_xform0.w * in.uv.y + u_mat.uv_xform1.y,
  );
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  var alpha = textureSample(t_albedo, s_albedo, sample_uv).a;
__FX_TPL_5__  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) { discard; }
}