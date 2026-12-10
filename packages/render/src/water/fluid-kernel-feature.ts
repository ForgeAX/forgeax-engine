// Water fluid simulation on the kernel render graph.
//
// `@forgeax/engine-water` owns the plan: which fixed steps run this frame, the ripple solver's
// texture roles, and the impulses. This module owns the GPU state and executes the plan. Each
// instance also has one field texture that never changes identity, so a water material binds it
// once: R surface elevation in meters above the base water level, G foam, BA surface slope.
//
// Forces. The plan draws one force image per frame, whether or not the frame runs a step, and
// every step of a frame applies that image: an impulse adds `heightDeltaM` meters and raises foam
// to `foamStrength`, both with a smooth radial falloff. Forces drawn by a frame without a step
// are held and join the image of the next frame that steps, so they are not lost.
//
// Grid. States sit on the world texel lattice and follow the grid centre by whole texels. Solver
// reads clamp at the grid edge.
//
// Ripple step: a Verlet height update over the 4-neighbour Laplacian with coefficient
// `0.5 * travelSpeed`, multiplied by `1 - rippleDamping`; foam multiplied by `rippleFoamDamping`.
// Three state textures rotate by the plan's roles.
//
// Shallow step: shallow-water equations on a staggered grid, one pass per step over two
// ping-pong textures. A texel holds the depth as its difference from the rest depth (so small
// waves keep float16 precision over deep water), foam, and the velocity through its +X and +Z
// faces. Face velocities follow the surface gradient, stop at dry cells and are limited so a
// cell can lose at most its own water in one step; depth follows the face fluxes, which
// conserves volume inside the closed grid edge. The bed is sampled by world position each pass.
//
// State is stored in the recipe's height target format. `rgba16float` rounds every step, which
// acts as a small extra damping and loses volume slowly; `rgba32float` does not.

import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { WaterFluidFrame } from '@forgeax/engine-water';

export const WATER_FLUID_KERNEL_FEATURE = 'kernel.water-fluid';
/** Identity of the simulation in `Renderer.inspect().featureDiagnostics`. */
export const WATER_FLUID_FEATURE_IDENTITY = 'water-fluid-simulation';
const WATER_FLUID_RIPPLE_RASTER_LABEL = 'water-fluid-ripple-raster';

export { WATER_FLUID_RIPPLE_RASTER_LABEL as WATER_FLUID_RIPPLE_RASTER_PASS };

const WATER_FLUID_SHALLOW_RASTER_LABEL = 'water-fluid-shallow-raster';

export { WATER_FLUID_SHALLOW_RASTER_LABEL as WATER_FLUID_SHALLOW_RASTER_PASS };

const WATER_FLUID_PACK_RASTER_LABEL = 'water-fluid-pack-raster';

export { WATER_FLUID_PACK_RASTER_LABEL as WATER_FLUID_PACK_RASTER_PASS };

const WATER_FLUID_BAKE_RASTER_LABEL = 'water-fluid-bake-raster';

export { WATER_FLUID_BAKE_RASTER_LABEL as WATER_FLUID_BAKE_RASTER_PASS };

export type WaterFluidExecutionMode = 'compute' | 'raster' | 'disabled';

export interface WaterFluidKernelFeatureOptions {
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
}

/** Selects `'compute'`, `'raster'`, or `'disabled'` from explicit device capability facts. */
export function resolveWaterFluidExecutionMode(
  options: WaterFluidKernelFeatureOptions = {},
): WaterFluidExecutionMode {
  const supportsCompute = options.supportsCompute ?? true;
  const supportsStorageTexture = options.supportsStorageTexture ?? supportsCompute;
  if (supportsCompute && supportsStorageTexture) return 'compute';
  const rgba32floatRenderable = options.rgba32floatRenderable ?? false;
  const rgba16floatRenderable = options.rgba16floatRenderable ?? true;
  return rgba32floatRenderable || rgba16floatRenderable ? 'raster' : 'disabled';
}
/** Instances simulated at once. Further instances are refused, not truncated. */
export const MAX_WATER_FLUID_INSTANCES = 4;
/** Fixed steps one instance may run per frame: the most a valid recipe can ask for. */
export const MAX_WATER_FLUID_STEPS = 16;
/** Drawn impulses one step can apply. Further ones are counted as dropped. */
export const MAX_WATER_FLUID_IMPULSES = 64;
/** Sources and sinks one grid applies per step. */
export const MAX_WATER_FLUID_SOURCES = 8;
/** Rigid bodies one grid is displaced by. */
export const MAX_WATER_FLUID_COLLIDERS = 8;
// How much stiffer than water a body's column is. Water left above a partly submerged body's
// underside is the outside level's height above it divided by this plus one.
const COLLIDER_STIFFNESS = 31;

/** A recipe's height target format: what the solver state is stored in. */
type StateFormat = 'rgba16float' | 'rgba32float';
const STATE_FORMATS: readonly StateFormat[] = ['rgba16float', 'rgba32float'];

const STEP_HEADER_FLOATS = 32;
const STEP_SOURCE_BASE = STEP_HEADER_FLOATS + MAX_WATER_FLUID_IMPULSES * 8;
const STEP_COLLIDER_BASE = STEP_SOURCE_BASE + MAX_WATER_FLUID_SOURCES * 12;
const STEP_TAIL_BASE = STEP_COLLIDER_BASE + MAX_WATER_FLUID_COLLIDERS * 8;
const STEP_FLOATS = STEP_TAIL_BASE + 4;
const FIELD_FLOATS = 16;
// COPY_SRC | TEXTURE_BINDING | STORAGE_BINDING (compute path).
const STATE_USAGE_COMPUTE = 0x01 | 0x04 | 0x08;
// COPY_SRC | TEXTURE_BINDING | RENDER_ATTACHMENT (WebGL2/non-compute raster fallback — zero STORAGE_BINDING).
const STATE_USAGE_RASTER = 0x01 | 0x04 | 0x10;

const WGSL_FULLSCREEN_VS = /* wgsl */ `
@vertex
fn vs_fullscreen(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(positions[vid], 0.0, 1.0);
}
`;

const WGSL_STEP_UNIFORM = /* wgsl */ `
struct FluidStep {
  grid: vec4<f32>,   // xy = centre (world x, z), zw = extent in meters
  shift: vec4<f32>,  // xy = texels the read state lies behind this grid, zw = same for previous
  params: vec4<f32>,
  flags: vec4<f32>,  // x = read state valid, y = previous valid (ripple) or bed valid (shallow), z = impulse count, w = flat rest depth
  p2: vec4<f32>,
  p3: vec4<f32>,
  bed: vec4<f32>,    // xy = bed texture origin (world x, z), zw = 1 / span
  p4: vec4<f32>,
  impulses: array<vec4<f32>, ${MAX_WATER_FLUID_IMPULSES * 2}>,
  // Per source: [x, z, half x, half z], [cos yaw, sin yaw, 0 source | 1 sink, surface level | depth kept],
  // [velocity x, velocity z, 0 none | 1 add | 2 set, 0].
  sources: array<vec4<f32>, ${MAX_WATER_FLUID_SOURCES * 3}>,
  // Per rigid body: [x, z, half x, half z], [underside, top (both relative to the rest surface), 1 = round, 0].
  bodies: array<vec4<f32>, ${MAX_WATER_FLUID_COLLIDERS * 2}>,
  tail: vec4<f32>,   // x = body count, y = body column stiffness
};
@group(0) @binding(0) var<uniform> u: FluidStep;
`;

// The body's baked terrain bathymetry: signed depth below the water level, as the water surface
// decodes it. `flat` is used where the bed has no data.
const WGSL_BED = /* wgsl */ `
fn fluid_bed_depth(world: vec2<f32>, bed: vec4<f32>, valid: f32, flat: f32, offset: f32) -> f32 {
  if (valid < 0.5) {
    return flat;
  }
  let uv = (world - bed.xy) * bed.zw;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return flat;
  }
  let dims = max(vec2<i32>(textureDimensions(t_bed, 0)), vec2<i32>(1));
  let last = dims - vec2<i32>(1);
  let tc = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let p0 = vec2<i32>(floor(tc));
  let f = fract(tc);
  let s00 = textureLoad(t_bed, clamp(p0, vec2<i32>(0), last), 0);
  let s10 = textureLoad(t_bed, clamp(p0 + vec2<i32>(1, 0), vec2<i32>(0), last), 0);
  let s01 = textureLoad(t_bed, clamp(p0 + vec2<i32>(0, 1), vec2<i32>(0), last), 0);
  let s11 = textureLoad(t_bed, clamp(p0 + vec2<i32>(1, 1), vec2<i32>(0), last), 0);
  let s = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  if (s.b < 0.5) {
    return flat;
  }
  let macro_d = s.r * 64.0 - 4.0;
  let shore_d = s.g * 6.0 - 1.0;
  return mix(macro_d, shore_d, smoothstep(4.5, 3.0, macro_d)) + offset;
}
`;

