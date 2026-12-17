
fn fluid_current(p: vec2<i32>, dims: vec2<i32>) -> vec2<f32> {
  if (u.flags.x < 0.5) {
    return vec2<f32>(0.0);
  }
  let q = clamp(p + vec2<i32>(u.shift.xy), vec2<i32>(0), dims - vec2<i32>(1));
  return textureLoad(t_current, q, 0).rg;
}

fn fluid_ripple_step(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  let centre = fluid_current(p, dims);
  let around =
    fluid_current(p + vec2<i32>(-1, 0), dims).x + fluid_current(p + vec2<i32>(1, 0), dims).x +
    fluid_current(p + vec2<i32>(0, -1), dims).x + fluid_current(p + vec2<i32>(0, 1), dims).x;
  var before = 0.0;
  if (u.flags.y > 0.5) {
    let pq = clamp(p + vec2<i32>(u.shift.zw), vec2<i32>(0), dims - vec2<i32>(1));
    before = textureLoad(t_previous, pq, 0).r;
  }
  var height = (2.0 * centre.x - before + u.params.x * (around - 4.0 * centre.x)) * u.params.y;
  var foam = centre.y * u.params.z;
  let world = u.grid.xy + ((vec2<f32>(p) + vec2<f32>(0.5)) / vec2<f32>(dims) - vec2<f32>(0.5)) * u.grid.zw;
__FX_RTPL_0__
  return vec4<f32>(height, foam, 0.0, 1.0);
}
