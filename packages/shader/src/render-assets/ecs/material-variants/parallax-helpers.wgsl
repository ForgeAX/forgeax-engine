
fn _px_uv_linear(uv: vec2<f32>, sc: vec2<f32>, rot: vec2<f32>) -> vec2<f32> {
  let scaled = uv * sc;
  return vec2<f32>(scaled.x * rot.x - scaled.y * rot.y, scaled.x * rot.y + scaled.y * rot.x);
}
fn _px_height(
  tex: texture_2d<f32>,
  smp: sampler,
  uv: vec2<f32>,
  dx: vec2<f32>,
  dy: vec2<f32>,
  scale: f32,
  bias: f32,
) -> f32 {
  return textureSampleGrad(tex, smp, uv, dx, dy).r * scale + bias;
}
fn _px_march_offset(
  tex: texture_2d<f32>,
  smp: sampler,
  scale: f32,
  bias: f32,
  offset: vec2<f32>,
  sc: vec2<f32>,
  rot: vec2<f32>,
  source_uv: vec2<f32>,
  source_dx: vec2<f32>,
  source_dy: vec2<f32>,
  pos_dx: vec3<f32>,
  pos_dy: vec3<f32>,
  normal: vec3<f32>,
  tangent: vec4<f32>,
  view_dir: vec3<f32>,
  wc0: vec3<f32>,
  wc1: vec3<f32>,
  wc2: vec3<f32>,
) -> vec2<f32> {
  let n0 = normalize(normal);
  let t0 = normalize(tangent.xyz - dot(tangent.xyz, n0) * n0);
  let b0 = cross(n0, t0) * tangent.w;
  let screen_to_plane = mat2x2<f32>(
    vec2<f32>(dot(t0, pos_dx), dot(b0, pos_dx)),
    vec2<f32>(dot(t0, pos_dy), dot(b0, pos_dy)),
  );
  let det = determinant(screen_to_plane);
  let view_n = dot(view_dir, n0);
  if (!(abs(det) > 1e-20) || !(dot(tangent.xyz, tangent.xyz) > 1e-20)) {
    return vec2<f32>(0.0);
  }
  let plane_to_screen = mat2x2<f32>(
    vec2<f32>(screen_to_plane[1].y, -screen_to_plane[0].y),
    vec2<f32>(-screen_to_plane[1].x, screen_to_plane[0].x),
  ) * (1.0 / det);
  let grazing = select(-1.0, 1.0, view_n >= 0.0) * max(abs(view_n), 0.02);
  let normal_scale = length(vec3<f32>(dot(n0, wc0), dot(n0, wc1), dot(n0, wc2)));
  let plane_per_h = vec2<f32>(dot(view_dir, t0), dot(view_dir, b0)) / grazing * normal_scale;
  let screen_per_h = plane_to_screen * plane_per_h;
  let uv_dx = _px_uv_linear(source_dx, sc, rot);
  let uv_dy = _px_uv_linear(source_dy, sc, rot);
  let uv_per_h = mat2x2<f32>(uv_dx, uv_dy) * screen_per_h;
  let low = min(bias, scale + bias);
  let high = max(bias, scale + bias);
  let relief_px = length(screen_per_h) * (high - low);
  let fade = clamp(relief_px - 1.0, 0.0, 1.0);
  if (!(fade > 0.0) || !(abs(sc.x * sc.y) > 1e-20)) {
    return vec2<f32>(0.0);
  }
  let uv = _px_uv_linear(source_uv, sc, rot) + offset;
  let side = select(-1.0, 1.0, view_n >= 0.0);
  let start = select(low, high, view_n >= 0.0);
  let end = select(high, low, view_n >= 0.0);
  let steps = u32(clamp(ceil(relief_px), 4.0, 32.0));
  var outside = start;
  var inside = end;
  for (var i = 0u; i <= steps; i = i + 1u) {
    let d = mix(start, end, f32(i) / f32(steps));
    if (side * (d - _px_height(tex, smp, uv + uv_per_h * d, uv_dx, uv_dy, scale, bias)) <= 0.0) {
      inside = d;
      break;
    }
    outside = d;
  }
  for (var i = 0u; i < 5u; i = i + 1u) {
    let d = 0.5 * (outside + inside);
    if (side * (d - _px_height(tex, smp, uv + uv_per_h * d, uv_dx, uv_dy, scale, bias)) <= 0.0) {
      inside = d;
    } else {
      outside = d;
    }
  }
  let slot_off = uv_per_h * inside * fade;
  let unrot = vec2<f32>(
    slot_off.x * rot.x + slot_off.y * rot.y,
    slot_off.y * rot.x - slot_off.x * rot.y,
  ) / max(dot(rot, rot), 1e-12);
  return unrot / sc;
}
