  var __FX_TPL_0__: u32 = 0u;
  for (var __FX_TPL_1__: u32 = 0u; __FX_TPL_2__ != 0xffffffffu; __FX_TPL_3__ = __FX_TPL_4__) {
    let __FX_TPL_5__ = s_light_tree[__FX_TPL_6__];
    let __FX_TPL_7___in = all(__FX_TPL_8__ >= __FX_TPL_9__.box_min) && all(__FX_TPL_10__ <= __FX_TPL_11__.box_max);
    __FX_TPL_12__ = select(__FX_TPL_13__.skip, __FX_TPL_14__ + 1u, __FX_TPL_15___in && __FX_TPL_16__.light == 0xffffffffu);
    if (__FX_TPL_17__ <= __FX_TPL_18__) {
      __FX_TPL_19__ = 0xffffffffu;
    }
    if (!__FX_TPL_20___in || __FX_TPL_21__.light == 0xffffffffu) {
      continue;
    }
    let __FX_TPL_22__ = __FX_TPL_23__.light;
    let __FX_TPL_24__ = s_lights[__FX_TPL_25__];