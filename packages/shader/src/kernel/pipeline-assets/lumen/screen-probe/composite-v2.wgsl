
__FX_TPL_0__
__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_diffuse: texture_2d<f32>;
@group(0) @binding(5) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(6) var t_gi: texture_2d<f32>;
@group(0) @binding(7) var t_refl: texture_2d<f32>;
@group(0) @binding(8) var t_rough_spec: texture_2d<f32>;

// Karis/Lazarov analytic GGX split-sum DFG LUT matching StandardKernelRenderer & Direct-RHI.
fn lumen_env_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  let c0 = vec4<f32>(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let r = saturate(roughness) * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * ndotv)) * r.x + r.y;
  return max(vec2<f32>(-1.04, 1.04) * a004 + r.zw, vec2<f32>(0.0));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let refl_on = u_lumen.refl_params.z > 0.5;
  if (mode_code == 0u && !refl_on) {
    return base_col;
  }

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return base_col;
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    return base_col;
  }
  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let wp = lumen_reconstruct_world(in.uv, depth, u_lumen.inv_view_proj);
  let view_dir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);

  let diff_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
  let diff_p = clamp(vec2<i32>(in.uv * vec2<f32>(diff_dims)), vec2<i32>(0), diff_dims - vec2<i32>(1));
  let albedo = textureLoad(t_diffuse, diff_p, 0).rgb;

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(in.uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let mr = textureLoad(t_metal_rough, mrp, 0);
  let metallic = saturate(mr.r);
  let roughness = clamp(mr.g, 0.04, 1.0);
  let mat_ao = saturate(mr.b);

  let gi_dims = vec2<i32>(textureDimensions(t_gi, 0));
  let gi_p = clamp(vec2<i32>(in.uv * vec2<f32>(gi_dims)), vec2<i32>(0), gi_dims - vec2<i32>(1));
  let gi_val = textureLoad(t_gi, gi_p, 0);

  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let refl_alpha = saturate((max_rough - roughness) / 0.12);

  var out_rgb = base_col.rgb;
  let short_ao = clamp(gi_val.a, 0.05, 1.0);
  let combined_ao = mat_ao * short_ao;
  let diff_ao_mb = lumen_ao_multi_bounce(albedo, short_ao) * lumen_ao_multi_bounce(albedo, mat_ao);
  let f0 = mix(vec3<f32>(0.04), albedo, metallic);
  let ndv = max(dot(wn, view_dir), 0.0);
  let dfg = lumen_env_dfg(roughness, ndv);
  let brdf_spec = f0 * dfg.x + vec3<f32>(dfg.y);
  let ems = saturate(1.0 - dfg.x - dfg.y);
  let f_avg = f0 + (vec3<f32>(1.0) - f0) * (1.0 / 21.0);
  let brdf_multi = brdf_spec * f_avg * ems / max(vec3<f32>(1.0) - ems * f_avg, vec3<f32>(1e-5));
  if (mode_code > 0u) {
    let kd = max(vec3<f32>(1.0) - brdf_spec - brdf_multi, vec3<f32>(0.0)) * (1.0 - metallic);
    let diffuse_indirect = gi_val.rgb * albedo * kd * u_lumen.gi_params.x * diff_ao_mb;
    out_rgb += diffuse_indirect;
  }
  if (refl_on && mode_code > 0u) {
    let rough_spec_val = textureLoad(t_rough_spec, gi_p, 0).rgb;
    // Full-res resolved & denoised reflections: single direct texel load (no half-res bilateral upsample).
    var refl_rgb = rough_spec_val;
    if (refl_alpha > 0.001) {
      let refl_dims = vec2<i32>(textureDimensions(t_refl, 0));
      let rp = clamp(vec2<i32>(in.uv * vec2<f32>(refl_dims)), vec2<i32>(0), refl_dims - vec2<i32>(1));
      let refl_tap = textureLoad(t_refl, rp, 0);
      if (refl_tap.a >= 0.0) {
        refl_rgb = refl_tap.rgb;
      }
    }
    let spec_ao = saturate(pow(max(ndv + combined_ao, 0.0), roughness * roughness) - 1.0 + combined_ao);
    let gi_rad = gi_val.rgb * u_lumen.gi_params.x;
    // UE 5.9 DiffuseIndirectComposite: rough specular stays decoupled from giIntensity and is
    // scaled only by reflectionsIntensity (u_lumen.refl_params.x) across the full roughness range.
    let rough_spec_rad = mix(rough_spec_val, gi_val.rgb, smoothstep(0.75, 0.90, roughness));
    let spec_rad = mix(rough_spec_rad, refl_rgb, refl_alpha);
    out_rgb += (spec_rad * brdf_spec * spec_ao + gi_rad * brdf_multi * combined_ao) * u_lumen.refl_params.x;
  }
  return vec4<f32>(out_rgb, base_col.a);
}
