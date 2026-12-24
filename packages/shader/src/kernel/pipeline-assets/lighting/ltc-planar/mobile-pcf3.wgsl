fn mobile_csm_row(
  depths: vec4<f32>, ref_z: vec4<f32>, plane_x: vec4<f32>, plane_y: f32, inv_transition: f32,
) -> vec4<f32> {
  let receiver = ref_z + max(vec4<f32>(0.0), plane_x + vec4<f32>(plane_y));
  return saturate(vec4<f32>(1.0) + (receiver - depths) * inv_transition);
}

fn mobile_csm_pcf3(
  origin_px: vec2<f32>, dims_px: vec2<f32>, layer: i32, reference: f32, inv_transition: f32, grad_px: vec2<f32>,
) -> f32 {
  let footprint = origin_px - vec2<f32>(0.5);
  let phase = fract(footprint);
  // Gather uses normalized UVs. Only the load fallback needs integer texel coordinates.
  let start = vec2<__FX_GRID__>(floor(footprint)) - vec2<__FX_GRID__>(1);
  let offsets = vec4<__FX_GRID__>(0, 1, 2, 3);
  let xs = clamp(vec4<__FX_GRID__>(start.x) + offsets, vec4<__FX_GRID__>(0), vec4<__FX_GRID__>(__FX_GRID__(dims_px.x) - 1));
  let ys = clamp(vec4<__FX_GRID__>(start.y) + offsets, vec4<__FX_GRID__>(0), vec4<__FX_GRID__>(__FX_GRID__(dims_px.y) - 1));
  let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
  let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
  let ref_z = vec4<f32>(max(reference, 1e-5));
  // Offset the receiver plane at each actual texel center. Never move the
  // reverse-Z test away from the light or bake the same slope into all taps.
  let plane_x = (vec4<f32>(xs) - vec4<f32>(footprint.x)) * grad_px.x;
  let plane_y = (vec4<f32>(ys) - vec4<f32>(footprint.y)) * grad_px.y;
  var columns = vec4<f32>(0.0);
  __FX_PCF3_ROWS__
  return dot(columns, wx) * (1.0 / 9.0);
}
