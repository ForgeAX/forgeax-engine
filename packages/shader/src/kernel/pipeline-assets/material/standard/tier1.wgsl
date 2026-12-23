
const PI: f32 = 3.1415927;

__FX_TPL_0__
__FX_TPL_1__
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
__FX_TPL_2__
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;__FX_TPL_3__
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_4__
__FX_TPL_5__
__FX_TPL_6__
__FX_TPL_7__
__FX_TPL_8__
__FX_TPL_9__
__FX_TPL_10__
__FX_TPL_11__
__FX_TPL_12__
__FX_TPL_13__
__FX_TPL_14__
__FX_TPL_15__

@fragment
fn __FX_TPL_16__(in: VsOut, @builtin(front_facing) is_front: bool) -> DeferredGBufferOut {
__FX_TPL_17__
__FX_TPL_18__
__FX_TPL_19__
  let skip_fog = (mat_flags & 64u) != 0u;
  let skip_inline_fog = skip_fog || ((u_view.view_flags.x & __FX_TPL_20__u) != 0u);
  let ior = u_mat.physical0.w;
  let ior_r = (ior - 1.0) / (ior + 1.0);
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * specular_color, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);__FX_TPL_21__
  let spec_f90 = saturate(specular_intensity);
  let _unused_tier1 = __FX_TPL_22__;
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
  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive_hdr), alpha);
__FX_TPL_23__
  return out;
}
