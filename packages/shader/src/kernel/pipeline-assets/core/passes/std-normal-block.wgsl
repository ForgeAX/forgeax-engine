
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
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
__FX_TPL_24__
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
__FX_TPL_25__
  // UE 5.8.1 BasePassPixelShader.usf (GeometricSpecularAA) & forgeax_pbr::specular_aa:
  // specular AA uses geometric normal spread with half weight from @forgeax/engine-shader,
  // zeroed on flat-shaded faces where screen-space derivatives across triangles are discontinuous.
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.045), normal_spread), 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  if ((u_view.view_flags.x & 1024u) != 0u) {
    // UE Default Lit GBuffer A-D quantization (10-bit normal + 8-bit base/roughness/metallic/AO).
    let qn_u = round(clamp(n * 0.5 + vec3<f32>(0.5), vec3<f32>(0.0), vec3<f32>(1.0)) * 1023.0);
    n = normalize(qn_u * (2.0 / 1023.0) - vec3<f32>(1.0));
    base = round(clamp(base, vec3<f32>(0.0), vec3<f32>(1.0)) * 255.0) * (1.0 / 255.0);
    roughness = max(round(roughness * 255.0) * (1.0 / 255.0), 0.045);
    metallic = round(metallic * 255.0) * (1.0 / 255.0);
    ao = round(ao * 255.0) * (1.0 / 255.0);
  }
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;__FX_TPL_21____FX_TPL_22__
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;__FX_TPL_23__