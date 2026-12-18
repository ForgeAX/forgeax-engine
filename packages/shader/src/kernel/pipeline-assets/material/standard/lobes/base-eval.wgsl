__FX_TPL_0__
  let _surf_data = evaluate_surface(_surf_in);
  base = _surf_data.baseColor;
  n = safeNormalizeNormal(_surf_data.normalWS);
  metallic = clamp(_surf_data.metallic, 0.0, 1.0);
  roughness = clamp(specularAntiAliasedRoughness(max(_surf_data.roughness, 0.045), shadingNormalSpread(n)), 0.045, 1.0);
  emissive = _surf_data.emissive;
  ao = clamp(_surf_data.occlusion, 0.0, 1.0);
  alpha = clamp(_surf_data.opacity, 0.0, 1.0);
  alpha_cutoff = _surf_data.alphaClipThreshold;
  surface_reactive = clamp(_surf_data.reactive, 0.0, 1.0);__FX_TPL_1____FX_TPL_2____FX_TPL_3____FX_TPL_4__