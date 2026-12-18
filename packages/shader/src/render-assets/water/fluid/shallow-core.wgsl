
__FX_RTPL_0__

struct Cell {
  depth: f32,     // water depth, meters
  rest: f32,      // signed rest depth: positive below the base water level
  foam: f32,
  velocity: vec2<f32>,
  // Height a rigid body in the water adds to the column's pressure: the part of the body below the
  // surface, so the water it displaces is pushed out from under it.
  head: f32,
  // Most depth that may flow out of the cell in a step.
  cap: f32,
};

fn fluid_cell(p: vec2<i32>, dims: vec2<i32>) -> Cell {
  let world = u.grid.xy + ((vec2<f32>(p) + vec2<f32>(0.5)) / vec2<f32>(dims) - vec2<f32>(0.5)) * u.grid.zw;
  var cell: Cell;
  cell.rest = fluid_bed_depth(world, u.bed, u.flags.y, u.flags.w, u.p4.y);
  cell.depth = max(cell.rest, 0.0);
  cell.foam = 0.0;
  cell.velocity = vec2<f32>(0.0);
  if (u.flags.x > 0.5) {
    let s = textureLoad(t_state, clamp(p + vec2<i32>(u.shift.xy), vec2<i32>(0), dims - vec2<i32>(1)), 0);
    cell.depth = max(cell.depth + s.r, 0.0);
    cell.foam = s.g;
    cell.velocity = s.ba;
  }
  cell.head = 0.0;
  cell.cap = u.p2.y;
  let bodies = min(u32(u.tail.x + 0.5), __FX_RTPL_1__u);
  let surface = cell.depth - cell.rest;
  for (var i = 0u; i < bodies; i = i + 1u) {
    let box = u.bodies[i * 2u];
    let span = u.bodies[i * 2u + 1u];
    let d = (world - box.xy) / max(box.zw, vec2<f32>(1e-4));
    let inside = select(max(abs(d.x), abs(d.y)) <= 1.0, dot(d, d) <= 1.0, span.z > 0.5);
    if (inside && surface > span.x) {
      cell.head = max(cell.head, clamp((surface - span.x) * u.tail.y, 0.0, span.y - span.x));
      cell.cap = u.p2.y / (1.0 + u.tail.y);
    }
  }
  return cell;
}

// Velocity through the face from cell a towards cell b, given the velocity stored for it.
fn fluid_face(stored: f32, a: Cell, b: Cell) -> f32 {
  let surface_a = a.depth - a.rest + a.head;
  let surface_b = b.depth - b.rest + b.head;
  var velocity = (stored - u.params.x * (surface_b - surface_a)) * u.params.y;
  let a_dry = a.depth <= u.p2.x;
  let b_dry = b.depth <= u.p2.x;
  // A dry cell gives nothing, and receives only from a surface above its bed.
  if (a_dry && (b_dry || surface_b <= -a.rest)) {
    velocity = 0.0;
  }
  if (b_dry && (a_dry || surface_a <= -b.rest)) {
    velocity = 0.0;
  }
  if (a_dry) {
    velocity = min(velocity, 0.0);
  }
  if (b_dry) {
    velocity = max(velocity, 0.0);
  }
  return clamp(velocity, -u.params.z, u.params.z);
}

fn fluid_flux(velocity: f32, a: Cell, b: Cell) -> f32 {
  return velocity * select(min(b.depth, b.cap), min(a.depth, a.cap), velocity > 0.0);
}

fn fluid_shallow_step(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  let here = fluid_cell(p, dims);
  // The grid edge is a wall: no flow through it.
  var east = 0.0;
  var west = 0.0;
  var south = 0.0;
  var north = 0.0;
  var flow = 0.0;
  var surface_x = vec2<f32>(here.depth - here.rest);
  var surface_z = vec2<f32>(here.depth - here.rest);
  if (p.x + 1 < dims.x) {
    let other = fluid_cell(p + vec2<i32>(1, 0), dims);
    east = fluid_face(here.velocity.x, here, other);
    flow = flow + fluid_flux(east, here, other);
    surface_x.y = select(surface_x.y, other.depth - other.rest, other.depth > u.p2.x);
  }
  if (p.x > 0) {
    let other = fluid_cell(p + vec2<i32>(-1, 0), dims);
    west = fluid_face(other.velocity.x, other, here);
    flow = flow - fluid_flux(west, other, here);
    surface_x.x = select(surface_x.x, other.depth - other.rest, other.depth > u.p2.x);
  }
  if (p.y + 1 < dims.y) {
    let other = fluid_cell(p + vec2<i32>(0, 1), dims);
    south = fluid_face(here.velocity.y, here, other);
    flow = flow + fluid_flux(south, here, other);
    surface_z.y = select(surface_z.y, other.depth - other.rest, other.depth > u.p2.x);
  }
  if (p.y > 0) {
    let other = fluid_cell(p + vec2<i32>(0, -1), dims);
    north = fluid_face(other.velocity.y, other, here);
    flow = flow - fluid_flux(north, other, here);
    surface_z.x = select(surface_z.x, other.depth - other.rest, other.depth > u.p2.x);
  }
  let rest = max(here.rest, 0.0);
  var height = max(here.depth - u.params.w * flow, 0.0);
  height = max(height - u.p2.z, 0.0);
  height = height + (rest - height) * u.p2.w;

  let speed = length(vec2<f32>(east + west, south + north)) * 0.5;
  let slope = length(vec2<f32>(surface_x.y - surface_x.x, surface_z.y - surface_z.x)) / (2.0 * u.p4.z);
  let churn = clamp(speed * u.p3.y, 0.0, 1.0) + clamp((slope - u.p3.z) * u.p3.w, 0.0, 1.0);
  var foam = min(here.foam * u.p4.x + u.p3.x * churn * step(u.p2.x, height), 1.0);

  let world = u.grid.xy + ((vec2<f32>(p) + vec2<f32>(0.5)) / vec2<f32>(dims) - vec2<f32>(0.5)) * u.grid.zw;
__FX_RTPL_2__
  // A source holds the surface inside its footprint at its level; a sink drains its footprint.
  var velocity = vec2<f32>(east, south);
  let sources = min(u32(u.p4.w + 0.5), __FX_RTPL_3__u);
  for (var i = 0u; i < sources; i = i + 1u) {
    let box = u.sources[i * 3u];
    let kind = u.sources[i * 3u + 1u];
    let push = u.sources[i * 3u + 2u];
    let d = world - box.xy;
    let local = vec2<f32>(kind.x * d.x + kind.y * d.y, kind.x * d.y - kind.y * d.x);
    if (abs(local.x) > box.z || abs(local.y) > box.w) {
      continue;
    }
    if (kind.z < 0.5) {
      height = max(height, kind.w + here.rest);
    } else {
      height = height * kind.w;
    }
    if (push.z > 1.5) {
      velocity = push.xy;
    } else if (push.z > 0.5) {
      velocity = velocity + push.xy;
    }
  }
  velocity = clamp(velocity, vec2<f32>(-u.params.z), vec2<f32>(u.params.z));
  height = max(height, 0.0);
  return vec4<f32>(height - rest, foam, velocity.x, velocity.y);
}
