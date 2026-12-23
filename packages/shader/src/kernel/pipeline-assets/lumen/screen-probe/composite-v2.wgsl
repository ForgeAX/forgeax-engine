// UE 5.9.0 DiffuseIndirectComposite.usf:
// - Evaluates diffuse indirect + rough/mirror specular indirect with Karis/Lazarov DFG + multi-scatter.
// - Honors UE 5.9.0 shading models: DefaultLit, TwoSidedFoliage (LumenFoliageOcclusionStrength=0.7
//   + 1/PI subsurface transmission), Subsurface/PreintegratedSkin (+SubsurfaceColor), and
//   Deferred Burley SubsurfaceProfile (`fs_main_sss`: routes albedo-free diffuse indirect into
//   `@location(1)` `deferredSubsurfaceDiffuse` before `kernel.subsurface-scatter`, keeping specular sharp).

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
@group(0) @binding(9) var t_shading_aux: texture_2d<f32>;

const LUMEN_SHADING_SUBSURFACE: u32 = 2u;
const LUMEN_SHADING_PREINTEGRATED_SKIN: u32 = 3u;
const LUMEN_SHADING_CLEAR_COAT: u32 = 4u;
const LUMEN_SHADING_SUBSURFACE_PROFILE: u32 = 5u;
const LUMEN_SHADING_TWO_SIDED_FOLIAGE: u32 = 6u;
// UE 5.9.0 `LumenScreenSpaceBentNormal.cpp:51-53`: `LumenFoliageOcclusionStrength = 0.7`.
const LUMEN_FOLIAGE_OCCLUSION_STRENGTH: f32 = 0.7;

// Karis/Lazarov analytic GGX split-sum DFG LUT matching StandardKernelRenderer & Direct-RHI.
fn lumen_env_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  let c0 = vec4<f32>(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let r = saturate(roughness) * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * ndotv)) * r.x + r.y;
  return max(vec2<f32>(-1.04, 1.04) * a004 + r.zw, vec2<f32>(0.0));
}

struct CompositeEval {
  color: vec4<f32>,
  sss_diffuse: vec4<f32>,
};