const WGSL_IMPULSES = /* wgsl */ `
  let count = min(u32(u.flags.z + 0.5), ${MAX_WATER_FLUID_IMPULSES}u);
  for (var i = 0u; i < count; i = i + 1u) {
    let shape = u.impulses[i * 2u];
    let weight = 1.0 - smoothstep(0.0, 1.0, distance(world, shape.xy) / max(shape.z, 1e-4));
    height = height + shape.w * weight;
    foam = max(foam, u.impulses[i * 2u + 1u].x * weight);
  }
`;

const WGSL_RIPPLE_CORE = /* wgsl */ `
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
${WGSL_IMPULSES}
  return vec4<f32>(height, foam, 0.0, 1.0);
}
`;

const rippleWgsl = (format: StateFormat) => /* wgsl */ `
${WGSL_STEP_UNIFORM}
// params: x = Laplacian coefficient, y = height kept per step, z = foam kept
@group(0) @binding(1) var t_current: texture_2d<f32>;
@group(0) @binding(2) var t_previous: texture_2d<f32>;
@group(0) @binding(3) var out_state: texture_storage_2d<${format}, write>;
${WGSL_RIPPLE_CORE}
@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_state));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  textureStore(out_state, p, fluid_ripple_step(p, dims));
}
`;

const rippleRasterWgsl = () => /* wgsl */ `
${WGSL_STEP_UNIFORM}
@group(0) @binding(1) var t_current: texture_2d<f32>;
@group(0) @binding(2) var t_previous: texture_2d<f32>;
${WGSL_FULLSCREEN_VS}
${WGSL_RIPPLE_CORE}
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(t_current, 0)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  return fluid_ripple_step(p, dims);
}
`;

const WGSL_SHALLOW_CORE = /* wgsl */ `
${WGSL_BED}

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
  let bodies = min(u32(u.tail.x + 0.5), ${MAX_WATER_FLUID_COLLIDERS}u);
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
${WGSL_IMPULSES}
  // A source holds the surface inside its footprint at its level; a sink drains its footprint.
  var velocity = vec2<f32>(east, south);
  let sources = min(u32(u.p4.w + 0.5), ${MAX_WATER_FLUID_SOURCES}u);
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
`;

const shallowWgsl = (format: StateFormat) => /* wgsl */ `
${WGSL_STEP_UNIFORM}
// params: x = g dt / dx, y = velocity kept per step, z = speed limit, w = dt / dx
// p2: x = dry depth, y = flux depth cap, z = evaporation per step, w = fade-back per step
// p3: x = foam injection per step, y = 1 / foam speed, z = foam slope minimum, w = 1 / foam slope range
// p4: x = foam kept per step, y = bed level offset, z = dx, w = source count
@group(0) @binding(1) var t_state: texture_2d<f32>;
@group(0) @binding(3) var out_state: texture_storage_2d<${format}, write>;
@group(0) @binding(4) var t_bed: texture_2d<f32>;
${WGSL_SHALLOW_CORE}
@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_state));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  textureStore(out_state, p, fluid_shallow_step(p, dims));
}
`;

const shallowRasterWgsl = () => /* wgsl */ `
${WGSL_STEP_UNIFORM}
@group(0) @binding(1) var t_state: texture_2d<f32>;
@group(0) @binding(2) var t_bed: texture_2d<f32>;
${WGSL_FULLSCREEN_VS}
${WGSL_SHALLOW_CORE}
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(t_state, 0)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  return fluid_shallow_step(p, dims);
}
`;

const WGSL_FIELD_STRUCT = /* wgsl */ `
struct FluidField {
  params: vec4<f32>, // x = state valid, yz = slope per elevation difference two texels apart (x, z), w = dry depth
  grid: vec4<f32>,   // xy = centre (world x, z), zw = extent in meters
  bed: vec4<f32>,    // xy = bed texture origin (world x, z), zw = 1 / span
  flags: vec4<f32>,  // x = bed valid, y = flat rest depth, z = bed level offset
};
@group(0) @binding(0) var<uniform> u: FluidField;
@group(0) @binding(1) var t_state: texture_2d<f32>;
`;

const WGSL_FIELD_UNIFORM = /* wgsl */ `
${WGSL_FIELD_STRUCT}
@group(0) @binding(2) var out_field: texture_storage_2d<rgba16float, write>;
`;

const WGSL_FIELD_EVAL = /* wgsl */ `
fn fluid_field_eval(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  if (u.params.x < 0.5) {
    return vec4<f32>(0.0);
  }
  let last = dims - vec2<i32>(1);
  let here = fluid_elevation(p, dims);
  let left = fluid_elevation(clamp(p + vec2<i32>(-1, 0), vec2<i32>(0), last), dims);
  let right = fluid_elevation(clamp(p + vec2<i32>(1, 0), vec2<i32>(0), last), dims);
  let up = fluid_elevation(clamp(p + vec2<i32>(0, -1), vec2<i32>(0), last), dims);
  let down = fluid_elevation(clamp(p + vec2<i32>(0, 1), vec2<i32>(0), last), dims);
  let foam = textureLoad(t_state, p, 0).g;
  return vec4<f32>(here, foam, (right - left) * u.params.y, (down - up) * u.params.z);
}
`;

const WGSL_FIELD_MAIN = /* wgsl */ `
${WGSL_FIELD_EVAL}
@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_field));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  textureStore(out_field, p, fluid_field_eval(p, dims));
}
`;

const WGSL_FIELD_RASTER_MAIN = /* wgsl */ `
${WGSL_FULLSCREEN_VS}
${WGSL_FIELD_EVAL}
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(t_state, 0)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  return fluid_field_eval(p, dims);
}
`;

const WGSL_RIPPLE_FIELD = /* wgsl */ `
${WGSL_FIELD_UNIFORM}
fn fluid_elevation(p: vec2<i32>, dims: vec2<i32>) -> f32 {
  return textureLoad(t_state, p, 0).r;
}
${WGSL_FIELD_MAIN}
`;

const WGSL_RIPPLE_FIELD_RASTER = /* wgsl */ `
${WGSL_FIELD_STRUCT}
fn fluid_elevation(p: vec2<i32>, dims: vec2<i32>) -> f32 {
  return textureLoad(t_state, p, 0).r;
}
${WGSL_FIELD_RASTER_MAIN}
`;

// Wet texels publish the free surface relative to the base water level; dry texels publish the
// base level itself, so terrain occludes them without lifting the water mesh onto dry ground.
const WGSL_SHALLOW_ELEVATION = /* wgsl */ `
${WGSL_BED}
fn fluid_elevation(p: vec2<i32>, dims: vec2<i32>) -> f32 {
  let world = u.grid.xy + ((vec2<f32>(p) + vec2<f32>(0.5)) / vec2<f32>(dims) - vec2<f32>(0.5)) * u.grid.zw;
  let rest = fluid_bed_depth(world, u.bed, u.flags.x, u.flags.y, u.flags.z);
  let depth = max(rest, 0.0) + textureLoad(t_state, p, 0).r;
  return select(0.0, depth - rest, depth > u.params.w);
}
`;

const WGSL_SHALLOW_FIELD = /* wgsl */ `
${WGSL_FIELD_UNIFORM}
@group(0) @binding(3) var t_bed: texture_2d<f32>;
${WGSL_SHALLOW_ELEVATION}
${WGSL_FIELD_MAIN}
`;

const WGSL_SHALLOW_FIELD_RASTER = /* wgsl */ `
${WGSL_FIELD_STRUCT}
@group(0) @binding(2) var t_bed: texture_2d<f32>;
${WGSL_SHALLOW_ELEVATION}
${WGSL_FIELD_RASTER_MAIN}
`;

/** What a water material needs to sample an instance's field. */
export interface WaterFluidField {
  readonly texture: TextureId;
  /** World X and Z of the field's centre. */
  readonly centerXZ: readonly [number, number];
  /** Field size in meters along X and Z. */
  readonly extentXZ: readonly [number, number];
}

