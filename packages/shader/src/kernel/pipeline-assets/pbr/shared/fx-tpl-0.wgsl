fn __FX_TPL_0__(uv: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(
    __FX_TPL_1__.uv_xform0.x * uv.x + __FX_TPL_2__.uv_xform0.z * uv.y + __FX_TPL_3__.uv_xform1.x,
    __FX_TPL_4__.uv_xform0.y * uv.x + __FX_TPL_5__.uv_xform0.w * uv.y + __FX_TPL_6__.uv_xform1.y,
  );
}