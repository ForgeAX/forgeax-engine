// Spectral ocean field on the kernel render graph: a Phillips spectrum evolved in time and
// inverse-transformed every frame into a tiling height, normal and horizontal displacement.
//
//   spectrum (when its inputs change): h0(k) in RG and h0(-k) in BA, RGBA32F
//   2 log2 N butterfly passes: the first evolves the spectrum to the frame's time as it reads
//     it; height travels in RG and the horizontal displacement Dx + i Dz in BA, so one inverse
//     transform yields all three real fields
//   assemble: RGB signed +Y-up normal and A raw height in meters; displacement in a second
//     texture
//
// With `dispersive` input the spectrum pass is replaced by a gravity-wave step: the same texture
// holds the height coefficients and their rate, advanced from the previous frame's state, and an
// optional last pass copies a tile of heights for the water system's queries.
//
// The transform uses a positive twiddle exponent and no normalisation. Texel x holds the
// wavenumber index x - N / 2, which the assemble pass undoes with the sign (-1)^(x + y).

import {
  type BindingSetId,
  err,
  type KernelAssetApi,
  type KernelError,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_R32_FLOAT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';

export const WATER_OCEAN_FFT_KERNEL_FEATURE = 'kernel.water-ocean-fft';
/** Identity of the World ocean patch in render feature diagnostics. */
export const WATER_OCEAN_FEATURE_IDENTITY = 'water-ocean-patch';
/** The feature of a gravity-wave patch's visual normal detail field. */
export const WATER_OCEAN_VISUAL_KERNEL_FEATURE = 'kernel.water-ocean-visual-fft';
export const MIN_WATER_OCEAN_FFT_RESOLUTION = 16;
export const MAX_WATER_OCEAN_FFT_RESOLUTION = 1024;

export type WaterOceanFftExecutionMode = 'compute' | 'gerstner-fallback';

export interface WaterOceanFftKernelFeatureOptions {
  readonly name?: string | undefined;
  /** When `false` (WebGL2), skips FFT compute passes cleanly and reports `gerstner-fallback`. */
  readonly supportsCompute?: boolean | undefined;
}

const MAX_STAGES = 2 * Math.log2(MAX_WATER_OCEAN_FFT_RESOLUTION);
// COPY_SRC | TEXTURE_BINDING | STORAGE_BINDING. Copy source lets a host read a stage back.
const USAGE = 0x01 | 0x04 | 0x08;

const WGSL_SPECTRUM = /* wgsl */ `
struct Spectrum {
  a: vec4<f32>, // x = N, y = domain length m, z = gravity, w = Phillips amplitude
  b: vec4<f32>, // xy = wind direction (x, z), z = wind speed, w = wind alignment
  c: vec4<f32>, // x = noise texture bound, y = seed
};
@group(0) @binding(0) var<uniform> u: Spectrum;
@group(0) @binding(1) var t_noise: texture_2d<f32>;
@group(0) @binding(2) var out_spectrum: texture_storage_2d<rgba32float, write>;

fn ocean_hash(v: vec3<u32>) -> u32 {
  var h = v.x * 747796405u + v.y * 2891336453u + v.z * 277803737u + 1u;
  h = (h ^ (h >> 16u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  return h ^ (h >> 16u);
}

// Two uniform numbers in (0, 1] for a texel.
fn ocean_uniform(p: vec2<i32>) -> vec2<f32> {
  if (u.c.x > 0.5) {
    let dims = vec2<i32>(textureDimensions(t_noise, 0));
    let s = textureLoad(t_noise, ((p % dims) + dims) % dims, 0);
    return clamp(s.rg, vec2<f32>(1e-6), vec2<f32>(1.0));
  }
  let seed = u32(u.c.y);
  let a = ocean_hash(vec3<u32>(u32(p.x), u32(p.y), seed));
  let b = ocean_hash(vec3<u32>(u32(p.x), u32(p.y), seed + 7919u));
  return (vec2<f32>(f32(a >> 8u), f32(b >> 8u)) + vec2<f32>(1.0)) / 16777216.0;
}

fn ocean_gaussian(p: vec2<i32>) -> vec2<f32> {
  let v = ocean_uniform(p);
  let radius = sqrt(-2.0 * log(v.x));
  let angle = 6.283185307179586 * v.y;
  return radius * vec2<f32>(cos(angle), sin(angle));
}

fn ocean_h0(index: vec2<i32>, texel: vec2<i32>) -> vec2<f32> {
  let k = 6.283185307179586 * vec2<f32>(index) / u.a.y;
  let len = length(k);
  if (len < 1e-6) {
    return vec2<f32>(0.0);
  }
  let reach = u.b.z * u.b.z / max(u.a.z, 1e-6);
  let facing = abs(dot(k / len, u.b.xy));
  let phillips =
    u.a.w * exp(-1.0 / (len * reach * len * reach)) / (len * len * len * len) *
    pow(facing, 2.0 * u.b.w);
  return sqrt(max(phillips, 0.0) * 0.5) * ocean_gaussian(texel);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  let index = p - vec2<i32>(n / 2);
  // The texel that holds -k, so both halves of a pair draw the same random numbers.
  let mirror = (vec2<i32>(n) - p) % vec2<i32>(n);
  textureStore(out_spectrum, p, vec4<f32>(ocean_h0(index, p), ocean_h0(-index, mirror)));
}
`;

export const MAX_WATER_OCEAN_WAVE_IMPULSES = 64;
/** Planes of a query tile: the whole field and one per receiver. */
export const MAX_WATER_OCEAN_QUERY_PLANES = 33;
const MAX_QUERY_TILE = 128;

// Linear gravity waves at one reference depth, advanced per mode in the spectral domain. A texel
// holds the height coefficient in xy and its time derivative in zw, at wavenumber index
// `texel - N / 2`. Each mode turns exactly through `omega dt`; an impulse is a vertical-velocity
// profile `v (1 - r^2 / 2R^2) exp(-r^2 / 2R^2)`, the Laplacian of a Gaussian, whose mean is zero, so
// it adds no water. Its Fourier coefficients are analytic, and it is turned through its own age.
// An impulse with a negative radius is a change of height with the same profile, in metres.
const WGSL_EVOLVE = /* wgsl */ `
struct Evolve {
  a: vec4<f32>, // x = N, y = domain length m, z = gravity, w = reference depth m
  b: vec4<f32>, // x = dt s, y = damping per second, z = 1 starts from still water, w = impulse count
  impulses: array<vec4<f32>, 64>, // xy = centre from the first cell's centre m, z = radius m (negative: w is a height in m), w = velocity m/s
  ages: array<vec4<f32>, 16>, // seconds since each impulse, four per vector
};
@group(0) @binding(0) var<uniform> u: Evolve;
@group(0) @binding(1) var t_prev: texture_2d<f32>;
@group(0) @binding(2) var out_state: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  let index = p - vec2<i32>(n / 2);
  let k = 6.283185307179586 * vec2<f32>(index) / u.a.y;
  let len = length(k);
  // The mean stays zero, and the unpaired Nyquist row and column carry nothing.
  if (len < 1e-6 || p.x == 0 || p.y == 0) {
    textureStore(out_state, p, vec4<f32>(0.0));
    return;
  }
  let omega = sqrt(u.a.z * len * tanh(min(len * u.a.w, 20.0)));
  var s = vec4<f32>(0.0);
  if (u.b.z < 0.5) {
    s = textureLoad(t_prev, p, 0);
  }
  let turn = omega * u.b.x;
  let keep = exp(-u.b.y * u.b.x);
  var height = (s.xy * cos(turn) + s.zw * (sin(turn) / omega)) * keep;
  var rate = (s.zw * cos(turn) - s.xy * (omega * sin(turn))) * keep;
  let count = i32(u.b.w);
  for (var i = 0; i < count; i++) {
    let impulse = u.impulses[i];
    let age = u.ages[i / 4][i % 4];
    let r2 = impulse.z * impulse.z;
    let amplitude =
      impulse.w * 3.141592653589793 * r2 * r2 * len * len / (u.a.y * u.a.y) *
      exp(-0.5 * len * len * r2) * exp(-u.b.y * age);
    let phase = -dot(k, impulse.xy);
    let c = amplitude * vec2<f32>(cos(phase), sin(phase));
    if (impulse.z < 0.0) {
      height += c * cos(omega * age);
      rate -= c * (omega * sin(omega * age));
    } else {
      height += c * (sin(omega * age) / omega);
      rate += c * cos(omega * age);
    }
  }
  textureStore(out_state, p, vec4<f32>(height, rate));
}
`;

// The height coefficients of two receiver fields side by side, ready for one inverse transform.
const WGSL_COMBINE = /* wgsl */ `
@group(0) @binding(0) var t_a: texture_2d<f32>;
@group(0) @binding(1) var t_b: texture_2d<f32>;
@group(0) @binding(2) var out_pair: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = vec2<i32>(gid.xy);
  let n = vec2<i32>(textureDimensions(out_pair));
  if (p.x >= n.x || p.y >= n.y) {
    return;
  }
  textureStore(out_pair, p, vec4<f32>(textureLoad(t_a, p, 0).xy, textureLoad(t_b, p, 0).xy));
}
`;

// One r32float tile of heights for the water system's queries: `planes` copies of the region
// stacked along y, cells wrapped over the periodic field. A plane after the first can leave out
// one receiver field, so that receiver does not meet its own waves.
const WGSL_QUERY = /* wgsl */ `
struct Query {
  a: vec4<f32>, // x = N, y = planes
  b: vec4<f32>, // xy = first cell, zw = cells per axis
  slots: array<vec4<f32>, 8>, // per plane after the first: the receiver field left out, or -1
};
@group(0) @binding(0) var<uniform> u: Query;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var out_query: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var t_own: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let size = vec2<i32>(u.b.zw);
  let p = vec2<i32>(gid.xy);
  if (p.x >= size.x || p.y >= size.y * i32(u.a.y)) {
    return;
  }
  let q = (vec2<i32>(u.b.xy) + vec2<i32>(p.x, p.y % size.y)) % vec2<i32>(n);
  let sign = select(1.0, -1.0, ((q.x + q.y) & 1) == 1);
  var height = textureLoad(t_in, q, 0).x;
  let plane = p.y / size.y;
  if (plane > 0) {
    let slot = u.slots[(plane - 1) / 4][(plane - 1) % 4];
    if (slot > -0.5) {
      let own = textureLoad(t_own, q, 0);
      height -= select(own.x, own.z, slot > 0.5);
    }
  }
  textureStore(out_query, p, vec4<f32>(height * sign, 0.0, 0.0, 1.0));
}
`;

const WGSL_STAGE = /* wgsl */ `
struct Stage {
  a: vec4<f32>, // x = N, y = log2 N, z = stage within its direction, w = 0 horizontal, 1 vertical
  b: vec4<f32>, // x = how the first stage loads (see ocean_load), y = domain length m, z = gravity, w = time s
  c: vec4<f32>, // x = displacement scale, y = absorbing band width in cells, z = its damping times dt
};
@group(0) @binding(0) var<uniform> u: Stage;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var t_spectrum: texture_2d<f32>;
@group(0) @binding(3) var out_stage: texture_storage_2d<rgba32float, write>;

fn ocean_mul(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}

// Height in xy and Dx + i Dz in zw at a spectrum texel, at the frame's time.
fn ocean_evolved(p: vec2<i32>) -> vec4<f32> {
  let n = i32(u.a.x);
  let k = 6.283185307179586 * vec2<f32>(p - vec2<i32>(n / 2)) / u.b.y;
  let len = length(k);
  if (len < 1e-6) {
    return vec4<f32>(0.0);
  }
  let s = textureLoad(t_spectrum, p, 0);
  var h = s.xy;
  if (u.b.x < 1.5) {
    let phase = sqrt(u.b.z * len) * u.b.w;
    let turn = vec2<f32>(cos(phase), sin(phase));
    h = ocean_mul(s.xy, turn) + ocean_mul(vec2<f32>(s.z, -s.w), vec2<f32>(turn.x, -turn.y));
  }
  // D = -i k^ h per axis; the two real fields are packed as Dx + i Dz.
  let dir = k / len * u.c.x;
  let dx = dir.x * vec2<f32>(h.y, -h.x);
  let dz = dir.y * vec2<f32>(h.y, -h.x);
  return vec4<f32>(h, dx.x - dz.y, dx.y + dz.x);
}

// What a step keeps of a cell: 1 inside, falling to exp(-damping dt) at the domain edge.
fn ocean_absorb(p: vec2<i32>) -> f32 {
  let at = vec2<f32>(p) + vec2<f32>(0.5);
  let edge = min(min(at.x, u.a.x - at.x), min(at.y, u.a.x - at.y));
  let depth = clamp(1.0 - edge / max(u.c.y, 1e-6), 0.0, 1.0);
  return exp(-u.c.z * depth * depth);
}

// b.x: 0 a stage's own input; 1 the wind spectrum at the frame's time; 2 a gravity-wave state
// as height and displacement; 3 two gravity-wave states, each as height + i rate; 4 the
// conjugate of such a pair in physical space, damped in the absorbing band.
fn ocean_load(p: vec2<i32>) -> vec4<f32> {
  if (u.b.x > 3.5) {
    let v = textureLoad(t_in, p, 0);
    return ocean_absorb(p) * vec4<f32>(v.x, -v.y, v.z, -v.w);
  }
  if (u.b.x > 2.5) {
    let s = textureLoad(t_spectrum, p, 0);
    let o = textureLoad(t_in, p, 0);
    return vec4<f32>(s.x - s.w, s.y + s.z, o.x - o.w, o.y + o.z);
  }
  if (u.b.x > 0.5) {
    return ocean_evolved(p);
  }
  return textureLoad(t_in, p, 0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = u32(u.a.x);
  if (gid.x >= n || gid.y >= n) {
    return;
  }
  let bits = u32(u.a.y);
  let stage = u32(u.a.z);
  let vertical = u.a.w > 0.5;
  let along = select(gid.x, gid.y, vertical);
  let span = 1u << stage;
  var low = along & ~span;
  var high = low | span;
  let twiddle = 6.283185307179586 * f32((along & (span - 1u)) * (n / (2u * span))) / f32(n);
  // The first stage of a direction reads its input in bit-reversed order.
  if (stage == 0u) {
    low = reverseBits(low) >> (32u - bits);
    high = reverseBits(high) >> (32u - bits);
  }
  let p_low = select(vec2<u32>(low, gid.y), vec2<u32>(gid.x, low), vertical);
  let p_high = select(vec2<u32>(high, gid.y), vec2<u32>(gid.x, high), vertical);
  let a = ocean_load(vec2<i32>(p_low));
  let b = ocean_load(vec2<i32>(p_high));
  let w = vec2<f32>(cos(twiddle), sin(twiddle));
  let wb = vec4<f32>(ocean_mul(b.xy, w), ocean_mul(b.zw, w));
  textureStore(out_stage, vec2<i32>(gid.xy), select(a + wb, a - wb, (along & span) != 0u));
}
`;

// Foam of the gravity-wave field: it gathers where the surface is steeper than a threshold and
// fades everywhere, between 0 and 1.
const WGSL_FOAM = /* wgsl */ `
struct Foam {
  a: vec4<f32>, // x = slope threshold, y = emission this step, z = fraction kept, w = 1 starts empty
};
@group(0) @binding(0) var<uniform> u: Foam;
@group(0) @binding(1) var t_normal: texture_2d<f32>;
@group(0) @binding(2) var t_before: texture_2d<f32>;
@group(0) @binding(3) var out_foam: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = vec2<i32>(gid.xy);
  let n = vec2<i32>(textureDimensions(out_foam));
  if (p.x >= n.x || p.y >= n.y) {
    return;
  }
  let normal = textureLoad(t_normal, p, 0).xyz;
  let slope = length(normal.xz) / max(normal.y, 1e-4);
  var foam = 0.0;
  if (u.a.w < 0.5) {
    foam = textureLoad(t_before, p, 0).x * u.a.z;
  }
  foam += select(0.0, u.a.y, slope > u.a.x);
  textureStore(out_foam, p, vec4<f32>(clamp(foam, 0.0, 1.0), 0.0, 0.0, 1.0));
}
`;

// Back from physical space to a gravity-wave state. The stages before it ran the transform of
// the conjugate of height + i rate, so a texel's coefficient is the conjugate of what they left,
// over N squared; height and rate are its parts that are and are not mirrored at -k.
const WGSL_ABSORB_STORE = /* wgsl */ `
struct Store {
  a: vec4<f32>, // x = N, y = 0 takes xy of the input, 1 takes zw
};
@group(0) @binding(0) var<uniform> u: Store;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var out_state: texture_storage_2d<rgba32float, write>;

fn absorb_pick(p: vec2<i32>) -> vec2<f32> {
  let v = textureLoad(t_in, p, 0);
  return select(v.xy, v.zw, u.a.y > 0.5);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  // As in the step: no mean, and nothing in the unpaired Nyquist row and column.
  if (p.x == 0 || p.y == 0 || (p.x == n / 2 && p.y == n / 2)) {
    textureStore(out_state, p, vec4<f32>(0.0));
    return;
  }
  let g = absorb_pick(p);
  let m = absorb_pick(vec2<i32>(n) - p);
  let scale = 0.5 / (u.a.x * u.a.x);
  textureStore(
    out_state,
    p,
    vec4<f32>(g.x + m.x, m.y - g.y, -g.y - m.y, m.x - g.x) * scale,
  );
}
`;

const WGSL_ASSEMBLE = /* wgsl */ `
struct Assemble {
  a: vec4<f32>, // x = N, y = texel spacing of the normal, m
};
@group(0) @binding(0) var<uniform> u: Assemble;
@group(0) @binding(1) var t_in: texture_2d<f32>;
@group(0) @binding(2) var out_normal_height: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var out_displacement: texture_storage_2d<rgba16float, write>;

fn ocean_field(p: vec2<i32>, n: i32) -> vec4<f32> {
  let q = ((p % vec2<i32>(n)) + vec2<i32>(n)) % vec2<i32>(n);
  let sign = select(1.0, -1.0, ((q.x + q.y) & 1) == 1);
  return textureLoad(t_in, q, 0) * sign;
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.a.x);
  let p = vec2<i32>(gid.xy);
  if (p.x >= n || p.y >= n) {
    return;
  }
  let here = ocean_field(p, n);
  let slope = vec2<f32>(
    ocean_field(p + vec2<i32>(1, 0), n).x - ocean_field(p + vec2<i32>(-1, 0), n).x,
    ocean_field(p + vec2<i32>(0, 1), n).x - ocean_field(p + vec2<i32>(0, -1), n).x,
  ) / (2.0 * u.a.y);
  textureStore(out_normal_height, p, vec4<f32>(normalize(vec3<f32>(-slope.x, 1.0, -slope.y)), here.x));
  textureStore(out_displacement, p, vec4<f32>(here.z, here.w, 0.0, 1.0));
}
`;

/** The numbers of `WaterVisualNormalDetailFftConfig` the kernel reads. */
export interface WaterOceanFftConfig {
  readonly fftResolution: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly gravityMPerSec2: number;
  readonly phillipsAmplitude: number;
  readonly windAngleDegrees: number;
  readonly windSpeedMPerSec: number;
  readonly windAlignment: number;
  readonly timeScale: number;
}

/** A zero-volume vertical-velocity impulse of the gravity-wave field. */
export interface WaterOceanWaveImpulse {
  /** Centre in metres from the centre of the field's first cell. */
  readonly x: number;
  readonly z: number;
  readonly radiusM: number;
  /** Velocity at the centre, m/s, up positive. */
  readonly velocityMps: number;
  /** Given: a change of height at the centre in metres instead, and `velocityMps` is not read. */
  readonly heightM?: number | undefined;
  /** Seconds the impulse has already travelled when this frame's field is evaluated. */
  readonly ageSeconds: number;
}

/** Cells of the field copied to an r32float tile, `planes` times along y. */
export interface WaterOceanQueryTile {
  readonly offset: readonly [number, number];
  readonly size: readonly [number, number];
  readonly planes: number;
  /**
   * For each plane after the first, the index in `receivers` of the field it leaves out, or -1
   * for the whole field. Omitted: every plane is the whole field.
   */
  readonly planeReceivers?: readonly number[] | undefined;
}

/** How many receiver fields are evolved beside the whole field. */
export const MAX_WATER_OCEAN_RECEIVER_FIELDS = 2;

/** The waves one receiver made, evolved on their own so a query can leave them out. */
export interface WaterOceanReceiverField {
  /** Start this field from still water. */
  readonly reset: boolean;
  /** This frame's impulses of the receiver; they are also in the whole field's list. */
  readonly impulses: readonly WaterOceanWaveImpulse[];
}

/**
 * Runs the field as linear gravity waves instead of a wind spectrum. The Phillips numbers of
 * `config`, `timeSeconds`, `revision` and `noise` are not read.
 */
export interface WaterOceanDispersiveInput {
  readonly referenceDepthM: number;
  readonly dampingPerSecond: number;
  /** Time since the frame this feature last evolved. */
  readonly deltaSeconds: number;
  /** Start from still water. */
  readonly reset: boolean;
  readonly impulses: readonly WaterOceanWaveImpulse[];
  /** At most `MAX_WATER_OCEAN_RECEIVER_FIELDS`; an index keeps its field between frames. */
  readonly receivers?: readonly (WaterOceanReceiverField | undefined)[] | undefined;
  readonly query?: WaterOceanQueryTile | undefined;
  /**
   * A band along the domain edge that takes waves out, so they do not come back in on the other
   * side: each step keeps `exp(-dampingPerSecond dt d^2)` of a cell, with d from 0 at the band's
   * inner edge to 1 at the domain edge. Omitted: the field is periodic. It costs two more
   * transforms of the state per step, and two more while a second receiver field is in use.
   */
  readonly absorbing?: { readonly widthM: number; readonly dampingPerSecond: number } | undefined;
  /**
   * Foam per cell in [0, 1]: each second a cell steeper than `slopeThreshold` gains
   * `emissionPerSecond` and every cell keeps `exp(-decayPerSecond)`. Omitted: no foam output.
   */
  readonly foam?:
    | {
        readonly slopeThreshold: number;
        readonly emissionPerSecond: number;
        readonly decayPerSecond: number;
      }
    | undefined;
}

export interface WaterOceanFftInput {
  readonly config: WaterOceanFftConfig;
  /** Scale of the horizontal displacement: `chopHack` or `slosh`. */
  readonly displacementScale: number;
  readonly timeSeconds: number;
  /** Bump to rebuild the spectrum for a reason outside `config`: generation, noise, reset. */
  readonly revision: number;
  /** Uniform noise in RG. Without it the random pairs come from a hash of `revision`. */
  readonly noise?: TextureId | undefined;
  /** No pass runs; the last output stays. */
  readonly paused: boolean;
  readonly dispersive?: WaterOceanDispersiveInput | undefined;
}

export type WaterOceanFftRefusal =
  /** Not a power of two within the supported range. */
  | 'resolution-unsupported'
  | 'texture-failed'
  /** More impulses than `MAX_WATER_OCEAN_WAVE_IMPULSES`. */
  | 'impulse-capacity'
  /** More receiver fields than `MAX_WATER_OCEAN_RECEIVER_FIELDS`. */
  | 'receiver-capacity'
  /** A query tile larger than the field, 128 cells or `MAX_WATER_OCEAN_QUERY_PLANES` planes. */
  | 'query-unsupported'
  /** Device lacks compute shaders; dispersive Gerstner waves remain active in the surface shader. */
  | 'gerstner-fallback';

export interface WaterOceanFftOutput {
  /** RGB signed +Y-up normal, A height in meters. Tiles over `domainLengthM`. */
  readonly normalHeight: TextureId;
  /** RG horizontal displacement (x, z) in meters. */
  readonly displacement: TextureId;
  /** RG h0(k), BA h0(-k); texel x holds wavenumber index x - size / 2. */
  readonly spectrum: TextureId;
  readonly size: number;
  readonly domainLengthM: number;
  /** A transform of the current spectrum has been encoded. */
  readonly valid: boolean;
  /** R foam in [0, 1] on the field's cells, when this frame's `dispersive.foam` asks for it. */
  readonly foam?: TextureId | undefined;
  /** The r32float tile of this frame's `dispersive.query`. */
  readonly query?:
    | { readonly texture: TextureId; readonly width: number; readonly height: number }
    | undefined;
}

export interface WaterOceanFftInspection {
  readonly mode: WaterOceanFftExecutionMode;
  readonly size: number;
  readonly bytes: number;
  readonly spectrumBuilds: number;
  readonly transforms: number;
  /** Gravity-wave steps encoded. */
  readonly evolves: number;
  /** Steps whose state went through the absorbing band. */
  readonly absorbs: number;
}

export interface WaterOceanFftKernelFeatureHandle {
  readonly mode: WaterOceanFftExecutionMode;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** Sets this frame's work. `undefined` retires the field and frees its textures. */
  set(input: WaterOceanFftInput | undefined): Result<void, WaterOceanFftRefusal>;
  output(): WaterOceanFftOutput | undefined;
  inspect(): WaterOceanFftInspection;
  dispose(): void;
}

interface Field {
  readonly size: number;
  readonly bits: number;
  /** The spectrum, or the gravity-wave state this frame writes. */
  spectrum: TextureId;
  /** The gravity-wave state of the previous step; created with the first such step. */
  previous: TextureId | undefined;
  query: { texture: TextureId; width: number; height: number } | undefined;
  /** Receiver fields: per field the state this frame writes and the previous one, and a ping pair. */
  own:
    | { states: [TextureId, TextureId][]; readonly ping: readonly [TextureId, TextureId] }
    | undefined;
  readonly ping: readonly [TextureId, TextureId];
  readonly normalHeight: TextureId;
  readonly displacement: TextureId;
  /** Foam this frame writes and the foam before it; created with the first foam step. */
  foam: [TextureId, TextureId] | undefined;
  valid: boolean;
}

type DispersiveReceivers = NonNullable<WaterOceanDispersiveInput['receivers']>;
type DispersiveTile = NonNullable<WaterOceanDispersiveInput['query']>;
type DispersiveImpulses = WaterOceanDispersiveInput['impulses'];

function queryTileUnsupported(
  tile: DispersiveTile,
  size: number,
  receivers: DispersiveReceivers,
): boolean {
  const planeReceivers = tile.planeReceivers;
  return (
    !tile.size.every((n) => Number.isInteger(n) && n >= 1 && n <= MAX_QUERY_TILE) ||
    tile.size.some((n) => n > size) ||
    !tile.offset.every((n) => Number.isInteger(n) && n >= 0 && n < size) ||
    !Number.isInteger(tile.planes) ||
    tile.planes < 1 ||
    tile.planes > MAX_WATER_OCEAN_QUERY_PLANES ||
    (planeReceivers !== undefined &&
      (planeReceivers.length !== tile.planes - 1 ||
        !planeReceivers.every(
          (slot) => slot === -1 || (Number.isInteger(slot) && receivers[slot] !== undefined),
        )))
  );
}

/** Why a dispersive input cannot run at this field size, if it cannot. */
function dispersiveRefusal(
  waves: WaterOceanDispersiveInput,
  size: number,
): WaterOceanFftRefusal | undefined {
  if (waves.impulses.length > MAX_WATER_OCEAN_WAVE_IMPULSES) return 'impulse-capacity';
  const receivers = waves.receivers ?? [];
  if (receivers.length > MAX_WATER_OCEAN_RECEIVER_FIELDS) return 'receiver-capacity';
  if (receivers.some((r) => (r?.impulses.length ?? 0) > MAX_WATER_OCEAN_WAVE_IMPULSES))
    return 'impulse-capacity';
  if (waves.query !== undefined && queryTileUnsupported(waves.query, size, receivers))
    return 'query-unsupported';
  return undefined;
}

/** Impulses from word 8 of an evolve uniform, their ages after the last impulse slot. */
function writeWaveImpulses(uniform: Float32Array, impulses: DispersiveImpulses): void {
  impulses.forEach((impulse, index) => {
    uniform.set(
      impulse.heightM === undefined
        ? [impulse.x, impulse.z, impulse.radiusM, impulse.velocityMps]
        : [impulse.x, impulse.z, -impulse.radiusM, impulse.heightM],
      8 + index * 4,
    );
    uniform[8 + 4 * MAX_WATER_OCEAN_WAVE_IMPULSES + index] = Math.max(0, impulse.ageSeconds);
  });
}

function createGerstnerFallbackOceanFeatureHandle(name: string): WaterOceanFftKernelFeatureHandle {
  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage: 'before-shadow',
    enabled: false,
    install() {
      return ok(undefined);
    },
  };
  return {
    mode: 'gerstner-fallback',
    feature,
    set(input) {
      return input === undefined ? ok(undefined) : err('gerstner-fallback');
    },
    output: () => undefined,
    inspect: () => ({
      mode: 'gerstner-fallback',
      size: 0,
      bytes: 0,
      spectrumBuilds: 0,
      transforms: 0,
      evolves: 0,
      absorbs: 0,
    }),
    dispose: () => {},
  };
}

