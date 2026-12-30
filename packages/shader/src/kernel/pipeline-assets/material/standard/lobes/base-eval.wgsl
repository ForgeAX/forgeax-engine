  let _surf_data = evaluate_surface(_surf_in);
  base = _surf_data.baseColor;
  n = safeNormalizeNormal(_surf_data.normalWS);
  metallic = saturate(_surf_data.metallic);
  authored_roughness = saturate(_surf_data.roughness);
#ifdef STD_COMPUTE_MODE
  roughness = clamp(specularAntiAliasedRoughness(max(authored_roughness, 0.045), normal_spread), 0.045, 1.0);
#else
  roughness = clamp(specularAntiAliasedRoughness(max(authored_roughness, 0.045), shadingNormalSpread(n)), 0.045, 1.0);
#endif
  emissive = _surf_data.emissive;
  ao = saturate(_surf_data.occlusion);
  alpha = saturate(_surf_data.opacity);
  alpha_cutoff = _surf_data.alphaClipThreshold;
  surface_reactive = saturate(_surf_data.reactive);
#ifdef SURFACE_V1_EYE
  eye_iris = _surf_data.iris;
#endif
#ifdef SURFACE_V1_HAIR
  hair_tangent_ws = _surf_data.hairTangentWS;
#endif
#ifdef SURFACE_V1_THIN_TRANSLUCENT
  thin_tint = saturate(thin_tint * _surf_data.thinSheet.rgb);
  thin_coverage = saturate(thin_coverage * _surf_data.thinSheet.a);
#endif
#ifdef SURFACE_V1_SUBSURFACE
  sss_color = saturate(sss_color * _surf_data.subsurface.rgb);
  sss_opacity = saturate(sss_opacity * _surf_data.subsurface.a);
  sss_scatter_weight = saturate(sss_scatter_weight * _surf_data.subsurface.a);
#endif
