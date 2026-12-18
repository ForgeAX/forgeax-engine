
  out.normal_packed = encodeFullWaterGBufferNormal(n, roughness, alpha, 3u);
  out.specular_packed = encodeFullWaterGBufferSpecular(0.02, alpha);
  out.albedo_packed = encodeStandardReflectance(base, 0.0);
  out.context_packed = vec2<u32>(select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u), 0u);
  out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);__FX_TPL_0__