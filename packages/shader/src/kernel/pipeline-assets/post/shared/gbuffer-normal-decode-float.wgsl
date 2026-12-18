  let rawN___FX_TPL_0__ = textureLoad(gbufferNormal, vec2<i32>(__FX_TPL_1__), 0);
  if (!(__FX_TPL_2__ > 0.0 && __FX_TPL_3__ <= 1.0) || rawN___FX_TPL_4__.w < 0.5) { __FX_TPL_5__; }
  let __FX_TPL_6__ = receiverWorldPosition(__FX_TPL_7__, __FX_TPL_8__, extent, u_baked.inv_view_proj);
  let normalMode___FX_TPL_9__ = u32(max(u_baked.cam_pos_normal_mode.w, 0.0) + 0.5);
  let __FX_TPL_10__ = decodeKernelGBufferNormal(rawN___FX_TPL_11__.xyz, normalMode___FX_TPL_12__, u_baked.inv_view);