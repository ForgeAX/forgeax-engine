
const PI: f32 = 3.141592654;

__FX_TPL_0__
__FX_TPL_1__
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;__FX_TPL_2__
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_3____FX_TPL_4__

__FX_TPL_5____FX_TPL_6____FX_TPL_7____FX_TPL_8__
__FX_TPL_9__

__FX_TPL_10__
__FX_TPL_11__

__FX_TPL_12__
__FX_TPL_13__

__FX_TPL_14__

__FX_TPL_15__

__FX_TPL_16__

__FX_TPL_17__

__FX_TPL_18__

__FX_TPL_19__

@fragment
fn __FX_TPL_20__(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
__FX_TPL_26__
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
__FX_TPL_24__
__FX_SCENE_BASE__
__FX_TPL_27__
  var n = geom_n;
__FX_TPL_25__
  // UE 5.8.1 BasePassPixelShader.usf (GeometricSpecularAA) & forgeax_pbr::specular_aa:
  // specular AA uses geometric normal spread with half weight from @forgeax/engine-shader,
  // zeroed on flat-shaded faces where screen-space derivatives across triangles are discontinuous.
  let normal_spread = __FX_TPL_28__;
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.045), normal_spread), 0.045, 1.0);
  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b);
__FX_STANDARD_SPECULAR__
  var ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);
__FX_FORWARD_QUANTIZE__
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;__FX_TPL_21____FX_TPL_22__
__FX_OUTPUT_FLAGS____FX_TPL_23__