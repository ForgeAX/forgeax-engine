__FX_TPL_0__
  let _surf_data = evaluate_surface(_surf_in);
  base = _surf_data.baseColor;
  n = safeNormalizeNormal(_surf_data.normalWS);
  metallic = saturate(_surf_data.metallic);
  authored_roughness = saturate(_surf_data.roughness);
  roughness = clamp(specularAntiAliasedRoughness(max(authored_roughness, 0.045), shadingNormalSpread(n)), 0.045, 1.0);
  emissive = _surf_data.emissive;
  ao = saturate(_surf_data.occlusion);
  alpha = saturate(_surf_data.opacity);
  alpha_cutoff = _surf_data.alphaClipThreshold;
  surface_reactive = saturate(_surf_data.reactive);__FX_TPL_1____FX_TPL_2____FX_TPL_3____FX_TPL_4__