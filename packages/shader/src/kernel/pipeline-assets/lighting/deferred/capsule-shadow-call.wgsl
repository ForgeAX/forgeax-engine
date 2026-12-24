
__FX_TPL_0__
const DEFERRED_CAPSULE_TILE_SIZE: u32 = 16u;
const DEFERRED_CAPSULE_TILE_COUNT_BITS: u32 = 6u;

fn deferred_directional_capsule_shadow(world_pos: vec3<f32>, pixel: vec2<i32>, to_light: vec3<f32>) -> f32 {
  let tiles_x = (textureDimensions(t_scene_depth, 0).x + DEFERRED_CAPSULE_TILE_SIZE - 1u) / DEFERRED_CAPSULE_TILE_SIZE;
  let tile = vec2<u32>(pixel) / DEFERRED_CAPSULE_TILE_SIZE;
  let header_idx = tile.y * tiles_x + tile.x;
  if (header_idx >= arrayLength(&s_capsule_tiles)) {
    return 1.0;
  }
  let header = s_capsule_tiles[header_idx];
  let count = header & ((1u << DEFERRED_CAPSULE_TILE_COUNT_BITS) - 1u);
  let offset = header >> DEFERRED_CAPSULE_TILE_COUNT_BITS;
  var vis = 1.0;
  for (var ci = 0u; ci < count; ci = ci + 1u) {
    let idx = s_capsule_tiles[offset + ci] * 2u;
    let start_c = s_capsules[idx];
    let end_c = s_capsules[idx + 1u];
    vis = vis * capsuleVisibility(world_pos, to_light, start_c.xyz, start_c.w, end_c.xyz, end_c.w, 0.35);
    if (vis <= 0.001) {
      break;
    }
  }
  return vis;
}
