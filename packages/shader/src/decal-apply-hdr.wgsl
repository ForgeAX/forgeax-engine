struct DecalApplyUniform {
  inv_view_proj: mat4x4<f32>,
  inv_view: mat4x4<f32>,
  cam_pos_has_light: vec4<f32>,
  light_dir_unused: vec4<f32>,
  light_col_int: vec4<f32>,
  ambient_col_int: vec4<f32>,
  light_meta: vec4<f32>, // x: isOrtho, y: unused, z: unused, w: gbufferNormalMode
};

struct DecalSurfaceOutput {
  @location(0) color: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}

@group(0) @binding(0) var<uniform> u_apply: DecalApplyUniform;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var t_decal_color: texture_2d<f32>;
@group(0) @binding(4) var t_decal_normal: texture_2d<f32>;
@group(0) @binding(5) var t_decal_roughness: texture_2d<f32>;
#ifdef DECAL_APPLY_GBUFFER
@group(0) @binding(6) var t_gbuf_normal: texture_2d<f32>;
@group(0) @binding(7) var t_gbuf_diffuse: texture_2d<f32>;
@group(0) @binding(8) var t_gbuf_mr: texture_2d<f32>;
#endif

const PI: f32 = 3.14159265359;

fn wp_at(px: vec2<i32>, dims: vec2<i32>, d: f32) -> vec3<f32> {
  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, d, 1.0);
  let p = u_apply.inv_view_proj * ndc;
  return p.xyz / max(abs(p.w), 1e-6);
}

fn reconstruct_n(px: vec2<i32>, dims: vec2<i32>, d: f32) -> vec3<f32> {
  let c = wp_at(px, dims, d);
  let r_px = clamp(px + vec2<i32>(1, 0), vec2<i32>(0), dims - vec2<i32>(1));
  let d_px = clamp(px + vec2<i32>(0, 1), vec2<i32>(0), dims - vec2<i32>(1));
  let r = wp_at(r_px, dims, textureLoad(t_depth, r_px, 0));
  let dn = wp_at(d_px, dims, textureLoad(t_depth, d_px, 0));
  let cr = cross(dn - c, r - c);
  let len = length(cr);
  return select(vec3<f32>(0.0, 0.0, 1.0), cr / len, len > 1e-6);
}

fn eval_decal_lit(
  albedo: vec3<f32>,
  n: vec3<f32>,
  v: vec3<f32>,
  to_light: vec3<f32>,
  metallic: f32,
  roughness: f32,
  ao: f32,
) -> vec3<f32> {
  var total = albedo * (1.0 - metallic) * u_apply.ambient_col_int.rgb * u_apply.ambient_col_int.w * ao;
  if (u_apply.cam_pos_has_light.w > 0.5) {
    let ndotl = max(dot(n, to_light), 0.0);
    if (ndotl > 0.0) {
      let ndotv = max(dot(n, v), 1e-4);
      let h = normalize(v + to_light);
      let ndoth = max(dot(n, h), 0.0);
      let vdoth = max(dot(v, h), 0.0);
      let f0 = mix(vec3<f32>(0.04), albedo, metallic);
      let alpha_r = roughness * roughness;
      let d_val = d_ggx(ndoth, alpha_r);
      let v_val = v_ggx_smith_correlated(ndotv, ndotl, alpha_r);
      let f_val = f_schlick(vdoth, f0, 1.0);
      let spec = d_val * v_val * f_val * pbr_multiscatter_comp(f0, roughness, ndotv);
      let kd = pbr_dielectric_kd(f0, 1.0, albedo, metallic, vdoth);
      let diff = kd * albedo / PI;
      total = total + (diff + spec) * u_apply.light_col_int.rgb * (u_apply.light_col_int.w * ndotl);
    }
  }
  return total;
}

@fragment
fn fs_main(in: VsOut) -> DecalSurfaceOutput {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return DecalSurfaceOutput(base_col);
  }

  let dec_c = textureLoad(t_decal_color, dp, 0);
  let dec_n = textureLoad(t_decal_normal, dp, 0);
  let dec_r = textureLoad(t_decal_roughness, dp, 0);
  if (dec_c.a == 0.0 && dec_n.a == 0.0 && dec_r.a == 0.0) {
    return DecalSurfaceOutput(base_col);
  }

  let wp = wp_at(dp, d_dims, depth);
  let v = normalize(u_apply.cam_pos_has_light.xyz - wp);
  let to_light = normalize(-u_apply.light_dir_unused.xyz);

