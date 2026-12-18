
  let _w = encodeCompactWaterGBuffer(n, alpha, 0.02, roughness, 3u);
  out.gbuffer_a = _w.x;
  out.gbuffer_b = _w.y;
  out.gbuffer_c = encodeCompactBaseColor(base, ao);
  out.gbuffer_d = 0u;__FX_TPL_0____FX_TPL_1__