
const PI: f32 = 3.1415927;

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
#ifdef STD_SKINNED
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;
#endif
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@fragment
fn STD_FS_ENTRY(in: VsOut, @builtin(front_facing) is_front: bool) -> DeferredGBufferOut {
STD_FS_GEOM_HEADER_STMT
STD_FS_MATERIAL_SAMPLE_STMT
STD_FS_CLIP_ALPHA_STMT
  let skip_fog = (mat_flags & 64u) != 0u;
  let skip_inline_fog = skip_fog || ((u_view.view_flags.x & STD_VIEW_FLAG_EXTERNAL_OPAQUE_FOG) != 0u);
  let ior = u_mat.physical0.w;
  let ior_r = (ior - 1.0) / (ior + 1.0);
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * specular_color, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
#ifdef STD_HAS_IRIDESCENCE
  if (irid_strength > 0.0) { let _ir_to_cam = u_view.camera_pos_exposure.xyz - in.world_pos; let _ir_v = _ir_to_cam / max(length(_ir_to_cam), 1e-5); let _ir_ndotv = max(dot(n, _ir_v), 0.001); f0_dielectric = evaluateIridescenceIblF0(f0_dielectric, saturate(specular_intensity), irid_strength, irid_ior, irid_thickness_nm, _ir_ndotv); }
#endif
  let spec_f90 = saturate(specular_intensity);
#ifdef STD_TIER1
  let _unused_tier1 = true;
#else
  let _unused_tier1 = false;
#endif
  let _cc_em_factor = saturate(u_mat.physical0.x);
  var _cc_em_out = emissive;
  if (_cc_em_factor > 0.0) {
    let _cc_to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
    let _cc_v = _cc_to_cam / max(length(_cc_to_cam), 1e-5);
    let _cc_ndv = max(dot(n, _cc_v), 0.001);
    let _cc_f = 0.04 + 0.96 * pow(saturate(1.0 - _cc_ndv), 5.0);
    _cc_em_out = _cc_em_out * (1.0 - _cc_em_factor * _cc_f);
  }
  let emissive_raw = (_cc_em_out + base * light_map_rgb * light_map_intensity) * u_view.camera_pos_exposure.w;
  let emissive_hdr = select(apply_view_fog(emissive_raw, in.world_pos, false), emissive_raw, skip_inline_fog);
  var out: DeferredGBufferOut;
  // Single-sampled deferred G-buffer surfaces are opaque after coverage discard unless
  // explicitly marked transparent (1u) or no-blending (2048u).
  let _gbuf_alpha = select(1.0, alpha, (mat_flags & (1u | 2048u)) != 0u);
  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive_hdr), _gbuf_alpha);
STD_GBUFFER_PACK_STMT
  return out;
}