#ifdef DECAL_APPLY_GBUFFER
  let g_dims = vec2<i32>(textureDimensions(t_gbuf_normal, 0));
  let gp = clamp(vec2<i32>(in.uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
  let raw_gn = textureLoad(t_gbuf_normal, gp, 0).xyz;
  let n_mode = u32(u_apply.light_meta.w + 0.5);
  var base_n = raw_gn;
  if (n_mode == 0u) {
    base_n = (u_apply.inv_view * vec4<f32>(raw_gn, 0.0)).xyz;
  } else if (n_mode == 1u) {
    base_n = (u_apply.inv_view * vec4<f32>(raw_gn * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  }
  let base_n_len = length(base_n);
  base_n = select(reconstruct_n(dp, d_dims, depth), base_n / base_n_len, base_n_len > 1e-4);
  let base_albedo = textureLoad(t_gbuf_diffuse, gp, 0).rgb;
  let mr = textureLoad(t_gbuf_mr, gp, 0);
  let base_metallic = clamp(mr.r, 0.0, 1.0);
  let base_roughness = clamp(mr.g, 0.04, 1.0);
  let base_ao = clamp(mr.b, 0.0, 1.0);
#else
  let base_n = reconstruct_n(dp, d_dims, depth);
  let base_metallic = 0.0;
  let base_roughness = 0.65;
  let base_ao = 1.0;
  let base_ndotl = max(dot(base_n, to_light), 0.0);
  var base_spec = vec3<f32>(0.0);
  var base_diff_factor = u_apply.ambient_col_int.rgb * u_apply.ambient_col_int.w;
  if (u_apply.cam_pos_has_light.w > 0.5 && base_ndotl > 0.0) {
    let base_ndotv = max(dot(base_n, v), 1e-4);
    let base_h = normalize(v + to_light);
    let base_ndoth = max(dot(base_n, base_h), 0.0);
    let base_vdoth = max(dot(v, base_h), 0.0);
    let base_f0 = vec3<f32>(0.04);
    let base_ar = base_roughness * base_roughness;
    let base_d = d_ggx(base_ndoth, base_ar);
    let base_v = v_ggx_smith_correlated(base_ndotv, base_ndotl, base_ar);
    let base_f = f_schlick(base_vdoth, base_f0, 1.0);
    let base_li = u_apply.light_col_int.rgb * (u_apply.light_col_int.w * base_ndotl);
    base_spec = base_d * base_v * base_f * pbr_multiscatter_comp(base_f0, base_roughness, base_ndotv) * base_li;
    let base_kd = pbr_dielectric_kd(base_f0, 1.0, vec3<f32>(0.0), 0.0, base_vdoth);
    base_diff_factor = base_diff_factor + base_kd * (base_li / PI);
  }
  let base_albedo = clamp((base_col.rgb - base_spec) / max(base_diff_factor, vec3<f32>(1e-4)), vec3<f32>(0.0), vec3<f32>(1.0));
#endif

  let final_albedo = dec_c.rgb + base_albedo * (1.0 - dec_c.a);
  let normal_sum = dec_n.xyz + base_n * (1.0 - dec_n.a);
  let final_n = select(base_n, normalize(normal_sum), dot(normal_sum, normal_sum) > 1e-6);
  let final_rough = clamp(dec_r.r + base_roughness * (1.0 - dec_r.a), 0.04, 1.0);

  let lit_base = eval_decal_lit(base_albedo, base_n, v, to_light, base_metallic, base_roughness, base_ao);
  let lit_final = eval_decal_lit(final_albedo, final_n, v, to_light, base_metallic, final_rough, base_ao);
  let out_rgb = max(base_col.rgb + (lit_final - lit_base), vec3<f32>(0.0));
  return DecalSurfaceOutput(vec4<f32>(out_rgb, base_col.a));
}
