  let packedN = textureLoad(gbufferNormalPacked, vec2<i32>(pixel), 0).rg;
  if (!(depth > 0.0 && depth <= 1.0) || !standardGBufferValid(packedN)) { return vec4<f32>(0.0); }
  let position = receiverWorldPosition(pixel, depth, extent, u_baked.inv_view_proj);
  let nr = decodeStandardGBufferNormal(packedN);
  let n = nr.xyz;
  let roughness = clamp(nr.w, 0.04, 1.0);
  let ao = clamp(standardGBufferOcclusion(packedN), 0.0, 1.0);
  let toView = u_baked.cam_pos_normal_mode.xyz - position;
  let vLen2 = dot(toView, toView);
  if (!(vLen2 > 0.0)) { return vec4<f32>(0.0); }
  let v = toView * inverseSqrt(vLen2);
  let ndotv = max(dot(n, v), 0.0);

  let albedo_metallic = decodeStandardReflectance(textureLoad(gbufferAlbedoPacked, vec2<i32>(pixel), 0).r);
  let base = albedo_metallic.rgb;
  let metallic = clamp(albedo_metallic.a, 0.0, 1.0);
  let refl = decodeStandardGBufferReflectance(albedo_metallic, textureLoad(gbufferSpecularPacked, vec2<i32>(pixel), 0).r, packedN);
  let f0_dielectric = refl.dielectricSpecular.rgb;
  let dielectric_f90 = refl.dielectricSpecular.a;