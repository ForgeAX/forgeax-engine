  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.04), normal_spread), 0.04, 1.0);
  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b);
  let specular_intensity = u_mat.physical2.z;
  var ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
