
struct FullscreenOutput {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vs_ray_diffuse(@builtin(vertex_index) index: u32) -> FullscreenOutput {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  var out: FullscreenOutput;
  out.position = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
  return out;
}

@group(0) @binding(0) var<uniform> u_baked: BakedViewUniform;
@group(0) @binding(1) var<storage, read> irradianceOut: array<vec4<f32>>;
@group(0) @binding(2) var gbufferDepth: texture_depth_2d;

@fragment
fn fs_ray_diffuse_reconstructed_replace(in: FullscreenOutput) -> @location(0) vec4<f32> {
  let extent = textureDimensions(gbufferDepth);
  if (arrayLength(&irradianceOut) != extent.x * extent.y) { return vec4<f32>(0.0); }
  let pixel = vec2<u32>(in.position.xy);
  if (pixel.x >= extent.x || pixel.y >= extent.y) { return vec4<f32>(0.0); }
  let d = irradianceOut[pixel.y * extent.x + pixel.x];
  if (d.w != 1.0 || !all(d.xyz >= vec3<f32>(0.0)) || !all(d.xyz < vec3<f32>(1e30))) {
    return vec4<f32>(0.0);
  }
  let depth = textureLoad(gbufferDepth, vec2<i32>(pixel), 0);
#ifdef BAKED_FIELD_GBUFFER_PACKED_COMPACT
  let gbA = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).r;
  let gbB = textureLoad(gbufferSpecularPacked, vec2<i32>(pixel), 0).r;
  if (!(depth > 0.0 && depth <= 1.0) || gbA == 0u || !compactGBufferLit(gbB)) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let n = decodeStandardGBufferNormal(vec2<u32>(gbA, 0u)).xyz;
  let b = unpack4x8unorm(gbB);
  let c = unpack4x8unorm(textureLoad(gbufferAlbedoPacked, vec2<i32>(pixel), 0).r);
  let base = decodeCompactBaseColor(c.rgb);
  let metallic = saturate(b.r);
  let roughness = clamp(b.b, 0.04, 1.0);
  let ao = saturate(c.a);
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);
  let f0_dielectric = vec3<f32>(b.g * 0.08);
  let dielectric_f90 = saturate(f0_dielectric.g * 50.0);
#elif BAKED_FIELD_GBUFFER_PACKED_FULL
  let packedN = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).rg;
  if (!(depth > 0.0 && depth <= 1.0) || !standardGBufferValid(packedN)) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let nr = decodeStandardGBufferNormal(packedN);
  let n = nr.xyz;
  let roughness = clamp(nr.w, 0.04, 1.0);
  let ao = saturate(standardGBufferOcclusion(packedN));
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);

  let albedo_metallic = decodeStandardReflectance(textureLoad(gbufferAlbedoPacked, vec2<i32>(pixel), 0).r);
  let base = albedo_metallic.rgb;
  let metallic = saturate(albedo_metallic.a);
  let refl = decodeStandardGBufferReflectance(albedo_metallic, textureLoad(gbufferSpecularPacked, vec2<i32>(pixel), 0).r, packedN);
  let f0_dielectric = refl.dielectricSpecular.rgb;
  let dielectric_f90 = refl.dielectricSpecular.a;
#else
  let rawN = textureLoad(gbufferNormal, vec2<i32>(pixel), 0);
  if (!(depth > 0.0 && depth <= 1.0) || rawN.w < 0.5) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let normalMode = u32(max(u_baked.cam_pos_normal_mode.w, 0.0) + 0.5);
  let n = decodeKernelGBufferNormal(rawN.xyz, normalMode, u_baked.inv_view);
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);

  let base = textureLoad(gbufferDiffuse, vec2<i32>(pixel), 0).rgb;
  let mr = textureLoad(gbufferMetalRough, vec2<i32>(pixel), 0);
  let metallic = saturate(mr.r);
  let roughness = clamp(mr.g, 0.04, 1.0);
  let ao = saturate(mr.b);
  let f0_scalar = mr.a * 0.16;
  let spec_i = textureLoad(gbufferRoughness, vec2<i32>(pixel), 0).a;
  let f0_dielectric = vec3<f32>(f0_scalar);
  let dielectric_f90 = saturate(spec_i);
#endif
  let kd = eval_dielectric_diffuse_kd(f0_dielectric, dielectric_f90, roughness, metallic, ndotv);

  let hemi_dir = u_baked.hemi_dir_pad.xyz;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_baked.ground_color_env.rgb, u_baked.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let sky_i = max(u_baked.sky_color_intensity.w, 0.0);
  var baseline_irr = hemi * sky_i;
  if (u_baked.ground_color_env.w > 0.5 && u_baked.env_sky_sh[6].w > 0.5) {
    let sh_lin = vec4<f32>(n, 1.0);
    let sh_quad = n.xyzz * n.yzzx;
    let sh_diff = n.x * n.x - n.y * n.y;
    let sh_a = vec3<f32>(
      dot(u_baked.env_sky_sh[0], sh_lin),
      dot(u_baked.env_sky_sh[1], sh_lin),
      dot(u_baked.env_sky_sh[2], sh_lin),
    );
    let sh_b = vec3<f32>(
      dot(u_baked.env_sky_sh[3], sh_quad),
      dot(u_baked.env_sky_sh[4], sh_quad),
      dot(u_baked.env_sky_sh[5], sh_quad),
    );
    baseline_irr += max(sh_a + sh_b + u_baked.env_sky_sh[6].xyz * sh_diff, vec3<f32>(0.0));
  }

  let exposure = max(u_baked.hemi_dir_pad.w, 0.0);
  let delta = (d.xyz - baseline_irr) * base * kd * ao * exposure;
  return vec4<f32>(delta, 0.0);
}
