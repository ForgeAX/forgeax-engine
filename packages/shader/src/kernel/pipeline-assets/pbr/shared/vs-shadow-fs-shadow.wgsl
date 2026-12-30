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
#ifdef KERNEL_UNBIASED_ALPHA_MAP
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;
#endif
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
struct VsOut { @invariant @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>, };
@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
#ifdef KERNEL_SKINNED
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,
#endif
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
#ifdef KERNEL_SKINNED
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      var blended_aff = blended;
      blended_aff[0].w = 0.0; blended_aff[1].w = 0.0; blended_aff[2].w = 0.0; blended_aff[3].w = 1.0;
      skin_mat = obj.world * blended_aff;
    } else {
      let tr = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - tr * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - tr * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - tr * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + tr * (1.0 - blended[3].w), 1.0));
    }
  }
  var clip = u_view.light_vp * (skin_mat * vec4<f32>(pos, 1.0));
#else
  var clip = u_view.light_vp * (obj.world * vec4<f32>(pos, 1.0));
#endif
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
#ifdef KERNEL_UNBIASED_ALPHA_MAP
  if ((mat_flags & 32768u) != 0u) {
    alpha *= textureSample(t_occlusion, s_albedo, sample_uv).r;
  }
#endif
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) { discard; }
}