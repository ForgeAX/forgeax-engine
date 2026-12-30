fn KERNEL_TRANSFORM_UV_FN(uv: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(
    KERNEL_TRANSFORM_UV_UNIFORM.uv_xform0.x * uv.x + KERNEL_TRANSFORM_UV_UNIFORM.uv_xform0.z * uv.y + KERNEL_TRANSFORM_UV_UNIFORM.uv_xform1.x,
    KERNEL_TRANSFORM_UV_UNIFORM.uv_xform0.y * uv.x + KERNEL_TRANSFORM_UV_UNIFORM.uv_xform0.w * uv.y + KERNEL_TRANSFORM_UV_UNIFORM.uv_xform1.y,
  );
}