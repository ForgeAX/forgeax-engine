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
  let metallic = clamp(mr.r, 0.0, 1.0);
  let roughness = clamp(mr.g, 0.04, 1.0);
  let ao = clamp(mr.b, 0.0, 1.0);
  let f0_scalar = mr.a * 0.16;
  let spec_i = textureLoad(gbufferRoughness, vec2<i32>(pixel), 0).a;
  let f0_dielectric = vec3<f32>(f0_scalar);
  let dielectric_f90 = clamp(spec_i, 0.0, 1.0);