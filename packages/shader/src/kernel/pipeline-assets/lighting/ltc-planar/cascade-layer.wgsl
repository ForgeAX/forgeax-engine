// First matching split, clamped to active layers. Unused split lanes may be
// zero and the last lane is a blend fraction, not a far distance.
fn pick_cascade_layer(view_depth: f32, count: u32) -> u32 {
  let before = vec3<f32>(view_depth) < SHADOW_CASCADE_SPLITS.xyz;
  let layer = select(select(select(3u, 2u, before.z), 1u, before.y), 0u, before.x);
  return min(layer, count - 1u);
}
