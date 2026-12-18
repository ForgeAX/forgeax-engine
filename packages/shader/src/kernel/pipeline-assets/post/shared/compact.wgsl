  let gbA = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).r;
  let gbB = textureLoad(gbufferSpecularPacked, vec2<i32>(pixel), 0).r;
  if (!(depth > 0.0 && depth <= 1.0) || gbA == 0u || !compactGBufferLit(gbB)) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let n = decodeStandardGBufferNormal(vec2<u32>(gbA, 0u)).xyz;
  let b = unpack4x8unorm(gbB);
  let c = unpack4x8unorm(textureLoad(gbufferAlbedoPacked, vec2<i32>(pixel), 0).r);
  let base = decodeCompactBaseColor(c.rgb);
  let metallic = clamp(b.r, 0.0, 1.0);
  let roughness = clamp(b.b, 0.04, 1.0);
  let ao = clamp(c.a, 0.0, 1.0);
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);
  let f0_dielectric = vec3<f32>(b.g * 0.08);
  let dielectric_f90 = clamp(f0_dielectric.g * 50.0, 0.0, 1.0);