fn lumen_eval_composite(in: VsOut, separate_sss: bool) -> CompositeEval {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let refl_on = u_lumen.refl_params.z > 0.5;
  if (mode_code == 0u && !refl_on) {
    return CompositeEval(base_col, vec4<f32>(0.0));
  }

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return CompositeEval(base_col, vec4<f32>(0.0));
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n4 = textureLoad(t_normal, np, 0);
  let raw_n = raw_n4.xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    return CompositeEval(base_col, vec4<f32>(0.0));
  }
  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let wp = lumen_reconstruct_world(in.uv, depth, u_lumen.inv_view_proj);
  let view_dir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);
  let shading_model = u32(max(raw_n4.w, 0.0) + 0.5);

  let diff_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
  let diff_p = clamp(vec2<i32>(in.uv * vec2<f32>(diff_dims)), vec2<i32>(0), diff_dims - vec2<i32>(1));
  let albedo = textureLoad(t_diffuse, diff_p, 0).rgb;

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(in.uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let mr = textureLoad(t_metal_rough, mrp, 0);
  let metallic = saturate(mr.r);
  let roughness = clamp(mr.g, 0.04, 1.0);
  let mat_ao = saturate(mr.b);
  let aux_dims = vec2<i32>(textureDimensions(t_shading_aux, 0));
  let has_aux = aux_dims.x > 1 || aux_dims.y > 1;
  let aux_p = clamp(vec2<i32>(in.uv * vec2<f32>(aux_dims)), vec2<i32>(0), aux_dims - vec2<i32>(1));
  let aux = select(vec4<f32>(0.0), textureLoad(t_shading_aux, aux_p, 0), has_aux);
  let sss_color = aux.rgb * aux.rgb;
  let sss_opacity = aux.a;

  // Forward GBuffer writes alpha=1.0 into gbufMetalRough.a; only Deferred unpack (signaled by
  // has_aux) encodes dielectric F0 / 0.16 into mr.a.
  let diel_f0 = select(0.04, mr.a * 0.16, has_aux && mr.a > 1e-4);

  let gi_dims = vec2<i32>(textureDimensions(t_gi, 0));
  let gi_p = clamp(vec2<i32>(in.uv * vec2<f32>(gi_dims)), vec2<i32>(0), gi_dims - vec2<i32>(1));
  let gi_val = textureLoad(t_gi, gi_p, 0);

  let is_clearcoat = shading_model == LUMEN_SHADING_CLEAR_COAT && aux.x > 0.001;
  let cc_factor = select(0.0, saturate(aux.x), is_clearcoat);
  let cc_rough = clamp(aux.y, 0.04, 1.0);
  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let trace_rough = select(roughness, cc_rough, is_clearcoat);
  let refl_alpha = saturate((max_rough - trace_rough) / 0.12);

  var out_rgb = base_col.rgb;
  var out_sss_diff = vec3<f32>(0.0);
  let raw_short_ao = clamp(gi_val.a, 0.05, 1.0);
  let is_foliage_or_sss =
    shading_model == LUMEN_SHADING_TWO_SIDED_FOLIAGE || shading_model == LUMEN_SHADING_SUBSURFACE;
  let short_ao = select(
    raw_short_ao,
    mix(1.0, raw_short_ao, LUMEN_FOLIAGE_OCCLUSION_STRENGTH),
    is_foliage_or_sss,
  );
  let combined_ao = mat_ao * short_ao;
  let diff_ao_mb = lumen_ao_multi_bounce(albedo, short_ao) * lumen_ao_multi_bounce(albedo, mat_ao);
  let f0 = mix(vec3<f32>(diel_f0), albedo, metallic);
  let ndv = max(dot(wn, view_dir), 0.0);
  let dfg = lumen_env_dfg(roughness, ndv);
  let brdf_spec = f0 * dfg.x + vec3<f32>(dfg.y);
  let ems = saturate(1.0 - dfg.x - dfg.y);
  let f_avg = f0 + (vec3<f32>(1.0) - f0) * (1.0 / 21.0);
  let brdf_multi = brdf_spec * f_avg * ems / max(vec3<f32>(1.0) - ems * f_avg, vec3<f32>(1e-5));
  let cc_dfg = select(vec2<f32>(0.0), lumen_env_dfg(cc_rough, ndv), is_clearcoat);
  let cc_f_env = select(0.0, (0.04 * cc_dfg.x + cc_dfg.y) * cc_factor, is_clearcoat);
  let cc_base_atten = 1.0 - cc_f_env;

  if (mode_code > 0u) {
    let kd = max(vec3<f32>(1.0) - brdf_spec - brdf_multi, vec3<f32>(0.0)) * (1.0 - metallic);
    let gi_irr = gi_val.rgb * kd * u_lumen.gi_params.x * diff_ao_mb * cc_base_atten;
    let route_to_sss = separate_sss && shading_model == LUMEN_SHADING_SUBSURFACE_PROFILE;
    if (route_to_sss) {
      // Deferred Burley SSS: store albedo-free indirect diffuse irradiance into deferredSubsurfaceDiffuse
      // (matching Deferred lighting pass); kernel.subsurface-scatter diffuses and multiplies albedo.
      out_sss_diff = gi_irr;
    } else {
      var diff_col = albedo;
      if (shading_model == LUMEN_SHADING_TWO_SIDED_FOLIAGE) {
        // UE 5.9.0 DiffuseIndirectComposite.usf:608-613: keep full DiffuseColor and add SubsurfaceColor / PI.
        diff_col = albedo + sss_color * (sss_opacity * (1.0 / PI));
      } else if (
        shading_model == LUMEN_SHADING_SUBSURFACE ||
        shading_model == LUMEN_SHADING_PREINTEGRATED_SKIN
      ) {
        // UE 5.9.0 DiffuseIndirectComposite.usf:616-620: add subsurface color to diffuse.
        diff_col = albedo + sss_color * sss_opacity;
      }
      out_rgb += gi_irr * diff_col;
    }
  }
  if (refl_on && mode_code > 0u) {
    let rough_spec_val = textureLoad(t_rough_spec, gi_p, 0).rgb;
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
    if (is_clearcoat) {
      // UE 5.9.0 ClearCoatCommon.ush:60-75 ClearCoatLayerCombine + DiffuseIndirectComposite.usf:261-264:
      // Bottom layer consumes rough specular attenuated by (1 - F_cc); top layer consumes traced reflections weighted by F_cc.
      let cc_spec_ao = saturate(pow(max(ndv + combined_ao, 0.0), cc_rough * cc_rough) - 1.0 + combined_ao);
      let top_rad = mix(rough_spec_val, refl_rgb, refl_alpha);
      let bottom_spec = f0 * dfg.x + vec3<f32>(dfg.y * saturate(50.0 * f0.g) * (1.0 - cc_factor));
      let bottom_lobe = rough_spec_rad * bottom_spec * spec_ao + gi_rad * brdf_multi * combined_ao;
      let top_lobe = top_rad * (cc_f_env * cc_spec_ao);
      out_rgb += (bottom_lobe * cc_base_atten + top_lobe) * u_lumen.refl_params.x;
    } else {
      let spec_rad = mix(rough_spec_rad, refl_rgb, refl_alpha);
      out_rgb += (spec_rad * brdf_spec * spec_ao + gi_rad * brdf_multi * combined_ao) * u_lumen.refl_params.x;
    }
  }
  return CompositeEval(vec4<f32>(out_rgb, base_col.a), vec4<f32>(out_sss_diff, 0.0));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return lumen_eval_composite(in, false).color;
}

struct CompositeSssOut {
  @location(0) color: vec4<f32>,
  @location(1) sss_diffuse: vec4<f32>,
};

@fragment
fn fs_main_sss(in: VsOut) -> CompositeSssOut {
  let ev = lumen_eval_composite(in, true);
  return CompositeSssOut(ev.color, ev.sss_diffuse);
}
