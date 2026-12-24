  let packedN___FX_TPL_0__ = textureLoad(gbufferNormalPacked, vec2<i32>(__FX_TPL_1__), 0).rg;
  if (!(__FX_TPL_2__ > 0.0 && __FX_TPL_3__ <= 1.0) || !standardGBufferValid(packedN___FX_TPL_4__)) { __FX_TPL_5__; }
  let __FX_TPL_6__ = receiverWorldPosition(__FX_TPL_7__, __FX_TPL_8__, extent, u_baked.inv_view_proj);
  let __FX_TPL_9__ = decodeStandardGBufferNormal(packedN___FX_TPL_10__).xyz;