
__FX_RTPL_0__
struct BakeEval {
  grid: vec4<f32>,
  normal: vec4<f32>,
};
// x = surface above the rest level, y = depth
fn bake_cell(p: vec2<i32>, dims: vec2<i32>) -> vec2<f32> {
  let q = clamp(p, vec2<i32>(0), dims - vec2<i32>(1));
  let world = u.grid.xy + ((vec2<f32>(q) + vec2<f32>(0.5)) / vec2<f32>(dims) - vec2<f32>(0.5)) * u.grid.zw;
  let rest = fluid_bed_depth(world, u.bed, u.flags.x, u.flags.y, u.flags.z);
  var depth = max(rest, 0.0);
  if (u.params.x > 0.5) {
    depth = max(depth + textureLoad(t_state, q, 0).r, 0.0);
  }
  return vec2<f32>(depth - rest, depth);
}

fn fluid_bake_eval(p: vec2<i32>, dims: vec2<i32>) -> BakeEval {
  let here = bake_cell(p, dims);
  var velocity = vec2<f32>(0.0);
  if (u.params.x > 0.5) {
    // Face velocities are stored for the east and south faces; the centre takes both sides.
    let own = textureLoad(t_state, p, 0).ba;
    let west = textureLoad(t_state, max(p - vec2<i32>(1, 0), vec2<i32>(0)), 0).b;
    let north = textureLoad(t_state, max(p - vec2<i32>(0, 1), vec2<i32>(0)), 0).a;
    velocity = vec2<f32>(
      0.5 * (own.x + select(0.0, west, p.x > 0)),
      0.5 * (own.y + select(0.0, north, p.y > 0)),
    );
  }
  let left = bake_cell(p + vec2<i32>(-1, 0), dims).x;
  let right = bake_cell(p + vec2<i32>(1, 0), dims).x;
  let up = bake_cell(p + vec2<i32>(0, -1), dims).x;
  let down = bake_cell(p + vec2<i32>(0, 1), dims).x;
  let texel = u.grid.zw / vec2<f32>(dims);
  // One-sided at the lattice edge, where the clamped neighbour is the cell itself.
  let span = vec2<f32>(
    select(2.0, 1.0, p.x == 0 || p.x == dims.x - 1),
    select(2.0, 1.0, p.y == 0 || p.y == dims.y - 1),
  ) * texel;
  let normal = normalize(vec3<f32>(-(right - left) / span.x, -(down - up) / span.y, 1.0));
  return BakeEval(vec4<f32>(here.x, here.y, velocity), vec4<f32>(normal, 1.0));
}
