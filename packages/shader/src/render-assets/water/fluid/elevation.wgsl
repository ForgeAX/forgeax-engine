
__FX_RTPL_0__
fn fluid_elevation(p: vec2<i32>, dims: vec2<i32>) -> f32 {
  let world = u.grid.xy + ((vec2<f32>(p) + vec2<f32>(0.5)) / vec2<f32>(dims) - vec2<f32>(0.5)) * u.grid.zw;
  let rest = fluid_bed_depth(world, u.bed, u.flags.x, u.flags.y, u.flags.z);
  let depth = max(rest, 0.0) + textureLoad(t_state, p, 0).r;
  return select(0.0, depth - rest, depth > u.params.w);
}