/**
 * A water body's baked terrain bathymetry: signed depth below `levelY`, in the encoding the water
 * surface shader reads. The shallow solver's bed for `terrainMode: 'water-info'`.
 */
export interface WaterFluidBed {
  readonly texture: TextureId;
  readonly minX: number;
  readonly minZ: number;
  readonly invSpanX: number;
  readonly invSpanZ: number;
  /** World Y the depths are measured from. */
  readonly levelY: number;
}

/** A source or sink of a `WaterFluidGrid`: a yawed box footprint on the grid. */
export interface WaterFluidGridSource {
  readonly kind: 'source' | 'sink';
  readonly centerXZ: readonly [number, number];
  readonly halfExtentXZ: readonly [number, number];
  readonly yawRadians: number;
  /** Source: world Y its footprint's surface is held at or above. */
  readonly levelY: number;
  /** Sink: fraction of depth removed per second, as a rate. */
  readonly drainPerSecond: number;
  /** Source: velocity given to the footprint, in m/s. */
  readonly velocityXZ: readonly [number, number];
  /** Added to the footprint's velocity as an acceleration instead of replacing it. */
  readonly additiveVelocity: boolean;
}

/** A rigid body in a `WaterFluidGrid`: an upright column over its footprint. */
export interface WaterFluidGridCollider {
  readonly centerXZ: readonly [number, number];
  readonly halfExtentXZ: readonly [number, number];
  /** World Y of the body's underside and top. */
  readonly bottomY: number;
  readonly topY: number;
  /** The footprint is the ellipse inside the half extents, not the box. */
  readonly round: boolean;
}

/**
 * One shallow-water grid stepped for a caller that owns its own plan (the advanced water
 * simulation). The same solver as a shallow `WaterFluidFrame`, with sources and sinks.
 */
export interface WaterFluidGrid {
  readonly id: string;
  readonly bodyGuid: string;
  readonly generation: number;
  /** Start again from the rest surface. */
  readonly reset: boolean;
  readonly resolution: readonly [number, number];
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  /** World Y of the rest surface. */
  readonly levelY: number;
  /** Take the bed from the body's terrain capture when there is one. */
  readonly useBed: boolean;
  /** Rest depth where there is no bed. */
  readonly restDepthM: number;
  readonly steps: number;
  readonly dt: number;
  readonly gravity: number;
  readonly velocityLossPerSecond: number;
  readonly maximumVelocity: number;
  readonly dryDepthM: number;
  readonly maximumDepthM: number;
  readonly foamInjectionPerSecond: number;
  readonly foamSpeed: number;
  readonly foamSlopeMinimum: number;
  readonly foamSlopeRange: number;
  readonly foamLossPerSecond: number;
  /** x, z, radius, height change, foam: five numbers per impulse. */
  readonly impulses: readonly (readonly [number, number, number, number, number])[];
  readonly sources: readonly WaterFluidGridSource[];
  /** Also write this frame's bake pair, read with `bake(id)`. */
  readonly bake: boolean;
  /** At most `MAX_WATER_FLUID_COLLIDERS`; more are ignored. */
  readonly colliders: readonly WaterFluidGridCollider[];
}

export type WaterFluidRefusal =
  /** More enabled instances than `MAX_WATER_FLUID_INSTANCES`. */
  | 'instance-capacity'
  /** The plan has more steps this frame than `MAX_WATER_FLUID_STEPS`. */
  | 'step-capacity'
  /** Shallow recipes of `configurationVersion: 1` have no kernel form. */
  | 'solver-unsupported'
  /** A grid with more sources and sinks than `MAX_WATER_FLUID_SOURCES`. */
  | 'source-capacity'
  /** Device supports neither compute+storage nor float render targets. */
  | 'capability-unsupported'
  | 'texture-failed';

export interface WaterFluidAdmission {
  /** Frames that will execute; submit these to the water system after the render succeeds. */
  readonly accepted: readonly WaterFluidFrame[];
  /** Ids of the grids that will execute. */
  readonly acceptedGrids: readonly string[];
  readonly refused: readonly { readonly instanceId: string; readonly reason: WaterFluidRefusal }[];
}

/** The bake pair of a grid, RGBA16F on its lattice, written by the frame that asked for it. */
export interface WaterFluidBake {
  readonly grid: TextureId;
  readonly normal: TextureId;
  readonly width: number;
  readonly height: number;
}

export interface WaterFluidKernelInspection {
  readonly mode: WaterFluidExecutionMode;
  readonly stateFormat: StateFormat | 'none';
  readonly instances: number;
  /** Bytes of state and field textures currently held. */
  readonly bytes: number;
  readonly stepsExecuted: number;
  /** Impulses taken into an instance for its next step. */
  readonly impulsesQueued: number;
  readonly impulsesDropped: number;
  /** Times an instance started again from rest: its first frame and every reset after it. */
  readonly restarts: number;
}

export interface WaterFluidKernelFeatureHandle {
  readonly mode: WaterFluidExecutionMode;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /**
   * Sets this frame's plans. Instances without a frame are retired and their textures freed.
   * `bed` gives the terrain bed of a water body to shallow instances that ask for one.
   */
  setFrames(
    frames: readonly WaterFluidFrame[],
    bed?: (bodyGuid: string) => WaterFluidBed | undefined,
    grids?: readonly WaterFluidGrid[],
  ): WaterFluidAdmission;
  /** The bake pair of a grid that asked for one this frame; kept until `releaseBake`. */
  bake(id: string): WaterFluidBake | undefined;
  releaseBake(id: string): void;
  /** The field of the instance simulating the given water body; a grid's before a frame's. */
  field(bodyGuid: string): WaterFluidField | undefined;
  inspect(): WaterFluidKernelInspection;
  dispose(): void;
}

const WGSL_BAKE_CORE = /* wgsl */ `
${WGSL_BED}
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
`;

// The bake of a grid, on its lattice: the pair the river bake of the water package is made from.
// Grid: surface height above the rest level (the bed where dry), depth, world x and z velocity
// at the cell centre. Normal: the surface normal as (along x, along z, up).
const WGSL_BAKE = /* wgsl */ `
${WGSL_FIELD_UNIFORM.replace('var out_field: texture_storage_2d<rgba16float, write>', 'var out_grid: texture_storage_2d<rgba16float, write>')}
@group(0) @binding(3) var t_bed: texture_2d<f32>;
@group(0) @binding(4) var out_normal: texture_storage_2d<rgba16float, write>;
${WGSL_BAKE_CORE}
@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_grid));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  let res = fluid_bake_eval(p, dims);
  textureStore(out_grid, p, res.grid);
  textureStore(out_normal, p, res.normal);
}
`;

const WGSL_BAKE_RASTER = /* wgsl */ `
${WGSL_FIELD_STRUCT}
@group(0) @binding(2) var t_bed: texture_2d<f32>;
${WGSL_FULLSCREEN_VS}
${WGSL_BAKE_CORE}
struct BakeRasterOut {
  @location(0) grid: vec4<f32>,
  @location(1) normal: vec4<f32>,
};
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> BakeRasterOut {
  let dims = max(vec2<i32>(textureDimensions(t_state, 0)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let res = fluid_bake_eval(p, dims);
  return BakeRasterOut(res.grid, res.normal);
}
`;

type Solver = 'ripple' | 'shallow';
const NO_GRIDS: readonly WaterFluidGrid[] = Object.freeze([]);

/** One pass slot's work for the frame. Reused across frames. */
interface PlannedStep {
  read: number;
  /** Ripple only. */
  previous: number;
  write: number;
  readonly uniform: Float32Array;
  readonly bytes: Uint8Array;
}

interface Instance {
  readonly slot: number;
  readonly solver: Solver;
  readonly format: StateFormat;
  readonly width: number;
  readonly height: number;
  /** Ripple: three, rotated by the plan's roles. Shallow: two, ping-pong. */
  readonly states: readonly TextureId[];
  readonly field: TextureId;
  /** Stepped from a `WaterFluidGrid`. */
  grid: boolean;
  bake: { readonly grid: TextureId; readonly normal: TextureId } | undefined;
  /** The bake pass runs this frame. */
  bakeNow: boolean;
  generation: number;
  bodyGuid: string;
  /** Which state textures hold a completed step of this generation. */
  readonly written: boolean[];
  /** Shallow: the state holding the latest step. */
  latest: number;
  /** Grid centre of the state the field is derived from. */
  readonly centerXZ: [number, number];
  readonly extentXZ: [number, number];
  /** Steps planned for this frame are `steps[0 .. stepCount)`. */
  readonly steps: PlannedStep[];
  stepCount: number;
  /** This frame's force image, with forces of earlier step-less frames; eight floats each. */
  readonly forces: Float32Array;
  forceCount: number;
  bed: WaterFluidBed | undefined;
  fieldSource: number;
  readonly fieldUniform: Float32Array;
  readonly fieldBytes: Uint8Array;
}