/** `nameOrOptions` configures the feature name and upfront `supportsCompute` gate. */
export function createWaterOceanFftKernelFeature(
  assets: KernelAssetApi,
  nameOrOptions: string | WaterOceanFftKernelFeatureOptions = WATER_OCEAN_FFT_KERNEL_FEATURE,
): Result<WaterOceanFftKernelFeatureHandle, KernelError> {
  const name =
    typeof nameOrOptions === 'string'
      ? nameOrOptions
      : (nameOrOptions.name ?? WATER_OCEAN_FFT_KERNEL_FEATURE);
  const supportsCompute =
    typeof nameOrOptions === 'string' ? true : nameOrOptions.supportsCompute !== false;
  if (!supportsCompute) {
    return ok(createGerstnerFallbackOceanFeatureHandle(name));
  }

  const programs: ShaderProgramId[] = [];
  for (const [label, code] of [
    ['spectrum', WGSL_SPECTRUM],
    ['stage', WGSL_STAGE],
    ['assemble', WGSL_ASSEMBLE],
    ['evolve', WGSL_EVOLVE],
    ['query', WGSL_QUERY],
    ['combine', WGSL_COMBINE],
    ['absorb-store', WGSL_ABSORB_STORE],
    ['foam', WGSL_FOAM],
  ] as const) {
    const program = assets.registerShaderProgram({
      code,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.${label}`,
    });
    if (!program.ok) {
      for (const id of programs) assets.destroyShaderProgram(id);
      return program;
    }
    programs.push(program.value);
  }
  const [
    spectrumShader,
    stageShader,
    assembleShader,
    evolveShader,
    queryShader,
    combineShader,
    absorbStoreShader,
    foamShader,
  ] = programs as [
    ShaderProgramId,
    ShaderProgramId,
    ShaderProgramId,
    ShaderProgramId,
    ShaderProgramId,
    ShaderProgramId,
    ShaderProgramId,
    ShaderProgramId,
  ];

  let field: Field | undefined;
  let domainLengthM = 1;
  let spectrumKey = '';
  let buildSpectrum = false;
  let transform = false;
  let noise: TextureId | undefined;
  let evolve = false;
  let query = false;
  let spectrumBuilds = 0;
  let transforms = 0;
  let evolves = 0;
  // The absorbing band this frame: the whole field, and which receiver fields go with it.
  let absorb = false;
  const absorbOwn = [false, false];
  let absorbs = 0;
  let foamStep = false;
  const foamUniform = new Float32Array(4);
  const absorbStageUniforms = Array.from({ length: 2 * MAX_STAGES }, () => new Float32Array(12));
  const absorbStoreUniforms = [new Float32Array(4), new Float32Array([0, 1, 0, 0])];
  const evolveUniform = new Float32Array(8 + 4 * MAX_WATER_OCEAN_WAVE_IMPULSES + 64);
  const queryUniform = new Float32Array(8 + 32);
  // The receiver fields step with the whole field; they are transformed only for a query that
  // leaves one out.
  let ownTransform = false;
  // A step scheduled by `set` whose frame never reached `encode` is undone by the next `set`.
  let unencoded = false;
  const ownEvolveUniforms = Array.from(
    { length: MAX_WATER_OCEAN_RECEIVER_FIELDS },
    () => new Float32Array(8 + 4 * MAX_WATER_OCEAN_WAVE_IMPULSES + 64),
  );
  const ownStageUniforms = Array.from({ length: MAX_STAGES }, () => new Float32Array(12));
  const swapStates = (target: Field): void => {
    const written = target.previous as TextureId;
    target.previous = target.spectrum;
    target.spectrum = written;
    for (const pair of target.own?.states ?? []) pair.reverse();
    target.foam?.reverse();
  };
  const spectrumUniform = new Float32Array(12);
  const assembleUniform = new Float32Array(4);
  const stageUniforms = Array.from({ length: MAX_STAGES }, () => new Float32Array(12));
  const bytesOf = (floats: Float32Array) => new Uint8Array(floats.buffer);

  const release = (): void => {
    if (field === undefined) return;
    for (const id of [field.spectrum, ...field.ping, field.normalHeight, field.displacement])
      assets.destroyTexture(id);
    if (field.previous !== undefined) assets.destroyTexture(field.previous);
    if (field.query !== undefined) assets.destroyTexture(field.query.texture);
    for (const id of field.foam ?? []) assets.destroyTexture(id);
    for (const id of [...(field.own?.states.flat() ?? []), ...(field.own?.ping ?? [])])
      assets.destroyTexture(id);
    unencoded = false;
    field = undefined;
    spectrumKey = '';
  };

  const create = (size: number): Field | undefined => {
    const made: TextureId[] = [];
    for (const [label, format] of [
      ['spectrum', TEXTURE_FORMAT_RGBA32_FLOAT],
      ['ping0', TEXTURE_FORMAT_RGBA32_FLOAT],
      ['ping1', TEXTURE_FORMAT_RGBA32_FLOAT],
      ['normal-height', TEXTURE_FORMAT_RGBA16_FLOAT],
      ['displacement', TEXTURE_FORMAT_RGBA16_FLOAT],
    ] as const) {
      const texture = assets.createTexture({
        width: size,
        height: size,
        format,
        usage: USAGE,
        label: `${name}.${label}`,
      });
      if (!texture.ok) {
        for (const id of made) assets.destroyTexture(id);
        return undefined;
      }
      made.push(texture.value);
    }
    return {
      size,
      bits: Math.log2(size),
      spectrum: made[0] as TextureId,
      previous: undefined,
      query: undefined,
      own: undefined,
      ping: [made[1] as TextureId, made[2] as TextureId],
      normalHeight: made[3] as TextureId,
      displacement: made[4] as TextureId,
      foam: undefined,
      valid: false,
    };
  };

  const dispatch = (
    pass: { dispatch(...args: [ShaderProgramId, BindingSetId, 0, 0, number, number, 1]): void },
    shader: ShaderProgramId,
    bindings: BindingSetId | 0,
  ): boolean => {
    if (field === undefined || bindings === 0) return false;
    const groups = Math.ceil(field.size / 8);
    pass.dispatch(shader, bindings, 0, 0, groups, groups, 1);
    return true;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: name,
    stage: 'before-shadow',
    enabled: false,
    install(builder) {
      const imported = (
        label: string,
        format: 'rgba32float' | 'rgba16float' | 'rgba8unorm',
        pick: () => TextureId | undefined,
      ) =>
        builder.importTexture(
          `${name}.${label}`,
          { format },
          (frame) => pick() ?? frame.defaultWhiteTexture,
        );
      const importFieldTextures = () => {
        const spectrum = imported('spectrum', 'rgba32float', () => field?.spectrum);
        if (!spectrum.ok) return spectrum;
        const noiseTexture = imported('noise', 'rgba8unorm', () => noise);
        if (!noiseTexture.ok) return noiseTexture;
        const ping0 = imported('ping0', 'rgba32float', () => field?.ping[0]);
        if (!ping0.ok) return ping0;
        const ping1 = imported('ping1', 'rgba32float', () => field?.ping[1]);
        if (!ping1.ok) return ping1;
        const normalHeight = imported('normal-height', 'rgba16float', () => field?.normalHeight);
        if (!normalHeight.ok) return normalHeight;
        const displacement = imported('displacement', 'rgba16float', () => field?.displacement);
        if (!displacement.ok) return displacement;
        const previous = imported('previous', 'rgba32float', () => field?.previous);
        if (!previous.ok) return previous;
        const queryTile = builder.importTexture(
          `${name}.query`,
          { format: 'r32float' },
          (frame) => field?.query?.texture ?? frame.defaultWhiteTexture,
        );
        if (!queryTile.ok) return queryTile;
        return ok({
          spectrum,
          noiseTexture,
          ping0,
          ping1,
          normalHeight,
          displacement,
          previous,
          queryTile,
        });
      };
      const fieldTextures = importFieldTextures();
      if (!fieldTextures.ok) return fieldTextures;
      const {
        spectrum,
        noiseTexture,
        ping0,
        ping1,
        normalHeight,
        displacement,
        previous,
        queryTile,
      } = fieldTextures.value;

      let evolveBindings: BindingSetId | 0 = 0;
      const step = builder.addComputePass(`${name}.evolve`, {
        textureReads: [previous.value],
        textureWrites: [spectrum.value],
        when: () => field?.previous !== undefined && evolve,
        prepare(_frame, res) {
          const slice = res.writeUniform(bytesOf(evolveUniform));
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, previous.value);
          res.bindTexture(b, 2, spectrum.value);
          evolveBindings = b.finish();
        },
        encode(pass) {
          if (!dispatch(pass, evolveShader, evolveBindings)) return;
          evolves++;
          unencoded = false;
        },
      });
      if (!step.ok) return step;

      const ownStates: { current: typeof previous; before: typeof previous }[] = [];
      for (let slot = 0; slot < MAX_WATER_OCEAN_RECEIVER_FIELDS; slot++) {
        const current = imported(`own${slot}`, 'rgba32float', () => field?.own?.states[slot]?.[0]);
        if (!current.ok) return current;
        const before = imported(
          `own${slot}-previous`,
          'rgba32float',
          () => field?.own?.states[slot]?.[1],
        );
        if (!before.ok) return before;
        ownStates.push({ current, before });
        let bindings: BindingSetId | 0 = 0;
        const own = builder.addComputePass(`${name}.own${slot}`, {
          textureReads: [before.value],
          textureWrites: [current.value],
          when: () => field?.own !== undefined && evolve,
          prepare(_frame, res) {
            const slice = res.writeUniform(bytesOf(ownEvolveUniforms[slot] as Float32Array));
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(b, 1, before.value);
            res.bindTexture(b, 2, current.value);
            bindings = b.finish();
          },
          encode(pass) {
            dispatch(pass, evolveShader, bindings);
          },
        });
        if (!own.ok) return own;
      }
      const ownPing0 = imported('own-ping0', 'rgba32float', () => field?.own?.ping[0]);
      if (!ownPing0.ok) return ownPing0;
      const ownPing1 = imported('own-ping1', 'rgba32float', () => field?.own?.ping[1]);
      if (!ownPing1.ok) return ownPing1;
      const [ownA, ownB] = ownStates as [(typeof ownStates)[0], (typeof ownStates)[0]];

      // The absorbing band: two states go to physical space as height + i rate, are damped
      // there and come back. Stage s of each direction reads pair[s is odd] and writes the
      // other; the first stage of the way out reads the states, and both directions end in
      // pair[0].
      type Imported = typeof previous.value;
      /** FFT stages over a ping pair: stage s reads pair[s is odd] and writes the other. */
      const addStages = (
        label: string,
        pair: readonly [Imported, Imported],
        uniforms: readonly (Float32Array | undefined)[],
        // The second input of a stage; without one the stage binds its source again, unread.
        second: Imported | undefined,
        active: () => boolean,
      ): Result<void, KernelError> => {
        for (let stage = 0; stage < MAX_STAGES; stage++) {
          const source = stage % 2 === 0 ? pair[0] : pair[1];
          const target = stage % 2 === 0 ? pair[1] : pair[0];
          let bindings: BindingSetId | 0 = 0;
          const pass = builder.addComputePass(`${name}.${label}${stage}`, {
            textureReads: second === undefined ? [source] : [source, second],
            textureWrites: [target],
            when: () => field !== undefined && active() && stage < 2 * field.bits,
            prepare(_frame, res) {
              const slice = res.writeUniform(bytesOf(uniforms[stage] as Float32Array));
              const b = res.beginBindingSet();
              b.bindUniformSlice(0, slice.offset, slice.length);
              res.bindTexture(b, 1, source);
              res.bindTexture(b, 2, second ?? source);
              res.bindTexture(b, 3, target);
              bindings = b.finish();
            },
            encode(encoder) {
              dispatch(encoder, stageShader, bindings);
            },
          });
          if (!pass.ok) return pass;
        }
        return ok(undefined);
      };
      const addAbsorb = (
        label: string,
        states: readonly [Imported, Imported],
        pair: readonly [Imported, Imported],
        active: () => boolean,
        stores: readonly { state: Imported; from: 0 | 1; when: () => boolean; main: boolean }[],
      ): Result<void, KernelError> => {
        for (let index = 0; index < 2 * MAX_STAGES; index++) {
          const stage = index % MAX_STAGES;
          const out = index < MAX_STAGES;
          const source = stage % 2 === 0 ? pair[0] : pair[1];
          const target = stage % 2 === 0 ? pair[1] : pair[0];
          const fromStates = out && stage === 0;
          let bindings: BindingSetId | 0 = 0;
          const pass = builder.addComputePass(`${name}.${label}-${out ? 'out' : 'back'}${stage}`, {
            textureReads: fromStates ? [...states] : [source],
            textureWrites: [target],
            when: () => field !== undefined && active() && stage < 2 * field.bits,
            prepare(_frame, res) {
              const slice = res.writeUniform(bytesOf(absorbStageUniforms[index] as Float32Array));
              const b = res.beginBindingSet();
              b.bindUniformSlice(0, slice.offset, slice.length);
              res.bindTexture(b, 1, fromStates ? states[1] : source);
              res.bindTexture(b, 2, fromStates ? states[0] : source);
              res.bindTexture(b, 3, target);
              bindings = b.finish();
            },
            encode(encoder) {
              dispatch(encoder, stageShader, bindings);
            },
          });
          if (!pass.ok) return pass;
        }
        for (const store of stores) {
          let bindings: BindingSetId | 0 = 0;
          const pass = builder.addComputePass(`${name}.${label}-store${store.from}`, {
            textureReads: [pair[0]],
            textureWrites: [store.state],
            when: () => field !== undefined && active() && store.when(),
            prepare(_frame, res) {
              const slice = res.writeUniform(
                bytesOf(absorbStoreUniforms[store.from] as Float32Array),
              );
              const b = res.beginBindingSet();
              b.bindUniformSlice(0, slice.offset, slice.length);
              res.bindTexture(b, 1, pair[0]);
              res.bindTexture(b, 2, store.state);
              bindings = b.finish();
            },
            encode(encoder) {
              if (dispatch(encoder, absorbStoreShader, bindings) && store.main) absorbs++;
            },
          });
          if (!pass.ok) return pass;
        }
        return ok(undefined);
      };
      const absorbed = addAbsorb(
        'absorb',
        [spectrum.value, ownA.current.value],
        [ping0.value, ping1.value],
        () => absorb,
        [
          { state: spectrum.value, from: 0, when: () => true, main: true },
          { state: ownA.current.value, from: 1, when: () => absorbOwn[0] === true, main: false },
        ],
      );
      if (!absorbed.ok) return absorbed;
      const absorbedOwn = addAbsorb(
        'absorb-own',
        [ownB.current.value, ownB.current.value],
        [ownPing0.value, ownPing1.value],
        () => absorb && absorbOwn[1] === true,
        [{ state: ownB.current.value, from: 0, when: () => true, main: false }],
      );
      if (!absorbedOwn.ok) return absorbedOwn;
      let combineBindings: BindingSetId | 0 = 0;
      const combine = builder.addComputePass(`${name}.own-combine`, {
        textureReads: [ownA.current.value, ownB.current.value],
        textureWrites: [ownPing0.value],
        when: () => field?.own !== undefined && ownTransform,
        prepare(_frame, res) {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, ownA.current.value);
          res.bindTexture(b, 1, ownB.current.value);
          res.bindTexture(b, 2, ownPing0.value);
          combineBindings = b.finish();
        },
        encode(pass) {
          dispatch(pass, combineShader, combineBindings);
        },
      });
      if (!combine.ok) return combine;
      // These stages take their input from the ping pair alone.
      const ownStaged = addStages(
        'own-stage',
        [ownPing0.value, ownPing1.value],
        ownStageUniforms,
        undefined,
        () => field?.own !== undefined && ownTransform,
      );
      if (!ownStaged.ok) return ownStaged;

      let spectrumBindings: BindingSetId | 0 = 0;
      const build = builder.addComputePass(`${name}.spectrum`, {
        textureReads: [noiseTexture.value],
        textureWrites: [spectrum.value],
        when: () => field !== undefined && buildSpectrum,
        prepare(_frame, res) {
          const slice = res.writeUniform(bytesOf(spectrumUniform));
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, noiseTexture.value);
          res.bindTexture(b, 2, spectrum.value);
          spectrumBindings = b.finish();
        },
        encode(pass) {
          if (dispatch(pass, spectrumShader, spectrumBindings)) spectrumBuilds++;
        },
      });
      if (!build.ok) return build;

      // An even count of stages ends in ping0.
      const staged = addStages(
        'stage',
        [ping0.value, ping1.value],
        stageUniforms,
        spectrum.value,
        () => transform,
      );
      if (!staged.ok) return staged;

      let assembleBindings: BindingSetId | 0 = 0;
      const assemble = builder.addComputePass(`${name}.assemble`, {
        textureReads: [ping0.value],
        textureWrites: [normalHeight.value, displacement.value],
        when: () => field !== undefined && transform,
        prepare(_frame, res) {
          const slice = res.writeUniform(bytesOf(assembleUniform));
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, ping0.value);
          res.bindTexture(b, 2, normalHeight.value);
          res.bindTexture(b, 3, displacement.value);
          assembleBindings = b.finish();
        },
        encode(pass) {
          if (!dispatch(pass, assembleShader, assembleBindings) || field === undefined) return;
          field.valid = true;
          transforms++;
        },
      });
      if (!assemble.ok) return assemble;

      let queryBindings: BindingSetId | 0 = 0;
      const tile = builder.addComputePass(`${name}.query`, {
        textureReads: [ping0.value, ownPing0.value],
        textureWrites: [queryTile.value],
        when: () => field?.query !== undefined && query && transform,
        prepare(_frame, res) {
          const slice = res.writeUniform(bytesOf(queryUniform));
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, ping0.value);
          res.bindTexture(b, 2, queryTile.value);
          res.bindTexture(b, 3, ownPing0.value);
          queryBindings = b.finish();
        },
        encode(pass) {
          const target = field?.query;
          if (target === undefined || queryBindings === 0) return;
          pass.dispatch(
            queryShader,
            queryBindings,
            0,
            0,
            Math.ceil(target.width / 8),
            Math.ceil(target.height / 8),
            1,
          );
        },
      });
      if (!tile.ok) return tile;

      const foamNow = imported('foam', 'rgba16float', () => field?.foam?.[0]);
      if (!foamNow.ok) return foamNow;
      const foamBefore = imported('foam-before', 'rgba16float', () => field?.foam?.[1]);
      if (!foamBefore.ok) return foamBefore;
      let foamBindings: BindingSetId | 0 = 0;
      const foam = builder.addComputePass(`${name}.foam`, {
        textureReads: [normalHeight.value, foamBefore.value],
        textureWrites: [foamNow.value],
        when: () => field?.foam !== undefined && foamStep && transform,
        prepare(_frame, res) {
          const slice = res.writeUniform(bytesOf(foamUniform));
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, normalHeight.value);
          res.bindTexture(b, 2, foamBefore.value);
          res.bindTexture(b, 3, foamNow.value);
          foamBindings = b.finish();
        },
        encode(pass) {
          dispatch(pass, foamShader, foamBindings);
        },
      });
      if (!foam.ok) return foam;
      return ok(undefined);
    },
  };

  /** Creates `count` field-sized textures, or none of them. */
  const createTextures = (
    size: number,
    format: typeof TEXTURE_FORMAT_RGBA32_FLOAT | typeof TEXTURE_FORMAT_RGBA16_FLOAT,
    labels: readonly string[],
  ): TextureId[] | undefined => {
    const textures: TextureId[] = [];
    for (const label of labels) {
      const texture = assets.createTexture({
        width: size,
        height: size,
        format,
        usage: USAGE,
        label: `${name}.${label}`,
      });
      if (!texture.ok) {
        for (const id of textures) assets.destroyTexture(id);
        return undefined;
      }
      textures.push(texture.value);
    }
    return textures;
  };

  /**
   * The textures a dispersive field needs beyond the spectral ones: the previous state, the
   * receivers' own states and the foam pair. Reports which were made this call, since a new
   * texture starts from still water; `undefined` when one could not be created.
   */
  const ensureDispersiveTextures = (
    target: Field,
    waves: WaterOceanDispersiveInput,
    receivers: DispersiveReceivers,
  ): { first: boolean; made: boolean; madeFoam: boolean } | undefined => {
    const size = target.size;
    const first = target.previous === undefined;
    if (first) {
      const previous = createTextures(size, TEXTURE_FORMAT_RGBA32_FLOAT, ['previous']);
      if (previous === undefined) return undefined;
      target.previous = previous[0] as TextureId;
    }
    let made = false;
    if (target.own === undefined && receivers.some((r) => r !== undefined)) {
      const textures = createTextures(
        size,
        TEXTURE_FORMAT_RGBA32_FLOAT,
        Array.from(
          { length: 2 * MAX_WATER_OCEAN_RECEIVER_FIELDS + 2 },
          (_, index) => `own${index}`,
        ),
      );
      if (textures === undefined) return undefined;
      target.own = {
        states: Array.from({ length: MAX_WATER_OCEAN_RECEIVER_FIELDS }, (_, slot) => [
          textures[2 * slot] as TextureId,
          textures[2 * slot + 1] as TextureId,
        ]),
        ping: [textures.at(-2) as TextureId, textures.at(-1) as TextureId],
      };
      made = true;
    }
    let madeFoam = false;
    if (waves.foam === undefined && target.foam !== undefined) {
      for (const id of target.foam) assets.destroyTexture(id);
      target.foam = undefined;
    }
    if (waves.foam !== undefined && target.foam === undefined) {
      const textures = createTextures(size, TEXTURE_FORMAT_RGBA16_FLOAT, ['foam0', 'foam1']);
      if (textures === undefined) return undefined;
      target.foam = textures as [TextureId, TextureId];
      madeFoam = true;
    }
    return { first, made, madeFoam };
  };

  /** The evolve step of the shared field and of each receiver's own field. */
  const planEvolve = (
    input: WaterOceanFftInput,
    waves: WaterOceanDispersiveInput,
    receivers: DispersiveReceivers,
    size: number,
    still: boolean,
    made: boolean,
  ): void => {
    const config = input.config;
    const seconds = input.paused ? 0 : Math.max(0, waves.deltaSeconds);
    evolve = true;
    ownEvolveUniforms.forEach((uniform, slot) => {
      const own = input.paused ? undefined : receivers[slot];
      uniform.fill(0);
      uniform.set([
        size,
        config.domainLengthM,
        config.gravityMPerSec2,
        waves.referenceDepthM,
        seconds,
        Math.max(0, waves.dampingPerSecond),
        // An unused field is held at still water.
        still || made || receivers[slot] === undefined || receivers[slot]?.reset ? 1 : 0,
        own?.impulses.length ?? 0,
      ]);
      if (own !== undefined) writeWaveImpulses(uniform, own.impulses);
    });
    evolveUniform.fill(0);
    evolveUniform.set([
      size,
      config.domainLengthM,
      config.gravityMPerSec2,
      waves.referenceDepthM,
      seconds,
      Math.max(0, waves.dampingPerSecond),
      still ? 1 : 0,
      input.paused ? 0 : waves.impulses.length,
    ]);
    if (!input.paused) writeWaveImpulses(evolveUniform, waves.impulses);
  };

  /** Foam emission and decay, then the absorbing band, for the step `planEvolve` planned. */
  const planFoamAndAbsorb = (
    target: Field,
    input: WaterOceanFftInput,
    waves: WaterOceanDispersiveInput,
    receivers: DispersiveReceivers,
    fresh: { readonly still: boolean; readonly made: boolean; readonly madeFoam: boolean },
  ): void => {
    const size = target.size;
    const band = waves.absorbing;
    const seconds = input.paused ? 0 : Math.max(0, waves.deltaSeconds);
    if (waves.foam !== undefined) {
      foamStep = true;
      foamUniform.set([
        waves.foam.slopeThreshold,
        Math.max(0, waves.foam.emissionPerSecond) * seconds,
        Math.exp(-Math.max(0, waves.foam.decayPerSecond) * seconds),
        fresh.still || fresh.madeFoam ? 1 : 0,
      ]);
    }
    if (band === undefined || seconds <= 0 || fresh.still) return;
    absorb = true;
    for (const slot of [0, 1])
      absorbOwn[slot] = !fresh.made && receivers[slot] !== undefined && !receivers[slot]?.reset;
    (absorbStoreUniforms[0] as Float32Array)[0] = size;
    (absorbStoreUniforms[1] as Float32Array)[0] = size;
    for (let index = 0; index < 2 * MAX_STAGES; index++) {
      const stage = index % MAX_STAGES;
      const vertical = stage >= target.bits;
      (absorbStageUniforms[index] as Float32Array).set([
        size,
        target.bits,
        vertical ? stage - target.bits : stage,
        vertical ? 1 : 0,
        stage > 0 ? 0 : index < MAX_STAGES ? 3 : 4,
        0,
        0,
        0,
        0,
        band.widthM / (input.config.domainLengthM / size),
        Math.max(0, band.dampingPerSecond) * seconds,
      ]);
    }
  };

  /** Sizes the query tile's texture and writes its uniform; false when it cannot be created. */
  const planQuery = (target: Field, tile: DispersiveTile): boolean => {
    const width = tile.size[0];
    const height = tile.size[1] * tile.planes;
    if (target.query?.width !== width || target.query.height !== height) {
      if (target.query !== undefined) assets.destroyTexture(target.query.texture);
      target.query = undefined;
      const made = assets.createTexture({
        width,
        height,
        format: TEXTURE_FORMAT_R32_FLOAT,
        usage: USAGE,
        label: `${name}.query`,
      });
      if (!made.ok) return false;
      target.query = { texture: made.value, width, height };
    }
    const planeReceivers = tile.planeReceivers;
    query = true;
    queryUniform.fill(-1);
    queryUniform.set([
      target.size,
      tile.planes,
      0,
      0,
      tile.offset[0],
      tile.offset[1],
      ...tile.size,
    ]);
    if (planeReceivers !== undefined) queryUniform.set(planeReceivers, 8);
    ownTransform = target.own !== undefined && (planeReceivers?.some((s) => s >= 0) ?? false);
    return true;
  };

  /** One frame of the mode-projected gravity-wave field. */
  const setDispersive = (
    target: Field,
    input: WaterOceanFftInput,
    waves: WaterOceanDispersiveInput,
  ): Result<void, WaterOceanFftRefusal> => {
    const config = input.config;
    const size = target.size;
    const refusal = dispersiveRefusal(waves, size);
    if (refusal !== undefined) return err(refusal);
    const tile = waves.query;
    const receivers = waves.receivers ?? [];
    spectrumKey = '';
    const textures = ensureDispersiveTextures(target, waves, receivers);
    if (textures === undefined) return err('texture-failed');
    // A paused field keeps its state; it still needs one transform before it has an output.
    if (input.paused && target.valid && !waves.reset && tile === undefined) return ok(undefined);
    const still = textures.first || waves.reset || !target.valid;
    if (!input.paused || still) {
      swapStates(target);
      unencoded = true;
      planEvolve(input, waves, receivers, size, still, textures.made);
      planFoamAndAbsorb(target, input, waves, receivers, { still, ...textures });
    }
    if (tile !== undefined && !planQuery(target, tile)) return err('texture-failed');
    transform = true;
    for (let stage = 0; stage < 2 * target.bits; stage++) {
      const vertical = stage >= target.bits;
      (stageUniforms[stage] as Float32Array).set([
        size,
        target.bits,
        vertical ? stage - target.bits : stage,
        vertical ? 1 : 0,
        stage === 0 ? 2 : 0,
        config.domainLengthM,
        config.gravityMPerSec2,
        0,
        input.displacementScale,
      ]);
      (ownStageUniforms[stage] as Float32Array).set([
        size,
        target.bits,
        vertical ? stage - target.bits : stage,
        vertical ? 1 : 0,
      ]);
    }
    assembleUniform[0] = size;
    assembleUniform[1] = config.domainLengthM / size;
    return ok(undefined);
  };

  /** One frame of the tiled Phillips-spectrum field. */
  const setSpectral = (target: Field, input: WaterOceanFftInput): Result<void, never> => {
    const config = input.config;
    const size = target.size;
    const key = [
      size,
      config.domainLengthM,
      config.gravityMPerSec2,
      config.phillipsAmplitude,
      config.windAngleDegrees,
      config.windSpeedMPerSec,
      config.windAlignment,
      input.revision,
      input.noise ?? -1,
    ].join('|');
    if (key !== spectrumKey) {
      spectrumKey = key;
      buildSpectrum = true;
      target.valid = false;
      const angle = (config.windAngleDegrees * Math.PI) / 180;
      spectrumUniform.set([
        size,
        config.domainLengthM,
        config.gravityMPerSec2,
        config.phillipsAmplitude,
        Math.cos(angle),
        Math.sin(angle),
        config.windSpeedMPerSec,
        config.windAlignment,
        input.noise === undefined ? 0 : 1,
        Math.abs(Math.trunc(input.revision)) % 65536,
      ]);
    }
    // A paused field still needs its first transform before it has an output.
    transform = buildSpectrum || !input.paused || !target.valid;
    if (!transform) return ok(undefined);
    const time = input.timeSeconds * config.timeScale;
    for (let stage = 0; stage < 2 * target.bits; stage++) {
      const vertical = stage >= target.bits;
      (stageUniforms[stage] as Float32Array).set([
        size,
        target.bits,
        vertical ? stage - target.bits : stage,
        vertical ? 1 : 0,
        stage === 0 ? 1 : 0,
        config.domainLengthM,
        config.gravityMPerSec2,
        time,
        input.displacementScale,
      ]);
    }
    assembleUniform[0] = size;
    assembleUniform[1] = config.normalDomainSizeM / size;
    return ok(undefined);
  };

  return ok({
    mode: 'compute',
    feature,
    set(input) {
      buildSpectrum = false;
      transform = false;
      evolve = false;
      query = false;
      ownTransform = false;
      absorb = false;
      foamStep = false;
      if (unencoded && field !== undefined) swapStates(field);
      unencoded = false;
      if (input === undefined) {
        release();
        return ok(undefined);
      }
      const config = input.config;
      const size = config.fftResolution;
      if (
        !Number.isInteger(Math.log2(size)) ||
        size < MIN_WATER_OCEAN_FFT_RESOLUTION ||
        size > MAX_WATER_OCEAN_FFT_RESOLUTION
      ) {
        release();
        return err('resolution-unsupported');
      }
      if (field !== undefined && field.size !== size) release();
      if (field === undefined) {
        field = create(size);
        if (field === undefined) return err('texture-failed');
      }
      domainLengthM = config.domainLengthM;
      noise = input.noise;
      const waves = input.dispersive;
      return waves === undefined ? setSpectral(field, input) : setDispersive(field, input, waves);
    },
    output() {
      return field === undefined
        ? undefined
        : {
            normalHeight: field.normalHeight,
            displacement: field.displacement,
            spectrum: field.spectrum,
            size: field.size,
            domainLengthM,
            valid: field.valid,
            ...(field.foam === undefined ? {} : { foam: field.foam[0] }),
            ...(query && field.query !== undefined ? { query: field.query } : {}),
          };
    },
    inspect() {
      const size = field?.size ?? 0;
      const tile = field?.query;
      return {
        mode: 'compute',
        size,
        bytes:
          size *
            size *
            (((field?.previous === undefined ? 3 : 4) +
              (field?.own === undefined ? 0 : 2 * MAX_WATER_OCEAN_RECEIVER_FIELDS + 2)) *
              16 +
              (field?.foam === undefined ? 2 : 4) * 8) +
          (tile === undefined ? 0 : tile.width * tile.height * 4),
        spectrumBuilds,
        transforms,
        evolves,
        absorbs,
      };
    },
    dispose() {
      release();
      for (const id of programs) assets.destroyShaderProgram(id);
    },
  });
}
