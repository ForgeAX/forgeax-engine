// Why the last call of visible() answered as it did: one of the OCCLUSION_VERDICT_* codes.
var<private> why: f32 = 0.0;
// The pyramid level the last call of visible() read, when it read one.
var<private> read_level: f32 = 0.0;
// What the last call of visible() compared: nearest depth of the bounds and farthest depth
// loaded, and the texel rectangle it loaded (first.xy, end.xy).
var<private> seen_depths: vec2<f32> = vec2<f32>(0.0);
var<private> seen_rect: vec4<i32> = vec4<i32>(0);

// 1 when the bounds may be visible, 0 when every point of them is behind the pyramid.
fn visible(box: Aabb) -> f32 {
  read_level = 0.0;
  var lo = vec3<f32>(1e30);
  var hi = vec3<f32>(-1e30);
  for (var corner = 0u; corner < 8u; corner++) {
    let pick = vec3<f32>(f32(corner & 1u), f32((corner >> 1u) & 1u), f32((corner >> 2u) & 1u));
    let clip = u.view_proj * vec4<f32>(mix(box.lo.xyz, box.hi.xyz, pick), 1.0);
    // At or behind the near plane (Reverse-Z: clip.z >= clip.w) the projection is not a rectangle.
    if (clip.w <= 1e-4 || clip.z >= clip.w) { why = 3.0; return 1.0; }
    let ndc = clip.xyz / clip.w;
    lo = min(lo, ndc);
    hi = max(hi, ndc);
  }
  let uv_lo = clamp(vec2<f32>(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let uv_hi = clamp(vec2<f32>(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let levels = i32(textureNumLevels(t_pyramid));
  let finest = vec2<i32>(textureDimensions(t_pyramid, 0));
  let extent = (uv_hi - uv_lo) * vec2<f32>(finest);
  // The level at which the rectangle is at most one texel wide, so it touches at most 2 x 2.
  let level = clamp(i32(ceil(log2(max(max(extent.x, extent.y), 1.0)))), 0, levels - 1);
  // The level size by the mip rule, from level 0. Asking textureDimensions for a level that
  // differs between invocations returned the first invocation's size for all of them on
  // Lavapipe, which put the rectangle on the wrong texels.
  let size = max(finest >> vec2<u32>(u32(level)), vec2<i32>(1));
  let last = size - vec2<i32>(1);
  let first = min(vec2<i32>(uv_lo * vec2<f32>(size)), last);
  let end = min(vec2<i32>(uv_hi * vec2<f32>(size)), last);
  // A rectangle wider than the coarsest level resolves is not decided here.
  read_level = f32(level);
  if (any((end - first) > vec2<i32>(3))) { why = 4.0; return 1.0; }
  var farthest = 1.0;
  for (var y = first.y; y <= end.y; y++) {
    for (var x = first.x; x <= end.x; x++) {
      farthest = min(farthest, textureLoad(t_pyramid, vec2<i32>(x, y), level).r);
    }
  }
  seen_depths = vec2<f32>(hi.z, farthest);
  seen_rect = vec4<i32>(first, end);
  why = select(2.0, 1.0, hi.z < farthest);
  return select(1.0, 0.0, hi.z < farthest);
}