const clamp01 = (value: number): number => Math.min(Math.max(value, 0), 1);
const stateFormat = (recipe: WaterFluidFrame['instance']['recipe']): StateFormat =>
  recipe.targets.height.format === 'rgba32float' ? 'rgba32float' : 'rgba16float';

type FluidRecipe = WaterFluidFrame['instance']['recipe'];

/** The frame's impulses, then its sources and sinks, in their blocks of a grid step. */
function writeGridImpulsesAndSources(
  uniform: Float32Array,
  grid: WaterFluidGrid,
  impulses: number,
  dt: number,
): void {
  for (let at = 0; at < impulses; at++) {
    const impulse = grid.impulses[at] as WaterFluidGrid['impulses'][number];
    const base = STEP_HEADER_FLOATS + at * 8;
    uniform[base] = impulse[0];
    uniform[base + 1] = impulse[1];
    uniform[base + 2] = impulse[2];
    uniform[base + 3] = impulse[3];
    uniform[base + 4] = impulse[4];
  }
  for (let at = 0; at < grid.sources.length; at++) {
    const source = grid.sources[at] as WaterFluidGridSource;
    const base = STEP_SOURCE_BASE + at * 12;
    const sink = source.kind === 'sink';
    const moving = source.velocityXZ[0] !== 0 || source.velocityXZ[1] !== 0;
    const push = sink || !moving ? 0 : source.additiveVelocity ? dt : 1;
    uniform[base] = source.centerXZ[0];
    uniform[base + 1] = source.centerXZ[1];
    uniform[base + 2] = source.halfExtentXZ[0];
    uniform[base + 3] = source.halfExtentXZ[1];
    uniform[base + 4] = Math.cos(source.yawRadians);
    uniform[base + 5] = Math.sin(source.yawRadians);
    uniform[base + 6] = sink ? 1 : 0;
    uniform[base + 7] = sink ? Math.exp(-source.drainPerSecond * dt) : source.levelY - grid.levelY;
    uniform[base + 8] = source.velocityXZ[0] * push;
    uniform[base + 9] = source.velocityXZ[1] * push;
    uniform[base + 10] = push === 0 ? 0 : source.additiveVelocity ? 1 : 2;
  }
}

/** Rigid bodies standing in the grid, relative to its level; returns how many were written. */
function writeGridColliders(uniform: Float32Array, grid: WaterFluidGrid): number {
  const colliders = Math.min(grid.colliders.length, MAX_WATER_FLUID_COLLIDERS);
  for (let at = 0; at < colliders; at++) {
    const collider = grid.colliders[at] as WaterFluidGridCollider;
    const base = STEP_COLLIDER_BASE + at * 8;
    uniform[base] = collider.centerXZ[0];
    uniform[base + 1] = collider.centerXZ[1];
    uniform[base + 2] = collider.halfExtentXZ[0];
    uniform[base + 3] = collider.halfExtentXZ[1];
    uniform[base + 4] = collider.bottomY - grid.levelY;
    uniform[base + 5] = collider.topY - grid.levelY;
    uniform[base + 6] = collider.round ? 1 : 0;
  }
  return colliders;
}

function writeGridFieldUniform(
  instance: Instance,
  grid: WaterFluidGrid,
  texelX: number,
  texelZ: number,
  levelOffset: number,
): void {
  const field = instance.fieldUniform;
  field[0] = instance.written[instance.fieldSource] ? 1 : 0;
  field[1] = 1 / (2 * texelX);
  field[2] = 1 / (2 * texelZ);
  field[3] = grid.dryDepthM;
  field[4] = instance.centerXZ[0];
  field[5] = instance.centerXZ[1];
  field[6] = instance.extentXZ[0];
  field[7] = instance.extentXZ[1];
  field[8] = instance.bed?.minX ?? 0;
  field[9] = instance.bed?.minZ ?? 0;
  field[10] = instance.bed?.invSpanX ?? 0;
  field[11] = instance.bed?.invSpanZ ?? 0;
  field[12] = instance.bed === undefined ? 0 : 1;
  field[13] = grid.restDepthM;
  field[14] = levelOffset;
}

/** Words 8..31 of a shallow-water step. */
function writeShallowStepUniform(
  uniform: Float32Array,
  instance: Instance,
  recipe: FluidRecipe,
  dt: number,
  texelX: number,
  levelOffset: number,
): void {
  const parameters = recipe.parameters;
  const gravity = parameters.gravityMPerSecSquared;
  uniform[8] = (gravity * dt) / texelX;
  uniform[9] = Math.exp(-parameters.fluidDampingPerSecond * dt);
  uniform[10] = (0.25 * texelX) / dt;
  uniform[11] = dt / texelX;
  uniform[13] = instance.bed === undefined ? 0 : 1;
  uniform[15] = parameters.constantWaterDepthM;
  uniform[16] = parameters.shallowEdgeLengthM;
  // Keeps the gravity wave at half a texel per step whatever the recipe's depth.
  uniform[17] = gravity > 0 ? (0.25 * texelX * texelX) / (gravity * dt * dt) : 1e9;
  uniform[18] = parameters.evaporationMPerSecond * dt;
  uniform[19] = 1 - Math.exp(-parameters.shallowFadingBackPerSecond * dt);
  uniform[20] = recipe.shallowFoamEnabled ? parameters.shallowFoamInjection * dt : 0;
  uniform[21] = 1 / parameters.shallowVelocityForFoamMPerSecond;
  uniform[22] = parameters.shallowFoamSlopeMinimum;
  uniform[23] = 1 / parameters.shallowFoamSlopeRange;
  uniform[24] = instance.bed?.minX ?? 0;
  uniform[25] = instance.bed?.minZ ?? 0;
  uniform[26] = instance.bed?.invSpanX ?? 0;
  uniform[27] = instance.bed?.invSpanZ ?? 0;
  uniform[28] = Math.exp(-parameters.shallowFoamFadePerSecond * dt);
  uniform[29] = levelOffset;
  uniform[30] = texelX;
  uniform[31] = 0;
  uniform[STEP_TAIL_BASE] = 0;
}

/** The uniform the published normal and foam field is resolved with. */
function writeFluidFieldUniform(
  instance: Instance,
  parameters: FluidRecipe['parameters'],
  shallow: boolean,
  texelX: number,
  texelZ: number,
  levelOffset: number,
): void {
  const field = instance.fieldUniform;
  const scale = shallow ? parameters.shallowNormalHeightScale : parameters.normalHeightScale;
  // A shallow instance without a step yet still publishes its rest surface: zero everywhere.
  field[0] = instance.written[instance.fieldSource] ? 1 : 0;
  field[1] = scale / (2 * texelX);
  field[2] = scale / (2 * texelZ);
  field[3] = parameters.shallowEdgeLengthM;
  field[4] = instance.centerXZ[0];
  field[5] = instance.centerXZ[1];
  field[6] = instance.extentXZ[0];
  field[7] = instance.extentXZ[1];
  field[8] = instance.bed?.minX ?? 0;
  field[9] = instance.bed?.minZ ?? 0;
  field[10] = instance.bed?.invSpanX ?? 0;
  field[11] = instance.bed?.invSpanZ ?? 0;
  field[12] = instance.bed === undefined ? 0 : 1;
  field[13] = parameters.constantWaterDepthM;
  field[14] = levelOffset;
}

function registerFluidComputeShaders(
  assets: KernelAssetApi,
): Result<Map<string, ShaderProgramId>, KernelError> {
  const programs = new Map<string, ShaderProgramId>();
  for (const [label, code] of [
    ['ripple-field', WGSL_RIPPLE_FIELD],
    ['shallow-field', WGSL_SHALLOW_FIELD],
    ['bake', WGSL_BAKE],
    ...STATE_FORMATS.flatMap((format) => [
      [`ripple.${format}`, rippleWgsl(format)],
      [`shallow.${format}`, shallowWgsl(format)],
    ]),
  ] as [string, string][]) {
    const program = assets.registerShaderProgram({
      code,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${WATER_FLUID_KERNEL_FEATURE}.${label}`,
    });
    if (!program.ok) {
      for (const id of programs.values()) assets.destroyShaderProgram(id);
      return program;
    }
    programs.set(label, program.value);
  }
  return ok(programs);
}

function registerFluidRasterShaders(
  assets: KernelAssetApi,
  stateFormat: StateFormat,
  fieldFormat: StateFormat,
): Result<Map<string, ShaderProgramId>, KernelError> {
  const programs = new Map<string, ShaderProgramId>();
  const RIPPLE_FIELD_RASTER_SLOT = 'ripple-field-raster';
  const SHALLOW_FIELD_RASTER_SLOT = 'shallow-field-raster';
  const specs: readonly {
    readonly key: string;
    readonly code: string;
    readonly colorFormats: readonly GPUTextureFormat[];
  }[] = [
    { key: 'ripple-raster', code: rippleRasterWgsl(), colorFormats: [stateFormat] },
    { key: 'shallow-raster', code: shallowRasterWgsl(), colorFormats: [stateFormat] },
    { key: RIPPLE_FIELD_RASTER_SLOT, code: WGSL_RIPPLE_FIELD_RASTER, colorFormats: [fieldFormat] },
    {
      key: SHALLOW_FIELD_RASTER_SLOT,
      code: WGSL_SHALLOW_FIELD_RASTER,
      colorFormats: [fieldFormat],
    },
    { key: 'bake-raster', code: WGSL_BAKE_RASTER, colorFormats: [fieldFormat, fieldFormat] },
  ];
  for (const spec of specs) {
    const program = assets.registerShaderProgram({
      code: spec.code,
      vertexEntryPoint: 'vs_fullscreen',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: spec.colorFormats,
      primitiveTopology: 'triangle-list',
      label: `${WATER_FLUID_KERNEL_FEATURE}.${spec.key}`,
    });
    if (!program.ok) {
      for (const id of programs.values()) assets.destroyShaderProgram(id);
      return program;
    }
    programs.set(spec.key, program.value);
  }
  return ok(programs);
}

function createDisabledFluidFeatureHandle(): WaterFluidKernelFeatureHandle {
  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: WATER_FLUID_KERNEL_FEATURE,
    stage: 'before-shadow',
    enabled: false,
    install() {
      return ok(undefined);
    },
  };
  return {
    mode: 'disabled',
    feature,
    setFrames(frames, _bed, grids = NO_GRIDS) {
      return {
        accepted: [],
        acceptedGrids: [],
        refused: [
          ...frames.map((frame) => ({
            instanceId: frame.instance.instanceId,
            reason: 'capability-unsupported' as const,
          })),
          ...grids.map((grid) => ({
            instanceId: grid.id,
            reason: 'capability-unsupported' as const,
          })),
        ],
      };
    },
    bake: () => undefined,
    releaseBake: () => {},
    field: () => undefined,
    inspect: () => ({
      mode: 'disabled',
      stateFormat: 'none',
      instances: 0,
      bytes: 0,
      stepsExecuted: 0,
      impulsesQueued: 0,
      impulsesDropped: 0,
      restarts: 0,
    }),
    dispose: () => {},
  };
}

interface FluidRasterSlotHandles {
  readonly bed: KernelGraphTextureHandle;
  readonly source: KernelGraphTextureHandle;
  readonly target: KernelGraphTextureHandle;
  readonly bakeGrid: KernelGraphTextureHandle;
  readonly bakeNormal: KernelGraphTextureHandle;
}

function installFluidRasterStepPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  slot: number,
  index: number,
  bed: KernelGraphTextureHandle,
  read: KernelGraphTextureHandle,
  previous: KernelGraphTextureHandle,
  write: KernelGraphTextureHandle,
  bySlot: readonly (Instance | undefined)[],
  shader: (label: string) => ShaderProgramId,
  onStepExecuted: () => void,
): Result<void, KernelError> {
  let rippleBindings: BindingSetId | 0 = 0;
  const ripplePass = builder.addRasterPass(`${WATER_FLUID_RIPPLE_RASTER_LABEL}.${slot}.${index}`, {
    reads: [read, previous],
    colorAttachments: [
      { target: write, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    when: () => bySlot[slot]?.solver === 'ripple' && index < (bySlot[slot]?.stepCount ?? 0),
    prepare(_frame, res) {
      const step = bySlot[slot]?.steps[index];
      if (step === undefined) return;
      const slice = res.writeUniform(step.bytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, 1, read);
      res.bindTexture(b, 2, previous);
      rippleBindings = b.finish();
    },
    encode(pass) {
      if (bySlot[slot] === undefined || rippleBindings === 0) return;
      pass.drawFullscreen(shader('ripple-raster'), rippleBindings);
      onStepExecuted();
    },
  });
  if (!ripplePass.ok) return ripplePass;

  let shallowBindings: BindingSetId | 0 = 0;
  const shallowPass = builder.addRasterPass(
    `${WATER_FLUID_SHALLOW_RASTER_LABEL}.${slot}.${index}`,
    {
      reads: [read, bed],
      colorAttachments: [
        { target: write, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      when: () => bySlot[slot]?.solver === 'shallow' && index < (bySlot[slot]?.stepCount ?? 0),
      prepare(_frame, res) {
        const step = bySlot[slot]?.steps[index];
        if (step === undefined) return;
        const slice = res.writeUniform(step.bytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        res.bindTexture(b, 1, read);
        res.bindTexture(b, 2, bed);
        shallowBindings = b.finish();
      },
      encode(pass) {
        if (bySlot[slot] === undefined || shallowBindings === 0) return;
        pass.drawFullscreen(shader('shallow-raster'), shallowBindings);
        onStepExecuted();
      },
    },
  );
  return shallowPass;
}

function installFluidRasterPackAndBakePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  slot: number,
  handles: FluidRasterSlotHandles,
  bySlot: readonly (Instance | undefined)[],
  shader: (label: string) => ShaderProgramId,
): Result<void, KernelError> {
  let packBindings: BindingSetId | 0 = 0;
  const packPass = builder.addRasterPass(`${WATER_FLUID_PACK_RASTER_LABEL}.${slot}`, {
    reads: [handles.source, handles.bed],
    colorAttachments: [
      { target: handles.target, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    when: () => bySlot[slot] !== undefined,
    prepare(_frame, res) {
      const instance = bySlot[slot];
      if (instance === undefined) return;
      const slice = res.writeUniform(instance.fieldBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, 1, handles.source);
      if (instance.solver === 'shallow') res.bindTexture(b, 2, handles.bed);
      packBindings = b.finish();
    },
    encode(pass) {
      const instance = bySlot[slot];
      if (instance === undefined || packBindings === 0) return;
      pass.drawFullscreen(shader(`${instance.solver}-field-raster`), packBindings);
    },
  });
  if (!packPass.ok) return packPass;

  let bakeBindings: BindingSetId | 0 = 0;
  return builder.addRasterPass(`${WATER_FLUID_BAKE_RASTER_LABEL}.${slot}`, {
    reads: [handles.source, handles.bed],
    colorAttachments: [
      { target: handles.bakeGrid, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: handles.bakeNormal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 1, 1] },
    ],
    when: () => bySlot[slot]?.bakeNow === true,
    prepare(_frame, res) {
      const instance = bySlot[slot];
      if (instance === undefined) return;
      const slice = res.writeUniform(instance.fieldBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, 1, handles.source);
      res.bindTexture(b, 2, handles.bed);
      bakeBindings = b.finish();
    },
    encode(pass) {
      if (bySlot[slot] === undefined || bakeBindings === 0) return;
      pass.drawFullscreen(shader('bake-raster'), bakeBindings);
    },
  });
}

export function createWaterFluidKernelFeature(
  assets: KernelAssetApi,
  options: WaterFluidKernelFeatureOptions = {},
): Result<WaterFluidKernelFeatureHandle, KernelError> {
  const mode = resolveWaterFluidExecutionMode(options);
  if (mode === 'disabled') return ok(createDisabledFluidFeatureHandle());

  const isRaster = mode === 'raster';
  const stateUsage = isRaster ? STATE_USAGE_RASTER : STATE_USAGE_COMPUTE;
  const rasterStateFormat: StateFormat =
    options.rgba32floatRenderable === true ? 'rgba32float' : 'rgba16float';
  const rasterFieldFormat: StateFormat =
    options.rgba16floatRenderable === false && options.rgba32floatRenderable === true
      ? 'rgba32float'
      : 'rgba16float';
  const effectiveStateFormat = (requested: StateFormat): StateFormat =>
    isRaster ? rasterStateFormat : requested;
  const fieldFormatCode =
    isRaster && rasterFieldFormat === 'rgba32float'
      ? TEXTURE_FORMAT_RGBA32_FLOAT
      : TEXTURE_FORMAT_RGBA16_FLOAT;

  const programsRes = isRaster
    ? registerFluidRasterShaders(assets, rasterStateFormat, rasterFieldFormat)
    : registerFluidComputeShaders(assets);
  if (!programsRes.ok) return programsRes;
  const programs = programsRes.value;
  const shader = (label: string): ShaderProgramId => programs.get(label) as ShaderProgramId;

  const instances = new Map<string, Instance>();
  const bySlot: (Instance | undefined)[] = new Array(MAX_WATER_FLUID_INSTANCES).fill(undefined);
  let stepsExecuted = 0;
  let impulsesQueued = 0;
  let impulsesDropped = 0;
  let restarts = 0;

  const releaseBake = (instance: Instance): void => {
    if (instance.bake === undefined) return;
    assets.destroyTexture(instance.bake.grid);
    assets.destroyTexture(instance.bake.normal);
    instance.bake = undefined;
    instance.bakeNow = false;
  };
  const ensureBake = (instance: Instance): boolean => {
    if (instance.bake !== undefined) return true;
    const make = (label: string) =>
      assets.createTexture({
        width: instance.width,
        height: instance.height,
        format: fieldFormatCode,
        usage: stateUsage,
        label: `${WATER_FLUID_KERNEL_FEATURE}.${instance.slot}.bake.${label}`,
      });
    const grid = make('grid');
    if (!grid.ok) return false;
    const normal = make('normal');
    if (!normal.ok) {
      assets.destroyTexture(grid.value);
      return false;
    }
    instance.bake = { grid: grid.value, normal: normal.value };
    return true;
  };

  const release = (instance: Instance): void => {
    releaseBake(instance);
    for (const state of instance.states) assets.destroyTexture(state);
    assets.destroyTexture(instance.field);
    bySlot[instance.slot] = undefined;
  };

  const create = (
    slot: number,
    solver: Solver,
    format: StateFormat,
    width: number,
    height: number,
  ): Instance | undefined => {
    const made: TextureId[] = [];
    const states = solver === 'ripple' ? 3 : 2;
    for (let index = 0; index <= states; index++) {
      const texture = assets.createTexture({
        width,
        height,
        format:
          index < states
            ? format === 'rgba32float'
              ? TEXTURE_FORMAT_RGBA32_FLOAT
              : TEXTURE_FORMAT_RGBA16_FLOAT
            : fieldFormatCode,
        usage: stateUsage,
        label: `${WATER_FLUID_KERNEL_FEATURE}.${slot}.${index === states ? 'field' : `state${index}`}`,
      });
      if (!texture.ok) {
        for (const id of made) assets.destroyTexture(id);
        return undefined;
      }
      made.push(texture.value);
    }
    const fieldUniform = new Float32Array(FIELD_FLOATS);
    return {
      slot,
      solver,
      format,
      width,
      height,
      states: made.slice(0, states),
      field: made[states] as TextureId,
      grid: false,
      bake: undefined,
      bakeNow: false,
      generation: -1,
      bodyGuid: '',
      written: new Array(states).fill(false),
      latest: 0,
      centerXZ: [0, 0],
      extentXZ: [1, 1],
      steps: [],
      stepCount: 0,
      forces: new Float32Array(MAX_WATER_FLUID_IMPULSES * 8),
      forceCount: 0,
      bed: undefined,
      fieldSource: 0,
      fieldUniform,
      fieldBytes: new Uint8Array(fieldUniform.buffer),
    };
  };

  /** Impulses wait in the instance until a step takes them; past capacity they are counted. */
  const queueImpulses = (instance: Instance, frame: WaterFluidFrame): void => {
    for (const impulse of frame.impulses) {
      if (instance.forceCount === MAX_WATER_FLUID_IMPULSES) {
        impulsesDropped++;
        continue;
      }
      impulsesQueued++;
      const base = instance.forceCount++ * 8;
      instance.forces[base] = impulse.positionM[0];
      instance.forces[base + 1] = impulse.positionM[2];
      instance.forces[base + 2] = impulse.radiusM;
      instance.forces[base + 3] = impulse.heightDeltaM;
      instance.forces[base + 4] = impulse.foamStrength;
    }
  };

  const plan = (instance: Instance, frame: WaterFluidFrame, bed: WaterFluidBed | undefined) => {
    const recipe = frame.instance.recipe;
    const parameters = recipe.parameters;
    if (instance.generation !== frame.simulationGeneration || frame.initialize) {
      instance.generation = frame.simulationGeneration;
      restarts++;
      instance.written.fill(false);
      instance.forceCount = 0;
    }
    instance.grid = false;
    instance.bakeNow = false;
    instance.bodyGuid = frame.instance.bodyGuid;
    instance.bed = recipe.terrainMode === 'water-info' ? bed : undefined;
    instance.extentXZ[0] = recipe.gridExtentM[0];
    instance.extentXZ[1] = recipe.gridExtentM[1];
    const texelX = instance.extentXZ[0] / instance.width;
    const texelZ = instance.extentXZ[1] / instance.height;
    const shallow = instance.solver === 'shallow';
    const current = shallow ? instance.latest : frame.roles.current;
    if (frame.steps.length === 0 && !instance.written[current]) {
      instance.centerXZ[0] = Math.round(frame.previousFrameCenterM[0] / texelX) * texelX;
      instance.centerXZ[1] = Math.round(frame.previousFrameCenterM[2] / texelZ) * texelZ;
    }
    queueImpulses(instance, frame);
    const centerY = frame.instance.centerM[1];
    const levelOffset = instance.bed === undefined ? 0 : centerY - instance.bed.levelY;
    instance.stepCount = frame.steps.length;
    for (let index = 0; index < frame.steps.length; index++) {
      const step = frame.steps[index] as (typeof frame.steps)[number];
      let planned = instance.steps[index];
      if (planned === undefined) {
        const floats = new Float32Array(STEP_FLOATS);
        planned = {
          read: 0,
          previous: 0,
          write: 0,
          uniform: floats,
          bytes: new Uint8Array(floats.buffer),
        };
        instance.steps[index] = planned;
      }
      const uniform = planned.uniform;
      const read = shallow ? instance.latest : step.before.current;
      const previous = shallow ? read : step.before.previous;
      const write = shallow ? 1 - instance.latest : step.after.current;
      // Every state sits on the world texel lattice, so a slowly moving centre scrolls the
      // grid by whole texels when it crosses one and loses nothing in between.
      const cellX = Math.round(step.centerM[0] / texelX);
      const cellZ = Math.round(step.centerM[2] / texelZ);
      uniform[0] = cellX * texelX;
      uniform[1] = cellZ * texelZ;
      uniform[2] = instance.extentXZ[0];
      uniform[3] = instance.extentXZ[1];
      uniform[4] = cellX - Math.round(step.previousCenterM[0] / texelX);
      uniform[5] = cellZ - Math.round(step.previousCenterM[2] / texelZ);
      uniform[6] = cellX - Math.round(step.previous2CenterM[0] / texelX);
      uniform[7] = cellZ - Math.round(step.previous2CenterM[2] / texelZ);
      uniform[12] = instance.written[read] ? 1 : 0;
      uniform[14] = instance.forceCount;
      if (shallow) {
        writeShallowStepUniform(uniform, instance, recipe, step.dt, texelX, levelOffset);
        instance.latest = write;
      } else {
        uniform[8] = 0.5 * clamp01(parameters.travelSpeed);
        uniform[9] = clamp01(1 - parameters.rippleDamping);
        uniform[10] = clamp01(parameters.rippleFoamDamping);
        uniform[13] = instance.written[previous] ? 1 : 0;
      }
      uniform.set(instance.forces.subarray(0, instance.forceCount * 8), STEP_HEADER_FLOATS);
      planned.read = read;
      planned.previous = previous;
      planned.write = write;
      instance.written[write] = true;
      instance.centerXZ[0] = uniform[0] as number;
      instance.centerXZ[1] = uniform[1] as number;
    }
    if (frame.steps.length > 0) instance.forceCount = 0;
    instance.fieldSource = shallow ? instance.latest : frame.roles.current;
    writeFluidFieldUniform(instance, parameters, shallow, texelX, texelZ, levelOffset);
  };

  const planGrid = (instance: Instance, grid: WaterFluidGrid, bed: WaterFluidBed | undefined) => {
    if (instance.generation !== grid.generation || grid.reset) {
      instance.generation = grid.generation;
      restarts++;
      instance.written.fill(false);
    }
    instance.grid = true;
    instance.bakeNow = grid.bake && ensureBake(instance);
    instance.bodyGuid = grid.bodyGuid;
    instance.bed = grid.useBed ? bed : undefined;
    instance.extentXZ[0] = grid.extentXZ[0];
    instance.extentXZ[1] = grid.extentXZ[1];
    const texelX = instance.extentXZ[0] / instance.width;
    const texelZ = instance.extentXZ[1] / instance.height;
    const cellX = Math.round(grid.centerXZ[0] / texelX);
    const cellZ = Math.round(grid.centerXZ[1] / texelZ);
    const lastX = Math.round(instance.centerXZ[0] / texelX);
    const lastZ = Math.round(instance.centerXZ[1] / texelZ);
    const levelOffset = instance.bed === undefined ? 0 : grid.levelY - instance.bed.levelY;
    const dt = grid.dt;
    const impulses = Math.min(grid.impulses.length, MAX_WATER_FLUID_IMPULSES);
    impulsesDropped += grid.impulses.length - impulses;
    instance.stepCount = grid.steps;
    for (let index = 0; index < grid.steps; index++) {
      let planned = instance.steps[index];
      if (planned === undefined) {
        const floats = new Float32Array(STEP_FLOATS);
        planned = {
          read: 0,
          previous: 0,
          write: 0,
          uniform: floats,
          bytes: new Uint8Array(floats.buffer),
        };
        instance.steps[index] = planned;
      }
      const uniform = planned.uniform;
      const read = instance.latest;
      const write = 1 - read;
      uniform[0] = cellX * texelX;
      uniform[1] = cellZ * texelZ;
      uniform[2] = instance.extentXZ[0];
      uniform[3] = instance.extentXZ[1];
      // Only the first step of a frame reads a state laid out on the previous grid.
      uniform[4] = index === 0 ? cellX - lastX : 0;
      uniform[5] = index === 0 ? cellZ - lastZ : 0;
      uniform[8] = (grid.gravity * dt) / texelX;
      uniform[9] = Math.exp(-grid.velocityLossPerSecond * dt);
      uniform[10] = Math.min(grid.maximumVelocity, (0.25 * texelX) / dt);
      uniform[11] = dt / texelX;
      uniform[12] = instance.written[read] ? 1 : 0;
      uniform[13] = instance.bed === undefined ? 0 : 1;
      // Impulses and reservoir pushes act once per frame, on its first step.
      uniform[14] = index === 0 ? impulses : 0;
      uniform[15] = grid.restDepthM;
      uniform[16] = grid.dryDepthM;
      uniform[17] = Math.min(
        grid.maximumDepthM,
        grid.gravity > 0 ? (0.25 * texelX * texelX) / (grid.gravity * dt * dt) : 1e9,
      );
      uniform[18] = 0;
      uniform[19] = 0;
      uniform[20] = grid.foamInjectionPerSecond * dt;
      uniform[21] = 1 / Math.max(grid.foamSpeed, 1e-6);
      uniform[22] = grid.foamSlopeMinimum;
      uniform[23] = 1 / Math.max(grid.foamSlopeRange, 1e-6);
      uniform[24] = instance.bed?.minX ?? 0;
      uniform[25] = instance.bed?.minZ ?? 0;
      uniform[26] = instance.bed?.invSpanX ?? 0;
      uniform[27] = instance.bed?.invSpanZ ?? 0;
      uniform[28] = Math.exp(-grid.foamLossPerSecond * dt);
      uniform[29] = levelOffset;
      uniform[30] = texelX;
      uniform[31] = grid.sources.length;
      writeGridImpulsesAndSources(uniform, grid, impulses, dt);
      const colliders = writeGridColliders(uniform, grid);
      uniform[STEP_TAIL_BASE] = colliders;
      uniform[STEP_TAIL_BASE + 1] = COLLIDER_STIFFNESS;
      planned.read = read;
      planned.previous = read;
      planned.write = write;
      instance.written[write] = true;
      instance.latest = write;
      instance.centerXZ[0] = uniform[0] as number;
      instance.centerXZ[1] = uniform[1] as number;
    }
    if (!instance.written[instance.latest]) {
      instance.centerXZ[0] = cellX * texelX;
      instance.centerXZ[1] = cellZ * texelZ;
    }
    instance.fieldSource = instance.latest;
    writeGridFieldUniform(instance, grid, texelX, texelZ, levelOffset);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: WATER_FLUID_KERNEL_FEATURE,
    stage: 'before-shadow',
    enabled: false,
    install(builder) {
      for (let slot = 0; slot < MAX_WATER_FLUID_INSTANCES; slot++) {
        const importStateFormat: 'rgba16float' | 'rgba32float' = isRaster
          ? rasterStateFormat
          : 'rgba16float';
        const importFieldFormat: 'rgba16float' | 'rgba32float' = isRaster
          ? rasterFieldFormat
          : 'rgba16float';
        const imported = (
          label: string,
          pick: (instance: Instance) => TextureId | undefined,
          format: 'rgba16float' | 'rgba32float' | 'rgba8unorm' = importStateFormat,
        ) =>
          builder.importTexture(
            `${WATER_FLUID_KERNEL_FEATURE}.${slot}.${label}`,
            { format },
            (frame) => {
              const instance = bySlot[slot];
              return (instance && pick(instance)) ?? frame.defaultWhiteTexture;
            },
          );
        const bed = imported('bed', (instance) => instance.bed?.texture, 'rgba8unorm');
        if (!bed.ok) return bed;
        for (let index = 0; index < MAX_WATER_FLUID_STEPS; index++) {
          const state = (which: 'read' | 'previous' | 'write') =>
            imported(`step${index}.${which}`, (instance) => {
              const step = index < instance.stepCount ? instance.steps[index] : undefined;
              return step === undefined ? undefined : instance.states[step[which]];
            });
          const read = state('read');
          if (!read.ok) return read;
          const previous = state('previous');
          if (!previous.ok) return previous;
          const write = state('write');
          if (!write.ok) return write;
          if (isRaster) {
            const stepRes = installFluidRasterStepPasses(
              builder,
              slot,
              index,
              bed.value,
              read.value,
              previous.value,
              write.value,
              bySlot,
              shader,
              () => {
                stepsExecuted++;
              },
            );
            if (!stepRes.ok) return stepRes;
            continue;
          }
          let bindings: BindingSetId | 0 = 0;
          const pass = builder.addComputePass(
            `${WATER_FLUID_KERNEL_FEATURE}.${slot}.step${index}`,
            {
              textureReads: [read.value, previous.value, bed.value],
              textureWrites: [write.value],
              when: () => index < (bySlot[slot]?.stepCount ?? 0),
              prepare(_frame, res) {
                const instance = bySlot[slot];
                const step = instance?.steps[index];
                if (instance === undefined || step === undefined) return;
                const slice = res.writeUniform(step.bytes);
                const b = res.beginBindingSet();
                b.bindUniformSlice(0, slice.offset, slice.length);
                res.bindTexture(b, 1, read.value);
                if (instance.solver === 'ripple') res.bindTexture(b, 2, previous.value);
                res.bindTexture(b, 3, write.value);
                if (instance.solver === 'shallow') res.bindTexture(b, 4, bed.value);
                bindings = b.finish();
              },
              encode(pass) {
                const instance = bySlot[slot];
                if (instance === undefined || bindings === 0) return;
                pass.dispatch(
                  shader(`${instance.solver}.${instance.format}`),
                  bindings,
                  0,
                  0,
                  Math.ceil(instance.width / 8),
                  Math.ceil(instance.height / 8),
                  1,
                );
                stepsExecuted++;
              },
            },
          );
          if (!pass.ok) return pass;
        }
        const source = imported(
          'field.source',
          (instance) => instance.states[instance.fieldSource],
        );
        if (!source.ok) return source;
        const target = imported('field.target', (instance) => instance.field, importFieldFormat);
        if (!target.ok) return target;
        const bakeGrid = imported(
          'bake.grid',
          (instance) => instance.bake?.grid,
          importFieldFormat,
        );
        if (!bakeGrid.ok) return bakeGrid;
        const bakeNormal = imported(
          'bake.normal',
          (instance) => instance.bake?.normal,
          importFieldFormat,
        );
        if (!bakeNormal.ok) return bakeNormal;
        if (isRaster) {
          const rasterTail = installFluidRasterPackAndBakePasses(
            builder,
            slot,
            {
              bed: bed.value,
              source: source.value,
              target: target.value,
              bakeGrid: bakeGrid.value,
              bakeNormal: bakeNormal.value,
            },
            bySlot,
            shader,
          );
          if (!rasterTail.ok) return rasterTail;
          continue;
        }
        let bindings: BindingSetId | 0 = 0;
        const pass = builder.addComputePass(`${WATER_FLUID_KERNEL_FEATURE}.${slot}.field`, {
          textureReads: [source.value, bed.value],
          textureWrites: [target.value],
          when: () => bySlot[slot] !== undefined,
          prepare(_frame, res) {
            const instance = bySlot[slot];
            if (instance === undefined) return;
            const slice = res.writeUniform(instance.fieldBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(b, 1, source.value);
            res.bindTexture(b, 2, target.value);
            if (instance.solver === 'shallow') res.bindTexture(b, 3, bed.value);
            bindings = b.finish();
          },
          encode(pass) {
            const instance = bySlot[slot];
            if (instance === undefined || bindings === 0) return;
            pass.dispatch(
              shader(`${instance.solver}-field`),
              bindings,
              0,
              0,
              Math.ceil(instance.width / 8),
              Math.ceil(instance.height / 8),
              1,
            );
          },
        });
        if (!pass.ok) return pass;
        let bakeBindings: BindingSetId | 0 = 0;
        const bake = builder.addComputePass(`${WATER_FLUID_KERNEL_FEATURE}.${slot}.bake`, {
          textureReads: [source.value, bed.value],
          textureWrites: [bakeGrid.value, bakeNormal.value],
          when: () => bySlot[slot]?.bakeNow === true,
          prepare(_frame, res) {
            const instance = bySlot[slot];
            if (instance === undefined) return;
            const slice = res.writeUniform(instance.fieldBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(b, 1, source.value);
            res.bindTexture(b, 2, bakeGrid.value);
            res.bindTexture(b, 3, bed.value);
            res.bindTexture(b, 4, bakeNormal.value);
            bakeBindings = b.finish();
          },
          encode(pass) {
            const instance = bySlot[slot];
            if (instance === undefined || bakeBindings === 0) return;
            pass.dispatch(
              shader('bake'),
              bakeBindings,
              0,
              0,
              Math.ceil(instance.width / 8),
              Math.ceil(instance.height / 8),
              1,
            );
          },
        });
        if (!bake.ok) return bake;
      }
      return ok(undefined);
    },
  };

  return ok({
    mode,
    feature,
    setFrames(frames, bed, grids = NO_GRIDS) {
      const accepted: WaterFluidFrame[] = [];
      const acceptedGrids: string[] = [];
      const gridRefusal = (grid: WaterFluidGrid): WaterFluidRefusal | undefined =>
        grid.steps > MAX_WATER_FLUID_STEPS
          ? 'step-capacity'
          : grid.sources.length > MAX_WATER_FLUID_SOURCES
            ? 'source-capacity'
            : undefined;
      const refused: { instanceId: string; reason: WaterFluidRefusal }[] = [];
      const admissible = (frame: WaterFluidFrame): WaterFluidRefusal | undefined => {
        const recipe = frame.instance.recipe;
        if (recipe.solverMode === 'shallow' && recipe.configurationVersion !== 2)
          return 'solver-unsupported';
        return frame.steps.length > MAX_WATER_FLUID_STEPS ? 'step-capacity' : undefined;
      };
      /** The instance of this id, created in a free slot when new; or why it cannot be. */
      const obtain = (
        id: string,
        solver: Parameters<typeof create>[1],
        format: Parameters<typeof create>[2],
        width: number,
        height: number,
      ): Instance | WaterFluidRefusal => {
        const existing = instances.get(id);
        if (existing !== undefined) return existing;
        const slot = bySlot.indexOf(undefined);
        if (slot < 0) return 'instance-capacity';
        const created = create(slot, solver, format, width, height);
        if (created === undefined) return 'texture-failed';
        bySlot[slot] = created;
        instances.set(id, created);
        return created;
      };
      // Retire first, so an instance that left frees its slot for one that arrives this frame.
      const retireDeparted = (): void => {
        const gridStateFmt = effectiveStateFormat('rgba32float');
        for (const [id, instance] of instances) {
          const grid = grids.find((candidate) => candidate.id === id);
          if (
            grid !== undefined &&
            gridRefusal(grid) === undefined &&
            instance.solver === 'shallow' &&
            instance.format === gridStateFmt &&
            instance.width === grid.resolution[0] &&
            instance.height === grid.resolution[1]
          )
            continue;
          const frame = frames.find((candidate) => candidate.instance.instanceId === id);
          const recipe = frame?.instance.recipe;
          if (
            frame !== undefined &&
            recipe !== undefined &&
            admissible(frame) === undefined &&
            instance.solver === recipe.solverMode &&
            instance.format === effectiveStateFormat(stateFormat(recipe)) &&
            instance.width === recipe.resolution[0] &&
            instance.height === recipe.resolution[1]
          )
            continue;
          release(instance);
          instances.delete(id);
        }
      };
      retireDeparted();
      for (const frame of frames) {
        const id = frame.instance.instanceId;
        const reason = admissible(frame);
        if (reason !== undefined) {
          refused.push({ instanceId: id, reason });
          continue;
        }
        const recipe = frame.instance.recipe;
        const instance = obtain(
          id,
          recipe.solverMode,
          effectiveStateFormat(stateFormat(recipe)),
          recipe.resolution[0],
          recipe.resolution[1],
        );
        if (typeof instance === 'string') {
          refused.push({ instanceId: id, reason: instance });
          continue;
        }
        plan(instance, frame, bed?.(frame.instance.bodyGuid));
        accepted.push(frame);
      }
      for (const grid of grids) {
        const reason = gridRefusal(grid);
        if (reason !== undefined) {
          refused.push({ instanceId: grid.id, reason });
          continue;
        }
        const instance = obtain(
          grid.id,
          'shallow',
          effectiveStateFormat('rgba32float'),
          grid.resolution[0],
          grid.resolution[1],
        );
        if (typeof instance === 'string') {
          refused.push({ instanceId: grid.id, reason: instance });
          continue;
        }
        planGrid(instance, grid, bed?.(grid.bodyGuid));
        acceptedGrids.push(grid.id);
      }
      return { accepted, acceptedGrids, refused };
    },
    bake(id) {
      const instance = instances.get(id);
      return instance?.bake === undefined || !instance.bakeNow
        ? undefined
        : { ...instance.bake, width: instance.width, height: instance.height };
    },
    releaseBake(id) {
      const instance = instances.get(id);
      if (instance !== undefined) releaseBake(instance);
    },
    field(bodyGuid) {
      let found: Instance | undefined;
      for (const instance of instances.values())
        if (instance.bodyGuid === bodyGuid && (found === undefined || instance.grid))
          found = instance;
      return found === undefined
        ? undefined
        : { texture: found.field, centerXZ: found.centerXZ, extentXZ: found.extentXZ };
    },
    inspect() {
      let bytes = 0;
      const fieldTexelBytes = isRaster && rasterFieldFormat === 'rgba32float' ? 16 : 8;
      for (const instance of instances.values())
        bytes +=
          instance.width *
          instance.height *
          (fieldTexelBytes +
            (instance.bake === undefined ? 0 : fieldTexelBytes * 2) +
            instance.states.length * (instance.format === 'rgba32float' ? 16 : 8));
      return {
        mode,
        stateFormat: isRaster ? rasterStateFormat : 'rgba32float',
        instances: instances.size,
        bytes,
        stepsExecuted,
        impulsesQueued,
        impulsesDropped,
        restarts,
      };
    },
    dispose() {
      for (const instance of instances.values()) release(instance);
      instances.clear();
      for (const id of programs.values()) assets.destroyShaderProgram(id);
    },
  });
}
